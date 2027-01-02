import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { ageEncrypt } from "../testing/age";
import { fakeSecret } from "../testing/fake-secrets";
import {
  AGE_IDENTITY_LINE,
  type AgeKeyKind,
  ageDecryptStream,
  ageHeaderFor,
  ageIdentities,
  ageKeyKind,
  agePostQuantumAvailable,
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

  it("makes post-quantum keys unless asked, whenever this Node.js can (design 1)", () => {
    const postQuantum = agePostQuantumAvailable();
    const kind = postQuantum ? "post-quantum" : "legacy";
    const { identity, recipient } = generateAgeIdentity();
    expect(ageKeyKind(identity)).toBe(kind);
    expect(ageKeyKind(recipient)).toBe(kind);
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

/** `encrypted` through {@link ageDecryptStream} (or `open`), written in `piece`-byte writes. */
async function decrypt(
  encrypted: Buffer,
  identity: string,
  piece = 1000,
  open = ageDecryptStream,
): Promise<Buffer> {
  const pieces = function* () {
    for (let at = 0; at < encrypted.length; at += piece) yield encrypted.subarray(at, at + piece);
  };
  const out = open(identity);
  const [read] = await Promise.all([buffer(out), pipeline(Readable.from(pieces()), out)]);
  return read;
}

/** The error {@link decrypt} fails with. */
async function refusal(
  encrypted: Buffer,
  identity: string,
  open = ageDecryptStream,
): Promise<{ code?: string; message?: string }> {
  return decrypt(encrypted, identity, 1000, open).then(
    () => ({ code: "none" }),
    (error: { code?: string; message?: string }) => error,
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

/** A new key of `kind`. */
const keyOf = (kind: AgeKeyKind) =>
  generateAgeIdentity(undefined, { postQuantum: kind === "post-quantum" });
/** `it` for a key of `kind`, and its name's ending: a post-quantum test needs Node.js 24.15. */
const forKind = {
  legacy: { test: it, name: "(legacy key)" },
  "post-quantum": { test: hybrid, name: `(post-quantum key) ${needs}` },
};
/** Where an age file's header ends: after the footer line's newline. */
const headerEnd = (encrypted: Buffer) =>
  encrypted.indexOf("\n", encrypted.indexOf("\n--- ") + 1) + 1;
/** The type of each stanza in an age file's header. */
const stanzaTypes = (encrypted: Buffer) =>
  encrypted
    .subarray(0, headerEnd(encrypted))
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("-> "))
    .map((line) => line.split(" ")[1]);
/** X25519 points of low order (RFC 7748's u = 0, u = 1 and u = p - 1), little-endian. */
const LOW_ORDER = [
  Buffer.alloc(32),
  Buffer.from([1, ...new Array(31).fill(0)]),
  Buffer.from("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex"),
];
/** Unpadded standard base64, as age writes it. */
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/=+$/, "");

/**
 * A post-quantum file's only stanza: its `enc` argument, its body line, and the file with the
 * stanza's argument and body lines replaced (the header's MAC left as it was).
 */
function onlyStanza(encrypted: Buffer) {
  const end = headerEnd(encrypted);
  const header = encrypted.subarray(0, end).toString();
  const [stanza = "", enc = "", body = ""] = /-> mlkem768x25519 (\S+)\n(\S+)\n/.exec(header) ?? [];
  const replaced = (args: string, bodyLine: string) =>
    Buffer.concat([
      Buffer.from(header.replace(stanza, `-> ${args}\n${bodyLine}\n`)),
      encrypted.subarray(end),
    ]);
  return { enc, body, replaced };
}

describe("age decryption", () => {
  const sizes = [0, 1, 65_535, 65_536, 65_537, 3 * 65_536, 3 * 65_536 + 100];

  it("opens what age's format encrypts to a legacy key, streaming every size whole", async () => {
    const { identity, recipient } = keyOf("legacy");
    const other = keyOf("legacy").recipient;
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

  hybrid(
    `opens a post-quantum file, a mixed one and one for two post-quantum keys ${needs}`,
    async () => {
      const pq = keyOf("post-quantum");
      const otherPq = keyOf("post-quantum");
      const legacy = keyOf("legacy");
      const files = [
        { name: "post-quantum", recipients: [pq.recipient], keys: [pq] },
        { name: "mixed", recipients: [legacy.recipient, pq.recipient], keys: [pq, legacy] },
        {
          name: "two post-quantum",
          recipients: [otherPq.recipient, pq.recipient],
          keys: [pq, otherPq],
        },
      ];
      for (const { name, recipients, keys } of files) {
        for (const size of sizes) {
          const plain = randomBytes(size);
          const encrypted = ageEncrypt(plain, recipients);
          for (const { identity } of keys) {
            expect((await decrypt(encrypted, identity)).equals(plain), `${name}, ${size}`).toBe(
              true,
            );
            expect((await decrypt(encrypted, `${identity}\n`, 70_000)).equals(plain)).toBe(true);
          }
        }
        // An age key file's text, as age-keygen writes it.
        const keyFile = `# created: 2026-12-10T00:00:00Z\r\n# public key: ${pq.recipient}\r\n${pq.identity}\r\n`;
        const plain = randomBytes(10);
        expect((await decrypt(ageEncrypt(plain, recipients), keyFile)).equals(plain), name).toBe(
          true,
        );
      }
    },
  );

  hybrid(
    `opens a legacy file and a post-quantum one with a key text of both kinds ${needs}`,
    async () => {
      const legacy = keyOf("legacy");
      const pq = keyOf("post-quantum");
      const legacyLines = [`# public key: ${legacy.recipient}`, legacy.identity];
      const pqLines = [`# public key: ${pq.recipient}`, pq.identity];
      for (const lines of [
        ["# created: 2026-12-10T00:00:00Z", ...legacyLines, "", ...pqLines, ""],
        ["# created: 2026-12-10T00:00:00Z", ...pqLines, "", ...legacyLines, ""],
      ]) {
        for (const recipient of [legacy.recipient, pq.recipient]) {
          const plain = randomBytes(70_000);
          const encrypted = ageEncrypt(plain, [recipient]);
          expect((await decrypt(encrypted, lines.join("\r\n"))).equals(plain)).toBe(true);
          expect((await decrypt(encrypted, lines.join("\n"), 70_000)).equals(plain)).toBe(true);
        }
      }
    },
  );

  hybrid(
    `writes mlkem768x25519 stanzas for post-quantum recipients, X25519 for legacy ${needs}`,
    () => {
      const legacy = keyOf("legacy").recipient;
      const pq = keyOf("post-quantum").recipient;
      const x = Buffer.from("x");
      expect(stanzaTypes(ageEncrypt(x, [legacy, pq, legacy]))).toEqual([
        "X25519",
        "mlkem768x25519",
        "X25519",
      ]);
      expect(stanzaTypes(ageEncrypt(x, [pq, pq]))).toEqual(["mlkem768x25519", "mlkem768x25519"]);
      expect(stanzaTypes(ageEncrypt(x, [legacy]))).toEqual(["X25519"]);
      const { enc, body } = onlyStanza(ageEncrypt(x, [pq]));
      expect(Buffer.from(enc, "base64").length).toBe(1120);
      expect(Buffer.from(body, "base64").length).toBe(32);
    },
  );

  for (const kind of ["legacy", "post-quantum"] as const) {
    const { test, name } = forKind[kind];

    test(`refuses a file not encrypted to the key, without its identity in the message ${name}`, async () => {
      const { identity } = keyOf(kind);
      const encrypted = ageEncrypt(randomBytes(100), [keyOf(kind).recipient]);
      const error = await refusal(encrypted, identity);
      expect(error.code).toBe("SECRETS_KEY_REJECTED");
      expect(error.message).not.toContain(identity.slice(-58));
    });

    test(`refuses a changed chunk, a changed header, a truncated file and added bytes ${name}`, async () => {
      const { identity, recipient } = keyOf(kind);
      const plain = randomBytes(3 * 65_536 + 100);
      const encrypted = ageEncrypt(plain, [recipient]);
      const end = headerEnd(encrypted);
      const flip = (at: number) => {
        const copy = Buffer.from(encrypted);
        copy[at] = (copy[at] as number) ^ 1;
        return copy;
      };
      const firstChunk = end + 16;
      for (const bad of [
        flip(firstChunk + 10),
        flip(encrypted.length - 1),
        // Another version, and a stanza added: the header's MAC covers every stanza.
        Buffer.concat([
          Buffer.from(
            encrypted
              .subarray(0, end)
              .toString()
              .replace("age-encryption.org/v1", "age-encryption.org/v2"),
          ),
          encrypted.subarray(end),
        ]),
        Buffer.concat([
          Buffer.from(encrypted.subarray(0, end).toString().replace("\n---", "\n-> x\n\n---")),
          encrypted.subarray(end),
        ]),
        encrypted.subarray(0, firstChunk + 2 * 65_552),
        encrypted.subarray(0, encrypted.length - 5),
        encrypted.subarray(0, end - 3),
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

    test(`writes nothing of a chunk whose tag doesn't check ${name}`, async () => {
      const { identity, recipient } = keyOf(kind);
      const encrypted = ageEncrypt(randomBytes(2 * 65_536 + 7), [recipient]);
      const bad = Buffer.from(encrypted);
      const second = headerEnd(encrypted) + 16 + 65_552 + 3;
      bad[second] = (bad[second] as number) ^ 1;
      const out = ageDecryptStream(identity);
      const written: Buffer[] = [];
      out.on("data", (data: Buffer) => written.push(data));
      await expect(pipeline(Readable.from([bad]), out)).rejects.toMatchObject({
        code: "ARTIFACT_INVALID",
      });
      expect(Buffer.concat(written).length).toBe(65_536);
    });
  }

  hybrid(`refuses a file made for a key of the other kind ${needs}`, async () => {
    const legacy = keyOf("legacy");
    const pq = keyOf("post-quantum");
    const forLegacy = ageEncrypt(randomBytes(100), [legacy.recipient]);
    const forPq = ageEncrypt(randomBytes(100), [pq.recipient]);
    expect((await refusal(forLegacy, pq.identity)).code).toBe("SECRETS_KEY_REJECTED");
    expect((await refusal(forPq, legacy.identity)).code).toBe("SECRETS_KEY_REJECTED");
  });

  hybrid(`refuses a post-quantum stanza with wrong arguments, enc or body ${needs}`, async () => {
    const key = keyOf("post-quantum");
    const { enc, body, replaced } = onlyStanza(ageEncrypt(randomBytes(100), [key.recipient]));
    expect(enc).toHaveLength(1494);
    const decoded = Buffer.from(enc, "base64");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    // 1,120 bytes end in a character whose last 4 bits are padding: setting one keeps the bytes.
    const padded = `${enc.slice(0, -1)}${alphabet[alphabet.indexOf(enc.slice(-1)) | 1]}`;
    expect(Buffer.from(padded, "base64").equals(decoded)).toBe(true);
    const cases: [string, Buffer][] = [
      ["an extra argument", replaced(`mlkem768x25519 ${enc} ${enc.slice(0, 4)}`, body)],
      ["no enc", replaced("mlkem768x25519", body)],
      ["an enc with padding bits set", replaced(`mlkem768x25519 ${padded}`, body)],
      ["an enc with = padding", replaced(`mlkem768x25519 ${enc}==`, body)],
      ["an enc of 1,119 bytes", replaced(`mlkem768x25519 ${base64(decoded.subarray(1))}`, body)],
      [
        "an enc of 1,121 bytes",
        replaced(`mlkem768x25519 ${base64(Buffer.concat([decoded, Buffer.alloc(1)]))}`, body),
      ],
      ["a body of 31 bytes", replaced(`mlkem768x25519 ${enc}`, base64(randomBytes(31)))],
      ["a body of 33 bytes", replaced(`mlkem768x25519 ${enc}`, base64(randomBytes(33)))],
    ];
    const other = keyOf("post-quantum");
    const legacy = keyOf("legacy");
    for (const [name, bad] of cases) {
      // Refused before any key is tried, so a key the file isn't for gets the same answer.
      expect((await refusal(bad, key.identity)).code, name).toBe("ARTIFACT_INVALID");
      expect((await refusal(bad, other.identity)).code, name).toBe("ARTIFACT_INVALID");
      // A legacy key reads no mlkem768x25519 stanza (c2sp.org/age): the file is not for it.
      expect((await refusal(bad, legacy.identity)).code, name).toBe("SECRETS_KEY_REJECTED");
    }
  });

  hybrid(
    `refuses a low-order X25519 share in a post-quantum stanza as a damaged header, as age's hybrid_low_order vector does ${needs}`,
    async () => {
      const key = keyOf("post-quantum");
      const { enc, body, replaced } = onlyStanza(ageEncrypt(randomBytes(100), [key.recipient]));
      const ciphertext = Buffer.from(enc, "base64").subarray(0, 1088);
      for (const share of LOW_ORDER) {
        const lowOrder = base64(Buffer.concat([ciphertext, share]));
        const bad = replaced(`mlkem768x25519 ${lowOrder}`, body);
        expect(await refusal(bad, key.identity)).toMatchObject({
          code: "ARTIFACT_INVALID",
          message: expect.stringContaining("has a damaged header"),
        });
      }
    },
  );

  it("refuses a low-order X25519 share in an X25519 stanza as a damaged header, as age's x25519_low_order vector does", async () => {
    const key = keyOf("legacy");
    const encrypted = ageEncrypt(randomBytes(100), [key.recipient]);
    const header = encrypted.subarray(0, headerEnd(encrypted)).toString();
    const [, share = ""] = /-> X25519 (\S+)\n/.exec(header) ?? [];
    for (const low of LOW_ORDER) {
      const bad = Buffer.concat([
        Buffer.from(header.replace(share, base64(low))),
        encrypted.subarray(headerEnd(encrypted)),
      ]);
      expect(await refusal(bad, key.identity)).toMatchObject({
        code: "ARTIFACT_INVALID",
        message: expect.stringContaining("has a damaged header"),
      });
    }
  });

  it("without post-quantum support, stops at once for post-quantum keys alone, and opens a legacy file with a legacy key beside them", async () => {
    const { age } = await withoutPostQuantum();
    const pqIdentity = shaped("age-secret-key-pq-", 32).toUpperCase();
    const pqRecipient = shaped("age1pq", 1216);
    const otherPq = shaped("age-secret-key-pq-", 32).toUpperCase();
    for (const keyText of [
      pqIdentity,
      `# public key: ${pqRecipient}\r\n${pqIdentity}\r\n${otherPq}\r\n`,
    ]) {
      const stop = failure(() => age.ageDecryptStream(keyText));
      expect(stop.code).toBe("PHASE_PRECONDITION");
      expect(stop.text).toMatch(/Node\.js 24\.15/);
      expect(stop.text).not.toContain(pqIdentity.slice(-58));
    }
    const legacy = keyOf("legacy");
    const plain = randomBytes(70_000);
    const keyText = `# public key: ${pqRecipient}\n${pqIdentity}\n# public key: ${legacy.recipient}\n${legacy.identity}\n`;
    const encrypted = ageEncrypt(plain, [legacy.recipient]);
    expect((await decrypt(encrypted, keyText, 1000, age.ageDecryptStream)).equals(plain)).toBe(
      true,
    );
  });

  hybrid(
    `without post-quantum support, a key text of both kinds stops on a post-quantum file and writes nothing ${needs}`,
    async () => {
      const { age } = await withoutPostQuantum();
      const legacy = keyOf("legacy");
      const pq = keyOf("post-quantum");
      const keyText = [
        `# public key: ${legacy.recipient}`,
        legacy.identity,
        `# public key: ${pq.recipient}`,
        pq.identity,
        "",
      ].join("\n");

      // A file made only for the post-quantum key: its key is in the text, so not "another key".
      const out = age.ageDecryptStream(keyText);
      const written: Buffer[] = [];
      out.on("data", (data: Buffer) => written.push(data));
      const forPq = ageEncrypt(randomBytes(70_000), [pq.recipient]);
      const stop = await pipeline(Readable.from([forPq]), out).then(
        () => ({ code: "none", message: "" }),
        (error: { code?: string; message: string }) => error,
      );
      expect(stop.code).toBe("PHASE_PRECONDITION");
      expect(stop.message).toMatch(/Node\.js 24\.15/);
      expect(stop.message).not.toContain(pq.identity.slice(-58));
      expect(written).toHaveLength(0);

      // The same key text still opens a legacy file.
      const plain = randomBytes(70_000);
      const forLegacy = ageEncrypt(plain, [legacy.recipient]);
      expect((await decrypt(forLegacy, keyText, 1000, age.ageDecryptStream)).equals(plain)).toBe(
        true,
      );

      // A file for neither key, with no post-quantum stanza, is another key's file.
      const forNeither = ageEncrypt(randomBytes(100), [keyOf("legacy").recipient]);
      expect((await refusal(forNeither, keyText, age.ageDecryptStream)).code).toBe(
        "SECRETS_KEY_REJECTED",
      );
    },
  );

  it("refuses an identity that is not one at once", () => {
    for (const bad of [
      keyOf("legacy").recipient,
      shaped("age1pq", 1216),
      badChecksum(shaped("age-secret-key-pq-", 32).toUpperCase()),
    ]) {
      expect(() => ageDecryptStream(bad)).toThrow(/not an age identity/);
    }
    expect(() => ageEncrypt(Buffer.from("x"), [keyOf("legacy").identity])).toThrow(
      /not an age recipient/,
    );
  });
});

// The C2SP age test kit's `x25519` vector (C2SP/CCTV age/testdata/x25519, after its comments), which
// the key of VECTOR opens. Its kit takes the one-time share from the ChaCha20 stream of this key.
const SEALED = {
  file: "6167652d656e6372797074696f6e2e6f72672f76310a2d3e20583235353139205445694630797071722b6270766371584e7943564a704c374f757750645677504c374b51456246444f43630a686a6162475877534c5139633353364c7732692b5332547532666977514848736c62424e36423431464c450a2d2d2d2057794a7039462f39464f5a6837674a646865713257494a637748675963384e495668336464776872634e670aeecf62c7ce91b433274e68d4f2f9134cb74c5bfef7beaa52c8f0bc0e992c1e8331fb66",
  // The header without the 16 bytes of the nonce, the 3 of the text `age` and the tag's 16.
  header: 168,
  randomness: "TEST RANDOMNESS TEST RANDOMNESS!",
};
const kitRandom = (size: number) =>
  createCipheriv("chacha20", SEALED.randomness, Buffer.alloc(16)).update(Buffer.alloc(size));

describe("an age file's header for another key", () => {
  const file = Buffer.from(SEALED.file, "hex");
  const { identity } = generateAgeIdentity(fromVector, { postQuantum: false });
  const oneTime = () => keyOf("legacy");
  const withHeader = (bytes: Buffer, { header, replaces }: { header: string; replaces: number }) =>
    Buffer.concat([Buffer.from(header), bytes.subarray(replaces)]);

  it("is the age test kit's own, byte for byte, with its key and its random bytes", async () => {
    const { recipient } = VECTOR;
    const made = ageHeaderFor(file, identity, recipient, kitRandom);
    expect(made).toEqual({
      header: file.subarray(0, SEALED.header).toString("latin1"),
      replaces: SEALED.header,
    });
    expect((await decrypt(file, identity)).toString()).toBe("age");
  });

  it("opens that file and no other, and only with its own key", async () => {
    const key = oneTime();
    const made = ageHeaderFor(file, identity, key.recipient);
    const again = withHeader(file, made);
    expect((await decrypt(again, key.identity)).toString()).toBe("age");
    await expect(decrypt(again, identity)).rejects.toThrow("cannot open the encrypted file");
    const other = ageEncrypt(Buffer.from("another"), [VECTOR.recipient]);
    const { replaces } = ageHeaderFor(other, identity, key.recipient);
    await expect(
      decrypt(withHeader(other, { ...made, replaces }), key.identity),
    ).rejects.toThrow("cut short or was changed");
    // A new one each time.
    expect(ageHeaderFor(file, identity, key.recipient).header).not.toBe(made.header);
  });

  it("needs no more than the start of a large file", async () => {
    const key = oneTime();
    const plain = randomBytes(3 * 65_536 + 7);
    const large = ageEncrypt(plain, [keyOf("legacy").recipient, VECTOR.recipient]);
    const made = ageHeaderFor(large.subarray(0, 4096), `# a comment\n${identity}\n`, key.recipient);
    expect((await decrypt(withHeader(large, made), key.identity)).equals(plain)).toBe(true);
  });

  hybrid(`is made from a post-quantum key's file too ${needs}`, async () => {
    const pq = keyOf("post-quantum");
    const key = oneTime();
    const sealed = ageEncrypt(Buffer.from("rows"), [pq.recipient]);
    const made = ageHeaderFor(sealed, pq.identity, key.recipient);
    expect((await decrypt(withHeader(sealed, made), key.identity)).toString()).toBe("rows");
  });

  it("refuses a wrong key, a changed or a cut header, and another kind of recipient", () => {
    const { recipient } = oneTime();
    const text = (run: () => unknown) => failure(run).text;
    expect(failure(() => ageHeaderFor(file, oneTime().identity, recipient)).code).toBe(
      "SECRETS_KEY_REJECTED",
    );
    const changed = Buffer.from(file);
    // The last character of the MAC that holds six bits.
    changed[SEALED.header - 3] = (changed[SEALED.header - 3] as number) ^ 1;
    expect(text(() => ageHeaderFor(changed, identity, recipient))).toContain("was changed");
    expect(text(() => ageHeaderFor(file.subarray(0, 100), identity, recipient))).toContain(
      "is cut short",
    );
    expect(text(() => ageHeaderFor(Buffer.alloc(70_000, 65), identity, recipient))).toContain(
      "has no age header",
    );
    expect(text(() => ageHeaderFor(Buffer.from("rows\n--- x\n"), identity, recipient))).toContain(
      "is no age file",
    );
    const pq = shaped("age1pq", 1216);
    expect(text(() => ageHeaderFor(file, identity, pq))).toContain("not an X25519 age recipient");
  });
});
