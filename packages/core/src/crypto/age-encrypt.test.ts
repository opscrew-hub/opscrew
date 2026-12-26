import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { ageDecryptStream, bech32Encode, generateAgeIdentity } from "./age";
import { ageEncryptTo, isX25519Recipient } from "./age-encrypt";

const open = (file: Buffer, identity: string) =>
  buffer(Readable.from([file]).pipe(ageDecryptStream(identity)));

describe("age encryption to one X25519 key", () => {
  it("is opened by that key alone, at every chunk size", async () => {
    const { identity, recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    const other = generateAgeIdentity(undefined, { postQuantum: false });
    for (const size of [0, 1, 65_536, 65_537, 200_000]) {
      const plain = randomBytes(size);
      const file = ageEncryptTo(plain, recipient);
      expect((await open(file, identity)).equals(plain), String(size)).toBe(true);
      const decrypt = ageDecryptStream(other.identity);
      const failed = new Promise((resolve) => decrypt.once("error", resolve));
      decrypt.end(file);
      expect(await failed).toMatchObject({ code: "SECRETS_KEY_REJECTED" });
    }
  });

  it("encrypts differently each time", () => {
    const { recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    const plain = Buffer.from("same");
    expect(ageEncryptTo(plain, recipient).equals(ageEncryptTo(plain, recipient))).toBe(false);
  });

  it("refuses anything else, without repeating it", () => {
    const { identity } = generateAgeIdentity(undefined, { postQuantum: false });
    // A point of low order (all zeros): the shared secret would be known to everyone.
    const zeros = bech32Encode("age", new Uint8Array(32));
    const postQuantum = bech32Encode("age1pq", new Uint8Array(1216));
    for (const text of ["", "age1", identity, postQuantum, zeros]) {
      let error: unknown;
      try {
        ageEncryptTo(Buffer.from("x"), text);
      } catch (caught) {
        error = caught;
      }
      expect(error, text.slice(0, 12)).toMatchObject({ code: "INVALID_INPUT" });
      if (text.length > 10) expect(String((error as Error).message)).not.toContain(text);
    }
    expect(isX25519Recipient(postQuantum)).toBe(false);
  });
});
