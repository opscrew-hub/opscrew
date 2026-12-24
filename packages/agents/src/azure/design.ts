/**
 * Azure design phase orchestration (Feature 038, T3806).
 *
 * Delegates preset sizing, pricing, and `--set` overrides to the dynamically loaded
 * `@opscrew/provider-azure` plugin while validating every returned target and final plan with
 * core's own zod schemas (`AzureTargetSchema`, `DeployPlanSchema`).
 */
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { OpsCrewError, toPosixRelative } from "@opscrew/core";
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

/** The one name of the setting that `flag` gives: `a.config.b` is `a.b`. */
function settingOf(flag: string): string {
  const name = flag.split("=", 1)[0]?.trim().replace(".config.", ".") ?? "";
  return name === "compute.service" ? "compute" : name;
}

/**
 * What `--set` gave the app's earlier design. A plan from before OpsCrew wrote that down has it in
 * its values: what differs from `plain`, OpsCrew's own design of that preset, as far as that doesn't
 * depend on the user's answers.
 */
function earlierSettings(
  previous: DeployPlan | undefined,
  plain: (preset: AzurePreset) => AzureTarget | undefined,
): string[] {
  if (previous?.target.provider !== "azure") return [];
  const { target } = previous;
  if (target.overrides !== undefined) return target.overrides;
  const own = plain(target.preset);
  const differing = (prefix: string, now: object, before: object | undefined) =>
    Object.entries(now)
      .filter(([name, value]) => (before as Record<string, unknown> | undefined)?.[name] !== value)
      .map(([name, value]) => `${prefix}.${name}=${String(value)}`);
  return [
    ...(target.compute === own?.compute ? [] : [`compute=${target.compute}`]),
    ...(target.pins.region === undefined ? [] : [`region=${target.region}`]),
    ...differing("pins", target.pins, own?.pins),
    ...differing("observability", target.observability, own?.observability),
    ...Object.entries(target.components).flatMap(([name, { config }]) =>
      own?.components[name] === undefined
        ? []
        : differing(name, config, own.components[name].config),
    ),
  ];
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
  const { settings: phpSet, rest } = phpSetFlags(options.setFlags);
  // The declared extensions first, so the command's own choice counts.
  const extensions =
    finalTarget.components.database?.service === "flexible-postgres"
      ? declaredExtensions(rawDeclared)
      : [];
  const cloudFlags =
    extensions.length === 0 ? rest : [`database.extensions=${extensions.join(",")}`, ...rest];
  // Before both, what the earlier design was given: without it a server, a network or a range would
  // go back to OpsCrew's own, and the next plan would take the app's infrastructure apart.
  const again = new Set(cloudFlags.map(settingOf));
  const kept: string[] = [];
  const left = earlierSettings(previous, (preset) => designedByPreset.get(preset)?.target).filter(
    (flag) => !again.has(settingOf(flag)),
  );
  // One can need another (a region and its pin), so what doesn't fit yet is tried after the rest.
  for (let before = -1; left.length > 0 && before !== left.length; ) {
    before = left.length;
    for (const flag of left.splice(0)) {
      try {
        const { target } = plugin.applyOverrides({ target: finalTarget, setFlags: [flag] });
        finalTarget = AzureTargetSchema.parse(target);
        kept.push(flag);
      } catch {
        left.push(flag);
      }
    }
  }
  const planFile = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const keptHint = `To change one, give it with --set. To go back to OpsCrew's own choice, take it out of target.overrides in ${planFile} and run opscrew design again.`;
  if (kept.length > 0) {
    lines.push(`Kept from the earlier design: ${kept.join(", ")}. ${keptHint}`);
  }
  if (left.length > 0) {
    warnings.push(
      `The earlier design had ${left.join(", ")}, which doesn't fit this one any more, so OpsCrew left it out. Look at the next plan with care before you approve it.`,
    );
  }
  // A preset is chosen by its option, not kept.
  const given = new Map(
    rest
      .filter((flag) => settingOf(flag) !== "preset")
      .map((flag) => [settingOf(flag), flag.trim()]),
  );
  if (cloudFlags.length > 0) {
    let overridden: ReturnType<typeof plugin.applyOverrides>;
    try {
      overridden = plugin.applyOverrides({ target: finalTarget, setFlags: cloudFlags });
    } catch (error) {
      if (kept.length === 0) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${message} This design also keeps ${kept.join(", ")} from the earlier one.`,
        { hint: keptHint, cause: error },
      );
    }
    finalTarget = AzureTargetSchema.parse(overridden.target);
    appliedOverrides = overridden.applied;
    warnings.push(...overridden.warnings);
    const sign = overridden.deltaMonthlyUsd >= 0 ? "+" : "";
    const allowed = finalTarget.components.database?.config.extensions;
    if (typeof allowed === "string") {
      lines.push(
        `The database allows the PostgreSQL extensions ${allowed}. OpsCrew can't reach it inside its private network, so your migrations turn them on: CREATE EXTENSION IF NOT EXISTS "<name>".`,
      );
    }
    lines.push(
      `Applied ${overridden.applied.length} override(s): monthly estimate $${overridden.beforeMonthlyUsd.toFixed(2)} -> $${overridden.afterMonthlyUsd.toFixed(2)} (${sign}$${overridden.deltaMonthlyUsd.toFixed(2)}/mo).`,
    );
  }
  finalTarget = { ...finalTarget, overrides: [...kept, ...given.values()] };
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
