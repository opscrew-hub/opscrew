/**
 * Synthetic fixtures written from CoD4x's `src/sv_cmds.c` quoted in #634 (not live captures):
 * https://github.com/callofduty4x/CoD4x_Server/blob/0223d6f330521abfd88690c46117fa9b7185b439/src/sv_cmds.c
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const COD4X_IP_SERVER = "192.0.2.20:28960";
export const COD4X_IP_ALICE = "198.51.100.40:28961";
export const COD4X_IP_BOB = "203.0.113.41:28962";

export const COD4X_ID_ALICE = "2310346613318743460";
export const COD4X_ID_BOB = "76561198012345678";

const HEADER =
  "num score ping playerid            steamid           name                             lastmsg address                                              qport rate";
const SEP =
  "--- ----- ---- ------------------- ----------------- -------------------------------- ------- ---------------------------------------------------- ----- -----";

const PREAMBLE = [
  "hostname: OpsCrew CoD4x",
  "version : CoD4 X - linux-i386 build 1054",
  `udp/ip  : ${COD4X_IP_SERVER}`,
  "os      : Linux",
  "type    : dedicated server",
  "map     : mp_crash",
  "",
  HEADER,
  SEP,
];

export const COD4X_STATUS_EMPTY = [...PREAMBLE, ""].join("\n");

export const COD4X_STATUS_TWO = [
  ...PREAMBLE,
  `  0    15   24 ${COD4X_ID_ALICE} 0                 Alice^7                                 50 ${COD4X_IP_ALICE}                              12345 25000`,
  `  4     0 PRIM ${COD4X_ID_BOB}   ${COD4X_ID_BOB} Bob^7                                  120 ${COD4X_IP_BOB}                               54321 25000`,
  "",
].join("\n");

export const COD4X_STATUS_LEGACY = [
  "map: mp_crash",
  "num score ping guid                             name            lastmsg address                                              qport rate",
  "--- ----- ---- -------------------------------- --------------- ------- ---------------------------------------------------- ----- -----",
  `  0    15   24 0123456789abcdef0123456789abcdef Alice^7              50 ${COD4X_IP_ALICE}                              12345 25000`,
  "",
].join("\n");

export const COD4X_STATUS_FORGED_COLOR = [
  ...PREAMBLE,
  `  0    15   24 ${COD4X_ID_ALICE} 0                 Evil^7Name^7                            50 ${COD4X_IP_ALICE}                              12345 25000`,
  "",
].join("\n");

export const COD4X_STATUS_CHANGED_NAME = [
  ...PREAMBLE,
  `  0    15   24 ${COD4X_ID_ALICE} 0                 Mallory^7                               50 ${COD4X_IP_ALICE}                              12345 25000`,
  "",
].join("\n");
