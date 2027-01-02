/**
 * What the autoscaler does with each copy (feature 100, T10010), for the commands that read the
 * servers: which copies it keeps stopped on purpose, which ones must run, and whether a copy holds
 * another release than `app`. Everything here is read-only.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { isUserFacingError, OpsCrewError } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, webServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { shortDigest } from "../rollback/versions";
import {
  CONTROLLERS_MARK,
  type ControllerActionEntry,
  type ControllerStateSummary,
  controllersCommand,
  openControllerAlert,
  parseControllersOutput,
} from "../status/controllers";
import { serverShell } from "../status/servers";

/** Whether `plan` lets a controller start and stop copies. */
export function planScalesCopies(plan: Pick<DeployPlan, "scaling">): boolean {
  return plan.scaling?.autoscale !== undefined || plan.scaling?.workerAutoscale !== undefined;
}

/** The mark before the time the recipe was installed, after {@link controllersCommand}'s output. */
const INSTALLED_MARK = `${CONTROLLERS_MARK}installed`;

/** The mark before the word that the app is stopped on purpose or held. */
const HELD_MARK = `${CONTROLLERS_MARK}held`;

/** What the autoscaler itself waits for: the markers of a stopped and a closed app, a snapshot's hold and a move's. */
const HELD_TEST = `[ -e .stopped ] || [ -e .maintenance ] || [ -e .snapshots/.held ] || { [ -e .move.waiting ] && [ "$(head -c 64 .move.waiting 2> /dev/null)" != copied ]; }`;

/**
 * {@link controllersCommand}, then when the autoscaler's recipe was written (Unix seconds) and
 * whether the app is stopped on purpose or held.
 */
export function autoscalerCommand(plan: DeployPlan): string {
  return `${controllersCommand(plan)}; echo '${INSTALLED_MARK}'; stat -c %Y .controllers/autoscale.json 2> /dev/null; echo '${HELD_MARK}'; if ${HELD_TEST}; then echo held; fi; true`;
}

/** What {@link readAutoscalerLog} reads. */
export interface AutoscalerLog {
  controller?: ControllerStateSummary;
  /** Its actions, oldest first (the log's last lines), without a worker the plan doesn't scale. */
  entries: ControllerActionEntry[];
  /** When its recipe was installed (ISO 8601). */
  installedAt?: string;
  /** The app is stopped on purpose, or held for a snapshot or a move: its copies wait. */
  held?: true;
}

/**
 * The autoscaler's state, the actions in its log and when its recipe was installed, read over
 * `docker`, a shell on the app's server that reaches Docker (`serverShell`); nothing is copied into
 * the audit log (`status` does that). A refusal of a worker the plan no longer scales is left out,
 * its open alert too: no later line of that worker ends it.
 * @throws OpsCrewError when the server can't be read.
 */
export async function readAutoscalerLog(
  deps: Pick<PhaseDeps, "clock">,
  plan: DeployPlan,
  docker: RemoteExec,
): Promise<AutoscalerLog> {
  const result = await docker.run(autoscalerCommand(plan), { timeoutMs: 30_000 });
  if (result.exitCode !== 0 || !result.stdout.includes(CONTROLLERS_MARK)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read the autoscaler's state on server ${APP_SERVER} (exit code ${result.exitCode}).`,
      { hint: "Check that the server is on and reachable over SSH, then try again." },
    );
  }
  const [output = "", held = ""] = result.stdout.split(HELD_MARK);
  const [state = "", installed = ""] = output.split(INSTALLED_MARK);
  const { controllers, entries } = parseControllersOutput(state, {
    nowMs: deps.clock.now().getTime(),
  });
  const scaled = scaledCopies(plan);
  const own = entries.filter((entry) => {
    const worker = workerOf(entry);
    return entry.controller === "autoscale" && (worker === undefined || scaled.has(worker));
  });
  const read = controllers.find((c) => c.controller === "autoscale");
  const { openAlert: _any, ...summary } = read ?? {};
  const openAlert = openControllerAlert(own, "autoscale");
  const controller =
    read === undefined
      ? undefined
      : ({ ...summary, ...(openAlert === undefined ? {} : { openAlert }) } as typeof read);
  const seconds = /^\s*(\d{1,11})\s*$/.exec(installed)?.[1];
  return {
    ...(controller === undefined ? {} : { controller }),
    entries: own,
    ...(seconds === undefined
      ? {}
      : { installedAt: new Date(Number(seconds) * 1000).toISOString() }),
    ...(held.trim() === "held" ? { held: true } : {}),
  };
}

/** The servers that hold a copy the autoscaler may stop, by process: the web process is `app`. */
export function scaledCopies(plan: Pick<DeployPlan, "scaling">): Map<string, readonly string[]> {
  const copies = new Map<string, readonly string[]>();
  const web = plan.scaling?.autoscale;
  if (web !== undefined) copies.set("app", web.statelessCopies);
  for (const worker of plan.scaling?.workerAutoscale?.workers ?? []) {
    // With `minCopies: 0` the copy on the app's server stops as well.
    copies.set(worker.worker, [...(worker.minCopies === 0 ? [APP_SERVER] : []), ...worker.copies]);
  }
  return copies;
}

/** The worker a line of the autoscaler's log is about; undefined for the web copies. */
export function workerOf(entry: Pick<ControllerActionEntry, "holder">): string | undefined {
  // The controller's own name holds no `:`; a worker's line adds `:<worker>`.
  return /:([a-z][a-z0-9-]{0,63})$/.exec(entry.holder)?.[1];
}

/**
 * What the autoscaler wants of a copy: `run`, `stopped` (kept so on purpose), `unknown` when it
 * hasn't reported the copy or wasn't read, `gone` for a worker's copy that stopped without its asking,
 * `not-installed` without a recipe on the server (never approved, or removed), when nothing may
 * stop a copy, and `not-scaled` when it doesn't decide about this copy.
 */
export type CopyIntent = "run" | "stopped" | "unknown" | "gone" | "not-installed" | "not-scaled";

/** What `log` (undefined: not read) says about the copy of `process` (`app` or a worker) on `server`. */
export function copyIntent(
  plan: Pick<DeployPlan, "scaling">,
  log: AutoscalerLog | undefined,
  process: string,
  server: string,
): CopyIntent {
  const holders = scaledCopies(plan).get(process);
  if (holders === undefined || !holders.includes(server)) return "not-scaled";
  if (log === undefined) return "unknown";
  const { controller, entries, installedAt } = log;
  if (controller?.installedRecipeHash === undefined && installedAt === undefined) {
    return "not-installed";
  }
  if (process === "app") {
    const policy = plan.scaling?.autoscale;
    const active = controller?.activeCopies;
    if (policy === undefined || active === undefined) return "unknown";
    return intentOf(server, policy.statelessCopies, active, policy.minCopies - 1);
  }
  const policy = plan.scaling?.workerAutoscale?.workers.find((w) => w.worker === process);
  const state = controller?.workers?.find((w) => w.worker === process);
  if (policy === undefined || state === undefined) return "unknown";
  // A copy that got its stop finishes its job, then stays stopped.
  if (state.draining === server) return "stopped";
  if (state.silent === server) return "unknown";
  const intent = intentOf(
    server,
    [APP_SERVER, ...policy.copies],
    state.activeCopies,
    policy.minCopies,
  );
  // Its state lists what runs; the worker's last line, what it left running.
  const last = entries.findLast((entry) => workerOf(entry) === process);
  return intent === "stopped" && last?.copies?.includes(server) ? "gone" : intent;
}

/** The least copies of `process` the recipe keeps running, the one on `app` included. */
export function leastCopies(plan: Pick<DeployPlan, "scaling">, process: string): number {
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  const policy =
    process === "app" ? autoscale : workerAutoscale?.workers.find((w) => w.worker === process);
  return policy?.minCopies ?? 0;
}

/** `run` for a server in `active`, and for the first ones it lacks to reach `least` copies. */
function intentOf(
  server: string,
  order: readonly string[],
  active: readonly string[],
  least: number,
): CopyIntent {
  if (active.includes(server)) return "run";
  const missing = order.filter((name) => !active.includes(name));
  return missing.slice(0, Math.max(0, least - active.length)).includes(server) ? "run" : "stopped";
}

/** The servers beside `app` that run the app's own image: its web copies and its workers' copies. */
export function releaseServers(plan: DeployPlan): string[] {
  return [
    ...new Set([
      ...(plan.app.servers ?? []),
      ...plan.processes.workers.filter((w) => w.enabled).flatMap((w) => w.servers ?? []),
    ]),
  ].filter((server) => server !== APP_SERVER);
}

/** An image pinned by its digest, as a deploy writes it into `.env`. */
const PINNED = /^[A-Za-z0-9._/:@-]+@(sha256:[0-9a-f]{64})$/;

/** The fixed read-only command that prints the image the app's folder on a server starts. */
export function releaseCommand(plan: DeployPlan): string {
  return `sed -n 's/^APP_IMAGE=//p' ${appDir(plan)}/.env 2> /dev/null | head -n 1`;
}

/**
 * The digest of the release a server holds, from the app's `.env` there; `undefined` when it can't
 * be read. A stopped copy starts with this release.
 */
export async function readRelease(
  docker: RemoteExec,
  plan: DeployPlan,
): Promise<string | undefined> {
  try {
    const result = await docker.run(releaseCommand(plan), { timeoutMs: 30_000 });
    if (result.exitCode !== 0) return undefined;
    return PINNED.exec(result.stdout.trim())?.[1];
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/** `status`'s and `verify`'s words for a copy that holds another release than `app`. */
export function otherReleaseText(server: string, copy: string, app: string): string {
  return `Server ${server} has release ${shortDigest(copy)} of the app, and server ${APP_SERVER} has ${shortDigest(app)}`;
}

/** What puts every copy on `app`'s release again. */
export const SAME_RELEASE_STEP =
  "Run the latest run of the deploy workflow again (or push a commit): it puts every copy on the same release.";

/**
 * The release each server with a copy of the app holds, `app` first ({@link readRelease}); a
 * server that can't be read holds `undefined`. Empty for an app on one server.
 */
export async function readReleases(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<Map<string, string | undefined>> {
  const servers = releaseServers(plan);
  const releases = new Map<string, string | undefined>();
  if (servers.length === 0) return releases;
  for (const server of [APP_SERVER, ...servers]) {
    try {
      const { docker } = await serverShell(deps, plan, server, services);
      releases.set(server, await readRelease(docker, plan));
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      releases.set(server, undefined);
    }
  }
  return releases;
}

/** `status`'s lines on {@link readReleases}: none when every copy holds the release `app` has. */
export function releaseLines(releases: ReadonlyMap<string, string | undefined>): string[] {
  const app = releases.get(APP_SERVER);
  const copies = [...releases].filter(([server]) => server !== APP_SERVER);
  if (copies.length === 0) return [];
  if (app === undefined) {
    return [
      `OpsCrew could not read which release server ${APP_SERVER} has, so it can't say whether every copy has the same one.`,
    ];
  }
  const others = copies.flatMap(([server, copy]) =>
    copy !== undefined && copy !== app ? [`${otherReleaseText(server, copy, app)}.`] : [],
  );
  const unread = copies.filter(([, copy]) => copy === undefined).map(([server]) => server);
  return [
    ...others,
    ...(others.length === 0 ? [] : [SAME_RELEASE_STEP]),
    ...(unread.length === 0
      ? []
      : [
          `OpsCrew could not read which release server ${unread.join(", ")} has, so it can't compare it with server ${APP_SERVER}'s.`,
        ]),
  ];
}

/** The copies of the app that the autoscaler keeps stopped on purpose; none when it can't be read. */
export async function scaledInCopies(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
): Promise<string[]> {
  if (!planScalesCopies(plan)) return [];
  try {
    const { docker } = await serverShell(deps, plan, APP_SERVER, services);
    const log = await readAutoscalerLog(deps, plan, docker);
    return webServers(plan).filter((name) => copyIntent(plan, log, "app", name) === "stopped");
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [];
  }
}
