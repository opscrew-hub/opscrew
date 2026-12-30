/**
 * The app's settings around a move's switch (feature 018): `app.env` on the app's server, which
 * the deploy writes from the GitHub secret `OPSCREW_APP_ENV`. The switch changes only the moving
 * service's address in them, and its host in split settings (`DB_HOST`, `REDIS_HOST`, a mapped
 * host). With a PostgreSQL's two logins (`logins: separate`, 047), the release command's
 * `release.db.env` (from `OPSCREW_RELEASE_DB_ENV`) holds the owner's address and follows too, and
 * beside its pooler (050) the workers' `worker.db.env` (from `OPSCREW_WORKER_DB_ENV`) the
 * database's own address. Their text holds secrets: it is never logged, shown or audited.
 */
import type { CommandResult } from "@opscrew/contracts";
import { errorMessage, OpsCrewError, type Redactor } from "@opscrew/core";
import {
  agentReload,
  appDir,
  DEPLOY_SECRETS,
  maskFileScript,
  RELEASE_DB_ENV,
  releaseVariables,
  serviceSpec,
  WORKER_DB_ENV,
  workerVariables,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type Move,
  type PlanService,
  postgresLogins,
  postgresPooler,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitHubSetup } from "../provision/credentials";
import { deploySecretPlace, setSecretAt } from "../provision/secrets";
import { dotenvLine, readValidJson, serverWords } from "../shared";
import {
  readServerEncryptedEnvNames,
  serviceAppVariables,
  stripEncryptedEnvText,
} from "../shared/app-env";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { recordAppEnvText } from "../values/record";
import type { MoveShell } from "./shells";

/** The app's settings file on its server. */
function appEnvFile(plan: DeployPlan): string {
  return `${appDir(plan)}/app.env`;
}

/**
 * The env files beside `app.env` on the app's server that hold a moving PostgreSQL's address too:
 * the release command's with its two logins (047), and the workers' beside its pooler (050).
 */
const DB_ENV_FILES = [
  {
    ...RELEASE_DB_ENV,
    what: "the release command's settings",
    has: postgresLogins,
    variables: releaseVariables,
  },
  {
    ...WORKER_DB_ENV,
    what: "the workers' settings",
    has: postgresPooler,
    variables: workerVariables,
  },
] as const;

/** One of {@link DB_ENV_FILES} before and after a switch. */
export interface SwitchedDbEnv {
  file: string;
  secret: string;
  what: string;
  before: string;
  after: string;
}

/** The app's settings before and after a move's switch, in the GitHub secret's form. */
export interface SwitchedEnv {
  /** With the moving service's address on `move.from`. */
  before: string;
  /** With its address on `move.to`. */
  after: string;
  /** True when the app's server holds `after` already: an earlier window switched them. */
  switched: boolean;
  /**
   * The env files beside `app.env` that follow the switch ({@link DB_ENV_FILES}), when the moving
   * service is a PostgreSQL with two logins (047) or a pooler (050); none otherwise.
   */
  dbFiles: SwitchedDbEnv[];
}

/** {@link SwitchedEnv} that may go to the Git host ({@link storeAppEnv}). */
export interface StorableEnv extends SwitchedEnv {
  /** The names the last deploy decrypted (116), whose values never go there; none without any. */
  encryptedNames: ReadonlySet<string> | undefined;
}

/** One side of a switch: the settings before it, or after it. */
export type EnvSide = "before" | "after";

/**
 * `text`'s lines (no final newline) with each `NAME=value` line that holds `pair(NAME)`'s first
 * value holding its second instead, and a final newline.
 */
function swapped(text: string, pair: (name: string) => [string, string] | undefined): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  return `${lines
    .map((line) => {
      const name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
      const values = name === undefined ? undefined : pair(name);
      return name !== undefined && values !== undefined && line === dotenvLine(name, values[0])
        ? dotenvLine(name, values[1])
        : line;
    })
    .join("\n")}\n`;
}

/** Reads `file` on the app's server, or stops plainly, changing nothing. */
async function readSettings(app: MoveShell, file: string, what: string): Promise<string> {
  const result = await app.remote.run(`cat ${file}`, { timeoutMs: 60_000 });
  if (result.exitCode === 0) return result.stdout;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read ${what} on ${serverWords(app.name)} (exit code ${result.exitCode}). Nothing was changed.`,
    { hint: "Check that the app is deployed there, then run `opscrew provision` again." },
  );
}

/**
 * Reads the app's settings on its server (`app`) and gives them before and after the switch of
 * `move`: each variable that holds the moving service's address (as OpsCrew writes it, with the
 * password this computer keeps) on one server, with its address on the other, and each variable
 * OpsCrew fills with the service's host or another of its settings by name (`serviceAppVariables`:
 * `DB_HOST`, `REDIS_HOST`, a mapped host) that holds its value on one server, with the other's.
 * @throws OpsCrewError when the settings cannot be read, or the service's secrets are not on this
 * computer.
 */
export async function switchedEnv(
  deps: Pick<PhaseDeps, "paths">,
  app: MoveShell,
  plan: DeployPlan,
  move: Move,
): Promise<SwitchedEnv> {
  const service = plan.services.find((s) => s.name === move.service);
  if (service === undefined) throw new Error(`The plan has no service ${move.service}.`);
  const generated = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const secretOf = (of: PlanService, name: string) => {
    const value =
      of.kind === "postgres" && name === "password"
        ? generated.dbPassword
        : generated.services?.[of.name]?.[name];
    if (value !== undefined) return value;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer does not keep the ${name} of ${of.name}, so OpsCrew cannot give the app its new address. Nothing was changed.`,
      {
        hint: "Run `opscrew provision` on the computer that set up the app: it keeps the generated values.",
      },
    );
  };
  const at = (step: Move["step"]): DeployPlan => ({ ...plan, move: { ...move, step } });
  const address = (step: Move["step"]) =>
    serviceSpec(service.kind).address({
      plan: at(step),
      service,
      secretRef: (name) => secretOf(service, name),
    });
  const from = address("deployed");
  const to = address("switched");
  // The app's variables by name on each server, its split host lines among them (DB_HOST,
  // REDIS_HOST, a host mapped in `services[].variables`). Only the moving service's values differ
  // between the two, so another service's secrets are never needed: a stand-in serves for them.
  const named = (step: Move["step"]) =>
    Object.fromEntries(
      serviceAppVariables(at(step), (of, name) =>
        of.name === service.name ? secretOf(of, name) : "unchanged",
      ),
    );
  const pair =
    (a: Record<string, string>, b: Record<string, string>) =>
    (name: string): [string, string] | undefined => {
      const [x, y] = [a[name], b[name]];
      return x === undefined || y === undefined ? undefined : [x, y];
    };

  const text = await readSettings(app, appEnvFile(plan), "the app's settings (app.env)");
  const [old, moved] = [named("deployed"), named("switched")];
  const now = swapped(text, () => undefined);
  const before = swapped(
    swapped(text, () => [to, from]),
    pair(moved, old),
  );
  const after = swapped(
    swapped(text, () => [from, to]),
    pair(old, moved),
  );
  const dbFiles: SwitchedDbEnv[] = [];
  for (const { file, secret, what, has, variables } of DB_ENV_FILES) {
    if (!has(service)) continue;
    // The file's variables, with the database's direct address on each server.
    const old = variables(at("deployed"), secretOf);
    const moved = variables(at("switched"), secretOf);
    const text = await readSettings(app, `${appDir(plan)}/${file}`, what);
    dbFiles.push({
      file,
      secret,
      what,
      before: swapped(text, pair(moved, old)),
      after: swapped(text, pair(old, moved)),
    });
  }
  return {
    before,
    after,
    switched: now === after && now !== before,
    dbFiles,
  };
}

/**
 * `env` with the names the last deploy decrypted (116), read right before its settings go to the Git
 * host: whatever only asks where the app is needs none. `held`: until when no deploy may run.
 * @throws OpsCrewError as `readServerEncryptedEnvNames` does, changing nothing.
 */
export async function storableEnv(
  app: MoveShell,
  plan: DeployPlan,
  env: SwitchedEnv,
  held?: string,
): Promise<StorableEnv> {
  const encryptedNames = await readServerEncryptedEnvNames(
    app.remote,
    plan,
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
    held,
  );
  return { ...env, encryptedNames };
}

/**
 * What a failed command on a server said, to follow its description: `: <its error output>`
 * (redacted, at most 300 characters), or ` (exit code <n>)` when it said nothing.
 */
export function failureDetail(
  result: Pick<CommandResult, "exitCode" | "stderr">,
  redactor: Pick<Redactor, "redact">,
): string {
  const said = redactor.redact(result.stderr.trim()).slice(0, 300);
  return said ? `: ${said}` : ` (exit code ${result.exitCode})`;
}

/**
 * Writes `env`'s `side` as the app's settings on its server (`app`), owner-only, each file
 * replaced in one step: the database env files first (the release command's with two logins, 047;
 * the workers' beside a pooler, 050), then `app.env`, which tells whether the switch was made.
 * @throws OpsCrewError `COMMAND_FAILED` with the server's words, never the settings.
 */
export async function writeAppEnv(
  app: MoveShell,
  plan: DeployPlan,
  env: SwitchedEnv,
  side: EnvSide,
  redactor: Pick<Redactor, "redact">,
): Promise<void> {
  const write = async (file: string, text: string, what: string) => {
    const result = await app.remote.run(
      `umask 077 && cat > ${file}.opscrew && mv ${file}.opscrew ${file}`,
      { input: text, timeoutMs: 60_000 },
    );
    if (result.exitCode === 0) return;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not write ${what} on ${serverWords(app.name)}${failureDetail(result, redactor)}.`,
      { hint: "Check the free disk space on the app's server (`df -h /srv`)." },
    );
  };
  for (const db of env.dbFiles) await write(`${appDir(plan)}/${db.file}`, db[side], db.what);
  await write(appEnvFile(plan), env[side], "the app's settings (app.env)");
}

/**
 * Rewrites Grafana Alloy's masking file `mask.re` on the app's server from the `app.env` there,
 * with the deploy's own script (`maskFileScript`), so the logs it sends mask the settings' new
 * values too; nothing when Alloy masks no log line on the app's server (neither Grafana Cloud nor
 * self-hosted monitoring is on).
 * @throws OpsCrewError `COMMAND_FAILED` with the server's words, never the settings.
 */
export async function writeMask(
  app: MoveShell,
  plan: DeployPlan,
  redactor: Pick<Redactor, "redact">,
): Promise<void> {
  const script = maskFileScript(plan);
  if (script === "") return;
  const result = await app.remote.run("bash -s", { input: script, timeoutMs: 60_000 });
  if (result.exitCode === 0) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `Could not rewrite Grafana Alloy's masking file (mask.re) on ${serverWords(app.name)}${failureDetail(result, redactor)}.`,
    { hint: "Check the free disk space on the app's server (`df -h /srv`)." },
  );
}

/**
 * Creates OpsCrew's agent for the dashboard again on the app's server (`agentReload`), where the
 * app's folder's compose.yaml runs it, so it masks the settings' new values in the logs it sends:
 * {@link writeAppEnv} replaces the files, and the agent's mounts keep showing the replaced ones.
 * Nothing where the agent doesn't run. A failure only warns: Compose stops the old agent before it
 * creates the new one, and the next deploy starts it again.
 */
export async function reloadAgent(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  app: MoveShell,
  plan: DeployPlan,
): Promise<void> {
  const script = `cd ${appDir(plan)} && ${agentReload(["exit 1"]).join("\n")}`;
  const result = await app.remote
    .run(script, { timeoutMs: 5 * 60_000 })
    .catch((error: unknown) => ({ exitCode: 255, stderr: errorMessage(error) }));
  if (result.exitCode === 0) return;
  deps.reporter.warn(
    `OpsCrew's agent for the dashboard did not start again on ${serverWords(app.name)} after the app's settings changed${failureDetail(result, deps.redactor)}, so the dashboard can't show the app's logs and status until the next deploy starts it.`,
  );
}

/**
 * Stores `env`'s `side` as the GitHub secret `OPSCREW_APP_ENV` of the plan's environment (where its
 * deploy secrets live), after the database env files' secrets (`OPSCREW_RELEASE_DB_ENV` with two
 * logins, 047; `OPSCREW_WORKER_DB_ENV` beside a pooler, 050), so the next deploy writes the same
 * settings, and in OpsCrew's record of the app's values
 * (048). Audited by name only.
 */
export async function storeAppEnv(
  deps: Pick<PhaseDeps, "audit" | "paths">,
  github: Pick<GitHubSetup, "api" | "owner" | "repo">,
  plan: DeployPlan,
  env: StorableEnv,
  side: EnvSide,
): Promise<void> {
  const storedAppEnv = await stripEncryptedEnvText(
    deps,
    plan,
    env[side],
    "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
    env.encryptedNames,
  );
  const fromServer = { fromServer: true } as const;
  for (const db of env.dbFiles) {
    await setSecretAt(
      deps,
      github,
      deploySecretPlace(plan, db.secret),
      db[side],
      "provision",
      fromServer,
    );
  }
  await setSecretAt(
    deps,
    github,
    deploySecretPlace(plan, DEPLOY_SECRETS.appEnv),
    storedAppEnv,
    "provision",
    fromServer,
  );
  await recordAppEnvText(deps, plan, storedAppEnv);
}
