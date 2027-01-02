// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions expressions, not JavaScript templates.
import { createHash } from "node:crypto";
import { OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  credentialMaxAgeDaysOf,
  DATA_KEY_ENV_VAR,
  type DeployPlan,
  isHostingTarget,
  isKubernetesTarget,
  isServerlessTarget,
  kubernetesDatabases,
  postgresReplica,
  replicaSlot,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import type {
  CheckConfig,
  CheckEnvironment,
  CheckServer,
  CheckThresholds,
  ServerEntry,
} from "../../check/check.mjs";
import { CHECK_SCRIPT } from "../generated/check";
import { kubernetesTarget } from "../kubernetes/workloads";
import { ACTIONS, RUNTIME_DEFAULTS } from "../pins";
import { siteHosts } from "../runtime";
import { storageFolder } from "../runtime/components";
import { shellQuote } from "../runtime/services";
import { artefactsFolder } from "../runtime-dir";
import { homeMode, tunnelMode } from "../tunnel";
import type { RenderedFile } from "../types";
import {
  githubClusterEnv,
  isOidcClusterKind,
  loginFlag,
  opscrewCliPackageSpec,
} from "../workflow/kubernetes-login";
import {
  block,
  deploySecretName,
  deploysInPlace,
  environmentName,
  githubEnvironment,
  healthPath,
  runnerLabel,
  SSH_KEEP_ALIVE,
  selfHosted,
} from "../workflow/shared";
import { snapshotParts } from "../workflow/snapshots";
import { templateOf } from "../workflow/template";

export {
  CHECK_COMMAND,
  CONTROLLER_ALERTS,
  CONTROLLER_STALE_SECONDS,
  CONTROLLER_WAITS,
  CONTROLLER_WAITS_SECONDS,
  parseCryptState,
  STANDBY_ALERTS,
  STANDBY_CHECK_COMMAND,
  scheduledFailed,
  scheduledLog,
} from "../../check/check.mjs";

/** True when autoscaling creates servers for `plan`'s copies while the load needs them: the web's or its workers'. */
export function createsServers({ scaling }: Pick<DeployPlan, "scaling">): boolean {
  return [scaling?.autoscale, scaling?.workerAutoscale].some((p) => p?.poolMode === "on-demand");
}

/** The check's workflow file in `.github/workflows/`. */
export const CHECK_WORKFLOW_FILE = "opscrew-check.yml";

/** The label of every issue the check opens (`check.mjs`'s `LABEL`). */
export const CHECK_LABEL = "opscrew-check";

/** The repository variable that pauses environments: JSON, `{ "<app>/<env>": { reason, since } }`. */
export const CHECK_PAUSED_VARIABLE = "OPSCREW_CHECK_PAUSED";

/**
 * The repository secrets the check reads. `server` is each environment's, named with its prefix
 * (`deploySecretName(plan, CHECK_SECRETS.server)`) and holding {@link checkServerSecret}'s JSON.
 */
export const CHECK_SECRETS = {
  /** The check key: the private key servers let run only OpsCrew's fixed read-only command. */
  sshKey: "OPSCREW_CHECK_SSH_KEY",
  server: "OPSCREW_CHECK_SERVER",
  /** The webhook's address. */
  webhook: "OPSCREW_CHECK_WEBHOOK",
  /** ntfy's access token, optional. */
  ntfyToken: "OPSCREW_CHECK_NTFY_TOKEN",
} as const;

/** Secret name of an encrypted environment's unlock SSH private key (feature 081, ADR 0044). */
const UNLOCK_SSH_KEY_SECRET = "OPSCREW_UNLOCK_SSH_KEY";

/** The `check` job's runner: `ubuntu-slim` (spike result 5, a third of a 2-core minute). */
const CHECK_RUNNER = "ubuntu-slim";

const CHECK_DIR = "opscrew/check";

/**
 * The spec's thresholds: disk 85% and 95%, 14 days of certificate, three tries 30 s apart. The
 * servers' uptime reports (feature 046) check the disk and certificates against the same.
 */
export const CHECK_THRESHOLDS: CheckThresholds = {
  diskWarn: 85,
  diskHigh: 95,
  certDays: 14,
  tries: 3,
  retrySeconds: 30,
  timeoutSeconds: 10,
};

/** The repository the check runs in, and its visibility. */
export interface CheckRepository {
  owner: string;
  name: string;
  public: boolean;
  /** The branch GitHub runs a schedule on; absent when it isn't known. */
  defaultBranch?: string;
}

/**
 * `<app>/<env>`, the environment's name in check.json, its issues' keys and
 * {@link CHECK_PAUSED_VARIABLE}: a further app's key or the first app's base name (a named
 * environment's app is named `<app>-<env>`: `shop/staging`), then the environment (`prod` for the
 * plan without one).
 */
export function checkEnvironmentKey(plan: DeployPlan): string {
  const env = environmentName(plan);
  const suffix = `-${env}`;
  const named = plan.environment?.name !== undefined && plan.app.name.endsWith(suffix);
  const app = plan.app.key ?? (named ? plan.app.name.slice(0, -suffix.length) : plan.app.name);
  return `${app}/${env}`;
}

/**
 * The hostnames the check fetches for the plan, each with its health path: the plan's
 * `healthPath`, or `/` on a serverless target. With Cloudflare Access in the plan, `access` marks
 * each that must show Access's login page on `/`: all but `www` on Cloudflare's hosting, which
 * OpsCrew's own rule redirects to the domain before Access is asked. Returns `[]` when there are no
 * hostnames. The Actions check and the Cloudflare uptime Worker check the same ones.
 */
export function checkHosts(plan: DeployPlan): CheckEnvironment["hosts"] {
  const hosts = siteHosts(plan);
  if (hosts.length === 0) return [];
  const serverless = isServerlessTarget(plan.target);
  const path = serverless ? "/" : healthPath(plan);
  const access = plan.security.cloudflareAccess !== undefined;
  return hosts.map((hostname) => ({
    hostname,
    healthPath: path,
    ...(access && !(serverless && hostname !== plan.dns.domain) ? { access: true as const } : {}),
  }));
}

/**
 * The content of an environment's server secret ({@link CHECK_SECRETS}' `server`): a JSON list
 * with one entry per server the check reaches over SSH, each with its name in the plan as `id`
 * (`app` for the app's server, or an extra server's name).
 */
export function checkServerSecret(servers: readonly ServerEntry[]): string {
  return JSON.stringify(
    servers.map(({ id, host, port, user, knownHosts }) => ({ id, host, port, user, knownHosts })),
  );
}

/**
 * The scheduled check's files, one set for the repository, from every app's and environment's plan
 * (`plans`) with `observability.check.enabled`; none when no plan has it on, and none for a
 * destroyed environment or one the Cloudflare uptime Worker checks (`runner: cloudflare`):
 * - `.github/workflows/opscrew-check.yml`: on a schedule at minutes off the hour and by hand, the
 *   `check` job on GitHub's machines, plus one job per server whose deploys run on its own runner
 *   or a runner machine, which checks that server's disk there, and one per extra server of such
 *   an environment, which reads its disk over SSH from that runner, and one per app in the user's
 *   cluster whose pods it reads ({@link checksPods});
 * - `opscrew/check/check.json`: each environment's hostnames, health path and server, by id and
 *   the name of the secret with its address, never an address, and with scheduled snapshots on,
 *   the app's folder and the servers with its data, each PostgreSQL standby that streams with its
 *   primary's server, and with `check.credentials` on, the app's
 *   rotation record (checked out with the check's folder), the environment's name in it and
 *   `credentials.maxAgeDays`;
 * - `opscrew/check/check.mjs`, the same in every repository.
 *
 * The interval and the webhook are the repository's: the first app's prod plan's, else every 15
 * minutes in a public repository and 60 in a private one.
 *
 * A server's disk is checked once, by the first environment in the repository's order whose plan
 * has it: one disk check, one disk issue, and one job on its own runner per server. Each
 * environment's scheduled snapshots there are checked from the same read.
 */
export function renderCheck(input: {
  plans: readonly DeployPlan[];
  repo: CheckRepository;
  /**
   * The id of each environment's server, by {@link checkEnvironmentKey}: what identifies the
   * server outside the plan (an own server's record), so environments on one server share it.
   * Letters, digits, `-` and `_`, never an address. Without one, a cloud or own server's id is
   * `<provider>-<app name>` (`hetzner-shop`, `own-shop`).
   */
  serverIds?: Readonly<Record<string, string>>;
  /**
   * For each environment with `check.credentials` on, by {@link checkEnvironmentKey}: the names
   * of the credentials the check dates (OpsCrew's, never the user's own tokens) and what
   * `opscrew rotate` adds for it (` --env staging`, or empty).
   */
  credentials?: Readonly<Record<string, { names: readonly string[]; flags: string }>>;
  /**
   * Environments with a scaling controller installed (crash-loop rollback or autoscaler, feature
   * 058 / ADR 0042), by {@link checkEnvironmentKey}. Also inferred when `plan.scaling` declares
   * `crashLoopRollback` or `autoscale`.
   */
  controllers?: Readonly<Record<string, boolean>>;
  /** The version of OpsCrew's CLI the check runs for an app in a cluster. */
  opscrewVersion?: string;
}): RenderedFile[] {
  const { repo } = input;
  const plans = input.plans
    .filter((plan) => plan.observability?.check?.enabled === true)
    .filter((plan) => plan.observability?.check?.runner !== "cloudflare")
    .filter((plan) => plan.deployment.destroyedAt === undefined)
    .sort(byApp);
  if (plans.length === 0) return [];

  const settings = input.plans.find(
    (plan) => plan.app.key === undefined && plan.environment?.name === undefined,
  )?.observability?.check;
  const intervalMinutes = settings?.intervalMinutes ?? (repo.public ? 15 : 60);
  const webhook = settings?.webhook;

  const seen = new Set<string>();
  const environments: { plan: DeployPlan; environment: CheckEnvironment }[] = plans.map((plan) => {
    /** `server`, unless an earlier environment checks its disk. */
    const once = (server: CheckServer | undefined) => {
      if (server === undefined || seen.has(server.id)) return undefined;
      seen.add(server.id);
      return server;
    };
    const key = checkEnvironmentKey(plan);
    const app = serverOf(plan, input.serverIds?.[key]);
    const extras = extraServersOf(plan);
    const snapshots = scheduledSnapshots(plan, app, extras);
    const controller = controllerCheckOf(plan, app, input.controllers?.[key]);
    const standbys = standbysOf(plan, app, extras);
    const crypt =
      plan.dataEncryption !== undefined && app !== undefined
        ? { app: plan.app.name, server: app.id }
        : undefined;
    const server = once(app);
    const extraServers = extras.flatMap((extra) => once(extra) ?? []);
    return {
      plan,
      environment: {
        key,
        ...(app === undefined ? {} : { app: plan.app.name }),
        hosts: checkHosts(plan),
        ...(checksPods(plan, repo.defaultBranch) ? { pods: true as const } : {}),
        ...(server === undefined ? {} : { server }),
        ...(app !== undefined && server === undefined ? { appServerId: app.id } : {}),
        ...(extraServers.length === 0 ? {} : { extraServers }),
        ...(snapshots === undefined ? {} : { snapshots }),
        ...(controller === undefined ? {} : { controller }),
        ...(crypt === undefined ? {} : { crypt }),
        ...(standbys.length === 0 ? {} : { standbys }),
        ...(createsServers(plan) ? { onDemand: true as const } : {}),
        ...(plan.observability?.check?.credentials === true
          ? { credentials: credentialsOf(plan, input.credentials?.[key]) }
          : {}),
      },
    };
  });
  const config: CheckConfig = {
    version: 1,
    intervalMinutes,
    thresholds: CHECK_THRESHOLDS,
    ...(webhook === undefined ? {} : { webhook }),
    public: repo.public,
    environments: environments.map(({ environment }) => environment),
  };
  return [
    {
      path: `.github/workflows/${CHECK_WORKFLOW_FILE}`,
      content: workflow(config, repo, environments, input.opscrewVersion),
      kind: "workflow",
      template: templateOf("gha-check"),
    },
    {
      path: `${CHECK_DIR}/check.json`,
      content: `${JSON.stringify(config, null, 2)}\n`,
      kind: "workflow",
    },
    {
      path: `${CHECK_DIR}/check.mjs`,
      content: CHECK_SCRIPT,
      kind: "workflow",
      template: templateOf("check-script"),
    },
  ];
}

/**
 * The app's rotation record, from the repository's root: beside its prod plan, holding every
 * environment (`opscrew/credentials.yaml`, a further app's `opscrew/apps/<key>/credentials.yaml`).
 */
function credentialsRecordPath(plan: DeployPlan): string {
  return `${artefactsFolder(plan, "prod")}/credentials.yaml`;
}

/**
 * check.json's credentials of `plan`'s environment: its record, its name there, the age, its
 * first deploy and `given`'s names and flags.
 * @throws OpsCrewError `INTERNAL` without `given`: the caller must name the credentials.
 */
function credentialsOf(
  plan: DeployPlan,
  given: { names: readonly string[]; flags: string } | undefined,
): NonNullable<CheckEnvironment["credentials"]> {
  if (given === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew gave the scheduled check no credentials for ${checkEnvironmentKey(plan)}, whose plan has check.credentials on.`,
      { hint: "This is a bug in OpsCrew; please report it." },
    );
  }
  const since = plan.deployment.firstDeployAt;
  return {
    record: credentialsRecordPath(plan),
    environment: environmentName(plan),
    maxAgeDays: credentialMaxAgeDaysOf(plan),
    ...(since === undefined ? {} : { since }),
    names: [...given.names],
    flags: given.flags,
  };
}

/** The repository's order: the first app, then the further apps by key; prod, then by name. */
function byApp(a: DeployPlan, b: DeployPlan): number {
  const key = (plan: DeployPlan) => `${plan.app.key ?? ""}\u0000${plan.environment?.name ?? ""}`;
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

/** A server id: it names a job, a concurrency group and a part of each disk issue's key. */
const SERVER_ID = /^[A-Za-z0-9_-]+$/;

/**
 * The server whose disk the check reads, on a cloud or own server: by `given` (the caller's id for
 * it), else by the provider and the app's name (`hetzner-shop`, `own-shop`), which no other
 * environment in the repository has. Read where the environment's deploys run: from GitHub's
 * machines or its runner machine over SSH with the check key, or on the server's own runner. An
 * own server in tunnel mode is reached over SSH only through Cloudflare Access, so it gets a disk
 * check only from its own runner, as a server at home does.
 * @throws OpsCrewError `INTERNAL` for a given id with other characters than {@link SERVER_ID}'s.
 */
function serverOf(plan: DeployPlan, given: string | undefined): CheckServer | undefined {
  const via = checkDiskVia(plan);
  if (via === undefined) return undefined;
  if (given !== undefined && !SERVER_ID.test(given)) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew gave the scheduled check a server id for ${checkEnvironmentKey(plan)} with characters other than letters, digits, "-" and "_".`,
      { hint: "This is a bug in OpsCrew; please report it." },
    );
  }
  const id = given ?? `${plan.target.provider}-${plan.app.name}`;
  if (via === "own-runner") return { id, via };
  return { id, secret: deploySecretName(plan, CHECK_SECRETS.server), via };
}

/**
 * The app's extra servers (`plan.servers`), each by the id `<provider>-<app name>-<server name>`
 * and its name in the plan, read over SSH with the check key where the environment's deploys run:
 * from GitHub's machines (`github`), or on its self-hosted runner (`runner-host`), which with
 * public SSH closed is the app server's own, inside the private network.
 */
function extraServersOf(plan: DeployPlan): CheckServer[] {
  const via = selfHosted(plan) ? "runner-host" : "github";
  return (plan.servers ?? []).map((server) => {
    const storage = storageFolder(plan, server.name);
    return {
      id: `${server.target.provider}-${plan.app.name}-${server.name}`,
      name: server.name,
      secret: deploySecretName(plan, CHECK_SECRETS.server),
      via,
      ...(storage !== undefined ? { diskPath: storage.root } : {}),
    };
  });
}

/**
 * With `plan`'s scheduled snapshots on, its app's folder and the ids of the servers with its data
 * the check reads (`app`, the app's server, and `extras`): those `status` reads the scheduled
 * snapshots' logs of. With scheduled restore drills on and data on the app's server, which runs
 * them, `drill` names it and the drills' schedule. `undefined` when they are off or there is none.
 */
function scheduledSnapshots(
  plan: DeployPlan,
  app: CheckServer | undefined,
  extras: readonly CheckServer[],
): CheckEnvironment["snapshots"] {
  if (snapshotScheduleOf(plan) === undefined) return undefined;
  const onApp = app !== undefined && snapshotParts(plan).length > 0;
  const servers = [
    ...(onApp ? [app.id] : []),
    ...extras
      .filter((extra) => extra.name !== undefined && snapshotParts(plan, extra.name).length > 0)
      .map((extra) => extra.id),
  ];
  if (servers.length === 0) return undefined;
  const every = plan.snapshots?.drills?.schedule;
  return {
    app: plan.app.name,
    servers,
    ...(onApp && every !== undefined ? { drill: { server: app.id, every } } : {}),
  };
}

/**
 * With a scaling controller enabled (crash-loop rollback or autoscaler, feature 058 / ADR 0042)
 * on `plan`'s app server, the app's folder name and the app server's id so `check.mjs` reads
 * `.controllers/actions.log` alerts from that server.
 */
function controllerCheckOf(
  plan: DeployPlan,
  app: CheckServer | undefined,
  enabled?: boolean,
): CheckEnvironment["controller"] {
  if (app === undefined) return undefined;
  const { scaling } = plan;
  const active =
    enabled === true ||
    scaling?.crashLoopRollback !== undefined ||
    scaling?.autoscale !== undefined ||
    scaling?.workerAutoscale !== undefined;
  return active ? { app: plan.app.name, server: app.id } : undefined;
}

/**
 * The PostgreSQL standbys of `plan` that were copied and stream (recorded, not fenced), each with
 * the server of its primary, when the check reads that one: what the primary says of it is checked.
 */
function standbysOf(
  plan: DeployPlan,
  app: CheckServer | undefined,
  extras: readonly CheckServer[],
): NonNullable<CheckEnvironment["standbys"]> {
  return plan.services.flatMap((service) => {
    const replica = service.enabled ? postgresReplica(service) : undefined;
    const record = plan.deployment.replicas?.[service.name];
    if (replica === undefined || record === undefined || record.fencedAt !== undefined) return [];
    const on = service.server ?? APP_SERVER;
    const primary = on === APP_SERVER ? app : extras.find((extra) => extra.name === on);
    if (primary === undefined) return [];
    return [
      {
        app: plan.app.name,
        server: primary.id,
        service: service.name,
        standby: replica.server,
        slot: replicaSlot(service),
      },
    ];
  });
}

/**
 * How the check reads the disk of `plan`'s server: where the environment's deploys run, over SSH
 * with the check key from GitHub's machines (`github`) or its runner machine (`runner-host`), or
 * on the server's own runner (`own-runner`). `undefined` when it reads none: no server of the
 * app's (Portainer, the server-less targets, a hosting account), an own server in tunnel mode
 * deployed over SSH, which the check's SSH can't reach through the tunnel's Cloudflare Access login,
 * or a server at home deployed from a runner machine: only the server's own runner reads its disk.
 */
export function checkDiskVia(plan: DeployPlan): CheckServer["via"] | undefined {
  if (isHostingTarget(plan.target) || plan.target.mode !== "vps-compose") return undefined;
  if (deploysInPlace(plan)) return "own-runner";
  if (tunnelMode(plan) || homeMode(plan)) return undefined;
  return selfHosted(plan) ? "runner-host" : "github";
}

/**
 * True when the check also reads the pods of `plan`'s app in the user's cluster: one with workers,
 * cron jobs or a database there, or without an address a visitor's request would tell about. Never where a
 * scheduled run may not read the cluster's login ({@link podsUnreadable}).
 */
export function checksPods(plan: DeployPlan, defaultBranch?: string): boolean {
  if (!isKubernetesTarget(plan.target) || podsUnreadable(plan, defaultBranch)) return false;
  return (
    checkHosts(plan).length === 0 ||
    kubernetesDatabases(plan).length > 0 ||
    plan.processes.workers.some(({ enabled }) => enabled) ||
    plan.processes.cron.some(({ enabled }) => enabled)
  );
}

/**
 * True when a scheduled run may not read the cluster's login of `plan`'s environment: it is a
 * secret of the GitHub environment, which only the deploy branch may read, and scheduled runs use
 * the repository's default branch. That is every named environment, and prod where it deploys from
 * another branch.
 */
export function podsUnreadable(plan: DeployPlan, defaultBranch?: string): boolean {
  if (githubEnvironment(plan) === undefined) return false;
  return (
    plan.environment?.name !== undefined ||
    (defaultBranch !== undefined && plan.cicd.branch !== defaultBranch)
  );
}

/** The file in `RUNNER_TEMP` that `opscrew k8s check` writes and check.mjs reads. */
const PODS_FILE = "opscrew-pods.json";

/**
 * The job that reads an app's pods in the user's cluster, with the login its deploys use: OpsCrew's
 * CLI, pinned, reads the Deployments and scheduled jobs of the app and writes what is wrong;
 * check.mjs reports it. A login that fails goes on to the report, which says so.
 */
function podsJob(
  plan: DeployPlan,
  key: string,
  guard: string,
  webhook: readonly string[],
  opscrewVersion: string | undefined,
): string[] {
  const { clusterKind, namespace } = kubernetesTarget(plan);
  const oidc = isOidcClusterKind(clusterKind);
  const environment = githubEnvironment(plan);
  const goesOn = (steps: readonly string[]) =>
    steps.flatMap((line) => (line.startsWith("- ") ? [line, "  continue-on-error: true"] : [line]));
  const read = [
    `--namespace ${shellQuote(namespace)}`,
    `--app ${shellQuote(plan.app.name)}`,
    `--env ${shellQuote(environmentName(plan))}`,
    ...kubernetesDatabases(plan).map(({ name }) => `--database ${shellQuote(name)}`),
    `--out "$RUNNER_TEMP/${PODS_FILE}"`,
  ].join(" ");
  return job({
    id: `pods-${plan.app.name}`,
    name: `Check the pods of ${key}`,
    guard,
    ...(oidc ? { permissions: ["contents: read", "issues: write", "id-token: write"] } : {}),
    ...(environment === undefined ? {} : { environment: { name: environment, deployment: false } }),
    runsOn: CHECK_RUNNER,
    concurrency: `opscrew-check-pods-${plan.app.name}`,
    steps: [
      ...checkout([]),
      `- uses: ${ACTIONS.setupNode}`,
      "  with:",
      `    node-version: ${JSON.stringify(RUNTIME_DEFAULTS.node)}`,
      ...goesOn([
        "- name: Read the app's pods and scheduled jobs",
        "  env:",
        ...githubClusterEnv(plan, clusterKind),
        `  run: npx --yes ${opscrewCliPackageSpec(opscrewVersion)} k8s check ${read}${loginFlag(clusterKind)}`,
      ]),
      ...runStep(webhook, ` --only pods:${key}`),
    ],
  });
}

/** The cron line: every `interval` minutes from a minute the repository's name picks, never :00. */
function cron(repo: CheckRepository, interval: number): string {
  const name = `${repo.owner}/${repo.name}`.toLowerCase();
  const hash = createHash("sha256").update(name).digest().readUInt32BE(0);
  const minutes: number[] = [];
  for (let minute = 1 + (hash % (interval - 1)); minute < 60; minute += interval) {
    minutes.push(minute);
  }
  return `${minutes.join(",")} * * * *`;
}

function workflow(
  config: CheckConfig,
  repo: CheckRepository,
  environments: readonly { plan: DeployPlan; environment: CheckEnvironment }[],
  opscrewVersion?: string,
): string {
  const guard = `github.repository == '${repo.owner}/${repo.name}'`;
  const webhook = [
    ...(config.webhook === undefined ? [] : [CHECK_SECRETS.webhook]),
    ...(config.webhook === "ntfy" ? [CHECK_SECRETS.ntfyToken] : []),
  ];
  const overSsh = [
    ...new Set(
      config.environments
        .flatMap(serversOf)
        .flatMap((server) =>
          server.via === "github" && server.secret !== undefined ? [server.secret] : [],
        ),
    ),
  ];
  const allServers = new Map(
    config.environments.flatMap(serversOf).map((server) => [server.id, server]),
  );
  const encrypted = environments.filter(
    ({ plan, environment }) => plan.dataEncryption !== undefined && environment.crypt !== undefined,
  );
  const checkNeedsLockedOutput = encrypted.some(
    ({ environment }) => allServers.get(environment.crypt?.server ?? "")?.via === "github",
  );
  const lines = [
    "# Generated by OpsCrew from every plan with the scheduled check on (observability.check);",
    "# `opscrew provision` regenerates it. It runs opscrew/check/check.mjs, which checks what",
    "# opscrew/check/check.json lists: each hostname's health path over HTTPS and its certificate,",
    ...(config.environments.some(({ pods }) => pods === true)
      ? ["# the pods of an app in your Kubernetes cluster that has jobs or no address,"]
      : []),
    "# and each server's disk. A failing check opens a GitHub issue labelled opscrew-check, which",
    "# closes when the check passes again.",
    "name: OpsCrew check",
    "",
    "on:",
    "  schedule:",
    `    # Every ${config.intervalMinutes} minutes, never on the hour: GitHub delays the runs at the top of each hour.`,
    `    - cron: "${cron(repo, config.intervalMinutes)}"`,
    "  workflow_dispatch: {}",
    "",
    "permissions:",
    "  contents: read",
    "  issues: write",
    "",
    "jobs:",
    ...job({
      id: "check",
      name: "Check the hostnames, certificates and disks",
      guard,
      runsOn: CHECK_RUNNER,
      concurrency: "opscrew-check",
      ...(checkNeedsLockedOutput ? { outputs: { locked: "${{ steps.run.outputs.locked }}" } } : {}),
      steps: [
        ...checkout(recordFolders(config)),
        ...runStep(
          [...(overSsh.length > 0 ? [CHECK_SECRETS.sshKey, ...overSsh] : []), ...webhook],
          "",
          checkNeedsLockedOutput ? "run" : undefined,
        ),
      ],
    }),
  ];
  for (const { plan, environment } of environments) {
    for (const server of serversOf(environment)) {
      if (server.via === "github") continue;
      const secrets = server.secret === undefined ? [] : [CHECK_SECRETS.sshKey, server.secret];
      const diskNeedsLockedOutput = encrypted.some(
        ({ environment: enc }) => enc.crypt?.server === server.id,
      );
      lines.push(
        "",
        ...job({
          id: `disk-${server.id}`,
          name: `Check the disk of ${server.id}`,
          guard,
          runsOn: `[self-hosted, ${runnerLabel(plan)}]`,
          concurrency: `opscrew-check-disk-${server.id}`,
          ...(diskNeedsLockedOutput
            ? { outputs: { locked: "${{ steps.run.outputs.locked }}" } }
            : {}),
          steps: [
            ...checkout([]),
            `- uses: ${ACTIONS.setupNode}`,
            "  with:",
            `    node-version: ${JSON.stringify(RUNTIME_DEFAULTS.node)}`,
            ...runStep(
              [...secrets, ...webhook],
              ` --only disk:${server.id}`,
              diskNeedsLockedOutput ? "run" : undefined,
            ),
          ],
        }),
      );
    }
  }
  for (const { plan, environment } of environments) {
    if (environment.pods !== true) continue;
    lines.push("", ...podsJob(plan, environment.key, guard, webhook, opscrewVersion));
  }
  for (const { plan, environment } of encrypted) {
    const crypt = environment.crypt;
    if (crypt === undefined) continue;
    const server = allServers.get(crypt.server);
    if (server === undefined) continue;
    const checkJobId = server.via === "github" ? "check" : `disk-${server.id}`;
    const jobId = `unlock-${plan.app.key ? `${plan.app.key}--` : ""}${environmentName(plan)}`;
    const runsOn = selfHosted(plan) ? `[self-hosted, ${runnerLabel(plan)}]` : CHECK_RUNNER;
    const dataKeySecret = deploySecretName(plan, DATA_KEY_ENV_VAR);
    const unlockKeySecret = deploySecretName(plan, UNLOCK_SSH_KEY_SECRET);
    const ownRunner = server.via === "own-runner";
    const unlockEnv = ownRunner
      ? [`    DATA_KEY: \${{ secrets.${dataKeySecret} }}`]
      : [
          `    DATA_KEY: \${{ secrets.${dataKeySecret} }}`,
          `    UNLOCK_SSH_KEY: \${{ secrets.${unlockKeySecret} }}`,
          ...(server.secret !== undefined ? [`    SERVER: \${{ secrets.${server.secret} }}`] : []),
        ];
    const unlockRun = ownRunner
      ? [
          "set -euo pipefail",
          `printf '%s\\n' "$DATA_KEY" | sudo -n /usr/local/sbin/opscrew-unlock ${plan.app.name} check`,
        ]
      : [
          "set -euo pipefail",
          'dir="$RUNNER_TEMP/opscrew-unlock"',
          'mkdir -p "$dir" && chmod 700 "$dir"',
          '(umask 077; printf \'%s\\n\' "$UNLOCK_SSH_KEY" > "$dir/key")',
          'node -e \'const fs=require("node:fs");const list=JSON.parse(process.env.SERVER||"[]");const e=list.find((x)=>x.id==="app");if(!e)process.exit(1);fs.writeFileSync(process.argv[1],e.knownHosts.trim()+"\\n",{mode:0o600});fs.writeFileSync(process.argv[2],`${e.host}\\n${e.port}\\n${e.user}\\n`,{mode:0o600});\' "$dir/known_hosts" "$dir/reach"',
          '{ IFS= read -r host; IFS= read -r port; IFS= read -r user; } < "$dir/reach"',
          `printf '%s\\n' "$DATA_KEY" | ssh -i "$dir/key" ${SSH_KEEP_ALIVE} -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$dir/known_hosts" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -p "$port" "\${user}@\${host}" unlock`,
        ];
    lines.push(
      "",
      ...job({
        id: jobId,
        name: `Unlock encrypted data (${environment.key})`,
        needs: checkJobId,
        guard: `(${guard}) && !cancelled() && contains(needs.${checkJobId}.outputs.locked, ',${environment.key},')`,
        environment: githubEnvironment(plan),
        runsOn,
        concurrency: `opscrew-unlock-${plan.app.name}`,
        steps: [
          ...checkout([]),
          ...(selfHosted(plan)
            ? [
                `- uses: ${ACTIONS.setupNode}`,
                "  with:",
                `    node-version: ${JSON.stringify(RUNTIME_DEFAULTS.node)}`,
              ]
            : []),
          "- name: Unlock encrypted data",
          "  env:",
          ...unlockEnv,
          "  run: |",
          ...unlockRun.map((line) => `    ${line}`),
          ...(ownRunner
            ? []
            : [
                "- name: Clean up unlock key",
                "  if: always()",
                '  run: rm -rf "$RUNNER_TEMP/opscrew-unlock"',
              ]),
          "- name: Report unlock failure",
          "  if: failure()",
          "  env:",
          "    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
          `    ${CHECK_PAUSED_VARIABLE}: \${{ vars.${CHECK_PAUSED_VARIABLE} }}`,
          ...webhook.map((name) => `    ${name}: \${{ secrets.${name} }}`),
          `  run: node ${CHECK_DIR}/check.mjs --unlock-failed ${environment.key}`,
        ],
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The servers of an environment whose disks the check reads: the app's, then the extra ones. */
function serversOf(environment: CheckEnvironment): CheckServer[] {
  return [
    ...(environment.server === undefined ? [] : [environment.server]),
    ...(environment.extraServers ?? []),
  ];
}

/**
 * The folders of the rotation records check.json names besides `opscrew`: the checkout of
 * `opscrew/check` (in git's cone mode, `actions/checkout`'s default) has the files of `opscrew`
 * itself, so only a further app's folder is added.
 */
function recordFolders(config: CheckConfig): string[] {
  const folders = config.environments.flatMap(({ credentials }) =>
    credentials === undefined
      ? []
      : [credentials.record.slice(0, credentials.record.lastIndexOf("/"))],
  );
  return [...new Set(folders)].filter((folder) => folder !== "opscrew");
}

/**
 * Only the check's folder and `folders`, and the job's token stays out of git's settings.
 */
function checkout(folders: readonly string[]): string[] {
  return [
    `- uses: ${ACTIONS.checkout}`,
    "  with:",
    ...(folders.length === 0
      ? [`    sparse-checkout: ${CHECK_DIR}`]
      : ["    sparse-checkout: |", ...[CHECK_DIR, ...folders].map((folder) => `      ${folder}`)]),
    "    persist-credentials: false",
  ];
}

/** The step that runs check.mjs with `args` and the secrets named in `secrets`. */
function runStep(secrets: readonly string[], args: string, id?: string): string[] {
  return [
    ...(id === undefined ? ["- name: Run the check"] : [`- id: ${id}`, "  name: Run the check"]),
    "  env:",
    "    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    `    ${CHECK_PAUSED_VARIABLE}: \${{ vars.${CHECK_PAUSED_VARIABLE} }}`,
    ...secrets.map((name) => `    ${name}: \${{ secrets.${name} }}`),
    `  run: node ${CHECK_DIR}/check.mjs${args}`,
  ];
}

/**
 * A job of the check: only in this repository (a fork's runs would open issues in the fork), five
 * minutes at most, and one run at a time in its group, never cancelled. Each disk job on a
 * self-hosted runner has a group of its own, so while that runner is offline its runs wait there
 * and the `check` job goes on.
 */
function job(j: {
  id: string;
  name: string;
  needs?: string;
  guard: string;
  environment?: string | { name: string; deployment: false };
  permissions?: readonly string[];
  runsOn: string;
  concurrency: string;
  outputs?: Readonly<Record<string, string>>;
  steps: readonly string[];
}): string[] {
  return [
    `  ${j.id}:`,
    `    name: ${j.name}`,
    ...(j.needs === undefined ? [] : [`    needs: ${j.needs}`]),
    `    if: ${j.guard}`,
    ...(j.permissions === undefined
      ? []
      : ["    permissions:", ...j.permissions.map((line) => `      ${line}`)]),
    ...(j.environment === undefined
      ? []
      : typeof j.environment === "string"
        ? [`    environment: ${j.environment}`]
        : ["    environment:", `      name: ${j.environment.name}`, "      deployment: false"]),
    `    runs-on: ${j.runsOn}`,
    "    timeout-minutes: 5",
    "    concurrency:",
    `      group: ${j.concurrency}`,
    "      cancel-in-progress: false",
    ...(j.outputs === undefined
      ? []
      : [
          "    outputs:",
          ...Object.entries(j.outputs).map(([key, value]) => `      ${key}: ${value}`),
        ]),
    "    steps:",
    ...block(j.steps, 6),
  ];
}
