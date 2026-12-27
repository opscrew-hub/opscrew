/**
 * Synthetic fixtures for 7 Days to Die dedicated server (`sdtdserver`, T9137, #634; not live
 * captures):
 * - `lp` (`listplayers`) output over Telnet:
 *   https://github.com/MatthewDwyer/botman/blob/238212fcd8bd47b90ba37922f2a950964d1f45e6/mudlet/profiles/newbot/scripts/triggers/player_info.lua#L1337
 *   https://github.com/LakeYS/Dishorde/blob/c7205b029b47215f3426754faff122957d4df370/index.js#L580
 * - `kick <entity id>`:
 *   https://github.com/CatalysmsServerManager/7-days-to-die-server-manager/blob/056450711eebd0add3ae3ecbe0d6e58dcf08e3cc/api/controllers/Player/kick.js#L40
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const SDTD_IP_ALICE = "198.51.100.81";
export const SDTD_IP_BOB = "203.0.113.82";

export const SDTD_LP_EMPTY = "Total of 0 in the game\n";

export const SDTD_LP_TWO_WITH_LOGS = [
  "2026-12-26T10:00:00 123.456 INF Executing command 'lp' by Telnet from 127.0.0.1:41234",
  `1. id=176, Alice, Jr., pos=(-12.3, 62.0, 45.1), rot=(0.0, 90.0, 0.0), remote=True, health=100, deaths=0, zombies=5, players=0, score=5, level=3, pltfmid=Steam_76561198000000001, crossid=EOS_0002a10186d9414496bf20d22d3860ba, ip=${SDTD_IP_ALICE}, ping=24`,
  "2026-12-26T10:00:00 123.500 INF Time: 10.50m FPS: 30.00 Heap: 512.0MB",
  `2. id=204, key: x, pos=(100.0, 65.5, -20.0), rot=(0.0, 180.0, 0.0), remote=True, health=95, deaths=1, zombies=2, players=0, score=2, level=2, pltfmid=Steam_76561198000000002, crossid=EOS_0002b20297ea525507cf31e33e4971cb, ip=${SDTD_IP_BOB}, ping=48`,
  "Total of 2 in the game",
  "",
].join("\n");

export const SDTD_LP_AFTER_KICK_204 = [
  `1. id=176, Alice, Jr., pos=(-12.3, 62.0, 45.1), rot=(0.0, 90.0, 0.0), remote=True, health=100, deaths=0, zombies=5, players=0, score=5, level=3, pltfmid=Steam_76561198000000001, crossid=EOS_0002a10186d9414496bf20d22d3860ba, ip=${SDTD_IP_ALICE}, ping=24`,
  "Total of 1 in the game",
  "",
].join("\n");

export const SDTD_LP_COUNT_MISMATCH = [
  `1. id=176, Alice, pos=(-12.3, 62.0, 45.1), rot=(0.0, 90.0, 0.0), remote=True, health=100, deaths=0, zombies=5, players=0, score=5, level=3, pltfmid=Steam_76561198000000001, crossid=EOS_0002a10186d9414496bf20d22d3860ba, ip=${SDTD_IP_ALICE}, ping=24`,
  "Total of 2 in the game",
  "",
].join("\n");

export const SDTD_LP_FORGED_POS = [
  `1. id=176, Evil, pos=(0, 0, 0), pos=(-12.3, 62.0, 45.1), rot=(0.0, 90.0, 0.0), remote=True, health=100, deaths=0, zombies=5, players=0, score=5, level=3, pltfmid=Steam_76561198000000001, crossid=EOS_0002a10186d9414496bf20d22d3860ba, ip=${SDTD_IP_ALICE}, ping=24`,
  "Total of 1 in the game",
  "",
].join("\n");
