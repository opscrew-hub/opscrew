/**
 * Synthetic fixtures written from Facepunch's Rust wiki and webrcon source quoted in #634
 * (not live captures):
 * - https://wiki.facepunch.com/rust/useful_commands (`playerlist`)
 * - https://github.com/Facepunch/webrcon/blob/3d8b4e0fea61628895d40534c602c504ff186a98/app/components/playerlist/playerlist.js (`SteamID`, `DisplayName`, `Address`)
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
