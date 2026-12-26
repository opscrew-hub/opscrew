/**
 * GCP operational phases (Feature 039, T3906):
 * status, logs (Cloud Logging), verify, drift, Cloud SQL backups & approval-gated restore drills,
 * out-of-band Secret Manager rotation, advise, typed destroy confirmation, and `planGcpRetarget`.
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
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type GcpPreset,
  type GcpTarget,
  GcpTargetSchema,
  type ProjectFacts,
  readArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedRenderInputs } from "../design/managed-php";
import { managedDrift } from "../drift/managed";
import type { DriftReport } from "../drift/types";
import { commandFlags } from "../environments/choice";
import {
  forgetDatabaseLogin,
  managedStoreNames,
  sharedKeysLeft,
} from "../provision/managed-values";
import { storageKeyVariables } from "../shared/cloud-bucket";
import {
  appBucketName,
  bucketAtDestroy,
  bucketStatusLines,
  endDestroy,
  type MovedAway,
  spareKeysText,
} from "../shared/cloud-bucket-life";
import { cloudWorkerAndJobNames, cloudWorkersAndJobs, namesBeside } from "../shared/cloud-jobs";
import { dataTaskInput } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { addressUrl, readManagedAddress } from "../shared/managed-address";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  approveManagedRotation,
  beforeChanges,
  type ManagedAppAt,
  type ManagedDatabaseAt,
  previousOutputs,
  requireManagedAccess,
  requireSameAccount,
  rotationCommand,
  takeManagedSnapshot,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import { notedDomain } from "../shared/managed-dns-left";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { requireNoCopies } from "../snapshot/cloud-copy";
import { fileRulesRenders } from "../snapshot/cloud-files-rules";
import { fileKeyPlace, holdFileKeys, readFileKeys, requireNoOtherRun } from "./file-key";
import {
  type GcpPluginOptions,
  loadGcpPlugin,
  requireGcpTarget,
  resolveGcpConnector,
} from "./loader";
import { gcpSecretId, requireOwnSecrets, withOwnProject } from "./project";
import { reservedByUser } from "./server-address";

export interface GcpPlanInput extends GcpPluginOptions {
  readonly plan?: DeployPlan;
}

async function resolvePlanAndTarget(
  deps: PhaseDeps,
  options: GcpPlanInput,
): Promise<{ plan: DeployPlan; target: GcpTarget }> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireGcpTarget(plan);
  return { plan, target };
}

/** The app's service or instance, named as the rendered files name it (49 characters at most). */
function gcpServiceName(appName: string, environment: string): string {
  const raw = `opscrew-${appName}-${environment}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (raw.length <= 49) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${raw.slice(0, 42).replace(/-+$/g, "")}-${suffix}`;
}

function gcpDbInstanceName(appName: string, environment: string): string {
  return `${gcpServiceName(appName, environment)}-db`;
}

/** The outputs that hold the app's address, in order. */
const ADDRESS_OUTPUTS = ["alb_ip", "app_endpoint"];

/** Where the key of the app's bucket is, as the state on this computer says. */
async function keyPlace(
  deps: PhaseDeps,
  plan: DeployPlan,
  connector: ManagedCloudConnector,
  engine: IacEngine,
) {
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const outputs = await previousOutputs(engine, infraDir, deps.env);
  const { region } = requireGcpTarget(plan);
  return fileKeyPlace(deps, { plan, connector, region, outputs });
}

/** The keys of the app's bucket that a stopped run left at Google, for `opscrew status`. */
async function spareFileKeys(
  deps: PhaseDeps,
  plan: DeployPlan,
  connector: ManagedCloudConnector,
  engine: IacEngine | undefined,
): Promise<string[]> {
  if (engine === undefined) return [];
  const place = await keyPlace(deps, plan, connector, engine);
  if (place === undefined) return [];
  const { unfinished, older } = await readFileKeys(deps, place);
  const { root, environment, app } = deps.paths;
  const rotate = `opscrew rotate storage${await commandFlags(root, environment, app)}`;
  return spareKeysText([...older, ...unfinished], rotate);
}

/** `opscrew status` for Google Cloud targets: compute health, the app's address and managed services. */
export async function runGcpStatus(
  deps: PhaseDeps,
  options: GcpPlanInput & { readonly engine?: IacEngine } = {},
): Promise<{ status: ManagedCloudStatusSummary; lines: string[]; address?: string }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  const connector = resolveGcpConnector(plugin, own, options);
  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    ...namesBeside(plan),
  });
  const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
  const files = await bucketStatusLines(deps, { plan, connector, region: target.region }, () =>
    spareFileKeys(own, plan, connector, options.engine),
  );
  const lines = [
    `GCP ${target.preset} (${target.compute}) in ${status.region}: ${status.healthy ? "healthy" : "unhealthy"}`,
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

export async function runGcpLogs(
  deps: PhaseDeps,
  options: GcpPlanInput & {
    readonly serviceName?: string;
    readonly engine?: IacEngine;
    readonly since?: Date;
    readonly limit?: number;
    readonly filterPattern?: string;
  } = {},
): Promise<{ serviceName: string; lines: readonly ManagedCloudLogLine[] }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  const connector = resolveGcpConnector(plugin, own, options);
  const { environment } = deps.paths;
  const serviceName = options.serviceName ?? gcpServiceName(plan.app.name, environment);
  const beside = namesBeside(plan);
  const lines = await connector.readLogs({
    logGroup: serviceName,
    region: target.region,
    computeKind: target.compute,
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.filterPattern === undefined ? {} : { filterPattern: options.filterPattern }),
    ...(beside.workers === undefined && beside.jobs === undefined
      ? {}
      : { beside: { appName: plan.app.name, environment, ...beside } }),
  });
  return { serviceName, lines };
}

/**
 * `opscrew verify` for Google Cloud targets: checks credentials, compute health and the app over
 * HTTP(S): at `url`, else the compute's endpoint, the domain, or the app's address.
 */
export async function runGcpVerify(
  deps: PhaseDeps,
  options: GcpPlanInput & { readonly url?: string; readonly engine?: IacEngine } = {},
): Promise<{
  readonly ok: boolean;
  readonly checks: readonly {
    readonly id: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
}> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  const connector = resolveGcpConnector(plugin, own, options);
  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  const identity = await connector.verifyCredentials();
  checks.push({
    id: "gcp-credentials",
    ok: identity.ok,
    detail: identity.ok
      ? `Authenticated to GCP project ${identity.accountId ?? "unknown"}`
      : deps.redactor.redact(identity.error ?? "GCP authentication failed"),
  });
  if (!identity.ok) return { ok: false, checks };

  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    ...namesBeside(plan),
  });
  checks.push({
    id: "gcp-compute",
    ok: status.healthy,
    detail: `${status.compute.kind}: ${status.compute.status}`,
  });

  const healthPath = requireWebProcess(plan, "Google Cloud verify").healthPath;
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
        : addressUrl(address, healthPath, "http"));
  if (probeUrl !== undefined) {
    try {
      const response = await deps.fetch(probeUrl, { method: "GET" });
      checks.push({
        id: "gcp-https-endpoint",
        ok: response.status >= 200 && response.status < 400,
        detail: `${probeUrl} responded HTTP ${response.status}`,
      });
    } catch (error) {
      checks.push({
        id: "gcp-https-endpoint",
        ok: false,
        detail: deps.redactor.redact(
          `${probeUrl} probe failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      });
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** `opscrew drift` for Google Cloud targets: the infrastructure files as provision renders them, then {@link managedDrift}. */
export async function runGcpDrift(
  deps: PhaseDeps,
  options: GcpPlanInput & {
    readonly engine: IacEngine;
    readonly githubRepo: string;
  },
): Promise<DriftReport> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const { port } = requireWebProcess(plan, "the Google Cloud render");
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  const connector = resolveGcpConnector(plugin, own, options);
  await requireManagedAccess(own, plugin, connector);
  const secretNames = [
    ...(await managedStoreNames(deps, plan, connector, target.region)),
    ...(await sharedKeysLeft(deps, plan, connector, target.region)),
  ];
  const hclInput = {
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    branch: plan.cicd.branch,
    containerPort: port,
    ...dataTaskInput(plugin, target),
    ...(secretNames.length > 0 ? { secretNames } : {}),
    ...managedRenderInputs(plan),
    ...cloudWorkersAndJobs(plan),
  };

  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const outputs = await previousOutputs(options.engine, infraDir, own.env);
  const database = await deployedDatabaseInput(own, {
    plan,
    connector,
    engine: options.engine,
    infraDir,
    outputs,
  });
  const onServer = target.compute === "compute-engine";
  const reservedAs = onServer ? await reservedByUser(infraDir) : undefined;
  // The second as provision writes them while it can't reserve the server's address.
  const addresses = [
    reservedAs === undefined ? {} : { serverAddressReservedAs: reservedAs },
    ...(onServer ? [{ serverAddressUnknown: true }] : []),
  ];
  const bucket = await appBucketName(deps.paths, plan);
  return managedDrift(own, {
    plan,
    engine: options.engine,
    at: await gcpApp(deps, options),
    renders: addresses.flatMap((address) =>
      fileRulesRenders(target, outputs, bucket).map((rules) =>
        plugin.renderHcl({ ...hclInput, ...address, ...rules, ...database }),
      ),
    ),
  });
}

export async function runGcpSnapshotList(
  deps: PhaseDeps,
  options: GcpPlanInput & { readonly engine?: IacEngine } = {},
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  const connector = resolveGcpConnector(plugin, own, options);
  return connector.listSnapshots({
    region: target.region,
    identifierPrefix: gcpDbInstanceName(plan.app.name, deps.paths.environment),
    ...(target.components.database?.service === undefined
      ? {}
      : { service: target.components.database.service }),
  });
}

export async function runGcpSnapshotTake(
  deps: PhaseDeps,
  options: GcpPlanInput & {
    readonly instanceId?: string;
    readonly snapshotId?: string;
    readonly engine?: IacEngine;
  } = {},
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine, true);
  const connector = resolveGcpConnector(plugin, own, options);
  return takeManagedSnapshot(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    instanceId: options.instanceId ?? gcpDbInstanceName(plan.app.name, deps.paths.environment),
    ...(options.snapshotId === undefined ? {} : { snapshotId: options.snapshotId }),
  });
}

/** The app with its workers and scheduled jobs, for what starts and stops it. */
export async function gcpApp(
  deps: PhaseDeps,
  options: GcpPlanInput & { readonly engine?: IacEngine } = {},
): Promise<ManagedAppAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine);
  return {
    plugin,
    connector: resolveGcpConnector(plugin, own, options),
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
  };
}

/** The app's Cloud SQL instance, for what OpsCrew does with its backups. */
export async function gcpDatabase(
  deps: PhaseDeps,
  options: GcpPlanInput & { readonly engine?: IacEngine } = {},
): Promise<ManagedDatabaseAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine, true);
  return {
    plugin,
    connector: resolveGcpConnector(plugin, own, options),
    region: target.region,
    service: target.components.database?.service ?? "cloud-sql-postgres",
    instance: gcpDbInstanceName(plan.app.name, deps.paths.environment),
  };
}

export async function runGcpRotateSecrets(
  deps: PhaseDeps,
  options: GcpPlanInput & {
    readonly secrets: readonly ManagedCloudSecretWrite[];
    readonly engine?: IacEngine;
  },
): Promise<{ readonly planHash: string; readonly written: readonly string[] }> {
  if (options.secrets.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "At least one secret must be specified to rotate.");
  }
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadGcpPlugin(deps, options);
  const own = await withOwnProject(deps, plan, options.engine, true);
  const connector = resolveGcpConnector(plugin, own, options);

  const store = "Google Cloud's Secret Manager";
  const { secrets } = options;
  await requireOwnSecrets(
    deps,
    plan,
    secrets.map((secret) => secret.name),
    options.engine,
  );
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
    provider: "gcp",
    connector,
    region: target.region,
    store,
    writes: secrets.map((secret) => ({
      ...secret,
      name: gcpSecretId(plan.app.name, deps.paths.environment, secret.name),
    })),
    names,
    action: "gcp-rotate-secrets",
    hash: planHash,
    detail: (done) => `Rotated ${done.length} secret(s) out-of-band: ${done.join(", ")}`,
    again: await rotationCommand(deps, names),
  });
  return { planHash, written };
}

export interface GcpAdviceItem {
  readonly id: string;
  readonly severity: "info" | "warn";
  readonly title: string;
  readonly detail: string;
  readonly estimatedMonthlySavingsUsd?: number;
}

export async function runGcpAdvise(
  deps: PhaseDeps,
  options: GcpPlanInput = {},
): Promise<readonly GcpAdviceItem[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const items: GcpAdviceItem[] = [];

  if (target.components.network?.config.cloudNat === true) {
    items.push({
      id: "gcp-avoid-cloud-nat",
      severity: "warn",
      title: "Avoid Cloud NAT gateway & per-GiB charges",
      detail:
        "Use Direct VPC Egress (PRIVATE_RANGES_ONLY) with `--set pins.noNat=true --set network.cloudNat=false` unless a static outbound IP is required.",
      estimatedMonthlySavingsUsd: target.components.network.monthlyCostUsd,
    });
  }
  if (target.components.database?.config.tier === "db-f1-micro" && target.preset !== "lean") {
    items.push({
      id: "gcp-cloudsql-sla",
      severity: "warn",
      title: "Cloud SQL db-f1-micro has no uptime SLA",
      detail: "Upgrade to db-custom-1-3840 (~$52/mo) for production SLA.",
    });
  }
  if (items.length === 0) {
    items.push({
      id: "gcp-posture-clean",
      severity: "info",
      title: "Google Cloud cost and security posture looks clean",
      detail: `GCP ${target.preset} (${target.compute}, ${target.region}, ~$${plan.cost.monthly.amount.toFixed(2)}/mo USD) has all default guardrails enabled.`,
    });
  }
  return items;
}

type GcpDestroyOptions = GcpPlanInput & {
  readonly engine: IacEngine;
  /** Also deletes the app's files, through an approval of their own. */
  readonly deleteData?: boolean;
  /** The place, in words, that the domain leads to again: a move there was undone. */
  readonly backAt?: string;
  /** The app runs elsewhere: what becomes of its bucket then. */
  readonly moved?: MovedAway;
};

interface GcpDestroyResult {
  readonly planSummary: PlanSummary;
  readonly destroyed: boolean;
  /** What stays: the app's files, and the domain's records the user has to delete by hand. */
  readonly recordsLeft: readonly string[];
}

/**
 * `opscrew destroy` for Google Cloud targets (Constitution I & IV): plans a destroy via `IacEngine`,
 * requires `allowDestroy: true` + typed confirmation of `plan.app.name` bound to the destroy
 * plan's SHA-256 hash, and applies only after approval.
 * The domain's records OpsCrew wrote go after the apply succeeded, through their own Cloudflare
 * plan approved with the same typed name (`removeManagedDns`); without Cloudflare they are listed
 * for the user to delete by hand.
 */
export function runGcpDestroy(
  deps: PhaseDeps,
  options: GcpDestroyOptions,
): Promise<GcpDestroyResult> {
  return sayingAtTheEnd(deps, (end) => destroy(deps, options, end));
}

async function destroy(
  deps: PhaseDeps,
  options: GcpDestroyOptions,
  end: RunEnd,
): Promise<GcpDestroyResult> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const planFile = path.join(deps.paths.stateDir, `gcp-destroy-${deps.paths.environment}.tfplan`);
  await mkdir(path.dirname(planFile), { recursive: true });

  await options.engine.init(infraDir, { env: deps.env });
  const connect = async () =>
    resolveGcpConnector(
      await loadGcpPlugin(deps, options),
      await withOwnProject(deps, plan, options.engine, true),
      options,
    );
  const { root, environment, app } = deps.paths;
  const again =
    options.moved?.command ??
    `opscrew destroy${await commandFlags(root, environment, app)}${options.deleteData === true ? " --delete-data" : ""}`;
  // A run that gives the app another key would go on beside the destroy, and end with neither.
  const keys =
    storageKeyVariables(plan) === undefined
      ? undefined
      : await beforeChanges(deps, async () => {
          const place = await keyPlace(deps, plan, await connect(), options.engine);
          if (place !== undefined) await requireNoOtherRun(place, again);
          return place;
        });
  const bucket = await bucketAtDestroy(deps, {
    plan,
    connect,
    region: target.region,
    engine: options.engine,
    infraDir,
    deleteData: options.deleteData === true,
    moved: options.moved,
    end,
  });
  let release = async (): Promise<void> => undefined;
  try {
    const planSummary = await options.engine.plan(bucket.dir, planFile, {
      destroy: true,
      env: bucket.env,
    });
    bucket.check(planSummary);
    if (planSummary.changes.length === 0) {
      return { planSummary, destroyed: false, recordsLeft: await bucket.alone() };
    }
    await requireNoCopies(deps, plan, () => gcpDatabase(deps, { ...options, plan }));
    // The outputs that name the domain's records, read before the destroy removes them.
    const outputs = await outputsBeforeDestroy(deps, options.engine, plan);
    const reservedAs = await reservedByUser(infraDir);
    const stays =
      reservedAs === undefined
        ? ""
        : `Your reserved address ${reservedAs} stays, and Google Cloud charges for it while no server uses it: delete it there if you don't need it.`;

    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: `Destroy GCP deployment ${plan.app.name} in ${target.region}`,
      details: `Destroys ${planSummary.counts.delete} GCP resource(s) permanently.${stays === "" ? "" : ` ${stays}`}${bucket.text} Type "${plan.app.name}" to confirm.`,
      planHash: planSummary.planHash,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `GCP destroy was not approved (${decision.reason ?? "declined"}). Nothing was deleted.`,
      );
    }
    await deps.approvals.assertApprovedPlan(planSummary.planHash, { allowDestroy: true });
    await bucket.approve();
    release = await beforeChanges(deps, () => holdFileKeys(keys, again));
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
      provider: "Google Cloud",
      auditPrefix: "gcp",
      operation: "destroy",
      appName: plan.app.name,
      planHash: planSummary.planHash,
      result: applyResult,
    });

    deps.reporter.success(`Destroyed GCP deployment ${plan.app.name} in ${target.region}.`);
    if (stays !== "") deps.reporter.info(stays);
    // Only now that the resources are gone: the records OpsCrew wrote for them.
    // As `runGcpProvision` wrote them: the DNS authorization CNAME, and the record to the global
    // load balancer's IP (`alb_ip`), else a Compute Engine server's (`app_endpoint`).
    const written = writtenRecords(
      plan,
      outputs,
      {
        validation: "acme_validation_records",
        type: "CNAME",
        address:
          typeof outputs.alb_ip === "string"
            ? outputs.alb_ip
            : target.compute === "compute-engine"
              ? outputs.app_endpoint
              : undefined,
      },
      await notedDomain(deps.paths),
    );
    const records = () =>
      removeManagedDns(deps, {
        ...(options.backAt === undefined ? {} : { backAt: options.backAt }),
        plan,
        provider: "Google Cloud",
        ...written,
      });
    const recordsLeft = await endDestroy(deps, records, bucket);
    return { planSummary, destroyed: true, recordsLeft };
  } finally {
    await release();
    await bucket.close();
  }
}

export async function planGcpRetarget(
  deps: PhaseDeps,
  options: GcpPluginOptions & {
    readonly currentPlan: DeployPlan;
    readonly facts: ProjectFacts;
    readonly preset?: GcpPreset;
    readonly region?: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast";
  },
): Promise<{
  readonly target: GcpTarget;
  readonly estimatedMonthlyUsd: number;
  readonly steps: readonly string[];
}> {
  const plugin = await loadGcpPlugin(deps, options);
  const preset = options.preset ?? "lean";
  const requirements = {
    schemaVersion: 1,
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: {
      amount: Math.max(25, Math.ceil(options.currentPlan.cost.monthly.amount * 2)),
      currency: "USD",
    },
    provider: "gcp",
    region: options.region ?? "us-east",
    uptime: preset === "production-ha" ? "high" : "standard",
    dataCriticality: "important",
    ...(options.currentPlan.dns.domain === undefined
      ? {}
      : { domain: options.currentPlan.dns.domain }),
    dnsProvider: options.currentPlan.dns.provider,
  };
  const designed = plugin.designTarget({ facts: options.facts, requirements, preset });
  let target = GcpTargetSchema.parse(designed.target);
  let monthlyUsd = designed.estimatedMonthlyUsd;
  if (options.preset === undefined && target.compute !== "compute-engine") {
    const overridden = plugin.applyOverrides({ target, setFlags: ["compute=compute-engine"] });
    target = GcpTargetSchema.parse(overridden.target);
    monthlyUsd = overridden.afterMonthlyUsd;
  }

  return {
    target,
    estimatedMonthlyUsd: monthlyUsd,
    steps: [
      `Authenticate with Google Cloud.`,
      `Provision GCP ${target.preset} (${target.compute} in ${target.region}, ~$${monthlyUsd.toFixed(2)}/mo USD) alongside your existing ${options.currentPlan.target.provider} deployment.`,
      `Replicate data / restore latest backup into GCP and verify health via \`opscrew verify\`.`,
      `Switch DNS to GCP (keep Cloudflare \`_acme-challenge\` CNAME records DNS-only / proxied=false when using Certificate Manager).`,
      `Keep the previous ${options.currentPlan.target.provider} deployment warm until cutover is confirmed, then finish teardown.`,
    ],
  };
}
