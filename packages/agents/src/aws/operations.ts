/**
 * AWS operational phases (Feature 034, T3409):
 * status, logs (CloudWatch), verify, drift, snapshot/restore drills, rotate (out-of-band),
 * advise, destroy (typed confirmation + hash-bound apply), and `planAwsRetarget`, which no command
 * uses: `opscrew retarget` refuses AWS (issue #531).
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudLogLine,
  ManagedCloudRestoreDrillResult,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  PlanSummary,
} from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  type AwsPreset,
  type AwsTarget,
  AwsTargetSchema,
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
import { writePlanIfChanged } from "../shared";
import { appBucketName, bucketAtDestroy, bucketStatusLines } from "../shared/cloud-bucket-life";
import { dataTaskInput } from "../shared/data-task";
import { addressUrl, readManagedAddress } from "../shared/managed-address";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  approveManagedRotation,
  requireManagedAccess,
  requireSameAccount,
  rotationCommand,
  takeManagedSnapshot,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import { nothingToDestroy } from "../shared/managed-place";
import { isWordPressSite } from "../shared/wordpress-site";
import { fileRulesRenders } from "../snapshot/cloud-files-rules";
import {
  type AwsPluginOptions,
  loadAwsPlugin,
  requireAwsTarget,
  resolveAwsConnector,
} from "./loader";
import {
  type AwsAppSecretValue,
  awsAppImage,
  awsBundleValues,
  awsSecretBundleName,
  awsSecretNames,
  awsSecretsBundled,
  awsSecretWrites,
  awsStoreReader,
  awsWorkers,
  OIDC_PROVIDER_ADDRESS,
  oidcProviderInState,
  probeRenderInputs,
  proxyRanges,
  webAllowedCidrs,
} from "./provision";

export interface AwsPlanInput extends AwsPluginOptions {
  readonly plan?: DeployPlan;
}

async function resolvePlanAndTarget(
  deps: PhaseDeps,
  options: AwsPlanInput,
): Promise<{ plan: DeployPlan; target: AwsTarget }> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireAwsTarget(plan);
  return { plan, target };
}

/** The outputs that hold the app's address: the load balancer's DNS name, or the compute's. */
const ADDRESS_OUTPUTS = ["app_endpoint"];

/** The connector reads the state of ECS alone; for the rest it knows only that the login works. */
function readsCompute(target: AwsTarget): boolean {
  return target.compute === "ecs-fargate" || target.compute === "ecs-ec2";
}

/**
 * `opscrew status` for AWS targets: compute health, the app's address (`app_endpoint`), managed
 * services, and CloudWatch alarms.
 */
export async function runAwsStatus(
  deps: PhaseDeps,
  options: AwsPlanInput & { readonly engine?: IacEngine } = {},
): Promise<{
  /** Absent for a compute whose own state the connector doesn't read. */
  status?: ManagedCloudStatusSummary;
  lines: string[];
  address?: string;
}> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const files = await bucketStatusLines(deps, { plan, connector, region: target.region });
  if (!readsCompute(target)) {
    await requireManagedAccess(deps, plugin, connector);
    const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
    const lines = [
      `AWS ${target.preset} (${target.compute}) in ${target.region}: your AWS access works. OpsCrew doesn't read whether this compute runs; \`opscrew verify\` checks that the app answers.`,
      ...(address === undefined ? [] : [`App address: ${address}`]),
      ...files,
    ].map((line) => deps.redactor.redact(line));
    return { lines, ...(address === undefined ? {} : { address }) };
  }
  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    workers: awsWorkers(plan).map((worker) => worker.name),
  });
  const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
  const lines = [
    `AWS ${target.preset} (${target.compute}) in ${status.region}: ${status.healthy ? "healthy" : "unhealthy"}`,
    ...(address === undefined ? [] : [`App address: ${address}`]),
    `Compute: ${status.compute.kind} — ${status.compute.status}${status.compute.runningCount === undefined ? "" : ` (${status.compute.runningCount}/${status.compute.desiredCount ?? status.compute.runningCount} running)`}`,
    ...status.services.map(
      (s) =>
        `Service ${s.name} (${s.service}): ${s.status}${s.detail === undefined ? "" : ` — ${s.detail}`}`,
    ),
    ...(status.alarms ?? []).map(
      (a) => `Alarm ${a.name}: ${a.state}${a.reason === undefined ? "" : ` — ${a.reason}`}`,
    ),
    ...files,
  ].map((line) => deps.redactor.redact(line));
  return { status, lines, ...(address === undefined ? {} : { address }) };
}

/**
 * The CloudWatch log group the app's lines go to, as the rendered files name it.
 * @throws OpsCrewError `PHASE_PRECONDITION` on Lightsail, which keeps its containers' lines itself.
 */
function awsLogGroup(plan: DeployPlan, target: AwsTarget, environment: string): string {
  if (target.compute === "lightsail-containers") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Lightsail keeps the app's log lines itself, and OpsCrew can't read them there.",
      {
        hint: `Open the Lightsail console (Containers, your service, Deployments, Open log), or run \`aws lightsail get-container-log --service-name opscrew-${plan.app.name}-${environment} --container-name app\`.`,
      },
    );
  }
  return target.compute === "lambda-web"
    ? `/aws/lambda/opscrew-${plan.app.name}-${environment}`
    : `/opscrew/${plan.app.name}/${environment}/app`;
}

/** `opscrew logs` for AWS targets: reads redacted CloudWatch Logs. */
export async function runAwsLogs(
  deps: PhaseDeps,
  options: AwsPlanInput & {
    readonly logGroup?: string;
    readonly since?: Date;
    readonly limit?: number;
    readonly filterPattern?: string;
  } = {},
): Promise<{ logGroup: string; lines: readonly ManagedCloudLogLine[] }> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const logGroup = options.logGroup ?? awsLogGroup(plan, target, deps.paths.environment);
  const lines = await connector.readLogs({
    logGroup,
    region: target.region,
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.filterPattern === undefined ? {} : { filterPattern: options.filterPattern }),
  });
  return { logGroup, lines };
}

/**
 * `opscrew verify` for AWS targets: checks credentials, compute health, alarms, and the app over
 * HTTP(S): at `url`, else the compute's endpoint, the domain, or the app's address
 * (`app_endpoint`).
 */
export async function runAwsVerify(
  deps: PhaseDeps,
  options: AwsPlanInput & { readonly url?: string; readonly engine?: IacEngine } = {},
): Promise<{
  readonly ok: boolean;
  readonly checks: readonly {
    readonly id: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
}> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  const identity = await connector.verifyCredentials();
  checks.push({
    id: "aws-credentials",
    ok: identity.ok,
    detail: identity.ok
      ? `Authenticated to AWS account ${identity.accountId ?? "unknown"}`
      : deps.redactor.redact(identity.error ?? "AWS authentication failed"),
  });
  if (!identity.ok) {
    return { ok: false, checks };
  }

  const status = await connector.readStatus({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    workers: awsWorkers(plan).map((worker) => worker.name),
  });
  // Only what was read is a check: the login alone says nothing about the compute.
  if (readsCompute(target)) {
    checks.push({
      id: "aws-compute",
      ok: status.healthy,
      detail: `${status.compute.kind}: ${status.compute.status}`,
    });
  }
  if (status.alarms !== undefined) {
    const firingAlarms = status.alarms.filter((a) => a.state === "ALARM");
    checks.push({
      id: "aws-alarms",
      ok: firingAlarms.length === 0,
      detail:
        firingAlarms.length === 0
          ? "No CloudWatch alarms firing"
          : `Alarms firing: ${firingAlarms.map((a) => a.name).join(", ")}`,
    });
  }

  const healthPath = requireWebProcess(plan, "AWS verify").healthPath;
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
      const healthyHttp = response.status >= 200 && response.status < 400;
      checks.push({
        id: "aws-https-endpoint",
        ok: healthyHttp,
        detail: `${probeUrl} responded HTTP ${response.status}`,
      });
    } catch (error) {
      checks.push({
        id: "aws-https-endpoint",
        ok: false,
        detail: deps.redactor.redact(
          `${probeUrl} probe failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      });
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** `opscrew drift` for AWS targets: the infrastructure files as provision renders them, then {@link managedDrift}. */
export async function runAwsDrift(
  deps: PhaseDeps,
  options: AwsPlanInput & {
    readonly engine: IacEngine;
    readonly githubRepo: string;
    readonly endpointUrl?: string;
  },
): Promise<DriftReport> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const web = requireWebProcess(plan, "the AWS render");
  const plugin = await loadAwsPlugin(deps, options);
  // As provision renders it: lambda-web's function once the app's image exists.
  const connector = resolveAwsConnector(plugin, deps, options);
  await requireManagedAccess(deps, plugin, connector);
  const appImage = await awsAppImage(connector, plan, target, deps.paths.environment);
  // An ec2-compose host behind Cloudflare's proxy admits only Cloudflare's current ranges.
  const ec2Compose = target.compute === "ec2-compose";
  const ranges = ec2Compose ? await proxyRanges(deps, plan) : undefined;
  const endpointUrl = options.endpointUrl ?? deps.env.AWS_ENDPOINT_URL;

  const hclInput = {
    appName: plan.app.name,
    environment: deps.paths.environment,
    target,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    ...(plan.dns.www ? { wwwAlias: true } : {}),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    branch: plan.cicd.branch,
    containerPort: web.port,
    healthPath: web.healthPath,
    secretNames: ec2Compose
      ? awsSecretNames(plan)
      : await managedStoreNames(
          deps,
          plan,
          awsStoreReader(deps, plan, target, connector),
          target.region,
        ),
    workers: awsWorkers(plan),
    ...(endpointUrl === undefined ? {} : { endpointUrl }),
    ...(appImage === undefined ? {} : { appImage }),
    ...(ec2Compose
      ? { sshAllowedCidrs: plan.security.sshAllowedCidrs, ...webAllowedCidrs(plan, ranges) }
      : {}),
    ...(target.createOidcProvider === true ? { createOidcProvider: true } : {}),
    ...managedRenderInputs(plan),
    ...dataTaskInput(plugin, target),
    ...((await isWordPressSite(deps.paths)) ? { wordpress: true } : {}),
    ...probeRenderInputs(plan),
  };

  return managedDrift(deps, {
    plan,
    engine: options.engine,
    renders: fileRulesRenders(target, {}, await appBucketName(deps.paths, plan)).map((rules) =>
      plugin.renderHcl({ ...hclInput, ...rules }),
    ),
  });
}

/** Canonical RDS identifier matching `aws_db_instance.app.identifier` in `@opscrew/provider-aws`. */
function awsDbIdentifier(appName: string, environment: string): string {
  return `opscrew-${appName}-${environment}`;
}

/** Lists managed RDS/AWS snapshots for the app. */
export async function runAwsSnapshotList(
  deps: PhaseDeps,
  options: AwsPlanInput = {},
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  return connector.listSnapshots({
    region: target.region,
    identifierPrefix: awsDbIdentifier(plan.app.name, deps.paths.environment),
  });
}

/** Takes a manual RDS snapshot for the app's database. */
export async function runAwsSnapshotTake(
  deps: PhaseDeps,
  options: AwsPlanInput & { readonly instanceId?: string; readonly snapshotId?: string } = {},
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  return takeManagedSnapshot(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    instanceId: options.instanceId ?? awsDbIdentifier(plan.app.name, deps.paths.environment),
    ...(options.snapshotId === undefined ? {} : { snapshotId: options.snapshotId }),
  });
}

/**
 * Runs an isolated throwaway RDS restore drill (ADR 0034: `PubliclyAccessible=false`, private DB
 * subnet group, verified `available`, confirmed deleted). Always enforces SHA-256 approval via
 * `ApprovalGate`: either a fresh per-run approval or a pre-installed scheduled standing approval
 * verified by `standingApprovalHash`.
 */
export function awsStandingRestoreDrillHash(input: {
  readonly app: string;
  readonly environment: string;
  readonly region: string;
  readonly drillInstanceId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        action: "aws-restore-drill-standing",
        app: input.app,
        environment: input.environment,
        region: input.region,
        drillInstanceId: input.drillInstanceId,
      }),
    )
    .digest("hex");
}

export async function runAwsRestoreDrill(
  deps: PhaseDeps,
  options: AwsPlanInput & {
    readonly snapshotId?: string;
    readonly drillInstanceId?: string;
    readonly dbSubnetGroupName?: string;
    readonly vpcSecurityGroupIds?: readonly string[];
    readonly standingApprovalHash?: string;
  },
): Promise<ManagedCloudRestoreDrillResult> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const dbComponent = target.components.database;
  const dbId = awsDbIdentifier(plan.app.name, deps.paths.environment);
  const defaultDrillId = `${dbId}-drill`;
  const drillInstanceId = options.drillInstanceId ?? defaultDrillId;
  const dbSubnetGroupName = options.dbSubnetGroupName ?? `${dbId}-db`;

  if (drillInstanceId === dbId || !drillInstanceId.endsWith("-drill")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused AWS restore drill: drillInstanceId "${drillInstanceId}" must differ from source instance "${dbId}" and end with "-drill".`,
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
    const expectedHash = awsStandingRestoreDrillHash({
      app: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      drillInstanceId: defaultDrillId,
    });
    if (options.standingApprovalHash !== expectedHash) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        "Standing restore-drill approval hash does not match this app, environment, region, and fixed throwaway drill instance (ADR 0034).",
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
        `No RDS snapshot found for ${dbId}; cannot run scheduled restore drill.`,
      );
    }
    snapshotId = latest.id;
  } else {
    if (!snapshotId) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "snapshotId is required for an interactive AWS restore drill.",
      );
    }
    const drillHash = createHash("sha256")
      .update(
        JSON.stringify({
          action: "aws-restore-drill",
          app: plan.app.name,
          environment: deps.paths.environment,
          region: target.region,
          snapshotId,
          drillInstanceId,
          dbSubnetGroupName,
        }),
      )
      .digest("hex");
    const decision = await deps.approvals.request({
      kind: "remote-exec",
      title: `Run isolated RDS restore drill for ${plan.app.name} (${snapshotId})`,
      details: `Restores snapshot ${snapshotId} into private throwaway RDS instance ${drillInstanceId} (PubliclyAccessible=false, subnet group ${dbSubnetGroupName}), verifies it becomes available, and deletes it.`,
      planHash: drillHash,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        `AWS restore drill was not approved (${decision.reason ?? "declined"}).`,
      );
    }
    await deps.approvals.assertApprovedRemoteExec(drillHash);
  }

  return connector.runRestoreDrill({
    region: target.region,
    snapshotId,
    service: dbComponent?.service ?? "rds-postgres",
    drillInstanceId,
    dbSubnetGroupName,
    ...(options.vpcSecurityGroupIds === undefined
      ? {}
      : { vpcSecurityGroupIds: options.vpcSecurityGroupIds }),
  });
}

/**
 * Rotates app secrets out-of-band in AWS Secrets Manager / SSM Parameter Store, by variable name
 * (each a secret of the plan's `app.env`). With the Secrets Manager bundle it reads the bundle's
 * JSON and changes only these keys. Bound to a SHA-256 hash over the names, store and region
 * (never a value) via `ApprovalGate`. Secrets Manager has no conditional write, so another write
 * to the same bundle between this read and this write (a window that starts after approval) is
 * lost.
 */
export async function runAwsRotateSecrets(
  deps: PhaseDeps,
  options: AwsPlanInput & { readonly secrets: readonly AwsAppSecretValue[] },
): Promise<{ readonly planHash: string; readonly written: readonly string[] }> {
  if (options.secrets.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "At least one secret must be specified to rotate.");
  }
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  for (const secret of options.secrets) deps.redactor.addLiteral(secret.value, secret.name);
  const environment = deps.paths.environment;
  // Checks the names before anything is asked (the bundle's keys merge into what it holds).
  awsSecretWrites(plan, target, environment, options.secrets, {});
  const bundled = awsSecretsBundled(target);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const store = bundled
    ? `AWS Secrets Manager (${awsSecretBundleName(plan, environment)})`
    : "AWS SSM Parameter Store";
  const { hash: planHash, account } = await approveManagedRotation(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    store,
    secrets: options.secrets,
  });

  const current = bundled ? await currentBundle(deps, connector, plan, target.region) : undefined;
  await requireSameAccount(deps, plugin, connector, account);
  const names = options.secrets.map((secret) => secret.name);
  const written = await writeManagedSecrets(deps, {
    provider: "aws",
    connector,
    region: target.region,
    store,
    writes: awsSecretWrites(plan, target, environment, options.secrets, current),
    names,
    action: "aws-rotate-secrets",
    hash: planHash,
    detail: (done) =>
      `Rotated ${names.length} secret(s) out-of-band (${[...names].sort().join(", ")}) in ${done.join(", ")}`,
    again: await rotationCommand(deps, names),
  });
  return { planHash, written };
}

/** The Secrets Manager bundle's JSON now, each value hidden from anything OpsCrew prints. */
async function currentBundle(
  deps: PhaseDeps,
  connector: ManagedCloudConnector,
  plan: DeployPlan,
  region: string,
): Promise<Record<string, string>> {
  const name = awsSecretBundleName(plan, deps.paths.environment);
  if (connector.readSecret === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The AWS plugin can't read ${name}, so OpsCrew can't change some of its keys without losing the others. Nothing was rotated. Update the plugin with \`opscrew plugin add aws\` and try again.`,
    );
  }
  const bundle = await awsBundleValues(deps, connector, region, name);
  if (bundle === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} has no value yet, so there is nothing to change some keys of. Nothing was rotated. Run \`opscrew provision\` with all the app's secrets first (each from the environment variable of the same name).`,
    );
  }
  return bundle;
}

export interface AwsAdviceItem {
  readonly id: string;
  readonly severity: "info" | "warn";
  readonly title: string;
  readonly detail: string;
  readonly estimatedMonthlySavingsUsd?: number;
}

/** `opscrew advise` for AWS targets: cost traps, right-sizing, retention, and guardrail posture. */
export async function runAwsAdvise(
  deps: PhaseDeps,
  options: AwsPlanInput = {},
): Promise<readonly AwsAdviceItem[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const items: AwsAdviceItem[] = [];

  const natComponent = Object.values(target.components).find((c) => c.service === "nat-gateway");
  if (natComponent !== undefined && target.preset !== "production-ha") {
    items.push({
      id: "aws-avoid-nat-gateway",
      severity: "warn",
      title: "Avoid NAT Gateway fixed monthly cost",
      detail:
        "A NAT Gateway adds ~$36.50/mo before traffic. Use public subnets with strict security groups + a free S3 Gateway Endpoint (`--set network.natGateway=false`) unless private-subnet egress is required.",
      estimatedMonthlySavingsUsd: natComponent.monthlyCostUsd,
    });
  }

  if (
    target.pins.budgetCapUsd !== undefined &&
    plan.cost.monthly.amount > target.pins.budgetCapUsd
  ) {
    items.push({
      id: "aws-over-budget",
      severity: "warn",
      title: "Estimated AWS monthly cost exceeds budget cap",
      detail: `Estimated $${plan.cost.monthly.amount.toFixed(2)}/mo exceeds pinned budget cap of $${target.pins.budgetCapUsd.toFixed(2)}/mo. Try \`opscrew design --option aws-lean\` or override components with \`--set\`.`,
    });
  }

  if (target.observability.containerInsights && target.preset === "lean") {
    items.push({
      id: "aws-container-insights-lean",
      severity: "info",
      title: "Container Insights enabled on lean preset",
      detail:
        "CloudWatch Container Insights adds per-metric charges on small workloads. Standard ECS/CloudWatch Logs metrics are sufficient for lean setups.",
    });
  }

  if (target.exceptions.length > 0) {
    items.push({
      id: "aws-guardrail-exceptions",
      severity: "warn",
      title: `${target.exceptions.length} active AWS guardrail exception(s)`,
      detail: `Review exceptions: ${target.exceptions.map((e) => `${e.guardrail} (${e.reason})`).join("; ")}.`,
    });
  }

  if (items.length === 0) {
    items.push({
      id: "aws-posture-clean",
      severity: "info",
      title: "AWS cost and security posture looks clean",
      detail: `AWS ${target.preset} (${target.compute}, ${target.region}, ~$${plan.cost.monthly.amount.toFixed(2)}/mo USD) has all default guardrails enabled and no active cost traps.`,
    });
  }

  return items;
}

/** The provider's resource block as OpsCrew renders it in `iam-oidc.tf`. */
const OIDC_PROVIDER_BLOCK =
  /^resource "aws_iam_openid_connect_provider" "github" \{\r?\n[\s\S]*?\r?\n\}\r?\n/m;

/** The deploy role's dependency on the provider, which a removed provider can't keep. */
const OIDC_PROVIDER_DEPENDENCY =
  /\r?\n\r?\n {2}depends_on = \[aws_iam_openid_connect_provider\.github\]/;

/** Takes the provider out of the state without deleting it. */
const OIDC_PROVIDER_REMOVED = `removed {
  from = ${OIDC_PROVIDER_ADDRESS}

  lifecycle {
    destroy = false
  }
}
`;

/**
 * Before `opscrew destroy` of an app whose infrastructure created the account's GitHub OIDC
 * provider (#87): takes the provider out of the app's state without deleting it, since other apps
 * and environments in the account may sign in through it. OpenTofu deletes a resource in a destroy
 * plan even under a `removed` block with `destroy = false`, so this is an ordinary plan of its own,
 * which may only forget the provider, approved by its hash with the app's typed name.
 *
 * `iam-oidc.tf` is put back as it was when anything fails or is refused before the apply, and
 * when the plan finds nothing to forget. Once applied, the file keeps no provider block and the plan
 * no longer records it, so a later provision uses the account's provider.
 *
 * When the app's local state is known not to hold the provider, nothing is planned or written.
 * With no local state (a remote backend), the plan itself says whether there is anything to forget.
 * Answers whether the plan's record should go once the destroy has applied (nothing was forgotten
 * here, so nothing approved has cleared it yet).
 */
async function keepOidcProvider(
  deps: PhaseDeps,
  input: { plan: DeployPlan; target: AwsTarget; infraDir: string; engine: IacEngine },
): Promise<{ clearRecordAfterDestroy: boolean }> {
  const { plan, target, infraDir, engine } = input;
  const recorded = target.createOidcProvider !== undefined;
  const inState = await oidcProviderInState(engine, infraDir, deps.env);
  // Known: the destroy can't touch a provider the state doesn't hold.
  if (inState === false) return { clearRecordAfterDestroy: recorded };
  const file = path.join(infraDir, "iam-oidc.tf");
  const original = await readTextIfExists(file);
  if (original === undefined && inState !== true) return { clearRecordAfterDestroy: recorded };
  const declared = original !== undefined && OIDC_PROVIDER_BLOCK.test(original);
  const kept =
    original === undefined
      ? undefined
      : original.replace(OIDC_PROVIDER_BLOCK, "").replace(OIDC_PROVIDER_DEPENDENCY, "");
  // A file that already forgets it (ec2-compose's) keeps its `removed` block as it is.
  const forgetsAlready = kept?.includes(`from = ${OIDC_PROVIDER_ADDRESS}`) === true;
  // The file neither declares nor forgets it (the account's provider through the `data` lookup),
  // the plan doesn't record creating it, and the state isn't known to hold it: nothing to keep.
  if (!declared && !forgetsAlready && inState !== true && !recorded) {
    return { clearRecordAfterDestroy: false };
  }
  // A reference to the resource left after the rewrite; the `data` lookup's is another address.
  const strayReference =
    kept !== undefined &&
    /(?<!data\.)aws_iam_openid_connect_provider\.github/.test(
      kept.replace(`from = ${OIDC_PROVIDER_ADDRESS}`, ""),
    );
  if (
    original === undefined ||
    kept === undefined ||
    strayReference ||
    (inState === true && !declared && !forgetsAlready)
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.infra.dir}/iam-oidc.tf no longer holds the GitHub OIDC provider as OpsCrew wrote it, so OpsCrew can't keep the provider in your AWS account while it destroys the app. Nothing was changed.`,
      {
        hint: "Run `opscrew provision` to write the file again, then run `opscrew destroy` again.",
      },
    );
  }
  const detach = forgetsAlready ? kept : `${kept.trimEnd()}\n\n${OIDC_PROVIDER_REMOVED}`;
  const planFile = path.join(deps.paths.stateDir, `aws-keep-oidc-${deps.paths.environment}.tfplan`);
  let applied = false;
  await writeFile(file, detach, "utf8");
  try {
    const summary = await engine.plan(infraDir, planFile, { env: deps.env });
    const read = forgetPlanChanges(summary);
    // With no local state to read, a plan that forgets and changes nothing says it isn't held.
    if (read !== "unreadable" && !read.forgets && read.others.length === 0 && inState !== true) {
      return { clearRecordAfterDestroy: recorded };
    }
    if (read === "unreadable" || !read.forgets || read.others.length > 0) {
      const what =
        read === "unreadable"
          ? "OpsCrew could not read what the plan that keeps the GitHub OIDC provider in your AWS account changes"
          : read.others.length > 0
            ? `The plan that keeps the GitHub OIDC provider in your AWS account would also change ${read.others.join(", ")}`
            : "The plan that keeps the GitHub OIDC provider in your AWS account does not take it out of the app's state";
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${what}, so OpsCrew did not run it and did not destroy anything. Nothing was changed.`,
        {
          hint: "Run `opscrew provision` so the infrastructure matches its files, then run `opscrew destroy` again.",
        },
      );
    }
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: `Keep the GitHub OIDC provider in your AWS account before destroying ${plan.app.name}`,
      details: `OpsCrew created the account's GitHub OIDC provider with ${plan.app.name}. Other apps and environments in the account may sign in through it, so this plan only removes it from ${plan.app.name}'s state and leaves it in AWS. The destroy follows with its own approval. Type "${plan.app.name}" to confirm.`,
      planHash: summary.planHash,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Keeping the GitHub OIDC provider was not approved (${decision.reason ?? "declined"}). Nothing was changed.`,
      );
    }
    await deps.approvals.assertApprovedPlan(summary.planHash, { allowDestroy: true });
    const result = await engine.apply(
      infraDir,
      summary.planFile,
      { approvedPlanHash: summary.planHash, allowDestroy: true },
      { env: deps.env },
    );
    await requireManagedApplySucceeded(deps, {
      provider: "AWS",
      auditPrefix: "aws",
      operation: "destroy",
      appName: plan.app.name,
      planHash: summary.planHash,
      result,
    });
    applied = true;
  } finally {
    await writeFile(file, applied ? kept : original, "utf8");
  }
  // Only after the approved apply took it out of the state.
  await clearOidcRecord(deps, plan, target);
  deps.reporter.info(
    "The GitHub OIDC provider stays in your AWS account: other apps and environments there may sign in through it. Delete it in the IAM console when nothing uses it.",
  );
  return { clearRecordAfterDestroy: false };
}

/** The plan without the record that this app created the GitHub OIDC provider. */
async function clearOidcRecord(deps: PhaseDeps, plan: DeployPlan, target: AwsTarget) {
  if (target.createOidcProvider === undefined) return;
  const { createOidcProvider: _created, ...rest } = target;
  await writePlanIfChanged(deps, { ...plan, target: rest });
}

/**
 * What the forget plan does, read from its plan JSON's raw actions: whether it forgets the GitHub
 * OIDC provider, and every other change by address. `unreadable` when the plan has changes but no
 * readable `resource_changes`, so an unexpected change is never let through.
 */
function forgetPlanChanges(
  summary: Pick<PlanSummary, "planJson" | "changes">,
): { forgets: boolean; others: string[] } | "unreadable" {
  const changes = (summary.planJson as { resource_changes?: unknown } | undefined)
    ?.resource_changes;
  // No plan JSON at all is never read as "nothing to forget".
  if (summary.planJson === undefined || summary.planJson === null) return "unreadable";
  if (!Array.isArray(changes)) {
    return summary.changes.length > 0 ? "unreadable" : { forgets: false, others: [] };
  }
  let forgets = false;
  const others: string[] = [];
  for (const entry of changes) {
    const change = entry as { address?: unknown; change?: { actions?: unknown } };
    const actions = Array.isArray(change.change?.actions) ? change.change.actions : undefined;
    const address = typeof change.address === "string" ? change.address : "a resource";
    if (actions === undefined || actions.length === 0) return "unreadable";
    if (address === OIDC_PROVIDER_ADDRESS && actions.join(",") === "forget") {
      forgets = true;
    } else if (!actions.every((action) => action === "no-op" || action === "read")) {
      others.push(address);
    }
  }
  return { forgets, others };
}

/**
 * `opscrew destroy` for AWS targets (Constitution I & IV):
 * Plans a destroy via `IacEngine`, requires `allowDestroy: true` + typed confirmation of
 * `plan.app.name` bound to the destroy plan's SHA-256 hash, and applies only after approval.
 * The domain's records OpsCrew wrote go after the apply succeeded, through their own Cloudflare
 * plan approved with the same typed name (`removeManagedDns`); without Cloudflare they are listed
 * for the user to delete by hand. An app whose infrastructure created the account's GitHub OIDC
 * provider first forgets it through a plan of its own ({@link keepOidcProvider}).
 */
export async function runAwsDestroy(
  deps: PhaseDeps,
  options: AwsPlanInput & {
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
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const planFile = path.join(deps.paths.stateDir, `aws-destroy-${deps.paths.environment}.tfplan`);
  await mkdir(path.dirname(planFile), { recursive: true });

  await options.engine.init(infraDir, { env: deps.env });
  // A destroy plan deletes whatever the state holds, so the shared provider is checked for every
  // app: when the local state can't say, the forget plan does.
  const { clearRecordAfterDestroy } = await keepOidcProvider(deps, {
    plan,
    target,
    infraDir,
    engine: options.engine,
  });
  const bucket = await bucketAtDestroy(deps, {
    plan,
    connect: async () => resolveAwsConnector(await loadAwsPlugin(deps, options), deps, options),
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
      title: `Destroy AWS deployment ${plan.app.name} in ${target.region}`,
      details: `Destroys ${planSummary.counts.delete} AWS resource(s) permanently.${bucket.text} Type "${plan.app.name}" to confirm.`,
      planHash: planSummary.planHash,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `AWS destroy was not approved (${decision.reason ?? "declined"}). Nothing was deleted.`,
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
      provider: "AWS",
      auditPrefix: "aws",
      operation: "destroy",
      appName: plan.app.name,
      planHash: planSummary.planHash,
      result: applyResult,
    });

    deps.reporter.success(`Destroyed AWS deployment ${plan.app.name} in ${target.region}.`);
    if (clearRecordAfterDestroy) await clearOidcRecord(deps, plan, target);
    // Only now that the resources are gone: the records OpsCrew wrote for them.
    // As `runAwsProvision` wrote them: ACM's validation CNAMEs and the record to `app_endpoint`.
    const written = writtenRecords(plan, outputs, {
      validation: "acm_validation_records",
      type: "CNAME",
      address: outputs.app_endpoint,
    });
    const { left } = await removeManagedDns(deps, { plan, provider: "AWS", ...written });
    return {
      planSummary,
      destroyed: true,
      recordsLeft: [...(left === undefined ? [] : [left]), ...(await bucket.finish())],
    };
  } finally {
    await bucket.close();
  }
}

/**
 * A move's plan to AWS, which no command uses yet (issue #531): produces a zero-rewrite `ec2-compose` (or requested preset)
 * AWS target and zero-downtime migration checklist from an existing deployment plan.
 */
export async function planAwsRetarget(
  deps: PhaseDeps,
  options: AwsPluginOptions & {
    readonly currentPlan: DeployPlan;
    readonly facts: ProjectFacts;
    readonly preset?: AwsPreset;
    readonly region?: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast";
  },
): Promise<{
  readonly target: AwsTarget;
  readonly estimatedMonthlyUsd: number;
  readonly steps: readonly string[];
}> {
  const plugin = await loadAwsPlugin(deps, options);
  const preset = options.preset ?? "lean";
  const requirements = {
    schemaVersion: 1,
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: {
      amount: Math.max(25, Math.ceil(options.currentPlan.cost.monthly.amount * 2)),
      currency: "USD",
    },
    provider: "aws",
    region: options.region ?? "us-east",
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
  // Default retarget from VPS/Compose lands on `ec2-compose` unless caller chose `production-ha`.
  let target = AwsTargetSchema.parse(designed.target);
  let monthlyUsd = designed.estimatedMonthlyUsd;
  if (options.preset === undefined && target.compute !== "ec2-compose") {
    const overridden = plugin.applyOverrides({
      target,
      setFlags: ["compute.service=ec2-compose"],
    });
    target = AwsTargetSchema.parse(overridden.target);
    monthlyUsd = overridden.afterMonthlyUsd;
  }

  return {
    target,
    estimatedMonthlyUsd: monthlyUsd,
    steps: [
      `Install AWS plugin if absent (\`opscrew plugin add aws\`) and authenticate AWS credentials.`,
      `Provision AWS ${target.preset} (${target.compute} in ${target.region}, ~$${monthlyUsd.toFixed(2)}/mo USD) alongside your existing ${options.currentPlan.target.provider} deployment.`,
      `Replicate data / restore latest snapshot into AWS and verify health via \`opscrew verify\`.`,
      `Switch DNS to the AWS endpoint (keep ACM DNS-01 validation records unproxied if on Cloudflare).`,
      `Keep the previous ${options.currentPlan.target.provider} deployment warm until cutover is confirmed, then finish teardown.`,
    ],
  };
}
