/**
 * Feature 079 (T7902): pure planning logic for `opscrew start`, `opscrew stop` and
 * `opscrew restart`:
 * - {@link servicesByServer}: planned Compose services per server (excluding OpsCrew's own
 *   read-only server agent and per-app proxy, including standbys and game-server agent);
 * - {@link isDataService}: catalog services (except cache-mode Valkey/Redis/Dragonfly), standbys,
 *   and companions mounting `storage.volumes`;
 * - {@link selection}: resolves whole-app or `--service <name>` and enforces data-service refusals;
 * - {@link steps}: ordered per-server `docker compose` steps honoring autoscaler parked copies;
 * - {@link targetRefusal}: plain-English refusals for unsupported targets (FR-7907);
 * - {@link appControlHash}, {@link appControlRequest}, {@link isAppControlRequest}: single-use
 *   SHA-256 hash and `remote-exec` approval binding (FR-7902–FR-7904).
 */
import {
  type AppControlFacts,
  type AppControlStep,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  hasPreviewGate,
  isOwnSwarmPlan,
  K8S_LABELS,
  k8sDeploymentReplicas,
  processServices,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  companionsOf,
  createdCopies,
  type DeployPlan,
  gameServerAgentOf,
  isHostingProvider,
  isServerlessProvider,
  poolerName,
  postgresPooler,
  replicasOn,
  webServers,
  workerServers,
} from "@opscrew/plan-schema";
import { refusedBeforeChange } from "../previews/host";
import { componentServer, plannedComponents } from "../status/components";

/** The three app-control verbs. */
export type AppControlVerb = "start" | "stop" | "restart";

/** Plain container summary used in plan hashing and rendering (independent of host/Portainer). */
export interface PlannedContainer {
  readonly id: string;
  readonly service: string;
  readonly state: string;
  readonly startedAt: string;
  readonly image: string;
}

/** Selected services grouped by server. */
export interface AppControlSelection {
  readonly wholeApp: boolean;
  readonly service?: string;
  readonly services: readonly string[];
  readonly byServer: Readonly<Record<string, readonly string[]>>;
}

/** One server's ordered steps inside a start, stop or restart plan. */
export interface ServerControlAction {
  readonly server: string;
  readonly phase: AppControlVerb;
  readonly steps: readonly AppControlStep[];
}

/** Output of {@link steps}: ordered per-server actions plus any parked copy servers skipped on start. */
export interface AppControlStepsPlan {
  readonly actions: readonly ServerControlAction[];
  readonly parkedCopies: readonly string[];
  /** Copies of workers that scale on their queue which stay stopped, as `<worker> on <server>`. */
  readonly parkedWorkers?: readonly string[];
}

/** Input to {@link appControlHash}. */
export interface AppControlHashInput {
  readonly verb: AppControlVerb;
  readonly app: string;
  readonly environment: string;
  readonly target: {
    readonly provider: string;
    readonly stackId?: number;
    readonly stackStatus?: number;
    /** The parts whose partly changed data keeps the app from starting with the stack (#571). */
    readonly held?: readonly string[];
    /** The account of a managed cloud that the app is in (110). */
    readonly account?: string;
  };
  readonly service?: string;
  readonly servers: readonly {
    readonly name: string;
    readonly containers: readonly PlannedContainer[];
    readonly marker?: "absent" | "valid" | "invalid";
  }[];
  /** The servers created on demand whose copies stop (100); left out without any. */
  readonly created?: readonly string[];
}

/** Input to {@link appControlRequest}. */
export interface AppControlRequestInput {
  readonly verb: AppControlVerb;
  readonly app: string;
  readonly environment: string;
  readonly service?: string;
  readonly planHash: string;
  readonly servers: readonly {
    readonly name: string;
    readonly containers: readonly PlannedContainer[];
    readonly otherApps?: readonly string[];
  }[];
  readonly stack?: { readonly id: number; readonly name: string; readonly status: number };
  /** Why the app, its workers and cron don't start with the Portainer stack (#571). */
  readonly held?: string;
  readonly parkedCopies?: readonly string[];
  readonly parkedWorkers?: readonly string[];
  readonly staleControllers?: readonly string[];
  readonly markerOnly?: boolean;
  /** The servers created on demand whose copies stop (100). */
  readonly created?: readonly string[];
  /** The sentence that OpsCrew can't see whether a deploy runs. */
  readonly unseenDeploy?: string;
}

const CACHE_KINDS: ReadonlySet<string> = new Set(["valkey", "redis", "dragonfly"]);

function pushUnique(target: string[], name: string): void {
  if (!target.includes(name)) target.push(name);
}

/**
 * Planned Compose services per server for `plan` (FR-7908, design 2):
 * includes `app`, enabled workers, `cron`, enabled companions, enabled catalog services, PgBouncer
 * poolers, standbys, and the game-server action agent (and its proxy); never includes OpsCrew's
 * own read-only server agent (`opscrew-agent*`) or per-app proxy (`app-proxy`).
 */
export function servicesByServer(plan: DeployPlan): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const planned = plannedComponents(plan);
  const hasGameAgent = gameServerAgentOf(plan) !== undefined;
  const webCopies = new Set(webServers(plan));

  const appServices: string[] = [];
  for (const c of planned) {
    if (componentServer(plan, c.service) === APP_SERVER) {
      pushUnique(appServices, c.service);
    }
  }
  for (const replica of replicasOn(plan, APP_SERVER)) {
    pushUnique(appServices, replica.name);
    if (postgresPooler(replica)) pushUnique(appServices, poolerName(replica));
  }
  if (hasGameAgent) {
    pushUnique(appServices, GAME_AGENT_SERVICE);
    pushUnique(appServices, GAME_AGENT_PROXY_SERVICE);
  }
  result[APP_SERVER] = appServices;

  for (const extra of plan.servers ?? []) {
    const serverName = extra.name;
    const list: string[] = [];
    if (webCopies.has(serverName)) pushUnique(list, "app");
    for (const worker of plan.processes.workers) {
      if (worker.enabled && workerServers(worker).includes(serverName)) {
        pushUnique(list, worker.name);
      }
    }
    for (const c of planned) {
      if (componentServer(plan, c.service) === serverName) {
        pushUnique(list, c.service);
      }
    }
    for (const replica of replicasOn(plan, serverName)) {
      pushUnique(list, replica.name);
      if (postgresPooler(replica)) pushUnique(list, poolerName(replica));
    }
    if (list.length > 0) result[serverName] = list;
  }

  return result;
}

/**
 * True when `name` is a data service of `plan` (FR-7909, plan Q7):
 * - any enabled catalog service in `plan.services`, EXCEPT Valkey, Redis and Dragonfly in cache
 *   mode (`options.mode !== "queue"`);
 * - any PostgreSQL standby (shares its primary's service name);
 * - any enabled companion mounting one or more `storage.volumes` entries.
 *
 * The web process (even with `storage.files` or `storage.volumes`), workers, `cron`, PgBouncer
 * poolers, companions without volumes and the game-server agent are stateless (`false`).
 */
export function isDataService(plan: DeployPlan, name: string): boolean {
  const svc = plan.services.find((s) => s.enabled && s.name === name);
  if (svc !== undefined) {
    if (CACHE_KINDS.has(svc.kind)) {
      return "mode" in svc.options && svc.options.mode === "queue";
    }
    return true;
  }
  const companion = companionsOf(plan).find((c) => c.name === name);
  if (companion !== undefined) {
    return (companion.volumes?.length ?? 0) > 0;
  }
  return false;
}

/** Human-readable kind title for a data service refusal (US2 2). */
function dataServiceTitle(plan: DeployPlan, name: string): string {
  const svc = plan.services.find((s) => s.enabled && s.name === name);
  if (svc !== undefined) return serviceSpec(svc.kind).title;
  return "companion storage";
}

/**
 * Resolves the services targeted by `verb` and optional `--service <name>` (FR-7908, FR-7909).
 * Refuses unknown service names and single-service stop/restart of data services.
 */
export function selection(
  plan: DeployPlan,
  verb: AppControlVerb,
  service?: string,
): AppControlSelection {
  const byServer = servicesByServer(plan);
  const allServices: string[] = [];
  for (const names of Object.values(byServer)) {
    for (const name of names) pushUnique(allServices, name);
  }
  const envName = plan.environment?.name ?? "prod";

  if (service === undefined) {
    return { wholeApp: true, services: allServices, byServer };
  }

  if (!allServices.includes(service)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${service} is not a service of ${envName}: its services are ${listText(allServices)}. Nothing was changed.`,
    );
  }

  if ((verb === "stop" || verb === "restart") && isDataService(plan, service)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service} keeps the app's data (${dataServiceTitle(plan, service)}), so OpsCrew doesn't stop or restart it alone, nothing was changed: stop or restart the whole app instead.`,
    );
  }

  if (verb === "stop" && scaledWorkerNames(plan).has(service)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service} is scaled by its queue (scaling.workerAutoscale), so stopping it alone would not last: the autoscaler starts it again. Nothing was changed.`,
      {
        hint: `To keep it stopped, remove ${service} from scaling.workerAutoscale in opscrew/plan.yaml and run \`opscrew provision\`, then stop it. Stopping the whole app works as before.`,
      },
    );
  }

  const filtered: Record<string, string[]> = {};
  for (const [server, names] of Object.entries(byServer)) {
    if (names.includes(service)) filtered[server] = [service];
  }
  return { wholeApp: false, service, services: [service], byServer: filtered };
}

/** The app's own processes on `server`: they run when the app does, whatever its databases do. */
export function appProcesses(plan: DeployPlan, server: string): string[] {
  return ["app", ...processServices(plan, server), "canary"];
}

/** The workers the autoscaler starts and stops by their queue (feature 100). */
export function scaledWorkerNames(plan: DeployPlan): Set<string> {
  return new Set((plan.scaling?.workerAutoscale?.workers ?? []).map((w) => w.worker));
}

/**
 * Those of `names`, scaled processes of `server` (`app` or workers), that the autoscaler has
 * stopped, by its lists on the app's server; without a list, none.
 */
export function idleServices(
  facts: Pick<AppControlFacts, "activeCopies" | "activeWorkers"> | undefined,
  server: string,
  names: readonly string[],
): string[] {
  return names.filter((name) => {
    const active = name === "app" ? facts?.activeCopies : facts?.activeWorkers?.[name];
    return active !== undefined && !active.includes(server);
  });
}

function splitStatelessAndData(
  plan: DeployPlan,
  services: readonly string[],
): { stateless: string[]; data: string[] } {
  const stateless: string[] = [];
  const data: string[] = [];
  for (const name of services) {
    if (isDataService(plan, name)) data.push(name);
    else stateless.push(name);
  }
  return { stateless, data };
}

function stopStepsFor(plan: DeployPlan, services: readonly string[]): AppControlStep[] {
  const { stateless, data } = splitStatelessAndData(plan, services);
  const result: AppControlStep[] = [];
  if (stateless.length > 0) result.push({ verb: "stop", services: stateless });
  if (data.length > 0) result.push({ verb: "stop", services: data, timeoutSeconds: 120 });
  return result;
}

function startStepsFor(plan: DeployPlan, services: readonly string[]): AppControlStep[] {
  const { stateless, data } = splitStatelessAndData(plan, services);
  const result: AppControlStep[] = [];
  if (data.length > 0) result.push({ verb: "start", services: data, wait: true });
  if (stateless.length > 0) result.push({ verb: "start", services: stateless });
  return result;
}

/**
 * Computes the ordered per-server `docker compose` steps for `verb` and `sel` (FR-7910, design 2):
 * - Stop: the web process, workers and cron on the app server -> copy servers -> the app server's
 *   other services -> extra servers; stateless first, then data (`-t 120`). The app server comes
 *   first, so its marker stops the controllers before a copy stops, and its services last, so a
 *   worker on a copy (also one on a server created on demand) can still finish its job.
 * - Start: extra servers -> app server -> copy servers (respecting `activeCopies` for parked
 *   autoscaler copies on whole-app start/restart); data first (`--wait --wait-timeout 300`), then
 *   stateless.
 * - Whole-app restart: stop then start (combined into one action on a single-server app; on
 *   multi-server apps a stop phase, copy servers first, then the start phase).
 * - One-service restart: `restart --no-deps <service>` on each server running it.
 * - A worker that scales on its queue starts and restarts only where `activeWorkers` lets it run;
 *   without a list for it, everywhere.
 */
export function steps(
  plan: DeployPlan,
  verb: AppControlVerb,
  sel: AppControlSelection,
  options: {
    activeCopies?: readonly string[];
    activeWorkers?: Readonly<Record<string, readonly string[]>>;
  } = {},
): AppControlStepsPlan {
  const copies = appCopyServers(plan);
  const copySet = new Set(copies);
  const extras = (plan.servers ?? [])
    .map((s) => s.name)
    .filter((name) => name !== APP_SERVER && !copySet.has(name));

  const stopOrder = [...copies, APP_SERVER, ...extras].filter(
    (s) => (sel.byServer[s]?.length ?? 0) > 0,
  );
  const startOrder = [...extras, APP_SERVER, ...copies].filter(
    (s) => (sel.byServer[s]?.length ?? 0) > 0,
  );

  const scaled = scaledWorkerNames(plan);
  const parkedWorkers: string[] = [];
  /** Servers with such a worker: a start still takes the app's stopped marker away there. */
  const parkedOn = new Set<string>();
  /** The selected services of `server` without the workers the autoscaler stopped there. */
  const awake = (server: string): string[] =>
    (sel.byServer[server] ?? []).filter((name) => {
      const active = scaled.has(name) ? options.activeWorkers?.[name] : undefined;
      if (active === undefined || active.includes(server)) return true;
      pushUnique(parkedWorkers, `${name} on ${server}`);
      parkedOn.add(server);
      return false;
    });
  const parked = () => (parkedWorkers.length > 0 ? { parkedWorkers } : {});

  if (!sel.wholeApp && verb !== "stop") {
    const { service = "" } = sel;
    if (stopOrder.every((server) => awake(server).length === 0)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The autoscaler has stopped every copy of ${service}, as its queue is empty, and starts one when a job waits (scaling.workerAutoscale). Nothing was changed.`,
      );
    }
  }

  if (!sel.wholeApp && verb === "restart") {
    const actions: ServerControlAction[] = stopOrder
      .filter((server) => awake(server).length > 0)
      .map((server) => ({
        server,
        phase: "restart",
        steps: [{ verb: "restart", services: awake(server) }],
      }));
    return { actions, parkedCopies: [], ...parked() };
  }

  const parkedCopies: string[] = [];
  const startServicesOn = (server: string): string[] => {
    const list = awake(server);
    if (
      sel.wholeApp &&
      copySet.has(server) &&
      options.activeCopies !== undefined &&
      !options.activeCopies.includes(server)
    ) {
      if (list.includes("app")) {
        parkedCopies.push(server);
        return list.filter((name) => name !== "app");
      }
    }
    return list;
  };

  if (verb === "stop") {
    const stop = (server: string, services = sel.byServer[server] ?? []): ServerControlAction[] =>
      services.length === 0 ? [] : [{ server, phase: "stop", steps: stopStepsFor(plan, services) }];
    const onCopies = copies.flatMap((server) => stop(server));
    const onApp = sel.byServer[APP_SERVER] ?? [];
    const processes = new Set(["app", ...processServices(plan)]);
    const elsewhere = onCopies.length > 0 || createdCopies(plan).length > 0;
    const first = elsewhere ? onApp.filter((name) => processes.has(name)) : onApp;
    return {
      actions: [
        ...stop(APP_SERVER, first),
        ...onCopies,
        ...stop(
          APP_SERVER,
          onApp.filter((name) => !first.includes(name)),
        ),
        ...extras.flatMap((server) => stop(server)),
      ],
      parkedCopies: [],
    };
  }

  if (verb === "start") {
    const actions: ServerControlAction[] = [];
    for (const server of startOrder) {
      const svcs = startServicesOn(server);
      if (svcs.length === 0) {
        if (parkedCopies.includes(server) || (sel.wholeApp && parkedOn.has(server))) {
          actions.push({ server, phase: "start", steps: [] });
        }
        continue;
      }
      actions.push({ server, phase: "start", steps: startStepsFor(plan, svcs) });
    }
    return { actions, parkedCopies, ...parked() };
  }

  // Whole-app restart.
  if (stopOrder.length === 1 && startOrder.length === 1 && stopOrder[0] === startOrder[0]) {
    const server = stopOrder[0] as string;
    const stopSteps = stopStepsFor(plan, sel.byServer[server] ?? []);
    const startSteps = startStepsFor(plan, startServicesOn(server));
    return {
      actions: [{ server, phase: "restart", steps: [...stopSteps, ...startSteps] }],
      parkedCopies,
      ...parked(),
    };
  }

  const actions: ServerControlAction[] = stopOrder.map((server) => ({
    server,
    phase: "stop",
    steps: stopStepsFor(plan, sel.byServer[server] ?? []),
  }));
  for (const server of startOrder) {
    const svcs = startServicesOn(server);
    if (svcs.length === 0) {
      if (parkedCopies.includes(server) || (sel.wholeApp && parkedOn.has(server))) {
        actions.push({ server, phase: "start", steps: [] });
      }
      continue;
    }
    actions.push({ server, phase: "start", steps: startStepsFor(plan, svcs) });
  }
  return { actions, parkedCopies, ...parked() };
}

/** True when `planHash` appears in `hashes` (case-insensitive, matching the CLI's `hashListed`). */
export function hashListed(hashes: readonly string[], planHash: string): boolean {
  const wanted = planHash.toLowerCase();
  return hashes.some((hash) => hash.trim().toLowerCase() === wanted);
}

function verbGerund(verb: AppControlVerb): "Starting" | "Stopping" | "Restarting" {
  if (verb === "start") return "Starting";
  if (verb === "stop") return "Stopping";
  return "Restarting";
}

export function verbTitle(verb: AppControlVerb): "Start" | "Stop" | "Restart" {
  if (verb === "start") return "Start";
  if (verb === "stop") return "Stop";
  return "Restart";
}

/**
 * Returns a plain-English refusal for targets that do not support `start`, `stop` or `restart`,
 * or `undefined` when the target is supported (FR-7907, design 5). `flags` name the environment.
 */
export function targetRefusal(
  plan: DeployPlan,
  verb: AppControlVerb,
  flags = "",
): OpsCrewError | undefined {
  const gerund = verbGerund(verb);
  const { target } = plan;

  // Previews on a Docker Swarm (113): this environment has no stack of its own to stop there.
  if (plan.environment?.previews !== undefined && (hasPreviewGate(plan) || isOwnSwarmPlan(plan))) {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${gerund} pull requests' previews is not available on Docker Swarm, nothing was changed.`,
      `To remove one preview, run \`opscrew preview destroy <number>${flags}\`. To remove them all with ${hasPreviewGate(plan) ? "the preview gate" : "what starts them"}, run \`opscrew destroy${flags}\`; \`opscrew provision${flags}\` sets them up again.`,
    );
  }

  if (target.provider === "portainer") {
    if ("swarm" in target && target.swarm === true) {
      return refusedBeforeChange(
        "PHASE_PRECONDITION",
        `${gerund} the app is not available on Docker Swarm in Portainer, nothing was changed.`,
        `Stop or start the stack in Portainer (Stacks → ${plan.app.name}), or scale its services there.`,
      );
    }
    return undefined;
  }

  if (isOwnSwarmPlan(plan)) {
    const services = [
      { name: "app", copies: 1 },
      ...processServices(plan).map((name) => ({
        name,
        copies: plan.processes.workers.find((worker) => worker.name === name)?.count ?? 1,
      })),
    ].map(({ name, copies }) => ({ copies, name: `${swarmStackName(plan.app.name)}_${name}` }));
    const scale = (copies: (service: { copies: number }) => number) =>
      `docker service scale ${services.map((each) => `${each.name}=${copies(each)}`).join(" ")}`;
    const all = services.length === 1 ? "the app" : "the app with its workers and cron";
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${gerund} the app is not available on your own Docker Swarm, nothing was changed.`,
      verb === "restart"
        ? `On the Swarm manager, \`${services.map(({ name }) => `docker service update --force ${name}`).join(" && ")}\` restarts ${all}.`
        : `On the Swarm manager, \`${scale(() => 0)}\` stops ${all}, and \`${scale(({ copies }) => copies)}\` starts ${services.length === 1 ? "it" : "them"} again. (\`opscrew provision\` does more than start: it deploys the newest image, and its release command runs again.)`,
    );
  }

  if (target.provider === "kubernetes") {
    const environment = plan.environment?.name ?? "prod";
    const labels = `-l ${K8S_LABELS.app}=${plan.app.name},${K8S_LABELS.env}=${environment}`;
    const kubectl = (args: string) => `\`kubectl -n ${target.namespace} ${args}\``;
    const starts = k8sDeploymentReplicas(plan).map(({ name, replicas }) =>
      kubectl(`scale deployment ${name} --replicas=${replicas}`),
    );
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${gerund} the app is not available in a Kubernetes cluster, nothing was changed.`,
      verb === "restart"
        ? `${kubectl(`rollout restart deployment ${labels}`)} restarts it.`
        : `${kubectl(`scale deployment ${labels} --replicas=0`)} stops it, and ${listText(starts)} ${starts.length === 1 ? "starts" : "start"} it again with as many pods as the plan names, which the next \`opscrew provision\` expects. Its cron jobs keep running.`,
    );
  }

  if (isHostingProvider(target.provider)) {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${gerund} the app is not available on a hosting account, nothing was changed.`,
      "Use your hosting panel's own controls for the app.",
    );
  }

  if (isServerlessProvider(target.provider)) {
    if (target.provider === "github-pages") {
      return refusedBeforeChange(
        "PHASE_PRECONDITION",
        `${gerund} the app is not available on GitHub Pages, nothing was changed.`,
        "Unpublish the site in the repository's Settings → Pages.",
      );
    }
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${gerund} the app is not available on Cloudflare's hosting, nothing was changed.`,
      "A site there has no process to stop. To take it offline, remove its custom domain or route in Cloudflare's dashboard.",
    );
  }

  return undefined;
}

/** The container states of a service that doesn't run: one that restarts or is paused isn't stopped. */
const DOWN_STATES = new Set(["exited", "created", "dead"]);

/** Whether a container in this state is stopped, as `opscrew stop` and `opscrew status` count it. */
export function isDown(state: string): boolean {
  return DOWN_STATES.has(state);
}

export function compareContainer(a: PlannedContainer, b: PlannedContainer): number {
  const ka = `${a.id}|${a.service}|${a.state}|${a.startedAt}|${a.image}`;
  const kb = `${b.id}|${b.service}|${b.state}|${b.startedAt}|${b.image}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Computes the single-use SHA-256 plan hash covering app, environment, target, verb, service
 * selection, and every server's containers (id, service, state, start time and image id),
 * independent of container ordering (FR-7903, design 4, SC-7903).
 */
export function appControlHash(input: AppControlHashInput): string {
  const payload = {
    action: "app-control",
    verb: input.verb,
    app: input.app,
    environment: input.environment,
    target: {
      provider: input.target.provider,
      ...(input.target.stackId !== undefined ? { stackId: input.target.stackId } : {}),
      ...(input.target.stackStatus !== undefined ? { stackStatus: input.target.stackStatus } : {}),
      ...(input.target.held !== undefined ? { held: input.target.held } : {}),
      ...(input.target.account !== undefined ? { account: input.target.account } : {}),
    },
    selection: input.service ?? null,
    servers: input.servers.map((server) => ({
      name: server.name,
      ...(server.marker !== undefined ? { marker: server.marker } : {}),
      containers: [...server.containers].sort(compareContainer).map((c) => ({
        id: c.id,
        service: c.service,
        state: c.state,
        startedAt: c.startedAt,
        image: c.image,
      })),
    })),
    ...(input.created !== undefined ? { created: input.created } : {}),
  };
  return sha256Hex(canonicalJson(payload));
}

function shortId(id: string): string {
  return id.slice(0, 12);
}

function shortImage(image: string): string {
  const bare = image.startsWith("sha256:") ? image.slice("sha256:".length) : image;
  return bare.slice(0, 12);
}

const APP_CONTROL_TITLE_RE = /^(Start|Stop|Restart) the app [a-z0-9][a-z0-9-]* in [^\n]+$/;
const APP_CONTROL_TAIL_RE =
  /\n- (?:Containers: \d+ on \d+ servers?|Parts: \d+ on (?:AWS|Azure|Google Cloud))\. This approval works once: [^\n]*\nPlan hash: ([0-9a-f]{64})$/;

/** Builds the `remote-exec` approval request bound to `planHash` (FR-7902, FR-7904, design 4). */
export function appControlRequest(input: AppControlRequestInput): ApprovalRequest {
  const verbWord = verbTitle(input.verb);
  const title =
    input.service === undefined
      ? `${verbWord} the app ${input.app} in ${input.environment}`
      : `${verbWord} the app ${input.app} in ${input.environment}, service ${input.service}`;

  const lines: string[] = [];
  if (input.verb === "stop") {
    lines.push(
      input.markerOnly
        ? "All containers are already stopped; this writes the stopped marker only. Every volume stays untouched."
        : "Stops the selected containers without removing them; volumes stay untouched.",
    );
  } else if (input.verb === "restart") {
    lines.push(
      "Stops and starts the selected containers with the last deployed image and values (applies no change; deploy for that).",
    );
  } else {
    lines.push("Starts the selected containers (data services first, waiting until healthy).");
  }

  if (input.stack !== undefined) {
    const statusLabel =
      input.stack.status === 1
        ? "active"
        : input.stack.status === 2
          ? "stopped"
          : `status ${input.stack.status}`;
    lines.push(`Portainer stack: ${input.stack.name} (id ${input.stack.id}, ${statusLabel}).`);
  }
  if (input.held !== undefined) lines.push(input.held);

  let totalContainers = 0;
  for (const server of input.servers) {
    lines.push(`Server ${server.name}:`);
    const sorted = [...server.containers].sort(compareContainer);
    totalContainers += sorted.length;
    if (sorted.length === 0) {
      lines.push("  (no containers)");
    } else {
      for (const c of sorted) {
        const since = c.startedAt !== "" ? ` since ${c.startedAt}` : "";
        lines.push(
          `  - ${c.service} (${shortId(c.id)}): ${c.state}${since}, image ${shortImage(c.image)}`,
        );
      }
    }
    if (server.otherApps !== undefined && server.otherApps.length > 0) {
      lines.push(
        `  Other apps on ${server.name} keep running: ${listText([...server.otherApps])}.`,
      );
    }
  }

  if (input.parkedCopies !== undefined && input.parkedCopies.length > 0) {
    lines.push(
      `Autoscaler parked copy servers stay stopped: ${listText([...input.parkedCopies])}.`,
    );
  }

  if (input.parkedWorkers !== undefined && input.parkedWorkers.length > 0) {
    lines.push(
      `Workers the autoscaler stopped stay stopped: ${listText([...input.parkedWorkers])}.`,
    );
  }

  if (input.created !== undefined && input.created.length > 0) {
    const names = listText([...input.created]);
    lines.push(
      input.verb === "stop"
        ? `The copies on servers created on demand (${names}) stop after the app's own, a worker once its job is done (10 minutes at most), and those servers are deleted.`
        : `First the copies on servers created on demand (${names}) stop, a worker once its job is done (10 minutes at most), and those servers are deleted: the autoscaler makes new ones when the load asks for them.`,
    );
  }

  if (input.staleControllers !== undefined && input.staleControllers.length > 0) {
    lines.push(
      `Warning: older controller scripts (${listText([...input.staleControllers])}) ignore the stopped marker; run \`opscrew provision\` first so the controller skips a stopped app.`,
    );
  }

  if (input.unseenDeploy !== undefined) lines.push(input.unseenDeploy);

  const serverCount = input.servers.length;
  const serverNoun = serverCount === 1 ? "server" : "servers";
  lines.push(
    `- Containers: ${totalContainers} on ${serverCount} ${serverNoun}. This approval works once: a deploy, start, stop or restart changes the containers and invalidates this hash.`,
    `Plan hash: ${input.planHash}`,
  );

  return {
    kind: "remote-exec",
    title,
    details: lines.join("\n"),
    planHash: input.planHash,
    ...(input.verb === "stop" ? { confirmPhrase: input.app } : {}),
  };
}

/**
 * True for a valid hash-bound app-control `remote-exec` approval request (FR-7904, design 4):
 * `--approve <hash>` (plus `--confirm <app>` for stop) grants it; any altered tail, mismatched
 * hash, `allowDestroy`, wrong kind/title, or missing stop `confirmPhrase` returns `false`.
 */
export function isAppControlRequest(request: ApprovalRequest): boolean {
  if (request.kind !== "remote-exec") return false;
  const titleMatch = APP_CONTROL_TITLE_RE.exec(request.title);
  if (titleMatch === null) return false;
  if (!isPlanHash(request.planHash)) return false;
  if (APP_CONTROL_TAIL_RE.exec(request.details)?.[1] !== request.planHash) return false;
  if (request.allowDestroy === true) return false;
  const verb = titleMatch[1];
  if (verb === "Stop") {
    return typeof request.confirmPhrase === "string" && request.confirmPhrase.length > 0;
  }
  return request.confirmPhrase === undefined;
}
