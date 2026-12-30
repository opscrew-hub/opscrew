/**
 * Rolling back and promoting on the platforms beside GitHub: `opscrew rollback` and `opscrew
 * promote` start and follow a run only at GitHub, so elsewhere they stop at once and name the
 * pipeline to start by hand, with its inputs.
 */
import { OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { gitlabEnvironmentName } from "@opscrew/iac-templates";
import { type CicdProvider, type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import { type CheckedFor, nothingChanged } from "./shared";

/** What to start by hand for a rollback and for a promotion. */
type ByHand = Record<CheckedFor, (plan: DeployPlan) => string>;

const environmentOf = (plan: DeployPlan) => plan.environment?.name ?? "prod";

/** Forgejo's and Gitea's workflow, which takes the image for both. */
const forgeRun = (plan: DeployPlan, rollback: "ticked" | "off") => {
  const branch =
    plan.environment?.deploySource.from === "promote"
      ? "the repository's default branch"
      : `the branch ${plan.cicd.branch}`;
  return `Start the workflow by hand: in the repository's Actions, choose ${plan.cicd.workflowPath}, then Run workflow on ${branch} with digest (the version's image, sha256:…, which the log of its build job names), tag (that image's commit tag: <commit>, or <commit>-<env> when another environment than prod built it) and rollback ${rollback}.`;
};

const FORGE: ByHand = {
  rollback: (plan) => forgeRun(plan, "ticked"),
  promotion: (plan) => forgeRun(plan, "off"),
};

/** GitLab's, Azure DevOps' and Bitbucket's pipelines build on each push and promote nothing. */
const promoteByPush = (plan: DeployPlan) =>
  `Its pipeline promotes no image: it builds and deploys ${environmentOf(plan)} from each push to ${plan.cicd.branch}. Merge the version you want into ${plan.cicd.branch}. To give ${environmentOf(plan)} a branch of its own, run \`opscrew env set ${environmentOf(plan)}${plan.app.key === undefined ? "" : ` --app ${plan.app.key}`} --from main --branch <branch>\`.`;

/** Which image `rollback_to` is. */
const PREVIOUS = (plan: DeployPlan) =>
  `the image's digest, sha256:… (your registry's tag opscrew-${environmentOf(plan)}-previous is the version before this one)`;

/** What to start by hand on each Git host; undefined where the commands themselves do it. */
const BY_HAND: Readonly<Record<CicdProvider, ByHand | undefined>> = {
  "github-actions": undefined,
  "forgejo-actions": FORGE,
  "gitea-actions": FORGE,
  "gitlab-ci": {
    rollback: (plan) =>
      `Start the pipeline by hand: in the project's Build > Pipelines, choose New pipeline on the branch ${plan.cicd.branch} with the inputs mode (rollback), target (${gitlabEnvironmentName(plan)}) and rollback_to (${PREVIOUS(plan)}).`,
    promotion: promoteByPush,
  },
  "azure-pipelines": {
    rollback: (plan) =>
      `Start the pipeline by hand: in Pipelines, open the one of ${plan.cicd.workflowPath}, then Run pipeline on the branch ${plan.cicd.branch} with the parameters mode (rollback) and rollback_to (${PREVIOUS(plan)}).`,
    promotion: promoteByPush,
  },
  "bitbucket-pipelines": {
    rollback: (plan) =>
      `Start the pipeline by hand: in the repository's Pipelines, choose Run pipeline on the branch ${plan.cicd.branch}, the custom pipeline rollback, with the variable OPSCREW_ROLLBACK_TO (${PREVIOUS(plan)}).`,
    promotion: promoteByPush,
  },
};

/** True where OpsCrew follows the plan's runs and pauses its deploys: at GitHub so far. */
export const followsRuns = (plan: DeployPlan): boolean => BY_HAND[plan.cicd.provider] === undefined;

/** A native game server's pipeline has no image, so none to go back to. */
const NO_IMAGE =
  "This game server runs no image, so its pipeline has no earlier version to deploy.";

/**
 * Stops (`PHASE_PRECONDITION`) `opscrew rollback` or `opscrew promote` (`what`) for a plan whose
 * repository isn't on GitHub, before anything else happens, naming what to start by hand.
 */
export function requireOnGitHub(plan: DeployPlan, what: CheckedFor): void {
  const { provider } = plan.cicd;
  const byHand = BY_HAND[provider];
  if (byHand === undefined) return;
  const { displayName } = gitPlatformByCicdProvider(provider);
  const command = what === "rollback" ? "opscrew rollback" : "opscrew promote";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `\`${command}\` works only for a repository on GitHub so far, and this one is on ${displayName}. ${nothingChanged(what)}`,
    { hint: linuxGsmOf(plan) === undefined ? byHand[what](plan) : NO_IMAGE },
  );
}
