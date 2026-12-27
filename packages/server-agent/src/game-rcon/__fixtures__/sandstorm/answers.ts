/**
 * Synthetic fixtures for Insurgency: Sandstorm (`inssserver`, T9131, #634; not live captures):
 * - `listplayers` format & `Bans.json`:
 *   https://github.com/Joe-Klauza/sandstorm-admin-wrapper/blob/dcac209f1470c10ee653385e7c50fe9c08a3a545/admin-interface/lib/rcon-client.rb
 *   https://github.com/Joe-Klauza/sandstorm-admin-wrapper/blob/dcac209f1470c10ee653385e7c50fe9c08a3a545/admin-interface/lib/config-handler.rb
 *   https://github.com/jocxfin/sandpanel/blob/ee888b07bf3303ae6cba776988ec60706dcc71d5/backend-go/internal/rcon/client.go#L222
 *   https://github.com/jocxfin/sandpanel/blob/ee888b07bf3303ae6cba776988ec60706dcc71d5/backend-go/internal/api/server.go#L1786
 * - `kick`, `permban`, `unban`:
 *   https://github.com/olliedev1/ISRT/blob/e8d603507549e85b5c99fa5b75fbdf9aef93b39c/modules/rcon.py
 *
 * All IP addresses below are RFC 5737 documentation addresses used to assert they never leak.
 */

export const SANDSTORM_IP_ALICE = "198.51.100.51";
export const SANDSTORM_IP_BOB = "203.0.113.52";
export const SANDSTORM_STEAM_ALICE = "76561198000000001";
export const SANDSTORM_STEAM_BOB = "76561198000000002";

const HEADER = " ID \t| Name           \t| NetID                     \t| IP             \t| Score \t|";
const SEP = "=======================================================================================";

export const SANDSTORM_LIST_EMPTY = [HEADER, SEP, ""].join("\n");

/** Horizontal single-line format returned by Sandstorm RCON `listplayers` (humans + bot). */
export const SANDSTORM_LIST_TWO_AND_BOT = [
  HEADER,
  SEP,
  ` 0 \t| BotAlpha       \t| None:INVALID              \t|                \t| 0     \t| 1 \t| Alice          \t| SteamNWI:${SANDSTORM_STEAM_ALICE} \t| ${SANDSTORM_IP_ALICE}  \t| 120   \t| 2 \t| key: x         \t| SteamNWI:${SANDSTORM_STEAM_BOB} \t| ${SANDSTORM_IP_BOB}  \t| 80    \t|`,
  "",
].join("\n");

/** Multi-line format with one player per line after the separator. */
export const SANDSTORM_LIST_AFTER_KICK_BOB = [
  HEADER,
  SEP,
  ` 0 \t| BotAlpha       \t| None:INVALID              \t|                \t| 0     \t|`,
  ` 1 \t| Alice          \t| SteamNWI:${SANDSTORM_STEAM_ALICE} \t| ${SANDSTORM_IP_ALICE}  \t| 120   \t|`,
  "",
].join("\n");

export const SANDSTORM_LIST_INVALID_GAMESTATE = "Invalid gamestate\n";

export const SANDSTORM_LIST_FORGED_PIPE = [
  HEADER,
  SEP,
  ` 1 \t| Evil | Fake    \t| SteamNWI:${SANDSTORM_STEAM_ALICE} \t| ${SANDSTORM_IP_ALICE}  \t| 10    \t|`,
  "",
].join("\n");

export const SANDSTORM_BANS_EMPTY = "[]\n";

export const SANDSTORM_BANS_ONE = JSON.stringify(
  [
    {
      playerId: SANDSTORM_STEAM_ALICE,
      banTime: "2026.12.26-10.00.00",
      duration: "0",
      banReason: "Banned",
    },
  ],
  null,
  2,
);

export const SANDSTORM_BANS_TWO = JSON.stringify(
  [
    {
      playerId: SANDSTORM_STEAM_ALICE,
      banTime: "2026.12.26-10.00.00",
      duration: "0",
      banReason: "Banned",
    },
    {
      playerId: SANDSTORM_STEAM_BOB,
      banTime: "2026.12.26-10.05.00",
      duration: "60",
      banReason: "Temp",
    },
  ],
  null,
  2,
);
