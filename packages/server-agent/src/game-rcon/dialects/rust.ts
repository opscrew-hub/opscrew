// Rust RCON dialect (T9121, #634): webrcon TCP on rustserver, players.list alone.
import type { RconControlReply } from "../../game-controls/dispatch";
import {
  checkHandlerArgs,
  cleanText,
  MAX_ROSTER_ENTRIES,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  requireRedact,
  runRosterList,
} from "./common";

export const RUST_STEAM_ID_PATTERN = "^[0-9]{17}$";
const STEAM_ID_RE = new RegExp(RUST_STEAM_ID_PATTERN);
const RUST_PLAYER_ID = { type: "string", pattern: RUST_STEAM_ID_PATTERN, maxLength: 17 } as const;

export const RUST_DIALECT = {
  protocol: "webrcon",
  transport: "tcp",
  docker: false,
  nativeServerScripts: ["rustserver"],
  playerId: RUST_PLAYER_ID,
  handlers: { "players.list": { permission: "monitor", params: {} } },
  unsupported: [
    "announce",
    "players.kick",
    "players.ban",
    "players.ban-permanent",
    "bans.list",
    "bans.remove",
  ],
} as const satisfies RconDialectSpec;

export interface RustPlayer {
  readonly playerId: string;
  readonly name: string;
}

export type ParseRustPlayersResult =
  | { readonly ok: true; readonly players: readonly RustPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export function parseRustPlayers(answer: string): ParseRustPlayersResult {
  let raw: unknown;
  try {
    raw = JSON.parse(answer);
  } catch {
    return { ok: false, code: "ambiguous" };
  }
  if (!Array.isArray(raw) || raw.length > MAX_ROSTER_ENTRIES)
    return { ok: false, code: "ambiguous" };
  const seen = new Set<string>();
  const players: RustPlayer[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "ambiguous" };
    }
    const e = item as Record<string, unknown>;
    if (
      typeof e.SteamID !== "string" ||
      !STEAM_ID_RE.test(e.SteamID) ||
      typeof e.DisplayName !== "string" ||
      e.DisplayName.length > 256 ||
      seen.has(e.SteamID)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(e.SteamID);
    players.push({ playerId: e.SteamID, name: cleanText(e.DisplayName) });
  }
  return { ok: true, players };
}

export function createRustDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createRustDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(RUST_DIALECT.handlers, handler);

  return {
    id: "rust",
    protocol: RUST_DIALECT.protocol,
    handlers: RUST_DIALECT.handlers,
    unsupported: RUST_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("rust", RUST_DIALECT, supports, handler, rawArgs);
      return checked.ok
        ? runRosterList(adapter, { command: "playerlist" }, parseRustPlayers, redact, options)
        : checked.reply;
    },
  };
}
