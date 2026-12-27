/**
 * Where an app's resources at its cloud are (issue #540), from the state on this computer. In
 * another region, or another account or project, the cloud says that nothing of the app is there: a
 * plan would make a second one, a rotation would write to a store nothing reads, and a destroy would
 * find nothing. So each command that changes or deletes something there passes
 * {@link requireOwnPlace} first, and runs the engine through {@link placedEngine}.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { IacEngine, IacRunOptions } from "@opscrew/contracts";
import { loadManagedProviderPlugin, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudProvider,
  isManagedCloudTarget,
  type ManagedCloudProvider,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { appliedProject } from "../gcp/project";
import { managedCloudName, previousOutputs, requireManagedAccess } from "./managed-cloud";

/**
 * The region, and AWS's account, Azure's subscription or Google Cloud's project; each absent where
 * nothing says it.
 */
export interface ManagedPlace {
  region?: string;
  account?: string;
  /** Azure's resource group, which is named after the app and its environment. */
  group?: string;
}

/** What one cloud's part is of everything here. */
interface PlaceOfCloud {
  /** What the cloud calls the account that holds the app's resources. */
  account: "account" | "project" | "subscription";
  /** What the outputs, or else one resource's attributes, say of the place. */
  outputs: (outputs: Readonly<Record<string, unknown>>) => ManagedPlace;
  attributes: (attributes: Readonly<Record<string, unknown>>) => ManagedPlace;
  /**
   * How the plan names the account, and the terminal's variable that does while the plan doesn't.
   * Without it the credentials in the terminal decide the account.
   */
  planned?: {
    account: (plan: Pick<DeployPlan, "target">) => string | undefined;
    flag: string;
    variable: string;
  };
  /** The resource group of the app `name`, where the cloud has them. */
  group?: (name: string, environment: string) => string;
  /** The terminal's variable that names the account, where signing in doesn't choose it. */
  accountVariable?: string;
  /** What gives the engine a place: the root module's variables, and its provider's own settings. */
  engine: (place: ManagedPlace) => {
    vars: Readonly<Record<string, string | undefined>>;
    env?: Readonly<Record<string, string | undefined>>;
  };
}

/** Just enough of a state file: its outputs, and each resource's attributes. */
const StateSchema = z.object({
  outputs: z.record(z.string(), z.object({ value: z.unknown() })).default({}),
  resources: z
    .array(
      z.object({
        mode: z.string().optional(),
        type: z.string().default(""),
        name: z.string().default(""),
        provider: z.string().default(""),
        instances: z
          .array(z.object({ attributes: z.record(z.string(), z.unknown()).nullish() }))
          .default([]),
      }),
    )
    .default([]),
});

/** Every managed cloud has its row: without one, {@link requireOwnPlace} would check nothing. */
const PLACES: Record<ManagedCloudProvider, PlaceOfCloud> = {
  aws: {
    account: "account",
    outputs: ({ ecr_repository_url: url }) => {
      const [, account, region] =
        /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\./.exec(typeof url === "string" ? url : "") ?? [];
      return { ...(region ? { region } : {}), ...(account ? { account } : {}) };
    },
    attributes: ({ arn }) => {
      const [, region, account] =
        /^arn:[\w-]+:[\w-]+:([a-z0-9-]+):(\d{12}):/.exec(typeof arn === "string" ? arn : "") ?? [];
      return region && account ? { region, account } : {};
    },
    engine: ({ region }) => ({ vars: { aws_region: region } }),
  },
  gcp: {
    account: "project",
    outputs: (outputs) => {
      const { artifact_registry_repository: url } = outputs;
      const region = /^([a-z0-9-]+)-docker\.pkg\.dev\//.exec(typeof url === "string" ? url : "");
      const account = appliedProject(outputs);
      return { ...(region?.[1] ? { region: region[1] } : {}), ...(account ? { account } : {}) };
    },
    attributes: ({ region, project }) => ({
      ...(typeof region === "string" && region !== "" ? { region: plainRegion(region) } : {}),
      // A resource that gives the project's number says nothing of the id the others have.
      ...(typeof project === "string" && /\D/.test(project) ? { account: project } : {}),
    }),
    planned: {
      account: ({ target }) =>
        isManagedCloudTarget(target)
          ? cloudFacts(target.provider).plannedAccount(target)
          : undefined,
      flag: "pins.projectId",
      variable: "TF_VAR_project_id",
    },
    engine: ({ region, account }) => ({ vars: { region, project_id: account } }),
  },
  azure: {
    account: "subscription",
    // No output names the subscription, and a web app's address says no region.
    outputs: ({ resource_group_name: group, app_fqdn: address }) => {
      const [, region] =
        /\.([a-z0-9]+)\.(?:azurecontainerapps\.io|cloudapp\.azure\.com)$/.exec(
          typeof address === "string" ? address : "",
        ) ?? [];
      return {
        ...(region ? { region } : {}),
        ...(typeof group === "string" && group !== "" ? { group } : {}),
      };
    },
    attributes: ({ id, location }) => {
      const [, account, group, below] =
        /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)(\/.*)?$/i.exec(
          typeof id === "string" ? id : "",
        ) ?? [];
      const region = typeof location === "string" ? plainRegion(location) : "";
      return {
        ...(region === "" || region === "global" ? {} : { region }),
        ...(account ? { account } : {}),
        // A subnet can be in the group of a network of the user's: only a group itself is the app's.
        ...(group && below === undefined ? { group } : {}),
      };
    },
    group: (name, environment) => `rg-opscrew-${name}-${environment}`.slice(0, 90),
    accountVariable: "AZURE_SUBSCRIPTION_ID",
    engine: ({ region, account }) => ({
      vars: { location: region },
      // Until the first apply, the terminal's own.
      ...(account === undefined ? {} : { env: { ARM_SUBSCRIPTION_ID: account } }),
    }),
  },
};

/** The row of `provider`; `undefined` for a target that is no managed cloud. */
const placeRow = (provider: string): PlaceOfCloud | undefined =>
  isManagedCloudProvider(provider) ? PLACES[provider] : undefined;

/** A region's bare name: some resources keep its URL, or another letter case, or spaces. */
function plainRegion(region: string): string {
  return (region.trim().split("/").at(-1) ?? "").replace(/\s+/g, "").toLowerCase();
}

/**
 * Whether `one` and `other` name the same region, account or group of `provider`; `undefined` for a Google
 * Cloud project by its number and by its id, which only the cloud could match.
 */
export function samePlace(
  provider: DeployPlan["target"]["provider"],
  kind: keyof ManagedPlace,
  one: string,
  other: string,
): boolean | undefined {
  if (kind === "region") return plainRegion(one) === plainRegion(other);
  if (one.toLowerCase() === other.toLowerCase()) return true;
  const number = (project: string) => /^\d+$/.test(project);
  return placeRow(provider)?.account === "project" && number(one) !== number(other)
    ? undefined
    : false;
}

/** Which state it is: an engine gives each it writes the next serial, and each new one a lineage. */
export const StateVersionSchema = z.object({
  lineage: z.string().min(1),
  serial: z.number().int().nonnegative(),
});
export type StateVersion = z.infer<typeof StateVersionSchema>;

/** Which state the root module in `dir` has; `undefined` without one that can be read here. */
export async function stateVersion(dir: string): Promise<StateVersion | undefined> {
  const text = await readTextIfExists(path.join(dir, "terraform.tfstate"));
  try {
    return StateVersionSchema.safeParse(JSON.parse(text ?? "{}")).data;
  } catch {
    return undefined;
  }
}

/** Whether both are the same state: never for one that isn't known. */
export const sameState = (one: StateVersion | undefined, other: StateVersion | undefined) =>
  one !== undefined && one.lineage === other?.lineage && one.serial === other.serial;

/** The state beside the plan's infrastructure files; empty without one that can be read here. */
async function readState(paths: Pick<PhaseDeps["paths"], "root">, plan: Pick<DeployPlan, "infra">) {
  const text = await readTextIfExists(stateFile(paths, plan));
  let json: unknown;
  try {
    json = JSON.parse(text ?? "{}");
  } catch {
    json = {};
  }
  return StateSchema.safeParse(json).data ?? { outputs: {}, resources: [] };
}

const stateFile = (
  paths: Pick<PhaseDeps["paths"], "root">,
  { infra }: Pick<DeployPlan, "infra">,
): string => path.join(paths.root, infra.dir, "terraform.tfstate");

/** A resource that the state has, by its type and name, with its attributes. */
export interface DeployedResource {
  readonly type: string;
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** What `plan`'s state holds; empty without a state, or for one that can't be read here. */
export async function deployedResources(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "infra">,
): Promise<DeployedResource[]> {
  const { resources } = await readState(paths, plan);
  return resources
    .filter(({ mode }) => mode === "managed")
    .flatMap(({ type, name, instances }) =>
      instances.map(({ attributes }) => ({ type, name, attributes: attributes ?? {} })),
    );
}

/**
 * Where the resources of `plan`'s state are; empty without a state, or for one that can't be read
 * here. `outputs` are the engine's, for a state only it can open.
 */
export async function managedPlace(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "infra" | "target">,
  outputs?: Readonly<Record<string, unknown>>,
): Promise<ManagedPlace> {
  const says = placeRow(plan.target.provider);
  if (says === undefined) return {};
  const state = await readState(paths, plan);
  const known = Object.entries(state.outputs).map(([name, { value }]) => [name, value]);
  const found = [
    // A resource of the provider's alias is in us-east-1, whatever the app's region is.
    ...state.resources
      .filter(({ mode, provider }) => mode === "managed" && !/\]\.\w+$/.test(provider))
      .flatMap(({ instances }) => instances.map((one) => says.attributes(one.attributes ?? {})))
      .reverse(),
    says.outputs({ ...Object.fromEntries(known), ...outputs }),
  ];
  return Object.assign({}, ...found);
}

/**
 * Where the app's resources are, or go while there are none: the state's account as it names it,
 * since another form of a project's name would replace them.
 */
export async function placeOf(
  deps: Pick<PhaseDeps, "paths" | "env">,
  plan: Pick<DeployPlan, "infra" | "target">,
  outputs?: Readonly<Record<string, unknown>>,
): Promise<ManagedPlace> {
  const { region } = plan.target as { region?: string };
  const planned = placeRow(plan.target.provider)?.planned;
  const account =
    (await managedPlace(deps.paths, plan, outputs)).account ??
    planned?.account(plan) ??
    (planned === undefined ? undefined : deps.env[planned.variable] || undefined);
  return {
    ...(region === undefined ? {} : { region }),
    ...(account === undefined ? {} : { account }),
  };
}

/** What `kind` is called on the plan's cloud. */
function wordFor(plan: Pick<DeployPlan, "target">, kind: keyof ManagedPlace): string {
  if (kind === "group") return "resource group";
  return kind === "region" ? kind : (placeRow(plan.target.provider)?.account ?? kind);
}

/** What another place means, wherever it is said. */
export function noMoveText(plan: Pick<DeployPlan, "target">, kind: keyof ManagedPlace): string {
  return `Moving a deployed app to another ${wordFor(plan, kind)} isn't possible yet`;
}

/**
 * Stops a command whose app is in one place while its plan, or this terminal, names another.
 * `back` is how to get to the old one again; `makes` is for a command that would make the app there.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export function refuseOtherPlace(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "app" | "target">,
  other: {
    kind: keyof ManagedPlace;
    runs: string;
    now: string;
    names: string;
    back?: string;
    makes: boolean;
  },
): never {
  const { kind, runs, now, names, back, makes } = other;
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const there = makes
    ? `There OpsCrew would find nothing of the app and make a second one with an empty database, while the one in ${runs} stays as it is and costs as before.`
    : "There OpsCrew would find nothing of the app.";
  const hints = [
    ...(back === undefined ? [] : [back]),
    ...(makes
      ? [
          `${noMoveText(plan, kind)}. To start anew in ${now}, copy the app's data out yourself and run \`opscrew destroy\` while the plan still names ${runs}, then \`opscrew design\`.`,
        ]
      : []),
  ];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} (${deps.paths.environment}) runs in the ${cloud} ${wordFor(plan, kind)} ${runs}, and ${names} ${now}. ${there} Nothing was changed.`,
    { hint: hints.join(" ") },
  );
}

/**
 * The one check of every command that changes or deletes something at the app's cloud, before it
 * asks, records or reaches anything: the plan names the region, the resource group, and the account or
 * project, that the state on this computer has the app in, and where the plan names no account, the credentials in
 * this terminal belong to that one. `command` is without its flags (`rotate database`).
 * @throws OpsCrewError `PHASE_PRECONDITION` for another place, and `CREDENTIALS_INVALID`; nothing
 * changed.
 */
export async function requireOwnPlace(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { command: string; engine?: Pick<IacEngine, "output"> },
): Promise<void> {
  const { provider, region } = plan.target as { provider: string; region?: string };
  const cloud = placeRow(plan.target.provider);
  if (cloud === undefined) return;
  const { root, environment, app } = deps.paths;
  const { command, engine } = input;
  const outputs =
    engine === undefined
      ? {}
      : await previousOutputs(engine, path.resolve(root, plan.infra.dir), deps.env);
  const place = await managedPlace(deps.paths, plan, outputs);
  const flags = await commandFlags(root, environment, app);
  const again = `then run \`opscrew ${command}${flags}\` again.`;
  const back = (set: string) =>
    `Put the old one back with \`opscrew design${flags} --set ${set}\`, ${again}`;
  const makes = command === "provision";
  if (
    place.region !== undefined &&
    region !== undefined &&
    !samePlace(plan.target.provider, "region", place.region, region)
  ) {
    refuseOtherPlace(deps, plan, {
      kind: "region",
      runs: place.region,
      now: region,
      names: "opscrew/plan.yaml names",
      back: back(`region=${place.region}`),
      makes,
    });
  }
  const group = cloud.group?.(plan.app.name, environment);
  if (
    place.group !== undefined &&
    group !== undefined &&
    !samePlace(plan.target.provider, "group", place.group, group)
  ) {
    refuseOtherPlace(deps, plan, {
      kind: "group",
      runs: place.group,
      now: group,
      names: "by its name in opscrew/plan.yaml it belongs in",
      back: `The group has the app's name: give \`app.name\` in opscrew/plan.yaml its old value back, ${again}`,
      makes,
    });
  }
  const runs = place.account;
  if (runs === undefined) return;
  if (cloud.planned !== undefined) {
    const now = cloud.planned.account(plan);
    const same = now === undefined || samePlace(plan.target.provider, "account", runs, now);
    if (same === false) {
      refuseOtherPlace(deps, plan, {
        kind: "account",
        runs,
        now: now as string,
        names: "opscrew/plan.yaml names",
        back: back(`${cloud.planned.flag}=${runs}`),
        makes,
      });
    }
    if (same === undefined) {
      deps.reporter.warn(
        `opscrew/plan.yaml names the ${cloud.account} ${now}, and the app runs in ${runs}. One is a number and the other an id, so OpsCrew can't tell whether they are the same ${cloud.account}: it goes on in ${runs}.`,
      );
    }
    return;
  }
  const plugin = await loadManagedProviderPlugin(provider as "aws", {
    homeDir: deps.paths.homeDir,
    runner: deps.runner,
    env: deps.env,
    reporter: deps.reporter,
  });
  const connector = plugin.createConnector({
    fetch: deps.fetch,
    env: deps.env,
    redactor: deps.redactor,
    now: () => deps.clock.now(),
    warn: (message) => deps.reporter.warn(deps.redactor.redact(message)),
  });
  const now = await requireManagedAccess(deps, plugin, connector);
  if (now === undefined || samePlace(plan.target.provider, "account", runs, now)) return;
  refuseOtherPlace(deps, plan, {
    kind: "account",
    runs,
    now,
    names:
      cloud.accountVariable === undefined
        ? "the credentials in this terminal belong to"
        : `${cloud.accountVariable} in this terminal names`,
    back:
      cloud.accountVariable === undefined
        ? `Sign in to ${runs} in this terminal, ${again}`
        : `Set ${cloud.accountVariable} to ${runs} in this terminal, with credentials that may change it, ${again}`,
    makes,
  });
}

/** The variables that the root module in `dir` declares. */
async function declaredIn(dir: string): Promise<ReadonlySet<string>> {
  const files = (await readdir(dir).catch((): string[] => [])).filter((f) => f.endsWith(".tf"));
  const texts = await Promise.all(files.map((file) => readFile(path.join(dir, file), "utf8")));
  const names = texts.flatMap((text) =>
    [...text.matchAll(/^\s*variable\s+"([^"]+)"/gm)].map(([, name = ""]) => name),
  );
  return new Set(names);
}

/**
 * `engine`, each of whose plans, applies and imports gets the app's name, environment, region and
 * project from OpsCrew itself: a `TF_VAR_*` of the terminal, or a tfvars file in the folder, would
 * otherwise send them elsewhere, past {@link requireOwnPlace}.
 */
export function placedEngine(
  deps: Pick<PhaseDeps, "paths" | "env">,
  plan: Pick<DeployPlan, "infra" | "target" | "app">,
  engine: IacEngine,
): IacEngine {
  const cloud = placeRow(plan.target.provider);
  if (cloud === undefined) return engine;
  // Once: an apply changes the state, and must have what its plan had.
  let place: Promise<ManagedPlace> | undefined;
  const placed = async <T extends IacRunOptions>(dir: string, options: T | undefined) => {
    place ??= previousOutputs(engine, dir, deps.env)
      .catch(() => ({}))
      .then((outputs) => placeOf(deps, plan, outputs));
    const { vars, env } = cloud.engine(await place);
    const declared = await declaredIn(dir);
    const own = { app_name: plan.app.name, environment: deps.paths.environment, ...vars };
    const given = Object.entries(own).filter(
      (one): one is [string, string] => one[1] !== undefined && declared.has(one[0]),
    );
    return {
      ...options,
      ...(env === undefined ? {} : { env: { ...options?.env, ...env } }),
      vars: { ...options?.vars, ...Object.fromEntries(given) },
    };
  };
  return {
    info: engine.info,
    init: (dir, options) => engine.init(dir, options),
    validate: (dir, options) => engine.validate(dir, options),
    plan: async (dir, file, options) => engine.plan(dir, file, await placed(dir, options)),
    apply: async (dir, file, approval, options) =>
      engine.apply(dir, file, approval, await placed(dir, options)),
    output: (dir, options) => engine.output(dir, options),
    providerSchemas: (dir, options) => engine.providerSchemas(dir, options),
    stateResources: (file, options) => engine.stateResources(file, options),
    untaint: (dir, address, options) => engine.untaint(dir, address, options),
    stateRemove: (dir, addresses, options) => engine.stateRemove(dir, addresses, options),
    importResource: async (dir, address, id, options) =>
      engine.importResource(dir, address, id, await placed(dir, options)),
  };
}

/**
 * Says that a destroy found nothing, unless the state on this computer has the app: then the cloud
 * showed the engine none of it, which isn't the same. `files` is the app's bucket, which a destroy
 * leaves out of its plan: it alone is no reason to stop.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing was destroyed.
 */
export async function nothingToDestroy(
  deps: PhaseDeps,
  plan: DeployPlan,
  files?: { addresses: readonly string[]; name: string; again: string },
): Promise<void> {
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const { resources } = await readState(deps.paths, plan);
  const held = resources.filter(
    ({ mode, type, name }) =>
      mode !== "data" && files?.addresses.includes(`${type}.${name}`) !== true,
  ).length;
  if (held === 0) {
    if (files !== undefined) return;
    deps.reporter.info(`No ${cloud} resources to destroy.`);
    return;
  }
  const { root, environment, app } = deps.paths;
  const { region } = plan.target as { region?: string };
  const again = `opscrew destroy${await commandFlags(root, environment, app)}`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The infrastructure's state on this computer has resources of ${plan.app.name} (${environment}), and ${cloud} shows none of them${region === undefined ? "" : ` in ${region}`} to the credentials in this terminal. Nothing was destroyed.`,
    {
      hint: `Check in ${cloud}'s console that you are signed in to the ${wordFor(plan, "account")} the app runs in, then run \`${again}\` again. ${
        files === undefined
          ? `If all of it was deleted there by hand, delete ${plan.infra.dir}/terraform.tfstate: there is nothing left to destroy.`
          : `If all but the app's ${files.name} was deleted there by hand, \`${files.again}\` deletes that with its files. To keep the files, note that name, then delete ${plan.infra.dir}/terraform.tfstate: there is nothing else left to destroy.`
      }`,
    },
  );
}
