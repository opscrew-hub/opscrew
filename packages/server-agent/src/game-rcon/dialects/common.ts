import { checkControlArgs } from "../../game-controls/args";
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconAdapter, RconRunOptions, RconStep } from "../adapter";
import type { RconResult } from "../receipt";

export type RconIdParam =
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "string"; readonly pattern: string; readonly maxLength: number };

export type RconNameEncode =
  | { readonly style: "bare" }
  | {
      readonly style: "quoted";
      readonly quote: '"' | "'";
      readonly escapes?: readonly (readonly [string, string])[];
    };

export type RconNameCompare =
  | "exact"
  | "case-insensitive"
  | "substring"
  | "case-insensitive-substring";

export interface RconNameArgSpec {
  readonly allowedPattern: string;
  readonly encode: RconNameEncode;
  readonly compare: RconNameCompare;
  readonly rejectPatterns?: readonly string[];
}

export interface RconDialectHandler {
  readonly permission: "monitor" | "admin";
  readonly params: Readonly<Record<string, ControlParam>>;
}

export interface RconDialectSpec {
  readonly protocol: string;
  readonly transport: "tcp" | "udp";
  readonly docker: boolean;
  readonly nativeServerScripts?: readonly string[];
  readonly configFile?: string;
  readonly playerId: RconIdParam;
  readonly banId?: RconIdParam;
  readonly banListFile?: string;
  readonly nameArg?: RconNameArgSpec;
  readonly handlers: Readonly<Record<string, RconDialectHandler>>;
  readonly unsupported: readonly string[];
}

export interface DialectRconConfigSettings {
  readonly address: string;
  readonly port: number;
  readonly password: string;
  readonly permission: "monitor" | "admin";
}

export type DialectRconConfigPatch =
  | { readonly changed: boolean; readonly bytes: Uint8Array }
  | undefined;

export type SetDialectRconConfig = (
  bytes: Uint8Array,
  settings: DialectRconConfigSettings | "off",
) => DialectRconConfigPatch;

export type ReadBanListResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly code: "missing-file" | "too-large" | "not-regular-file" | "read-failed";
    };

export interface RconDialect {
  readonly id: string;
  readonly protocol: string;
  readonly handlers: Readonly<Record<string, RconDialectHandler>>;
  readonly unsupported: readonly string[];
  supports(handler: string): boolean;
  run(
    handler: string,
    args: Readonly<Record<string, unknown>>,
    options: RconRunOptions,
  ): Promise<RconControlReply>;
}

export interface RconDialectOptions {
  readonly adapter: RconAdapter;
  readonly redact: (text: string) => string;
  readonly readBanListFile?: () => Promise<ReadBanListResult>;
  readonly hasBanListFile?: () => boolean;
}

export const MAX_ROSTER_ENTRIES = 256;
export const MAX_PLAYER_NAME_LENGTH = 64;
export const PLAYER_NAME_PATTERN = "^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$";
export const PLAYER_NAME_PARAM = {
  type: "string",
  pattern: PLAYER_NAME_PATTERN,
  maxLength: MAX_PLAYER_NAME_LENGTH,
} as const satisfies ControlParam;
export const UUID_PATTERN =
  "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$";
export const UUID_PARAM = {
  type: "string",
  pattern: UUID_PATTERN,
  maxLength: 36,
} as const satisfies RconIdParam;
export const NAME_ID_PATTERN = "^[0-9a-f]{32}$";
export const NAME_ID_PARAM = {
  type: "string",
  pattern: NAME_ID_PATTERN,
  maxLength: 32,
} as const satisfies RconIdParam;

const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;
export const ADDRESS_RE =
  /^(?:loopback|bot|unknown|\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|\[[0-9A-Fa-f:]+\](?::\d{1,5})?)$/;

export function splitLines(answer: string): string[] | undefined {
  if (answer.length === 0) return undefined;
  const normalized = answer.replace(/\r\n/g, "\n");
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === "\n") end -= 1;
  return end === 0 ? undefined : normalized.slice(0, end).split("\n");
}

export const cleanText = (text: string): string => text.replace(CONTROL_CHARS_RE, "\uFFFD");

export function formatPlayerName(
  rawName: string,
  redact: (text: string) => string,
): { readonly name: string; readonly cut: boolean } {
  const masked = cleanText(redact(cleanText(rawName)));
  const chars = [...masked];
  return chars.length <= MAX_PLAYER_NAME_LENGTH
    ? { name: masked, cut: false }
    : { name: chars.slice(0, MAX_PLAYER_NAME_LENGTH).join(""), cut: true };
}

export function suspiciousRowName(name: string): boolean {
  return name.length > 256 || /[\t\r\n\0]/.test(name);
}

export const lengthOf = (answer: string): number => [...answer].length;
export type ReadKind = "roster" | "ban list";

export function refusalMessage(code: string | undefined, readKind: ReadKind): string {
  switch (code) {
    case "player-gone":
      return "That player is no longer on the roster; refresh the roster before trying again.";
    case "player-changed":
      return "That player id now belongs to a different player; refresh the roster and pick again.";
    case "ban-gone":
      return "That identity is no longer on the ban list; refresh the ban list to confirm.";
    case "name-unsafe":
      return readKind === "roster"
        ? "That player's name cannot be sent safely on this game's console line, so nothing was sent; use the game's console directly if the plan grants it."
        : "That banned name cannot be sent safely on this game's console line, so nothing was sent; use the game's console directly if the plan grants it.";
    case "name-shared":
      return readKind === "roster"
        ? "More than one player on the roster matches that name under this game's rules, so nothing was sent; refresh the roster or use the game's console directly."
        : "More than one entry on the ban list matches that name under this game's rules, so nothing was sent; refresh the ban list or use the game's console directly.";
    case "ambiguous":
      return `The game's ${readKind} answer was ambiguous, so nothing was changed; refresh and try again.`;
    case "login-refused":
      return "The game refused the RCON password; restart the game before trying again.";
    case "login-timeout":
      return "The game did not answer the RCON login in time; check that RCON is enabled and running.";
    case "rcon-not-listening":
      return "The game isn't listening for RCON yet, so nothing was sent; wait until it has finished starting, then try again.";
    case "rcon-port-taken":
      return "Another program on the server uses the game's RCON port, so the agent didn't send the password; stop that program, restart the game, then try again.";
    case "rcon-port-unknown":
      return "The agent couldn't check which program uses the game's RCON port, so it didn't send the password; restart the agent's service on the server, then try again.";
    case "refused-or-limited":
      return "The game refused or rate-limited the console command; check the game before trying again.";
    case "unreachable":
      return "The agent could not reach the game's RCON port; check that the game is running.";
    default:
      return `The game didn't answer the ${readKind} read, so nothing was changed; try again.`;
  }
}

export const acknowledgedNote = (readKind: ReadKind): string =>
  `The game took the command without saying what it did; read the ${readKind} to confirm.`;

export function unsupportedHandlerReply(dialectId: string, handler: string): RconControlReply {
  return {
    ok: false,
    receipt: "none",
    code: "no-handler",
    error:
      handler === "announce"
        ? `The ${dialectId} dialect does not support announce; remove this control.`
        : `The ${dialectId} dialect does not support this handler; remove or replace this control.`,
  };
}

export function requireRedact(dialectName: string, redact: unknown): void {
  if (typeof redact !== "function") {
    throw new Error(
      `${dialectName} requires a redact function so player and ban names are always redacted.`,
    );
  }
}

export function readFailureReply(
  res: RconResult | undefined,
  readKind: ReadKind,
): RconControlReply | undefined {
  if (!res || res.receipt === "none" || res.receipt === "unknown") {
    return {
      ok: false,
      receipt: res?.receipt ?? "none",
      code: res?.code ?? "unreachable",
      error: refusalMessage(res?.code, readKind),
    };
  }
  if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
    return {
      ok: false,
      receipt: res.receipt,
      ...(res.answer !== undefined ? { answerLength: lengthOf(res.answer) } : {}),
      code: "ambiguous",
      error: refusalMessage("ambiguous", readKind),
    };
  }
  return undefined;
}

export function checkHandlerArgs(
  id: string,
  spec: RconDialectSpec,
  supports: (h: string) => boolean,
  handler: string,
  rawArgs: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly args: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reply: RconControlReply } {
  const entry = supports(handler) ? spec.handlers[handler] : undefined;
  if (entry === undefined) return { ok: false, reply: unsupportedHandlerReply(id, handler) };
  const checked = checkControlArgs(entry.params, rawArgs);
  if (!checked.ok) {
    return {
      ok: false,
      reply: { ok: false, receipt: "none", code: "invalid-args", error: checked.error },
    };
  }
  return { ok: true, args: checked.args };
}

export type ParsedPlayers<T extends { readonly playerId: string | number; readonly name: string }> =
  | { readonly ok: true; readonly players: readonly T[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export async function runRosterList<
  T extends { readonly playerId: string | number; readonly name: string },
>(
  adapter: RconAdapter,
  step: RconStep,
  parse: (answer: string) => ParsedPlayers<T>,
  redact: (text: string) => string,
  options: RconRunOptions,
): Promise<RconControlReply> {
  const [res] = await adapter.runSession([step], options);
  const fail = readFailureReply(res, "roster");
  if (fail !== undefined) return fail;
  const answer = res?.answer ?? "";
  const parsed = parse(answer);
  if (!parsed.ok) {
    return {
      ok: false,
      receipt: "answered",
      answerLength: lengthOf(answer),
      code: "ambiguous",
      error: refusalMessage("ambiguous", "roster"),
    };
  }
  return {
    ok: true,
    receipt: "answered",
    answerLength: lengthOf(answer),
    players: parsed.players.map((p) => ({
      playerId: p.playerId,
      name: formatPlayerName(p.name, redact).name,
    })),
  };
}

export function resolveRosterEntry<
  T extends { readonly playerId: string | number; readonly name: string },
>(
  res: RconResult,
  parse: (answer: string) => ParsedPlayers<T>,
  playerId: string | number,
  playerName: string,
  redact: (text: string) => string,
  isSlot: boolean,
):
  | { readonly ok: true; readonly entry: T }
  | { readonly ok: false; readonly check: { readonly stop: true; readonly code: string } } {
  if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
    return { ok: false, check: { stop: true, code: "ambiguous" } };
  }
  const parsed = parse(res.answer);
  if (!parsed.ok) return { ok: false, check: { stop: true, code: "ambiguous" } };
  const matches = parsed.players.filter((p) => p.playerId === playerId);
  if (matches.length === 0) return { ok: false, check: { stop: true, code: "player-gone" } };
  if (matches.length > 1) return { ok: false, check: { stop: true, code: "ambiguous" } };
  const entry = matches[0];
  if (entry === undefined) return { ok: false, check: { stop: true, code: "player-changed" } };
  const formatted = formatPlayerName(entry.name, redact);
  if (formatted.name !== playerName) {
    return { ok: false, check: { stop: true, code: "player-changed" } };
  }
  if (isSlot && formatted.cut) return { ok: false, check: { stop: true, code: "ambiguous" } };
  return { ok: true, entry };
}

export function actingStepFailure(
  results: readonly RconResult[],
  expectedSteps: number,
  stopCode: string | undefined,
  readKind: ReadKind,
): RconControlReply | undefined {
  if (stopCode !== undefined) {
    return {
      ok: false,
      receipt: "none",
      code: stopCode,
      error: refusalMessage(stopCode, readKind),
    };
  }
  if (results.length !== expectedSteps) {
    const failed = results.find((s) => s.receipt === "none" || s.receipt === "unknown");
    const code = failed?.code ?? "ambiguous";
    return { ok: false, receipt: "none", code, error: refusalMessage(code, readKind) };
  }
  const act = results[expectedSteps - 1];
  if (act === undefined || act.receipt === "none" || act.receipt === "unknown") {
    const code = act?.code ?? "unreachable";
    const receipt = act?.receipt ?? "none";
    return {
      ok: false,
      receipt,
      code,
      error:
        receipt === "unknown"
          ? `The command was sent and may have run; read the ${readKind} first.`
          : refusalMessage(code, readKind),
    };
  }
  return undefined;
}

export const UNRECOGNIZED_REPLY_ERROR =
  "The command was sent, but the game returned unrecognized text; verify on the roster before trying again.";
