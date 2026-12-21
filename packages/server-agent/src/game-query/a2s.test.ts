import { describe, expect, it } from "vitest";
import {
  EXTRAS_KEYWORDS,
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
  nameNotUtf8,
  overfull,
  randomDatagrams,
  reforger,
  ship,
  sourceWithEdfNoPort,
  sourceWithExtras,
  VALID_REPLIES,
} from "./__fixtures__/a2s";
import {
  A2S_MAX_DATAGRAM_BYTES,
  type A2sReply,
  a2sInfoRequest,
  hasControlCharacter,
  parseA2sInfoReply,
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

describe("parseA2sInfoReply (feature 092)", () => {
  it("reads map, folder, game, maxPlayers and EDF 0x80 gamePort (uint16 LE)", () => {
    const reply = parseA2sInfoReply(sourceWithExtras);
    expect(reply).toEqual({
      type: "info",
      info: {
        map: "fixture_dust",
        folder: "fixturefolderzq",
        game: "Fixture Game Brindle",
        maxPlayers: 24,
        gamePort: 27016,
      },
    });
    expect("name" in reply).toBe(false);
    if (reply.type === "info") {
      expect("name" in reply.info).toBe(false);
    }
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain("Fixture Server Quillon Nine");
    expect(serialized).not.toContain(EXTRAS_VERSION);
    expect(serialized).not.toContain(EXTRAS_KEYWORDS);
  });

  it("omits gamePort when no EDF byte is present", () => {
    const reply = parseA2sInfoReply(reforger);
    expect(reply).toEqual({
      type: "info",
      info: {
        map: "Fixture Scenario Alpha",
        folder: "fixturefolderzq",
        game: "Fixture Game Brindle",
        maxPlayers: 64,
      },
    });
    if (reply.type === "info") {
      expect("gamePort" in reply.info).toBe(false);
      expect("name" in reply.info).toBe(false);
    }
  });

  it("omits gamePort when EDF is present without the 0x80 bit", () => {
    const reply = parseA2sInfoReply(sourceWithEdfNoPort);
    expect(reply).toEqual({
      type: "info",
      info: {
        map: "fixture_noports",
        folder: "fixturefolderzq",
        game: "Fixture Game Brindle",
        maxPlayers: 20,
      },
    });
    if (reply.type === "info") {
      expect("gamePort" in reply.info).toBe(false);
      expect("name" in reply.info).toBe(false);
    }
  });

  it("skips The Ship's 3 extra bytes and reads EDF 0x80 gamePort after version", () => {
    const shipWithPort = info({
      appId: 2400,
      maxPlayers: 16,
      map: "fixture_ship",
      folder: "shipfolder",
      game: "The Ship Fixture",
      ship: [1, 3, 5],
      extra: { port: 27055 },
    });
    const reply = parseA2sInfoReply(shipWithPort);
    expect(reply).toEqual({
      type: "info",
      info: {
        map: "fixture_ship",
        folder: "shipfolder",
        game: "The Ship Fixture",
        maxPlayers: 16,
        gamePort: 27055,
      },
    });
  });

  it("reads a challenge reply (0x41)", () => {
    expect(parseA2sInfoReply(VALID_REPLIES.challenge)).toEqual({
      type: "challenge",
      challenge: new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]),
    });
  });

  it("skips name as raw bytes without TextDecoder even when name holds invalid UTF-8", () => {
    const reply = parseA2sInfoReply(nameNotUtf8);
    expect(reply).toEqual({
      type: "info",
      info: {
        map: "Fixture Raw Name Map",
        folder: "fixturerawfolder",
        game: "Fixture Raw Game",
        maxPlayers: 32,
        gamePort: 2001,
      },
    });
    expect("name" in reply).toBe(false);
    if (reply.type === "info") {
      expect("name" in reply.info).toBe(false);
    }
  });

  it("returns malformed on truncated packets at every byte offset", () => {
    for (const [label, bytes] of [
      ["reforger", reforger],
      ["sourceWithExtras", sourceWithExtras],
      ["sourceWithEdfNoPort", sourceWithEdfNoPort],
      ["ship", ship],
      ["nameNotUtf8", nameNotUtf8],
      ["challenge", VALID_REPLIES.challenge],
    ] as const) {
      const edfBoundary =
        label === "sourceWithExtras" || label === "sourceWithEdfNoPort"
          ? versionEnd(bytes)
          : label === "nameNotUtf8"
            ? bytes.length - 3
            : -1;
      for (let len = 0; len < bytes.length; len++) {
        const reply = parseA2sInfoReply(bytes.subarray(0, len));
        if (len === edfBoundary) {
          expect(reply.type, `${label} at ${len}`).toBe("info");
          continue;
        }
        expect(reply, `${label} cut at ${len}`).toEqual({ type: "malformed" });
      }
    }
  });

  it("returns malformed when EDF 0x80 is set with fewer than 2 trailing bytes", () => {
    const base = reforger;
    const withFlagOnly = new Uint8Array(base.length + 1);
    withFlagOnly.set(base);
    withFlagOnly[base.length] = 0x80;
    expect(parseA2sInfoReply(withFlagOnly)).toEqual({ type: "malformed" });

    const withOneByte = new Uint8Array(base.length + 2);
    withOneByte.set(base);
    withOneByte[base.length] = 0x80;
    withOneByte[base.length + 1] = 0xd1;
    expect(parseA2sInfoReply(withOneByte)).toEqual({ type: "malformed" });
  });

  it.each([
    ["invalid UTF-8 map", mapNotUtf8],
    ["control char in map", mapControl],
    ["bidi override in map", mapBidi],
    ["invalid UTF-8 folder", info({ folder: new Uint8Array([0x66, 0x80]) })],
    ["control char in folder", info({ folder: "bad\x07folder" })],
    ["invalid UTF-8 game", info({ game: new Uint8Array([0xff, 0xfe]) })],
    ["control char in game", info({ game: "bad\u202egame" })],
  ])("returns malformed on unsafe text (%s)", (_, bytes) => {
    expect(parseA2sInfoReply(bytes)).toEqual({ type: "malformed" });
  });

  it.each(Object.entries(MALFORMED))("returns malformed on %s", (_, bytes) => {
    expect(parseA2sInfoReply(bytes)).toEqual({ type: "malformed" });
  });
});
