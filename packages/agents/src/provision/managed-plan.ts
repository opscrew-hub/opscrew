/**
 * The infrastructure plans of the managed clouds (AWS, Azure, Google Cloud), saved like a server
 * target's (issue #86): each plan goes to `.opscrew/plans` with its sidecar, so the hash a
 * `--plan-only` run prints names it, and a later run given that hash with `--approve` applies that
 * very plan instead of planning again (a fresh plan may differ, and its hash would not be approved).
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { IacEngine, PlanSummary, PolicyResult } from "@opscrew/contracts";
import type { PhaseDeps } from "../context";
import { type StateVersion, stateVersion } from "../shared/managed-place";
import {
  findSavedPlan,
  requireSavedPlanEngine,
  requireSavedPlanFile,
  savedPlanOf,
  writePlanSidecar,
} from "./plan-apply";
import type { SavedPlan } from "./types";

/** The managed clouds whose plans are saved, by the prefix their plan files carry. */
export type ManagedPlanCloud = "aws" | "azure" | "gcp";

/**
 * The ending of each managed cloud's saved plan files, so a hash never names another root's plan:
 * neither another cloud's nor, on a server or serverless target, a managed cloud's.
 */
export const MANAGED_PLAN_SUFFIXES: Readonly<Record<ManagedPlanCloud, string>> = {
  aws: ".aws.tfplan",
  azure: ".azure.tfplan",
  gcp: ".gcp.tfplan",
};

export interface ManagedPlanOptions {
  readonly cloud: ManagedPlanCloud;
  readonly engine: IacEngine;
  /** The root module's folder. */
  readonly dir: string;
  /** Every hash given with `--approve`. */
  readonly approveHashes?: readonly string[];
}

/** The plan to approve and apply, and the saved plan it came from when a hash named one. */
export interface ManagedPlan {
  readonly summary: PlanSummary;
  /** Set when an `--approve` hash named this cloud's saved plan, applied instead of a new one. */
  readonly saved?: SavedPlan;
  /** The state it was made from; absent when that couldn't be read. */
  readonly state?: StateVersion;
}

/**
 * The cloud's saved plan an `--approve` hash names (not yet applied, its file unchanged and made
 * by this engine), or else a new plan written to `.opscrew/plans`. A hash that names a plan already
 * applied, or no saved plan of this cloud, plans again, as a server target does.
 */
export async function managedPlan(
  deps: PhaseDeps,
  options: ManagedPlanOptions,
): Promise<ManagedPlan> {
  const command = "opscrew provision";
  const suffix = MANAGED_PLAN_SUFFIXES[options.cloud];
  for (const hash of options.approveHashes ?? []) {
    const saved = await findSavedPlan(deps.paths.files.plansDir, hash, {
      hint: `Run \`${command} --plan-only\` again, review the plan and approve the new hash.`,
    });
    if (saved === undefined || !saved.planFile.endsWith(suffix) || saved.appliedAt !== undefined) {
      continue;
    }
    await requireSavedPlanFile(saved, command);
    requireSavedPlanEngine(saved, options.engine);
    deps.reporter.step(`Using the saved plan approved by its hash (${hash.slice(0, 12)})`);
    // `findSavedPlan` refuses a sidecar without its plan JSON, so it is always there.
    return {
      summary: { ...saved, planJson: saved.planJson ?? {} },
      saved,
      ...(saved.state === undefined ? {} : { state: saved.state }),
    };
  }
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  const stamp = deps.clock.now().toISOString().replace(/[:.]/g, "-");
  const planFile = join(deps.paths.files.plansDir, `${stamp}${suffix}`);
  // Before the plan: a state that changes meanwhile is then another one.
  const state = await stateVersion(options.dir);
  const summary = await options.engine.plan(options.dir, planFile, { env: deps.env });
  return { summary, ...(state === undefined ? {} : { state }) };
}

const sidecarOf = ({ summary, state }: ManagedPlan, policy: PolicyResult[]): SavedPlan => ({
  ...savedPlanOf(summary, policy),
  ...(state === undefined ? {} : { state }),
});

/**
 * Saves a new plan's sidecar, so a later `--approve` with its hash applies it. A plan that came
 * from a saved one keeps its sidecar as it is.
 */
export async function saveManagedPlan(
  deps: Pick<PhaseDeps, "redactor">,
  plan: ManagedPlan,
  policy: PolicyResult[],
): Promise<void> {
  if (plan.saved === undefined) {
    await writePlanSidecar(deps.redactor, sidecarOf(plan, policy));
  }
}

/** Marks the plan's sidecar applied, so naming its hash again plans afresh. */
export async function markManagedPlanApplied(
  deps: Pick<PhaseDeps, "redactor" | "clock">,
  plan: ManagedPlan,
  policy: PolicyResult[],
): Promise<void> {
  const saved = plan.saved ?? sidecarOf(plan, policy);
  await writePlanSidecar(deps.redactor, { ...saved, appliedAt: deps.clock.now().toISOString() });
}
