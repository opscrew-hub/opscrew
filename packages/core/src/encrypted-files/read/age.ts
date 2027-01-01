/** Opens a file age encrypted, binary or in its text form (c2sp.org/age). */
import { AGE_VERSION, ageDecryptStream } from "../../crypto/age";
import { OpsCrewError } from "../../errors";
import { damagedFile, notAKey, notEncrypted, type Reader, wrongKey } from "./problems";

const ARMOR_START = "-----BEGIN AGE ENCRYPTED FILE-----";
/** age's text form: lines of 64 characters, and a last one that is shorter or as long. */
const ARMOR =
  /^-----BEGIN AGE ENCRYPTED FILE-----\n((?:[A-Za-z0-9+/]{64}\n)*[A-Za-z0-9+/]{1,64}={0,2})\n-----END AGE ENCRYPTED FILE-----\s*$/;

/** The binary file in `content`; undefined when its text form is damaged. */
function withoutArmor(content: Buffer): Buffer | undefined {
  const text = content.toString("latin1").trimStart();
  if (!text.startsWith(ARMOR_START)) return content;
  const body = ARMOR.exec(text.replaceAll("\r\n", "\n"))?.[1]?.replaceAll("\n", "");
  if (body === undefined) return undefined;
  const bytes = Buffer.from(body, "base64");
  return bytes.toString("base64") === body ? bytes : undefined;
}

export const readAge: Reader = async ({ file, content, key }) => {
  const sealed = withoutArmor(content);
  if (sealed === undefined) throw damagedFile(file);
  if (!sealed.subarray(0, AGE_VERSION.length + 1).equals(Buffer.from(`${AGE_VERSION}\n`))) {
    throw notEncrypted(file, "age");
  }
  const parts: Buffer[] = [];
  try {
    const stream = ageDecryptStream(key.toString("utf8"));
    stream.end(sealed);
    // All of it, before any of it goes out.
    for await (const part of stream) parts.push(part as Buffer);
  } catch (error) {
    const code = error instanceof OpsCrewError ? error.code : undefined;
    if (code === "ARTIFACT_INVALID") throw damagedFile(file);
    if (code === "INVALID_INPUT") {
      throw notAKey(
        `The key file for ${file} holds no age key.`,
        "An age key is a line that starts with AGE-SECRET-KEY-1 or AGE-SECRET-KEY-PQ-1.",
      );
    }
    if (code === "SECRETS_KEY_REJECTED") {
      throw wrongKey(
        `The age key doesn't open ${file}: it isn't one of the keys the file is encrypted to.`,
        `Encrypt ${file} again with this key's public half as one of its recipients.`,
      );
    }
    throw error;
  }
  return Buffer.concat(parts);
};
