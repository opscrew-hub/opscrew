/**
 * Encrypted files in the shape each tool writes them, for tests. No value is a real secret. The
 * ciphertext is random bytes that nothing opens, but for what {@link sealDotenvx} and
 * {@link sealGitCrypt} encrypt with a key made in the test.
 */
import {
  createCipheriv,
  createECDH,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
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

/** secp256k1's points, for the shared one: of that Node gives only the x. */
const FIELD = 2n ** 256n - 2n ** 32n - 977n;
type Point = readonly [x: bigint, y: bigint];
const mod = (n: bigint) => ((n % FIELD) + FIELD) % FIELD;

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = mod(base);
  for (let bits = exponent; bits > 0n; bits >>= 1n) {
    if (bits & 1n) result = mod(result * square);
    square = mod(square * square);
  }
  return result;
}

function add(a: Point | undefined, b: Point): Point {
  if (a === undefined) return b;
  const slope =
    a[0] === b[0]
      ? mod(3n * a[0] * a[0] * power(2n * a[1], FIELD - 2n))
      : mod((b[1] - a[1]) * power(b[0] - a[0], FIELD - 2n));
  const x = mod(slope * slope - a[0] - b[0]);
  return [x, mod(slope * (a[0] - x) - a[1])];
}

const numberOf = (bytes: Buffer) => BigInt(`0x${bytes.toString("hex")}`);
const bytesOf = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

/** `scalar` times the point `publicKey` (65 bytes), as 65 bytes. */
function multiply(publicKey: Buffer, scalar: Buffer): Buffer {
  let double: Point = [numberOf(publicKey.subarray(1, 33)), numberOf(publicKey.subarray(33))];
  let sum: Point | undefined;
  for (let bits = numberOf(scalar); bits > 0n; bits >>= 1n) {
    if (bits & 1n) sum = add(sum, double);
    double = add(double, double);
  }
  const [x, y] = sum ?? [0n, 0n];
  return Buffer.concat([Buffer.from([4]), bytesOf(x), bytesOf(y)]);
}

/** A dotenvx key pair, both halves in hex as dotenvx writes them. */
export function dotenvxKeyPair(): { privateKey: string; publicKey: string } {
  const ecdh = createECDH("secp256k1");
  const publicKey = ecdh.generateKeys("hex", "compressed");
  return { privateKey: ecdh.getPrivateKey("hex").padStart(64, "0"), publicKey };
}

/** `value` encrypted to the private key's pair as `@dotenvx/primitives` 3.3.1 does it. */
export function sealDotenvx(
  privateKey: string,
  value: string,
  options: {
    /** The shared point's x starts with a zero byte, as one in 256 does. */
    zeroFirst?: boolean;
  } = {},
): string {
  const reader = createECDH("secp256k1");
  reader.setPrivateKey(privateKey, "hex");
  const ephemeral = createECDH("secp256k1");
  let sender = ephemeral.generateKeys();
  while (options.zeroFirst === true && reader.computeSecret(sender)[0] !== 0) {
    sender = ephemeral.generateKeys();
  }
  const shared = multiply(reader.getPublicKey(), ephemeral.getPrivateKey());
  const key = hkdfSync("sha256", Buffer.concat([sender, shared]), "", "", 32);
  const nonce = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), nonce);
  const sealed = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `encrypted:${Buffer.concat([sender, nonce, cipher.getAuthTag(), sealed]).toString("base64")}`;
}

/** A git-crypt key file, as `git-crypt export-key` writes it, and its two keys. */
export function gitCryptKey(): { file: Buffer; aes: Buffer; hmac: Buffer } {
  const aes = randomBytes(32);
  const hmac = randomBytes(64);
  const number = (n: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(n);
    return bytes;
  };
  const field = (id: number, value: Buffer) =>
    Buffer.concat([number(id), number(value.length), value]);
  const file = Buffer.concat([
    Buffer.from("\0GITCRYPTKEY", "latin1"),
    number(2),
    number(0),
    field(1, number(0)),
    field(3, aes),
    field(5, hmac),
    number(0),
  ]);
  return { file, aes, hmac };
}

/** `plain` as `git-crypt clean` encrypts it. */
export function sealGitCrypt(key: { aes: Buffer; hmac: Buffer }, plain: Buffer): Buffer {
  const nonce = createHmac("sha1", key.hmac).update(plain).digest().subarray(0, 12);
  const cipher = createCipheriv("aes-256-ctr", key.aes, Buffer.concat([nonce, Buffer.alloc(4)]));
  return Buffer.concat([
    Buffer.from("\0GITCRYPT\0", "latin1"),
    nonce,
    cipher.update(plain),
    cipher.final(),
  ]);
}
