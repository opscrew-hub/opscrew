/**
 * What the commands on a deployed app share on a managed cloud (AWS, Azure, Google Cloud; issue
 * #531): the cloud's name, whether the app is deployed there, its account's check and the plain
 * refusal of what OpsCrew doesn't do there.
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudProviderDefinition,
  ManagedCloudProviderId,
  ManagedCloudSecretWrite,
  ManagedCloudSnapshotEntry,
  ManagedRunningApp,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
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

/** What each cloud calls the account that holds and pays for the app's resources. */
const ACCOUNTS: Readonly<Record<ManagedCloudProviderId, string>> = {
  aws: "AWS account",
  azure: "Azure subscription",
  gcp: "Google Cloud project",
};

/** Each cloud's web console. */
const CONSOLES: Readonly<Record<ManagedCloudProviderId, string>> = {
  aws: "the AWS console",
  azure: "the Azure portal",
  gcp: "the Google Cloud console",
};

/** Where each cloud's console keeps the backups of the databases it runs. */
const DATABASE_CONSOLE = {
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
 * An EC2 host's plan as what a server's plan is read by has it: they go by the plan's recorded
 * apply, and a cloud's is in its engine's state instead. The plan's file keeps no such record.
 */
export async function hostView(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  plan: DeployPlan,
): Promise<DeployPlan> {
  if (!(await managedDeployed(deps.paths, plan))) return plan;
  const at = deps.clock.now().toISOString();
  return { ...plan, deployment: { lastApplyAt: at, firstDeployAt: at, ...plan.deployment } };
}

/**
 * The stop of a command that needs the state of `environment`'s resources and finds none on this
 * computer: they may still exist, so it never says that nothing is deployed. `so` is what follows
 * from it (`it can't tell whether the secrets exist there`).
 */
export async function noManagedState(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "target">,
  so: string,
  hint?: string,
): Promise<OpsCrewError> {
  const { root, environment, app } = deps.paths;
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer holds no state of ${environment}'s resources on ${cloud}, so ${so}. Nothing was changed.`,
    {
      hint:
        hint ??
        `Run \`opscrew provision${await commandFlags(root, environment, app)}\` first, or run the command on the computer that provisioned them.`,
    },
  );
}

/**
 * Stops `command`, which removes an environment's files, while a cloud may still run it: its
 * infrastructure files are here and their state isn't, so this computer can't tell.
 */
export async function requireKnownState(
  paths: PhaseDeps["paths"],
  plan: DeployPlan,
  command: string,
): Promise<void> {
  if (!isManagedCloudTarget(plan.target) || plan.deployment.destroyedAt !== undefined) return;
  const { dir } = plan.infra;
  const files = await readdir(join(paths.root, dir)).catch((): string[] => []);
  if (files.includes("terraform.tfstate") || !files.some((file) => file.endsWith(".tf"))) return;
  throw await noManagedState(
    { paths },
    plan,
    "OpsCrew can't tell whether they still run",
    `Run \`${command}\` on the computer that provisioned them. If they were never provisioned, delete the folder ${dir} and run it again.`,
  );
}

/**
 * Checks the cloud's credentials before a command reads or changes anything there, as provision
 * does.
 * @returns the account they belong to (AWS's account, Azure's subscription, Google Cloud's
 * project), when the cloud says which.
 * @throws OpsCrewError `CREDENTIALS_INVALID` with how to get working ones.
 */
export async function requireManagedAccess(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">,
  connector: Pick<ManagedCloudConnector, "verifyCredentials">,
): Promise<string | undefined> {
  const cloud = NAMES[plugin.id];
  deps.reporter.step(`Checking your ${cloud} access`);
  const identity = await connector.verifyCredentials();
  if (identity.ok) return identity.accountId;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    deps.redactor.redact(identity.error ?? `${cloud} credential verification failed.`),
    { hint: plugin.credentials.instructions },
  );
}

/** {@link requireManagedAccess} for a change, whose approval names the account: it must be known. */
export async function requireManagedAccount(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">,
  connector: Pick<ManagedCloudConnector, "verifyCredentials">,
): Promise<string> {
  const account = await requireManagedAccess(deps, plugin, connector);
  if (account !== undefined) return account;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `${NAMES[plugin.id]} didn't say which ${ACCOUNTS[plugin.id]} your credentials belong to, so OpsCrew can't name it for your approval. Nothing was changed.`,
    { hint: plugin.credentials.instructions },
  );
}

/**
 * Checks, right before an approved change, that the credentials still belong to the account the
 * approval names.
 * @throws OpsCrewError `PHASE_PRECONDITION` when they don't; nothing changed.
 */
export async function requireSameAccount(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">,
  connector: Pick<ManagedCloudConnector, "verifyCredentials">,
  approved: string,
): Promise<void> {
  const now = await requireManagedAccess(deps, plugin, connector);
  if (now === approved) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your credentials now belong to the ${ACCOUNTS[plugin.id]} ${now ?? "(not known)"}, and you approved this change in ${approved}. Nothing was changed.`,
    { hint: "Sign in to the account you mean, then run the command again." },
  );
}

/** The app's database that its cloud runs, and what reaches it. */
export interface ManagedDatabaseAt {
  readonly plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">;
  readonly connector: ManagedCloudConnector;
  readonly region: string;
  /** The plan's service (`rds-postgres`). */
  readonly service: string;
  /** The cloud's name of the database server. */
  readonly instance: string;
}

/** The app that runs on a managed cloud, with its workers and jobs, and what reaches it. */
export interface ManagedAppAt {
  readonly plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">;
  readonly connector: ManagedCloudConnector;
  readonly app: ManagedRunningApp;
}

/** The account that `plugin`'s cloud bills, as an approval names it: `the AWS account 1234`. */
export function accountText(
  plugin: Pick<ManagedCloudProviderDefinition, "id">,
  account: string,
): string {
  return `the ${ACCOUNTS[plugin.id]} ${account}`;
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
 * binds the cloud, its account, the region, the database and the backup's id. Audited.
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
  const account = await requireManagedAccount(deps, plugin, connector);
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
      account,
      region,
      service,
      instance: instanceId,
      snapshot: snapshotId,
    }),
  );
  await requestApproval(deps, {
    title: `Take a snapshot of ${plan.app.name}'s database on ${cloud}`,
    details: `${cloud} backs up the database ${instanceId} (${service}, ${region}, in the ${ACCOUNTS[plugin.id]} ${account}) as ${snapshotId}, while it runs. ${cloud} may bill the backup's storage until it is deleted; OpsCrew doesn't delete it.`,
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
  await requireSameAccount(deps, plugin, connector, account);
  const taken = await connector.takeSnapshot({ region, service, instanceId, snapshotId });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "take a snapshot of the managed database",
    target: hash,
    decision: "allow",
    detail: `${cloud}: ${snapshotId} of ${instanceId} (${service}, ${region}, in the ${ACCOUNTS[plugin.id]} ${account})`,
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
 * Asks to replace the app's secrets at its cloud. The approval's hash binds the app, the cloud's
 * account, the store, the secrets' names and each value's fingerprint, so an approval never covers
 * another value; what it shows is the names alone.
 * @returns the hash and the account it names, for {@link requireSameAccount} before the write.
 * @throws OpsCrewError `CREDENTIALS_INVALID`, and `APPROVAL_REFUSED` when it is not approved.
 */
export async function approveManagedRotation(
  deps: PhaseDeps,
  input: ManagedRotation,
): Promise<{ hash: string; account: string }> {
  const { plan, plugin, connector, region, store, secrets } = input;
  for (const secret of secrets) deps.redactor.addLiteral(secret.value, secret.name);
  const account = await requireManagedAccount(deps, plugin, connector);
  const { environment } = deps.paths;
  const names = secrets.map((secret) => secret.name).sort();
  const hash = sha256Hex(
    canonicalJson({
      rotation: "app",
      target: plugin.id,
      app: plan.app.name,
      environment,
      account,
      region,
      store,
      values: secrets
        .map(({ name, value }) => ({ name, new: sha256Hex(value) }))
        .sort((a, b) => (a.name < b.name ? -1 : 1)),
    }),
  );
  await requestApproval(deps, {
    title: `Replace ${names.length === 1 ? "a secret" : `${names.length} secrets`} of ${plan.app.name} on ${NAMES[plugin.id]} (${region})`,
    details: `Writes the new value of ${names.join(", ")} to ${store}, in the ${ACCOUNTS[plugin.id]} ${account}. OpsCrew keeps no copy of the old one. The app goes on with the old value until its next deploy.`,
    hash,
    refused: {
      plan: "secret rotation",
      unchanged: "Nothing was rotated.",
      again: await rotationCommand(deps, names),
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  return { hash, account };
}

/** The command that rotates the app's secrets `names`. */
export async function rotationCommand(
  deps: Pick<PhaseDeps, "paths">,
  names: readonly string[],
): Promise<string> {
  const { root, environment, app } = deps.paths;
  return `opscrew rotate ${names.map((name) => `app:${name}`).join(" ")}${await commandFlags(root, environment, app)}`;
}

/** Why a read of the cloud failed, and what to do: `again` is the command to run once more. */
export function notReadText(error: unknown, again: string): string {
  return isUserFacingError(error)
    ? errorText(error)
    : `The request failed (${errorText(error).replace(/\.$/, "")}). Check your connection, then run \`${again}\` again.`;
}

/** The command that provisions this environment. */
export async function provisionCommand(deps: Pick<PhaseDeps, "paths">): Promise<string> {
  const { root, environment, app } = deps.paths;
  return `opscrew provision${await commandFlags(root, environment, app)}`;
}

/** The approved writes of the app's secrets at its cloud. */
export interface ManagedSecretWrites {
  provider: ManagedCloudProviderId;
  connector: Pick<ManagedCloudConnector, "writeSecrets">;
  region: string;
  /** The store in words: `AWS SSM Parameter Store`. */
  store: string;
  writes: readonly ManagedCloudSecretWrite[];
  /** The variables, in the order of `writes`; several with one write when they are kept together. */
  names: readonly string[];
  /** The audit entry: its action, the approved hash and, once all are written, its detail. */
  action: string;
  hash: string;
  detail: (written: readonly string[]) => string;
  /** The command that writes them again. */
  again: string;
}

/** What a connector's error says was written before it; `undefined` from one that doesn't say. */
function writtenBefore(error: unknown): readonly unknown[] | undefined {
  const written =
    typeof error === "object" && error !== null && "written" in error ? error.written : undefined;
  return Array.isArray(written) ? written : undefined;
}

/**
 * Writes the app's approved secrets to its cloud's store, and records it. One that stops halfway is
 * recorded as partial, with what was written.
 * @returns the names in the store.
 * @throws OpsCrewError `COMMAND_FAILED` when it stops halfway: which are written (not known when the
 * connector doesn't tell), which are not confirmed, and that the command can run again. It can: each
 * store takes the same value once more as its newest version.
 */
export async function writeManagedSecrets(
  deps: Pick<PhaseDeps, "audit" | "clock" | "redactor">,
  input: ManagedSecretWrites,
): Promise<readonly string[]> {
  const { connector, region, writes, names, action, hash } = input;
  for (const write of writes) deps.redactor.addLiteral(write.value, write.name);
  const record = (detail: string) =>
    deps.audit.append({
      at: deps.clock.now().toISOString(),
      kind: "secret-set",
      actor: "opscrew",
      action,
      target: hash,
      decision: "allow",
      detail,
    });
  try {
    const { written } = await connector.writeSecrets({ region, secrets: writes });
    await record(input.detail(written));
    return written;
  } catch (error) {
    const before = writtenBefore(error);
    const count = before?.length ?? 0;
    const done = writes.length === names.length ? names.slice(0, count) : count > 0 ? names : [];
    const left = names.filter((name) => !done.includes(name));
    const is = `Written: ${before === undefined ? "not known" : done.length === 0 ? "none" : listText(done)}. Not confirmed as written: ${left.length === 0 ? "none" : listText(left)}.`;
    await record(`Partial: the write to ${input.store} stopped. ${is}`);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `OpsCrew stopped while it wrote the app's secrets to ${input.store}. ${is} ${errorText(error)}`,
      ),
      {
        hint: `Run \`${input.again}\` again, with the same values in this terminal. That is safe: it writes each value once more, and ${NAMES[input.provider]} keeps it as the newest.`,
      },
    );
  }
}

/**
 * The outputs of the app's last apply, before this run changes anything: empty without a local
 * `terraform.tfstate` (none yet, or a remote backend).
 */
export async function previousOutputs(
  engine: Pick<IacEngine, "output">,
  infraDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, unknown>> {
  const exists = await stat(join(infraDir, "terraform.tfstate")).then(
    (info) => info.isFile(),
    () => false,
  );
  return exists ? await engine.output(infraDir, { env }) : {};
}

/**
 * What `read` gives, which comes before any change: an error of the cloud's then says so, with its
 * own way out.
 */
export async function beforeChanges<T>(
  deps: Pick<PhaseDeps, "redactor">,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OpsCrewError) throw error;
    const said = error instanceof Error ? error.message : String(error);
    const text = deps.redactor.redact(said).replace(/\.$/, "");
    const { hint } = error as { hint?: unknown };
    throw new OpsCrewError("PHASE_PRECONDITION", `${text}. Nothing was changed.`, {
      ...(typeof hint === "string" ? { hint } : {}),
      cause: error,
    });
  }
}

/**
 * The addresses in the app's local `terraform.tfstate`; `undefined` without one (none yet, or a
 * remote backend).
 */
export async function stateAddresses(
  engine: Pick<IacEngine, "stateResources">,
  infraDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly string[] | undefined> {
  const state = join(infraDir, "terraform.tfstate");
  const exists = await stat(state).then(
    (info) => info.isFile(),
    () => false,
  );
  return exists ? await engine.stateResources(state, { env }) : undefined;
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

/**
 * Stops a command OpsCrew doesn't have on a managed cloud, before it reads or changes anything
 * ({@link notOnManagedCloud}); on every other target it does nothing.
 */
export function refuseOnCloud(
  plan: Pick<DeployPlan, "target">,
  what: string,
  instead: string,
): void {
  if (isManagedCloudTarget(plan.target)) throw notOnManagedCloud(plan, what, instead);
}

/** Where to see an app a cloud runs, in place of what OpsCrew puts on its own servers. */
export function seeOnCloud(plan: Pick<DeployPlan, "target">, flags: string): string {
  const provider = plan.target.provider as ManagedCloudProviderId;
  return `\`opscrew status${flags}\` shows whether the app runs and \`opscrew logs${flags}\` its lines; ${CONSOLES[provider] ?? "the cloud's console"} shows the rest.`;
}

/**
 * Stops a command on a database's standby or its old copy, which OpsCrew keeps only on servers it
 * set up: `what` as in {@link refuseOnCloud}.
 */
export function refuseDatabaseOnCloud(plan: Pick<DeployPlan, "target">, what: string): void {
  if (!isManagedCloudTarget(plan.target)) return;
  const { provider } = plan.target;
  throw notOnManagedCloud(
    plan,
    what,
    managedDatabase(plan) === undefined
      ? `This app has no database that ${NAMES[provider]} runs, and OpsCrew keeps a database's standby only on servers of its own providers and yours. \`opscrew design\` shows the databases ${NAMES[provider]} can run for the app.`
      : `${NAMES[provider]} runs the app's database, with its standby, its upgrades and its backups: see ${DATABASE_CONSOLE[provider]}.`,
  );
}
