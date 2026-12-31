// Feature 100 (T10020): the first-boot file of a server the pool creates.
import { randomBytes } from "node:crypto";
import {
  CREATED_BOOT_FIELDS,
  CREATED_BOOT_FILE,
  createdServerSetup,
} from "@opscrew/connector-ssh-host";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { IMAGES } from "../pins";
import { renderCloudInit } from "./cloud-init";
import { CREATED_BOOT_MAX_BYTES, renderCreatedServerBoot } from "./created-server";

/** A random key with a lower-case letter, an upper-case one and a digit: some have no digit. */
const key = (): string => {
  const drawn = randomBytes(32).toString("base64");
  return /[a-z]/.test(drawn) && /[A-Z]/.test(drawn) && /\d/.test(drawn) ? drawn : key();
};
const COPY_KEY = `AAAAC3NzaC1lZDI1NTE5AAAA${randomBytes(33).toString("base64").replace(/[+/]/g, "x").slice(0, 43)}`;
const NAMES = ["app", "db", "cache"];

function setupOf(names: readonly string[] = NAMES) {
  const peers = names.map((name, i) => ({
    name,
    publicKey: key(),
    endpoint: `203.0.113.${i + 1}:51824`,
    allowedIp: `10.200.4.${i + 1}/32`,
    keepalive: 25,
  }));
  const setup = createdServerSetup({
    app: "shop",
    copyPublicKey: `ssh-ed25519 ${COPY_KEY}`,
    interface: "wg-opscrew4",
    prefix: 24,
    appAddress: "10.200.4.1",
    peers,
  });
  return { setup, peers };
}

interface Config {
  users: { name: string; ssh_authorized_keys: string[] }[];
  packages: string[];
  write_files: { path: string; permissions: string; content: string }[];
  runcmd: string[][];
}
const read = (text: string) => parse(text) as Config;
const commands = (config: Config) => config.runcmd.map((words) => words.join(" "));

describe("the first-boot file of a created server", () => {
  const { setup, peers } = setupOf();
  const text = renderCreatedServerBoot(setup);
  const config = read(text);

  it("does what every server's does, but opens SSH to app only", () => {
    const every = read(renderCloudInit({ sshPublicKey: setup.keyLine, web: false }));
    expect(text.startsWith("#cloud-config\n")).toBe(true);
    expect(commands(config).filter((c) => commands(every).includes(c))).toEqual(
      commands(every).filter((c) => c !== "ufw allow 22/tcp"),
    );
    expect(commands(config).filter((c) => c.startsWith("ufw allow"))).toEqual([
      "ufw allow in on wg-opscrew4 from 10.200.4.1 to any port 22 proto tcp",
    ]);
    expect(config.packages).toEqual([...every.packages, "wireguard-tools"]);
    expect(config.write_files.slice(0, every.write_files.length)).toEqual(every.write_files);
    expect({ ...config, users: 0, packages: 0, write_files: 0, runcmd: 0 }).toEqual({
      ...every,
      users: 0,
      packages: 0,
      write_files: 0,
      runcmd: 0,
    });
  });

  it("has the network and its filter before Docker, and the app's folder after the others", () => {
    const at = (part: string) => commands(config).findIndex((c) => c.includes(part));
    expect(at("wg-quick@wg-opscrew4.service")).toBeGreaterThan(-1);
    expect(at("opscrew-network-filter@wg-opscrew4.service")).toBeLessThan(
      at("opscrew-install-docker"),
    );
    expect(at("/srv/apps/shop")).toBe(at("/srv/edge /srv/apps") + 1);
  });

  it("pulls the web copy's proxy before the server is ready, and never waits long for it", () => {
    const pulls = config.runcmd.filter((words) => words.join(" ").includes("docker pull"));
    expect(pulls).toEqual([
      [
        "sh",
        "-c",
        `test ${CREATED_BOOT_FIELDS.service} != app || timeout 120 docker pull -q ${IMAGES.kamalProxy.ref} || true`,
      ],
    ]);
    const at = (part: string) => commands(config).findIndex((c) => c.includes(part));
    expect(at("docker pull")).toBeGreaterThan(at("enable --now docker"));
    expect(at("docker pull")).toBeLessThan(at("touch /var/lib/opscrew-ready"));
  });

  it("has nobody's key but app's, and no secret but the server's own key for the network", () => {
    expect(config.users.map((user) => user.name)).toEqual(["deploy"]);
    expect(config.users.flatMap((user) => user.ssh_authorized_keys)).toEqual([setup.keyLine]);
    const own = key();
    const filled = text
      .replaceAll(CREATED_BOOT_FIELDS.privateKey, own)
      .replaceAll(CREATED_BOOT_FIELDS.boot, "b".repeat(64))
      .replaceAll(CREATED_BOOT_FIELDS.address, "10.200.4.7")
      .replaceAll(CREATED_BOOT_FIELDS.service, "app");
    // Every run of characters that could be a key, a token or a password, whatever it is for.
    const shaped = [...filled.matchAll(/[A-Za-z0-9+/=_-]{20,}/g)]
      .map(([word]) => word)
      .filter((word) => /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word));
    const known = new Set([COPY_KEY, ...peers.map((peer) => peer.publicKey), own]);
    expect(shaped.filter((word) => !known.has(word.replace(/^=/, "")))).toEqual([]);
    expect(shaped.filter((word) => word === own)).toHaveLength(1);
    for (const word of ["PASSWORD", "DATABASE_URL", "TOKEN", "BEGIN", "docker login", "ghcr.io"]) {
      expect(filled).not.toContain(word);
    }
    expect(
      config.write_files.find((f) => f.content.includes(CREATED_BOOT_FIELDS.privateKey)),
    ).toEqual(
      expect.objectContaining({ path: "/etc/wireguard/wg-opscrew4.key", permissions: "0600" }),
    );
    expect(config.write_files.find((f) => f.path === CREATED_BOOT_FILE)?.content).toBe(
      `${CREATED_BOOT_FIELDS.boot}\n`,
    );
  });

  it("is the same for the same plan, and small enough for the providers", () => {
    expect(renderCreatedServerBoot(setup)).toBe(text);
    const many = renderCreatedServerBoot(
      setupOf(Array.from({ length: 12 }, (_, i) => `s-${i}`)).setup,
    );
    expect(Buffer.byteLength(many, "utf8")).toBeLessThan(CREATED_BOOT_MAX_BYTES);
    const file = { path: "/etc/opscrew/more", mode: "0644", text: "x".repeat(8 * 1024) };
    expect(() => renderCreatedServerBoot({ ...setup, files: [...setup.files, file] })).toThrow(
      /larger than a provider takes/,
    );
  });

  it("keeps the comments of a script to two lines", () => {
    for (const { path, content } of config.write_files.filter((f) =>
      /opscrew-c|filter-/.test(f.path),
    )) {
      if (!content.startsWith("#!")) continue;
      expect([
        path,
        content
          .split("\n")
          .slice(2)
          .filter((line) => /^\s*#/.test(line)),
      ]).toEqual([path, []]);
    }
  });
});
