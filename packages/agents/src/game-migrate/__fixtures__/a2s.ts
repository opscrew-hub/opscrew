/**
 * Synthetic A2S_INFO reply builders and fake UDP sockets for game runtime migration check tests
 * (feature 092, T9210, tasks.md "Fixtures"). Never imports another package's internals.
 */
import type { CreateQuerySocket, QuerySocket } from "@opscrew/server-agent";
import { type FixtureGameId, GAME_FIXTURES } from "./plans";

const HEADER = [0xff, 0xff, 0xff, 0xff];
const encoder = new TextEncoder();

/** Distinctive synthetic server name searched in tests to prove it never reaches any output/state. */
export const DISTINCTIVE_SERVER_NAME = "Fixture Distinctive Sentinel Quillon Nine";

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

/** Input fields for building a synthetic A2S_INFO reply datagram. */
export interface A2sReplyFixtureInput {
  readonly map: string;
  readonly folder: string;
  readonly game: string;
  readonly maxPlayers: number;
  /** Distinctive server name (defaults to {@link DISTINCTIVE_SERVER_NAME}). */
  readonly name?: string | Uint8Array;
  /** Optional advertised game port encoded in EDF `0x80` (`uint16 LE`). */
  readonly gamePort?: number | undefined;
  readonly players?: number;
  readonly bots?: number;
  readonly appId?: number;
  readonly version?: string;
  /** Optional non-port EDF fields (for testing EDF present without `0x80`). */
  readonly extraSteamId?: number;
  readonly extraKeywords?: string;
}

/** Builds a synthetic A2S_INFO challenge reply (`FF FF FF FF 41 <4-byte key>`). */
export function buildA2sChallengeReply(
  key: readonly number[] = [0x0a, 0x0b, 0x0c, 0x0d],
): Uint8Array {
  return new Uint8Array([...HEADER, 0x41, ...key]);
}

/**
 * Builds a synthetic Valve A2S_INFO reply (`FF FF FF FF 49 ...`) with `map`, `folder`, `game`,
 * `maxPlayers`, a distinctive `name`, and an optional `gamePort` in EDF (`0x80`).
 */
export function buildA2sInfoReply(input: A2sReplyFixtureInput): Uint8Array {
  const name = input.name ?? DISTINCTIVE_SERVER_NAME;
  const bytes: number[] = [
    ...HEADER,
    0x49,
    17, // protocol
    ...cString(name),
    ...cString(input.map),
    ...cString(input.folder),
    ...cString(input.game),
    ...u16(input.appId ?? 0),
    input.players ?? 0,
    input.maxPlayers,
    input.bots ?? 0,
    0x64, // dedicated server ('d')
    0x6c, // linux ('l')
    0, // visibility
    0, // vac
    ...cString(input.version ?? "1.0.0-fixture"),
  ];

  let edf = 0;
  const extra: number[] = [];
  if (input.gamePort !== undefined) {
    edf |= 0x80;
    extra.push(...u16(input.gamePort));
  }
  if (input.extraSteamId !== undefined) {
    edf |= 0x10;
    extra.push(...u64(input.extraSteamId));
  }
  if (input.extraKeywords !== undefined) {
    edf |= 0x20;
    extra.push(...cString(input.extraKeywords));
  }
  if (edf !== 0) {
    bytes.push(edf, ...extra);
  }
  return new Uint8Array(bytes);
}

/** Builds a synthetic A2S_INFO reply matching `GAME_FIXTURES[gameId]`. */
export function gameFixtureA2sReply(
  gameId: FixtureGameId,
  overrides: Partial<A2sReplyFixtureInput> = {},
): Uint8Array {
  const spec = GAME_FIXTURES[gameId];
  return buildA2sInfoReply({
    map: spec.a2s.map,
    folder: spec.a2s.folder,
    game: spec.a2s.game,
    maxPlayers: spec.a2s.maxPlayers,
    gamePort: spec.a2s.gamePort,
    name: DISTINCTIVE_SERVER_NAME,
    ...overrides,
  });
}

export interface FakeA2sAnswer {
  readonly reply?: Uint8Array;
  readonly error?: Error;
  readonly afterMs?: number;
}

export interface FakeA2sSocketRecord {
  readonly type: string;
  readonly connectedTo?: { readonly host: string; readonly port: number };
  readonly sent: Uint8Array[];
  closeCount: number;
}

export interface FakeA2sSocketScript {
  readonly answers?: readonly FakeA2sAnswer[];
  readonly connectError?: Error;
}

/**
 * Creates a fake {@link CreateQuerySocket} for offline A2S tests.
 *
 * Accepts either a static script reused for every socket, or a factory `(socketIndex) => script`
 * so polling tests can vary answers across polls (e.g. unavailable during boot, then challenge +
 * matching A2S_INFO).
 */
export function createFakeA2sSockets(
  scriptOrFactory: FakeA2sSocketScript | ((socketIndex: number) => FakeA2sSocketScript),
): {
  readonly createSocket: CreateQuerySocket;
  readonly sockets: FakeA2sSocketRecord[];
} {
  const sockets: FakeA2sSocketRecord[] = [];
  const createSocket: CreateQuerySocket = (type) => {
    const index = sockets.length;
    const script =
      typeof scriptOrFactory === "function" ? scriptOrFactory(index) : scriptOrFactory;
    let connectedTo: { readonly host: string; readonly port: number } | undefined;
    const record: FakeA2sSocketRecord = {
      type,
      get connectedTo() {
        return connectedTo;
      },
      sent: [],
      closeCount: 0,
    };
    sockets.push(record);

    const messageListeners: ((msg: Uint8Array) => void)[] = [];
    const errorListeners: ((err: Error) => void)[] = [];
    let closed = false;

    const schedule = (afterMs: number | undefined, fn: () => void) => {
      if (afterMs !== undefined && afterMs > 0) {
        setTimeout(() => {
          if (!closed) fn();
        }, afterMs);
      } else {
        queueMicrotask(() => {
          if (!closed) fn();
        });
      }
    };

    const socket: QuerySocket = {
      connect(port, address, callback) {
        connectedTo = { host: address, port };
        queueMicrotask(() => callback(script.connectError));
      },
      send(message, callback) {
        const sendIndex = record.sent.length;
        record.sent.push(new Uint8Array(message));
        queueMicrotask(() => callback(null));
        const step = script.answers?.[sendIndex];
        if (!step) return;
        schedule(step.afterMs, () => {
          if (step.error) {
            for (const listener of errorListeners) listener(step.error);
          } else if (step.reply) {
            for (const listener of messageListeners) listener(step.reply);
          }
        });
      },
      on(event: "message" | "error", listener: ((arg: Uint8Array) => void) | ((arg: Error) => void)) {
        if (event === "message") {
          messageListeners.push(listener as (arg: Uint8Array) => void);
        } else {
          errorListeners.push(listener as (arg: Error) => void);
        }
        return socket;
      },
      close() {
        closed = true;
        record.closeCount++;
      },
    };
    return socket;
  };

  return { createSocket, sockets };
}

/** Creates a synthetic `ECONNREFUSED` socket error. */
export function a2sConnectionRefused(): Error {
  const err = new Error("read ECONNREFUSED") as NodeJS.ErrnoException;
  err.code = "ECONNREFUSED";
  return err;
}
