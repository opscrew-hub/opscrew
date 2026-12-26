/** What a `--plan-only` run says follows the plans it shows, from the result's data alone. */
import { listText } from "@opscrew/core";
import type { LaterPlan, ProvisionResult } from "./types";

/** A plan that can only be made once the plans of this run are applied. */
export interface FollowingPlan {
  /** What it plans, for example `the host plan for the new server`. */
  plan: string;
  /** False when it asks for an approval only in the case `when` names. */
  certain: boolean;
  when?: string;
}

/** What each sentence of `later` says, in order. */
export function laterTexts(later: readonly LaterPlan[] | undefined): string[] {
  return (later ?? []).map(({ why }) => why);
}

/** Every plan that follows this run's, each once: the result's own and a mail server's. */
export function followingPlans(
  result: Pick<ProvisionResult, "later" | "mailServer">,
): FollowingPlan[] {
  const plans = new Map<string, FollowingPlan>();
  for (const { plan, when } of [...(result.later ?? []), ...(result.mailServer?.later ?? [])]) {
    if (plan === undefined || plans.get(plan)?.certain === true) continue;
    plans.set(plan, when === undefined ? { plan, certain: true } : { plan, certain: false, when });
  }
  return [...plans.values()];
}

/**
 * The last line of a `--plan-only` run after its hashes; `undefined` when nothing follows. The
 * dashboard and scripts tell by its beginning whether another approval follows or only may: never
 * change either.
 */
export function morePlansText(plans: readonly FollowingPlan[]): string | undefined {
  if (plans.length === 0) return undefined;
  const named = plans.map(({ plan, when }) => (when === undefined ? plan : `${plan} (${when})`));
  const begins = plans.some(({ certain }) => certain)
    ? "More plans follow after this one: "
    : "More plans may follow after this one: ";
  return `${begins}${listText(named)}.`;
}
