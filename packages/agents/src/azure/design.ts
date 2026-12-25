/**
 * Azure design phase orchestration (Feature 038, T3806).
 *
 * Delegates preset sizing, pricing, and `--set` overrides to the dynamically loaded
 * `@opscrew/provider-azure` plugin while validating every returned target and final plan with
 * core's own zod schemas (`AzureTargetSchema`, `DeployPlanSchema`).
 */
import type { ManagedCloudCostLine } from "@opscrew/contracts";
import { durationText, listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { cronMemoryMb } from "@opscrew/iac-templates";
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
  readSchedule,
  runsPerMonth,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { applyDeclared, declaredForTarget, readDeclared, withDeclaredFacts } from "../declared";
import { applyCloudChoices, withKeptGuardrails } from "../design/cloud-choices";
import {
  type CloudProcesses,
  cloudJobSchedule,
  designCloudProcesses,
  keptWorkersLines,
  processesOn,
  processWarnings,
  withCronNeeds,
  withServerFor,
} from "../design/cloud-processes";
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
import { oldMysqlText, requireDeployedDisk } from "../shared/cloud-data";
import { jobLimitSeconds } from "../shared/cloud-jobs";
import { type NewEnvironment, planApp, planEnvironment } from "../shared/managed-environment";
import { managedAppServices } from "../shared/managed-services";
import {
  type AzureParts,
  changesText,
  deletedParts,
  deployedParts,
  KEPT_SETTINGS,
  partsOfTarget,
  refusedStandby,
} from "./deployed";
import { type AzurePluginOptions, type LoadedAzurePlugin, loadAzurePlugin } from "./loader";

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

/** What Container Apps runs beside the app. */
interface ProcessLoad {
  /** The `--set` values with which the plugin prices it. */
  readonly flags: readonly string[];
  /** The app's workers and jobs, for the design's own words. */
  readonly names: readonly string[];
  /** What the design says of its jobs. */
  readonly lines: readonly string[];
  /** Why Container Apps can't run it; the server may. */
  readonly refused?: OpsCrewError;
}

/** Nothing says how long a run takes, so its price is a guess that the design names. */
const JOB_RUN_SECONDS = 60;
/** The most memory a container has there. */
const MOST_MEMORY_MB = 8192;

function processLoad(processes: Pick<CloudProcesses, "runs">, appMemoryMb: number): ProcessLoad {
  const workers = processes.runs.workers.filter(({ enabled }) => enabled);
  const jobs = processes.runs.cron.filter(({ enabled }) => enabled);
  const names = [...workers, ...jobs].map(({ name }) => name);
  const app = { memoryMb: appMemoryMb };
  const memoryOf = (job: (typeof jobs)[number]) =>
    cronMemoryMb({ app, processes: { cron: [job] } }) ?? appMemoryMb;
  try {
    for (const job of jobs) cloudJobSchedule(job, "container-apps");
    const large = [...workers, ...jobs.map((job) => ({ ...job, memoryMb: memoryOf(job) }))].find(
      ({ memoryMb }) => memoryMb > MOST_MEMORY_MB,
    );
    if (large !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${large.name} gets ${large.memoryMb} MB of memory, and Azure Container Apps gives a container at most ${MOST_MEMORY_MB} MB.`,
        {
          hint: "Give it less in opscrew/plan.yaml, or run the app on a server: `opscrew design --set compute=vm-compose`.",
        },
      );
    }
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return { flags: [], names, lines: [], refused: error };
  }
  const copies = workers.flatMap(({ count, memoryMb }) =>
    Array.from({ length: count }, () => memoryMb),
  );
  const gbSeconds = jobs.reduce((sum, job) => {
    // As Azure sizes it: half a GB at least.
    const gb = Math.max(1, Math.ceil(memoryOf(job) / 512)) / 2;
    const seconds = Math.min(jobLimitSeconds(job), JOB_RUN_SECONDS);
    return sum + gb * seconds * runsPerMonth(readSchedule(job));
  }, 0);
  const limits = jobs.map(
    (job) => `${job.name} after ${durationText(jobLimitSeconds(job) * 1000)}`,
  );
  return {
    flags: [
      ...(copies.length === 0 ? [] : [`compute.workerMemoryMb=${copies.join(",")}`]),
      ...(jobs.length === 0 ? [] : [`compute.jobGbSeconds=${Math.round(gbSeconds)}`]),
    ],
    names,
    lines:
      jobs.length === 0
        ? []
        : [
            `Azure stops a run of a scheduled job when the next one is due: ${listText(limits)}. A server lets the run finish and skips the next one instead. The price takes each run for a minute, and Azure bills it by the second.`,
          ],
  };
}

/** `target` on Container Apps with the price of what runs beside the app; any other as it is. */
function withProcessPrice(
  plugin: LoadedAzurePlugin,
  target: AzureTarget,
  { flags }: ProcessLoad,
): AzureTarget {
  if (target.compute !== "container-apps" || flags.length === 0) return target;
  return AzureTargetSchema.parse(plugin.applyOverrides({ target, setFlags: flags }).target);
}

/**
 * The lean design of an app with workers or scheduled jobs (plan decision 2): on `server`, which is
 * large enough for them, or on Container Apps when that costs less. Each names the other's price.
 */
function cheaperOf(
  plugin: LoadedAzurePlugin,
  designed: AzureTarget,
  server: AzureTarget,
  load: ProcessLoad,
): AzureTarget {
  if (load.refused !== undefined) return server;
  const apps = withProcessPrice(
    plugin,
    AzureTargetSchema.parse(
      plugin.applyOverrides({ target: designed, setFlags: ["compute=container-apps"] }).target,
    ),
    load,
  );
  const [onServer, onApps] = [server.components.compute, apps.components.compute];
  if (onServer === undefined || onApps === undefined) return server;
  const them = listText(load.names);
  const cheaper = onApps.monthlyCostUsd < onServer.monthlyCostUsd;
  const [target, compute, other, why, whyNot] = cheaper
    ? ([
        apps,
        onApps,
        onServer,
        `Azure Container Apps, which also runs ${them} beside the app: for this app it costs less than a server large enough for all of them. The app sleeps while nobody visits it.`,
        "A server large enough for all of them costs more for this app.",
      ] as const)
    : ([
        server,
        onServer,
        onApps,
        onServer.why,
        `It also runs ${them}, and its deploys have no gap, but for this app it costs more.`,
      ] as const);
  return {
    ...target,
    components: {
      ...target.components,
      compute: {
        ...compute,
        why,
        alternatives: [
          ...onServer.alternatives.filter(({ service }) => service !== other.service),
          { service: other.service, monthlyCostUsd: other.monthlyCostUsd, whyNot },
        ],
      },
    },
  };
}

const pathOf = (flag: string) => (flag.split("=", 1)[0] ?? "").replace(".config.", ".");

/**
 * The earlier plan with the compute that the app is deployed on (`there`): the plan may have another
 * one since a design that no apply followed. An option the user chose then still counts when this
 * design has the same one, `preset`.
 */
function onItsCompute(
  previous: DeployPlan | undefined,
  there: AzureParts | undefined,
  preset: AzurePreset,
  plugin: LoadedAzurePlugin,
): DeployPlan | undefined {
  if (previous?.target.provider !== "azure" || there?.compute === undefined) return previous;
  const { target } = previous;
  const { compute } = target.components;
  if (compute === undefined) return previous;
  const planned = partsOfTarget(target, plugin);
  const moves = there.compute !== target.compute;
  const sizes = Object.entries(there.settings).flatMap(([path, value]) =>
    !path.startsWith("compute.") || (moves ? value === false : planned.settings[path] === value)
      ? []
      : [[path.slice("compute.".length), value]],
  );
  if (!moves && sizes.length === 0) return previous;
  const listed = target.choices ?? [];
  const chosen = listed.some((flag) => ["compute", "compute.service"].includes(pathOf(flag)));
  const again = moves && !chosen && target.preset === preset;
  const config = { ...(moves ? {} : compute.config), ...Object.fromEntries(sizes) };
  const components = {
    ...target.components,
    compute: { ...compute, service: there.compute, config },
  };
  const choices = again ? [`compute=${target.compute}`, ...listed] : listed;
  return { ...previous, target: { ...target, compute: there.compute, components, choices } };
}

/** What a change of a setting that a deployed app keeps does, where that is more than the setting. */
const CHANGES: Partial<Record<string, string>> = {
  "database.sku": "Another size restarts the database.",
  "database.geoRedundantBackup":
    "With another `database.geoRedundantBackup`, the database is made anew without its data.",
  "compute.zoneRedundant":
    "With another `compute.zoneRedundant`, the app is made anew: it gets another address at Azure and is down until its next deploy.",
  "edge.service": "Without Azure Front Door, its address is gone.",
};

const EDGE = "edge.service";
const DISK = "database.storageGb";

/**
 * `target` with the settings that the deployed app has (`there`), where nobody chose others: `chosen`
 * is what `--set` did. Another option than the `earlier` design's is a choice too, and stays one until
 * it is applied: `optionGiven` says that the user chose this design's.
 */
function withDeployedSizes(
  target: AzureTarget,
  input: {
    there: AzureParts;
    earlier: AzureTarget;
    chosen: readonly string[];
    optionGiven: boolean;
    plugin: LoadedAzurePlugin;
    set: (target: AzureTarget, flag: string) => AzureTarget;
  },
): { target: AzureTarget; line?: string } {
  const { there, earlier, chosen, optionGiven, plugin, set } = input;
  const same = earlier.preset === target.preset;
  if (optionGiven && !same) return { target };
  const known = new Set(chosen.map(pathOf));
  const designed = partsOfTarget(target, plugin);
  const planned = partsOfTarget(earlier, plugin);
  const differs = (now: AzureTarget, path: string) => {
    const [is, gets] = [there.settings[path], partsOfTarget(now, plugin).settings[path]];
    // Any design can have an edge, and only Front Door is a setting of the app's parts.
    return is !== undefined && (gets !== undefined || path === EDGE) && is !== gets;
  };
  const { preset, pins, guardrails } = target;
  const noFrontDoor =
    pins.noFrontDoor === true ||
    pins.keepCloudflareDns === true ||
    (preset === "lean" && guardrails.noFrontDoorOnLean);
  let result = target;
  const kept: string[] = [];
  for (const path of KEPT_SETTINGS) {
    const is = there.settings[path];
    const pending = same && planned.settings[path] !== undefined && planned.settings[path] !== is;
    if (known.has(path) || pending || !differs(result, path)) continue;
    if (path.startsWith("database.") && there.database !== designed.database) continue;
    if (path === EDGE && noFrontDoor) continue;
    result = set(result, `${path}=${is}`);
    if (!differs(result, path)) kept.push(path);
  }
  if (kept.length === 0) return { target: result };
  const flags = ({ settings }: AzureParts) =>
    listText(
      kept.map((path) => `${path}=${settings[path] ?? target.components.edge?.service ?? ""}`),
    );
  const line = [
    `The app keeps what it is deployed with: ${flags(there)}. OpsCrew would choose ${flags(designed)} for it now: give one with \`--set\` to change it.`,
    ...kept.flatMap((path) => CHANGES[path] ?? []),
  ].join(" ");
  return { target: result, line };
}

/**
 * `target` with the disk of the database that is there: OpsCrew never changes that one, and the price
 * counts it. A new server gets one as large, unless this design or an earlier one `chose` another.
 */
function withDeployedDisk(
  target: AzureTarget,
  input: {
    there: AzureParts;
    chose: boolean;
    plugin: LoadedAzurePlugin;
    set: (target: AzureTarget, flag: string) => AzureTarget;
  },
): { target: AzureTarget; line?: string; stays: boolean } {
  const { there, chose, plugin, set } = input;
  const designed = partsOfTarget(target, plugin);
  const [is, gets] = [there, designed].map(({ settings }) => settings[DISK]);
  const stays = there.has.has("database") && !deletedParts(there, designed).has("database");
  const same = there.database === designed.database;
  if (is === undefined || gets === undefined || is === gets || !same || (chose && !stays)) {
    return { target, stays };
  }
  const line = stays
    ? `The disk of the app's database has ${is} GB, which the price counts. OpsCrew never changes its size: enlarge it in the Azure portal, under the server's Compute + storage.`
    : `The new database gets a disk of ${is} GB, as the one that is there has: \`--set ${DISK}=<GB>\` gives it another.`;
  return { target: set(target, `${DISK}=${is}`), line, stays };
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
  const declaredFor = (runs: { workers?: boolean; cron?: boolean }) =>
    declaredForTarget(rawDeclared, "managed-cloud", "Azure", declaredPath, runs);
  const facts = withDeclaredFacts(rawFacts, declaredFor({ workers: true }).declared);
  const requirements = options.requirements ?? (await readEnvironmentRequirements(deps.paths));
  const plugin = await loadAzurePlugin(deps, options);
  const nowIso = deps.clock.now().toISOString();

  // The app's workers and scheduled jobs (110), by the same rules as on a server.
  const processes = designCloudProcesses({
    facts,
    requirements,
    declared: rawDeclared,
    previous,
    app: deps.paths.app,
    cloud: "azure",
    php: setsPhp({ ...rawDeclared?.app?.build, ...phpSetFlags(options.setFlags).settings }),
  });
  const load = processLoad(processes, previous?.app.memoryMb ?? 512);
  const recommendedPreset = defaultPresetFor(requirements);
  const designedByPreset = new Map<
    AzurePreset,
    {
      target: AzureTarget;
      costLines: readonly ManagedCloudCostLine[];
      costTrapWarnings: readonly string[];
      notes: readonly string[];
    }
  >();

  for (const preset of PRESETS) {
    // App Service runs neither, so the lean design then has a server (plan decision 2).
    const raw = plugin.designTarget({
      facts,
      requirements,
      preset,
      runsWorkers: processes.any,
    });
    const designed = AzureTargetSchema.parse(raw.target);
    // Each option's price is that of a server which holds them.
    const held = AzureTargetSchema.parse(
      withServerFor(plugin, { target: designed, processes, previous }).target,
    );
    const validatedTarget =
      processes.any && preset === "lean" && held.compute === "vm-compose"
        ? cheaperOf(plugin, designed, held, load)
        : withProcessPrice(plugin, held, load);
    designedByPreset.set(preset, {
      target: validatedTarget,
      costLines:
        validatedTarget.components.compute?.monthlyCostUsd ===
        designed.components.compute?.monthlyCostUsd
          ? raw.costLines
          : Object.entries(validatedTarget.components).map(([component, c]) => ({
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
  // An open database would otherwise close, and Azure does that only by making it anew.
  let finalTarget = withKeptGuardrails(baseDesign.target, previous);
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
  const there =
    earlier?.target.provider === "azure"
      ? await deployedParts(deps, earlier, earlier.target.compute)
      : undefined;
  const {
    overridden = named,
    choices,
    deployed: running,
    lines: kept,
  } = await applyCloudChoices(deps, {
    previous: onItsCompute(earlier, there, chosenPreset, plugin),
    target: finalTarget,
    setFlags,
    presetGiven,
    checksDisk: true,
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
  /** What the app is deployed with: as the last plan has it where the state can't say. */
  const had =
    deployed === undefined || earlier?.target.provider !== "azure"
      ? undefined
      : {
          parts: there ?? partsOfTarget(earlier.target, plugin),
          planned: earlier.target,
          plan: earlier,
        };
  let chosen = choices.choices;
  if (had !== undefined) {
    const set = (now: AzureTarget, flag: string) =>
      AzureTargetSchema.parse(plugin.applyOverrides({ target: now, setFlags: [flag] }).target);
    const sizes = withDeployedSizes(finalTarget, {
      there: had.parts,
      earlier: had.planned,
      chosen,
      optionGiven: presetGiven,
      plugin,
      set,
    });
    const sized = partsOfTarget(sizes.target, plugin);
    if (
      setFlags.some((flag) => pathOf(flag) === DISK) &&
      !deletedParts(had.parts, sized).has("database")
    ) {
      await requireDeployedDisk(deps, had.plan, {
        gb: String(sized.settings[DISK]),
        service: sized.database,
      });
    }
    const disk = withDeployedDisk(sizes.target, {
      there: had.parts,
      chose: chosen.some((flag) => pathOf(flag) === DISK),
      plugin,
      set,
    });
    // It was for making the database, which is there now and can have grown since.
    if (disk.stays) chosen = chosen.filter((flag) => pathOf(flag) !== DISK);
    finalTarget = disk.target;
    for (const line of [sizes.line, disk.line]) {
      if (line === undefined) continue;
      lines.push(line);
      deps.reporter.info(line);
    }
  }
  // Always there, so that a plan without it is known as one from before.
  finalTarget = { ...finalTarget, choices: chosen };
  const server = withServerFor(plugin, {
    target: finalTarget,
    processes,
    previous,
    choices: chosen,
    deployed,
  });
  finalTarget = AzureTargetSchema.parse(server.target);
  lines.push(...server.lines);
  warnings.push(...server.warnings);
  finalTarget = withProcessPrice(plugin, finalTarget, load);
  if (finalTarget.compute === "container-apps") {
    if (load.refused !== undefined) throw load.refused;
    lines.push(...load.lines);
  }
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
  if (deployed !== undefined && earlier !== undefined) {
    const oldMysql = await oldMysqlText(deps, earlier, finalTarget);
    if (oldMysql !== undefined) warnings.push(oldMysql);
  }
  const refused = had && refusedStandby(had.parts, partsOfTarget(finalTarget, plugin));
  if (had !== undefined && refused !== undefined) {
    // Someone can have turned it on at Azure since: the plan has it then, and only `provision` asks.
    const planned =
      partsOfTarget(had.planned, plugin).settings["database.zoneRedundant"] === true ||
      had.planned.choices?.some(
        (flag) => pathOf(flag) === "database.zoneRedundant" && flag.endsWith("=true"),
      );
    if (planned !== true) {
      throw new OpsCrewError("INVALID_INPUT", refused.message, { hint: refused.hint });
    }
    warnings.push(
      `${refused.message} opscrew/plan.yaml already asks for one: \`opscrew provision\` stops before it changes anything, unless you turned it on at Azure yourself. ${refused.hint}`,
    );
  }
  const changes =
    had === undefined
      ? []
      : changesText(had.parts, partsOfTarget(finalTarget, plugin), finalTarget);
  if (changes.length > 0) {
    warnings.push(
      `The app is deployed, and this azure-${finalTarget.preset} design changes it. ${changes.join(" ")}`,
    );
  }
  // Also of the sizes that the deployed app keeps.
  const priced = plugin.applyOverrides({ target: finalTarget, setFlags: [] }).warnings;
  warnings.push(...priced.filter((warning) => !warnings.includes(warning)));
  const runs = computeRuns(finalTarget.compute);
  const { declared, notUsed } = declaredFor(runs);
  warnings.push(...processWarnings(finalTarget.compute, facts, processes));
  if (runs.workers) warnings.push(...processes.warnings);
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
    previous?.target.provider === "azure"
      ? planPhpFieldsNotUsed("Azure", previous.app.build, plan.app.build)
      : [];
  const servicesNotUsed = `services from ${declaredPath} is not used on Azure.`;
  const declaredNotUsed = notUsed.map((line) =>
    line === servicesNotUsed && extensions.length > 0
      ? `Of services from ${declaredPath}, Azure uses only PostgreSQL's extensions.`
      : line,
  );
  for (const line of [
    ...applied.lines,
    ...(runs.workers ? keptWorkersLines(processes) : []),
    ...declaredNotUsed,
    ...planNotUsed,
  ]) {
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
