/**
 * What a promotion changes in the env files of the servers that run the app (feature 057): the
 * promotion rewrites them there, and `opscrew provision` stores the same as deploy secrets when it
 * publishes a promotion made during a Cloudflare move.
 */
import { errorMessage, OpsCrewError } from "@opscrew/core";
import {
  CREATED_ENV_SECRETS,
  createdEnvFiles,
  createdSetEnvFiles,
  hasWorkerDbEnv,
  processServices,
  RELEASE_DB_ENV,
  releaseVariables,
  WORKER_DB_ENV,
  workerVariables,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  type PlanService,
  poolServers,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  copyServerAppEnv,
  dotenvLine,
  parseDotenv,
  readDotenvLine,
  readValidJson,
} from "../shared";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";

/** One env file on a server, with each variable whose value the promotion changes. */
export interface EnvFileChange {
  file: string;
  /** By name: the value with the old primary, and with the new one. */
  changes: Map<string, [string, string]>;
}

/** A server that runs the app: its env files that change, and the processes restarted there. */
export interface ServerSwitch {
  server: string;
  files: EnvFileChange[];
  restart: string[];
}

/** Each variable `before` and `after` both have, with its two values, where they differ. */
function differing(
  before: Record<string, string>,
  after: Record<string, string>,
): Map<string, [string, string]> {
  const changes = new Map<string, [string, string]>();
  for (const [name, old] of Object.entries(before)) {
    const now = after[name];
    if (now !== undefined && now !== old) changes.set(name, [old, now]);
  }
  return changes;
}

/** The app's services' passwords this computer keeps, by service, then by the secret's name. */
export async function keptServiceSecrets(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<Record<string, Record<string, string>>> {
  const values = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const services: Record<string, Record<string, string>> = { ...values.services };
  for (const service of plan.services) {
    if (service.kind === "postgres" && values.dbPassword !== undefined) {
      services[service.name] = { ...services[service.name], password: values.dbPassword };
    }
  }
  return services;
}

/**
 * The app's settings as each server gets them from a plan, by name, and the services' passwords in
 * them, with what this computer keeps for `before`'s services.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer does not keep a service's
 * generated password.
 */
async function renderedSettings(deps: Pick<PhaseDeps, "paths">, before: DeployPlan) {
  const services = await keptServiceSecrets(deps, before);
  const notKept = (what: string) =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer does not keep the generated passwords of the app's services (${what}), so OpsCrew cannot give the app the new primary's address. Nothing was changed.`,
      {
        hint: "Run the command on the computer that set up the app with `npx opscrew provision`: it keeps the generated values.",
      },
    );
  const secret = (service: PlanService, name: string): string => {
    const value = services[service.name]?.[name];
    if (value === undefined) throw notKept(`${service.name} has no ${name}`);
    return value;
  };
  const appEnv = (plan: DeployPlan, server: string): Record<string, string> => {
    try {
      const text = copyServerAppEnv(plan, { values: { app: {}, build: {}, services } }, server);
      return Object.fromEntries(parseDotenv(text));
    } catch (error) {
      throw notKept(errorMessage(error).replace(/\.$/, ""));
    }
  };
  return { secret, appEnv };
}

/** An env file of the created servers' copies, on the app's server, and what changes in it. */
export interface CreatedEnvChange extends EnvFileChange {
  /** The deploy secret with its text, by unprefixed name. */
  secret: string;
  /** The file the next deploy's upload replaces, which has the same text. */
  uploaded: string;
}

/**
 * The same for the copies on servers created on demand (100): `app` keeps one set of env files for
 * all of them. Nothing for an app without them.
 * @throws OpsCrewError as {@link serverSwitches}.
 */
export async function createdSwitch(
  deps: Pick<PhaseDeps, "paths">,
  before: DeployPlan,
  after: DeployPlan,
): Promise<CreatedEnvChange[]> {
  const [created] = poolServers(after);
  if (created === undefined) return [];
  const { secret, appEnv } = await renderedSettings(deps, before);
  const uploads = createdEnvFiles(after);
  return createdSetEnvFiles(after)
    .map(({ file, secret: name }, i) => ({
      file,
      secret: name,
      uploaded: uploads[i]?.file ?? file,
      changes:
        name === CREATED_ENV_SECRETS.appEnv
          ? differing(appEnv(before, created.name), appEnv(after, created.name))
          : differing(
              workerVariables(before, secret, created.name),
              workerVariables(after, secret, created.name),
            ),
    }))
    .filter(({ changes }) => changes.size > 0);
}

/**
 * The servers that run the app (its own, then the copies' of 033), each with its env files as the
 * deploy renders them before and after the promotion (`app.env`, and the release's and workers'
 * database env files), the variables that change in them, and its processes.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer does not keep a service's
 * generated password.
 */
export async function serverSwitches(
  deps: Pick<PhaseDeps, "paths">,
  before: DeployPlan,
  after: DeployPlan,
): Promise<ServerSwitch[]> {
  const { secret, appEnv } = await renderedSettings(deps, before);
  return [APP_SERVER, ...appCopyServers(after)].map((server) => {
    const processes = processServices(after, server);
    const workers = hasWorkerDbEnv(after) && (server === APP_SERVER || processes.length > 0);
    const files: EnvFileChange[] = [
      { file: "app.env", changes: differing(appEnv(before, server), appEnv(after, server)) },
      {
        file: RELEASE_DB_ENV.file,
        changes:
          server === APP_SERVER
            ? differing(releaseVariables(before, secret), releaseVariables(after, secret))
            : new Map(),
      },
      {
        file: WORKER_DB_ENV.file,
        changes: workers
          ? differing(
              workerVariables(before, secret, server),
              workerVariables(after, secret, server),
            )
          : new Map(),
      },
    ];
    const web = server === APP_SERVER || (after.app.servers ?? []).includes(server);
    return {
      server,
      files: files.filter((file) => file.changes.size > 0),
      restart: [...(web ? ["app"] : []), ...processes],
    };
  });
}

/** `text`, an env file, with each variable `changes` names holding its new value where it held the old one. */
export function withEnvChanges(text: string, changes: Map<string, [string, string]>): string {
  return text
    .split("\n")
    .map((line) => {
      const variable = readDotenvLine(line);
      const pair = variable === undefined ? undefined : changes.get(variable[0]);
      return variable !== undefined && pair !== undefined && variable[1] === pair[0]
        ? dotenvLine(variable[0], pair[1])
        : line;
    })
    .join("\n");
}
