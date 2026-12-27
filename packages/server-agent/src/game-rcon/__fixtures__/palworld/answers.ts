/**
 * Synthetic fixtures for Palworld dedicated server (`pwserver`, T9136, #634; not live captures):
 * - `ShowPlayers` CSV format (split from the right because names may contain commas):
 *   https://github.com/ddakebono/PalworldRcon/blob/5af3deb210b36924724212bc445b934e8f7b91c0/PalworldRcon/Logic/Responses/PlayerList.cs
 *   https://github.com/dkoz/palworld-palbot/blob/6a3fc899226a148b3f56a0313a76bd3a1041ab4d/src/cogs/server/playerlist.py
 * - `KickPlayer` (RCON deprecated by developer):
 *   https://docs.palworldgame.com/settings-and-operation/commands
 */

export const PALWORLD_STEAM_ALICE = "76561198000000001";
export const PALWORLD_STEAM_BOB = "steam_76561198000000002";

export const PALWORLD_LIST_EMPTY = "name,playeruid,steamid\n";

export const PALWORLD_LIST_TWO = [
  "name,playeruid,steamid",
  `Alice, Jr.,1234567890,${PALWORLD_STEAM_ALICE}`,
  `key: x,9876543210,${PALWORLD_STEAM_BOB}`,
  "",
].join("\n");

export const PALWORLD_LIST_AFTER_KICK_BOB = [
  "name,playeruid,steamid",
  `Alice, Jr.,1234567890,${PALWORLD_STEAM_ALICE}`,
  "",
].join("\n");

export const PALWORLD_LIST_PARTIAL_ID = [
  "name,playeruid,steamid",
  "Joining,00000000,76561198000000003",
  "",
].join("\n");

export const PALWORLD_LIST_BAD_STEAM = [
  "name,playeruid,steamid",
  "Bad,1234567890,12345",
  "",
].join("\n");
