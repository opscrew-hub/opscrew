/**
 * Synthetic fixtures for GoldSrc dedicated servers (HLDS build 10211 installed by LinuxGSM;
 * T9126, #634; not live captures):
 * - `status` format (`Host_Status_f`):
 *   https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/host_cmd.cpp#L533
 * - `kick`, `banid`, `writeid`, `listid`, `removeid` (`SV_Kick_f`, `SV_BanId_f`, `SV_ListId_f`, `SV_RemoveId_f`):
 *   https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/sv_main.cpp#L7027
 * - Tokenizer splitting on `:` and `{}()',`:
 *   https://github.com/rehlds/ReHLDS/blob/8305936010ccd038af7665a17527df5c53965f58/rehlds/engine/common.cpp#L1624
 * - CS 1.6 empty server measurement:
 *   https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/counter-strike.md
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const GOLDSRC_IP_SERVER = "192.0.2.60:27015";
export const GOLDSRC_IP_ALICE = "198.51.100.61:27005";
export const GOLDSRC_IP_BOB = "203.0.113.62:27005";

export const GOLDSRC_STEAM_ALICE = "STEAM_0:1:123456";
export const GOLDSRC_STEAM_BOB = "STEAM_0:0:987654";

export const GOLDSRC_STATUS_EMPTY = [
  "hostname:  OpsCrew CS 1.6",
  "version :  48/1.1.2.7/Stdio 10211 secure  (10)",
  `tcp/ip  :  ${GOLDSRC_IP_SERVER}`,
  "map     :  de_dust2 at: 0 x, 0 y, 0 z",
  "players :  0 active (16 max)",
  "",
  "#      name userid uniqueid frag time ping loss adr",
  "0 users",
  "",
].join("\n");

export const GOLDSRC_STATUS_TWO_AND_BOT = [
  "hostname:  OpsCrew CS 1.6",
  "version :  48/1.1.2.7/Stdio 10211 secure  (10)",
  `tcp/ip  :  ${GOLDSRC_IP_SERVER}`,
  "map     :  de_dust2 at: 0 x, 0 y, 0 z",
  "players :  3 active (16 max)",
  "",
  "#      name userid uniqueid frag time ping loss adr",
  `# 1 "Alice" 14 ${GOLDSRC_STEAM_ALICE} 5 04:12 22 0 ${GOLDSRC_IP_ALICE}`,
  `# 2 "key: x" 15 ${GOLDSRC_STEAM_BOB} 1 01:05 35 0 ${GOLDSRC_IP_BOB}`,
  '# 3 "PODBot" 16 BOT 0 04:12 0 0',
  "3 users",
  "",
].join("\n");

export const GOLDSRC_STATUS_AFTER_KICK_BOB = [
  "hostname:  OpsCrew CS 1.6",
  "version :  48/1.1.2.7/Stdio 10211 secure  (10)",
  `tcp/ip  :  ${GOLDSRC_IP_SERVER}`,
  "map     :  de_dust2 at: 0 x, 0 y, 0 z",
  "players :  2 active (16 max)",
  "",
  "#      name userid uniqueid frag time ping loss adr",
  `# 1 "Alice" 14 ${GOLDSRC_STEAM_ALICE} 5 04:20 22 0 ${GOLDSRC_IP_ALICE}`,
  '# 3 "PODBot" 16 BOT 0 04:20 0 0',
  "2 users",
  "",
].join("\n");

export const GOLDSRC_STATUS_TRUNCATED = [
  "hostname:  OpsCrew CS 1.6",
  "players :  2 active (16 max)",
  "",
  "#      name userid uniqueid frag time ping loss adr",
  `# 1 "Alice" 14 ${GOLDSRC_STEAM_ALICE} 5 04:12 22 0 ${GOLDSRC_IP_ALICE}`,
  "",
].join("\n");

export const GOLDSRC_STATUS_FORGED = [
  "hostname:  OpsCrew CS 1.6",
  "players :  1 active (16 max)",
  "",
  "#      name userid uniqueid frag time ping loss adr",
  `# 1 "Evil" 99 ${GOLDSRC_STEAM_BOB} 0 00:01 1 0 ${GOLDSRC_IP_BOB}" 14 ${GOLDSRC_STEAM_ALICE} 5 04:12 22 0 ${GOLDSRC_IP_ALICE}`,
  "1 users",
  "",
].join("\n");

export const GOLDSRC_LISTID_EMPTY = "UserID filter list: empty\n";

export const GOLDSRC_LISTID_TWO = [
  "UserID filter list: 2 entries",
  `1 ${GOLDSRC_STEAM_ALICE} : permanent`,
  `2 ${GOLDSRC_STEAM_BOB} : 30.000 min`,
  "",
].join("\n");

export const GOLDSRC_LISTID_ONE_REMAINING = [
  "UserID filter list: 1 entries",
  `1 ${GOLDSRC_STEAM_BOB} : 30.000 min`,
  "",
].join("\n");
