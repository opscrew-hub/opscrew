/**
 * The Steam login of a native game whose server files Steam gives only to an account that owns the
 * game (#636): `OPSCREW_GAME_STEAM_USER` and `OPSCREW_GAME_STEAM_PASSWORD`, set for each
 * environment with `opscrew values set`.
 *
 * They are no values of the app's. OpsCrew keeps them only in its home on this computer (0600) and
 * in the recovery copy, never on GitHub, in the app's env file or in the plan, and sends them to the
 * game's own server, when an approved host plan writes them there.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type SteamLogin, steamValueIssue } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import {
  type DeployPlan,
  GAME_STEAM_LOGIN_NAMES,
  GAME_STEAM_PASSWORD,
  GAME_STEAM_USER,
  gameNeedsSteamLogin,
  isGameSteamLoginName,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { parseDotenv } from "../shared/app-env";
import { readValidJson } from "../shared/files";
import { readValuesFile } from "../shared/values-file";
import type { AppValueRow } from "../values";

type LoginName = (typeof GAME_STEAM_LOGIN_NAMES)[number];

const StoredSchema = z.strictObject({
  [GAME_STEAM_USER]: z.string().optional(),
  [GAME_STEAM_PASSWORD]: z.string().optional(),
});
export type StoredSteamLogin = z.infer<typeof StoredSchema>;

type LoginDeps = Pick<PhaseDeps, "paths" | "redactor" | "env" | "interactive">;

/** The file that holds the two values, beside the app's other secrets in OpsCrew's home. */
export function steamLoginFile(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "steam_login.json");
}

/** What this computer has of the login, registered with the redactor; empty for none. */
export async function readSteamLogin(
  deps: Pick<LoginDeps, "paths" | "redactor">,
): Promise<StoredSteamLogin> {
  const stored = (await readValidJson(steamLoginFile(deps), StoredSchema)) ?? {};
  for (const value of Object.values(stored)) {
    if (value !== undefined && value !== "") deps.redactor.addLiteral(value, "steam-login");
  }
  return stored;
}

async function writeSteamLogin(
  deps: Pick<PhaseDeps, "paths">,
  login: StoredSteamLogin,
): Promise<void> {
  const file = steamLoginFile(deps);
  if (Object.values(login).every((value) => value === undefined)) {
    await rm(file, { force: true });
    return;
  }
  await writeFileAtomic(file, `${JSON.stringify(login)}\n`);
}

/**
 * The values a script gives in the file `OPSCREW_APP_ENV_FILE` names, which win over the kept ones.
 * @throws OpsCrewError `INVALID_INPUT` when that file is encrypted.
 */
async function givenLogin(deps: LoginDeps): Promise<StoredSteamLogin> {
  const file = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if (deps.interactive || !file) return {};
  const text = await readValuesFile(deps, file, {
    from: "script",
    stopped: "Nothing was changed.",
  });
  const values = parseDotenv(text ?? "");
  const given: StoredSteamLogin = {};
  for (const name of GAME_STEAM_LOGIN_NAMES) {
    const value = values.get(name);
    if (value === undefined || value === "") continue;
    deps.redactor.addLiteral(value, "steam-login");
    given[name] = value;
  }
  return given;
}

const kindOf = (name: LoginName) => (name === GAME_STEAM_USER ? "user" : "password");

/** Refuses a value the server's file or SteamCMD can't take, without showing it. */
function checkValue(name: LoginName, value: string): void {
  const issue = steamValueIssue(kindOf(name), value);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${name} can't be used. ${issue} Nothing was changed.`);
  }
}

/** The commands that set `names` with `flags`, one for each: a value comes from standard input. */
const setCommands = (names: readonly string[], flags: string) =>
  listText(names.map((name) => `\`opscrew values set${flags} ${name}\``));

/**
 * The login of `plan`'s game; `undefined` for a game that needs none.
 * @throws OpsCrewError `CREDENTIALS_MISSING` naming the values that are missing and how to set them,
 * or `INVALID_INPUT` for one that can't be written.
 */
export async function requireSteamLogin(
  deps: LoginDeps,
  plan: DeployPlan,
): Promise<SteamLogin | undefined> {
  if (!gameNeedsSteamLogin(plan)) return undefined;
  const login = { ...(await readSteamLogin(deps)), ...(await givenLogin(deps)) };
  const missing = GAME_STEAM_LOGIN_NAMES.filter((name) => !login[name]);
  if (missing.length > 0) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${linuxGsmOf(plan)?.serverScript} needs a Steam login: Steam gives this game's server files only to a signed-in account, and for some games it must own the game. ${listText([...GAME_STEAM_LOGIN_NAMES])} are needed for ${deps.paths.environment}, and ${listText(missing)} ${missing.length === 1 ? "is" : "are"} not set on this computer. Nothing was changed.`,
      {
        hint: `Run ${setCommands(missing, flags)}, then try again. Use a Steam account made only for this server.`,
      },
    );
  }
  for (const name of GAME_STEAM_LOGIN_NAMES) checkValue(name, login[name] as string);
  return { user: login[GAME_STEAM_USER] as string, password: login[GAME_STEAM_PASSWORD] as string };
}

/** The login this computer has whole, for a look that never refuses (drift). */
export async function knownSteamLogin(
  deps: LoginDeps,
  plan: DeployPlan,
): Promise<SteamLogin | undefined> {
  try {
    return await requireSteamLogin(deps, plan);
  } catch {
    return undefined;
  }
}

/** Keeps the login an approved plan is about to write, so later runs find it. */
export async function keepSteamLogin(
  deps: Pick<LoginDeps, "paths" | "redactor">,
  login: SteamLogin,
): Promise<void> {
  const stored = await readSteamLogin(deps);
  if (stored[GAME_STEAM_USER] === login.user && stored[GAME_STEAM_PASSWORD] === login.password) {
    return;
  }
  await writeSteamLogin(deps, {
    [GAME_STEAM_USER]: login.user,
    [GAME_STEAM_PASSWORD]: login.password,
  });
}

/** What `opscrew values set|unset` changes of the login. */
export interface SteamLoginChange {
  readonly set: readonly string[];
  readonly unset: readonly string[];
  readonly plain?: boolean | undefined;
  readonly redeploy?: boolean | undefined;
  readonly redeployNow?: boolean | undefined;
}

/** True when a change of `opscrew values` names one of the login's values. */
export function changesSteamLogin(change: Pick<SteamLoginChange, "set" | "unset">): boolean {
  return [...change.set, ...change.unset].some(isGameSteamLoginName);
}

/**
 * Refuses a change of the login before any value is asked for or read: together with the app's own
 * values, which go to GitHub; with a flag that means nothing here; for a game that has no login.
 */
export async function checkSteamLoginChange(
  deps: Pick<LoginDeps, "paths" | "redactor">,
  plan: DeployPlan,
  change: SteamLoginChange,
): Promise<void> {
  const refuse = (message: string, hint: string) =>
    new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, { hint });
  const names = [...change.set, ...change.unset];
  const others = names.filter((name) => !isGameSteamLoginName(name));
  const both = listText([...GAME_STEAM_LOGIN_NAMES]);
  if (others.length > 0) {
    throw refuse(
      `${both} are the game's Steam login, which stays on this computer and the game's server, and ${listText(others)} ${others.length === 1 ? "isn't" : "aren't"}.`,
      "Set or remove the app's own values with a command of their own.",
    );
  }
  if (change.plain === true) {
    throw refuse(`${both} are secrets, so --plain doesn't go with them.`, "Leave --plain out.");
  }
  if (change.redeploy === true || change.redeployNow === true) {
    const flag = change.redeployNow === true ? "--redeploy-now" : "--redeploy";
    throw refuse(
      `A deploy doesn't change the game's Steam login, so ${flag} doesn't go with ${both}.`,
      `Leave ${flag} out and run \`opscrew provision\` afterwards.`,
    );
  }
  if (gameNeedsSteamLogin(plan)) return;
  const stored = await readSteamLogin(deps);
  if (change.set.length === 0 && change.unset.some((name) => name in stored)) return;
  throw refuse(
    "This plan has no game that needs a Steam login: only some games on native LinuxGSM do.",
    "Choose the game first (`opscrew design`), which says whether it needs one.",
  );
}

/**
 * Stores or removes the login's values on this computer. The server gets a new login with the next
 * approved host plan of `opscrew provision`. With `planOnly` it only says what would change.
 */
export async function changeSteamLogin(
  deps: Pick<LoginDeps, "paths" | "redactor"> & Pick<PhaseDeps, "reporter">,
  change: {
    /** By name; without a value only the names are said (`planOnly`). */
    set: Readonly<Record<string, string | undefined>>;
    unset: readonly string[];
    planOnly?: boolean;
  },
): Promise<void> {
  const next: StoredSteamLogin = { ...(await readSteamLogin(deps)) };
  for (const [name, value] of Object.entries(change.set)) {
    if (!isGameSteamLoginName(name) || value === undefined) continue;
    deps.redactor.addLiteral(value, "steam-login");
    checkValue(name, value);
    next[name] = value;
  }
  for (const name of change.unset) if (isGameSteamLoginName(name)) delete next[name];
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const names = [...Object.keys(change.set), ...change.unset];
  const setting = change.unset.length === 0;
  if (change.planOnly === true) {
    deps.reporter.info(
      `${setting ? "Would set" : "Would remove"} ${listText(names)} for ${environment} on this computer. Nothing was changed.`,
    );
    return;
  }
  await writeSteamLogin(deps, next);
  if (!setting) {
    deps.reporter.success(`Removed ${listText(names)} of ${environment} from this computer.`);
    deps.reporter.info(
      "A login already on the game's server stays there while the game is installed, because LinuxGSM needs it for updates. Change the account's password at Steam to end it.",
    );
    return;
  }
  deps.reporter.success(
    `Stored ${listText(names)} for ${environment} on this computer. It isn't sent to GitHub.`,
  );
  const missing = GAME_STEAM_LOGIN_NAMES.filter((name) => !next[name]);
  deps.reporter.info(
    missing.length > 0
      ? `The game needs both values: run ${setCommands(missing, flags)} too, then \`opscrew provision${flags}\`.`
      : `Run \`opscrew provision${flags}\`, which writes the login to the game's server once you approve its host plan.`,
  );
}

/** The login's rows of `opscrew values list`: whether each value is set here, never the value. */
export async function steamLoginRows(
  deps: Pick<LoginDeps, "paths" | "redactor">,
  plan: DeployPlan,
): Promise<AppValueRow[]> {
  const stored = await readSteamLogin(deps);
  return GAME_STEAM_LOGIN_NAMES.filter(
    (name) => gameNeedsSteamLogin(plan) || stored[name] !== undefined,
  ).map((name) => ({ name, secret: true, source: "user", set: Boolean(stored[name]) }));
}

/** What `opscrew design` says of a game that needs a login; `undefined` for any other. */
export function steamLoginDesignLine(plan: DeployPlan, flags: string): string | undefined {
  if (!gameNeedsSteamLogin(plan)) return undefined;
  return `${linuxGsmOf(plan)?.serverScript} needs a Steam login: Steam gives this game's server files only to a signed-in account, and for some games it must own the game. Before \`opscrew provision${flags}\`, set it with ${setCommands(GAME_STEAM_LOGIN_NAMES, flags)}. Use a Steam account made only for this server: LinuxGSM passes the password to SteamCMD on its command line, where the server's other users can see it while SteamCMD runs.`;
}
