import { type ProjectPaths, toPosixRelative } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { homeMode, isOwnSwarmPlan, tunnelMode } from "@opscrew/iac-templates";
import {
  ArtifactError,
  type DeployPlan,
  isHostingTarget,
  type Observability,
  onGitHub,
  readOptionalDeployedPlan,
} from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import { planFile } from "../runners/words";

/** The scheduled check's settings in a plan (`observability.check`). */
export type CheckSettings = NonNullable<Observability["check"]>;

/**
 * True for the repository's first app's prod plan (`opscrew/plan.yaml`), the only plan that sets
 * the check's repository-wide settings, its interval and its webhook.
 */
export function holdsCheckSettings(plan: DeployPlan): boolean {
  return plan.app.key === undefined && plan.environment?.name === undefined;
}

/**
 * Stops (`ARTIFACT_INVALID`, naming the file to edit) when a plan other than the first app's prod
 * plan sets `observability.check.intervalMinutes` or `webhook`: one check runs for the whole
 * repository, so only `opscrew/plan.yaml` sets them.
 */
export function requireCheckSettingsPlace(
  paths: Pick<ProjectPaths, "root" | "files">,
  plan: DeployPlan,
): void {
  if (holdsCheckSettings(plan)) return;
  const check = plan.observability?.check;
  const fields = (["intervalMinutes", "webhook"] as const).filter(
    (field) => check?.[field] !== undefined,
  );
  if (fields.length === 0) return;
  const file = toPosixRelative(paths.root, paths.files.plan);
  throw new ArtifactError({
    code: "ARTIFACT_INVALID",
    file,
    issues: fields.map((field) => ({
      path: `observability.check.${field}`,
      message:
        "is the repository's: one scheduled check covers every app and environment, so only the first app's prod plan (opscrew/plan.yaml) sets it",
    })),
    hint: `Remove ${fields.map((field) => `observability.check.${field}`).join(" and ")} from ${file}, and set ${fields.length > 1 ? "them" : "it"} in opscrew/plan.yaml instead.`,
  });
}

/**
 * Where `plan`'s environment is checked when the check is on (`observability.check.runner`): in
 * GitHub Actions (`actions`, also when unset) or by the uptime Worker in the Cloudflare account of
 * the app's zone (`cloudflare`).
 */
export function checkRunner(plan: DeployPlan): NonNullable<CheckSettings["runner"]> {
  return plan.observability?.check?.runner ?? "actions";
}

/**
 * True when the check reads the disk of `plan`'s app server over SSH with the check key: a cloud or
 * own server deployed from GitHub's machines or a runner machine, never through a tunnel (the
 * check's `ssh` can't pass Cloudflare Access) nor at home (SSH answers only on the home network).
 * The server's own runner reads it there, with no key.
 */
export function checkReachesOverSsh(plan: DeployPlan): boolean {
  return (
    !isHostingTarget(plan.target) &&
    plan.target.mode === "vps-compose" &&
    plan.environment?.runner !== "server" &&
    !tunnelMode(plan) &&
    !homeMode(plan)
  );
}

/** True when `plan`'s environment has the check on in GitHub Actions, for a repository on GitHub. */
export function checksInActions(plan: DeployPlan): boolean {
  return (
    onGitHub(plan.cicd) &&
    plan.observability?.check?.enabled === true &&
    checkRunner(plan) === "actions"
  );
}

/**
 * What to say when `plan` has the check on and none runs: in GitHub Actions while its repository
 * isn't on GitHub, or anywhere for an app on the user's own Docker Swarm. `undefined` otherwise.
 */
export function checkLeftOut(plan: DeployPlan): string | undefined {
  if (isOwnSwarmPlan(plan)) {
    return plan.observability?.check?.enabled === true
      ? `The scheduled check does NOT run: OpsCrew doesn't set it up for an app on your own Docker Swarm yet. So nothing tells you when the app is down or its certificate is about to end: run \`opscrew verify\` yourself. Set observability.check.enabled to false in ${planFile(plan)} to turn this message off.`
      : undefined;
  }
  if (
    onGitHub(plan.cicd) ||
    plan.observability?.check?.enabled !== true ||
    checkRunner(plan) !== "actions"
  ) {
    return undefined;
  }
  const { displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
  return `The scheduled check does NOT run: it works only for a repository on GitHub so far, and this one is on ${displayName}. So nothing tells you when the app is down, its certificate is about to end or the server's disk fills up. If the app's domain is on Cloudflare, let a Cloudflare Worker check it: set observability.check.runner to cloudflare in ${planFile(plan)}, and observability.check.webhook to slack, discord or ntfy in opscrew/plan.yaml. Otherwise set observability.check.enabled to false to turn this message off.`;
}

/** True when `plan`'s environment has the check on in the Cloudflare uptime Worker. */
export function usesUptimeWorker(plan: DeployPlan): boolean {
  return plan.observability?.check?.enabled === true && checkRunner(plan) === "cloudflare";
}

/**
 * Stops (`ARTIFACT_INVALID`) when `plan`'s environment chooses the Cloudflare uptime Worker where
 * it can't run: on a hosting account (naming the plan's file; not available there yet), or
 * without the repository's webhook (naming `opscrew/plan.yaml`): the Worker opens no GitHub issue,
 * so without a webhook nobody would hear of a down app. Read-only.
 */
export async function requireUptimeSettings(
  paths: Pick<ProjectPaths, "root" | "homeDir" | "files">,
  plan: DeployPlan,
): Promise<void> {
  if (!usesUptimeWorker(plan)) return;
  if (isHostingTarget(plan.target)) {
    const file = toPosixRelative(paths.root, paths.files.plan);
    throw new ArtifactError({
      code: "ARTIFACT_INVALID",
      file,
      issues: [
        {
          path: "observability.check.runner",
          message:
            "can't be \"cloudflare\" on a hosting account: the Cloudflare uptime Worker isn't available for hosting accounts yet",
        },
      ],
      hint: `Set observability.check.runner to "actions" in ${file}, then run the command again.`,
    });
  }
  if ((await repositoryCheckSettings(paths, plan))?.webhook !== undefined) return;
  const file = toPosixRelative(paths.root, appPaths(paths, undefined).files.plan);
  throw new ArtifactError({
    code: "ARTIFACT_INVALID",
    file,
    issues: [
      {
        path: "observability.check.webhook",
        message:
          'is needed with observability.check.runner: "cloudflare": the Cloudflare uptime Worker opens no GitHub issue, so it tells of a down app only through the webhook',
      },
    ],
    hint: `Set observability.check.webhook to slack, discord or ntfy in ${file}, or set observability.check.runner to "actions", then run the command again.`,
  });
}

/**
 * The check's repository-wide settings: those of `plan` when it is the first app's prod plan,
 * else those of `opscrew/plan.yaml` (none while it does not exist).
 */
export async function repositoryCheckSettings(
  paths: Pick<ProjectPaths, "root" | "homeDir">,
  plan: DeployPlan,
): Promise<CheckSettings | undefined> {
  if (holdsCheckSettings(plan)) return plan.observability?.check;
  const first = await readOptionalDeployedPlan(appPaths(paths, undefined).files.plan);
  return first?.observability?.check;
}

/**
 * `plan` with the check as design sets it when the plan has no setting of its own: on for prod
 * (`environment` `prod`) and off for the other environments. Localhost gets none: GitHub can't
 * reach the user's computer.
 */
export function withDesignedCheck(plan: DeployPlan, environment: string): DeployPlan {
  if (plan.observability?.check !== undefined || plan.target.provider === "localhost") return plan;
  // OpsCrew writes no workflow for an app in the user's cluster yet, so nothing would run it.
  if (plan.target.provider === "kubernetes") return plan;
  // The check reads an app's health path, which a mail server has none of (feature 103).
  if (plan.mailServer !== undefined) return plan;
  return {
    ...plan,
    observability: { ...plan.observability, check: { enabled: environment === "prod" } },
  };
}
