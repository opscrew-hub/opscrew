import {
  AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC,
  AUTOSCALE_V1_NO_SAVINGS_NOTICE,
  autoscaleCredentialDisclosure,
  crashLoopCredentialDisclosure,
} from "@opscrew/connector-ssh-host";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  balancerCheck,
  CANARY_FRONT_MEMORY_MB,
  CANARY_FRONT_SERVICE,
  KAMAL_PROXY_MEMORY_MB,
  managedLoadBalancerCost,
  swarmAutoscaleDisclosure,
  usesCanaryFront,
  usesProviderBalancerGate,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopies,
  appCopyServers,
  BALANCER_CHECK_PATH,
  type CostEstimate,
  CostEstimateSchema,
  createdCopies,
  type DeployPlan,
  type ExtraServer,
  hasRemoteAppCopies,
  isCloudProvider,
  isCloudTarget,
  type PlanService,
  type ProjectFacts,
  poolerLimits,
  postgresPooler,
  serversRunning,
  webServers,
} from "@opscrew/plan-schema";
import { providerProfile } from "../providers";
import type { MemoryLimit } from "../shared/memory";
import { poolPlace } from "../shared/pool-place";
import { convertedNote, convertMoney, roundCents } from "./cost";
import { estimateHop, type ServerPlace } from "./delay";
import { loginsVersion } from "./postgres-logins";

/** What a list of the app's copies is made from: `scaling` adds those the pool creates (100). */
type CopyFields = Pick<DeployPlan, "app" | "processes"> & Partial<Pick<DeployPlan, "scaling">>;

/**
 * Memory limits of the web and worker copies placed on extra server `serverName` (feature 033), or
 * on a server the pool creates (100): the web process plus `app-proxy` (32 MB) when it runs a web
 * copy, with what shares a canary's visitors out behind a provider's load balancer (126), and each enabled worker's `memoryMb * count` when it runs that worker. Empty on the front
 * app server (`app`), whose own limits are already counted by `appMemoryLimits`.
 */
export function copyServerLimits(plan: CopyFields, serverName: string): MemoryLimit[] {
  const runs = appCopies(plan).find((copy) => copy.server === serverName)?.services ?? [];
  const limits: MemoryLimit[] = [];
  if (runs.includes(APP_SERVER)) {
    limits.push(
      { name: "the web process", memoryMb: plan.app.memoryMb },
      { name: "app-proxy", memoryMb: KAMAL_PROXY_MEMORY_MB },
    );
    if (usesCanaryFront(plan)) {
      limits.push({ name: CANARY_FRONT_SERVICE, memoryMb: CANARY_FRONT_MEMORY_MB });
    }
  }
  for (const worker of plan.processes.workers) {
    if (!worker.enabled || !runs.includes(worker.name)) continue;
    limits.push({
      name: worker.count > 1 ? `worker ${worker.name} (×${worker.count})` : `worker ${worker.name}`,
      memoryMb: worker.memoryMb * worker.count,
    });
  }
  return limits;
}

/**
 * Plain-English warnings for each stateless-readiness issue detected during `opscrew analyze`
 * (`facts.statelessIssues`) when `app.servers` runs multiple web copies across servers (feature
 * 033), or `app.replicas` on a Docker Swarm (113). Hard blockers (`storage.sqlite`,
 * `storage.files`) are refused by `DeployPlanSchema`.
 */
export function statelessReadinessWarnings(
  plan: Pick<DeployPlan, "app"> & Partial<Pick<DeployPlan, "scaling">>,
  facts: Pick<ProjectFacts, "statelessIssues"> | undefined,
): string[] {
  const replicas = Math.max(
    plan.app.replicas ?? 1,
    plan.scaling?.swarmAutoscale?.web?.maxCopies ?? 1,
  );
  const count = serversRunning(plan, APP_SERVER).length;
  if (count === 1 && replicas === 1) return [];
  const [scaling, across] =
    replicas > 1
      ? ["Web copies on a Docker Swarm", `${replicas} copies`]
      : ["Multi-server web scaling warning", `${count} web servers`];
  const issues = facts?.statelessIssues ?? [];
  if (issues.length === 0) return [];
  return issues.map((issue) => {
    const label = issue.kind === "local-sessions" ? "local sessions" : "local file uploads";
    const where = issue.file === undefined ? "" : ` in ${issue.file}`;
    return `${scaling} (${label}, ${issue.framework}${where}): ${issue.evidence}. Across ${across}, visitors routed to different copies can see inconsistent state. ${issue.remediation}`;
  });
}

/** Result of checking PostgreSQL connection pooling for multi-server web scaling. */
export interface PgBouncerScalingResult {
  plan: DeployPlan;
  lines: string[];
  warnings: string[];
}

/**
 * Recommends and enables PgBouncer (`options.pooler: "pgbouncer"`, with `options.logins:
 * "separate"`) on enabled self-hosted PostgreSQL services when the app has copies on other servers,
 * kept or created (feature 033, 050, 100), or several web copies on a Docker Swarm (113). When
 * PostgreSQL is older than 15 or an already-deployed database does not use `logins: "separate"`,
 * leaves the service untouched and emits a plain-English warning instead.
 */
export function pgBouncerScaling(plan: DeployPlan, deployed = false): PgBouncerScalingResult {
  const copyCount = appCopies(plan).length;
  const swarmWebMax = plan.scaling?.swarmAutoscale?.web?.maxCopies ?? 1;
  const replicas = Math.max(plan.app.replicas ?? 1, swarmWebMax);
  const swarmWorkersMax = (plan.scaling?.swarmAutoscale?.workers ?? []).reduce(
    (sum, w) => sum + w.maxCopies,
    0,
  );
  if (copyCount === 0 && replicas === 1 && swarmWorkersMax === 0) {
    return { plan, lines: [], warnings: [] };
  }
  const webCount = serversRunning(plan, APP_SERVER).length;
  const serverLabel =
    swarmWebMax > 1
      ? `up to ${swarmWebMax} web copies`
      : replicas > 1
        ? `${replicas} web copies`
        : swarmWorkersMax > 0
          ? `up to ${swarmWorkersMax} Swarm worker copies`
          : webCount > 1
            ? `${webCount} web servers`
            : `${1 + copyCount} app/worker servers`;
  const lines: string[] = [];
  const warnings: string[] = [];
  let changed = false;
  const services = plan.services.map((service): PlanService => {
    if (!service.enabled || service.kind !== "postgres" || postgresPooler(service)) return service;
    const canAutoEnable =
      loginsVersion(service.version) && (!deployed || service.options.logins === "separate");
    if (canAutoEnable) {
      changed = true;
      lines.push(
        `Enabled PgBouncer (\`pooler: pgbouncer\`) on PostgreSQL (${service.name}): running ${serverLabel} multiplies database connections, and PgBouncer pools them to avoid exhausting PostgreSQL's \`max_connections\`.`,
      );
      return {
        ...service,
        options: {
          ...service.options,
          logins: "separate",
          pooler: "pgbouncer",
        },
      };
    }
    if (!loginsVersion(service.version)) {
      warnings.push(
        `PostgreSQL (${service.name}, version ${service.version}) has no connection pooler while ${serverLabel} are planned: multiple copies multiply database connections and can exhaust PostgreSQL's \`max_connections\`. Upgrade PostgreSQL to 15 or newer and set \`options: { logins: separate, pooler: pgbouncer }\` on ${service.name} in opscrew/plan.yaml.`,
      );
    } else {
      warnings.push(
        `PostgreSQL (${service.name}) has no connection pooler while ${serverLabel} are planned: multiple copies multiply database connections and can exhaust PostgreSQL's \`max_connections\`. Enable \`options: { logins: separate, pooler: pgbouncer }\` on ${service.name} in opscrew/plan.yaml.`,
      );
    }
    return service;
  });
  return {
    plan: changed ? { ...plan, services } : plan,
    lines,
    warnings,
  };
}

/**
 * PostgreSQL's own `max_connections` and `superuser_reserved_connections`, which every PostgreSQL
 * OpsCrew renders keeps: neither its command nor a settings file sets them.
 */
const POSTGRES_CONNECTIONS = { max: 100, reserved: 3 } as const;

/**
 * Refuses a `poolSize` the plan sets that doesn't fit PostgreSQL's connections beside the direct
 * ones the plan knows (100, FR-10022): one for the release command and one for each copy of each
 * enabled worker on each of its servers, at the most copies a scaled worker may have. The default
 * pool is held against them only when workers scale (100, decision 10); a plan without `poolSize`
 * or scaled workers is never refused.
 * `source`: the environment the plan takes its services and workers from, where `poolSize` and a
 * worker's `count` are changed; a worker's servers are the plan's own.
 * @throws OpsCrewError `INVALID_INPUT` with each number counted, what to change and where.
 */
export function checkPoolSize(
  plan: Pick<DeployPlan, "app" | "processes" | "services" | "scaling">,
  at: { planFile: string; flags: string; source?: { planFile: string; flags: string } },
): void {
  const { planFile, flags, source } = at;
  const file = source?.planFile ?? planFile;
  const run = (set: string) => `\`opscrew design${set}\``;
  const again =
    source === undefined
      ? `then run ${run(flags)} again`
      : `then run ${run(source.flags)} and ${run(flags)}`;
  const fewer =
    source === undefined
      ? "(count or servers under processes.workers)"
      : `(count under processes.workers there, or servers in ${planFile})`;
  const release = plan.app.releaseCommand === undefined ? 0 : 1;
  const swarmWorkers = new Map(
    (plan.scaling?.swarmAutoscale?.workers ?? []).map((entry) => [entry.worker, entry.maxCopies]),
  );
  const workers = plan.processes.workers
    .filter((worker) => worker.enabled)
    .map((worker) => ({
      name: worker.name,
      count: Math.max(worker.count, swarmWorkers.get(worker.name) ?? 0),
      servers: serversRunning(plan, worker.name).length,
    }));
  const workerCount = workers.reduce((sum, { count, servers }) => sum + count * servers, 0);
  const { max, reserved } = POSTGRES_CONNECTIONS;
  const free = max - reserved;
  const largest = free - release - workerCount;
  for (const service of plan.services) {
    if (!service.enabled || service.kind !== "postgres" || !postgresPooler(service)) continue;
    const isDefault = service.options.poolSize === undefined;
    if (isDefault && plan.scaling?.workerAutoscale === undefined && swarmWorkers.size === 0) {
      continue;
    }
    const { poolSize } = poolerLimits(service);
    if (poolSize <= largest) continue;
    const counted = [
      `${poolSize} for PgBouncer (${isDefault ? "the default poolSize" : "poolSize"})`,
      ...(release === 0 ? [] : ["1 for the release command"]),
      ...workers.map(
        ({ name, count, servers }) =>
          `${count * servers} for worker ${name}${servers === 1 ? "" : ` (${count} on each of ${servers} servers)`}`,
      ),
    ];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The pool of PostgreSQL ${service.name} is too large: PostgreSQL takes ${max} connections (max_connections) and keeps ${reserved} for its superuser, which leaves ${free}, but the plan needs at least ${poolSize + release + workerCount}: ${listText(counted)}. ${planFile} was not changed.`,
      {
        hint:
          largest < 1
            ? `In ${file}, run fewer worker copies ${fewer}: they connect to PostgreSQL directly and leave PgBouncer no connection; ${again}.`
            : `Set poolSize under the options of ${service.name} in ${file} to ${largest} or less${workerCount === 0 ? "" : `, or run fewer worker copies ${fewer}`}, ${again}.`,
      },
    );
  }
}

/** Where a server runs, for cross-provider and cross-region latency checks. */
function placeOfTarget(target: DeployPlan["target"] | ExtraServer["target"]): ServerPlace {
  return isCloudTarget(target)
    ? { provider: target.provider, location: target.location }
    : { provider: "own" };
}

/** Plain-English label for a server's provider and location. */
function placeLabel(place: ServerPlace): string {
  return place.provider === "own"
    ? "your own server"
    : `${providerProfile(place.provider).displayName} (${place.location})`;
}

/** True when two servers are on different providers or in different cloud locations. */
function isCrossPlace(a: ServerPlace, b: ServerPlace): boolean {
  if (a.provider !== b.provider) return true;
  if (a.provider === "own" || b.provider === "own") return false;
  return a.location !== b.location;
}

/** Plain-English list of the web and worker copies on a server ({@link appCopies}). */
function copyRoles(services: readonly string[]): string {
  return listText(
    services.map((name) => (name === APP_SERVER ? "the web process" : `worker ${name}`)),
  );
}

/**
 * Warnings when `hasRemoteAppCopies(plan)` is true and an enabled backing service (database,
 * cache, queue, etc.) runs on a different provider or different cloud `location` than a remote
 * web or worker copy server (feature 033).
 */
export function copyLatencyWarnings(
  plan: Pick<DeployPlan, "target" | "app" | "processes" | "services" | "servers"> &
    Partial<Pick<DeployPlan, "scaling">>,
): string[] {
  if (!hasRemoteAppCopies(plan)) return [];
  const enabled = plan.services.filter((service) => service.enabled);
  if (enabled.length === 0) return [];

  const byServer = new Map<string, PlanService[]>();
  for (const service of enabled) {
    const serverName = service.server ?? APP_SERVER;
    const list = byServer.get(serverName) ?? [];
    list.push(service);
    byServer.set(serverName, list);
  }

  const targetOf = (name: string): DeployPlan["target"] | ExtraServer["target"] | undefined =>
    name === APP_SERVER ? plan.target : plan.servers?.find((s) => s.name === name)?.target;

  const warnings: string[] = [];
  const pool = plan.scaling?.pool;
  for (const { server: copyName, services, created } of appCopies(plan)) {
    const copyTarget = targetOf(copyName);
    const copyPlace =
      copyTarget !== undefined ? placeOfTarget(copyTarget) : created ? pool : undefined;
    if (copyPlace === undefined) continue;
    const roles = copyRoles(services);

    for (const [serviceServer, svcs] of byServer) {
      if (serviceServer === copyName) continue;
      const serviceTarget = targetOf(serviceServer);
      if (serviceTarget === undefined) continue;
      const servicePlace = placeOfTarget(serviceTarget);
      if (!isCrossPlace(copyPlace, servicePlace)) continue;

      const hop = estimateHop(copyPlace, servicePlace);
      const why =
        copyPlace.provider !== servicePlace.provider ? "different providers" : "different regions";
      const estimate =
        hop === undefined ? "" : ` (about ${Math.round(hop.roundTripMs)} ms per round trip)`;
      const svcNames = listText(svcs.map((s) => s.name));
      warnings.push(
        `Cross-network database/cache latency warning: server ${copyName} (${placeLabel(copyPlace)}, running ${roles}) and ${svcNames} on server ${serviceServer} (${placeLabel(servicePlace)}) are on ${why}. Every query crosses the internet over WireGuard and adds round-trip latency${estimate}. Place copy servers in the same provider and region as the database when low latency matters.`,
      );
    }
  }
  return warnings;
}

/** True when a cost breakdown line represents a managed cloud load balancer added by {@link withLoadBalancerCost}. */
function isLoadBalancerCostLine(item: string): boolean {
  return / load balancer \(.+\)$/.test(item);
}

/**
 * Adds (or updates idempotently) the managed load balancer line on `cost` when
 * `plan.scaling.loadBalancer.kind` is `"provider"` (Feature 058 Wave A), converting currency when
 * needed and attributing the dated published rate on the load balancer line itself without
 * changing the whole estimate's `source` or `asOf`. Removes any prior managed load balancer line
 * when `kind` is `"edge"` or absent.
 */
export function withLoadBalancerCost(plan: DeployPlan, cost: CostEstimate): CostEstimate {
  const lb = managedLoadBalancerCost(plan);
  const existing = cost.breakdown.filter((line) => !isLoadBalancerCostLine(line.item));
  if (lb === undefined) {
    if (existing.length === cost.breakdown.length) return cost;
    const amount = roundCents(existing.reduce((sum, line) => sum + line.monthly.amount, 0));
    return CostEstimateSchema.parse({
      ...cost,
      monthly: { amount, currency: cost.monthly.currency },
      breakdown: existing,
    });
  }
  const currency = cost.monthly.currency;
  const nativeMoney = { amount: lb.monthlyAmount, currency: lb.currency };
  const monthly = convertMoney(nativeMoney, currency);
  const date = lb.pricesAsOf.slice(0, 10);
  const priceSource =
    lb.currency === currency
      ? `${lb.providerName} published rate as of ${date}`
      : `${convertedNote(nativeMoney)}; ${lb.providerName} published rate as of ${date}`;
  const item = `${lb.providerName} load balancer (${lb.size})`;
  const breakdown = [
    ...existing,
    {
      item,
      provider: plan.target.provider,
      monthly,
      priceSource,
    },
  ];
  const amount = roundCents(breakdown.reduce((sum, line) => sum + line.monthly.amount, 0));
  return CostEstimateSchema.parse({
    ...cost,
    monthly: { amount, currency },
    breakdown,
  });
}

/**
 * Plain-English design summary disclosures for a managed cloud load balancer (`kind: "provider"`):
 * - On providers whose load balancer cannot filter public source IPs (Hetzner), states plainly that
 *   the load balancer's public address can be reached directly around Cloudflare (bypassing
 *   Cloudflare's proxy and WAF).
 * - Notes that requests go straight from the load balancer to each web server's `app-proxy:18090`,
 *   skipping the front server's reverse proxy (so basic auth, proxy additions, and front-server www
 *   redirects do not run on the request path), and where a canary rollout's visitors are shared out.
 */
export function loadBalancerDesignLines(
  plan: Pick<DeployPlan, "app" | "target" | "scaling"> & Partial<Pick<DeployPlan, "services">>,
): string[] {
  if (plan.scaling?.loadBalancer?.kind !== "provider") return [];
  if (!isCloudProvider(plan.target.provider)) return [];
  const cap = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider)?.loadBalancer;
  if (cap === undefined) return [];
  const name = providerProfile(plan.target.provider).displayName;
  const lines: string[] = [];
  if (cap.sourceFiltering === false) {
    lines.push(
      `Managed load balancer security note (${name}): ${name}'s load balancer cannot filter public source IP addresses, so its public address can be reached directly around Cloudflare (bypassing Cloudflare's proxy and WAF). This plan explicitly sets \`security.httpAllowedFrom: any\` to accept direct access alongside Cloudflare.`,
    );
  }
  lines.push(
    `Managed load balancer routing (${name}): requests flow from the load balancer straight to each web server's \`app-proxy:18090\`, skipping the front server's reverse proxy (so \`security.basicAuth\`, front-server proxy additions, and front-server \`www\` redirects are not on the request path).`,
  );
  if (usesCanaryFront(plan)) {
    lines.push(
      `Canary rollouts behind the load balancer: each web server runs one more small container (\`${CANARY_FRONT_SERVICE}\`, ${CANARY_FRONT_MEMORY_MB} MB) that gives a visitor the cookie a canary's share goes by. The deploy after canary rollouts are turned on or off takes one server at a time out of the load for a minute or two, and the others serve meanwhile.${webServers(plan).length < 2 ? " This app has only one web server, so that deploy interrupts it for a few seconds." : ""}`,
    );
  }
  if (cap.failoverGap === true) {
    lines.push(
      `If the load balancer's own machine fails (${name}): ${name} puts another in its place by itself, and the app doesn't answer for the short time that takes. ${name} does not say how long it is.`,
    );
  }
  if (cap.join.restart !== "none") {
    lines.push(
      `Joining ${name}'s private network restarts a server that already runs, so turning the load balancer on for a running app takes one more \`opscrew provision\` per server, each with its own approval: the copies first, "${APP_SERVER}" last, which takes the app offline for a few minutes. Servers made for a new app restart nothing.${cap.join.permanent === true ? ` ${name} can't take the private address away again.` : ""}`,
    );
  }
  lines.push(
    `What still stops if server "${APP_SERVER}" fails: deploys, scheduled jobs (cron and single workers), scaling${plan.scaling.autoscale !== undefined ? ` (stopped kept copies start themselves after 10 minutes without word from "${APP_SERVER}", then scaling waits until "${APP_SERVER}" returns)` : ""}${plan.scaling.crashLoopRollback !== undefined ? ", automatic crash-loop rollback" : ""}, and any backing service placed on "${APP_SERVER}". A database standby is promoted by hand (\`opscrew db promote\`).`,
  );
  const servicesOnApp = (plan.services ?? []).filter(
    (service) => service.enabled && (service.server ?? APP_SERVER) === APP_SERVER,
  );
  if (servicesOnApp.length > 0) {
    const names = servicesOnApp.map((s) => `${s.name} (${s.kind})`);
    const one = names.length === 1;
    lines.push(
      `Warning: ${listText(names)} ${one ? "runs" : "run"} on server "${APP_SERVER}", so the app will not survive server "${APP_SERVER}" failing while ${one ? "it stays" : "they stay"} there. To survive losing "${APP_SERVER}", add a dedicated server under \`servers\`, set \`services[].server\` to place ${one ? "it" : "them"} off "${APP_SERVER}", and run \`opscrew design\` and \`opscrew provision\` (a database standby is promoted by hand).`,
    );
  }
  return lines;
}

/**
 * Plain-English design disclosures for bounded autoscaling (`scaling.autoscale`, ADR 0042 D3/D4):
 * - Always states where the copy-control SSH key lives, what it reaches, and who can exceed the
 *   recipe's limits, and with a pool where its token is (`autoscaleCredentialDisclosure`).
 * - In version 1 kept-pool mode (`billing: "kept"`), states plainly that stopping idle copy
 *   containers saves no money because the servers stay provisioned (`AUTOSCALE_V1_NO_SAVINGS_NOTICE`).
 * - For workers that scale on their queue (100), who can change what a backlog command does, that
 *   it saves no money, which database connections design counts, and, with `minCopies: 0`, how
 *   long a first job waits.
 */
export function autoscaleDesignLines(
  plan: Pick<DeployPlan, "scaling"> & Partial<Pick<DeployPlan, "app" | "target" | "services">>,
): string[] {
  const swarm = plan.scaling?.swarmAutoscale;
  if (swarm !== undefined) {
    const targetKind = plan.target?.provider === "portainer" ? "portainer" : "own";
    const swarmWorkers = swarm.workers ?? [];
    return [
      swarmAutoscaleDisclosure(plan.app?.name ?? swarm.app, targetKind),
      ...(targetKind === "portainer"
        ? [
            "Portainer Git redeploys briefly return autoscaled services to minCopies during rollouts until the rolling update finishes and the scale-gate reconciles.",
          ]
        : []),
      ...swarmWorkers.map(
        ({ worker, minCopies, maxCopies, backlog }) =>
          `Swarm worker ${worker} scales ${minCopies} to ${maxCopies} copies by its backlog in ${backlog.unit}: one more above ${backlog.scaleOutAbove}, one fewer below ${backlog.scaleInBelow}.${minCopies === 0 ? ` With none running, its jobs wait until the next reading, about every ${AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC} seconds, starts one.` : ""}`,
      ),
      ...(swarmWorkers.length === 0 ? [] : [workerConnectionsLine(plan.services ?? [])]),
    ];
  }
  const policy = plan.scaling?.autoscale;
  const workers = plan.scaling?.workerAutoscale?.workers ?? [];
  if (policy === undefined && workers.length === 0) return [];
  return [
    ...(policy?.billing === "kept" ? [AUTOSCALE_V1_NO_SAVINGS_NOTICE] : []),
    autoscaleCredentialDisclosure(
      plan.scaling?.pool !== undefined,
      poolPlace(plan.scaling?.pool?.provider),
    ),
    ...workers.map(
      ({ worker, minCopies, maxCopies, backlog }) =>
        `Worker ${worker} runs ${minCopies} to ${maxCopies} copies by its backlog in ${backlog.unit}: one more above ${backlog.scaleOutAbove}, one fewer below ${backlog.scaleInBelow}.${minCopies === 0 ? ` With none running, its jobs wait until the next reading, about every ${AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC} seconds, starts one.` : ""}`,
    ),
    ...(workers.length === 0
      ? []
      : [
          `${plan.scaling?.workerAutoscale?.poolMode === "on-demand" ? "" : "Scaling workers saves no money: every server stays yours and billed whether a worker's copy runs there or not. "}Each backlog command runs in a container of its worker's own image on server app, so whoever can change the image can change what it does.`,
          workerConnectionsLine(plan.services ?? []),
        ]),
  ];
}

/**
 * Plain-English design disclosures for multi-server crash-loop rollback (Feature 115, D1/D4,
 * FR-11507): names the servers it watches and switches in order, the load balancer removal path,
 * that nothing rolls back if server `app` itself is down, what it never does, and where the
 * copy-control credential lives and what it reaches. Empty on single-server plans (SC-11504).
 */
export function crashLoopDesignLines(
  plan: Pick<DeployPlan, "app" | "scaling" | "target"> & Partial<Pick<DeployPlan, "processes">>,
): string[] {
  const policy = plan.scaling?.crashLoopRollback;
  if (policy === undefined) return [];
  const copies = appCopyServers(plan);
  if (copies.length === 0) return [];
  const allServers = [APP_SERVER, ...copies];
  const lbMode = usesProviderBalancerGate(plan)
    ? `the provider load balancer health gate (${balancerCheck(plan) === "own" ? ":18091" : BALANCER_CHECK_PATH})`
    : "the front reverse proxy's active-copies list";
  const created = createdCopies(plan);
  return [
    `Multi-server crash-loop rollback: watches web copies independently (after ${policy.restartThreshold} restarts within ${policy.observationWindowSeconds}s; worker restarts do not trigger it), pulls a crashing web copy out of ${lbMode} first (never the last healthy copy), and rolls back ${listText(allServers)} one by one once every server agrees on the current and previous releases, migration records, and unchanged settings. It runs on server "${APP_SERVER}", so if "${APP_SERVER}" itself is down nothing rolls back.${created.length > 0 ? ` Created servers (${listText(created.map((c) => c.server))}) follow server "${APP_SERVER}"'s release as today.` : ""}`,
    "What crash-loop rollback never does: it never runs a migration or release command, never changes or restores a database or volume, never creates, resizes, or deletes a server, never picks any release other than the recorded previous one, and never retries automatically if a switch fails halfway (it leaves the failed server out of load if it could take it out, keeps deploys paused, and reports which server runs which release).",
    crashLoopCredentialDisclosure(copies),
  ];
}

/** Which database's connections design checks for scaled workers, and how (100, decision 10). */
function workerConnectionsLine(services: readonly PlanService[]): string {
  const pooled = services.filter((service) => service.enabled && postgresPooler(service));
  if (pooled.length === 0) {
    return "Design checks the connections only of a PostgreSQL behind PgBouncer, and this plan has none: make sure your database takes every worker at its most copies.";
  }
  return `Design counts one direct connection to PostgreSQL ${listText(pooled.map((s) => s.name))} for each worker container, with every worker at its most copies, beside PgBouncer's pool. It checks no other database, and a worker that opens more connections needs room you leave yourself.`;
}

/**
 * Warns of a trigger or backlog whose `scaleInBelow` is at least half of its `scaleOutAbove`
 * (100, T10016): when one of two copies stops, the other's figure can double, past the threshold
 * that starts a copy again.
 */
export function autoscaleThresholdWarnings(plan: Pick<DeployPlan, "scaling">): string[] {
  const thresholds = [
    ...(plan.scaling?.autoscale?.triggers ?? []).map((trigger) => ({
      where: `${trigger.metric} in scaling.autoscale`,
      ...trigger,
    })),
    ...(plan.scaling?.workerAutoscale?.workers ?? []).map(({ worker, backlog }) => ({
      where: `the backlog of worker ${worker} in scaling.workerAutoscale`,
      ...backlog,
    })),
    ...(plan.scaling?.swarmAutoscale?.web?.triggers ?? []).map((trigger) => ({
      where: `${trigger.metric} in scaling.swarmAutoscale.web`,
      ...trigger,
    })),
    ...(plan.scaling?.swarmAutoscale?.workers ?? []).map(({ worker, backlog }) => ({
      where: `the backlog of worker ${worker} in scaling.swarmAutoscale.workers`,
      ...backlog,
    })),
  ];
  return thresholds
    .filter(({ scaleInBelow, scaleOutAbove }) => scaleInBelow >= scaleOutAbove / 2)
    .map(
      ({ where, scaleInBelow, scaleOutAbove }) =>
        `The thresholds of ${where} are close: scaleInBelow (${scaleInBelow}) is at least half of scaleOutAbove (${scaleOutAbove}). When one of two copies stops, the other takes its work, so copies could start and stop in turn. Set scaleInBelow below ${scaleOutAbove / 2}.`,
    );
}
