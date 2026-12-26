/**
 * `opscrew game steam-guard` (#636): logs the game's user in to Steam once, with the Steam Guard
 * code its owner types, through a host plan of its own that is approved by its hash. SteamCMD
 * remembers the login in the game's home, so installs and updates then need no code. The code goes
 * to the server on standard input and OpsCrew keeps it nowhere.
 */
import {
  applyHostPlan,
  type HostPrivilege,
  planSteamGuardLogin,
  probePrivilege,
  steamValueIssue,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  gameNeedsSteamLogin,
  isCloudTarget,
  linuxGsmOf,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { sharesOf } from "../provision/own";
import type { ProvisionServices } from "../provision/types";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { loginShell } from "../shared/servers";
import { keepSteamLogin, requireSteamLogin } from "./login";

export interface SteamGuardOptions {
  /** Asks for the code in the user's own terminal, without showing it. Absent in a script. */
  askCode?: (() => Promise<string>) | undefined;
  planOnly?: boolean | undefined;
  /** Tests: the server's shell, how the login becomes root there, and the host adapter. */
  services?: Pick<ProvisionServices, "remote"> | undefined;
  privilege?: HostPrivilege | "sudo-password" | "none" | undefined;
  apply?: HostAdapterApi["apply"] | undefined;
}

export interface SteamGuardResult extends HostPlanOutcome {
  /** The command that made this plan, with the environment's flags. */
  command: string;
  next: readonly string[];
}

const COMMAND = "opscrew game steam-guard";

/**
 * Logs the game's user in to Steam once.
 * @throws OpsCrewError `INVALID_INPUT` for a game without a Steam login, `CREDENTIALS_MISSING` while
 * the login is not set, `INTERACTIVE_REQUIRED` in a script, `PHASE_PRECONDITION` without root on
 * the server.
 */
export async function runSteamGuard(
  deps: PhaseDeps,
  options: SteamGuardOptions = {},
): Promise<SteamGuardResult> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const command = `${COMMAND}${flags}`;
  const again = `opscrew provision${flags}`;
  if (!gameNeedsSteamLogin(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This plan has no game that needs a Steam login, so there is no Steam Guard code to give. Nothing was changed.",
      { hint: "Only some games on native LinuxGSM need one; `opscrew design` says so." },
    );
  }
  const login = await requireSteamLogin(deps, plan);
  const { askCode, planOnly } = options;
  if (planOnly !== true && askCode === undefined) {
    throw new OpsCrewError(
      "INTERACTIVE_REQUIRED",
      "A Steam Guard code works once and only for a short time, so OpsCrew asks for it in your own terminal. Nothing was changed.",
      { hint: `Run \`${command}\` in a terminal.` },
    );
  }
  if (plan.target.provider !== "own" && !isCloudTarget(plan.target)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This plan's game doesn't run on a server OpsCrew reaches over SSH. Nothing was changed.",
    );
  }
  const { remote, login: server } = await loginShell(
    deps,
    plan,
    APP_SERVER,
    options.services?.remote === undefined ? {} : { remote: options.services.remote },
  );
  const shared = sharesOf(plan) !== undefined;
  const privilege =
    options.privilege ?? (server.own && !shared ? await probePrivilege(remote) : "docker");
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Logging the game's user in to Steam needs root or passwordless sudo on your server. Nothing was changed.",
      {
        hint: `Connect as root or give the login passwordless sudo, then run \`${command}\` again.`,
      },
    );
  }
  const rootImage = shared
    ? SECOND_APP_ROOT_IMAGE
    : privilege === "docker"
      ? IMAGES.caddy.ref
      : undefined;
  const apply = options.apply ?? applyHostPlan;
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: planSteamGuardLogin(plan.app.name),
    remote,
    apply: (r, p, opts) => apply(r, p, rootImage === undefined ? opts : { ...opts, rootImage }),
    // The step changes nothing about SSH or the firewall: no login check.
    verifyLogin: async () => true,
    title: `Log the user of ${linuxGsmOf(plan)?.serverScript} in to Steam once`,
    intro: [
      "Steam is asked for one login from the server, with the login you set and a Steam Guard code you type after you approve this plan. The code is used once and kept nowhere.",
    ],
    server: "the server",
    planOf: "the game's Steam login",
    upToDate: "Nothing on the server changes.",
    command,
    phase: "provision",
    ...(planOnly === true ? { planOnly: true } : {}),
    secrets: async () => {
      // Asked for only now: a code runs out while a plan is being read.
      const code = (await askCode?.())?.trim() ?? "";
      if (code !== "") deps.redactor.addLiteral(code, "steam-guard-code");
      const issue = steamValueIssue("code", code);
      if (issue !== undefined || login === undefined) {
        throw new OpsCrewError("INVALID_INPUT", `${issue} Nothing was changed.`, {
          hint: `Run \`${command}\` again and type the code as Steam shows it.`,
        });
      }
      await keepSteamLogin(deps, login);
      return { steamUser: login.user, steamPassword: login.password, steamGuardCode: code };
    },
    applying: "Logging the game's user in to Steam",
  });
  if (!outcome.applied) return { ...outcome, command, next: [] };
  deps.reporter.success("Steam accepted the login, and SteamCMD on the server remembers it.");
  return {
    ...outcome,
    command,
    next: [`Run \`${again}\` again: it goes on with the game's installation.`],
  };
}
