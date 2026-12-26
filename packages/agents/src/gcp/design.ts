/**
 * GCP design phase orchestration (Feature 039, T3906).
 */
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { OpsCrewError, toPosixRelative } from "@opscrew/core";
import {
  type CostEstimate,
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  type GcpPreset,
  type GcpTarget,
  GcpTargetSchema,
  infraDirFor,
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
import { CLOUD_RUN, cheaperOf, processLoad, withProcessPrice } from "../design/cloud-process-load";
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
import { computeRuns } from "../design/idle-processes";
import { withManagedApp } from "../design/managed-app";
import {
  managedPhpBuild,
  managedPhpNotes,
  planPhpFieldsNotUsed,
  setsPhp,
} from "../design/managed-php";
import { phpSetFlags } from "../design/php-runtime";
import { appPortFor, noWebCheckOf, refuseNoWebTarget } from "../design/plan";
import { readEnvironmentRequirements } from "../environments/requirements";
import { writePlan } from "../shared";
import { designLossTexts, oldMysqlText } from "../shared/cloud-data";
import { type NewEnvironment, planApp, planEnvironment } from "../shared/managed-environment";
import { managedAppServices } from "../shared/managed-services";
import { type GcpPluginOptions, loadGcpPlugin } from "./loader";

const PRESETS: readonly GcpPreset[] = ["lean", "balanced", "production-ha"];

export interface RunGcpDesignOptions extends GcpPluginOptions {
  /** Prices and plans without writing `opscrew/plan.yaml`. */
  readonly preview?: true;
  readonly optionId?: string;
  readonly choose?: (options: readonly DesignOption[]) => Promise<string>;
  readonly setFlags?: readonly string[];
  readonly facts?: ProjectFacts;
  readonly requirements?: Requirements;
  readonly declared?: DeclaredApp;
  readonly branch?: string;
  /** A new environment's settings (`opscrew env add`); a later design keeps the plan's own. */
  readonly environment?: NewEnvironment;
  readonly appName?: string;
}

export interface GcpDesignResult {
  readonly options: DesignOption[];
  readonly chosen: DesignOption;
  readonly target: GcpTarget;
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

function defaultPresetFor(requirements: Requirements): GcpPreset {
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

function normalizePresetChoice(optionId: string): GcpPreset | undefined {
  const cleaned = optionId.trim().toLowerCase().replace(/^gcp-/, "");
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

function buildGcpCostEstimate(target: GcpTarget, asOf: string): CostEstimate {
  const breakdown = Object.entries(target.components).map(([name, comp]) => ({
    item: `${name}: ${comp.service}`,
    provider: "gcp",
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
 * `target` with the bucket its earlier plan has, for one the app isn't connected to: a plan without
 * it would have the next provision delete the bucket and its files.
 */
function withKeptBucket(
  target: GcpTarget,
  storage: GcpTarget["components"][string] | undefined,
): GcpTarget {
  return storage === undefined
    ? target
    : { ...target, components: { ...target.components, storage } };
}

export async function runGcpDesign(
  deps: PhaseDeps,
  options: RunGcpDesignOptions = {},
): Promise<GcpDesignResult> {
  const rawFacts =
    options.facts ?? (await readArtifact("architecture", deps.paths.files.architecture)).facts;
  const rawDeclared =
    options.declared !== undefined ? options.declared : await readDeclared(deps.paths.files);
  const declaredPath = toPosixRelative(deps.paths.root, deps.paths.files.declared);
  const previous = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
  if (noWebCheckOf({ declared: rawDeclared, previous, facts: rawFacts }) !== undefined) {
    throw refuseNoWebTarget(
      "Google Cloud",
      rawDeclared?.app?.healthCheck === undefined ? undefined : declaredPath,
    );
  }
  const declaredFor = (runs: { workers?: boolean; cron?: boolean }) =>
    declaredForTarget(rawDeclared, "managed-cloud", "Google Cloud", declaredPath, runs);
  const facts = withDeclaredFacts(rawFacts, declaredFor({ workers: true }).declared);
  const requirements = options.requirements ?? (await readEnvironmentRequirements(deps.paths));
  const plugin = await loadGcpPlugin(deps, options);
  const nowIso = deps.clock.now().toISOString();

  // The app's workers and scheduled jobs (110), by the same rules as on a server.
  const processes = designCloudProcesses({
    facts,
    requirements,
    declared: rawDeclared,
    previous,
    app: deps.paths.app,
    cloud: "gcp",
    php: setsPhp({ ...rawDeclared?.app?.build, ...phpSetFlags(options.setFlags).settings }),
  });
  const loadIn = (region: string) =>
    processLoad(processes, previous?.app.memoryMb ?? 512, CLOUD_RUN, region);
  const pricing = {
    applyOverrides: plugin.applyOverrides,
    parse: (target: unknown) => GcpTargetSchema.parse(target),
  };
  /** The lean design of an app with workers or jobs: whichever of the two costs less. */
  const cheaper = (designed: GcpTarget): GcpTarget => {
    const moved = plugin.applyOverrides({ target: designed, setFlags: ["compute=compute-engine"] });
    const server = withServerFor(plugin, {
      target: GcpTargetSchema.parse(moved.target),
      processes,
      previous,
    });
    return cheaperOf(pricing, {
      designed,
      server: GcpTargetSchema.parse(server.target),
      load: loadIn(designed.region),
    });
  };
  const recommendedPreset = defaultPresetFor(requirements);
  const designedByPreset = new Map<
    GcpPreset,
    {
      target: GcpTarget;
      estimatedMonthlyUsd: number;
      costLines: readonly ManagedCloudCostLine[];
      costTrapWarnings: readonly string[];
      notes: readonly string[];
    }
  >();

  const files = await chooseCloudBucket(deps, {
    cloud: "Google Cloud",
    provider: "gcp",
    resource: { type: "google_storage_bucket", name: "app", attribute: "name" },
    facts,
    requirements,
    previous,
  });

  for (const preset of PRESETS) {
    const raw = plugin.designTarget({
      facts,
      requirements,
      preset,
      ...(files.make === undefined ? {} : { appBucket: files.make }),
    });
    const designed = withKeptBucket(GcpTargetSchema.parse(raw.target), files.keep);
    const validatedTarget =
      processes.any && preset === "lean"
        ? cheaper(designed)
        : withProcessPrice(pricing, designed, loadIn(designed.region));
    designedByPreset.set(preset, {
      target: validatedTarget,
      estimatedMonthlyUsd: raw.estimatedMonthlyUsd,
      costLines: processes.any
        ? Object.entries(validatedTarget.components).map(([component, c]) => ({
            component,
            label: c.service,
            monthlyUsd: c.monthlyCostUsd,
          }))
        : raw.costLines,
      costTrapWarnings: raw.costTrapWarnings,
      notes: raw.notes,
    });
  }

  const designOptions: DesignOption[] = PRESETS.map((preset) => {
    const entry = designedByPreset.get(preset);
    if (entry === undefined) {
      throw new OpsCrewError("INTERNAL", `Missing designed preset "${preset}".`);
    }
    const cost = buildGcpCostEstimate(entry.target, nowIso);
    const summaryParts = [
      `GCP ${preset} (${entry.target.compute}, ${entry.target.region})`,
      ...Object.entries(entry.target.components).map(([name, c]) => `${name}: ${c.service}`),
    ];
    return {
      id: `gcp-${preset}`,
      title: `GCP ${preset} — ${entry.target.compute}`,
      summary: summaryParts.join("; "),
      target: {
        provider: "gcp",
        location: entry.target.region,
        serverType: entry.target.compute,
        vcpus: preset === "production-ha" ? 2 : 1,
        memoryGb: preset === "production-ha" ? 4 : preset === "balanced" ? 2 : 1,
        diskGb: 20,
        cpuType: "shared",
        architecture: "x86",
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

  let chosenPreset: GcpPreset = recommendedPreset;
  if (options.optionId !== undefined) {
    const parsed = normalizePresetChoice(options.optionId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown GCP design option "${options.optionId}".`, {
        hint: `Choose one of: ${designOptions.map((o) => o.id).join(", ")}.`,
      });
    }
    chosenPreset = parsed;
  } else if (options.choose !== undefined) {
    const pickedId = await options.choose(designOptions);
    const parsed = normalizePresetChoice(pickedId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown GCP design option "${pickedId}".`);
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
    applyOverrides: (input) => plugin.applyOverrides(input),
  });
  lines.push(...kept);
  for (const line of kept) deps.reporter.info(line);
  if (overridden !== undefined) {
    finalTarget = GcpTargetSchema.parse(overridden.target);
    appliedOverrides = overridden.applied;
    warnings.push(...overridden.warnings);
    const sign = overridden.deltaMonthlyUsd >= 0 ? "+" : "";
    lines.push(
      `Applied ${overridden.applied.length} override(s): monthly estimate $${overridden.beforeMonthlyUsd.toFixed(2)} -> $${overridden.afterMonthlyUsd.toFixed(2)} (${sign}$${overridden.deltaMonthlyUsd.toFixed(2)}/mo).`,
    );
  }
  finalTarget = { ...finalTarget, ...choices };
  const server = withServerFor(plugin, {
    target: finalTarget,
    processes,
    previous,
    choices: choices.choices,
    deployed,
  });
  finalTarget = GcpTargetSchema.parse(server.target);
  const load = loadIn(finalTarget.region);
  finalTarget = withProcessPrice(pricing, finalTarget, load);
  if (finalTarget.compute === "cloud-run") {
    if (load.refused !== undefined) throw load.refused;
    lines.push(...load.lines);
  }
  lines.push(...server.lines);
  warnings.push(...server.warnings);
  const oldMysql =
    deployed === undefined || previous === undefined
      ? undefined
      : await oldMysqlText(deps, previous, finalTarget);
  if (oldMysql !== undefined) warnings.push(oldMysql);
  const tls = withDatabaseTls(finalTarget, {
    services: managedAppServices(plugin, finalTarget),
    facts,
    deployed,
    // On Cloud SQL's 8.0, new users sign in with `mysql_native_password`, which every driver does.
    sha2: oldMysql === undefined,
  });
  finalTarget = tls.target;
  warnings.push(...tls.warnings);
  if (deployed !== undefined && previous !== undefined) {
    warnings.push(...(await designLossTexts(deps, previous, finalTarget)));
  }
  // Before its first provision, the app goes to the project this terminal names.
  const named = (deps.env.GOOGLE_CLOUD_PROJECT ?? deps.env.GCP_PROJECT_ID)?.trim();
  if (finalTarget.pins.projectId === undefined && named && deployed === undefined) {
    const pinned = GcpTargetSchema.safeParse({
      ...finalTarget,
      pins: { ...finalTarget.pins, projectId: named },
    });
    if (pinned.success) {
      finalTarget = pinned.data;
      lines.push(
        `The app goes to the Google Cloud project ${named}, which this terminal names. Choose another with \`--set pins.projectId=<project id>\`.`,
      );
    }
  }
  const runs = computeRuns(finalTarget.compute);
  const { declared, notUsed } = declaredFor(runs);
  warnings.push(...processWarnings(finalTarget.compute, facts, processes));
  if (runs.workers) warnings.push(...processes.warnings);
  const php = managedPhpNotes({
    cloud: "gcp",
    compute: finalTarget.compute,
    build: { ...rawDeclared?.app?.build, ...phpSet },
    set: phpSet,
    facts,
    file: declaredPath,
  });
  lines.push(...php.lines);
  warnings.push(...php.warnings);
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

  for (const [componentName, component] of Object.entries(finalTarget.components)) {
    lines.push(
      `${componentName}: ${component.service} ($${component.monthlyCostUsd.toFixed(2)}/mo) — ${component.why}`,
    );
  }
  for (const warning of warnings) {
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  const finalCost = buildGcpCostEstimate(finalTarget, nowIso);
  const envName = deps.paths.environment;
  const planned = planApp(deps.paths, sanitizeAppName(options.appName ?? facts.name), previous);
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
    designOption: `gcp-${chosenPreset}`,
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
      // The domain's records are DNS only: the cloud serves the certificate and checks them itself.
      proxied: false,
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
  });

  // The app's own part, by the same rules as on a server (issue #540).
  const app = await withManagedApp(deps, {
    plan: cloudPlan,
    facts,
    declared,
    previous,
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

  const applied = applyDeclared(basePlan, declared, rawFacts);
  const needs = withCronNeeds(applied.plan, facts, previous);
  const { plan } = needs;
  for (const warning of needs.warnings) {
    warnings.push(warning);
    deps.reporter.warn(warning);
  }
  // PHP fields edited in plan.yaml, which a managed design doesn't read (T8311 review L1).
  const planNotUsed =
    previous?.target.provider === "gcp"
      ? planPhpFieldsNotUsed("Google Cloud", previous.app.build, plan.app.build)
      : [];
  for (const line of [
    ...applied.lines,
    ...(runs.workers ? keptWorkersLines(processes) : []),
    ...notUsed,
    ...planNotUsed,
  ]) {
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

  const chosenOption = designOptions.find((o) => o.id === `gcp-${chosenPreset}`);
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
      `Designed GCP ${finalTarget.preset} plan (${finalTarget.compute}, ${finalTarget.region}, ~$${finalCost.monthly.amount.toFixed(2)}/mo USD).`,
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
