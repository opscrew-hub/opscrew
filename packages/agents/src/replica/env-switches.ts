/**
 * What a promotion changes in the env files of the servers that run the app (feature 057): the
 * promotion rewrites them there, and `opscrew provision` stores the same as deploy secrets when it
 * publishes a promotion made during a Cloudflare move.
 */
import { errorMessage, OpsCrewError } from "@opscrew/core";
import {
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
