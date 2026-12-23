/**
 * What the commands on a deployed app share on a managed cloud (AWS, Azure, Google Cloud; issue
 * #531): the cloud's name, whether the app is deployed there, its account's check and the plain
 * refusal of what OpsCrew doesn't do there.
 */
import { join } from "node:path";
import type {
  ManagedCloudConnector,
  ManagedCloudProviderDefinition,
  ManagedCloudProviderId,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isManagedCloudProvider, readArtifact } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { stateHoldsNothing } from "../drift/infra";

const NAMES: Readonly<Record<ManagedCloudProviderId, string>> = {
  aws: "AWS",
  azure: "Azure",
  gcp: "Google Cloud",
};

/** The cloud's name in prose; `undefined` for a target that isn't a managed cloud. */
export function managedCloudName(provider: string): string | undefined {
  return isManagedCloudProvider(provider as DeployPlan["target"]["provider"])
    ? NAMES[provider as ManagedCloudProviderId]
    : undefined;
}

/**
 * True for an app on AWS whose containers run on an EC2 host OpsCrew reaches over SSH
 * (`ec2-compose`): what the commands do on a server holds there too.
 */
export function isCloudHost(plan: Pick<DeployPlan, "target">): boolean {
  return plan.target.provider === "aws" && plan.target.compute === "ec2-compose";
}

/**
 * True once the plan's infrastructure was applied from this computer and not destroyed since. The
 * managed root keeps its state beside its files; the plan records no apply of it.
 */
export async function managedDeployed(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "infra" | "deployment">,
): Promise<boolean> {
  if (plan.deployment.destroyedAt !== undefined) return false;
  return !(await stateHoldsNothing(join(paths.root, plan.infra.dir, "terraform.tfstate")));
}

/**
 * Checks the cloud's credentials before a command reads or changes anything there, as provision
 * does.
 * @throws OpsCrewError `CREDENTIALS_INVALID` with how to get working ones.
 */
export async function requireManagedAccess(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">,
  connector: Pick<ManagedCloudConnector, "verifyCredentials">,
): Promise<void> {
  const cloud = NAMES[plugin.id];
  deps.reporter.step(`Checking your ${cloud} access`);
  const identity = await connector.verifyCredentials();
  if (identity.ok) return;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    deps.redactor.redact(identity.error ?? `${cloud} credential verification failed.`),
    { hint: plugin.credentials.instructions },
  );
}

/**
 * The GitHub repository (`owner/repo`) the deploy role is pinned to, from the app's analysis, and
 * whether it is known: without it `owner/<app>` stands in.
 */
export async function managedGithubRepo(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "app">,
): Promise<{ name: string; known: boolean }> {
  const architecture = await readArtifact("architecture", deps.paths.files.architecture).catch(
    () => undefined,
  );
  const owner = architecture?.facts.git.owner?.trim();
  const repo = architecture?.facts.git.repo?.trim();
  return owner && repo
    ? { name: `${owner}/${repo}`, known: true }
    : { name: `owner/${plan.app.name}`, known: false };
}

/**
 * The refusal of a command OpsCrew doesn't have on the plan's managed cloud, before anything is
 * read or changed: `what` it would do (`restore a snapshot`) and what to do `instead`.
 */
export function notOnManagedCloud(
  plan: Pick<DeployPlan, "target">,
  what: string,
  instead: string,
): OpsCrewError {
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't ${what} on ${cloud}. Nothing was changed.`,
    { hint: instead },
  );
}
