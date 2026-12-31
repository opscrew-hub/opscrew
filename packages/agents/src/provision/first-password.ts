/**
 * What OpsCrew tells the owner about a bare-metal LinuxGSM game whose first password would be the
 * public one of LinuxGSM's `_default.cfg` (plan-schema's `LINUXGSM_FIRST_PASSWORDS`): the note with
 * provision's approval, and `verify`'s check. The server makes the new password itself; OpsCrew
 * never reads it, so every text only says where it is.
 */
import {
  type HostPlan,
  type LinuxGsmFacts,
  linuxGsmConfigDir,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import type { CheckResult } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, linuxGsmFirstPassword, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { inspectGameHost } from "../drift/linuxgsm";
import { hasGameMigration } from "../game-migrate";
import { checkResult } from "../shared";
import type { ProvisionServices } from "./types";

/**
 * What the password opens in each game, which rights somebody could have given out with it, and the
 * start parameter LinuxGSM passes it in.
 */
export const FIRST_PASSWORD_GAMES: Readonly<
  Record<string, { opens: string; leftovers: string; parameter: string }>
> = {
  fctrserver: {
    opens: "the RCON console",
    leftovers: "the admins in the game's server-adminlist.json, and its ban list",
    parameter: "--rcon-password",
  },
  inssserver: {
    opens: "the RCON console",
    leftovers: "the admins in the game's Admins.txt, and its ban list",
    parameter: "-RconPassword=",
  },
  ns2cserver: {
    opens: "the web page that controls the game",
    leftovers: "the admins in the game's ServerAdmin.json, and its ban list",
    parameter: "-webpassword",
  },
  ns2server: {
    opens: "the web page that controls the game",
    leftovers: "the admins in the game's ServerAdmin.json, and its ban list",
    parameter: "-webpassword",
  },
  pzserver: {
    opens: "the account admin, with every right, on the port players use",
    leftovers: "the game's list of admins, for accounts you didn't give rights to",
    parameter: "-adminpassword",
  },
  rustserver: {
    opens: "the RCON console",
    leftovers:
      "the owners and moderators in the game's server/rustserver/cfg/users.cfg, and its ban list",
    parameter: "+rcon.password",
  },
  wurmserver: {
    opens: "the game's admin commands",
    leftovers: "the players with game master (GM) power",
    parameter: "adminpwd=",
  },
};

/** Where the owner reads the password: the file, and a command for the login they have there. */
function whereToRead(plan: DeployPlan, serverScript: string): string {
  const folder = linuxGsmConfigDir(plan.app.name, serverScript);
  const file = `secrets-${serverScript}.cfg`;
  // On a server OpsCrew created, deploy has no sudo and root no login: it reads through Docker.
  const command =
    plan.target.provider === "own" && plan.target.shares === undefined
      ? `sudo cat ${folder}/${file}`
      : `docker run --rm -v ${folder}:/config:ro ${IMAGES.caddy.ref} cat /config/${file}`;
  return `It is in ${folder}/${file}, which only ${linuxGsmUser(plan.app.name)} and root can read. To see it, run \`${command}\` on the server.`;
}

/** The setting, its game's words and its script, or undefined for a game without one. */
function gameOf(plan: DeployPlan) {
  const script = linuxGsmOf(plan)?.serverScript;
  const setting = linuxGsmFirstPassword(script);
  const words = script === undefined ? undefined : FIRST_PASSWORD_GAMES[script];
  return script === undefined || setting === undefined || words === undefined
    ? undefined
    : { script, setting, ...words };
}

/**
 * Shown with the approval of provision, or of a migration from Docker (`migrated`), whose world may
 * have run with the public password there; undefined when there is nothing to say.
 */
export function firstPasswordNote(
  plan: DeployPlan,
  current: Partial<Pick<LinuxGsmFacts, "firstPassword" | "gameFilesPresent">>,
  hostPlan: Pick<HostPlan, "steps">,
  migrated = false,
): string | undefined {
  const game = gameOf(plan);
  if (game === undefined) return undefined;
  const { script, setting, opens, leftovers } = game;
  if (hostPlan.steps.some((step) => step.params.firstPassword === "written")) {
    return [
      `Note: LinuxGSM starts this game with a ${setting} that everybody can look up, and it opens ${opens}. If it is still that one, or empty, the server makes a random password before the game starts. OpsCrew never sees or shows it.`,
      whereToRead(plan, script),
      "To use your own, change it in that file and restart the game.",
      "LinuxGSM passes it to the game as a start parameter, so every user of the server can see it in the process list.",
      ...(script === "pzserver"
        ? [
            "The game sets this password for admin again at every start, so a change made inside the game is lost at the next one.",
          ]
        : []),
      ...(migrated || current.gameFilesPresent === true
        ? [
            `This game may have run with the public password, or an empty one, until now, and a new one takes no rights back: check ${leftovers}.`,
          ]
        : []),
    ].join(" ");
  }
  if (current.firstPassword === "placeholder") {
    return `Note: the game's ${setting} is ${PLACEHOLDER}, so others can guess it, and it opens ${opens}. OpsCrew leaves it, because one of your files sets it. ${placeholderFix(plan, script, setting)}`;
  }
  if (current.firstPassword === "unclear") {
    return `Note: OpsCrew couldn't tell whether the game's ${setting} is a password of your own, and changes nothing about it. ${unclearFix(plan, script, setting)}`;
  }
  return undefined;
}

/** What LinuxGSM puts in place of an empty password. It never shows a password of the owner's. */
const PLACEHOLDER = "the words LinuxGSM uses for an empty one";

function placeholderFix(plan: DeployPlan, script: string, setting: string): string {
  return `Set a password of your own as ${setting} in ${linuxGsmConfigDir(plan.app.name, script)}/secrets-${script}.cfg and restart the game.`;
}

function unclearFix(plan: DeployPlan, script: string, setting: string): string {
  return `Check the files in ${linuxGsmConfigDir(plan.app.name, script)}: none may be a link or larger than 1 MiB, and the game's user, ${linuxGsmUser(plan.app.name)}, must be able to read them. Set ${setting} on a line of its own with one =, and in secrets-${script}.cfg not after OpsCrew's RCON settings.`;
}

/** `verify`'s check, from what the server has. */
export function firstPasswordCheck(
  plan: DeployPlan,
  facts: Pick<LinuxGsmFacts, "firstPassword" | "firstPasswordRunning">,
  flag: string,
): CheckResult | undefined {
  const game = gameOf(plan);
  if (game === undefined) return undefined;
  const { script, setting, opens, leftovers } = game;
  const result = (status: CheckResult["status"], detail: string, remediation?: string) =>
    checkResult(
      "game-first-password",
      "The game's first password isn't a public one",
      "high",
      status,
      detail,
      remediation === undefined ? {} : { remediation },
    );
  const rights = `A new password takes no rights back: then check ${leftovers}.`;
  if (facts.firstPassword === "preset" || facts.firstPassword === "empty") {
    return result(
      "warn",
      facts.firstPassword === "preset"
        ? `The game's ${setting} is the one LinuxGSM gives every server, so anyone can look it up. It opens ${opens}.`
        : `The game's ${setting} is empty, and the game may then start with an empty one or with the words LinuxGSM puts in its place. It opens ${opens}.`,
      `Run \`opscrew provision${flag}\`: the server makes a random one and restarts the game. ${rights}`,
    );
  }
  // With any other value, a restart gives the game the same one again.
  if (facts.firstPassword === "set" && facts.firstPasswordRunning === true) {
    return result(
      "warn",
      `The game's ${setting} has changed, but the game still runs with one that others can guess, which opens ${opens}.`,
      `Restart the game. ${rights}`,
    );
  }
  if (facts.firstPassword === "placeholder") {
    return result(
      "warn",
      `The game's ${setting} is ${PLACEHOLDER}, so others can guess it. It opens ${opens}.`,
      `${placeholderFix(plan, script, setting)} ${rights}`,
    );
  }
  if (facts.firstPassword === "set") {
    return result("pass", `The game's ${setting} is neither LinuxGSM's public one nor empty.`);
  }
  return result(
    "warn",
    `OpsCrew couldn't tell whether the game's ${setting} is a password of your own.`,
    facts.firstPassword === "unclear"
      ? unclearFix(plan, script, setting)
      : `Run \`opscrew provision${flag}\`, then \`opscrew verify${flag}\` again.`,
  );
}

/** {@link firstPasswordCheck} with a read-only look at the server; none for every other game. */
export async function firstPasswordChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<ProvisionServices, "remote"> & { flag: string },
): Promise<CheckResult[]> {
  // While a migration runs, which side has the game is the migration's to say.
  if (gameOf(plan) === undefined || hasGameMigration(plan)) return [];
  const { flag, ...services } = options;
  const skipped = (why: string) => [
    checkResult(
      "game-first-password",
      "The game's first password isn't a public one",
      "high",
      "warn",
      `OpsCrew couldn't check the game's first password on the server. ${why}`,
      { remediation: `Check SSH access to the server, then run \`opscrew verify${flag}\` again.` },
    ),
  ];
  try {
    const facts = await inspectGameHost(deps, plan, services);
    if (facts === undefined) return skipped("Its login is not root and has no passwordless sudo.");
    const check = firstPasswordCheck(plan, facts, flag);
    return check === undefined ? [] : [check];
  } catch (error) {
    return skipped(errorText(error));
  }
}
