/**
 * The switch of a credential rotation on a Docker Swarm (#631), in the user's Portainer or on their
 * own Swarm. A Swarm replaces the copies of a service one after another while the others keep
 * serving, so one update of the whole stack would restart the services beside copies of the app
 * that still log in with the other value. The stack is therefore sent in rounds: first the
 * services that take a value only when they start, then the app with its workers and companions,
 * last the services that accept both values until they start again. A round is over once no copy
 * with earlier settings is left.
 */
import type { SwarmServiceState } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  SWARM_RELEASE_SERVICE,
  serviceRotation,
  serviceSpec,
  swarmDataServices,
  swarmOneShots,
} from "@opscrew/iac-templates";
import { type DeployPlan, type PlanService, postgresPooler } from "@opscrew/plan-schema";
import {
  type SwarmWait,
  swarmHealthyMinutes,
  waitInSwarmService,
  waitSwarmHealthy,
  waitSwarmReplaced,
} from "../own/swarm-stages";
import type { ServiceValues } from "./values";
import type { RotationValues, ValuePair } from "./values-pending";

/** A side of a rotation's values. */
export type Side = keyof ValuePair;

/** A stack's service as the switch reads it. */
export interface HeldServiceState extends SwarmServiceState {
  /** The names of the leaving values ({@link leavingValues}) its settings still hold. */
  holds: string[];
}

/** The parts of a stack a rotation changes, in the order they switch. */
type Part = "first" | "app" | "last";

/** The side of a rotation's values the app (its workers and companions too) and each service have. */
export interface StackSides {
  app: Side;
  services: Readonly<Record<string, Side>>;
}

/** One update of the stack: the values each part of it has once it is done. */
export interface SwitchRound {
  /** What it does, for the reporter and a failure. */
  what: string;
  /** The side the switch goes to. */
  to: Side;
  sides: Readonly<Record<Part, Side>>;
}

/**
 * When `service` starts again: before the app where a value counts only from the service's next
 * start (its own or its PgBouncer's), so the app's new copies can log in; after the app else, so
 * its old copies keep the value they log in with.
 */
export function startsBeforeApp(service: PlanService): boolean {
  return postgresPooler(service) || serviceRotation(service).secrets.some((s) => s.recreate);
}

function partOf(service: PlanService): "first" | "last" {
  return startsBeforeApp(service) ? "first" : "last";
}

/** The running services `values` rotates that switch in `part`. */
function rotatedIn(plan: DeployPlan, values: RotationValues, part: Part): string[] {
  return plan.services
    .filter((s) => s.enabled && values.services[s.name] !== undefined && partOf(s) === part)
    .map(({ name }) => name);
}

/**
 * The rounds that switch the stack of `plan` to the new side of `values`, or back to the old one
 * from its first `begun` rounds. Once an old value was `dropped`, the app goes last: a service that
 * started again with its old value takes the new one only from its next start on, and a new copy of
 * the app that can't log in to it makes Swarm put the app's settings back.
 */
export function switchRounds(
  plan: DeployPlan,
  values: RotationValues,
  to: Side,
  begun = 0,
  dropped = false,
): SwitchRound[] {
  const order: readonly Part[] = dropped ? ["first", "last", "app"] : ["first", "app", "last"];
  const parts = order.filter((part) => part === "app" || rotatedIn(plan, values, part).length > 0);
  const changed = to === "new" ? parts : parts.slice(0, begun);
  // A part no round changes counts as there already.
  const sides: Record<Part, Side> = { first: to, app: to, last: to };
  for (const part of changed) sides[part] = to === "new" ? "old" : "new";
  return changed.map((part) => {
    sides[part] = to;
    const services = listText(rotatedIn(plan, values, part));
    const what =
      part === "app"
        ? to === "new"
          ? "switching the app to the new values"
          : "switching the app back to the old values"
        : `starting ${services} again with the ${to} value`;
    return { what, to, sides: { ...sides } };
  });
}

/** What a rotation's `round` sends. */
export function roundSides(plan: DeployPlan, round: SwitchRound): StackSides {
  return {
    app: round.sides.app,
    services: Object.fromEntries(
      plan.services
        .filter((service) => service.enabled)
        .map((service) => [service.name, round.sides[partOf(service)]]),
    ),
  };
}

/**
 * What `round` sends where the stack may have either side: what it switches, and the rest as the
 * stack that `wait` looks at (for the values {@link leavingValues} names) has it now. For an undo,
 * the rotation may have stopped before the round that would have switched it: sent the new value
 * then, a service would start again and forget the old login that the undo has just added, while
 * the app's copies move back to it. When the new values are sent again, the app keeps those it has:
 * a worker or companion alone on the old ones gets the new ones again with the app's round.
 */
export async function presentSides(
  wait: SwarmWait<HeldServiceState>,
  plan: DeployPlan,
  round: SwitchRound,
): Promise<StackSides> {
  const { to } = round;
  const from: Side = to === "new" ? "old" : "new";
  const { app, services } = roundSides(plan, round);
  const running = await runningServices(wait, plan);
  const now = (name: string): Side => ((running.get(name)?.holds.length ?? 0) > 0 ? from : to);
  const data = swarmDataServices(plan);
  const left =
    to === "new"
      ? now("app") === from
      : [...running.keys()].some((name) => !data.includes(name) && now(name) === from);
  return {
    app: app === from && left ? from : to,
    services: Object.fromEntries(
      Object.entries(services).map(([name, side]) => [name, side === from ? now(name) : side]),
    ),
  };
}

/** Each running service's values on `sides`, from those of `values`. */
export function sideValues(
  sides: StackSides,
  values: Readonly<Record<Side, ServiceValues>>,
): ServiceValues {
  return Object.fromEntries(
    Object.entries(sides.services).map(([name, side]) => [name, values[side][name] ?? {}]),
  );
}

/**
 * The values a switch to `to` leaves, by a name that says whose each is. One that a value of the
 * other side contains is left out (a signing key kept beside the new one, as Laravel's
 * `APP_PREVIOUS_KEYS`): the app still holds it after the switch, as it should.
 */
export function leavingValues(values: RotationValues, to: Side): Record<string, string> {
  const from: Side = to === "new" ? "old" : "new";
  const pairs = [
    ...Object.entries(values.services).flatMap(([service, secrets]) =>
      Object.entries(secrets).map(([secret, pair]) => [`${service}'s ${secret}`, pair] as const),
    ),
    ...Object.entries(values.app ?? {}),
  ];
  const arriving = pairs.map(([, pair]) => pair[to]);
  return Object.fromEntries(
    pairs
      .map(([name, pair]) => [name, pair[from]] as const)
      .filter(([, value]) => value !== "" && !arriving.some((other) => other.includes(value))),
  );
}

/** The services of `plan`'s stack that keep running, by their names in the stack. */
async function runningServices(
  wait: SwarmWait<HeldServiceState>,
  plan: DeployPlan,
): Promise<Map<string, HeldServiceState>> {
  const state = await wait.state();
  if (state === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew couldn't read the state of the app's services from the Docker Swarm.",
      { hint: "Check that the Swarm's manager answers." },
    );
  }
  const once = swarmOneShots(plan);
  return new Map(
    state
      .map((service) => [service.name.slice(wait.stack.length + 1), service] as const)
      .filter(([name]) => !once.includes(name)),
  );
}

/**
 * Stops while the stack's service `release` holds the release command: the stack's next update
 * would run the command again.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything changes.
 */
export async function requireReleaseAtRest(wait: SwarmWait<HeldServiceState>): Promise<void> {
  const release = (await wait.state())?.find(
    ({ name }) => name === `${wait.stack}_${SWARM_RELEASE_SERVICE}`,
  );
  if (release?.release !== "run") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The app's last deploy on the Docker Swarm stopped at its release command, which a rotation would run again. Nothing was changed.",
    { hint: "Deploy the app first, so its release command ends, then run the command again." },
  );
}

/**
 * Stops when the app and its services don't run as their last deploy meant them to: a rotation
 * that goes wrong could not tell its own fault from theirs.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything changes.
 */
export async function requireSteadyStack(
  wait: SwarmWait<HeldServiceState>,
  plan: DeployPlan,
): Promise<void> {
  await requireReleaseAtRest(wait);
  const wrong = await waitSwarmHealthy(wait, [...(await runningServices(wait, plan)).keys()], 0);
  if (wrong === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app doesn't run on the Docker Swarm as its last deploy meant it to, so OpsCrew does not rotate yet. ${wrong} Nothing was changed.`,
    { hint: "Deploy a version that runs, then run the command again." },
  );
}

/**
 * Runs `exec`, a rotation's command in the data service `name`, once the service runs on its
 * present settings: a login changed in a container that Swarm is about to replace can end with it.
 * Answers its exit code, or undefined where `exec` found no container.
 *
 * A service whose data keeps its login may never get healthy before the command: once started
 * again between the change of that login and of its settings, its health check logs in with the
 * other value, until the command gives it the right one. So there the command also runs while the
 * service starts, again at each look until it passes: one that fails may only have come too early.
 * Any other service takes its login from its settings as it starts, over what a command changed
 * meanwhile, so its command waits until it is healthy.
 * @throws OpsCrewError `COMMAND_FAILED` when the service doesn't start.
 */
export async function runInService(
  wait: SwarmWait<HeldServiceState>,
  plan: DeployPlan,
  name: string,
  exec: () => Promise<number | undefined>,
): Promise<number | undefined> {
  const inData = plan.services.some(
    (service) => service.name === name && serviceSpec(service.kind).loginInData === true,
  );
  let exitCode: number | undefined;
  const wrong = await waitInSwarmService(wait, name, swarmHealthyMinutes(plan), async (healthy) => {
    if (!healthy && !inData) return false;
    exitCode = await exec();
    return healthy || exitCode === 0;
  });
  if (wrong === undefined) return exitCode;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not change the value of ${name} on the Docker Swarm. ${wrong}`,
    {
      hint: `Look at its logs (\`docker service logs ${wait.stack}_${name}\` on a manager) and fix what stops it.`,
    },
  );
}

/**
 * Waits until what `round` changed runs on it alone: every copy of each service is healthy on its
 * present settings for 30 seconds, no copy of earlier settings is left on any node, and none of
 * the services that switched holds a value it leaves. `resend` says how the stack is sent again
 * once Swarm went back to the settings before.
 * @throws OpsCrewError `COMMAND_FAILED` naming the services that didn't get there.
 */
export async function waitForRound(
  wait: SwarmWait<HeldServiceState>,
  plan: DeployPlan,
  round: SwitchRound,
  resend: string,
): Promise<void> {
  const data = swarmDataServices(plan);
  const switched = round.sides.app === round.to;
  const names = [...(await runningServices(wait, plan)).keys()].filter(
    (name) => switched || data.includes(name),
  );
  const minutes = swarmHealthyMinutes(plan);
  const wrong = await waitSwarmHealthy(wait, names, minutes, true);
  if (wrong !== undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Not every copy runs on the ${round.to} values. ${wrong}`,
      {
        hint: `Look at the logs of the services named (\`docker service logs ${wait.stack}_<service>\` on a manager) and fix what stops them. ${resend}`,
      },
    );
  }
  const left = await waitSwarmReplaced(wait, names, minutes);
  if (left.length > 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Copies of ${listText(left)} from before this step still run on the Docker Swarm, or on a node it can't reach, so OpsCrew keeps the values they log in with.`,
      {
        hint: `Find them with \`docker stack ps ${wait.stack}\` on a manager. Bring their node back, or once it is off for good remove it (\`docker node rm --force <node>\`).`,
      },
    );
  }
  const all = Object.values(round.sides).every((side) => side === round.to);
  const holding = [...(await runningServices(wait, plan))].filter(
    ([name, { holds }]) =>
      holds.length > 0 && names.includes(name) && (all || (switched && !data.includes(name))),
  );
  if (holding.length === 0) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${holding.map(([name, { holds }]) => `${name} still has ${listText(holds)} from before.`).join(" ")} The Docker Swarm runs it with other settings than OpsCrew sent.`,
    {
      hint: `Someone may have changed or rolled back the service meanwhile. ${resend}`,
    },
  );
}
