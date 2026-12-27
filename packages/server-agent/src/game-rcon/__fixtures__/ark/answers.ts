/**
 * Synthetic fixtures for ARK: Survival Evolved (`arkserver`, T9130, #634; not live captures):
 * - `ListPlayers` format:
 *   https://github.com/Sp1rit/ArkRcon/blob/c3076b5e439db60ad92560268dbd873bf78aa1d2/Rcon/Commands/ListPlayers.cs
 *   https://github.com/arkmanager/ark-server-tools/blob/b709d0bda5a6662a15242102bd4f711f3d0fe93e/tools/arkmanager
 * - `KickPlayer` / `BanPlayer` exact replies:
 *   https://github.com/Sp1rit/ArkRcon/blob/c3076b5e439db60ad92560268dbd873bf78aa1d2/Rcon/Commands/KickPlayer.cs
 */

export const ARK_STEAM_ALICE = "76561198000000001";
export const ARK_STEAM_BOB = "76561198000000002";

export const ARK_LIST_EMPTY = "No Players Connected \n";

export const ARK_LIST_TWO = [
  `0. Alice, Jr., ${ARK_STEAM_ALICE}`,
  `1. key: x, ${ARK_STEAM_BOB}`,
  "",
].join("\n");

export const ARK_LIST_EPIC_CROSSPLAY = [
  `0. Alice, ${ARK_STEAM_ALICE}`,
  "1. EpicPlayer, 0002a10186d9414496bf20d22d3860ba",
  "",
].join("\n");

export const ARK_LIST_DUPLICATE_ID = [
  `0. Alice, ${ARK_STEAM_ALICE}`,
  `1. Bob, ${ARK_STEAM_ALICE}`,
  "",
].join("\n");

export const ARK_KICK_OK = `${ARK_STEAM_ALICE} Kicked\n`;
export const ARK_BAN_OK = `${ARK_STEAM_ALICE} Banned\n`;
