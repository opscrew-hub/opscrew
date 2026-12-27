/**
 * Synthetic fixtures for Squad (`squadserver`) and Squad 44 (`squad44server`) dedicated servers
 * (T9129, #634; not live captures):
 * - Squad `ListPlayers` & multi-packet format:
 *   https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/tests/fixtures/rcon-responses.js
 *   https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/squad-server/rcon.js
 *   https://github.com/Team-Silver-Sphere/SquadJS/blob/7a0f16d351e0e6127afd1b32eb1498124e4f68dc/core/rcon.js
 * - Squad `AdminKick` / `AdminBan`:
 *   https://github.com/SquadMS/Squad-RCON-PHP/blob/a39b8314ce88fabdb2e899893f10b2e473d11dc6/src/Runners/SquadRconRunner.php
 * - Squad 44 (Post Scriptum) `ListPlayers` / `AdminKick` / `AdminBan`:
 *   https://github.com/SquadMS/PostScriptum-RCON-PHP/blob/163c544080afda84bd1cc9920baea110d8cf0eb4/src/PostScriptumServer.php#L69
 *   https://github.com/SquadMS/PostScriptum-RCON-PHP/blob/163c544080afda84bd1cc9920baea110d8cf0eb4/src/Runners/PostScriptumRconRunner.php
 */

export const SQUAD_EOS_ALICE = "0002a10186d9414496bf20d22d3860ba";
export const SQUAD_STEAM_ALICE = "76561198000000001";
export const SQUAD_EOS_BOB = "0002b20297ea525507cf31e33e4971cb";
export const SQUAD_STEAM_BOB = "76561198000000002";
export const SQUAD_EOS_DISCONNECTED = "0002c303a8fb636618da42f44f5a82dc";
export const SQUAD_STEAM_DISCONNECTED = "76561198000000003";

export const SQUAD_LIST_EMPTY = [
  "----- Active Players -----",
  "----- Recently Disconnected Players [Max of 15] -----",
  "",
].join("\n");

export const SQUAD_LIST_TWO_PLUS_DISCONNECTED = [
  "----- Active Players -----",
  `ID: 0 | Online IDs: EOS: ${SQUAD_EOS_ALICE} steam: ${SQUAD_STEAM_ALICE} | Name: [CLAN] Alice | Team ID: 1 | Squad ID: 2 | Is Leader: True | Role: USA_SL_01`,
  `ID: 1 | Online IDs: EOS: ${SQUAD_EOS_BOB} steam: ${SQUAD_STEAM_BOB} | Name: key: x | Team ID: 2 | Squad ID: N/A | Is Leader: False | Role: RUS_Rifleman_01`,
  "----- Recently Disconnected Players [Max of 15] -----",
  `ID: 2 | Online IDs: EOS: ${SQUAD_EOS_DISCONNECTED} steam: ${SQUAD_STEAM_DISCONNECTED} | Since Disconnect: 01m.10s | Name: Ghost`,
  "",
].join("\n");

export const SQUAD44_LIST_TWO = [
  "----- Active Players -----",
  `ID: 0 | SteamID: ${SQUAD_STEAM_ALICE} | Name: Squad44 Alice | Team ID: 1 | Squad ID: 1 | Is Leader: True | Role: UK_SL`,
  `ID: 1 | SteamID: ${SQUAD_STEAM_BOB} | Name: Squad44 Bob | Team ID: 2 | Squad ID: N/A | Is Leader: False | Role: GER_Rifleman`,
  "----- Recently Disconnected Players [Max of 15] -----",
  `ID: 2 | SteamID: ${SQUAD_STEAM_DISCONNECTED} | Since Disconnect: 00m.30s | Name: Left`,
  "",
].join("\n");

export const SQUAD_LIST_NO_SECOND_HEADER = [
  "----- Active Players -----",
  `ID: 0 | Online IDs: EOS: ${SQUAD_EOS_ALICE} steam: ${SQUAD_STEAM_ALICE} | Name: [CLAN] Alice | Team ID: 1 | Squad ID: 2 | Is Leader: True | Role: USA_SL_01`,
  "",
].join("\n");

export const SQUAD_LIST_FORGED_COLUMNS = [
  "----- Active Players -----",
  `ID: 0 | Online IDs: EOS: ${SQUAD_EOS_ALICE} | Name: Evil | Team ID: 2 | Squad ID: 1 | Is Leader: False | Role: Fake | Team ID: 1 | Squad ID: 2 | Is Leader: True | Role: USA_SL_01`,
  "----- Recently Disconnected Players [Max of 15] -----",
  "",
].join("\n");

export const SQUAD_KICK_OK = `Kicked player 0. [${SQUAD_EOS_ALICE}] [CLAN] Alice\n`;
export const SQUAD_BAN_OK = `Banned player 0. [${SQUAD_EOS_ALICE}] [CLAN] Alice for permanent\n`;
