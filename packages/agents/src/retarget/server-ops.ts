import type { CommandResult, CommandRunner, RemoteExec } from "@opscrew/contracts";
import {
  APP_MARKERS,
  closedTest,
  durationText,
  errorMessage,
  listText,
  OpsCrewError,
  POSTGRES_SESSION,
  type Redactor,
} from "@opscrew/core";
import {
  appDir,
  CADDY_RELOAD,
  commandHealthWaitSeconds,
  EDGE_DIR,
  EDGE_PROXIES,
  type EdgeProxy,
  edgeProxy,
  IMAGES,
  linuxgsmInstallSeconds,
  loginsLoad,
  loginsLoadNotes,
  MOVE_COPIED,
  MOVE_WAITING,
  OPENLITESPEED_COMMAND,
  processServices,
  RELEASE_LIMIT_MINUTES,
  releaseGone,
  START_LOCK,
  shellQuote,
} from "@opscrew/iac-templates";
import { type DeployPlan, dockerChecksApp, webProcessOf } from "@opscrew/plan-schema";
import { pollUntil, sshArgs } from "../shared";
import { readAppProcessState } from "../verify/process";

/**
 * Typed server operations for moving a deployment between servers (feature 005), and a service
 * between the app's servers (feature 018, `move/`). Every command is
 * fixed here; callers choose an operation and pass validated values, never shell text. Commands
 * run as the `deploy` user in the app's folder (`/srv/apps/<app>`), where the deploy workflow keeps
 * `compose.yaml` and the `.env` file that names `APP_IMAGE`; the proxy (Caddy or nginx) is the shared
 * edge's, in `/srv/edge`. A server OpsCrew creates runs one app.
 */

/** Where the database dump lives on both servers while it is moved (mode 0600, owned by deploy). */
export function dumpPath(folder: string): string {
  return `${folder}/opscrew-move.dump`;
}

/**
 * Compose services OpsCrew stops and starts during a move: the app's, and the edge's proxy (its
 * service is named after it: `caddy` or `nginx`).
 */
export type MoveService = "app" | EdgeProxy;

/** Passes user-visible text through the redactor (`deps.redactor.redact`). */
export type RedactText = (text: string) => string;

export interface ServerOpOptions {
  redact: RedactText;
  /** The app's folder on both servers (`appDir(plan)`, `/srv/apps/<app>`). */
  folder: string;
  /**
   * The app's processes besides the web one, which use its database too: the enabled workers and,
   * with cron jobs, `cron`. They stop and start with `app`.
   */
  processes?: readonly string[];
  /** The Postgres service's Compose name (default `db`), such as a moving service's own. */
  database?: string;
  /**
   * Starts of the app leave out what its compose file has it depend on: a promoted database's
   * stopped old primary is among those there ({@link startService}).
   */
  noDeps?: boolean;
  /**
   * The Postgres service has the app's two logins (`logins: separate`, 047): a restore loads the
   * dump as `loginsLoad` says.
   */
  logins?: true;
  /** The command the hints say to run again after a fix (default `opscrew retarget`). */
  command?: string;
  /**
   * The app's name, its Compose project's: the health check reaches its web container by the name
   * Compose gave it (`<app>-app-<n>`), since the `app` alias is ambiguous on an edge network several
   * apps share.
   */
  app?: string;
}

/** {@link ServerOpOptions.database} with its default. */
function databaseOf(options: Pick<ServerOpOptions, "database">): string {
  return options.database ?? "db";
}

/** {@link ServerOpOptions.command} with its default. */
function commandOf(options: Pick<ServerOpOptions, "command">): string {
  return options.command ?? "opscrew retarget";
}

/** {@link ServerOpOptions} for `plan`'s app, its text redacted by `redactor`. */
export function serverOps(
  plan: DeployPlan,
  redactor: Pick<Redactor, "redact">,
): ServerOpOptions & { app: string } {
  return {
    redact: redactor.redact,
    folder: appDir(plan),
    processes: processServices(plan),
    app: plan.app.name,
  };
}

/** Where a service's Compose project is: the app's folder, or the edge's for its proxy. */
function projectFolder(service: MoveService, options: Pick<ServerOpOptions, "folder">): string {
  return service === "app" ? options.folder : EDGE_DIR;
}

/** The service in words: the app, or the edge's proxy by its name. */
function serviceLabel(service: MoveService): string {
  return service === "app" ? "the app" : EDGE_PROXIES[service].label;
}

const MINUTE = 60_000;
/** 100 MB (binary, as database sizes are shown): the unit the move's time estimates count in. */
export const HUNDRED_MB = 100 * 1024 * 1024;
const STDERR_LIMIT = 500;

/**
 * Timeout for a database dump, copy or restore: 5 minutes plus 1 minute per started 100 MB of
 * database size, at most 6 hours. Unknown (non-finite) sizes get the ceiling.
 */
export function moveTimeoutMs(sizeBytes: number): number {
  const floor = 5 * MINUTE;
  const ceiling = 6 * 60 * MINUTE;
  if (!Number.isFinite(sizeBytes)) return ceiling;
  const extra = Math.ceil(Math.max(0, sizeBytes) / HUNDRED_MB) * MINUTE;
  return Math.min(ceiling, floor + extra);
}

/**
 * Timeout for the release command on the copied data: never less than a deploy gives it on a server
 * (`limitMinutes`, the plan's), and as long as {@link moveTimeoutMs} where that is more.
 */
export function releaseTimeoutMs(
  sizeBytes: number,
  limitMinutes: number = RELEASE_LIMIT_MINUTES,
): number {
  return Math.max(limitMinutes * MINUTE, moveTimeoutMs(sizeBytes));
}

/** Redacts first (so a secret is never cut in half), then truncates. */
function excerpt(text: string, redact: RedactText): string {
  const clean = redact(text.trim());
  return clean.length > STDERR_LIMIT ? `${clean.slice(0, STDERR_LIMIT)}…` : clean;
}

/**
 * Keeps only Postgres tool and shell messages from dump/restore stderr. Lines that can quote row
 * data or SQL (`DETAIL:`, `CONTEXT:`, `Command was:`, a tool's `pg_dump: detail:` and `hint:`
 * lines, indented continuations, ...) are dropped.
 */
export function withoutData(stderr: string): string {
  const dataLine =
    /^(DETAIL|CONTEXT|HINT|QUERY|STATEMENT|LINE \d+|Command was):|^[\w.-]+: (detail|hint):/i;
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !/^\s/.test(line) && !dataLine.test(line))
    .join("\n");
}

interface Step {
  /** "start the app", used as "Could not <what> <where>". */
  what: string;
  /** "on 203.0.113.10" or "from A to B". */
  where: string;
  hint: string;
  /** Filters stderr before redaction (dump/restore output may quote data). */
  filter?: (stderr: string) => string;
}

function failure(step: Step, detail: string, redact: RedactText): OpsCrewError {
  const text = excerpt(step.filter ? step.filter(detail) : detail, redact);
  return new OpsCrewError(
    "COMMAND_FAILED",
    `Could not ${step.what} ${step.where}${text ? `: ${text}` : "."}`,
    { hint: step.hint },
  );
}

/** Checks a result; stdout is never included in errors. */
function check(
  result: CommandResult,
  step: Step,
  timeoutMs: number,
  redact: RedactText,
): CommandResult {
  if (result.timedOut) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not ${step.what} ${step.where}: it did not finish within ${durationText(timeoutMs)}.`,
      { hint: step.hint },
    );
  }
  if (result.exitCode !== 0) {
    throw failure(step, result.stderr || `exit code ${result.exitCode}`, redact);
  }
  return result;
}

async function runStep(
  remote: RemoteExec,
  command: string,
  timeoutMs: number,
  step: Omit<Step, "where">,
  redact: RedactText,
  /** The error of a command that ended with {@link CLOSED_EXIT}. */
  closed?: () => AppClosedError,
): Promise<CommandResult> {
  const full: Step = { ...step, where: `on ${remote.host}` };
  let result: CommandResult;
  try {
    result = await remote.run(command, { timeoutMs });
  } catch (error) {
    throw failure(full, errorMessage(error), redact);
  }
  if (closed !== undefined && result.exitCode === CLOSED_EXIT) throw closed();
  return check(result, full, timeoutMs, redact);
}

const composePsHint = (host: string, options: Pick<ServerOpOptions, "folder" | "command">) =>
  `Connect to the server (\`ssh deploy@${host}\`), run \`docker compose ps\` in ${options.folder} to see what is running, then run \`${commandOf(options)}\` again.`;

/** The workers and cron that stop and start with `app` ({@link ServerOpOptions.processes}). */
function processesOf(service: MoveService, options: ServerOpOptions): readonly string[] {
  return service === "app" ? (options.processes ?? []) : [];
}

/**
 * Stops a Compose service: `app` in the app's folder, then its workers and cron (so nothing of
 * the app writes to its database any more), or the edge's proxy in `/srv/edge`.
 */
export async function stopService(
  remote: RemoteExec,
  service: MoveService,
  options: ServerOpOptions,
): Promise<void> {
  const folder = projectFolder(service, options);
  const hint = composePsHint(remote.host, { ...options, folder });
  await runStep(
    remote,
    `cd ${folder} && docker compose stop ${service}`,
    2 * MINUTE,
    { what: `stop ${serviceLabel(service)}`, hint },
    options.redact,
  );
  const processes = processesOf(service, options);
  if (processes.length === 0) return;
  await runStep(
    remote,
    `cd ${folder} && docker compose stop ${processes.join(" ")}`,
    2 * MINUTE,
    { what: "stop the app's workers and cron", hint },
    options.redact,
  );
}

/** {@link startService} found the app closed by `opscrew maintenance on` (feature 107). */
export class AppClosedError extends OpsCrewError {
  /** `started`: its web copies started before it closed, and only its workers and cron did not. */
  constructor(readonly started: boolean) {
    super(
      "PHASE_PRECONDITION",
      `The app is closed for maintenance, so OpsCrew did not start ${started ? "its workers and cron" : "it"}.`,
      { hint: "Open it with `opscrew maintenance off`." },
    );
  }
}

/** The exit code of a start that found the app closed, as `opscrew start`'s. */
const CLOSED_EXIT = 79;

/**
 * Starts a Compose service (as {@link stopService} finds it) with `docker compose up -d`, the app
 * without the services it depends on when `options.noDeps` says so. The command itself looks whether
 * the app is closed: any look before it is old by then. A server without the marker, such as a
 * move's new one, starts it.
 * @throws AppClosedError when it is closed.
 */
export async function startService(
  remote: RemoteExec,
  service: MoveService,
  options: ServerOpOptions,
): Promise<void> {
  const folder = projectFolder(service, options);
  const hint = composePsHint(remote.host, { ...options, folder });
  const up = `docker compose up -d${options.noDeps === true && service === "app" ? " --no-deps" : ""}`;
  const unlessClosed =
    service === "app" ? `if ${closedTest()}; then exit ${CLOSED_EXIT}; fi && ` : "";
  const start = async (names: string, what: string, started: boolean) => {
    const command = `cd ${folder} && ${unlessClosed}${up} ${names}`;
    const step = { what: `start ${what}`, hint };
    const closed = service === "app" ? () => new AppClosedError(started) : undefined;
    await runStep(remote, command, 5 * MINUTE, step, options.redact, closed);
  };
  await start(service, serviceLabel(service), false);
  const processes = processesOf(service, options);
  if (processes.length > 0) await start(processes.join(" "), "the app's workers and cron", true);
}

/**
 * How the edge's running proxy reloads its configuration; each keeps it on an error. OpenLiteSpeed
 * runs its edge's own check and graceful restart (ADR 0031 D2), which also looks up kamal-proxy
 * again (D3).
 */
const RELOAD: Record<EdgeProxy, string> = {
  // `Cache-Control: must-revalidate` (what `caddy reload --force` sends) makes Caddy load the
  // configuration again even when it is unchanged, so it tries the certificates of hostnames whose
  // DNS just switched to this server right away.
  caddy: `${CADDY_RELOAD} -H Cache-Control:must-revalidate`,
  nginx: "sh -c 'nginx -t -q && nginx -s reload'",
  openlitespeed: OPENLITESPEED_COMMAND.reload,
};

/** Reloads the running proxy of the edge (`/srv/edge`), which other apps on the server share. */
export async function reloadEdge(
  remote: RemoteExec,
  edge: EdgeProxy,
  options: ServerOpOptions,
): Promise<void> {
  await runStep(
    remote,
    `cd ${EDGE_DIR} && docker compose exec -T ${edge} ${RELOAD[edge]} < /dev/null`,
    MINUTE,
    {
      what: `reload ${EDGE_PROXIES[edge].label}`,
      hint: composePsHint(remote.host, { ...options, folder: EDGE_DIR }),
    },
    options.redact,
  );
}

/**
 * The health check; `port` is the plan's (`app.port`, a validated TCP port), `edge` the server's
 * proxy, whose pinned image has `wget` (busybox's in Caddy's and nginx's on Alpine, GNU's in
 * OpenLiteSpeed's on Ubuntu), and `app` the plan's validated app name. The web container runs on
 * the app's private `<app>_internal` network (never `opscrew-edge`), so the check runs a one-off
 * container on `<app>_internal` using the pinned edge image already on the server (`--pull never`,
 * read from `/srv/edge/compose.yaml`, falling back to `IMAGES[edge].ref`) and reaches the running
 * web container `<app>-app-<n>` directly.
 */
function healthCommand(port: number, healthPath: string, edge: EdgeProxy, app: string): string {
  // Quoted in the remote shell; quotes, whitespace, `$`, backticks and backslashes refused.
  if (!/^\/[^\s'"`$\\]*$/.test(healthPath)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The health check path ${JSON.stringify(healthPath)} cannot be used.`,
      {
        hint: "Set `app.healthPath` in opscrew/plan.yaml to a path that starts with `/` and has no spaces or quotes.",
      },
    );
  }
  const running = `docker ps --filter label=com.docker.compose.project=${app} --filter label=com.docker.compose.service=app --format '{{.Names}}'`;
  const edgeImage = `awk -v s='  ${edge}:' '$0==s{f=1;next} f&&/^  [a-z]/{f=0} f&&/^    image:/{print $2;exit}' ${EDGE_DIR}/compose.yaml 2> /dev/null`;
  return `name="$(${running} | head -n 1)" && { [ -n "$name" ] || { echo 'no app container runs' >&2; exit 1; }; } && img="$(${edgeImage})" && docker run --rm --pull never --network ${app}_internal --entrypoint wget "\${img:-${IMAGES[edge].ref}}" -q -O /dev/null -T 5 "http://$name:${port}${healthPath}"`;
}

/** Where the health check reaches the app, in a message: its web container. */
function appHost(app: string): string {
  return `${app}-app-<n>`;
}

async function probe(
  remote: RemoteExec,
  command: string,
): Promise<{ healthy: boolean; detail: string }> {
  try {
    const result = await remote.run(command, { timeoutMs: MINUTE });
    if (result.timedOut) return { healthy: false, detail: "the check timed out" };
    return { healthy: result.exitCode === 0, detail: result.stderr };
  } catch (error) {
    return { healthy: false, detail: errorMessage(error) };
  }
}

/**
 * True when the app answers `http://<app>-app-<n>:<port><healthPath>` on its internal network.
 * Failures (including SSH errors) are false; invalid port or path throws `INVALID_INPUT`.
 */
export async function isAppHealthy(
  remote: RemoteExec,
  port: number,
  healthPath: string,
  edge: EdgeProxy,
  app: string,
): Promise<boolean> {
  return (await probe(remote, healthCommand(port, healthPath, edge, app))).healthy;
}

export interface WaitAppHealthyOptions extends ServerOpOptions {
  /** The app's name, whose web container and `<app>_internal` network the check probes. */
  app: string;
  /** The server's proxy, whose image runs the check. */
  edge: EdgeProxy;
  /** Default 5 minutes. */
  timeoutMs?: number;
  /** Pause between checks; default 5 seconds. */
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds. */
  now?: () => number;
}

/** Polls {@link isAppHealthy} until it succeeds; throws `COMMAND_FAILED` after `timeoutMs`. */
export async function waitAppHealthy(
  remote: RemoteExec,
  port: number,
  healthPath: string,
  options: WaitAppHealthyOptions,
): Promise<void> {
  const command = healthCommand(port, healthPath, options.edge, options.app);
  const timeoutMs = options.timeoutMs ?? 5 * MINUTE;
  let detail = "";
  const healthy = await pollUntil(
    async () => {
      const probed = await probe(remote, command);
      detail = probed.detail;
      return probed.healthy ? true : undefined;
    },
    {
      timeoutMs,
      intervalMs: options.intervalMs ?? 5000,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.now ? { now: options.now } : {}),
    },
  );
  if (healthy) return;
  const last = excerpt(detail, options.redact);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The app on ${remote.host} did not answer on http://${appHost(options.app)}:${port}${healthPath} within ${durationText(timeoutMs)}${last ? ` (last check: ${last})` : ""}.`,
    {
      hint: `See why on the server: \`ssh deploy@${remote.host}\`, then \`cd ${options.folder} && docker compose logs --tail 200 app\`.`,
    },
  );
}

/** Stability window for a no-web process check (plan.md design 4.: 30 seconds). */
const PROCESS_STABLE_MS = 30_000;

export interface WaitAppReadyOptions extends ServerOpOptions {
  /** The server's proxy, whose image runs the HTTP check for a web app (default `edgeProxy(plan)`). */
  edge?: EdgeProxy;
  /** Default `appReadyTimeoutMs(plan)` (5 minutes, extended for `app.healthCheck.startPeriodSeconds`). */
  timeoutMs?: number;
  /** Pause between checks; default 5 seconds. */
  intervalMs?: number;
  /** How long a no-web container must stay running without restarting; default 30 seconds. */
  stableMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds. */
  now?: () => number;
}

/**
 * True when the app is ready right now: answers its HTTP health route for a web app
 * ({@link isAppHealthy}), or its container is running, not restarting and (when Docker checks it)
 * `healthy` via `docker inspect` for a plan without a web process (FR-6812).
 */
export async function isAppReady(remote: RemoteExec, plan: DeployPlan): Promise<boolean> {
  const web = webProcessOf(plan);
  if (web !== undefined) {
    return isAppHealthy(remote, web.port, web.healthPath, edgeProxy(plan), plan.app.name);
  }
  const read = await readAppProcessState(remote, plan.app.name, MINUTE);
  if (!read.ok) return false;
  const { status, restarting, health } = read.state;
  if (status !== "running" || restarting) return false;
  return !dockerChecksApp(plan) || health === "healthy";
}

/**
 * Default timeout for {@link waitAppReady} on an app without a web process (#300): at least 5
 * minutes, extended to `(startPeriodSeconds + 90s) + stableMs` for a command health check, and to
 * `installSeconds + stableMs` for LinuxGSM's game, which installs itself on a new server (#650).
 */
export function appReadyTimeoutMs(
  plan: Pick<DeployPlan, "app" | "deploy">,
  stableMs: number = PROCESS_STABLE_MS,
): number {
  const check = plan.app.healthCheck;
  if (check?.kind === "linuxgsm") return linuxgsmInstallSeconds(plan) * 1000 + stableMs;
  if (check?.kind !== "command") return 5 * MINUTE;
  const wait = commandHealthWaitSeconds(check, plan.deploy.healthTimeoutSeconds);
  return Math.max(5 * MINUTE, wait * 1000 + stableMs);
}

/**
 * How long a web app's new copy may take to answer over SSH or through Portainer: 5 minutes, or
 * `deploy.healthTimeoutSeconds` and a minute when that is longer (#617).
 */
export function webReadyTimeoutMs(plan: Pick<DeployPlan, "deploy">): number {
  return Math.max(5 * MINUTE, ((plan.deploy.healthTimeoutSeconds ?? 0) + 60) * 1000);
}

/**
 * Waits until the app is ready (FR-6812, design 7.): calls {@link waitAppHealthy} for a web app,
 * and without one polls the same `docker inspect` as verify until the container stays running
 * without restarting (and `healthy` when Docker checks it) for 30 seconds.
 */
export async function waitAppReady(
  remote: RemoteExec,
  plan: DeployPlan,
  options: WaitAppReadyOptions,
): Promise<void> {
  const web = webProcessOf(plan);
  if (web !== undefined) {
    return waitAppHealthy(remote, web.port, web.healthPath, {
      timeoutMs: webReadyTimeoutMs(plan),
      ...options,
      app: options.app ?? plan.app.name,
      edge: options.edge ?? edgeProxy(plan),
    });
  }
  const app = options.app ?? plan.app.name;
  const stableMs = options.stableMs ?? PROCESS_STABLE_MS;
  const timeoutMs = options.timeoutMs ?? appReadyTimeoutMs(plan, stableMs);
  const now = options.now ?? Date.now;
  const checked = dockerChecksApp(plan);
  let detail = "";
  let baseline: { restartCount: number; since: number } | undefined;

  const ready = await pollUntil(
    async () => {
      const read = await readAppProcessState(remote, app, MINUTE);
      if (!read.ok) {
        baseline = undefined;
        detail = read.reason;
        return undefined;
      }
      const { status, restarting, restartCount, health } = read.state;
      if (restarting || status === "restarting") {
        baseline = undefined;
        detail = `container is restarting (${restartCount} restart${restartCount === 1 ? "" : "s"})`;
        return undefined;
      }
      if (status !== "running") {
        baseline = undefined;
        detail = `container is ${status}`;
        return undefined;
      }
      if (checked && health !== "healthy") {
        baseline = undefined;
        detail = `health check reported ${health ?? "no health status"}`;
        return undefined;
      }
      const current = now();
      if (baseline === undefined) {
        baseline = { restartCount, since: current };
        detail = "waiting for container to stay running without restarting";
      } else if (restartCount !== baseline.restartCount) {
        baseline = { restartCount, since: current };
        detail = `container restarted (${restartCount} restart${restartCount === 1 ? "" : "s"})`;
      }
      return current - baseline.since >= stableMs ? true : undefined;
    },
    {
      timeoutMs,
      intervalMs: options.intervalMs ?? 5000,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      now,
    },
  );
  if (ready) return;
  const last = excerpt(detail, options.redact);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The app on ${remote.host} did not pass its process check within ${durationText(timeoutMs)}${last ? ` (last check: ${last})` : ""}.`,
    {
      hint: `See why on the server: \`ssh deploy@${remote.host}\`, then \`cd ${options.folder} && docker compose logs --tail 200 app\`.`,
    },
  );
}

const dbHint = (host: string, options: Pick<ServerOpOptions, "folder" | "database">) => {
  const db = databaseOf(options);
  return `Connect to the server (\`ssh deploy@${host}\`) and check the database with \`cd ${options.folder} && docker compose ps ${db}\` and \`docker compose logs --tail 100 ${db}\`.`;
};

/** Size of the `app` Postgres database in bytes, in the service {@link ServerOpOptions.database}. */
export async function databaseSize(remote: RemoteExec, options: ServerOpOptions): Promise<number> {
  const step = { what: "read the database size", hint: dbHint(remote.host, options) };
  const result = await runStep(
    remote,
    `cd ${options.folder} && docker compose exec -T -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION} -c statement_timeout=0 -c lock_timeout=0`)} ${databaseOf(options)} psql -X -U app -d app -tAc "select pg_database_size('app')"`,
    MINUTE,
    step,
    options.redact,
  );
  const text = result.stdout.trim();
  if (!/^\d+$/.test(text)) {
    throw failure(
      { ...step, where: `on ${remote.host}` },
      "Postgres did not report a size in bytes",
      options.redact,
    );
  }
  return Number(text);
}

/**
 * Writes a custom-format `pg_dump` of the `app` database to {@link dumpPath} (created with
 * `umask 077`). With {@link ServerOpOptions.logins}, whatever role the database gives its sessions. Timeout scaled by {@link moveTimeoutMs}.
 */
export async function dumpDatabase(
  remote: RemoteExec,
  sizeBytes: number,
  options: ServerOpOptions,
): Promise<void> {
  const { folder } = options;
  const dump = dumpPath(folder);
  await runStep(
    remote,
    `cd ${folder} && umask 077 && rm -f ${dump} && docker compose exec -T ${databaseOf(options)} pg_dump -U app${options.logins === true ? " --role=app" : ""} -Fc app > ${dump}`,
    moveTimeoutMs(sizeBytes),
    { what: "dump the database", hint: dbHint(remote.host, options), filter: withoutData },
    options.redact,
  );
}

/**
 * Drops the `app` database and creates it again empty (owner `app`, as the Postgres image's
 * first start did), from the `postgres` maintenance database, and from `template0`, which nobody can
 * change: PostgreSQL 14 lets every login create in `template1`. `WITH (FORCE)` ends any session still
 * connected. Everything goes: every schema, extension and migration table, so a restore
 * afterwards holds exactly the dump.
 */
export async function recreateDatabase(
  remote: RemoteExec,
  options: ServerOpOptions,
): Promise<void> {
  await runStep(
    remote,
    `cd ${options.folder} && docker compose exec -T ${databaseOf(options)} psql -U app -d postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE IF EXISTS app WITH (FORCE)' -c 'CREATE DATABASE app OWNER app TEMPLATE template0'`,
    2 * MINUTE,
    { what: "empty the database", hint: dbHint(remote.host, options), filter: withoutData },
    options.redact,
  );
}

/**
 * Restores {@link dumpPath} into the `app` database in one transaction. The database must be
 * empty ({@link recreateDatabase}); nothing is dropped first. With {@link ServerOpOptions.logins},
 * the service's own container loads it as `loginsLoad` says instead: the logins made when missing
 * (with the passwords of its environment), the database made anew owned by `app_owner`, the dump
 * restored with its owners and grants, then the grants part; the superuser's password comes from
 * that environment too, never an argument. Returns what that load left out of the database, for the
 * user (`loginsLoadNotes`). Timeout scaled by {@link moveTimeoutMs}.
 */
export async function restoreDatabase(
  remote: RemoteExec,
  sizeBytes: number,
  options: ServerOpOptions,
): Promise<string[]> {
  const { folder } = options;
  const dump = dumpPath(folder);
  const db = databaseOf(options);
  const load =
    options.logins === true
      ? `sh -c ${shellQuote(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${loginsLoad({ host: db, file: "/dev/stdin", setup: true })}`)}`
      : "pg_restore -U app -d app --no-owner --single-transaction";
  const restored = await runStep(
    remote,
    `cd ${folder} && chmod 600 ${dump} && docker compose exec -T ${db} ${load} < ${dump}`,
    moveTimeoutMs(sizeBytes),
    { what: "restore the database", hint: dbHint(remote.host, options), filter: withoutData },
    options.redact,
  );
  return options.logins === true ? loginsLoadNotes(restored.stderr) : [];
}

/** The Compose service that runs `app.releaseCommand` (only `docker compose run` starts it). */
const RELEASE_SERVICE = "release";
const RELEASE_COMMAND = `docker compose run --rm --no-deps -T ${RELEASE_SERVICE}`;
/** What the run's shell says when it doesn't run the release command, and of one that failed. */
const RELEASE_BUSY = "opscrew: busy";
const RELEASE_STUCK = "opscrew: stuck";
const RELEASE_STARTS = "opscrew: starts";
const RELEASE_STOPPED = "opscrew: stopped";
const RELEASE_LEFT = "opscrew: left";
const RELEASE_FAILED = "opscrew: failed";
/** How long the release command waits for the start lock, as an app's hold does. */
const RELEASE_LOCK_SECONDS = 300;

/**
 * True when the app's `compose.yaml` on the server defines the `release` service: the deployed
 * version has a release command, and its deploy workflow runs it before each new version starts.
 */
export async function hasReleaseService(
  remote: RemoteExec,
  options: ServerOpOptions,
): Promise<boolean> {
  const result = await runStep(
    remote,
    `cd ${options.folder} && docker compose --profile ${RELEASE_SERVICE} config --services`,
    MINUTE,
    { what: "read the Compose services", hint: composePsHint(remote.host, options) },
    options.redact,
  );
  return result.stdout.split(/\r?\n/).some((line) => line.trim() === RELEASE_SERVICE);
}

/**
 * Runs the `release` service (`app.releaseCommand`, usually the database migrations) once in a
 * one-off container of the deployed image, without starting other services. Timeout scaled by
 * {@link releaseTimeoutMs}: migrations of the copied data take longer on a larger database. The
 * server itself ends it then, since it goes on there when the connection is lost; this computer
 * waits longer than the lock and that limit take together, so that the server's answer arrives.
 *
 * A failure names only the exit code: migration output quotes rows and SQL parameters (Prisma
 * `DbError { detail: … }`, SQLAlchemy `[parameters: …]`), so none of it reaches errors, logs or
 * the audit log. The hint says how to see it on the server.
 */
export async function runRelease(
  remote: RemoteExec,
  sizeBytes: number,
  options: Pick<ServerOpOptions, "folder" | "command"> & {
    app: string;
    /** The plan's limit for the command (`releaseLimitMinutes`). */
    releaseMinutes?: number;
  },
): Promise<void> {
  const limitMs = releaseTimeoutMs(sizeBytes, options.releaseMinutes);
  const limitSeconds = limitMs / 1000;
  const again = `run \`${commandOf(options)}\` again.`;
  const untouched = "your users' data on the old server is untouched";
  const failed = (
    why: string,
    { ran = true, hint }: { ran?: boolean; hint?: string } = {},
  ): OpsCrewError =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `Could not run the release command (app.releaseCommand in opscrew/plan.yaml) on ${remote.host}: ${why} (${ran ? `it ran only on the copy of the database on the new server; ${untouched}` : untouched}).`,
      {
        hint:
          hint ??
          `See the release command's full output on the new server: as deploy there, \`cd ${options.folder} && ${RELEASE_COMMAND}\` (it runs on the copy only). Fix the release command (app.releaseCommand in opscrew/plan.yaml) or the app's migrations so they run on the old server's data, and push the fix (the deploy workflow now deploys to the new server).`,
      },
    );
  const late = (stopped: boolean) =>
    failed(
      `it didn't finish within ${durationText(limitMs)}, ${stopped ? "so it was stopped" : "and it may still run there"}; check that it exits when its work is done`,
    );
  // The connection's end doesn't end the container.
  const stop = () =>
    remote
      .run(`${releaseGone(options.app)}; release_gone`, { timeoutMs: MINUTE })
      .then(({ exitCode }) => exitCode === 0)
      .catch(() => false);
  // Under the lock the deploys hold; one an earlier run left would run beside this one.
  const alone = [
    `cd ${options.folder}`,
    `exec 7> ${START_LOCK}`,
    `{ flock -w ${RELEASE_LOCK_SECONDS} 7 || { echo ${shellQuote(RELEASE_BUSY)}; exit 75; }; }`,
    releaseGone(options.app),
    `{ release_gone || { echo ${shellQuote(RELEASE_STUCK)}; exit 76; }; }`,
    // Ends the shell of a connection lost while it waited: the move went on without it.
    `echo ${shellQuote(RELEASE_STARTS)}`,
  ].join(" && ");
  // Its output goes nowhere, so what the shell says is the shell's own. A kill at the limit and one
  // for too much memory have the same exit code: only the time tells them apart.
  const limited = [
    '_release_began="$(date +%s)"',
    "_release_code=0",
    `timeout -s KILL ${limitSeconds} ${RELEASE_COMMAND} < /dev/null > /dev/null 2>&1 || _release_code=$?`,
    `if [ "$_release_code" -ne 0 ] && [ "$(($(date +%s) - _release_began))" -ge ${limitSeconds} ]; then if release_gone; then echo ${shellQuote(RELEASE_STOPPED)}; else echo ${shellQuote(RELEASE_LEFT)}; fi; exit 77; fi`,
    `if [ "$_release_code" -ne 0 ]; then echo ${shellQuote(RELEASE_FAILED)}; fi`,
    'exit "$_release_code"',
  ].join("; ");
  let result: CommandResult;
  try {
    result = await remote.run(`${alone} && { ${limited}; }`, {
      timeoutMs: RELEASE_LOCK_SECONDS * 1000 + limitMs + 2 * MINUTE,
    });
  } catch {
    throw failed("the SSH connection failed");
  }
  if (result.timedOut) throw late(await stop());
  const said = result.stdout.trim().split(/\r?\n/).at(-1);
  // ssh's own exit code: the release command's 255 comes with the shell's word.
  if (result.exitCode === 255 && said !== RELEASE_FAILED) {
    const end = (await stop())
      ? "so OpsCrew stopped it"
      : `so it may still run there; the server ends it after ${durationText(limitMs)}`;
    throw failed(`the SSH connection was lost, ${end}`, {
      hint: `Check this computer's connection to the new server, then ${again}`,
    });
  }
  if (result.exitCode === 75 && said === RELEASE_BUSY) {
    throw failed("a deploy, a snapshot or an earlier run of the release command still runs there", {
      ran: false,
      hint: `Let it end, then ${again}`,
    });
  }
  if (result.exitCode === 77 && said === RELEASE_STOPPED) throw late(true);
  if (result.exitCode === 77 && said === RELEASE_LEFT) throw late(false);
  if (result.exitCode === 76 && said === RELEASE_STUCK) {
    throw failed("one of an earlier run may still run there and couldn't be stopped");
  }
  if (result.exitCode !== 0) throw failed(`it exited with code ${result.exitCode}`);
}

/**
 * A move's marker in the app's folder (`MOVE_WAITING`, FR-3027): `waiting` while the move's data
 * is still on the old side, `copied` once the move copied it there while the old side serves, or
 * when it copies none (then until the switch is settled), none once the maintenance window started
 * the app on the final data and it answers there.
 */
export type MoveMarker = "waiting" | "copied" | undefined;

/**
 * Writes a move's marker in the app's folder, or removes it ({@link MoveMarker}): while it says
 * `waiting`, the deploys on the server bring up only the app's image and services, so the release
 * command never runs on the move's empty databases; with `copied`, they deploy the app and leave
 * its check to the move. The folder is made first: a server OpsCrew created has none before the
 * app's first deploy.
 */
export async function markMove(
  remote: RemoteExec,
  marker: MoveMarker,
  options: ServerOpOptions,
): Promise<void> {
  const { folder } = options;
  const file = `${folder}/${MOVE_WAITING}`;
  const commands: Record<NonNullable<MoveMarker>, string> = {
    waiting: `mkdir -p ${folder} && : > ${file}`,
    copied: `mkdir -p ${folder} && printf '%s\\n' ${MOVE_COPIED} > ${file}`,
  };
  const what = {
    waiting: "hold the app for its data",
    copied: "let the deploys start the app before the switch",
  };
  await runStep(
    remote,
    marker === undefined ? `rm -f ${file}` : commands[marker],
    MINUTE,
    {
      what: marker === undefined ? "remove the move's marker" : what[marker],
      hint: composePsHint(remote.host, options),
    },
    options.redact,
  );
}

/**
 * Writes the marker with which the deploys on the server only make the containers of the app's
 * workers and cron, and removes it again: a move from a cloud starts them after its switch.
 */
export async function markBeside(
  remote: RemoteExec,
  held: boolean,
  options: ServerOpOptions,
): Promise<void> {
  const { folder } = options;
  const file = `${folder}/${APP_MARKERS.beside.file}`;
  await runStep(
    remote,
    held ? `mkdir -p ${folder} && : > ${file}` : `rm -f ${file}`,
    MINUTE,
    {
      what: held
        ? "keep the app's workers and cron stopped"
        : "let the app's workers and cron start",
      hint: composePsHint(remote.host, options),
    },
    options.redact,
  );
}

/** The app's image as the deploy workflow names it: GitHub Container Registry, by digest. */
const IMAGE_BY_DIGEST = /^ghcr\.io\/[^@\s'"`$\\]+@sha256:[0-9a-f]{64}$/;

/** What the server's last deploy left in the app's folder. */
export interface DeployedState {
  /** The image `.env` names, by digest; none before a deploy got that far. */
  image: string | undefined;
  /**
   * A move's marker holds the app there (it is there and doesn't say copied), with the image
   * known: whatever a later run recorded, its deploys bring up only the image and the services.
   */
  waiting: boolean;
}

/** Reads what the server's last deploy left ({@link DeployedState}); changes nothing. */
export async function readDeployed(
  remote: RemoteExec,
  options: ServerOpOptions,
): Promise<DeployedState> {
  const { folder } = options;
  const result = await runStep(
    remote,
    `cd ${folder} && printf 'image=%s\\nmarker=%s\\n' "$(sed -n 's/^APP_IMAGE=//p' .env 2> /dev/null)" "$(cat ${MOVE_WAITING} 2> /dev/null || echo none)"`,
    MINUTE,
    { what: "read what the deploy left", hint: composePsHint(remote.host, options) },
    options.redact,
  );
  const field = (name: string) =>
    new RegExp(`^${name}=(.*)$`, "m").exec(result.stdout)?.[1]?.trim() ?? "";
  const named = field("image");
  const image = IMAGE_BY_DIGEST.test(named) ? named : undefined;
  const marker = field("marker");
  return { image, waiting: image !== undefined && marker !== "none" && marker !== MOVE_COPIED };
}

/**
 * Checks the state a deploy leaves at a move's marker: the image `.env` names is on the server and
 * each of `services` (the app's services there) runs. It asks nothing of the app, which starts
 * only once the move copied its data.
 */
export async function requireServicesUp(
  remote: RemoteExec,
  services: readonly string[],
  options: ServerOpOptions,
): Promise<void> {
  const { folder } = options;
  const hint = composePsHint(remote.host, options);
  const result = await runStep(
    remote,
    `cd ${folder} && docker image inspect --format '{{.Id}}' "$(sed -n 's/^APP_IMAGE=//p' .env)" > /dev/null && docker compose ps --status running --services`,
    MINUTE,
    { what: "check the app's image and services", hint },
    options.redact,
  );
  const running = new Set(result.stdout.split(/\r?\n/).map((line) => line.trim()));
  const missing = services.filter((service) => !running.has(service));
  if (missing.length === 0) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The deploy on ${remote.host} left ${listText(missing)} not running, so the app's data can't be copied there yet.`,
    { hint },
  );
}

/**
 * Checks the dump at {@link dumpPath}: Postgres can read its table of contents
 * (`pg_restore --list`), and returns its SHA-256, so the copy on the new server can be compared
 * with the dump on the old one before anything is dropped. Timeout scaled by {@link moveTimeoutMs}.
 */
export async function verifyDump(
  remote: RemoteExec,
  sizeBytes: number,
  options: ServerOpOptions,
): Promise<string> {
  const { folder } = options;
  const dump = dumpPath(folder);
  const step = {
    what: "read the database dump",
    hint: `The dump is incomplete or damaged; OpsCrew makes a new one when you run \`${commandOf(options)}\` again. If it fails again, check the free disk space on both servers (\`ssh deploy@${remote.host} df -h ${folder}\`).`,
    filter: withoutData,
  };
  const result = await runStep(
    remote,
    `cd ${folder} && docker compose exec -T ${databaseOf(options)} pg_restore --list < ${dump} > /dev/null && sha256sum ${dump}`,
    moveTimeoutMs(sizeBytes),
    step,
    options.redact,
  );
  const hash = /^([0-9a-f]{64})\s/.exec(result.stdout.trim())?.[1];
  if (hash === undefined) {
    throw failure(
      { ...step, where: `on ${remote.host}` },
      "sha256sum did not report a checksum",
      options.redact,
    );
  }
  return hash;
}

/** The command, in backticks, that deletes {@link dumpPath} on `host` by hand. */
export function removeDumpByHand(host: string, folder: string): string {
  return `\`ssh deploy@${host} rm -f ${dumpPath(folder)}\``;
}

/** Deletes {@link dumpPath}; a missing file is not an error. */
export async function removeDump(remote: RemoteExec, options: ServerOpOptions): Promise<void> {
  await runStep(
    remote,
    `rm -f ${dumpPath(options.folder)}`,
    MINUTE,
    {
      what: "remove the database dump",
      hint: `Delete it by hand: ${removeDumpByHand(remote.host, options.folder)}.`,
    },
    options.redact,
  );
}

export interface CopyDumpOptions extends ServerOpOptions {
  /** Old server address (IPv4, IPv6 or host name). */
  from: string;
  /** New server address. */
  to: string;
  /** OpsCrew's deploy key (private key file). */
  keyFile: string;
  /** OpsCrew's known_hosts file with both servers' pinned host keys. */
  knownHostsFile: string;
  sizeBytes: number;
  /** Both servers' SSH port (default 22). */
  port?: number;
}

function scpTarget(host: string, folder: string): string {
  if (!/^[A-Za-z0-9:][A-Za-z0-9.:-]*$/.test(host)) {
    throw new OpsCrewError("INVALID_INPUT", `${JSON.stringify(host)} is not a server address.`);
  }
  return `deploy@${host.includes(":") ? `[${host}]` : host}:${dumpPath(folder)}`;
}

/**
 * Copies {@link dumpPath} from the old to the new server through this computer (`scp -3`), with
 * the same key, pinned host keys and options as every other OpsCrew SSH connection.
 */
export async function copyDump(runner: CommandRunner, options: CopyDumpOptions): Promise<void> {
  const source = scpTarget(options.from, options.folder);
  const destination = scpTarget(options.to, options.folder);
  const ssh = sshArgs({
    host: options.from,
    keyFile: options.keyFile,
    knownHostsFile: options.knownHostsFile,
    ...(options.port !== undefined ? { port: options.port } : {}),
  });
  // sshArgs ends with `-p <port> user@host`; scp takes the port as `-P` and the hosts in paths.
  const portAt = ssh.indexOf("-p");
  const args = ["-3", ...ssh.slice(0, portAt), "-P", ssh[portAt + 1] ?? "22", source, destination];
  const timeoutMs = moveTimeoutMs(options.sizeBytes);
  const step: Step = {
    what: "copy the database dump",
    where: `from ${options.from} to ${options.to}`,
    hint: `Check that this computer can reach both servers over SSH, then run \`${commandOf(options)}\` again.`,
  };
  let result: CommandResult;
  try {
    result = await runner.run("scp", args, { timeoutMs });
  } catch (error) {
    throw failure(step, errorMessage(error), options.redact);
  }
  check(result, step, timeoutMs, options.redact);
}
