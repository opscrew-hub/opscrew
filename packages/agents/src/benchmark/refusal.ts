/**
 * What doesn't run at the same time as a benchmark (feature 106, FR-10608): a deploy, a restore, a
 * rotation, a move or another benchmark. A script or the hosted dashboard reads `running` to say
 * what is at work and when to try again.
 */
import { type RunningBenchmark, runningBenchmark } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { NOTHING_CHANGED } from "../promote/shared";

/** What is at work on a server, for scripts: {@link ServerBusyError}. */
export interface RunningThere {
  /** `hold`: a restore, a rotation or a move that isn't finished; `app-command`: OpsCrew can't say which. */
  what: "benchmark" | "hold" | "app-command" | "move";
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

const runningOf = ({ run, ends }: RunningBenchmark): RunningThere => ({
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
    `A benchmark is at work on the server, so OpsCrew does not ${what} now.${endText(running.ends, now)} ${NOTHING_CHANGED}`,
    runningOf(running),
    `Wait until it ends, or stop it with \`opscrew benchmark --stop${flags}\`, then try again.`,
  );
}

/**
 * Refuses `what` while a benchmark is at work on one of `servers`. A server that doesn't answer
 * says nothing here: the command itself reports that, and takes the app's start lock, which the
 * benchmark holds.
 * @throws ServerBusyError while one is at work.
 */
export async function refuseDuringBenchmark(
  servers: readonly RemoteExec[],
  what: string,
  options: { now: Date; flags?: string },
): Promise<void> {
  for (const remote of servers) {
    const running = await runningBenchmark(remote);
    if (running !== undefined) throw besideBenchmark(running, what, options.now, options.flags);
  }
}
