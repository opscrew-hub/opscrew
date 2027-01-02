// Feature 123, FR-12316: the repository's SSH address and its host's pinned key.
import { createHash } from "node:crypto";
import type { CommandResult } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { ScriptedRunner } from "../../testing";
import { pinnedHost, type RepositoryHost, repositoryAddress, sshAddress } from "./repository";

const body = (text: string) => Buffer.from(`key ${text}`).toString("base64");
const print = (text: string) =>
  `SHA256:${createHash("sha256").update(`key ${text}`).digest("base64").replace(/=+$/, "")}`;
const at = { url: "ssh://git@git.example.com/acme/shop.git", host: "git.example.com", port: 22 };

/** `shown` by the host, and `known` to this computer's user. */
function pin(shown: string[], known: string[], pinned?: string, address = at) {
  const name = address.port === 22 ? address.host : `[${address.host}]:${address.port}`;
  const ok = (stdout: string, exitCode = 0): CommandResult => ({ exitCode, stdout, stderr: "" });
  const runner = new ScriptedRunner((command, args) => {
    if (command === "ssh-keyscan") return ok(shown.map((key) => `${name} ${key}\n`).join(""));
    if (args[0] === "-F" && args[1] === name && known.length > 0) {
      return ok(
        ["# Host found: line 3", ...known.map((key) => `|1|salt|hash ${key}`), ""].join("\n"),
      );
    }
    return ok("", 1);
  });
  return pinnedHost({ runner, env: {} }, address, pinned);
}

describe("the repository's address (123)", () => {
  it("is read from a URL and from Git's short form", () => {
    expect(sshAddress("git@github.com:acme/shop.git")).toEqual({
      url: "ssh://git@github.com/acme/shop.git",
      host: "github.com",
      port: 22,
    });
    expect(sshAddress("ssh://git@git.example.com:2222/acme/shop.git")).toEqual({
      url: "ssh://git@git.example.com:2222/acme/shop.git",
      host: "git.example.com",
      port: 2222,
    });
    expect(sshAddress("ssh://git@git.example.com:22/acme/shop.git")?.url).toBe(at.url);
  });

  it("is refused in any other form", () => {
    for (const text of [
      "https://github.com/acme/shop.git",
      "git@github.com:acme/shop.git -oProxyCommand=x",
      "ssh://-oProxyCommand=x@host/repo",
      "git@host:a b",
      "git@host:a\nb",
      "",
    ]) {
      expect(sshAddress(text), text).toBeUndefined();
    }
  });

  it("is the Git host's to say, and a host without one is refused", async () => {
    const host = (sshUrl?: string) =>
      ({
        platform: { displayName: "Forgejo" },
        remote: { fullPath: "acme/shop" },
        client: { getRepo: async () => ({ sshUrl }) },
      }) as unknown as RepositoryHost;
    expect(await repositoryAddress(host("git@git.example.com:acme/shop.git"))).toEqual(at);
    await expect(repositoryAddress(host())).rejects.toThrow(/Forgejo names no SSH address/);
  });
});

describe("the Git host's key (123)", () => {
  const [ed, rsa, other] = ["ed", "rsa", "other"].map((name) => `ssh-ed25519 ${body(name)}`) as [
    string,
    string,
    string,
  ];

  it("is the one this computer knows already", async () => {
    expect(await pin([ed, rsa], [rsa])).toEqual({
      lines: [`git.example.com ${rsa}`],
      fingerprints: [print("rsa")],
      from: "computer",
    });
  });

  it("is the first one shown when nobody knows the host, and says so", async () => {
    expect(await pin([ed, rsa], [])).toMatchObject({
      fingerprints: [print("ed")],
      from: "scan",
    });
  });

  it("is refused when the host shows others than this computer knows", async () => {
    await expect(pin([other], [ed])).rejects.toMatchObject({
      message: expect.stringContaining(print("other")),
      hint: expect.stringContaining('ssh-keygen -R "git.example.com"'),
    });
  });

  it("stays the server's while the host still shows one of them", async () => {
    const pinned = `git.example.com ${ed}\ngit.example.com ${rsa}\n`;
    expect(await pin([rsa], [other], pinned)).toMatchObject({
      lines: [`git.example.com ${ed}`, `git.example.com ${rsa}`],
      from: "server",
    });
    // A host with a new key is looked at like any other.
    expect(await pin([other], [other], pinned)).toMatchObject({ from: "computer" });
    await expect(pin([other], [ed], pinned)).rejects.toThrow(/other SSH host keys/);
  });

  it("is named with its port, and is refused when none was shown", async () => {
    const far = { ...at, port: 2222 };
    expect((await pin([ed], [], undefined, far)).lines).toEqual([
      `[git.example.com]:2222 ${ed}`,
    ]);
    await expect(pin([], [])).rejects.toThrow(/showed this computer no SSH host key/);
  });
});
