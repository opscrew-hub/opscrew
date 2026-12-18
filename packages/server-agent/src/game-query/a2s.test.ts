import { describe, expect, it } from "vitest";
import {
  EXTRAS_VERSION,
  full,
  HIDDEN_TEXTS,
  info,
  MALFORMED,
  mapAtLimit,
  mapBidi,
  mapControl,
  mapLineSeparator,
  mapNotUtf8,
  mapTooLong,
  mapZeroWidth,
  overfull,
  randomDatagrams,
  reforger,
  ship,
  sourceWithExtras,
  VALID_REPLIES,
} from "./__fixtures__/a2s";
import {
  A2S_MAX_DATAGRAM_BYTES,
  type A2sReply,
  a2sInfoRequest,
  hasControlCharacter,
  parseA2sReply,
} from "./a2s";
import { GameQuerySampleSchema } from "./schema";

const PAYLOAD = [...new TextEncoder().encode("Source Engine Query"), 0];

/** Checks an info result against the readers' contract, as the exchange would send it. */
function expectValidSample(reply: A2sReply): void {
  if (reply.type !== "info") return;
  const { type: _, ...counts } = reply;
  const sample = {
    v: 1,
    protocol: "a2s",
    state: "ok",
    sampledAt: "2026-12-17T10:00:00.000Z",
    ...counts,
  };
  expect(GameQuerySampleSchema.safeParse(sample).success).toBe(true);
}

describe("a2sInfoRequest", () => {
  it("is the header, `T`, the payload and a NUL without a challenge (25 bytes)", () => {
    const request = a2sInfoRequest();
    expect([...request]).toEqual([0xff, 0xff, 0xff, 0xff, 0x54, ...PAYLOAD]);
    expect(request.length).toBe(25);
  });

  it("appends the challenge's 4 bytes as received (29 bytes)", () => {
    const request = a2sInfoRequest(new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]));
    expect([...request]).toEqual([
      0xff,
      0xff,
      0xff,
      0xff,
      0x54,
      ...PAYLOAD,
      0x0a,
      0x0b,
      0x0c,
      0x0d,
    ]);
    expect(request.length).toBe(29);
  });
});

describe("parseA2sReply", () => {
  it("reads a challenge's 4 key bytes", () => {
    expect(parseA2sReply(VALID_REPLIES.challenge)).toEqual({
      type: "challenge",
      challenge: new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]),
    });
  });

  it("copies the challenge, so a reused buffer can't change it", () => {
    const bytes = Buffer.from(VALID_REPLIES.challenge);
    const reply = parseA2sReply(bytes);
    bytes.fill(0);
    expect(reply).toEqual({ type: "challenge", challenge: new Uint8Array([10, 11, 12, 13]) });
  });

  it("reads Arma Reforger's counts and scenario, zero as 0", () => {
    expect(parseA2sReply(reforger)).toEqual({
      type: "info",
      players: 0,
      maxPlayers: 64,
      bots: 0,
      map: "Fixture Scenario Alpha",
    });
  });

  it("reads a Source game's counts and ignores the fields after VAC", () => {
    expect(parseA2sReply(sourceWithExtras)).toEqual({
      type: "info",
      players: 12,
      maxPlayers: 24,
      bots: 2,
      map: "fixture_dust",
    });
  });

  it("reads The Ship's counts past its three extra bytes", () => {
    expect(parseA2sReply(ship)).toEqual({
      type: "info",
      players: 5,
      maxPlayers: 16,
      bots: 1,
      map: "fixture_ship",
    });
  });

  it("reads 255 of 255 with 255 bots, and 70 of 64 as given", () => {
    expect(parseA2sReply(full)).toMatchObject({ players: 255, maxPlayers: 255, bots: 255 });
    expect(parseA2sReply(overfull)).toMatchObject({ players: 70, maxPlayers: 64 });
  });

  it("reads a Buffer as well as a Uint8Array", () => {
    expect(parseA2sReply(Buffer.from(reforger))).toEqual(parseA2sReply(reforger));
  });

  it("keeps a map of 128 characters", () => {
    expect(parseA2sReply(mapAtLimit)).toMatchObject({ type: "info", map: "m".repeat(128) });
  });

  it.each([
    ["mapTooLong", mapTooLong],
    ["mapControl", mapControl],
    ["mapNotUtf8", mapNotUtf8],
    ["a DEL", info({ map: "fixture\x7f" })],
    ["a C1 control", info({ map: "fixture\u0085" })],
    ["mapBidi", mapBidi],
    ["mapZeroWidth", mapZeroWidth],
    ["mapLineSeparator", mapLineSeparator],
    ["a byte order mark", info({ map: "\ufefffixture" })],
    ["a bidi isolate", info({ map: "fixture\u2066map" })],
  ])("leaves the map out and keeps the counts: %s", (_, bytes) => {
    const reply = parseA2sReply(bytes);
    expect(reply).toEqual({ type: "info", players: 0, maxPlayers: 64, bots: 0 });
    expect(reply).not.toHaveProperty("map");
  });

  it.each([
    ["U+0000", 0x0000],
    ["U+001F", 0x001f],
    ["U+007F", 0x007f],
    ["U+009F", 0x009f],
    ["U+200B", 0x200b],
    ["U+200F", 0x200f],
    ["U+2028", 0x2028],
    ["U+2029", 0x2029],
    ["U+202A", 0x202a],
    ["U+202E", 0x202e],
    ["U+2066", 0x2066],
    ["U+2069", 0x2069],
    ["U+FEFF", 0xfeff],
  ])("counts %s as a hidden or control character", (_, code) => {
    expect(hasControlCharacter(`a${String.fromCharCode(code)}b`)).toBe(true);
  });

  it.each([
    ["U+00A0", 0x00a0],
    ["U+200A", 0x200a],
    ["U+2010", 0x2010],
    ["U+2027", 0x2027],
    ["U+202F", 0x202f],
    ["U+2065", 0x2065],
    ["U+206A", 0x206a],
    ["U+FEFE", 0xfefe],
  ])("allows %s, next to the refused ranges", (_, code) => {
    expect(hasControlCharacter(`a${String.fromCharCode(code)}b`)).toBe(false);
  });

  it("keeps a UTF-8 map with characters beyond ASCII", () => {
    expect(parseA2sReply(info({ map: "Fixture Ŝcenario ü" }))).toMatchObject({
      map: "Fixture Ŝcenario ü",
    });
  });

  it("never returns the server's name, folder, game, version or keywords", () => {
    for (const bytes of Object.values(VALID_REPLIES)) {
      const text = JSON.stringify(parseA2sReply(bytes));
      for (const hidden of HIDDEN_TEXTS) expect(text).not.toContain(hidden);
    }
  });

  it.each(Object.entries(MALFORMED))("reads %s as malformed", (_, bytes) => {
    expect(parseA2sReply(bytes)).toEqual({ type: "malformed" });
  });

  it("reads a reply of exactly the plan's bound", () => {
    const bytes = new Uint8Array(A2S_MAX_DATAGRAM_BYTES);
    bytes.set(reforger);
    expect(A2S_MAX_DATAGRAM_BYTES).toBe(1400);
    expect(parseA2sReply(bytes)).toMatchObject({ type: "info", maxPlayers: 64 });
  });

  it("reads every valid reply cut at every byte as malformed", () => {
    for (const [name, bytes] of Object.entries(VALID_REPLIES)) {
      for (let length = 0; length < bytes.length; length++) {
        const cut = bytes.subarray(0, length);
        const reply = parseA2sReply(cut);
        if (name === "sourceWithExtras" && length === versionEnd(bytes)) {
          // Cut right after the version, this is a whole reply without extra data, which the
          // extra-data flag being optional makes valid.
          expect(reply).toMatchObject({ type: "info", players: 12 });
          continue;
        }
        expect(reply, `${name} cut at ${length}`).toEqual({ type: "malformed" });
      }
    }
  });

  it("never throws on 1000 random datagrams, and each result is one of the three shapes", () => {
    const types = new Set<string>();
    for (const bytes of randomDatagrams(0x090, 1000)) {
      const reply = parseA2sReply(bytes);
      types.add(reply.type);
      expect(["challenge", "info", "malformed"]).toContain(reply.type);
      expectValidSample(reply);
    }
    expect(types).toContain("malformed");
    expect(types).toContain("challenge");
  });

  it("gives info results that pass the sample's schema", () => {
    for (const bytes of Object.values(VALID_REPLIES)) expectValidSample(parseA2sReply(bytes));
  });
});

/** The length of `sourceWithExtras` up to its version's NUL, inclusive. */
function versionEnd(bytes: Uint8Array): number {
  const version = new TextEncoder().encode(`${EXTRAS_VERSION}\0`);
  for (let i = 0; i + version.length <= bytes.length; i++) {
    if (version.every((b, j) => bytes[i + j] === b)) return i + version.length;
  }
  throw new Error("no version in the fixture");
}
