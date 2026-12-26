/**
 * Synthetic fixtures written from CoD4x 21.2 (`cod4server` installed by LinuxGSM) source code
 * (not live captures):
 * - `src/hl2rcon.c` (`HL2Rcon_StatusCommand`, `HL2Rcon_ExecuteConsoleCommand`):
 *   https://github.com/callofduty4x/CoD4x_Server/blob/0223d6f330521abfd88690c46117fa9b7185b439/src/hl2rcon.c
 * - `src/sv_cmds.c` (`Cmd_KickPlayer_f`, `Cmd_TempBanPlayer_f`, `Cmd_BanPlayer_f`, `Cmd_UnbanPlayer_f`):
 *   https://github.com/callofduty4x/CoD4x_Server/blob/0223d6f330521abfd88690c46117fa9b7185b439/src/sv_cmds.c
 * - `src/sapi.c` (`SV_SApiSteamIDTo3IDString`, `SV_SApiSteamIDToString`, `ParseSteam3ID`):
 *   https://github.com/callofduty4x/CoD4x_Server/blob/0223d6f330521abfd88690c46117fa9b7185b439/src/sapi.c
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const COD4X_IP_SERVER = "192.0.2.20:28960";
export const COD4X_IP_ALICE = "198.51.100.40:28961";
export const COD4X_IP_BOB = "203.0.113.41:28962";

/** Steam3 individual IDs (`[U:<universe>:<accountid>]`) printed by `HL2Rcon_StatusCommand`. */
export const COD4X_STEAM3_ALICE = "[U:32:123456]";
export const COD4X_STEAM64_ALICE = "2310346613136155200"; // (32<<56)|(1<<52)|(1<<32)|123456
export const COD4X_STEAM3_BOB = "[U:1:52079950]";
export const COD4X_STEAM64_BOB = "76561198012345678"; // (1<<56)|(1<<52)|(1<<32)|52079950

const HL2_HEADER = "# userid name uniqueid connected ping loss state rate adr";

function hl2Preamble(humans: number, bots: number, max = 32): string[] {
  return [
    "hostname: OpsCrew CoD4x",
    "version : CoD4 X - linux-i386 build 1054",
    `udp/ip  : ${COD4X_IP_SERVER}`,
    "os      : Linux",
    "type    : dedicated server",
    "map     : mp_crash",
    `players : ${humans} humans, ${bots} bots (${max}/${humans + bots})`,
    "",
    HL2_HEADER,
  ];
}

export function cod4xStatusWithRows(rows: readonly string[], max = 64): string {
  return [...hl2Preamble(rows.length, 0, max), ...rows, "#end", ""].join("\n");
}

export const COD4X_STATUS_EMPTY = [...hl2Preamble(0, 0), "#end", ""].join("\n");

export const COD4X_STATUS_TWO = [
  ...hl2Preamble(2, 0),
  `# 0 "Alice" ${COD4X_STEAM3_ALICE} 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
  `# 4 "Bob" ${COD4X_STEAM3_BOB} 00:45 40 0 primed 25000 ${COD4X_IP_BOB}`,
  "#end",
  "",
].join("\n");

/** Legacy `sv_legacymode` / non-HL2Rcon `SV_Status_f` output: must fail closed as ambiguous. */
export const COD4X_STATUS_LEGACY = [
  "map: mp_crash",
  "num score ping guid                             name            lastmsg address                                              qport rate",
  "--- ----- ---- -------------------------------- --------------- ------- ---------------------------------------------------- ----- -----",
  `  0    15   24 0123456789abcdef0123456789abcdef Alice^7              50 ${COD4X_IP_ALICE}                              12345 25000`,
  "",
].join("\n");

export const COD4X_STATUS_FORGED_QUOTE = [
  ...hl2Preamble(1, 0),
  `# 0 "Evil" [U:1:1] 00:01 1 0 active 25000 ${COD4X_IP_ALICE}" ${COD4X_STEAM3_ALICE} 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
  "#end",
  "",
].join("\n");

export const COD4X_STATUS_NO_END = [
  ...hl2Preamble(2, 0),
  `# 0 "Alice" ${COD4X_STEAM3_ALICE} 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
  "",
].join("\n");

export const COD4X_STATUS_CHANGED_NAME = [
  ...hl2Preamble(1, 0),
  `# 0 "Mallory" ${COD4X_STEAM3_ALICE} 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
  "#end",
  "",
].join("\n");
