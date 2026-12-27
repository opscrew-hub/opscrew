/**
 * Synthetic fixtures for Project Zomboid dedicated server (`pzserver`, T9134, #634; not live
 * captures):
 * - `players` output (read from game bytecode):
 *   https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/services/rcon.js
 * - `kickuser` replies and rejection strings:
 *   https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/__fixtures__/pzRconRejectionStrings.json
 *   https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/routes/players.js
 * - Case-insensitive matching:
 *   https://github.com/fpsacha/zomboid-control-panel/blob/658bd5294590f5f437dd10314bd4d6ef058b0f7e/server/database/init.js#L1928
 */

export const ZOMBOID_PLAYERS_EMPTY = "Players connected (0): \n";

export const ZOMBOID_PLAYERS_TWO = [
  "Players connected (2): ",
  "-Jane Doe",
  "-key: x",
  "",
].join("\n");

export const ZOMBOID_PLAYERS_AFTER_KICK_JANE = [
  "Players connected (1): ",
  "-key: x",
  "",
].join("\n");

export const ZOMBOID_PLAYERS_SUBSTRING_SHARED = [
  "Players connected (2): ",
  "-Al",
  "-Alice",
  "",
].join("\n");

export const ZOMBOID_PLAYERS_UNSAFE = [
  "Players connected (4): ",
  '-Bad"Quote',
  "-Bad\\Slash",
  "-Bad;Semi",
  "-12345",
  "",
].join("\n");

export const ZOMBOID_PLAYERS_COUNT_MISMATCH = [
  "Players connected (2): ",
  "-Jane Doe",
  "",
].join("\n");

export const ZOMBOID_KICK_OK = "User Jane Doe kicked.\n";
export const ZOMBOID_KICK_MISSING = "User Jane Doe doesn't exist.\n";
export const ZOMBOID_KICK_PROTECTED = "This user can't be kicked.\n";
