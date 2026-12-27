/**
 * Synthetic fixtures for Factorio dedicated server (`fctrserver`, 2.1.24 / 2.1.25; T9133, #634;
 * not live captures):
 * - `/players online` format:
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/factorio/service.ts
 *   https://github.com/EdwinAlkins/factorio-admin-rcon/blob/56b6d59aefd18e51b014995bfdc6cb32ea7fb943/tests/rcon/parse.test.ts
 *   https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/factorio.md
 * - `server-banlist.json` format (array of strings or `{ username, reason }`):
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/factorio/lists.ts
 */

export const FACTORIO_PLAYERS_EMPTY = "Online players (0):\n";

export const FACTORIO_PLAYERS_TWO = [
  "Online players (2):",
  "  Alice_1 (online)",
  "  Bob-2.3 (online)",
  "",
].join("\n");

export const FACTORIO_PLAYERS_AFTER_KICK_BOB = [
  "Online players (1):",
  "  Alice_1 (online)",
  "",
].join("\n");

export const FACTORIO_PLAYERS_SHARED_CASE = [
  "Online players (2):",
  "  Alice (online)",
  "  alice (online)",
  "",
].join("\n");

export const FACTORIO_PLAYERS_UNSAFE_NAMES = [
  "Online players (3):",
  "  Bad Name (online)",
  '  Bad"Name (online)',
  "  12345 (online)",
  "",
].join("\n");

export const FACTORIO_PLAYERS_COUNT_MISMATCH = [
  "Online players (2):",
  "  Alice_1 (online)",
  "",
].join("\n");

export const FACTORIO_BANLIST_EMPTY = "[]\n";

export const FACTORIO_BANLIST_MIXED = JSON.stringify(
  ["alice_1", { username: "bob-2.3", reason: "Banned" }],
  null,
  2,
);

export const FACTORIO_BANLIST_AFTER_UNBAN_ALICE = JSON.stringify(
  [{ username: "bob-2.3", reason: "Banned" }],
  null,
  2,
);
