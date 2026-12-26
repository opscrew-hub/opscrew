import { isAbsolute, join } from "node:path";
import {
  isBcryptHash,
  OpsCrewError,
  type Redactor,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import { PREVIOUS_VALUES } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  PostgresDataGenerationSchema,
  publicServiceVariableNames,
  WireGuardKeySchema,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { readAppValues } from "../values/record";
import {
  type AppEnvironment,
  addressVariable,
  fixedProductionValue,
  type GeneratedValues,
  parseDotenv,
  publicSplitSetting,
} from "./app-env";
import { readValidJson } from "./files";

/** Private file (0600) beside the deploy key holding generated values between runs. */
export function generatedValuesFile(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "generated_values.json");
}

/**
 * The self-hosted monitoring's values in the generated values (`monitoring`): its two passwords,
 * each generated once, and the monitoring server of another environment this one has an interface
 * on, so provision can take it off again once monitoring is off there.
 */
export const MonitoringValuesSchema = z.strictObject({
  /** Grafana's admin password, of the stack this environment owns: letters, digits, `-`, `_`. */
  grafanaAdminPassword: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,128}$/)
    .optional(),
  /** The Postgres monitoring login's (`opscrew_monitor`) password: letters and digits. */
  postgresPassword: z
    .string()
    .regex(/^[A-Za-z0-9]{16,128}$/)
    .optional(),
  /**
   * The login may be on a Postgres of this environment with a password not kept yet: set before
   * its grant is applied, replaced by `postgresPassword` once Alloy runs with it, so turning
   * monitoring off removes the login either way.
   */
  login: z.literal(true).optional(),
  /** The other environment's plan file, its monitoring server, and this network's interface there. */
  owner: z.strictObject({ plan: z.string(), server: z.string(), interface: z.string() }).optional(),
});

/** The shared-header origin-verification token kept in `generated_values.json` (ADR 0038 D6). */
export const EdgeOriginTokenSchema = z.strictObject({
  current: z.string().regex(/^[0-9a-f]{64}$/),
  previous: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

/**
 * The app's storage server's generated values (`storage`, feature 076, plan design 9): the number
 * of the links' signing key (`STORAGE_SIGNING_KEY_ID` is `k<key>`), its secret, and the SFTP
 * login's key pair (the server gets only its public half).
 */
export const StorageValuesSchema = z.strictObject({
  key: z.int().positive(),
  /** 32 random bytes as lower-case hex. */
  secret: z.string().regex(/^[0-9a-f]{64}$/),
  /** `-----BEGIN OPENSSH PRIVATE KEY-----` …, with its final newline. */
  sftpPrivateKey: z.string().startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n"),
  /** `ssh-ed25519 AAAA… <comment>`. */
  sftpPublicKey: z.string().startsWith("ssh-ed25519 "),
});

/** The generated values provision keeps (`generated_values.json`), as far as they are secrets. */
export const GeneratedValuesSchema = z.object({
  dbPassword: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  services: z.record(z.string(), z.record(z.string(), z.string().min(1))).optional(),
  /** The private network's WireGuard private keys, by member (`app` or an extra server's name). */
  network: z.record(z.string(), z.string().min(1)).optional(),
  /** Per-peer-pair 256-bit WireGuard preshared keys, by sorted pair key (`a:b`, #196). */
  networkPresharedKeys: z.record(z.string(), z.string().min(1)).optional(),
  /** Each device login's password, by `<device>/<service>`. */
  grants: z.record(z.string(), z.string().min(1)).optional(),
  /** The self-hosted monitoring's values; damaged ones read as none (writing them stops). */
  monitoring: MonitoringValuesSchema.optional().catch(undefined),
  /** PostgreSQL extensions recorded per service when provision creates the database (045). */
  postgresExtensions: z.record(z.string(), z.array(z.string())).optional(),
  postgresDataGenerations: z.record(z.string(), PostgresDataGenerationSchema).optional(),
  /** Shared origin-verification header token(s) for `shared-header` edges (Bunny.net, Gcore). */
  edgeOriginToken: EdgeOriginTokenSchema.optional().catch(undefined),
  /** Opt-in HTTP Basic Auth htpasswd entry (`<username>:<bcrypt-hash>`, feature 055); never in git. */
  basicAuth: z.string().min(1).optional(),
  /** The app's storage server's values; damaged ones read as none (writing them stops). */
  storage: StorageValuesSchema.optional().catch(undefined),
  /**
   * Every host of the database and the cache OpsCrew connected the app to at its cloud (#540): one
   * the app has another address of is the user's own, and stays the app's.
   */
  managedHosts: z
    .object({ database: z.array(z.string()).optional(), cache: z.array(z.string()).optional() })
    .optional()
    .catch(undefined),
  /**
   * An apply began to update a server of OpsCrew 0.2.17 or before, whose settings the user put
   * there by hand (#540); gone once that provision is through.
   */
  earlierServer: z.literal(true).optional().catch(undefined),
  /** The workers and jobs beside the app on its cloud's server, by the last whole provision (110). */
  serverProcesses: z.array(z.string()).optional().catch(undefined),
  /**
   * A WordPress site's first admin, made by `opscrew wordpress install` (083, T8312); `pending`
   * while its install hasn't said it finished.
   */
  wordpressAdmin: z
    .strictObject({
      user: z.string().min(1),
      password: z.string().min(1),
      pending: z.literal(true).optional(),
    })
    .optional(),
});

/**
 * The generated values file as an object, with every other value kept as it is; what OpsCrew writes
 * into `network` must be WireGuard keys.
 */
const GeneratedFileSchema = z.looseObject({
  env: GeneratedValuesSchema.shape.env,
  services: GeneratedValuesSchema.shape.services,
  network: z.record(z.string(), WireGuardKeySchema).optional(),
  networkPresharedKeys: z.record(z.string(), WireGuardKeySchema).optional(),
  grants: GeneratedValuesSchema.shape.grants,
  monitoring: MonitoringValuesSchema.optional(),
  storage: StorageValuesSchema.optional(),
});

/**
 * The values the previous-value variable `name` (of `PREVIOUS_VALUES`) holds in `value`, its comma
 * list's entries in order without a `<version>:` (Better Auth's; Laravel's keys start `base64:`),
 * so each can be registered or searched for on its own; none for any other variable.
 */
export function previousEntries(name: string, value: string): string[] {
  if (!Object.values(PREVIOUS_VALUES).includes(name)) return [];
  return value
    .split(",")
    .map((entry) => entry.replace(/^\d+:/, ""))
    .filter((entry) => entry !== "");
}

/** The app's values by name, and the services' secrets. */
interface AppSecrets {
  named: Record<string, string>;
  secrets: string[];
}

/**
 * Registers the app's values with the redactor, so none shows in OpsCrew's text: every app and
 * build value except the app's address (host lists and `APP_URL`, `addressVariable`), the split
 * settings that hold no secret (`publicSplitSetting`: a host, a port, a database or user name) and
 * fixed production words, each service's generated secrets, and the private network's keys, the
 * device logins' passwords, the self-hosted monitoring's passwords and the storage server's
 * signing secret and SFTP key this computer keeps. `environment` is the one provision just
 * assembled. Without it, the values this computer keeps: the generated values, and the production
 * values in the file `OPSCREW_APP_ENV_FILE` names.
 * @throws OpsCrewError `INVALID_INPUT` when `OPSCREW_APP_ENV_FILE` names a file that does not exist.
 */
export async function registerAppSecrets(
  deps: Pick<PhaseDeps, "redactor" | "paths" | "env">,
  plan: DeployPlan,
  environment?: Pick<AppEnvironment, "values">,
): Promise<void> {
  const generated = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const { named, secrets } =
    environment === undefined
      ? await keptSecrets(deps, plan, generated)
      : assembledSecrets(environment);
  registerNamedValues(deps.redactor, named, publicServiceVariableNames(plan));
  // Each service's generated secrets (Postgres's password among them).
  for (const value of secrets) deps.redactor.addLiteral(value, "app-env");
  for (const key of Object.values(generated.network ?? {})) {
    deps.redactor.addLiteral(key, "network-key");
  }
  for (const psk of Object.values(generated.networkPresharedKeys ?? {})) {
    deps.redactor.addLiteral(psk, "network-psk");
  }
  for (const password of Object.values(generated.grants ?? {})) {
    deps.redactor.addLiteral(password, "app-env");
  }
  const { grafanaAdminPassword, postgresPassword } = generated.monitoring ?? {};
  for (const password of [grafanaAdminPassword, postgresPassword]) {
    if (password !== undefined) deps.redactor.addLiteral(password, "monitoring-password");
  }
  const { current: edgeCurrent, previous: edgePrevious } = generated.edgeOriginToken ?? {};
  for (const token of [edgeCurrent, edgePrevious]) {
    if (token !== undefined) deps.redactor.addLiteral(token, "edge-origin-token");
  }
  if (generated.basicAuth !== undefined) {
    deps.redactor.addLiteral(generated.basicAuth, "basic-auth");
  }
  if (generated.storage !== undefined) registerStorageValues(deps.redactor, generated.storage);
  if (generated.wordpressAdmin !== undefined) {
    deps.redactor.addLiteral(generated.wordpressAdmin.password, "wordpress-admin-password");
  }
}

/** Registers the storage server's signing secret and SFTP private key with the redactor. */
export function registerStorageValues(
  redactor: Pick<Redactor, "addLiteral">,
  values: z.output<typeof StorageValuesSchema>,
): void {
  redactor.addLiteral(values.secret, "storage-signing-secret");
  redactor.addLiteral(values.sftpPrivateKey, "storage-sftp-key");
}

/**
 * The storage server's values of the app that hold no secret (plan, "The app's values"): its
 * address, port, login name, host key and the signing key's id, which OpsCrew's text shows as
 * usual.
 */
const PUBLIC_STORAGE_VALUES = new Set([
  "STORAGE_URL",
  "STORAGE_SIGNING_KEY_ID",
  "STORAGE_SFTP_HOST",
  "STORAGE_SFTP_PORT",
  "STORAGE_SFTP_USER",
  "STORAGE_SFTP_HOST_KEY",
]);

/**
 * Registers the app's values `named` (by variable name) with the redactor, except the app's
 * address, the split settings and mapped service fields (`publicNames`) that hold no secret, and
 * fixed production words.
 */
export function registerNamedValues(
  redactor: Pick<Redactor, "addLiteral">,
  named: Readonly<Record<string, string>>,
  publicNames: ReadonlySet<string>,
): void {
  for (const [name, value] of Object.entries(named)) {
    // Host lists and APP_URL hold the domain (or the address), and DB_HOST and the like (plus any
    // non-secret field mapped through `services[].variables`) hold a service's address or name,
    // which OpsCrew's own messages show as usual; a fixed production setting is a plain word
    // (`production`), and the storage server's public values are its address and login. None is
    // masked.
    if (
      // Symfony's DEFAULT_URI too, for every app, on purpose: it holds the app's address.
      !addressVariable(name) &&
      !publicSplitSetting(name) &&
      !publicNames.has(name) &&
      !PUBLIC_STORAGE_VALUES.has(name) &&
      fixedProductionValue(name) !== value
    ) {
      redactor.addLiteral(value, "app-env");
      for (const entry of previousEntries(name, value)) redactor.addLiteral(entry, "app-env");
    }
  }
}

function assembledSecrets({ values }: Pick<AppEnvironment, "values">): AppSecrets {
  return {
    named: { ...values.app, ...values.build },
    secrets: Object.values(values.services).flatMap(Object.values),
  };
}

/** The app's values on this computer, without asking for any. */
async function keptSecrets(
  deps: Pick<PhaseDeps, "paths" | "env">,
  plan: DeployPlan,
  generated: z.output<typeof GeneratedValuesSchema>,
): Promise<AppSecrets> {
  // The values recorded at the last run (`app_values.json`), then the generated ones.
  const recorded = await readAppValues(deps);
  const named: Record<string, string> = {
    ...recorded?.app,
    ...recorded?.build,
    ...generated.env,
  };
  const file = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if (file) {
    const text = await readTextIfExists(isAbsolute(file) ? file : join(deps.paths.root, file));
    if (text === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OPSCREW_APP_ENV_FILE points to ${file}, which does not exist.`,
      );
    }
    const values = parseDotenv(text);
    for (const { name } of plan.app.env) {
      const value = values.get(name);
      if (value !== undefined) named[name] = value;
    }
  }
  const services = Object.values(generated.services ?? {}).flatMap(Object.values);
  const db = generated.dbPassword === undefined ? [] : [generated.dbPassword];
  return { named, secrets: [...services, ...db] };
}

/**
 * Writes `edit` of the generated values (`{}` without the file) over them (0600).
 * @throws OpsCrewError `ARTIFACT_INVALID` when the file is there but damaged (not a JSON object, or
 * a value OpsCrew writes not as it writes it): its values are never overwritten.
 */
export async function changeGenerated(
  deps: Pick<PhaseDeps, "paths">,
  edit: (values: z.output<typeof GeneratedFileSchema>) => Record<string, unknown>,
): Promise<void> {
  const file = generatedValuesFile(deps);
  const text = await readTextIfExists(file);
  let json: unknown = {};
  if (text !== undefined) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  const parsed = GeneratedFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `OpsCrew's generated values (${file}) are damaged, so OpsCrew wrote nothing into them.`,
      {
        hint: "Fix the JSON in that file, or restore it from your recovery copy, then run the command again.",
      },
    );
  }
  await writeFileAtomic(file, `${JSON.stringify(edit(parsed.data))}\n`);
}

/**
 * `made`, a run's generated values, with the passwords `before` has of services that left the plan:
 * their data stays where the app runs, so one that comes back needs the password it had (#580).
 */
export function withLeftPasswords(
  made: GeneratedValues,
  before: GeneratedValues | undefined,
): GeneratedValues {
  const dbPassword = made.dbPassword ?? before?.dbPassword;
  const services = { ...before?.services, ...made.services };
  return {
    ...made,
    ...(dbPassword === undefined ? {} : { dbPassword }),
    ...(Object.keys(services).length === 0 ? {} : { services }),
  };
}

/**
 * Sets the entries of the generated values' `network` (member → WireGuard private key) or
 * `grants` (`<device>/<service>` → password), or removes those given as `undefined`, keeping
 * every other value of the file (0600).
 * @throws OpsCrewError `ARTIFACT_INVALID` when the file is damaged ({@link changeGenerated}).
 */
export async function recordGeneratedEntries(
  deps: Pick<PhaseDeps, "paths">,
  field: "network" | "networkPresharedKeys" | "grants",
  entries: Record<string, string | undefined>,
): Promise<void> {
  await changeGenerated(deps, (values) => {
    const next: Record<string, string | undefined> = { ...values[field], ...entries };
    for (const [name, value] of Object.entries(next)) if (value === undefined) delete next[name];
    return { ...values, [field]: next };
  });
}

/**
 * Reads the locally stored HTTP Basic Auth htpasswd entry (`<username>:<bcrypt-hash>`) from
 * `generated_values.json` when `plan.security.basicAuth` is enabled, verifies the username matches
 * `plan.security.basicAuth.username` and the hash is valid bcrypt, and registers it with the
 * redactor. Fails closed if the entry is missing or mismatched.
 */
export async function requireBasicAuthSecret(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: Pick<DeployPlan, "security" | "environment" | "app">,
): Promise<string | undefined> {
  const auth = plan.security.basicAuth;
  if (auth === undefined) return undefined;
  const generated = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  const entry = generated?.basicAuth?.trim();
  const colon = entry === undefined ? -1 : entry.indexOf(":");
  const user = colon > 0 ? entry?.slice(0, colon) : undefined;
  const hash = colon > 0 ? entry?.slice(colon + 1) : undefined;
  const envName = plan.environment?.name ?? "prod";
  if (entry === undefined || user !== auth.username || hash === undefined || !isBcryptHash(hash)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This environment enables HTTP Basic Auth for "${auth.username}", but its bcrypt hash is missing or does not match "${auth.username}" in OpsCrew's local secrets on this computer. Nothing was deployed without it.`,
      {
        hint: `Run \`opscrew env set ${envName} --basic-auth ${auth.username}\` to set the password on this computer (or restore OpsCrew's local secrets with \`opscrew secrets restore\`), then run \`opscrew provision\` again.`,
      },
    );
  }
  deps.redactor.addLiteral(hash, "basic-auth-hash");
  deps.redactor.addLiteral(entry, "basic-auth");
  return entry;
}
