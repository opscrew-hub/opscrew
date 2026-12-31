// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose/Swarm and shell syntax, not JavaScript templates.
/**
 * Docker Swarm stack renderer (feature 075): renders a Compose v3.8 stack file valid
 * for `docker stack deploy` and Portainer Swarm stacks (`Type: 1`).
 *
 * Key differences from standalone Compose (see `specs/075-docker-swarm/research.md`):
 * - `version: "3.8"` header
 * - Zero-downtime rolling updates on stateless services (`deploy.update_config.order: start-first`,
 *   `failure_action: rollback`, `deploy.rollback_config`)
 * - Memory limits under `deploy.resources.limits.memory` (never top-level `mem_limit`)
 * - Restart policy under `deploy.restart_policy` (never top-level `restart`)
 * - Two overlay networks: `edge`, with a way out, and `internal` (`internal: true`), which only the
 *   backing services and the app's containers that reach them share
 * - No `depends_on` conditions, no `env_file`, no `container_name`, no `build`, no `security_opt`
 * - Settings files as Swarm configs, each named after a hash of its content (Swarm never changes a
 *   config): files next to the stack file on the user's own Swarm, configs OpsCrew creates first
 *   in Portainer
 * - Every service that keeps data on its node pinned to one node by its id (`node.id == <id>`),
 *   with `replicas: 1` and `order: stop-first`, so it never starts on another node's empty volume
 * - A web app's image version served at `/.well-known/opscrew-version`, as in the standalone
 *   Portainer stack, which the deploy workflow waits for: written only once Swarm has finished
 *   updating the app's service to that image, and `failed <state> <version>` once Swarm paused the
 *   update or rolled it back (the stamp reads the service through `swarm-status`, a read-only proxy
 *   of the manager's Docker API that answers two reads about this app and nothing else)
 */
import { isDeepStrictEqual } from "node:util";
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  companionsOf,
  type DeployPlan,
  type PlanService,
  type PortainerWeb,
  type PublicPort,
  snapshotOffsiteOf,
  snapshotsOn,
  storageVolumesCopied,
  webProcessOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import {
  appVariables,
  enabledServices,
  releaseVariables,
  renderContext,
  serviceSpec,
  workerVariables,
} from "../catalog";
import type { ServiceSpec } from "../catalog/types";
import { compiledRuntimeEnvironment } from "../compiled/server";
import { isBuildValue } from "../docker";
import { caddyMemoryMb } from "../edge";
import {
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
} from "../edge/basic-auth";
import { RELAY_SERVICE } from "../edge/openlitespeed-relay";
import { jsRuntimeEnvironment } from "../js/server";
import { PHP_DEPLOY_TIMEOUT_SECONDS, phpRuntimeOf } from "../php/server";
import { IMAGES } from "../pins";
import { SNAPSHOTS_VOLUME } from "../portainer-target/snapshots";
import {
  limitedRelease,
  PORTAINER_IMAGE_PLACEHOLDER,
  PORTAINER_RUN_PLACEHOLDER,
  PORTAINER_STACK_VARIABLES,
  PORTAINER_VERSION_PLACEHOLDER,
  portainerImageVersion,
  portainerServiceVariable,
  portainerStackName,
} from "../portainer-target/stack";
import { previousValueVariables } from "../previous-values";
import { appStopGraceSeconds, pythonRuntimeEnvironment } from "../python/server";
import { imageEnvironment } from "../railpack-laravel";
import { releaseLimitMinutes } from "../release-task/limit";
import { rubyRuntimeEnvironment } from "../ruby/server";
import { type RuntimeContext, siteHosts } from "../runtime";
import {
  COMPANION_FOLDERS_SERVICE,
  swarmCompanionFoldersService,
} from "../runtime/companion-folders";
import { renderCompanions } from "../runtime/companions";
import {
  appCapAdd,
  appVolumes,
  crontab,
  oneOffStart,
  renderProcesses,
  renderServices,
  STACK_CRONTAB,
} from "../runtime/components";
import { appHealthcheck } from "../runtime/healthcheck";
import { companionWaitSeconds, releaseCompanions } from "../runtime/release-companions";
import {
  caddyfile,
  cloudflaredService,
  composeLiteral,
  PORTAINER_VERSION_PATH,
  serviceLogging,
  shellQuote,
} from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderedFile } from "../types";
import { DIGEST_REF_PATTERN, hasCronJobs, planFilePath, processServices } from "../workflow/shared";
import { snapshotParts } from "../workflow/snapshots";
import type { ServiceInitStep } from "../workflow/switch";
import { swarmAddonAppLabels } from "./addons";
import { renderSwarmNginxEdge, renderSwarmOpenLiteSpeedEdge, swarmEdgeProxy } from "./edge";
import { ignoredByStack, type SwarmRefusal } from "./ignored";
import {
  SWARM_NEW_COMPANION,
  SWARM_RELEASE_SERVICE,
  SWARM_SEED_SERVICE,
  swarmInit,
  swarmInitService,
  swarmRelease,
  swarmReleaseIdle,
  swarmSeed,
} from "./one-shot";
import { isOwnSwarmPlan, swarmOverlayEncrypted } from "./own";
import { portainerSwarmScheduleRefusal, SWARM_FOLDER_STOP_SECONDS } from "./snapshots";
import {
  type StageServices,
  stageFunctions,
  stageServiceNames,
  stageTasksQuery,
} from "./stage-state";
import { swarmAppVariable, swarmOwnVariables } from "./variables";

/** Swarm stack file name inside the app's runtime directory. */
export const SWARM_STACK_FILE = "swarm-stack.yaml";

/** Options for {@link renderSwarmStack}. */
export interface SwarmStackOptions {
  /**
   * Where the stack's settings files (the Caddyfile, the crontab, the services' files) come from:
   * `file`, files next to the stack file that `docker stack deploy` reads (the user's own Swarm
   * over SSH); `external`, Swarm configs OpsCrew creates before the stack (Portainer, whose stack
   * has no folder).
   */
  configs: "file" | "external";
  /**
   * The Swarm node every service that keeps data on its node runs on (`docker info` →
   * `Swarm.NodeID` of the node OpsCrew inspected): its id, never its role or name, so a second
   * manager or a renamed node never moves a database to an empty volume.
   */
  dataNodeId: string;
  /**
   * Image reference for the app (and workers/cron): a GHCR image pinned by digest. Defaults to
   * {@link PORTAINER_IMAGE_PLACEHOLDER} so CI/deploy workflows can substitute the immutable ref.
   */
  image?: string;
  /**
   * Ingress mode for web apps: `caddy` (ports 80/443), `proxy` (publish `proxyPort:80`),
   * `tunnel` (cloudflared), or `none` (non-web app). Defaults to the plan's Portainer web mode
   * when targeting Portainer, `caddy` for web apps on own Swarm, or `none` for non-web apps.
   */
  web?: PortainerWeb | { mode: "none" };
  /** Target output path relative to the repo root (default `<runtimeDir>/swarm-stack.yaml`). */
  outputPath?: string;
  /**
   * What tells this deploy's one-time setups and release command from the last one's
   * (`OPSCREW_RUN`); the image's version when absent.
   */
  run?: string;
  /**
   * The companions a version of the app uses on the user's own Swarm right now: a stage leaves them
   * as they run, and the new version's file changes them. The others that the release command needs
   * start before it.
   */
  keptCompanions?: readonly string[];
  /** Also renders {@link SwarmPreviewStages}, with the preview's seed command when it has one. */
  preview?: { seed?: string };
}

/**
 * The stack files that go to the user's own Swarm one after the other before the stack's own, each
 * without `--prune`, so that a service a file doesn't name stays exactly as it runs (#619):
 * - `before`: the data services, their one-time setups, the companions the release command needs
 *   that aren't there yet, and an idle `release`;
 * - `release`: the release command alone.
 */
export interface SwarmStages {
  before: string;
  release?: string;
}

/**
 * The stages of a pull request's preview, which its server sends as {@link SwarmStages}' are:
 * `before` is also there for data services with no setup and no release command, so they are up
 * before the app's first start, and `seed` is the seed command alone, which runs once, after it.
 */
export interface SwarmPreviewStages {
  before?: string;
  release?: string;
  seed?: string;
}

/** One settings file of the stack, as a Swarm config. */
export interface SwarmConfig {
  /** Its name in Swarm: `opscrew-<app>-<key>` (shortened to fit) and 12 hex of its SHA-256. */
  name: string;
  /** Where a `file` stack reads it, relative to the stack file's folder: `configs/<key>`. */
  path: string;
  content: string;
  /** SHA-256 (hex) of `content`, which a plan binds. */
  sha256: string;
}

/** What {@link renderSwarmStack} renders. */
export interface RenderedSwarmStack {
  stack: RenderedFile;
  /**
   * The settings files the stack names: with `configs: "file"` written at their `path` next to
   * the stack file; with `external` created in the Swarm under their `name` before the stack.
   */
  configs: SwarmConfig[];
  /**
   * On the user's own Swarm, for a plan with a one-time setup or a release command. For a Swarm in
   * Portainer the deploy workflow makes the stages (`workflow/portainer-stages.ts`).
   */
  stages?: SwarmStages;
  /** With {@link SwarmStackOptions.preview}. */
  previewStages?: SwarmPreviewStages;
}

/**
 * What each line of the running `release` service starts with at the end of a stack template for
 * Portainer. In a comment, so the stack file rests with the idle `release`; the deploy workflow puts
 * these lines in its place while the command runs, and the approved plan binds them with the file.
 */
export const SWARM_RELEASE_MARK = "#release# ";

/** `block`, the service `release` as it runs the command, as the comment that ends the template. */
function releaseComment(block: string): string {
  return [
    "# While the release command runs, the deploy workflow puts this in place of `release` above.",
    ...block
      .trimEnd()
      .split("\n")
      .map((line) => `${SWARM_RELEASE_MARK}  ${line}`),
    "",
  ].join("\n");
}

/** Keys that `docker stack deploy` ignores or rejects in Swarm mode. */
const UNSUPPORTED_SWARM_KEYS = [
  "mem_limit",
  "memswap_limit",
  "restart",
  "depends_on",
  "env_file",
  "container_name",
  "build",
  "security_opt",
] as const;

/** A Swarm node's id: 25 lower-case letters and digits. */
const NODE_ID = /^[a-z0-9]{25}$/;

/** Docker's longest config name. */
const CONFIG_NAME_MAX = 64;

/**
 * The stamp's volume, which Caddy reads: `<stack>_version`, as the standalone stack's, which
 * destroy knows holds no data.
 */
const VERSION_VOLUME = "version";
const CADDY_VERSION_DIR = "/srv/opscrew-version";

/** The stamp's memory limit: a shell loop and one curl call at a time, as the updater's. */
const STAMP_MEMORY_MB = 16;

/** Seconds between two of the stamp's looks at the app's service. */
const STAMP_INTERVAL = 5;

/**
 * The overlay network `swarm-status` and the stamp share, and nothing else: `internal`, so neither
 * has a way out, and the stamp no longer shares a network with the backing services.
 */
const STATUS_NETWORK = "status";

/** The port `swarm-status` answers on, inside {@link STATUS_NETWORK} only (no port is published). */
const STATUS_PORT = 8080;

/** The memory limit of `swarm-status`, as the add-ons' read-only Docker proxy's. */
const STATUS_MEMORY_MB = 32;

/**
 * The service of the stack that reads the app's service for the stamp, through a proxy of Docker's
 * socket that passes only those reads (ADR 0036's read-only Docker proxy).
 */
export const SWARM_STATUS_SERVICE = "swarm-status";

/** The one capability Caddy's binary carries as a file capability: without it, it does not start. */
const CADDY_CAPABILITIES = ["NET_BIND_SERVICE"];

function swarmStackVariable(service: PlanService, secret: string): string {
  return service.kind === "postgres" && secret === "password"
    ? PORTAINER_STACK_VARIABLES.dbPassword
    : portainerServiceVariable(service.name, secret);
}

function swarmStackRef(service: PlanService, secret: string): string {
  return `\${${swarmStackVariable(service, secret)}}`;
}

function swarmServiceEnvironment(plan: DeployPlan) {
  return (service: PlanService, spec: ServiceSpec): Record<string, string> => {
    const ref = (secret: string) => swarmStackRef(service, secret);
    const environment = spec.environment(renderContext(plan, service, ref));
    if (service.kind !== "postgres") return environment;
    return {
      ...environment,
      POSTGRES_USER: `\${${PORTAINER_STACK_VARIABLES.dbUser}}`,
      POSTGRES_DB: `\${${PORTAINER_STACK_VARIABLES.dbName}}`,
      POSTGRES_PASSWORD: `\${${PORTAINER_STACK_VARIABLES.dbPassword}}`,
    };
  };
}

function swarmAppEnvKeys(plan: DeployPlan): string[] {
  const keys = new Set<string>();
  for (const service of enabledServices(plan)) {
    const vars = appVariables(renderContext(plan, service, () => ""));
    for (const name of Object.keys(vars)) keys.add(name);
  }
  for (const entry of plan.app.env) {
    if (entry.name !== "PORT" && !isBuildValue(entry)) keys.add(entry.name);
  }
  return [...keys].sort();
}

/**
 * The services of `plan`'s stack that run once and end: the release command's and each one-time
 * setup's. They have no running task, which is no failure.
 */
export function swarmOneShots(plan: DeployPlan): string[] {
  return [
    ...swarmSetups(plan).map(({ service }) => swarmInitService(service.name)),
    ...(plan.app.releaseCommand === undefined ? [] : [SWARM_RELEASE_SERVICE]),
  ];
}

/** What serves the site or tells its version in a stack, by any of its web modes: it writes no data. */
const EDGE_SERVICES = [
  ...["caddy", "nginx", "openlitespeed", RELAY_SERVICE],
  ...["certbot", "cloudflared", "stamp"],
];

/**
 * The names of every service `plan`'s stack may have. One that runs under another name is left from an
 * earlier plan, such as a worker taken out of it since the last deploy.
 */
export function swarmStackServices(plan: DeployPlan): Set<string> {
  return new Set([
    ...["app", ...processServices(plan), ...companionsOf(plan).map(({ name }) => name)],
    ...[COMPANION_FOLDERS_SERVICE, ...swarmDataServices(plan), ...swarmOneShots(plan)],
    ...[SWARM_RELEASE_SERVICE, ...EDGE_SERVICES, SWARM_STATUS_SERVICE],
  ]);
}

/** The services of `plan`'s stack that keep the app's data, with what stands in front of one. */
export function swarmDataServices(plan: DeployPlan): string[] {
  return Object.keys(
    renderServices(plan, { kind: "portainer", environment: swarmServiceEnvironment(plan) })
      .services,
  );
}

/**
 * The companions the release command needs up (`app.dependsOn`, with those they need themselves),
 * in the plan's order; none without a release command.
 */
export function swarmReleaseCompanions(plan: DeployPlan): string[] {
  return plan.app.releaseCommand === undefined
    ? []
    : releaseCompanions(plan).map(({ name }) => name);
}

/** How long the data services and their setups may take, their images' pull included. */
const BEFORE_MINUTES = 20;

/**
 * How long a deploy in stages waits for what comes before the release command: the data services and
 * their setups, and on top each companion the command needs, as they may wait for each other.
 */
export function swarmBeforeMinutes(plan: DeployPlan): number {
  const companions = swarmReleaseCompanions(plan).length;
  return BEFORE_MINUTES + Math.ceil((companions * companionWaitSeconds(plan)) / 60);
}

/** The enabled services of `plan` with a one-time setup, each with its steps. */
function swarmSetups(plan: DeployPlan): { service: PlanService; steps: ServiceInitStep[] }[] {
  return enabledServices(plan)
    .map((service) => ({
      service,
      steps: serviceSpec(service.kind).init?.(renderContext(plan, service)) ?? [],
    }))
    .filter(({ steps }) => steps.length > 0);
}

/**
 * What the plan asks for that a Swarm stack does not do yet, each with what to do about it. Every
 * one is refused rather than left out, so nothing the plan promises (a login in front of the app,
 * a snapshot before a release) silently goes missing.
 */
function unsupported(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "originTls">,
  web: PortainerWeb | { mode: "none" },
  image: string | undefined,
  preview: boolean,
): SwarmRefusal[] {
  const file = planFilePath(plan);
  const found: SwarmRefusal[] = [];
  if (
    plan.app.releaseCommand !== undefined &&
    !isOwnSwarmPlan(plan) &&
    // What starts a preview waits for its release command on the Swarm itself.
    !preview &&
    (web.mode === "none" || plan.dns.domain === undefined)
  ) {
    found.push({
      problem:
        "a release command (app.releaseCommand) and no site that GitHub can reach, which is how the deploy workflow learns that the command has ended and the new version may start",
      fix: `give the app a domain that answers on the internet (\`opscrew interview\`), or run the migrations in the app's start command instead of app.releaseCommand (${file})`,
    });
  }
  for (const service of enabledServices(plan)) {
    const spec = serviceSpec(service.kind);
    const settings = Object.entries(spec.hostSettings?.sysctl ?? {});
    if (settings.length > 0) {
      found.push({
        problem: `${spec.title} ${service.name}, which needs the kernel setting ${listText(settings.map(([key, value]) => `${key} = ${value}`))} that OpsCrew never sets on a Swarm's nodes`,
        fix: `use a hosted ${spec.title}, or turn the service ${service.name} off in ${file} and run it yourself`,
      });
    }
  }
  const taken = [...plan.processes.workers, ...companionsOf(plan), ...enabledServices(plan)]
    .map(({ name }) => name)
    .filter((name) =>
      swarmSetups(plan).some(({ service }) => swarmInitService(service.name) === name),
    );
  if (taken.length > 0) {
    found.push({
      problem: `the name ${listText(taken)}, which the stack gives a service's one-time setup`,
      fix: `rename ${listText(taken)} in ${file}`,
    });
  }
  if ((plan.servers ?? []).length > 0) {
    found.push({
      problem:
        "extra servers (servers), which a Swarm stack has none of: its nodes are the Swarm's",
      fix: `remove servers, and what is placed on them, from ${file}`,
    });
  }
  if (web.mode === "caddy" && ctx.originTls !== undefined && swarmEdgeProxy(plan) === "caddy") {
    found.push({
      problem: "Cloudflare origin TLS between Cloudflare and the stack's Caddy",
      fix: "serve the app through a Cloudflare Tunnel (`opscrew interview`)",
    });
  }
  const scheduleRefusal = portainerSwarmScheduleRefusal(plan);
  if (scheduleRefusal !== undefined) found.push(scheduleRefusal);
  found.push(...ignoredByStack(plan));
  const own = swarmOwnVariables(plan);
  const setTwice = swarmAppEnvKeys(plan).filter((name) => own.includes(name));
  if (setTwice.length > 0) {
    found.push({
      problem: `the app's ${setTwice.length === 1 ? "variable" : "variables"} ${listText(setTwice)}, which OpsCrew sets itself in the app's containers on a Swarm`,
      fix: `rename ${listText(setTwice)} in the app and in ${file} (app.env)`,
    });
  }
  if (plan.app.single !== undefined && appStopGraceSeconds(plan) > 55) {
    const grace = appStopGraceSeconds(plan);
    const maxDrain = Math.max(5, 55 - (grace - plan.deploy.drainSeconds));
    found.push({
      problem: `app.single with a ${grace}-second stop time (from deploy.drainSeconds: ${plan.deploy.drainSeconds}): Docker Swarm waits at most a minute for the old task to stop, so OpsCrew keeps the stop time at 55 seconds or less`,
      fix: `lower deploy.drainSeconds in ${file} to ${maxDrain} or less (keeping the stop time at 55 seconds or less), or remove app.single`,
    });
  }
  if (image !== undefined && !new RegExp(DIGEST_REF_PATTERN).test(image)) {
    found.push({
      problem: `the image ${image}, which is not a GitHub Container Registry image pinned by digest (ghcr.io/<owner>/<repo>@sha256:<64 hex digits>)`,
      fix: "use the digest the deploy workflow pushed (its build job reports it)",
    });
  }
  return found;
}

/**
 * Refuses what `plan` asks for that a Swarm stack does not do yet (FR-7509), as
 * {@link renderSwarmStack} does, without rendering: design runs it before it writes a plan, and
 * provision before it changes anything.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each feature and what to change.
 */
export function requireSwarmStackSupport(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "originTls">,
  options: Pick<SwarmStackOptions, "image" | "web" | "preview"> = {},
): void {
  const refused = unsupported(
    plan,
    ctx,
    resolveSwarmWeb(plan, options.web),
    options.image,
    options.preview !== undefined || plan.environment?.previews !== undefined,
  );
  if (refused.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew cannot deploy ${plan.app.name} to a Docker Swarm yet: it uses ${listText(refused.map((item) => item.problem))}.`,
    {
      hint: `To deploy it to the Swarm, ${listText(refused.map((item) => item.fix))}, then run the command again; or deploy it to a server or a Docker host without Swarm.`,
    },
  );
}

/** Normalizes Compose memory strings (`512m`, `1024m`) into Swarm deploy syntax (`512M`, `1024M`). */
function normalizeSwarmMemory(raw: unknown, fallbackMb: number): string {
  if (typeof raw === "string") {
    const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kmgKMG])[bB]?$/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return `${match[1]}${match[2].toUpperCase()}`;
    }
  }
  return `${fallbackMb}M`;
}

/** Env variable name substituted into `services.app.deploy.replicas` on Own Swarm autoscaled stacks. */
export const SWARM_APP_REPLICAS_VAR = "OPSCREW_APP_REPLICAS";

/** Env variable name substituted into an autoscaled worker's `deploy.replicas` on Own Swarm. */
export function swarmWorkerReplicasVar(workerName: string): string {
  return `OPSCREW_WORKER_${workerName.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_REPLICAS`;
}

/** Replica preservation variable descriptors for an Own Swarm plan with `scaling.swarmAutoscale`. */
export interface SwarmAutoscaleReplicaVar {
  readonly envVar: string;
  readonly service: string;
  readonly minCopies: number;
  readonly maxCopies: number;
}

/** Returns the replica env vars expected by `renderSwarmStack` for an autoscaled Own Swarm plan. */
export function swarmAutoscaleReplicaVars(plan: DeployPlan): SwarmAutoscaleReplicaVar[] {
  const policy = plan.scaling?.swarmAutoscale;
  if (policy === undefined || !isOwnSwarmPlan(plan)) return [];
  const vars: SwarmAutoscaleReplicaVar[] = [];
  if (policy.web !== undefined) {
    vars.push({
      envVar: SWARM_APP_REPLICAS_VAR,
      service: "app",
      minCopies: policy.web.minCopies,
      maxCopies: policy.web.maxCopies,
    });
  }
  for (const w of policy.workers ?? []) {
    vars.push({
      envVar: swarmWorkerReplicasVar(w.worker),
      service: w.worker,
      minCopies: w.minCopies,
      maxCopies: w.maxCopies,
    });
  }
  return vars;
}

/** How one service is scheduled. */
interface Placement {
  replicas: number | string;
  /** `stop-first` (one task at a time: data, cron) or `start-first` (zero-downtime). */
  stopFirst: boolean;
  /** Pinned to the data node: it keeps data in a volume on that node. */
  pinned: boolean;
  /**
   * With `stopFirst`, roll back on failure with `stop-first` instead of pausing (`app.single`,
   * #623, an app without a web process, the workers and cron, #619), so the previous task returns
   * only after the broken one stops.
   */
  rollback?: boolean;
  /**
   * Also only on a manager, beside the pin: it reads the Swarm's services from the node's Docker,
   * which only a manager answers.
   */
  manager?: boolean;
}

/**
 * Renders `app.publicPorts` or `companions[].publicPorts` as Compose v3.8 long-syntax `ports:`
 * (`target`, `published`, `protocol`, `mode: host | ingress`), with NO `host_ip` (FR-11321).
 */
function swarmPublicPorts(ports: readonly PublicPort[] | undefined) {
  if (ports === undefined || ports.length === 0) return [];
  return ports.map((entry) => ({
    target: entry.containerPort ?? entry.port,
    published: entry.port,
    protocol: entry.protocol,
    mode: entry.publishMode ?? "host",
  }));
}

/** True when any public port uses `mode: host` (explicit or omitted, which defaults to `"host"` on Swarm). */
function hasHostPublicPort(ports: readonly PublicPort[] | undefined): boolean {
  return (ports ?? []).some((entry) => (entry.publishMode ?? "host") === "host");
}

/**
 * Swarm `deploy` block for one service:
 * - Start-first services get `failure_action: rollback` and `rollback_config` for zero-downtime
 *   rolling updates.
 * - Stop-first services stop the old task before starting the new one; pinned ones run only on
 *   the data node, so their volume stays theirs. With `rollback`, a failed update rolls back with
 *   `stop-first` instead of pausing.
 */
function swarmDeployBlock(
  memory: string,
  placement: Placement,
  dataNodeId: string,
): Record<string, unknown> {
  const { stopFirst, rollback } = placement;
  const order = stopFirst ? "stop-first" : "start-first";
  const rollsBack = !stopFirst || rollback === true;
  return {
    mode: "replicated",
    replicas: placement.replicas,
    update_config: rollsBack
      ? {
          parallelism: 1,
          delay: "10s",
          failure_action: "rollback",
          monitor: "30s",
          order,
        }
      : { parallelism: 1, delay: "10s", failure_action: "pause", order },
    ...(rollsBack ? { rollback_config: { parallelism: 1, order } } : {}),
    restart_policy: { condition: "any", delay: "5s" },
    resources: { limits: { memory } },
    ...(placement.pinned
      ? {
          placement: {
            constraints: [
              `node.id == ${dataNodeId}`,
              ...(placement.manager ? ["node.role == manager"] : []),
            ],
          },
        }
      : {}),
  };
}

/**
 * Strips standalone-only keys (`mem_limit`, `restart`, `depends_on`, `env_file`, `container_name`,
 * `build`, `security_opt`, and a health check's `start_interval`, which `docker stack deploy`
 * refuses in a file of version 3.8) from a rendered Compose service object and attaches a valid
 * Swarm `deploy` block, log rotation and its networks.
 */
function toSwarmService(
  raw: Record<string, unknown>,
  options: {
    fallbackMemoryMb: number;
    placement: Placement;
    dataNodeId: string;
    networks: readonly string[];
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((UNSUPPORTED_SWARM_KEYS as readonly string[]).includes(key)) continue;
    if (key === "deploy") continue;
    out[key] = value;
  }
  if (out.healthcheck !== undefined) {
    const { start_interval: _, ...check } = out.healthcheck as Record<string, unknown>;
    out.healthcheck = check;
  }
  const memory = normalizeSwarmMemory(raw.mem_limit, options.fallbackMemoryMb);
  out.deploy = swarmDeployBlock(memory, options.placement, options.dataNodeId);
  if (out.logging === undefined) {
    out.logging = serviceLogging();
  }
  out.networks = [...options.networks];
  return out;
}

/**
 * Default HTTP healthcheck for Swarm rolling updates (`order: start-first`) on a web app; a PHP
 * runtime's boot warms its caches first, so its `start_period` is
 * {@link PHP_DEPLOY_TIMEOUT_SECONDS}; `deploy.healthTimeoutSeconds` replaces both. `probe` is the command Compose probes the image with
 * ({@link imageProbe}); without one, the user's own image is asked with wget, else curl.
 */
function swarmAppHealthcheck(
  port: number,
  healthPath: string,
  startPeriodSeconds = 30,
  probe?: readonly string[],
): Record<string, unknown> {
  const target = `http://127.0.0.1:${port}${healthPath}`;
  return {
    test: probe ?? [
      "CMD-SHELL",
      `wget -qO- ${shellQuote(target)} >/dev/null 2>&1 || curl -fsS ${shellQuote(target)} >/dev/null 2>&1`,
    ],
    interval: "15s",
    timeout: "5s",
    retries: 3,
    start_period: `${startPeriodSeconds}s`,
  };
}

/**
 * The check of an app without a web process (`app.healthCheck`), as Compose has it: its command,
 * start period included, or for `process` none, not even the image's own. A stack's file has no
 * `start_interval` ({@link toSwarmService}), so a command's first look comes after one interval.
 */
function swarmNoWebHealthcheck(plan: DeployPlan): Record<string, unknown> | undefined {
  if (plan.app.healthCheck === undefined) return undefined;
  const check = appHealthcheck(plan) as Record<string, unknown>;
  return check;
}

/** The health check command Compose gives the image of `plan`'s web app, if any. */
function imageProbe(plan: DeployPlan): string[] | undefined {
  return (appHealthcheck(plan) as { test: string[] } | undefined)?.test;
}

/**
 * Whether OpsCrew chose how the app's image is built, so it knows what the image holds. Its images
 * may have neither wget nor curl (Python, Ruby, Elixir), or no shell at all (compiled runtimes, whose
 * probe is `none`): a check they can't run would fail every healthy task.
 */
function isBuiltImage(plan: DeployPlan): boolean {
  const builder = plan.app.build?.builder;
  return builder !== undefined && builder !== "own-dockerfile";
}

/**
 * Whether a Swarm asks the web app of `plan` for its health path. Without that, all a Swarm knows of
 * a new copy is that its process stays up.
 */
export function swarmChecksHealthPath(plan: DeployPlan): boolean {
  return (
    webProcessOf(plan) !== undefined && (imageProbe(plan) !== undefined || !isBuiltImage(plan))
  );
}

/**
 * Folders in a service's memory. As `volumes` of type tmpfs: `docker stack deploy` ignores a
 * service's `tmpfs:` (docker/cli cli/compose/convert/service.go).
 */
function memoryFolders(...targets: string[]): { type: "tmpfs"; target: string }[] {
  return targets.map((target) => ({ type: "tmpfs", target }));
}

/** Where the Swarm edge container renders its in-memory HTTP Basic Auth include (FR-11312). */
const SWARM_BASIC_AUTH_DIR = "/run/opscrew-auth";

/**
 * Entrypoint for Caddy on Swarm when `security.basicAuth` is enabled: validates
 * `OPSCREW_BASIC_AUTH` from stack env (never Swarm `configs:`), writes the `0600` Caddy auth
 * include into its tmpfs directory exempting `healthPath` and `/.well-known/opscrew-version`,
 * unsets the secret variable, and execs Caddy.
 */
function swarmBasicAuthEntrypoint(
  dir: string,
  auth: { realm: string; healthPath: string },
): string {
  const variable = PORTAINER_STACK_VARIABLES.basicAuth;
  return [
    "set -e",
    "umask 077",
    `chmod 700 "${dir}" 2>/dev/null || true`,
    `IFS=: read -r _ba_user _ba_hash <<EOF\n$${variable}\nEOF`,
    basicAuthShellCheck('echo "OPSCREW_BASIC_AUTH is missing or invalid" >&2; exit 1'),
    `${basicAuthShellRender("caddy", auth, [PORTAINER_VERSION_PATH])} > "${dir}/${BASIC_AUTH_FILE.caddy}"`,
    `unset _ba_user _ba_hash ${variable}`,
    "exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile",
  ].join("\n");
}

function resolveSwarmWeb(
  plan: DeployPlan,
  override: SwarmStackOptions["web"],
): PortainerWeb | { mode: "none" } {
  if (override !== undefined) return override;
  if (webProcessOf(plan) === undefined) return { mode: "none" };
  if (plan.target.provider === "portainer") return plan.target.web;
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    return { mode: "tunnel" };
  }
  return { mode: "caddy" };
}

function swarmCaddyPorts(web: PortainerWeb): string[] | undefined {
  if (web.mode === "tunnel") return undefined;
  if (web.mode === "proxy") return [`${web.port}:80`];
  return ["80:80", "443:443", "443:443/udp"];
}

/**
 * Whether `spec`, a service of a Swarm stack file as parsed, has the capabilities of the stack's
 * Caddy as OpsCrew renders it: Caddy's pinned image with every capability dropped but the one its
 * binary needs ({@link CADDY_CAPABILITIES}).
 */
export function hasSwarmCaddyCapabilities(spec: Record<string, unknown>): boolean {
  return (
    spec.image === IMAGES.caddy.ref &&
    isDeepStrictEqual(spec.cap_drop, ["ALL"]) &&
    isDeepStrictEqual(spec.cap_add, CADDY_CAPABILITIES)
  );
}

/**
 * The reads of Docker's API that `swarm-status` passes, about services of the stack `stack`: the
 * app's (`<stack>_app`), and its tasks Swarm keeps running, with exactly this query string (the
 * stamp sends it as it is here, and anything else gets 403); with `stage`, also each of its services
 * and that one's tasks (`stage-state.ts`).
 */
function statusReads(
  stack: string,
  stage: StageServices | undefined,
): {
  service: string;
  tasks: string;
  tasksQuery: string;
  stage: { path: string; query: string }[];
} {
  const app = `${stack}_app`;
  const filters = JSON.stringify({ service: { [app]: true }, "desired-state": { running: true } });
  return {
    service: `/services/${app}`,
    tasks: "/tasks",
    tasksQuery: `filters=${encodeURIComponent(filters)}`,
    stage: (stage === undefined ? [] : stageServiceNames(stage)).map((name) => ({
      path: `/services/${stack}_${name}`,
      query: stageTasksQuery(`${stack}_${name}`),
    })),
  };
}

/**
 * The Caddyfile of `swarm-status` (ADR 0036's read-only Docker proxy, on the `status` network):
 * `GET` and `HEAD` of {@link statusReads} reach the manager's Docker socket, anything else gets
 * 403. No admin API, no certificates and no saved configuration.
 */
function statusCaddyfile(stack: string, stage: StageServices | undefined): string {
  const reads = statusReads(stack, stage);
  const pass = ["\t\treverse_proxy unix//var/run/docker.sock", "\t}"];
  return [
    `# Generated by OpsCrew: two reads of Docker's API about the service ${stack}_app, for the stamp`,
    ...(reads.stage.length === 0
      ? []
      : ["# and the same two about each service a deploy waits for before its new version,"]),
    "# that serves the app's version. Anything else (another service, any change, a container, an",
    "# unfiltered list of tasks) gets 403.",
    "{",
    "\tadmin off",
    "\tauto_https off",
    "\tpersist_config off",
    "}",
    "",
    `http://:${STATUS_PORT} {`,
    "\t@service {",
    "\t\tmethod GET HEAD",
    `\t\tpath ${[reads.service, ...reads.stage.map(({ path }) => path)].join(" ")}`,
    "\t}",
    "\t@tasks {",
    "\t\tmethod GET HEAD",
    `\t\tpath ${reads.tasks}`,
    `\t\tvars {http.request.uri.query} ${[reads.tasksQuery, ...reads.stage.map(({ query }) => query)].join(" ")}`,
    "\t}",
    "\thandle @service {",
    ...pass,
    "\thandle @tasks {",
    ...pass,
    "\thandle {",
    "\t\trespond 403",
    "\t}",
    "}",
    "",
  ].join("\n");
}

/** Docker's socket, as the volume of the one service that has it. */
const DOCKER_SOCKET = "/var/run/docker.sock:/var/run/docker.sock";

/**
 * The service `swarm-status`: Caddy as root (Docker's socket is root's), the only service of the
 * stack that mounts the socket, with a read-only root, no capability but the one Caddy's binary
 * carries (without it the binary does not start), no published port, and only the `status`
 * network. It runs on the data node, which must be a manager: only a manager answers for services.
 */
function statusService(): Record<string, unknown> {
  return {
    image: IMAGES.caddy.ref,
    configs: [{ source: SWARM_STATUS_SERVICE, target: "/etc/caddy/Caddyfile" }],
    volumes: [DOCKER_SOCKET, ...memoryFolders("/data", "/config")],
    read_only: true,
    cap_drop: ["ALL"],
    cap_add: CADDY_CAPABILITIES,
  };
}

/**
 * Whether `spec`, a service of a Swarm stack file as parsed, is {@link SWARM_STATUS_SERVICE} as
 * OpsCrew renders it: Caddy's pinned image, Docker's socket as its only volume, its Caddyfile as its
 * only config, a read-only root, every capability dropped but Caddy's one, no published port, only
 * the `status` network, and not privileged. Folders in memory reach nothing outside the container,
 * so they don't count: a stack deployed before 0.2.18 has none.
 */
export function isSwarmStatusService(spec: Record<string, unknown>): boolean {
  const rendered = statusService();
  return (
    hasSwarmCaddyCapabilities(spec) &&
    Array.isArray(spec.volumes) &&
    isDeepStrictEqual(
      spec.volumes.filter((volume) => volume?.type !== "tmpfs"),
      [DOCKER_SOCKET],
    ) &&
    isDeepStrictEqual(spec.configs, rendered.configs) &&
    spec.read_only === true &&
    spec.ports === undefined &&
    isDeepStrictEqual(spec.networks, [STATUS_NETWORK]) &&
    spec.privileged !== true
  );
}

/**
 * The stamp's loop (sh, after Compose turned `$$` into `$`). Docker's API answers compact JSON,
 * where `"` inside a value is always escaped, so `"ContainerSpec":{"Image":"…"` is a service's or
 * task's image and nothing else. Every {@link STAMP_INTERVAL} seconds it reads the app's service
 * (its spec, before `PreviousSpec`, and `UpdateStatus`) and running tasks through `swarm-status`,
 * then writes (a temporary file, then `mv`, so Caddy never serves half a line):
 * - the version, once the spec's image is the new one, the update is `completed` (or there is
 *   none, as after a create or a deploy that changed nothing) and every running task runs it (at
 *   least one);
 * - `failed <state> <version>`, once the update is `paused` or `rollback_*` after it saw the new
 *   spec (Swarm restores the previous spec when it rolls back), so the deploy workflow stops at once;
 * - nothing otherwise, nor when a read fails: an update still running, tasks of both images, or a
 *   rollback of an earlier deploy.
 * A failure an earlier stamp wrote goes when it starts, so it never stops another deploy's wait.
 *
 * With `stage`, for a stack Portainer deploys in stages, the file's second line is how far the stage
 * is (`stage-state.ts`); the first is still the version's.
 */
function stampLoop(stack: string, stage: StageServices | undefined): string {
  const reads = statusReads(stack, undefined);
  const api = `http://swarm-status:${STATUS_PORT}`;
  return [
    `api=${api}`,
    'digest="@${OPSCREW_APP_IMAGE##*@}"',
    'case "$(cat /version/version 2>/dev/null)" in failed\\ *) rm -f /version/version ;; esac',
    "seen=",
    "last=",
    ...(stage === undefined
      ? [
          "write() {",
          '  [ "$1" = "$last" ] && return',
          '  printf \'%s\\n\' "$1" > /version/version.tmp && mv /version/version.tmp /version/version && last="$1"',
          "}",
        ]
      : [
          'version="$(head -n 1 /version/version 2>/dev/null)"',
          'last="$version|"',
          'write() { version="$1"; }',
          "save() {",
          '  [ "$version|$line" = "$last" ] && return',
          '  printf \'%s\\n%s\\n\' "$version" "$line" > /version/version.tmp && mv /version/version.tmp /version/version && last="$version|$line"',
          "}",
          ...stageFunctions(stack, stage),
        ]),
    "images() {",
    '  grep -o \'"ContainerSpec":{"Image":"[^"]*"\'',
    "}",
    "while true; do",
    `  if service="$(curl -fsS --max-time 10 "$api${reads.service}")" &&`,
    `    tasks="$(curl -fsS --max-time 10 "$api${reads.tasks}?${reads.tasksQuery}")"; then`,
    '    spec="$(printf \'%s\' "$service" | sed \'s/"PreviousSpec":.*//\' | images)"',
    '    case "$service" in',
    '      *\'"UpdateStatus":\'*) state="$(printf \'%s\' "$service" | grep -o \'"UpdateStatus":{"State":"[a-z_]*"\' | cut -d \'"\' -f 6)" ;;',
    "      *) state=none ;;",
    "    esac",
    '    running="$(printf \'%s\' "$tasks" | images)"',
    "    new=",
    '    case "$spec" in *"$digest\\"") new=yes seen=yes ;; esac',
    // An empty list is one empty line, which is not the new image either: no task, no version.
    '    if [ -n "$new" ] && { [ "$state" = none ] || [ "$state" = completed ]; } &&',
    '      ! printf \'%s\\n\' "$running" | grep -qv "$digest\\"\\$"; then',
    '      write "$OPSCREW_APP_VERSION"',
    '    elif [ -n "$seen" ]; then',
    '      case "$state" in paused | rollback_*) write "failed $state $OPSCREW_APP_VERSION" ;; esac',
    "    fi",
    "  fi",
    ...(stage === undefined ? [] : ["  stage", "  save"]),
    `  sleep ${STAMP_INTERVAL}`,
    "done",
  ].join("\n");
}

/**
 * The service `stamp`: the pinned curl image, with the app's `image` and its `version` in its own
 * environment, writes the version to {@link VERSION_VOLUME}, where Caddy serves it at
 * `/.well-known/opscrew-version`, only once Swarm runs that image ({@link stampLoop}). Swarm has no
 * one-off service a stack waits for, so it keeps running. Only the stamp and the app's containers
 * change from one image to the next, so Caddy keeps running. It runs as root, which owns the new
 * volume, with no capabilities, and reaches only `swarm-status`.
 */
function stampService(
  stack: string,
  image: string,
  version: string,
  stage: StageServices | undefined,
): Record<string, unknown> {
  return {
    image: IMAGES.curl.ref,
    user: "0:0",
    environment: { OPSCREW_APP_VERSION: version, OPSCREW_APP_IMAGE: image },
    entrypoint: ["/bin/sh", "-c", composeLiteral(stampLoop(stack, stage))],
    init: true,
    volumes: [`${VERSION_VOLUME}:/version`],
    read_only: true,
    cap_drop: ["ALL"],
  };
}

/** The settings file `key` of `plan`'s stack as a Swarm config named after its content. */
function swarmConfig(plan: DeployPlan, key: string, content: string): SwarmConfig {
  const sha256 = sha256Hex(content);
  const hash = sha256.slice(0, 12);
  const prefix = `opscrew-${plan.app.name}-${key}`.slice(0, CONFIG_NAME_MAX - hash.length - 1);
  return { name: `${prefix}-${hash}`, path: `configs/${key}`, content, sha256 };
}

/**
 * Renders a Docker Swarm v3.8 stack file for `plan`, with the settings files it names.
 *
 * Works for both a user's own Docker Swarm (`docker stack deploy -c ... --with-registry-auth --prune`)
 * and Portainer Swarm environments (`POST /api/stacks/create/swarm/*`). Every `${VAR}` it uses is
 * {@link swarmStackEnvKeys} of its content; an app variable's name there is {@link swarmAppVariable}.
 * @throws OpsCrewError `PHASE_PRECONDITION` for what a Swarm stack does not do yet
 * ({@link requireSwarmStackSupport}: in Portainer a release command without a site GitHub can reach,
 * a service that needs a kernel setting, extra servers, HTTP Basic Auth, origin TLS, snapshots, what
 * `ignored.ts` lists, an app variable that OpsCrew sets itself in the same container, an image not
 * pinned by digest); `INVALID_INPUT` for a data node that is not a Swarm node id.
 */
export function renderSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  options: SwarmStackOptions,
): RenderedSwarmStack {
  const image = options.image ?? PORTAINER_IMAGE_PLACEHOLDER;
  const { dataNodeId } = options;
  const web = resolveSwarmWeb(plan, options.web);
  const appWeb = webProcessOf(plan);
  const probe = appWeb === undefined ? undefined : imageProbe(plan);

  if (web.mode !== "none" && appWeb === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Cannot render a Swarm web ingress for a plan without a web process.",
      { hint: "Pass web: { mode: 'none' } for non-web plans." },
    );
  }
  if (!NODE_ID.test(dataNodeId)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `"${dataNodeId}" is not a Docker Swarm node id (25 lower-case letters and digits).`,
      { hint: "Use the NodeID that `docker info` reports on the inspected Swarm node." },
    );
  }
  requireSwarmStackSupport(plan, ctx, {
    web,
    ...(options.image === undefined ? {} : { image: options.image }),
    ...(options.preview === undefined ? {} : { preview: options.preview }),
  });

  const singleWeb = plan.app.single === true;
  const appHasLocalVolumes =
    plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined ||
    (plan.storage?.volumes?.length ?? 0) > 0;
  const recreate = plan.deploy.strategy === "recreate" || appHasLocalVolumes;
  // Every container of the app's image and the companions reach the backing services, and keep a
  // way out (`edge`); only the backing services are on `internal` alone.
  const appNetworks = ["edge", "internal"];

  const appEnv: Record<string, string | null> = {
    ...(appWeb === undefined ? {} : { PORT: String(appWeb.port) }),
    ...Object.fromEntries(
      swarmAppEnvKeys(plan).map((name) => [name, `\${${swarmAppVariable(name)}}`]),
    ),
    ...Object.fromEntries(previousValueVariables(plan).map((name) => [name, null])),
    ...imageEnvironment(plan),
    ...pythonRuntimeEnvironment(plan),
    ...rubyRuntimeEnvironment(plan),
    ...compiledRuntimeEnvironment(plan),
    ...jsRuntimeEnvironment(plan),
  };

  const backing = renderServices(plan, {
    kind: "portainer",
    environment: swarmServiceEnvironment(plan),
  });

  const services: Record<string, Record<string, unknown>> = {};
  const noWebCheck = swarmNoWebHealthcheck(plan);

  // 1. App service (zero-downtime start-first rolling updates when stateless)
  const isContainerGameServer =
    plan.gameServer !== undefined && plan.gameServer.runtime !== "linuxgsm";
  const appPublicPorts = swarmPublicPorts(plan.app.publicPorts);
  const appHasHostPort = isContainerGameServer || hasHostPublicPort(plan.app.publicPorts);
  const appBase: Record<string, unknown> = {
    image,
    environment: appEnv,
    ...(appPublicPorts.length > 0 ? { ports: appPublicPorts } : {}),
    ...appVolumes(plan),
    cap_drop: ["ALL"],
    ...appCapAdd(plan),
    logging: serviceLogging(),
    ...(noWebCheck === undefined ? {} : { healthcheck: noWebCheck }),
    ...(appWeb === undefined || !swarmChecksHealthPath(plan)
      ? {}
      : {
          healthcheck: swarmAppHealthcheck(
            appWeb.port,
            appWeb.healthPath,
            plan.deploy.healthTimeoutSeconds ??
              (phpRuntimeOf(plan) === undefined ? undefined : PHP_DEPLOY_TIMEOUT_SECONDS),
            probe,
          ),
        }),
    // The app finishes its open requests on SIGTERM (`deploy.drainSeconds`); Swarm's own 10 s would
    // cut them. No private /tmp (`phpTmpfs`, `pythonTmpfs`, `rubyTmpfs`, `elixirTmpfs`)
    // or `read_only` here: `docker stack deploy` ignores a service's `tmpfs:` and gives a tmpfs
    // volume only a size, never the mode, uid and gid the runtime's /tmp needs (docker/cli
    // cli/compose/convert/service.go and volume.go); Spring Boot embedded Tomcat (`java.io.tmpdir`)
    // and Python/Ruby/Elixir runtimes require a writable `/tmp`.
    stop_grace_period: `${appStopGraceSeconds(plan)}s`,
  };
  const addonLabels = swarmAddonAppLabels(plan);
  const swarmAutoscale = plan.scaling?.swarmAutoscale;
  const ownSwarmAutoscale = isOwnSwarmPlan(plan) && swarmAutoscale !== undefined;
  const appReplicas: number | string = appHasHostPort
    ? 1
    : ownSwarmAutoscale && swarmAutoscale.web !== undefined
      ? `\${${SWARM_APP_REPLICAS_VAR}}`
      : swarmAutoscale?.web !== undefined
        ? swarmAutoscale.web.minCopies
        : (plan.app.replicas ?? 1);
  services.app = toSwarmService(appBase, {
    fallbackMemoryMb: plan.app.memoryMb,
    placement: {
      // The plan's schema refuses more than one for an app that keeps data, uses mode: host ports,
      // or stops first.
      replicas: appReplicas,
      stopFirst: recreate || appHasHostPort,
      pinned: appHasLocalVolumes || singleWeb || appHasHostPort,
      // Stop-first services release their host port / lock before the replacement starts.
      ...(singleWeb || plan.app.healthCheck !== undefined || appHasHostPort
        ? { rollback: true }
        : {}),
    },
    dataNodeId,
    networks: appNetworks,
  });
  if (Object.keys(addonLabels).length > 0) {
    const deploy = services.app.deploy as Record<string, unknown>;
    deploy.labels = {
      ...((deploy.labels as Record<string, string> | undefined) ?? {}),
      ...addonLabels,
    };
  }

  // 2. Workers (each with its count) & cron (it and a `single` worker: one task, never two at once)
  const processes = renderProcesses(plan, {
    image,
    environment: (kind) => ({
      environment: {
        ...appEnv,
        ...(kind === "worker" ? workerVariables(plan, swarmStackRef) : {}),
      },
    }),
    dependsOn: {},
    crontab: { configs: [STACK_CRONTAB] },
    allowTmpfs: false,
  });
  const counts = new Map(plan.processes.workers.map((worker) => [worker.name, worker.count]));
  const singles = plan.processes.workers
    .filter(({ single }) => single)
    .map((worker) => worker.name);
  const scaledWorkers = new Map(
    (swarmAutoscale?.workers ?? []).map((entry) => [entry.worker, entry]),
  );
  for (const [name, raw] of Object.entries(processes)) {
    const isCron = name === "cron";
    const scaledWorker = scaledWorkers.get(name);
    const workerReplicas: number | string = isCron
      ? 1
      : scaledWorker !== undefined
        ? ownSwarmAutoscale
          ? `\${${swarmWorkerReplicasVar(name)}}`
          : scaledWorker.minCopies
        : (counts.get(name) ?? 1);
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: plan.app.memoryMb,
      placement: {
        replicas: workerReplicas,
        stopFirst: isCron || appHasLocalVolumes || singles.includes(name),
        pinned: appHasLocalVolumes,
        // Never two at once either way, and none stays on a version the app went back from.
        rollback: true,
      },
      dataNodeId,
      networks: appNetworks,
    });
  }

  // 3. Companion containers
  const companions = renderCompanions(plan, {
    kind: "portainer",
    backingDependsOn: {},
    ready: {},
    stackVariable: swarmAppVariable,
  });
  const stoppedFolders = storageVolumesCopied(plan, "stopped").map((volume) => volume.name);
  for (const [name, raw] of Object.entries(companions.services)) {
    const { shm_size: _shm, tmpfs: _tmpfs, ports: _ports, ...rec } = raw as Record<string, unknown>;
    const hasVolumes = Array.isArray(rec.volumes) && rec.volumes.length > 0;
    const companion = companionsOf(plan).find((each) => each.name === name);
    const companionPublicPorts = swarmPublicPorts(companion?.publicPorts);
    const companionHasHostPort = hasHostPublicPort(companion?.publicPorts);
    if (companionPublicPorts.length > 0) {
      rec.ports = companionPublicPorts;
    }
    const extraMounts: unknown[] = [
      // `docker stack deploy` ignores `shm_size`: a tmpfs of that size on /dev/shm takes its place.
      ...(companion?.shmSizeMb === undefined
        ? []
        : [
            {
              type: "tmpfs",
              target: "/dev/shm",
              tmpfs: { size: companion.shmSizeMb * 1024 * 1024 },
            },
          ]),
      // `docker stack deploy` ignores top-level `tmpfs:`: emit long-syntax tmpfs mounts (FR-11315).
      ...memoryFolders(...(companion?.tmpfs ?? [])),
    ];
    if (extraMounts.length > 0) {
      rec.volumes = [...(hasVolumes ? (rec.volumes as unknown[]) : []), ...extraMounts];
    }
    // Swarm's own 10 seconds would kill a database before a snapshot copies its files.
    if (
      companion?.volumes?.some((mount) => !mount.readOnly && stoppedFolders.includes(mount.volume))
    ) {
      rec.stop_grace_period = `${SWARM_FOLDER_STOP_SECONDS}s`;
    }
    services[name] = toSwarmService(rec, {
      fallbackMemoryMb: 256,
      placement: {
        replicas: 1,
        stopFirst: hasVolumes || companionHasHostPort,
        pinned: hasVolumes || companionHasHostPort,
        ...(companionHasHostPort ? { rollback: true } : {}),
      },
      dataNodeId,
      networks: appNetworks,
    });
  }

  const folders = swarmCompanionFoldersService(plan);
  if (folders !== undefined) {
    services[COMPANION_FOLDERS_SERVICE] = toSwarmService(folders as Record<string, unknown>, {
      fallbackMemoryMb: STAMP_MEMORY_MB,
      placement: { replicas: 1, stopFirst: true, pinned: true },
      dataNodeId,
      networks: ["internal"],
    });
  }

  // 4. Backing services (pinned to the data node with stop-first so volumes stay attached)
  const planServiceMap = new Map(enabledServices(plan).map((s) => [s.name, s]));
  for (const [name, raw] of Object.entries(backing.services)) {
    const planSvc = planServiceMap.get(name);
    const spec = planSvc === undefined ? undefined : serviceSpec(planSvc.kind);
    services[name] = toSwarmService(raw as Record<string, unknown>, {
      fallbackMemoryMb: planSvc?.memoryMb ?? spec?.memory.defaultMb ?? 256,
      placement: { replicas: 1, stopFirst: true, pinned: true },
      dataNodeId,
      networks: ["internal"],
    });
  }
  // Each service's one-time setup, again with every new image: its checks make that safe.
  const version =
    options.image === undefined
      ? PORTAINER_VERSION_PLACEHOLDER
      : portainerImageVersion(options.image);
  const run = options.run ?? (options.image === undefined ? PORTAINER_RUN_PLACEHOLDER : version);
  for (const { service, steps } of swarmSetups(plan)) {
    services[swarmInitService(service.name)] = swarmInit(
      service,
      steps,
      backing.services[service.name] as Parameters<typeof swarmInit>[2],
      { dataNodeId, run },
    );
  }
  const { releaseCommand } = plan.app;
  if (releaseCommand !== undefined) {
    services[SWARM_RELEASE_SERVICE] = swarmReleaseIdle(run, dataNodeId);
  }

  // 5. Settings files: the services', the crontab and Caddy's, by their keys in the stack.
  const files = new Map<string, string>();
  for (const service of enabledServices(plan)) {
    const ctxOf = renderContext(plan, service);
    for (const file of serviceSpec(service.kind).configFiles?.(ctxOf) ?? []) {
      files.set(`${service.name}-${file.name}`, file.content);
    }
  }
  if (hasCronJobs(plan)) files.set(STACK_CRONTAB.source, crontab(plan));

  // 6. Optional ingress (Caddy, Nginx, or OpenLiteSpeed, plus optional certbot and/or cloudflared)
  const extraVolumes: string[] = [];
  if (web.mode !== "none" && appWeb !== undefined) {
    const edgeKind = swarmEdgeProxy(plan);
    if (edgeKind === "nginx" || edgeKind === "openlitespeed") {
      const renderedEdge =
        edgeKind === "nginx"
          ? renderSwarmNginxEdge(plan, ctx, {
              web,
              appPort: appWeb.port,
              versionVolume: VERSION_VOLUME,
            })
          : renderSwarmOpenLiteSpeedEdge(plan, ctx, {
              web,
              appPort: appWeb.port,
              versionVolume: VERSION_VOLUME,
            });
      for (const [key, content] of renderedEdge.configs) {
        files.set(key, content);
      }
      extraVolumes.push(...renderedEdge.volumes);
      services[renderedEdge.serviceName] = toSwarmService(renderedEdge.service, {
        fallbackMemoryMb: renderedEdge.memoryMb,
        placement: { replicas: 1, stopFirst: renderedEdge.stopFirst, pinned: true },
        dataNodeId,
        networks: ["edge"],
      });
      const { relay } = renderedEdge;
      if (relay !== undefined) {
        services[relay.name] = toSwarmService(relay.service, {
          fallbackMemoryMb: relay.memoryMb,
          placement: { replicas: 1, stopFirst: false, pinned: true },
          dataNodeId,
          networks: ["edge"],
        });
      }
      if (renderedEdge.certbot !== undefined) {
        services.certbot = toSwarmService(renderedEdge.certbot.service, {
          fallbackMemoryMb: renderedEdge.certbot.memoryMb,
          placement: { replicas: 1, stopFirst: true, pinned: true },
          dataNodeId,
          networks: ["edge"],
        });
      }
    } else {
      const basicAuthSite = basicAuthSiteFor(plan, "caddy");
      const swarmBasicAuth =
        basicAuthSite === undefined
          ? undefined
          : { ...basicAuthSite, file: `${SWARM_BASIC_AUTH_DIR}/${BASIC_AUTH_FILE.caddy}` };
      files.set(
        "caddyfile",
        caddyfile({
          mode: web.mode === "caddy" ? "direct" : web.mode,
          hosts: siteHosts(plan),
          upstream: `app:${appWeb.port}`,
          ...(ctx.acmeEmail === undefined ? {} : { acmeEmail: ctx.acmeEmail }),
          versionDir: CADDY_VERSION_DIR,
          ...(swarmBasicAuth === undefined ? {} : { basicAuth: swarmBasicAuth }),
        }).join("\n"),
      );

      const ports = swarmCaddyPorts(web);
      const basicAuthVariable = PORTAINER_STACK_VARIABLES.basicAuth;
      const caddyRaw: Record<string, unknown> = {
        image: IMAGES.caddy.ref,
        ...(ports === undefined ? {} : { ports }),
        ...(swarmBasicAuth === undefined
          ? {}
          : {
              environment: { [basicAuthVariable]: `\${${basicAuthVariable}}` },
              entrypoint: [
                "/bin/sh",
                "-c",
                composeLiteral(
                  swarmBasicAuthEntrypoint(SWARM_BASIC_AUTH_DIR, {
                    realm: swarmBasicAuth.realm,
                    healthPath: swarmBasicAuth.healthPath,
                  }),
                ),
              ],
            }),
        configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
        volumes: [
          ...(web.mode === "caddy" ? ["caddy_data:/data", "caddy_config:/config"] : []),
          `${VERSION_VOLUME}:${CADDY_VERSION_DIR}:ro`,
          ...(web.mode === "caddy" ? [] : memoryFolders("/data", "/config")),
          ...(swarmBasicAuth === undefined ? [] : memoryFolders(SWARM_BASIC_AUTH_DIR)),
        ],
        ...(web.mode === "caddy" ? {} : { read_only: true }),
        cap_drop: ["ALL"],
        cap_add: CADDY_CAPABILITIES,
        logging: serviceLogging(),
      };
      if (web.mode === "caddy") extraVolumes.push("caddy_data", "caddy_config");
      extraVolumes.push(VERSION_VOLUME);

      // On the data node in every mode, where the stamp's volume is; only certificates of its own
      // make it stop its old task first.
      services.caddy = toSwarmService(caddyRaw, {
        fallbackMemoryMb: caddyMemoryMb(plan),
        placement: { replicas: 1, stopFirst: web.mode === "caddy", pinned: true },
        dataNodeId,
        networks: ["edge"],
      });
    }
    // The stamp writes the version once Swarm runs the new image, reading the app's service
    // through `swarm-status`; the two share the `status` network, and nothing else is on it.
    const stack = portainerStackName(plan);
    const setups = swarmSetups(plan).map(({ service }) => swarmInitService(service.name));
    const stage: StageServices | undefined =
      isOwnSwarmPlan(plan) || (setups.length === 0 && releaseCommand === undefined)
        ? undefined
        : {
            data: [...Object.keys(backing.services), ...swarmReleaseCompanions(plan)],
            setups,
            release: releaseCommand !== undefined,
          };
    services.stamp = toSwarmService(stampService(stack, image, version, stage), {
      fallbackMemoryMb: STAMP_MEMORY_MB,
      placement: { replicas: 1, stopFirst: true, pinned: true },
      dataNodeId,
      networks: [STATUS_NETWORK],
    });
    files.set(SWARM_STATUS_SERVICE, statusCaddyfile(stack, stage));
    services[SWARM_STATUS_SERVICE] = toSwarmService(statusService(), {
      fallbackMemoryMb: STATUS_MEMORY_MB,
      placement: { replicas: 1, stopFirst: true, pinned: true, manager: true },
      dataNodeId,
      networks: [STATUS_NETWORK],
    });

    if (web.mode === "tunnel") {
      const cfRaw = cloudflaredService(
        { environment: { TUNNEL_TOKEN: `\${${PORTAINER_STACK_VARIABLES.tunnelToken}}` } },
        false,
      ) as Record<string, unknown>;
      services.cloudflared = toSwarmService(cfRaw, {
        fallbackMemoryMb: CONNECTOR_MEMORY_MB,
        placement: { replicas: 1, stopFirst: false, pinned: false },
        dataNodeId,
        networks: ["edge"],
      });
    }
  }

  // 7. Top-level overlay networks: `edge` has a way out, `internal` and `status` none.
  const overlay = () => ({
    driver: "overlay",
    ...(swarmOverlayEncrypted(plan) ? { driver_opts: { encrypted: "true" } } : {}),
  });
  const networks: Record<string, Record<string, unknown>> = {
    edge: overlay(),
    internal: {
      ...overlay(),
      internal: true,
      ...((plan.scaling?.swarmAutoscale?.workers?.length ?? 0) > 0 ? { attachable: true } : {}),
    },
    ...(services.stamp === undefined ? {} : { [STATUS_NETWORK]: { ...overlay(), internal: true } }),
  };

  // 8. Top-level named volumes
  if (
    (snapshotsOn(plan) || plan.snapshots !== undefined) &&
    (snapshotParts(plan).length > 0 || snapshotOffsiteOf(plan) !== undefined)
  ) {
    extraVolumes.push(SNAPSHOTS_VOLUME);
  }
  const seenVolumes = new Set<string>();
  const volumes: Record<string, Record<string, never>> = {};
  for (const vol of [...backing.volumes, ...companions.volumes, ...extraVolumes]) {
    if (seenVolumes.has(vol)) continue;
    seenVolumes.add(vol);
    volumes[vol] = {};
  }

  // 9. Top-level configs, each named after its content: Swarm never changes a config's data.
  const configs = [...files].map(([key, content]) => ({
    key,
    config: swarmConfig(plan, key, content),
  }));
  const configsDoc = Object.fromEntries(
    configs.map(({ key, config }) => [
      key,
      options.configs === "file"
        ? { name: config.name, file: `./${config.path}` }
        : { name: config.name, external: true },
    ]),
  );

  const doc: Record<string, unknown> = {
    version: "3.8",
    services,
    networks,
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    ...(configs.length > 0 ? { configs: configsDoc } : {}),
  };

  const header = (prune: string) =>
    [
      `# Generated by OpsCrew from ${planFilePath(plan)} for Docker Swarm (feature 075).`,
      `# Deploy with: docker stack deploy -c <this-file> --with-registry-auth${prune} <stack>`,
      "# Secrets stay out of this file; supply values through Portainer stack Env or the manager's environment.",
    ].join("\n");
  const text = (body: Record<string, unknown>) =>
    stringify(body, { lineWidth: 0, aliasDuplicateObjects: false });
  const appContainer = {
    image,
    environment: appEnv,
    ...appVolumes(plan),
    cap_drop: ["ALL"],
    ...appCapAdd(plan),
  };
  const once = {
    run,
    memoryMb: plan.app.memoryMb,
    dataNodeId: appHasLocalVolumes ? dataNodeId : undefined,
  };
  const release =
    releaseCommand === undefined
      ? undefined
      : swarmRelease(appContainer, {
          ...once,
          // On the user's own Swarm, `opscrew provision` waits beside it and stops it.
          start: oneOffStart(
            plan,
            isOwnSwarmPlan(plan)
              ? releaseCommand
              : limitedRelease(releaseCommand, releaseLimitMinutes(plan)),
          ),
          owner: releaseVariables(plan, swarmStackRef),
        });
  const content = [
    `${header(" --prune")}\n${text(doc)}`,
    release === undefined || isOwnSwarmPlan(plan)
      ? ""
      : releaseComment(text({ [SWARM_RELEASE_SERVICE]: release })),
  ].join("");

  /** A stack file with only `some` of the services, and what they name. */
  const partial = (some: Record<string, Record<string, unknown>>): string => {
    const named = (key: string) =>
      new Set(
        Object.values(some).flatMap((service) =>
          ((service[key] as (string | { source?: string })[] | undefined) ?? []).map((entry) =>
            typeof entry === "string" ? (entry.split(":")[0] ?? "") : (entry.source ?? ""),
          ),
        ),
      );
    const only = (all: object, names: ReadonlySet<string>) =>
      Object.fromEntries(Object.entries(all).filter(([name]) => names.has(name)));
    const parts = {
      volumes: only(volumes, named("volumes")),
      configs: only(configsDoc, named("configs")),
    };
    return `${header("")}\n${text({
      version: "3.8",
      services: some,
      networks: only(networks, named("networks")),
      ...(Object.keys(parts.volumes).length > 0 ? { volumes: parts.volumes } : {}),
      ...(Object.keys(parts.configs).length > 0 ? { configs: parts.configs } : {}),
    })}`;
  };
  const setups = swarmSetups(plan).map(({ service }) => swarmInitService(service.name));
  const needed = swarmReleaseCompanions(plan).filter(
    (name) => options.keptCompanions?.includes(name) !== true,
  );
  const first = new Set([
    ...Object.keys(backing.services),
    ...setups,
    SWARM_RELEASE_SERVICE,
    ...(needed.length === 0 ? [] : [COMPANION_FOLDERS_SERVICE]),
  ]);
  /** The companions that this stage starts, for the first time or with the last try's fix. */
  const started = Object.fromEntries(
    needed.map((name) => {
      const service = services[name] ?? {};
      const deploy = { ...(service.deploy as object), labels: { [SWARM_NEW_COMPANION]: "true" } };
      return [name, { ...service, deploy }];
    }),
  );
  const before = () =>
    partial({
      ...Object.fromEntries(Object.entries(services).filter(([name]) => first.has(name))),
      ...started,
    });
  const releaseStage =
    release === undefined ? {} : { release: partial({ [SWARM_RELEASE_SERVICE]: release }) };
  const inStages = setups.length > 0 || releaseCommand !== undefined;
  const stages: SwarmStages | undefined =
    isOwnSwarmPlan(plan) && inStages ? { before: before(), ...releaseStage } : undefined;
  const { preview } = options;
  const previewStages: SwarmPreviewStages | undefined =
    preview === undefined
      ? undefined
      : {
          ...(inStages || Object.keys(backing.services).length > 0 ? { before: before() } : {}),
          ...releaseStage,
          ...(preview.seed === undefined
            ? {}
            : {
                seed: partial({
                  [SWARM_SEED_SERVICE]: swarmSeed(appContainer, {
                    ...once,
                    start: oneOffStart(plan, preview.seed),
                  }),
                }),
              }),
        };
  return {
    stack: {
      path: options.outputPath ?? `${runtimeDir(plan)}/${SWARM_STACK_FILE}`,
      content,
      kind: "runtime",
    },
    configs: configs.map(({ config }) => config),
    ...(stages === undefined ? {} : { stages }),
    ...(previewStages === undefined ? {} : { previewStages }),
  };
}

/**
 * Every variable a rendered Swarm stack interpolates (`${VAR}`, `${VAR:-…}`, `$VAR`; `$$` is an
 * escape), sorted: exactly what its environment must hold when it deploys, so none is left to
 * become an empty string.
 */
export function swarmStackEnvKeys(content: string): string[] {
  const found = new Set<string>();
  const text = content.replaceAll("$$", "");
  for (const match of text.matchAll(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
  )) {
    const name = match[1] ?? match[2];
    if (name !== undefined) found.add(name);
  }
  return [...found].sort();
}
