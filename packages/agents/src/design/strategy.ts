import { listText, officialPluginSpec } from "@opscrew/core";
import { onSwarm } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type DesignOption,
  isCloudTarget,
  isManagedCloudProvider,
  isServerlessProvider,
  LINUXGSM_INSTALL_SECONDS_DEFAULT,
  mostReleaseMinutes,
  ONLINE_SNAPSHOT_KINDS,
  onOneServer,
  targetName,
} from "@opscrew/plan-schema";
import { cloudFacts } from "../clouds/facts";

/** FR-1217: what a redeploy in the user's Portainer does on a Docker host without Swarm. */
export const PORTAINER_RECREATE_NOTE =
  "Portainer recreates the app on each redeploy; Caddy holds requests while the new version starts, so visitors see a short pause, not an error.";

/** What design says about a rolling deploy (the plan records no reason for it). */
export const ROLLING_NOTE =
  "New versions start next to the running one and take traffic only once their health check passes, so deploys have no downtime.";

/** What a recreate on a server means for visitors: kamal-proxy holds their requests meanwhile. */
const RECREATE_PAUSE = "Requests wait meanwhile, so visitors see a short pause, not an error.";

/** FR-1313: why an app on SQLite stops its old copy first. */
export const SQLITE_RECREATE_NOTE = `Each deploy stops the old version before the new one starts, because the app keeps its data in SQLite, which two copies must never write at once. ${RECREATE_PAUSE}`;

/** FR-6705: why an app with public host ports stops its old copy before starting the new one. */
export const PUBLIC_PORTS_RECREATE_NOTE = `Each deploy stops the old version before the new one starts, because the app binds public host ports outside the web edge, which two copies cannot bind at once. ${RECREATE_PAUSE}`;

/** Why an app with an admin page of its own stops its old copy first (feature 120, D4). */
export const ADMIN_PORTS_RECREATE_NOTE = `Each deploy stops the old version before the new one starts, because the app's admin page holds its port on the server's private address, which two copies cannot hold at once. ${RECREATE_PAUSE}`;

/**
 * Why an app whose web process must never run twice stops its old copy first (#623), also where
 * another reason would do.
 */
export function singleWebRecreateNote(target: { provider: string }): string {
  const { provider } = target;
  const own = isManagedCloudProvider(provider) ? cloudFacts(provider).recreatePause : undefined;
  const visitors = own ?? RECREATE_PAUSE;
  return `Each deploy stops the old version before the new one starts, because the app's web process must never run twice (app.single). ${visitors}`;
}

/** The deploy settings `app.single` asks for, over `deploy`. */
export function singleWebDeploy<T extends object>(target: { provider: string }, deploy: T) {
  return { ...deploy, strategy: "recreate" as const, reason: singleWebRecreateNote(target) };
}

/** Memory below which the server cannot run two copies of the app during a deploy. */
const ROLLING_MIN_MEMORY_GB = 1;

/**
 * How a new version replaces the running one (FR-1215, FR-1217, FR-1313): `recreate` in a
 * Portainer, which recreates the stack (on a Docker Swarm, `swarm`, Swarm updates it one copy at a
 * time instead), for an app on SQLite (`sqlite`), and on a server with less
 * than 1 GiB of memory (the provider's server type, or what inspection read on the user's own
 * server); `rolling` otherwise, also on this computer, in a Kubernetes cluster and on a
 * server-less target, whose host activates each new version itself. The reason is present only for `recreate`. An app whose web
 * process must never run twice (`single`) always gets `recreate`, with that reason.
 */
export function deployStrategyFor(
  option: Pick<DesignOption, "target">,
  sqlite = false,
  single = false,
  swarm = false,
): Pick<DeployPlan["deploy"], "strategy" | "reason"> {
  const { target } = option;
  if (single) return singleWebDeploy(target, {});
  if (isServerlessProvider(target.provider)) return { strategy: "rolling" };
  if (target.provider === "portainer" && !swarm) {
    return { strategy: "recreate", reason: PORTAINER_RECREATE_NOTE };
  }
  if (sqlite) return { strategy: "recreate", reason: SQLITE_RECREATE_NOTE };
  // This computer runs the stack as production does; the preflight checks Docker's memory. Nothing
  // reads the memory of a Swarm in Portainer, and a cluster places each copy where it fits.
  if (
    target.provider === "localhost" ||
    target.provider === "portainer" ||
    target.provider === "kubernetes"
  ) {
    return { strategy: "rolling" };
  }
  if (target.memoryGb >= ROLLING_MIN_MEMORY_GB) return { strategy: "rolling" };
  const mb = Math.round(target.memoryGb * 1024);
  // The own-server option records a placeholder when inspection could not read the memory.
  const why =
    mb < 100
      ? "OpsCrew could not read how much memory the server has"
      : `the server has ${mb} MB of memory, too little for two copies of the app`;
  return {
    strategy: "recreate",
    reason: `Each deploy stops the old version before the new one starts, because ${why}. ${RECREATE_PAUSE}`,
  };
}

type PlanDeploy = Pick<DeployPlan, "target" | "deploy" | "storage"> & {
  app?: Pick<DeployPlan["app"], "single">;
};

/** The server a plan runs on: the provider, and a cloud server's type. */
function serverOf({ target }: PlanDeploy): string {
  return isCloudTarget(target) ? `${target.provider}/${target.serverType}` : target.provider;
}

/** The plan a later design or a move makes, as far as its snapshots before each release need it. */
type SnapshotPlan = Pick<DeployPlan, "services"> & {
  target: Pick<DeployPlan["target"], "provider">;
};

/** Whether OpsCrew can stop a service for the snapshot before a release on `target`. */
function stopsForCopies({ provider }: SnapshotPlan["target"]): boolean {
  return onOneServer(provider) || provider === "localhost";
}

/**
 * Why `plan` refuses the service `name` among those a snapshot stops (`deploy.snapshotStop`,
 * `snapshots.schedule.stop`); undefined when it can have it.
 */
function notStoppable(plan: SnapshotPlan, name: string): string | undefined {
  const service = plan.services.find((candidate) => candidate.name === name);
  if (service === undefined) return "the plan has no such service now";
  if (!service.enabled) return "that service is turned off";
  return ONLINE_SNAPSHOT_KINDS.some((kind) => kind === service.kind)
    ? `a snapshot copies ${service.kind} while it runs`
    : undefined;
}

/**
 * Of `names`, the services a snapshot stops, those `plan` can have: all of them go where no service
 * stops for a copy, and an empty list, the user's choice of no service, stays.
 */
function keptStops(plan: SnapshotPlan, names: readonly string[] | undefined): string[] | undefined {
  if (names === undefined || (names.length > 0 && !stopsForCopies(plan.target))) return undefined;
  return names.filter((name) => notStoppable(plan, name) === undefined);
}

/**
 * What a new design or a move says when `plan` can't keep the `names` of `setting`: those left out,
 * each with its reason, and with none left what `each` snapshot leaves out. Undefined when all stay.
 */
function stopsNote(
  plan: SnapshotPlan,
  setting: string,
  names: readonly string[],
  each: string,
): string | undefined {
  if (names.length === 0) return undefined;
  const kept = keptStops(plan, names);
  if (kept === undefined) {
    const { provider } = plan.target;
    const where = isManagedCloudProvider(provider)
      ? officialPluginSpec(provider).displayName
      : targetName(provider);
    return `${setting} (${listText(names)}) is left out: OpsCrew stops no service for a copy on ${where}.`;
  }
  const gone = names.flatMap((name) => {
    const why = notStoppable(plan, name);
    return why === undefined ? [] : [`${name} (${why})`];
  });
  if (gone.length === 0) return undefined;
  const none =
    kept.length === 0 ? `, so ${each} leaves out every service that must stop for a copy` : "";
  return `Took ${listText(gone)} out of ${setting}, which is [${kept.join(", ")}] now${none}.`;
}

/**
 * The user's snapshot settings of `deploy` (`snapshots`, `keepSnapshots`, `snapshotStop`) that
 * `plan` can have, those that are set. `snapshotStop` loses the names `plan` refuses, and all of it
 * goes where no service stops for a copy, so that the default holds again on a later server; an
 * empty one is the user's choice of no service and stays ({@link snapshotStopNote} says what went).
 * None in the user's cluster, where `deploy.snapshots` depends on the plan's off-site copies:
 * `withDesignedSnapshots` keeps it.
 */
export function snapshotSettings(
  plan: SnapshotPlan,
  deploy: DeployPlan["deploy"],
): Pick<DeployPlan["deploy"], "snapshots" | "keepSnapshots" | "snapshotStop"> {
  const { snapshots, keepSnapshots } = deploy;
  if (plan.target.provider === "kubernetes") return {};
  const snapshotStop = keptStops(plan, deploy.snapshotStop);
  return {
    ...(snapshots === undefined ? {} : { snapshots }),
    ...(keepSnapshots === undefined ? {} : { keepSnapshots }),
    ...(snapshotStop === undefined ? {} : { snapshotStop }),
  };
}

/** What a new design or a move says when `plan` can't keep the names of `deploy.snapshotStop`. */
export function snapshotStopNote(
  plan: SnapshotPlan,
  deploy: DeployPlan["deploy"],
): string | undefined {
  return stopsNote(
    plan,
    "deploy.snapshotStop",
    deploy.snapshotStop ?? [],
    "each release's snapshot",
  );
}

type SnapshotSchedule = NonNullable<DeployPlan["snapshots"]>["schedule"];

/** `schedule` with the services of `stop` (the user's, for each scheduled snapshot) `plan` can have. */
export function withScheduleStops<T extends NonNullable<SnapshotSchedule>>(
  plan: SnapshotPlan,
  schedule: T,
  stop: readonly string[] | undefined,
): T {
  const { stop: _stop, ...rest } = schedule;
  const kept = keptStops(plan, stop);
  return { ...rest, ...(kept === undefined ? {} : { stop: kept }) } as T;
}

/** What a new design or a move says when `plan` can't keep the names of `snapshots.schedule.stop`. */
export function scheduleStopsNote(
  plan: SnapshotPlan,
  schedule: SnapshotSchedule,
): string | undefined {
  return stopsNote(plan, "snapshots.schedule.stop", schedule?.stop ?? [], "a scheduled snapshot");
}

/**
 * The user's `deploy.healthTimeoutSeconds` (#617) on `target`, where OpsCrew waits for a container: a
 * server, this computer or a Portainer. A plan of any other target refuses it.
 */
export function keptHealthTimeout(
  { provider }: Pick<DeployPlan["target"], "provider">,
  { healthTimeoutSeconds }: DeployPlan["deploy"],
): Pick<DeployPlan["deploy"], "healthTimeoutSeconds"> {
  const waits = onOneServer(provider) || provider === "localhost" || provider === "portainer";
  return waits && healthTimeoutSeconds !== undefined ? { healthTimeoutSeconds } : {};
}

/**
 * The user's `deploy.releaseTimeoutMinutes` (#664) where the plan's target and Git host take one,
 * no more than they hold: a move to another of them must not end in a plan that is refused.
 */
export function keptReleaseTimeout(
  plan: Parameters<typeof mostReleaseMinutes>[0],
  deploy: DeployPlan["deploy"],
): Pick<DeployPlan["deploy"], "releaseTimeoutMinutes"> {
  const { releaseTimeoutMinutes } = deploy;
  const most = mostReleaseMinutes({ deploy, ...plan })?.minutes;
  return most === undefined || releaseTimeoutMinutes === undefined
    ? {}
    : { releaseTimeoutMinutes: Math.min(releaseTimeoutMinutes, most) };
}

/**
 * What a new design or a move says when `next` can't keep the plan's `deploy.releaseTimeoutMinutes`
 * as it was (`before`): the lower number, or that it is left out. Undefined when it stays.
 */
export function releaseTimeoutNote(
  before: DeployPlan["deploy"],
  next: Parameters<typeof mostReleaseMinutes>[0],
): string | undefined {
  const minutes = before.releaseTimeoutMinutes;
  if (minutes === undefined) return undefined;
  const most = mostReleaseMinutes({ deploy: before, ...next });
  if (most === undefined) {
    const { provider } = next.target;
    const leftOut = `deploy.releaseTimeoutMinutes (${minutes}) is left out: it can't be set on`;
    return isManagedCloudProvider(provider)
      ? `${leftOut} ${officialPluginSpec(provider).displayName}. A release command always has 30 minutes there.`
      : `${leftOut} ${targetName(provider)}.`;
  }
  return minutes <= most.minutes
    ? undefined
    : `deploy.releaseTimeoutMinutes is ${most.minutes} now, no longer ${minutes}: that is the most the release command can have ${most.why}.`;
}

/** What design says of `deploy.releaseTimeoutMinutes`; undefined without a release command too. */
export function releaseTimeoutSentence({
  app,
  deploy,
}: Pick<DeployPlan, "app" | "deploy">): string | undefined {
  const minutes = deploy.releaseTimeoutMinutes;
  if (minutes === undefined || app.releaseCommand === undefined) return undefined;
  return `The release command has up to ${minutes} minutes (deploy.releaseTimeoutMinutes); then it is stopped and the new version isn't started.`;
}

/**
 * What design says of `deploy.healthTimeoutSeconds`: how long a new version may take, and on a
 * recreate that visitors wait as long, longer than an edge does. An app without a web process
 * (`healthCheck`) has no visitors, and LinuxGSM's game has two limits (#650). Undefined without it.
 */
export function healthTimeoutSentence(
  deploy: DeployPlan["deploy"],
  healthCheck?: DeployPlan["app"]["healthCheck"],
): string | undefined {
  const { healthTimeoutSeconds: seconds, strategy } = deploy;
  if (seconds === undefined) return undefined;
  if (healthCheck?.kind === "linuxgsm") {
    const longest = healthCheck.installSeconds ?? LINUXGSM_INSTALL_SECONDS_DEFAULT;
    return `A new version's game may be down for up to ${seconds} seconds in all while LinuxGSM does nothing about it (deploy.healthTimeoutSeconds). With LinuxGSM's installs and updates, a deploy waits at most ${longest} seconds in all (app.healthCheck.installSeconds).`;
  }
  const wait = `A new version has up to ${seconds} seconds to pass its health check (deploy.healthTimeoutSeconds)`;
  if (healthCheck !== undefined) return `${wait}.`;
  return strategy === "recreate"
    ? `${wait}. Each deploy stops the old version first, so visitors may wait that long, and an edge in front of the app gives up sooner: Cloudflare shows an error after 100 seconds.`
    : `${wait}; the running version serves visitors until then.`;
}

/**
 * The new plan's deploy settings on a later design: the previous drain time and snapshot settings,
 * and the previous strategy when the user changed it, that is when it differs from the fresh one
 * on the same server (the user's own server counts as the same one whatever its memory). A
 * recreate with the reason design wrote is design's own and gives way to the fresh strategy. A
 * Portainer without a Swarm, an app on SQLite and one with `app.single` always recreate.
 */
export function keptDeploy(
  fresh: PlanDeploy & SnapshotPlan,
  previous: PlanDeploy,
): DeployPlan["deploy"] {
  const before = previous.deploy;
  const designWrote = before.strategy === "recreate" && before.reason !== undefined;
  const userStrategy =
    (fresh.target.provider !== "portainer" || onSwarm(fresh)) &&
    fresh.storage?.sqlite === undefined &&
    fresh.app?.single === undefined &&
    !designWrote &&
    serverOf(fresh) === serverOf(previous) &&
    before.strategy !== fresh.deploy.strategy;
  const snapshots = snapshotSettings(fresh, before);
  return userStrategy
    ? { strategy: before.strategy, drainSeconds: before.drainSeconds, ...snapshots }
    : { ...fresh.deploy, drainSeconds: before.drainSeconds, ...snapshots };
}

/**
 * What design says about the plan's deploy strategy: the user's choice when it differs from what
 * design chose (`designed`), else {@link ROLLING_NOTE} or the reason for recreating.
 */
export function deploySentence(
  deploy: DeployPlan["deploy"],
  designed: Pick<DeployPlan["deploy"], "strategy" | "reason">,
): string {
  if (deploy.strategy !== designed.strategy) {
    return `You chose ${deploy.strategy} in opscrew/plan.yaml (deploy.strategy).`;
  }
  // Design gives every recreate its reason.
  return deploy.strategy === "rolling" ? ROLLING_NOTE : (designed.reason ?? "");
}
