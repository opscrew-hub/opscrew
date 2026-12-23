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
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudProvider,
  isManagedCloudTarget,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requestApproval } from "./approvals";
import { stateHoldsNothing } from "./infra-state";

const NAMES: Readonly<Record<ManagedCloudProviderId, string>> = {
  aws: "AWS",
  azure: "Azure",
  gcp: "Google Cloud",
};

/** Where each cloud's console keeps the backups of the databases it runs. */
export const DATABASE_CONSOLE = {
  aws: "the RDS console on AWS (Snapshots)",
  azure: "the Azure portal (the database's Backup and restore page)",
  gcp: "the Google Cloud console (Cloud SQL, the instance's Backups page)",
} as const;

/** The databases a cloud runs and backs up whole, by the plan's service name. */
const DATABASES: ReadonlySet<string> = new Set([
  "rds-postgres",
  "rds-mysql",
  "flexible-postgres",
  "flexible-mysql",
  "cloud-sql-postgres",
  "cloud-sql-mysql",
]);

/** The plan's database that its cloud runs for it (`rds-postgres`…); `undefined` without one. */
export function managedDatabase(plan: Pick<DeployPlan, "target">): string | undefined {
  if (!isManagedCloudTarget(plan.target)) return undefined;
  const service = plan.target.components.database?.service;
  return service !== undefined && DATABASES.has(service) ? service : undefined;
}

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

/** A backup of the plan's managed database, and what takes it. */
export interface ManagedSnapshotTake {
  plan: DeployPlan;
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">;
  connector: Pick<ManagedCloudConnector, "verifyCredentials" | "takeSnapshot">;
  region: string;
  instanceId: string;
  /** Its id (default: the database's name and the time). */
  snapshotId?: string;
}

/**
 * Takes a backup of the plan's managed database once the user approves it: the approval's hash
 * binds the cloud, the region and the database. Audited.
 * @throws OpsCrewError `PHASE_PRECONDITION` without such a database, `CREDENTIALS_INVALID`, and
 * `APPROVAL_REFUSED` when it is not approved.
 */
export async function takeManagedSnapshot(
  deps: PhaseDeps,
  input: ManagedSnapshotTake,
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, plugin, connector, region, instanceId } = input;
  const cloud = NAMES[plugin.id];
  const service = managedDatabase(plan);
  if (service === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has no database that ${cloud} runs for it, so there is nothing to snapshot. Nothing was changed.`,
    );
  }
  await requireManagedAccess(deps, plugin, connector);
  const stamp = deps.clock
    .now()
    .toISOString()
    .replace(/[-:]|\.\d+/g, "")
    .toLowerCase();
  const snapshotId = input.snapshotId ?? `${instanceId}-${stamp}`;
  const { environment } = deps.paths;
  const hash = sha256Hex(
    canonicalJson({
      action: "take a database snapshot",
      app: plan.app.name,
      environment,
      cloud: plugin.id,
      region,
      service,
      instance: instanceId,
    }),
  );
  await requestApproval(deps, {
    title: `Take a snapshot of ${plan.app.name}'s database on ${cloud}`,
    details: `${cloud} backs up the database ${instanceId} (${service}, ${region}) as ${snapshotId}, while it runs. ${cloud} may bill the backup's storage until it is deleted; OpsCrew doesn't delete it.`,
    hash,
    refused: {
      plan: "snapshot",
      unchanged: "No snapshot was taken.",
      again: `opscrew snapshot${await commandFlags(deps.paths.root, environment, deps.paths.app)}`,
      // The command takes no --approve: it is approved in a terminal.
      scripted: false,
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  const taken = await connector.takeSnapshot({ region, service, instanceId, snapshotId });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "take a snapshot of the managed database",
    target: hash,
    decision: "allow",
    detail: `${cloud}: ${snapshotId} of ${instanceId} (${service}, ${region})`,
  });
  return taken;
}

/** New values of the app's secrets at its cloud, and where they go. */
export interface ManagedRotation {
  plan: DeployPlan;
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">;
  connector: Pick<ManagedCloudConnector, "verifyCredentials">;
  region: string;
  /** The store in words: `AWS SSM Parameter Store`. */
  store: string;
  secrets: readonly { name: string; value: string }[];
}

/**
 * Asks to replace the app's secrets at its cloud. The approval's hash binds the app, the store,
 * the secrets' names and each value's fingerprint, so an approval never covers another value; what
 * it shows is the names alone.
 * @returns the hash.
 * @throws OpsCrewError `CREDENTIALS_INVALID`, and `APPROVAL_REFUSED` when it is not approved.
 */
export async function approveManagedRotation(
  deps: PhaseDeps,
  input: ManagedRotation,
): Promise<string> {
  const { plan, plugin, connector, region, store, secrets } = input;
  for (const secret of secrets) deps.redactor.addLiteral(secret.value, secret.name);
  await requireManagedAccess(deps, plugin, connector);
  const { root, environment, app } = deps.paths;
  const names = secrets.map((secret) => secret.name).sort();
  const hash = sha256Hex(
    canonicalJson({
      rotation: "app",
      target: plugin.id,
      app: plan.app.name,
      environment,
      region,
      store,
      values: secrets
        .map(({ name, value }) => ({ name, new: sha256Hex(value) }))
        .sort((a, b) => (a.name < b.name ? -1 : 1)),
    }),
  );
  await requestApproval(deps, {
    title: `Replace ${names.length === 1 ? "a secret" : `${names.length} secrets`} of ${plan.app.name} on ${NAMES[plugin.id]} (${region})`,
    details: `Writes the new value of ${names.join(", ")} to ${store}. OpsCrew keeps no copy of the old one. The app goes on with the old value until its next deploy.`,
    hash,
    refused: {
      plan: "secret rotation",
      unchanged: "Nothing was rotated.",
      again: `opscrew rotate ${names.map((name) => `app:${name}`).join(" ")}${await commandFlags(root, environment, app)}`,
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  return hash;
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
