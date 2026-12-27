/**
 * Synthetic fixtures for BattlEye RCon (Arma 3 `arma3server` and DayZ `dayzserver`; T9128, #634;
 * not live captures):
 * - `players` format:
 *   https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/testdata/players.txt
 *   https://github.com/thegamecracks/berconpy/blob/c369aa49e9dee68de9d85f0732d292e15d83aab5/src/berconpy/ext/arma/parser.py
 * - `bans` format (`GUID Bans:` and `IP Bans:`):
 *   https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/testdata/bans.txt
 *   https://github.com/WoozyMasta/bercon/blob/ffb6bb6fcbe7ad5e9222a2c0d9fa0282f394c7c2/parser/rv/bans.go
 * - `kick`, `ban`, `removeBan`, `writeBans`:
 *   https://github.com/thegamecracks/berconpy/blob/c369aa49e9dee68de9d85f0732d292e15d83aab5/src/berconpy/ext/arma/client.py
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const BE_IP_ALICE = "198.51.100.71:2302";
export const BE_IP_BOB = "203.0.113.72:2304";
export const BE_IP_BANNED = "192.0.2.73";

export const BE_GUID_ALICE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
export const BE_GUID_BOB = "09f8e7d6c5b4a39281706f5e4d3c2b1a";

export const BE_PLAYERS_EMPTY = [
  "Players on server:",
  "[#] [IP Address]:[Port] [Ping] [GUID] [Name]",
  "--------------------------------------------------",
  "(0 players in total)",
].join("\n");

export const BE_PLAYERS_TWO = [
  "Players on server:",
  "[#] [IP Address]:[Port] [Ping] [GUID] [Name]",
  "--------------------------------------------------",
  `0  ${BE_IP_ALICE} 42 ${BE_GUID_ALICE}(OK) Alice (Lobby)`,
  `3  ${BE_IP_BOB} 65 ${BE_GUID_BOB}(OK) key: x`,
  "(2 players in total)",
].join("\n");

export const BE_PLAYERS_AFTER_KICK_BOB = [
  "Players on server:",
  "[#] [IP Address]:[Port] [Ping] [GUID] [Name]",
  "--------------------------------------------------",
  `0  ${BE_IP_ALICE} 42 ${BE_GUID_ALICE}(OK) Alice (Lobby)`,
  "(1 players in total)",
].join("\n");

export const BE_PLAYERS_TRUNCATED = [
  "Players on server:",
  "[#] [IP Address]:[Port] [Ping] [GUID] [Name]",
  "--------------------------------------------------",
  `0  ${BE_IP_ALICE} 42 ${BE_GUID_ALICE}(OK) Alice (Lobby)`,
].join("\n");

export const BE_BANS_EMPTY = [
  "GUID Bans:",
  "[#] [GUID] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  "IP Bans:",
  "[#] [IP Address] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
].join("\n");

export const BE_BANS_TWO_AND_IP = [
  "GUID Bans:",
  "[#] [GUID] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  `0  ${BE_GUID_ALICE} perm   Banned`,
  `1  ${BE_GUID_BOB} 60     Temp ban`,
  "IP Bans:",
  "[#] [IP Address] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  `2  ${BE_IP_BANNED} perm   IP ban`,
].join("\n");

export const BE_BANS_AFTER_REMOVE_ALICE = [
  "GUID Bans:",
  "[#] [GUID] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  `0  ${BE_GUID_BOB} 60     Temp ban`,
  "IP Bans:",
  "[#] [IP Address] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  `1  ${BE_IP_BANNED} perm   IP ban`,
].join("\n");

export const BE_BANS_DUPLICATE_GUID = [
  "GUID Bans:",
  "[#] [GUID] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
  `0  ${BE_GUID_ALICE} perm   First`,
  `1  ${BE_GUID_ALICE} 60     Second`,
  "IP Bans:",
  "[#] [IP Address] [Minutes left] [Reason]",
  "-------------------------------------------------------------",
].join("\n");
