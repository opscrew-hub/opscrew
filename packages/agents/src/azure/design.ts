/**
 * Azure design phase orchestration (Feature 038, T3806).
 *
 * Delegates preset sizing, pricing, and `--set` overrides to the dynamically loaded
 * `@opscrew/provider-azure` plugin while validating every returned target and final plan with
 * core's own zod schemas (`AzureTargetSchema`, `DeployPlanSchema`).
 */
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import {
  type AzurePreset,
  type AzureTarget,
  AzureTargetSchema,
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
import { applyDeclared, declaredForTarget, readDeclared, withDeclaredFacts } from "../declared";
import { applyCloudChoices } from "../design/cloud-choices";
import { cronName, workerName } from "../design/components";
import { withDatabaseTls } from "../design/database-tls";
import { withManagedApp } from "../design/managed-app";
import { managedPhpBuild, managedPhpNotes, planPhpFieldsNotUsed } from "../design/managed-php";
import { phpSetFlags } from "../design/php-runtime";
import { appPortFor, noWebCheckOf, refuseNoWebTarget } from "../design/plan";
import { readEnvironmentRequirements } from "../environments/requirements";
import { writePlan } from "../shared";
import { type NewEnvironment, planApp, planEnvironment } from "../shared/managed-environment";
import { managedAppServices } from "../shared/managed-services";
import { type AzurePluginOptions, loadAzurePlugin } from "./loader";

const PRESETS: readonly AzurePreset[] = ["lean", "balanced", "production-ha"];

export interface RunAzureDesignOptions extends AzurePluginOptions {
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

export interface AzureDesignResult {
  readonly options: DesignOption[];
  readonly chosen: DesignOption;
  readonly target: AzureTarget;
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

function defaultPresetFor(requirements: Requirements): AzurePreset {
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

function normalizePresetChoice(optionId: string): AzurePreset | undefined {
  const cleaned = optionId
    .trim()
    .toLowerCase()
    .replace(/^azure-/, "");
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

function buildAzureCostEstimate(target: AzureTarget, asOf: string): CostEstimate {
  const breakdown = Object.entries(target.components).map(([name, comp]) => ({
    item: `${name}: ${comp.service}`,
    provider: "azure",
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

/** The PostgreSQL extensions that `opscrew/declared.yaml` names. */
function declaredExtensions(declared: DeclaredApp | undefined): string[] {
  return (declared?.services ?? []).flatMap((service) =>
    service.kind === "postgres" && service.enabled !== false
      ? (service.options?.extensions ?? [])
      : [],
  );
}

/** OpsCrew's own design `now`, as it was while plans didn't list what `--set` gave. */
function designedThen(now: AzureTarget | undefined): AzureTarget | undefined {
  if (now === undefined) return undefined;
  const { compute, database } = now.components;
  const components = { ...now.components };
  if (now.preset === "lean" && compute !== undefined) {
    const config = { minReplicas: 0, maxReplicas: 3, cpu: 0.5, memoryGb: 1 };
    components.compute = { ...compute, service: "container-apps", config };
  }
  if (database?.config.sku === "B_Standard_B2s") {
    components.database = { ...database, config: { ...database.config, sku: "B_Standard_B2ms" } };
  }
  return { ...now, compute: "container-apps", components };
}

/** What a database is made with, beside its engine: each preset has its own. */
const DATABASE_SETTINGS = ["sku", "zoneRedundant", "backupRetentionDays"] as const;

/**
 * The settings that the database of the `deployed` app has, where `target` has others that nobody
 * chose: `chosen` is what the user did, by `--set` or by another option (`presetGiven`). Its compute
 * stays by {@link applyCloudChoices}.
 */
function databaseAsDeployed(
  deployed: AzureTarget,
  target: AzureTarget,
  chosen: readonly string[],
  presetGiven: boolean,
): { stays: string[]; now: string[] } {
  const [had, has] = [deployed.components.database, target.components.database];
  if (had === undefined || had.service !== has?.service) return { stays: [], now: [] };
  if (presetGiven && deployed.preset !== target.preset) return { stays: [], now: [] };
  const known = chosen.map((flag) => flag.split("=", 1)[0]?.replace(".config.", "."));
  const names = DATABASE_SETTINGS.filter(
    (name) =>
      had.config[name] !== undefined &&
      had.config[name] !== has.config[name] &&
      !known.includes(`database.${name}`),
  );
  const flags = ({ config }: typeof had) => names.map((name) => `database.${name}=${config[name]}`);
  return { stays: flags(had), now: flags(has) };
}

/** Whether the database's backups are kept in another region too, as the infrastructure has it. */
function geoRedundant({ components }: AzureTarget): boolean {
  const { geoRedundantBackup, zoneRedundant } = components.database?.config ?? {};
  return typeof geoRedundantBackup === "boolean" ? geoRedundantBackup : zoneRedundant === true;
}

/** What another option than the deployed app's changes there: `target` instead of `earlier`. */
function movedByOption(earlier: AzureTarget, target: AzureTarget): string | undefined {
  if (earlier.preset === target.preset) return undefined;
  const changes: string[] = [];
  if (earlier.compute !== target.compute) {
    changes.push(
      `its compute goes from ${earlier.compute} to ${target.compute}, which gives it another address at Azure and takes it down until its next deploy`,
    );
  }
  const [had, has] = [earlier.components.database, target.components.database];
  if (had !== undefined && has !== undefined && had.config.sku !== has.config.sku) {
    changes.push(`its database goes from ${had.config.sku} to ${has.config.sku} and restarts`);
  }
  if (had !== undefined && has !== undefined && geoRedundant(earlier) !== geoRedundant(target)) {
    changes.push(
      `its database is deleted and made anew without its data, as Azure turns geo-redundant backups on or off only for a new one (\`--set database.geoRedundantBackup=${geoRedundant(earlier)}\` leaves them as they are)`,
    );
  }
  if (changes.length === 0) return undefined;
  return `The app is deployed, and the option azure-${target.preset} changes it: ${changes.join("; ")}. The option azure-${earlier.preset} keeps it as it is.`;
}

/** The app's workers and cron jobs, found or declared: nothing runs them on Azure. */
function idleProcesses(
  { workers, cronJobs }: ProjectFacts,
  declared: DeclaredApp | undefined,
): string | undefined {
  const named = (
    found: readonly string[],
    own: readonly { readonly name: string; readonly enabled?: boolean | undefined }[] = [],
  ) => {
    const names = new Set(found);
    for (const { name, enabled } of own) {
      if (enabled === false) names.delete(name);
      else names.add(name);
    }
    return [...names];
  };
  const kinds = [
    [
      "worker",
      named(
        (workers ?? []).map(({ name }) => workerName(name)),
        declared?.processes?.workers,
      ),
    ],
    [
      "cron job",
      named(
        (cronJobs ?? []).map((job) => (job.source === "cron.php" ? "cron" : cronName(job.route))),
        declared?.processes?.cron,
      ),
    ],
  ] as const;
  const idle = kinds.flatMap(([kind, names]) =>
    names.length === 0 ? [] : [`the ${kind}${names.length === 1 ? "" : "s"} ${listText(names)}`],
  );
  if (idle.length === 0) return undefined;
  return `On Azure, OpsCrew runs only the web process of an app: ${idle.join(" and ")} won't run there. Run them somewhere else, or choose a server, where OpsCrew runs them too.`;
}

/**
 * The earlier plan with what its design was given by `--set`. A plan from before OpsCrew listed that
 * has it in its values: what differs from `plain`, OpsCrew's own design of that preset, as far as that
 * doesn't depend on the user's answers. The `extensions` that the declared file names now count more
 * than earlier ones.
 */
function withChoices(
  previous: DeployPlan | undefined,
  plain: (preset: AzurePreset) => AzureTarget | undefined,
  extensions: readonly string[],
): DeployPlan | undefined {
  if (previous?.target.provider !== "azure") return previous;
  const { target } = previous;
  const own = designedThen(plain(target.preset));
  const differing = (name: string, now: object, before: object) =>
    Object.entries(now)
      .filter(([field, value]) => (before as Record<string, unknown>)[field] !== value)
      .map(([field, value]) => `${name}.${field}=${String(value)}`);
  const fromValues = () => [
    ...(target.compute === own?.compute ? [] : [`compute=${target.compute}`]),
    ...(target.pins.region === undefined ? [] : [`region=${target.region}`]),
    ...differing("observability", target.observability, own?.observability ?? {}),
    ...Object.entries(target.components).flatMap(([name, { config }]) => {
      const before = own?.components[name]?.config;
      return before === undefined ? [] : differing(name, config, before);
    }),
  ];
  const values = () => fromValues().filter((flag) => !flag.startsWith("database.requireTls="));
  const choices = (target.choices ?? values()).filter(
    (flag) => extensions.length === 0 || !/^database\.(config\.)?extensions=/.test(flag),
  );
  return { ...previous, target: { ...target, choices } };
}

export async function runAzureDesign(
  deps: PhaseDeps,
  options: RunAzureDesignOptions = {},
): Promise<AzureDesignResult> {
  const rawFacts =
    options.facts ?? (await readArtifact("architecture", deps.paths.files.architecture)).facts;
  const rawDeclared =
    options.declared !== undefined ? options.declared : await readDeclared(deps.paths.files);
  const declaredPath = toPosixRelative(deps.paths.root, deps.paths.files.declared);
  const previous = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
  if (noWebCheckOf({ declared: rawDeclared, previous, facts: rawFacts }) !== undefined) {
    throw refuseNoWebTarget(
      "Azure",
      rawDeclared?.app?.healthCheck === undefined ? undefined : declaredPath,
    );
  }
  const { declared, notUsed } = declaredForTarget(
    rawDeclared,
    "managed-cloud",
    "Azure",
    declaredPath,
  );
  const facts = withDeclaredFacts(rawFacts, declared);
  const requirements = options.requirements ?? (await readEnvironmentRequirements(deps.paths));
  const plugin = await loadAzurePlugin(deps, options);
  const nowIso = deps.clock.now().toISOString();

  const recommendedPreset = defaultPresetFor(requirements);
  const designedByPreset = new Map<
    AzurePreset,
    {
      target: AzureTarget;
      estimatedMonthlyUsd: number;
      costLines: readonly ManagedCloudCostLine[];
      costTrapWarnings: readonly string[];
      notes: readonly string[];
    }
  >();

  for (const preset of PRESETS) {
    const raw = plugin.designTarget({ facts, requirements, preset });
    const validatedTarget = AzureTargetSchema.parse(raw.target);
    designedByPreset.set(preset, {
      target: validatedTarget,
      estimatedMonthlyUsd: raw.estimatedMonthlyUsd,
      costLines: raw.costLines,
      costTrapWarnings: raw.costTrapWarnings,
      notes: raw.notes,
    });
  }

  const designOptions: DesignOption[] = PRESETS.map((preset) => {
    const entry = designedByPreset.get(preset);
    if (entry === undefined) {
      throw new OpsCrewError("INTERNAL", `Missing designed preset "${preset}".`);
    }
    const cost = buildAzureCostEstimate(entry.target, nowIso);
    const summaryParts = [
      `Azure ${preset} (${entry.target.compute}, ${entry.target.region})`,
      ...Object.entries(entry.target.components).map(([name, c]) => `${name}: ${c.service}`),
    ];
    return {
      id: `azure-${preset}`,
      title: `Azure ${preset} — ${entry.target.compute}`,
      summary: summaryParts.join("; "),
      target: {
        provider: "azure",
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

  let chosenPreset: AzurePreset = recommendedPreset;
  if (options.optionId !== undefined) {
    const parsed = normalizePresetChoice(options.optionId);
    if (parsed === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Unknown Azure design option "${options.optionId}".`,
        {
          hint: `Choose one of: ${designOptions.map((o) => o.id).join(", ")}.`,
        },
      );
    }
    chosenPreset = parsed;
  } else if (options.choose !== undefined) {
    const pickedId = await options.choose(designOptions);
    const parsed = normalizePresetChoice(pickedId);
    if (parsed === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown Azure design option "${pickedId}".`);
    }
    chosenPreset = parsed;
  }

  const baseDesign = designedByPreset.get(chosenPreset);
  if (baseDesign === undefined) {
    throw new OpsCrewError("INTERNAL", `Missing designed preset "${chosenPreset}".`);
  }
  let finalTarget = baseDesign.target;
  const warnings: string[] = [...baseDesign.costTrapWarnings];
  const lines: string[] = [...baseDesign.notes];
  let appliedOverrides: readonly { component: string; field: string; value: string }[] = [];

  // `--set build.php*` sets the app's PHP runtime (083); the rest are the cloud's own.
  const { settings: phpSet, rest: setFlags } = phpSetFlags(options.setFlags);
  // The declared extensions first, so the command's own choice counts.
  const extensions =
    finalTarget.components.database?.service === "flexible-postgres"
      ? declaredExtensions(rawDeclared)
      : [];
  const named =
    extensions.length === 0
      ? undefined
      : plugin.applyOverrides({
          target: finalTarget,
          setFlags: [`database.extensions=${extensions.join(",")}`],
        });
  if (named !== undefined) finalTarget = AzureTargetSchema.parse(named.target);
  const earlier = withChoices(
    previous,
    (preset) => designedByPreset.get(preset)?.target,
    extensions,
  );
  const presetGiven = options.optionId !== undefined || options.choose !== undefined;
  const {
    overridden = named,
    choices,
    deployed: running,
    lines: kept,
  } = await applyCloudChoices(deps, {
    previous: earlier,
    target: finalTarget,
    setFlags,
    presetGiven,
    applyOverrides: (input) => plugin.applyOverrides(input),
  });
  lines.push(...kept);
  for (const line of kept) deps.reporter.info(line);
  if (overridden !== undefined) {
    finalTarget = AzureTargetSchema.parse(overridden.target);
    const both = named === undefined || overridden === named ? [] : named.applied;
    appliedOverrides = [...both, ...overridden.applied];
    warnings.push(...overridden.warnings);
    const allowed = finalTarget.components.database?.config.extensions;
    if (typeof allowed === "string") {
      lines.push(
        `The database allows the PostgreSQL extensions ${allowed}. OpsCrew can't reach it inside its private network, so your migrations turn them on: CREATE EXTENSION IF NOT EXISTS "<name>".`,
      );
    }
    const sign = overridden.deltaMonthlyUsd >= 0 ? "+" : "";
    lines.push(
      `Applied ${appliedOverrides.length} override(s): monthly estimate $${overridden.beforeMonthlyUsd.toFixed(2)} -> $${overridden.afterMonthlyUsd.toFixed(2)} (${sign}$${overridden.deltaMonthlyUsd.toFixed(2)}/mo).`,
    );
  }
  const deployed = running?.provider === "azure" ? running : undefined;
  if (deployed !== undefined) {
    const { stays, now } = databaseAsDeployed(deployed, finalTarget, choices.choices, presetGiven);
    if (stays.length > 0) {
      finalTarget = AzureTargetSchema.parse(
        plugin.applyOverrides({ target: finalTarget, setFlags: stays }).target,
      );
      const line = `The app's database stays as it is deployed, with ${listText(stays)}. OpsCrew would choose ${listText(now)} for it now: give that with \`--set\` to change it. The database restarts for another size.`;
      lines.push(line);
      deps.reporter.info(line);
    }
  }
  // Always there, so that a plan without it is known as one from before.
  finalTarget = { ...finalTarget, ...choices };
  // Azure takes a change of it while the database runs, without a restart. Its MySQL is 8.4, whose
  // new logins sign in with `caching_sha2_password`.
  const tls = withDatabaseTls(finalTarget, {
    services: managedAppServices(plugin, finalTarget),
    facts,
    deployed,
    sha2: true,
  });
  finalTarget = tls.target;
  warnings.push(...tls.warnings);
  const moved = deployed === undefined ? undefined : movedByOption(deployed, finalTarget);
  const idle = idleProcesses(rawFacts, rawDeclared);
  warnings.push(...[moved, idle].filter((one) => one !== undefined));
  const php = managedPhpNotes({
    cloud: "azure",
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
  if (finalTarget.exceptions.length > 0) {
    warnings.push(
      `Guardrail exceptions recorded: ${finalTarget.exceptions.map((e) => `${e.guardrail} (${e.reason})`).join(", ")}.`,
    );
  }

  for (const warning of warnings) {
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  const finalCost = buildAzureCostEstimate(finalTarget, nowIso);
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
    designOption: `azure-${chosenPreset}`,
    processes: { workers: [], cron: [] },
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
  for (const warning of app.warnings) {
    warnings.push(warning);
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  const applied = applyDeclared(basePlan, declared, rawFacts);
  const plan = applied.plan;
  // PHP fields edited in plan.yaml, which a managed design doesn't read (T8311 review L1).
  const planNotUsed =
    previous?.target.provider === "azure"
      ? planPhpFieldsNotUsed("Azure", previous.app.build, plan.app.build)
      : [];
  const servicesNotUsed = `services from ${declaredPath} is not used on Azure.`;
  const declaredNotUsed = notUsed.map((line) =>
    line === servicesNotUsed && extensions.length > 0
      ? `Of services from ${declaredPath}, Azure uses only PostgreSQL's extensions.`
      : line,
  );
  for (const line of [...applied.lines, ...declaredNotUsed, ...planNotUsed]) {
    const redacted = deps.redactor.redact(line);
    lines.push(redacted);
    deps.reporter.info(redacted);
  }

  if (options.preview !== true) await writePlan(deps, deps.paths.files.plan, plan);

  const chosenOption = designOptions.find((o) => o.id === `azure-${chosenPreset}`);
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
      `Designed Azure ${finalTarget.preset} plan (${finalTarget.compute}, ${finalTarget.region}, ~$${finalCost.monthly.amount.toFixed(2)}/mo USD).`,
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
