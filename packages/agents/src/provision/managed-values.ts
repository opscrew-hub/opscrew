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
  PlanSummary,
} from "@opscrew/contracts";
import { canonicalJson, errorText, listText, OpsCrewError, upperFirst } from "@opscrew/core";
import { isStorageKeyName } from "@opscrew/detect";
import { isBuildValue, serviceUrlKind } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isClientExposedEnvName,
  isManagedCloudTarget,
  type ProjectFacts,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { managedAppEnv } from "../design/managed-php";
import { isServersAddress } from "../network/allocate";
import {
  type AppEnvironment,
  appEnvText,
  assembleAppEnv,
  choosingSettingValue,
  parseDotenv,
  splitSettingOf,
} from "../shared/app-env";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import {
  bucketSignIn,
  connectedBucket,
  isGoogleKeyVariable,
  isSharedGoogleKey,
  MANAGED_BUCKET,
  storageKeyVariables,
} from "../shared/cloud-bucket";
import { makesDatabase, replacesDatabase } from "../shared/cloud-data";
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
import { readValuesFile } from "../shared/values-file";
import { type RecordedValues, readAppValues, writeAppValues } from "../values/record";
import {
  type RunningVariables,
  removedVariablesText,
  replacedVariablesText,
} from "./running-variables";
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
  /** The addresses of the cloud's database, cache and bucket that change with a host's next deploy. */
  deployed?: string[];
}

/** A database or cache of the plan's at the app's cloud. */
type ManagedService = "database" | "cache";

/** A database or Redis the app keeps instead of the plan's. */
interface OwnService {
  service: ManagedService;
  /** The app's variables with its address. */
  names: readonly string[];
  /** Its host, where this computer knows the address. */
  host?: string;
  /** Only this terminal says so. */
  typed?: true;
  /** The running app has another address than the one that stays. */
  moves?: true;
}

/** A database or Redis the app leaves for the plan's, as the user chose. */
type LeftService = Pick<OwnService, "service" | "names" | "host">;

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
  /**
   * After the approval and before the apply, which may delete the service that alone has them: keeps
   * the values that move from it on this computer, for the run after one that stops halfway.
   */
  keep(): Promise<void>;
  /**
   * The values the running app has already, for an app that leaves where they are: after
   * {@link keep}, they can go to the new store before the apply takes the old one.
   */
  current?(): Promise<ManagedValue[]>;
  /** Keeps `written` as what the store holds. */
  record(written: readonly ManagedValue[]): Promise<void>;
  /** The services of the plan whose place one of the user's own keeps. */
  readonly own?: readonly OwnService[];
  /** Of the plan's services: whether the app gets its address, for {@link storeManagedValues}. */
  readonly connected?: Readonly<Partial<Record<ManagedService, boolean>>>;
  /**
   * Before the approval, with the plan's changes: where they make the app's database, for the first
   * time or anew, OpsCrew sets its password on it, whatever the record says of the one before. The
   * record on this computer changes with `keep`, so the next run finishes one that stops halfway.
   * A run that only plans says instead why the apply would stop.
   * @throws OpsCrewError `PHASE_PRECONDITION` when only the cloud's store has the password.
   */
  newDatabase?(changes: PlanSummary["changes"]): void;
  /** What else the approval says of the app's values. */
  readonly notes?: readonly string[];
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

/** A store, or a server, that the app's values leave. */
export interface LeftPlace {
  /** What it has, as far as OpsCrew can read it. */
  values: readonly ManagedValue[];
  /** Both in a sentence: `SSM Parameter Store`. */
  from: string;
  to: string;
  /** What becomes of the old place. */
  after: string;
  /** Only this computer's record can say what it has. */
  server?: true;
  /** `values` win, but the app may have newer ones. */
  unsure?: true;
  /** The app runs nowhere: the record wins, and `values`, which may be older, fill what it lacks. */
  fills?: true;
}

export interface GatherManagedValues {
  plan: DeployPlan;
  plugin: Pick<ManagedCloudProviderDefinition, "displayName" | "appServices">;
  connector: Pick<ManagedCloudConnector, "storedSecrets" | "earlierSecrets" | "readCachePassword">;
  region: string;
  /**
   * The outputs of the earlier apply: they say whether the app may use the plan's own database or
   * cache already.
   */
  outputs?: Readonly<Record<string, unknown>>;
  /**
   * Whether the running app may have settings among `names` that neither the store nor this
   * computer's record can say: the plan's database or cache then waits until the user says which
   * one the app uses.
   */
  unread?: (names: readonly string[]) => Promise<boolean>;
  /**
   * Where the app has its values now, when they go elsewhere with this run: all of them go, whatever
   * the new store has from before.
   */
  leaves?: LeftPlace;
  /**
   * The state's addresses. With one, or an output, an apply came before, so the app may have values
   * that nothing here knows: the approval then says where each one it gets came from, unless that is
   * sure to be what the app uses.
   */
  held?: readonly string[];
  /**
   * What says that the running app has `names` where nothing here can read them. Without a record on
   * this computer, provision then stops instead of making up another value for one.
   */
  unreadable?: (names: readonly string[]) => string;
  /** Where the app runs now, for the values that are only there. */
  runs?: { computeKind: string; workers?: readonly string[] };
  /** What it has there: none of the plan's variables may get lost, or replaced without a word. */
  running?: RunningVariables | undefined;
  /**
   * The app runs on a server of the state's. With neither this nor `runs` after an apply, someone
   * deleted the service, or that apply stopped halfway: what was set there by hand is gone.
   */
  server?: boolean;
  /** What the next deploy replaces where the app runs, when OpsCrew can't see what that has. */
  replaced?: string;
  /** The app's own address among the infrastructure's outputs, with its scheme. */
  appUrl: (outputs: Readonly<Record<string, unknown>>) => string | undefined;
  planOnly: boolean;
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
      const { password, deployed } = await values.changes(outputs, { recordOnly: true });
      return {
        values: [],
        waiting: [],
        ...(password === undefined ? {} : { password }),
        ...(deployed === undefined ? {} : { deployed }),
      };
    },
    record: async () => undefined,
  };
}

/** Without a domain now, one there is OpsCrew's own, with the domain before. */
const FORMER_DOMAIN = "DEFAULT_URI";

/**
 * Records `values`, which the running app has, as the app's. What this computer generated for one
 * of them goes: from then on that says which of the recorded values OpsCrew made up itself.
 */
async function takeOver(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: readonly ManagedValue[],
): Promise<RecordedValues | undefined> {
  if (values.length === 0) return readAppValues(deps);
  const record = await recordManagedValues(deps, plan, values);
  const names = new Set(values.map(({ name }) => name));
  const { env = {} } = (await generatedValues(deps)) ?? {};
  if (Object.keys(env).some((name) => names.has(name))) {
    await changeGenerated(deps, (kept) => ({
      ...kept,
      env: Object.fromEntries(Object.entries(env).filter(([name]) => !names.has(name))),
    }));
  }
  return record;
}

const generatedValues = (deps: Pick<PhaseDeps, "paths">) =>
  readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);

/**
 * Stops a computer that would give the database of a host's app a password of its own, while the
 * running app has the one of another computer.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
async function requireDatabasePassword(
  deps: PhaseDeps,
  outputs: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { database } = managedAddresses(outputs);
  if (database === undefined || (await databasePassword(deps)) !== undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer doesn't have the password OpsCrew gave the app's database ${database.instance}. Nothing was changed.`,
    {
      hint: "Restore the recovery copy with `opscrew secrets restore`, or give the database a new password with `opscrew rotate database`, then run this again. If the app uses a database of your own, set DATABASE_URL to its address in this terminal instead.",
    },
  );
}

/** Keeps `password` as the database's, where provision reads it. */
export function keepDatabasePassword(
  deps: PhaseDeps,
  engine: "postgres" | "mysql" | "mongodb",
  password: string,
): Promise<void> {
  return changeGenerated(deps, (values) =>
    engine === "postgres"
      ? { ...values, dbPassword: password }
      : {
          ...values,
          services: {
            ...values.services,
            [MANAGED_DATABASE]: { ...values.services?.[MANAGED_DATABASE], password },
          },
        },
  );
}

/** Whether this computer gathered the app's values before: it has a record, or generated some. */
export async function hasGatheredValues(deps: PhaseDeps): Promise<boolean> {
  const kept = await generatedValues(deps);
  return (
    kept?.env !== undefined ||
    (await databasePassword(deps)) !== undefined ||
    (await readAppValues(deps)) !== undefined
  );
}

/** The database's password as this computer keeps it, if it does. */
export async function databasePassword(
  deps: Pick<PhaseDeps, "paths">,
): Promise<string | undefined> {
  const kept = await generatedValues(deps);
  return kept?.dbPassword ?? kept?.services?.[MANAGED_DATABASE]?.password;
}

/**
 * The database's cluster-master / admin password as this computer keeps it (used when the database
 * separates its cluster master login from the ADR 0037 `app_runtime` login, e.g. Aurora PG),
 * falling back to {@link databasePassword} when no separate admin password is stored.
 */
export async function databaseAdminPassword(
  deps: Pick<PhaseDeps, "paths">,
): Promise<string | undefined> {
  const kept = await generatedValues(deps);
  return kept?.services?.["database-admin"]?.password ?? databasePassword(deps);
}

/** The password of `app_owner`, where this computer keeps one (ADR 0037, a cloud's database). */
export async function databaseOwnerPassword(
  deps: Pick<PhaseDeps, "paths">,
): Promise<string | undefined> {
  return (await generatedValues(deps))?.services?.["database-owner"]?.password;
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
export function storeVariables(plan: DeployPlan) {
  const settings = managedAppEnv(plan);
  return plan.app.env.filter(
    (variable) =>
      variable.name !== "PORT" &&
      !isBuildValue(variable) &&
      !Object.hasOwn(settings, variable.name),
  );
}

/** The variables that the values file of a script gives. */
async function valuesFileNames(deps: PhaseDeps): Promise<ReadonlySet<string>> {
  const named = deps.interactive ? undefined : deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if (!named) return new Set();
  const text = await readValuesFile(deps, named, {
    from: "script",
    stopped: "Nothing was changed.",
  });
  return new Set(parseDotenv(text ?? "").keys());
}

/**
 * The plan's variables of the store that this computer has no value for: neither its record, nor
 * the terminal, nor a script's values file.
 */
export async function lackingVariables(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<ReturnType<typeof storeVariables>> {
  const { app = {} } = (await readAppValues(deps)) ?? {};
  const { env = {} } = (await generatedValues(deps)) ?? {};
  const file = await valuesFileNames(deps);
  return storeVariables(plan).filter(
    ({ name, secret }) =>
      app[name] === undefined &&
      env[name] === undefined &&
      !file.has(name) &&
      !(secret && deps.env[name]),
  );
}

/**
 * Stops a computer without a record that would make up a value the running app has another of.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each; nothing changed.
 */
async function requireRecord(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { has: readonly string[]; text: (names: readonly string[]) => string; again: string },
): Promise<void> {
  if (await hasGatheredValues(deps)) return;
  const file = await valuesFileNames(deps);
  const names = plan.app.env
    .filter(
      ({ name, secret, source }) =>
        source === "generated" &&
        !input.has.includes(name) &&
        !file.has(name) &&
        !(secret && deps.env[name]),
    )
    .map(({ name }) => name);
  if (names.length === 0) return;
  const one = names.length === 1;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${input.text(names)}, and this computer has no record of the app's values: OpsCrew would give the app ${one ? "a new one" : "new ones"}. Nothing was changed.`,
    {
      hint: `Bring the record here with \`opscrew secrets restore\`, or run \`${input.again}\` on the computer that has it. Or set ${listText(names)} to the app's own ${one ? "value" : "values"} in this terminal.`,
    },
  );
}

/** Exactly `secrets`, for a caller that has them. */
function givenValues(plan: DeployPlan, secrets: readonly ManagedValue[]): ManagedValues {
  const planned = plan.app.env.filter((variable) => variable.secret).map(({ name }) => name);
  return {
    names: [...new Set([...planned, ...secrets.map(({ name }) => name)])],
    buildArgs: {},
    changes: async () => ({ values: [...secrets], waiting: [] }),
    keep: async () => undefined,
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
  const facts = await readFacts(deps);
  const managed = managedAppServices(plugin, plan.target);
  const variables = storeVariables(plan);
  const { leaves } = input;
  // The bucket's key: `gcp/file-key.ts` makes and writes it, and this computer never keeps it.
  const key = storageKeyVariables(plan);
  const keyNames = new Set([...(key?.ids ?? []), ...(key?.secrets ?? [])]);
  // Out-of-band managed email variables (declared per cloud in `CloudFacts.managedEmail`) are
  // derived and written directly to the secret store after apply, never prompted from the user.
  const emailManagedNames = isManagedCloudTarget(plan.target)
    ? (cloudFacts(plan.target.provider).managedEmail(plan.target)?.envNames ?? [])
    : [];
  const emailNames = new Set(
    emailManagedNames.filter((name) => plan.app.env.some((v) => v.name === name)),
  );
  // The key of a bucket that the app no longer signs in to isn't one of the app's own values.
  const former = (name: string) =>
    key === undefined && input.outputs?.files_key_account !== undefined && isStorageKeyName(name);
  // What a new store has from before isn't what the app has now.
  const inStore =
    leaves === undefined
      ? await connector.storedSecrets?.({
          region,
          appName: plan.app.name,
          environment,
          names: variables.map(({ name }) => name),
        })
      : [];
  const stored = inStore?.filter((name) => !former(name));
  const record = await readAppValues(deps);
  const carried = new Map(
    (leaves?.values ?? [])
      .filter(
        ({ name, value }) =>
          value !== "" &&
          name !== FORMER_DOMAIN &&
          variables.some((one) => one.name === name) &&
          (leaves?.fills !== true || record?.app[name] === undefined),
      )
      .map(({ name, value }) => [name, value]),
  );
  // What only the running app has moves with this run: from the store it leaves, set there by hand,
  // or where an earlier OpsCrew kept it.
  const moving = new Map([
    ...(stored === undefined
      ? []
      : (
          (await connector.earlierSecrets?.({
            region,
            appName: plan.app.name,
            environment,
            ...input.runs,
            names: variables
              .map(({ name }) => name)
              .filter(
                (name) => !stored.includes(name) && !carried.has(name) && name !== FORMER_DOMAIN,
              ),
          })) ?? []
        )
          .filter(({ value }) => value !== "")
          .map(({ name, value }): [string, string] => [name, value])),
    ...carried,
  ]);
  const has = [...new Set([...(stored ?? []), ...moving.keys()])];
  // What the running app has wins over this computer's. So does the store's for a value OpsCrew
  // generates, unless the record says that the store has this computer's own.
  const { env: generated = {} } = (await generatedValues(deps)) ?? {};
  const stays = new Set([
    ...moving.keys(),
    ...plan.app.env
      .filter(({ name, source }) => source === "generated" && stored?.includes(name) === true)
      .map(({ name }) => name)
      .filter((name) => generated[name] === undefined || generated[name] !== record?.app[name]),
  ]);
  const variablesOf = await filledVariables(plan, managed, facts);
  const running = input.running?.names ?? [];
  const { own: owned, leaving } = await ownServices(deps, {
    plan,
    variables: variablesOf,
    has,
    known: (name) => moving.get(name) ?? record?.app[name],
    unread: async (names) =>
      names.some((name) => running.includes(name)) || (await input.unread?.(names)) === true,
    outputs: input.outputs ?? {},
    again: input.again,
    restorable: input.host === true || input.unreadable !== undefined,
  });
  const own = owned.map((one) =>
    one.names.some((name) => input.running?.replaced.includes(name) && !deps.env[name])
      ? { ...one, moves: true as const }
      : one,
  );
  const keeps = (service: ManagedService) => own.some((one) => one.service === service);
  if (input.host === true && managed.database !== undefined && !keeps("database")) {
    await requireDatabasePassword(deps, input.outputs ?? {});
  }
  if (input.unreadable !== undefined) {
    await requireRecord(deps, plan, { has, text: input.unreadable, again: input.again });
  }
  /** What the app gets the address of. */
  const connected: ManagedCloudAppServices = {
    ...(managed.database === undefined || keeps("database") ? {} : { database: managed.database }),
    ...(managed.cache === undefined || keeps("cache") ? {} : { cache: managed.cache }),
  };
  /** The settings of a database or Redis the terminal names, where nothing else can say. */
  const ofOwn = new Set(own.flatMap((one) => (one.typed ? variablesOf[one.service] : [])));
  const needless = needlessNames(plan, facts, {
    own: own.flatMap(({ service }) => variablesOf[service]),
    has: (name) =>
      has.includes(name) ||
      running.includes(name) ||
      record?.app[name] !== undefined ||
      Boolean(deps.env[name]),
  });
  const asked = {
    ...plan.app,
    env: plan.app.env.filter(({ name }) => !needless.has(name) && !emailNames.has(name)),
  };
  const full = withManagedServices({ ...plan, app: asked }, managedPlanServices(connected, facts));
  // A plain variable of the terminal (HOME, NODE_ENV) is the terminal's, not the app's. The
  // settings that choose a service (Laravel's) choose the one that stays, too.
  const both = { services: managedPlanServices(managed, facts) };
  const preset = Object.fromEntries(
    plan.app.env.flatMap(({ name, secret, source }) => {
      const value = deps.env[name];
      if ((secret || ofOwn.has(name)) && value !== undefined && value !== "") {
        return [[name, value]];
      }
      const chooses =
        source === "derived" && !has.includes(name) && record?.app[name] === undefined
          ? choosingSettingValue(name, both)
          : undefined;
      return chooses === undefined ? [] : [[name, chooses]];
    }),
  );
  // A plan alone asks nothing: what is missing is said, and the run that applies stops for it.
  const built = await buildAppEnvironment(
    planOnly ? { ...deps, interactive: false } : deps,
    full,
    planOnly ? {} : services,
    MANAGED_APP_HOST,
    { store: { given: preset, held: new Set(has), stays, noEmpty: input.host !== true } },
  );
  // Another computer gave the database a new password since this one wrote its own there.
  const rotated =
    connected.database === undefined
      ? undefined
      : rotatedPassword(built, {
          names: variablesOf.database,
          carried,
          record: record?.app ?? {},
        });
  if (rotated !== undefined) deps.redactor.addLiteral(rotated, "app-env");
  const assembled =
    rotated === undefined ? built : withPassword(built, variablesOf.database, rotated);
  const { defaulted } = assembled;
  const given = new Set([
    ...Object.keys(assembled.values.app),
    ...Object.keys(assembled.values.build),
    ...(assembled.held ?? []),
  ]);
  const missing = [
    ...new Set([
      ...(assembled.missing ?? []),
      // The app has it now, and would start without it.
      ...running.filter((name) => !given.has(name)),
    ]),
  ];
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
  for (const one of own) deps.reporter.warn(ownText(one, input.outputs ?? {}));
  const left = await leftText(deps, managed, { ...record?.app, ...assembled.values.app });
  // What the running app has, and OpsCrew gives it another value for: never without a word.
  const said = new Set([...own, ...leaving].flatMap((one) => one.names));
  const gives = (name: string) => {
    const value = assembled.values.app[name];
    if (value === undefined || stored?.includes(name) === true || said.has(name)) return false;
    if (keyNames.has(name)) return true;
    return moving.has(name)
      ? moving.get(name) !== value
      : plan.app.env.some((variable) => variable.name === name && variable.source !== "user");
  };
  const others = new Set([...(input.running?.replaced ?? []), ...running.filter(gives)]);
  const file = await valuesFileNames(deps);
  const before = (input.held ?? []).length > 0 || Object.keys(input.outputs ?? {}).length > 0;
  const gone = before && input.runs === undefined && input.server !== true;
  const sources = valueSources(
    variables.filter(
      ({ name, secret }) => !said.has(name) && !file.has(name) && !(secret && deps.env[name]),
    ),
    {
      before,
      host: input.host === true,
      leaves,
      stored,
      moving,
      record: record?.app ?? {},
      app: assembled.values.app,
      password: assembled.values.services[MANAGED_DATABASE]?.password,
      cloud: plugin.displayName,
    },
  );
  const made = sources.filter(({ from }) => from === "made").map(({ name }) => name);
  // On a server only the record says what the app has: here it says nothing of these either. The
  // deploys of a server that stays give it no more than this one does.
  const without =
    input.unreadable !== undefined &&
    (made.length > 0 || record === undefined || input.host !== true)
      ? defaulted
      : [];
  const sourceNotes = [
    ...madeText(made, input.again),
    ...withoutText(without, input.again),
    ...sourcesText(sources, input.again),
  ];
  const notes = [
    ...(leaves === undefined
      ? []
      : leftPlaceText(plan, leaves, {
          moved: moved.map(([name]) => name).filter((name) => carried.has(name)),
          again: input.again,
        })),
    ...leaving.map(leavingText),
    ...(input.running === undefined
      ? []
      : [
          ...replacedVariablesText(
            plan,
            input.running,
            // One this terminal gives is the user's choice already.
            [...others]
              .filter((name) => !deps.env[name] || deps.env[name] !== assembled.values.app[name])
              .sort(),
            input.again,
          ),
          ...removedVariablesText(input.running),
        ]),
    ...(gone
      ? goneText(
          plan.app.env
            .filter(({ name, source }) => {
              const known = has.includes(name) || record?.app[name] !== undefined;
              const fresh =
                assembled.values.app[name] !== undefined &&
                source !== "user" &&
                !(source === "generated" && made.includes(name));
              return (
                !known &&
                !said.has(name) &&
                !without.includes(name) &&
                !deps.env[name] &&
                variables.some((one) => one.name === name) &&
                (fresh || defaulted.includes(name))
              );
            })
            .map(({ name }) => name),
          input.again,
        )
      : []),
    ...sourceNotes,
    ...(left === undefined ? [] : [left]),
    ...(input.replaced === undefined ? [] : [replacedText(input.replaced, defaulted)]),
  ];
  for (const note of notes) deps.reporter.warn(note);
  // The user's own database and Redis have a sentence of their own.
  const staying = held.filter((name) => !own.some(({ names }) => names.includes(name)));
  if (staying.length > 0) {
    const it = staying.length === 1 ? "it" : "them";
    deps.reporter.info(
      `${listText(staying)} ${staying.length === 1 ? "stays" : "stay"} as ${plugin.displayName} has ${it}.`,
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
    ([name]) =>
      name !== "PORT" &&
      !keyNames.has(name) &&
      !emailNames.has(name) &&
      planned.has(name) &&
      !Object.hasOwn(settings, name),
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
  const unset = new Set(
    connector.readCachePassword !== undefined
      ? []
      : (await complete({ cache_host: "cache", cache_port: "6379" }))
          .filter(({ value }) => value === null)
          .map(({ name }) => name),
  );
  const order = new Map(plan.app.env.map(({ name }, index) => [name, index]));
  const names = [
    ...[...values, ...moved].map(([name]) => name).filter((name) => !unset.has(name)),
    ...held,
    ...missing,
    ...keyNames,
    ...emailNames,
  ].sort((a, b) => (order.get(a) ?? order.size) - (order.get(b) ?? order.size));

  const build = Object.entries(assembled.values.build);
  const isPublic = ([name]: [string, string]) =>
    isClientExposedEnvName(name) && !plan.app.env.some((v) => v.name === name && v.secret);
  const inBuild = build.filter((entry) => !isPublic(entry)).map(([name]) => name);
  if (inBuild.length > 0) {
    deps.reporter.warn(
      `${listText(inBuild)} ${inBuild.length === 1 ? "is" : "are"} read while the image is built, and the deploy workflow for ${plugin.displayName} passes only values that a browser gets anyway. Set ${inBuild.length === 1 ? "it" : "them"} in your Dockerfile, or read ${inBuild.length === 1 ? "it" : "them"} when the app starts.`,
    );
  }

  if (ofOwn.size > 0) {
    // The terminal alone says it: a run that only plans, or stops before the store has it, must
    // not forget it. The record is this computer's own, beside OpsCrew's other secrets.
    const typed = Object.entries(assembled.values.app).filter(([name]) => ofOwn.has(name));
    await recordManagedValues(
      deps,
      plan,
      typed.map(([name, value]) => ({ name, value })),
    );
  }
  let recorded = await readAppValues(deps);
  const connects = new Set(
    (["database", "cache"] as const).flatMap((service) =>
      connected[service] === undefined ? [] : variablesOf[service],
    ),
  );
  for (const [name, value] of values) if (value === MANAGED_BUCKET) connects.add(name);
  const password = assembled.values.services[MANAGED_DATABASE]?.password;
  let renewed = false;
  return {
    names,
    buildArgs: Object.fromEntries(build.filter(isPublic)),
    ...(own.length === 0 ? {} : { own }),
    connected: {
      ...(managed.database === undefined ? {} : { database: connected.database !== undefined }),
      ...(managed.cache === undefined ? {} : { cache: connected.cache !== undefined }),
    },
    ...(notes.length === 0 ? {} : { notes }),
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
      const deployed = changed.map(({ name }) => name).filter((name) => connects.has(name));
      return {
        ...(input.host === true && deployed.length > 0 ? { deployed } : {}),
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
    newDatabase: (changes) => {
      if (!makesDatabase(changes)) return;
      // An address this computer can't tell from the one of the database that goes.
      const plans = managedAddresses(input.outputs ?? {}).database?.host.toLowerCase();
      const unsure = replacesDatabase(changes)
        ? own.find(
            ({ service, host }) => service === "database" && (host === undefined || host === plans),
          )
        : undefined;
      if (connected.database === undefined && unsure === undefined) return;
      const there = unsure?.names ?? held.filter((name) => variablesOf.database.includes(name));
      if (there.length > 0) {
        const names = listText(there);
        const stop = new OpsCrewError(
          "PHASE_PRECONDITION",
          `This plan makes the app's database anew, and this computer doesn't know the password in ${names} at ${plugin.displayName}, so the app couldn't sign in to the new one. Nothing was changed.`,
          {
            hint: `Bring OpsCrew's values here with \`opscrew secrets restore\`, or use the computer that set the app up. If the app uses a database of your own, set ${names} to its address in this terminal. Then run \`${input.again}\` again.`,
          },
        );
        if (!planOnly) throw stop;
        deps.reporter.warn(`${stop.message} ${stop.hint}`);
        return;
      }
      if (password === undefined) return;
      renewed = true;
      if (recorded !== undefined) recorded = withoutLogin(recorded, password);
    },
    keep: async () => {
      if (rotated !== undefined && connected.database !== undefined) {
        await keepDatabasePassword(deps, connected.database.engine, rotated);
      }
      if (renewed) await forgetDatabaseLogin(deps, plan);
      const values = moved.map(([name, value]) => ({ name, value }));
      recorded = await takeOver(deps, plan, values);
    },
    current: async () =>
      names.flatMap((name) => {
        const value = moving.get(name) ?? recorded?.app[name];
        return value === undefined ? [] : [{ name, value }];
      }),
    record: async (written) => {
      recorded = await recordManagedValues(deps, plan, written, assembled.values.build);
    },
    environment: async (outputs) => {
      const app = Object.fromEntries([
        ...(await placed(Object.entries(assembled.values.app), outputs)).flatMap(
          ({ name, value }) => (typeof value === "string" ? [[name, value]] : []),
        ),
        ...moved,
      ]);
      return {
        ...assembled,
        ...(sourceNotes.length === 0 ? {} : { notes: sourceNotes }),
        appEnv: appEnvText(app),
        names: [...new Set([...assembled.names, ...moved.map(([name]) => name)])]
          .filter((name) => Object.hasOwn(app, name) || !planned.has(name))
          .sort(),
        values: { ...assembled.values, app },
      };
    },
  };
}

/** The password in the value of the variable `name`: a URL's, or the framework's own setting. */
function passwordIn(name: string, value: string): string | undefined {
  const split = splitSettingOf(name);
  if (split?.service === "database") return split.setting === "password" ? value : undefined;
  const found = /^[a-z][a-z0-9+.-]*:\/\/[^:@/]*:([^@/]+)@/i.exec(value)?.[1];
  try {
    return found === undefined ? undefined : decodeURIComponent(found);
  } catch {
    return undefined;
  }
}

/**
 * The database's password that the app has in `carried`, when it isn't this computer's: the record
 * says that this computer's was there before, so another one changed it since.
 */
function rotatedPassword(
  { values }: Pick<AppEnvironment, "values">,
  input: {
    names: readonly string[];
    carried: ReadonlyMap<string, string>;
    record: Readonly<Record<string, string>>;
  },
): string | undefined {
  const { names, carried, record } = input;
  const mine = values.services[MANAGED_DATABASE]?.password;
  if (mine === undefined || !names.some((name) => record[name]?.includes(mine))) return undefined;
  const [theirs] = names.flatMap((name) => passwordIn(name, carried.get(name) ?? "") || []);
  return theirs === mine ? undefined : theirs;
}

/** `environment` with `password` as its database's, in the variables `names`. */
function withPassword(
  environment: AppEnvironment,
  names: readonly string[],
  password: string,
): AppEnvironment {
  const { values } = environment;
  const service = values.services[MANAGED_DATABASE];
  const mine = service?.password ?? password;
  const app = Object.entries(values.app).map(([name, value]) => [
    name,
    !names.includes(name)
      ? value
      : value.replaceAll(mine, value === mine ? password : encodeURIComponent(password)),
  ]);
  const services = { ...values.services, [MANAGED_DATABASE]: { ...service, password } };
  return { ...environment, values: { ...values, app: Object.fromEntries(app), services } };
}

/** Where a value that the app gets came from, when that isn't sure to be the one it uses now. */
interface ValueSource {
  name: string;
  /** What the approval calls it; `made` by OpsCrew now. */
  from: string;
  /** What has another one. */
  other?: string;
  /** The app reads it there now. */
  sure: boolean;
}

const RECORD = "this computer's record";

/**
 * The one place that says, for each of `variables`, whether the app gets the value it uses now.
 * Only the store that the app reads is sure of that: this computer's record may be older, and so
 * may a store that nothing reads now. A value that only OpsCrew's own run has is a new one. Left
 * out are the values that are sure, or that the record and the store agree on.
 */
function valueSources(
  variables: DeployPlan["app"]["env"],
  input: {
    before: boolean;
    host: boolean;
    leaves: LeftPlace | undefined;
    stored: readonly string[] | undefined;
    /** What the app gets from where it is now. */
    moving: ReadonlyMap<string, string>;
    record: Readonly<Record<string, string>>;
    /** What the app gets from this computer. */
    app: Readonly<Record<string, string>>;
    /** The database's password, as this computer has it. */
    password: string | undefined;
    cloud: string;
  },
): ValueSource[] {
  const { leaves, stored, moving, record, app, password } = input;
  if (!input.before) return [];
  const store = leaves?.from ?? input.cloud;
  const there = new Map(leaves?.values.map(({ name, value }) => [name, value]));
  return variables.flatMap(({ name, source }): ValueSource[] => {
    const mine = record[name];
    const theirs = moving.get(name) ?? (there.get(name) || undefined);
    // The database's password, as another computer rotated it, is this one's before the record says.
    const login = password !== undefined && app[name]?.includes(password) === true;
    const same = mine === theirs || (login && theirs?.includes(password) === true);
    const differ = mine !== undefined && theirs !== undefined && !same;
    if (theirs !== undefined && (leaves?.fills !== true || mine === undefined)) {
      const sure = leaves?.unsure !== true && leaves?.fills !== true;
      if (differ) return [{ name, from: store, other: RECORD, sure }];
      return sure || mine !== undefined ? [] : [{ name, from: store, sure }];
    }
    const value = app[name];
    // Without a value here it stays as the store has it, or the app goes without.
    if (value === undefined || stored?.includes(name) === true) return [];
    if (mine === undefined) {
      return source === "generated" || login ? [{ name, from: "made", sure: false }] : [];
    }
    // One of the user's own that differs is what they just gave.
    // Any other that differs is one OpsCrew works out, such as the app's address, as it is now.
    if (value !== mine && (source === "user" || !login)) return [];
    if (differ) return [{ name, from: RECORD, other: store, sure: false }];
    // A server that stays: each of its deploys gives it the record's.
    const alone =
      theirs === undefined && (leaves !== undefined || (!input.host && stored !== undefined));
    return alone ? [{ name, from: RECORD, sure: false }] : [];
  });
}

const bringRecord = (again: string) =>
  `If the app already has one, bring the record first: run \`opscrew secrets restore\` here, or \`${again}\` on the computer that has it.`;

/** What the approval says of the values that OpsCrew makes for an app that was there before. */
function madeText(names: readonly string[], again: string): string[] {
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [
    `OpsCrew makes ${listText(names)}: ${one ? "a new value" : "new values"}, since neither this computer's record nor a store it can read has ${one ? "one" : "them"}. ${bringRecord(again)}`,
  ];
}

/** The same of the values that the app then goes without. */
function withoutText(names: readonly string[], again: string): string[] {
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [
    `${listText(names)} ${one ? "has" : "have"} no value here, so the app uses the default in its code. ${bringRecord(again)}`,
  ];
}

/** The same of the other values, by where they came from. */
function sourcesText(sources: readonly ValueSource[], again: string): string[] {
  const groups = new Map<string, ValueSource[]>();
  for (const one of sources) {
    if (one.from === "made") continue;
    const key = JSON.stringify([one.from, one.other, one.sure]);
    groups.set(key, [...(groups.get(key) ?? []), one]);
  }
  return [...groups.values()].flatMap((group) => {
    const [first] = group;
    if (first === undefined) return [];
    const { from, other, sure } = first;
    const one = group.length === 1;
    const it = one ? "it" : "them";
    const older = `which may have ${one ? "an older one" : "older ones"}`;
    const has =
      other === undefined ? "" : ` ${upperFirst(other)} has ${one ? "another" : "others"}`;
    const why = sure
      ? `, where the app reads ${it} now.${has}.`
      : from !== RECORD
        ? `, ${older}${other === undefined ? `: ${RECORD} doesn't have ${it}` : ""}.${has}${has === "" ? "" : "."}`
        : other === undefined
          ? `, ${older} if another computer changed ${it} since.`
          : `.${has}, which may be newer.`;
    const change = sure
      ? ""
      : ` To give the app another, set ${it} in this terminal and run \`${again}\` again.`;
    return [`The app gets ${listText(group.map(({ name }) => name))} from ${from}${why}${change}`];
  });
}

/** What the approval says of a store, or a server, that the app's values leave. */
function leftPlaceText(
  plan: Pick<DeployPlan, "app">,
  { values, from, to, after, server, unsure, fills }: LeftPlace,
  { moved, again }: { moved: readonly string[]; again: string },
): string[] {
  // A first provision that stopped halfway, say.
  if (values.length === 0 && server === undefined) return [];
  // Nothing moves where the app runs nowhere, nor back to the store that still has the values.
  if (fills === true || from === to) return [];
  const listed = new Set(["PORT", ...plan.app.env.map(({ name }) => name)]);
  const others = values.map(({ name }) => name).filter((name) => !listed.has(name));
  const it = others.length === 1 ? "it" : "them";
  const [first] = others;
  return [
    ...(moved.length === 0
      ? [`The app's values leave ${from} for ${to}. ${after}`]
      : [
          `${listText(moved)} ${moved.length === 1 ? "moves" : "move"} from ${from} to ${to}${unsure === true ? "" : `, with the ${moved.length === 1 ? "value" : "values"} the app has now`}. ${after}`,
        ]),
    ...(first === undefined
      ? []
      : [
          `${listText(others)} ${others.length === 1 ? "is" : "are"} in ${from} too, and opscrew/plan.yaml doesn't list ${it}, so the app won't have ${it} in ${to}. To take ${it} along, list ${it} under app.env in that file (name: ${first}, secret: true, source: user), then run \`${again}\` again.`,
        ]),
  ];
}

/**
 * The addresses only the plan's own database or cache would fill, for an app that keeps its own and
 * doesn't read them: `DATABASE_URL` beside the `DB_HOST` it does read. `own` are the variables of
 * the services it keeps.
 */
function needlessNames(
  plan: Pick<DeployPlan, "app">,
  facts: ProjectFacts | undefined,
  input: { own: readonly string[]; has: (name: string) => boolean },
): ReadonlySet<string> {
  if (facts === undefined) return new Set();
  const reads = new Set([
    ...facts.envVars.map(({ name }) => name),
    ...facts.services.flatMap(({ variable }) => variable ?? []),
  ]);
  return new Set(
    plan.app.env
      .filter(({ name, source }) => source === "derived" && input.own.includes(name))
      .map(({ name }) => name)
      .filter((name) => !reads.has(name) && !input.has(name)),
  );
}

/**
 * The keys in `connector`'s store that an app connected to its bucket no longer gets and that may be
 * for another of Google's services, such as Sheets: the app's code still reads them. They stay there,
 * since OpsCrew can't read them, or tell what they are for.
 */
export async function sharedKeysLeft(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  connector: Pick<ManagedCloudConnector, "storedSecrets">,
  region: string,
): Promise<string[]> {
  if (bucketSignIn(plan) !== "google") return [];
  const gets = new Set(plan.app.env.map(({ name }) => name));
  const names = ((await readFacts(deps))?.envVars ?? [])
    .map(({ name }) => name)
    .filter((name) => isSharedGoogleKey(name) && !gets.has(name));
  if (names.length === 0) return [];
  const { app } = plan;
  const { environment } = deps.paths;
  const stored = await connector.storedSecrets?.({ region, appName: app.name, environment, names });
  return names.filter((name) => stored?.includes(name) === true);
}

/**
 * What to do with the keys of the app's former storage that `connector`'s store has, while the app is
 * connected to OpsCrew's bucket. A `kept` store goes on having them, or the `shared` ones of
 * {@link sharedKeysLeft}; otherwise the apply takes them out, or writes the bucket's own key in their
 * place.
 */
export async function leftStorageKeys(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    connector: Pick<ManagedCloudConnector, "storedSecrets">;
    region: string;
    store: string;
    outputs: Readonly<Record<string, unknown>>;
    kept: true | "shared";
  },
): Promise<string | undefined> {
  const { plan, connector, region, store, outputs, kept } = input;
  if (connectedBucket(plan) === undefined) return undefined;
  const gets = new Set(plan.app.env.map(({ name }) => name));
  // Until the bucket has a key, what is under the names of its halves is the user's.
  const halves = outputs.files_key_account === undefined ? storageKeyVariables(plan) : undefined;
  const names = [
    ...((await readFacts(deps))?.envVars ?? [])
      .map(({ name }) => name)
      .filter((name) => (isStorageKeyName(name) || isGoogleKeyVariable(name)) && !gets.has(name)),
    ...(halves?.ids ?? []),
    ...(halves?.secrets ?? []),
  ];
  if (names.length === 0) return undefined;
  const left = await connector.storedSecrets?.({
    region,
    appName: plan.app.name,
    environment: deps.paths.environment,
    names,
  });
  if (left === undefined || left.length === 0) return undefined;
  const words = (list: readonly string[]) => (list.length === 1 ? ["is", "it"] : ["are", "them"]);
  const then = "Once the app runs with its bucket and you copied its files,";
  const revoke = "revoke the old key where you made it, if nothing else uses it.";
  if (kept === true) {
    const [is, it] = words(left);
    return `${listText(left)} ${is} still in ${store}, from when the app used storage of its own, and the app no longer gets ${it}. ${then} delete ${it} there and ${revoke}`;
  }
  const shared = left.filter(isSharedGoogleKey);
  const others = left.filter((name) => !isSharedGoogleKey(name));
  const [is, it] = words(others);
  const [, them] = words(shared);
  return [
    ...(others.length === 0
      ? []
      : [
          `${listText(others)} in ${store} ${is} from when the app used storage of its own, and the app no longer gets ${it} after this apply. ${then} ${revoke}`,
        ]),
    ...(shared.length === 0
      ? []
      : [
          `${listText(shared)} ${shared.length === 1 ? "stays" : "stay"} in ${store}, but the app no longer gets ${them} after this apply: OpsCrew can't tell whether the key there is for the app's former storage or for another service of Google's, such as Sheets. If the app needs it, make the code read it from a variable of another name and give OpsCrew its value. Once nothing uses it any more, delete ${them} there and revoke the key where you made it.`,
        ]),
  ].join(" ");
}

/** What went with a service that is no longer in the state; nothing when the store has it all. */
function goneText(names: readonly string[], again: string): string[] {
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [
    `The infrastructure's state has no service that runs the app. If the app ran on one, what was set there by hand is gone with it: ${listText(names)} ${one ? "gets OpsCrew's value, or the default" : "get OpsCrew's values, or the defaults"} in the code. For the app's old ${one ? "value" : "values"}, such as the address of its own database, set ${one ? "it" : "them"} in this terminal and run \`${again}\` again.`,
  ];
}

/** What `opscrew analyze` found of the app, if it ran. */
async function readFacts(deps: Pick<PhaseDeps, "paths">): Promise<ProjectFacts | undefined> {
  const { architecture } = deps.paths.files;
  return (await readOptionalArtifact("architecture", architecture).catch(() => undefined))?.facts;
}

/**
 * Stops for a plan of an OpsCrew that listed none of the app's variables, when they are where
 * nothing can read them.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming what the code reads; nothing changed.
 */
export async function requireListedVariables(
  deps: Pick<PhaseDeps, "paths">,
  input: { plan: DeployPlan; replaced: string; again: string },
): Promise<void> {
  const { plan, replaced, again } = input;
  const listed = new Set(["PORT", ...plan.app.env.map(({ name }) => name)]);
  const reads = ((await readFacts(deps))?.envVars ?? []).map(({ name }) => name);
  const names = [...new Set(reads)].filter((name) => !listed.has(name));
  if (names.length === 0) return;
  const it = names.length === 1 ? "it" : "them";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The next deploy replaces ${replaced}, and OpsCrew can't see what you set there. The app's code reads ${listText(names)}, and opscrew/plan.yaml doesn't list ${it}, so the app would lose ${it}. Nothing was changed.`,
    {
      hint: `Run \`opscrew design\`, which lists the variables the app's code reads, then \`${again}\` again with their values in this terminal, or in a file you name in OPSCREW_APP_ENV_FILE. Add one that design doesn't list to app.env in opscrew/plan.yaml yourself, with \`optional: true\` if the app can do without it.`,
    },
  );
}

/** The app's variables that the plan's database, and its cache, would fill. */
async function filledVariables(
  plan: DeployPlan,
  managed: ManagedCloudAppServices,
  facts: ProjectFacts | undefined,
): Promise<Record<ManagedService, readonly string[]>> {
  const names = plan.app.env.map(({ name }) => name);
  const filled = async (service: ManagedService) => {
    const services = managedPlanServices({ [service]: managed[service] }, facts);
    if (services.length === 0) return [];
    const { values } = await assembleAppEnv({
      plan: withManagedServices(plan, services),
      password: () => "not-a-password",
      store: { given: {}, held: new Set(names) },
    });
    const split = service === "cache" ? "redis" : "database";
    return names.filter((name) => {
      const value = values.app[name];
      return (
        value !== undefined &&
        (splitSettingOf(name)?.service === split || hostOf(value) === services[0]?.name)
      );
    });
  };
  return { database: await filled("database"), cache: await filled("cache") };
}

/** Whether the variable `name` has an address or a host, and not a port, a name or a password. */
const addresses = (name: string) => (splitSettingOf(name)?.setting ?? "host") === "host";

/**
 * The host of an address of whatever kind (a URL, `Host=…;`, a name); empty where it has none, such
 * as a socket's.
 */
function hostOf(address: string): string {
  const rest = address.replace(/^(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\//i, "");
  // Behind the login, whose password may have any character.
  const host = /^(?:\[[^\]]*\]|[^:/?#]*)/.exec(rest.slice(rest.lastIndexOf("@") + 1))?.[0] ?? "";
  return host.toLowerCase();
}

/**
 * Whether `host` is a machine elsewhere: a server's own container has a name without a dot, and
 * this computer's own is for development.
 */
function elsewhere(host: string): boolean {
  return !/^(?:[a-z0-9_-]+|127\..*|\[::1\])$/.test(host);
}

/** Every host of the database and the cache OpsCrew connected the app to at its cloud. */
async function connectedHosts(
  deps: Pick<PhaseDeps, "paths">,
): Promise<Record<ManagedService, readonly string[]>> {
  const kept = await generatedValues(deps);
  return { database: kept?.managedHosts?.database ?? [], cache: kept?.managedHosts?.cache ?? [] };
}

/**
 * Whether `host` is one of the app's own servers in the private network OpsCrew connected them in: a
 * destroy keeps the app's values and that network's keys, and the app may then start anew at a cloud.
 */
async function ofLeftServers(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "app" | "environment">,
): Promise<(host: string) => boolean> {
  const kept = await generatedValues(deps);
  return (host) => kept?.network !== undefined && isServersAddress(plan, host);
}

/** Whether the app has the address of the cache OpsCrew made at its cloud. */
export async function managedCacheConnected(deps: Pick<PhaseDeps, "paths">): Promise<boolean> {
  return (await connectedHosts(deps)).cache.length > 0;
}

/** Whether the user chose the plan's own (`--set database.connect=true`). */
function choseManaged(plan: Pick<DeployPlan, "target">, service: ManagedService): boolean {
  const { target } = plan;
  return isManagedCloudTarget(target) && target.components[service]?.config.connect === true;
}

/**
 * The one rule for every cloud and compute: a database or Redis whose address the app has, and that
 * isn't the one OpsCrew connected it to, is the user's own and stays, until the user chooses the
 * plan's: then the app is `leaving` it. Where nothing can tell (`unread`), the terminal has to.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it doesn't; nothing changed.
 */
async function ownServices(
  deps: PhaseDeps,
  input: {
    plan: Pick<DeployPlan, "target" | "app" | "environment">;
    /** The variables the plan's own would fill. */
    variables: Readonly<Record<ManagedService, readonly string[]>>;
    /** The variables the store has, and the value of one this computer knows. */
    has: readonly string[];
    known: (name: string) => string | undefined;
    unread: (names: readonly string[]) => Promise<boolean>;
    outputs: Readonly<Record<string, unknown>>;
    again: string;
    /** Another computer's record would tell. */
    restorable: boolean;
  },
): Promise<{ own: OwnService[]; leaving: LeftService[] }> {
  const { plan, has, known, unread } = input;
  const made = await connectedHosts(deps);
  const left = await ofLeftServers(deps, plan);
  const own: OwnService[] = [];
  const leaving: LeftService[] = [];
  const unknown: { service: ManagedService; names: string[] }[] = [];
  for (const service of ["database", "cache"] as const) {
    const variables = input.variables[service];
    if (variables.length === 0) continue;
    const chosen = choseManaged(plan, service);
    /** The variables with an address elsewhere, and the first one's host. */
    const elsewhereIn = (value: (name: string) => string | undefined) => {
      const found = variables.filter(addresses).flatMap((name) => {
        const address = value(name);
        const host = address === undefined || address === "" ? undefined : hostOf(address);
        const others =
          host !== undefined && elsewhere(host) && !made[service].includes(host) && !left(host);
        return others ? [{ name, host }] : [];
      });
      const [first] = found;
      return first === undefined
        ? undefined
        : { service, names: found.map(({ name }) => name), host: first.host };
    };
    const connected = made[service].length > 0;
    const stored = variables.filter((name) => has.includes(name));
    const kept =
      elsewhereIn(known) ??
      (!connected && stored.length > 0 ? { service, names: stored } : undefined);
    if (kept !== undefined) {
      if (chosen) leaving.push(kept);
      else own.push(kept);
      continue;
    }
    if (connected || !(await unread(variables))) continue;
    if (chosen) {
      leaving.push({ service, names: variables.filter(addresses) });
      continue;
    }
    const typed = elsewhereIn((name) => deps.env[name]);
    if (typed !== undefined) own.push({ ...typed, typed: true });
    else unknown.push({ service, names: variables.filter(addresses) });
  }
  if (unknown.length === 0) return { own, leaving };
  // One of OpsCrew's that another computer connected, say: its password is what is missing here.
  await requireDatabasePassword(deps, input.outputs);
  const names = listText(unknown.flatMap((one) => one.names));
  const what = unknown.map(({ service }) => service).join(" and ");
  const flags = unknown.map(({ service }) => `--set ${service}.connect=true`).join(" ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan would give the app its own ${what}, and OpsCrew can't tell from here what the running app has in ${names}. Nothing was changed.`,
    {
      hint: `${input.restorable ? "Bring the record from the computer that deployed the app with `opscrew secrets restore`. Or, if" : "If"} the app uses one of your own, set ${names} to its address in this terminal, then run \`${input.again}\` again: the app keeps it. If it doesn't, \`opscrew design ${flags}\` gives it the plan's, which ${unknown.length === 1 ? "starts" : "start"} empty.`,
    },
  );
}

const SERVICE_WORDS = {
  database: { own: "database", copied: "the data in the old one isn't copied" },
  cache: { own: "Redis", copied: "jobs and sessions in the old one aren't copied" },
} as const;

/** What the plan's `service` means for an app with one of the user's own. */
function ownText(
  { service, names, host, moves }: OwnService,
  outputs: Readonly<Record<string, unknown>>,
): string {
  const one = names.length === 1;
  const { own, copied } = SERVICE_WORDS[service];
  const it = one ? "it" : "them";
  const stays = moves
    ? `${listText(names)} ${one ? "stays" : "stay"} as the store has ${it}: the next deploy takes the app from the ${own} it uses now to that one`
    : `${listText(names)} ${one ? "stays as it is" : "stay as they are"}: the app keeps the ${own} it uses now`;
  const connect = `\`opscrew design --set ${service}.connect=true\``;
  const there = managedAddresses(outputs)[service]?.host.toLowerCase();
  // A socket's address has no host, and an IP address may be the one behind the plan's name.
  const unclear =
    host === "" || (host !== undefined && there !== undefined && isIp(host) && !isIp(there));
  // An OpsCrew that connected no app made its database already, and its address isn't an output.
  const unlisted = service === "database" && Object.keys(outputs).length > 0;
  const tells =
    !unclear && (there === undefined ? !unlisted : host !== undefined && host !== there);
  return tells
    ? `${stays}, and nothing uses the plan's ${service}. ${connect} moves the app to that ${service}, which starts empty: ${copied}. To pay for no ${service}, remove target.components.${service} from opscrew/plan.yaml.`
    : `${stays}, and this computer can't tell whether that is the plan's ${service}, so leave it in the plan. ${connect} gives the app the plan's: ${copied}.`;
}

const isIp = (host: string) => /^(?:\d+(?:\.\d+){3}|\[.*\])$/.test(host);

/** What the user's choice of the plan's `service` means for an app that has another now. */
function leavingText({ service, names, host }: LeftService): string {
  const one = names.length === 1;
  const { own, copied } = SERVICE_WORDS[service];
  return `${listText(names)} ${one ? "leaves" : "leave"} the ${own} ${one ? "it has" : "they have"} now for the plan's ${service}, as you chose with ${service}.connect=true: ${copied}.${host === undefined ? ` This computer can't tell whether ${one ? "it has" : "they have"} the plan's already.` : ""} To keep the ${own} the app has now, run \`opscrew design --set ${service}.connect=false\` first.`;
}

/** What goes with `replaced`, where OpsCrew can't see the values the user set. */
function replacedText(replaced: string, defaulted: readonly string[]): string {
  const one = defaulted.length === 1;
  return `The next deploy replaces ${replaced}, and what you set there by hand goes with it: the app then has only the variables of the plan.${defaulted.length === 0 ? "" : ` ${listText(defaulted)} ${one ? "has" : "have"} no value here, so if you set ${one ? "it" : "one of them"} there, give it to provision, too.`}`;
}

/** What to do about the address of a database or cache of OpsCrew's that left the plan, if any. */
async function leftText(
  deps: Pick<PhaseDeps, "paths">,
  managed: ManagedCloudAppServices,
  values: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  const made = await connectedHosts(deps);
  const texts = (["database", "cache"] as const).flatMap((service) => {
    if (managed[service] !== undefined) return [];
    const names = Object.entries(values)
      .filter(([name, value]) => addresses(name) && made[service].includes(hostOf(value)))
      .map(([name]) => name);
    const one = names.length === 1;
    return names.length === 0
      ? []
      : [
          `${listText(names)} still ${one ? "has" : "have"} the address of the ${service} OpsCrew made, which the plan no longer has: once it is deleted, nothing answers there. Set ${one ? "it" : "them"} to another address in this terminal, or put target.components.${service} back in opscrew/plan.yaml, then run \`opscrew provision\` again.`,
        ];
  });
  return texts.length === 0 ? undefined : texts.join(" ");
}

/**
 * Refuses a new password for the plan's database when the app uses one of the user's own.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireManagedDatabase(
  deps: PhaseDeps,
  plan: DeployPlan,
  managed: ManagedCloudAppServices,
  facts: ProjectFacts | undefined,
): Promise<void> {
  const record = await readAppValues(deps);
  const { database } = await filledVariables(plan, managed, facts);
  const services = await ownServices(deps, {
    plan,
    variables: { database, cache: [] },
    has: [],
    known: (name) => record?.app[name],
    unread: async () => false,
    outputs: {},
    again: "",
    restorable: false,
  });
  const [own] = [...services.own, ...services.leaving];
  if (own === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(own.names)} ${own.names.length === 1 ? "has" : "have"} the address of a database of your own, so OpsCrew gives it no password. Nothing was changed.`,
    {
      hint: "Change the password where that database is. To move the app to the plan's database, which starts empty, run `opscrew design --set database.connect=true`, then `opscrew provision`.",
    },
  );
}

/** What the apply's approval says of the values this run writes; nothing without any. */
export async function managedValuesText(
  values: ManagedValues,
  outputs: Readonly<Record<string, unknown>>,
  store: string,
  /** The app signs in to its database with a role of the cloud's, and no password. */
  byRole = false,
): Promise<string> {
  const { values: known, waiting, password, deployed = [] } = await values.changes(outputs);
  const names = [...known.map(({ name }) => name), ...waiting].sort();
  const steps = [
    ...(password === undefined
      ? []
      : byRole
        ? ["makes the app's role at the cloud the login of its database, which has no password"]
        : [
            `sets a password of its own for the database's user${password === true ? "" : ` ${password.user}`}, which the cloud then no longer changes`,
          ]),
    ...(names.length === 0 ? [] : [`writes ${listText(names)} to ${store}`]),
    ...(deployed.length === 0
      ? []
      : [`gives the next deploy ${listText([...deployed].sort())} of the plan's`]),
  ];
  const others = [
    ...(values.own ?? []).map((one) => ownText(one, outputs)),
    ...(values.notes ?? []),
  ];
  return [
    ...(steps.length === 0 ? [] : [`After the apply, OpsCrew ${steps.join(", and ")}.`]),
    ...others,
  ]
    .map((text) => ` ${text}`)
    .join("");
}

/** Whether this run has anything to write. */
export async function hasManagedValues(
  values: ManagedValues,
  outputs: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const { values: known, waiting, password, deployed = [] } = await values.changes(outputs);
  return known.length + waiting.length + deployed.length > 0 || password !== undefined;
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

/** `record` without the values that sign in to the database with `password`. */
function withoutLogin(record: RecordedValues, password: string): RecordedValues {
  const app = Object.entries(record.app).filter(([, value]) => !value.includes(password));
  return { ...record, app: Object.fromEntries(app) };
}

/**
 * Before the approved destroy, or an apply that makes the database anew: OpsCrew's record no longer
 * says that the database has its password, so the next provision sets it on the one it makes,
 * whatever the store or the address say. The password itself, and the user's own values, stay on
 * this computer.
 */
export async function forgetDatabaseLogin(deps: PhaseDeps, plan: DeployPlan): Promise<void> {
  const [record, password] = await Promise.all([readAppValues(deps), databasePassword(deps)]);
  if (record === undefined || password === undefined) return;
  await writeAppValues(deps, plan, withoutLogin(record, password));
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
    "verifyCredentials" | "writeSecrets" | "setDatabasePassword" | "databaseDualUsers"
  >;
  region: string;
  /** The store in words: `Google Cloud's Secret Manager`. */
  store: string;
  /** The writes of these values at this cloud. */
  writes: (
    values: readonly ManagedValue[],
  ) => readonly ManagedCloudSecretWrite[] | Promise<readonly ManagedCloudSecretWrite[]>;
  /** Reads a single stored value by environment variable name, if readable from this cloud's store. */
  readValue?: (name: string) => Promise<string | undefined>;
  /**
   * Optional hook replacing the single `setDatabasePassword` call when a database uses distinct
   * cluster-master and ADR 0037 `app_owner`/`app_runtime` logins (e.g. `aurora-postgres-serverless-v2`).
   */
  setDatabaseLogins?: (input: {
    readonly instance: string;
    readonly user: string;
    readonly runtimePassword: string;
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly hash: string;
    readonly rotate: boolean;
  }) => Promise<void>;
  /**
   * Optional hook for databases with a separate migration/owner login (e.g. `ec2-ebs-postgres`
   * ADR 0037 `app_owner` for `app.releaseCommand`, B8): sets the owner role's password and writes
   * its separate release secret right after the app runtime password is set.
   */
  syncOwnerLogin?: (input: {
    readonly instance: string;
    readonly runtimePassword: string;
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly hash: string;
    readonly rotate: boolean;
  }) => Promise<void>;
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
  const before = await connectedHosts(deps);
  const at = managedAddresses(outputs);
  const after = (service: ManagedService) => {
    const connected = values.connected?.[service];
    const host = at[service]?.host.toLowerCase();
    if (connected === undefined || (connected && host === undefined)) return before[service];
    return connected && host !== undefined ? [...new Set([...before[service], host])] : [];
  };
  const managedHosts = { database: [...after("database")], cache: [...after("cache")] };
  if (canonicalJson(managedHosts) !== canonicalJson(before)) {
    await changeGenerated(deps, (kept) => ({ ...kept, managedHosts }));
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
      if (input.setDatabaseLogins !== undefined) {
        await input.setDatabaseLogins({
          instance: password.instance,
          user: password.user,
          runtimePassword: password.password,
          outputs,
          hash,
          rotate: input.action.endsWith("-rotate-database"),
        });
      } else {
        if (connector.setDatabasePassword === undefined) {
          throw new Error("this version of the provider's package can't set it");
        }
        await connector.setDatabasePassword({ region, ...password });
        if (input.syncOwnerLogin !== undefined) {
          await input.syncOwnerLogin({
            instance: password.instance,
            runtimePassword: password.password,
            outputs,
            hash,
            rotate: input.action.endsWith("-rotate-database"),
          });
        }
      }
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
