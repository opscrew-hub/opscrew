/** What a `--plan-only` run says follows the plans it shows, from the result's data alone. */
import { listText } from "@opscrew/core";
import type { LaterPlan, NotChecked, ProvisionResult } from "./types";

/** A plan that a later run shows: it waits for this run's, or OpsCrew could not look now. */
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

/** What each item of `notChecked` says, in order. */
export function notCheckedTexts(notChecked: readonly NotChecked[] | undefined): string[] {
  return (notChecked ?? []).map(({ text }) => text);
}

/** The fields of a run's result that say which plans may still come. */
export type MorePlansFields = Pick<ProvisionResult, "later" | "mailServer" | "notChecked">;

/**
 * Every plan that follows this run's, each once: the result's own, a mail server's, and those it
 * could not look at, which may follow.
 */
export function followingPlans(result: MorePlansFields): FollowingPlan[] {
  const plans = new Map<string, FollowingPlan>();
  for (const { plan, when } of [...(result.later ?? []), ...(result.mailServer?.later ?? [])]) {
    if (plan === undefined || plans.get(plan)?.certain === true) continue;
    plans.set(plan, when === undefined ? { plan, certain: true } : { plan, certain: false, when });
  }
  for (const { plan, when = "if there is something to change" } of result.notChecked ?? []) {
    if (plan === undefined || plans.has(plan)) continue;
    plans.set(plan, { plan, certain: false, when: `${when}; it couldn't be checked` });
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
