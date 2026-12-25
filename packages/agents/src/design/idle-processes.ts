import { listText } from "@opscrew/core";
import type { DeclaredApp, ProjectFacts } from "@opscrew/plan-schema";
import { cronName, workerName } from "./components";

/** What each managed cloud leaves out: AWS runs the app's workers, the other two only its web process. */
const CLOUDS = {
  aws: { runs: "On AWS, OpsCrew runs no scheduled jobs", workers: true },
  azure: { runs: "On Azure, OpsCrew runs only the web process of an app", workers: false },
  gcp: { runs: "On Google Cloud, OpsCrew runs only the web process of an app", workers: false },
} as const;

/** The names found and those of the declared file, without the ones it turns off. */
function named(
  found: readonly string[],
  own: readonly { readonly name: string; readonly enabled?: boolean | undefined }[] = [],
): string[] {
  const names = new Set(found);
  for (const { name, enabled } of own) {
    if (enabled === false) names.delete(name);
    else names.add(name);
  }
  return [...names];
}

/**
 * The warning that names the app's workers and cron jobs, found or declared, that nothing runs on
 * `cloud`; `undefined` when there are none. On AWS only the cron jobs: its workers run on ECS and on
 * EC2 with Compose, and design refuses them on the computes that run only the web process.
 */
export function idleProcesses(
  cloud: keyof typeof CLOUDS,
  { workers, cronJobs }: ProjectFacts,
  declared: DeclaredApp | undefined,
): string | undefined {
  const { runs, workers: runsWorkers } = CLOUDS[cloud];
  const idleWorkers = runsWorkers
    ? []
    : named(
        (workers ?? []).map(({ name }) => workerName(name)),
        declared?.processes?.workers,
      );
  const idleCron = named(
    (cronJobs ?? []).map((job) => (job.source === "cron.php" ? "cron" : cronName(job.route))),
    declared?.processes?.cron,
  );
  const idle = (
    [
      ["worker", idleWorkers],
      ["cron job", idleCron],
    ] as const
  ).flatMap(([kind, names]) =>
    names.length === 0 ? [] : [`the ${kind}${names.length === 1 ? "" : "s"} ${listText(names)}`],
  );
  if (idle.length === 0) return undefined;
  return `${runs}: ${idle.join(" and ")} won't run there. Run them somewhere else, or choose a server, where OpsCrew runs them too.`;
}
