import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readTextIfExists, writeFileAtomic } from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

/**
 * The last run's infrastructure files, while a run has written its own and its infrastructure plan
 * isn't looked at yet: `putBack` returns them when that run stops there, and is absent otherwise.
 */
export interface LastRootFiles {
  putBack?: () => Promise<void>;
}

/** Where provision renders the infrastructure's values for `plan`, from the repository's root. */
export const tfvarsFile = (plan: Pick<DeployPlan, "infra">): string =>
  `${plan.infra.dir}/terraform.tfvars.json`;

/**
 * Reads the infrastructure root's files (and its modules') as they are before a run writes
 * `files`, and returns what puts them back: they tell the next run what the servers run on, which
 * a run that stopped before its plan was looked at would otherwise replace by what it only wanted.
 * They go back together, since `main.tf` and `variables.tf` of one run don't fit the values of
 * another (an extra server's have no default), which would stop `drift` and `destroy` too. The
 * roots of the buckets (`others`) have plans of their own and stay. `undefined` when no run left
 * any values: nothing to lose.
 */
export async function lastRootFiles(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: Pick<DeployPlan, "infra">,
  files: readonly RenderedFile[],
  others: readonly RenderedFile[],
): Promise<(() => Promise<void>) | undefined> {
  const { root } = deps.paths;
  if ((await readTextIfExists(join(root, tfvarsFile(plan)))) === undefined) return undefined;
  const elsewhere = new Set(others.map((file) => file.path));
  const last = new Map<string, string | undefined>();
  for (const { kind, path } of files) {
    if (kind !== "infra" || elsewhere.has(path)) continue;
    last.set(path, await readTextIfExists(join(root, path)));
  }
  return async () => {
    let changed = false;
    try {
      for (const [path, text] of last) {
        const file = join(root, path);
        if ((await readTextIfExists(file)) === text) continue;
        changed = true;
        if (text === undefined) await rm(file, { force: true });
        else await writeFileAtomic(file, text);
      }
    } catch {
      // Never in the place of what stopped the run.
      deps.reporter.warn(
        `OpsCrew could not put the files in ${plan.infra.dir} back as they were before this run. Put them back from git before you run it again.`,
      );
      return;
    }
    if (changed) {
      deps.reporter.info(
        `This run stopped before its infrastructure plan could be approved, so OpsCrew put the files in ${plan.infra.dir} back as they were before it.`,
      );
    }
  };
}
