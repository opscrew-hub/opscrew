/**
 * Azure operational phases (Feature 038, T3806):
 * status, logs (Log Analytics), verify, drift, backups/restore drills (approval-gated),
 * Key Vault secret rotation (out-of-band), advise, destroy (typed confirmation + hash-bound apply),
 * and retarget --to azure (`vm-compose` bridge).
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
import { addressUrl, readManagedAddress } from "../shared/managed-address";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import { requireManagedAccess } from "../shared/managed-cloud";
import { appRecord } from "../shared/managed-dns";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import {
  type AzurePluginOptions,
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

function azureDbServerName(appName: string, environment: string): string {
  return `opscrew-${appName}-${environment}-db`.slice(0, 63);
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
  const lines = [
    `Azure ${target.preset} (${target.compute}) in ${status.region}: ${status.healthy ? "healthy" : "unhealthy"}`,
    `Compute: ${status.compute.kind} — ${status.compute.status}${status.compute.endpoint === undefined ? "" : ` (${status.compute.endpoint})`}`,
    ...(address === undefined ? [] : [`App address: ${address}`]),
    ...status.services.map(
      (s) =>
        `Service ${s.name} (${s.service}): ${s.status}${s.detail === undefined ? "" : ` — ${s.detail}`}`,
    ),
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
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  const workspaceId =
    options.workspaceId ??
    deps.env.AZURE_LOG_ANALYTICS_WORKSPACE_ID ??
    (await readManagedAddress(deps, plan, ["log_analytics_workspace_id"], options.engine));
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
  deps: PhaseDeps,
  options: AzurePlanInput & {
    readonly engine: IacEngine;
    readonly githubRepo: string;
  },
): Promise<DriftReport> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  /** The files with the domain bound or not: provision binds it once its records are in DNS. */
  const render = (rendered: AzureTarget) =>
    plugin.renderHcl({
      appName: plan.app.name,
      environment: deps.paths.environment,
      target: rendered,
      ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
      dnsProvider: plan.dns.provider,
      githubRepo: options.githubRepo,
      branch: plan.cicd.branch,
      containerPort: requireWebProcess(plan, "the Azure render").port,
      secretNames: plan.app.env.filter((v) => v.secret).map((v) => v.name),
      ...managedRenderInputs(plan),
    });

  await requireManagedAccess(deps, plugin, resolveAzureConnector(plugin, deps, options));
  return managedDrift(deps, {
    plan,
    engine: options.engine,
    renders: [
      render(target),
      render(withBinding(target, false)),
      render(withBinding(target, true)),
    ],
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
    identifierPrefix: azureDbServerName(plan.app.name, deps.paths.environment),
  });
}

export async function runAzureSnapshotTake(
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly instanceId?: string; readonly snapshotId?: string } = {},
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAzurePlugin(deps, options);
  const connector = resolveAzureConnector(plugin, deps, options);
  const dbComponent = target.components.database;
  if (dbComponent === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Azure plan for ${plan.app.name} has no managed database component to snapshot.`,
    );
  }
  const stamp = deps.clock
    .now()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
    .toLowerCase();
  const dbId = azureDbServerName(plan.app.name, deps.paths.environment);
  return connector.takeSnapshot({
    region: target.region,
    service: dbComponent.service,
    instanceId: options.instanceId ?? dbId,
    snapshotId: options.snapshotId ?? `${dbId}-${stamp}`,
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
  const dbId = azureDbServerName(plan.app.name, deps.paths.environment);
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

  const canonical = JSON.stringify({
    app: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    secrets: [...options.secrets]
      .map((s) => ({ store: s.store, name: s.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
  const planHash = createHash("sha256").update(canonical).digest("hex");

  const decision = await deps.approvals.request({
    kind: "remote-exec",
    title: `Rotate ${options.secrets.length} Azure Key Vault secret(s) for ${plan.app.name} (${target.region})`,
    details: `Out-of-band update in Azure Key Vault: ${options.secrets.map((s) => s.name).join(", ")}`,
    planHash,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `Azure secret rotation was not approved (${decision.reason ?? "declined"}). Nothing was rotated.`,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);

  const res = await connector.writeSecrets({
    region: target.region,
    secrets: options.secrets,
  });
  await deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "secret-set",
    actor: "opscrew",
    action: "azure-rotate-secrets",
    target: planHash,
    decision: "allow",
    detail: `Rotated ${res.written.length} secret(s) out-of-band: ${res.written.join(", ")}`,
  });
  return { planHash, written: res.written };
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
        "Azure Front Door Standard adds ~$35/mo base cost. Keep Cloudflare or built-in Container Apps TLS (`--set pins.noFrontDoor=true`).",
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
  deps: PhaseDeps,
  options: AzurePlanInput & { readonly engine: IacEngine },
): Promise<{
  readonly planSummary: PlanSummary;
  readonly destroyed: boolean;
  /** The domain's records OpsCrew could not delete, for the user to delete by hand. */
  readonly recordsLeft: readonly string[];
}> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const planFile = path.join(deps.paths.stateDir, `azure-destroy-${deps.paths.environment}.tfplan`);
  await mkdir(path.dirname(planFile), { recursive: true });

  await options.engine.init(infraDir, { env: deps.env });
  const planSummary = await options.engine.plan(infraDir, planFile, {
    destroy: true,
    env: deps.env,
  });

  if (planSummary.changes.length === 0) {
    deps.reporter.info("No Azure resources to destroy.");
    return { planSummary, destroyed: false, recordsLeft: [] };
  }
  // The outputs that name the domain's records, read before the destroy removes them.
  const outputs = await outputsBeforeDestroy(deps, options.engine, plan);

  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: `Destroy Azure deployment ${plan.app.name} in ${target.region}`,
    details: `Destroys ${planSummary.counts.delete} Azure resource(s) permanently. Type "${plan.app.name}" to confirm.`,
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
  // As `runAzureProvision` wrote them: the `asuid` TXT records and the CNAME to `app_fqdn`, or,
  // at the zone's root, a Container App's A record to `static_ip`.
  const written = writtenRecords(plan, outputs, {
    validation: "asuid_validation_records",
    type: "TXT",
    hideContent: true,
    address: outputs.app_fqdn,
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
  return { planSummary, destroyed: true, recordsLeft: left === undefined ? [] : [left] };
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
