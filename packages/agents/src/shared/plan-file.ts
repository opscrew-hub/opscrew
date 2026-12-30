import {
  type DeployPlan,
  readOptionalArtifact,
  serializeArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { prunedPlan } from "./cost-times";

/** What OpsCrew wrote to each plan file under {@link watchPlanWrites}. */
const watched = new Map<string, Set<string>>();

/** Which texts of a plan file are OpsCrew's own. */
export interface PlanWrites {
  /** True when OpsCrew wrote exactly `text` since the watch began. */
  wrote(text: string): boolean;
  end(): void;
}

/**
 * Tells from here on what OpsCrew writes to the plan `file` from an edit someone else makes
 * meanwhile, for a run that puts the file back afterwards.
 */
export function watchPlanWrites(file: string): PlanWrites {
  const texts = new Set<string>();
  watched.set(file, texts);
  return { wrote: (text) => texts.has(text), end: () => void watched.delete(file) };
}

/** Every write of a plan: known to {@link watchPlanWrites} before the file has it. */
async function write(file: string, plan: DeployPlan): Promise<void> {
  watched.get(file)?.add(serializeArtifact("plan", plan));
  await writeArtifact("plan", file, plan);
}

/**
 * Writes `plan` to `file` as it is, its cost's ended items and one-time fees older than the
 * previous calendar month left out (`prunedCost`). Every write of a plan goes through here or
 * {@link writePlanIfChanged}.
 */
export async function writePlan(
  deps: Pick<PhaseDeps, "clock">,
  file: string,
  plan: DeployPlan,
): Promise<void> {
  await write(file, prunedPlan(plan, deps.clock.now()));
}

/**
 * Writes `plan` to `opscrew/plan.yaml` with `updatedAt` now, pruned as {@link writePlan} prunes,
 * unless it equals the plan there apart from `updatedAt`: then the file stays as it is, so a run
 * with nothing to change commits nothing. Every phase that records something in the plan writes it here.
 * `deployment.generatedBy` stays the one on disk, which only {@link recordGeneratedBy} writes, often
 * while a phase holds an older copy of the plan.
 */
export async function writePlanIfChanged(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  plan: DeployPlan,
): Promise<void> {
  const file = deps.paths.files.plan;
  const onDisk = await readOptionalArtifact("plan", file);
  const generatedBy = onDisk?.deployment.generatedBy ?? plan.deployment.generatedBy;
  const pruned = prunedPlan(
    generatedBy === undefined ? plan : { ...plan, deployment: { ...plan.deployment, generatedBy } },
    deps.clock.now(),
  );
  if (
    onDisk !== undefined &&
    serializeArtifact("plan", { ...pruned, updatedAt: onDisk.updatedAt }) ===
      serializeArtifact("plan", onDisk)
  ) {
    return;
  }
  await write(file, { ...pruned, updatedAt: deps.clock.now().toISOString() });
}

/**
 * Records in the environment's plan, when there is one, that OpsCrew `deps.version` wrote its
 * generated files (`deployment.generatedBy`). Information only: no comparison reads it, so the
 * same files rendered by another version are no change.
 */
export async function recordGeneratedBy(
  deps: Pick<PhaseDeps, "paths" | "clock" | "version">,
): Promise<void> {
  const file = deps.paths.files.plan;
  const plan = await readOptionalArtifact("plan", file);
  if (plan === undefined || plan.deployment.generatedBy === deps.version) return;
  await write(file, {
    ...plan,
    updatedAt: deps.clock.now().toISOString(),
    deployment: { ...plan.deployment, generatedBy: deps.version },
  });
}
