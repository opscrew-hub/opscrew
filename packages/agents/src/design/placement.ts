import type { ComputeCatalog, Money } from "@opscrew/contracts";
import { formatMoney, listText, OpsCrewError } from "@opscrew/core";
import {
  hasLogin,
  releaseSnapshotServers,
  serviceSpec,
  snapshotParts,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type CostEstimate,
  createdCopies,
  type DeployPlan,
  DeployPlanSchema,
  type DeployTarget,
  type DesignOption,
  type ExtraServer,
  isCloudProvider,
  isCloudTarget,
  keepSnapshotsOf,
  type Move,
  monitoringOf,
  type PlanService,
  type ProjectFacts,
  postgresReplica,
  type Requirements,
  replicasOn,
  servicesOn,
  snapshotStopOf,
  tuningPlace,
  tuningThatFits,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireOwnerCopies } from "../monitoring/repository";
import {
  allocateNetwork,
  hasPublicAddress,
  type KeyMaker,
  type NetworkHostFacts,
  type PskMaker,
} from "../network";
import { databaseSize, serverOps } from "../retarget/server-ops";
import { planFile } from "../runners/words";
import { readServerAddresses } from "../shared";
import { reasonOf } from "../shared/errors";
import { monitoringLimits } from "../shared/memory";
import { serverRemote, serverWords } from "../shared/server-address";
import type { ServerAddress } from "../shared/server-record";
import { backupsByDefault } from "./backups";
import { memoryText, serverMemoryText } from "./components";
import { convertMoney, EXCHANGE_RATE_NOTE } from "./cost";
import { type HopDelay, hopDelay, type ServerPlace } from "./delay";
import {
  designMove,
  moveLine,
  requireMoveServersKept,
  requireNoNativeMove,
  withRanPlacement,
} from "./moves";
import { designOwnServer, type OwnServersOptions } from "./own-servers";
import { hasPlacement, type PlacementEdits } from "./placement-edits";
import { withServerThreads } from "./plan";
import { designPool } from "./pool";
import {
  autoscaleDesignLines,
  autoscaleThresholdWarnings,
  copyLatencyWarnings,
  copyServerLimits,
  crashLoopDesignLines,
  loadBalancerDesignLines,
  pgBouncerScaling,
  statelessReadinessWarnings,
  withLoadBalancerCost,
} from "./scaling";
import {
  applied,
  appServerChange,
  deployedExtraServers,
  extraServerChanges,
  extraServerChangeWarning,
  replacedServers,
} from "./server-changes";
import {
  type DesignedServer,
  designCloudServer,
  serverLine,
  totalCost,
  totalLine,
} from "./servers";
import {
  designedStorage,
  provisionedStorage,
  requireStorageKept,
  STORAGE_SERVER_MIN_MB,
  storageEdgeLimits,
  storageServerLines,
} from "./storage-server";
import { designWording } from "./wording";

/** Where a server is, for the delay estimate. */
function placeOf(target: DeployTarget | ExtraServer["target"]): ServerPlace {
  return isCloudTarget(target)
    ? { provider: target.provider, location: target.location }
    : { provider: "own" };
}

/** Automated backups for a new extra server: the app server's setting, or on. */
function appBackups(target: DeployTarget): boolean {
  return "backups" in target ? target.backups : true;
}

/** How design places services on other servers, besides the phase's deps. */
export interface PlacementOptions extends OwnServersOptions {
  /** Makes the network's key pairs (default Node's x25519; tests pass a deterministic one). */
  keys?: KeyMaker;
  /** Makes the network's per-pair preshared keys (default random 256-bit; tests pass a deterministic one). */
  psk?: PskMaker;
}

/** {@link designPlacement}'s input. */
export interface PlacementInput {
  /** The designed plan, without its placement (`readPlanWithEdits`). */
  plan: DeployPlan;
  /** The placement as the user wrote it. */
  edits: PlacementEdits;
  /** The plan being replaced: its deployment says where the services run now. */
  previous: DeployPlan | undefined;
  requirements: Pick<Requirements, "region" | "dataCriticality" | "budgetMonthly">;
  /** The app's server as chosen: its size and price. */
  chosen: DesignOption;
  /** The memory of the app server's edge (MB). */
  edgeMb: number;
  /** The catalogue of a cloud provider, read for a server in `location`. */
  catalogFor: (provider: CloudProvider, location: string) => Promise<ComputeCatalog>;
  /** The app's server when the user owns it: its WireGuard interfaces and UDP ports in use. */
  appNetwork?: NetworkHostFacts;
  /** Detected project facts (`architecture.json`), used for stateless-readiness warnings (033). */
  facts?: Pick<ProjectFacts, "statelessIssues">;
}

/** {@link designPlacement}'s result. */
export interface DesignedPlacement {
  /** The plan with its servers, each service's server, the network, a move and the total cost. */
  plan: DeployPlan;
  /** The new network members' private keys, by member, for the generated values. */
  privateKeys: Record<string, string>;
  /** The new network pairs' 256-bit preshared keys, by canonical pair key, for the generated values. */
  presharedKeys: Record<string, string>;
  /** Each server with its size, price and memory, the total, each hop's delay and what moves. */
  lines: string[];
  warnings: string[];
}

/** The app's server's part of the plan: its own services only. */
export function onAppServer<T extends Pick<DeployPlan, "services">>(plan: T): T {
  return { ...plan, services: servicesOn(plan, APP_SERVER) };
}

/**
 * The plan's placement, as design completes it from the user's edits (feature 018, FR-1801–1803,
 * FR-1809, FR-1818):
 * - each extra server kept from the edits: one OpsCrew creates gets the app server's provider and
 *   location and the smallest type that holds its services, unless the user set them (a deployed
 *   one keeps its type rather than get a smaller disk), and its price; one the user owns is reached and inspected as an own app server is;
 * - a PostgreSQL's standby (`services[].replica`, 057) put back, its server sized for it as for
 *   its primary, and a line when it is at another provider than its primary;
 * - the move a changed `services[].server` asks for on a deployed app;
 * - the private network, allocated or kept, its members following the servers;
 * - the cost: one line per server, and the total, with a warning over the budget;
 * - a warning for each deployed extra server the next provision replaces or resizes;
 * - the self-hosted monitoring, read with the placement (`edits.monitoring`) and put back: each
 *   server sized and checked with its monitoring containers (`monitoringLimits`), the monitoring
 *   server for the stack, no service on it, and a sender's copies of its owner's settings checked.
 *
 * Its lines show each server (provider, location, size, price, its services' memory), the total,
 * each hop's estimated delay, which services have no login, and a move's maintenance window. A
 * plan without placement comes back as it is, but for the PgBouncer several web copies on a Docker
 * Swarm need.
 * @throws OpsCrewError, before plan.yaml changes, for what cannot be placed (see
 * `designCloudServer`, `designOwnServer`, `designMove`, `requireMoveServersKept`) and a plan the
 * schema refuses.
 */
export async function designPlacement(
  deps: PhaseDeps,
  placementInput: PlacementInput,
  options: PlacementOptions = {},
): Promise<DesignedPlacement> {
  const placed = await placeServices(deps, placementInput, options);
  // The tuning the user accepted (106), read with the placement, where its server and container
  // still are.
  const { kept, dropped } = tuningThatFits(placed.plan, placementInput.edits.tuning);
  if (kept === undefined && dropped.length === 0) return placed;
  return {
    ...placed,
    plan: kept === undefined ? placed.plan : placedPlan({ ...placed.plan, tuning: kept }),
    lines: [
      ...placed.lines,
      ...(dropped.length === 0
        ? []
        : [
            `Taken out of tuning: ${listText(dropped.map(tuningPlace))}, which the new plan has no place for. The next \`opscrew provision\` puts back what was there before on a server the app keeps.`,
          ]),
    ],
  };
}

async function placeServices(
  deps: PhaseDeps,
  placementInput: PlacementInput,
  options: PlacementOptions,
): Promise<DesignedPlacement> {
  // A native game deployed before 093 records no placement: where its services really ran.
  const input = {
    ...placementInput,
    previous: await withRanPlacement(deps, placementInput.previous),
  };
  const { edits } = input;
  // The pool of copies on demand is completed last, once the plan's services and network are (100).
  const { pool: editedPool, ...scaling } = edits.scaling ?? {};
  // The monitoring and multi-server scaling edits were read with the placement; put them back.
  const baseWithEdits: DeployPlan = {
    ...input.plan,
    ...(edits.monitoring === undefined
      ? {}
      : { observability: { ...input.plan.observability, monitoring: edits.monitoring } }),
    ...((edits.appServers?.length ?? 0) === 0
      ? {}
      : { app: { ...input.plan.app, servers: edits.appServers } }),
    ...(edits.workerServers === undefined
      ? {}
      : {
          processes: {
            ...input.plan.processes,
            workers: input.plan.processes.workers.map((worker) => {
              const servers = edits.workerServers?.[worker.name];
              return servers === undefined || servers.length === 0
                ? worker
                : { ...worker, servers };
            }),
          },
        }),
    ...(edits.scaling === undefined ? {} : { scaling }),
  };
  await requireOwnerCopies(deps, baseWithEdits);
  if (!hasPlacement(edits)) {
    // A service the deployment runs on another server still can't lose it unnoticed.
    designMove({ services: baseWithEdits.services, servers: [] }, input.previous, undefined);
    // A Swarm's web copies (`app.replicas`) are on no server of the plan's.
    const pooled = pgBouncerScaling(baseWithEdits, applied(input.previous));
    const plan = edits.monitoring === undefined ? pooled.plan : placedPlan(pooled.plan);
    return {
      plan,
      privateKeys: {},
      presharedKeys: {},
      lines: pooled.lines,
      warnings: [...pooled.warnings, ...statelessReadinessWarnings(plan, input.facts)],
    };
  }
  const placedServices = baseWithEdits.services.map((service) => {
    const server = edits.placed[service.name];
    const replica = edits.replicas?.[service.name];
    return {
      ...service,
      ...(server === undefined ? {} : { server }),
      ...(replica === undefined ? {} : { replica }),
    };
  });
  // A live native game's service stays where it runs, refused before any server is read (093, D7).
  requireNoNativeMove({ services: placedServices }, input.previous);
  // Enable/recommend PgBouncer before sizing servers so its memory limit is counted on the DB server.
  const pgbouncer = pgBouncerScaling(
    { ...baseWithEdits, services: placedServices },
    applied(input.previous),
  );
  const base = pgbouncer.plan;
  const { services } = base;
  const on = (server: string) => servicesOn({ services }, server);
  const stack = monitoringOf(base)?.where;
  if (stack?.kind === "server" && on(stack.server).length > 0) {
    const names = on(stack.server).map((service) => service.name);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew cannot place ${listText(names)} on server ${stack.server}: it holds only the monitoring stack. plan.yaml was not changed.`,
      {
        hint: `Place ${names.length === 1 ? "it" : "them"} on the app's server (no services[].server) or another server in \`servers\` of ${planFile(base)}, then run \`opscrew design\` again.`,
      },
    );
  }
  const warnings: string[] = [];
  const designed: DesignedServer[] = [];
  const facts: Record<string, NetworkHostFacts> = {};
  if (input.appNetwork !== undefined) facts[APP_SERVER] = input.appNetwork;
  const appPublic = hasPublicAddress(base, APP_SERVER);
  const current = await deployedExtraServers(
    deps.paths.root,
    input.previous,
    base,
    edits.servers.map((server) => server.name),
  );
  for (const edited of edits.servers) {
    // A standby is sized and checked as its primary is (057).
    const placed = [...on(edited.name), ...replicasOn({ services }, edited.name)];
    const addons = [
      ...copyServerLimits(base, edited.name),
      ...monitoringLimits(base, edited.name),
      ...storageEdgeLimits(edited.storage),
    ];
    // The storage server's hostname, refused first where the plan's DNS can't name it (076).
    const storage =
      edited.storage === undefined
        ? undefined
        : designedStorage(edited.name, edited.storage, base.dns, placed, {
            app: base.app.name,
            provider: edited.target?.provider,
          });
    let server: DesignedServer;
    if (edited.target?.provider === "own") {
      const own = await designOwnServer(
        deps,
        { name: edited.name, services: placed, addons, app: base.app.name, appPublic },
        options,
      );
      facts[edited.name] = own.facts;
      server = own;
    } else {
      server = await designCloudServer({
        name: edited.name,
        target: edited.target,
        services: placed,
        addons,
        app: base.target,
        region: input.requirements.region,
        // On by default only in prod, as the app server's (`backupsByDefault`).
        backups: backupsByDefault(input.requirements, deps.paths.environment),
        catalogFor: input.catalogFor,
        // Only a server that exists keeps its disk.
        deployed: applied(input.previous) ? current.get(edited.name) : undefined,
        // A storage server: at least 2 GB, and its volume priced beside it.
        ...(storage === undefined ? {} : { minMemoryMb: STORAGE_SERVER_MIN_MB }),
        ...(storage?.volumeGb === undefined ? {} : { volumeGb: storage.volumeGb }),
      });
    }
    if (storage !== undefined) {
      const provisioned = await provisionedStorage(deps.paths, edited.name);
      requireStorageKept(edited.name, provisioned, { storage, target: server.server.target });
      server = { ...server, server: { ...server.server, storage } };
    }
    designed.push(server);
  }
  for (const server of designed) warnings.push(...server.warnings);
  const servers = designed.map((d) => d.server);
  const moved = designMove({ services, servers }, input.previous, edits.move);
  warnings.push(...moved.warnings);
  // What the next provision replaces or resizes: said for an extra server, as for the app's, and
  // never in the same provision as a move between them.
  const changes = extraServerChanges(current, servers);
  for (const [name, change] of changes) warnings.push(extraServerChangeWarning(name, change));
  if (moved.move !== undefined) {
    const replaced = replacedServers(appServerChange(input.previous, base), changes);
    requireMoveServersKept(moved.move, replaced);
  }
  const allocated =
    servers.length > 0 || edits.network !== undefined || createdCopies(base).length > 0
      ? allocateNetwork(
          {
            ...base,
            servers,
            ...(edits.network === undefined ? {} : { network: edits.network }),
            ...(editedPool === undefined ? {} : { scaling: { pool: editedPool } }),
          },
          facts,
          options.keys,
          options.psk,
        )
      : undefined;
  // Dragonfly's threads follow the vCPUs of the server it runs on.
  const threaded = designed.reduce(
    (all, { server, vcpus }) => withServerThreads(all, vcpus, (s) => s.server === server.name),
    services,
  );
  const cost = withLoadBalancerCost(base, totalCost(base.cost, designed));
  // A pool no policy uses is refused with the plan.
  const pool =
    editedPool === undefined || allocated === undefined || createdCopies(base).length === 0
      ? undefined
      : await designPool({
          plan: { ...base, cost },
          edited: editedPool,
          network: allocated.network,
          before: edits.network,
          architecture: input.chosen.target.architecture,
          catalogFor: input.catalogFor,
        });
  const plan = placedPlan({
    ...base,
    services: threaded,
    ...(editedPool === undefined
      ? {}
      : { scaling: { ...scaling, pool: pool?.pool ?? editedPool } }),
    ...(servers.length === 0 ? {} : { servers }),
    ...(allocated === undefined ? {} : { network: allocated.network }),
    ...(moved.move === undefined ? {} : { move: moved.move }),
    cost,
  });
  if (servers.length > 0) {
    const over = overBudget(plan.cost, input.requirements.budgetMonthly, servers.length + 1);
    if (over !== undefined) warnings.push(over);
  }
  warnings.push(
    ...statelessReadinessWarnings(plan, input.facts),
    ...pgbouncer.warnings,
    ...autoscaleThresholdWarnings(plan),
    ...copyLatencyWarnings(plan),
  );
  const storageAddresses =
    plan.dns.provider === "none" && servers.some((server) => server.storage !== undefined)
      ? (await readServerAddresses(deps.paths)).servers
      : undefined;
  const lines = [
    ...(servers.length === 0 ? [] : serverLines(plan, input, designed, storageAddresses)),
    ...pgbouncer.lines,
    ...loadBalancerDesignLines(plan),
    ...autoscaleDesignLines(plan),
    ...crashLoopDesignLines(plan),
    ...(pool?.lines ?? []),
    ...hopLines(plan, designed, warnings),
    ...replicaLines(plan),
    ...(await moveLines(deps, plan, moved.move)),
  ];
  return {
    plan,
    privateKeys: allocated?.privateKeys ?? {},
    presharedKeys: allocated?.presharedKeys ?? {},
    lines,
    warnings,
  };
}

/**
 * `plan` as the plan's schema and its rules across fields take it.
 * @throws OpsCrewError `INVALID_INPUT` naming the first field they refuse; plan.yaml unchanged.
 */
function placedPlan(plan: unknown): DeployPlan {
  const parsed = DeployPlanSchema.safeParse(plan);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew cannot place the services as opscrew/plan.yaml asks: ${issue?.path.join(".") || "plan"} ${issue?.message ?? "is not valid"}. plan.yaml was not changed.`,
    { hint: "Fix the field shown above in opscrew/plan.yaml, then run `opscrew design` again." },
  );
}

/**
 * The warning when the app's `count` servers cost more than the interview's budget, compared in
 * the budget's currency at the fixed rate, as design compares one server's options.
 */
function overBudget(total: CostEstimate, budget: Money, count: number): string | undefined {
  const inBudget = convertMoney(total.monthly, budget.currency);
  if (inBudget.amount <= budget.amount) return undefined;
  const cross = total.monthly.currency !== budget.currency;
  const about = cross ? ` (about ${formatMoney(inBudget)})` : "";
  const rate = cross ? ` ${EXCHANGE_RATE_NOTE}` : "";
  return `The app's ${count} servers cost ${formatMoney(total.monthly)}/month together${about}, over your budget of ${formatMoney(budget)}/month.${rate} Raise the budget with \`opscrew interview\`, or keep more services on the app's server.`;
}

/** Each server with its size, price and its services' memory, then the total. */
function serverLines(
  plan: DeployPlan,
  input: Pick<PlacementInput, "chosen" | "edgeMb">,
  designed: readonly DesignedServer[],
  addresses?: Readonly<Record<string, ServerAddress>>,
): string[] {
  const { target, cost } = input.chosen;
  const provider = isCloudProvider(target.provider) ? target.provider : undefined;
  const cloud = provider !== undefined;
  const app: DesignedServer = {
    server: {
      name: APP_SERVER,
      target:
        provider !== undefined
          ? {
              provider,
              mode: "vps-compose",
              location: target.location,
              serverType: target.serverType,
              backups: input.chosen.backups,
            }
          : {
              provider: "own",
              mode: "vps-compose",
              arch: target.architecture === "arm" ? "arm64" : "amd64",
            },
    },
    services: [],
    vcpus: target.vcpus,
    memoryGb: target.memoryGb,
    warnings: [],
    ...(cloud ? { cost } : {}),
  };
  const serverMb = target.memoryGb * 1024;
  return [
    serverLine(app),
    memoryText(
      onAppServer(plan),
      serverMb,
      input.edgeMb,
      cloud ? cost.monthly : undefined,
      APP_SERVER,
    ),
    ...designed.flatMap((server) => [
      serverLine(server),
      serverMemoryText(
        server.server.name,
        server.services,
        server.memoryGb * 1024,
        server.cost?.monthly,
        [
          ...copyServerLimits(plan, server.server.name),
          ...monitoringLimits(plan, server.server.name),
          ...storageEdgeLimits(server.server.storage),
        ],
      ),
      ...storageServerLines(
        plan,
        server,
        undefined,
        addresses?.[server.server.name],
        releaseCopies(plan, server.server.name),
      ),
    ]),
    totalLine(plan.cost, designed, app),
  ];
}

/**
 * How many releases' copies of its data `server` keeps: none without release snapshots, or when what
 * it holds must stop for its copy (Garage) and `deploy.snapshotStop` doesn't name it.
 */
function releaseCopies(plan: DeployPlan, server: string): number {
  const stops = snapshotStopOf(plan);
  const copied = snapshotParts(plan, server).some(
    (part) => part.online || stops.includes(part.name),
  );
  return copied && releaseSnapshotServers(plan).includes(server) ? keepSnapshotsOf(plan) : 0;
}

/**
 * The estimated delay of each hop from the app's server to the services on another server
 * (warnings above the threshold go to `warnings`), and for each service there without a login (a
 * Kafka or Redpanda without `login`) that only the app's servers reach it.
 */
function hopLines(
  plan: DeployPlan,
  designed: readonly DesignedServer[],
  warnings: string[],
): string[] {
  const app = placeOf(plan.target);
  return designed.flatMap(({ server, services: all }) => {
    // The app's queries go to a primary; a standby there serves only the reads the app sends it.
    const services = all.filter((s) => s.server === server.name);
    if (services.length === 0) return [];
    const delay = hopDelay(
      app,
      server.name,
      placeOf(server.target),
      services.map((s) => s.name),
    );
    if (delay.warning !== undefined) warnings.push(delay.warning);
    return [delay.text, ...services.flatMap((service) => noLoginLine(service, server.name))];
  });
}

/**
 * For each standby at another provider than its primary (057): the replication traffic leaves the
 * primary's provider, and provision shows how much.
 */
function replicaLines(plan: DeployPlan): string[] {
  // The plan's rules keep a standby to servers of the plan.
  const providerOf = (server: string) => {
    const extra = plan.servers?.find((s) => s.name === server);
    return placeOf(extra === undefined ? plan.target : extra.target).provider;
  };
  return plan.services.flatMap((service) => {
    const replica = postgresReplica(service);
    if (replica === undefined || !service.enabled) return [];
    const primaryServer = service.server ?? APP_SERVER;
    const primary = providerOf(primaryServer);
    const standby = providerOf(replica.server);
    if (primary === standby) return [];
    const from = designWording(primary).name;
    return [
      `The standby of ${service.name} on server ${replica.server} is at ${designWording(standby).name}, and ${service.name} on server ${primaryServer} at ${from}: the replication traffic leaves ${from}, and \`opscrew provision\` shows how much it moves (${service.name}'s size and its daily changes).`,
    ];
  });
}

/**
 * For a service without a login on another server: who reaches it, and how (its components line
 * says it has no login and how to turn one on).
 */
function noLoginLine(service: PlanService, server: string): string[] {
  if (hasLogin(service)) return [];
  const spec = serviceSpec(service.kind);
  return [
    `${spec.title} (${service.name}) on server ${server}: only the app's servers reach it, through the private network, and no device can be given access to it.`,
  ];
}

/**
 * A move's maintenance window: before the switch, a copy of Postgres reads the database's size over
 * SSH on the server it leaves, as `opscrew retarget` does; a size that cannot be read is said, and
 * provision measures it.
 */
async function moveLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  move: Move | undefined,
): Promise<string[]> {
  if (move === undefined) return [];
  const service = plan.services.find((s) => s.name === move.service) as PlanService;
  if (move.copy === "empty" || move.step === "switched") {
    return [moveLine(move, service, undefined)];
  }
  let size: { bytes: number } | { unknown: string };
  try {
    deps.reporter.step(`Measuring ${move.service}'s database on ${serverWords(move.from)}`);
    const remote = await serverRemote(deps, plan, move.from);
    size = {
      bytes: await databaseSize(remote, {
        ...serverOps(plan, deps.redactor),
        database: move.service,
      }),
    };
  } catch (error) {
    size = { unknown: deps.redactor.redact(reasonOf(error)) };
  }
  return [moveLine(move, service, size)];
}

/** {@link placementEstimate}'s input. */
export interface PlacementEstimateInput {
  /** The app's plan: its server, services and cost. */
  plan: DeployPlan;
  /** The service to place. */
  service: string;
  /**
   * The server to place it on: one OpsCrew creates (sized for the service alone unless a type is
   * given; backups as the app's server has them unless given), or one the user owns.
   */
  server:
    | { provider: CloudProvider; location: string; serverType?: string; backups?: boolean }
    | { provider: "own" };
  /** The server provider's catalogue, for a server OpsCrew creates. */
  catalog?: ComputeCatalog;
}

/** What placing one service on one server would cost and how much slower each query gets. */
export interface PlacementEstimate {
  /** A server OpsCrew creates: its type, size and monthly price (in its provider's currency). */
  server?: Pick<DesignedServer, "vcpus" | "memoryGb"> & { serverType: string; cost: CostEstimate };
  /** The app's monthly total with that server, in the plan's currency. */
  total: Money;
  /** The hop from the app's server to it. */
  delay: HopDelay;
}

/**
 * The estimate for one service of `plan` on one server (for the MCP server's `placement_estimate`,
 * read-only): the server's type, size and price as design would plan them, the app's monthly
 * total with it, and the estimated delay of each query from the app to it.
 * @throws OpsCrewError `INVALID_INPUT` for a service the plan does not have, or a server type not
 * offered there.
 * @throws Error without the cloud provider's catalogue, or with another provider's.
 */
export async function placementEstimate(input: PlacementEstimateInput): Promise<PlacementEstimate> {
  const { plan, server } = input;
  const service = plan.services.find((s) => s.name === input.service && s.enabled);
  if (service === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The plan has no enabled service named "${input.service}".`,
      {
        hint: `Use one of: ${
          plan.services
            .filter((s) => s.enabled)
            .map((s) => s.name)
            .join(", ") || "none (the plan runs no service)"
        }.`,
      },
    );
  }
  const app = placeOf(plan.target);
  if (server.provider === "own") {
    return {
      total: withLoadBalancerCost(plan, plan.cost).monthly,
      delay: hopDelay(app, "new", server, [service.name]),
    };
  }
  const { catalog } = input;
  if (catalog?.provider !== server.provider) {
    throw new Error(`The estimate needs the ${server.provider} catalogue.`);
  }
  // Its texts name the server "new": it has no name yet.
  const designed = await designCloudServer({
    name: "new",
    target: server,
    services: [service],
    app: plan.target,
    region: undefined,
    backups: server.backups ?? appBackups(plan.target),
    catalogFor: async () => catalog,
  });
  return {
    server: {
      serverType: designed.server.target.serverType,
      vcpus: designed.vcpus,
      memoryGb: designed.memoryGb,
      cost: designed.cost,
    },
    total: withLoadBalancerCost(plan, totalCost(plan.cost, [designed])).monthly,
    delay: hopDelay(app, "new", server, [service.name]),
  };
}
