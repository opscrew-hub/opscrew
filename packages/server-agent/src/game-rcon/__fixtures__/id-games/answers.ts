/**
 * Synthetic fixtures written from the exact upstream C sources of the server programs LinuxGSM
 * installs (not live captures), each pinned to a commit SHA:
 * - `q3server` — id Software Quake III Arena 1.32c (`code/server/sv_ccmds.c`, `sv_main.c`, `sv_client.c`, `code/game/g_client.c`):
 *   https://github.com/id-Software/Quake-III-Arena/blob/dbe4ddb10315479fc00086f08e25d968b4b43c49/code/server/sv_ccmds.c
 *   https://github.com/id-Software/Quake-III-Arena/blob/dbe4ddb10315479fc00086f08e25d968b4b43c49/code/server/sv_main.c
 * - `rtcwserver` — iortcw 1.51c (`MP/code/server/sv_ccmds.c`, `sv_main.c`, `sv_client.c`, `MP/code/game/g_client.c`):
 *   https://github.com/iortcw/iortcw/blob/c42648b0d30c1e560cdbeea1018f28990d0d69c5/MP/code/server/sv_ccmds.c
 *   https://github.com/iortcw/iortcw/blob/c42648b0d30c1e560cdbeea1018f28990d0d69c5/MP/code/server/sv_client.c
 * - `wetserver` — id Software Wolfenstein: Enemy Territory 2.60b (`src/server/sv_ccmds.c`):
 *   https://github.com/id-Software/Enemy-Territory/blob/40342a9e3690cb5b627a433d4d5cbf30e3c57698/src/server/sv_ccmds.c
 * - `etlserver` — ET: Legacy v2.86.2 (`src/server/sv_ccmds.c`, `src/qcommon/q_shared.h`):
 *   https://github.com/etlegacy/etlegacy/blob/fdb40f8706b4e5081bf721cdc5726b2791a6e1f9/src/server/sv_ccmds.c
 * - `q2server` — id Software Quake 2 3.20 (`server/sv_ccmds.c`, `game/p_client.c`):
 *   https://github.com/id-Software/Quake-2/blob/372afde46e7defc9dd2d719a1732b8ace1fa096e/server/sv_ccmds.c
 *   https://github.com/id-Software/Quake-2/blob/372afde46e7defc9dd2d719a1732b8ace1fa096e/game/p_client.c
 * - `qwserver` — MVDSV 1.11 (`src/sv_ccmds.c`, `src/common.c`, `src/sv_main.c`):
 *   https://github.com/QW-Group/mvdsv/blob/11166a7f2a12838198ba253baa316c215271e357/src/sv_ccmds.c
 *   https://github.com/QW-Group/mvdsv/blob/11166a7f2a12838198ba253baa316c215271e357/src/common.c
 *
 * All IP addresses below are RFC 5737 / RFC 3849 documentation addresses used to assert they never leak.
 */

export const TEST_IP_ALICE = "198.51.100.10:27960";
export const TEST_IP_BOB = "203.0.113.5:27961";
export const TEST_IP_REAL = "198.51.100.99";
export const TEST_IP_SERVER = "192.0.2.1:27500";
export const TEST_IPV6_BARE = "2001:db8::42";

/** Encodes ASCII digits `'0'..'9'` the way MVDSV `Q_yelltext` does (`'0'..'9'` -> `0x12..0x1B`). */
export function mvdsvYellowId(n: number): string {
  return String(n)
    .split("")
    .map((ch) => String.fromCharCode(ch.charCodeAt(0) - 48 + 18))
    .join("");
}

export const Q3_STATUS_EMPTY = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  "",
  "",
].join("\n");

export const Q3_STATUS_TWO = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0    12   25 Alice^7              50 ${TEST_IP_ALICE}    12345 25000`,
  `  3     0 CNCT Bob^7               100 ${TEST_IP_BOB}    54321 25000`,
  "",
  "",
].join("\n");

/**
 * Real Quake III 1.32c dedicated console output for `clientkick 0`:
 * `SV_DropClient` echoes `broadcast: print "<name>^7 was kicked\n"`, then `ClientDisconnect`
 * logs `ClientDisconnect: <slot>` to the console inside RCON's redirect.
 */
export const Q3_KICK_BROADCAST_ALICE = [
  'broadcast: print "Alice^7 was kicked\\n"',
  "ClientDisconnect: 0",
  "",
].join("\n");

/** Real Quake III 1.32c post-kick `status`: kicked client stays in `ZMBI` for `sv_zombietime`. */
export const Q3_STATUS_AFTER_KICK_ZMBI = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0    12 ZMBI Alice^7              50 ${TEST_IP_ALICE}    12345 25000`,
  `  3     0 CNCT Bob^7               100 ${TEST_IP_BOB}    54321 25000`,
  "",
  "",
].join("\n");

export const Q3_STATUS_AFTER_KICK = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  3     0 CNCT Bob^7               100 ${TEST_IP_BOB}    54321 25000`,
  "",
  "",
].join("\n");

export const Q3_STATUS_SLOT_REUSED = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0     0   18 Mallory^7            20 ${TEST_IP_ALICE}    12345 25000`,
  "",
  "",
].join("\n");

export const Q3_STATUS_BAD_ADDR = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  "  0     0   25 Alice^7              50 not-an-address        12345 25000",
  "",
  "",
].join("\n");

// iortcw 1.51c (`rtcwserver`): `cl score ping name ... ^7address rate`, `CON`/`ZMB`
export const IORTCW_STATUS_EMPTY = [
  "map: mp_beach",
  "cl score ping name            address                                 rate ",
  "-- ----- ---- --------------- --------------------------------------- -----",
  "",
  "",
].join("\n");

export const IORTCW_STATUS_TWO = [
  "map: mp_beach",
  "cl score ping name            address                                 rate ",
  "-- ----- ---- --------------- --------------------------------------- -----",
  ` 1     4   30 Alice           ^7${TEST_IP_ALICE}                    25000`,
  ` 2     0 CON Bob             ^7${TEST_IP_BOB}                      25000`,
  "",
  "",
].join("\n");

export const IORTCW_STATUS_IPV6 = [
  "map: mp_beach",
  "cl score ping name            address                                 rate ",
  "-- ----- ---- --------------- --------------------------------------- -----",
  ` 1     4   30 Alice           ^7${TEST_IPV6_BARE}                           25000`,
  ` 2     0 CON Bob             ^7${TEST_IP_BOB}                      25000`,
  "",
  "",
].join("\n");

/**
 * Real iortcw 1.51c dedicated console output for `clientkick 1`:
 * `MP/code/server/sv_client.c` `SV_DropClient` prints `broadcast: print "[lof]<name>^7 [lon]was kicked\n"`,
 * followed by `ClientDisconnect: <slot>`.
 */
export const IORTCW_KICK_BROADCAST_ALICE = [
  'broadcast: print "[lof]Alice^7 [lon]was kicked\\n"',
  "ClientDisconnect: 1",
  "",
].join("\n");

export const IORTCW_STATUS_AFTER_KICK_ZMB = [
  "map: mp_beach",
  "cl score ping name            address                                 rate ",
  "-- ----- ---- --------------- --------------------------------------- -----",
  ` 1     4 ZMB Alice           ^7${TEST_IP_ALICE}                    25000`,
  ` 2     0 CON Bob             ^7${TEST_IP_BOB}                      25000`,
  "",
  "",
].join("\n");

export const IORTCW_STATUS_AFTER_KICK = [
  "map: mp_beach",
  "cl score ping name            address                                 rate ",
  "-- ----- ---- --------------- --------------------------------------- -----",
  ` 2     0 CON Bob             ^7${TEST_IP_BOB}                      25000`,
  "",
  "",
].join("\n");

// id Software Wolfenstein: Enemy Territory 2.60b (`wetserver`)
export const ET_STATUS_TWO = [
  "map: oasis",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0    10   22 Alice                40 ${TEST_IP_ALICE}    23456 25000`,
  `  4     7   35 Bob                  60 ${TEST_IP_BOB}    34567 25000`,
  "",
  "",
].join("\n");

// ET: Legacy v2.86.2 (`etlserver`): 5-line preamble, blank line, 35-char name (`rc()` -> `^7`), lastConnectTime
export const ETL_STATUS_EMPTY = [
  "cpu server utilization: 1 %",
  "avg response time     : 2 ms",
  "server time           : 120000",
  "internal time         : 450000",
  "map                   : oasis",
  "",
  "num score ping name                                lastmsg address               qport rate  lastConnectTime",
  "--- ----- ---- ----------------------------------- ------- --------------------- ----- ----- ---------------",
  "",
  "",
].join("\n");

export const ETL_STATUS_TWO = [
  "cpu server utilization: 3 %",
  "avg response time     : 2 ms",
  "server time           : 120000",
  "internal time         : 450000",
  "map                   : oasis",
  "",
  "num score ping name                                lastmsg address               qport rate  lastConnectTime",
  "--- ----- ---- ----------------------------------- ------- --------------------- ----- ----- ---------------",
  `  0    10   22 Alice^7                                  40 ${TEST_IP_ALICE}   23456 25000 110000`,
  `  4     7 DEMO Bob^7                                    60 ${TEST_IP_BOB}     34567 25000 95000`,
  "",
  "",
].join("\n");

// id Software Quake 2 3.20 (`q2server`)
export const Q2_STATUS_EMPTY = [
  "map              : q2dm1",
  "num score ping name            lastmsg address               qport ",
  "--- ----- ---- --------------- ------- --------------------- ------",
  "",
  "",
].join("\n");

export const Q2_STATUS_TWO = [
  "map              : q2dm1",
  "num score ping name            lastmsg address               qport ",
  "--- ----- ---- --------------- ------- --------------------- ------",
  `  0     8   19 Alice                30 ${TEST_IP_ALICE}     1111`,
  `  2     0 CNCT Bob                  90 ${TEST_IP_BOB}     2222`,
  "",
  "",
].join("\n");

export const Q2_KICK_PLAYING_ALICE = "Alice was kicked\nAlice disconnected\n";
export const Q2_KICK_CONNECTING_BOB = "Bob was kicked\n";

// MVDSV 1.11 (`qwserver`, `RD_PACKET` RCON branch)
export const QW_STATUS_EMPTY = [
  `net address                 : ${TEST_IP_SERVER}`,
  "cpu utilization (overall)   :   2%",
  "cpu utilization (recording) :   0%",
  "avg response time           : 1 ms",
  "packets/frame               :  1.00 (10)",
  "name               ping frags   id",
  "  address",
  "  real ip",
  "------------------ ---- ----- ------",
  "",
  "",
].join("\n");

export const QW_STATUS_TWO = [
  `net address                 : ${TEST_IP_SERVER}`,
  "cpu utilization (overall)   :   5%",
  "cpu utilization (recording) :   1%",
  "avg response time           : 2 ms",
  "packets/frame               :  2.50 (20)",
  "name               ping frags   id",
  "  address",
  "  real ip",
  "------------------ ---- ----- ------",
  `Alice                22    15   ${mvdsvYellowId(1001)} `,
  `${"198.51.100.10".padEnd(36, " ")}`,
  `${TEST_IP_REAL.padEnd(36, " ")}`,
  `Bob                  40     0   ${mvdsvYellowId(1002)}  (s)`,
  `${"203.0.113.5".padEnd(36, " ")}`,
  "CONNECTING",
  "",
  "",
].join("\n");

export const QW_KICK_CLIENT_ALICE = "Client Alice removed\n";
export const QW_KICK_SPECTATOR_BOB = "Spectator Bob removed\n";
