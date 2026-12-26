/**
 * Synthetic fixtures written from the upstream C sources quoted in #634 (not live captures):
 * - Quake III: https://github.com/id-Software/Quake-III-Arena/blob/master/code/server/sv_ccmds.c
 * - RTCW: https://github.com/id-Software/RTCW-MP/blob/master/src/server/sv_ccmds.c
 * - Enemy Territory: https://github.com/id-Software/Enemy-Territory/blob/master/src/server/sv_ccmds.c
 * - Quake 2: https://github.com/id-Software/Quake-2/blob/master/server/sv_ccmds.c
 * - QuakeWorld: https://github.com/id-Software/Quake/blob/master/QW/server/sv_ccmds.c
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const TEST_IP_ALICE = "198.51.100.10:27960";
export const TEST_IP_BOB = "203.0.113.5:27961";
export const TEST_IP_SERVER = "192.0.2.1:27500";

export const Q3_STATUS_EMPTY = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  "",
].join("\n");

export const Q3_STATUS_TWO = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0    12   25 Alice^7              50 ${TEST_IP_ALICE}    12345 25000`,
  `  3     0 CNCT Bob^7               100 ${TEST_IP_BOB}    54321 25000`,
  "",
].join("\n");

export const Q3_STATUS_AFTER_KICK = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  3     0 CNCT Bob^7               100 ${TEST_IP_BOB}    54321 25000`,
  "",
].join("\n");

export const Q3_STATUS_SLOT_REUSED = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0     0   18 Mallory^7            20 ${TEST_IP_ALICE}    12345 25000`,
  "",
].join("\n");

export const Q3_STATUS_FORGED_COLOR = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0     0   25 Evil^7Name^7         50 ${TEST_IP_ALICE}    12345 25000`,
  "",
].join("\n");

export const Q3_STATUS_FORGED_ROW = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0     0   25 a 50 198.51.100.9:1 1^7 50 ${TEST_IP_ALICE}  12345 25000`,
  "",
].join("\n");

export const Q3_STATUS_FORGED_SEP = [
  "map: q3dm17",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0     0   25 --- -----^7          50 ${TEST_IP_ALICE}    12345 25000`,
  "",
].join("\n");

export const RTCW_STATUS_TWO = [
  "map: mp_beach",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  1     4   30 Alice                50 ${TEST_IP_ALICE}    12345 25000`,
  `  2     0 ZMBI Bob                 100 ${TEST_IP_BOB}    54321 25000`,
  "",
].join("\n");

export const RTCW_STATUS_AFTER_KICK = [
  "map: mp_beach",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  2     0 ZMBI Bob                 100 ${TEST_IP_BOB}    54321 25000`,
  "",
].join("\n");

export const ET_STATUS_TWO = [
  "map: oasis",
  "num score ping name            lastmsg address               qport rate",
  "--- ----- ---- --------------- ------- --------------------- ----- -----",
  `  0    10   22 Alice                40 ${TEST_IP_ALICE}    23456 25000`,
  `  4     7   35 Bob                  60 ${TEST_IP_BOB}    34567 25000`,
  "",
].join("\n");

export const Q2_STATUS_EMPTY = [
  "map              : q2dm1",
  "num score ping name            lastmsg address               qport ",
  "--- ----- ---- --------------- ------- --------------------- ------",
  "",
].join("\n");

export const Q2_STATUS_TWO = [
  "map              : q2dm1",
  "num score ping name            lastmsg address               qport ",
  "--- ----- ---- --------------- ------- --------------------- ------",
  `  0     8   19 Alice                30 ${TEST_IP_ALICE}     1111`,
  `  2     0 CNCT Bob                  90 ${TEST_IP_BOB}     2222`,
  "",
].join("\n");

export const QW_STATUS_EMPTY = [
  `net address      : ${TEST_IP_SERVER}`,
  "cpu utilization  :  3%",
  "avg response time: 12 ms",
  "packets/frame    :  1.00 (10)",
  "name               userid frags",
  "  address          rate ping drop",
  "  ---------------- ---- ---- -----",
  "",
].join("\n");

export const QW_STATUS_TWO = [
  `net address      : ${TEST_IP_SERVER}`,
  "cpu utilization  :  5%",
  "avg response time: 14 ms",
  "packets/frame    :  2.50 (20)",
  "name               userid frags",
  "  address          rate ping drop",
  "  ---------------- ---- ---- -----",
  "Alice                1001    15",
  `  ${TEST_IP_ALICE} 10000 22 0.0`,
  "VeryLongName1234     1002     0 (s)",
  `  ${TEST_IP_BOB} CONNECTING`,
  "",
].join("\n");
