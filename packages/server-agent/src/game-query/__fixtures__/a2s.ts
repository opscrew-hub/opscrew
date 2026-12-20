/**
 * Synthetic A2S datagrams for the codec, the exchange and the fragment's tests (feature 090,
 * tasks.md "Fixtures"). Every name and string here is made up.
 */

const HEADER = [0xff, 0xff, 0xff, 0xff];
const encoder = new TextEncoder();

function cString(value: string | Uint8Array): number[] {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return [...bytes, 0];
}

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u64(value: number): number[] {
  const bytes: number[] = [];
  let rest = BigInt(value);
  for (let i = 0; i < 8; i++) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return bytes;
}

/** A challenge reply: `FF FF FF FF 41` and the 4-byte key. */
export function challenge(key: readonly number[]): Uint8Array {
  return new Uint8Array([...HEADER, 0x41, ...key]);
}

/** The extra data an info reply may announce after its version (research.md R3). */
export interface ExtraData {
  readonly port?: number;
  readonly steamId?: number;
  readonly sourceTv?: { readonly port: number; readonly name: string };
  readonly keywords?: string;
  readonly gameId?: number;
}

/** The fields of an info reply, in research.md R3's order. */
export interface InfoFields {
  readonly protocol: number;
  /** A string is written as UTF-8; bytes are written as they are. */
  readonly name: string | Uint8Array;
  /** A string is written as UTF-8; bytes are written as they are. */
  readonly map: string | Uint8Array;
  readonly folder: string | Uint8Array;
  readonly game: string | Uint8Array;
  readonly appId: number;
  readonly players: number;
  readonly maxPlayers: number;
  readonly bots: number;
  readonly serverType: number;
  readonly environment: number;
  readonly visibility: number;
  readonly vac: number;
  /** The Ship's mode, witnesses and duration, written only when given. */
  readonly ship?: readonly [number, number, number];
  readonly version: string;
  /** The extra-data flag and its fields, written only when given. */
  readonly extra?: ExtraData;
}

const DEFAULT_INFO: InfoFields = {
  protocol: 17,
  name: "Fixture Server Quillon Nine",
  map: "Fixture Scenario Alpha",
  folder: "fixturefolderzq",
  game: "Fixture Game Brindle",
  appId: 0,
  players: 0,
  maxPlayers: 64,
  bots: 0,
  serverType: 0x64,
  environment: 0x6c,
  visibility: 0,
  vac: 0,
  version: "fixture-version-quill",
};

/** The keywords and version of {@link sourceWithExtras}, which the parser must skip. */
export const EXTRAS_KEYWORDS = "fixturekeywordzx,fixturetagzy";
export const EXTRAS_VERSION = "fixture-version-brindle";

/** An info reply: `FF FF FF FF 49` and the fields, each defaulted. */
export function info(fields: Partial<InfoFields> = {}): Uint8Array {
  const f = { ...DEFAULT_INFO, ...fields };
  const bytes = [
    ...HEADER,
    0x49,
    f.protocol,
    ...cString(f.name),
    ...cString(f.map),
    ...cString(f.folder),
    ...cString(f.game),
    ...u16(f.appId),
    f.players,
    f.maxPlayers,
    f.bots,
    f.serverType,
    f.environment,
    f.visibility,
    f.vac,
    ...(f.ship ?? []),
    ...cString(f.version),
  ];
  const extra = f.extra;
  if (extra) {
    let flag = 0;
    const tail: number[] = [];
    if (extra.port !== undefined) {
      flag |= 0x80;
      tail.push(...u16(extra.port));
    }
    if (extra.steamId !== undefined) {
      flag |= 0x10;
      tail.push(...u64(extra.steamId));
    }
    if (extra.sourceTv) {
      flag |= 0x40;
      tail.push(...u16(extra.sourceTv.port), ...cString(extra.sourceTv.name));
    }
    if (extra.keywords !== undefined) {
      flag |= 0x20;
      tail.push(...cString(extra.keywords));
    }
    if (extra.gameId !== undefined) {
      flag |= 0x01;
      tail.push(...u64(extra.gameId));
    }
    bytes.push(flag, ...tail);
  }
  return new Uint8Array(bytes);
}

/** The texts the parser must never return (searched for in every output). */
export const HIDDEN_TEXTS = [
  DEFAULT_INFO.name,
  DEFAULT_INFO.folder,
  DEFAULT_INFO.game,
  DEFAULT_INFO.version,
  EXTRAS_VERSION,
  EXTRAS_KEYWORDS,
] as const;

/** Arma Reforger's shape: 0 of 64 players and a scenario. */
export const reforger = info();

/** A Source game with the extra-data flag, its port, Steam id and keywords after the version. */
export const sourceWithExtras = info({
  appId: 240,
  players: 12,
  maxPlayers: 24,
  bots: 2,
  map: "fixture_dust",
  vac: 1,
  version: EXTRAS_VERSION,
  extra: { port: 27016, steamId: 4242, keywords: EXTRAS_KEYWORDS },
});

/** The Ship (app id 2400), with its three extra bytes before the version. */
export const ship = info({
  appId: 2400,
  players: 5,
  maxPlayers: 16,
  bots: 1,
  map: "fixture_ship",
  ship: [1, 3, 5],
});

/** A Source game with EDF present (`0x10 | 0x20`), but without the `0x80` game port bit. */
export const sourceWithEdfNoPort = info({
  appId: 240,
  players: 3,
  maxPlayers: 20,
  bots: 0,
  map: "fixture_noports",
  vac: 1,
  version: EXTRAS_VERSION,
  extra: { steamId: 4242, keywords: EXTRAS_KEYWORDS },
});

/** A reply whose server name holds invalid UTF-8 bytes (skipped raw, never decoded). */
export const nameNotUtf8 = info({
  name: new Uint8Array([0xff, 0xfe, 0x80, 0x81, 0x41]),
  map: "Fixture Raw Name Map",
  folder: "fixturerawfolder",
  game: "Fixture Raw Game",
  maxPlayers: 32,
  extra: { port: 2001 },
});

/** Every count at its largest. */
export const full = info({ players: 255, maxPlayers: 255, bots: 255 });

/** More players than slots (reserved slots). */
export const overfull = info({ players: 70, maxPlayers: 64 });

/** A map of exactly 128 characters. */
export const mapAtLimit = info({ map: "m".repeat(128) });

/** A map of 129 characters. */
export const mapTooLong = info({ map: "m".repeat(129) });

/** A map holding a control character. */
export const mapControl = info({ map: "fixture\x07map" });

/** A map holding a right-to-left override (U+202E), which can make text read backwards. */
export const mapBidi = info({ map: "fixture\u202emap" });

/** A map holding a zero-width space (U+200B). */
export const mapZeroWidth = info({ map: "fixture\u200bmap" });

/** A map holding a line separator (U+2028). */
export const mapLineSeparator = info({ map: "fixture\u2028map" });

/** A map that isn't UTF-8: a lone continuation byte. */
export const mapNotUtf8 = info({ map: new Uint8Array([0x66, 0x80, 0x67]) });

/** Every well-formed reply above, by name. */
export const VALID_REPLIES = {
  reforger,
  sourceWithExtras,
  ship,
  full,
  overfull,
  mapAtLimit,
  mapTooLong,
  mapControl,
  mapBidi,
  mapZeroWidth,
  mapLineSeparator,
  mapNotUtf8,
  challenge: challenge([0x0a, 0x0b, 0x0c, 0x0d]),
} as const;

/** Datagrams the parser must read as `malformed`. */
export const MALFORMED = {
  /** A split reply's header and the start of an info reply. */
  split: new Uint8Array([
    0xff,
    0xff,
    0xff,
    0xfe,
    ...[0x01, 0x02, 0x00, 0x00],
    0x02,
    0x00,
    ...u16(1248),
    ...reforger.subarray(0, 40),
  ]),
  /** An old GoldSource reply: `6D`, an address string and an old-style body. */
  goldSource: new Uint8Array([
    ...HEADER,
    0x6d,
    ...cString("fixture:27015"),
    ...cString("Fixture Server Quillon Nine"),
    ...cString("fixture_map"),
    ...cString("fixturefolderzq"),
    ...cString("Fixture Game Brindle"),
    3,
    16,
    47,
  ]),
  /** Another reply type (A2S_PLAYER's `44`). */
  wrongType: new Uint8Array([...HEADER, 0x44, 0x00]),
  /** An info body without the `FF FF FF FF` header. */
  noHeader: reforger.subarray(4),
  /** Zero bytes. */
  empty: new Uint8Array(0),
  /** 1401 bytes that start like `reforger`. */
  oversized: (() => {
    const bytes = new Uint8Array(1401);
    bytes.set(reforger);
    return bytes;
  })(),
  /** A challenge with 3 key bytes. */
  shortChallenge: new Uint8Array([...HEADER, 0x41, 0x0a, 0x0b, 0x0c]),
} as const;

/** A small seeded generator (mulberry32), so random tests repeat. Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `count` random datagrams of 0 to 1500 bytes. A third start with the info header and a third with
 * the challenge header, so the parser goes past its first check.
 */
export function randomDatagrams(seed: number, count: number): Uint8Array[] {
  const random = seededRandom(seed);
  const datagrams: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = new Uint8Array(Math.floor(random() * 1501));
    for (let j = 0; j < bytes.length; j++) bytes[j] = Math.floor(random() * 256);
    const prefix = i % 3 === 0 ? [...HEADER, 0x49] : i % 3 === 1 ? [...HEADER, 0x41] : [];
    bytes.set(prefix.slice(0, bytes.length));
    datagrams.push(bytes);
  }
  return datagrams;
}
