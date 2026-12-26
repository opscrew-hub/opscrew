/**
 * The bare-metal LinuxGSM games whose server files Steam gives only to an account that owns the
 * game (#636), and the names their login goes by. At the pinned release LinuxGSM's own
 * `_default.cfg` of each of them sets `steamuser="username"`, which its SteamCMD step refuses until
 * it is changed. Every other game downloads anonymously or doesn't use Steam.
 * `packages/iac-templates/src/linuxgsm-steam-login.test.ts` checks the list against those files, and
 * fails when `TOOLS.linuxgsm` moves to a release that nobody checked.
 */
import { linuxGsmOf } from "./game-server";

/** The server scripts whose files need a Steam login, sorted. */
export const LINUXGSM_STEAM_LOGIN_SCRIPTS = [
  "acserver",
  "ahl2server",
  "arma3server",
  "bfeserver",
  "bsserver",
  "dayzserver",
  "jk2server",
  "jk3server",
  "kfserver",
  "ndserver",
  "pc2server",
  "q4server",
  "roserver",
  "rwrserver",
  "sbserver",
  "terrariaserver",
  "twserver",
] as const;

/** The two values of the login, set with `opscrew values set` for each environment. */
export const GAME_STEAM_USER = "OPSCREW_GAME_STEAM_USER";
export const GAME_STEAM_PASSWORD = "OPSCREW_GAME_STEAM_PASSWORD";
export const GAME_STEAM_LOGIN_NAMES = [GAME_STEAM_USER, GAME_STEAM_PASSWORD] as const;

/** True for one of the login's two names. */
export function isGameSteamLoginName(
  name: string,
): name is (typeof GAME_STEAM_LOGIN_NAMES)[number] {
  return (GAME_STEAM_LOGIN_NAMES as readonly string[]).includes(name);
}

/** True when LinuxGSM needs a Steam login to download the files of `serverScript`. */
export function linuxGsmNeedsSteamLogin(serverScript: string | undefined): boolean {
  return (
    serverScript !== undefined &&
    (LINUXGSM_STEAM_LOGIN_SCRIPTS as readonly string[]).includes(serverScript)
  );
}

/** True when `plan` runs a game on bare-metal LinuxGSM whose files need a Steam login. */
export function gameNeedsSteamLogin(plan: Parameters<typeof linuxGsmOf>[0]): boolean {
  return linuxGsmNeedsSteamLogin(linuxGsmOf(plan)?.serverScript);
}
