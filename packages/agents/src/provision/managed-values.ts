/**
 * The app's values on AWS, Azure and Google Cloud (issue #540): gathered as on a server (this
 * terminal, `.env` or a values file, a question, the record of the last run, generated ones), with
 * the addresses of the cloud's own database and cache, and written to the cloud's secret store after
 * the approved apply. Nothing of them is in the infrastructure's plan or state: the plan holds their
 * names, and says that OpsCrew sets the database user's password.
 *
 * A run that stops between the apply and the store is finished by the next one: a value that isn't
 * in OpsCrew's record of what it wrote is written again, and `DATABASE_URL` with the password first.
 */
import type {
  ManagedCloudAppServices,
  ManagedCloudConnector,
  ManagedCloudProviderDefinition,
  ManagedCloudSecretWrite,
} from "@opscrew/contracts";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import { isBuildValue, serviceUrlKind } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isClientExposedEnvName,
  isManagedCloudTarget,
  type ProjectFacts,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedAppEnv } from "../design/managed-php";
import {
  type AppEnvironment,
  appEnvText,
  assembleAppEnv,
  choosingSettingValue,
  splitSettingOf,
} from "../shared/app-env";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { writeManagedSecrets } from "../shared/managed-cloud";
import {
  atManagedAddress,
  MANAGED_APP_HOST,
  MANAGED_DATABASE,
  managedAddresses,
  managedAppServices,
  managedPlanServices,
  withManagedServices,
} from "../shared/managed-services";
import { type RecordedValues, readAppValues, writeAppValues } from "../values/record";
import { buildAppEnvironment } from "./secrets";
import type { ProvisionServices } from "./types";

/** One of the app's values, by its variable. */
export interface ManagedValue {
  readonly name: string;
  readonly value: string;
}

/** What a run would write, with the addresses of some outputs. */
interface ManagedChanges {
  /** The values to write whose addresses are known. */
  values: ManagedValue[];
  /** The variables whose address isn't known yet. */
  waiting: string[];
  /** The database user whose password OpsCrew sets first, or `true` before its name is known. */
  password?: { user: string; instance: string; password: string } | true;
}

/** The app's values for one provision. */
export interface ManagedValues {
  /** Every variable the app reads from the store, in the plan's order. */
  readonly names: readonly string[];
  /** The values the browser gets anyway, for the image's build. */
  readonly buildArgs: Readonly<Record<string, string>>;
  /** `recordOnly`: compared with OpsCrew's record alone, for settings the store doesn't hold. */
  changes(
    outputs: Readonly<Record<string, unknown>>,
    options?: { recordOnly?: boolean },
  ): Promise<ManagedChanges>;
  /** Keeps `written` as what the store holds. */
  record(written: readonly ManagedValue[]): Promise<void>;
  /** With a cache in the plan: the user's own Redis variables, which stay as they are, if any. */
  readonly ownRedis?: readonly string[];
  /** The infrastructure had a cache before this run, which `ownRedis` may name. */
  readonly cacheMade?: boolean;
  /** Whether the app gets the address of the cloud's cache, for {@link storeManagedValues}. */
  readonly cacheConnected?: boolean;
  /** All of the app's settings, for a host whose deploy workflow writes them there. */
  environment?(outputs: Readonly<Record<string, unknown>>): Promise<AppEnvironment>;
}

/** Why a cloud's store doesn't take the app's values, and what to do. */
export interface StoreRefusal {
  /** `SENTRY_DSN is longer than the 4 KB that …`. */
  text: string;
  hint: string;
}

/** The first of `values` longer than `bytes`, which `store` doesn't take. */
export function tooLong(
  values: readonly ManagedValue[],
  bytes: number,
  store: string,
  hint: string,
): StoreRefusal | undefined {
  const long = values.find(({ value }) => Buffer.byteLength(value) > bytes);
  return long === undefined
    ? undefined
    : { text: `${long.name} is longer than the ${bytes / 1024} KB that ${store} takes`, hint };
}

export interface GatherManagedValues {
  plan: DeployPlan;
  plugin: Pick<ManagedCloudProviderDefinition, "displayName" | "appServices">;
  connector: Pick<ManagedCloudConnector, "storedSecrets" | "earlierSecrets" | "readCachePassword">;
  region: string;
  /** The app's own address among the infrastructure's outputs, with its scheme. */
  appUrl: (outputs: Readonly<Record<string, unknown>>) => string | undefined;
  planOnly: boolean;
  /** The infrastructure already has a cache, so a Redis variable may name that one. */
  cacheMade?: boolean;
  /** What stops the store from taking `values`, naming the variable, never its value. */
  refuses?: (
    values: readonly ManagedValue[],
  ) => Promise<StoreRefusal | undefined> | StoreRefusal | undefined;
  /** The values go with a host's deploy instead of into a store, so an empty one is a value too. */
  host?: boolean;
  /**
   * How provision asks for values. Without it, `secrets` are written as they are: nothing is
   * gathered, asked or recorded.
   */
  services?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  secrets?: readonly ManagedValue[];
  /** The command to run again. */
  again: string;
}

/**
 * `values` for an app on a host at its cloud, whose settings go with its deploy as a server's do:
 * only the password of its cloud's database is left to set after the apply.
 */
export function hostValues(values: ManagedValues): ManagedValues {
  return {
    ...values,
    changes: async (outputs) => {
      const { password } = await values.changes(outputs, { recordOnly: true });
      return { values: [], waiting: [], ...(password === undefined ? {} : { password }) };
    },
    record: async () => undefined,
  };
}

/**
 * Stops a computer that would give the database of a host's app a password of its own, while the
 * running app has the one of another computer.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireDatabasePassword(
  deps: PhaseDeps,
  outputs: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { database } = managedAddresses(outputs);
  if (database === undefined || (await databasePassword(deps)) !== undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer doesn't have the password OpsCrew gave the app's database ${database.instance}. Nothing was changed.`,
    {
      hint: "Restore the recovery copy with `opscrew secrets restore`, or give the database a new password with `opscrew rotate database`, then run this again.",
    },
  );
}

/** The database's password as this computer keeps it, if it does. */
async function databasePassword(deps: PhaseDeps): Promise<string | undefined> {
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  return kept?.dbPassword ?? kept?.services?.[MANAGED_DATABASE]?.password;
}

/**
 * The app's variables whose value the store has, in the plan's order: what the last provision gave
 * the infrastructure's files, for a render that compares with them (drift). Without a connector
 * that can tell, the plan's secret variables.
 */
export async function managedStoreNames(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  connector: Pick<ManagedCloudConnector, "storedSecrets">,
  region: string,
): Promise<string[]> {
  if (connector.storedSecrets === undefined) {
    return plan.app.env.filter((variable) => variable.secret).map(({ name }) => name);
  }
  const names = storeVariables(plan).map(({ name }) => name);
  const stored = await connector.storedSecrets({
    region,
    appName: plan.app.name,
    environment: deps.paths.environment,
    names,
  });
  return names.filter((name) => stored.includes(name));
}

/** What the deploy workflow's build of the image needs beside the repository; empty without any. */
export function managedBuildInputs(
  plan: DeployPlan,
  values: Pick<ManagedValues, "buildArgs">,
): { dockerfile?: string; buildArgs?: Readonly<Record<string, string>> } {
  const { dockerfile } = plan.app;
  return {
    ...(dockerfile === "Dockerfile" ? {} : { dockerfile }),
    ...(Object.keys(values.buildArgs).length === 0 ? {} : { buildArgs: values.buildArgs }),
  };
}

/** The plan's variables the store holds: neither the build's, nor `PORT`, nor a plain setting. */
function storeVariables(plan: DeployPlan) {
  const settings = managedAppEnv(plan);
  return plan.app.env.filter(
    (variable) =>
      variable.name !== "PORT" &&
      !isBuildValue(variable) &&
      !Object.hasOwn(settings, variable.name),
  );
}

/** Exactly `secrets`, for a caller that has them. */
function givenValues(plan: DeployPlan, secrets: readonly ManagedValue[]): ManagedValues {
  const planned = plan.app.env.filter((variable) => variable.secret).map(({ name }) => name);
  return {
    names: [...new Set([...planned, ...secrets.map(({ name }) => name)])],
    buildArgs: {},
    changes: async () => ({ values: [...secrets], waiting: [] }),
    record: async () => undefined,
  };
}

/**
 * Gathers the app's values before anything is planned.
 * @throws OpsCrewError `INVALID_INPUT` when a value the app needs is neither given nor in the
 * store, naming each. Nothing was changed.
 */
export async function gatherManagedValues(
  deps: PhaseDeps,
  input: GatherManagedValues,
): Promise<ManagedValues> {
  const { plan, plugin, connector, region, services, planOnly } = input;
  if (services === undefined) return givenValues(plan, input.secrets ?? []);
  const { environment } = deps.paths;
  const facts = (
    await readOptionalArtifact("architecture", deps.paths.files.architecture).catch(() => undefined)
  )?.facts;
  const managed = managedAppServices(plugin, plan.target);
  const variables = storeVariables(plan);
  const stored = await connector.storedSecrets?.({
    region,
    appName: plan.app.name,
    environment,
    names: variables.map(({ name }) => name),
  });
  // What the running app still reads from where an earlier OpsCrew kept it moves with this run.
  const moving = new Map(
    stored === undefined
      ? []
      : (
          (await connector.earlierSecrets?.({
            region,
            appName: plan.app.name,
            environment,
            names: variables.map(({ name }) => name).filter((name) => !stored.includes(name)),
          })) ?? []
        )
          .filter(({ value }) => value !== "")
          .map(({ name, value }) => [name, value]),
  );
  const has = [...(stored ?? []), ...moving.keys()];
  // The store has the database's address and no password is here: another computer, or the user,
  // set it, so it stays. `opscrew rotate database` gives the database a password kept here.
  const databaseHeld =
    managed.database !== undefined &&
    (await databasePassword(deps)) === undefined &&
    has.some((name) => name === "DATABASE_URL" || splitSettingOf(name)?.service === "database");
  const record = await readAppValues(deps);
  const ownRedis =
    managed.cache === undefined || (await cacheChosen(deps, plan))
      ? []
      : redisVariables(plan, facts).filter(
          (name) => has.includes(name) || namesAnotherHost(record?.app[name]),
        );
  /** What the app gets the address of. */
  const connected: ManagedCloudAppServices = {
    ...(managed.database === undefined || databaseHeld ? {} : { database: managed.database }),
    ...(managed.cache === undefined || ownRedis.length > 0 ? {} : { cache: managed.cache }),
  };
  const full = withManagedServices(plan, managedPlanServices(connected, facts));
  // A plain variable of the terminal (HOME, NODE_ENV) is the terminal's, not the app's. The
  // settings that choose a service (Laravel's) choose the one that stays, too.
  const both = { services: managedPlanServices(managed, facts) };
  const given = Object.fromEntries(
    plan.app.env.flatMap(({ name, secret, source }) => {
      const value = deps.env[name];
      if (secret && value !== undefined && value !== "") return [[name, value]];
      const chooses =
        source === "derived" && !has.includes(name) && record?.app[name] === undefined
          ? choosingSettingValue(name, both)
          : undefined;
      return chooses === undefined ? [] : [[name, chooses]];
    }),
  );
  // A plan alone asks nothing: what is missing is said, and the run that applies stops for it.
  const assembled = await buildAppEnvironment(
    planOnly ? { ...deps, interactive: false } : deps,
    full,
    planOnly ? {} : services,
    MANAGED_APP_HOST,
    { store: { given, held: new Set(has), noEmpty: input.host !== true } },
  );
  const { missing = [], defaulted } = assembled;
  const held = (assembled.held ?? []).filter((name) => !moving.has(name));
  const moved = [...moving].filter(([name]) => assembled.held?.includes(name));
  if (missing.length > 0) {
    const one = missing.length === 1;
    const text = `${listText(missing)} ${one ? "has" : "have"} no value`;
    if (planOnly || stored === undefined) {
      deps.reporter.warn(
        `${text} here${stored === undefined ? `, and OpsCrew can't tell whether ${plugin.displayName} has ${one ? "it" : "them"}` : ""}. The app needs ${one ? "it" : "them"} to start.`,
      );
    } else {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${text}, and the app needs ${one ? "it" : "them"}. Nothing was changed.`,
        {
          hint: `Run \`${input.again}\` in a terminal to type ${one ? "it" : "them"} in, or put NAME=value lines in a file and name it in OPSCREW_APP_ENV_FILE. If the app can do without ${one ? "it" : "one"}, set \`optional: true\` on it under app.env in opscrew/plan.yaml.`,
        },
      );
    }
  }
  const refused = await input.refuses?.(
    [...Object.entries(assembled.values.app), ...moved]
      .filter(([name]) => variables.some((variable) => variable.name === name))
      .map(([name, value]) => ({ name, value })),
  );
  if (refused !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${refused.text}. Nothing was changed.`, {
      hint: refused.hint,
    });
  }
  if (ownRedis.length > 0) deps.reporter.warn(ownRedisText(ownRedis, input.cacheMade));
  // The user's own Redis has a sentence of its own.
  const staying = held.filter((name) => !ownRedis.includes(name));
  if (staying.length > 0) {
    const it = staying.length === 1 ? "it" : "them";
    deps.reporter.info(
      `${listText(staying)} ${staying.length === 1 ? "stays" : "stay"} as ${plugin.displayName} has ${it}: this computer has no value for ${it}.`,
    );
  }
  if (defaulted.length > 0) {
    deps.reporter.info(
      `${listText(defaulted)} ${defaulted.length === 1 ? "has" : "have"} no value, so the app uses the default in its code.`,
    );
  }

  const settings = managedAppEnv(plan);
  const planned = new Set(plan.app.env.map(({ name }) => name));
  const values = Object.entries(assembled.values.app).filter(
    ([name]) => name !== "PORT" && planned.has(name) && !Object.hasOwn(settings, name),
  );
  const rules = { managed: connected, ...(facts === undefined ? {} : { facts }) };
  const placed = async (
    list: readonly (readonly [string, string])[],
    outputs: Readonly<Record<string, unknown>>,
  ) => {
    const addresses = managedAddresses(outputs);
    const appUrl = input.appUrl(outputs);
    const { cache } = addresses;
    const cachePassword =
      typeof outputs.cache_instance === "string"
        ? await connector.readCachePassword?.({ region, instance: outputs.cache_instance })
        : undefined;
    const at = {
      ...addresses,
      ...(cache === undefined || cachePassword === undefined
        ? {}
        : { cache: { ...cache, password: cachePassword } }),
      ...(appUrl === undefined ? {} : { appUrl }),
    };
    return list.map(([name, value]) => ({
      name,
      value: atManagedAddress(name, value, at, rules),
    }));
  };
  const complete = async (outputs: Readonly<Record<string, unknown>>) => [
    ...(await placed(values, outputs)),
    // As they are: an address among them is where the user's own database is.
    ...moved.map(([name, value]) => ({ name, value })),
  ];
  // What is left out whatever the addresses are: a password the cloud's cache doesn't have.
  const without = new Set(
    connector.readCachePassword !== undefined
      ? []
      : (await complete({ cache_host: "cache", cache_port: "6379" }))
          .filter(({ value }) => value === null)
          .map(({ name }) => name),
  );
  const order = new Map(plan.app.env.map(({ name }, index) => [name, index]));
  const names = [
    ...[...values, ...moved].map(([name]) => name).filter((name) => !without.has(name)),
    ...held,
    ...missing,
  ].sort((a, b) => (order.get(a) ?? order.size) - (order.get(b) ?? order.size));

  const build = Object.entries(assembled.values.build);
  const isPublic = ([name]: [string, string]) =>
    isClientExposedEnvName(name) && !plan.app.env.some((v) => v.name === name && v.secret);
  const others = build.filter((entry) => !isPublic(entry)).map(([name]) => name);
  if (others.length > 0) {
    deps.reporter.warn(
      `${listText(others)} ${others.length === 1 ? "is" : "are"} read while the image is built, and the deploy workflow for ${plugin.displayName} passes only values that a browser gets anyway. Set ${others.length === 1 ? "it" : "them"} in your Dockerfile, or read ${others.length === 1 ? "it" : "them"} when the app starts.`,
    );
  }

  let recorded = await readAppValues(deps);
  const password = assembled.values.services[MANAGED_DATABASE]?.password;
  return {
    names,
    buildArgs: Object.fromEntries(build.filter(isPublic)),
    ...(ownRedis.length === 0 ? {} : { ownRedis }),
    ...(input.cacheMade === true ? { cacheMade: true } : {}),
    cacheConnected: connected.cache !== undefined,
    changes: async (outputs, { recordOnly = false } = {}) => {
      const changed = (await complete(outputs)).filter(
        // An address that isn't known yet is a change, whatever the record has, and so is a value
        // the store lost: a destroy took it, or someone deleted it.
        ({ name, value }) =>
          value !== null &&
          (value === undefined ||
            recorded?.app[name] !== value ||
            (!recordOnly && stored !== undefined && !stored.includes(name))),
      );
      // `DATABASE_URL`, or a framework's own setting for the password.
      const login =
        password !== undefined &&
        changed.some(({ name }) => assembled.values.app[name]?.includes(password) === true);
      const { database } = managedAddresses(outputs);
      return {
        values: changed.filter((one): one is ManagedValue => typeof one.value === "string"),
        waiting: changed.filter(({ value }) => value === undefined).map(({ name }) => name),
        ...(connected.database === undefined || !login || password === undefined
          ? {}
          : {
              password:
                database === undefined
                  ? true
                  : { user: database.user, instance: database.instance, password },
            }),
      };
    },
    record: async (written) => {
      recorded = await recordManagedValues(deps, plan, written, assembled.values.build);
    },
    environment: async (outputs) => {
      const app = Object.fromEntries(
        (await placed(Object.entries(assembled.values.app), outputs)).flatMap(({ name, value }) =>
          typeof value === "string" ? [[name, value]] : [],
        ),
      );
      return {
        ...assembled,
        appEnv: appEnvText(app),
        names: assembled.names.filter((name) => Object.hasOwn(app, name) || !planned.has(name)),
        values: { ...assembled.values, app },
      };
    },
  };
}

/** The app's variables with the address of a Redis: whole, or its host. */
function redisVariables(plan: DeployPlan, facts: ProjectFacts | undefined): string[] {
  const detected = facts?.services.find(({ kind }) => kind === "redis")?.variable;
  return plan.app.env
    .map(({ name }) => name)
    .filter((name) => {
      const split = splitSettingOf(name);
      return (
        name === detected ||
        serviceUrlKind(name) === "redis" ||
        (split?.service === "redis" && split.setting === "host")
      );
    });
}

/**
 * Whether a recorded `address` is of a machine elsewhere: a server's own container has a name
 * without a dot, and this computer's own is for development.
 */
function namesAnotherHost(address: string | undefined): boolean {
  if (address === undefined) return false;
  const host = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?([^:/?#]+)/i.exec(address)?.[1] ?? "";
  return host.includes(".") && !/^127\./.test(host);
}

/** The app has the cloud's cache already, or the user chose it (`--set cache.connect=true`). */
async function cacheChosen(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "target">,
): Promise<boolean> {
  const { target } = plan;
  if (isManagedCloudTarget(target) && target.components.cache?.config.connect === true) return true;
  return managedCacheConnected(deps);
}

/** Whether the app has the address of the cache OpsCrew made at its cloud. */
export async function managedCacheConnected(deps: Pick<PhaseDeps, "paths">): Promise<boolean> {
  const kept = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  return kept?.managedCache === true;
}

/** What the plan's cache means for an app with a Redis of the user's own. */
function ownRedisText(names: readonly string[], cacheMade = false): string {
  const one = names.length === 1;
  if (cacheMade) {
    return `${listText(names)} ${one ? "stays as it is" : "stay as they are"}. The app's infrastructure already has a cache, and OpsCrew can't tell whether the app uses that one or a Redis of your own. \`opscrew design --set cache.connect=true\` gives the app the address of the plan's cache.`;
  }
  return `${listText(names)} ${one ? "stays as it is" : "stay as they are"}: the app keeps the Redis it uses now, and nothing uses the plan's cache. \`opscrew design --set cache.connect=true\` moves the app to that cache, which starts empty: jobs and sessions in the old one aren't copied. To pay for no cache, remove target.components.cache from opscrew/plan.yaml.`;
}

/** What the apply's approval says of the values this run writes; nothing without any. */
export async function managedValuesText(
  values: ManagedValues,
  outputs: Readonly<Record<string, unknown>>,
  store: string,
): Promise<string> {
  const { values: known, waiting, password } = await values.changes(outputs);
  const names = [...known.map(({ name }) => name), ...waiting].sort();
  const steps = [
    ...(password === undefined
      ? []
      : [
          `sets a password of its own for the database's user${password === true ? "" : ` ${password.user}`}, which the cloud then no longer changes`,
        ]),
    ...(names.length === 0 ? [] : [`writes ${listText(names)} to ${store}`]),
  ];
  const own =
    values.ownRedis === undefined ? "" : ` ${ownRedisText(values.ownRedis, values.cacheMade)}`;
  return `${steps.length === 0 ? "" : ` After the apply, OpsCrew ${steps.join(", and ")}.`}${own}`;
}

/** Whether this run has anything to write. */
export async function hasManagedValues(
  values: ManagedValues,
  outputs: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const { values: known, waiting, password } = await values.changes(outputs);
  return known.length + waiting.length > 0 || password !== undefined;
}

/** Keeps `written` as what the cloud's store holds, beside what the record had. */
export async function recordManagedValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  written: readonly ManagedValue[],
  build?: Record<string, string>,
): Promise<RecordedValues> {
  const before = await readAppValues(deps);
  const record = {
    app: {
      ...before?.app,
      ...Object.fromEntries(written.map(({ name, value }) => [name, value])),
    },
    build: build ?? before?.build ?? {},
  };
  await writeAppValues(deps, plan, record);
  return record;
}

/**
 * Before the approved destroy: OpsCrew's record no longer says that the database has its password,
 * so the next provision sets it on the one it makes, whatever the store or the address say. The
 * password itself, and the user's own values, stay on this computer.
 */
export async function forgetDatabaseLogin(deps: PhaseDeps, plan: DeployPlan): Promise<void> {
  const [record, password] = await Promise.all([readAppValues(deps), databasePassword(deps)]);
  if (record === undefined || password === undefined) return;
  const app = Object.fromEntries(
    Object.entries(record.app).filter(([, value]) => !value.includes(password)),
  );
  await writeAppValues(deps, plan, { ...record, app });
}

/** The app's variables that say where its cloud's database is, with `password` for its user. */
export async function managedDatabaseValues(
  plan: DeployPlan,
  input: {
    managed: ManagedCloudAppServices;
    facts: ProjectFacts | undefined;
    outputs: Readonly<Record<string, unknown>>;
    password: string;
  },
): Promise<ManagedValue[]> {
  const { facts, outputs, password } = input;
  const { cache: _cache, ...managed } = input.managed;
  const services = managedPlanServices(managed, facts);
  const { values } = await assembleAppEnv({
    plan: withManagedServices(plan, services),
    previous: { dbPassword: password, services: { [MANAGED_DATABASE]: { password } } },
    store: { given: {}, held: new Set(plan.app.env.map(({ name }) => name)) },
  });
  const at = managedAddresses(outputs);
  const rules = { managed, ...(facts === undefined ? {} : { facts }) };
  return plan.app.env.flatMap(({ name }) => {
    const value = values.app[name];
    if (value === undefined) return [];
    const placed = atManagedAddress(name, value, at, rules);
    const database =
      splitSettingOf(name)?.service === "database" ||
      (placed !== value && value.includes(password));
    return database && typeof placed === "string" ? [{ name, value: placed }] : [];
  });
}

/** Where the app's values go at its cloud. */
export interface ManagedStore {
  provider: ManagedCloudProviderDefinition["id"];
  connector: Pick<
    ManagedCloudConnector,
    "verifyCredentials" | "writeSecrets" | "setDatabasePassword"
  >;
  region: string;
  /** The store in words: `Google Cloud's Secret Manager`. */
  store: string;
  /** The writes of these values at this cloud. */
  writes: (
    values: readonly ManagedValue[],
  ) => readonly ManagedCloudSecretWrite[] | Promise<readonly ManagedCloudSecretWrite[]>;
}

export interface StoreManagedValues extends ManagedStore {
  values: ManagedValues;
  /** The outputs of the apply that was just approved and done. */
  outputs: Readonly<Record<string, unknown>>;
  /** The approved plan's hash, and the audit entry's action. */
  hash: string;
  action: string;
  again: string;
}

/**
 * Sets the database user's password and writes the app's values, after the approved apply, then
 * keeps what it wrote in OpsCrew's record.
 * @returns the names in the store, as the connector gives them.
 * @throws OpsCrewError `COMMAND_FAILED` where it stopped; the next provision goes on from there.
 */
export async function storeManagedValues(
  deps: PhaseDeps,
  input: StoreManagedValues,
): Promise<readonly string[]> {
  const { values, outputs, connector, region, store, hash, again } = input;
  const { values: known, waiting, password } = await values.changes(outputs);
  // Before the first write: a run that stops after it knows that the address is OpsCrew's own.
  const connected = values.cacheConnected;
  if (connected !== undefined && connected !== (await managedCacheConnected(deps))) {
    await changeGenerated(deps, ({ managedCache: _before, ...rest }) =>
      connected ? { ...rest, managedCache: true } : rest,
    );
  }
  if (waiting.length > 0) {
    deps.reporter.warn(
      `OpsCrew doesn't know the address for ${listText(waiting)} yet, so it wrote no value. Run \`${again}\` again once the infrastructure is complete.`,
    );
  }
  if (typeof password === "object") {
    deps.redactor.addLiteral(password.password, "app-env");
    deps.reporter.step(`Setting the password of the database's user ${password.user}`);
    const audit = (decision: "allow" | "refused", detail: string) =>
      deps.audit.append({
        at: deps.clock.now().toISOString(),
        kind: "secret-set",
        actor: "opscrew",
        action: "database-password",
        target: hash,
        decision,
        detail,
      });
    try {
      if (connector.setDatabasePassword === undefined) {
        throw new Error("this version of the provider's package can't set it");
      }
      await connector.setDatabasePassword({ region, ...password });
    } catch (error) {
      const text = deps.redactor.redact(errorText(error).replace(/\.$/, ""));
      await audit("refused", `Stopped at ${password.user} of ${password.instance}: ${text}`);
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The infrastructure is applied, but OpsCrew could not set the password of the database's user ${password.user}: ${text}. It wrote none of the app's values, so the app can't connect yet.`,
        {
          hint: `Fix the cause, then run \`${again}\` again: it goes on from here and changes nothing else.`,
        },
      );
    }
    await audit("allow", `Set the password of ${password.user} of ${password.instance}`);
  }
  if (known.length === 0) return [];
  deps.reporter.step(
    `Writing ${known.length} of the app's values to ${store} (never in the infrastructure's state)`,
  );
  const written = await writeManagedSecrets(deps, {
    provider: input.provider,
    connector,
    region,
    store,
    writes: await input.writes(known),
    names: known.map(({ name }) => name),
    action: input.action,
    hash,
    detail: (done) => `Wrote ${done.length} secret(s) out-of-band: ${done.join(", ")}`,
    again,
  });
  await values.record(known);
  return written;
}
