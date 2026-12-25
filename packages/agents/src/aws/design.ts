/**
 * AWS design phase orchestration (Feature 034, T3408).
 *
 * Delegates preset sizing, pricing, and `--set` overrides to the dynamically loaded
 * `@opscrew/provider-aws` plugin while validating every returned target and final plan with core's
 * own zod schemas (`AwsTargetSchema`, `DeployPlanSchema`).
 */
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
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
  type ProjectFacts,
  type Requirements,
  readArtifact,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import {
  applyDeclared,
  declaredForTarget,
  readDeclared,
  withDeclaredComponents,
  withDeclaredFacts,
} from "../declared";
import { applyCloudChoices, withKeptGuardrails } from "../design/cloud-choices";
import { chooseCloudBucket } from "../design/cloud-storage";
import { designWorkers } from "../design/components";
import { withDatabaseTls } from "../design/database-tls";
import { idleProcesses } from "../design/idle-processes";
import { withManagedApp } from "../design/managed-app";
import { managedPhpBuild, managedPhpNotes, planPhpFieldsNotUsed } from "../design/managed-php";
import { phpSetFlags, wordpressProbeNote, wordpressXmlrpcIgnored } from "../design/php-runtime";
import { appPortFor, noWebCheckOf, refuseNoWebTarget } from "../design/plan";
import { readEnvironmentRequirements } from "../environments/requirements";
import { writePlan } from "../shared";
import { designLossTexts, oldMysqlText } from "../shared/cloud-data";
import { type NewEnvironment, planApp, planEnvironment } from "../shared/managed-environment";
import { managedAppServices } from "../shared/managed-services";
import { type AwsPluginOptions, type LoadedAwsPlugin, loadAwsPlugin } from "./loader";

const PRESETS: readonly AwsPreset[] = ["lean", "balanced", "production-ha"];

/** The AWS computes on which OpsCrew runs only the app's web process, never a worker (#87). */
const WEB_ONLY_COMPUTES: readonly string[] = ["lambda-web", "lambda-event", "lightsail-containers"];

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
function workerLoad(workers: readonly { count: number; memoryMb: number }[]): WorkerLoad {
  const copies = workers.flatMap((worker) =>
    Array.from({ length: worker.count }, () => worker.memoryMb),
  );
  const [first = 0] = copies;
  return {
    tasks: copies.length,
    memoryMb: copies.every((mb) => mb === first) ? first : copies.join(","),
  };
}

/**
 * `target` with a worker task priced for each copy of the plan's enabled workers, on ECS, where
 * each worker runs as its own service (#87), each at its own memory, which the plugin's price and
 * its check that ECS on EC2's instances hold them read (on Fargate and ECS on EC2 alike, so a
 * `--set` from one to the other keeps them); the plugin reprices it.
 */
function withWorkerTasks(
  plugin: LoadedAwsPlugin,
  target: AwsTarget,
  load: WorkerLoad,
): { target: AwsTarget; afterMonthlyUsd?: number } {
  if (target.compute !== "ecs-fargate" && target.compute !== "ecs-ec2") return { target };
  const config = target.components.compute?.config ?? {};
  const setFlags = [
    ...((typeof config.workerTasks === "number" ? config.workerTasks : 0) === load.tasks
      ? []
      : [`compute.workerTasks=${load.tasks}`]),
    ...(load.tasks > 0 && config.workerMemoryMb !== load.memoryMb
      ? [`compute.workerMemoryMb=${load.memoryMb}`]
      : []),
  ];
  if (setFlags.length === 0) return { target };
  const repriced = plugin.applyOverrides({ target, setFlags });
  return {
    target: AwsTargetSchema.parse(repriced.target),
    afterMonthlyUsd: repriced.afterMonthlyUsd,
  };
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
  const { declared, notUsed } = declaredForTarget(
    rawDeclared,
    "managed-cloud",
    "AWS",
    declaredPath,
    { workers: true },
  );
  const facts = withDeclaredFacts(rawFacts, declared);
  const requirements = options.requirements ?? (await readEnvironmentRequirements(deps.paths));
  const plugin = await loadAwsPlugin(deps, options);
  const nowIso = deps.clock.now().toISOString();
  // The app's workers (#87): those the analysis found with a command, the previous plan's edits,
  // the user's own and the declared ones (`applyDeclared` puts those in the plan); a worker task
  // priced for each copy of those that run, at its own memory.
  const designed = designWorkers({ facts, requirements, previous });
  const { processes } = withDeclaredComponents(
    { app: { memoryMb: 0 }, processes: { workers: designed.workers, cron: [] }, services: [] },
    declared,
    rawFacts,
    deps.paths.app,
  );
  const running = processes.workers.filter((worker) => worker.enabled);
  const load = workerLoad(running);

  const files = await chooseCloudBucket(deps, {
    cloud: "AWS",
    provider: "aws",
    resource: { type: "aws_s3_bucket", name: "uploads", attribute: "bucket" },
    facts,
    requirements,
    previous,
  });

  const recommendedPreset = defaultPresetFor(requirements);
  const designedByPreset = new Map<
    AwsPreset,
    {
      target: AwsTarget;
      estimatedMonthlyUsd: number;
      costLines: readonly ManagedCloudCostLine[];
      costTrapWarnings: readonly string[];
      notes: readonly string[];
    }
  >();

  for (const preset of PRESETS) {
    // The plan's workers, the user's own too, steer the compute to one that runs them (lean away
    // from Lambda and Lightsail); only detected ones (facts.workers) add a queue cache.
    const raw = plugin.designTarget({
      facts,
      requirements,
      preset,
      runsWorkers: running.length > 0,
      ...probeRuleOff,
      ...(files.make === undefined ? {} : { appBucket: files.make }),
    });
    const { target, afterMonthlyUsd } = withWorkerTasks(
      plugin,
      withKeptBucket(AwsTargetSchema.parse(raw.target), files.keep),
      load,
    );
    designedByPreset.set(preset, {
      target,
      estimatedMonthlyUsd: afterMonthlyUsd ?? raw.estimatedMonthlyUsd,
      costLines:
        afterMonthlyUsd === undefined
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

  const designOptions: DesignOption[] = PRESETS.map((preset) => {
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
      recommended: preset === recommendedPreset,
      tradeoffs: [...entry.notes, ...entry.costTrapWarnings],
    };
  });

  let chosenPreset: AwsPreset = recommendedPreset;
  if (options.optionId !== undefined) {
    const parsed = normalizePresetChoice(options.optionId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown AWS design option "${options.optionId}".`, {
        hint: `Choose one of: ${designOptions.map((o) => o.id).join(", ")}.`,
      });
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
  const tls = withDatabaseTls(finalTarget, {
    services: managedAppServices(plugin, finalTarget),
    facts,
    deployed,
    sha2: true,
    set: "RDS reads it from a parameter group, which a running database takes only at a restart. For connections without TLS, attach a parameter group with rds.force_ssl (PostgreSQL) or require_secure_transport (MySQL) set to 0 to the database in the AWS console, and restart it when it suits you. Leave database.requireTls out of opscrew design.",
  });
  finalTarget = tls.target;
  warnings.push(...tls.warnings);
  if (deployed !== undefined && previous !== undefined) {
    warnings.push(...(await designLossTexts(deps, previous, finalTarget)));
    const oldMysql = await oldMysqlText(deps, previous, finalTarget);
    if (oldMysql !== undefined) warnings.push(oldMysql);
  }
  const names = running.map((worker) => worker.name);
  if (names.length > 0 && WEB_ONLY_COMPUTES.includes(finalTarget.compute)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app's workers (${names.join(", ")}) would never run: OpsCrew runs only the web process on ${finalTarget.compute}.`,
      {
        hint: "Pick a compute that runs them (--set compute.service=ecs-fargate), or turn them off with enabled: false in processes.workers of opscrew/plan.yaml (of opscrew/declared.yaml for one that is there), then run opscrew design again.",
      },
    );
  }
  const idle = idleProcesses("aws", rawFacts, rawDeclared);
  if (idle !== undefined) warnings.push(idle);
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
  warnings.push(...designed.warnings);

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
    processes: { workers: designed.workers, cron: [] },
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
  const plan = applied.plan;
  // PHP fields edited in plan.yaml, which a managed design doesn't read (T8311 review L1).
  const planNotUsed =
    previous?.target.provider === "aws"
      ? planPhpFieldsNotUsed("AWS", previous.app.build, plan.app.build)
      : [];
  // As on a server: one that was taken out of the declared file still runs.
  const ownWorkers = designed.workers.filter(
    ({ name, source, enabled }) =>
      enabled &&
      source === "user" &&
      !declared?.processes?.workers?.some((worker) => worker.name === name),
  );
  const keptWorkers =
    ownWorkers.length === 0
      ? []
      : [
          `Kept from opscrew/plan.yaml, as only that file names ${ownWorkers.length === 1 ? "it" : "them"}: the ${ownWorkers.length === 1 ? "worker" : "workers"} ${listText(ownWorkers.map(({ name }) => name))}. To stop one, take it out of processes.workers there and run opscrew design again.`,
        ];
  for (const line of [...applied.lines, ...keptWorkers, ...notUsed, ...planNotUsed]) {
    const redacted = deps.redactor.redact(line);
    lines.push(redacted);
    deps.reporter.info(redacted);
  }

  if (options.preview !== true) await writePlan(deps, deps.paths.files.plan, plan);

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
