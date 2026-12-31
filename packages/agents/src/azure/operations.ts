/**
 * Azure operational phases (Feature 038, T3806):
 * status, logs (Log Analytics), verify, drift, backups/restore drills (approval-gated),
 * Key Vault secret rotation (out-of-band), advise, destroy (typed confirmation + hash-bound apply),
 * and `planAzureRetarget`, which no command uses.
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudLogLine,
  ManagedCloudSecretWrite,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  PlanSummary,
} from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  type AzurePreset,
  type AzureTarget,
  AzureTargetSchema,
  type DeployPlan,
  type ProjectFacts,
  readArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedRenderInputs } from "../design/managed-php";
import { managedDrift } from "../drift/managed";
import type { DriftReport } from "../drift/types";
import { forgetDatabaseLogin, managedStoreNames } from "../provision/managed-values";
import {
  appBucketName,
  bucketAtDestroy,
  bucketStatusLines,
  endDestroy,
  type MovedAway,
} from "../shared/cloud-bucket-life";
import { cloudWorkerAndJobNames, cloudWorkersAndJobs, namesBeside } from "../shared/cloud-jobs";
import { dataTaskInput } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { addressUrl, readManagedAddress, readOwnId } from "../shared/managed-address";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  approveManagedRotation,
  type ManagedAppAt,
  type ManagedDatabaseAt,
  previousOutputs,
  requireManagedAccess,
  requireSameAccount,
  rotationCommand,
  takeManagedSnapshot,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import { appRecord } from "../shared/managed-dns";
import { notedDomain } from "../shared/managed-dns-left";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { subjectInput } from "../shared/token-subject";
import { requireNoCopies } from "../snapshot/cloud-copy";
import { type FileRulesInput, fileRulesRenders } from "../snapshot/cloud-files-rules";
import {
  type AzurePluginOptions,
  azureEngineEnv,
  loadAzurePlugin,
  requireAzureTarget,
  resolveAzureConnector,
} from "./loader";
import { withBinding } from "./provision";

export interface AzurePlanInput extends AzurePluginOptions {
  readonly plan?: DeployPlan;
}

async function resolvePlanAndTarget(
  deps: PhaseDeps,
  options: AzurePlanInput,
): Promise<{ plan: DeployPlan; target: AzureTarget }> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireAzureTarget(plan);
  return { plan, target };
}

/** The app's database server, as Azure's package names it (`azureUniqueNames`). */
function azureDbServerName(deps: Pick<PhaseDeps, "env" | "paths">, plan: DeployPlan): string {
  const { environment } = deps.paths;
  const subscription = (deps.env.AZURE_SUBSCRIPTION_ID ?? "").trim().toLowerCase();
  const unique = createHash("sha256")
    .update(`${subscription}/${plan.app.name}/${environment}`)
    .digest("hex")
    .slice(0, 8);
  return `${`opscrew-${plan.app.name}-${environment}`.slice(0, 45)}-${unique}-db`;
}

/** Notes in the audit log that a command runs OpsCrew's reading script on the app's own server. */
async function noteServerRead(
  deps: PhaseDeps,
  plan: DeployPlan,
  what: string,
  parts: readonly string[],
): Promise<string> {
  const server = `opscrew-${plan.app.name}-${deps.paths.environment}`;
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `read ${what} through Azure's Run Command (read-only)`,
    target: server,
    decision: "allow",
    detail: parts.join(", "),
  });
  return server;
}

/** The app's status at Azure, for which its own server is asked how its workers and jobs do. */
async function readAzureStatus(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AzureTarget,
  connector: ManagedCloudConnector,
): Promise<ManagedCloudStatusSummary> {
  const beside = namesBeside(plan);
  const parts = [...(beside.workers ?? []), ...(beside.jobs === undefined ? [] : ["cron"])];
  if (target.compute === "vm-compose" && parts.length > 0) {
    await noteServerRead(deps, plan, "how the app's workers and jobs do", parts);
  }
  return connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    ...beside,
  });
}

/** The outputs that hold the app's address, in order. */
const ADDRESS_OUTPUTS = ["app_fqdn"];

/** `opscrew status` for Azure targets: compute health, the app's address and managed services. */
export async function runAzureStatus(
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly engine?: IacEngine } = {},
): Promise<{ status: ManagedCloudStatusSummary; lines: string[]; address?: string }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  const status = await readAzureStatus(deps, plan, target, connector);
  const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
  const files = await bucketStatusLines(deps, { plan, connector, region: target.region });
  const lines = [
    `Azure ${target.preset} (${target.compute}) in ${status.region}: ${status.healthy ? "healthy" : "unhealthy"}`,
    `Compute: ${status.compute.kind} — ${status.compute.status}${status.compute.endpoint === undefined ? "" : ` (${status.compute.endpoint})`}`,
    ...(address === undefined ? [] : [`App address: ${address}`]),
    ...status.services.map(
      (s) =>
        `Service ${s.name} (${s.service}): ${s.status}${s.detail === undefined ? "" : ` — ${s.detail}`}`,
    ),
    ...files,
  ].map((line) => deps.redactor.redact(line));
  return { status, lines, ...(address === undefined ? {} : { address }) };
}

export async function runAzureLogs(
  deps: PhaseDeps,
  options: AzurePlanInput & {
    readonly workspaceId?: string;
    readonly engine?: IacEngine;
    readonly since?: Date;
    readonly limit?: number;
    readonly filterPattern?: string;
    /** One part of the app, on a server alone. */
    readonly service?: string;
  } = {},
): Promise<{ workspaceId?: string; server?: string; lines: readonly ManagedCloudLogLine[] }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  if (target.compute === "vm-compose") {
    // They stay on the server, which is asked itself.
    const { environment } = deps.paths;
    const beside = namesBeside(plan);
    const parts = [
      "app",
      ...(beside.workers ?? []),
      ...(beside.jobs === undefined ? [] : ["cron"]),
    ];
    const { service } = options;
    if (service !== undefined && !parts.includes(service)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The app has no part called ${service} on its server at Azure.`,
        { hint: `Its parts there: ${listText(parts)}.` },
      );
    }
    const asked = service === undefined ? parts : [service];
    const server = await noteServerRead(deps, plan, "the app's logs", asked);
    const lines = await connector.readLogs({
      logGroup: server,
      region: target.region,
      computeKind: target.compute,
      beside: { appName: plan.app.name, environment, ...beside },
      ...(service === undefined ? {} : { service }),
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    });
    return { server, lines };
  }
  const workspaceId =
    options.workspaceId ??
    (await readOwnId(deps, plan, {
      output: "log_analytics_workspace_id",
      variable: "AZURE_LOG_ANALYTICS_WORKSPACE_ID",
      what: "Log Analytics workspace",
      engine: options.engine,
    }));
  if (workspaceId === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew doesn't know the id of the app's Log Analytics workspace, so it could not read the logs.",
      {
        hint: `Run the command on the computer that ran \`opscrew provision\`, with OpenTofu or Terraform there, or set AZURE_LOG_ANALYTICS_WORKSPACE_ID to the Workspace ID the Azure portal shows for log-opscrew-${plan.app.name}-${deps.paths.environment}.`,
      },
    );
  }
  const lines = await connector.readLogs({
    logGroup: workspaceId,
    region: target.region,
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.filterPattern === undefined ? {} : { filterPattern: options.filterPattern }),
  });
  return { workspaceId, lines };
}

/**
 * `opscrew verify` for Azure targets: checks credentials, compute health and the app over
 * HTTP(S): at `url`, else the compute's endpoint, the domain, or the app's address.
 */
export async function runAzureVerify(
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly url?: string; readonly engine?: IacEngine } = {},
): Promise<{
  readonly ok: boolean;
  readonly checks: readonly {
    readonly id: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
}> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  const identity = await connector.verifyCredentials();
  checks.push({
    id: "azure-credentials",
    ok: identity.ok,
    detail: identity.ok
      ? `Authenticated to Azure subscription ${identity.accountId ?? "unknown"}`
      : deps.redactor.redact(identity.error ?? "Azure authentication failed"),
  });
  if (!identity.ok) {
    return { ok: false, checks };
  }

  const status = await readAzureStatus(deps, plan, target, connector);
  checks.push({
    id: "azure-compute",
    ok: status.healthy,
    detail: `${status.compute.kind}: ${status.compute.status}`,
  });

  const healthPath = requireWebProcess(plan, "Azure verify").healthPath;
  const address =
    (options.url ?? status.compute.endpoint ?? plan.dns.domain) !== undefined
      ? undefined
      : await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
  const probeUrl =
    options.url ??
    status.compute.endpoint ??
    (plan.dns.domain !== undefined
      ? `https://${plan.dns.domain}${healthPath}`
      : address === undefined
        ? undefined
        : addressUrl(address, healthPath, "https"));
  if (probeUrl !== undefined) {
    try {
      const response = await deps.fetch(probeUrl, { method: "GET" });
      const healthyHttp = response.status >= 200 && response.status < 400;
      checks.push({
        id: "azure-https-endpoint",
        ok: healthyHttp,
        detail: `${probeUrl} responded HTTP ${response.status}`,
      });
    } catch (error) {
      checks.push({
        id: "azure-https-endpoint",
        ok: false,
        detail: deps.redactor.redact(
          `${probeUrl} probe failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      });
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** `opscrew drift` for Azure targets: the infrastructure files as provision renders them, then {@link managedDrift}. */
export async function runAzureDrift(
  phase: PhaseDeps,
  options: AzurePlanInput & {
    readonly engine: IacEngine;
    readonly githubRepo: string;
    readonly githubSubjectRepo?: string | undefined;
  },
): Promise<DriftReport> {
  const deps: PhaseDeps = { ...phase, env: azureEngineEnv(phase.env) };
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const { port } = requireWebProcess(plan, "the Azure render");
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  await requireManagedAccess(deps, plugin, connector);
  const secretNames = await managedStoreNames(deps, plan, connector, target.region);
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const { engine } = options;
  const outputs = await previousOutputs(engine, infraDir, deps.env);
  const database = await deployedDatabaseInput(deps, {
    plan,
    connector,
    engine,
    infraDir,
    outputs,
  });
  /** The files with the domain bound or not: provision binds it once its records are in DNS. */
  const render = (rendered: AzureTarget, rules: FileRulesInput) =>
    plugin.renderHcl({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
      dnsProvider: plan.dns.provider,
      githubRepo: options.githubRepo,
      ...subjectInput(options),
      branch: plan.cicd.branch,
      containerPort: port,
      ...dataTaskInput(plugin, target),
      secretNames,
      ...managedRenderInputs(plan),
      ...cloudWorkersAndJobs(plan),
      ...rules,
      ...database,
    });
  const kept = await appBucketName(deps.paths, plan);
  const renders = [target, withBinding(target, false), withBinding(target, true)].flatMap((one) =>
    fileRulesRenders(target, outputs, kept).map((rules) => render(one, rules)),
  );
  return managedDrift(deps, {
    plan,
    engine: options.engine,
    renders,
    at: await azureApp(deps, options),
  });
}

export async function runAzureSnapshotList(
  deps: PhaseDeps,
  options: AzurePlanInput = {},
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  return connector.listSnapshots({
    region: target.region,
    identifierPrefix: azureDbServerName(deps, plan),
    ...(target.components.database?.service === undefined
      ? {}
      : { service: target.components.database.service }),
  });
}

export async function runAzureSnapshotTake(
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly instanceId?: string; readonly snapshotId?: string } = {},
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  return takeManagedSnapshot(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    instanceId: options.instanceId ?? azureDbServerName(deps, plan),
    ...(options.snapshotId === undefined ? {} : { snapshotId: options.snapshotId }),
  });
}

/** The app with its workers and scheduled jobs, for what starts and stops it. */
export async function azureApp(
  deps: PhaseDeps,
  options: AzurePlanInput = {},
): Promise<ManagedAppAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  return {
    plugin,
    connector: resolveAzureConnector(plugin, deps, options),
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
  };
}

/** The app's Flexible Server, for what OpsCrew does with its backups. */
export async function azureDatabase(
  deps: PhaseDeps,
  options: AzurePlanInput = {},
): Promise<ManagedDatabaseAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  return {
    plugin,
    connector: resolveAzureConnector(plugin, deps, options),
    region: target.region,
    service: target.components.database?.service ?? "flexible-postgres",
    instance: azureDbServerName(deps, plan),
  };
}

export async function runAzureRotateSecrets(
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly secrets: readonly ManagedCloudSecretWrite[] },
): Promise<{ readonly planHash: string; readonly written: readonly string[] }> {
  if (options.secrets.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "At least one secret must be specified to rotate.");
  }
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);

  // Without its address (the connector then refuses the write) there is no vault to name.
  const vault = deps.env.AZURE_KEY_VAULT_URL?.trim();
  const store = vault ? `Azure Key Vault (${vault})` : "Azure Key Vault";
  const { secrets } = options;
  const { hash: planHash, account } = await approveManagedRotation(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    store,
    secrets,
  });
  await requireSameAccount(deps, plugin, connector, account);
  const names = secrets.map((secret) => secret.name);
  const written = await writeManagedSecrets(deps, {
    provider: "azure",
    connector,
    region: target.region,
    store,
    writes: secrets,
    names,
    action: "azure-rotate-secrets",
    hash: planHash,
    detail: (done) => `Rotated ${done.length} secret(s) out-of-band: ${done.join(", ")}`,
    again: await rotationCommand(deps, names),
  });
  return { planHash, written };
}

export interface AzureAdviceItem {
  readonly id: string;
  readonly severity: "info" | "warn";
  readonly title: string;
  readonly detail: string;
  readonly estimatedMonthlySavingsUsd?: number;
}

export async function runAzureAdvise(
  deps: PhaseDeps,
  options: AzurePlanInput = {},
): Promise<readonly AzureAdviceItem[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const items: AzureAdviceItem[] = [];

  if (target.components.network?.config.natGateway === true) {
    items.push({
      id: "azure-avoid-nat-gateway",
      severity: "warn",
      title: "Avoid Azure NAT Gateway fixed monthly cost",
      detail:
        "Azure NAT Gateway adds ~$37/mo fixed cost. Set `--set pins.noNat=true --set network.natGateway=false` unless a static outbound IP is mandatory.",
      estimatedMonthlySavingsUsd: target.components.network.monthlyCostUsd,
    });
  }

  if (target.components.edge?.service === "azure-front-door" && target.preset !== "production-ha") {
    items.push({
      id: "azure-avoid-front-door",
      severity: "warn",
      title: "Avoid Azure Front Door base fee on non-HA plans",
      detail:
        "Azure Front Door Standard adds ~$35/mo base cost. Keep Cloudflare or the built-in HTTPS (`--set pins.noFrontDoor=true`).",
      estimatedMonthlySavingsUsd: target.components.edge.monthlyCostUsd,
    });
  }

  if (
    target.pins.budgetCapUsd !== undefined &&
    plan.cost.monthly.amount > target.pins.budgetCapUsd
  ) {
    items.push({
      id: "azure-over-budget",
      severity: "warn",
      title: "Estimated Azure monthly cost exceeds budget cap",
      detail: `Estimated $${plan.cost.monthly.amount.toFixed(2)}/mo exceeds pinned budget cap of $${target.pins.budgetCapUsd.toFixed(2)}/mo.`,
    });
  }

  if (target.exceptions.length > 0) {
    items.push({
      id: "azure-guardrail-exceptions",
      severity: "warn",
      title: `${target.exceptions.length} active Azure guardrail exception(s)`,
      detail: `Review exceptions: ${target.exceptions.map((e) => `${e.guardrail} (${e.reason})`).join("; ")}.`,
    });
  }

  if (items.length === 0) {
    items.push({
      id: "azure-posture-clean",
      severity: "info",
      title: "Azure cost and security posture looks clean",
      detail: `Azure ${target.preset} (${target.compute}, ${target.region}, ~$${plan.cost.monthly.amount.toFixed(2)}/mo USD) has all default guardrails enabled and no active cost traps.`,
    });
  }

  return items;
}

type AzureDestroyOptions = AzurePlanInput & {
  readonly engine: IacEngine;
  /** Also deletes the app's files, through an approval of their own. */
  readonly deleteData?: boolean;
  /** The place, in words, that the domain leads to again: a move there was undone. */
  readonly backAt?: string;
  /** The app runs elsewhere: what becomes of its bucket then. */
  readonly moved?: MovedAway;
};

interface AzureDestroyResult {
  readonly planSummary: PlanSummary;
  readonly destroyed: boolean;
  /** What stays: the app's files, and the domain's records the user has to delete by hand. */
  readonly recordsLeft: readonly string[];
}

/**
 * `opscrew destroy` for Azure targets (Constitution I & IV): plans a destroy via `IacEngine`,
 * requires `allowDestroy: true` + typed confirmation of `plan.app.name` bound to the destroy
 * plan's SHA-256 hash, and applies only after approval.
 * The domain's records OpsCrew wrote go after the apply succeeded, through their own Cloudflare
 * plan approved with the same typed name (`removeManagedDns`); without Cloudflare they are listed
 * for the user to delete by hand.
 */
export function runAzureDestroy(
  deps: PhaseDeps,
  options: AzureDestroyOptions,
): Promise<AzureDestroyResult> {
  return sayingAtTheEnd(deps, (end) => destroy(deps, options, end));
}

async function destroy(
  phase: PhaseDeps,
  options: AzureDestroyOptions,
  end: RunEnd,
): Promise<AzureDestroyResult> {
  const deps: PhaseDeps = { ...phase, env: azureEngineEnv(phase.env) };
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const planFile = path.join(deps.paths.stateDir, `azure-destroy-${deps.paths.environment}.tfplan`);
  await mkdir(path.dirname(planFile), { recursive: true });

  await options.engine.init(infraDir, { env: deps.env });
  const bucket = await bucketAtDestroy(deps, {
    plan,
    connect: async () => resolveAzureConnector(await loadAzurePlugin(deps, options), deps, options),
    region: target.region,
    engine: options.engine,
    infraDir,
    deleteData: options.deleteData === true,
    moved: options.moved,
    end,
  });
  try {
    const planSummary = await options.engine.plan(bucket.dir, planFile, {
      destroy: true,
      env: bucket.env,
    });
    bucket.check(planSummary);

    if (planSummary.changes.length === 0) {
      return { planSummary, destroyed: false, recordsLeft: await bucket.alone() };
    }
    await requireNoCopies(deps, plan, () => azureDatabase(deps, { ...options, plan }));
    // The outputs that name the domain's records, read before the destroy removes them.
    const outputs = await outputsBeforeDestroy(deps, options.engine, plan);

    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: `Destroy Azure deployment ${plan.app.name} in ${target.region}`,
      details: `Destroys ${planSummary.counts.delete} Azure resource(s) permanently.${bucket.text} Type "${plan.app.name}" to confirm.`,
      planHash: planSummary.planHash,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Azure destroy was not approved (${decision.reason ?? "declined"}). Nothing was deleted.`,
      );
    }
    await deps.approvals.assertApprovedPlan(planSummary.planHash, { allowDestroy: true });
    await bucket.approve();
    await bucket.letGo();
    await forgetDatabaseLogin(deps, plan);

    const applyResult = await options.engine.apply(
      infraDir,
      planFile,
      {
        approvedPlanHash: planSummary.planHash,
        allowDestroy: true,
      },
      { env: deps.env },
    );
    await requireManagedApplySucceeded(deps, {
      provider: "Azure",
      auditPrefix: "azure",
      operation: "destroy",
      appName: plan.app.name,
      planHash: planSummary.planHash,
      result: applyResult,
    });

    deps.reporter.success(`Destroyed Azure deployment ${plan.app.name} in ${target.region}.`);
    // Only now that the resources are gone: the records OpsCrew wrote for them.
    // As `runAzureProvision` wrote them: the `asuid` TXT records and the CNAME to `app_fqdn`, or an
    // A record to `static_ip` for a server, and for a Container App at the zone's root.
    const written = writtenRecords(
      plan,
      outputs,
      {
        validation: "asuid_validation_records",
        type: "TXT",
        hideContent: true,
        address: target.compute === "vm-compose" ? outputs.static_ip : outputs.app_fqdn,
      },
      await notedDomain(deps.paths),
    );
    const staticIp = outputs.static_ip;
    const records = () =>
      removeManagedDns(deps, {
        ...(options.backAt === undefined ? {} : { backAt: options.backAt }),
        plan,
        provider: "Azure",
        ...written,
        ...(written.domain !== undefined &&
        target.compute === "container-apps" &&
        typeof staticIp === "string" &&
        staticIp !== ""
          ? { rootRecord: appRecord(written.domain, staticIp, "Pointed the domain at the app.") }
          : {}),
      });
    const recordsLeft = await endDestroy(deps, records, bucket);
    return { planSummary, destroyed: true, recordsLeft };
  } finally {
    await bucket.close();
  }
}

export async function planAzureRetarget(
  deps: PhaseDeps,
  options: AzurePluginOptions & {
    readonly currentPlan: DeployPlan;
    readonly facts: ProjectFacts;
    readonly preset?: AzurePreset;
    readonly region?: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast";
  },
): Promise<{
  readonly target: AzureTarget;
  readonly estimatedMonthlyUsd: number;
  readonly steps: readonly string[];
}> {
  const plugin = await loadAzurePlugin(deps, options);
  const preset = options.preset ?? "lean";
  const requirements = {
    schemaVersion: 1,
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: {
      amount: Math.max(25, Math.ceil(options.currentPlan.cost.monthly.amount * 2)),
      currency: "USD",
    },
    provider: "azure",
    region: options.region ?? "eu-central",
    uptime: preset === "production-ha" ? "high" : "standard",
    dataCriticality: "important",
    ...(options.currentPlan.dns.domain === undefined
      ? {}
      : { domain: options.currentPlan.dns.domain }),
    dnsProvider: options.currentPlan.dns.provider,
  };
  const designed = plugin.designTarget({
    facts: options.facts,
    requirements,
    preset,
  });
  let target = AzureTargetSchema.parse(designed.target);
  let monthlyUsd = designed.estimatedMonthlyUsd;
  if (options.preset === undefined && target.compute !== "vm-compose") {
    const overridden = plugin.applyOverrides({
      target,
      setFlags: ["compute=vm-compose"],
    });
    target = AzureTargetSchema.parse(overridden.target);
    monthlyUsd = overridden.afterMonthlyUsd;
  }

  return {
    target,
    estimatedMonthlyUsd: monthlyUsd,
    steps: [
      `Install Azure plugin if absent (\`opscrew plugin add azure\`) and authenticate Azure credentials.`,
      `Provision Azure ${target.preset} (${target.compute} in ${target.region}, ~$${monthlyUsd.toFixed(2)}/mo USD) alongside your existing ${options.currentPlan.target.provider} deployment.`,
      `Replicate data / restore latest snapshot into Azure and verify health via \`opscrew verify\`.`,
      `Switch DNS to the Azure endpoint (keep Cloudflare \`asuid\` TXT validation record DNS-only / proxied=false).`,
      `Keep the previous ${options.currentPlan.target.provider} deployment warm until cutover is confirmed, then finish teardown.`,
    ],
  };
}
