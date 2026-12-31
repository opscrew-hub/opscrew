/**
 * How a deploy to the user's own Docker Swarm goes on, and what it says when it doesn't (#619): each
 * stack file is sent only once what the one before it started is done. The data services and their
 * one-time setups come first, then the release command, then the app's new version; a failure
 * before that last one leaves the version that runs as it is.
 */
import {
  type SwarmServiceState,
  type SwarmStageName,
  type SwarmTask,
  swarmOvertaken,
  swarmTaskLogs,
} from "@opscrew/connector-ssh-host";
import type { Clock, RemoteExec, Reporter } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, withoutCutFirstLines } from "@opscrew/core";
import {
  COMPANION_FOLDERS_SERVICE,
  commandHealthWaitSeconds,
  companionWaitSeconds,
  POSTGRES_OWNER,
  releaseCompanionsStay,
  releaseLimitMinutes,
  releaseUnfinished,
  releaseVariables,
  SWARM_RELEASE_SERVICE,
  type SwarmStages,
  swarmBeforeMinutes,
  swarmInitService,
  swarmOneShots,
  swarmReleaseCompanions,
} from "@opscrew/iac-templates";
import { companionsOf, type DeployPlan } from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { SWARM_UPDATES } from "./swarm";

const POLL_MS = 5_000;
/** How long the release command may wait for its image and a node, before its own limit starts. */
const RELEASE_START_MINUTES = 15;
/** How long a release command that is stopped may take to be gone. */
const STOP_MINUTES = 2;
/** How long the app's services may take to run and pass their health checks. */
const HEALTHY_MINUTES = 10;
/**
 * How long Swarm may take to replace one of a service's copies: the new one starts, passes its
 * first health check and is watched, then come the 10 seconds before the next one.
 */
const COPY_SECONDS = 60;

/** The most copies one service of `plan`'s stack has, which Swarm replaces one after another. */
function mostCopies(plan: DeployPlan): number {
  return Math.max(
    plan.app.replicas ?? 1,
    ...plan.processes.workers.filter(({ enabled }) => enabled).map(({ count }) => count),
  );
}

/** How long a new copy of the app may take to start, as its health check gives it. */
function appStartSeconds(plan: DeployPlan): number {
  const check = plan.app.healthCheck;
  const { healthTimeoutSeconds = 0 } = plan.deploy;
  return check?.kind === "command"
    ? commandHealthWaitSeconds(check, healthTimeoutSeconds)
    : healthTimeoutSeconds;
}

/**
 * How long Swarm may take to replace `copies` copies of the app or a worker of `plan`, as many as
 * its service with the most has: each {@link COPY_SECONDS} and the time it may take to start.
 */
function replaceSeconds(plan: DeployPlan, copies: number): number {
  return copies * (COPY_SECONDS + appStartSeconds(plan));
}

/** The minutes until Swarm has replaced every copy of the app and its workers. */
export function swarmReplaceMinutes(plan: DeployPlan): number {
  return Math.ceil(replaceSeconds(plan, mostCopies(plan)) / 60);
}

/**
 * How long to wait for `plan`'s services after a deploy or a step of a rotation: on top comes the
 * longest that one of them may take, whether `deploy.healthTimeoutSeconds`, the start period and
 * tries of a check of the app's own (`app.healthCheck`) or a companion's. It counts twice, since
 * Swarm goes back to the version before only once the new one failed, and that version has to pass
 * its check again. Then each further copy, as {@link swarmReplaceMinutes} counts it.
 */
export function swarmHealthyMinutes(plan: DeployPlan): number {
  const longest = Math.max(
    appStartSeconds(plan),
    companionsOf(plan).length === 0 ? 0 : companionWaitSeconds(plan),
  );
  const further = replaceSeconds(plan, mostCopies(plan) - 1);
  return HEALTHY_MINUTES + Math.ceil((2 * longest + further) / 60);
}

/**
 * For how many looks in a row the same tasks have to run before the app counts as deployed: 30
 * seconds, as on a server. Without a health check a task runs as soon as its container starts, also
 * when it ends right after and starts again forever.
 */
const STEADY_POLLS = 6;
/** An update Swarm paused is given a minute: its next try may still succeed. */
const PAUSED_POLLS = 12;
/** How many of a failed task's last lines are shown. */
const OUTPUT_LINES = 60;

/** What waiting on a stack's services needs, on the user's own Swarm and one in Portainer. */
export interface SwarmWait<S extends SwarmServiceState = SwarmServiceState> {
  /** `opscrew-<app>`. */
  stack: string;
  clock: Clock;
  sleep: (ms: number) => Promise<void>;
  /** How the stack's services do now; `undefined` when the manager gave no whole answer. */
  state: () => Promise<S[] | undefined>;
}

/** What the stages of a deploy need: {@link SwarmWait} on a manager reached over SSH. */
export interface SwarmWatch extends SwarmWait {
  remote: RemoteExec;
  /** Takes known secrets out of a command's output. */
  redact: (text: string) => string;
}

/** The highest run any service of the stack has had, 0 without one. */
export function lastSwarmRun(services: ReadonlyMap<string, ReadonlyMap<string, string>>): number {
  const runs = [...services.values()].map((env) => Number(env.get("OPSCREW_RUN") ?? 0));
  return Math.max(0, ...runs.filter(Number.isSafeInteger));
}

/**
 * Asks for the stack's state every few seconds until `look` answers, at most `minutes`; undefined
 * when time is up. A read that fails is only asked again: SSH may drop during a long command.
 */
async function waitFor<T>(
  watch: SwarmWait,
  minutes: number,
  look: (services: Map<string, SwarmServiceState>) => T | undefined | Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = watch.clock.now().getTime() + minutes * 60_000;
  const polls = Math.ceil((minutes * 60_000) / POLL_MS);
  for (let poll = 0; poll <= polls; poll += 1) {
    if (poll > 0) await watch.sleep(POLL_MS);
    const state = await watch.state().catch(() => undefined);
    if (state !== undefined) {
      const answer = await look(
        new Map(state.map((service) => [service.name.slice(watch.stack.length + 1), service])),
      );
      if (answer !== undefined) return answer;
    }
    if (watch.clock.now().getTime() > deadline) break;
  }
  return undefined;
}

/** Swarm's states of a task that hasn't ended. */
const LIVE = [
  "new",
  "pending",
  "assigned",
  "accepted",
  "ready",
  "preparing",
  "starting",
  "running",
];

/** The task of this deploy of the one-shot `service` that ended, or undefined while none did. */
function ended(service: SwarmServiceState): SwarmTask | undefined {
  return service.tasks.find((task) => task.current && !LIVE.includes(task.state));
}

/** The tasks of `service` that run its present settings, healthy where it has a health check. */
function runningTasks(service: SwarmServiceState): SwarmTask[] {
  return service.tasks.filter((task) => task.current && task.state === "running");
}

/** Whether every copy `service` should have runs its present settings and is healthy. */
function healthy(service: SwarmServiceState): boolean {
  if (service.update === "updating" || service.update === "rollback_started") return false;
  return runningTasks(service).length >= service.replicas;
}

/** What Docker last said of `service`'s tasks, when it said anything. */
function lastError(service: SwarmServiceState | undefined): string {
  const error = service?.tasks.find((task) => task.error !== undefined)?.error;
  return error === undefined ? "" : ` Docker says: ${error.replace(/\.$/, "")}.`;
}

/** Why the services `names` don't all run, one sentence each. */
function notHealthy(
  names: readonly string[],
  services: ReadonlyMap<string, SwarmServiceState>,
): string {
  return names
    .flatMap((name) => {
      const service = services.get(name);
      if (service === undefined) return [`${name} isn't on the Swarm.`];
      const said = SWARM_UPDATES[service.update ?? ""];
      if (healthy(service) && (said === undefined || service.update === "paused")) return [];
      const what =
        service.update === "updating" || said === undefined
          ? "didn't start, or didn't pass its health check, in time"
          : said;
      const back =
        service.update !== "rollback_completed"
          ? ""
          : healthy(service)
            ? " That version runs now."
            : " That version doesn't run either.";
      return [`${name}: ${what}.${lastError(service)}${back}`];
    })
    .join(" ");
}

/**
 * Waits until every one of `names` runs its present settings on each of its copies, healthy where it
 * has a health check, and with `steady` the same tasks for 30 seconds. Answers what is wrong, or
 * undefined when all is well. Swarm going back to the version before ends the wait at once.
 */
export async function waitSwarmHealthy(
  watch: SwarmWait,
  names: readonly string[],
  minutes: number,
  steady = false,
  /** Those of `names` this wait changes nothing of: how their last update went doesn't matter. */
  kept: readonly string[] = [],
): Promise<string | undefined> {
  let paused = 0;
  const polls = steady ? STEADY_POLLS : 0;
  /** Which tasks each service runs, and at how many looks in a row it was the same ones. */
  const same = new Map<string, { tasks: string; looks: number }>();
  let last: ReadonlyMap<string, SwarmServiceState> = new Map();
  const answer = await waitFor(watch, minutes + (polls * POLL_MS) / 60_000, (all) => {
    const services = new Map(all);
    for (const name of kept) {
      const service = services.get(name);
      if (service?.update === undefined) continue;
      const { update: _update, ...running } = service;
      services.set(name, running);
    }
    last = services;
    for (const name of names) {
      const service = services.get(name);
      const up = service !== undefined && healthy(service);
      const tasks = up
        ? runningTasks(service)
            .map(({ id }) => id)
            .sort()
            .join(" ")
        : "";
      const before = same.get(name);
      const looks = !up ? -1 : before?.tasks === tasks ? before.looks + 1 : 0;
      same.set(name, { tasks, looks });
    }
    const states = names.map((name) => services.get(name));
    const back = states.some(
      (service) =>
        service?.update === "rollback_completed" || service?.update === "rollback_paused",
    );
    if (back) return "failed";
    if ([...same.values()].every(({ looks }) => looks >= polls)) return "healthy";
    paused = states.some((service) => service?.update === "paused") ? paused + 1 : 0;
    return paused >= PAUSED_POLLS ? "failed" : undefined;
  });
  if (answer === "healthy") return undefined;
  const restarts = names.flatMap((name) => {
    const service = last.get(name);
    if (service === undefined || (same.get(name)?.looks ?? 0) >= polls) return [];
    return [
      `${name}: its container starts, but doesn't stay up for 30 seconds.${lastError(service)}`,
    ];
  });
  return (
    notHealthy(names, last) ||
    restarts.join(" ") ||
    "OpsCrew couldn't read the stack's state from the Swarm manager, so it doesn't know whether it runs."
  );
}

/**
 * Runs `attempt` at each look at which the service `name` has a container on its present settings,
 * `healthy` or still starting, until it answers true. Answers what is wrong once `minutes` are up,
 * or undefined when all is well. How the service's last update went doesn't matter.
 */
export async function waitInSwarmService(
  watch: SwarmWait,
  name: string,
  minutes: number,
  attempt: (healthy: boolean) => Promise<boolean>,
): Promise<string | undefined> {
  let last: ReadonlyMap<string, SwarmServiceState> = new Map();
  const done = await waitFor<true>(watch, minutes, async (services) => {
    const found = services.get(name);
    if (found === undefined) return undefined;
    const { update: _update, ...service } = found;
    last = new Map([[name, service]]);
    const up = healthy(service);
    const starts = service.tasks.some((task) => task.current && task.state === "starting");
    return (up || starts) && (await attempt(up)) ? true : undefined;
  });
  return done === true ? undefined : notHealthy([name], last);
}

/**
 * Waits until no task of earlier settings of the services `names` is left, which
 * {@link waitSwarmHealthy} says nothing of: Swarm starts the new copies before the old ones have
 * ended. Answers the services that still have one after `minutes`.
 */
export async function waitSwarmReplaced(
  watch: SwarmWait,
  names: readonly string[],
  minutes: number,
): Promise<string[]> {
  let left = [...names];
  await waitFor(watch, minutes, (services) => {
    left = names.filter((name) =>
      services.get(name)?.tasks.some((task) => !task.current && LIVE.includes(task.state)),
    );
    return left.length === 0 ? true : undefined;
  });
  return left;
}

/** Sends one stack file of the approved plan. */
export type SendSwarmStage = (stage: SwarmStageName) => Promise<void>;

/** The last lines `task` wrote, redacted, to end an error's message with. */
async function outputOf(watch: SwarmWatch, task: SwarmTask): Promise<string> {
  // Two more than are shown: a line the tail starts inside is left out.
  const asked = OUTPUT_LINES + 2;
  const read = await swarmTaskLogs(watch.remote, task.id, asked).catch(() => "");
  const text = withoutCutFirstLines(read, asked).slice(-OUTPUT_LINES).join("\n");
  return text === "" ? "" : `\n\nIts last lines:\n${watch.redact(text)}`;
}

/** What stays true for the app that runs when a stage fails before the new version starts. */
function unchanged(replacing: boolean): string {
  return replacing
    ? "The new version was not started, and the previous one keeps serving."
    : "The app was not started.";
}

/** How the last run of each service that `plan`'s stack runs once went. */
export function oneShotResults(
  plan: DeployPlan,
  stack: string,
  state: readonly SwarmServiceState[],
): { name: string; ok: boolean; text: string }[] {
  return swarmOneShots(plan).flatMap((name): { name: string; ok: boolean; text: string }[] => {
    const service = state.find((one) => one.name === `${stack}_${name}`);
    if (service === undefined) return [];
    const task = ended(service);
    const what =
      name === SWARM_RELEASE_SERVICE ? "the release command's service" : "the one-time setup";
    if (task === undefined)
      return [{ name, ok: true, text: `${name}: ${what} is running or waiting` }];
    if (task.state === "complete") return [{ name, ok: true, text: `${name}: ${what} is done` }];
    const why = task.exitCode ? `exit code ${task.exitCode}` : (task.error ?? task.state);
    return [{ name, ok: false, text: `${name}: ${what} failed (${why})` }];
  });
}

/**
 * What the approval says of the stages before `app`'s new version, one line each. The same for the
 * user's own Swarm and one in Portainer.
 */
export function stageWords(app: DeployPlan): string[] {
  const setups = swarmOneShots(app).filter((name) => name !== SWARM_RELEASE_SERVICE);
  const command = app.app.releaseCommand;
  const companions = swarmReleaseCompanions(app);
  const owner = Object.keys(releaseVariables(app, () => "")).length > 0;
  return [
    `- the data services run with this plan's settings${setups.length === 0 ? "" : `, and their one-time setup runs (${setups.join(", ")}): safe to repeat`}.`,
    ...(companions.length === 0
      ? []
      : [
          `- the companions the release command needs (${companions.join(", ")}) start when they are missing or stopped. One that runs already is changed only after the command.`,
        ]),
    ...(command === undefined
      ? []
      : [
          `- the release command \`${command}\` runs once in the new image${owner ? `, with the login that owns the database (${POSTGRES_OWNER}), which the app never gets` : ""}. It is stopped after ${releaseLimitMinutes(app)} minutes.`,
        ]),
  ];
}

/** What stays on the Swarm when `release` could not be put back to rest. */
const LEFT_THERE =
  "OpsCrew could not put the service `release` back to rest, so it keeps its login to the database until the next deploy.";
const AT_WORK = `${LEFT_THERE} The command may still run.`;

/** How the user stops it then. */
const stopRelease = (stack: string) =>
  `Stop it on the Swarm manager: \`docker service scale ${stack}_${SWARM_RELEASE_SERVICE}=0\`.`;

/**
 * The stages before the app's new version. Each is sent through `send`, which holds the approved
 * plan. Returns once the new version may start.
 * @throws OpsCrewError `COMMAND_FAILED` naming what failed, with its output, when it may not;
 * `PHASE_PRECONDITION` when another deploy took over.
 */
export async function runSwarmStages(
  watch: SwarmWatch,
  plan: DeployPlan,
  o: {
    stages: SwarmStages;
    /** This deploy's run, which its one-shots carry. */
    run: string;
    /** Whether a version of the app runs already. */
    replacing: boolean;
    rerun: string;
    send: SendSwarmStage;
    reporter: Pick<Reporter, "step" | "warn">;
  },
): Promise<void> {
  const oneShots = swarmOneShots(plan);
  const setups = oneShots.filter((name) => name !== SWARM_RELEASE_SERVICE);
  const { services } = parseYaml(o.stages.before) as { services: Record<string, unknown> };
  const data = Object.keys(services).filter(
    (name) => !oneShots.includes(name) && name !== COMPANION_FOLDERS_SERVICE,
  );
  const companions = companionsOf(plan).filter(({ name }) =>
    swarmReleaseCompanions(plan).includes(name),
  );
  // Those a version uses, which this stage leaves as they are.
  const inUse = companions.map(({ name }) => name).filter((name) => !data.includes(name));
  const waited = [...data, ...inUse];
  const minutes = swarmBeforeMinutes(plan);
  const kept = unchanged(o.replacing);

  if (data.length > 0) {
    o.reporter.step(
      `Updating ${listText(data)}${setups.length === 0 ? "" : ", then the one-time setup"}`,
    );
  }
  await o.send("before");
  const trouble =
    waited.length === 0
      ? undefined
      : await waitSwarmHealthy(
          watch,
          waited,
          minutes,
          // Without a health check, one that ends right after each start would pass at a glance.
          companions.some(({ healthCheck }) => healthCheck === undefined),
          inUse,
        );
  if (trouble !== undefined) {
    throw new OpsCrewError("COMMAND_FAILED", `${trouble} ${kept}`, {
      hint: `\`opscrew logs --service <name>\` shows its lines. Then run \`${o.rerun}\` again.${
        inUse.length === 0
          ? ""
          : ` A companion that ran before (${inUse.join(", ")}) is changed only after the release command. When this version brings its fix, stop it first on the Swarm manager (\`docker service scale ${watch.stack}_${inUse[0]}=0\`): the next deploy then starts it with its new settings.`
      }`,
    });
  }
  for (const name of setups) {
    const service = plan.services.find((one) => swarmInitService(one.name) === name)?.name ?? name;
    const done = await waitFor(watch, minutes, (all) => {
      const setup = all.get(name);
      if (setup === undefined) return undefined;
      return setup.run === o.run ? ended(setup) : "overtaken";
    });
    if (done === "overtaken") throw swarmOvertaken(o.rerun);
    if (done?.state === "complete") continue;
    const why =
      done === undefined
        ? `didn't finish within ${minutes} minutes`
        : `failed${done.error === undefined ? "" : ` (${done.error})`}`;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The one-time setup of ${service} ${why}. ${kept}${done === undefined ? "" : await outputOf(watch, done)}`,
      {
        hint: `Fix what it names, then run \`${o.rerun}\` again: the setup is safe to repeat. \`opscrew logs --service ${name}\` shows all its lines.`,
      },
    );
  }

  const command = plan.app.releaseCommand;
  if (o.stages.release === undefined || command === undefined) return;
  const limit = releaseLimitMinutes(plan);
  o.reporter.step(`Running the release command \`${command}\` (at most ${limit} minutes)`);
  // The idle `release` stops a command that still runs, and holds no password.
  const rest = () =>
    o.send("before").then(
      () => true,
      () => false,
    );
  try {
    await o.send("release");
  } catch (error) {
    // Refused before it changed anything, or cut with the command perhaps started.
    if (error instanceof OpsCrewError && error.code === "PHASE_PRECONDITION") throw error;
    const rests = await rest();
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not start the release command \`${command}\`, or lost the connection while it did. ${errorText(error)} ${kept} ${
        rests
          ? "If the command had started, it was stopped: a migration may have made some of its changes already."
          : AT_WORK
      }`,
      {
        hint: `${rests ? "" : `${stopRelease(watch.stack)} `}\`opscrew logs --service ${SWARM_RELEASE_SERVICE}\` shows whether it started. Then run \`${o.rerun}\` again.`,
      },
    );
  }
  /** The task of `release`, which has the command or is `idle`: any other is another deploy's. */
  const release = (minutes: number, over: (task: SwarmTask) => boolean, idle = false) =>
    waitFor(watch, minutes, (all) => {
      const service = all.get(SWARM_RELEASE_SERVICE);
      if (service === undefined) return undefined;
      if (service.run !== o.run || service.release !== (idle ? "skip" : "run")) return "overtaken";
      return ended(service) ?? service.tasks.find((task) => task.current && over(task));
    });
  const started = await release(RELEASE_START_MINUTES, ({ state }) => state === "running");
  const result =
    started !== undefined && started !== "overtaken" && started.state === "running"
      ? await release(limit, () => false)
      : started;
  if (result === "overtaken") throw swarmOvertaken(o.rerun);
  if (result?.state === "complete") return;

  const output = result === undefined ? "" : await outputOf(watch, result);
  const sent = await rest();
  // Swarm starts the idle one only once the command is gone.
  const stopped =
    sent &&
    (result !== undefined || (await release(STOP_MINUTES, () => false, true)) !== undefined);
  const what =
    result !== undefined
      ? `The release command \`${command}\` failed${
          result.exitCode === undefined || result.exitCode === 0
            ? result.error === undefined
              ? ""
              : ` (${result.error})`
            : ` with exit code ${result.exitCode}`
        }.`
      : started === undefined
        ? `The release command \`${command}\` didn't start within ${RELEASE_START_MINUTES} minutes.`
        : releaseUnfinished(`The release command \`${command}\``, limit, stopped);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${what} ${kept} A migration that stopped partway may have made some of its changes already.${sent ? "" : ` ${result === undefined ? AT_WORK : LEFT_THERE}`}${releaseCompanionsStay(plan)}${output}`,
    {
      hint: `${sent || result !== undefined ? "" : `${stopRelease(watch.stack)} `}\`opscrew logs --service ${SWARM_RELEASE_SERVICE}\` shows all its lines. Fix it, push, and run \`${o.rerun}\` once the workflow has built the image.`,
    },
  );
}
