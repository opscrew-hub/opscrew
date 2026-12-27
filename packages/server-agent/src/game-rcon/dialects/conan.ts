/**
 * Conan Exiles (`ceserver`) RCON dialect (T9135, #634; research.md R12): native `source` TCP
 * with `zeroId: true` (passed on by `native-game-rcon.ts`).
 *
 * Parses the six-column `listplayers` table (`Idx | Char name | Player name | User ID |
 * Platform ID | Platform Name`), failing closed when any name holds `|`. Kicks with
 * `kickplayer platformid <id> Kicked`, proven by a second `listplayers`. No ban handlers.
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
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
} from "./common";

export const CONAN_PLATFORM_ID_PATTERN = "^[A-Za-z0-9_-]{4,64}$";
const PLATFORM_ID_RE = new RegExp(CONAN_PLATFORM_ID_PATTERN);
const PLATFORM_ID_PARAM = {
  type: "string",
  pattern: CONAN_PLATFORM_ID_PATTERN,
  maxLength: 64,
} as const;
const PLAYER_PARAMS = {
  playerId: PLATFORM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const CONAN_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: false,
  nativeServerScripts: ["ceserver"],
  playerId: PLATFORM_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type ConanHandlerId = keyof typeof CONAN_DIALECT.handlers;

export interface ConanPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export type ParseConanPlayersResult =
  | { readonly ok: true; readonly players: readonly ConanPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const EXPECTED_HEADER = [
  "Idx",
  "Char name",
  "Player name",
  "User ID",
  "Platform ID",
  "Platform Name",
];
const NON_NEG_INT_RE = /^\d+$/;
const PLATFORM_NAME_RE = /^[A-Za-z0-9 _.-]{1,32}$/;

/** Parses Conan Exiles six-column `listplayers` output. Fails closed on `|` inside names. */
export function parseConanPlayers(answer: string): ParseConanPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length === 0) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  if (lines.length === 0) return { ok: false, code: "ambiguous" };

  const headerCells = (lines[0] ?? "").split("|").map((c) => c.trim());
  if (
    headerCells.length !== EXPECTED_HEADER.length ||
    headerCells.some((cell, i) => cell !== EXPECTED_HEADER[i])
  ) {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(1).filter((line) => line.trim() !== "");
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seenIds = new Set<string>();
  const players: ConanPlayer[] = [];
  for (const row of rows) {
    const cells = row.split("|").map((c) => c.trim());
    if (cells.length !== 6) return { ok: false, code: "ambiguous" };
    const [idx, _charName, rawName, _userId, platformId, platformName] = cells;
    if (
      idx === undefined ||
      rawName === undefined ||
      platformId === undefined ||
      platformName === undefined ||
      !NON_NEG_INT_RE.test(idx) ||
      !PLATFORM_ID_RE.test(platformId) ||
      !PLATFORM_NAME_RE.test(platformName) ||
      seenIds.has(platformId) ||
      suspiciousRowName(rawName)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenIds.add(platformId);
    players.push({ playerId: platformId, name: cleanText(rawName), rawName });
  }
  return { ok: true, players };
}

export function createConanDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createConanDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(CONAN_DIALECT.handlers, handler);

  return {
    id: "conan",
    protocol: CONAN_DIALECT.protocol,
    handlers: CONAN_DIALECT.handlers,
    unsupported: CONAN_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("conan", CONAN_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as ConanHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(
          adapter,
          { command: "listplayers" },
          parseConanPlayers,
          redact,
          options,
        );
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let lastOtherPlayerId: string | undefined;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "listplayers",
          check: (res): RconCheck => {
            const r = resolveRosterEntry(
              res,
              parseConanPlayers,
              playerId,
              playerName,
              redact,
              false,
            );
            if (!r.ok) {
              stopCode = r.check.code;
              return r.check;
            }
            const before = parseConanPlayers(res.answer ?? "");
            if (before.ok) {
              lastOtherPlayerId = before.players
                .filter((p) => p.playerId !== playerId)
                .at(-1)?.playerId;
            }
            return { stop: false };
          },
        },
        { command: `kickplayer platformid ${playerId} Kicked` },
        { command: "listplayers" },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const verify = results[2];
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseConanPlayers(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The kickplayer command was sent, but the confirmation listplayers read was ambiguous; read the roster to confirm.",
        };
      }
      if (after.players.some((p) => p.playerId === playerId)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "failed",
          error: "The player is still on the roster after kickplayer.",
        };
      }
      if (
        lastOtherPlayerId !== undefined &&
        !after.players.some((p) => p.playerId === lastOtherPlayerId)
      ) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "ambiguous",
          error:
            "The kickplayer command was sent, but the confirmation listplayers read may have stopped early (missing the last other player from before the kick); read the roster to confirm.",
        };
      }
      return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
    },
  };
}
