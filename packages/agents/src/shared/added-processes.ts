import { join } from "node:path";
import { listText, readTextIfExists } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * What the next deploy adds to the server of an app that is deployed on a managed cloud (feature
 * 110): the plan's enabled workers and scheduled jobs that its deploy `files` under `root`, as they
 * are before this run writes them, don't name. Undefined when it adds none.
 */
export async function addedProcesses(
  { processes }: Pick<DeployPlan, "processes">,
  root: string,
  files: readonly string[],
): Promise<string | undefined> {
  const texts = await Promise.all(files.map((file) => readTextIfExists(join(root, file))));
  const written = texts.map((text) => text ?? "").join("\n");
  // A worker is a key of a line of its own there, in YAML or JSON; a job has its comment line in
  // the crontab, which a workflow holds as an escaped string.
  const runs = (name: string) => new RegExp(`^\\s*"?${name}"?:`, "m").test(written);
  const starts = (name: string) => new RegExp(`# ${name}(?![\\w-])`).test(written);
  const workers = processes.workers.filter(({ enabled, name }) => enabled && !runs(name));
  const cron = processes.cron.filter(({ enabled, name }) => enabled && !starts(name));
  const added = (
    [
      ["worker", workers],
      ["cron job", cron],
    ] as const
  ).flatMap(([kind, entries]) =>
    entries.length === 0
      ? []
      : [
          `the ${kind}${entries.length === 1 ? "" : "s"} ${listText(entries.map(({ name }) => name))}`,
        ],
  );
  if (added.length === 0) return undefined;
  const one = workers.length + cron.length === 1;
  return `This adds to the app's server, beside its web process: ${added.join(" and ")}. ${one ? "It starts" : "They start"} with the next deploy.`;
}
