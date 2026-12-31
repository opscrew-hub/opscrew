/**
 * AWS provision phase orchestration (Feature 034, T3408).
 *
 * Enforces every non-negotiable safety boundary in core (Constitution I & IV):
 * 1. Credential verification via injected AWS connector (fail-closed).
 * 2. Vendored readable HCL + keyless GitHub Actions OIDC workflow rendered into repo.
 * 3. `tofu plan` + deterministic `@opscrew/secops` AWS policy gate (hard-blocks any violation).
 * 4. Plan-hash-bound approval (`ApprovalGate.request` + `assertApprovedPlan`) before `apply`.
 * 5. Out-of-band secret writes to AWS Secrets Manager / SSM (never in HCL, `.tfstate`, or logs).
 * 6. The domain's records (ACM's validation CNAMEs and the record pointing the domain at
 *    `app_endpoint`) written in its Cloudflare zone through a records plan approved by its hash.
 */
import { resolveCname } from "node:dns/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CloudflareClient, OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudEmailStatus,
  ManagedCloudJob,
  ManagedCloudRenderedFile,
  ManagedCloudSecretWrite,
  ManagedCloudWorker,
  PlanSummary,
  PolicyResult,
} from "@opscrew/contracts";
import { errorText, listText, normalizeHostName, OpsCrewError } from "@opscrew/core";
import {
  contentDigest,
  parseMarker,
  type RenderedFile,
  type RuntimeContext,
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
  renderWorkflowFiles,
  runtimeDir,
  webOnlyFromCloudflare,
} from "@opscrew/iac-templates";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  AWS_CLOUDFRONT_VALIDATED_NAMES,
  AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN,
  type AwsTarget,
  awsCloudFrontLiveNames,
  awsCloudFrontNames,
  type DeployPlan,
  isAwsAuroraDatabaseService,
  isAwsSesEmailService,
  readArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import {
  blockingPolicyFailures,
  evaluateAwsRenderedFilesPolicies,
  evaluatePlanPolicies,
} from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { requireCronInImage } from "../design/cloud-processes";
import { databaseTlsText } from "../design/database-tls";
import { managedRenderInputs } from "../design/managed-php";
import { commandFlags } from "../environments/choice";
import { dualLogins, hostLogin, requireKnownLogin, signedInAs } from "../provision/dual-login";
import { managedPlan, markManagedPlanApplied, saveManagedPlan } from "../provision/managed-plan";
import {
  gatherManagedValues,
  hasGatheredValues,
  hasManagedValues,
  hostValues,
  type LeftPlace,
  lackingVariables,
  leftStorageKeys,
  type ManagedStore,
  type ManagedValue,
  managedBuildInputs,
  managedDatabaseValues,
  managedValuesText,
  type StoreRefusal,
  storeManagedValues,
  storeVariables,
  tooLong,
} from "../provision/managed-values";
import { follows } from "../provision/plan-steps";
import { managedCloudVariableInputs } from "../provision/publish";
import { deploymentRenderContext, readRequirements } from "../provision/render";
import { type RunningCompute, runningVariables } from "../provision/running-variables";
import type { LaterPlan, ProvisionServices } from "../provision/types";
import { ensureDeployKey, writePlanIfChanged } from "../shared";
import { addedProcesses, keepProcesses, mergeFirstText } from "../shared/added-processes";
import { type AppEnvironment, appEnvText, readAppEnvText } from "../shared/app-env";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { findKeptBucket, requireBucketKept, switchApprovalText } from "../shared/cloud-bucket-life";
import { deletedDataTexts, resizedServerTexts } from "../shared/cloud-data";
import { cloudWorkerAndJobNames, cloudWorkersAndJobs, withRunJobs } from "../shared/cloud-jobs";
import { provisionOfStopped } from "../shared/cloud-parts";
import { dataTaskInput, dataTaskText, runDataTask } from "../shared/data-task";
import { deployedDatabaseInput } from "../shared/deployed-database";
import { approveAndWriteRenderedFiles, readValidJson } from "../shared/files";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import {
  beforeChanges,
  previousOutputs,
  provisionCommand,
  stateAddresses,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import {
  appRecords,
  type HeldAddress,
  type ManagedDnsRecord,
  type ManagedDnsZone,
  planChangesNothing,
  type RecordsAfterPlan,
  requireManagedZone,
  syncManagedDns,
  validationPairs,
} from "../shared/managed-dns";
import { noteManagedDomain, removeEarlierDns } from "../shared/managed-dns-left";
import { AWS_RENDERED_FILES, removedText, removeUnrendered } from "../shared/managed-files";
import { deployedResources } from "../shared/managed-place";
import { managedAppServices } from "../shared/managed-services";
import { releaseTaskText, serverReleaseText } from "../shared/release-task";
import { type RunEnd, sayingAtTheEnd } from "../shared/run-end";
import { pgScramSha256Verifier } from "../shared/scram";
import { randomPassword } from "../shared/ssh-keys";
import { subjectChangeText, subjectInput } from "../shared/token-subject";
import { siteForProbeRule } from "../shared/wordpress-site";
import { fileRulesInput } from "../snapshot/cloud-files-rules";
import { deletesOldVersions, fileVersionsText } from "../snapshot/cloud-files-text";
import { readAppValues, writeAppValues } from "../values/record";
import { requireAtlasAccess, withAtlasOrg } from "./atlas-env";
import { AWS_FACTS } from "./facts";
import { awsHostFiles } from "./host";
import {
  type AwsPluginOptions,
  loadAwsPlugin,
  requireAwsTarget,
  resolveAwsConnector,
} from "./loader";
import { replaceHostHint } from "./server";

export interface RunAwsProvisionOptions extends AwsPluginOptions {
  /** Injected IaC engine (`tofu` / `terraform`). */
  readonly engine: IacEngine;
  /** The app's GitHub repository (`owner/repo`). */
  readonly githubRepo: string;
  /** The repository in the subject of its tokens (`shared/token-subject`); absent: `githubRepo`. */
  readonly githubSubjectRepo?: string | undefined;
  /** Explicit plan override (default: `opscrew/plan.yaml`). */
  readonly plan?: DeployPlan;
  /**
   * The app's secret values by environment variable name (each a secret of the plan's `app.env`),
   * written out-of-band AFTER the approved apply to where the compute reads them (never in state).
   */
  readonly secrets?: readonly AwsAppSecretValue[];
  /**
   * How provision asks for the app's values (issue #540). Without it, `secrets` are written as they
   * are and nothing is gathered. An ec2-compose host's values go with its deploy secrets instead,
   * gathered here only when AWS runs its database or cache.
   */
  readonly valueServices?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  /** The domain's Cloudflare zone, required when the plan's DNS is on Cloudflare. */
  readonly cloudflare?: ManagedDnsZone;
  /** A move's new side (feature 104): the domain keeps leading to the old one. */
  readonly holdAddress?: boolean;
  /** Optional custom AWS endpoint URL (e.g., `http://localhost:4566` for `floci`). */
  readonly endpointUrl?: string;
  /** When true, stops after rendering, planning, and policy checks without applying. */
  readonly planOnly?: boolean;
  /**
   * Every hash given with `--approve`: one that names this cloud's saved plan (from an earlier
   * `--plan-only`) is applied instead of planning again.
   */
  readonly approveHashes?: readonly string[];
  /** CNAME lookups in public DNS, to see ACM's validation records (default `node:dns/promises`). */
  readonly resolveCname?: CnameLookup;
}

/** One of the app's secret values, by its environment variable name. */
export interface AwsAppSecretValue {
  readonly name: string;
  readonly value: string;
}

/** The app's secret environment variables: the plan's `app.env` entries marked `secret`. */
export function awsSecretNames(plan: DeployPlan): string[] {
  return plan.app.env.filter((variable) => variable.secret).map((variable) => variable.name);
}

/**
 * The plan's probe settings as the AWS render takes them: `security.wafCustomRules` off, a
 * WordPress site's `/xmlrpc.php` left open (`security.wordpressXmlrpc`, T8315), and the probes only
 * at the start of the path (`security.probeRule`, #629). Empty for a plan with none of them, so its
 * files stay as they were.
 */
export function probeRenderInputs(plan: DeployPlan): {
  wafCustomRules?: false;
  wordpressXmlrpc?: true;
  probeRule?: "root";
} {
  return {
    ...(plan.security.wafCustomRules ? {} : { wafCustomRules: false as const }),
    ...(plan.security.wordpressXmlrpc === true ? { wordpressXmlrpc: true as const } : {}),
    ...(plan.security.probeRule === undefined ? {} : { probeRule: plan.security.probeRule }),
  };
}

/** The app's enabled workers (the plan's `processes.workers`), as the AWS renderers take them. */
export function awsWorkers(plan: DeployPlan): ManagedCloudWorker[] {
  return plan.processes.workers
    .filter((worker) => worker.enabled)
    .map(({ name, command, count, single, memoryMb, stopGraceSeconds }) => ({
      name,
      command,
      count,
      single,
      memoryMb,
      stopGraceSeconds,
    }));
}

/** The app's workers and the scheduled jobs that EventBridge Scheduler starts, for the renderers. */
export function awsProcesses(plan: DeployPlan): {
  workers: ManagedCloudWorker[];
  jobs?: ManagedCloudJob[];
} {
  const { jobs } = cloudWorkersAndJobs(plan);
  return { workers: awsWorkers(plan), ...(jobs === undefined ? {} : { jobs }) };
}

/** Whether the target keeps the app's secrets together in one Secrets Manager secret. */
export function awsSecretsBundled(target: AwsTarget): boolean {
  return target.components.secrets?.service === "secrets-manager-bundle";
}

/** The Secrets Manager secret holding all of the app's secrets as JSON (the bundle). */
export function awsSecretBundleName(plan: DeployPlan, environment: string): string {
  return `opscrew/${plan.app.name}/${environment}/app-env`;
}

/** The write of one value as SSM's parameter of its own. */
const ssmWrite = (
  plan: DeployPlan,
  environment: string,
  { name, value }: AwsAppSecretValue,
): ManagedCloudSecretWrite => ({
  store: "ssm-parameter",
  name: `/opscrew/${plan.app.name}/${environment}/${name}`,
  value,
});

/**
 * The store writes of the app's secret values, where the AWS plugin's compute reads them: an SSM
 * `SecureString` parameter `/opscrew/<app>/<env>/<NAME>` each, or with the Secrets Manager bundle
 * one JSON secret `opscrew/<app>/<env>/app-env` holding them all. Refuses a value for a variable
 * that isn't among `names` (the plan's secrets; the app would never get it). The bundle is written whole: from
 * `current` (its JSON now, on rotation) with only these keys changed, or else from these values,
 * which must then hold every one of the app's secrets.
 */
export function awsSecretWrites(
  plan: DeployPlan,
  target: AwsTarget,
  environment: string,
  values: readonly AwsAppSecretValue[],
  current?: Readonly<Record<string, string>>,
  names: readonly string[] = awsSecretNames(plan),
): ManagedCloudSecretWrite[] {
  if (values.length === 0) return [];
  const undeclared = values.filter((v) => !names.includes(v.name)).map((v) => v.name);
  if (undeclared.length > 0) {
    const one = undeclared.length === 1;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${undeclared.join(", ")} ${one ? "is" : "are"} not among the app's secrets, so the app would never get ${one ? "it" : "them"}. Mark ${one ? "it" : "them"} secret in app.env in opscrew/plan.yaml, or leave ${one ? "it" : "them"} out, and try again.`,
    );
  }
  if (!awsSecretsBundled(target)) return values.map((v) => ssmWrite(plan, environment, v));
  const missing =
    current === undefined ? names.filter((name) => !values.some((v) => v.name === name)) : [];
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app's secrets are kept together in one Secrets Manager secret, which is written whole, and ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no value. Give every secret of app.env a value and run provision again.`,
    );
  }
  return [
    {
      store: "secrets-manager",
      name: awsSecretBundleName(plan, environment),
      value: JSON.stringify({
        ...current,
        ...Object.fromEntries(values.map((v) => [v.name, v.value])),
      }),
    },
  ];
}

export interface AwsProvisionResult {
  readonly accountId?: string;
  readonly renderedFiles: readonly string[];
  readonly planSummary: PlanSummary;
  readonly policyResults: readonly PolicyResult[];
  readonly applied: boolean;
  readonly applyResult?: IacApplyResult;
  readonly writtenSecretNames: readonly string[];
  /** The records the domain needs (validation, then the app's), as far as the outputs tell. */
  readonly dnsRecords: readonly ManagedDnsRecord[];
  /** With `holdAddress`: the records that send visitors to the app here, for later. */
  readonly heldDnsRecords?: readonly ManagedDnsRecord[];
  /** The Cloudflare records plan's hash while it waits for approval (`planOnly`). */
  readonly dnsPlanHash?: string;
  /** What to do before the next push, when the workflow on the branch no longer fits. */
  readonly mergeFirst?: string;
  /** The hash of the deletion of the records at the domain before, while it waits (`planOnly`). */
  readonly leftDnsPlanHash?: string;
  /** With `planOnly`: the plans that can only be made after this one (`ProvisionResult.later`). */
  readonly later?: LaterPlan[];
  /** What the approval of the plan takes typed, when it takes something (`planOnly`). */
  readonly typedName?: string;
  /**
   * An ec2-compose host's public address (`instance_public_ip`), once applied or up to date: where
   * provision pins its SSH host key and the deploy reaches it (#87).
   */
  readonly serverHost?: string;
  /** True when this apply created or replaced `aws_instance.app` (new host, not a legacy one). */
  readonly serverCreated?: boolean;
  /** An ec2-compose host's app settings with the addresses of its database and cache at AWS. */
  readonly appEnvironment?: AppEnvironment;
}

/**
 * The files OpsCrew's server deploy workflow deploys an ec2-compose host with (#87), as on its own
 * servers: the app's Compose file, the edge's (Caddy) Compose file and site, and the workflow with
 * the files of its deploy steps.
 */
function ec2ComposeServerFiles(plan: DeployPlan, ctx: RuntimeContext): RenderedFile[] {
  return [
    renderCompose(plan, {
      serverAgent: ctx.serverAgent,
      opscrewVersion: ctx.opscrewVersion,
      loadBalancerStage: ctx.loadBalancerStage,
    }),
    ...renderRuntimeFiles(plan, ctx),
    ...renderEdgeSite(plan, ctx),
    ...renderWorkflowFiles(plan, ctx),
  ];
}

/**
 * Cloudflare's current IP ranges when its proxy serves an ec2-compose host's domain, as OpsCrew's
 * servers read them (#87): the site's Caddy trusts the visitor's address only from them. None for
 * DNS only or another DNS provider, and nothing is read then.
 */
export async function proxyRanges(
  deps: Pick<PhaseDeps, "fetch" | "version">,
  plan: DeployPlan,
): Promise<string[] | undefined> {
  if (plan.dns.provider !== "cloudflare" || plan.dns.domain === undefined || !plan.dns.proxied) {
    return undefined;
  }
  const ranges = await new CloudflareClient({
    fetch: deps.fetch,
    version: deps.version,
  }).getIpRanges();
  const ipv4 = z.array(z.cidrv4()).parse(ranges.ipv4);
  const ipv6 = z.array(z.cidrv6()).parse(ranges.ipv6);
  return [...ipv4, ...ipv6];
}

/**
 * The input that limits an ec2-compose host's web ports to Cloudflare's `ranges`, as OpsCrew's
 * servers are limited (#87): only behind Cloudflare's proxy with `security.httpAllowedFrom: edge`.
 */
export function webAllowedCidrs(
  plan: DeployPlan,
  ranges: readonly string[] | undefined,
): { webAllowedCidrs?: readonly string[] } {
  return ranges !== undefined && webOnlyFromCloudflare(plan) ? { webAllowedCidrs: ranges } : {};
}

/** GitHub Actions' OIDC identity provider, when this app's infrastructure created it. */
export const OIDC_PROVIDER_ADDRESS = "aws_iam_openid_connect_provider.github";

/**
 * Whether the app's OpenTofu state (the local `terraform.tfstate` in `infraDir`) holds the GitHub
 * OIDC provider: this app's infrastructure created it, whatever the plan records (#87).
 */
export async function stateHasOidcProvider(
  engine: Pick<IacEngine, "stateResources">,
  infraDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return (await oidcProviderInState(engine, infraDir, env)) === true;
}

/**
 * Whether the app's local OpenTofu state holds the GitHub OIDC provider: `undefined` when there is
 * no local `terraform.tfstate` (none yet, or a remote backend), so nothing is known.
 */
export async function oidcProviderInState(
  engine: Pick<IacEngine, "stateResources">,
  infraDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean | undefined> {
  return (await stateAddresses(engine, infraDir, env))?.includes(OIDC_PROVIDER_ADDRESS);
}

/**
 * Whether this app's infrastructure creates the account's GitHub Actions OIDC identity provider
 * (#87): yes once recorded, or when the app's state already holds it (an apply whose record was
 * lost); otherwise only when the account has none, which the connector reads. A refused read
 * stops (the connector names the permission), so an account that has one never tries to create a
 * second.
 *
 * ec2-compose deploys over SSH and uses none, so it never asks. When the app's earlier compute
 * created one (recorded, or in the state), the answer is still true: for ec2-compose the renderer
 * then takes the provider out of the state with a `removed` block instead of deleting it in AWS.
 */
async function oidcProviderChoice(
  deps: Pick<PhaseDeps, "env" | "reporter">,
  input: {
    target: AwsTarget;
    connector: ManagedCloudConnector;
    engine: IacEngine;
    infraDir: string;
  },
): Promise<boolean> {
  const { target, connector, engine, infraDir } = input;
  const ours =
    target.createOidcProvider === true || (await stateHasOidcProvider(engine, infraDir, deps.env));
  if (target.compute === "ec2-compose") {
    if (ours) {
      deps.reporter.info(
        "ec2-compose deploys over SSH and needs no GitHub OIDC provider, so this plan takes the one this app created out of its state and leaves it in your AWS account, where other apps may sign in through it.",
      );
    }
    return ours;
  }
  if (ours) return true;
  if (connector.githubOidcProviderExists === undefined) return false;
  if (await connector.githubOidcProviderExists()) return false;
  deps.reporter.info(
    "Your AWS account has no GitHub OIDC identity provider yet, so this plan creates it with the app: GitHub Actions signs in to AWS through it. It is shared by the whole account, so `opscrew destroy` keeps it.",
  );
  return true;
}

/**
 * Records in the plan that this app's infrastructure created the GitHub OIDC provider, once an
 * apply succeeded (or found it in the state), so later runs and drift render the same file. For
 * ec2-compose, whose apply took the provider out of the state, the record goes instead.
 */
async function recordOidcProvider(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  plan: DeployPlan,
  target: AwsTarget,
  created: boolean,
): Promise<DeployPlan> {
  if (target.compute === "ec2-compose") {
    if (target.createOidcProvider === undefined) return plan;
    const { createOidcProvider: _forgotten, ...rest } = target;
    const recorded = { ...plan, target: rest };
    await writePlanIfChanged(deps, recorded);
    return recorded;
  }
  if (!created || target.createOidcProvider === true) return plan;
  const recorded = { ...plan, target: { ...target, createOidcProvider: true } };
  await writePlanIfChanged(deps, recorded);
  return recorded;
}

/** Looks up a name's CNAME targets in public DNS (`node:dns/promises`'s `resolveCname`). */
export type CnameLookup = (name: string) => Promise<string[]>;

/** One ACM validation record of the last apply's `acm_validation_records`. */
export interface AcmValidationRecord {
  /** The name it validates (derived from the record's name in outputs from before it was listed). */
  readonly domain: string;
  readonly name: string;
  readonly value: string;
}

/** The validation records `acm_validation_records` lists. */
function acmValidationRecords(output: unknown): AcmValidationRecord[] {
  return (Array.isArray(output) ? output : []).flatMap((item: unknown) => {
    const { domain, name, value } = (item ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || typeof value !== "string") return [];
    return [
      {
        domain: normalizeHostName(
          typeof domain === "string" ? domain : name.replace(/^_[^.]+\./, ""),
        ),
        name: normalizeHostName(name),
        value: normalizeHostName(value),
      },
    ];
  });
}

/**
 * The names of `names` ACM can't validate yet: their validation record, as the last apply listed
 * it, doesn't resolve to its value in public DNS (or isn't listed at all), as ACM checks it. With
 * the records of the listed ones, to say what to write.
 */
export async function unvalidatedNames(
  names: readonly string[],
  previous: unknown,
  lookup: CnameLookup,
): Promise<{ names: string[]; records: AcmValidationRecord[] }> {
  const listed = acmValidationRecords(previous);
  const missing: string[] = [];
  const records: AcmValidationRecord[] = [];
  for (const name of new Set(names.map(normalizeHostName))) {
    const record = listed.find((r) => r.domain === name);
    const found =
      record === undefined
        ? []
        : await lookup(record.name).then(
            (targets) => targets.map(normalizeHostName),
            () => [],
          );
    if (record !== undefined && found.includes(record.value)) continue;
    missing.push(name);
    if (record !== undefined && !records.some((r) => r.name === record.name)) records.push(record);
  }
  return { names: missing, records };
}

/**
 * `target` with the names CloudFront may serve (`edge.validatedNames`): the names it should serve,
 * once the last apply created their certificate (the `cloudfront_certificate_names` output) and
 * their validation records resolve in public DNS; else the names recorded before. Only then does
 * an apply wait on that certificate and move the distribution to it. `waiting` holds what keeps
 * the names back: their records not visible yet.
 */
export async function withValidatedNames(
  plan: Pick<DeployPlan, "dns">,
  target: AwsTarget,
  previous: Readonly<Record<string, unknown>>,
  lookup: CnameLookup,
): Promise<{ target: AwsTarget; waiting?: Awaited<ReturnType<typeof unvalidatedNames>> }> {
  const edge = target.components.edge;
  const domain = plan.dns.domain;
  if (edge?.service !== AWS_CLOUDFRONT_EDGE_SERVICE || domain === undefined) return { target };
  const names = awsCloudFrontNames(domain, plan.dns.www);
  const wanted = names.join(" ");
  if (edge.config[AWS_CLOUDFRONT_VALIDATED_NAMES] === wanted) return { target };
  const created = previous.cloudfront_certificate_names;
  if (!Array.isArray(created) || !created.includes(wanted)) return { target };
  const waiting = await unvalidatedNames(names, previous.acm_validation_records, lookup);
  if (waiting.names.length > 0) return { target, waiting };
  return {
    target: {
      ...target,
      components: {
        ...target.components,
        edge: { ...edge, config: { ...edge.config, [AWS_CLOUDFRONT_VALIDATED_NAMES]: wanted } },
      },
    },
  };
}

/** The records lines of a message: `  CNAME <name> → <value>`. */
function recordLines(records: readonly AcmValidationRecord[]): string {
  return records.map((r) => `  CNAME ${r.name} → ${r.value}`).join("\n");
}

/** Where the domain's validation records get written, for a message. */
function whereRecordsGo(plan: Pick<DeployPlan, "dns">, target: AwsTarget): string {
  if (cloudFrontInRoute53(target)) {
    return "OpenTofu writes them in the domain's Route 53 zone: check that the zone it uses (edge.route53Zone) is the one the domain's name servers point at.";
  }
  return plan.dns.provider === "cloudflare"
    ? "OpsCrew offers them at Cloudflare again after this run's apply; approve them, and the next run goes on."
    : "Create them at your DNS provider, each DNS only, then run `npx opscrew provision` again.";
}

/** Records in the plan the names CloudFront may serve, as this run rendered them, for drift. */
async function recordValidatedNames(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  plan: DeployPlan,
  rendered: AwsTarget,
): Promise<void> {
  const target = requireAwsTarget(plan);
  const names = rendered.components.edge?.config[AWS_CLOUDFRONT_VALIDATED_NAMES];
  const edge = target.components.edge;
  if (edge === undefined || names === undefined) return;
  if (edge.config[AWS_CLOUDFRONT_VALIDATED_NAMES] === names) return;
  await writePlanIfChanged(deps, {
    ...plan,
    target: {
      ...target,
      components: {
        ...target.components,
        edge: { ...edge, config: { ...edge.config, [AWS_CLOUDFRONT_VALIDATED_NAMES]: names } },
      },
    },
  });
}

/**
 * The names an apply of `planJson` would wait on: each certificate validation it creates waits
 * until ACM validates its certificate's names (`aws_acm_certificate_validation.<n>` validates
 * `aws_acm_certificate.<n>`).
 */
export function waitedValidationNames(planJson: unknown): string[] {
  const changes = z
    .object({
      resource_changes: z
        .array(
          z.object({
            address: z.string(),
            type: z.string(),
            change: z.object({ actions: z.array(z.string()), after: z.unknown().optional() }),
          }),
        )
        .default([]),
    })
    .safeParse(planJson);
  if (!changes.success) return [];
  const certificate = z.object({
    domain_name: z.string(),
    subject_alternative_names: z.array(z.string()).nullish(),
  });
  const names: string[] = [];
  for (const change of changes.data.resource_changes) {
    if (change.type !== "aws_acm_certificate_validation") continue;
    if (!change.change.actions.includes("create")) continue;
    const address = change.address.replace(
      /^aws_acm_certificate_validation\./,
      "aws_acm_certificate.",
    );
    const after = certificate.safeParse(
      changes.data.resource_changes.find((c) => c.address === address)?.change.after,
    );
    if (!after.success) continue;
    names.push(after.data.domain_name, ...(after.data.subject_alternative_names ?? []));
  }
  return names;
}

/** Where the app's values go. */
const STORE = "AWS Secrets Manager or SSM Parameter Store";

/** The app's own address without a domain: plain HTTP only at the load balancer itself. */
function awsAppUrl(
  target: AwsTarget,
  outputs: Readonly<Record<string, unknown>>,
): string | undefined {
  const address = outputs.app_endpoint ?? serverHostOf(outputs);
  if (typeof address !== "string" || address === "") return undefined;
  if (address.includes("://")) return address;
  const plain =
    target.compute !== "lambda-web" &&
    target.components.edge?.service !== AWS_CLOUDFRONT_EDGE_SERVICE;
  return `${plain ? "http" : "https"}://${address}`;
}

/**
 * The Secrets Manager bundle's JSON now, each value hidden from anything OpsCrew prints;
 * `undefined` before its first value.
 */
export async function awsBundleValues(
  deps: Pick<PhaseDeps, "redactor">,
  connector: Pick<ManagedCloudConnector, "readSecret">,
  region: string,
  name: string,
): Promise<Record<string, string> | undefined> {
  const text = await connector.readSecret?.({ region, name });
  if (text === undefined) return undefined;
  const parsed = z.record(z.string(), z.string()).safeParse(parseJson(text));
  if (!parsed.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} doesn't hold the app's secrets as a JSON object of text values, so OpsCrew can't change some of them without losing the others, and left it as it is.`,
    );
  }
  for (const [key, value] of Object.entries(parsed.data)) deps.redactor.addLiteral(value, key);
  return parsed.data;
}

/** `connector`, which tells what the design's own store holds: the bundle's keys, or SSM's names. */
export function awsStoreReader(
  deps: Pick<PhaseDeps, "redactor" | "paths">,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
): Pick<ManagedCloudConnector, "storedSecrets" | "earlierSecrets" | "readCachePassword"> {
  if (!awsSecretsBundled(target)) return connector;
  return {
    earlierSecrets: connector.earlierSecrets,
    storedSecrets: async ({ region, names }) => {
      const bundle = awsSecretBundleName(plan, deps.paths.environment);
      const values = (await awsBundleValues(deps, connector, region, bundle)) ?? {};
      return names.filter((name) => Object.hasOwn(values, name));
    },
  };
}

/**
 * The compute the app runs on now, by the state's addresses. An ec2-compose host says nothing here:
 * each of its deploys writes all of its settings.
 */
function awsRuns(
  held: readonly string[],
  input: { plan: DeployPlan; target: AwsTarget; environment: string },
): RunningCompute | undefined {
  const { plan, target, environment } = input;
  if (held.includes("aws_ecs_service.app")) {
    return {
      computeKind: "ecs-fargate",
      address: "aws_ecs_service.app",
      title: "the app's ECS service",
      // Not with the deploy workflow in the repository, which may still set it.
      removal: "in the ECS console, with a new revision of the task definition for the service",
    };
  }
  if (held.includes("aws_lightsail_container_service.app")) {
    return {
      computeKind: "lightsail-containers",
      address: "aws_lightsail_container_service.app",
      title: "the app's Lightsail container service",
      removal: "in the Lightsail console, with a new deployment",
    };
  }
  if (!held.includes("aws_lambda_function.app")) return undefined;
  return {
    computeKind: "lambda-web",
    address: "aws_lambda_function.app",
    title: "the app's Lambda function",
    removal: "in the function's configuration in the Lambda console",
    ...(target.compute === "lambda-web"
      ? {
          storeItself: (name) =>
            awsSecretsBundled(target)
              ? `the key ${name} of ${awsSecretBundleName(plan, environment)} in Secrets Manager`
              : `/opscrew/${plan.app.name}/${environment}/${name} in SSM Parameter Store, as a SecureString`,
        }
      : {}),
  };
}

/** What holds the app's values: SSM, the Secrets Manager secret with all of them, or an EC2 server. */
type AwsPlace = "ssm" | "bundle" | "host";

const SSM = "SSM Parameter Store";

/** Where the design puts the app's values. */
function awsDesignedPlace(target: AwsTarget): AwsPlace {
  if (target.compute === "ec2-compose") return "host";
  return awsSecretsBundled(target) ? "bundle" : "ssm";
}

/** What runs the app, but for an EC2 server. */
const AWS_SERVICES = [
  "aws_ecs_service.app",
  "aws_lightsail_container_service.app",
  "aws_lambda_function.app",
];

/**
 * What only an app that reads a store has beside its service. Lambda's function comes with the
 * app's first image, after a whole apply, and a service that someone deleted leaves its definition.
 * On the way to an EC2 server they say nothing: a move that stopped halfway leaves them too.
 */
const AWS_SERVICE_PARTS = ["aws_ecs_task_definition.app", "aws_iam_role.lambda_exec"];

/**
 * Where the running app has its values, by the state's addresses and outputs: an earlier design's
 * place, until an apply. `undefined` before the first one. `nowhere` after one that stopped between
 * the old service or server and the new: a store may then have values from before the app left it.
 */
function awsPlace(
  held: readonly string[],
  to: AwsPlace,
  outputs: Readonly<Record<string, unknown>> = {},
): AwsPlace | "nowhere" | undefined {
  const service = held.some((address) => AWS_SERVICES.includes(address));
  const host = held.includes("aws_instance.app") || serverHostOf(outputs) !== undefined;
  if (host && !service) return "host";
  if (held.length === 0 && Object.keys(outputs).length === 0) return undefined;
  const part = to !== "host" && AWS_SERVICE_PARTS.some((one) => held.includes(one));
  if (held.length > 0 && !service && !part) return "nowhere";
  return held.includes("aws_secretsmanager_secret.app_env") ? "bundle" : "ssm";
}

/** What the app's values leave with this run. */
interface AwsLeftPlace {
  at: AwsPlace;
  values: readonly ManagedValue[];
  /** The app runs nowhere: what a store has, for what this computer's record lacks. */
  fills?: true;
  /** An apply stopped before the bundle had its values, which SSM may have older ones of. */
  unfinished?: true;
}

/**
 * What has the app's values, when the design puts them elsewhere: the store an earlier design chose,
 * which this run may delete, or an EC2 server, whose values only this computer's record can say.
 * @throws OpsCrewError `PHASE_PRECONDITION` when AWS doesn't show them; nothing changed.
 */
async function awsLeftPlace(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    target: AwsTarget;
    connector: ManagedCloudConnector;
    at: ReturnType<typeof awsPlace>;
    /** The state's addresses. */
    held: readonly string[];
    again: string;
  },
): Promise<AwsLeftPlace | undefined> {
  const { plan, target, connector, at, held, again } = input;
  const to = awsDesignedPlace(target);
  if (at === undefined || (at === to && to !== "bundle")) return undefined;
  if (at === "host") return { at, values: [] };
  const { environment } = deps.paths;
  const { region } = target;
  const fromBundle = async () => {
    if (connector.readSecret === undefined) throw outdatedPlugin();
    const found = await awsBundleValues(
      deps,
      connector,
      region,
      awsSecretBundleName(plan, environment),
    );
    return Object.entries(found ?? {}).map(([name, value]) => ({ name, value }));
  };
  const fromSsm = async () => {
    if (connector.storedValues === undefined) throw outdatedPlugin();
    return connector.storedValues({ region, appName: plan.app.name, environment });
  };
  if (at === "nowhere") {
    const bundled = held.includes("aws_secretsmanager_secret.app_env");
    return awsFills(deps, { plan, again, bundled, fromBundle, fromSsm });
  }
  const names = storeVariables(plan).map(({ name }) => name);
  const read = async <T>(where: string, needs: string, get: () => Promise<T>): Promise<T> => {
    try {
      return await get();
    } catch (error) {
      const it = names.length === 1 ? "it" : "them";
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        deps.redactor.redact(
          `The app has ${listText(names)} in ${where}, and OpsCrew can't read ${it} there: ${errorText(error).replace(/\.$/, "")}. Nothing was changed.`,
        ),
        {
          hint: `The credentials in this terminal need ${needs}. With them, run \`${again}\` again: it takes the values along.`,
          cause: error,
        },
      );
    }
  };
  if (at === "bundle") {
    const values = await read(
      `${awsSecretBundleName(plan, environment)} in Secrets Manager`,
      "`secretsmanager:GetSecretValue`",
      fromBundle,
    );
    if (values.length > 0) return to === "bundle" ? undefined : { at, values };
    // It never had one: what the app has is still in SSM.
  }
  const values = await read(SSM, "`ssm:GetParametersByPath` and `kms:Decrypt`", fromSsm);
  if (at === "ssm" && held.some((address) => AWS_SERVICES.includes(address))) return { at, values };
  // Before that apply the values went to SSM too, except one SSM doesn't take: what it has for that
  // one is older than this computer's.
  const { app: mine = {} } = (await readAppValues(deps)) ?? {};
  const older = ({ name }: ManagedValue) => {
    const value = mine[name];
    return value !== undefined && ssmRefusal([{ name, value }]) !== undefined;
  };
  return {
    at: "ssm",
    values: values.filter((one) => !older(one)),
    unfinished: true,
  };
}

/**
 * What a store has while the app runs nowhere: for the values this computer's record lacks, and to
 * tell which others differ. The record wins, since a store may have older ones; without a record
 * nothing here is sure to be the app's, so no store is read at all.
 * @throws OpsCrewError `PHASE_PRECONDITION` when OpsCrew would make up a value that a store it can't
 * read may have; nothing changed.
 */
async function awsFills(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    again: string;
    /** The state still has the bundle. */
    bundled: boolean;
    fromBundle: () => Promise<ManagedValue[]>;
    fromSsm: () => Promise<readonly ManagedValue[]>;
  },
): Promise<AwsLeftPlace> {
  const { plan, again, bundled, fromBundle, fromSsm } = input;
  const nothing: AwsLeftPlace = { at: "ssm", values: [], fills: true };
  if (!(await hasGatheredValues(deps))) return nothing;
  const lacking = await lackingVariables(deps, plan);
  try {
    const kept = bundled ? await fromBundle() : [];
    if (kept.length > 0) return { at: "bundle", values: kept, fills: true };
    return { ...nothing, values: await fromSsm() };
  } catch (error) {
    const why = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
    const made = lacking.filter(({ source }) => source === "generated").map(({ name }) => name);
    const text = (list: readonly string[]) =>
      `This computer's record doesn't have ${listText(list)}, and OpsCrew can't tell whether AWS does: ${why}.`;
    if (made.length === 0) {
      deps.reporter.warn(
        lacking.length > 0
          ? text(lacking.map(({ name }) => name))
          : `OpsCrew can't tell whether AWS has other values of the app's than this computer: ${why}.`,
      );
      return nothing;
    }
    const it = made.length === 1 ? "it" : "them";
    throw new OpsCrewError("PHASE_PRECONDITION", `${text(made)} Nothing was changed.`, {
      hint: `The credentials in this terminal need \`ssm:GetParametersByPath\`, \`kms:Decrypt\` and \`secretsmanager:GetSecretValue\`. Or set ${it} in this terminal to the app's own. Then run \`${again}\` again.`,
      cause: error,
    });
  }
}

const outdatedPlugin = () =>
  new Error("this version of the AWS plugin can't (update it with `opscrew plugin add aws`)");

/** What the approval says of `left`, for {@link gatherManagedValues}. */
function awsLeftText(
  plan: DeployPlan,
  { at, values, fills, unfinished }: AwsLeftPlace,
  input: { to: AwsPlace; environment: string },
): LeftPlace {
  const { to, environment } = input;
  const bundle = `${awsSecretBundleName(plan, environment)} in Secrets Manager`;
  const first = to === "ssm" ? "OpsCrew writes them there before the apply" : undefined;
  const after = {
    ssm: `The old ones stay in ${SSM}.`,
    bundle: `${first === undefined ? "The" : `${first}, and the`} apply deletes ${bundle}, which AWS can restore for 30 days.`,
    host: `${first ?? `OpsCrew writes over those ${SSM} has from before, too`}.`,
  }[at];
  const names = { ssm: SSM, bundle, host: "the app's EC2 server" };
  const deploy =
    at === "host" || to === "host"
      ? ""
      : " Deploy right after: until that deploy, a copy of the app that AWS starts anew can't read its values.";
  return {
    values,
    from: names[at],
    ...(at === "host" ? { server: true as const } : {}),
    ...(fills === true ? { fills } : {}),
    ...(unfinished === true ? { unsure: true as const } : {}),
    to: to === "host" ? "the settings of its deploy in GitHub" : names[to],
    after: `${after}${deploy}`,
  };
}

/**
 * Stops a command that writes to the design's store while the app's values are still where an earlier
 * design put them: the next provision takes those along, over what the command wrote.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireAwsStoreInUse(deps: PhaseDeps, plan: DeployPlan): Promise<void> {
  if (plan.target.provider !== "aws") return;
  const target = requireAwsTarget(plan);
  const resources = await deployedResources(deps.paths, plan);
  const held = resources.map(({ type, name }) => `${type}.${name}`);
  const at = awsPlace(held, awsDesignedPlace(target));
  const names = { ssm: SSM, bundle: "Secrets Manager", host: "its EC2 server's settings" };
  let text: string;
  if (at === "nowhere") {
    text =
      "The last provision stopped before the app had its new service or server, so nothing reads its values yet";
  } else if (at !== undefined && at !== awsDesignedPlace(target)) {
    text = `The app has its values in ${names[at]} until the next provision, which moves them as opscrew/plan.yaml says`;
  } else {
    if (at !== "bundle") return;
    const connector = resolveAwsConnector(await loadAwsPlugin(deps, {}), deps, {});
    if (connector.readSecret === undefined) return;
    const bundle = awsSecretBundleName(plan, deps.paths.environment);
    const values = await awsBundleValues(deps, connector, target.region, bundle);
    if (Object.keys(values ?? {}).length > 0) return;
    text = `${bundle} in Secrets Manager has no value yet: the last provision stopped before it wrote the app's there`;
  }
  throw new OpsCrewError("PHASE_PRECONDITION", `${text}. Nothing was rotated.`, {
    hint: `Run \`${await provisionCommand(deps)}\` first, then this command again.`,
  });
}

const KB = 1024;

/**
 * Why AWS wouldn't take the app's `values`, before anything is planned: a standard parameter's 4 KB
 * and double braces, or the bundle's 64 KB with the other keys it has.
 */
async function awsStoreRefusal(
  deps: Pick<PhaseDeps, "redactor" | "paths">,
  input: { plan: DeployPlan; target: AwsTarget; connector: ManagedCloudConnector },
  values: readonly ManagedValue[],
): Promise<StoreRefusal | undefined> {
  const { plan, target, connector } = input;
  if (awsSecretsBundled(target)) {
    const { environment } = deps.paths;
    const bundle = awsSecretBundleName(plan, environment);
    const current = await awsBundleValues(deps, connector, target.region, bundle);
    const given = Object.fromEntries(values.map(({ name, value }) => [name, value]));
    if (Buffer.byteLength(JSON.stringify({ ...current, ...given })) <= 64 * KB) return undefined;
    const sizes = values.map(({ value }) => Buffer.byteLength(value));
    const longest = values[sizes.indexOf(Math.max(...sizes))]?.name ?? "one of them";
    return {
      text: `The app's secrets are longer together than the 64 KB that one Secrets Manager secret takes, and ${longest} is the longest`,
      hint: "Shorten it, or keep each secret by itself in SSM Parameter Store (up to 4 KB each) with `opscrew design --set secrets.service=ssm-parameter-store-standard`.",
    };
  }
  return ssmRefusal(values);
}

/** Why SSM wouldn't take one of `values`: a standard parameter's 4 KB, and double braces. */
function ssmRefusal(values: readonly ManagedValue[]): StoreRefusal | undefined {
  const hint =
    "Change it, or keep the app's secrets in Secrets Manager (up to 64 KB together, any text) with `opscrew design --set secrets.service=secrets-manager-bundle`.";
  const braces = values.find(({ value }) => value.includes("{{"));
  return (
    tooLong(values, 4 * KB, SSM, hint) ??
    (braces === undefined
      ? undefined
      : {
          text: `${braces.name} has a text in double braces, which SSM Parameter Store reads as a reference to another parameter and refuses`,
          hint,
        })
  );
}

/** Where the app's values go: SSM's parameters, or the bundle with its other keys as they are. */
export function awsValueStore(
  deps: Pick<PhaseDeps, "redactor" | "paths">,
  input: { plan: DeployPlan; target: AwsTarget; connector: ManagedCloudConnector },
): ManagedStore {
  const { plan, target, connector } = input;
  const { region } = target;
  const { environment } = deps.paths;
  const isEc2Pg = target.components.database?.service === "ec2-ebs-postgres";
  const isAuroraPg = target.components.database?.service === "aurora-postgres-serverless-v2";
  const writeReleaseDbSecrets = async (
    kind: "ec2-ebs" | "aurora-serverless-v2",
    outputs: Readonly<Record<string, unknown>>,
    ownerPassword: string,
  ): Promise<void> => {
    if (plan.app.releaseCommand === undefined) return;
    const ownerValues = await managedDatabaseValues(plan, {
      managed: {
        database: { engine: "postgres", kind, placement: "dedicated" },
      },
      facts: undefined,
      outputs: { ...outputs, database_user: "app_owner" },
      password: ownerPassword,
    });
    if (ownerValues.length === 0) return;
    const writes: ManagedCloudSecretWrite[] = awsSecretsBundled(target)
      ? [
          {
            store: "secrets-manager",
            name: `opscrew/${plan.app.name}/${environment}/release-db`,
            value: JSON.stringify(
              Object.fromEntries(ownerValues.map(({ name, value }) => [name, value])),
            ),
          },
        ]
      : ownerValues.map(({ name, value }) => ({
          store: "ssm-parameter",
          name: `/opscrew/${plan.app.name}/${environment}/release/${name}`,
          value,
        }));
    await connector.writeSecrets({ region, secrets: writes });
  };
  return {
    provider: "aws",
    connector,
    region,
    store: target.compute === "ec2-compose" ? "this computer's record" : STORE,
    writes: async (list) => {
      const names = list.map(({ name }) => name);
      const current = awsSecretsBundled(target)
        ? ((await awsBundleValues(
            deps,
            connector,
            region,
            awsSecretBundleName(plan, environment),
          )) ?? {})
        : undefined;
      return awsSecretWrites(plan, target, environment, list, current, names);
    },
    readValue: async (name) => {
      // A server's settings went with its deploy: only the record of what that got can be read.
      if (target.compute === "ec2-compose") return (await readAppValues(deps))?.app[name];
      if (awsSecretsBundled(target)) {
        const bundle = await awsBundleValues(
          deps,
          connector,
          region,
          awsSecretBundleName(plan, environment),
        ).catch(() => undefined);
        return bundle?.[name];
      }
      const param = `/opscrew/${plan.app.name}/${environment}/${name}`;
      const direct = await connector.readSecret?.({ region, name: param }).catch(() => undefined);
      if (direct !== undefined && direct !== "") return direct;
      const all = await connector
        .storedValues?.({ region, appName: plan.app.name, environment })
        .catch(() => undefined);
      return all?.find((v) => v.name === name)?.value;
    },
    ...(isAuroraPg && connector.setDatabasePassword !== undefined
      ? {
          setDatabaseLogins: async ({ instance, runtimePassword, outputs, hash, rotate }) => {
            const setPw = connector.setDatabasePassword;
            if (setPw === undefined) return;
            const kept = await readValidJson(
              generatedValuesFile(deps),
              GeneratedValuesSchema,
            ).catch(() => undefined);
            const existingMaster = kept?.services?.["database-admin"]?.password;
            let masterPassword = !rotate && existingMaster ? existingMaster : randomPassword();
            if (masterPassword === runtimePassword) masterPassword = randomPassword();
            const existingOwner = kept?.services?.["database-owner"]?.password;
            let ownerPassword = !rotate && existingOwner ? existingOwner : randomPassword();
            while (ownerPassword === runtimePassword || ownerPassword === masterPassword) {
              ownerPassword = randomPassword();
            }
            deps.redactor.addLiteral(masterPassword, "database-admin-password");
            deps.redactor.addLiteral(ownerPassword, "database-owner-password");
            await changeGenerated(deps, (cur) => ({
              ...cur,
              services: {
                ...cur.services,
                "database-admin": {
                  ...cur.services?.["database-admin"],
                  password: masterPassword,
                },
                "database-owner": {
                  ...cur.services?.["database-owner"],
                  password: ownerPassword,
                },
              },
            }));
            const adminUser =
              typeof outputs.database_admin_user === "string" && outputs.database_admin_user !== ""
                ? outputs.database_admin_user
                : "opscrew";
            await setPw({ region, instance, user: adminUser, password: masterPassword });
            // B3 / Constitution IV: compute PostgreSQL SCRAM-SHA-256 verifiers client-side so no
            // plaintext password ever reaches SQL statements or Aurora/CloudWatch query logs.
            const ownerVerifier = pgScramSha256Verifier(ownerPassword);
            const runtimeVerifier = pgScramSha256Verifier(runtimePassword);
            deps.redactor.addLiteral(ownerVerifier, "database-owner-verifier");
            deps.redactor.addLiteral(runtimeVerifier, "database-runtime-verifier");
            const roleResult = await runDataTask({
              connector,
              appName: plan.app.name,
              environment,
              region,
              outputs,
              password: `${masterPassword}\n${ownerVerifier}\n${runtimeVerifier}`,
              run: `roles-${hash.slice(0, 12)}`,
              job: { job: "roles" },
            });
            if (!roleResult.ok) {
              throw new OpsCrewError(
                "COMMAND_FAILED",
                `Aurora PostgreSQL master password was updated via ModifyDBCluster, but provisioning ADR 0037 roles (app_owner/app_runtime) failed: ${deps.redactor.redact(roleResult.message)}`,
                { hint: roleResult.hint },
              );
            }
            await writeReleaseDbSecrets("aurora-serverless-v2", outputs, ownerPassword);
          },
        }
      : {}),
    ...(isEc2Pg && connector.setDatabasePassword !== undefined
      ? {
          syncOwnerLogin: async ({ instance, runtimePassword, outputs, rotate }) => {
            const setPw = connector.setDatabasePassword;
            if (setPw === undefined) return;
            const kept = await readValidJson(
              generatedValuesFile(deps),
              GeneratedValuesSchema,
            ).catch(() => undefined);
            const existing = kept?.services?.["database-owner"]?.password;
            let ownerPassword = !rotate && existing ? existing : randomPassword();
            if (ownerPassword === runtimePassword) ownerPassword = randomPassword();
            deps.redactor.addLiteral(ownerPassword, "database-owner-password");
            await changeGenerated(deps, (cur) => ({
              ...cur,
              services: {
                ...cur.services,
                "database-owner": { ...cur.services?.["database-owner"], password: ownerPassword },
              },
            }));
            await setPw({ region, instance, user: "app_owner", password: ownerPassword });
            await writeReleaseDbSecrets("ec2-ebs", outputs, ownerPassword);
          },
        }
      : {}),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The host's public address among the outputs, when they name one. */
function serverHostOf(outputs: Readonly<Record<string, unknown>>): string | undefined {
  const ip = outputs.instance_public_ip;
  return typeof ip === "string" && ip.length > 0 ? ip : undefined;
}

function safeRepoPath(root: string, rel: string): string {
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused to write rendered plugin file outside the repository: "${rel}".`,
    );
  }
  const resolved = path.resolve(root, normalized);
  const relBack = path.relative(root, resolved);
  if (relBack.startsWith("..") || path.isAbsolute(relBack)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused to write rendered plugin file outside the repository: "${rel}".`,
    );
  }
  return resolved;
}

/**
 * Detects an in-place `aws_ebs_volume.db` storage growth (`after.size > before.size`) in the plan
 * and explains that the running database machine's mounted ext4 filesystem must still be grown
 * (either by rebooting the database server, which runs `resize2fs` on boot, or running `resize2fs`
 * over SSM, R5).
 */
export function grownEc2DbVolumeTexts(
  planSummary: Pick<PlanSummary, "changes" | "planJson">,
  outputs?: Readonly<Record<string, unknown>>,
): string[] {
  const updatesDbVol = planSummary.changes.some(
    (c) => c.address === "aws_ebs_volume.db" && c.action === "update",
  );
  if (!updatesDbVol) return [];
  const rawChanges =
    typeof planSummary.planJson === "object" &&
    planSummary.planJson !== null &&
    "resource_changes" in planSummary.planJson &&
    Array.isArray((planSummary.planJson as { resource_changes?: unknown }).resource_changes)
      ? (planSummary.planJson as { resource_changes: unknown[] }).resource_changes
      : [];
  const dbChange = rawChanges.find(
    (entry): entry is { address?: unknown; change?: { before?: unknown; after?: unknown } } =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { address?: unknown }).address === "aws_ebs_volume.db",
  );
  const beforeSize =
    typeof dbChange?.change?.before === "object" && dbChange.change.before !== null
      ? (dbChange.change.before as Record<string, unknown>).size
      : undefined;
  const afterSize =
    typeof dbChange?.change?.after === "object" && dbChange.change.after !== null
      ? (dbChange.change.after as Record<string, unknown>).size
      : undefined;
  if (typeof beforeSize !== "number" || typeof afterSize !== "number" || afterSize <= beforeSize) {
    return [];
  }
  const dbInstance =
    typeof outputs?.database_instance === "string" ? outputs.database_instance : undefined;
  const volId = dbInstance?.startsWith("ec2-ebs:") ? dbInstance.split(":")[2] : undefined;
  const devPath =
    volId !== undefined && volId !== ""
      ? `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${volId.replace(/-/g, "")}`
      : "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<volume-id-without-hyphens>";
  return [
    `The database EBS volume grew from ${beforeSize} GiB to ${afterSize} GiB, but the mounted ext4 filesystem on the running database server still uses ${beforeSize} GiB. Reboot the database server (which runs resize2fs automatically at boot) or run \`sudo resize2fs ${devPath}\` over SSM to claim the new space.`,
  ];
}

/**
 * ACM's validation CNAMEs from the `acm_validation_records` output, once per name. With CloudFront
 * two certificates validate the domain (us-east-1's and the load balancer's), which AWS documents
 * as one record per domain and account in every region (research R8.2): two different values at
 * one name stop provision, since a name holds only one CNAME and writing either would leave the
 * other certificate unissued.
 */
export function acmValidationPairs(output: unknown): { name: string; value: string }[] {
  const byName = new Map<string, { name: string; value: string }>();
  for (const pair of validationPairs(output)) {
    const name = normalizeHostName(pair.name);
    const kept = byName.get(name);
    if (kept === undefined) {
      byName.set(name, pair);
    } else if (normalizeHostName(kept.value) !== normalizeHostName(pair.value)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `AWS Certificate Manager gave two different validation values for ${name}, one per certificate of the domain. A DNS name holds only one CNAME, so OpsCrew wrote neither: either would leave the other certificate unissued.`,
        {
          hint: "Compare the domain's certificates in AWS Certificate Manager (us-east-1 and the app's region). To go on with the load balancer's certificate alone, remove CloudFront (`npx opscrew design --set pins.cloudFront=false`) and run `npx opscrew provision` again.",
        },
      );
    }
  }
  return [...byName.values()];
}

/** Whether CloudFront is in front of the app with its DNS in Route 53, where Terraform writes it. */
function cloudFrontInRoute53(target: AwsTarget): boolean {
  const edge = target.components.edge;
  return edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE && edge.config.keepCloudflareDns === false;
}

/** The address the domain points at: the load balancer's DNS name, or another compute's address. */
const awsAddress = ({ app_endpoint: endpoint }: Record<string, unknown>): string | undefined =>
  typeof endpoint === "string" && endpoint !== "" ? endpoint : undefined;

/**
 * `www.<domain>`'s record, once CloudFront's distribution serves it: it points where the domain does,
 * and goes with the records written before the domain's own.
 */
function wwwRecord(
  plan: DeployPlan,
  target: AwsTarget,
  address: string | undefined,
): ManagedDnsRecord[] {
  const name = `www.${plan.dns.domain}`;
  if (plan.dns.domain === undefined || address === undefined) return [];
  if (awsCloudFrontLiveNames(target)?.includes(name) !== true) return [];
  return [{ type: "CNAME", name, content: address, purpose: `Points ${name} at the app on AWS.` }];
}

/** Resolves the SES domain identity for `plan` and `environment` (non-prod defaults to `<env>.<domain>`). */
export function sesDomainForPlan(
  plan: Pick<DeployPlan, "dns">,
  environment: string,
): string | undefined {
  const raw = plan.dns.domain?.trim().toLowerCase().replace(/\.$/, "");
  if (raw === undefined || raw === "") return undefined;
  const env = environment.trim().toLowerCase();
  if (env === "" || env === "prod" || env === "production") return raw;
  if (raw.startsWith(`${env}.`)) return raw;
  return `${env}.${raw}`;
}

/** Resolves the custom MAIL FROM subdomain label configured on `target.components.email`. */
export function sesMailFromSubdomainFor(target: AwsTarget): string {
  const sub = target.components.email?.config.mailFromSubdomain;
  return typeof sub === "string" && sub.trim() !== ""
    ? sub.trim().toLowerCase()
    : AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN;
}

/** Formats plain-English Sandbox and verification warnings from live SESv2 status. */
export function sesStatusWarnings(status: ManagedCloudEmailStatus, region: string): string[] {
  const warnings: string[] = [];
  if (!status.productionAccess) {
    const quota =
      status.sendQuota === undefined
        ? "200 messages/24 h, 1 message/sec"
        : `${status.sendQuota.max24HourSend} messages/24 h, ${status.sendQuota.maxSendRate} message/sec`;
    warnings.push(
      `Amazon SES in ${region} is in Sandbox mode (${quota}; verified recipients only). Request production access in the AWS SES console (Account dashboard -> Request production access) before sending to real users.`,
    );
  }
  if (status.identityExists && !status.verifiedForSending) {
    warnings.push(
      `Amazon SES domain identity ${status.domain} is not verified for sending yet (DKIM: ${status.dkimStatus ?? "PENDING"}, MAIL FROM: ${status.mailFromStatus ?? "PENDING"}).`,
    );
  }
  return warnings;
}

/** Extracts Amazon SES DNS records (3 DKIM CNAMEs, 1 MAIL FROM MX, 1 SPF TXT, optional DMARC TXT) from apply outputs. */
export function sesDnsRecordsFromOutputs(
  outputs: Readonly<Record<string, unknown>>,
  options: { readonly dmarcPolicy?: string; readonly includeDmarc?: boolean } = {},
): ManagedDnsRecord[] {
  if (outputs.ses_identity_managed === false) return [];
  const records: ManagedDnsRecord[] = [];
  for (const pair of validationPairs(outputs.ses_dkim_records)) {
    records.push({
      type: "CNAME",
      name: pair.name,
      content: pair.value,
      proxied: false,
      purpose: "Amazon SES Easy DKIM (2048-bit) domain verification and signing (DNS only).",
    });
  }
  const mx = outputs.ses_mail_from_mx as Record<string, unknown> | undefined;
  if (
    mx !== undefined &&
    mx !== null &&
    typeof mx === "object" &&
    typeof mx.name === "string" &&
    typeof mx.value === "string" &&
    mx.name !== "" &&
    mx.value !== ""
  ) {
    records.push({
      type: "MX",
      name: mx.name,
      content: mx.value,
      priority: typeof mx.priority === "number" ? mx.priority : 10,
      proxied: false,
      purpose: "Amazon SES custom MAIL FROM MX record for bounce handling and DMARC alignment.",
    });
  }
  const spf = outputs.ses_mail_from_spf as Record<string, unknown> | undefined;
  if (
    spf !== undefined &&
    spf !== null &&
    typeof spf === "object" &&
    typeof spf.name === "string" &&
    typeof spf.value === "string" &&
    spf.name !== "" &&
    spf.value !== ""
  ) {
    records.push({
      type: "TXT",
      name: spf.name,
      content: spf.value,
      proxied: false,
      purpose: "Amazon SES custom MAIL FROM SPF record authorizing amazonses.com.",
    });
  }
  const sesDomain = typeof outputs.ses_domain === "string" ? outputs.ses_domain.trim() : "";
  const dmarcPolicy = options.dmarcPolicy ?? "none";
  if (options.includeDmarc === true && sesDomain !== "" && dmarcPolicy !== "off") {
    records.push({
      type: "TXT",
      name: `_dmarc.${sesDomain}`,
      content: `v=DMARC1; p=${dmarcPolicy};`,
      proxied: false,
      purpose: "Non-destructive DMARC policy for Amazon SES sending domain.",
    });
  }
  return records;
}

/**
 * Refuses before planning when a non-OpsCrew DNS record already occupies the chosen SES custom
 * MAIL FROM subdomain (FR-11414, D2.2), preventing mail redirection on existing subdomains.
 */
async function checkSesMailFromConflict(
  zone: ManagedDnsZone | undefined,
  mailFromDomain: string,
): Promise<void> {
  if (zone === undefined) return;
  const existing = await zone.client.listDnsRecords(zone.zoneId, {
    name: normalizeHostName(mailFromDomain),
  });
  const foreign = existing.filter((r) => r.comment !== OPSCREW_MANAGED_COMMENT);
  if (foreign.length === 0) return;
  const listed = foreign.map((r) => `${r.type} ${r.name}`).join(", ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot configure Amazon SES custom MAIL FROM at ${mailFromDomain}: existing DNS record(s) not managed by OpsCrew were found (${listed}). Nothing was changed.`,
    {
      hint: "Choose a different unused subdomain with `opscrew design --set email.mailFromSubdomain=<subdomain>` (for example, `ses-bounce` or `mail-bounce`), then run `opscrew provision` again.",
    },
  );
}

/** Whether SES DNS records are written directly in Route 53 by OpenTofu. */
function sesInRoute53(target: AwsTarget): boolean {
  return (
    target.components.email !== undefined &&
    isAwsSesEmailService(target.components.email.service) &&
    target.components.edge?.config.keepCloudflareDns === false
  );
}

/**
 * Refuses before planning when a non-OpsCrew DNS record already occupies the chosen SES custom
 * MAIL FROM subdomain in Route 53, and reports whether `_dmarc.<domain>` already exists so HCL
 * omits `aws_route53_record.ses_dmarc` instead of failing `tofu apply` (B4).
 */
async function inspectRoute53SesDns(
  connector: ManagedCloudConnector,
  input: {
    readonly region: string;
    readonly zoneName: string;
    readonly sesDomain: string;
    readonly mailFromDomain: string;
    readonly held: readonly string[];
  },
): Promise<{ readonly skipDmarcRecord: boolean }> {
  if (connector.listEmailDnsRecords === undefined) return { skipDmarcRecord: false };
  const dmarcName = `_dmarc.${input.sesDomain}`;
  const records = await connector.listEmailDnsRecords({
    region: input.region,
    zoneName: input.zoneName,
    names: [input.mailFromDomain, dmarcName],
  });
  const norm = (value: string) => value.trim().toLowerCase().replace(/\.+$/, "");
  const mailFromTarget = norm(input.mailFromDomain);
  const dmarcTarget = norm(dmarcName);

  const managesMx = input.held.includes("aws_route53_record.ses_mail_from_mx");
  const managesSpf = input.held.includes("aws_route53_record.ses_mail_from_spf");
  // Because `allow_overwrite = false` is set on both MAIL FROM MX and SPF records, ANY record
  // already occupying `mailFromDomain` outside Terraform state (even an SES-looking one) would
  // either conflict with existing mail routing or cause `tofu apply` to fail partway (L2).
  const conflicts = records.filter((r) => {
    if (norm(r.name) !== mailFromTarget) return false;
    if (r.type === "MX" && managesMx) return false;
    if (r.type === "TXT" && managesSpf) return false;
    return true;
  });
  if (conflicts.length > 0) {
    const listed = conflicts.map((r) => `${r.type} ${r.name}`).join(", ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot configure Amazon SES custom MAIL FROM at ${input.mailFromDomain} in Route 53: existing DNS record(s) not managed by OpsCrew were found (${listed}). Nothing was changed.`,
      {
        hint: "Choose a different unused subdomain with `opscrew design --set email.mailFromSubdomain=<subdomain>` (for example, `ses-bounce` or `mail-bounce`), or remove/import the unmanaged Route 53 record(s), then run `opscrew provision` again.",
      },
    );
  }

  const managesDmarc = input.held.includes("aws_route53_record.ses_dmarc");
  // Omit `ses_dmarc` when either a TXT or delegated CNAME `_dmarc` record already exists (L2).
  const existingDmarc =
    !managesDmarc &&
    records.some((r) => norm(r.name) === dmarcTarget && (r.type === "TXT" || r.type === "CNAME"));
  return { skipDmarcRecord: existingDmarc };
}

/** Reads the currently stored `SMTP_USER` from SSM or Secrets Manager, if readable. */
async function readStoredAwsSmtpUser(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
): Promise<string | undefined> {
  const { region } = target;
  const { environment } = deps.paths;
  if (awsSecretsBundled(target)) {
    const bundle = await awsBundleValues(
      deps,
      connector,
      region,
      awsSecretBundleName(plan, environment),
    ).catch(() => undefined);
    return bundle?.SMTP_USER;
  }
  const param = `/opscrew/${plan.app.name}/${environment}/SMTP_USER`;
  const direct = await connector.readSecret?.({ region, name: param }).catch(() => undefined);
  if (direct !== undefined && direct !== "") return direct;
  const all = await connector
    .storedValues?.({ region, appName: plan.app.name, environment })
    .catch(() => undefined);
  return all?.find((v) => v.name === "SMTP_USER")?.value;
}

/** Merges out-of-band SES env settings into an `ec2-compose` host environment when present. */
function mergeHostSesEnv(
  hostEnv: { appEnvironment?: AppEnvironment },
  overrides: Readonly<Record<string, string>>,
): { appEnvironment?: AppEnvironment } {
  if (hostEnv.appEnvironment === undefined || Object.keys(overrides).length === 0) {
    return hostEnv;
  }
  return {
    appEnvironment: {
      ...hostEnv.appEnvironment,
      appEnv: appEnvText({
        ...Object.fromEntries(readAppEnvText(hostEnv.appEnvironment.appEnv)),
        ...overrides,
      }),
      names: [...new Set([...hostEnv.appEnvironment.names, ...Object.keys(overrides)])],
    },
  };
}

/**
 * Read-only pre-flight check (Constitution I, B1): returns `true` whenever out-of-band SES
 * provisioning would need to create an IAM access key or write any secret to AWS's secret store
 * or `app_values.json`, so `runAwsProvision` never mutates on the `planChangesNothing` path
 * without explicit plan-hash approval.
 */
async function sesNeedsProvisionWrite(
  deps: PhaseDeps,
  input: {
    readonly plan: DeployPlan;
    readonly target: AwsTarget;
    readonly connector: ManagedCloudConnector;
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly ec2Compose: boolean;
    readonly storeName: string;
    readonly again: string;
  },
): Promise<{ readonly pending: boolean; readonly summary?: string }> {
  const emailComp = input.target.components.email;
  if (emailComp === undefined || !isAwsSesEmailService(emailComp.service)) {
    return { pending: false };
  }
  const { plan, target, connector, outputs } = input;
  const { region } = target;
  const { environment } = deps.paths;
  if (emailComp.service === "ses-api") {
    if (input.ec2Compose) return { pending: false };
    const reader = awsStoreReader(deps, plan, target, connector);
    const stored =
      (await reader.storedSecrets?.({
        region,
        appName: plan.app.name,
        environment,
        names: ["SES_REGION", "MAIL_FROM"],
      })) ?? [];
    const missing = ["SES_REGION", "MAIL_FROM"].filter((name) => !stored.includes(name));
    if (missing.length === 0) return { pending: false };
    return {
      pending: true,
      summary: `Will also write Amazon SES settings (${missing.join(", ")}) to ${input.storeName}.`,
    };
  }

  const userName =
    typeof outputs.ses_smtp_user_name === "string" && outputs.ses_smtp_user_name !== ""
      ? outputs.ses_smtp_user_name
      : `opscrew-${plan.app.name}-${environment}-ses-smtp`;
  const keyApi = connector.emailSmtpKeys?.({ region, userName });
  if (keyApi === undefined) return { pending: false };
  const existingKeys = await keyApi.list();
  const existingActive = existingKeys.filter((k) => k.status === "Active");
  const existingInactive = existingKeys.filter((k) => k.status === "Inactive");
  const existingActiveWarning =
    existingActive.length > 0
      ? ` Existing active key(s) (${existingActive.map((k) => k.accessKeyId).join(", ")}) will remain active until removed in AWS IAM (2-key limit).`
      : "";
  const checkTwoKeyLimit = (): string => {
    if (existingKeys.length < 2) return "";
    if (existingInactive.length === 0) {
      const listed = existingKeys.map((k) => k.accessKeyId).join(", ");
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        input.ec2Compose
          ? `IAM user ${userName} already has 2 active access keys (${listed}) and neither matches this computer's recorded SMTP_USER. Nothing was changed.`
          : `IAM user ${userName} already has 2 active access keys (${listed}) and neither matches the SMTP_USER in AWS's secret store. Nothing was changed.`,
        {
          hint: input.ec2Compose
            ? `Delete an unused access key on IAM user ${userName} in the AWS IAM console (or restore this computer's record with \`opscrew secrets restore\`), then run \`${input.again}\` again.`
            : `Delete an unused access key on IAM user ${userName} in the AWS IAM console, then run \`${input.again}\` again.`,
        },
      );
    }
    return `delete inactive access key(s) (${existingInactive.map((k) => k.accessKeyId).join(", ")}) on ${userName} to stay within IAM's 2-key limit, `;
  };

  if (input.ec2Compose) {
    const record = await readAppValues(deps);
    const storedUser = record?.app.SMTP_USER ?? "";
    const storedPass = record?.app.SMTP_PASS ?? "";
    const matchingActive =
      storedUser !== "" && storedPass !== ""
        ? existingKeys.find((k) => k.status === "Active" && k.accessKeyId === storedUser)
        : undefined;
    if (matchingActive !== undefined) return { pending: false };
    const inactiveClause = checkTwoKeyLimit();
    return {
      pending: true,
      summary: `Will also ${inactiveClause}create an IAM access key on ${userName} and write SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM to app_values.json.${existingActiveWarning}`,
    };
  }

  const storedUser = await readStoredAwsSmtpUser(deps, plan, target, connector);
  const matchingActive =
    storedUser !== undefined && storedUser !== ""
      ? existingKeys.find((k) => k.status === "Active" && k.accessKeyId === storedUser)
      : undefined;
  if (matchingActive === undefined) {
    const inactiveClause = checkTwoKeyLimit();
    return {
      pending: true,
      summary: `Will also ${inactiveClause}create an IAM access key on ${userName} and write SMTP_HOST, SMTP_PORT, MAIL_FROM, SMTP_PASS, SMTP_USER to ${input.storeName}.${existingActiveWarning}`,
    };
  }
  const reader = awsStoreReader(deps, plan, target, connector);
  const alreadyStored =
    (await reader.storedSecrets?.({
      region,
      appName: plan.app.name,
      environment,
      names: ["SMTP_HOST", "SMTP_PORT", "MAIL_FROM"],
    })) ?? [];
  const missing = ["SMTP_HOST", "SMTP_PORT", "MAIL_FROM"].filter(
    (name) => !alreadyStored.includes(name),
  );
  if (missing.length === 0) return { pending: false };
  return {
    pending: true,
    summary: `Will also write Amazon SES settings (${missing.join(", ")}) to ${input.storeName}.`,
  };
}

/**
 * Strictly read-only SES env loader for the `planChangesNothing` path on `ec2-compose` (B1):
 * never creates IAM keys or writes secrets; only reads already-recorded `SMTP_USER`/`SMTP_PASS`
 * (or derived `SES_REGION`/`MAIL_FROM`) so `appEnvironment` keeps them intact.
 */
async function readExistingHostSesEnv(
  deps: PhaseDeps,
  input: {
    readonly plan: DeployPlan;
    readonly target: AwsTarget;
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly ec2Compose: boolean;
  },
): Promise<Record<string, string>> {
  if (!input.ec2Compose) return {};
  const emailComp = input.target.components.email;
  if (emailComp === undefined || !isAwsSesEmailService(emailComp.service)) return {};
  const { plan, target, outputs } = input;
  const { region } = target;
  const { environment } = deps.paths;
  const sesDomain =
    typeof outputs.ses_domain === "string" && outputs.ses_domain.trim() !== ""
      ? outputs.ses_domain.trim()
      : sesDomainForPlan(plan, environment);
  if (sesDomain === undefined) return {};
  const mailFrom = `noreply@${sesDomain}`;
  if (emailComp.service === "ses-api") {
    return { SES_REGION: region, MAIL_FROM: mailFrom };
  }
  const record = await readAppValues(deps);
  const storedUser = record?.app.SMTP_USER ?? "";
  const storedPass = record?.app.SMTP_PASS ?? "";
  if (storedUser === "" || storedPass === "") return {};
  deps.redactor.addLiteral(storedPass, "SMTP_PASS");
  const smtpHost =
    typeof outputs.ses_smtp_host === "string" && outputs.ses_smtp_host !== ""
      ? outputs.ses_smtp_host
      : `email-smtp.${region}.amazonaws.com`;
  const smtpPort =
    typeof outputs.ses_smtp_port === "number" || typeof outputs.ses_smtp_port === "string"
      ? String(outputs.ses_smtp_port)
      : "587";
  return {
    SMTP_HOST: smtpHost,
    SMTP_PORT: smtpPort,
    SMTP_USER: storedUser,
    SMTP_PASS: storedPass,
    MAIL_FROM: mailFrom,
  };
}

/**
 * Populates out-of-band Amazon SES runtime values after an approved apply (never in HCL/state):
 * - `ses-smtp`: verifies an active IAM access key matches the stored `SMTP_USER`; otherwise
 *   creates an access key (within IAM's 2-key ceiling), derives the region-specific SigV4 SMTP
 *   password in memory, registers secrets with the redactor, and writes `SMTP_HOST`, `SMTP_PORT`,
 *   `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`. Deletes any newly created key if the write fails (B2).
 * - `ses-api`: writes `SES_REGION` and `MAIL_FROM` with zero static credentials.
 */
async function provisionSesCredentials(
  deps: PhaseDeps,
  input: {
    readonly plan: DeployPlan;
    readonly target: AwsTarget;
    readonly connector: ManagedCloudConnector;
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly planHash: string;
    readonly again: string;
    readonly ec2Compose: boolean;
  },
): Promise<{
  readonly writtenNames: readonly string[];
  readonly hostEnvOverrides: Record<string, string>;
}> {
  const emailComp = input.target.components.email;
  if (emailComp === undefined || !isAwsSesEmailService(emailComp.service)) {
    return { writtenNames: [], hostEnvOverrides: {} };
  }
  const { plan, target, connector, outputs } = input;
  const { region } = target;
  const { environment } = deps.paths;
  const sesDomain =
    typeof outputs.ses_domain === "string" && outputs.ses_domain.trim() !== ""
      ? outputs.ses_domain.trim()
      : sesDomainForPlan(plan, environment);
  if (sesDomain === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Amazon SES requires `dns.domain` to be set in opscrew/plan.yaml before OpsCrew can write MAIL_FROM and SMTP settings.",
      {
        hint: "Set `dns.domain` in opscrew/plan.yaml (or remove `components.email`) and run `opscrew provision` again.",
      },
    );
  }
  const mailFrom = `noreply@${sesDomain}`;

  const toWrite: AwsAppSecretValue[] = [];
  let createdKeyId: string | undefined;
  let keyApiForCleanup: ReturnType<NonNullable<ManagedCloudConnector["emailSmtpKeys"]>> | undefined;

  if (emailComp.service === "ses-api") {
    toWrite.push({ name: "SES_REGION", value: region }, { name: "MAIL_FROM", value: mailFrom });
  } else {
    const userName =
      typeof outputs.ses_smtp_user_name === "string" && outputs.ses_smtp_user_name !== ""
        ? outputs.ses_smtp_user_name
        : `opscrew-${plan.app.name}-${environment}-ses-smtp`;
    const smtpHost =
      typeof outputs.ses_smtp_host === "string" && outputs.ses_smtp_host !== ""
        ? outputs.ses_smtp_host
        : `email-smtp.${region}.amazonaws.com`;
    const smtpPort =
      typeof outputs.ses_smtp_port === "number" || typeof outputs.ses_smtp_port === "string"
        ? String(outputs.ses_smtp_port)
        : "587";

    const keyApi = connector.emailSmtpKeys?.({ region, userName });
    if (keyApi !== undefined) {
      keyApiForCleanup = keyApi;
      const existingKeys = await keyApi.list();

      if (input.ec2Compose) {
        const record = await readAppValues(deps);
        const storedUser = record?.app.SMTP_USER ?? "";
        const storedPass = record?.app.SMTP_PASS ?? "";
        const matchingActive =
          storedUser !== "" && storedPass !== ""
            ? existingKeys.find((k) => k.status === "Active" && k.accessKeyId === storedUser)
            : undefined;
        if (matchingActive !== undefined) {
          deps.redactor.addLiteral(storedPass, "SMTP_PASS");
          return {
            writtenNames: [],
            hostEnvOverrides: {
              SMTP_HOST: smtpHost,
              SMTP_PORT: smtpPort,
              SMTP_USER: storedUser,
              SMTP_PASS: storedPass,
              MAIL_FROM: mailFrom,
            },
          };
        }

        // No stored matching key yet: stay within IAM's 2-key limit before creating one.
        if (existingKeys.length >= 2) {
          const inactive = existingKeys.filter((k) => k.status === "Inactive");
          if (inactive.length === 0) {
            const listed = existingKeys.map((k) => k.accessKeyId).join(", ");
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              `IAM user ${userName} already has 2 active access keys (${listed}) and neither matches this computer's recorded SMTP_USER. Nothing was changed.`,
              {
                hint: `Delete an unused access key on IAM user ${userName} in the AWS IAM console (or restore this computer's record with \`opscrew secrets restore\`), then run \`${input.again}\` again.`,
              },
            );
          }
          for (const stale of inactive) await keyApi.remove(stale.accessKeyId);
        }

        const existingActive = existingKeys.filter((k) => k.status === "Active");
        const created = await keyApi.create();
        createdKeyId = created.accessKeyId;
        deps.redactor.addLiteral(created.smtpPassword, "SMTP_PASS");
        if (existingActive.length > 0) {
          deps.reporter.warn(
            `Created a new Amazon SES SMTP access key (${created.accessKeyId}) on IAM user ${userName} because this computer had no matching stored SMTP_USER/SMTP_PASS record. The previous active key (${existingActive.map((k) => k.accessKeyId).join(", ")}) remains active until you remove it in the AWS IAM console (AWS IAM allows at most 2 keys per user).`,
          );
        }
        const overrides: Record<string, string> = {
          SMTP_HOST: smtpHost,
          SMTP_PORT: smtpPort,
          SMTP_USER: created.accessKeyId,
          SMTP_PASS: created.smtpPassword,
          MAIL_FROM: mailFrom,
        };
        try {
          await writeAppValues(deps, plan, {
            app: { ...(record?.app ?? {}), ...overrides },
            build: record?.build ?? {},
          });
        } catch (error) {
          await keyApi.remove(created.accessKeyId).catch(() => undefined);
          throw error;
        }
        return {
          writtenNames: Object.keys(overrides),
          hostEnvOverrides: overrides,
        };
      }

      // Non-ec2-compose computes store SMTP credentials in SSM Parameter Store / Secrets Manager.
      const storedUser = await readStoredAwsSmtpUser(deps, plan, target, connector);
      const matchingActive =
        storedUser !== undefined && storedUser !== ""
          ? existingKeys.find((k) => k.status === "Active" && k.accessKeyId === storedUser)
          : undefined;
      if (matchingActive === undefined) {
        if (existingKeys.length >= 2) {
          const inactive = existingKeys.filter((k) => k.status === "Inactive");
          if (inactive.length === 0) {
            const listed = existingKeys.map((k) => k.accessKeyId).join(", ");
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              `IAM user ${userName} already has 2 active access keys (${listed}) and neither matches the SMTP_USER in AWS's secret store. Nothing was changed.`,
              {
                hint: `Delete an unused access key on IAM user ${userName} in the AWS IAM console, then run \`${input.again}\` again.`,
              },
            );
          }
          for (const stale of inactive) await keyApi.remove(stale.accessKeyId);
        }
        const created = await keyApi.create();
        createdKeyId = created.accessKeyId;
        deps.redactor.addLiteral(created.smtpPassword, "SMTP_PASS");
        // Write non-credential settings first, SMTP_PASS second-to-last, and SMTP_USER LAST so
        // SMTP_USER acts as the commit marker: if SMTP_PASS fails, persistedUser !== createdKeyId
        // and the catch block cleanly deletes the newly created IAM key (B2).
        toWrite.push(
          { name: "SMTP_HOST", value: smtpHost },
          { name: "SMTP_PORT", value: smtpPort },
          { name: "MAIL_FROM", value: mailFrom },
          { name: "SMTP_PASS", value: created.smtpPassword },
          { name: "SMTP_USER", value: created.accessKeyId },
        );
      } else {
        // Active key matches stored SMTP_USER; ensure non-secret endpoint settings exist without overwriting rotated creds.
        const reader = awsStoreReader(deps, plan, target, connector);
        const alreadyStored =
          (await reader.storedSecrets?.({
            region,
            appName: plan.app.name,
            environment,
            names: ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"],
          })) ?? [];
        if (!alreadyStored.includes("SMTP_HOST"))
          toWrite.push({ name: "SMTP_HOST", value: smtpHost });
        if (!alreadyStored.includes("SMTP_PORT"))
          toWrite.push({ name: "SMTP_PORT", value: smtpPort });
        if (!alreadyStored.includes("MAIL_FROM"))
          toWrite.push({ name: "MAIL_FROM", value: mailFrom });
      }
    }
  }

  if (toWrite.length === 0) return { writtenNames: [], hostEnvOverrides: {} };
  if (input.ec2Compose) {
    return {
      writtenNames: toWrite.map((v) => v.name),
      hostEnvOverrides: Object.fromEntries(toWrite.map((v) => [v.name, v.value])),
    };
  }

  const names = toWrite.map((v) => v.name);
  const current = awsSecretsBundled(target)
    ? ((await awsBundleValues(deps, connector, region, awsSecretBundleName(plan, environment))) ??
      {})
    : undefined;
  const writes = awsSecretWrites(plan, target, environment, toWrite, current, names);
  try {
    const writtenNames = await writeManagedSecrets(deps, {
      provider: "aws",
      connector,
      region,
      store: STORE,
      writes,
      names,
      action: "aws-ses-credentials-write",
      hash: input.planHash,
      detail: (done) =>
        `Wrote Amazon SES settings out-of-band (${names.join(", ")}) in ${done.join(", ")}`,
      again: input.again,
    });
    return { writtenNames, hostEnvOverrides: {} };
  } catch (error) {
    // L1: Only delete the newly created IAM key if SMTP_USER was NOT already written to the store,
    // so a partial failure never revokes a key whose credentials are already persisted.
    if (createdKeyId !== undefined && keyApiForCleanup !== undefined) {
      const persistedUser = await readStoredAwsSmtpUser(deps, plan, target, connector).catch(
        () => undefined,
      );
      if (persistedUser !== createdKeyId) {
        await keyApiForCleanup.remove(createdKeyId).catch(() => undefined);
      }
    }
    throw error;
  }
}

/**
 * The domain's records from the outputs: ACM's validation CNAMEs, Amazon SES DKIM/MAIL FROM/DMARC
 * records (when managed outside Route 53), and `app_endpoint` (the load balancer's DNS name, or
 * another compute's address) for the domain to point at. With CloudFront and Route 53, Terraform
 * writes them all in the domain's zone, so none is asked for here.
 */
async function syncAwsDns(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    target: AwsTarget;
    zone: ManagedDnsZone | undefined;
    outputs: Record<string, unknown>;
    planOnly: boolean;
    hold?: HeldAddress | undefined;
    after?: Omit<RecordsAfterPlan, "names"> | undefined;
  },
) {
  const { outputs, plan, target } = input;
  // The next run finds these records by it, once the plan names another domain (#607).
  if (!input.planOnly) await noteManagedDomain(deps.paths, plan);
  if (plan.dns.domain !== undefined && cloudFrontInRoute53(target)) {
    deps.reporter.info(
      `OpenTofu writes ${plan.dns.domain}'s records in its Route 53 zone: the certificates' validation record, and the alias records to CloudFront once the distribution exists.`,
    );
    return {
      applied: false,
      records: [] as ManagedDnsRecord[],
      held: undefined as ManagedDnsRecord[] | undefined,
    };
  }
  const address = awsAddress(outputs);
  // Non-destructive DMARC TXT: only propose `_dmarc.<sesDomain>` when none already exists in the zone.
  let sesRecords: ManagedDnsRecord[] = [];
  if (
    target.components.email !== undefined &&
    isAwsSesEmailService(target.components.email.service) &&
    !sesInRoute53(target)
  ) {
    const dmarcPolicy =
      typeof target.components.email.config.dmarcPolicy === "string"
        ? target.components.email.config.dmarcPolicy
        : "none";
    const sesDomain =
      typeof outputs.ses_domain === "string" && outputs.ses_domain.trim() !== ""
        ? outputs.ses_domain.trim()
        : undefined;
    let includeDmarc = dmarcPolicy !== "off";
    if (includeDmarc && sesDomain !== undefined && input.zone !== undefined) {
      const existingDmarc = await input.zone.client.listDnsRecords(input.zone.zoneId, {
        name: `_dmarc.${sesDomain}`,
        type: "TXT",
      });
      if (existingDmarc.some((r) => r.comment !== OPSCREW_MANAGED_COMMENT)) {
        includeDmarc = false;
      }
    }
    sesRecords = sesDnsRecordsFromOutputs(outputs, { dmarcPolicy, includeDmarc });
  }
  return syncManagedDns(deps, {
    plan,
    provider: "AWS",
    zone: input.zone,
    validation: [
      ...acmValidationPairs(outputs.acm_validation_records).map((pair) => ({
        type: "CNAME" as const,
        name: pair.name,
        content: pair.value,
        purpose:
          "AWS Certificate Manager checks this record before it issues the domain's certificate.",
      })),
      ...sesRecords,
      ...wwwRecord(plan, target, address),
    ],
    address,
    noAddress: `The AWS ${target.compute} setup has no address (the \`app_endpoint\` output) for ${plan.dns.domain} to point at, so OpsCrew wrote no record for the domain itself: the domain does not reach the app yet.`,
    planOnly: input.planOnly,
    hold: input.hold,
    ...(input.after === undefined
      ? {}
      : {
          after: {
            ...input.after,
            outputs,
            names: [
              "app_endpoint",
              "acm_validation_records",
              ...(target.components.email !== undefined
                ? ["ses_dkim_records", "ses_mail_from_mx", "ses_mail_from_spf"]
                : []),
            ],
          },
        }),
  });
}

/** With `--plan-only`: the infrastructure plans that wait for something this one doesn't make. */
function furtherAwsPlans(
  deps: Pick<PhaseDeps, "reporter">,
  later: LaterPlan[],
  input: { plan: DeployPlan; target: AwsTarget; appImage: string | undefined },
): void {
  const { plan, target } = input;
  if (target.compute === "lambda-web" && input.appImage === undefined) {
    follows(deps, later, {
      plan: "the infrastructure plan for the Lambda function",
      why: "The infrastructure plan for the Lambda function follows once the first deploy has pushed the app's image: `opscrew provision` then shows it and asks for its approval separately.",
    });
  }
  const { domain, www } = plan.dns;
  const edge = target.components.edge;
  if (edge?.service !== AWS_CLOUDFRONT_EDGE_SERVICE || domain === undefined) return;
  const names = awsCloudFrontNames(domain, www);
  if (edge.config[AWS_CLOUDFRONT_VALIDATED_NAMES] === names.join(" ")) return;
  follows(deps, later, {
    plan: `the infrastructure plan that serves ${names.join(" and ")} through CloudFront`,
    why: `The infrastructure plan that serves ${names.join(" and ")} through CloudFront follows once the certificate's validation records are in DNS: \`opscrew provision\` then shows it and asks for its approval separately.`,
  });
}

/**
 * The app's newest image in its ECR repository, for `lambda-web` only: Lambda takes an image only
 * from there, so the function is planned once the first deploy has pushed one (#87). Read-only.
 */
export async function awsAppImage(
  connector: ManagedCloudConnector,
  plan: DeployPlan,
  target: { readonly compute: string; readonly region: string },
  environment: string,
): Promise<string | undefined> {
  if (target.compute !== "lambda-web") return undefined;
  return connector.latestImage?.({
    region: target.region,
    repository: `opscrew-${plan.app.name}-${environment}`,
  });
}

/** The first line of every deploy workflow the AWS plugin rendered before markers (#166). */
const AWS_WORKFLOW_MARK = "# Generated by OpsCrew (feature 034):";

/** The template id of the AWS deploy workflow (`AWS_MANAGED_PROVIDER.workflowTemplate.id`). */
const AWS_MANAGED_WORKFLOW_TEMPLATE = "aws-deploy";

/**
 * What the file at the workflow path is: an untouched AWS deploy workflow OpsCrew wrote
 * (`untouched`), one edited since or from before markers (`edited`, guarded with typed
 * confirmation because without a marker digest OpsCrew cannot verify it was not edited by hand),
 * or anything else (`other`).
 */
function awsWorkflowCopy(text: string): "untouched" | "edited" | "other" {
  const marker = parseMarker(text);
  if (marker === undefined) return text.startsWith(AWS_WORKFLOW_MARK) ? "edited" : "other";
  if (marker.template !== AWS_MANAGED_WORKFLOW_TEMPLATE) return "other";
  return marker.digest === contentDigest(text) ? "untouched" : "edited";
}

/**
 * The AWS deploy workflow an earlier run wrote at the plan's workflow path, which an ec2-compose
 * target's server deploy workflow replaces (#87): the paths to treat as OpsCrew's untouched copies
 * in the write's one approval. Nothing is removed here, so a refused approval leaves the file as
 * it is. An edited copy gets its own approval, after a warning; a file OpsCrew's AWS renderer did
 * not write is asked about as any unknown copy.
 */
async function awsWorkflowToReplace(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const file = safeRepoPath(deps.paths.root, plan.cicd.workflowPath);
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return [];
  const copy = awsWorkflowCopy(text);
  if (copy === "edited") {
    deps.reporter.warn(
      `${plan.cicd.workflowPath} is OpsCrew's AWS deploy workflow, edited since OpsCrew wrote it. ec2-compose now deploys over SSH with OpsCrew's server deploy workflow at the same path, so OpsCrew asks before replacing it. If you keep it, its runs fail: this provision removes the deploy role and image repository it uses.`,
    );
  }
  return copy === "untouched" ? [plan.cicd.workflowPath] : [];
}

/** The planned change of the resource at `address` in a plan JSON: its actions, before and after. */
function plannedChange(
  planJson: unknown,
  address: string,
): { actions: string[]; before: Record<string, unknown>; after: Record<string, unknown> } {
  const changes = (planJson as { resource_changes?: unknown } | null)?.resource_changes;
  const found = (Array.isArray(changes) ? changes : []).find(
    (c: unknown) => (c as { address?: unknown } | null)?.address === address,
  ) as { change?: { actions?: unknown; before?: unknown; after?: unknown } } | undefined;
  const record = (value: unknown) =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const actions = found?.change?.actions;
  return {
    actions: Array.isArray(actions)
      ? actions.filter((a): a is string => typeof a === "string")
      : [],
    before: record(found?.change?.before),
    after: record(found?.change?.after),
  };
}

/**
 * The warnings before the approval when the plan turns CloudFront on (the load balancer turns
 * internal) or off (it deletes the distribution), or stops serving `www.<domain>` through it: the
 * app, or its www name, is unreachable until its records point at the new address.
 */
function cloudFrontSwitchWarnings(
  plan: Pick<DeployPlan, "dns">,
  target: AwsTarget,
  planJson: unknown,
): string[] {
  const domain = plan.dns.domain ?? "the domain";
  const route53 = target.components.edge?.config.keepCloudflareDns === false;
  const elsewhere =
    plan.dns.provider === "cloudflare"
      ? "OpsCrew rewrites its record at Cloudflare right after the apply"
      : "change its record at your DNS provider, as OpsCrew lists it after the apply";
  const warnings: string[] = [];
  const lb = plannedChange(planJson, "aws_lb.app");
  if (lb.before.internal === false && lb.after.internal === true) {
    const where = route53 ? "OpenTofu points it there in Route 53 in the same apply" : elsewhere;
    warnings.push(
      `This plan replaces the app's internet-facing load balancer with an internal one that only CloudFront reaches. From this apply until ${domain} points at CloudFront, the app is unreachable at the load balancer's old address (${where}).`,
    );
  }
  const distribution = plannedChange(planJson, "aws_cloudfront_distribution.app");
  const www = `www.${domain}`;
  const wwwRecord =
    plan.dns.provider === "cloudflare"
      ? `The ${www} record OpsCrew wrote at Cloudflare stays: delete it there, or its visitors get CloudFront's 403.`
      : `Delete the ${www} record at your DNS provider, or its visitors get CloudFront's 403.`;
  if (distribution.actions.includes("delete") && !distribution.actions.includes("create")) {
    const where = route53
      ? "this apply deletes its alias records in Route 53, so point it at the load balancer (the app_endpoint output) there yourself"
      : elsewhere;
    const replaced = lb.before.internal === true && lb.after.internal === false;
    warnings.push(
      `This plan turns CloudFront off: it deletes the distribution${replaced ? " and replaces the internal load balancer with an internet-facing one" : ""}. From this apply until ${domain} points at the load balancer, the app is unreachable (${where}).${plan.dns.www && !route53 ? ` ${wwwRecord}` : ""}`,
    );
  } else {
    const aliases = (value: unknown) => (Array.isArray(value) ? value : []);
    if (
      !route53 &&
      aliases(distribution.before.aliases).includes(www) &&
      !aliases(distribution.after.aliases).includes(www)
    ) {
      warnings.push(`This plan stops serving ${www} through CloudFront. ${wwwRecord}`);
    }
  }
  return warnings;
}

/**
 * Whether the plan deletes the ec2-compose host's old ECR repository, which AWS refuses to delete
 * while it holds images.
 */
function deletesEcrRepository(summary: PlanSummary): boolean {
  return summary.changes.some(
    (change) => change.address === "aws_ecr_repository.app" && change.action === "delete",
  );
}

/**
 * Whether the plan removes the instance profile an ec2-compose host had before it was deployed
 * over SSH (Systems Manager and ECR pull): that host booted without the deploy key.
 */
function createdBeforeServerDeploy(summary: PlanSummary): boolean {
  return summary.changes.some(
    (change) => change.address === "aws_iam_instance_profile.app" && change.action === "delete",
  );
}

/**
 * Renders AWS OpenTofu HCL & keyless OIDC workflow, plans, runs `@opscrew/secops` AWS policies,
 * enforces plan-hash-bound approval, applies (a plan without changes is neither asked nor applied),
 * populates secrets out-of-band, then writes the domain's records in its Cloudflare zone through a
 * records plan approved by its own hash. With the domain on Cloudflare and no zone, stops before
 * anything changes.
 */
export function runAwsProvision(
  deps: PhaseDeps,
  options: RunAwsProvisionOptions,
): Promise<AwsProvisionResult> {
  const own = withAtlasOrg(deps);
  return sayingAtTheEnd(own, (end) => provision(own, options, end));
}

/** What is left to do at Atlas once the app signs in another way: `old` are the logins it used. */
const otherSignIn = (old: readonly string[]): string =>
  `The app signs in to its database in another way from its next deploy on. Once that deploy has finished, delete the login${old.length > 1 ? "s" : ""} ${old.join(" and ")} under Database Access in MongoDB Atlas: ${old.length > 1 ? "they still open" : "it still opens"} the database, and OpsCrew no longer uses ${old.length > 1 ? "them" : "it"}.`;

async function provision(
  deps: PhaseDeps,
  options: RunAwsProvisionOptions,
  end: RunEnd,
): Promise<AwsProvisionResult> {
  const plan = options.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const target = requireAwsTarget(plan);
  requireManagedZone(plan, options.cloudflare, "AWS");
  if (cloudFrontInRoute53(target) && plan.dns.provider === "cloudflare") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `CloudFront's records are set to go in Route 53 (pins.keepCloudflareDns: false), but ${plan.dns.domain ?? "the domain"}'s DNS is at Cloudflare (dns.provider: cloudflare in opscrew/plan.yaml), where nobody would see them. Nothing was changed.`,
      {
        hint: "Keep the records at Cloudflare (`npx opscrew design --set pins.keepCloudflareDns=true`), or, once the domain's DNS is in Route 53, set dns.provider to none in opscrew/plan.yaml. Then run `npx opscrew provision` again.",
      },
    );
  }
  const ec2Compose = target.compute === "ec2-compose";
  if (ec2Compose) await requireCronInImage(deps.paths.root, plan);
  // An ec2-compose host gets the app's settings with each deploy (OPSCREW_APP_ENV), as OpsCrew's
  // servers do, so nothing goes to SSM or Secrets Manager for it (#87).
  const secretValues = ec2Compose ? [] : (options.secrets ?? []);
  // Each value is hidden from anything OpsCrew prints from here on.
  for (const secret of secretValues) deps.redactor.addLiteral(secret.value, secret.name);
  const gathers = options.valueServices !== undefined && !ec2Compose;
  // Checks the names of the values given before anything else.
  if (!gathers) awsSecretWrites(plan, target, deps.paths.environment, secretValues);
  const unset = awsSecretNames(plan).filter((name) => !secretValues.some((v) => v.name === name));
  if (unset.length > 0 && options.planOnly !== true && !ec2Compose && !gathers) {
    deps.reporter.info(
      `No value given for ${unset.join(", ")} (from the environment variable of the same name), so OpsCrew writes none: AWS keeps any value stored before, and the app needs one before it starts.`,
    );
  }
  const stateDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  const previous = await previousOutputs(options.engine, stateDir, deps.env);
  const { region } = target;
  const plugin = await loadAwsPlugin(deps, options);
  const connector = resolveAwsConnector(plugin, deps, options);

  // FR-11416: warn explicitly on Aurora Serverless v2 0 ACU resume latency and silent auto-pause blockers.
  const dbComp = target.components.database;
  if (dbComp !== undefined && isAwsAuroraDatabaseService(dbComp.service)) {
    const managedDb = managedAppServices(plugin, target).database;
    if (managedDb?.minAcu === 0) {
      const pauseSec =
        typeof dbComp.config.secondsUntilAutoPause === "number"
          ? dbComp.config.secondsUntilAutoPause
          : 300;
      deps.reporter.warn(
        `Aurora Serverless v2 auto-pause (0 ACU after ${pauseSec}s idle): first connection after pause adds ~15s resume latency (or >30s after 24h+ deep sleep), and pg_cron / MySQL Event Scheduler jobs do not run while paused.`,
      );
      deps.reporter.warn(
        "Aurora 0 ACU silent blockers: idle connection pools (set min=0), DB-touching health checks (keep /health DB-free), RDS Proxy, logical/binlog replication, Aurora Global Database, Zero-ETL, and Babelfish keep the cluster from pausing and bill the 0.5 ACU floor ($43.80/mo Standard, $58.40/mo I/O-Optimized).",
      );
    }
  }

  deps.reporter.step("Verifying AWS credentials");
  const isAtlasTarget = target.components.database?.service === "mongodb-atlas-aws";
  // Before anything is read there or written here.
  if (isAtlasTarget) requireAtlasAccess(deps, await provisionCommand(deps));
  const identity = await connector.verifyCredentials();
  if (!identity.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      deps.redactor.redact(identity.error ?? "AWS credential verification failed."),
      { hint: plugin.credentials.instructions },
    );
  }

  const again = await provisionCommand(deps);
  const hosts = ec2Compose && options.valueServices !== undefined;
  const held = (await stateAddresses(options.engine, stateDir, deps.env)) ?? [];
  const at = awsPlace(held, awsDesignedPlace(target), previous);
  const left =
    gathers || hosts
      ? await awsLeftPlace(deps, { plan, target, connector, at, held, again })
      : undefined;
  // What the app's store tells: the one it leaves has what the running app has.
  const reader =
    left === undefined
      ? awsStoreReader(deps, plan, target, connector)
      : {
          earlierSecrets: connector.earlierSecrets,
          storedSecrets: async ({ names }: { names: readonly string[] }) =>
            names.filter((name) => left.values.some((one) => one.name === name)),
        };
  const runs = awsRuns(held, { plan, target, environment: deps.paths.environment });
  const workers = awsWorkers(plan).map(({ name }) => name);
  const running = await beforeChanges(deps, () =>
    runningVariables(deps, {
      plan,
      connector,
      engine: options.engine,
      region,
      runs,
      stored: reader,
      workers,
      ...((left?.at ?? awsDesignedPlace(target)) === "bundle"
        ? { bundle: awsSecretBundleName(plan, deps.paths.environment) }
        : {}),
      again,
    }),
  );
  // Never the login that the infrastructure's outputs name: a rotation may have changed it since.
  const logins = await beforeChanges(deps, async () => {
    const found = await dualLogins(
      plan,
      awsValueStore(deps, { plan, target, connector }),
      previous,
    );
    if (found !== undefined) await requireKnownLogin(deps, plan, found, again);
    return found;
  });
  // A host's next deploy moves the app to the other login; elsewhere a rotation does that itself.
  const login = logins === undefined || !hosts ? logins?.active : await hostLogin(deps, logins);
  const effectivePrevious = signedInAs(previous, logins, login);
  const gathered = await beforeChanges(deps, () =>
    gatherManagedValues(deps, {
      plan,
      plugin,
      // What the host's deploy secrets hold can't be read, so a value missing here is missing.
      connector: hosts
        ? {
            storedSecrets: async () => [],
            ...(runs === undefined ? {} : { earlierSecrets: connector.earlierSecrets }),
          }
        : reader,
      region,
      outputs: effectivePrevious,
      ...(left === undefined
        ? {}
        : {
            leaves: awsLeftText(plan, left, {
              to: awsDesignedPlace(target),
              environment: deps.paths.environment,
            }),
          }),
      ...(at === "host"
        ? {
            unreadable: (names) =>
              `The app has ${listText(names)} on its EC2 server, where OpsCrew can't read ${names.length === 1 ? "it" : "them"}`,
          }
        : left?.fills === true
          ? {
              unreadable: (names) =>
                `The app has neither a service nor a server now, so OpsCrew can't tell what has its ${listText(names)}`,
            }
          : left?.unfinished === true
            ? {
                unreadable: (names) =>
                  `The last apply stopped before ${listText(names)} ${names.length === 1 ? "was" : "were"} in Secrets Manager`,
              }
            : {}),
      ...(runs === undefined ? {} : { runs: { computeKind: runs.computeKind, workers } }),
      running,
      held,
      server: at === "host",
      // This computer's record is the only one that can be read of a host's settings.
      unread: async () =>
        (at === "host" || at === "nowhere" || left?.unfinished === true) &&
        !(await hasGatheredValues(deps)),
      appUrl: (outputs) => awsAppUrl(target, outputs),
      planOnly: options.planOnly === true,
      ...(hosts
        ? { host: true }
        : { refuses: (list) => awsStoreRefusal(deps, { plan, target, connector }, list) }),
      ...(gathers || hosts ? { services: options.valueServices } : { secrets: secretValues }),
      again,
    }),
  );
  const values = hosts ? hostValues(gathered) : gathered;
  /** The host's settings, once the outputs have the addresses. */
  const hostSettings = async (outputs: Readonly<Record<string, unknown>>) =>
    hosts && gathered.environment !== undefined
      ? { appEnvironment: await gathered.environment(outputs) }
      : {};
  /** The names both renders attach: an ec2-compose host's go with its deploy. */
  const secretNames = ec2Compose ? awsSecretNames(plan) : values.names;

  const stop = await provisionOfStopped(deps, {
    cloud: "aws",
    connector,
    app: {
      appName: plan.app.name,
      environment: deps.paths.environment,
      region,
      computeKind: target.compute,
      ...cloudWorkerAndJobNames(plan),
    },
    held,
    again,
  });

  const endpointUrl = options.endpointUrl ?? deps.env.AWS_ENDPOINT_URL;
  const appImage = await awsAppImage(connector, plan, target, deps.paths.environment);
  if (target.compute === "lambda-web" && appImage === undefined) {
    deps.reporter.info(
      "The Lambda function isn't planned yet: Lambda takes an image only from the app's own ECR repository, which is still empty. Push the first deploy's image (merge the deploy setup pull request, or run its workflow), then run `npx opscrew provision` again.",
    );
  }
  const cloudflareRanges = ec2Compose ? await proxyRanges(deps, plan) : undefined;
  const createOidcProvider = await oidcProviderChoice(deps, {
    target,
    connector,
    engine: options.engine,
    infraDir: safeRepoPath(deps.paths.root, plan.infra.dir),
  });
  // An ec2-compose host gets the project's deploy key at its first boot, as OpsCrew's servers do.
  const deployPublicKey = ec2Compose
    ? (await ensureDeployKey(deps.paths, deps.redactor)).publicKeyOpenSsh
    : "";
  const web = requireWebProcess(plan, "the AWS render");
  // The target as rendered: with the names CloudFront may serve now.
  const lookup = options.resolveCname ?? resolveCname;
  const staged = await withValidatedNames(plan, target, previous, lookup);
  const rendered = staged.target;
  if (staged.waiting !== undefined) {
    const { names, records } = staged.waiting;
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `CloudFront keeps its current names until ACM can validate ${names.join(" and ")}: ${records.length > 0 ? "these validation records don't resolve in public DNS yet" : "the last apply listed no validation record for them"}, so this run only keeps the certificates.`,
          ...(records.length > 0 ? [recordLines(records)] : []),
          whereRecordsGo(plan, target),
        ].join("\n"),
      ),
    );
  }
  const keptBucket = await findKeptBucket(deps, {
    plan,
    connector,
    region: target.region,
    held,
    outputs: previous,
  });

  // Wave 2 Amazon SES: detect pre-existing/shared domain identities (D2.7), warn on Sandbox,
  // and refuse custom MAIL FROM subdomain conflicts (D2.2) before rendering or planning.
  let existingEmailIdentity = false;
  let skipDmarcRecord = false;
  if (
    rendered.components.email !== undefined &&
    isAwsSesEmailService(rendered.components.email.service)
  ) {
    const sesDomain = sesDomainForPlan(plan, deps.paths.environment);
    if (sesDomain !== undefined) {
      const managesInState = held.includes("aws_sesv2_email_identity.app");
      if (connector.readEmailStatus !== undefined) {
        let emailStatus: ManagedCloudEmailStatus;
        try {
          emailStatus = await connector.readEmailStatus({ region, domain: sesDomain });
        } catch (error) {
          const message = deps.redactor.redact(errorText(error));
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Could not read Amazon SES status for ${sesDomain} in ${region}: ${message}`,
            {
              hint: "Ensure your AWS credentials allow `ses:GetAccount` and `ses:GetEmailIdentity` in this region, then run `opscrew provision` again.",
              cause: error,
            },
          );
        }
        for (const w of sesStatusWarnings(emailStatus, region)) {
          deps.reporter.warn(deps.redactor.redact(w));
        }
        const ownedByThisEnv =
          managesInState ||
          (emailStatus.tags?.OpsCrewApp === plan.app.name &&
            emailStatus.tags?.OpsCrewEnv === deps.paths.environment);
        if (emailStatus.identityExists && !ownedByThisEnv) {
          existingEmailIdentity = true;
          deps.reporter.info(
            `Amazon SES domain identity ${sesDomain} already exists in ${region}; OpsCrew will read it via a data source and will never modify or delete it from this environment.`,
          );
        }
      }
      if (!existingEmailIdentity) {
        const mailFromDomain = `${sesMailFromSubdomainFor(rendered)}.${sesDomain}`;
        if (sesInRoute53(rendered)) {
          const route53Zone =
            typeof rendered.components.edge?.config.route53Zone === "string"
              ? rendered.components.edge.config.route53Zone
              : (plan.dns.domain ?? sesDomain);
          const inspected = await inspectRoute53SesDns(connector, {
            region,
            zoneName: route53Zone,
            sesDomain,
            mailFromDomain,
            held,
          });
          skipDmarcRecord = inspected.skipDmarcRecord;
          if (skipDmarcRecord) {
            deps.reporter.info(
              `Route 53 already has a _dmarc.${sesDomain} record outside OpsCrew's state; OpsCrew will keep your existing DMARC policy untouched.`,
            );
          }
        } else {
          await checkSesMailFromConflict(options.cloudflare, mailFromDomain);
        }
      }
    }
  }

  const hclInput = {
    appName: plan.app.name,
    environment: deps.paths.environment,
    target: rendered,
    ...(plan.dns.domain === undefined ? {} : { domain: plan.dns.domain }),
    ...(plan.dns.www ? { wwwAlias: true } : {}),
    dnsProvider: plan.dns.provider,
    githubRepo: options.githubRepo,
    ...subjectInput(options),
    branch: plan.cicd.branch,
    containerPort: web.port,
    healthPath: web.healthPath,
    secretNames,
    ...awsProcesses(plan),
    ...(endpointUrl === undefined ? {} : { endpointUrl }),
    ...(appImage === undefined ? {} : { appImage }),
    ...(ec2Compose
      ? {
          sshAllowedCidrs: plan.security.sshAllowedCidrs,
          ...webAllowedCidrs(plan, cloudflareRanges),
        }
      : {}),
    ...(createOidcProvider ? { createOidcProvider: true } : {}),
    ...managedRenderInputs(plan),
    ...dataTaskInput(plugin, target),
    // CloudFront's probe rule leaves a WordPress site's sign-in open (T8313).
    ...((await siteForProbeRule(deps.paths, plan)) ? { wordpress: true } : {}),
    ...probeRenderInputs(plan),
    ...keptBucket.input,
    ...(existingEmailIdentity ? { existingEmailIdentity: true } : {}),
    ...(skipDmarcRecord ? { skipDmarcRecord: true } : {}),
    ...(await fileRulesInput(deps, {
      plan,
      connector,
      outputs: keptBucket.outputs,
      held: keptBucket.held,
    })),
    ...(await deployedDatabaseInput(deps, {
      plan,
      connector,
      engine: options.engine,
      infraDir: stateDir,
      outputs: previous,
    })),
  };
  const hclFiles = plugin.renderHcl(hclInput);

  // ec2-compose deploys as OpsCrew's servers do, over SSH: no AWS deploy workflow (#87).
  const workflowFile = ec2Compose
    ? undefined
    : plugin.renderWorkflow({
        appName: plan.app.name,
        environment: deps.paths.environment,
        target,
        branch: plan.cicd.branch,
        containerPort: web.port,
        healthPath: web.healthPath,
        secretNames,
        ...managedBuildInputs(plan, values),
        ...awsProcesses(plan),
        ...managedRenderInputs(plan),
        ...managedCloudVariableInputs(plan),
        imageRegistry: plan.cicd.registry === "ghcr" ? "ghcr" : "ecr",
      });

  const renderedFiles: string[] = [];
  const infraDir = safeRepoPath(deps.paths.root, plan.infra.dir);
  const infraFiles = [...hclFiles, ...awsHostFiles(target, deployPublicKey)];
  for (const file of infraFiles) safeRepoPath(infraDir, file.path);

  // Ask and write the workflow through the shared write path BEFORE writing or removing infra
  // files, so a refused workflow approval leaves nothing written on disk (061 T6106).
  safeRepoPath(deps.paths.root, plan.cicd.workflowPath);
  if (workflowFile !== undefined) {
    // A schedule that calls a route needs no deploy: the function is there after the apply.
    const added = held.includes("aws_ecs_service.app")
      ? await addedProcesses(deps, plan, { workflow: plan.cicd.workflowPath }, "the app")
      : held.some((one) => /^aws_(?:lambda_function|lightsail_container_service)\.app$/.test(one))
        ? await addedProcesses(
            deps,
            withRunJobs(plan),
            { workflow: plan.cicd.workflowPath },
            "the app",
            "with this apply",
          )
        : undefined;
    const workflowRendered: RenderedFile = {
      path: plan.cicd.workflowPath,
      content: workflowFile.content,
      kind: "workflow",
      ...(plugin.workflowTemplate !== undefined ? { template: plugin.workflowTemplate } : {}),
    };
    await approveAndWriteRenderedFiles(deps, deps.paths.root, [workflowRendered], {
      what: "the deploy workflow",
    });
    if (added !== undefined) deps.reporter.info(added);
  } else {
    // OpsCrew's server deploy files, its workflow at the same path as the AWS one it replaces.
    const recognized = await awsWorkflowToReplace(deps, plan);
    const [owner = "", repo = ""] = options.githubRepo.split("/");
    const ctx = await deploymentRenderContext(deps, {
      plan,
      requirements: await readRequirements(deps),
      github: { owner, repo },
      deployPublicKey,
      cloudflare: undefined,
    });
    const serverFiles = ec2ComposeServerFiles(plan, {
      ...ctx,
      ...(cloudflareRanges === undefined ? {} : { cloudflareRanges }),
    });
    for (const file of serverFiles) safeRepoPath(deps.paths.root, file.path);
    const added = held.includes("aws_instance.app")
      ? await addedProcesses(deps, plan, {
          compose: `${runtimeDir(plan)}/compose.yaml`,
          crontab: `${runtimeDir(plan)}/crontab`,
        })
      : undefined;
    await approveAndWriteRenderedFiles(deps, deps.paths.root, serverFiles, {
      what: "the server deploy files",
      recognized,
      note: serverReleaseText(plan),
    });
    if (added !== undefined) deps.reporter.info(added);
    renderedFiles.push(...serverFiles.map((file) => file.path));
  }

  await mkdir(infraDir, { recursive: true });
  const writeRendered = async (
    baseDir: string,
    file: ManagedCloudRenderedFile,
  ): Promise<string> => {
    const dest = safeRepoPath(baseDir, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
    const rel = path.relative(deps.paths.root, dest).replace(/\\/g, "/");
    renderedFiles.push(rel);
    return rel;
  };
  for (const file of infraFiles) {
    await writeRendered(infraDir, file);
  }
  // A file rendered before and not now (an ec2-compose host's first-boot file after a move to ECS)
  // leaves the plan with it.
  const removed = await removeUnrendered(
    infraDir,
    AWS_RENDERED_FILES,
    infraFiles.map((file) => file.path),
  );
  if (removed.length > 0) deps.reporter.info(removedText(plan.infra.dir, removed));
  if (workflowFile !== undefined) renderedFiles.push(plan.cicd.workflowPath);

  deps.reporter.step("Running OpenTofu init and plan for AWS");
  await options.engine.init(infraDir, { env: deps.env });
  const planEnv = { ...deps.env, ...stop.env };
  const planned = await managedPlan(
    { ...deps, env: planEnv },
    {
      cloud: "aws",
      engine: options.engine,
      dir: infraDir,
      ...(options.approveHashes === undefined ? {} : { approveHashes: options.approveHashes }),
    },
  ).catch((error: unknown) => {
    // CloudFront in Route 53 mode reads the domain's hosted zone while planning.
    if (
      cloudFrontInRoute53(target) &&
      error instanceof OpsCrewError &&
      error.message.includes("data.aws_route53_zone.app")
    ) {
      const zone = target.components.edge?.config.route53Zone ?? plan.dns.domain;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew couldn't read the Route 53 hosted zone ${String(zone)}, where CloudFront's records go, so it planned nothing and changed nothing.`,
        {
          hint: "Create the hosted zone in Route 53, or name the one that holds the domain with `npx opscrew design --set edge.route53Zone=<zone>` (example.com for app.example.com), then run `npx opscrew provision` again.",
        },
      );
    }
    throw error;
  });
  stop.requireKept(planned);
  const planSummary = planned.summary;
  const dropped = await requireBucketKept(deps, plan, planSummary.changes, {
    planOnly: options.planOnly,
    connector,
    region: target.region,
    state: planned.state,
    end,
    kept: keptBucket.input.keptBucket,
  });
  if (ec2Compose && createdBeforeServerDeploy(planSummary)) {
    deps.reporter.warn(
      `The ec2-compose host was created before OpsCrew deployed it over SSH, so it has no deploy key and a deploy can't reach it. ${replaceHostHint(plan.infra.dir)}`,
    );
  }
  if (ec2Compose && deletesEcrRepository(planSummary)) {
    deps.reporter.warn(
      `This plan deletes the ec2-compose host's old ECR repository, which ec2-compose no longer uses (its image comes from GitHub's container registry). AWS refuses to delete a repository that still holds images, and the apply then fails: before approving, delete its images in the ECR console or with \`aws ecr batch-delete-image\`.`,
    );
  }

  for (const warning of cloudFrontSwitchWarnings(plan, target, planSummary.planJson)) {
    deps.reporter.warn(warning);
  }

  // No apply waits on a validation record that isn't in public DNS: ACM's wait would end only
  // after 75 minutes, with the app's old load balancer perhaps already gone. In Route 53 the
  // apply writes them.
  const waited = cloudFrontInRoute53(target) ? [] : waitedValidationNames(planSummary.planJson);
  const unwritten =
    waited.length === 0
      ? { names: [], records: [] }
      : await unvalidatedNames(waited, previous.acm_validation_records, lookup);
  if (unwritten.names.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        [
          `This apply would wait for AWS Certificate Manager to validate ${unwritten.names.join(" and ")}, but ${unwritten.records.length > 0 ? "these validation records don't resolve in public DNS yet" : "the last apply listed no validation record for them"}. Nothing was changed.`,
          ...(unwritten.records.length > 0 ? [recordLines(unwritten.records)] : []),
        ].join("\n"),
      ),
      {
        hint:
          unwritten.records.length > 0
            ? plan.dns.provider === "cloudflare"
              ? "OpsCrew offers these records at Cloudflare only after an apply, and this run stopped before one. Undo the change that needs them (turn HTTPS off with `npx opscrew design --set edge.httpsListener=false`, or turn CloudFront off) and run `npx opscrew provision`, which offers them at Cloudflare again; approve them, then make the change again."
              : `${whereRecordsGo(plan, target)} If you turned on HTTPS before the certificate existed, turn it off (\`npx opscrew design --set edge.httpsListener=false\`) and run \`npx opscrew provision\` first.`
            : "Turn HTTPS off (`npx opscrew design --set edge.httpsListener=false`) and run `npx opscrew provision`, which creates the certificate and writes its records; once ACM shows it issued, turn HTTPS on again.",
      },
    );
  }

  const policyResults = [
    ...evaluatePlanPolicies(planSummary.planJson, plan),
    ...evaluateAwsRenderedFilesPolicies(infraFiles),
  ];
  const failures = blockingPolicyFailures(policyResults);
  if (failures.length > 0) {
    const details = failures.map((f) => `[${f.policyId}] ${f.message}`).join("; ");
    await deps.audit.append({
      at: deps.clock.now().toISOString(),
      kind: "iac",
      actor: "opscrew",
      action: "aws-policy-check",
      target: planSummary.planHash,
      decision: "refused",
      detail: deps.redactor.redact(details),
    });
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Blocked AWS plan due to ${failures.length} security policy failure(s): ${deps.redactor.redact(details)}`,
      {
        hint: "Fix the offending resources or record an explicit guardrail exception in `opscrew/plan.yaml` if applicable.",
      },
    );
  }

  // Saved like a server target's plan, so the hash shown can be approved by a later run.
  await saveManagedPlan(deps, planned, policyResults);
  const mergeFirst = mergeFirstText(planSummary, plan.cicd.workflowPath);
  if (!ec2Compose) {
    const old = await leftStorageKeys(deps, {
      plan,
      connector: reader,
      region,
      store: STORE,
      outputs: previous,
      kept: true,
    });
    if (old !== undefined) deps.reporter.warn(old);
  }
  const volumeGrowthWarnings = grownEc2DbVolumeTexts(planSummary);
  const signIn = subjectChangeText(planSummary.planJson, AWS_FACTS.repoTrust(target));
  const effects = [
    ...(mergeFirst === undefined ? [] : [mergeFirst]),
    ...(signIn === undefined ? [] : [signIn]),
    ...deletedDataTexts(planSummary.changes),
    ...resizedServerTexts(planSummary),
    ...volumeGrowthWarnings,
    ...stop.texts,
  ];

  values.newDatabase?.(planSummary.changes);
  const hold = options.holdAddress === true ? { issuer: "amazon.com" } : undefined;
  const dnsInput = { plan, target: rendered, zone: options.cloudflare, hold };
  const heldRecords = (dns: Awaited<ReturnType<typeof syncAwsDns>>) =>
    dns.held === undefined ? {} : { heldDnsRecords: dns.held };
  // The domain before the plan's: its records go right before the apply (#607). Those in Route 53 are
  // OpenTofu's, and go with it.
  const leaveDomain = async (
    outputs: Record<string, unknown>,
    planOnly: boolean,
  ): Promise<{ applied: boolean; pendingHash?: string }> => {
    if (cloudFrontInRoute53(rendered)) return { applied: false };
    const address = awsAddress(outputs);
    const records = [...appRecords(plan, address), ...wwwRecord(plan, rendered, address)];
    const moving = options.holdAddress !== undefined;
    const input = { plan, provider: "AWS", outputs, records, planOnly, moving, command: again };
    return removeEarlierDns(deps, input);
  };
  const serviceName = `opscrew-${plan.app.name}-${deps.paths.environment}`;
  const autoscale = plugin.describeAutoscale?.({ target, serviceName });
  const scaleInRemoval =
    autoscale?.allowScaleInRemoval === true ||
    target.components.compute?.config.allowScaleInRemoval === true;
  const requiresDestroyApproval =
    planSummary.hasDestroy || scaleInRemoval || deletesOldVersions(planSummary);
  const confirmPhrase =
    dropped?.name ??
    (scaleInRemoval ? `${plan.app.name}-${deps.paths.environment}` : plan.app.name);
  if (options.planOnly === true) {
    for (const text of effects) deps.reporter.warn(text);
    // The records plan of what an earlier apply left in the state, so a script can approve it too.
    const outputs = await options.engine.output(infraDir, { env: deps.env });
    const leaving = await leaveDomain(outputs, true);
    const later: LaterPlan[] = [];
    // A move has plans of its own (`opscrew retarget`), and says what follows itself.
    const after =
      options.holdAddress === undefined ? { later, planJson: planSummary.planJson } : undefined;
    const dns = await syncAwsDns(deps, { ...dnsInput, outputs, planOnly: true, after });
    if (after !== undefined) furtherAwsPlans(deps, later, { plan, target: rendered, appImage });
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
      ...heldRecords(dns),
      ...(requiresDestroyApproval ? { typedName: confirmPhrase } : {}),
      ...(dns.pendingHash === undefined ? {} : { dnsPlanHash: dns.pendingHash }),
      ...(leaving.pendingHash === undefined ? {} : { leftDnsPlanHash: leaving.pendingHash }),
      ...(later.length > 0 ? { later } : {}),
    };
  }

  // The app's values (and out-of-band SES credentials, B1) are written only after an approved
  // apply, so when any IAM key or secret needs to be written, the plan is asked and approved even
  // when OpenTofu changes no resources.
  const sesPending = await sesNeedsProvisionWrite(deps, {
    plan,
    target,
    connector,
    outputs: previous,
    ec2Compose,
    storeName: STORE,
    again,
  });
  if (
    planChangesNothing(planSummary) &&
    !(await hasManagedValues(values, previous)) &&
    !sesPending.pending
  ) {
    deps.reporter.success(`The AWS infrastructure of ${plan.app.name} is up to date.`);
    for (const text of stop.texts) deps.reporter.info(text);
    await keepProcesses(deps, withRunJobs(plan), true);
    const recorded = await recordOidcProvider(deps, plan, target, createOidcProvider);
    await recordValidatedNames(deps, recorded, rendered);
    const outputs = await options.engine.output(infraDir, { env: deps.env });
    await leaveDomain(outputs, false);
    const existingHostSes = await readExistingHostSesEnv(deps, {
      plan,
      target,
      outputs,
      ec2Compose,
    });
    const dns = await syncAwsDns(deps, { ...dnsInput, outputs, planOnly: false });
    const serverHost = ec2Compose ? serverHostOf(outputs) : undefined;
    const hostEnv = mergeHostSesEnv(await hostSettings(outputs), existingHostSes);
    return {
      ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
      renderedFiles,
      planSummary,
      policyResults,
      applied: false,
      writtenSecretNames: [],
      dnsRecords: dns.records,
      ...heldRecords(dns),
      ...(serverHost === undefined ? {} : { serverHost }),
      ...hostEnv,
    };
  }

  // A server reads its settings at a deploy; every other compute, as a copy of the app starts.
  const creates = planSummary.changes.some(
    ({ type, name, action }) =>
      type === "aws_s3_bucket" && name === "uploads" && action === "create",
  );
  const filesText =
    runs === undefined || ec2Compose
      ? ""
      : await switchApprovalText(plan, { outputs: previous, values, creates });
  const approvalTitle = `Apply AWS ${target.preset} plan for ${plan.app.name} (${target.region})`;
  const sesText = sesPending.summary === undefined ? "" : ` ${sesPending.summary}`;
  const baseDetails = `${planSummary.counts.create} to create, ${planSummary.counts.update} to update, ${planSummary.counts.delete} to delete, ${planSummary.counts.replace} to replace (~$${plan.cost.monthly.amount.toFixed(2)}/mo USD).${dropped?.text ?? ""}${keptBucket.text}${effects.map((text) => ` ${text}`).join("")}${dataTaskText(planSummary.changes)}${releaseTaskText(plan, planSummary)}${fileVersionsText(planSummary)}${databaseTlsText(target)}${await managedValuesText(values, effectivePrevious, STORE, target.components.database?.config.iamAuth === true)}${filesText}${sesText}`;
  const approvalDetails =
    autoscale === undefined ? baseDetails : `${baseDetails} ${autoscale.summary}`;
  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: approvalTitle,
    details: approvalDetails,
    planHash: planSummary.planHash,
    policy: policyResults,
    ...(requiresDestroyApproval ? { allowDestroy: true, confirmPhrase } : {}),
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `AWS apply was not approved (${decision.reason ?? "declined"}). Nothing was changed in AWS.`,
    );
  }
  await deps.approvals.assertApprovedPlan(planSummary.planHash, {
    allowDestroy: requiresDestroyApproval,
  });
  await stop.requireStill();
  await leaveDomain(await options.engine.output(infraDir, { env: deps.env }), false);

  await values.keep();
  if (left !== undefined && (left.at !== "ssm" || left.fills === true) && !ec2Compose) {
    // Any computer can then finish an apply that stops once it deleted the old place.
    const current = (await values.current?.()) ?? [];
    const names = current.map(({ name }) => name);
    const before = awsSecretsBundled(target)
      ? ((await connector.storedSecrets?.({
          region,
          appName: plan.app.name,
          environment: deps.paths.environment,
          names,
        })) ?? [])
      : names;
    const first = current.filter(
      ({ name, value }) => before.includes(name) && ssmRefusal([{ name, value }]) === undefined,
    );
    if (first.length > 0) {
      await writeManagedSecrets(deps, {
        provider: "aws",
        connector,
        region,
        store: SSM,
        writes: first.map((one) => ssmWrite(plan, deps.paths.environment, one)),
        names: first.map(({ name }) => name),
        action: "aws-secrets-write",
        hash: planSummary.planHash,
        detail: (done) => `Wrote ${done.length} secret(s) out-of-band: ${done.join(", ")}`,
        again,
      });
    }
  }
  await dropped?.empty(planSummary.planHash);
  deps.reporter.step("Applying approved AWS plan");
  const applyResult = await options.engine.apply(
    infraDir,
    planSummary.planFile,
    {
      approvedPlanHash: planSummary.planHash,
      ...(planSummary.hasDestroy ? { allowDestroy: true } : {}),
    },
    { env: deps.env },
  );
  await requireManagedApplySucceeded(deps, {
    provider: "AWS",
    auditPrefix: "aws",
    operation: "provision",
    appName: plan.app.name,
    planHash: planSummary.planHash,
    result: applyResult,
  });
  await markManagedPlanApplied(deps, planned, policyResults);
  const recorded = await recordOidcProvider(deps, plan, target, createOidcProvider);
  await recordValidatedNames(deps, recorded, rendered);
  if (ec2Compose && createOidcProvider) {
    // The provider has left the state: its `removed` block goes too, so drift sees no change.
    const forgotten = plugin
      .renderHcl({ ...hclInput, createOidcProvider: false })
      .find((file) => file.path.endsWith("iam-oidc.tf"));
    if (forgotten !== undefined) {
      await writeFile(safeRepoPath(infraDir, forgotten.path), forgotten.content, "utf8");
    }
  }

  // A database that this apply made anew starts with its first login.
  const effectiveOutputs =
    applyResult.outputs.database_instance === previous.database_instance
      ? signedInAs(applyResult.outputs, logins, login)
      : applyResult.outputs;
  // Back from a role of the cloud's to a password: the role signed in, so nothing was swapped.
  // Said before anything else can fail: the next run no longer knows of the role.
  const { database_instance: instance, database_user: role } = previous;
  const dual =
    typeof instance === "string" && instance === applyResult.outputs.database_instance
      ? connector.databaseDualUsers?.({ region: target.region, instance })
      : undefined;
  const signIns: readonly string[] = dual?.names ?? [];
  if (
    typeof role === "string" &&
    role !== "" &&
    !signIns.includes(role) &&
    signIns.includes(String(effectiveOutputs.database_user))
  ) {
    deps.reporter.warn(otherSignIn([role]));
  }
  const baseWrittenSecretNames = await storeManagedValues(deps, {
    ...(gathers || hosts
      ? awsValueStore(deps, { plan, target, connector })
      : {
          provider: "aws",
          connector,
          region: target.region,
          store: STORE,
          writes: (list) => awsSecretWrites(plan, target, deps.paths.environment, list),
        }),
    values,
    outputs: effectiveOutputs,
    action: "aws-secrets-write",
    hash: planSummary.planHash,
    again,
  });

  if (logins !== undefined) {
    const { active, other, made, spare } = logins;
    const { root, environment, app } = deps.paths;
    const command = `\`opscrew rotate database${await commandFlags(root, environment, app)}\``;
    const signsIn = effectiveOutputs.database_user;
    if (made && signsIn !== active && signsIn !== other) {
      deps.reporter.warn(otherSignIn(spare ? [active, other] : [active]));
    } else if (login === other) {
      deps.reporter.info(
        `The next deploy moves the app from the database login ${active} to ${other}, and the running app works until then. Once that deploy has finished, ${command} removes ${active}.`,
      );
    } else if (spare) {
      deps.reporter.info(
        `The database still has the login ${other}, from before the last rotation. Once a deploy after that rotation has finished, ${command} removes it.`,
      );
    }
  }

  const sesCreds = await provisionSesCredentials(deps, {
    plan,
    target,
    connector,
    outputs: applyResult.outputs,
    planHash: planSummary.planHash,
    again,
    ec2Compose,
  });
  const writtenSecretNames = [...new Set([...baseWrittenSecretNames, ...sesCreds.writtenNames])];

  await keepProcesses(deps, withRunJobs(plan), true);
  for (const warning of grownEc2DbVolumeTexts(planSummary, applyResult.outputs)) {
    deps.reporter.warn(warning);
  }
  deps.reporter.success(
    `Applied AWS plan for ${plan.app.name} in ${target.region} (plan hash ${planSummary.planHash.slice(0, 12)}).`,
  );

  const dns = await syncAwsDns(deps, {
    ...dnsInput,
    outputs: applyResult.outputs,
    planOnly: false,
  });

  const serverHost = ec2Compose ? serverHostOf(applyResult.outputs) : undefined;
  const serverCreated =
    ec2Compose &&
    planSummary.changes.some(
      (change) =>
        change.address === "aws_instance.app" &&
        (change.action === "create" || change.action === "replace"),
    );
  const hostEnv = await hostSettings(effectiveOutputs);
  const mergedHostEnv = mergeHostSesEnv(hostEnv, sesCreds.hostEnvOverrides);
  return {
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    renderedFiles,
    planSummary,
    policyResults,
    applied: true,
    applyResult,
    writtenSecretNames,
    dnsRecords: dns.records,
    ...(mergeFirst === undefined ? {} : { mergeFirst }),
    ...heldRecords(dns),
    ...(serverHost === undefined ? {} : { serverHost }),
    ...(serverCreated ? { serverCreated: true } : {}),
    ...mergedHostEnv,
  };
}
