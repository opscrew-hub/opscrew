/**
 * Shared player/ban name check and encoder for games that act only on names (feature 091, T9123;
 * ADR 0043's 2026-12-26 #634 amendment; plan.md D11).
 *
 * A dialect supplies only its declarative {@link RconNameArgSpec} (anchored `allowedPattern`,
 * `encode` description, and `compare` mode). Callers pick an entry by its id — for name-only lists,
 * the first 32 hex characters of the raw name's UTF-8 SHA-256 ({@link nameEntryId}) — and never
 * supply raw console text. {@link resolveNameArg} takes the exact raw name from the freshly read
 * roster or ban list, refuses without sending anything whenever the name cannot be placed verbatim
 * (`name-unsafe`) or could match more than one entry under the game's matching rules
 * (`name-shared`), and never removes, replaces, or cuts a single character.
 */
import { createHash } from "node:crypto";
import { formatPlayerName, type RconNameArgSpec, type RconNameCompare } from "./common";

/** One entry from a freshly read roster or ban list. */
export interface NameArgEntry {
  /** Stable id returned in `players.list` / `bans.list` (for name-only lists, {@link nameEntryId}). */
  readonly id: string;
  /** Exact raw name as the game printed it, before any cleaning, redaction, or truncation. */
  readonly rawName: string;
}

/** Input to {@link resolveNameArg}. */
export interface ResolveNameArgInput {
  /** The dialect's declarative name rules (`allowedPattern`, `encode`, `compare`). */
  readonly spec: RconNameArgSpec;
  /** Every entry from the roster or ban list read right before this command. */
  readonly entries: readonly NameArgEntry[];
  /** The id chosen by the caller (`playerId` or `identityId`), never raw text for the line. */
  readonly targetId: string;
  /**
   * Optional display name the caller saw for `targetId` (roster actions). When set, verifies the
   * freshly read entry's formatted name still matches, otherwise refuses with `player-changed`.
   */
  readonly expectedName?: string;
  /** Secret redactor used alongside `expectedName` to match `players.list`'s display formatting. */
  readonly redact?: (text: string) => string;
  /** Determines the missing-entry refusal code (`player-gone` vs `ban-gone`). */
  readonly kind: "roster" | "ban";
}

export type NameArgRefusalCode =
  | "player-gone"
  | "player-changed"
  | "ban-gone"
  | "ambiguous"
  | "name-unsafe"
  | "name-shared";

export type NameArgResult =
  | {
      readonly ok: true;
      readonly entry: NameArgEntry;
      /** Encoded argument ready to place into the console line, representing `entry.rawName` verbatim. */
      readonly encoded: string;
    }
  | { readonly ok: false; readonly code: NameArgRefusalCode };

/**
 * Line breaks, C0/C1 control characters, Unicode replacement character (`U+FFFD`, from broken
 * UTF-8 bytes), lone surrogates (`\p{Cs}`), Unicode line/paragraph separators, and Unicode
 * bidirectional/direction-control characters — always `name-unsafe` in every dialect.
 */
const UNSAFE_CHAR_RE =
  /[\p{Cc}\p{Cs}\uFFFD\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

/** Characters unconditionally forbidden in a bare (unquoted) console argument. */
const BARE_FORBIDDEN_RE = /[\s"';\\]/;

/**
 * Forms a game console could interpret as a slot, numeric id, platform id, or target selector
 * rather than a literal player name — always `name-unsafe` in every dialect.
 */
const AMBIGUOUS_TOKEN_PATTERNS: readonly RegExp[] = [
  /^[+-]?\d+$/,
  /^#\d+$/,
  /^0[xX][0-9a-fA-F]+$/,
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  /^[0-9a-fA-F]{32}$/,
  /^STEAM_\d+:\d+:\d+$/i,
  /^\[[A-Za-z]:\d+:\d+\]$/,
  /^@/,
  /^(?:\*|\?)$/,
];

/**
 * Returns the first 32 lowercase hex characters of the raw name's UTF-8 SHA-256, used as `playerId`
 * or `identityId` when a game's list carries names alone (feature 091, T9123).
 */
export function nameEntryId(rawName: string): string {
  return createHash("sha256").update(rawName, "utf8").digest("hex").slice(0, 32);
}

function compileAnchored(pattern: string): RegExp | undefined {
  if (!pattern.startsWith("^") || !pattern.endsWith("$")) return undefined;
  try {
    return new RegExp(`^(?:${pattern})$`, "u");
  } catch {
    return undefined;
  }
}

function isValidPort(port: string): boolean {
  if (!/^\d{1,5}$/.test(port)) return false;
  const n = Number(port);
  return n >= 0 && n <= 65_535;
}

function isIpv4(text: string): boolean {
  const parts = text.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

function isIpv6Core(text: string): boolean {
  // Strip optional zone id (`fe80::1%eth0`).
  const zoneIdx = text.indexOf("%");
  const addr = zoneIdx === -1 ? text : text.slice(0, zoneIdx);
  if (zoneIdx !== -1 && !/^[A-Za-z0-9._-]+$/.test(text.slice(zoneIdx + 1))) return false;
  if (!addr.includes(":")) return false;
  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const right = halves.length === 2 && halves[1] !== "" ? (halves[1] ?? "").split(":") : [];
  const checkGroups = (groups: string[], allowTrailingIpv4: boolean): number | undefined => {
    let count = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i] ?? "";
      if (allowTrailingIpv4 && i === groups.length - 1 && g.includes(".")) {
        if (!isIpv4(g)) return undefined;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        count += 1;
      } else {
        return undefined;
      }
    }
    return count;
  };
  const leftCount = checkGroups(left, halves.length === 1);
  if (leftCount === undefined) return false;
  if (halves.length === 1) return leftCount === 8;
  const rightCount = checkGroups(right, true);
  if (rightCount === undefined) return false;
  return leftCount + rightCount < 8;
}

/**
 * True when `text` is an IPv4 address (with or without `:port`) or an IPv6 address (bare,
 * `[ipv6]`, or `[ipv6]:port`) — always `name-unsafe` so no console confuses a player name with a
 * network address.
 */
function isIpAddress(text: string): boolean {
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close === -1) return false;
    const inside = text.slice(1, close);
    if (!isIpv6Core(inside)) return false;
    const rest = text.slice(close + 1);
    return rest === "" || (rest.startsWith(":") && isValidPort(rest.slice(1)));
  }
  const colon = text.indexOf(":");
  if (colon === -1) return isIpv4(text);
  // Single colon: check `ipv4:port`. Multiple colons: bare IPv6.
  if (text.indexOf(":", colon + 1) === -1) {
    return isIpv4(text.slice(0, colon)) && isValidPort(text.slice(colon + 1));
  }
  return isIpv6Core(text);
}

function looksLikeSlotIdOrSelector(
  rawName: string,
  rejectPatterns: readonly string[] | undefined,
): boolean {
  const trimmed = rawName.trim();
  if (isIpAddress(rawName) || isIpAddress(trimmed)) return true;
  for (const re of AMBIGUOUS_TOKEN_PATTERNS) {
    if (re.test(rawName) || re.test(trimmed)) return true;
  }
  if (rejectPatterns !== undefined) {
    for (const pattern of rejectPatterns) {
      const re = compileAnchored(pattern);
      // Fail closed if a dialect configured an invalid or unanchored reject pattern.
      if (re === undefined) return true;
      if (re.test(rawName) || re.test(trimmed)) return true;
    }
  }
  return false;
}

function gameMatchesName(
  compare: RconNameCompare,
  targetRaw: string,
  candidateRaw: string,
): boolean {
  switch (compare) {
    case "exact":
      return candidateRaw === targetRaw;
    case "case-insensitive":
      return (
        candidateRaw.toLowerCase() === targetRaw.toLowerCase() ||
        candidateRaw.toUpperCase() === targetRaw.toUpperCase()
      );
    case "substring":
      return candidateRaw.includes(targetRaw);
    case "case-insensitive-substring":
      return (
        candidateRaw.toLowerCase().includes(targetRaw.toLowerCase()) ||
        candidateRaw.toUpperCase().includes(targetRaw.toUpperCase())
      );
  }
}

function checkAndEncodeName(
  spec: RconNameArgSpec,
  rawName: string,
):
  | { readonly ok: true; readonly encoded: string }
  | { readonly ok: false; readonly code: "name-unsafe" } {
  // Never empty, whitespace-only, or containing line breaks / control / direction characters.
  if (rawName.length === 0 || /^\s*$/.test(rawName) || UNSAFE_CHAR_RE.test(rawName)) {
    return { ok: false, code: "name-unsafe" };
  }
  // Never a name the game could read as a slot, an id, or a selector.
  if (looksLikeSlotIdOrSelector(rawName, spec.rejectPatterns)) {
    return { ok: false, code: "name-unsafe" };
  }
  // Must match the dialect's anchored allowed-character pattern in full: nothing removed or cut.
  const allowedRe = compileAnchored(spec.allowedPattern);
  if (allowedRe === undefined || !allowedRe.test(rawName)) {
    return { ok: false, code: "name-unsafe" };
  }

  if (spec.encode.style === "bare") {
    if (BARE_FORBIDDEN_RE.test(rawName)) return { ok: false, code: "name-unsafe" };
    return { ok: true, encoded: rawName };
  }

  const { quote, escapes } = spec.encode;
  if (quote !== '"' && quote !== "'") return { ok: false, code: "name-unsafe" };

  const escapeMap = new Map<string, string>();
  if (escapes !== undefined) {
    for (const [from, to] of escapes) {
      if (from.length !== 1 || to.length === 0 || UNSAFE_CHAR_RE.test(to) || escapeMap.has(from)) {
        return { ok: false, code: "name-unsafe" };
      }
      escapeMap.set(from, to);
    }
  }

  // Unescaped quotes or backslashes inside a quoted argument can break out of quoting.
  if (rawName.includes(quote) && !escapeMap.has(quote)) {
    return { ok: false, code: "name-unsafe" };
  }
  if (rawName.includes("\\") && !escapeMap.has("\\")) {
    return { ok: false, code: "name-unsafe" };
  }

  let body = "";
  for (const ch of rawName) {
    body += escapeMap.get(ch) ?? ch;
  }
  const encoded = `${quote}${body}${quote}`;
  if (UNSAFE_CHAR_RE.test(encoded)) return { ok: false, code: "name-unsafe" };
  return { ok: true, encoded };
}

/**
 * Checks and places a player's or ban's name for any dialect that acts only on names.
 *
 * Looks up `targetId` in the freshly read `entries`, verifies `expectedName` (when given),
 * validates and encodes the raw name verbatim against `spec`, and checks that exactly one entry in
 * `entries` matches under `spec.compare`. Refuses with `player-gone`, `ban-gone`, `player-changed`,
 * `ambiguous`, `name-unsafe`, or `name-shared` without modifying the name.
 */
export function resolveNameArg(input: ResolveNameArgInput): NameArgResult {
  const idMatches = input.entries.filter((entry) => entry.id === input.targetId);
  if (idMatches.length === 0) {
    return { ok: false, code: input.kind === "roster" ? "player-gone" : "ban-gone" };
  }
  const target = idMatches[0];
  if (target === undefined) {
    return { ok: false, code: "ambiguous" };
  }
  // Two entries with the same id but different raw names indicate a corrupt list, not a shared name.
  if (idMatches.length > 1 && idMatches.some((entry) => entry.rawName !== target.rawName)) {
    return { ok: false, code: "ambiguous" };
  }
  if (input.expectedName !== undefined) {
    const formatted = formatPlayerName(target.rawName, input.redact ?? ((s) => s)).name;
    if (formatted !== input.expectedName) {
      return { ok: false, code: "player-changed" };
    }
  }

  const checked = checkAndEncodeName(input.spec, target.rawName);
  if (!checked.ok) return checked;

  const matching = input.entries.filter((entry) =>
    gameMatchesName(input.spec.compare, target.rawName, entry.rawName),
  );
  if (matching.length !== 1) {
    return { ok: false, code: "name-shared" };
  }

  return { ok: true, entry: target, encoded: checked.encoded };
}
