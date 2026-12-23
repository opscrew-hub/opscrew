import { createHash, createHmac } from "node:crypto";
import { OpsCrewError } from "./errors";
import type { Redactor } from "./redact";

/** Whether a key file is PuTTY's (`.ppk`, version 2 or 3), by the start of its text. */
export function isPpk(start: string): boolean {
  return /^PuTTY-User-Key-File-[23]:/.test(start);
}

function sshString(value: Buffer | string): Buffer {
  const data = typeof value === "string" ? Buffer.from(value, "latin1") : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}

/** The first `count` SSH strings (or `mpint`s) in `blob`; undefined when it ends before them. */
function sshStrings(blob: Buffer, count: number): Buffer[] | undefined {
  const values: Buffer[] = [];
  let at = 0;
  while (values.length < count) {
    if (at + 4 > blob.length) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) return undefined;
    values.push(blob.subarray(at + 4, end));
    at = end;
  }
  return values;
}

/**
 * The key's own fields in OpenSSH's private section, after its type; undefined when a blob is too
 * short for the type, and `"unsupported"` for a type OpsCrew doesn't convert.
 */
function privateFields(
  type: string,
  publicBlob: Buffer,
  privateBlob: Buffer,
): Buffer[] | "unsupported" | undefined {
  switch (type) {
    case "ssh-ed25519": {
      const [, point] = sshStrings(publicBlob, 2) ?? [];
      const [scalar] = sshStrings(privateBlob, 1) ?? [];
      if (point?.length !== 32 || scalar === undefined || scalar.length > 32) return undefined;
      // PuTTY writes the key as a little-endian number and may leave out its leading zeros.
      return [point, Buffer.concat([scalar, Buffer.alloc(32 - scalar.length), point])];
    }
    case "ssh-rsa": {
      const [, e, n] = sshStrings(publicBlob, 3) ?? [];
      const [d, p, q, inverse] = sshStrings(privateBlob, 4) ?? [];
      return e && n && d && p && q && inverse ? [n, e, d, inverse, p, q] : undefined;
    }
    case "ecdsa-sha2-nistp256":
    case "ecdsa-sha2-nistp384":
    case "ecdsa-sha2-nistp521": {
      const [, curve, point] = sshStrings(publicBlob, 3) ?? [];
      const [scalar] = sshStrings(privateBlob, 1) ?? [];
      return curve && point && scalar ? [curve, point, scalar] : undefined;
    }
    default:
      return "unsupported";
  }
}

/** An unencrypted OpenSSH private key (`openssh-key-v1`) of `type` with its private `fields`. */
function openSshKey(type: string, publicBlob: Buffer, fields: Buffer[], comment: string): string {
  // OpenSSH compares the two check numbers to know it decrypted the key. This key isn't encrypted,
  // so they come from the public key: the same key always gives the same text to redact.
  const check = createHash("sha256").update(publicBlob).digest().subarray(0, 4);
  const section = [check, check, ...[type, ...fields, comment].map(sshString)];
  const length = section.reduce((sum, part) => sum + part.length, 0);
  const padding = Buffer.from([1, 2, 3, 4, 5, 6, 7].slice(0, (8 - (length % 8)) % 8));
  const count = Buffer.from([0, 0, 0, 1]);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "latin1"),
    ...["none", "none", ""].map(sshString),
    count,
    sshString(publicBlob),
    sshString(Buffer.concat([...section, padding])),
  ]);
  const lines = body.toString("base64").match(/.{1,70}/g) ?? [];
  return [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...lines,
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
}

/** The key in a PuTTY key file, its MAC checked. */
interface PpkKey {
  type: string;
  publicBlob: Buffer;
  /** Its own fields in OpenSSH's private section. */
  fields: Buffer[];
  comment: string;
}

/**
 * The key in an unencrypted PuTTY key file (version 2 or 3; the format is in appendix C of PuTTY's
 * manual). `data` is the content of `file`, which only the errors name. The file's private lines
 * are registered with `redactor` as soon as they are read.
 * @throws OpsCrewError `INVALID_INPUT` for a file with a passphrase, a damaged one (its MAC is
 * checked), another version, or a key type OpsCrew doesn't convert. No error quotes the content.
 */
function readPpkKey(data: Buffer, file: string, redactor: Pick<Redactor, "addLiteral">): PpkKey {
  // The comment may hold any bytes, and the MAC covers them: latin1 keeps each as it is.
  const lines = data.toString("latin1").split(/\r\n|\n|\r/);
  let at = 0;
  const damaged = () =>
    new OpsCrewError("INVALID_INPUT", `The PuTTY key file ${file} is damaged. Nothing was sent.`, {
      hint: "Load it in PuTTYgen to check it, or copy it again from where you made it, then try again.",
    });
  const header = (name: string): string => {
    const line = lines[at++];
    if (line?.startsWith(`${name}: `) !== true) throw damaged();
    return line.slice(name.length + 2);
  };
  const base64Lines = (name: string): string[] => {
    const count = Number(header(name));
    const body = lines.slice(at, at + count);
    if (!Number.isInteger(count) || count < 1 || body.length !== count) throw damaged();
    at += count;
    return body;
  };

  const [, version, type] = /^PuTTY-User-Key-File-([23]): (\S+)$/.exec(lines[at++] ?? "") ?? [];
  if (version === undefined || type === undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${file} isn't a PuTTY key file OpsCrew can read.`, {
      hint: "OpsCrew reads versions 2 and 3 of PuTTY's format. In PuTTYgen, load the key, choose Conversions, Export OpenSSH key, and give OpsCrew that file's path.",
    });
  }
  const encryption = header("Encryption");
  if (encryption !== "none") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The PuTTY key file ${file} has a passphrase, and OpsCrew never asks for one. Nothing was sent.`,
      {
        hint: "For a server, load the key into your SSH agent and answer `agent` instead of the file's path. Or in PuTTYgen, load the key, clear its passphrase, choose Conversions, Export OpenSSH key, and give OpsCrew that file's path.",
      },
    );
  }
  const comment = header("Comment");
  const publicBlob = Buffer.from(base64Lines("Public-Lines").join(""), "base64");
  const privateLines = base64Lines("Private-Lines");
  for (const secret of [...privateLines, privateLines.join("")]) {
    redactor.addLiteral(secret, "ssh-key");
  }
  const privateBlob = Buffer.from(privateLines.join(""), "base64");

  const mac =
    version === "2"
      ? createHmac("sha1", createHash("sha1").update("putty-private-key-file-mac-key").digest())
      : createHmac("sha256", "");
  for (const part of [type, encryption, comment, publicBlob, privateBlob]) {
    mac.update(sshString(part));
  }
  const fields = privateFields(type, publicBlob, privateBlob);
  if (fields === "unsupported") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The PuTTY key file ${file} holds a key of the type ${type}, which OpsCrew can't use.`,
      { hint: "Use an Ed25519, RSA or ECDSA (NIST P-256, P-384 or P-521) key." },
    );
  }
  if (header("Private-MAC").toLowerCase() !== mac.digest("hex") || fields === undefined) {
    throw damaged();
  }
  return { type, publicBlob, fields, comment };
}

/**
 * The OpenSSH private key in an unencrypted PuTTY key file, always the same text for the same key
 * file. `data` is the content of `file`, which only the errors name. The file's private lines and
 * the converted text are registered with `redactor`.
 * @throws OpsCrewError `INVALID_INPUT`, as {@link readPpkKey}.
 */
export function openSshFromPpk(
  data: Buffer,
  file: string,
  redactor: Pick<Redactor, "addLiteral">,
): string {
  const { type, publicBlob, fields, comment } = readPpkKey(data, file, redactor);
  const text = openSshKey(type, publicBlob, fields, comment);
  for (const secret of [text, ...text.split("\n").filter((line) => !line.startsWith("-----"))]) {
    redactor.addLiteral(secret, "ssh-key");
  }
  return text;
}

/**
 * The public key of an unencrypted PuTTY key file, as `<type> <base64>`, once the file's MAC is
 * checked. The arguments and errors are {@link openSshFromPpk}'s.
 */
export function publicKeyFromPpk(
  data: Buffer,
  file: string,
  redactor: Pick<Redactor, "addLiteral">,
): string {
  const { type, publicBlob } = readPpkKey(data, file, redactor);
  return `${type} ${publicBlob.toString("base64")}`;
}
