/**
 * The app at the cloud it leaves, stopped and started again (feature 104, plan.md decision 10): by
 * the cloud's own calls, or on a server there that OpsCrew deploys to over SSH the way
 * `opscrew stop` and `opscrew start` do it, with their marker, so that everything else knows it as a
 * stopped app. What ran is noted on this computer before anything stops, and only that starts again.
 */
import {
  type AppControlFacts,
  applyAppControl,
  containersFingerprint,
  readAppControl,
} from "@opscrew/connector-ssh-host";
import type { ManagedRunningApp, RemoteExec } from "@opscrew/contracts";
import { describeHold, errorText, HOLD_STOPS, OpsCrewError, parseHold } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { type AppControlVerb, isDown, selection, steps } from "../app-control/plan";
import { appControlDockerShell, makeAppControlRunId, utcSecondNow } from "../app-control/servers";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { closedRefusal } from "../shared/closed";
import { holdUnit } from "../shared/hold-unit";
import { hostView, isCloudHost } from "../shared/managed-cloud";
import { olderPackage } from "../snapshot/cloud";
import { atCloud, type BackSide } from "./managed-back-side";
import {
  asPlanned,
  enabledJobs,
  enabledWorkers,
  noteStopped,
  ranSince,
  thisRun,
} from "./managed-rest";
import { cloudNameOf, noteMove, readMoveRecord } from "./managed-side";
import type { RetargetServices } from "./types";
import { audited, withoutAddresses } from "./window";

/** The longest a Lambda function may run, which its stop waits for. */
const LAMBDA_MINUTES = 15;

/** Said where the window is approved, for a cloud that takes long to stop an app. */
export function stopTakes(old: Pick<DeployPlan, "target">): string | undefined {
  if (!isManagedCloudTarget(old.target) || old.target.compute !== "lambda-web") return undefined;
  return `Stopping a Lambda function takes as long as its longest request may run, up to ${LAMBDA_MINUTES} minutes. That comes on top of the minutes above.`;
}

/** Docker on the server that a cloud's `ec2-compose` runs the app on. */
async function hostShell(
  deps: PhaseDeps,
  old: DeployPlan,
  services: Pick<RetargetServices, "remote">,
): Promise<{ docker: RemoteExec; facts: AppControlFacts }> {
  const { remote } = services;
  const docker = await appControlDockerShell(
    deps,
    await hostView(deps, old),
    APP_SERVER,
    remote === undefined ? {} : { remote },
  );
  return { docker, facts: await readAppControl(docker, old.app.name, { serverName: APP_SERVER }) };
}

/** Stops while something else has the app on that server, as `opscrew stop` does. */
async function requireFree(
  deps: PhaseDeps,
  old: DeployPlan,
  { locked, held, closed }: AppControlFacts,
): Promise<void> {
  const cloud = cloudNameOf(old.target.provider);
  if (locked) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A deploy or OpsCrew's controller is changing the app on ${cloud} right now. Nothing was changed.`,
      { hint: "Wait for it to finish, then run the same command again." },
    );
  }
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const hold = held === undefined ? undefined : parseHold(held);
  if (hold !== undefined && (HOLD_STOPS[hold.by] as readonly string[]).includes("app-control")) {
    const { who, end } = describeHold(hold, flags, holdUnit(old));
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${who} holds the app on ${cloud}. Nothing was changed.`,
      { hint: end },
    );
  }
  if (closed !== undefined) throw closedRefusal("move the app", flags);
}

/** Stops unless OpsCrew can stop the app at its cloud and nothing else has it: asked before a stop. */
export async function requireStoppable(
  deps: PhaseDeps,
  old: DeployPlan,
  services: Pick<RetargetServices, "remote">,
  connector: { readonly stopApp?: unknown },
): Promise<void> {
  if (!isCloudHost(old)) {
    if (connector.stopApp === undefined) throw olderPackage(old, "stop the app");
    return;
  }
  let facts: AppControlFacts;
  try {
    ({ facts } = await hostShell(deps, old, services));
  } catch (error) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `OpsCrew couldn't read the app's containers on its server on ${cloudNameOf(old.target.provider)}: ${errorText(error).replace(/\.$/, "")}. Nothing was changed.`,
      ),
      { hint: "Check that the server runs and answers SSH, then run the same command again." },
    );
  }
  await requireFree(deps, old, facts);
}

/** Stops or starts all of the app on that server, with `opscrew stop`'s own marker. */
async function controlHost(side: BackSide, verb: Extract<AppControlVerb, "start" | "stop">) {
  const { deps, old, base } = side;
  const { docker, facts } = await hostShell(deps, old, base.services);
  await requireFree(deps, old, facts);
  const plan = steps(old, verb, selection(old, verb), {});
  const services = plan.actions.flatMap((action) => action.steps.flatMap((one) => one.services));
  /** When each of the app's containers started, as Docker says it. */
  const starts = ({ containers }: AppControlFacts) =>
    Object.fromEntries(
      containers.flatMap(({ id, service, startedAt }) =>
        // Docker's word for one that was made and never started.
        services.includes(service) && !startedAt.startsWith("0001-") ? [[id, startedAt]] : [],
      ),
    );
  let ran: boolean | undefined;
  if (verb === "stop") {
    const { cloudStarts, stopped = {} } = await readMoveRecord(side);
    const down = facts.containers.every(({ state }) => isDown(state));
    ran = down ? ranSince(starts(facts), cloudStarts) : true;
    await noteMove(side, { cloudStarts: starts(facts) });
    // Nothing ran before the move stopped it, so nothing is the move's to start again.
    if (stopped.web === undefined && down) return ran;
    await noteStopped(side)({ web: { services: [...new Set(services)].join(",") } });
  }
  const run = { stoppedAt: utcSecondNow(deps.clock), runId: makeAppControlRunId(deps.env) };
  let expected = containersFingerprint(facts.containers);
  for (const [i, action] of plan.actions.entries()) {
    if (i > 0) {
      const now = await readAppControl(docker, old.app.name, { serverName: APP_SERVER });
      expected = containersFingerprint(now.containers);
    }
    await applyAppControl(docker, {
      app: old.app.name,
      steps: action.steps,
      expected,
      marker: verb === "stop" ? { write: run } : "remove",
      serverName: APP_SERVER,
    });
  }
  return ran;
}

/** The app as the cloud's calls take it. */
function runningApp(
  { deps, old }: BackSide,
  region: string,
): ManagedRunningApp & { readonly computeKind: string } {
  if (!isManagedCloudTarget(old.target)) throw new Error("The old side is no managed cloud.");
  return {
    region,
    appName: old.app.name,
    environment: deps.paths.environment,
    computeKind: old.target.compute,
    workers: enabledWorkers(old),
    jobs: enabledJobs(old),
  };
}

/** Why the app can't start at its cloud now, in words; `undefined` when it can. Changes nothing. */
export async function whyOldCantStart(side: BackSide): Promise<string | undefined> {
  const { base, cloud, deps, old } = side;
  try {
    if (isCloudHost(old)) {
      const { facts } = await hostShell(deps, old, base.services);
      return facts.containers.length > 0
        ? undefined
        : `the app's containers aren't on its server on ${cloud} any more`;
    }
    const { connector, region } = await atCloud(side);
    await connector.readStatus(runningApp(side, region));
    return undefined;
  } catch (error) {
    const clean = await withoutAddresses(base);
    const reason = deps.redactor.redact(clean(errorText(error))).replace(/\.$/, "");
    return `${cloud} doesn't answer (${reason})`;
  }
}

/**
 * Stops the app at its cloud, its workers and scheduled jobs included, and keeps what ran for {@link startOld}. Says whether
 * it ran since the last stop: a server there tells by its containers' own starts. Any other compute
 * shows only what runs now. One that is still stopped the way OpsCrew left it counts as not started:
 * pushes no longer deploy there, so only someone who started and stopped it by hand is missed.
 */
export async function stopOld(side: BackSide): Promise<boolean | undefined> {
  const { old } = side;
  if (isCloudHost(old)) return controlHost(side, "stop");
  const { connector, region } = await atCloud(side);
  if (connector.stopApp === undefined) throw olderPackage(old, "stop the app");
  const { stopped = {} } = await readMoveRecord(side);
  const again = thisRun(side).stopped.has("from");
  const known = again || Object.keys(stopped).length > 0;
  let ran: boolean | undefined = known ? false : undefined;
  const found = () => {
    ran = true;
  };
  await connector.stopApp({
    ...runningApp(side, region),
    ...(again ? { again } : {}),
    note: noteStopped(side, found),
  });
  return ran;
}

/** Whether somebody else stopped the app on its server at the cloud. */
async function stoppedByOthers({ base, deps, old }: BackSide): Promise<boolean> {
  if (!isCloudHost(old)) return false;
  const { facts } = await hostShell(deps, old, base.services);
  const web = facts.containers.filter(({ service }) => service === "app");
  return web.length > 0 && web.every(({ state }) => isDown(state));
}

/**
 * Starts at the cloud what OpsCrew stopped there, as it was. On a server there it also starts an app
 * that somebody else stopped; what another compute ran before that, nobody noted.
 */
export async function startOld(side: BackSide): Promise<void> {
  const { stopped = {} } = await readMoveRecord(side);
  if (Object.keys(stopped).length === 0 && !(await stoppedByOthers(side))) return;
  const { base, cloud, old } = side;
  base.deps.reporter.step(`Starting ${old.app.name} on ${cloud} again`);
  await audited(base, "start app", cloud, async () => {
    if (isCloudHost(old)) return controlHost(side, "start");
    const { connector, region } = await atCloud(side);
    if (connector.startApp === undefined) throw olderPackage(old, "start the app");
    const { workers, ...others } = stopped;
    await connector.startApp({
      ...runningApp(side, region),
      stopped: {
        ...others,
        ...(workers === undefined ? {} : { workers: asPlanned(old, workers) }),
      },
    });
  });
  await noteMove(side, { stopped: {} });
}
