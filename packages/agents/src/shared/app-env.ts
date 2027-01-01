import { randomBytes } from "node:crypto";
import { ENCRYPTION_TOOLS, listText, OpsCrewError } from "@opscrew/core";
import {
  appDir,
  appRoot,
  appVariables,
  composeEnvironmentNames,
  type DatabaseSettings,
  ENCRYPTED_ENV_NAMES_FILE,
  type GeneratedSecret,
  isBuildValue,
  PREVIOUS_VALUES,
  type PreviewSecretFormat,
  previewSecret,
  previousValueVariables,
  promoteCommand,
  promoted,
  providerStorage,
  readsFromEncryptedFile,
  type ServiceUrlKind,
  serviceSecrets,
  serviceSpec,
  serviceUrlKind,
  siteHosts,
  splitDatabase,
  splitDatabaseSettings,
  splitRedisSettings,
} from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  cleanStorageDir,
  type DeployPlan,
  type HostListKind,
  hostListKind,
  isClientExposedEnvName,
  isHostingTarget,
  type PlanService,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
  serviceOf,
  serviceVariableNames,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { connectedBucketValue } from "./cloud-bucket";
import { randomPassword } from "./ssh-keys";
import { type EncryptedEnvNames, readEncryptedEnvNames } from "./values-file";

/** Parses a dotenv file (quotes, `export` prefixes, `#` comments, escaped newlines). */
export function parseDotenv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1] as string;
    let value = (match[2] as string).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    values.set(name, value);
  }
  return values;
}

/** One `NAME=value` line for a Docker Compose env_file, quoted so Compose reads it literally. */
export function dotenvLine(name: string, value: string): string {
  if (/^[A-Za-z0-9_.,:/@+=-]*$/.test(value)) return `${name}=${value}`;
  if (!value.includes("'") && !value.includes("\n")) return `${name}='${value}'`;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\$/g, "$$$$");
  return `${name}="${escaped}"`;
}

/**
 * The name and value of one line {@link dotenvLine} wrote (plain, single-quoted, or double-quoted
 * with `\\`, `\"`, `\n` and `$$`); `undefined` for a line that holds no variable.
 */
export function readDotenvLine(line: string): [string, string] | undefined {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(line);
  if (match === null) return undefined;
  const name = match[1] as string;
  const raw = match[2] as string;
  const quoted = (quote: string) => raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote);
  if (quoted("'")) return [name, raw.slice(1, -1)];
  if (!quoted('"')) return [name, raw];
  const value = raw
    .slice(1, -1)
    .replace(/\\([\\"n])|\$\$/g, (_all, escaped: string | undefined) =>
      escaped === undefined ? "$" : escaped === "n" ? "\n" : escaped,
    );
  return [name, value];
}

/** The variables of an env file OpsCrew wrote ({@link appEnvText}), by name, in its order. */
export function readAppEnvText(text: string): Map<string, string> {
  return new Map(
    text.split(/\r?\n/).flatMap((line) => {
      const pair = readDotenvLine(line);
      return pair === undefined ? [] : [pair];
    }),
  );
}

/** The app's env file (`OPSCREW_APP_ENV`): a {@link dotenvLine} per value, sorted by name. */
export function appEnvText(values: Readonly<Record<string, string>>): string {
  return `${sortedEntries(values)
    .map(([name, value]) => dotenvLine(name, value))
    .join("\n")}\n`;
}

/** How a variable goes out of the encrypted file, after "Remove it from <file> ". */
export function removeFromEncrypted({ file, tool }: EncryptedEnvNames): string {
  const { readable, change } = ENCRYPTION_TOOLS[tool];
  return readable?.removeWith(file) ?? change(file);
}

/** What the user has to know of an encrypted file whose names only the deploy can read. */
function unreadNote(file: string, expected: readonly string[]): string {
  const one = expected.length === 1;
  return `${file} is encrypted as a whole, so OpsCrew can't tell which variables it has: the deploy checks them, and stops when OpsCrew has one of them too.${
    expected.length === 0
      ? ""
      : ` OpsCrew has no value for ${listText(expected)}, so ${one ? "it has" : "they have"} to be in ${file}.`
  }`;
}

const NO_ENCRYPTED_NAMES_EXIT = 44;

/**
 * Reads the deployed encrypted variable names file (`${appRoot(plan)}/.encrypted-env-names`) from
 * the app's server (feature 116, M1). `undefined` when the plan has no `encryptedEnvFile` and the
 * server no names: nothing in its `app.env` was decrypted.
 * @throws OpsCrewError `PHASE_PRECONDITION` when `encryptedEnvFile` is set but the server has no
 * names file yet, and when the server has names but the plan no `encryptedEnvFile` (an older copy of
 * the repository, or the setting went and no deploy ran since): it stops before changing anything.
 * Both ask for a deploy first, except where `held` says until when one can't help or would do harm
 * ("the promotion is published"): there the setting goes back to what it was until then.
 * @throws OpsCrewError `INVALID_INPUT` or `COMMAND_FAILED` if the file cannot be read or is invalid.
 */
export async function readServerEncryptedEnvNames(
  remote: {
    run(
      command: string,
      options?: { timeoutMs?: number },
    ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  },
  plan: DeployPlan,
  stopped = "Nothing was changed.",
  held?: string,
): Promise<ReadonlySet<string> | undefined> {
  const file = plan.environment?.encryptedEnvFile;
  const path = `${appDir(plan)}/${ENCRYPTED_ENV_NAMES_FILE}`;
  const result = await remote.run(
    `if [ -f ${path} ] && [ ! -L ${path} ]; then cat ${path}; else exit ${NO_ENCRYPTED_NAMES_EXIT}; fi`,
    { timeoutMs: 60_000 },
  );
  if (result.exitCode === NO_ENCRYPTED_NAMES_EXIT) {
    if (file === undefined) return undefined;
    const next =
      held === undefined
        ? "Deploy the app first so OpsCrew writes the encrypted variable names beside app.env on the server, then try again."
        : `Take environment.encryptedEnvFile out of opscrew/plan.yaml until ${held}, and try again. Don't deploy before that. Afterwards set it again and deploy the app.`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server does not have ${path} yet, so OpsCrew cannot tell which variables in app.env came from ${file}. ${next} ${stopped}`,
      { hint: next },
    );
  }
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read ${path} on the app's server (exit code ${result.exitCode}). ${stopped}`,
      {
        hint: "Check that the app's server is reachable (`opscrew status`), then try again.",
      },
    );
  }
  if (file === undefined) {
    if (result.stdout.trim() === "") return undefined;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The last deploy decrypted values from an encrypted file of the repository (${path} on the app's server lists their names), but this copy of opscrew/plan.yaml has no environment.encryptedEnvFile, so OpsCrew could take a decrypted value for one of its own. ${stopped}`,
      {
        hint: `Pull the latest version of the repository, then try again. If you removed environment.encryptedEnvFile on purpose, ${held === undefined ? "deploy the app first" : `put it and its file back until ${held}, and don't deploy before that. Then remove them again and deploy the app`}.`,
      },
    );
  }
  const names = new Set<string>();
  for (const raw of result.stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(line)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${path} on the app's server contains an unexpected entry, so OpsCrew cannot safely tell which variables came from ${file}. ${stopped}`,
        {
          hint: "Deploy the app again so OpsCrew rewrites the encrypted variable names file cleanly, then try again.",
        },
      );
    }
    names.add(line);
  }
  return names;
}

/**
 * Stops when the encrypted file on this computer (`local`) has other names than the last deploy
 * decrypted (`server.names`, from {@link readServerEncryptedEnvNames}): a value that moved out of the
 * file and into OpsCrew's since then would be taken for a decrypted one and lost, or the other way
 * round. A name that is only new in the file, with no value in the server's `app.env`
 * (`server.appEnv`), loses nothing, so it doesn't stop. Nor does a file whose names nothing here
 * can read: the server's are then all there is. Only for a command that may still ask for a deploy
 * first.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the variables.
 */
export function requireDeployedEncryptedNames(
  plan: DeployPlan,
  local: Pick<EncryptedEnvNames, "file" | "names" | "unread"> | undefined,
  server: { names: ReadonlySet<string> | undefined; appEnv: string },
  stopped = "Nothing was changed.",
): void {
  const { names } = server;
  if (local === undefined || local.unread === true || names === undefined) return;
  const values = readAppEnvText(server.appEnv);
  const added = [...local.names].filter((name) => !names.has(name) && values.has(name)).sort();
  const gone = [...names].filter((name) => !local.names.has(name)).sort();
  if (added.length + gone.length === 0) return;
  const said = [
    ...(added.length > 0 ? [`${listText(added)} ${added.length === 1 ? "is" : "are"} new`] : []),
    ...(gone.length > 0 ? [`${listText(gone)} ${gone.length === 1 ? "is" : "are"} gone`] : []),
  ].join(", and ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${local.file} has other variables than the last deploy decrypted (${said}), so OpsCrew can't tell which values on the app's server are its own. ${stopped}`,
    {
      hint: `Push ${local.file} and ${promoted(plan) ? `bring it here with \`${promoteCommand(plan)}\`` : "let its deploy finish"}, or pull the latest version of the repository if this copy is behind, then try again.`,
    },
  );
}

/**
 * Removes every variable declared in `plan.environment.encryptedEnvFile` (both on this computer and
 * in the deployed names file read from the server when provided) from an `app.env` string before
 * it is stored in a Git host's secret (`OPSCREW_APP_ENV` or a copy server's `app.env`) or recorded
 * locally (`app_values.json`) (feature 116, FR-11609, SC-11602, M1). For a file encrypted as a whole
 * the server's names are the only ones known. Returns `text` unchanged when `encryptedEnvFile` is
 * absent.
 * @throws OpsCrewError `INVALID_INPUT` when `encryptedEnvFile` is set and cannot be read or fails
 * validation, stopping before any secret is stored on the Git host.
 */
export async function stripEncryptedEnvText(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "environment">,
  text: string,
  stopped = "Nothing was changed.",
  serverNames?: ReadonlySet<string>,
): Promise<string> {
  const encrypted = await readEncryptedEnvNames(deps, plan, stopped);
  if (encrypted === undefined) return text;
  const kept: Record<string, string> = {};
  for (const [name, value] of readAppEnvText(text)) {
    if (!encrypted.names.has(name) && !serverNames?.has(name)) kept[name] = value;
  }
  return Object.keys(kept).length === 0 ? "" : appEnvText(kept);
}

/** The build values' lines (`OPSCREW_BUILD_ENV`, `OPSCREW_BUILD_SECRETS`): `NAME=value`, sorted. */
export function buildLinesText(values: Readonly<Record<string, string>>): string {
  return `${sortedEntries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n")}\n`;
}

function sortedEntries(values: Readonly<Record<string, string>>): [string, string][] {
  return Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
}

export type EnvAnswer = { useLocal: true } | { keep: true } | { value: string } | { skip: true };

export interface EnvQuestion {
  name: string;
  secret: boolean;
  /** The environment the value is for: `prod`, or another environment's name. */
  environment: string;
  /** The local file values are offered from: `.env` for prod, `.env.<env>` for another. */
  localFile: string;
  /** True when {@link localFile} has a value the user may reuse for the environment. */
  localValueAvailable: boolean;
  /**
   * True when OpsCrew keeps a value of the variable from an earlier run (`app_values.json`),
   * so the user may keep it (`{ keep: true }`); absent otherwise.
   */
  keptValueAvailable?: true;
  /**
   * True when the app's code has a default for the variable: leaving it unset (an empty answer)
   * keeps that default. Always set by {@link assembleAppEnv}.
   */
  optional?: boolean;
}

/** Context passed to {@link AssembleAppEnvOptions.askBatch} for the whole interactive prompt. */
export interface EnvBatchContext {
  /**
   * True when OpsCrew already recorded values from an earlier run (`app_values.json`), so an
   * interactive re-provision can default to keeping stored values and optional defaults.
   */
  hasRecordedValues: boolean;
}

// The host lists (`design` plans them as `derived`, `assembleAppEnv` fills them), from plan-schema,
// where the deploy job's masking file reads the same names.
export { type HostListKind, hostListKind } from "@opscrew/plan-schema";

/**
 * True for a variable that holds the app's own address, which `design` plans as `derived` and
 * {@link assembleAppEnv} fills from the deployment: the host lists and `APP_URL` (FR-1338),
 * Symfony's `DEFAULT_URI` and WordPress's `WP_HOME` (083), which `design` plans for those apps
 * only. They hold no secret.
 */
export function addressVariable(name: string): boolean {
  return (
    hostListKind(name) !== undefined ||
    name === "APP_URL" ||
    name === "DEFAULT_URI" ||
    name === "WP_HOME" ||
    name === "PHX_HOST"
  );
}

/**
 * What frameworks need in production, by framework name (`facts.frameworks`): production settings
 * for those that otherwise start in development (`fixed`, which `design` plans as `derived`), keys
 * the app signs or encrypts with (`generated`, which it plans as `generated`, each with its
 * format), or both. A value the user sets in the production env file wins (see
 * {@link assembleAppEnv}).
 */
export const FRAMEWORK_ENV: Readonly<
  Record<
    string,
    {
      fixed: Readonly<Record<string, string>>;
      generated: Readonly<Record<string, PreviewSecretFormat>>;
    }
  >
> = {
  rails: { fixed: { RAILS_ENV: "production" }, generated: { SECRET_KEY_BASE: "hex64" } },
  // Phoenix signs sessions/LiveView tokens with SECRET_KEY_BASE (>= 64 bytes) and starts the
  // Endpoint inside a Mix Release when PHX_SERVER=true (feature 087).
  phoenix: { fixed: { PHX_SERVER: "true" }, generated: { SECRET_KEY_BASE: "hex64" } },
  laravel: {
    fixed: { APP_ENV: "production", APP_DEBUG: "false", LOG_CHANNEL: "stderr" },
    // `php artisan key:generate`'s format for the default cipher, AES-256-CBC.
    generated: { APP_KEY: "b64k32" },
  },
  // Symfony signs with APP_SECRET (its recipe writes random hex); feature 083.
  symfony: { fixed: {}, generated: { APP_SECRET: "hex32" } },
  // The 8 keys and salts OpsCrew's wp-config.php reads (WordPress's own are 64 characters long).
  wordpress: {
    fixed: {},
    generated: {
      AUTH_KEY: "hex32",
      SECURE_AUTH_KEY: "hex32",
      LOGGED_IN_KEY: "hex32",
      NONCE_KEY: "hex32",
      AUTH_SALT: "hex32",
      SECURE_AUTH_SALT: "hex32",
      LOGGED_IN_SALT: "hex32",
      NONCE_SALT: "hex32",
    },
  },
};

const FIXED_VALUES = new Map(Object.values(FRAMEWORK_ENV).flatMap((f) => Object.entries(f.fixed)));
const GENERATED_FORMATS = new Map(
  Object.values(FRAMEWORK_ENV).flatMap((f) => Object.entries(f.generated)),
);

/**
 * A new random value in `format`, as a preview server makes one: 32 or 64 random bytes as hex,
 * `base64:` and 32 random bytes in base64 (Laravel's key), or `GK` and 12 random bytes as hex.
 */
function randomValue(format: PreviewSecretFormat): string {
  switch (format) {
    case "hex32":
      return randomBytes(32).toString("hex");
    case "hex64":
      return randomBytes(64).toString("hex");
    case "b64k32":
      return `base64:${randomBytes(32).toString("base64")}`;
    case "gk":
      return `GK${randomBytes(12).toString("hex")}`;
  }
}

/** A catalog secret's format as a value's format: a Garage key id, or 32 random bytes as hex. */
function secretFormat(format: GeneratedSecret["format"] | undefined): PreviewSecretFormat {
  return format === "garage-key-id" ? "gk" : "hex32";
}

/**
 * A new value of a service's secret in the catalog's `format`: `GK` and 12 random bytes as hex (a
 * Garage key id), else 32 random bytes as hex.
 */
export function newSecretValue(format: GeneratedSecret["format"] | undefined): string {
  return randomValue(secretFormat(format));
}

/**
 * A new value for the generated app variable `name`: in its {@link FRAMEWORK_ENV} format (Laravel's
 * `APP_KEY`), else a random password, as {@link assembleAppEnv} makes one.
 */
export function newGeneratedValue(name: string): string {
  const format = GENERATED_FORMATS.get(name);
  return format === undefined ? randomPassword() : randomValue(format);
}

/**
 * The fixed production value of a {@link FRAMEWORK_ENV} setting (`RAILS_ENV`), else undefined. With
 * `plan`, a Symfony plan's `APP_ENV` is `prod` instead of Laravel's `production` (083): design plans
 * a derived `DEFAULT_URI` only for Symfony.
 */
export function fixedProductionValue(
  name: string,
  plan?: Pick<DeployPlan, "app">,
): string | undefined {
  if (
    name === "APP_ENV" &&
    plan?.app.env.some((v) => v.name === "DEFAULT_URI" && v.source === "derived") === true
  ) {
    return "prod";
  }
  return FIXED_VALUES.get(name);
}

/** The services OpsCrew runs for each kind of URL: Postgres, and Valkey, Redis 8 or Dragonfly. */
const URL_SERVICE_KINDS: Readonly<Record<ServiceUrlKind, readonly SelfHostedServiceKind[]>> = {
  postgres: ["postgres"],
  redis: REDIS_PROTOCOL_KINDS,
};

/**
 * The running service whose address a {@link serviceUrlKind} variable holds, in a plan or design's
 * components: Postgres, or for Redis the queue of Valkey, Redis 8 or Dragonfly, else the first of
 * them that runs.
 */
export function urlService(
  owner: { readonly services: readonly PlanService[] },
  kind: ServiceUrlKind,
): PlanService | undefined {
  const running = owner.services.filter(
    (s) => s.enabled && URL_SERVICE_KINDS[kind].includes(s.kind),
  );
  return running.find((s) => "mode" in s.options && s.options.mode === "queue") ?? running[0];
}

/**
 * The names an app reads a SQL database's settings by one by one, and the setting each holds
 * (FR-1337).
 */
const SPLIT_SETTINGS: Readonly<Record<string, keyof DatabaseSettings>> = {
  DB_HOST: "host",
  DB_PORT: "port",
  DB_DATABASE: "database",
  DB_NAME: "database",
  DB_USERNAME: "user",
  DB_USER: "user",
  DB_PASSWORD: "password",
  DB_PASS: "password",
};

/**
 * True for a split setting that holds no secret: a SQL database's host, port, database or user,
 * or Redis's host or port (their passwords are secrets).
 */
export function publicSplitSetting(name: string): boolean {
  const setting = SPLIT_SETTINGS[name];
  return (setting !== undefined && setting !== "password") || /^REDIS_(?:HOST|PORT)$/.test(name);
}

/** The service whose split setting the variable `name` holds, and which one. */
export function splitSettingOf(
  name: string,
):
  | { service: "database"; setting: keyof DatabaseSettings }
  | { service: "redis"; setting: "host" | "port" | "password" }
  | undefined {
  const setting = SPLIT_SETTINGS[name];
  if (setting !== undefined) return { service: "database", setting };
  const redis = /^REDIS_(HOST|PORT|PASSWORD)$/.exec(name)?.[1]?.toLowerCase();
  return redis === undefined
    ? undefined
    : { service: "redis", setting: redis as "host" | "port" | "password" };
}

/** Laravel's `DB_CONNECTION` for each SQL database. */
const LARAVEL_CONNECTIONS: Readonly<Partial<Record<SelfHostedServiceKind, string>>> = {
  postgres: "pgsql",
  mysql: "mysql",
  mariadb: "mariadb",
};

/** What a setting that chooses a service is read from: a plan, or design's components. */
interface ChoosingOwner {
  readonly services: readonly PlanService[];
  /** A plan's target: a hosting account's database runs as no service. */
  readonly target?: DeployPlan["target"];
}

/** The settings that choose a service (Laravel's), and their value while that service runs. */
const CHOOSING_SETTINGS: Readonly<Record<string, (owner: ChoosingOwner) => string | undefined>> = {
  DB_CONNECTION: (owner) => {
    const database = splitDatabase(owner);
    if (database !== undefined) return LARAVEL_CONNECTIONS[database.kind];
    const { target } = owner;
    const engine =
      target !== undefined && isHostingTarget(target) ? target.database?.engine : undefined;
    return engine === undefined ? undefined : LARAVEL_CONNECTIONS[engine];
  },
  ...Object.fromEntries(
    ["QUEUE_CONNECTION", "CACHE_STORE", "CACHE_DRIVER", "SESSION_DRIVER"].map((name) => [
      name,
      (owner: ChoosingOwner) => (urlService(owner, "redis") === undefined ? undefined : "redis"),
    ]),
  ),
};

/**
 * The value of a setting that chooses a service, while that service runs in `owner` (a plan or
 * design's components): `DB_CONNECTION` the connection of the {@link splitDatabase} (`pgsql`,
 * `mysql`, `mariadb`) or of a hosting account's database, and `QUEUE_CONNECTION`, `CACHE_STORE`, `CACHE_DRIVER` and `SESSION_DRIVER`
 * `redis` while Valkey, Redis 8 or Dragonfly runs. `design` plans it as `derived` where the
 * app's example gives it that value; undefined for any other name or without the service.
 */
export function choosingSettingValue(name: string, owner: ChoosingOwner): string | undefined {
  return CHOOSING_SETTINGS[name]?.(owner);
}

/**
 * The app's variables each running service gives it, from the catalog (`appVariables`, FR-1314):
 * the conventional names and the service's own `variable`. A name one service has as its
 * `variable` comes only from that one (the database whose variable is `DATABASE_URL` keeps it);
 * a name two services give otherwise comes from the first. Client-exposed names are never filled.
 * An app whose variables include `DB_HOST` also gets the settings of its {@link splitDatabase} by
 * each of {@link SPLIT_SETTINGS}' names it has (FR-1337), and an app with Laravel's split Redis
 * settings those of the Redis it reaches ({@link urlService}, {@link redisSettings}). Each secret is
 * what `secret` returns for the service and the secret's name.
 */
export function serviceAppVariables(
  plan: DeployPlan,
  secret: (service: PlanService, name: string) => string,
  consumerServer?: string,
): Map<string, string> {
  const running = plan.services.filter((service) => service.enabled);
  const own = new Set(running.flatMap((s) => serviceVariableNames(s)));
  const values = new Map<string, string>();
  for (const service of running) {
    const serviceOwn = new Set(serviceVariableNames(service));
    const variables = appVariables({
      plan,
      service,
      secretRef: (name) => secret(service, name),
      ...(service.variable === undefined ? {} : { variable: service.variable }),
      ...(consumerServer === undefined ? {} : { consumerServer }),
    });
    for (const [name, value] of Object.entries(variables)) {
      if (values.has(name) || isClientExposedEnvName(name)) continue;
      if (own.has(name) && !serviceOwn.has(name)) continue;
      values.set(name, value);
    }
  }
  const reads = new Set(plan.app.env.map((variable) => variable.name));
  const fill = (settings: Partial<Record<string, string>>) => {
    for (const [name, value] of Object.entries(settings)) {
      if (value !== undefined && reads.has(name) && !values.has(name)) values.set(name, value);
    }
  };
  const database = reads.has("DB_HOST") ? splitDatabase(plan) : undefined;
  const settings =
    database &&
    splitDatabaseSettings({
      plan,
      service: database,
      secretRef: (name) => secret(database, name),
      ...(consumerServer === undefined ? {} : { consumerServer }),
    });
  if (settings !== undefined) {
    fill(
      Object.fromEntries(
        Object.entries(SPLIT_SETTINGS).map(([name, setting]) => [name, settings[setting]]),
      ),
    );
  }
  const redis = urlService(plan, "redis");
  if (redis !== undefined) {
    const settings = splitRedisSettings({
      plan,
      service: redis,
      secretRef: (name) => secret(redis, name),
      ...(consumerServer === undefined ? {} : { consumerServer }),
    });
    fill({
      REDIS_HOST: settings.host,
      REDIS_PORT: settings.port,
      REDIS_PASSWORD: settings.password,
    });
  }
  return values;
}

/**
 * Renders `app.env` for the copy server `consumerServer` (033): starts from the assembled app
 * values (`environment.values.app`) and re-resolves every service connection variable and derived
 * service URL alias from `consumerServer`'s vantage point (private WireGuard IPs for services on
 * other servers, Docker DNS for any service co-located on `consumerServer`).
 */
export function copyServerAppEnv(
  plan: DeployPlan,
  environment: Pick<AppEnvironment, "values">,
  consumerServer: string,
): string {
  const secret = (service: PlanService, name: string): string => {
    const value = environment.values.services[service.name]?.[name];
    if (value === undefined) throw new Error(`${service.name} has no secret ${name}.`);
    return value;
  };
  const values: Record<string, string> = { ...environment.values.app };
  const serviceVars = serviceAppVariables(plan, secret, consumerServer);
  for (const [name, value] of serviceVars) values[name] = value;
  for (const variable of plan.app.env) {
    if (serviceVars.has(variable.name) || variable.source !== "derived") continue;
    const alias = serviceUrlKind(variable.name);
    if (alias === undefined) continue;
    const aliased = urlService(plan, alias);
    if (aliased === undefined) continue;
    values[variable.name] = serviceSpec(aliased.kind).address({
      plan,
      service: aliased,
      consumerServer,
      secretRef: (name) => secret(aliased, name),
    });
  }
  return appEnvText(values);
}

/** What an object storage variable holds, from its name. */
export type StorageVariableKind = "key" | "bucket" | "region" | "endpoint" | "path-style";

/** The S3 keys every SDK reads, and the region and endpoint names besides the app's own. */
const STORAGE_KEYS = new Set(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
/** The object storage variables every plan with a bucket gives the app, the keys included. */
export const STORAGE_VARIABLES: ReadonlySet<string> = new Set([
  ...STORAGE_KEYS,
  "AWS_REGION",
  "AWS_ENDPOINT_URL_S3",
]);
const STORAGE_REGIONS = new Set(["AWS_REGION", "AWS_DEFAULT_REGION"]);
/** The variables an S3 client reads, as detection names them (`S3_BUCKET`, `AWS_S3_ENDPOINT_URL`). */
const BUCKET_VARIABLE = /(?:^|_)BUCKET(?:_NAME)?$/;
const ENDPOINT_VARIABLE = /(?:^|_)ENDPOINT(?:_URL)?(?:_S3)?$/;

/**
 * What an object storage variable holds (plan.md "6."): the keys, the bucket, the region, the
 * endpoint (`AWS_ENDPOINT_URL_S3` and the app's own name for it) or Laravel's path-style switch.
 */
export function storageVariableKind(name: string): StorageVariableKind | undefined {
  if (STORAGE_KEYS.has(name)) return "key";
  if (STORAGE_REGIONS.has(name)) return "region";
  if (name === "AWS_USE_PATH_STYLE_ENDPOINT") return "path-style";
  if (BUCKET_VARIABLE.test(name)) return "bucket";
  if (ENDPOINT_VARIABLE.test(name)) return "endpoint";
  return undefined;
}

/**
 * Registers each value of the app's settings `values` with the redactor, by itself, but those the
 * plan says are not secret and its bucket's public settings (its name, region and endpoint), which
 * the move's messages name.
 */
export function registerAppValues(
  deps: Pick<PhaseDeps, "redactor">,
  plan: DeployPlan,
  values: ReadonlyMap<string, string>,
): void {
  const open = new Set(plan.app.env.filter((variable) => !variable.secret).map((one) => one.name));
  for (const [name, value] of values) {
    const kind = storageVariableKind(name);
    if (open.has(name) || (kind !== undefined && kind !== "key")) continue;
    deps.redactor.addLiteral(value, "app-env");
  }
}

/** R2's S3 endpoint, which names the user's Cloudflare account. */
export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/**
 * The key for a provider's bucket (the user's, an R2 token's S3 keys, or the one the provider made
 * with a storage OpsCrew ordered) and, for R2 and an ordered storage, the endpoint. Provision keeps the
 * user's like a provider token; it is never logged.
 */
export interface StorageLogin {
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * R2's `https://<account>.r2.cloudflarestorage.com`, or an ordered storage's s3Url; the other
   * providers' come from the plan.
   */
  endpoint?: string;
}

/**
 * The S3 endpoint of a plan's bucket: its provider's for its region, else the one `login` brings
 * (R2's, or an ordered storage's s3Url); undefined when neither is known.
 */
export function storageEndpoint(
  bucket: { provider: string; region: string },
  login: Pick<StorageLogin, "endpoint"> | undefined,
): string | undefined {
  return providerStorage(bucket.provider)?.endpoint?.(bucket.region) ?? login?.endpoint;
}

/**
 * The value of a derived object storage variable from the plan's bucket and the user's `login`,
 * or undefined: Garage's keys come from its catalog entry, and without `login` a provider's keys
 * and R2's endpoint are not known. A managed cloud's own bucket has no key at all.
 */
export function storageValue(
  name: string,
  plan: DeployPlan,
  login: StorageLogin | undefined,
): string | undefined {
  const storage = plan.storage?.objectStorage;
  if (storage === undefined) {
    return connectedBucketValue(name, storageVariableKind(name), plan);
  }
  switch (storageVariableKind(name)) {
    case "bucket":
      return storage.bucket;
    case "region": {
      // A storage whose region is no S3 region (only its order's answer gives the endpoint) signs for
      // another, as OpsCrew's own calls and the storage root do.
      const at = providerStorage(storage.provider);
      return (at?.endpoint === undefined ? at?.signing?.region : undefined) ?? storage.region;
    }
    case "path-style":
      return "true";
    default:
      return storageLoginValue(name, storage, login);
  }
}

/**
 * The value of a bucket variable that names the account, from `login`: the S3 endpoint
 * (`storageEndpoint`) or one of its keys; undefined for any other variable, or without `login`.
 */
export function storageLoginValue(
  name: string,
  storage: { provider: string; region: string },
  login: StorageLogin | undefined,
): string | undefined {
  switch (storageVariableKind(name)) {
    case "endpoint":
      return storageEndpoint(storage, login);
    case "key":
      return name === "AWS_ACCESS_KEY_ID" ? login?.accessKeyId : login?.secretAccessKey;
    default:
      return undefined;
  }
}

/**
 * The file of a SQLite database moved into a folder of its own (`storage.sqlite.dir`), by the
 * variable that points the app at it: Laravel's `DB_DATABASE`, Prisma's `DATABASE_URL`.
 */
const MOVED_SQLITE: Readonly<Record<string, (path: string) => string>> = {
  DB_DATABASE: (folder) => `${folder}/database.sqlite`,
  DATABASE_URL: (folder) => `file:${folder}/app.db`,
};

/**
 * The value of the variable that points the app at its SQLite database in a folder of its own,
 * in the image (`<appRoot>/<dir>/<file>`, or `<dir>/<file>` when `dir` is absolute; see
 * `appRoot`): `/app/storage/database/database.sqlite` for Laravel's `DB_DATABASE`,
 * `file:/app/data/app.db` for Prisma's `DATABASE_URL`. Undefined for any other variable, without
 * SQLite, or when the image's layout is unknown.
 */
export function sqliteVariableValue(name: string, plan: DeployPlan): string | undefined {
  const dir = plan.storage?.sqlite?.dir;
  const root = appRoot(plan);
  const value = MOVED_SQLITE[name];
  if (dir === undefined || root === undefined || value === undefined) return undefined;
  return value(dir.startsWith("/") ? cleanStorageDir(dir) : `${root}/${dir}`);
}

/**
 * The app's variables OpsCrew fills from what runs (FR-1314): the services' (catalog names, own
 * variables and the split database settings), the aliases of a running Postgres or Valkey, the
 * settings that chose a running service ({@link choosingSettingValue}), the object storage's, and
 * `CRON_SECRET` for the cron jobs that call the app's routes.
 */
export function serviceFilledNames(plan: DeployPlan): Set<string> {
  const names = new Set(serviceAppVariables(plan, () => "").keys());
  if (plan.processes.cron.some((job) => job.enabled && job.route !== undefined)) {
    names.add("CRON_SECRET");
  }
  const storage = plan.storage?.objectStorage !== undefined;
  for (const variable of plan.app.env) {
    const { name } = variable;
    // Only what OpsCrew planned as its own: a user's variable that merely looks like one stays.
    if (storage && STORAGE_VARIABLES.has(name)) names.add(name);
    if (variable.source !== "derived") continue;
    const alias = serviceUrlKind(name);
    if (alias !== undefined && urlService(plan, alias) !== undefined) names.add(name);
    if (storage && storageVariableKind(name) !== undefined) names.add(name);
    if (sqliteVariableValue(name, plan) !== undefined) names.add(name);
    if (choosingSettingValue(name, plan) !== undefined) names.add(name);
  }
  return names;
}

/**
 * The app's address on this computer (the localhost target): `https://<hostname>`, with the port
 * when it is not 443.
 */
export function localhostUrl(hostname: string, httpsPort: number): string {
  return `https://${hostname}${httpsPort === 443 ? "" : `:${httpsPort}`}`;
}

/**
 * `APP_URL`'s value, and Symfony's `DEFAULT_URI`'s and WordPress's `WP_HOME`'s: the domain over HTTPS, else on this computer
 * its address there ({@link localhostUrl}, `serverHost` being its hostname), else the server's
 * address; undefined with none.
 */
function appUrlValue(plan: DeployPlan, serverHost: string | undefined): string | undefined {
  if (plan.dns.domain !== undefined) return `https://${plan.dns.domain}`;
  if (serverHost === undefined || serverHost === "") return undefined;
  return plan.target.provider === "localhost"
    ? localhostUrl(serverHost, plan.target.ports.https)
    : `http://${serverHost}`;
}

/**
 * Phoenix's `PHX_HOST` (feature 087): bare hostname for `Endpoint` URL generation and
 * `check_origin` matching (`plan.dns.domain`, else the localhost hostname or server address).
 */
function phxHostValue(plan: DeployPlan, serverHost: string | undefined): string | undefined {
  if (plan.dns.domain !== undefined) return plan.dns.domain;
  if (serverHost === undefined || serverHost === "") return undefined;
  return serverHost;
}

/**
 * The value of a host list: the hosts the plan serves (the domain, and `www.<domain>` when
 * planned), or without a domain the server's address. Comma-separated; origins use `https://` on
 * a domain, the app's HTTPS address on this computer ({@link localhostUrl}) and `http://` on the
 * bare address (it has no certificate). Undefined when neither is known.
 */
function hostListValue(
  kind: HostListKind,
  plan: DeployPlan,
  serverHost: string | undefined,
): string | undefined {
  const hosts = siteHosts(plan);
  if (hosts.length > 0) {
    return (kind === "hosts" ? hosts : hosts.map((host) => `https://${host}`)).join(",");
  }
  if (serverHost === undefined || serverHost === "") return undefined;
  if (kind === "hosts") return serverHost;
  return plan.target.provider === "localhost"
    ? localhostUrl(serverHost, plan.target.ports.https)
    : `http://${serverHost}`;
}

export interface AssembleAppEnvOptions {
  plan: DeployPlan;
  /**
   * Contents of the environment's local file (interactive, `local.file`) or of
   * `OPSCREW_APP_ENV_FILE` (non-interactive).
   */
  dotenvText?: string;
  /** Interactive prompt; when absent, values come from `dotenvText` only. */
  ask?: (question: EnvQuestion) => Promise<EnvAnswer>;
  /**
   * Interactive batch prompt for all user-supplied variables at once (CLI wizard with keep-all
   * re-provision, back navigation, and summary/edit confirmation). Takes precedence over `ask`.
   */
  askBatch?: (
    questions: readonly EnvQuestion[],
    context: EnvBatchContext,
  ) => Promise<Readonly<Record<string, EnvAnswer>>>;
  /**
   * True when OpsCrew already recorded values from an earlier run (`app_values.json`), even when
   * every optional variable was left unset. Passed to {@link askBatch}.
   */
  hasRecordedValues?: boolean;
  /**
   * The environment an interactive run is for, and the local file its values are offered from,
   * which `ask`'s questions name (default prod's `.env`).
   */
  local?: { environment: string; file: string };
  /**
   * Makes every value this run generates, in place of the database password and the formats of
   * {@link FRAMEWORK_ENV} (tests, and drift's marker for a value it cannot know).
   */
  password?: () => string;
  /**
   * The server's public address from OpsCrew's local state (`.opscrew/server.json`), used for
   * host lists when the plan has no domain. It only ever goes into the assembled environment (the
   * deploy secrets), never into the plan, a committed file, a log or an error message.
   */
  serverHost?: string;
  /**
   * Values generated by an earlier run (see {@link AppEnvironment.generated}). Reused so a re-run
   * keeps the database password Postgres was initialised with and keeps app secrets stable.
   */
  previous?: GeneratedValues;
  /** The user's key for the plan's provider bucket, and R2's endpoint (see {@link StorageLogin}). */
  storage?: StorageLogin;
  /**
   * The app's `STORAGE_*` values for its storage server (feature 076, `storageServerValues`), by
   * name: the app gets each, and one the plan lists is never asked for.
   */
  storageServer?: Readonly<Record<string, string>>;
  /**
   * The app's values OpsCrew recorded at its last run (`app_values.json`), by name: `ask` offers
   * to keep one the local file has no value of (`keptValueAvailable`), and a variable read from
   * `dotenvText` takes it when the file has none. A generated one takes it only when `previous` has
   * none; a derived or fixed value never does.
   */
  kept?: Readonly<Record<string, string>>;
  /**
   * An app whose values live in its cloud's own store (issue #540). `given` are values set for this
   * run, which win over the file, the record and a generated one and are never asked for. `held` are
   * names whose value the store has: one this computer has no value for is neither asked for nor
   * generated again, and is listed in {@link AppEnvironment.held}. So is one of `stays`, whatever
   * this computer has recorded or generated: only the file wins over it. A missing value is listed in
   * {@link AppEnvironment.missing} instead of stopping the run. With `noEmpty` the store takes no
   * empty value: one of the user's for the app counts as missing.
   */
  store?: {
    given: Readonly<Record<string, string>>;
    held: ReadonlySet<string>;
    stays?: ReadonlySet<string>;
    noEmpty?: boolean;
  };
  /**
   * A preview environment's env templates instead of values (ADR 0026): each value OpsCrew would
   * generate is the preview server's placeholder in the format it needs (`previewSecret`: a
   * service's secret as `<service>-<secret>`, an app variable by its name), never recorded in
   * `generated`; the user's own values from `dotenvText` stay out of `appEnv`, in
   * {@link AppEnvironment.preview}, and never replace a generated value or fixed setting. A
   * missing value is listed there instead of stopping the run. `previous` and `password` are not
   * read.
   */
  previewTemplates?: boolean;
  /**
   * Variable names owned by `plan.environment.encryptedEnvFile` (feature 116, FR-11610, D6):
   * user variables in this set that the app, or the image's build on the runner machine, reads from
   * the file (`readsFromEncryptedFile`) are never asked for or placed in `appEnv` or
   * `buildSecrets` (the runner decrypts them), and any collision with OpsCrew-managed variables stops the run.
   * Of a file whose names can't be read (`unread`) nothing is guessed: a user variable keeps the
   * value OpsCrew has for it, and one without a value is neither asked for nor missing, but named
   * in {@link AppEnvironment.notes} as one the file has to have (feature 127, FR-12705).
   */
  encryptedEnv?: EncryptedEnvNames;
}

/** Generated values to keep between runs (stored privately, never committed or logged). */
export interface GeneratedValues {
  /** Postgres's password. */
  dbPassword?: string;
  /** Generated app variables by name. */
  env?: Record<string, string>;
  /** The other services' generated secrets, by service name and the catalog's secret name. */
  services?: Record<string, Record<string, string>>;
}

export interface AppEnvironment {
  /** Contents of the `OPSCREW_APP_ENV` secret (Compose env_file for the app). */
  appEnv: string;
  /**
   * Contents of `OPSCREW_BUILD_ENV`: the build values (`isBuildValue`: client-exposed, or marked
   * `buildArg: true` or `buildSecret: true`) the plan does not mark secret, passed to the build as
   * build arguments (baked into the image); the app does not get them.
   */
  buildEnv: string;
  /**
   * Contents of `OPSCREW_BUILD_SECRETS`: the build values the plan marks secret (client-exposed
   * ones, the Dockerfile's rule, and those marked `buildSecret: true`, as a PHP app's
   * `COMPOSER_AUTH`), which reach the build only as BuildKit secret mounts.
   */
  buildSecrets: string;
  /** Variable names set (never values), for display and audit. */
  names: string[];
  /** Optional variables left unset: the app uses the default in its code. */
  defaulted: string[];
  /**
   * Host-list variables left unset because the plan has no domain and the server's address was
   * not given: the next run that knows the address fills them in.
   */
  unresolved: string[];
  /** Everything this run generated or reused, to pass as `previous` next time. */
  generated: GeneratedValues;
  /**
   * The same values by name, exactly as set (no env-file quoting), for a target that takes them one
   * by one, such as a Portainer stack's environment: `app` holds what {@link appEnv} holds, `build`
   * what {@link buildEnv} and {@link buildSecrets} hold, `db` Postgres's login. Never logged.
   */
  values: {
    app: Record<string, string>;
    build: Record<string, string>;
    db?: { user: string; name: string; password: string };
    /**
     * Each running service's secrets (Postgres's too) by service name and the catalog's secret
     * name, for the service's own environment (`environment(ctx)`).
     */
    services: Record<string, Record<string, string>>;
  };
  /**
   * With `previewTemplates` only: the user's own app values by name, which `appEnv` leaves out
   * (the preview server's `values.env`), and the required variables without a value.
   */
  preview?: { values: Record<string, string>; missing: string[] };
  /** With `store` only: the required variables without a value, and those the store keeps. */
  missing?: string[];
  held?: string[];
  /** What the approval of the deploy secrets says of where the values came from, without them. */
  notes?: readonly string[];
  /** Variable names left to `plan.environment.encryptedEnvFile` (never put into `appEnv`). */
  encryptedEnvNames?: string[];
}

/**
 * Stops for a build secret that the encrypted file has while the image is built on the Git host's
 * own machines, which never get the file's key (FR-12710): the build would go without it, or with
 * another value than the file's. An environment that builds no image (it is promoted) is fine.
 */
function checkHostedBuildSecrets(plan: DeployPlan, { file, names }: EncryptedEnvNames): void {
  if (plan.environment?.deploySource.from === "promote") return;
  const marked = plan.app.env
    .filter(
      (variable) =>
        variable.buildSecret === true &&
        names.has(variable.name) &&
        !readsFromEncryptedFile(plan, variable),
    )
    .map(({ name }) => name);
  if (marked.length === 0) return;
  const them = marked.length === 1 ? "it" : "them";
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${file} has ${listText(marked)}, which the image's build needs (buildSecret), and the image is built on ${CICD_HOSTS[plan.cicd.provider].platform}'s machines. They never get the key of ${file}, so the build can't read ${them} there. Nothing was changed.`,
    {
      hint: `Build on your own runner machine (environment.runner "host" and environment.build "runner" in the plan), or take ${them} out of ${file} and run the command again: OpsCrew then asks for ${them} and stores ${them} with the Git host's secrets.`,
    },
  );
}

/**
 * Builds the production environment for the deploy secrets. Values the app needs come from the
 * user (local `.env` only after confirmation, or typed in), are generated (database password, app
 * keys in the format {@link FRAMEWORK_ENV} gives) or derived (DATABASE_URL, REDIS_URL and the app's
 * own names for them pointing at the containers, see {@link serviceUrlKind}; the split database
 * settings; the settings that chose a running service, {@link choosingSettingValue}; host lists
 * and `APP_URL` from the domain or the server's address; the fixed settings of
 * {@link FRAMEWORK_ENV}). A generated value
 * or fixed setting the env file of a non-interactive run sets wins, and is not stored as generated.
 * An optional variable (the code has a default) without a value is left unset instead of stopping
 * the run. Values are never logged. With `previewTemplates`, a preview environment's env templates
 * instead (see there).
 * @throws OpsCrewError `INVALID_INPUT` when a required value is missing in a non-interactive run.
 */
export async function assembleAppEnv(options: AssembleAppEnvOptions): Promise<AppEnvironment> {
  const { plan } = options;
  const templates = options.previewTemplates === true;
  const unusable = new Set(
    options.store?.noEmpty === true
      ? plan.app.env.filter((variable) => !isBuildValue(variable)).map(({ name }) => name)
      : [],
  );
  const usable = ([name, value]: readonly [string, string]) => value !== "" || !unusable.has(name);
  const local = new Map([...parseDotenv(options.dotenvText ?? "")].filter(usable));
  const keptValues =
    options.kept === undefined
      ? undefined
      : Object.fromEntries(Object.entries(options.kept).filter(usable));
  const app = new Map<string, string>();
  const own = new Map<string, string>();
  const build = new Map<string, string>();
  const buildSecrets = new Map<string, string>();
  const missing: string[] = [];
  const defaulted: string[] = [];
  const unresolved: string[] = [];
  const held: string[] = [];
  const newPassword = options.password ?? randomPassword;
  const generatedEnv: Record<string, string> = {};
  const generated: GeneratedValues = { env: generatedEnv };

  // Each running service's secrets: generated once, then kept (Postgres's as `dbPassword`); for
  // preview templates, the server's placeholder.
  const secrets: Record<string, Record<string, string>> = {};
  const secret = (service: PlanService, name: string): string => {
    const known = secrets[service.name]?.[name];
    if (known !== undefined) return known;
    const format = serviceSecrets(service).find((s) => s.name === name)?.format;
    let value: string;
    if (templates) {
      value = previewSecret(`${service.name}-${name}`, secretFormat(format));
    } else if (service.kind === "postgres" && name === "password") {
      value = options.previous?.dbPassword ?? newPassword();
      generated.dbPassword = value;
    } else {
      value =
        options.previous?.services?.[service.name]?.[name] ??
        options.password?.() ??
        newSecretValue(format);
      generated.services ??= {};
      generated.services[service.name] = { ...generated.services[service.name], [name]: value };
    }
    secrets[service.name] = { ...secrets[service.name], [name]: value };
    return value;
  };
  for (const service of plan.services.filter((s) => s.enabled)) {
    for (const { name } of serviceSecrets(service)) secret(service, name);
  }
  const postgres = serviceOf(plan, "postgres");
  const db =
    postgres === undefined
      ? undefined
      : { user: "app", name: "app", password: secret(postgres, "password") };
  for (const [name, value] of serviceAppVariables(plan, secret)) app.set(name, value);
  for (const [name, value] of Object.entries(options.storageServer ?? {})) app.set(name, value);

  const encryptedEnv = options.encryptedEnv;
  const encryptedOwned: string[] = [];
  /** Required variables without a value here, so the file whose names can't be read has to have them. */
  const expected: string[] = [];
  if (encryptedEnv !== undefined) {
    const managed = new Set<string>([
      ...app.keys(),
      ...serviceFilledNames(plan),
      ...composeEnvironmentNames(plan),
    ]);
    for (const variable of plan.app.env) {
      if (variable.source === "generated" || variable.source === "derived") {
        managed.add(variable.name);
      }
    }
    checkHostedBuildSecrets(plan, encryptedEnv);
    const colliding = [...encryptedEnv.names].filter((name) => managed.has(name)).sort();
    if (colliding.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Both ${encryptedEnv.file} and OpsCrew define ${listText(colliding)} (values OpsCrew manages itself). Nothing was changed.`,
        {
          hint: `Remove ${listText(colliding)} from ${encryptedEnv.file} ${removeFromEncrypted(encryptedEnv)} so OpsCrew supplies its own values, then run the command again.`,
        },
      );
    }
  }

  const interactive = options.ask !== undefined || options.askBatch !== undefined;
  const applyResolvedValue = (
    variable: DeployPlan["app"]["env"][number],
    value: string | undefined,
    users: boolean,
  ) => {
    if (value === undefined || !usable([variable.name, value])) {
      (variable.optional === true ? defaulted : missing).push(variable.name);
      return;
    }
    if (isBuildValue(variable)) {
      if (/[\r\n]/.test(value)) {
        throw new OpsCrewError("INVALID_INPUT", `${variable.name} must be a single line.`);
      }
      (variable.secret ? buildSecrets : build).set(variable.name, value);
    } else {
      (users && templates ? own : app).set(variable.name, value);
    }
  };
  const pendingQuestions: {
    variable: DeployPlan["app"]["env"][number];
    question: EnvQuestion;
    keptValue: string | undefined;
  }[] = [];

  for (const variable of plan.app.env) {
    if (app.has(variable.name) || variable.name === "PORT") continue;
    if (
      encryptedEnv !== undefined &&
      variable.source === "user" &&
      readsFromEncryptedFile(plan, variable) &&
      encryptedEnv.names.has(variable.name)
    ) {
      encryptedOwned.push(variable.name);
      continue;
    }
    if (
      encryptedEnv?.unread === true &&
      variable.source === "user" &&
      readsFromEncryptedFile(plan, variable) &&
      !templates &&
      options.store?.held.has(variable.name) !== true
    ) {
      // The local file of a terminal's run has development values: nothing says they belong here.
      const known =
        options.store?.given[variable.name] ??
        (interactive ? undefined : local.get(variable.name)) ??
        keptValues?.[variable.name];
      if (known !== undefined && usable([variable.name, known])) {
        applyResolvedValue(variable, known, true);
      } else if (variable.optional !== true) expected.push(variable.name);
      continue;
    }
    const optional = variable.optional === true;
    const derived = variable.source === "derived";
    const hostList = derived ? hostListKind(variable.name) : undefined;
    const alias = derived ? serviceUrlKind(variable.name) : undefined;
    const aliased = alias === undefined ? undefined : urlService(plan, alias);
    const serviceUrl =
      aliased === undefined
        ? derived
          ? (storageValue(variable.name, plan, options.storage) ??
            sqliteVariableValue(variable.name, plan) ??
            choosingSettingValue(variable.name, plan))
          : undefined
        : serviceSpec(aliased.kind).address({
            plan,
            service: aliased,
            secretRef: (name) => secret(aliased, name),
          });
    const fixed = derived ? fixedProductionValue(variable.name, plan) : undefined;
    // The file of a non-interactive run holds production values; the local `.env` of an
    // interactive run holds development ones (`APP_ENV=local`), so it never overrides a default,
    // nor a preview's values file, whose generated values the preview server makes.
    const userValue = interactive || templates ? undefined : local.get(variable.name);
    const format = GENERATED_FORMATS.get(variable.name);
    const inStore = options.store?.held.has(variable.name) === true;
    const given = options.store?.given[variable.name];
    /** The value is the user's own, which preview templates keep apart. */
    let users = false;
    let value: string | undefined;
    if (serviceUrl !== undefined) {
      value = serviceUrl;
    } else if (hostList !== undefined || (derived && addressVariable(variable.name))) {
      value =
        hostList !== undefined
          ? hostListValue(hostList, plan, options.serverHost)
          : variable.name === "PHX_HOST"
            ? phxHostValue(plan, options.serverHost)
            : appUrlValue(plan, options.serverHost);
      if (value === undefined) {
        unresolved.push(variable.name);
        continue;
      }
    } else if (fixed !== undefined) {
      value = userValue ?? fixed;
    } else if (variable.source === "generated" && templates) {
      value = previewSecret(variable.name, format ?? "hex32");
    } else if (given !== undefined) {
      value = given;
    } else if (
      inStore &&
      userValue === undefined &&
      (options.store?.stays?.has(variable.name) === true ||
        (keptValues?.[variable.name] === undefined &&
          options.previous?.env?.[variable.name] === undefined))
    ) {
      held.push(variable.name);
      // What this computer generated isn't the app's, but stays here until that is recorded.
      const own = options.previous?.env?.[variable.name];
      if (own !== undefined) generatedEnv[variable.name] = own;
      continue;
    } else if (variable.source === "generated") {
      // An injected source wins, so a caller that cannot know new values (drift) sees its marker.
      const generate = options.password ?? (() => newGeneratedValue(variable.name));
      // One in the record alone was set by hand where the app ran before (#540): what the app signed
      // or encrypted with it needs that very value.
      value =
        userValue ??
        options.previous?.env?.[variable.name] ??
        keptValues?.[variable.name] ??
        generate();
      if (userValue === undefined) generatedEnv[variable.name] = value;
    } else if (options.askBatch !== undefined) {
      const keptValue = keptValues?.[variable.name];
      pendingQuestions.push({
        variable,
        keptValue,
        question: {
          name: variable.name,
          secret: variable.secret,
          environment: options.local?.environment ?? "prod",
          localFile: options.local?.file ?? ".env",
          localValueAvailable: local.has(variable.name),
          ...(keptValue === undefined ? {} : { keptValueAvailable: true as const }),
          optional,
        },
      });
      continue;
    } else if (options.ask) {
      const keptValue = keptValues?.[variable.name];
      const answer = await options.ask({
        name: variable.name,
        secret: variable.secret,
        environment: options.local?.environment ?? "prod",
        localFile: options.local?.file ?? ".env",
        localValueAvailable: local.has(variable.name),
        ...(keptValue === undefined ? {} : { keptValueAvailable: true as const }),
        optional,
      });
      if ("useLocal" in answer) value = local.get(variable.name);
      else if ("keep" in answer) value = keptValue;
      else if ("value" in answer) value = answer.value;
    } else {
      // The values file wins; a value it lacks comes from the earlier run's.
      value = local.get(variable.name) ?? keptValues?.[variable.name];
      users = true;
    }
    applyResolvedValue(variable, value, users);
  }

  if (options.askBatch !== undefined && pendingQuestions.length > 0) {
    const answers = await options.askBatch(
      pendingQuestions.map((entry) => entry.question),
      {
        hasRecordedValues:
          options.hasRecordedValues === true ||
          (options.kept !== undefined && Object.keys(options.kept).length > 0),
      },
    );
    for (const { variable, keptValue } of pendingQuestions) {
      const answer = answers[variable.name] ?? { skip: true };
      let value: string | undefined;
      if ("useLocal" in answer) value = local.get(variable.name);
      else if ("keep" in answer) value = keptValue;
      else if ("value" in answer) value = answer.value;
      applyResolvedValue(variable, value, false);
    }
  }

  // The earlier values a rotation kept beside a generated secret (`APP_PREVIOUS_KEYS`), while
  // OpsCrew still generates that secret and gives the variable (not one the plan names itself).
  for (const [name, variable] of Object.entries(PREVIOUS_VALUES)) {
    const kept = options.previous?.env?.[variable];
    if (
      generatedEnv[name] === undefined ||
      !kept ||
      !previousValueVariables(plan).includes(variable)
    ) {
      continue;
    }
    app.set(variable, kept);
    generatedEnv[variable] = kept;
  }

  if (missing.length > 0 && !interactive && !templates && options.store === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Production values are missing for: ${missing.join(", ")}.`,
      {
        hint: "Add them to the file in OPSCREW_APP_ENV_FILE, or run `opscrew provision` in a terminal to type them in.",
      },
    );
  }

  const sorted = (entries: Iterable<[string, string]>) =>
    Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)));
  const allBuild = [...build.entries(), ...buildSecrets.entries()];
  const encryptedNotes =
    encryptedEnv === undefined
      ? undefined
      : [
          `${encryptedEnv.file} holds ${encryptedOwned.length > 0 ? listText([...encryptedOwned].sort()) : "your encrypted values"} (decrypted on the runner at deploy time, never sent to the Git host); change them ${ENCRYPTION_TOOLS[encryptedEnv.tool].change(encryptedEnv.file)}.`,
          ...(encryptedEnv.unread === true ? [unreadNote(encryptedEnv.file, expected.sort())] : []),
        ];
  return {
    appEnv: appEnvText(Object.fromEntries(app)),
    buildEnv: buildLinesText(Object.fromEntries(build)),
    buildSecrets: buildLinesText(Object.fromEntries(buildSecrets)),
    names: [...new Set([...app.keys(), ...own.keys(), ...allBuild.map(([name]) => name)])].sort(),
    defaulted,
    unresolved,
    generated,
    values: {
      app: sorted(app.entries()),
      build: sorted(allBuild),
      ...(db !== undefined ? { db } : {}),
      services: secrets,
    },
    ...(templates ? { preview: { values: sorted(own.entries()), missing } } : {}),
    ...(options.store === undefined ? {} : { missing, held }),
    ...(encryptedNotes === undefined ? {} : { notes: encryptedNotes }),
    ...(encryptedEnv === undefined ? {} : { encryptedEnvNames: [...encryptedOwned].sort() }),
  };
}
