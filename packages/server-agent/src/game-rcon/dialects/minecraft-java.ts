/**
 * Minecraft Java RCON dialect (T9122, #634): Source TCP, Docker + LinuxGSM (`mcserver`,
 * `pmcserver`), UUID commands (`execute as <uuid> run ... @s[type=player]`, 1.13+) and
 * founder-approved `bans.remove` (ADR 0043, 2026-12-26).
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  actingStepFailure,
  checkHandlerArgs,
  cleanText,
  lengthOf,
  MAX_ROSTER_ENTRIES,
  PLAYER_NAME_PARAM,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  refusalMessage,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  UNRECOGNIZED_REPLY_ERROR,
  UUID_PARAM,
  UUID_PATTERN,
  unsupportedHandlerReply,
} from "./common";

export const MINECRAFT_NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
/** Maximum entries returned by `bans.list` (separate from the 256-player roster limit). */
export const MINECRAFT_MAX_BAN_LIST_ENTRIES = 1_000;

const UUID_RE = new RegExp(UUID_PATTERN);
const LIST_UUIDS_RE = /^There are (\d+) of a max of (\d+) players online: ([^\r\n]*)\r?\n?$/;
const LIST_ENTRY_RE =
  /^([A-Za-z0-9_]{1,16}) \(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)$/;
const KICKED_RE = /^Kicked ([A-Za-z0-9_]{1,16}): Kicked by an operator\r?\n?$/;
const BANNED_RE = /^Banned ([A-Za-z0-9_]{1,16}): Banned by an operator\.\r?\n?$/;
const ALREADY_BANNED_RE = /^Nothing changed\. The player is already banned\r?\n?$/;
const NO_PLAYER_FOUND_RE = /^No player was found\r?\n?$/;

const PLAYER_PARAMS = {
  playerId: UUID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const MINECRAFT_JAVA_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["mcserver", "pmcserver"],
  playerId: UUID_PARAM,
  banId: UUID_PARAM,
  banListFile: "banned-players.json",
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: UUID_PARAM } },
  },
  unsupported: ["announce", "players.ban"],
} as const satisfies RconDialectSpec;

export type MinecraftJavaHandlerId = keyof typeof MINECRAFT_JAVA_DIALECT.handlers;

export interface MinecraftJavaPlayer {
  readonly playerId: string;
  readonly name: string;
}

export interface MinecraftJavaBan {
  readonly identityId: string;
  readonly name: string;
  readonly remaining?: string;
}

export type ParseMinecraftPlayersResult =
  | { readonly ok: true; readonly players: readonly MinecraftJavaPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseMinecraftBansResult =
  | { readonly ok: true; readonly bans: readonly MinecraftJavaBan[] }
  | { readonly ok: false; readonly code: "ambiguous" }
  | { readonly ok: false; readonly code: "too-large"; readonly count: number };

export function parseMinecraftJavaPlayers(answer: string): ParseMinecraftPlayersResult {
  const match = LIST_UUIDS_RE.exec(answer);
  if (match === null) return { ok: false, code: "ambiguous" };
  const count = Number(match[1]);
  const max = Number(match[2]);
  const tail = match[3] ?? "";
  if (
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(max) ||
    count < 0 ||
    count > MAX_ROSTER_ENTRIES
  ) {
    return { ok: false, code: "ambiguous" };
  }
  if (count === 0)
    return tail === "" ? { ok: true, players: [] } : { ok: false, code: "ambiguous" };
  if (tail === "") return { ok: false, code: "ambiguous" };
  const parts = tail.split(", ");
  if (parts.length !== count) return { ok: false, code: "ambiguous" };
  const seen = new Set<string>();
  const players: MinecraftJavaPlayer[] = [];
  for (const part of parts) {
    const entry = LIST_ENTRY_RE.exec(part);
    const name = entry?.[1];
    const uuid = entry?.[2];
    if (name === undefined || uuid === undefined || seen.has(uuid)) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(uuid);
    players.push({ playerId: uuid, name });
  }
  return { ok: true, players };
}

const isMinecraftRosterComplete = (answer: string): boolean => parseMinecraftJavaPlayers(answer).ok;

interface RawBanEntry {
  readonly uuid: string;
  readonly rawName: string;
  readonly expires?: string;
}

/** Parses every entry of `banned-players.json` (already bounded to <= 1 MiB by the file reader). */
function parseRawBanEntries(text: string): readonly RawBanEntry[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  const entries: RawBanEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
    const e = item as Record<string, unknown>;
    if (typeof e.uuid !== "string" || !UUID_RE.test(e.uuid) || typeof e.name !== "string") {
      return undefined;
    }
    entries.push({
      uuid: e.uuid.toLowerCase(),
      rawName: e.name,
      ...(typeof e.expires === "string" && e.expires.length > 0 && e.expires.length <= 64
        ? { expires: cleanText(e.expires) }
        : {}),
    });
  }
  return entries;
}

export function parseMinecraftJavaBans(text: string): ParseMinecraftBansResult {
  const raw = parseRawBanEntries(text);
  if (raw === undefined) return { ok: false, code: "ambiguous" };
  if (raw.length > MINECRAFT_MAX_BAN_LIST_ENTRIES) {
    return { ok: false, code: "too-large", count: raw.length };
  }
  const seen = new Set<string>();
  const bans: MinecraftJavaBan[] = [];
  for (const e of raw) {
    if (e.rawName.length === 0 || e.rawName.length > 64 || seen.has(e.uuid)) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(e.uuid);
    bans.push({
      identityId: e.uuid,
      name: cleanText(e.rawName),
      ...(e.expires !== undefined ? { remaining: e.expires } : {}),
    });
  }
  return { ok: true, bans };
}

function banFileError(code: string): RconControlReply {
  return code === "missing-file"
    ? {
        ok: false,
        receipt: "none",
        code: "no-handler",
        error:
          "banned-players.json is not present in the game's folder, so this control is not offered.",
      }
    : {
        ok: false,
        receipt: "none",
        code: "ambiguous",
        error:
          "banned-players.json could not be read safely (it must be a regular file of at most 1 MiB).",
      };
}

export function createMinecraftJavaDialect({
  adapter,
  redact,
  readBanListFile,
  hasBanListFile,
}: RconDialectOptions): RconDialect {
  requireRedact("createMinecraftJavaDialect", redact);
  const supports = (handler: string): boolean => {
    if (!Object.hasOwn(MINECRAFT_JAVA_DIALECT.handlers, handler)) return false;
    if (handler === "bans.list" || handler === "bans.remove") {
      return readBanListFile !== undefined && (hasBanListFile === undefined || hasBanListFile());
    }
    return true;
  };

  return {
    id: "minecraft-java",
    protocol: MINECRAFT_JAVA_DIALECT.protocol,
    handlers: MINECRAFT_JAVA_DIALECT.handlers,
    unsupported: MINECRAFT_JAVA_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(
        "minecraft-java",
        MINECRAFT_JAVA_DIALECT,
        supports,
        handler,
        rawArgs,
      );
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as MinecraftJavaHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(
          adapter,
          { command: "list uuids", multiPacket: true, complete: isMinecraftRosterComplete },
          parseMinecraftJavaPlayers,
          redact,
          options,
        );
      }

      if (handlerId === "bans.list") {
        if (readBanListFile === undefined)
          return unsupportedHandlerReply("minecraft-java", handler);
        const file = await readBanListFile();
        if (!file.ok) return banFileError(file.code);
        const parsed = parseMinecraftJavaBans(file.text);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(file.text),
            code: "ambiguous",
            error:
              parsed.code === "too-large"
                ? `banned-players.json has ${parsed.count} entries, more than the ${MINECRAFT_MAX_BAN_LIST_ENTRIES} a ban list reply can show; inspect the file on the server.`
                : refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(file.text),
          bans: parsed.bans.map((entry) => ({
            identityId: entry.identityId,
            name: redact(entry.name),
            ...(entry.remaining !== undefined ? { remaining: redact(entry.remaining) } : {}),
          })),
        };
      }

      if (handlerId === "bans.remove") {
        // ADR 0043 2026-12-26 founder exception: resolve raw name strictly from banned-players.json,
        // verify exact ^[A-Za-z0-9_]{1,16}$ (never cleaned or cut) and uniqueness of both UUID and name,
        // send `pardon <name>` once, then re-read banned-players.json to confirm the UUID is gone.
        if (readBanListFile === undefined)
          return unsupportedHandlerReply("minecraft-java", handler);
        const before = await readBanListFile();
        if (!before.ok) return banFileError(before.code);
        const entries = parseRawBanEntries(before.text);
        if (entries === undefined) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const targetUuid = (args.identityId as string).toLowerCase();
        const uuidMatches = entries.filter((e) => e.uuid === targetUuid);
        if (uuidMatches.length === 0) {
          return {
            ok: false,
            receipt: "none",
            code: "ban-gone",
            error: refusalMessage("ban-gone", "ban list"),
          };
        }
        const target = uuidMatches[0];
        if (
          uuidMatches.length > 1 ||
          target === undefined ||
          !MINECRAFT_NAME_RE.test(target.rawName)
        ) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const nameLower = target.rawName.toLowerCase();
        if (entries.filter((e) => e.rawName.toLowerCase() === nameLower).length !== 1) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }

        const results = await adapter.runSession(
          [{ command: `pardon ${target.rawName}` }],
          options,
        );
        const fail = actingStepFailure(results, 1, undefined, "ban list");
        if (fail !== undefined) return fail;
        const act = results[0];
        const receipt = act?.receipt ?? "acknowledged";
        const answerLength = act?.answer !== undefined ? lengthOf(act.answer) : undefined;

        const after = await readBanListFile();
        const afterEntries = after.ok ? parseRawBanEntries(after.text) : undefined;
        if (!after.ok || afterEntries === undefined) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The pardon command was sent, but banned-players.json could not be checked afterwards; refresh the ban list.",
          };
        }
        if (afterEntries.some((e) => e.uuid === targetUuid)) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The pardon command was sent, but the UUID is still in banned-players.json; refresh the ban list.",
          };
        }
        return {
          ok: true,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
        };
      }

      const playerId = (args.playerId as string).toLowerCase();
      const playerName = args.playerName as string;
      let matchedUuid: string | undefined;
      let matchedName: string | undefined;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "list uuids",
          multiPacket: true,
          complete: isMinecraftRosterComplete,
          check: (res): RconCheck => {
            const r = resolveRosterEntry(
              res,
              parseMinecraftJavaPlayers,
              playerId,
              playerName,
              redact,
              false,
            );
            if (!r.ok) {
              stopCode = r.check.code;
              return r.check;
            }
            if (!MINECRAFT_NAME_RE.test(r.entry.name)) {
              stopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            matchedUuid = r.entry.playerId;
            matchedName = r.entry.name;
            return { stop: false };
          },
        },
        {
          get command() {
            const act = handlerId === "players.kick" ? "kick" : "ban";
            return `execute as ${matchedUuid ?? playerId} run ${act} @s[type=player]`;
          },
        },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results, steps.length, stopCode, "roster");
      if (fail !== undefined) return fail;
      const act = results[1];
      if (act === undefined) {
        return {
          ok: false,
          receipt: "none",
          code: "unreachable",
          error: refusalMessage("unreachable", "roster"),
        };
      }
      const answer = act.answer ?? "";
      if (act.truncated === true) {
        return {
          ok: false,
          receipt: act.receipt,
          ...(act.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
          code: "ambiguous",
          error: UNRECOGNIZED_REPLY_ERROR,
        };
      }
      if (act.receipt !== "answered") {
        // Minecraft 1.13+ `execute as <uuid> run ...` prints nothing when the UUID is no longer
        // online (so the player left between `list uuids` and the acting command). Re-read the
        // roster once to distinguish `player-gone` from an unrecognized empty answer.
        if (act.receipt === "acknowledged") {
          const [recheck] = await adapter.runSession(
            [{ command: "list uuids", multiPacket: true, complete: isMinecraftRosterComplete }],
            options,
          );
          const fresh =
            recheck?.receipt === "answered" &&
            recheck.truncated !== true &&
            recheck.answer !== undefined
              ? parseMinecraftJavaPlayers(recheck.answer)
              : undefined;
          if (fresh?.ok && !fresh.players.some((p) => p.playerId === (matchedUuid ?? playerId))) {
            return {
              ok: false,
              receipt: "acknowledged",
              code: "player-gone",
              error: refusalMessage("player-gone", "roster"),
            };
          }
        }
        return {
          ok: false,
          receipt: act.receipt,
          code: "ambiguous",
          error:
            "The command was sent, but the game gave no confirmation; read the roster before trying again.",
        };
      }
      if (NO_PLAYER_FOUND_RE.test(answer)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(answer),
          code: "player-gone",
          error: refusalMessage("player-gone", "roster"),
        };
      }
      if (handlerId === "players.kick") {
        if (KICKED_RE.exec(answer)?.[1] === matchedName) {
          return { ok: true, receipt: "answered", answerLength: lengthOf(answer) };
        }
      } else {
        if (BANNED_RE.exec(answer)?.[1] === matchedName) {
          return { ok: true, receipt: "answered", answerLength: lengthOf(answer) };
        }
        if (ALREADY_BANNED_RE.test(answer)) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(answer),
            code: "failed",
            error: "That player is already banned.",
          };
        }
      }
      return {
        ok: false,
        receipt: "answered",
        answerLength: lengthOf(answer),
        code: "ambiguous",
        error: UNRECOGNIZED_REPLY_ERROR,
      };
    },
  };
}
