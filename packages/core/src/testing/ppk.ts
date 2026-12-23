import {
  createHash,
  createHmac,
  generateKeyPairSync,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";

/** The key types a `.ppk` file OpsCrew converts can hold. */
export const PPK_KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
] as const;

export interface FakePpkOptions {
  type?: (typeof PPK_KEY_TYPES)[number];
  /** The file format's version (default 3). */
  version?: 2 | 3;
  comment?: string;
  /** The `Encryption` header (default `none`); another one gets version 3's Argon2 lines. */
  encryption?: string;
  /** The key pair (default: a new one of `type`). */
  key?: { publicKey: KeyObject; privateKey: KeyObject };
}

/** A PuTTY private key file made for one test. */
export interface FakePpk {
  /** The file's text. */
  text: string;
  /** Its public key as `ssh-keygen -y` prints it, without a comment: `<type> <base64>`. */
  publicKey: string;
  /** The file's private lines, which must never be shown. */
  privateLines: string[];
}

function sshString(value: Buffer | string): Buffer {
  const data = Buffer.from(value as string, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}

function strip(value: Buffer, end: "start" | "end"): Buffer {
  let out = value;
  while (out.length > 0 && out.at(end === "start" ? 0 : -1) === 0) {
    out = end === "start" ? out.subarray(1) : out.subarray(0, -1);
  }
  return out;
}

/** An SSH `mpint` of an unsigned big-endian number. */
function mpint(value: string | undefined): Buffer {
  const data = strip(Buffer.from(value ?? "", "base64url"), "start");
  return sshString((data[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.alloc(1), data]) : data);
}

function newKey(type: string): { publicKey: KeyObject; privateKey: KeyObject } {
  if (type === "ssh-ed25519") return generateKeyPairSync("ed25519");
  if (type === "ssh-rsa") return generateKeyPairSync("rsa", { modulusLength: 2048 });
  return generateKeyPairSync("ec", { namedCurve: `P-${type.slice(-3)}` });
}

/** The public and private blobs PuTTY writes for a key of `type`. */
function blobs(type: string, jwk: JsonWebKey): [Buffer, Buffer] {
  if (type === "ssh-ed25519") {
    // PuTTY writes the private key as a little-endian number, without its leading zeros.
    return [
      Buffer.concat([sshString(type), sshString(Buffer.from(jwk.x ?? "", "base64url"))]),
      sshString(strip(Buffer.from(jwk.d ?? "", "base64url"), "end")),
    ];
  }
  if (type === "ssh-rsa") {
    return [
      Buffer.concat([sshString(type), mpint(jwk.e), mpint(jwk.n)]),
      Buffer.concat([mpint(jwk.d), mpint(jwk.p), mpint(jwk.q), mpint(jwk.qi)]),
    ];
  }
  const point = [jwk.x, jwk.y].map((part) => Buffer.from(part ?? "", "base64url"));
  return [
    Buffer.concat([
      sshString(type),
      sshString(type.slice("ecdsa-sha2-".length)),
      sshString(Buffer.concat([Buffer.from([4]), ...point])),
    ]),
    mpint(jwk.d),
  ];
}

const lines64 = (blob: Buffer) => blob.toString("base64").match(/.{1,64}/g) ?? [];

/**
 * A PuTTY private key file (`.ppk`) with a new key, written as PuTTY's manual describes the format
 * (appendix C), so no key file is committed. With another `encryption` than `none` its private
 * lines aren't encrypted: only the headers say so.
 */
export function fakePpk(options: FakePpkOptions = {}): FakePpk {
  const { type = "ssh-ed25519", version = 3, comment = "test key", encryption = "none" } = options;
  const { privateKey } = options.key ?? newKey(type);
  const [publicBlob, privateBlob] = blobs(type, privateKey.export({ format: "jwk" }));
  const macKey =
    version === 2 ? createHash("sha1").update("putty-private-key-file-mac-key").digest() : "";
  const mac = createHmac(version === 2 ? "sha1" : "sha256", macKey);
  for (const part of [type, encryption, comment, publicBlob, privateBlob]) {
    mac.update(sshString(part));
  }
  const privateLines = lines64(privateBlob);
  const text = [
    `PuTTY-User-Key-File-${version}: ${type}`,
    `Encryption: ${encryption}`,
    `Comment: ${comment}`,
    `Public-Lines: ${lines64(publicBlob).length}`,
    ...lines64(publicBlob),
    ...(version === 3 && encryption !== "none"
      ? [
          "Key-Derivation: Argon2id",
          "Argon2-Memory: 8192",
          "Argon2-Passes: 13",
          "Argon2-Parallelism: 1",
          "Argon2-Salt: 00112233445566778899aabbccddeeff",
        ]
      : []),
    `Private-Lines: ${privateLines.length}`,
    ...privateLines,
    `Private-MAC: ${mac.digest("hex")}`,
    "",
  ].join("\n");
  return { text, publicKey: `${type} ${publicBlob.toString("base64")}`, privateLines };
}
