/**
 * Azure operational phases (Feature 038, T3806):
 * status, logs (Log Analytics), verify, drift, backups/restore drills (approval-gated),
 * Key Vault secret rotation (out-of-band), advise, destroy (typed confirmation + hash-bound apply),
 * and `planAzureRetarget`, which no command uses: `opscrew retarget` refuses Azure (issue #531).
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudLogLine,
  ManagedCloudRestoreDrillResult,
  ManagedCloudSecretWrite,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  PlanSummary,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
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
import { appBucketName, bucketAtDestroy, bucketStatusLines } from "../shared/cloud-bucket-life";
import { dataTaskInput } from "../shared/data-task";
import { addressUrl, readManagedAddress, readOwnId } from "../shared/managed-address";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  approveManagedRotation,
  previousOutputs,
  requireManagedAccess,
  requireSameAccount,
  rotationCommand,
  takeManagedSnapshot,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import { appRecord } from "../shared/managed-dns";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import { nothingToDestroy } from "../shared/managed-place";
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
  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
  });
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
  } = {},
): Promise<{ workspaceId: string; lines: readonly ManagedCloudLogLine[] }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  if (target.compute === "vm-compose") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew can't read the logs of an app on a virtual machine at Azure yet: they stay on the server.",
      {
        hint: "In the Azure portal, open the server's Run command, choose RunShellScript and run `docker logs --tail 100 opscrew-app-1`.",
      },
    );
  }
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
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

  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
  });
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
  },
): Promise<DriftReport> {
  const deps: PhaseDeps = { ...phase, env: azureEngineEnv(phase.env) };
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const { port } = requireWebProcess(plan, "the Azure render");
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  await requireManagedAccess(deps, plugin, connector);
  const secretNames = await managedStoreNames(deps, plan, connector, target.region);
  /** The files with the domain bound or not: provision binds it once its records are in DNS. */
  const render = (rendered: AzureTarget, rules: FileRulesInput) =>
    plugin.renderHcl({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
      dnsProvider: plan.dns.provider,
      githubRepo: options.githubRepo,
      branch: plan.cicd.branch,
      containerPort: port,
      ...dataTaskInput(plugin, target),
      secretNames,
      ...managedRenderInputs(plan),
      ...rules,
    });

  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const outputs = await previousOutputs(options.engine, infraDir, deps.env);
  const kept = await appBucketName(deps.paths, plan);
  const renders = [target, withBinding(target, false), withBinding(target, true)].flatMap((one) =>
    fileRulesRenders(target, outputs, kept).map((rules) => render(one, rules)),
  );
  return managedDrift(deps, { plan, engine: options.engine, renders });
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

/**
 * Runs an isolated private PITR restore drill for Azure Flexible Server (ADR 0034).
 * Always enforces SHA-256 plan-hash approval via `ApprovalGate`: either a fresh per-run approval
 * or a pre-installed scheduled standing approval verified by `standingApprovalHash`.
 */
export function azureStandingRestoreDrillHash(input: {
  readonly app: string;
  readonly environment: string;
  readonly region: string;
  readonly drillInstanceId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        action: "azure-restore-drill-standing",
        app: input.app,
        environment: input.environment,
        region: input.region,
        drillInstanceId: input.drillInstanceId,
      }),
    )
    .digest("hex");
}

export async function runAzureRestoreDrill(
  deps: PhaseDeps,
  options: AzurePlanInput & {
    readonly snapshotId?: string;
    readonly drillInstanceId?: string;
    readonly delegatedSubnetId?: string;
    readonly standingApprovalHash?: string;
  },
): Promise<ManagedCloudRestoreDrillResult> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  const dbComponent = target.components.database;
  const dbId = azureDbServerName(deps, plan);
  const defaultDrillId = `${dbId}-drill`;
  const drillInstanceId = options.drillInstanceId ?? defaultDrillId;

  if (drillInstanceId === dbId || !drillInstanceId.endsWith("-drill")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused Azure restore drill: drillInstanceId "${drillInstanceId}" must differ from source server "${dbId}" and end with "-drill".`,
    );
  }

  let snapshotId = options.snapshotId;

  if (options.standingApprovalHash !== undefined) {
    if (options.drillInstanceId !== undefined && options.drillInstanceId !== defaultDrillId) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Scheduled standing restore drill cannot override drillInstanceId (expected "${defaultDrillId}").`,
      );
    }
    const expectedHash = azureStandingRestoreDrillHash({
      app: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      drillInstanceId: defaultDrillId,
    });
    if (options.standingApprovalHash !== expectedHash) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        "Standing restore-drill approval hash does not match this app, environment, region, and fixed throwaway drill server (ADR 0034).",
      );
    }
    await deps.approvals.assertApprovedRemoteExec(expectedHash);
    const latestList = await connector.listSnapshots({
      region: target.region,
      identifierPrefix: dbId,
      ...(dbComponent?.service === undefined ? {} : { service: dbComponent.service }),
    });
    const latest = latestList[0];
    if (latest === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `No Azure Flexible Server backup found for ${dbId}; cannot run scheduled restore drill.`,
      );
    }
    snapshotId = latest.createdAt;
  } else {
    if (!snapshotId) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "snapshotId is required for an interactive Azure restore drill.",
      );
    }
    const drillHash = createHash("sha256")
      .update(
        JSON.stringify({
          action: "azure-restore-drill",
          app: plan.app.name,
          environment: deps.paths.environment,
          region: target.region,
          snapshotId,
          drillInstanceId,
          delegatedSubnetId: options.delegatedSubnetId ?? null,
        }),
      )
      .digest("hex");
    const decision = await deps.approvals.request({
      kind: "remote-exec",
      title: `Run isolated Azure PITR restore drill for ${plan.app.name} (${snapshotId})`,
      details: `Restores point-in-time backup ${snapshotId} into private throwaway Flexible Server ${drillInstanceId} (publicNetworkAccess=Disabled), verifies Ready, and deletes it.`,
      planHash: drillHash,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        `Azure restore drill was not approved (${decision.reason ?? "declined"}).`,
      );
    }
    await deps.approvals.assertApprovedRemoteExec(drillHash);
  }

  return connector.runRestoreDrill({
    region: target.region,
    snapshotId,
    service: dbComponent?.service ?? "flexible-postgres",
    drillInstanceId,
    ...(options.delegatedSubnetId === undefined
      ? {}
      : { dbSubnetGroupName: options.delegatedSubnetId }),
  });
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

/**
 * `opscrew destroy` for Azure targets (Constitution I & IV): plans a destroy via `IacEngine`,
 * requires `allowDestroy: true` + typed confirmation of `plan.app.name` bound to the destroy
 * plan's SHA-256 hash, and applies only after approval.
 * The domain's records OpsCrew wrote go after the apply succeeded, through their own Cloudflare
 * plan approved with the same typed name (`removeManagedDns`); without Cloudflare they are listed
 * for the user to delete by hand.
 */
export async function runAzureDestroy(
  phase: PhaseDeps,
  options: AzurePlanInput & {
    readonly engine: IacEngine;
    /** Also deletes the app's files, through an approval of their own. */
    readonly deleteData?: boolean;
  },
): Promise<{
  readonly planSummary: PlanSummary;
  readonly destroyed: boolean;
  /** What stays: the app's files, and the domain's records the user has to delete by hand. */
  readonly recordsLeft: readonly string[];
}> {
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
  });
  try {
    const planSummary = await options.engine.plan(bucket.dir, planFile, {
      destroy: true,
      env: bucket.env,
    });

    if (planSummary.changes.length === 0) {
      // Only the bucket may be left of the app.
      if (!bucket.deletes) await nothingToDestroy(deps, plan);
      await bucket.approve();
      await bucket.letGo();
      return { planSummary, destroyed: false, recordsLeft: await bucket.finish() };
    }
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
    const written = writtenRecords(plan, outputs, {
      validation: "asuid_validation_records",
      type: "TXT",
      hideContent: true,
      address: target.compute === "vm-compose" ? outputs.static_ip : outputs.app_fqdn,
    });
    const staticIp = outputs.static_ip;
    const { left } = await removeManagedDns(deps, {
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
    return {
      planSummary,
      destroyed: true,
      recordsLeft: [...(left === undefined ? [] : [left]), ...(await bucket.finish())],
    };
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
