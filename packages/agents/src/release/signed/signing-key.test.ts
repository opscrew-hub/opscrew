// Feature 123, FR-12314: real Git and ssh-keygen find the key, sign with it and check it as the server does.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestFolder, testFolder } from "../../publish/__fixtures__/repo";
import { createTestPhaseDeps, type TestPhaseDeps } from "../../testing";
import { needsTouch, testSignature } from "./signing-key";

const real = new NodeCommandRunner();
let folder: TestFolder;
let deps: TestPhaseDeps;
/** The public keys by name, and each one's fingerprint by `<name>.print`. */
const publicKeys: Record<string, string> = {};

beforeAll(async () => {
  folder = await testFolder({ "a.txt": "a\n" });
  await folder.git(["init", "-q"]);
  deps = await createTestPhaseDeps({ root: folder.root, env: folder.env, runner: real });
  deps = { ...deps, terminal: real };
  for (const name of ["laptop", "other"]) {
    const made = await real.run(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(folder.outside, name)],
      { env: folder.env },
    );
    expect(made.stderr).toBe("");
    const shown = await real.run("ssh-keygen", ["-lf", join(folder.outside, `${name}.pub`)]);
    publicKeys[`${name}.print`] = shown.stdout.split(" ")[1] ?? "";
    const line = await readFile(join(folder.outside, `${name}.pub`), "utf8");
    publicKeys[name] = line.trim().split(" ").slice(0, 2).join(" ");
  }
}, 60_000);
afterAll(() => rm(folder.outside, { recursive: true, force: true, maxRetries: 5 }));

const key = (name: string) => ({ name, publicKey: publicKeys[name] ?? "" });
const signWith = async (name: string) => {
  await folder.git(["config", "gpg.format", "ssh"]);
  await folder.git(["config", "user.signingkey", join(folder.outside, `${name}.pub`)]);
};

describe("the key Git signs with (123)", () => {
  it("explains how to make one, a key that needs a touch first, when Git signs with none", async () => {
    await expect(testSignature(deps, [key("laptop")])).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("doesn't sign with an SSH key"),
      hint: expect.stringMatching(/ed25519-sk[\s\S]+gpg.format ssh[\s\S]+user.signingkey/),
    });
  });

  it("is found in the signature, and passes the server's check by its name in the plan", async () => {
    await signWith("laptop");
    expect(await testSignature(deps, [key("other"), key("laptop")])).toEqual({
      name: "laptop",
      publicKey: publicKeys.laptop,
      fingerprint: publicKeys["laptop.print"],
    });
    // The project has no trace of it.
    expect(await folder.git(["tag"])).toBe("");
  });

  it("has no name when the plan doesn't list it", async () => {
    await signWith("other");
    expect(await testSignature(deps, [key("laptop")])).toEqual({
      publicKey: publicKeys.other,
      fingerprint: publicKeys["other.print"],
    });
  });

  it("says why there is no signature", async () => {
    await signWith("missing");
    await expect(testSignature(deps, [])).rejects.toMatchObject({
      message: expect.stringMatching(/couldn't sign a test tag: .+Nothing was changed/s),
    });
    await signWith("laptop");
    const asleep: CommandRunner = {
      run: async () => ({ exitCode: 124, stdout: "", stderr: "", timedOut: true }),
    };
    await expect(testSignature({ ...deps, terminal: asleep }, [])).rejects.toMatchObject({
      message: expect.stringContaining("waited 3 minutes"),
    });
  });

  it("signs where Git may ask for a passphrase, and nowhere else", async () => {
    await signWith("laptop");
    const asked: string[][] = [];
    const terminal: CommandRunner = {
      run: (command, args, options) => {
        asked.push([...args]);
        return real.run(command, args, options);
      },
    };
    await testSignature({ ...deps, terminal }, [key("laptop")]);
    expect(asked.map((args) => args.slice(1, 3))).toEqual([["tag", "-s"]]);
  });

  it("knows a security key by its kind", () => {
    expect(needsTouch("sk-ssh-ed25519@openssh.com AAAA")).toBe(true);
    expect(needsTouch("ssh-ed25519 AAAA")).toBe(false);
  });
});
