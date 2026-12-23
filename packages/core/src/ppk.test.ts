import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findExecutable,
  isPpk,
  openSshFromPpk,
  publicKeyFromPpk,
  Redactor,
  restrictPrivateKeyPermissions,
} from "./index";
import { fakePpk, PPK_KEY_TYPES, tempDir } from "./testing";

const FILE = "/home/ana/key.ppk";
const sshKeygen = findExecutable("ssh-keygen");

const convert = (text: string, redactor = new Redactor()) =>
  openSshFromPpk(Buffer.from(text, "latin1"), FILE, redactor);

/** The error converting `text` stops with, which must show none of the private lines. */
function refusal(text: string, privateLines: string[] = []) {
  try {
    convert(text);
  } catch (error) {
    const { code, message, hint } = error as { code: string; message: string; hint: string };
    for (const line of privateLines) expect(`${message} ${hint}`).not.toContain(line);
    expect(error).not.toHaveProperty("cause", expect.anything());
    return { code, message, hint };
  }
  throw new Error("The conversion did not stop.");
}

describe("isPpk (FR-9901)", () => {
  it("knows PuTTY's versions 2 and 3 by the file's start only", () => {
    expect(isPpk("PuTTY-User-Key-File-2: ssh-rsa\r\n")).toBe(true);
    expect(isPpk("PuTTY-User-Key-File-3: ssh-ed25519\n")).toBe(true);
    for (const text of [
      "",
      "-----BEGIN OPENSSH PRIVATE KEY-----\n",
      "PuTTY-User-Key-File-1: ssh-rsa\n",
      "PuTTY-User-Key-File-4: ssh-rsa\n",
      "\nPuTTY-User-Key-File-3: ssh-ed25519\n",
    ]) {
      expect(isPpk(text), text).toBe(false);
    }
  });
});

describe("openSshFromPpk (FR-9902)", () => {
  const cases = PPK_KEY_TYPES.flatMap((type) => [2, 3].map((version) => [type, version] as const));

  it.skipIf(sshKeygen === undefined).each(cases)(
    "ssh-keygen reads a converted %s key of version %i (skipped without ssh-keygen on PATH)",
    async (type, version) => {
      const ppk = fakePpk({ type, version: version as 2 | 3 });
      const file = join(await tempDir("opscrew-ppk-"), "key");
      await writeFile(file, convert(ppk.text), { mode: 0o600 });
      await restrictPrivateKeyPermissions(file);
      const read = spawnSync(sshKeygen as string, ["-y", "-f", file], { encoding: "utf8" });
      expect(read.stderr).toBe("");
      expect(read.stdout.trim().split(" ").slice(0, 2).join(" ")).toBe(ppk.publicKey);
    },
  );

  it.each(cases)("reads the public key of a %s key of version %i (FR-9909)", (type, version) => {
    const ppk = fakePpk({ type, version: version as 2 | 3 });
    const redactor = new Redactor();
    expect(publicKeyFromPpk(Buffer.from(ppk.text), FILE, redactor)).toBe(ppk.publicKey);
    expect(redactor.redact(ppk.publicKey)).toBe(ppk.publicKey);
    for (const line of ppk.privateLines.filter((text) => text.length >= 8)) {
      expect(redactor.redact(line)).not.toContain(line);
    }
    const changed = Buffer.from(ppk.text.replace("test key", "other key"));
    expect(() => publicKeyFromPpk(changed, FILE, redactor)).toThrow("is damaged");
  });

  it("pads an Ed25519 key PuTTY wrote without its leading zeros", () => {
    const seed = Buffer.concat([Buffer.alloc(30, 7), Buffer.alloc(2)]);
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const publicKey = createPublicKey(privateKey);
    const text = convert(fakePpk({ key: { privateKey, publicKey } }).text);
    const body = Buffer.from(text.replace(/-----[^-]+-----|\n/g, ""), "base64");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
    expect(body.includes(Buffer.concat([Buffer.from([0, 0, 0, 64]), seed, pub]))).toBe(true);
  });

  it("reads CRLF line ends, and gives the same text every time", () => {
    const ppk = fakePpk();
    expect(convert(ppk.text.replaceAll("\n", "\r\n"))).toBe(convert(ppk.text));
  });

  it("registers the private lines and the converted text with the redactor (FR-9905)", () => {
    const ppk = fakePpk({ type: "ecdsa-sha2-nistp521" });
    const redactor = new Redactor();
    const text = convert(ppk.text, redactor);
    for (const secret of [...ppk.privateLines, ppk.privateLines.join(""), text]) {
      expect(redactor.redact(`x ${secret} y`)).not.toContain(secret);
    }
    // One line of the converted key alone, as an error could quote it.
    for (const line of text.split("\n").filter((l) => l.length >= 8 && !l.startsWith("-----"))) {
      expect(redactor.redact(`x ${line} y`)).not.toContain(line);
    }
  });

  it("refuses a file whose MAC doesn't match as damaged", () => {
    const ppk = fakePpk({ comment: "laptop" });
    const error = refusal(ppk.text.replace("laptop", "desktop"), ppk.privateLines);
    expect(error).toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining(FILE) });
    expect(error.message).toContain("is damaged");
  });

  it("refuses a truncated file as damaged, wherever it ends", () => {
    const ppk = fakePpk();
    const lines = ppk.text.trimEnd().split("\n");
    for (let kept = 1; kept < lines.length; kept++) {
      const error = refusal(lines.slice(0, kept).join("\n"), ppk.privateLines);
      expect(error.message, `${kept} lines`).toContain("is damaged");
    }
  });

  it.each([2, 3] as const)("refuses an encrypted file of version %i (FR-9903)", (version) => {
    const ppk = fakePpk({ version, encryption: "aes256-cbc" });
    const error = refusal(ppk.text, ppk.privateLines);
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("has a passphrase");
    expect(error.hint).toContain("`agent`");
    expect(error.hint).toContain("Export OpenSSH key");
  });

  it("refuses an unknown version", () => {
    const text = fakePpk().text.replace("File-3", "File-4");
    expect(refusal(text).message).toContain("isn't a PuTTY key file OpsCrew can read");
  });

  it("refuses ssh-dss and other key types, naming the type", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const text = fakePpk({ key: { privateKey, publicKey } }).text.replace("ssh-ed25519", "ssh-dss");
    const error = refusal(text);
    expect(error.message).toContain("ssh-dss");
    expect(error.hint).toContain("Ed25519");
  });
});
