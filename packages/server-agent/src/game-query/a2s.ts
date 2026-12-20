/**
 * Valve's A2S_INFO, the request and the reply's parser (feature 090, plan.md D4 and D5, research.md
 * R3). No imports: it is bundled into the agents' fragment. The parser reads only the counts and
 * the map; the server's name, folder and game are skipped, never decoded.
 */

/** The largest datagram the parser reads: the plan's bound (D5). Larger ones are `malformed`. */
export const A2S_MAX_DATAGRAM_BYTES = 1400;

/** The longest map kept, in characters as JavaScript counts them (plan.md D5). */
export const MAP_MAX_LENGTH = 128;

const HEADER = 0xff;
const REQUEST_TYPE = 0x54;
const CHALLENGE_TYPE = 0x41;
const INFO_TYPE = 0x49;
const PAYLOAD = "Source Engine Query";
const CHALLENGE_BYTES = 4;
/** The Ship's app id: three more bytes follow VAC (research.md R3). */
const THE_SHIP_APP_ID = 2400;

/** A parsed reply: a challenge to answer, the info's counts, or `malformed`. */
export type A2sReply =
  | { readonly type: "challenge"; readonly challenge: Uint8Array }
  | {
      readonly type: "info";
      readonly players: number;
      readonly maxPlayers: number;
      readonly bots: number;
      /** Only when it is UTF-8, has no control or hidden character and is at most 128 characters. */
      readonly map?: string;
    }
  | { readonly type: "malformed" };

const MALFORMED: A2sReply = { type: "malformed" };

/** The A2S_INFO request, with a challenge's 4 bytes appended as received when one is given. */
export function a2sInfoRequest(challenge?: Uint8Array): Uint8Array {
  const key = challenge ?? new Uint8Array(0);
  const bytes = new Uint8Array(5 + PAYLOAD.length + 1 + key.length);
  bytes.fill(HEADER, 0, 4);
  bytes[4] = REQUEST_TYPE;
  for (let i = 0; i < PAYLOAD.length; i++) bytes[5 + i] = PAYLOAD.charCodeAt(i);
  bytes.set(key, 5 + PAYLOAD.length + 1);
  return bytes;
}

/**
 * Parses one datagram. Returns `malformed` for anything but a whole single-packet challenge or info
 * reply within the plan's bound: split and GoldSource replies, other types, a field cut short. It
 * never throws.
 */
export function parseA2sReply(bytes: Uint8Array): A2sReply {
  if (bytes.length > A2S_MAX_DATAGRAM_BYTES || bytes.length < 5) return MALFORMED;
  for (let i = 0; i < 4; i++) if (bytes[i] !== HEADER) return MALFORMED;
  if (bytes[4] === CHALLENGE_TYPE) {
    if (bytes.length < 5 + CHALLENGE_BYTES) return MALFORMED;
    // A copy: the socket may reuse its buffer.
    return { type: "challenge", challenge: new Uint8Array(bytes.subarray(5, 5 + CHALLENGE_BYTES)) };
  }
  if (bytes[4] !== INFO_TYPE) return MALFORMED;
  return parseInfo(bytes);
}

function parseInfo(bytes: Uint8Array): A2sReply {
  // Protocol (1 byte), then the name.
  let at = skipString(bytes, 6);
  const mapStart = at;
  at = skipString(bytes, at);
  const mapEnd = at - 1;
  at = skipString(bytes, at); // folder
  at = skipString(bytes, at); // game
  // App id (2), players, max players, bots, server type, environment, visibility, VAC.
  if (at < 0 || at + 9 > bytes.length) return MALFORMED;
  const appId = (bytes[at] as number) | ((bytes[at + 1] as number) << 8);
  const players = bytes[at + 2] as number;
  const maxPlayers = bytes[at + 3] as number;
  const bots = bytes[at + 4] as number;
  at += 9;
  if (appId === THE_SHIP_APP_ID) at += 3;
  at = skipString(bytes, at); // version
  if (at < 0) return MALFORMED;
  if (at < bytes.length && !hasExtraData(bytes, at)) return MALFORMED;
  const map = readMap(bytes.subarray(mapStart, mapEnd));
  return map === undefined
    ? { type: "info", players, maxPlayers, bots }
    : { type: "info", players, maxPlayers, bots, map };
}

/** The index after the NUL ending the string at `at`, or -1 when there is none. */
function skipString(bytes: Uint8Array, at: number): number {
  if (at < 0 || at >= bytes.length) return -1;
  const end = bytes.indexOf(0, at);
  return end < 0 ? -1 : end + 1;
}

/** True when the extra-data flag at `at` is followed by every field it announces. */
function hasExtraData(bytes: Uint8Array, flagAt: number): boolean {
  const flag = bytes[flagAt] as number;
  let at = flagAt + 1;
  if (flag & 0x80) at += 2; // the game port
  if (flag & 0x10) at += 8; // the server's Steam id
  if (flag & 0x40) at = skipString(bytes, at + 2); // the SourceTV port and name
  if (at >= 0 && flag & 0x20) at = skipString(bytes, at); // keywords
  if (at >= 0 && flag & 0x01) at += 8; // the game id
  return at >= 0 && at <= bytes.length;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The map's text, or undefined when it isn't UTF-8, holds a refused character or is too long. */
function readMap(bytes: Uint8Array): string | undefined {
  let map: string;
  try {
    map = decoder.decode(bytes);
  } catch {
    return undefined;
  }
  return map.length > MAP_MAX_LENGTH || hasControlCharacter(map) ? undefined : map;
}

/**
 * The characters a map may not hold, as a regular expression class's ranges in `\u` escapes (so
 * the source holds no invisible character): C0 controls, DEL and C1 controls; zero-width
 * characters and the byte order mark (U+200B to U+200F, U+FEFF); the line and paragraph
 * separators (U+2028, U+2029); and the bidi embeddings, overrides and isolates (U+202A to U+202E,
 * U+2066 to U+2069), which can make a map read as something else.
 */
const MAP_REFUSED = [
  "\\u0000-\\u001f",
  "\\u007f-\\u009f",
  "\\u200b-\\u200f",
  "\\u2028\\u2029",
  "\\u202a-\\u202e",
  "\\u2066-\\u2069",
  "\\ufeff",
].join("");

/** A whole map without a refused character: the schema's `pattern` for `map`. */
export const MAP_PATTERN = new RegExp(`^[^${MAP_REFUSED}]*$`);

const REFUSED_CHARACTER = new RegExp(`[${MAP_REFUSED}]`);

/** True when the text holds a control character or a hidden one (see {@link MAP_PATTERN}). */
export function hasControlCharacter(text: string): boolean {
  return REFUSED_CHARACTER.test(text);
}

/**
 * The A2S_INFO fields needed by the outside migration check (feature 092, FR-9250): map, folder,
 * game, max players and the optional advertised game port from EDF (`0x80`). Never includes the
 * server's name.
 */
export interface A2sInfo {
  readonly map: string;
  readonly folder: string;
  readonly game: string;
  readonly maxPlayers: number;
  readonly gamePort?: number;
}

/** A parsed A2S_INFO reply for migration checks: challenge, info (never `name`), or `malformed`. */
export type A2sInfoReply =
  | { readonly type: "challenge"; readonly challenge: Uint8Array }
  | { readonly type: "info"; readonly info: A2sInfo }
  | { readonly type: "malformed" };

const INFO_TEXT_MAX_LENGTH = 256;

/**
 * Parses one A2S_INFO datagram for the outside migration check (feature 092, FR-9250).
 *
 * Walks past `name` as a raw NUL-terminated byte span without decoding it (never calls
 * `TextDecoder` on `name` and never returns a `name` property). Decodes `map`, `folder`, and
 * `game`, reads `maxPlayers`, skips `version`, and reads EDF `0x80` (`gamePort`, uint16 LE) when
 * present. Returns `{ type: "malformed" }` on any truncated or invalid datagram; never throws.
 */
export function parseA2sInfoReply(bytes: Uint8Array): A2sInfoReply {
  if (bytes.length > A2S_MAX_DATAGRAM_BYTES || bytes.length < 5) return { type: "malformed" };
  for (let i = 0; i < 4; i++) if (bytes[i] !== HEADER) return { type: "malformed" };
  if (bytes[4] === CHALLENGE_TYPE) {
    if (bytes.length < 5 + CHALLENGE_BYTES) return { type: "malformed" };
    return { type: "challenge", challenge: new Uint8Array(bytes.subarray(5, 5 + CHALLENGE_BYTES)) };
  }
  if (bytes[4] !== INFO_TYPE) return { type: "malformed" };
  return parseInfoFull(bytes);
}

function parseInfoFull(bytes: Uint8Array): A2sInfoReply {
  // Protocol (byte 5), then server name starting at byte 6: skipped as raw bytes, never decoded.
  let at = skipString(bytes, 6);
  if (at < 0) return { type: "malformed" };

  const mapStart = at;
  at = skipString(bytes, at);
  if (at < 0) return { type: "malformed" };
  const mapEnd = at - 1;

  const folderStart = at;
  at = skipString(bytes, at);
  if (at < 0) return { type: "malformed" };
  const folderEnd = at - 1;

  const gameStart = at;
  at = skipString(bytes, at);
  if (at < 0) return { type: "malformed" };
  const gameEnd = at - 1;

  // App id (2), players, max players, bots, server type, environment, visibility, VAC.
  if (at + 9 > bytes.length) return { type: "malformed" };
  const appId = (bytes[at] as number) | ((bytes[at + 1] as number) << 8);
  const maxPlayers = bytes[at + 3] as number;
  at += 9;
  if (appId === THE_SHIP_APP_ID) {
    if (at + 3 > bytes.length) return { type: "malformed" };
    at += 3;
  }

  at = skipString(bytes, at); // version (skipped, never decoded)
  if (at < 0) return { type: "malformed" };

  let gamePort: number | undefined;
  if (at < bytes.length) {
    if (!hasExtraData(bytes, at)) return { type: "malformed" };
    const flag = bytes[at] as number;
    if (flag & 0x80) {
      if (at + 3 > bytes.length) return { type: "malformed" };
      gamePort = (bytes[at + 1] as number) | ((bytes[at + 2] as number) << 8);
    }
  }

  const map = readInfoText(bytes.subarray(mapStart, mapEnd));
  const folder = readInfoText(bytes.subarray(folderStart, folderEnd));
  const game = readInfoText(bytes.subarray(gameStart, gameEnd));
  if (map === undefined || folder === undefined || game === undefined) return { type: "malformed" };

  const info: A2sInfo =
    gamePort === undefined
      ? { map, folder, game, maxPlayers }
      : { map, folder, game, maxPlayers, gamePort };
  return { type: "info", info };
}

function readInfoText(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return undefined;
  }
  return text.length > INFO_TEXT_MAX_LENGTH || hasControlCharacter(text) ? undefined : text;
}
