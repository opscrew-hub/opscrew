/**
 * Synthetic Minecraft Java RCON fixtures matching Mojang's `server.jar` 26.4.1
 * (sha1 `20079a472e74225dc17f924ae69eb7710b372f58`, from
 * https://piston-meta.mojang.com/mc/game/version_manifest_v2.json):
 * `assets/minecraft/lang/en_us.json`, `ListPlayersCommand`, `KickCommand`, `BanPlayerCommands`,
 * and `UserBanListEntry` / `BanListEntry`.
 */

export const MC_UUID_ALICE = "550e8400-e29b-41d4-a716-446655440001";
export const MC_UUID_BOB = "550e8400-e29b-41d4-a716-446655440002";

export const MC_LIST_EMPTY = "There are 0 of a max of 20 players online: ";

export const MC_LIST_TWO = `There are 2 of a max of 20 players online: Alice_1 (${MC_UUID_ALICE}), Bob (${MC_UUID_BOB})`;

export const MC_LIST_DUPLICATE_UUID = `There are 2 of a max of 20 players online: Alice_1 (${MC_UUID_ALICE}), Bob (${MC_UUID_ALICE})`;

export const MC_LIST_COUNT_MISMATCH = `There are 1 of a max of 20 players online: Alice_1 (${MC_UUID_ALICE}), Bob (${MC_UUID_BOB})`;

export const MC_LIST_FORGED_SELECTOR = `There are 1 of a max of 20 players online: @a (${MC_UUID_ALICE})`;

export const MC_LIST_FORGED_COLOR = `There are 1 of a max of 20 players online: §cAlice (${MC_UUID_ALICE})`;

export const MC_LIST_OTHER_LANGUAGE = `Es sind 1 von maximal 20 Spielern online: Alice_1 (${MC_UUID_ALICE})`;

export const MC_LIST_PLUGIN_TEXT = `[Essentials] Online (1/20): Alice_1 (${MC_UUID_ALICE})`;

export const MC_KICK_OK = "Kicked Alice_1: Kicked by an operator";
export const MC_BAN_OK = "Banned Alice_1: Banned by an operator.";
export const MC_BAN_ALREADY = "Nothing changed. The player is already banned";
export const MC_NO_PLAYER = "No player was found";

export const MC_BANNED_PLAYERS_JSON = JSON.stringify(
  [
    {
      uuid: MC_UUID_BOB,
      name: "Bob",
      created: "2026-12-26 10:00:00 +0000",
      source: "Rcon",
      expires: "forever",
      reason: "Banned by an operator.",
    },
  ],
  null,
  2,
);

export const MC_BANNED_PLAYERS_EMPTY = "[]";
