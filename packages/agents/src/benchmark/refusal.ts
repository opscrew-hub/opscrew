/**
 * What doesn't run at the same time as a benchmark (feature 106, FR-10608): a deploy, a restore, a
 * rotation, a move or another benchmark. A script or the hosted dashboard reads `running` to say
 * what is at work and when to try again.
 */
import { type RunningBenchmark, runningBenchmark } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { NOTHING_CHANGED } from "../promote/shared";
import { appServers, loginShell } from "../shared/servers";
import { noServerToMeasure } from "./look";

export const RUNNING_KINDS = ["benchmark", "hold", "app-command", "move"] as const;

/** What is at work on a server, for scripts: {@link ServerBusyError}. */
export interface RunningThere {
  /** `hold`: a restore, a rotation or a move that isn't finished; `app-command`: OpsCrew can't say which. */
  what: (typeof RUNNING_KINDS)[number];
  /** The app it works on, for all but a benchmark. */
  app?: string;
  /** A benchmark's run id. */
  runId?: string;
  /** When a benchmark was planned to end, as ISO 8601. */
  endsAt?: string;
}

/** Something else is at work, so the command changed nothing. */
export class ServerBusyError extends OpsCrewError {
  constructor(
    message: string,
    readonly running: RunningThere,
    hint: string,
  ) {
    super("PHASE_PRECONDITION", message, { hint });
  }
}

/** A benchmark at work, for {@link ServerBusyError}. */
export const benchmarkRunning = ({ run, ends }: RunningBenchmark): RunningThere => ({
  what: "benchmark",
  runId: run,
  ...(ends === undefined ? {} : { endsAt: new Date(ends * 1000).toISOString() }),
});

/** ` It should end at 14:05 UTC.`, or nothing when the server doesn't say. */
export function endText(ends: number | undefined, now: Date): string {
  if (ends === undefined) return "";
  const at = new Date(ends * 1000);
  return at <= now
    ? " It should end any moment."
    : ` It should end at about ${at.toISOString().slice(11, 16)} UTC.`;
}

/** The refusal of `what` (`take a snapshot`) while the benchmark `running` is at work. */
export function besideBenchmark(
  running: RunningBenchmark,
  what: string,
  now: Date,
  flags = "",
): ServerBusyError {
  return new ServerBusyError(
    `The benchmark ${running.run} is at work on the server, so OpsCrew does not ${what} now.${endText(running.ends, now)} ${NOTHING_CHANGED}`,
    benchmarkRunning(running),
    `Wait until it ends, or stop it with \`opscrew benchmark --stop ${running.run}${flags}\`, then try again.`,
  );
}

/** What a command about the benchmark on `server` adds: ` --server-name …`, ` --app …`, ` --env …`. */
export const benchmarkFlags = async (
  { paths }: PhaseDeps,
  server: string | undefined,
): Promise<string> =>
  `${server === undefined || server === APP_SERVER ? "" : ` --server-name ${server}`}${await commandFlags(paths.root, paths.environment, paths.app)}`;

/**
 * Refuses `what` while a benchmark is at work on one of the servers of an app's plan, before the
 * command changes them. A server that doesn't answer, or that OpsCrew has no login to from here,
 * says nothing: the command itself reports that, and takes the app's start lock, which the
 * benchmark holds.
 * @throws ServerBusyError while a benchmark is at work on one of them.
 */
export async function refuseBesideBenchmark(
  deps: PhaseDeps,
  plan: DeployPlan,
  what: string,
  options: { services?: { remote?: (host: string) => RemoteExec } } = {},
): Promise<void> {
  for (const name of appServers(plan)) {
    if (noServerToMeasure(plan, name) !== undefined) continue;
    const shell = await loginShell(deps, plan, name, options.services ?? {}).catch(() => undefined);
    const running = shell === undefined ? undefined : await runningBenchmark(shell.remote);
    if (running === undefined) continue;
    throw besideBenchmark(running, what, deps.clock.now(), await benchmarkFlags(deps, name));
  }
}
