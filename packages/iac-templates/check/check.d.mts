/** `opscrew/check/check.json`: what the scheduled check checks. Never an address, key or URL. */
export interface CheckConfig {
  version: 1;
  /** Minutes between scheduled runs. */
  intervalMinutes: number;
  thresholds: CheckThresholds;
  /** Where alerts are also posted; the address is the secret `OPSCREW_CHECK_WEBHOOK`. */
  webhook?: "slack" | "discord" | "ntfy";
  /** The repository's visibility when the file was rendered. */
  public: boolean;
  environments: CheckEnvironment[];
}

export interface CheckThresholds {
  /** A disk this full (percent) is a warning. */
  diskWarn: number;
  /** A disk this full (percent) is high. */
  diskHigh: number;
  /** A certificate with fewer days left fails. */
  certDays: number;
  /** Tries of the health path before it fails. */
  tries: number;
  retrySeconds: number;
  timeoutSeconds: number;
}

/** One app's environment. */
export interface CheckEnvironment {
  /** `<app key or name>/<env>`, as `OPSCREW_CHECK_PAUSED` names it. */
  key: string;
  /** The app's folder name in `/srv/apps` (`plan.app.name`), present for server environments. */
  app?: string;
  /**
   * With `access`, the hostname belongs behind Cloudflare Access (`security.cloudflareAccess`): `/`
   * must answer with its login page, and the app itself answers only at a health path of its own.
   */
  hosts: { hostname: string; healthPath: string; access?: true }[];
  /** The server whose disk is checked; absent for Portainer, Cloudflare and GitHub Pages. */
  server?: CheckServer;
  /**
   * The id of the app's server when `server` was deduplicated into an earlier environment on the
   * same host, so HTTPS checks can still look up the server in `servers` to read `.stopped` (079).
   */
  appServerId?: string;
  /**
   * An app in the user's Kubernetes cluster whose pods and scheduled jobs a job of its own reads:
   * one with workers or cron jobs, or without an address. Absent where the hostnames say it all.
   */
  pods?: true;
  /** The app's extra servers (`plan.servers`), each with its `name`; absent without them. */
  extraServers?: CheckServer[];
  /**
   * With scheduled snapshots on: the app's folder in `/srv/apps` and the ids of the servers with
   * its data (each listed by this or an earlier environment), whose last scheduled snapshot is
   * checked. Absent when they are off, or no server with its data is read. With scheduled restore
   * drills on (`snapshots.drills.schedule`), `drill` names the app's server, one of `servers`, whose
   * last scheduled drill is checked, and how often one runs.
   */
  snapshots?: {
    app: string;
    servers: string[];
    drill?: { server: string; every: "weekly" | "daily" };
  };
  /**
   * With a scaling controller installed (crash-loop rollback or autoscaler, feature 058 / ADR 0042):
   * the app's folder in `/srv/apps` and the id of the primary server (`app`) whose
   * `.controllers/actions.log` alerts are read via `CHECK_COMMAND`. Absent when no controller is on.
   */
  controller?: {
    app: string;
    server: string;
  };
  /**
   * With encryption at rest on (feature 081, ADR 0044): the app's folder in `/srv/apps` and the
   * app server's id so `check.mjs` reads `scheduled <app> crypt ...`, writes locked environments
   * to `GITHUB_OUTPUT`, and opens/closes the environment's lock alert. Absent when off.
   */
  crypt?: {
    app: string;
    server: string;
  };
  /**
   * The app's PostgreSQL standbys (057) that were copied and stream: the app's folder in
   * `/srv/apps`, the id of the primary's server, the PostgreSQL service, the standby's server in the
   * plan (its name at the primary) and its replication slot. Absent without one the check can read.
   */
  standbys?: { app: string; server: string; service: string; standby: string; slot: string }[];
  /** Autoscaling creates servers for this environment, whose disks the check doesn't read. */
  onDemand?: true;
  /**
   * With `observability.check.credentials` on: the app's committed rotation record (its path from
   * the repository's root), the environment's name in it, the age in days from which a
   * credential's date opens an issue, the environment's first deploy (`since`, the date of a
   * credential the record has no date for; absent before it), the names of the credentials it
   * checks (never the user's own tokens, whose expiry is the providers'), and what
   * `npx opscrew rotate <name>` adds for this app and environment (`flags`, ` --env staging`, or
   * empty). Absent when off.
   */
  credentials?: {
    record: string;
    environment: string;
    maxAgeDays: number;
    since?: string;
    names: string[];
    flags: string;
  };
}

export interface CheckServer {
  /** Stable, never an address: two environments on one server have one disk check. */
  id: string;
  /**
   * The server's name in the plan, which its entry in the secret has as `id`: an extra server's;
   * absent for the app's server (`app`).
   */
  name?: string;
  /**
   * The secret whose list ({@link ServerEntry}) has the server's address, port, user and host
   * keys; none for `own-runner`.
   */
  secret?: string;
  /**
   * Where the disk is read: over SSH from GitHub's machines (`github`) or the environment's
   * self-hosted runner (`runner-host`: its runner machine or, for an extra server, the app server's
   * runner), or on the server's own runner (`own-runner`).
   */
  via: "github" | "runner-host" | "own-runner";
  /** Storage folder path on a storage server (e.g. `/srv/storage`), included in disk alerts. */
  diskPath?: string;
}

/**
 * An entry of a server secret's list (one per server of the environment): the server's name in
 * the plan (`app` or an extra server's) and how the check key reaches it.
 */
export interface ServerEntry extends ServerReach {
  id: string;
}

/** How the check key reaches a server. */
export interface ServerReach {
  host: string;
  port: number;
  user: string;
  /** The server's known-hosts line(s). */
  knownHosts: string;
}

/** Everything the check reads and does outside itself. */
export interface CheckIo {
  config: CheckConfig;
  /** The command line's arguments: `--only disk:<server id>`, `--only pods:<app>/<env>` or none. */
  argv: readonly string[];
  fetch: typeof fetch;
  /** The days the hostname's certificate has left, negative once expired. */
  tlsDaysLeft(hostname: string, timeoutMs: number): Promise<number>;
  /** The server's answer over SSH with the check key: its {@link CHECK_COMMAND} output. */
  ssh(server: ServerReach, key: string): Promise<string>;
  /** {@link CHECK_COMMAND}'s output on this machine, or {@link STANDBY_CHECK_COMMAND}'s. */
  local(standby?: boolean): Promise<string>;
  /** What `opscrew k8s check` wrote in the job's step before (JSON, `problems`). */
  pods?(): Promise<string | undefined>;
  /** A file of the checkout, by its path from the repository's root; `undefined` when absent. */
  repoFile(path: string): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  log(line: string): void;
  /** Appends Markdown to the job summary; absent outside GitHub Actions. */
  summary?: ((markdown: string) => Promise<void>) | undefined;
  /** Appends `key=value\n` lines to `GITHUB_OUTPUT`; absent outside GitHub Actions. */
  output?: ((text: string) => Promise<void>) | undefined;
}

/** Runs the check once; resolves the exit code (0 when it could report everything, else 1). */
export function run(env: Record<string, string | undefined>, io: CheckIo): Promise<number>;

/** The days the certificate on `hostname`:443 has left, negative once expired. */
export function tlsDaysLeft(hostname: string, timeoutMs: number): Promise<number>;

/** The server's answer over SSH with the check key, from key files in `RUNNER_TEMP` removed afterwards. */
export function sshRead(server: ServerReach, key: string): Promise<string>;

/** {@link CHECK_COMMAND} on this machine, or {@link STANDBY_CHECK_COMMAND}. */
export function localRead(standby?: boolean): Promise<string>;

/**
 * The check key's forced command on each server (a copy of `CHECK_KEY_COMMAND` in
 * `@opscrew/connector-ssh-host`): `df -P -B1 /`, then each scheduled snapshot's
 * `scheduled <app> at|id|after|running` lines, never the log's text. Read-only.
 */
export const CHECK_COMMAND: string;

/** {@link CHECK_COMMAND} on a server of an app with a PostgreSQL standby or a controller (feature 100). */
export const STANDBY_CHECK_COMMAND: string;

/** A controller that last ran longer ago than this doesn't run. */
export const CONTROLLER_STALE_SECONDS: number;

/** A controller that gives the same reason for doing nothing for longer than this is stuck. */
export const CONTROLLER_WAITS_SECONDS: number;

/** Why a controller's run did nothing, by the word it leaves in `.controllers/<controller>.run`. */
export const CONTROLLER_WAITS: Readonly<Record<string, string>>;

/** What is wrong with a PostgreSQL standby, in the scheduled check's and `advise`'s words. */
export const STANDBY_ALERTS: Readonly<
  Record<"stopped" | "unreserved" | "lost", { readonly title: string; readonly what: string }>
>;

/** Why the last scheduled drill failed, by its result. */
export const DRILL_FAILURES: Readonly<Record<"not-restored" | "unhealthy" | "failed", string>>;

/** Fixed titles and descriptions for each scaling controller alert action (ADR 0042 D9). */
export const CONTROLLER_ALERTS: Readonly<
  Record<
    | "rollback-once"
    | "stop-schema-unknown"
    | "stop-invalid-target"
    | "disarmed"
    | "already-rolled-back"
    | "recipe-changed"
    | "refused-state"
    | "refused-budget"
    | "rollback-failed",
    { readonly title: string; readonly what: string }
  >
>;

/** The issues' hints: a full disk, a failed snapshot or drill, an expiring certificate, a controller alert. */
export const DISK_HINT: string;
export const SNAPSHOT_HINT: string;
export const DRILL_HINT: string;
export const CERTIFICATE_HINT: string;
export const ACCESS_HINT: string;
export const CONTROLLER_HINT: string;
export const CRYPT_HINT: string;
export const PODS_HINT: string;
export const STANDBY_HINT: string;

/**
 * Whether an answer sends the visitor to the login page of Cloudflare Access instead of to the app.
 * The request must not have followed redirects.
 */
export function isAccessLogin(answer: {
  status: number;
  headers: { get(name: string): string | null };
}): boolean;

/** Whether a status, where Access's login page belongs, shows that the app isn't behind Access. */
export function isOpenAnswer(status: number): boolean;

/** Parsed `scheduled <app> crypt ...` state from {@link CHECK_COMMAND}'s output. */
export function parseCryptState(
  output: string,
  app: string,
):
  | { state: "locked"; bootSeconds?: number }
  | { state: "unlocked"; sinceSeconds: number }
  | undefined;

/** How a credential's date came about, in its issue's words, by the date's source. */
export const CREDENTIAL_DATES: Readonly<Record<"rotated" | "made" | "first-deploy", string>>;

/**
 * How {@link CHECK_COMMAND} reads a scheduled snapshot's log from its `lines`: its last
 * scheduled snapshot id line (`id`, absent without one) and the non-empty lines after it.
 */
export function scheduledLog(lines: readonly string[]): {
  id?: string;
  skipped?: boolean;
  after: string[];
};

/**
 * The rule for a scheduled snapshot's log: its last run failed unless it was skipped on purpose
 * while the app is stopped (`skipped: true`), or it printed the snapshot's id and no non-empty
 * line follows it (`after`, their number). With an `id`, only its copy off the server failed.
 */
export function scheduledFailed(log: { id?: string; skipped?: boolean; after: number }): boolean;
