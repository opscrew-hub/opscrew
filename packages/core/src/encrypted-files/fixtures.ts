/**
 * Encrypted files in the shape each tool writes them, for tests. The ciphertext is random bytes:
 * nothing here can be opened, and no value is a real secret.
 */
import { createHash } from "node:crypto";
import { generateAgeIdentity } from "../crypto/age";

/** Bytes that look random and are the same for the same `seed`. */
function bytes(seed: string, length: number): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i * 32 < length; i++) {
    parts.push(createHash("sha256").update(`${seed}:${i}`).digest());
  }
  return Buffer.concat(parts).subarray(0, length);
}
const base64 = (seed: string, length: number) => bytes(seed, length).toString("base64");

/** A value as SOPS encrypts it. */
export function sopsValue(seed: string, type = "str"): string {
  return `ENC[AES256_GCM,data:${base64(`${seed}:data`, 24)},iv:${base64(`${seed}:iv`, 32)},tag:${base64(`${seed}:tag`, 16)},type:${type}]`;
}

/** A value as dotenvx encrypts it: a public key, a nonce, a tag and the ciphertext. */
export function dotenvxValue(seed: string): string {
  return `encrypted:${Buffer.concat([Buffer.from([4]), bytes(seed, 116)]).toString("base64")}`;
}

/** An armored file age encrypted. */
export function ageArmor(seed: string): string {
  const lines = base64(seed, 144).match(/.{1,64}/g) ?? [];
  return `-----BEGIN AGE ENCRYPTED FILE-----\n${lines.join("\n")}\n-----END AGE ENCRYPTED FILE-----\n`;
}

const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;

/** What SOPS writes about a file it encrypted to an age key, with `more` on top. */
export function sopsSection(more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    age: [{ recipient, enc: ageArmor("key") }],
    lastmodified: "2026-12-01T10:00:00Z",
    mac: sopsValue("mac"),
    unencrypted_suffix: "_unencrypted",
    version: "3.13.3",
    ...more,
  };
}

/** `values` as a dotenv file SOPS encrypted; each value is written as it is given. */
export function sopsDotenv(
  values: Record<string, string>,
  more: Record<string, string> = {},
): string {
  const { age, ...rest } = sopsSection();
  const enc = ageArmor("key").replaceAll("\n", "\\n");
  const fields = {
    sops_age__list_0__map_enc: enc,
    sops_age__list_0__map_recipient: recipient,
    ...Object.fromEntries(Object.entries(rest).map(([name, value]) => [`sops_${name}`, value])),
    ...more,
  };
  return `${Object.entries({ ...values, ...fields })
    .map(([name, value]) => `${name}=${value}`)
    .join("\n")}\n`;
}

/** `lines` as a YAML file SOPS encrypted; each line is written as it is given. */
export function sopsYaml(lines: readonly string[], more: readonly string[] = []): string {
  return [
    ...lines,
    "sops:",
    "    age:",
    `        - recipient: ${recipient}`,
    "          enc: |",
    ...ageArmor("key")
      .trimEnd()
      .split("\n")
      .map((line) => `            ${line}`),
    '    lastmodified: "2026-12-01T10:00:00Z"',
    `    mac: ${sopsValue("mac")}`,
    ...(more.length === 0 ? ["    unencrypted_suffix: _unencrypted"] : more),
    "    version: 3.13.3",
    "",
  ].join("\n");
}

/** `lines` as a dotenv file dotenvx encrypted, below the header it writes. */
export function dotenvxFile(lines: readonly string[]): string {
  return [
    "#/-------------------[DOTENV_PUBLIC_KEY]--------------------/",
    "#/            public-key encryption for .env files          /",
    "#/       [how it works](https://dotenvx.com/encryption)     /",
    "#/----------------------------------------------------------/",
    `DOTENV_PUBLIC_KEY="02${bytes("public", 32).toString("hex")}"`,
    "",
    "# .env",
    ...lines,
    "",
  ].join("\n");
}

/** A blob git-crypt encrypted: its header, a nonce and the ciphertext. */
export function gitCryptBlob(seed = "blob"): Buffer {
  return Buffer.concat([Buffer.from("\0GITCRYPT\0", "latin1"), bytes(seed, 60)]);
}

/** A binary OpenPGP message to an RSA key, as git-secret's `gpg --encrypt` writes it. */
export function openPgpMessage(): Buffer {
  return Buffer.concat([Buffer.from([0x85, 0x02, 0x0c, 0x03]), bytes("pgp", 200)]);
}
