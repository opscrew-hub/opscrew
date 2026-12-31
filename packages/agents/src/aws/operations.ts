/**
 * AWS operational phases (Feature 034, T3409):
 * status, logs (CloudWatch), verify, drift, snapshots, rotate (out-of-band),
 * advise, destroy (typed confirmation + hash-bound apply), and `planAwsRetarget`, which no command
 * uses: `opscrew retarget` moves an app to AWS by itself (`retarget/managed.ts`), and not away.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudDatabaseFacts,
  ManagedCloudLogLine,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  PlanSummary,
} from "@opscrew/contracts";
import {
  errorText,
  OpsCrewError,
  plural,
  readTextIfExists,
  resolveProjectPaths,
} from "@opscrew/core";
import {
  type AwsPreset,
  type AwsTarget,
  AwsTargetSchema,
  appsOf,
  awsCloudFrontLiveNames,
  type DeployPlan,
  environmentsOf,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
  type ProjectFacts,
  type RepositoryApp,
  readArtifact,
  readOptionalArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedRenderInputs } from "../design/managed-php";
import { managedDrift } from "../drift/managed";
import type { DriftReport } from "../drift/types";
import { commandFlags } from "../environments/choice";
import { forgetDatabaseLogin, managedStoreNames } from "../provision/managed-values";
import { writePlanIfChanged } from "../shared";
import {
  appBucketName,
  bucketAtDestroy,
  bucketStatusLines,
  endDestroy,
  type MovedAway,
} from "../shared/cloud-bucket-life";
import { cloudWorkerAndJobNames } from "../shared/cloud-jobs";
import { dataTaskInput } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { addressUrl, readManagedAddress } from "../shared/managed-address";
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
import { notedDomain } from "../shared/managed-dns-left";
import {
  outputsBeforeDestroy,
  removeManagedDns,
  writtenRecords,
} from "../shared/managed-dns-removal";
import { deployedResources } from "../shared/managed-place";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { subjectInput } from "../shared/token-subject";
import { siteForProbeRule } from "../shared/wordpress-site";
import { requireNoCopies } from "../snapshot/cloud-copy";
import { fileRulesRenders } from "../snapshot/cloud-files-rules";
import { requireAtlasAccess, withAtlasOrg } from "./atlas-env";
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
  awsProcesses,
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
  sesDnsRecordsFromOutputs,
  sesDomainForPlan,
  sesStatusWarnings,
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

/** What the connector reads the status of: the app, its workers and its scheduled jobs. */
function statusInput(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan, target: AwsTarget) {
  const { jobs } = readsCompute(target) ? cloudWorkerAndJobNames(plan) : {};
  return {
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    workers: awsWorkers(plan).map((worker) => worker.name),
    ...(jobs === undefined ? {} : { jobs }),
  };
}

const serviceLine = (s: ManagedCloudStatusSummary["services"][number]) =>
  `Service ${s.name} (${s.service}): ${s.status}${s.detail === undefined ? "" : ` — ${s.detail}`}`;

/** Resolves the database identifier: `database_instance` output for EC2+EBS, Aurora, or Atlas, else canonical RDS id. */
async function resolveAwsDbInstance(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  engine?: IacEngine,
): Promise<string> {
  const service = target.components.database?.service ?? "";
  if (
    isAwsEc2EbsDatabaseService(service) ||
    isAwsAuroraDatabaseService(service) ||
    isAwsMongoDbAtlasService(service)
  ) {
    if (engine !== undefined) {
      const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
      const outputs = await previousOutputs(engine, infraDir, deps.env).catch(
        (): Record<string, unknown> => ({}),
      );
      if (typeof outputs.database_instance === "string" && outputs.database_instance !== "") {
        return outputs.database_instance;
      }
    }
    const fromState = await readManagedAddress(deps, plan, ["database_instance"], engine);
    if (fromState !== undefined && fromState !== "") return fromState;
    if (isAwsAuroraDatabaseService(service)) {
      return `aurora:${awsDbIdentifier(plan.app.name, deps.paths.environment)}`;
    }
    return "";
  }
  return awsDbIdentifier(plan.app.name, deps.paths.environment);
}

/** Formats Aurora Serverless v2 status lines (cluster status, ACU bounds, auto-pause, storage mode). */
async function auroraStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
  engine?: IacEngine,
): Promise<string[]> {
  const db = target.components.database;
  if (db === undefined || !isAwsAuroraDatabaseService(db.service)) return [];
  const instance = await resolveAwsDbInstance(deps, plan, target, engine);
  const configuredMin =
    typeof db.config.minAcu === "number"
      ? db.config.minAcu
      : target.preset === "production-ha"
        ? 0.5
        : 0;
  const configuredMax =
    typeof db.config.maxAcu === "number"
      ? db.config.maxAcu
      : target.preset === "production-ha"
        ? 8
        : 4;
  const configuredStorage = db.config.storageType === "aurora-iopt1" ? "aurora-iopt1" : "standard";
  if (connector.readDatabase !== undefined && instance !== "") {
    const facts = await connector
      .readDatabase({ region: target.region, service: db.service, instance })
      .catch(() => undefined);
    if (facts !== undefined) {
      const minAcu = facts.minAcu ?? configuredMin;
      const maxAcu = facts.maxAcu ?? configuredMax;
      const storageMode =
        (facts.storageType ?? configuredStorage) === "aurora-iopt1"
          ? "I/O-Optimized (aurora-iopt1)"
          : "Standard";
      const pauseNote =
        minAcu === 0 && facts.secondsUntilAutoPause !== undefined
          ? `, auto-pause after ${facts.secondsUntilAutoPause}s`
          : minAcu === 0
            ? ", auto-pause enabled"
            : "";
      const protectionNote = facts.deletionProtection === true ? ", deletion protection on" : "";
      return [
        `Database (${db.service}): cluster ${facts.clusterStatus ?? "available"}, ACU ${minAcu}-${maxAcu} ACU${pauseNote}, storage: ${storageMode}, backups: ${facts.keepsDays ?? "unknown "}d${protectionNote}.`,
      ];
    }
  }
  const storageMode =
    configuredStorage === "aurora-iopt1" ? "I/O-Optimized (aurora-iopt1)" : "Standard";
  return [
    `Database (${db.service}): ACU ${configuredMin}-${configuredMax} ACU, storage: ${storageMode}.`,
  ];
}

/** Formats MongoDB Atlas on AWS live status lines (cluster state, tier, networking, auth, backups). */
async function atlasStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
  engine?: IacEngine,
): Promise<string[]> {
  const db = target.components.database;
  if (db === undefined || !isAwsMongoDbAtlasService(db.service)) return [];
  const instance = await resolveAwsDbInstance(deps, plan, target, engine);
  const configuredTier = typeof db.config.tier === "string" ? db.config.tier : "M10";
  const configuredNet = db.config.privateLink === true ? "AWS PrivateLink" : "AWS VPC Peering";
  const configuredAuth = db.config.iamAuth === true ? "MONGODB-AWS IAM" : "SCRAM-SHA-256";
  const unread = (why: string) => [
    `Database (${db.service}): OpsCrew couldn't read it: ${why} The plan asks for tier ${configuredTier}, network: ${configuredNet}, auth: ${configuredAuth}.`,
  ];
  if (!instance.startsWith("atlas:")) return unread("this computer doesn't know its cluster.");
  if (connector.readDatabase === undefined) return unread("the installed AWS package can't.");
  let facts: ManagedCloudDatabaseFacts;
  try {
    facts = await connector.readDatabase({ region: target.region, service: db.service, instance });
  } catch (error) {
    return unread(`${deps.redactor.redact(errorText(error)).replace(/\.$/, "")}.`);
  }
  const net = facts.atlasPrivateLink === true ? "AWS PrivateLink" : configuredNet;
  const auth = facts.atlasIamAuth === true ? "MONGODB-AWS IAM" : configuredAuth;
  const protectionNote = facts.deletionProtection === true ? ", termination protection on" : "";
  const backups =
    facts.keepsDays === undefined
      ? "backups unread"
      : facts.keepsDays > 0
        ? `daily backups kept ${facts.keepsDays}d${facts.restoreWindowDays ? `, restore to any time of the last ${facts.restoreWindowDays}d` : ""}`
        : "no scheduled backups";
  return [
    `Database (${db.service}): cluster ${facts.atlasClusterName ?? instance} ${facts.clusterStatus ?? "in an unknown state"} (${facts.atlasTier ?? facts.size}, ${facts.storageGb} GB), network: ${net}, auth: ${auth}, ${backups}${protectionNote}.`,
  ];
}

/** Formats EC2+EBS database status lines (instance, EBS volume, DLM daily snapshot schedule). */
async function ec2DbStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
  engine?: IacEngine,
): Promise<string[]> {
  const db = target.components.database;
  if (db === undefined || !isAwsEc2EbsDatabaseService(db.service)) return [];
  const instance = await resolveAwsDbInstance(deps, plan, target, engine);
  const retentionRaw = db.config.backupRetentionDays;
  const retentionDays =
    typeof retentionRaw === "number" && Number.isInteger(retentionRaw) && retentionRaw >= 1
      ? retentionRaw
      : 7;
  const planned = target.guardrails.automatedBackups ? retentionDays : 0;
  const unread = (why: string) => [
    `Database (${db.service}): OpsCrew couldn't read it: ${why.replace(/\.$/, "")}. The plan asks for ${planned === 0 ? "no daily snapshots" : `daily snapshots kept ${plural(planned, "day")}`}.`,
  ];
  if (!instance.startsWith("ec2-ebs:")) return unread("this computer doesn't know its machine");
  if (connector.readDatabase === undefined) return unread("the installed AWS package can't");
  let facts: ManagedCloudDatabaseFacts;
  try {
    facts = await connector.readDatabase({ region: target.region, service: db.service, instance });
  } catch (error) {
    return unread(deps.redactor.redact(errorText(error)));
  }
  return [
    `Database (${db.service}): instance ${facts.instanceId ?? "unknown"} (${facts.size}), EBS volume ${facts.volumeId ?? "unknown"} (${facts.storageGb} GiB gp3, encrypted), DLM daily snapshots: ${dailySnapshots(deps, facts, planned)}.`,
  ];
}

/** What AWS does with the disk's daily snapshots now, and what the plan says when that differs. */
function dailySnapshots(
  deps: PhaseDeps,
  { keepsDays, backupsStopped, backupsUnread }: ManagedCloudDatabaseFacts,
  planned: number,
): string {
  if (backupsStopped === true) {
    if (keepsDays === 0 && planned === 0) return "off";
    return `stopped at AWS: none is taken, and none is deleted${planned === 0 ? "" : ` (the plan has them kept ${plural(planned, "day")}, which \`opscrew provision\` sets)`}`;
  }
  if (keepsDays === undefined) {
    const why = deps.redactor.redact(backupsUnread ?? "AWS didn't say").replace(/\.$/, "");
    return `how long AWS keeps them couldn't be read: ${why}`;
  }
  const differs =
    keepsDays === planned
      ? ""
      : `; the plan says ${planned === 0 ? "none" : planned}, which \`opscrew provision\` sets`;
  return `enabled (retain ${plural(keepsDays, "day")}${differs})`;
}

/** Formats Amazon SES live status lines (`GetAccount` Sandbox/quota + `GetEmailIdentity` DKIM/MAIL FROM). */
async function sesStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
): Promise<string[]> {
  const email = target.components.email;
  if (email === undefined || !isAwsSesEmailService(email.service)) return [];
  const sesDomain = sesDomainForPlan(plan, deps.paths.environment);
  if (sesDomain === undefined || connector.readEmailStatus === undefined) {
    return [`Email (${email.service}): configured (domain: ${sesDomain ?? "unset"}).`];
  }
  const status = await connector
    .readEmailStatus({ region: target.region, domain: sesDomain })
    .catch(() => undefined);
  if (status === undefined) {
    return [`Email (${email.service}, ${sesDomain}): could not read live SES status.`];
  }
  const access = status.productionAccess ? "production" : "SANDBOX";
  const quota =
    status.sendQuota === undefined
      ? ""
      : `, quota ${status.sendQuota.sentLast24Hours}/${status.sendQuota.max24HourSend} per 24h (${status.sendQuota.maxSendRate}/sec)`;
  const lines = [
    `Email (${email.service}): domain ${status.domain} — ${status.identityExists ? (status.verifiedForSending ? "verified" : "unverified") : "missing"}, DKIM: ${status.dkimStatus ?? "UNKNOWN"}, MAIL FROM (${status.mailFromDomain ?? "unset"}): ${status.mailFromStatus ?? "UNKNOWN"}, access: ${access}${quota}.`,
    ...sesStatusWarnings(status, target.region),
  ];
  return lines;
}

/**
 * Checks whether any other OpsCrew environment/app in the repository uses the same Amazon SES
 * domain identity in the same AWS region (Feature 114, D2.7 shared-domain destroy protection).
 * Returns the names of other environments sharing the identity.
 */
async function otherEnvsUsingSesDomain(
  deps: PhaseDeps,
  region: string,
  sesDomain: string,
): Promise<string[]> {
  const sharers: string[] = [];
  const apps = await appsOf(deps.paths.root).catch((): RepositoryApp[] => [{ dir: "." }]);
  for (const app of apps) {
    const envs = await environmentsOf(deps.paths.root, app.key).catch(() => [] as string[]);
    for (const env of envs) {
      if (app.key === deps.paths.app && env === deps.paths.environment) continue;
      const otherPaths = resolveProjectPaths(deps.paths.root, {
        ...(app.key === undefined ? {} : { app: app.key }),
        environment: env,
      });
      const otherPlan = await readOptionalArtifact("plan", otherPaths.files.plan).catch(
        () => undefined,
      );
      if (otherPlan?.target.provider !== "aws") continue;
      if (otherPlan.target.region !== region) continue;
      const otherEmail = otherPlan.target.components.email?.service;
      if (otherEmail === undefined || !isAwsSesEmailService(otherEmail)) continue;
      const otherDomain = sesDomainForPlan(otherPlan, env);
      if (otherDomain?.toLowerCase() === sesDomain.toLowerCase()) {
        const label = app.key === undefined ? env : `${app.key}/${env}`;
        sharers.push(label);
      }
    }
  }
  return sharers;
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
  const ec2DbLines = await ec2DbStatusLines(deps, plan, target, connector, options.engine);
  const auroraLines = await auroraStatusLines(deps, plan, target, connector, options.engine);
  const atlasLines = await atlasStatusLines(deps, plan, target, connector, options.engine);
  const emailLines = await sesStatusLines(deps, plan, target, connector);
  if (!readsCompute(target)) {
    await requireManagedAccess(deps, plugin, connector);
    const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
    const { jobs } = cloudWorkerAndJobNames(plan);
    const { services } =
      jobs === undefined
        ? { services: [] }
        : await connector.readStatus({ ...statusInput(deps, plan, target), jobs });
    const lines = [
      `AWS ${target.preset} (${target.compute}) in ${target.region}: your AWS access works. OpsCrew doesn't read whether this compute runs; \`opscrew verify\` checks that the app answers.`,
      ...(address === undefined ? [] : [`App address: ${address}`]),
      ...services.map(serviceLine),
      ...ec2DbLines,
      ...auroraLines,
      ...atlasLines,
      ...emailLines,
      ...files,
    ].map((line) => deps.redactor.redact(line));
    return { lines, ...(address === undefined ? {} : { address }) };
  }
  const status = await connector.readStatus(statusInput(deps, plan, target));
  const address = await readManagedAddress(deps, plan, ADDRESS_OUTPUTS, options.engine);
  const lines = [
    `AWS ${target.preset} (${target.compute}) in ${status.region}: ${status.healthy ? "healthy" : "unhealthy"}`,
    ...(address === undefined ? [] : [`App address: ${address}`]),
    `Compute: ${status.compute.kind} — ${status.compute.status}${status.compute.runningCount === undefined ? "" : ` (${status.compute.runningCount}/${status.compute.desiredCount ?? status.compute.runningCount} running)`}`,
    ...status.services.map(serviceLine),
    ...ec2DbLines,
    ...auroraLines,
    ...atlasLines,
    ...emailLines,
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

  const status = await connector.readStatus(statusInput(deps, plan, target));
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

  // Wave 2 Amazon SES checks: live GetAccount (Sandbox vs Production) and GetEmailIdentity (DKIM / MAIL FROM).
  const emailComp = target.components.email;
  if (emailComp !== undefined && isAwsSesEmailService(emailComp.service)) {
    const sesDomain = sesDomainForPlan(plan, deps.paths.environment);
    if (sesDomain !== undefined && connector.readEmailStatus !== undefined) {
      try {
        const emailStatus = await connector.readEmailStatus({
          region: target.region,
          domain: sesDomain,
        });
        const quotaDetail =
          emailStatus.sendQuota === undefined
            ? "200/24h, 1/sec"
            : `${emailStatus.sendQuota.sentLast24Hours}/${emailStatus.sendQuota.max24HourSend} per 24h (${emailStatus.sendQuota.maxSendRate}/sec)`;
        if (!emailStatus.productionAccess) {
          deps.reporter.warn(
            `Amazon SES in ${target.region} is in Sandbox mode (${quotaDetail}; verified recipients only). Request production access in the AWS SES console before sending to real users.`,
          );
        }
        checks.push({
          id: "aws-ses-account",
          ok: true,
          detail: emailStatus.productionAccess
            ? `Amazon SES in ${target.region} has production access (${quotaDetail})`
            : `[WARNING] Amazon SES in ${target.region} is in Sandbox mode (${quotaDetail}; verified recipients only). Request production access in the AWS SES console before sending to real users.`,
        });
        const dkimOk = emailStatus.dkimStatus === undefined || emailStatus.dkimStatus === "SUCCESS";
        const mailFromOk =
          emailStatus.mailFromStatus === undefined || emailStatus.mailFromStatus === "SUCCESS";
        checks.push({
          id: "aws-ses-identity",
          ok: emailStatus.identityExists && emailStatus.verifiedForSending && dkimOk && mailFromOk,
          detail: emailStatus.identityExists
            ? `${emailStatus.domain}: verified=${String(emailStatus.verifiedForSending)}, DKIM=${emailStatus.dkimStatus ?? "UNKNOWN"}, MAIL FROM (${emailStatus.mailFromDomain ?? "unset"})=${emailStatus.mailFromStatus ?? "UNKNOWN"}`
            : `Amazon SES domain identity ${sesDomain} was not found in ${target.region}`,
        });
      } catch (error) {
        checks.push({
          id: "aws-ses-identity",
          ok: false,
          detail: deps.redactor.redact(
            `Amazon SES verification check failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        });
      }
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** `opscrew drift` for AWS targets: the infrastructure files as provision renders them, then {@link managedDrift}. */
export async function runAwsDrift(
  given: PhaseDeps,
  options: AwsPlanInput & {
    readonly engine: IacEngine;
    readonly githubRepo: string;
    readonly githubSubjectRepo?: string | undefined;
    readonly endpointUrl?: string;
  },
): Promise<DriftReport> {
  const deps = withAtlasOrg(given);
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  if (isAwsMongoDbAtlasService(target.components.database?.service ?? "")) {
    const { root, environment, app } = deps.paths;
    requireAtlasAccess(deps, `npx opscrew drift${await commandFlags(root, environment, app)}`);
  }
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
    ...subjectInput(options),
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
    ...awsProcesses(plan),
    ...(endpointUrl === undefined ? {} : { endpointUrl }),
    ...(appImage === undefined ? {} : { appImage }),
    ...(ec2Compose
      ? { sshAllowedCidrs: plan.security.sshAllowedCidrs, ...webAllowedCidrs(plan, ranges) }
      : {}),
    ...(target.createOidcProvider === true ? { createOidcProvider: true } : {}),
    ...managedRenderInputs(plan),
    ...dataTaskInput(plugin, target),
    ...((await siteForProbeRule(deps.paths, plan)) ? { wordpress: true } : {}),
    ...probeRenderInputs(plan),
  };

  const infraDir = path.resolve(deps.paths.root, plan.infra.dir);
  const database = await deployedDatabaseInput(deps, {
    plan,
    connector,
    engine: options.engine,
    infraDir,
    outputs: await previousOutputs(options.engine, infraDir, deps.env),
  });
  return managedDrift(deps, {
    plan,
    engine: options.engine,
    at: await awsApp(deps, options),
    renders: fileRulesRenders(target, {}, await appBucketName(deps.paths, plan)).map((rules) =>
      plugin.renderHcl({ ...hclInput, ...rules, ...database }),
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
  options: AwsPlanInput & { readonly engine?: IacEngine } = {},
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  const service = target.components.database?.service;
  return connector.listSnapshots({
    region: target.region,
    identifierPrefix: await resolveAwsDbInstance(deps, plan, target, options.engine),
    ...(service === undefined ? {} : { service }),
  });
}

/** Takes a manual RDS or EC2+EBS snapshot for the app's database. */
export async function runAwsSnapshotTake(
  deps: PhaseDeps,
  options: AwsPlanInput & {
    readonly engine?: IacEngine;
    readonly instanceId?: string;
    readonly snapshotId?: string;
  } = {},
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);
  return takeManagedSnapshot(deps, {
    plan,
    plugin,
    connector,
    region: target.region,
    instanceId:
      options.instanceId ?? (await resolveAwsDbInstance(deps, plan, target, options.engine)),
    ...(options.snapshotId === undefined ? {} : { snapshotId: options.snapshotId }),
  });
}

/** The app with its workers and scheduled jobs, for what starts and stops it. */
export async function awsApp(deps: PhaseDeps, options: AwsPlanInput = {}): Promise<ManagedAppAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  return {
    plugin,
    connector: resolveAwsConnector(plugin, deps, options),
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region: target.region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
  };
}

/** The app's RDS or EC2+EBS database, for what OpsCrew does with its backups. */
export async function awsDatabase(
  deps: PhaseDeps,
  options: AwsPlanInput & { readonly engine?: IacEngine } = {},
): Promise<ManagedDatabaseAt> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  const plugin = await loadAwsPlugin(deps, options);
  return {
    plugin,
    connector: resolveAwsConnector(plugin, deps, options),
    region: target.region,
    service: target.components.database?.service ?? "rds-postgres",
    instance: await resolveAwsDbInstance(deps, plan, target, options.engine),
  };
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

type AwsDestroyOptions = AwsPlanInput & {
  readonly engine: IacEngine;
  /** Also deletes the app's files, through an approval of their own. */
  readonly deleteData?: boolean;
  /** The place, in words, that the domain leads to again: a move there was undone. */
  readonly backAt?: string;
  /** The app runs elsewhere: what becomes of its bucket then. */
  readonly moved?: MovedAway;
};

interface AwsDestroyResult {
  readonly planSummary: PlanSummary;
  readonly destroyed: boolean;
  /** What stays: the app's files, and the domain's records the user has to delete by hand. */
  readonly recordsLeft: readonly string[];
}

/**
 * Reads `aws_rds_cluster.app`'s `final_snapshot_identifier` from the destroy plan JSON or local
 * Terraform state before `tofu destroy` deletes the cluster (B1: Terraform/OpenTofu reads
 * `skip_final_snapshot = false` from prior state on destroy, so `--delete-data` deletes this
 * snapshot right after destroy succeeds).
 */
async function readAuroraFinalSnapshotId(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "infra">,
  planJson: unknown,
): Promise<string | undefined> {
  const changes = (planJson as { resource_changes?: unknown } | undefined)?.resource_changes;
  if (Array.isArray(changes)) {
    for (const entry of changes) {
      const rec = entry as {
        address?: unknown;
        change?: { before?: Record<string, unknown> | null };
      };
      if (rec.address === "aws_rds_cluster.app") {
        const snap = rec.change?.before?.final_snapshot_identifier;
        if (typeof snap === "string" && snap.trim() !== "") return snap.trim();
      }
    }
  }
  const resources = await deployedResources(deps.paths, plan).catch(() => []);
  for (const res of resources) {
    if (res.type === "aws_rds_cluster" && res.name === "app") {
      const snap = res.attributes.final_snapshot_identifier;
      if (typeof snap === "string" && snap.trim() !== "") return snap.trim();
    }
  }
  return undefined;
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
export function runAwsDestroy(
  deps: PhaseDeps,
  options: AwsDestroyOptions,
): Promise<AwsDestroyResult> {
  const own = withAtlasOrg(deps);
  return sayingAtTheEnd(own, (end) => destroy(own, options, end));
}

/** The cluster of an app on MongoDB Atlas, in the state and in a plan. */
const ATLAS_CLUSTER = "mongodbatlas_advanced_cluster";

/** That a destroy takes Atlas's backups with the cluster, unlike those of AWS's own databases. */
async function atlasNeedsDeleteData(deps: PhaseDeps, plan: DeployPlan): Promise<OpsCrewError> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `Refusing to destroy MongoDB Atlas deployment ${plan.app.name} without --delete-data: MongoDB Atlas permanently deletes all Cloud Backup snapshots when the cluster and project are destroyed. Nothing was deleted, and termination protection was not changed.`,
    {
      hint: `If you need to keep the data, take a snapshot with \`npx opscrew snapshot${flags}\` and export it to a bucket of your own in MongoDB Atlas (Backup, $0.125/GB): one that stays in Atlas goes with the cluster. Then run \`npx opscrew destroy --delete-data${flags}\`.`,
    },
  );
}

async function destroy(
  deps: PhaseDeps,
  options: AwsDestroyOptions,
  end: RunEnd,
): Promise<AwsDestroyResult> {
  const { plan, target } = await resolvePlanAndTarget(deps, options);
  // What is there counts, and not only the design, which may have changed since. It comes first:
  // what follows can already ask for an approval and change the state (`keepOidcProvider`).
  const atlasThere = (await deployedResources(deps.paths, plan).catch(() => [])).some(
    ({ type }) => type === ATLAS_CLUSTER,
  );
  if (atlasThere && options.deleteData !== true) throw await atlasNeedsDeleteData(deps, plan);
  const dbService = target.components.database?.service ?? "";
  const isAtlasDb = atlasThere || isAwsMongoDbAtlasService(dbService);
  if (isAtlasDb) {
    const { root, environment, app } = deps.paths;
    requireAtlasAccess(
      deps,
      `npx opscrew destroy${options.deleteData === true ? " --delete-data" : ""}${await commandFlags(root, environment, app)}`,
    );
  }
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
    moved: options.moved,
    end,
  });
  const isEc2Db = isAwsEc2EbsDatabaseService(dbService);
  const isAuroraDb = isAwsAuroraDatabaseService(dbService);
  /** Turns the cluster's protection against deletion back on, until the destroy has deleted it. */
  let protectAgain: (() => Promise<void>) | undefined;
  try {
    const planSummary = await options.engine.plan(bucket.dir, planFile, {
      destroy: true,
      env: bucket.env,
    });
    bucket.check(planSummary);

    if (planSummary.changes.length === 0) {
      return { planSummary, destroyed: false, recordsLeft: await bucket.alone() };
    }
    await requireNoCopies(deps, plan, () =>
      awsDatabase(deps, { ...options, plan, engine: options.engine }),
    );
    // The outputs that name the domain's records, read before the destroy removes them.
    const outputs = await outputsBeforeDestroy(deps, options.engine, plan);

    // Wave 2 Amazon SES shared-domain destroy protection (D2.7, FR-11414):
    // If this destroy plan would delete a managed aws_sesv2_email_identity that another OpsCrew
    // environment in the same region shares, stop before asking or deleting (never state rm).
    const emailService = target.components.email?.service;
    const isSes = emailService !== undefined && isAwsSesEmailService(emailService);
    const destroysSesIdentity = planSummary.changes.some(
      (c) => c.address === "aws_sesv2_email_identity.app" && c.action === "delete",
    );
    if (isSes && destroysSesIdentity && outputs.ses_identity_managed !== false) {
      const sesDomain =
        typeof outputs.ses_domain === "string" && outputs.ses_domain.trim() !== ""
          ? outputs.ses_domain.trim()
          : sesDomainForPlan(plan, deps.paths.environment);
      if (sesDomain !== undefined) {
        const sharers = await otherEnvsUsingSesDomain(deps, target.region, sesDomain);
        if (sharers.length > 0) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `Refusing to destroy Amazon SES domain identity ${sesDomain} in ${target.region}: it is still used by another environment (${sharers.join(", ")}). Nothing was deleted.`,
            {
              hint: `Move the other environment to its own domain/subdomain or destroy ${sharers.join(", ")} first so production mail is never broken.`,
            },
          );
        }
      }
    }

    // The same for a state that only the engine can read.
    const deletesAtlas = planSummary.changes.some(({ type }) => type === ATLAS_CLUSTER);
    if ((isAtlasDb || deletesAtlas) && options.deleteData !== true) {
      throw await atlasNeedsDeleteData(deps, plan);
    }

    const ec2DbDestroyHint = isEc2Db
      ? options.deleteData === true
        ? " Skips the final EBS snapshot and deletes tagged DLM EBS snapshots."
        : " Takes a final EBS snapshot ($0.05/GB-mo incremental) before stopping the DB instance and destroying resources."
      : "";
    const auroraDestroyHint = isAuroraDb
      ? `${target.preset === "production-ha" ? " Disables cluster deletion_protection if enabled after approval, then removes Aurora cluster instances before the cluster." : " Removes Aurora cluster instances before the cluster."}${
          options.deleteData === true
            ? " Because OpenTofu/Terraform destroy reads skip_final_snapshot=false from existing state, AWS takes the final Aurora cluster snapshot during destroy and OpsCrew deletes that final cluster snapshot right after (--delete-data)."
            : " Keeps a final Aurora cluster snapshot billed at $0.021/GB-month until you delete it (pass --delete-data to delete it right after destroy)."
        }`
      : "";
    const atlasDestroyHint = isAtlasDb
      ? `${target.preset === "production-ha" ? " Disables Atlas cluster termination protection after approval, then tears down PrivateLink / VPC Peering -> cluster -> project." : " Tears down Atlas PrivateLink / VPC Peering -> cluster -> project."} Deleting the Atlas cluster/project permanently removes its Cloud Backups unless you export a final snapshot to S3 first ($0.125/GB).`
      : "";

    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: `Destroy AWS deployment ${plan.app.name} in ${target.region}`,
      details: `Destroys ${planSummary.counts.delete} AWS resource(s) permanently.${ec2DbDestroyHint}${auroraDestroyHint}${atlasDestroyHint}${bucket.text} Type "${plan.app.name}" to confirm.`,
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

    const ec2DbWarnings: string[] = [];
    if (isEc2Db) {
      const dbInstance =
        typeof outputs.database_instance === "string" ? outputs.database_instance : "";
      if (dbInstance === "" || !dbInstance.startsWith("ec2-ebs:")) {
        if (options.deleteData !== true) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            "Could not read the EC2+EBS database volume ID (`database_instance` output) to take the final snapshot before destroy. Nothing was deleted.",
            {
              hint: "Run `opscrew destroy` from the computer that holds this environment's state, take a manual EBS snapshot in AWS first, or pass `--delete-data` if you intend to delete the database without a final snapshot.",
            },
          );
        }
      } else {
        const plugin = await loadAwsPlugin(deps, options);
        const connector = resolveAwsConnector(plugin, deps, options);
        if (connector.prepareDatabaseDestroy === undefined) {
          if (options.deleteData !== true) {
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              "This AWS plugin version cannot take a final EBS snapshot before destroy. Nothing was deleted.",
              { hint: "Update the AWS plugin (`opscrew plugin add aws`) and try again." },
            );
          }
        } else {
          const prep = await connector.prepareDatabaseDestroy({
            region: target.region,
            service: dbService,
            instance: dbInstance,
            deleteData: options.deleteData === true,
          });
          for (const w of prep.warnings ?? []) {
            const redacted = deps.redactor.redact(w);
            ec2DbWarnings.push(redacted);
            deps.reporter.warn(redacted);
          }
          if ((prep.deletedSnapshots ?? []).length > 0) {
            deps.reporter.info(
              `Deleted ${prep.deletedSnapshots?.length} tagged EBS snapshot(s) under --delete-data.`,
            );
          }
        }
      }
    }
    // B1: OpenTofu/Terraform destroy reads `skip_final_snapshot = false` and
    // `final_snapshot_identifier` from prior state. Capture `final_snapshot_identifier` before
    // destroy so `--delete-data` can delete that exact final cluster snapshot right after destroy.
    let auroraFinalSnapshotId: string | undefined;
    const auroraDbInstance =
      typeof outputs.database_instance === "string" && outputs.database_instance !== ""
        ? outputs.database_instance
        : `aurora:${awsDbIdentifier(plan.app.name, deps.paths.environment)}`;
    if (isAuroraDb) {
      auroraFinalSnapshotId = await readAuroraFinalSnapshotId(deps, plan, planSummary.planJson);
      const plugin = await loadAwsPlugin(deps, options);
      const connector = resolveAwsConnector(plugin, deps, options);
      if (connector.prepareDatabaseDestroy !== undefined) {
        const prep = await connector.prepareDatabaseDestroy({
          region: target.region,
          service: dbService,
          instance: auroraDbInstance,
          deleteData: options.deleteData === true,
        });
        protectAgain = prep.restoreProtection;
        if (prep.disabledDeletionProtection === true) {
          deps.reporter.info(
            `Disabled deletion_protection on Aurora cluster ${auroraDbInstance} after destroy approval.`,
          );
        }
        for (const w of prep.warnings ?? []) {
          const redacted = deps.redactor.redact(w);
          ec2DbWarnings.push(redacted);
          deps.reporter.warn(redacted);
        }
      }
    }
    if (isAtlasDb) {
      const dbInstance =
        typeof outputs.database_instance === "string" ? outputs.database_instance : "";
      if (dbInstance.startsWith("atlas:")) {
        const plugin = await loadAwsPlugin(deps, options);
        const connector = resolveAwsConnector(plugin, deps, options);
        if (connector.prepareDatabaseDestroy !== undefined) {
          const prep = await connector.prepareDatabaseDestroy({
            region: target.region,
            service: "mongodb-atlas-aws",
            instance: dbInstance,
            deleteData: options.deleteData === true,
          });
          protectAgain = prep.restoreProtection;
          if (prep.disabledDeletionProtection === true) {
            deps.reporter.info(
              `Disabled termination protection on MongoDB Atlas cluster ${dbInstance} after destroy approval.`,
            );
          }
          for (const w of prep.warnings ?? []) {
            const redacted = deps.redactor.redact(w);
            ec2DbWarnings.push(redacted);
            deps.reporter.warn(redacted);
          }
        }
      }
    }
    await forgetDatabaseLogin(deps, plan);

    // Wave 2 Amazon SES: delete out-of-band IAM access keys on aws_iam_user.ses_smtp before
    // `tofu destroy` so IAM never fails with DeleteConflict.
    if (emailService === "ses-smtp") {
      const plugin = await loadAwsPlugin(deps, options);
      const connector = resolveAwsConnector(plugin, deps, options);
      const userName =
        typeof outputs.ses_smtp_user_name === "string" && outputs.ses_smtp_user_name !== ""
          ? outputs.ses_smtp_user_name
          : `opscrew-${plan.app.name}-${deps.paths.environment}-ses-smtp`;
      const keyApi = connector.emailSmtpKeys?.({ region: target.region, userName });
      if (keyApi !== undefined) {
        const keys = await keyApi.list();
        for (const k of keys) {
          await keyApi.remove(k.accessKeyId);
        }
        if (keys.length > 0) {
          deps.reporter.info(
            `Deleted ${keys.length} out-of-band IAM access key(s) on ${userName} before destroying AWS resources.`,
          );
        }
      }
    }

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
    protectAgain = undefined;

    // B1: Under `--delete-data`, delete the final Aurora cluster snapshot that AWS created during
    // `DeleteDBCluster` (since Terraform/OpenTofu reads `skip_final_snapshot = false` from state).
    if (isAuroraDb && options.deleteData === true) {
      const plugin = await loadAwsPlugin(deps, options);
      const connector = resolveAwsConnector(plugin, deps, options);
      let snapId = auroraFinalSnapshotId;
      if (snapId === undefined) {
        const prefix = `${awsDbIdentifier(plan.app.name, deps.paths.environment)}-final-`;
        const listed = await connector
          .listSnapshots({
            region: target.region,
            service: dbService,
            identifierPrefix: auroraDbInstance,
          })
          .catch(() => []);
        snapId = listed.find((s) => s.automatic !== true && s.id.startsWith(prefix))?.id;
      }
      if (snapId !== undefined && connector.deleteSnapshot !== undefined) {
        try {
          await connector.deleteSnapshot({
            region: target.region,
            service: dbService,
            instance: auroraDbInstance,
            snapshotId: snapId,
          });
          deps.reporter.info(
            `Deleted final Aurora cluster snapshot ${snapId} under --delete-data.`,
          );
        } catch (error) {
          const msg = deps.redactor.redact(
            `Could not delete final Aurora cluster snapshot ${snapId} under --delete-data (${error instanceof Error ? error.message : String(error)}). Delete it in the AWS RDS console to stop $0.021/GB-month backup charges.`,
          );
          ec2DbWarnings.push(msg);
          deps.reporter.warn(msg);
        }
      } else if (snapId !== undefined) {
        const msg = deps.redactor.redact(
          `This AWS plugin version cannot delete final Aurora cluster snapshot ${snapId} under --delete-data. Delete it in the AWS RDS console (Snapshots) to stop $0.021/GB-month backup charges.`,
        );
        ec2DbWarnings.push(msg);
        deps.reporter.warn(msg);
      } else {
        const msg =
          "Could not determine the final Aurora cluster snapshot ID after --delete-data destroy. Check the AWS RDS console (Snapshots) and delete any `-final-` cluster snapshot to stop $0.021/GB-month charges.";
        ec2DbWarnings.push(msg);
        deps.reporter.warn(msg);
      }
    }

    deps.reporter.success(`Destroyed AWS deployment ${plan.app.name} in ${target.region}.`);
    if (clearRecordAfterDestroy) await clearOidcRecord(deps, plan, target);
    // Only now that the resources are gone: the records OpsCrew wrote for them.
    // As `runAwsProvision` wrote them: ACM's validation CNAMEs and the record to `app_endpoint`.
    const noted = await notedDomain(deps.paths);
    const live = awsCloudFrontLiveNames(target) ?? [];
    const written = writtenRecords(
      plan,
      outputs,
      {
        validation: "acm_validation_records",
        type: "CNAME",
        address: outputs.app_endpoint,
        www: [plan.dns.domain, noted].some((name) => live.includes(`www.${name}`)),
      },
      noted,
    );
    const sesRecordsToRemove =
      isSes && target.components.edge?.config.keepCloudflareDns !== false
        ? sesDnsRecordsFromOutputs(outputs, {
            dmarcPolicy:
              typeof target.components.email?.config.dmarcPolicy === "string"
                ? target.components.email.config.dmarcPolicy
                : "none",
            includeDmarc: true,
          })
        : [];
    const records = () =>
      removeManagedDns(deps, {
        ...(options.backAt === undefined ? {} : { backAt: options.backAt }),
        plan,
        provider: "AWS",
        ...written,
        records: [...written.records, ...sesRecordsToRemove],
      });
    const recordsLeft = [...(await endDestroy(deps, records, bucket)), ...ec2DbWarnings];
    return { planSummary, destroyed: true, recordsLeft };
  } catch (error) {
    if (protectAgain !== undefined) {
      const what = "the database cluster's protection against deletion";
      await protectAgain().then(
        () =>
          deps.reporter.info(`The destroy failed, so ${what} is on again where it is still there.`),
        (failed: unknown) =>
          deps.reporter.warn(
            `The destroy failed, and OpsCrew couldn't turn ${what} back on: ${deps.redactor.redact(errorText(failed))} Turn it on in the console if you keep the cluster.`,
          ),
      );
    }
    throw error;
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
