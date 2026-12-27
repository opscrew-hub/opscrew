/**
 * Synthetic fixtures for Counter-Strike 2 (`cs2server`, T9127, #634; not live captures):
 * - `status` output & `kickid`:
 *   https://github.com/DocR3D/GG-Core/blob/b94f32fc3c66cc531975a043baf673713a3fd88c/agent/cmd/agent/kickall.go
 *   https://github.com/DocR3D/GG-Core/blob/b94f32fc3c66cc531975a043baf673713a3fd88c/agent/cmd/agent/kickall_test.go
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/cs2/console.ts
 *   https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/GAMES.md
 * - No `banid`/`listid` in CS2:
 *   https://github.com/arieladasme/cs2-watch/blob/a188dd3d7e078c220d21ac887b7d1fb385ef7e7b/bans.go
 * - Multi-packet & `-usercon` note:
 *   https://github.com/lan-dot-party/LANPilot/blob/5973333b36676f191e0d9d38b9823e4264110369/docs/games/counter-strike.md
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const CS2_IP_SERVER = "192.0.2.40:27015";
export const CS2_IP_ALICE = "198.51.100.41:27005";
export const CS2_IP_BOB = "203.0.113.42:27005";

export const CS2_STATUS_EMPTY = [
  "Server:  OpsCrew CS2",
  `udp/ip  : ${CS2_IP_SERVER}`,
  "players  : 0 humans, 1 bots (0 max) (not hibernating)",
  "---------players--------",
  "  id     time ping loss      state   rate adr name",
  "   0      BOT    0    0     active      0 'CSTV'",
  "#end",
  "",
].join("\n");

export const CS2_STATUS_TWO_WITH_QUOTES = [
  "Server:  OpsCrew CS2",
  `udp/ip  : ${CS2_IP_SERVER}`,
  "players  : 2 humans, 1 bots (0 max) (not hibernating)",
  "---------players--------",
  "  id     time ping loss      state   rate adr name",
  "   0      BOT    0    0     active      0 'CSTV'",
  `   2    12:41   18    0     active 786432 ${CS2_IP_ALICE} 'O'Brien "key: x"'`,
  `   3    01:05   25    0     active 786432 ${CS2_IP_BOB} 'Alpha_Kilo'`,
  `65535 [NoChan]    0    0 challenging      0 ${CS2_IP_BOB} ''`,
  "#end",
  "",
].join("\n");

export const CS2_STATUS_AFTER_KICK_3 = [
  "Server:  OpsCrew CS2",
  `udp/ip  : ${CS2_IP_SERVER}`,
  "players  : 1 humans, 1 bots (0 max) (not hibernating)",
  "---------players--------",
  "  id     time ping loss      state   rate adr name",
  "   0      BOT    0    0     active      0 'CSTV'",
  `   2    12:49   18    0     active 786432 ${CS2_IP_ALICE} 'O'Brien "key: x"'`,
  "#end",
  "",
].join("\n");

export const CS2_STATUS_NO_END = [
  "players  : 1 humans, 0 bots (0 max)",
  "---------players--------",
  "  id     time ping loss      state   rate adr name",
  `   2    12:41   18    0     active 786432 ${CS2_IP_ALICE} 'Alpha_Kilo'`,
  "",
].join("\n");

export const CS2_STATUS_COUNT_MISMATCH = [
  "players  : 2 humans, 0 bots (0 max)",
  "---------players--------",
  "  id     time ping loss      state   rate adr name",
  `   2    12:41   18    0     active 786432 ${CS2_IP_ALICE} 'Alpha_Kilo'`,
  "#end",
  "",
].join("\n");
