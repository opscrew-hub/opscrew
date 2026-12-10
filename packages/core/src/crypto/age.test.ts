import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { ageEncrypt } from "../testing/age";
import { fakeSecret } from "../testing/fake-secrets";
import {
  AGE_IDENTITY_LINE,
  ageDecryptStream,
  ageIdentities,
  ageKeyKind,
  agePostQuantumAvailable,
  agePostQuantumDefault,
  ageRecipientOf,
  bech32Decode,
  bech32Encode,
  generateAgeIdentity,
  isAgeIdentity,
  isAgeRecipient,
  shortAgeRecipient,
} from "./age";

// age's published X25519 test key (FiloSottile/age cmd/age/testdata/x25519.txt and the C2SP age
// test kit's x25519 vectors). The identity is kept as its 32 bytes and the SHA-256 of its text, so
// no identity-shaped string is committed.
const VECTOR = {
  scalar: "ca1626252c53cf1a4dc46695e7fcc46594cb4ccadedb6712dfda0753f3ae355e",
  identitySha256: "73e7976d91fdc8fc6ebae532145ef31045826ee3ff8f5b41426fef0326f58f38",
  recipient: "age1xmwwc06ly3ee5rytxm9mflaz2u56jjj36s0mypdrwsvlul66mv4q47ryef",
};

// The age spec's example MLKEM768-X25519 key (c2sp.org/age). The identity is kept as its 32 bytes
// and the SHA-256 of its text, the 1,959-character recipient as its SHA-256 and length.
const PQ_VECTOR = {
  seed: "31bda90fbf9fccdde5cfc0ed5a0378c5ea67ea193d7938b03b8c5dabb9a67de3",
  identitySha256: "20b2864707ce45afd97a00f6a669ae4d5814ffe321f56d3926412582a2306ce6",
  recipientSha256: "a091dd7e0ee9d62b75173dcc98441a0424baa941e66a8776e570a4ae60ff61ea",
  recipientLength: 1959,
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const fromVector = () => Buffer.from(VECTOR.scalar, "hex");
const hybrid = it.skipIf(!agePostQuantumAvailable());
const needs = "(needs Node.js 24.15 or later)";
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

/**
 * A fresh `./age` on a runtime whose crypto has no `'raw-seed'` key format, as on Node.js 22, so
 * its probe finds no post-quantum support. `rawSeed` counts the probe's tries.
 */
async function withoutPostQuantum() {
  const rawSeed = vi.fn();
  vi.resetModules();
  vi.doMock("node:crypto", async (importOriginal) => {
    const crypto = await importOriginal<typeof import("node:crypto")>();
    return {
      ...crypto,
      createPrivateKey: (input: Parameters<typeof crypto.createPrivateKey>[0]) => {
        if ((input as { format?: string }).format === "raw-seed") {
          rawSeed();
          throw new TypeError("Invalid key format");
        }
        return crypto.createPrivateKey(input);
      },
    };
  });
  try {
    return { age: await import("./age"), rawSeed };
  } finally {
    vi.doUnmock("node:crypto");
    vi.resetModules();
  }
}

/** The text an error thrown by `run` prints, and its code. */
function failure(run: () => unknown): { text: string; code?: string; hint?: string } {
  try {
    run();
  } catch (error) {
    const { code, hint } = error as { code?: string; hint?: string };
    return { text: `${String(error)} ${hint ?? ""}`, code, hint };
  }
  return { text: "" };
}

/** A string that has the form of the key `hrp` names, from `bytes` random bytes. */
const shaped = (hrp: string, bytes: number) => bech32Encode(hrp, randomBytes(bytes));
/** `text` with its last character (part of the checksum) changed. */
const badChecksum = (text: string) => {
  const other = text.slice(-1).toLowerCase() === "q" ? "p" : "q";
  return `${text.slice(0, -1)}${text === text.toUpperCase() ? other.toUpperCase() : other}`;
};

describe("Bech32", () => {
  it("accepts BIP 173's valid strings and rejects its invalid ones", () => {
    for (const valid of [
      "A12UEL5L",
      "a12uel5l",
      "abcdef1qpzry9x8gf2tvdw0s3jn54khce6mua7lmqqqxw",
      "split1checkupstagehandshakeupstreamerranterredcaperred2y9e3w",
      "?1ezyfcl",
    ]) {
      const decoded = bech32Decode(valid);
      expect(decoded, valid).toBeDefined();
      expect(bech32Encode(decoded?.hrp ?? "", decoded?.bytes ?? new Uint8Array())).toBe(
        valid.toLowerCase(),
      );
    }
    for (const invalid of [
      "pzry9x0s0muk",
      "1pzry9x0s0muk",
      "x1b4n0q5v",
      "li1dgmt3",
      "A1G7SGD8",
      "a12UEL5L",
    ]) {
      expect(bech32Decode(invalid), invalid).toBeUndefined();
    }
  });
});

describe("age keys", () => {
  it("matches age's published X25519 test key", () => {
    const { identity, recipient } = generateAgeIdentity(fromVector, { postQuantum: false });
    expect(recipient).toBe(VECTOR.recipient);
    expect(sha256(identity)).toBe(VECTOR.identitySha256);
    expect(ageRecipientOf(identity)).toBe(VECTOR.recipient);
    expect(ageRecipientOf(`${identity}\n`)).toBe(VECTOR.recipient);
  });

  hybrid(`matches the age spec's example post-quantum key (SC-7801) ${needs}`, () => {
    const seed = () => Buffer.from(PQ_VECTOR.seed, "hex");
    const { identity, recipient } = generateAgeIdentity(seed, { postQuantum: true });
    expect(recipient.length).toBe(PQ_VECTOR.recipientLength);
    expect(sha256(recipient)).toBe(PQ_VECTOR.recipientSha256);
    expect(identity.length).toBe(77);
    expect(sha256(identity)).toBe(PQ_VECTOR.identitySha256);
    expect(ageRecipientOf(identity)).toBe(recipient);
    expect(ageRecipientOf(` ${identity}\r\n`)).toBe(recipient);
  });

  it("generates a legacy upper-case identity and lower-case recipient that belong together", () => {
    const first = generateAgeIdentity(undefined, { postQuantum: false });
    const second = generateAgeIdentity(undefined, { postQuantum: false });
    expect(first.identity).toMatch(/^AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}$/);
    expect(first.recipient).toMatch(/^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
    expect(ageRecipientOf(first.identity)).toBe(first.recipient);
    expect(isAgeRecipient(first.recipient)).toBe(true);
    expect(ageKeyKind(first.identity)).toBe("legacy");
    expect(ageKeyKind(first.recipient)).toBe("legacy");
    expect(second.identity).not.toBe(first.identity);
  });

  hybrid(`generates a post-quantum identity and recipient that belong together ${needs}`, () => {
    const first = generateAgeIdentity(undefined, { postQuantum: true });
    const second = generateAgeIdentity(undefined, { postQuantum: true });
    expect(first.identity).toMatch(/^AGE-SECRET-KEY-PQ-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}$/);
    expect(first.identity.length).toBe(77);
    expect(first.recipient).toMatch(/^age1pq1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{1952}$/);
    expect(ageRecipientOf(first.identity)).toBe(first.recipient);
    expect(isAgeRecipient(first.recipient)).toBe(true);
    expect(isAgeIdentity(first.identity)).toBe(true);
    expect(ageKeyKind(first.identity)).toBe("post-quantum");
    expect(ageKeyKind(first.recipient)).toBe("post-quantum");
    expect(second.identity).not.toBe(first.identity);
  });

  it("makes legacy keys unless asked, until every reader takes post-quantum ones (design 1)", () => {
    expect(agePostQuantumDefault()).toBe(false);
    const { identity, recipient } = generateAgeIdentity();
    expect(ageKeyKind(identity)).toBe("legacy");
    expect(ageKeyKind(recipient)).toBe("legacy");
  });

  it.skipIf(major < 24 || (major === 24 && minor < 15))(
    "finds post-quantum support on Node.js 24.15 or later",
    () => {
      expect(agePostQuantumAvailable()).toBe(true);
    },
  );

  it("on a Node.js without post-quantum support, refuses to make or derive a hybrid key", async () => {
    const { age, rawSeed } = await withoutPostQuantum();
    expect(age.agePostQuantumAvailable()).toBe(false);
    expect(age.agePostQuantumAvailable()).toBe(false);
    // The probe ran once; its answer is kept.
    expect(rawSeed).toHaveBeenCalledTimes(1);

    const make = failure(() => age.generateAgeIdentity(undefined, { postQuantum: true }));
    expect(make.code).toBe("PHASE_PRECONDITION");
    expect(make.text).toMatch(/Node\.js 24\.15/);

    const pqIdentity = shaped("age-secret-key-pq-", 32).toUpperCase();
    const derive = failure(() => age.ageRecipientOf(pqIdentity));
    expect(derive.code).toBe("PHASE_PRECONDITION");
    expect(derive.text).toMatch(/Node\.js 24\.15/);
    expect(derive.text).not.toContain(pqIdentity.slice(19, 40));

    // The legacy kind still works there.
    const legacy = age.generateAgeIdentity(fromVector, { postQuantum: false });
    expect(legacy.recipient).toBe(VECTOR.recipient);
    expect(age.ageKeyKind(age.generateAgeIdentity().recipient)).toBe("legacy");
  });

  it("refuses a text that is not an identity, without repeating it", () => {
    const { identity, recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    const mixed = `${identity.slice(0, 20)}${identity.slice(20).toLowerCase()}`;
    const changed = badChecksum(identity);
    const pqChanged = badChecksum(shaped("age-secret-key-pq-", 32).toUpperCase());
    for (const bad of [recipient, mixed, identity.toLowerCase(), changed, pqChanged, ""]) {
      const { text, code, hint } = failure(() => ageRecipientOf(bad));
      expect(text).toMatch(/not an age identity/);
      expect(code).toBe("INVALID_INPUT");
      expect(hint).toContain("AGE-SECRET-KEY-PQ-1");
      expect(hint).toContain("AGE-SECRET-KEY-1");
      if (bad !== "") expect(text).not.toContain(bad.slice(19, 40));
    }
  });
});

describe("age key forms", () => {
  const legacyIdentity = shaped("age-secret-key-", 32).toUpperCase();
  const pqIdentity = shaped("age-secret-key-pq-", 32).toUpperCase();
  const legacyRecipient = shaped("age", 32);
  const pqRecipient = shaped("age1pq", 1216);
  const mixed = (text: string) => `${text.slice(0, 30)}${text.slice(30).toUpperCase()}`;
  const upper = (text: string) => text.toUpperCase();

  /** Every case: the text, and what `ageKeyKind`, `isAgeIdentity` and `isAgeRecipient` say. */
  const cases: [string, string, "post-quantum" | "legacy" | undefined, boolean, boolean][] = [
    ["legacy identity", legacyIdentity, "legacy", true, false],
    ["post-quantum identity", pqIdentity, "post-quantum", true, false],
    ["legacy recipient", legacyRecipient, "legacy", false, true],
    ["post-quantum recipient", pqRecipient, "post-quantum", false, true],
    ["lower-case legacy identity", legacyIdentity.toLowerCase(), undefined, false, false],
    ["lower-case post-quantum identity", pqIdentity.toLowerCase(), undefined, false, false],
    ["upper-case legacy recipient", legacyRecipient.toUpperCase(), undefined, false, false],
    ["upper-case post-quantum recipient", pqRecipient.toUpperCase(), undefined, false, false],
    ["mixed-case legacy recipient", mixed(legacyRecipient), undefined, false, false],
    ["mixed-case post-quantum recipient", mixed(pqRecipient), undefined, false, false],
    ["mixed-case post-quantum identity", mixed(pqIdentity.toLowerCase()), undefined, false, false],
    ["bad checksum, legacy identity", badChecksum(legacyIdentity), undefined, false, false],
    ["bad checksum, post-quantum identity", badChecksum(pqIdentity), undefined, false, false],
    ["bad checksum, legacy recipient", badChecksum(legacyRecipient), undefined, false, false],
    ["bad checksum, post-quantum recipient", badChecksum(pqRecipient), undefined, false, false],
    ["wrong HRP", shaped("ssh", 32), undefined, false, false],
    [
      "wrong HRP, identity",
      shaped("age-secret-key-xx-", 32).toUpperCase(),
      undefined,
      false,
      false,
    ],
    ["post-quantum recipient of 1,215 bytes", shaped("age1pq", 1215), undefined, false, false],
    ["post-quantum recipient of 1,217 bytes", shaped("age1pq", 1217), undefined, false, false],
    ["post-quantum HRP with 32 bytes", shaped("age1pq", 32), undefined, false, false],
    ["legacy HRP with 1,216 bytes", shaped("age", 1216), undefined, false, false],
    ["legacy recipient of 31 bytes", shaped("age", 31), undefined, false, false],
    ["legacy recipient of 33 bytes", shaped("age", 33), undefined, false, false],
    ["legacy identity of 31 bytes", upper(shaped("age-secret-key-", 31)), undefined, false, false],
    ["legacy identity of 33 bytes", upper(shaped("age-secret-key-", 33)), undefined, false, false],
    [
      "hybrid identity of 33 bytes",
      upper(shaped("age-secret-key-pq-", 33)),
      undefined,
      false,
      false,
    ],
    ["leading space", ` ${pqRecipient}`, undefined, false, false],
    ["trailing space", `${legacyIdentity} `, undefined, false, false],
    ["trailing newline", `${pqIdentity}\n`, undefined, false, false],
    ["the HRP alone", "age1", undefined, false, false],
    ["empty", "", undefined, false, false],
  ];

  const check = (forms: {
    ageKeyKind: typeof ageKeyKind;
    isAgeIdentity: typeof isAgeIdentity;
    isAgeRecipient: typeof isAgeRecipient;
  }) => {
    for (const [name, text, kind, identity, recipient] of cases) {
      expect(forms.ageKeyKind(text), name).toBe(kind);
      expect(forms.isAgeIdentity(text), name).toBe(identity);
      expect(forms.isAgeRecipient(text), name).toBe(recipient);
    }
  };

  it("knows both kinds of identity and recipient by form, and refuses everything else", () => {
    check({ ageKeyKind, isAgeIdentity, isAgeRecipient });
  });

  it("decides by form alone, on a Node.js without post-quantum support too", async () => {
    const { age } = await withoutPostQuantum();
    expect(age.agePostQuantumAvailable()).toBe(false);
    check(age);
  });

  it("lists every identity of a key text, both kinds, skipping comments and blank lines", () => {
    const keyFile = [
      "# created: 2026-12-10T00:00:00Z",
      `# public key: ${legacyRecipient}`,
      legacyIdentity,
      "",
      `# public key: ${pqRecipient}`,
      `  ${pqIdentity}  `,
      "",
    ];
    expect(ageIdentities(keyFile.join("\n"))).toEqual([legacyIdentity, pqIdentity]);
    expect(ageIdentities(keyFile.join("\r\n"))).toEqual([legacyIdentity, pqIdentity]);
    expect(ageIdentities(pqIdentity)).toEqual([pqIdentity]);
    expect(ageIdentities(`${legacyIdentity}\r\n`)).toEqual([legacyIdentity]);
  });

  it("refuses a key text with a bad identity line or none, without repeating it", () => {
    const damaged = badChecksum(pqIdentity);
    for (const bad of [
      `${legacyIdentity}\n${damaged}\n`,
      `# public key: ${pqRecipient}\n${damaged}`,
      pqRecipient,
      legacyIdentity.toLowerCase(),
      "# just a comment\n",
      "",
    ]) {
      const { text, code, hint } = failure(() => ageIdentities(bad));
      expect(text, bad.slice(0, 30)).toMatch(/not an age identity/);
      expect(code).toBe("INVALID_INPUT");
      expect(hint).toContain("AGE-SECRET-KEY-PQ-1");
      expect(hint).toContain("AGE-SECRET-KEY-1");
      expect(text).not.toContain(damaged.slice(19, 40));
      expect(text).not.toContain(legacyIdentity.slice(16, 40));
      expect(text).not.toContain(pqRecipient.slice(7, 30));
    }
  });

  it("shortens a post-quantum recipient to its first 17 and last 8 characters", () => {
    expect(shortAgeRecipient(pqRecipient)).toBe(
      `${pqRecipient.slice(0, 17)}…${pqRecipient.slice(-8)}`,
    );
    expect(shortAgeRecipient(pqRecipient)).toHaveLength(26);
    expect(shortAgeRecipient(pqRecipient)).not.toContain(pqRecipient.slice(0, 18));
    expect(shortAgeRecipient(legacyRecipient)).toBe(legacyRecipient);
    expect(shortAgeRecipient(VECTOR.recipient)).toBe(VECTOR.recipient);
  });
});

/** `encrypted` through {@link ageDecryptStream}, written in `piece`-byte writes. */
async function decrypt(encrypted: Buffer, identity: string, piece = 1000): Promise<Buffer> {
  const pieces = function* () {
    for (let at = 0; at < encrypted.length; at += piece) yield encrypted.subarray(at, at + piece);
  };
  const out = ageDecryptStream(identity);
  const [read] = await Promise.all([buffer(out), pipeline(Readable.from(pieces()), out)]);
  return read;
}

/** The error {@link decrypt} fails with. */
async function refusal(encrypted: Buffer, identity: string): Promise<{ code?: string }> {
  return decrypt(encrypted, identity).then(
    () => ({ code: "none" }),
    (error: { code?: string }) => error,
  );
}

describe("AGE_IDENTITY_LINE", () => {
  it("knows a legacy and a post-quantum identity, and nothing else that starts alike", () => {
    expect(AGE_IDENTITY_LINE.test(fakeSecret("age"))).toBe(true);
    expect(AGE_IDENTITY_LINE.test(fakeSecret("age-pq"))).toBe(true);
    expect(AGE_IDENTITY_LINE.test("AGE-SECRET-KEY-OTHER")).toBe(false);
    expect(AGE_IDENTITY_LINE.test(`# public key: ${VECTOR.recipient}`)).toBe(false);
  });
});

describe("age decryption", () => {
  const sizes = [0, 1, 65_535, 65_536, 65_537, 3 * 65_536, 3 * 65_536 + 100];

  it("opens what age's format encrypts to a key generated here, streaming every size whole", async () => {
    const { identity, recipient } = generateAgeIdentity();
    const other = generateAgeIdentity().recipient;
    for (const size of sizes) {
      const plain = randomBytes(size);
      const encrypted = ageEncrypt(plain, [other, recipient]);
      expect((await decrypt(encrypted, identity)).equals(plain), String(size)).toBe(true);
      expect((await decrypt(encrypted, `${identity}\n`, 70_000)).equals(plain)).toBe(true);
    }
    // An age key file's text, as age-keygen writes it.
    const keyFile = `# created: 2026-11-07T00:00:00Z\r\n# public key: ${recipient}\r\n${identity}\r\n`;
    const plain = randomBytes(10);
    expect((await decrypt(ageEncrypt(plain, [recipient]), keyFile)).equals(plain)).toBe(true);
  });

  it("refuses a file not encrypted to the key, without its identity in the message", async () => {
    const { identity } = generateAgeIdentity();
    const encrypted = ageEncrypt(randomBytes(100), [generateAgeIdentity().recipient]);
    const error = (await refusal(encrypted, identity)) as { code?: string; message?: string };
    expect(error.code).toBe("SECRETS_KEY_REJECTED");
    expect(error.message).not.toContain(identity.slice(16));
  });

  it("refuses a changed chunk, a changed header, a truncated file and added bytes", async () => {
    const { identity, recipient } = generateAgeIdentity();
    const plain = randomBytes(3 * 65_536 + 100);
    const encrypted = ageEncrypt(plain, [recipient]);
    const headerEnd = encrypted.indexOf("\n", encrypted.indexOf("\n--- ") + 1) + 1;
    const flip = (at: number) => {
      const copy = Buffer.from(encrypted);
      copy[at] = (copy[at] as number) ^ 1;
      return copy;
    };
    const firstChunk = headerEnd + 16;
    for (const bad of [
      flip(firstChunk + 10),
      flip(encrypted.length - 1),
      // Another version, and a stanza added: the header's MAC covers every stanza.
      Buffer.concat([
        Buffer.from(
          encrypted
            .subarray(0, headerEnd)
            .toString()
            .replace("age-encryption.org/v1", "age-encryption.org/v2"),
        ),
        encrypted.subarray(headerEnd),
      ]),
      Buffer.concat([
        Buffer.from(encrypted.subarray(0, headerEnd).toString().replace("\n---", "\n-> x\n\n---")),
        encrypted.subarray(headerEnd),
      ]),
      encrypted.subarray(0, firstChunk + 2 * 65_552),
      encrypted.subarray(0, encrypted.length - 5),
      encrypted.subarray(0, headerEnd - 3),
      Buffer.concat([encrypted, Buffer.from("more")]),
    ]) {
      const error = await refusal(bad, identity);
      expect(error.code).toBe("ARTIFACT_INVALID");
    }
    // A changed MAC itself.
    const macAt = encrypted.indexOf("\n--- ") + 6;
    const changedMac = Buffer.from(encrypted);
    changedMac[macAt] = changedMac[macAt] === 65 ? 66 : 65;
    expect((await refusal(changedMac, identity)).code).toBe("ARTIFACT_INVALID");
  });

  it("writes nothing of a chunk whose tag doesn't check", async () => {
    const { identity, recipient } = generateAgeIdentity();
    const encrypted = ageEncrypt(randomBytes(2 * 65_536 + 7), [recipient]);
    const headerEnd = encrypted.indexOf("\n", encrypted.indexOf("\n--- ") + 1) + 1;
    const bad = Buffer.from(encrypted);
    const second = headerEnd + 16 + 65_552 + 3;
    bad[second] = (bad[second] as number) ^ 1;
    const out = ageDecryptStream(identity);
    const written: Buffer[] = [];
    out.on("data", (data: Buffer) => written.push(data));
    await expect(pipeline(Readable.from([bad]), out)).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
    });
    expect(Buffer.concat(written).length).toBe(65_536);
  });

  it("refuses an identity that is not one at once", () => {
    expect(() => ageDecryptStream(generateAgeIdentity().recipient)).toThrow(/not an age identity/);
    expect(() => ageEncrypt(Buffer.from("x"), [generateAgeIdentity().identity])).toThrow(
      /not an age recipient/,
    );
  });
});
