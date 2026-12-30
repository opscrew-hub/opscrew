import type { ProjectPaths } from "@opscrew/core";
import {
  type DeployPlan,
  type DeployProvider,
  environmentsOf,
  isManagedCloudTarget,
  onGitHub,
  readArtifact,
} from "@opscrew/plan-schema";
import { isOwnSwarmPlan, readOwnSwarmPin } from "../own/swarm";
import { readKubernetesRecord } from "../provision/kubernetes-client";
import { listsHostnames, readCloudflareRecord } from "../provision/shared-cloudflare";
import type { PipelineMachines } from "../runners/words";
import { hasDeployment, hasState, readPortainerConnection } from "../shared";
import { managedDeployed } from "../shared/managed-cloud";
import { environmentPaths } from "./paths";

/** One environment, as `opscrew env list` shows it. */
export interface EnvironmentSummary {
  name: string;
  /** Where it runs: `hetzner`, `digitalocean`, `own`, `portainer` or `localhost`. */
  target: DeployProvider;
  /** `main` (built and deployed on each push), or the environment it is promoted from. */
  from: string;
  /** With `from: main`, the branch whose pushes build and deploy it. */
  branch?: string;
  /** Set on the user's own Docker Swarm, which a push doesn't deploy to ({@link builtOnPush}). */
  ownSwarm?: true;
  /** Where its deploy job runs. */
  runner: NonNullable<DeployPlan["environment"]>["runner"];
  /** The runner machine of `runner: host`, by its name. */
  runnerHost?: string;
  /** Off GitHub: whose machines run its pipeline, for `deployJobPlace`. */
  cicd?: PipelineMachines;
  /** Whether something of it may be running or left behind ({@link environmentDeployed}). */
  deployed: boolean;
}

/**
 * True while the environment may have something running or left behind: an applied deployment
 * not destroyed since, an infrastructure state while it was never destroyed (a first apply that
 * stopped half-way records nothing in the plan), its hostnames in OpsCrew's shared Cloudflare
 * rules or its origin certificates (provision applies them before the infrastructure, so the
 * record may be all there is), a stack on the user's own Docker Swarm (`.opscrew/own-swarm.json`), a
 * deployment in the user's Kubernetes cluster, or what OpsCrew created in a Portainer, the data a
 * teardown kept included. An app a cloud runs: its state beside its infrastructure files. A damaged
 * record stops.
 */
export async function environmentDeployed(paths: ProjectPaths, plan: DeployPlan): Promise<boolean> {
  if (hasDeployment(plan)) return true;
  if (isManagedCloudTarget(plan.target) && (await managedDeployed(paths, plan))) return true;
  if (plan.deployment.destroyedAt === undefined && (await hasState(paths))) return true;
  const cloudflare = await readCloudflareRecord(paths);
  const certificates = cloudflare?.tls?.origin ?? cloudflare?.tls?.client;
  if (cloudflare !== undefined && (listsHostnames(cloudflare) || certificates !== undefined)) {
    return true;
  }
  // Written right before the stack is deployed, so it is there also when that deploy was cut.
  if (isOwnSwarmPlan(plan) && (await readOwnSwarmPin(paths)) !== undefined) return true;
  if (plan.target.provider === "kubernetes" && (await readKubernetesRecord(paths)) !== undefined) {
    return true;
  }
  const created = (await readPortainerConnection(paths))?.created;
  return (
    created !== undefined &&
    (created.stacks.length > 0 || created.registryId !== undefined || created.volumes.length > 0)
  );
}

/**
 * The app's environments in their order (`environmentsOf`: each after its source), each with its
 * target, deploy source (with the branch it follows, never the one a promoted environment keeps
 * for later), runner and whether it is deployed. `paths` are any environment's of the app.
 */
export async function listEnvironments(paths: ProjectPaths): Promise<EnvironmentSummary[]> {
  const names = await environmentsOf(paths.root, paths.app);
  return Promise.all(
    names.map(async (name) => {
      const own = environmentPaths(paths, name);
      const plan = await readArtifact("plan", own.files.plan);
      const source = plan.environment?.deploySource;
      return {
        name,
        target: plan.target.provider,
        ...(source?.from === "promote"
          ? { from: source.source }
          : { from: "main", branch: plan.cicd.branch }),
        ...(isOwnSwarmPlan(plan) ? { ownSwarm: true as const } : {}),
        runner: plan.environment?.runner ?? "github",
        ...(plan.environment?.runnerHost !== undefined
          ? { runnerHost: plan.environment.runnerHost.name }
          : {}),
        ...(onGitHub(plan.cicd)
          ? {}
          : {
              cicd: {
                provider: plan.cicd.provider,
                ...(plan.cicd.pool === undefined ? {} : { pool: plan.cicd.pool }),
                ...(plan.cicd.runnerLabels === undefined
                  ? {}
                  : { runnerLabels: plan.cicd.runnerLabels }),
              },
            }),
        deployed: await environmentDeployed(own, plan),
      };
    }),
  );
}
