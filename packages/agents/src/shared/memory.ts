import {
  CADDY_MEMORY_MB,
  caddyMemoryMb,
  cronMemoryMb,
  edgeMemoryMb,
  edgeProxy,
  POOLER_MEMORY_MB,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  companionsOf,
  type DeployPlan,
  gameServerAgentOf,
  linuxGsmOf,
  monitoringOf,
  monitoringServerName,
  type PlanService,
  poolerName,
  postgresPooler,
} from "@opscrew/plan-schema";

/** Memory left to the operating system, Docker and the shell on every server. */
export const SYSTEM_RESERVE_MB = 384;

/** Below this share of the server's memory (after the system's) left free, design warns. */
const MIN_HEADROOM = 0.15;

/** A container's (or a group's) memory limit in MB, with its name in messages. */
export interface MemoryLimit {
  name: string;
  memoryMb: number;
}

/**
 * What a native game's agent counts in MB. It runs under systemd without a limit of its own, so this
 * is not the limit of the agent's container beside a game in Docker.
 */
export const NATIVE_GAME_AGENT_MEMORY_MB = 64;

/**
 * What the memory limits of an app's containers are read from: a plan or design's components (with
 * the plan's add-ons and its game when it has them).
 */
export type AppMemoryInput = {
  app: Pick<DeployPlan["app"], "memoryMb">;
} & Pick<DeployPlan, "processes" | "services"> &
  Partial<
    Pick<
      DeployPlan,
      "observability" | "servers" | "companions" | "headscale" | "scaling" | "gameServer"
    >
  >;

/**
 * The self-hosted monitoring's containers on the server `server` (`app` or an extra server) of a
 * plan with monitoring on: Grafana Alloy with its Docker proxy on every server of the environment
 * (at `monitoring.memoryMb`, also when Grafana Cloud is on: it is the same Alloy), and Prometheus,
 * Loki, Grafana and the front on the server the stack runs on (never for a shared one, which is
 * another plan's). None without monitoring.
 */
export function monitoringLimits(
  plan: Pick<AppMemoryInput, "observability" | "servers">,
  server: string,
): MemoryLimit[] {
  const monitoring = monitoringOf(plan);
  if (monitoring === undefined) return [];
  const { memoryMb } = monitoring;
  const stack =
    monitoring.where.kind !== "shared" && monitoringServerName(plan) === server
      ? [
          { name: "Prometheus", memoryMb: memoryMb.prometheus },
          { name: "Loki", memoryMb: memoryMb.loki },
          { name: "Grafana", memoryMb: memoryMb.grafana },
          { name: "the monitoring front", memoryMb: memoryMb.front },
        ]
      : [];
  return [{ name: "Grafana Alloy", memoryMb: memoryMb.alloy + memoryMb.proxy }, ...stack];
}

/**
 * The memory limits of the enabled ones of `services`, each PostgreSQL's pooler (`<db>-pooler`,
 * 050) after its database, on the database's server.
 */
export function serviceMemoryLimits(services: readonly PlanService[]): MemoryLimit[] {
  return services
    .filter((service) => service.enabled)
    .flatMap((service) => [
      { name: service.name, memoryMb: service.memoryMb },
      ...(postgresPooler(service)
        ? [{ name: poolerName(service), memoryMb: POOLER_MEMORY_MB }]
        : []),
    ]);
}

/**
 * The app's own memory limit: `app.memoryMb`, or for a native game that sets `linuxgsm.memoryMb`
 * (its systemd `MemoryMax`, feature 094) that figure, with its agent's 64 MB when it has one.
 */
function ownMemoryLimits(plan: AppMemoryInput): MemoryLimit[] {
  const gameMb = linuxGsmOf(plan)?.memoryMb;
  if (gameMb === undefined) return [{ name: "the app", memoryMb: plan.app.memoryMb }];
  return [
    { name: "the game", memoryMb: gameMb },
    ...(gameServerAgentOf(plan) === undefined
      ? []
      : [{ name: "the game's agent", memoryMb: NATIVE_GAME_AGENT_MEMORY_MB }]),
  ];
}

/**
 * Each running container's memory limit in MB with its name, the app first (a native game by its
 * own limit, {@link ownMemoryLimits}): each enabled worker times its copies, the cron container
 * when a cron job is enabled (its limit from
 * `cronMemoryMb`), each enabled service with its pooler ({@link serviceMemoryLimits}), then each enabled add-on with all its containers (Beszel:
 * its hub in hub mode, its agent and its Docker proxy; Grafana Alloy: Alloy and its Docker proxy,
 * once, at monitoring's limits when monitoring is on), and with monitoring on the app's server the
 * stack ({@link monitoringLimits}). Workers that scale on their queue (100) count one container
 * more, the largest of them: their backlog commands run in it one at a time, each at its worker's
 * own limit.
 */
export function appMemoryLimits(plan: AppMemoryInput): MemoryLimit[] {
  const cron = cronMemoryMb(plan);
  const beszel = plan.observability?.beszel;
  const grafana = plan.observability?.grafanaCloud;
  const headscale = plan.headscale?.enabled === true ? plan.headscale : undefined;
  const monitoring = monitoringLimits(plan, APP_SERVER);
  const scaled = new Set((plan.scaling?.workerAutoscale?.workers ?? []).map((w) => w.worker));
  const readings = plan.processes.workers
    .filter((worker) => worker.enabled && scaled.has(worker.name))
    .map((worker) => worker.memoryMb);
  return [
    ...ownMemoryLimits(plan),
    ...plan.processes.workers
      .filter((worker) => worker.enabled)
      .map((worker) => ({ name: worker.name, memoryMb: worker.memoryMb * worker.count })),
    ...(readings.length === 0
      ? []
      : [{ name: "the backlog reading", memoryMb: Math.max(...readings) }]),
    ...(cron === undefined ? [] : [{ name: "cron", memoryMb: cron }]),
    ...serviceMemoryLimits(plan.services),
    ...companionsOf(plan).map((companion) => ({
      name: companion.name,
      memoryMb: companion.memoryMb,
    })),
    ...(headscale === undefined ? [] : [{ name: "Headscale", memoryMb: headscale.memoryMb }]),
    ...(beszel?.enabled
      ? [
          {
            name: "Beszel",
            memoryMb:
              (beszel.mode === "hub" ? beszel.memoryMb.hub : 0) +
              beszel.memoryMb.agent +
              beszel.memoryMb.proxy,
          },
        ]
      : []),
    ...(grafana?.enabled && monitoring.length === 0
      ? [{ name: "Grafana Alloy", memoryMb: grafana.memoryMb.alloy + grafana.memoryMb.proxy }]
      : []),
    ...monitoring,
  ];
}

/** The sum of the memory limits of the app's containers in MB ({@link appMemoryLimits}). */
export function appMemoryMb(plan: AppMemoryInput): number {
  return appMemoryLimits(plan).reduce((sum, limit) => sum + limit.memoryMb, 0);
}

/**
 * OpsCrew's edge memory the checks count for `plan` on its server (`edgeMemoryMb`): Caddy at the
 * plan's limit, and at least Caddy's default ({@link CADDY_MEMORY_MB}) while other apps share the
 * server (`shared`), whose Caddy takes the largest limit among them. An app without a web process
 * runs no edge and no kamal-proxy (FR-6813), so it counts 0 alone on its server, as design counts
 * it, and beside other apps none of which serves the web (`othersServeWeb` false, feature 094).
 */
export function serverEdgeMemoryMb(
  plan: DeployPlan,
  shared: boolean,
  othersServeWeb = true,
): number {
  if (plan.app.healthCheck !== undefined && (!shared || !othersServeWeb)) return 0;
  const caddyMb = caddyMemoryMb(plan);
  return edgeMemoryMb(edgeProxy(plan), shared ? Math.max(caddyMb, CADDY_MEMORY_MB) : caddyMb);
}

/**
 * How a server of `serverMb` holds containers with `limitsMb` of limits next to the edge's
 * `edgeMb`: the share of its memory after the system's reserve that is left free (negative when
 * they do not fit), and whether that is below {@link MIN_HEADROOM}.
 */
export function memoryHeadroom(
  serverMb: number,
  limitsMb: number,
  edgeMb: number,
): { free: number; low: boolean; fits: boolean } {
  const usable = serverMb - SYSTEM_RESERVE_MB;
  const free = usable <= 0 ? -1 : (usable - limitsMb - edgeMb) / usable;
  return { free, fits: free >= 0, low: free < MIN_HEADROOM };
}
