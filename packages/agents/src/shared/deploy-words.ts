/**
 * How the user gets a deploy of `plan`'s environment, for every text that tells them to: a push, or
 * their own `opscrew release` where no pipeline deploys the app (`environment.runner: none`, feature
 * 123). There a push changes nothing, so no text may send them to it.
 */
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import { namedEnvironmentFlag } from "../runners/words";

/** What deploys the app, after "deploy it": ``push to main, or run `opscrew provision` ``. */
export function deployText(plan: Pick<DeployPlan, "cicd" | "environment">, flags: string): string {
  return releasedByUser(plan)
    ? `run \`opscrew release${flags}\``
    : `push to ${plan.cicd.branch}, or run \`opscrew provision${flags}\``;
}

/** What puts the running version's files and components on the server again, as a sentence's start. */
export function deployAgainText(plan: DeployPlan | undefined): string {
  return plan !== undefined && releasedByUser(plan)
    ? `Run \`opscrew release --again${namedEnvironmentFlag(plan)}\``
    : "Re-run the latest run of the deploy workflow in GitHub Actions (or push a commit)";
}
