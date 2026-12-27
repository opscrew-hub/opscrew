/**
 * Synthetic fixtures for Source engine dedicated servers (T9125, #634; not live captures):
 * - TF2 / CS: Source / Garry's Mod `status` format:
 *   https://github.com/PazerOP/tf2_bot_detector/blob/44f7a803d5dce93ad4f8aa9f1fd83b4ffffae625/tf2_bot_detector/ConsoleLog/ConsoleLines.cpp#L350
 *   https://github.com/sbpp/sourcebans-pp/blob/ffe76e49a19508150a4eb6585d638f38c6825c33/web/includes/system-functions.php#L608
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/source/log.ts
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/GAMES.md
 * - CS:GO legacy build 1.38.8 (LinuxGSM `csgoserver`) `status` & appended log lines:
 *   https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/counter-strike.md
 *   https://github.com/BigBrotherBot/big-brother-bot/blob/b7b7eb6b4a19acbc4fe60e15f2f13d68b32e3455/tests/core/parsers/test_csgo.py#L46
 *   https://github.com/BigBrotherBot/big-brother-bot/blob/b7b7eb6b4a19acbc4fe60e15f2f13d68b32e3455/b3/parsers/csgo.py#L855
 *   https://github.com/RaidMax/IW4M-Admin/blob/6882887ec4f40de53f308828917b1a3a039008c6/Plugins/ScriptPlugins/ParserCSGO.cs
 * - Left 4 Dead 2 (`l4d2server`) `status`:
 *   https://github.com/ZhenyueNeko/l4d2-panel/blob/689c4a81f782f3660923085cc61e451c4be099cf/backend/app.py#L2716
 *   https://github.com/Pleasure199/astrbot_plugin_l4d2_server/blob/190433828c21a90f4a6fca7dbf32daa215980063/core/utils.py
 * - `listid` / `banid` / `removeid` / `writeid`:
 *   https://github.com/Arie/serveme/blob/2d196ca5a1710a74c96536f4e9e8c1b7df9cac8f/spec/services/ai_command_handler_spec.rb#L909
 *   https://github.com/Arie/serveme/blob/2d196ca5a1710a74c96536f4e9e8c1b7df9cac8f/app/models/reservation.rb#L453
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/scripts/source-smoke.ts
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const SRC_IP_SERVER = "192.0.2.30:27015";
export const SRC_IP_ALICE = "198.51.100.31:27005";
export const SRC_IP_BOB = "203.0.113.32:27005";
export const SRC_IP_RCON = "192.0.2.99:45678";

export const SRC_STEAM3_ALICE = "[U:1:413970338]";
export const SRC_STEAM3_BOB = "[U:1:12345]";
export const SRC_STEAM2_GMOD = "STEAM_0:1:5551234";
export const SRC_STEAM2_L4D2 = "STEAM_1:1:730687327";

export const TF2_STATUS_EMPTY = [
  "hostname: OpsCrew TF2",
  "version : 8900000/24 8900000 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "map     : cp_badlands at: 0 x, 0 y, 0 z",
  "players : 0 humans, 0 bots (24 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  "",
].join("\n");

export const TF2_STATUS_TWO_AND_BOT = [
  "hostname: OpsCrew TF2",
  "version : 8900000/24 8900000 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "map     : cp_badlands at: 0 x, 0 y, 0 z",
  "players : 2 humans, 1 bots (24 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  `#      2 "Alice"             ${SRC_STEAM3_ALICE} 01:02       45    0 active ${SRC_IP_ALICE}`,
  `#      3 "Bob"               ${SRC_STEAM3_BOB}   00:15       32    0 active ${SRC_IP_BOB}`,
  '#      4 "SourceTV"          BOT                                     active',
  "",
].join("\n");

export const TF2_STATUS_AFTER_KICK_BOB = [
  "hostname: OpsCrew TF2",
  "version : 8900000/24 8900000 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "map     : cp_badlands at: 0 x, 0 y, 0 z",
  "players : 1 humans, 1 bots (24 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  `#      2 "Alice"             ${SRC_STEAM3_ALICE} 01:10       45    0 active ${SRC_IP_ALICE}`,
  '#      4 "SourceTV"          BOT                                     active',
  "",
].join("\n");

export const GMOD_STATUS_ONE = [
  "hostname: OpsCrew GMod",
  "version : 2026.01.01/24 9000 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "map     : gm_construct at: 0 x, 0 y, 0 z",
  "players : 1 humans, 0 bots (16 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  `#      5 "GMod Player"       ${SRC_STEAM2_GMOD}  03:40       28    0 active ${SRC_IP_ALICE}`,
  "",
].join("\n");

export const CSGO_STATUS_WITH_LOGS = [
  "hostname: OpsCrew CS:GO Legacy",
  "version : 1.38.8.1/13881 1571/8737 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "os      : Linux",
  "type    : community dedicated",
  "map     : de_dust2",
  "players : 1 humans, 1 bots (16/0 max) (not hibernating)",
  "",
  "# userid name uniqueid connected ping loss state rate adr",
  `# 7 1 "key: x" ${SRC_STEAM2_L4D2} 05:12 34 0 active 196608 ${SRC_IP_ALICE}`,
  '# 8 "GOTV" BOT active',
  "#end",
  `L 12/26/2026 - 10:00:00: rcon from "${SRC_IP_RCON}": command "status"`,
  "",
].join("\n");

export const L4D2_STATUS_ONE = [
  "hostname: OpsCrew L4D2",
  "version : 2.2.3.8 9200 secure",
  `udp/ip  : ${SRC_IP_SERVER}`,
  "map     : c1m1_hotel",
  "players : 1 humans, 1 bots (8 max)",
  "# userid name uniqueid connected ping loss state rate adr",
  `#  7 1 "Survivor_1" ${SRC_STEAM2_L4D2} 00:51 20 0 active 100000 ${SRC_IP_ALICE}`,
  '#  8 2 "Coach" BOT active',
  "#end",
  "",
].join("\n");

export const SRC_STATUS_COUNT_MISMATCH = [
  "hostname: OpsCrew TF2",
  "map     : cp_badlands",
  "players : 2 humans, 0 bots (24 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  `#      2 "Alice"             ${SRC_STEAM3_ALICE} 01:02       45    0 active ${SRC_IP_ALICE}`,
  "",
].join("\n");

export const SRC_STATUS_FORGED_ROW = [
  "hostname: OpsCrew TF2",
  "map     : cp_badlands",
  "players : 1 humans, 0 bots (24 max)",
  "# userid name                uniqueid            connected ping loss state  adr",
  `#      2 "Evil" ${SRC_STEAM3_BOB} 00:01 1 0 active ${SRC_IP_BOB}" ${SRC_STEAM3_ALICE} 01:02 45 0 active ${SRC_IP_ALICE}`,
  "",
].join("\n");

export const SRC_LISTID_EMPTY = "ID filter list: empty\n";

export const SRC_LISTID_TWO = [
  "ID filter list: 2 entries",
  `1 ${SRC_STEAM3_ALICE} : permanent`,
  `2 ${SRC_STEAM3_BOB} : 30.000 min`,
  "",
].join("\n");

export const SRC_LISTID_ONE_REMAINING = [
  "ID filter list: 1 entries",
  `1 ${SRC_STEAM3_BOB} : 30.000 min`,
  "",
].join("\n");

export const SRC_LISTID_WITH_CSGO_LOG = [
  "ID filter list: 1 entries",
  `1 ${SRC_STEAM2_L4D2} : permanent`,
  `L 12/26/2026 - 10:05:00: rcon from "${SRC_IP_RCON}": command "listid"`,
  "",
].join("\n");
