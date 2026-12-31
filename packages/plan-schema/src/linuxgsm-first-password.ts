/**
 * The bare-metal LinuxGSM games that start with a password everybody can read in LinuxGSM's own
 * `_default.cfg`: at the pinned release these seven set it to `CHANGE_ME`, and LinuxGSM only warns.
 * OpsCrew has the server make a random one before the game starts with it.
 * `packages/agents/src/provision/first-password.test.ts` checks the list against those files, and
 * fails when `TOOLS.linuxgsm` moves to a release that nobody checked.
 */
export const LINUXGSM_FIRST_PASSWORDS: ReadonlyMap<string, string> = new Map([
  ["fctrserver", "rconpassword"],
  ["inssserver", "rconpassword"],
  ["ns2cserver", "httppassword"],
  ["ns2server", "httppassword"],
  ["pzserver", "adminpassword"],
  ["rustserver", "rconpassword"],
  ["wurmserver", "adminpassword"],
]);

/** The setting with the first password of `serverScript`, or undefined for a game without one. */
export function linuxGsmFirstPassword(serverScript: string | undefined): string | undefined {
  return serverScript === undefined ? undefined : LINUXGSM_FIRST_PASSWORDS.get(serverScript);
}
