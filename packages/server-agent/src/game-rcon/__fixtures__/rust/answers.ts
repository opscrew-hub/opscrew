/**
 * Synthetic fixtures written from Facepunch's Rust wiki, webrcon, and Paperboard quoted in #634
 * (T9121 & T9132; not live captures):
 * - https://wiki.facepunch.com/rust/useful_commands (`playerlist`)
 * - https://github.com/Facepunch/webrcon/blob/3d8b4e0fea61628895d40534c602c504ff186a98/app/components/playerlist/playerlist.js (`SteamID`, `DisplayName`, `Address`)
 * - https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/rust/roster.ts
 * - https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/src/games/rust/service.ts
 * - https://github.com/MileniumHQ/Paperboard/blob/28d9b840dbe4eb517141493c3b4c9b0f8c5a4846/panels/dev.paperboard.gameserver/scripts/rust-smoke.ts
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const RUST_IP_ALICE = "198.51.100.77:51001";
export const RUST_IP_BOB = "203.0.113.88:51002";
export const RUST_STEAM_ALICE = "76561198000000001";
export const RUST_STEAM_BOB = "76561198000000002";

export const RUST_PLAYERLIST_EMPTY = "[]";

export const RUST_PLAYERLIST_TWO = JSON.stringify([
  {
    SteamID: RUST_STEAM_ALICE,
    OwnerSteamID: "0",
    DisplayName: "Alice",
    Ping: 32,
    Address: RUST_IP_ALICE,
    ConnectedSeconds: 600,
    VoiationLevel: 0.0,
    CurrentLevel: 0.0,
    UnspentXp: 0.0,
    Health: 100.0,
  },
  {
    SteamID: RUST_STEAM_BOB,
    OwnerSteamID: "0",
    DisplayName: "Bob",
    Ping: 48,
    Address: RUST_IP_BOB,
    ConnectedSeconds: 120,
    Health: 85.5,
  },
]);

export const RUST_PLAYERLIST_AFTER_KICK_BOB = JSON.stringify([
  {
    SteamID: RUST_STEAM_ALICE,
    OwnerSteamID: "0",
    DisplayName: "Alice",
    Ping: 32,
    Address: RUST_IP_ALICE,
    ConnectedSeconds: 615,
    Health: 100.0,
  },
]);

export const RUST_BANLISTEX_TWO = [
  `1 ${RUST_STEAM_ALICE} "Alice" "Banned" -1`,
  `2 ${RUST_STEAM_BOB} "Bob" "Temp" 1799000000`,
  "",
].join("\n");

export const RUST_BANLISTEX_FORGED_QUOTE =
  `1 ${RUST_STEAM_ALICE} "Evil" "reason" -1" "Banned" -1\n`;

export const RUST_BAN_OK = `Banned User: ${RUST_STEAM_ALICE} - "Player" for "Banned"\n`;
export const RUST_UNBAN_OK = `Unbanned User: ${RUST_STEAM_ALICE}\n`;
export const RUST_NOT_FOUND = "Player not found\n";
