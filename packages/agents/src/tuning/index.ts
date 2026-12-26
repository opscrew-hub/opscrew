/**
 * Server tuning (feature 106, FR-10613, FR-10614): the kernel settings of `plan.tuning` on every
 * server of an app. On a server the user owns they are part of its host plan (`provision/own.ts`);
 * a server OpsCrew created has no other host plan, so there they get one of their own.
 */
import {
  applyHostPlan,
  type DesiredTuning,
  dropRootImage,
  type HostFacts,
  type HostPrivilege,
  inspectTuning,
  lookForTuning,
  otherActiveApps,
  planTuning,
  probePrivilege,
  rootImageMissing,
  TUNING_DIR,
  TUNING_LOOK_SECONDS,
  TUNING_SYSCTL_FILE,
  TUNING_UNIT,
  type TuningFacts,
  type TuningLook,
  tuningDifferences,
  tuningNewer,
  tuningNotes,
} from "@opscrew/connector-ssh-host";
import type { CheckResult, PhaseName, RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  hostTuning,
  isCloudProvider,
  type TuningEntry,
  tunedServers,
  tuningPlace,
  tuningThatFits,
  tuningValue,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { HostDifference } from "../drift/host";
import { follows } from "../provision/plan-steps";
import type { LaterPlan, ProvisionServices } from "../provision/types";
import {
  approveAndApplyHostPlan,
  checkResult,
  type HostPlanOutcome,
  readServerAddresses,
} from "../shared";
import { appServers, hasExtraServers, targetOf } from "../shared/servers";
import { serverShell } from "../status/servers";

/** What drift titles a difference in the server's tuning. */
export const TUNING_TITLE = "The server's tuning (tuning in opscrew/plan.yaml)";

/** True when `a` and `b` are the same setting of the same server or container. */
export function sameTuningPlace(
  a: Pick<TuningEntry, "setting" | "server" | "service">,
  b: Pick<TuningEntry, "setting" | "server" | "service">,
): boolean {
  return (
    a.setting === b.setting &&
    a.service === b.service &&
    (a.server ?? APP_SERVER) === (b.server ?? APP_SERVER)
  );
}

/** What `plan` asks of the whole server `server`; none when it asks for nothing there. */
export function desiredTuning(
  plan: Pick<DeployPlan, "tuning">,
  server: string = APP_SERVER,
): DesiredTuning | undefined {
  const settings = hostTuning(plan, server);
  return Object.keys(settings).length === 0 ? undefined : (settings as DesiredTuning);
}

/** The app's servers with settings now or at the last provision, which may still have them. */
function serversWithTuning(plan: DeployPlan): string[] {
  const names = new Set([...tunedServers(plan), ...(plan.deployment.tuned ?? [])]);
  return appServers(plan).filter((name) => names.has(name));
}

/** `plan` with the servers that have settings recorded (`deployment.tuned`). */
export function withTuned(
  plan: DeployPlan,
  servers: readonly string[] = tunedServers(plan),
): DeployPlan {
  const { tuned: before = [], ...deployment } = plan.deployment;
  if (before.join(" ") === servers.join(" ")) return plan;
  return {
    ...plan,
    deployment: { ...deployment, ...(servers.length === 0 ? {} : { tuned: [...servers] }) },
  };
}

/**
 * `plan.tuning` for a move of the app's server to `target`: what the old server needed was seen
 * there, so its own settings don't move; a container's go with it, where OpsCrew can set them.
 */
export function tuningAfterMove(
  plan: DeployPlan,
  target: DeployPlan["target"],
): ReturnType<typeof tuningThatFits> {
  const servers = (plan.tuning ?? []).filter(
    (entry) => entry.service === undefined && (entry.server ?? APP_SERVER) === APP_SERVER,
  );
  const rest = (plan.tuning ?? []).filter((entry) => !servers.includes(entry));
  const { kept, dropped } = tuningThatFits({ ...plan, target }, rest);
  return { ...(kept === undefined ? {} : { kept }), dropped: [...servers, ...dropped] };
}

/**
 * The way on for a server that keeps tuning only a newer OpsCrew knows, once no command of this
 * project reaches it any more: after a move, or for an app on another app's server. The values and
 * the files that set them are shared there, so the app's own wishes go first and by themselves.
 */
export function tuningByHand(app: string): string {
  return `Delete ${TUNING_DIR}/apps/${app} on that server. When another OpsCrew app runs there, an updated OpsCrew then puts back what no app there asks for, the next time it provisions one. When none does, put the values back by hand: the ones from before OpsCrew are in ${TUNING_DIR}/state, and a restart sets OpsCrew's again as long as ${TUNING_SYSCTL_FILE} and ${TUNING_UNIT} are there.`;
}

/**
 * What stops the app's removal from an extra server of the user's: tuning that only a newer OpsCrew
 * knows, when the app has some there or its removal would undo OpsCrew's whole setup. Afterwards no
 * command would finish it. Undefined when nothing does.
 */
export function tuningStopsRemoval(
  facts: Pick<HostFacts, "apps" | "tuning">,
  app: string,
): ReturnType<typeof tuningNewer> {
  const asks = facts.tuning?.apps.some((entry) => entry.app === app) === true;
  return asks || otherActiveApps(facts.apps, app).length === 0
    ? tuningNewer(facts.tuning)
    : undefined;
}

const serverWords = (plan: DeployPlan, name: string): string =>
  hasExtraServers(plan) ? `server ${name}` : "the server";

/**
 * What `status` says of the plan's tuning, and of settings on a tuned server that only a newer
 * version knows (`services` `null`: no server answers, so none is read). `drift` compares the rest,
 * and says why a server can't be read.
 */
export async function tuningStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote"> | null,
): Promise<string[]> {
  const settings = (plan.tuning ?? []).map(
    (entry) => `${tuningPlace(entry)}: ${tuningValue(entry)}`,
  );
  const lines =
    settings.length === 0
      ? []
      : [`Tuning: ${settings.join("; ")}. \`opscrew drift\` compares it with the server.`];
  for (const name of services === null ? [] : serversWithTuning(plan)) {
    try {
      const newer = tuningNewer(await tuningFactsOf(deps, plan, name, services ?? {}));
      if (newer !== undefined) {
        const where = hasExtraServers(plan) ? `Server ${name}: ` : "";
        lines.push(`${where}${newer.message} ${newer.hint}`);
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
    }
  }
  return lines;
}

/**
 * Runs `read` with a shell on server `name`. An image that `read` brought there, for a login that
 * becomes root through Docker, is removed again.
 */
async function onServer<T>(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: Pick<ProvisionServices, "remote">,
  read: (remote: RemoteExec) => Promise<T>,
): Promise<T> {
  const image = IMAGES.caddy.ref;
  const { remote } = await serverShell(deps, plan, name, services);
  const brought = await rootImageMissing(remote, image);
  try {
    return await read(remote);
  } finally {
    if (brought) await dropRootImage(remote, image);
  }
}

/** The settings of the app's server `name`, read as {@link readTuning} does, leaving nothing there. */
const tuningFactsOf = (
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: Pick<ProvisionServices, "remote">,
): Promise<TuningFacts> =>
  onServer(
    deps,
    plan,
    name,
    services,
    async (remote) => (await readTuning(deps, plan, name, remote)).facts,
  );

/** Reads the settings of the app's server `name`, changing nothing; audited. */
async function readTuning(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  remote: RemoteExec,
): Promise<{ privilege: HostPrivilege; facts: TuningFacts }> {
  const privilege = await probePrivilege(remote);
  if (privilege === "none" || privilege === "sudo-password") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew's login on ${serverWords(plan, name)} can't become root, so it can't read the server's kernel settings.`,
      { hint: "Run `opscrew drift` to see what changed about the login, then try again." },
    );
  }
  const facts = await inspectTuning(remote, privilege, IMAGES.caddy.ref);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the server's kernel settings (read-only)",
    target: `server ${name}`,
    decision: "allow",
  });
  return { privilege, facts };
}

/** True when OpsCrew can set kernel settings on `plan`'s servers (`tuning` is refused elsewhere). */
export function tunable(plan: DeployPlan): boolean {
  return tuningThatFits(plan, [{ setting: "vm.swappiness", value: 10 }]).kept !== undefined;
}

/**
 * The settings of server `name`, and what its kernel's counters do meanwhile, for `advise`
 * (FR-10612). It changes nothing there.
 */
export async function readTuningNeeds(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: Pick<ProvisionServices, "remote">,
): Promise<{ facts: TuningFacts; look: TuningLook }> {
  return onServer(deps, plan, name, services, async (remote) => {
    deps.reporter.step(
      `Watching the kernel's counters of ${serverWords(plan, name)} for ${TUNING_LOOK_SECONDS} seconds (read-only)`,
    );
    const { facts, privilege } = await readTuning(deps, plan, name, remote);
    return { facts, look: await lookForTuning(remote, privilege, IMAGES.caddy.ref) };
  });
}

/**
 * Tunes the servers OpsCrew created, each by a host plan of its own approved by its hash, and takes
 * back what the plan no longer asks for. Nothing without `tuning`, now or at the last provision.
 */
export async function tuneCreatedServers(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own" | "serverHost">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    /** With `planOnly`: why a plan can't be shown yet. */
    later?: LaterPlan[];
  },
): Promise<HostPlanOutcome[]> {
  const { plan, services } = input;
  const names = serversWithTuning(plan).filter((name) =>
    isCloudProvider(targetOf(plan, name)?.provider),
  );
  const outcomes: HostPlanOutcome[] = [];
  const addresses = names.length === 0 ? undefined : await readServerAddresses(deps.paths);
  for (const name of names) {
    const where = serverWords(plan, name);
    const exists =
      name === APP_SERVER
        ? addresses?.deployment !== undefined
        : addresses?.servers?.[name] !== undefined;
    if (input.planOnly === true && !exists) {
      if (desiredTuning(plan, name) !== undefined) {
        follows(deps, input.later, {
          plan: `the host plan that tunes ${where}`,
          why: `The host plan that tunes ${where} follows once it exists: the run that creates it shows the plan and asks for its approval separately.`,
        });
      }
      continue;
    }
    const apply = services.serverHost?.apply ?? services.own?.host?.apply ?? applyHostPlan;
    const outcome = await onServer(deps, plan, name, services, async (remote) => {
      const { facts } = await readTuning(deps, plan, name, remote);
      const hostPlan = planTuning(facts, plan.app.name, desiredTuning(plan, name));
      if (hostPlan === undefined) return undefined;
      return approveAndApplyHostPlan(deps, {
        plan: hostPlan,
        remote,
        apply: (shell, approved, options) =>
          apply(shell, approved, { ...options, rootImage: IMAGES.caddy.ref }),
        verifyLogin: async () => true,
        title: `Tune ${where} for "${plan.app.name}"`,
        server: where,
        planOf: `${where}'s tuning`,
        upToDate: `The tuning of ${where} is as the plan says.`,
        command: input.command,
        phase: input.phase,
        ...(input.planOnly === true ? { planOnly: true } : {}),
        secrets: async () => ({}),
        applying: `Tuning ${where}`,
      });
    });
    if (outcome !== undefined) outcomes.push(outcome);
  }
  return outcomes;
}

/**
 * What differs from `plan.tuning` on the app's servers, except `app` on a server the user owns,
 * whose whole setup drift already compares. Read-only; a server that can't be read is a note.
 */
export async function tuningDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote"> | undefined,
  notes: string[],
): Promise<HostDifference[]> {
  const found: HostDifference[] = [];
  for (const name of serversWithTuning(plan)) {
    if (name === APP_SERVER && plan.target.provider === "own") continue;
    try {
      const facts = await tuningFactsOf(deps, plan, name, services ?? {});
      const title = hasExtraServers(plan) ? `Server ${name}: ${TUNING_TITLE}` : TUNING_TITLE;
      for (const item of tuningDifferences(facts, plan.app.name, desiredTuning(plan, name))) {
        found.push({
          area: "sysctl",
          title,
          detail: item.detail,
          restoredByProvision: item.restored,
        });
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      notes.push(
        `OpsCrew could not check the tuning of ${serverWords(plan, name)}. ${errorText(error)}`,
      );
    }
  }
  return found;
}

/** `verify`'s check of each tuned server: the settings are in effect now and after a restart. */
export async function tuningChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<ProvisionServices, "remote"> & { flag: string },
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const { flag, ...services } = options;
  for (const name of serversWithTuning(plan)) {
    const check = (status: CheckResult["status"], detail: string, remediation?: string) =>
      checks.push(
        checkResult(
          name === APP_SERVER ? "server-tuning" : `server-tuning-${name}`,
          hasExtraServers(plan) ? `Tuning of server ${name}` : "The server's tuning",
          "low",
          status,
          detail,
          remediation === undefined ? {} : { remediation },
        ),
      );
    try {
      const facts = await tuningFactsOf(deps, plan, name, services);
      const desired = desiredTuning(plan, name);
      const differences = tuningDifferences(facts, plan.app.name, desired);
      if (differences.length === 0) {
        const notes = tuningNotes(facts, plan.app.name, desired);
        check(
          "pass",
          ["The kernel settings are as the plan says, and stay after a restart.", ...notes].join(
            " ",
          ),
        );
        continue;
      }
      const fixes = new Set(differences.flatMap((item) => item.fix ?? []));
      check(
        "warn",
        differences.map((item) => item.detail).join(" "),
        differences.some((item) => item.restored)
          ? `Run \`opscrew provision${flag}\` to put it back, or change \`tuning\` in opscrew/plan.yaml.`
          : fixes.size > 0
            ? [...fixes].join(" ")
            : "Change `tuning` in opscrew/plan.yaml to the value you want, or leave it: OpsCrew doesn't change a value of yours.",
      );
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      check("warn", `OpsCrew could not read the settings. ${errorText(error)}`);
    }
  }
  return checks;
}
