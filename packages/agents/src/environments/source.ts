import { canonicalJson, OpsCrewError, type ProjectPaths, resolveProjectPaths } from "@opscrew/core";
import {
  type DeployPlan,
  EnvironmentSchema,
  readArtifact,
  releasedByUser,
  resolveEnvironmentPaths,
} from "@opscrew/plan-schema";
import { refuseOnCloud } from "../shared/managed-cloud";
import { requireBranchFree } from "./branches";
import { requireNoClusterSource } from "./cluster-promotion";
import { requirePipelineSource } from "./no-runner";

/**
 * Stops when `environment` would be deployed with the releases of `source`, whose app a cloud
 * runs: their images are in that cloud's registry, and OpsCrew promotes none from there. Nor from
 * the user's Kubernetes cluster ({@link requireNoClusterSource}), or from an environment its user
 * releases ({@link requirePipelineSource}).
 */
export function requireServerReleases(
  sourcePlan: DeployPlan,
  environment: string,
  source: string,
): void {
  refuseOnCloud(
    sourcePlan,
    `deploy ${environment} with ${source}'s releases: ${source} runs`,
    `Deploy ${environment} from a branch of its own (--from main --branch <branch>).`,
  );
  requireNoClusterSource(sourcePlan, environment, source);
  requirePipelineSource(sourcePlan, environment, source);
}

/** `plan.environment.deploySource`: built from main, or promoted from another environment. */
export type DeploySource = NonNullable<DeployPlan["environment"]>["deploySource"];

/**
 * `plan` of the environment `paths` belong to with how it is deployed (`opscrew env set <name>
 * --from main|<source>`): `main` (built and deployed on each push), or promoted from `from`,
 * another existing environment of the app whose own sources never lead back to this one. Built
 * from main again, it follows the branch its plan kept, which no other environment may follow
 * (`requireBranchFree`). `plan` itself when it is unchanged.
 * @throws OpsCrewError `INVALID_INPUT` for an unknown environment or source, the environment
 * itself, a source that would promote in a cycle, or a kept branch another environment follows.
 */
export async function withDeploySource(
  paths: ProjectPaths,
  plan: DeployPlan,
  from: string,
): Promise<DeployPlan> {
  const { root, app, environment } = paths;
  const ofApp = app === undefined ? {} : { app };
  const own = await resolveEnvironmentPaths(root, environment, { env: {}, ...ofApp });
  const before = plan.environment?.deploySource ?? { from: "main" };
  let deploySource: DeploySource = { from: "main" };
  if (from !== "main") {
    if (from === environment) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The ${environment} environment cannot be promoted from itself.`,
        { hint: "Name the environment it takes its releases from, or `main`." },
      );
    }
    await resolveEnvironmentPaths(root, from, { env: {}, ...ofApp });
    // The source's own sources must not lead back here (`environmentsOf`, through
    // `resolveEnvironmentPaths`, already refused a cycle among them).
    for (let next: string | undefined = from; next !== undefined; ) {
      const sourcePaths = resolveProjectPaths(root, { env: {}, ...ofApp, environment: next });
      const sourcePlan: DeployPlan = await readArtifact("plan", sourcePaths.files.plan);
      if (next === from) requireServerReleases(sourcePlan, environment, from);
      const source = sourcePlan.environment?.deploySource;
      next = source?.from === "promote" ? source.source : undefined;
      if (next === environment) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `The ${environment} environment cannot be promoted from ${from}, since ${from} takes its releases from ${environment} itself.`,
          { hint: `Deploy one of them from main: \`opscrew env set ${from} --from main\`.` },
        );
      }
    }
    deploySource = {
      from: "promote",
      source: from,
      ...(before.from === "promote" && before.requiredChecks !== undefined
        ? { requiredChecks: before.requiredChecks }
        : {}),
    };
  }
  if (canonicalJson(before) === canonicalJson(deploySource)) return plan;
  // Built from main again, it follows the branch its plan kept: no other environment's.
  if (deploySource.from === "main") {
    await requireBranchFree(own, plan.cicd.branch, releasedByUser(plan));
  }
  return { ...plan, environment: EnvironmentSchema.parse({ ...plan.environment, deploySource }) };
}
