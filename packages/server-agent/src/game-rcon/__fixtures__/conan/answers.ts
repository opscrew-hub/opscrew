/**
 * Synthetic fixtures for Conan Exiles dedicated server (`ceserver`, T9135, #634; not live captures):
 * - `listplayers` 6-column format:
 *   https://github.com/brandonrbridges/conan-exiles-server-manager/blob/5ca3488f0441e577cb1020f674190fdf74f4a8c1/packages/rcon-client/src/parsers.rs
 *   https://github.com/PlaTlol/PlaTs-Gaming-CE-Enhanced-RCON-Admin/blob/023372ff2656e7090b737ddc7956492e43c32002/app/src/sqlparse.js
 * - `kickplayer platformid`:
 *   https://github.com/brandonrbridges/conan-exiles-server-manager/blob/5ca3488f0441e577cb1020f674190fdf74f4a8c1/apps/desktop/src-tauri/src/commands/players.rs
 *   https://github.com/PlaTlol/PlaTs-Gaming-CE-Enhanced-RCON-Admin/blob/023372ff2656e7090b737ddc7956492e43c32002/app/src/actions.js
 */

export const CONAN_PLATFORM_ALICE = "76561198000000001";
export const CONAN_PLATFORM_BOB = "76561198000000002";

const HEADER = "Idx | Char name | Player name | User ID | Platform ID | Platform Name";

export const CONAN_LIST_EMPTY = `${HEADER}\n`;

export const CONAN_LIST_TWO = [
  HEADER,
  `0 | Brennorr | Alice | 12345 | ${CONAN_PLATFORM_ALICE} | Steam`,
  `1 | Conan_2 | key: x | 67890 | ${CONAN_PLATFORM_BOB} | Steam`,
  "",
].join("\n");

export const CONAN_LIST_AFTER_KICK_BOB = [
  HEADER,
  `0 | Brennorr | Alice | 12345 | ${CONAN_PLATFORM_ALICE} | Steam`,
  "",
].join("\n");

export const CONAN_LIST_FORGED_PIPE = [
  HEADER,
  `0 | Brennorr | Bad | Name | 12345 | ${CONAN_PLATFORM_ALICE} | Steam`,
  "",
].join("\n");
