/**
 * Synthetic Arma Reforger RCON answers (feature 091, T9107), based on the shapes described in
 * `specs/091-game-rcon-controls/research.md` R4.
 *
 * IMPORTANT: These are synthetic R4 fixtures pending the founder's live T9110 transcript capture.
 * All player names, UUIDs and ban entries are made up; no real player, server or address appears
 * here. When T9110 lands, update these shapes and the parsers in `dialects/arma-reforger.ts` to
 * match the captured transcripts.
 */

/** Synthetic RFC 4122-shaped UUIDs (made up for tests; no real identity). */
export const SYNTHETIC_UUID_1 = "11111111-1111-4111-8111-111111111111";
export const SYNTHETIC_UUID_2 = "22222222-2222-4222-8222-222222222222";
export const SYNTHETIC_UUID_3 = "33333333-3333-4333-8333-333333333333";
export const SYNTHETIC_UUID_4 = "44444444-4444-4444-8444-444444444444";
export const SYNTHETIC_UUID_5 = "55555555-5555-4555-8555-555555555555";
export const SYNTHETIC_UUID_ABSENT = "99999999-9999-4999-8999-999999999999";

/** `#players` when nobody is connected (header only). */
export const PLAYERS_EMPTY = "Players on server:";

/** `#players` when nobody is connected (with explicit zero count). */
export const PLAYERS_EMPTY_ZERO = "Players on server: 0";

/** `#players` with three connected players. */
export const PLAYERS_THREE = [
  "Players on server:",
  `1 ; ${SYNTHETIC_UUID_1} ; Player Alpha`,
  `17 ; ${SYNTHETIC_UUID_2} ; Player Bravo`,
  `42 ; ${SYNTHETIC_UUID_3} ; Player Charlie`,
].join("\n");

/** `#players` with two players sharing the exact same display name but distinct `playerId`s. */
export const PLAYERS_DUPLICATE_NAME = [
  "Players on server:",
  `10 ; ${SYNTHETIC_UUID_1} ; Twin Name`,
  `20 ; ${SYNTHETIC_UUID_2} ; Twin Name`,
].join("\n");

/** `#players` with one `playerId` appearing twice (ambiguous). */
export const PLAYERS_DUPLICATE_ID = [
  "Players on server:",
  `17 ; ${SYNTHETIC_UUID_1} ; Player Bravo`,
  `17 ; ${SYNTHETIC_UUID_2} ; Player Bravo`,
].join("\n");

/** Builds a synthetic `#players` answer containing the given entries. */
export function playersAnswer(
  entries: readonly { readonly playerId: number; readonly identityId?: string; readonly name: string }[],
): string {
  return [
    "Players on server:",
    ...entries.map(
      ({ playerId, identityId = SYNTHETIC_UUID_1, name }) => `${playerId} ; ${identityId} ; ${name}`,
    ),
  ].join("\n");
}

/** Builds a synthetic `#players` answer with `count` distinct players (for the 256-entry cap). */
export function playersOfCount(count: number): string {
  return [
    "Players on server:",
    ...Array.from({ length: count }, (_, index) => {
      const hex = index.toString(16).padStart(12, "0");
      return `${index + 1} ; 11111111-1111-4111-8111-${hex} ; Player ${index + 1}`;
    }),
  ].join("\n");
}

/** `#ban list 1` with timed, permanent and nameless ban entries. */
export const BAN_LIST_PAGE_1 = [
  "Ban list (page 1):",
  `${SYNTHETIC_UUID_1} ; 3600s ; Griefer Alpha`,
  `${SYNTHETIC_UUID_2} ; permanent ; Griefer Bravo`,
  `${SYNTHETIC_UUID_3} ; 600s`,
].join("\n");

/** `#ban list 2` with additional ban entries (including an identityId-only line). */
export const BAN_LIST_PAGE_2 = [
  "Ban list (page 2):",
  `${SYNTHETIC_UUID_4} ; 86400s ; Griefer Delta`,
  `${SYNTHETIC_UUID_5}`,
].join("\n");

/** `#ban list <page>` with no bans on that page. */
export function banListEmpty(page: number): string {
  return `Ban list (page ${page}):`;
}

/** Builds a synthetic `#ban list <page>` answer with `count` entries (for the 256-entry cap). */
export function banListOfCount(page: number, count: number): string {
  return [
    `Ban list (page ${page}):`,
    ...Array.from({ length: count }, (_, index) => {
      const hex = index.toString(16).padStart(12, "0");
      return `22222222-2222-4222-8222-${hex} ; 3600s ; Banned ${index + 1}`;
    }),
  ].join("\n");
}

/** An unrecognized server answer that neither parser may guess from. */
export const UNKNOWN_ANSWER = "Error: unexpected response format from server";
