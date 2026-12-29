/**
 * AWS design phase orchestration (Feature 034, T3408).
 *
 * Delegates preset sizing, pricing, and `--set` overrides to the dynamically loaded
 * `@opscrew/provider-aws` plugin while validating every returned target and final plan with core's
 * own zod schemas (`AwsTargetSchema`, `DeployPlanSchema`).
 */
import { isAbsolute, join } from "node:path";
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists, toPosixRelative } from "@opscrew/core";
import { isExampleValue } from "@opscrew/detect";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsPreset,
  type AwsTarget,
  AwsTargetSchema,
  type CostEstimate,
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  infraDirFor,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsSesEmailService,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { requireUniqueStoredNames, uniqueNamesHint } from "../apps/names";
import type { PhaseDeps } from "../context";
import { applyDeclared, declaredForTarget, readDeclared, withDeclaredFacts } from "../declared";
import { applyCloudChoices, withKeptGuardrails } from "../design/cloud-choices";
import { ECS_EC2, ECS_FARGATE, processLoad } from "../design/cloud-process-load";
import {
  designCloudProcesses,
  keptWorkersLines,
  processesOn,
  processWarnings,
  withCronNeeds,
  withServerFor,
} from "../design/cloud-processes";
import { chooseCloudBucket } from "../design/cloud-storage";
import { withDatabaseTls } from "../design/database-tls";
import { computeRuns, runsJob } from "../design/idle-processes";
import { withManagedApp } from "../design/managed-app";
import {
  managedPhpBuild,
  managedPhpNotes,
  planPhpFieldsNotUsed,
  setsPhp,
} from "../design/managed-php";
import { phpSetFlags, wordpressProbeNote, wordpressXmlrpcIgnored } from "../design/php-runtime";
import { appPortFor, noWebCheckOf, refuseNoWebTarget } from "../design/plan";
import { readEnvironmentRequirements } from "../environments/requirements";
import { writePlan } from "../shared";
import { parseDotenv } from "../shared/app-env";
import { designLossTexts, oldMysqlText } from "../shared/cloud-data";
import { type NewEnvironment, planApp, planEnvironment } from "../shared/managed-environment";
import { managedAppServices } from "../shared/managed-services";
import { refuseRootProbes } from "../shared/wordpress-site";
import { readAppValues } from "../values/record";
import { type AwsPluginOptions, type LoadedAwsPlugin, loadAwsPlugin } from "./loader";

const PRESETS: readonly AwsPreset[] = ["lean", "balanced", "production-ha"];

/**
 * `dns.proxied` of every AWS plan: the domain's records are DNS only, since the cloud serves the
 * certificate and checks them itself.
 */
const AWS_DNS_PROXIED = false;

/**
 * The plan's enabled workers as the plugin prices them: their copies, and each copy's memory as
 * `compute.workerMemoryMb` takes it (one number when every copy has it, else `768,256`).
 */
interface WorkerLoad {
  readonly tasks: number;
  readonly memoryMb: string | number;
  /** The `--set` values with which the plugin prices the scheduled jobs. */
  readonly jobs: readonly string[];
}

/**
 * `target` with the bucket of an earlier plan that the app isn't connected to: a design without it
 * would have the next provision delete the bucket and its files.
 */
function withKeptBucket(
  target: AwsTarget,
  storage: AwsTarget["components"][string] | undefined,
): AwsTarget {
  return storage === undefined
    ? target
    : { ...target, components: { ...target.components, storage } };
}

/** The `WorkerLoad` of `workers`. */
function workerLoad(
  workers: readonly { count: number; memoryMb: number }[],
  jobs: readonly string[],
): WorkerLoad {
  const copies = workers.flatMap((worker) =>
    Array.from({ length: worker.count }, () => worker.memoryMb),
  );
  const [first = 0] = copies;
  return {
    tasks: copies.length,
    memoryMb: copies.every((mb) => mb === first) ? first : copies.join(","),
    jobs,
  };
}

/**
 * `target` with the runs of the scheduled jobs (110) and a worker task for each copy of the plan's
 * enabled workers in its price, on ECS, where each worker runs as its own service (#87), each at
 * its own memory, which the plugin's price and
 * its check that ECS on EC2's instances hold them read (on Fargate and ECS on EC2 alike, so a
 * `--set` from one to the other keeps them); the plugin reprices it.
 */
function withWorkerTasks(
  plugin: LoadedAwsPlugin,
  target: AwsTarget,
  load: WorkerLoad,
): { target: AwsTarget } {
  if (target.compute !== "ecs-fargate" && target.compute !== "ecs-ec2") return { target };
  const config = target.components.compute?.config ?? {};
  const setFlags = [
    ...((typeof config.workerTasks === "number" ? config.workerTasks : 0) === load.tasks
      ? []
      : [`compute.workerTasks=${load.tasks}`]),
    ...(load.tasks > 0 && config.workerMemoryMb !== load.memoryMb
      ? [`compute.workerMemoryMb=${load.memoryMb}`]
      : []),
    ...load.jobs.filter((flag) => {
      const [setting = "", value] = flag.replace("compute.", "").split("=");
      return String(config[setting]) !== value;
    }),
  ];
  if (setFlags.length === 0) return { target };
  const repriced = plugin.applyOverrides({ target, setFlags });
  return { target: AwsTargetSchema.parse(repriced.target) };
}

export interface RunAwsDesignOptions extends AwsPluginOptions {
  /** Prices and plans without writing `opscrew/plan.yaml`. */
  readonly preview?: true;
  /** Option id (`aws-lean` / `lean`, `aws-balanced` / `balanced`, `aws-production-ha` / `production-ha`). */
  readonly optionId?: string;
  /** Interactive option picker when `optionId` is not set. */
  readonly choose?: (options: readonly DesignOption[]) => Promise<string>;
  /** Repeatable `--set <component>.<field>=<value>` overrides applied to the chosen preset. */
  readonly setFlags?: readonly string[];
  /** Explicit project facts override (default: `opscrew/architecture.json`). */
  readonly facts?: ProjectFacts;
  /** Explicit requirements override (default: `opscrew/requirements.yaml`). */
  readonly requirements?: Requirements;
  /** Explicit declared app fragment override (default: `opscrew/declared.yaml`). */
  readonly declared?: DeclaredApp;
  /** Default git branch for generated CI/CD workflow. */
  readonly branch?: string;
  /** A new environment's settings (`opscrew env add`); a later design keeps the plan's own. */
  readonly environment?: NewEnvironment;
  /** App name override (defaults to sanitized project directory/facts name). */
  readonly appName?: string;
}

export interface AwsDesignResult {
  readonly options: DesignOption[];
  readonly chosen: DesignOption;
  readonly target: AwsTarget;
  readonly plan: DeployPlan;
  readonly priceSource: "live" | "static";
  readonly warnings: string[];
  readonly lines: string[];
  readonly costLines: readonly ManagedCloudCostLine[];
  readonly appliedOverrides: readonly {
    readonly component: string;
    readonly field: string;
    readonly value: string;
  }[];
}

function defaultPresetFor(requirements: Requirements): AwsPreset {
  if (requirements.uptime === "high" || requirements.expectedMonthlyUsers === ">100k") {
    return "production-ha";
  }
  if (
    requirements.uptime === "best-effort" ||
    requirements.expectedMonthlyUsers === "<1k" ||
    requirements.budgetMonthly.amount <= 45
  ) {
    return "lean";
  }
  return "balanced";
}

function normalizePresetChoice(optionId: string): AwsPreset | undefined {
  const cleaned = optionId.trim().toLowerCase().replace(/^aws-/, "");
  if (cleaned === "lean" || cleaned === "balanced" || cleaned === "production-ha") {
    return cleaned;
  }
  return undefined;
}

function sanitizeAppName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 41);
  return cleaned.length > 0 && /^[a-z0-9]/.test(cleaned) ? cleaned : "app";
}

function buildAwsCostEstimate(target: AwsTarget, asOf: string): CostEstimate {
  const breakdown = Object.entries(target.components).map(([name, comp]) => ({
    item: `${name}: ${comp.service}`,
    provider: "aws",
    monthly: { amount: Math.round(comp.monthlyCostUsd * 100) / 100, currency: "USD" as const },
    billing: "monthly" as const,
  }));
  const monthlyAmount =
    Math.round(breakdown.reduce((sum, line) => sum + line.monthly.amount, 0) * 100) / 100;
  return {
    monthly: { amount: monthlyAmount, currency: "USD" },
    breakdown,
    pricesIncludeVat: false,
    source: "static",
    asOf,
  };
}

/**
 * Designs an AWS managed-services deployment plan across `lean`, `balanced`, and `production-ha`
 * presets, applies any `--set` overrides, validates against `AwsTargetSchema` & `DeployPlanSchema`,
 * and persists `opscrew/plan.yaml`.
 */
export async function runAwsDesign(
  deps: PhaseDeps,
  options: RunAwsDesignOptions = {},
): Promise<AwsDesignResult> {
  const architecture =
    options.facts === undefined
      ? await readArtifact("architecture", deps.paths.files.architecture)
      : undefined;
  const rawFacts = options.facts ?? (architecture as NonNullable<typeof architecture>).facts;
  const rawDeclared =
    options.declared !== undefined ? options.declared : await readDeclared(deps.paths.files);
  const declaredPath = toPosixRelative(deps.paths.root, deps.paths.files.declared);
  // A re-design keeps the user's app.env (see `keptAppEnv`).
  const previous = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
  // An AWS plan's `security` block is the user's, kept on a re-design (T8315): CloudFront's
  // probe rule and its price follow `wafCustomRules` and `wordpressXmlrpc`, an ec2-compose host's
  // SSH rule `sshAllowedCidrs`. Only `httpAllowedFrom` is re-derived when the earlier plan's
  // `dns.proxied` is not the one written below, as `keepPlanSettings` does for the other targets:
  // an allow-list for the proxy's addresses never outlives the proxy.
  const keptSecurity = ((): Partial<DeployPlan["security"]> | undefined => {
    if (previous?.target.provider !== "aws") return undefined;
    if (previous.dns.proxied === AWS_DNS_PROXIED) return previous.security;
    const { httpAllowedFrom: _rederived, ...rest } = previous.security;
    return rest;
  })();
  const probeRuleOff = keptSecurity?.wafCustomRules === false ? { wafCustomRules: false } : {};
  if (noWebCheckOf({ declared: rawDeclared, previous, facts: rawFacts }) !== undefined) {
    throw refuseNoWebTarget(
      "AWS",
      rawDeclared?.app?.healthCheck === undefined ? undefined : declaredPath,
    );
  }
  const declaredFor = (runs: { workers?: boolean; cron?: boolean; routes?: true }) =>
    declaredForTarget(rawDeclared, "managed-cloud", "AWS", declaredPath, runs);
  const facts = withDeclaredFacts(rawFacts, declaredFor({ workers: true }).declared);
  const requirements = options.requirements ?? (await readEnvironmentRequirements(deps.paths));
  const plugin = await loadAwsPlugin(deps, options);
  const nowIso = deps.clock.now().toISOString();
  // The app's workers (#87) and scheduled jobs (110): those the analysis found with a command, the
  // previous plan's edits, the user's own and the declared ones (`applyDeclared` puts those in the
  // plan); on ECS a worker task priced for each copy of those that run, at its own memory.
  const processes = designCloudProcesses({
    facts,
    requirements,
    declared: rawDeclared,
    previous,
    app: deps.paths.app,
    cloud: "aws",
    php: setsPhp({ ...rawDeclared?.app?.build, ...phpSetFlags(options.setFlags).settings }),
  });
  const running = processes.all.workers.filter((worker) => worker.enabled);
  // A worker or a command needs a container; a job that calls a route also runs beside Lambda.
  const needsContainer =
    running.length > 0 ||
    processes.runs.cron.some(({ enabled, route }) => enabled && route === undefined);
  // The app checks the secret of such a call, so it reads a variable, which Lambda can't give it.
  const callsRoute = processes.all.cron.some((job) => job.enabled && job.route !== undefined);
  const appMemoryMb = previous?.app.memoryMb ?? 512;
  const onFargate = processLoad(processes, appMemoryMb, ECS_FARGATE);
  const load = workerLoad(running, onFargate.flags);

  const files = await chooseCloudBucket(deps, {
    cloud: "AWS",
    provider: "aws",
    resource: { type: "aws_s3_bucket", name: "uploads", attribute: "bucket" },
    facts,
    requirements,
    previous,
  });

  // B5 / Round-2 B2: treat generic `SMTP_HOST` as an external mail provider only when the user
  // actually supplied a non-AWS, non-local, non-example host value across any of the same value
  // sources `gatherManagedValues` reads (terminal env, app_values.json, OPSCREW_APP_ENV_FILE, and
  // `.env` / `.env.<env>`).
  const isExternalSmtpHost = (raw: string | undefined): boolean => {
    const value = (raw ?? "").trim();
    if (value === "" || value.startsWith("$") || isExampleValue(value)) return false;
    const lower = value.toLowerCase();
    if (lower.startsWith("encrypted:")) return false;
    if (lower.endsWith(".amazonaws.com")) return false;
    return !["localhost", "127.0.0.1", "mailhog", "mailpit"].includes(lower);
  };
  const readDotenvSmtpHost = async (file: string): Promise<string | undefined> => {
    const full = isAbsolute(file) ? file : join(deps.paths.root, file);
    const text = await readTextIfExists(full);
    return text === undefined ? undefined : parseDotenv(text).get("SMTP_HOST");
  };
  const envFile = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const envCandidates = [
    deps.env.SMTP_HOST,
    (await readAppValues(deps))?.app.SMTP_HOST,
    ...(envFile ? [await readDotenvSmtpHost(envFile)] : []),
    await readDotenvSmtpHost(
      deps.paths.environment === "prod" ? ".env" : `.env.${deps.paths.environment}`,
    ),
  ];
  const effectiveSmtpHost = envCandidates.find((value) => (value ?? "").trim() !== "");
  const externalEmailConfigured = isExternalSmtpHost(effectiveSmtpHost);

  const recommendedPreset = defaultPresetFor(requirements);
  const explicitDatabaseService = (options.setFlags ?? [])
    .map((flag) => /^database\.service=(.+)$/.exec(flag.trim())?.[1]?.trim())
    .find((val): val is string => val !== undefined && val !== "");
  const designedByPreset = new Map<
    AwsPreset,
    {
      target: AwsTarget;
      costLines: readonly ManagedCloudCostLine[];
      costTrapWarnings: readonly string[];
      notes: readonly string[];
    }
  >();
  const presetErrors = new Map<AwsPreset, unknown>();

  for (const preset of PRESETS) {
    // The plan's workers and jobs, the user's own too, steer the compute to one that runs them (lean
    // away from Lambda and Lightsail, which run only jobs on a route); only detected ones (facts.workers) add a queue cache.
    let raw: ReturnType<LoadedAwsPlugin["designTarget"]>;
    try {
      raw = plugin.designTarget({
        facts: callsRoute
          ? {
              ...facts,
              envVars: [
                ...facts.envVars,
                { name: "CRON_SECRET", files: [], clientExposed: false, secretLikely: true },
              ],
            }
          : facts,
        requirements,
        preset,
        runsWorkers: needsContainer,
        ...probeRuleOff,
        ...(files.make === undefined ? {} : { appBucket: files.make }),
        ...(externalEmailConfigured ? { externalEmailConfigured: true } : {}),
        ...(explicitDatabaseService === undefined
          ? {}
          : { databaseService: explicitDatabaseService }),
      });
    } catch (error) {
      presetErrors.set(preset, error);
      continue;
    }
    const designed = withKeptBucket(AwsTargetSchema.parse(raw.target), files.keep);
    // Each option's price is that of a server which holds them.
    const sized = AwsTargetSchema.parse(
      withServerFor(plugin, { target: designed, processes, previous }).target,
    );
    const { target } = withWorkerTasks(plugin, sized, load);
    designedByPreset.set(preset, {
      target,
      costLines:
        target.components.compute?.monthlyCostUsd === designed.components.compute?.monthlyCostUsd
          ? raw.costLines
          : Object.entries(target.components).map(([component, c]) => ({
              component,
              label: c.service,
              monthlyUsd: c.monthlyCostUsd,
            })),
      costTrapWarnings: raw.costTrapWarnings,
      notes: raw.notes,
    });
  }

  if (designedByPreset.size === 0) {
    const firstErr = presetErrors.get(recommendedPreset) ?? presetErrors.values().next().value;
    if (firstErr !== undefined) throw firstErr;
  }

  const availablePresets = PRESETS.filter((p) => designedByPreset.has(p));
  const effectiveRecommended: AwsPreset = designedByPreset.has(recommendedPreset)
    ? recommendedPreset
    : (availablePresets[0] ?? recommendedPreset);

  const designOptions: DesignOption[] = availablePresets.map((preset) => {
    const entry = designedByPreset.get(preset);
    if (entry === undefined) {
      throw new OpsCrewError("INTERNAL", `Missing designed preset "${preset}".`);
    }
    const cost = buildAwsCostEstimate(entry.target, nowIso);
    const summaryParts = [
      `AWS ${preset} (${entry.target.compute}, ${entry.target.region})`,
      ...Object.entries(entry.target.components).map(([name, c]) => `${name}: ${c.service}`),
    ];
    return {
      id: `aws-${preset}`,
      title: `AWS ${preset} — ${entry.target.compute}`,
      summary: summaryParts.join("; "),
      target: {
        provider: "aws",
        location: entry.target.region,
        serverType: entry.target.compute,
        vcpus: preset === "production-ha" ? 2 : 1,
        memoryGb: preset === "production-ha" ? 4 : preset === "balanced" ? 2 : 1,
        diskGb: 20,
        cpuType: "shared",
        architecture: "arm",
      },
      services: [],
      externalServices: [],
      backups: requirements.dataCriticality !== "none",
      cost,
      fitsBudget: cost.monthly.amount <= requirements.budgetMonthly.amount,
      recommended: preset === effectiveRecommended,
      tradeoffs: [...entry.notes, ...entry.costTrapWarnings],
    };
  });

  let chosenPreset: AwsPreset = effectiveRecommended;
  if (options.optionId !== undefined) {
    const parsed = normalizePresetChoice(options.optionId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown AWS design option "${options.optionId}".`, {
        hint: `Choose one of: ${designOptions.map((o) => o.id).join(", ")}.`,
      });
    }
    if (!designedByPreset.has(parsed) && presetErrors.has(parsed)) {
      throw presetErrors.get(parsed);
    }
    chosenPreset = parsed;
  } else if (options.choose !== undefined) {
    const pickedId = await options.choose(designOptions);
    const parsed = normalizePresetChoice(pickedId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown AWS design option "${pickedId}".`);
    }
    chosenPreset = parsed;
  }

  const baseDesign = designedByPreset.get(chosenPreset);
  if (baseDesign === undefined) {
    throw new OpsCrewError("INTERNAL", `Missing designed preset "${chosenPreset}".`);
  }
  let finalTarget = withKeptGuardrails(baseDesign.target, previous);
  const warnings: string[] = [...baseDesign.costTrapWarnings, ...files.warnings];
  const lines: string[] = [...baseDesign.notes];
  let appliedOverrides: readonly { component: string; field: string; value: string }[] = [];

  // `--set build.php*` sets the app's PHP runtime (083); the rest are the cloud's own.
  const { settings: phpSet, rest: cloudFlags } = phpSetFlags(options.setFlags);
  const {
    overridden,
    choices,
    deployed,
    lines: kept,
  } = await applyCloudChoices(deps, {
    previous,
    target: finalTarget,
    setFlags: cloudFlags,
    presetGiven: options.optionId !== undefined || options.choose !== undefined,
    applyOverrides: (input) => plugin.applyOverrides({ ...input, ...probeRuleOff }),
  });
  lines.push(...kept);
  for (const line of kept) deps.reporter.info(line);
  if (overridden !== undefined) {
    finalTarget = AwsTargetSchema.parse(overridden.target);
    appliedOverrides = overridden.applied;
    warnings.push(...overridden.warnings);
    const sign = overridden.deltaMonthlyUsd >= 0 ? "+" : "";
    lines.push(
      `Applied ${overridden.applied.length} override(s): monthly estimate $${overridden.beforeMonthlyUsd.toFixed(2)} -> $${overridden.afterMonthlyUsd.toFixed(2)} (${sign}$${overridden.deltaMonthlyUsd.toFixed(2)}/mo).`,
    );
    // A --set may have moved the app to ECS, or set compute.workerTasks: the plan's workers decide.
    finalTarget = withWorkerTasks(plugin, finalTarget, load).target;
  }
  finalTarget = { ...finalTarget, ...choices };
  const server = withServerFor(plugin, {
    target: finalTarget,
    processes,
    previous,
    choices: choices.choices,
    deployed,
  });
  finalTarget = AwsTargetSchema.parse(server.target);
  if (finalTarget.compute === "ecs-fargate" || finalTarget.compute === "ecs-ec2") {
    const { refused, lines: about } =
      finalTarget.compute === "ecs-fargate"
        ? onFargate
        : processLoad(processes, appMemoryMb, ECS_EC2);
    if (refused !== undefined) throw refused;
    lines.push(...about);
  }
  lines.push(...server.lines);
  warnings.push(...server.warnings);
  const ec2Db = isAwsEc2EbsDatabaseService(finalTarget.components.database?.service ?? "");
  const auroraDb = isAwsAuroraDatabaseService(finalTarget.components.database?.service ?? "");
  const tls = withDatabaseTls(finalTarget, {
    services: managedAppServices(plugin, finalTarget),
    facts,
    deployed,
    sha2: true,
    set: ec2Db
      ? "The EC2 + EBS database container starts with TLS enabled on its private VPC port. Leave database.requireTls out of opscrew design unless you explicitly need non-TLS connections inside the private VPC."
      : auroraDb
        ? "Aurora Serverless v2 enforces TLS through its cluster parameter group (rds.force_ssl=1 for PostgreSQL, require_secure_transport=ON for MySQL). Keep TLS enforced on the cluster."
        : "RDS reads it from a parameter group, which a running database takes only at a restart. For connections without TLS, attach a parameter group with rds.force_ssl (PostgreSQL) or require_secure_transport (MySQL) set to 0 to the database in the AWS console, and restart it when it suits you. Leave database.requireTls out of opscrew design.",
  });
  finalTarget = tls.target;
  warnings.push(...tls.warnings);
  if (deployed !== undefined && previous !== undefined) {
    warnings.push(...(await designLossTexts(deps, previous, finalTarget)));
    const oldMysql = await oldMysqlText(deps, previous, finalTarget);
    if (oldMysql !== undefined) warnings.push(oldMysql);
  }
  const names = running.map((worker) => worker.name);
  const runs = computeRuns(finalTarget.compute);
  if (names.length > 0 && !runs.workers) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app's workers (${names.join(", ")}) would never run: OpsCrew runs only the web process on ${finalTarget.compute}.`,
      {
        hint: "Pick a compute that runs them (--set compute.service=ecs-fargate), or turn them off with enabled: false in processes.workers of opscrew/plan.yaml (of opscrew/declared.yaml for one that is there), then run opscrew design again.",
      },
    );
  }
  const { declared, notUsed } = declaredFor(runs);
  warnings.push(...processWarnings(finalTarget.compute, facts, processes));
  const called = runs.routes
    ? processes.all.cron.filter((job) => job.enabled && runsJob(finalTarget.compute, job))
    : [];
  if (called.length > 0) {
    lines.push(
      `A small function beside the app calls ${listText(called.map(({ name, route }) => `${route} (${name})`))} at the times of ${called.length === 1 ? "that job" : "those jobs"}. ${finalTarget.compute === "lambda-web" ? "Lambda gives the app 30 seconds for each answer, as for every request" : "It waits at most 15 minutes for an answer"}: a job that takes longer has to answer first and do its work in smaller parts, or run on a server (\`opscrew design --set compute=ec2-compose\`).${finalTarget.compute === "lambda-web" ? " Each call sends CRON_SECRET. Lambda gives the app no secret in its environment, so the app reads that one from AWS's store, as its others." : ""}`,
    );
  }
  // A library in the app's code starts these. Where the app runs all the time, so do they.
  if (
    finalTarget.compute.startsWith("lambda") &&
    facts.services.some(({ kind }) => kind === "cron")
  ) {
    warnings.push(
      "The app's code starts scheduled jobs itself. On Lambda they don't run on time, because Lambda runs the app only while it answers a request. Choose a compute that runs it all the time (--set compute.service=ec2-compose), or start the jobs yourself, for example with Amazon EventBridge Scheduler.",
    );
  }
  const php = managedPhpNotes({
    cloud: "aws",
    compute: finalTarget.compute,
    build: { ...rawDeclared?.app?.build, ...phpSet },
    set: phpSet,
    facts,
    file: declaredPath,
  });
  lines.push(...php.lines);
  warnings.push(...php.warnings);
  // A WordPress site behind CloudFront's probe rule (T8313).
  const probes = wordpressProbeNote(
    facts,
    finalTarget.components.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE &&
      keptSecurity?.wafCustomRules !== false,
    keptSecurity?.wordpressXmlrpc === true,
  );
  if (probes !== undefined) lines.push(probes);
  const xmlrpcIgnored = wordpressXmlrpcIgnored(keptSecurity ?? {}, facts);
  if (xmlrpcIgnored !== undefined) warnings.push(xmlrpcIgnored);
  // The PHP runtime's build, as the server path designs it, so adapt writes the same image (T8311).
  const phpBuild =
    php.timeout === undefined
      ? undefined
      : await managedPhpBuild({
          root: deps.paths.root,
          facts,
          declared: rawDeclared?.app?.build,
          file: declaredPath,
          set: phpSet,
          timeout: php.timeout,
          command: `opscrew design${await appFlag(deps.paths.root, deps.paths.app)}`,
        });
  lines.push(...(phpBuild?.lines ?? []));
  warnings.push(...(phpBuild?.warnings ?? []));
  warnings.push(...processes.warnings);

  const envName = deps.paths.environment;
  const planned = planApp(deps.paths, sanitizeAppName(options.appName ?? facts.name), previous);

  for (const [componentName, component] of Object.entries(finalTarget.components)) {
    lines.push(
      `${componentName}: ${component.service} ($${component.monthlyCostUsd.toFixed(2)}/mo) — ${component.why}`,
    );
  }
  const finalAutoscale = plugin.describeAutoscale?.({
    target: finalTarget,
    serviceName: `opscrew-${planned.name}-${envName}`,
  });
  if (finalAutoscale !== undefined) {
    lines.push(finalAutoscale.summary);
  }
  if (finalTarget.exceptions.length > 0) {
    warnings.push(
      `Guardrail exceptions recorded: ${finalTarget.exceptions.map((e) => `${e.guardrail} (${e.reason})`).join(", ")}.`,
    );
  }

  for (const warning of warnings) {
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  const finalCost = buildAwsCostEstimate(finalTarget, nowIso);
  const domain = requirements.domain?.trim();
  const dnsProvider =
    domain !== undefined &&
    domain.length > 0 &&
    (finalTarget.pins.keepCloudflareDns || requirements.dnsProvider === "cloudflare")
      ? ("cloudflare" as const)
      : ("none" as const);

  const deployTagsMode = requirements.deployTags ?? "off";
  const cloudPlan: DeployPlan = DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    app: {
      ...planned,
      port: appPortFor(facts),
      env: [],
      ...(phpBuild === undefined ? {} : { build: phpBuild.build }),
    },
    ...planEnvironment(envName, options.environment ?? previous?.environment),
    target: finalTarget,
    designOption: `aws-${chosenPreset}`,
    processes: processesOn(finalTarget.compute, processes),
    services: [],
    externalServices: [],
    cost: finalCost,
    codeChanges: [],
    infra: {
      engine: "tofu",
      dir: infraDirFor(deps.paths.app, envName),
    },
    dns: {
      provider: dnsProvider,
      ...(domain !== undefined && domain.length > 0 ? { domain } : {}),
      proxied: AWS_DNS_PROXIED,
    },
    cicd: {
      provider: "github-actions",
      workflowPath: workflowPathFor(deps.paths.app, envName),
      registry: "ghcr",
      branch: options.branch ?? previous?.cicd.branch ?? "main",
      deployTags: {
        enabled: deployTagsMode !== "off",
        release: deployTagsMode === "tag-and-release",
      },
    },
    supplyChain: {
      sign: requirements.signImages ?? false,
    },
    ...(keptSecurity === undefined ? {} : { security: keptSecurity }),
  });

  // The app's own part, by the same rules as on a server (issue #540).
  const app = await withManagedApp(deps, {
    plan: cloudPlan,
    facts,
    declared,
    previous,
    analyzedAt: architecture?.generatedAt,
    services: managedAppServices(plugin, finalTarget),
  });
  const basePlan = app.plan;
  for (const line of app.lines.map((text) => deps.redactor.redact(text))) {
    lines.push(line);
    deps.reporter.info(line);
  }
  for (const warning of app.warnings) {
    warnings.push(warning);
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  const applied = applyDeclared(basePlan, declared, rawFacts, previous?.app);
  const needs = withCronNeeds(applied.plan, facts, previous);
  const emailSvc = finalTarget.components.email?.service;
  const emailVars: DeployPlan["app"]["env"] =
    emailSvc === "ses-smtp"
      ? [
          { name: "SMTP_HOST", secret: false, source: "derived" },
          { name: "SMTP_PORT", secret: false, source: "derived" },
          { name: "SMTP_USER", secret: true, source: "derived" },
          { name: "SMTP_PASS", secret: true, source: "derived" },
          { name: "MAIL_FROM", secret: false, source: "derived" },
        ]
      : emailSvc === "ses-api"
        ? [
            { name: "SES_REGION", secret: false, source: "derived" },
            { name: "MAIL_FROM", secret: false, source: "derived" },
          ]
        : [];
  const plan: DeployPlan =
    emailVars.length > 0 && isAwsSesEmailService(emailSvc ?? "")
      ? {
          ...needs.plan,
          app: {
            ...needs.plan.app,
            env: [
              ...needs.plan.app.env.filter((v) => !emailVars.some((ev) => ev.name === v.name)),
              ...emailVars,
            ],
          },
        }
      : needs.plan;
  refuseRootProbes(
    plan,
    facts.frameworks.some((framework) => framework.name === "wordpress"),
  );
  for (const warning of needs.warnings) {
    warnings.push(warning);
    deps.reporter.warn(warning);
  }
  // PHP fields edited in plan.yaml, which a managed design doesn't read (T8311 review L1).
  const planNotUsed =
    previous?.target.provider === "aws"
      ? planPhpFieldsNotUsed("AWS", previous.app.build, plan.app.build)
      : [];
  // As on a server: one that was taken out of the declared file still runs.
  const keptWorkers = keptWorkersLines(processes);
  for (const line of [...applied.lines, ...keptWorkers, ...notUsed, ...planNotUsed]) {
    const redacted = deps.redactor.redact(line);
    lines.push(redacted);
    deps.reporter.info(redacted);
  }

  if (options.preview !== true) {
    const { app, environment } = deps.paths;
    await requireUniqueStoredNames(
      deps.paths,
      { ...(app === undefined ? {} : { app }), environment, plan },
      await uniqueNamesHint(deps.paths),
    );
    await writePlan(deps, deps.paths.files.plan, plan);
  }

  const chosenOption = designOptions.find((o) => o.id === `aws-${chosenPreset}`);
  if (chosenOption === undefined) {
    throw new OpsCrewError("INTERNAL", `Missing option entry for preset "${chosenPreset}".`);
  }
  const updatedChosen: DesignOption = {
    ...chosenOption,
    cost: finalCost,
    fitsBudget: finalCost.monthly.amount <= requirements.budgetMonthly.amount,
  };
  if (options.preview !== true) {
    deps.reporter.success(
      `Designed AWS ${finalTarget.preset} plan (${finalTarget.compute}, ${finalTarget.region}, ~$${finalCost.monthly.amount.toFixed(2)}/mo USD).`,
    );
  }

  return {
    options: designOptions.map((o) => (o.id === updatedChosen.id ? updatedChosen : o)),
    chosen: updatedChosen,
    target: finalTarget,
    plan,
    priceSource: "static",
    warnings,
    lines,
    costLines: baseDesign.costLines,
    appliedOverrides,
  };
}
