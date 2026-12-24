import type { ComputeOffer, VpsProviderId } from "@opscrew/contracts";
import { listText, plural } from "@opscrew/core";
import {
  CONNECTOR_MEMORY_MB,
  DRAGONFLY_MIN_VCPUS,
  EDGE_PROXIES,
  type EdgeProxy,
  edgeMemoryMb,
  KAMAL_PROXY_MEMORY_MB,
  serviceSpec,
} from "@opscrew/iac-templates";
import type {
  MonitoringSettings,
  PlanService,
  ProjectFacts,
  Region,
  Requirements,
  SelfHostedServiceKind,
  ServiceKind,
  UserScale,
} from "@opscrew/plan-schema";
import { DATABASE_KINDS, MAIL_SERVER_NEEDS, serviceOf } from "@opscrew/plan-schema";
import type { BenchmarkReport } from "../benchmark/report";
import { DEFAULT_CLOUD_PROVIDER, providerProfile } from "../providers";
import { AGENT_TOTAL_MEMORY_MB } from "../provision/agent";
import { appMemoryMb, type MemoryLimit, memoryHeadroom, SYSTEM_RESERVE_MB } from "../shared/memory";
import { type Components, designComponents } from "./components";
import { MAIL_SERVER_DISK_GB } from "./mail-server";

/** A server type design can choose: x86, available and not deprecated. */
export function usableOffer(offer: ComputeOffer): boolean {
  return offer.architecture === "x86" && offer.available && !offer.deprecated;
}

/**
 * A provider's locations for a region, in order of preference (the default cloud provider's when
 * none is given); none for a server the user owns.
 */
export function regionLocations(
  region: Region,
  provider: VpsProviderId = DEFAULT_CLOUD_PROVIDER,
): string[] {
  return [...providerProfile(provider).regionLocations[region]];
}

/** What the server must provide and which components run on it. */
export interface Sizing {
  /** Minimum vCPUs. */
  vcpus: number;
  /** Minimum memory in GB. */
  memoryGb: number;
  /** Minimum disk in GB. */
  diskGb: number;
  /** The containers' memory limits added up (web, workers, cron, services), in MB. */
  limitsMb: number;
  /** The server's proxy (`target.edge`). */
  edge: EdgeProxy;
  /** The memory of the server's edge, in MB (`edgeMemoryMb`). */
  edgeMb: number;
  /** What runs next to the app. */
  components: Components;
  /** The self-hosted monitoring, whose containers on the app's server `limitsMb` counts. */
  monitoring?: MonitoringSettings;
  /** Containers that run next to the app on the server. */
  services: PlanService[];
  /** Services the app keeps using outside the server (sorted in schema order). */
  externalServices: ServiceKind[];
  /** A preview server's: how many previews it holds at once, each with `components`' limits. */
  previewCap?: number;
  /** The previews another environment runs on this server (spec.md US9), counted in `limitsMb`. */
  sharedPreviews?: MemoryLimit;
}

/**
 * A preview server's sizing ({@link sizeFor}'s for one preview): `cap` previews, each with the
 * memory limits of the app, its services and its own `kamal-proxy` (the first preview's proxy is
 * already counted in `edgeMb`), next to the edge and the system's reserve.
 */
export function previewSizing(sizing: Sizing, cap: number): Sizing {
  const limitsMb = sizing.limitsMb * cap + KAMAL_PROXY_MEMORY_MB * Math.max(0, cap - 1);
  return {
    ...sizing,
    limitsMb,
    // Never below one preview's floor (`sizeFor`: the services' smallest servers among it).
    memoryGb: Math.max(sizing.memoryGb, (limitsMb + sizing.edgeMb + SYSTEM_RESERVE_MB) / 1024),
    previewCap: cap,
  };
}

/**
 * A server's sizing ({@link sizeFor}'s) with the previews another environment runs on it too
 * (`previews`, spec.md US9): their memory limits beside the app's.
 */
export function withSharedPreviews(sizing: Sizing, previews: MemoryLimit): Sizing {
  const limitsMb = sizing.limitsMb + previews.memoryMb;
  return {
    ...sizing,
    limitsMb,
    memoryGb: Math.max(sizing.memoryGb, (limitsMb + sizing.edgeMb + SYSTEM_RESERVE_MB) / 1024),
    sharedPreviews: previews,
  };
}

/**
 * What runs on the server, in a sentence: `the app`, `the app, a worker, cron jobs, Postgres and
 * Redis`.
 */
export function containersText(sizing: Pick<Sizing, "components">): string {
  if (sizing.components.mailServer) return "mailcow";
  const { processes, services } = sizing.components;
  const workers = processes.workers.filter((worker) => worker.enabled).length;
  const names = new Set(
    services
      .filter((service) => service.enabled)
      .map((service) =>
        service.kind === "postgres"
          ? "Postgres"
          : service.kind === "valkey"
            ? "Redis"
            : serviceSpec(service.kind).title,
      ),
  );
  return listText([
    "the app",
    ...(workers === 0 ? [] : [workers === 1 ? "a worker" : plural(workers, "worker")]),
    ...(processes.cron.some((job) => job.enabled) ? ["its cron jobs"] : []),
    ...names,
  ]);
}

/** The figures of a benchmark a server's size is judged by, and what follows each number. */
const SIZE_FIGURES: Record<string, string> = {
  "cpu-one.rate": "rounds of a fixed calculation a second on one core",
  "cpu-all.rate": "on all cores",
  "disk.random-read": "random reads a second from the disk",
  "disk.synced-write": "writes a second that wait until the disk has them",
};

/**
 * What `report` measured, in a sentence for the option that proposes a server like it (106).
 * Design knows only the server's size, so this never says that it was the same server.
 */
export function benchmarkText(report: BenchmarkReport): string {
  const said = Object.entries(SIZE_FIGURES).flatMap(([id, words]) => {
    const figure = report.figures.find((one) => one.id === id);
    return figure === undefined
      ? []
      : [`${Math.round(figure.value).toLocaleString("en-US")} ${words}`];
  });
  return `A server of the same size, measured on ${report.startedAt.slice(0, 10)} (run ${report.runId}), ${
    said.length === 0 ? "had no figure for its CPU or disk" : `managed ${listText(said)}`
  }.`;
}

/** How the server runs {@link containersText}: `running the app with Docker Compose behind Caddy`. */
export function runningText(sizing: Pick<Sizing, "components" | "edge">): string {
  return sizing.components.mailServer
    ? "running mailcow, a mail server with a web server of its own"
    : `running ${containersText(sizing)} with Docker Compose behind ${EDGE_PROXIES[sizing.edge].label}`;
}

/**
 * The plan's entries for Postgres (`db`) and, for an app on Redis, Valkey as a cache (`cache`), at
 * the catalog's versions and memory limits.
 */
export function selfHostedServices(run: { postgres: boolean; redis: boolean }): PlanService[] {
  return [
    ...(run.postgres
      ? [
          {
            name: "db",
            kind: "postgres",
            version: "17",
            memoryMb: 512,
            enabled: true,
            options: {},
            reason: "The app uses PostgreSQL.",
            licence: "PostgreSQL",
          } as const,
        ]
      : []),
    ...(run.redis
      ? [
          {
            name: "cache",
            kind: "valkey",
            version: "8",
            memoryMb: 128,
            enabled: true,
            options: { mode: "cache" },
            reason: "The app uses Redis; Valkey is its open-source fork.",
            licence: "BSD-3-Clause",
          } as const,
        ]
      : []),
  ];
}

/**
 * Base (vCPU, GB RAM) for the app by expected monthly users. Under 1,000 users the memory floor in
 * {@link sizeFor} decides (about 1.1 GB for the app alone, so a 2 GB size).
 */
const APP_SIZE: Record<UserScale, readonly [number, number]> = {
  "<1k": [1, 1],
  "1k-10k": [2, 4],
  "10k-100k": [4, 8],
  ">100k": [8, 16],
};

/** Extra (vCPU, GB RAM) for a self-hosted Postgres container. */
const POSTGRES_SIZE: Record<UserScale, readonly [number, number]> = {
  "<1k": [0, 1],
  "1k-10k": [2, 4],
  "10k-100k": [2, 8],
  ">100k": [2, 8],
};

/** The server's disk by expected monthly users: the system, three releases' images and logs. */
const MIN_DISK_GB: Record<UserScale, number> = {
  "<1k": 20,
  "1k-10k": 40,
  "10k-100k": 40,
  ">100k": 40,
};

/**
 * Extra disk for the data of the services that keep it ({@link DATA_DISK_KINDS}) and its
 * snapshots, once for all of them.
 */
const DATA_DISK_GB: Record<UserScale, number> = {
  "<1k": 10,
  "1k-10k": 20,
  "10k-100k": 20,
  ">100k": 20,
};
const REDIS_MEMORY_GB = 0.5;

/**
 * The services whose data gets {@link DATA_DISK_GB}: the databases a snapshot dumps, ClickHouse and
 * Neo4j (which count as databases, ADR 0028), Garage's object storage, the search engines' indexes
 * and the message brokers' logs.
 */
const DATA_DISK_KINDS: readonly SelfHostedServiceKind[] = [
  ...DATABASE_KINDS,
  "clickhouse",
  "neo4j",
  "garage",
  "opensearch",
  "elasticsearch",
  "meilisearch",
  "typesense",
  "kafka",
  "redpanda",
];

/**
 * Free disk a server the user already owns needs for the app, without the operating system (which
 * is already installed there, unlike `MIN_DISK_GB` on a new cloud server): the app's images, its
 * updates and logs, plus the data of the services that keep it ({@link DATA_DISK_KINDS}).
 */
const OWN_SERVER_APP_FREE_DISK_GB = 10;
const OWN_SERVER_DATA_FREE_DISK_GB = 20;

/** True when an enabled service of `services` keeps data ({@link DATA_DISK_KINDS}). */
function keepsData(services: readonly PlanService[]): boolean {
  return services.some((service) => service.enabled && DATA_DISK_KINDS.includes(service.kind));
}

/**
 * Inspected memory may sit a little below the nominal size (the kernel and firmware reserve some:
 * a "1 GB" server reports about 0.95 GB), so an own server is only called too small below this
 * share of the need.
 */
export const OWN_SERVER_MEMORY_TOLERANCE = 0.9;

/** Another OpsCrew app set up on a server the user owns, from its record and inspection. */
export interface ServerApp {
  name: string;
  /** The sum of its containers' memory limits (its record). */
  memoryMb: number;
  /** It runs a Cloudflare Tunnel connector of its own. */
  tunnel: boolean;
  /**
   * It runs a per-app `kamal-proxy` of its own (default true when the server runs an edge; false
   * for synthetic entries such as shared previews whose `memoryMb` already counts each proxy).
   */
  proxy?: boolean;
}

/** An app's memory on the server: its limits, its per-app proxy (with an edge) and its tunnel connector's. */
function serverAppMb(app: ServerApp, withProxy: boolean): number {
  return (
    app.memoryMb +
    (withProxy && app.proxy !== false ? KAMAL_PROXY_MEMORY_MB : 0) +
    (app.tunnel ? CONNECTOR_MEMORY_MB : 0)
  );
}

/**
 * Whether a server the user owns, with `serverMb` of inspected memory, holds this app's containers
 * (`appMb` of memory limits) next to the other OpsCrew apps' recorded limits (and their tunnel
 * connectors: the edge's figure includes one), OpsCrew's edge (`edgeMb`) and the system's reserve
 * (FR-1325, the same figures as on cloud servers): `refused` when they do not fit, a `warning` when less
 * than 15% stays free, each saying how much the other apps take; `undefined` when it fits, or
 * when inspection could not read the memory (the own-server option then records a placeholder
 * under 100 MB, and design warns about the server's size already). For an extra server `name`
 * (feature 018), `appMb` is this app's services there, and an `edgeMb` of 0 runs no edge. With
 * `wording.again` (a command that changes the server, such as `opscrew provision`), the refusal
 * ends "Nothing was changed." and says to run design and that command again. With `wording.server`
 * and `wording.hint` (a move onto another app's server), the refusal ends so too, the server is
 * named so in the refusal and the warning (`The server of "blog"`), and `hint` is its next step.
 */
export function ownServerMemory(
  serverMb: number,
  appMb: number,
  others: readonly ServerApp[],
  edgeMb: number,
  name?: string,
  wording?: { again: string } | { server: string; hint: string },
): { refused?: { message: string; hint: string }; warning?: string } | undefined {
  if (serverMb < 100) return undefined;
  const withProxy = edgeMb > 0;
  const othersMb = others.reduce((sum, app) => sum + serverAppMb(app, withProxy), 0);
  const headroom = memoryHeadroom(serverMb, appMb + othersMb, edgeMb);
  if (!headroom.low) return undefined;
  const each = listText(
    others.map((app) =>
      listText([
        `"${app.name}" ${app.memoryMb} MB`,
        ...(withProxy && app.proxy !== false ? [`${KAMAL_PROXY_MEMORY_MB} MB for its proxy`] : []),
        ...(app.tunnel ? [`${CONNECTOR_MEMORY_MB} MB for its tunnel connector`] : []),
      ]),
    ),
  );
  const server = Math.round(serverMb);
  const noun =
    wording !== undefined && "server" in wording
      ? wording.server
      : name === undefined
        ? "Your server"
        : `Server ${name}`;
  const edge = edgeMb > 0 ? ` and ${edgeMb} MB for OpsCrew's edge` : "";
  if (!headroom.fits) {
    const left = server - SYSTEM_RESERVE_MB - edgeMb;
    const taken =
      others.length === 0
        ? `${Math.max(0, left)} MB are left`
        : `the other OpsCrew ${others.length === 1 ? "app on it takes" : "apps on it take"} ${othersMb} MB of memory limits (${each}), which leaves ${Math.max(0, left - othersMb)} MB`;
    const unchanged =
      wording !== undefined
        ? "Nothing was changed."
        : name === undefined
          ? "Nothing was written."
          : "plan.yaml was not changed.";
    const again =
      wording === undefined || !("again" in wording)
        ? "run `opscrew design` again"
        : `run \`opscrew design\` and \`${wording.again}\` again`;
    return {
      refused: {
        message: `${noun} has ${server} MB of memory. After ${SYSTEM_RESERVE_MB} MB for the system${edge}, ${taken}, and this app's ${name === undefined ? "containers" : "services there"} have ${appMb} MB of memory limits. ${unchanged}`,
        hint:
          wording !== undefined && "hint" in wording
            ? wording.hint
            : name === undefined
              ? `Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), add memory to the server, or remove an app from it, then ${again}.`
              : `Lower the memory limits of the services on server ${name} in opscrew/plan.yaml, add memory to the server, or place fewer services on it, then ${again}.`,
      },
    };
  }
  const theirs =
    others.length === 0
      ? ""
      : ` and of the other OpsCrew ${others.length === 1 ? "app" : "apps"} on it (${othersMb} MB: ${each})`;
  return {
    warning: `${noun} keeps only ${Math.max(0, Math.round(headroom.free * 100))}% of its memory free after the memory limits of this app (${appMb} MB)${theirs}${edgeMb > 0 ? ", OpsCrew's edge and" : " and"} the system, so a container that grows can make the server run out of memory. Lower a memory limit in opscrew/plan.yaml, or add memory to the server.`,
  };
}

/**
 * A warning for each enabled service whose smallest comfortable server (the catalog's
 * `smallestServerMb`) is bigger than a server the user owns with `serverMb` of inspected memory,
 * by the same tolerance as the server's own size check. A server OpsCrew creates is always sized
 * to fit them.
 */
export function smallServerWarnings(services: readonly PlanService[], serverMb: number): string[] {
  const gb = (mb: number) => `${Math.round((mb / 1024) * 10) / 10}`;
  return services
    .filter((service) => service.enabled)
    .flatMap((service) => {
      const spec = serviceSpec(service.kind);
      const needs = spec.memory.smallestServerMb;
      if (serverMb >= needs * OWN_SERVER_MEMORY_TOLERANCE) return [];
      return [
        `${spec.title} (${service.name}) runs comfortably only on a server with at least ${gb(needs)} GB of memory, and yours has ${gb(serverMb)} GB, so it may slow down or stop when memory runs out. Add memory to the server, or turn the service off in opscrew/plan.yaml (enabled: false) and give the app a hosted ${spec.title}'s address instead.`,
      ];
    });
}

/** Free disk (GB) the app needs on a server the user already owns. */
export function ownServerFreeDiskGb(sizing: Pick<Sizing, "services">, extraDiskGb = 0): number {
  return (
    OWN_SERVER_APP_FREE_DISK_GB +
    (keepsData(sizing.services) ? OWN_SERVER_DATA_FREE_DISK_GB : 0) +
    extraDiskGb
  );
}

/** Caddy's memory limit design writes for a lone small site, in MB (#285). */
export const SMALL_SITE_CADDY_MEMORY_MB = 64;

/**
 * The memory limit design plans for the edge's Caddy (`target.caddyMemoryMb`), in MB: `previous`,
 * the earlier plan's value, when the user set it (any value but
 * {@link SMALL_SITE_CADDY_MEMORY_MB}, which is design's own); else 64 MB for a lone small site,
 * the only app on its server's edge (`alone`) and sized for under 1,000 users (`users`); else none,
 * and Caddy keeps its 128 MB default. The apps on a server share its Caddy, which gets the largest
 * value among them (the deploy's `install_edge`), so a second app lifts it back to 128 MB.
 */
export function designedCaddyMemoryMb(
  users: UserScale,
  previous: number | undefined,
  alone: boolean,
): number | undefined {
  if (previous !== undefined && previous !== SMALL_SITE_CADDY_MEMORY_MB) return previous;
  return alone && users === "<1k" ? SMALL_SITE_CADDY_MEMORY_MB : undefined;
}

/**
 * Minimum server size for the app and what runs next to it (`components`, by default designed
 * from the facts and requirements alone): the plan.md sizing table by expected users (more with
 * Postgres and Redis), and at least the containers' memory limits plus OpsCrew's edge (`edge`'s
 * `edgeMemoryMb`) and the system's reserve (384 MB) (FR-1325), and at least the smallest
 * server of each service; with Dragonfly, at least 2 vCPUs. With the self-hosted `monitoring` on,
 * the limits count its containers on the app's server: Alloy, and the stack with `--on app`. The
 * edge counts Caddy at `caddyMb` (the plan's `target.caddyMemoryMb`; 128 MB when absent). With
 * OpsCrew's agent (`agent`, where provision installs it: `serverAgentOf`), the floor counts its
 * memory too.
 */
export function sizeFor(
  facts: ProjectFacts,
  requirements: Requirements,
  components: Components = designComponents({ facts, requirements }).components,
  edge: EdgeProxy = "caddy",
  monitoring?: MonitoringSettings,
  noWeb?: boolean,
  caddyMb?: number,
  agent = false,
  extraDiskGb = 0,
): Sizing {
  const { services } = components;
  // mailcow's own needs, whatever the number of visitors, and no proxy of OpsCrew's (FR-10303).
  if (components.mailServer) {
    return {
      vcpus: 1,
      memoryGb: MAIL_SERVER_NEEDS.memoryMb / 1024,
      diskGb: MAIL_SERVER_DISK_GB,
      limitsMb: components.app.memoryMb,
      edge,
      edgeMb: 0,
      components,
      services: [],
      externalServices: [],
    };
  }
  const postgres = serviceOf(components, "postgres") !== undefined;
  const dragonfly = serviceOf(components, "dragonfly") !== undefined;
  const redis =
    dragonfly ||
    serviceOf(components, "valkey") !== undefined ||
    serviceOf(components, "redis") !== undefined;

  const users = requirements.expectedMonthlyUsers;
  let [vcpus, memoryGb] = APP_SIZE[users];
  if (facts.appKind === "static-spa") memoryGb = Math.max(1, memoryGb / 2);
  let diskGb = MIN_DISK_GB[users];
  if (postgres) {
    const [pgCpu, pgMemory] = POSTGRES_SIZE[users];
    vcpus += pgCpu;
    memoryGb += pgMemory;
  }
  if (keepsData(services)) diskGb += DATA_DISK_GB[users];
  if (extraDiskGb > 0) diskGb += extraDiskGb;
  if (redis) memoryGb += REDIS_MEMORY_GB;
  // Dragonfly is offered on 2 vCPUs or more (FR-1321a).
  if (dragonfly) vcpus = Math.max(vcpus, DRAGONFLY_MIN_VCPUS);
  const limitsMb = appMemoryMb({ ...components, observability: { monitoring } });
  // An app without a web process runs neither the shared edge nor its own kamal-proxy (FR-6813).
  const withoutWeb = noWeb ?? facts.appKind === "worker";
  const edgeMb = withoutWeb ? 0 : edgeMemoryMb(edge, caddyMb);
  const smallestServerMb = Math.max(
    0,
    ...services
      .filter((service) => service.enabled)
      .map((service) => serviceSpec(service.kind).memory.smallestServerMb),
  );
  memoryGb = Math.max(
    memoryGb,
    (limitsMb + edgeMb + SYSTEM_RESERVE_MB + (agent ? AGENT_TOTAL_MEMORY_MB : 0)) / 1024,
    smallestServerMb / 1024,
  );

  return {
    vcpus,
    memoryGb,
    diskGb,
    limitsMb,
    edge,
    edgeMb,
    components,
    ...(monitoring === undefined ? {} : { monitoring }),
    services: [...services],
    externalServices: [...components.externalServices],
  };
}
