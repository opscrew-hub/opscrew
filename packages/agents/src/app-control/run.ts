/**
 * Feature 079 (T7903): orchestrates `opscrew start`, `opscrew stop` and `opscrew restart` across
 * cloud servers, the user's own servers, home servers, `localhost` and standalone Portainer.
 */
import {
  type AppControlFacts,
  type AppControlMarkerAction,
  applyAppControl,
  containersFingerprint,
  KEEPS_RESTARTING_HINT,
  MAILCOW_DIR,
  readAppControl,
  startedSinceStop,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { errorText, HOLD_STOPS, listText, OpsCrewError, parseHold } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  isManagedCloudTarget,
  readArtifact,
  releasedByUser,
  webProcessOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireUnlocked } from "../crypt";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate";
import { moveShell } from "../move/shells";
import { NOTHING_CHANGED } from "../promote/shared";
import { provisionedElsewhereHint, requireNoLeftPool } from "../shared";
import { closedRefusal } from "../shared/closed";
import { createdCopiesOf, stopCreatedCopies } from "../shared/created-copies";
import { holdWords } from "../shared/hold-unit";
import { refuseMailServer } from "../shared/mail-server";
import { hostView, isCloudHost } from "../shared/managed-cloud";
import { otherAppsOnServer } from "../shares/guard";
import { requireNoDeployOrMove, snapshotRun } from "../snapshot/run";
import { appHealth, unaskedApp } from "../snapshot/server";
import { controlCloudApp } from "./cloud";
import {
  type AppControlVerb,
  appControlHash,
  appControlRequest,
  appProcesses,
  hashListed,
  isDown,
  selection,
  steps,
  targetRefusal,
} from "./plan";
import { controlPortainerApp } from "./portainer";
import {
  type AppControlServices,
  appControlDockerShell,
  makeAppControlRunId,
  utcSecondNow,
} from "./servers";

/** Minimum controller script version that respects `.stopped` (bumped in T7907). */
const MIN_MARKER_AWARE_CONTROLLER_VERSION = 2;

export interface ControlAppOptions {
  verb: AppControlVerb;
  service?: string;
  /** `--approve <hash>` hashes passed by the CLI for non-interactive mismatch detection (FR-7905). */
  approved?: readonly string[];
  services?: AppControlServices;
}

export interface ControlAppResult {
  verb: AppControlVerb;
  changed: boolean;
  nothingToDo: boolean;
  summary: string;
  planHash?: string;
  servers: string[];
  checked: boolean;
  /** Present on Portainer runs. */
  stackId?: number;
}

function verbPast(verb: AppControlVerb): "stopped" | "started" | "restarted" {
  if (verb === "stop") return "stopped";
  if (verb === "start") return "started";
  return "restarted";
}

function verbPastCap(verb: AppControlVerb): "Stopped" | "Started" | "Restarted" {
  if (verb === "stop") return "Stopped";
  if (verb === "start") return "Started";
  return "Restarted";
}

function hasValidMarker(facts: AppControlFacts): boolean {
  return facts.marker !== undefined && facts.marker !== "unreadable";
}

function hasAnyMarker(facts: AppControlFacts): boolean {
  return facts.marker !== undefined;
}

/** Whether `service` (the whole app without one) can have copies on other servers. */
function scales(plan: DeployPlan, service: string | undefined): boolean {
  return (
    service === undefined ||
    service === APP_SERVER ||
    plan.processes.workers.some((worker) => worker.name === service)
  );
}

/**
 * Starts, stops or restarts an environment's app (or one service) through a single-use
 * SHA-256-approved plan (feature 079, T7903 & T7904).
 */
export async function controlApp(
  deps: PhaseDeps,
  options: ControlAppOptions,
): Promise<ControlAppResult> {
  const { verb, service } = options;
  const planned = await readArtifact("plan", deps.paths.files.plan);
  refuseMailServer(
    planned,
    `opscrew ${verb}`,
    "OpsCrew doesn't start or stop mailcow's containers",
    `On the server, run \`cd ${MAILCOW_DIR} && docker compose ${verb}\`.`,
  );
  // `snapshotRun` refuses a cluster too, in the words of a snapshot.
  const inCluster =
    planned.target.provider === "kubernetes" ? targetRefusal(planned, verb) : undefined;
  if (inCluster !== undefined) throw inCluster;
  const services = options.services ?? {};
  const run = await snapshotRun(deps, {
    ...(services.github !== undefined ? { github: services.github } : {}),
    ...(services.portainer?.client !== undefined
      ? { portainer: { client: services.portainer.client } }
      : {}),
  });
  // An EC2 host of ours is a server like the others, which goes by its plan's recorded apply.
  if (isCloudHost(run.plan)) run.plan = await hostView(deps, run.plan);
  const { plan, environment, flags } = run;
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew ${verb}${flags}`, { flags });

  const refused = targetRefusal(plan, verb, flags);
  if (refused !== undefined) throw refused;

  await requireNoDeployOrMove(run, `${verb} the app`);

  if (isManagedCloudTarget(plan.target) && !isCloudHost(plan)) return controlCloudApp(run, options);
  if (plan.target.provider === "portainer") {
    return controlPortainerApp(run, options);
  }

  const sel = selection(plan, verb, service);

  // The copies on servers created on demand, which only `app` reaches. A start does nothing for
  // them: the controller on `app` makes new ones when the load asks for them.
  const created = verb === "start" ? [] : createdCopiesOf(plan, service).map((copy) => copy.server);
  if (verb === "stop" && service !== undefined && created.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service} also runs on servers created on demand (${listText(created)}), so stopping it alone would not last: the autoscaler makes one again when the load asks for it. ${NOTHING_CHANGED}`,
      { hint: `Stop the whole app instead: \`opscrew stop${flags}\`.` },
    );
  }
  if (verb !== "start" && scales(plan, service)) {
    await requireNoLeftPool(deps, plan, {
      why: `it does not ${verb} ${service ?? "the app"}: copies there would go on ${verb === "stop" ? "running" : "as they are"}`,
      again: `opscrew ${verb}${service === undefined ? "" : ` --service ${service}`}${flags}`,
    });
  }

  // Inspect every server in selection plus APP_SERVER where the controller's lists may matter.
  const serversToRead = [...Object.keys(sel.byServer)];
  if (
    (sel.wholeApp || plan.scaling?.workerAutoscale !== undefined) &&
    !serversToRead.includes(APP_SERVER)
  ) {
    serversToRead.unshift(APP_SERVER);
  }

  const shells = new Map<string, RemoteExec>();
  const factsByServer = new Map<string, AppControlFacts>();

  for (const serverName of serversToRead) {
    let docker: RemoteExec;
    try {
      docker = await appControlDockerShell(deps, plan, serverName, services);
    } catch (error) {
      if (error instanceof OpsCrewError) throw error;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        deps.redactor.redact(
          `Could not reach server ${serverName}: ${errorText(error)}. ${NOTHING_CHANGED}`,
        ),
      );
    }
    shells.set(serverName, docker);
    if (serverName === APP_SERVER && (verb === "start" || verb === "restart")) {
      await requireUnlocked(plan, docker, {
        what: `${verb} the app`,
        environment,
        flags,
        midMove: true,
      });
    }
    let facts: AppControlFacts;
    try {
      facts = await readAppControl(docker, plan.app.name, { serverName });
    } catch (error) {
      const detail = errorText(error).replace(/\.$/, "");
      const prefix = `Could not read the app's containers on server ${serverName}`;
      const message = detail.startsWith(prefix)
        ? `${detail}. ${NOTHING_CHANGED}`
        : `${prefix}: ${detail}. ${NOTHING_CHANGED}`;
      throw new OpsCrewError("PHASE_PRECONDITION", deps.redactor.redact(message));
    }
    if (facts.locked) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A deploy or OpsCrew's controller is changing the app on server ${serverName} right now. ${NOTHING_CHANGED}`,
        { hint: "Wait for it to finish, then try again." },
      );
    }
    const hold = facts.held === undefined ? undefined : parseHold(facts.held);
    // The containers that are there may start under some holds: see core's table.
    if (hold !== undefined && (HOLD_STOPS[hold.by] as readonly string[]).includes("app-control")) {
      const { who, end } = await holdWords(deps, hold, flags, plan);
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${who} holds the app on server ${serverName}. ${NOTHING_CHANGED}`,
        { hint: end },
      );
    }
    if (facts.closed !== undefined) throw closedRefusal(`${verb} the app`, flags);
    factsByServer.set(serverName, facts);
  }

  const appFacts = factsByServer.get(APP_SERVER);
  // The owner of the app's folder there, as whom the created copies are brought along and stopped.
  const appShell =
    created.length === 0
      ? undefined
      : await moveShell(
          deps,
          plan,
          services.remote === undefined ? {} : { remote: services.remote },
          APP_SERVER,
        );

  // Plan Q5: refuse whole-app stop while a copy may run on a server made on demand that the plan
  // doesn't have any more, or while nothing says which there are.
  const poolServers = appFacts?.poolServers ?? [];
  if (
    sel.wholeApp &&
    verb === "stop" &&
    (poolServers === "unreadable" || (poolServers.length > 0 && created.length === 0))
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      poolServers === "unreadable"
        ? `OpsCrew can't read which servers on demand have a copy of the app (.controllers/pool.slots on ${APP_SERVER}), so stopping the app is refused. ${NOTHING_CHANGED}`
        : `The on-demand autoscaling pool has active copies (${listText(poolServers)}), so stopping the app is refused. ${NOTHING_CHANGED}`,
      {
        hint:
          poolServers === "unreadable"
            ? "Its program writes the file again within a few minutes: then try again. `npx opscrew status` says why if it doesn't."
            : `Take the pool out of the plan and run \`npx opscrew provision${flags}\`, which deletes its servers, or wait until none has a copy. Then try again.`,
      },
    );
  }

  const stepsPlan = steps(plan, verb, sel, {
    ...(appFacts?.activeCopies !== undefined ? { activeCopies: appFacts.activeCopies } : {}),
    ...(appFacts?.activeWorkers !== undefined ? { activeWorkers: appFacts.activeWorkers } : {}),
  });

  // Check for missing containers on start (or start/restart phase) BEFORE changing anything anywhere.
  if (verb === "start" || verb === "restart") {
    for (const action of stepsPlan.actions) {
      const facts = factsByServer.get(action.server);
      const presentServices = new Set((facts?.containers ?? []).map((c) => c.service));
      for (const step of action.steps) {
        if (step.verb !== "start" && step.verb !== "restart") continue;
        const missing = step.services.filter((svc) => !presentServices.has(svc));
        if (missing.length > 0) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `The app's containers on ${action.server} are gone (${listText(missing)}): ${releasedByUser(plan) ? `run \`opscrew release${flags}\`` : `run \`opscrew provision${flags}\` or push a commit`} to deploy them again. ${NOTHING_CHANGED}`,
          );
        }
      }
    }
  }

  // Detect nothing-to-do and marker-only stop edge cases.
  const involvedServers: string[] = [];
  for (const action of stepsPlan.actions) {
    if (!involvedServers.includes(action.server)) involvedServers.push(action.server);
  }

  const allSelectedRunning = involvedServers.every((serverName) => {
    const facts = factsByServer.get(serverName);
    const wanted = new Set(
      stepsPlan.actions
        .filter((a) => a.server === serverName)
        .flatMap((a) => a.steps.flatMap((s) => s.services)),
    );
    const bySvc = new Map<string, string[]>();
    for (const c of facts?.containers ?? []) {
      const arr = bySvc.get(c.service) ?? [];
      arr.push(c.state);
      bySvc.set(c.service, arr);
    }
    return [...wanted].every((svc) => {
      const states = bySvc.get(svc);
      return states !== undefined && states.length > 0 && states.every((st) => st === "running");
    });
  });

  const allSelectedStopped = involvedServers.every((serverName) => {
    const facts = factsByServer.get(serverName);
    const wanted = new Set(
      stepsPlan.actions
        .filter((a) => a.server === serverName)
        .flatMap((a) => a.steps.flatMap((s) => s.services)),
    );
    const containers = (facts?.containers ?? []).filter((c) => wanted.has(c.service));
    return containers.every((c) => isDown(c.state));
  });

  const anyMarkerPresent = involvedServers.some((s) => {
    const f = factsByServer.get(s);
    return f !== undefined && hasAnyMarker(f);
  });

  // The app ran after that stop, so its marker says nothing about why it is down now (#590).
  const outdated = (name: string, facts: AppControlFacts) =>
    startedSinceStop(facts, appProcesses(plan, name));

  const allHaveValidMarker = involvedServers.every((s) => {
    const f = factsByServer.get(s);
    return f !== undefined && hasValidMarker(f) && !outdated(s, f);
  });

  const markerState = (name: string): "absent" | "valid" | "invalid" => {
    const facts = factsByServer.get(name);
    if (facts === undefined || !hasAnyMarker(facts)) return "absent";
    return hasValidMarker(facts) && !(verb === "stop" && outdated(name, facts))
      ? "valid"
      : "invalid";
  };

  const planHash = appControlHash({
    verb,
    app: plan.app.name,
    environment,
    target: { provider: plan.target.provider },
    ...(service !== undefined ? { service } : {}),
    servers: involvedServers.map((name) => ({
      name,
      marker: markerState(name),
      containers: factsByServer.get(name)?.containers ?? [],
    })),
    ...(created.length > 0 ? { created } : {}),
  });

  // Non-interactive hash mismatch check before nothing-to-do and before asking (FR-7905, US3-4).
  if (
    options.approved !== undefined &&
    options.approved.length > 0 &&
    !hashListed(options.approved, planHash)
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The app changed since that plan was made (a deploy, a start, a stop or a restart), so ${NOTHING_CHANGED.toLowerCase()}`,
      {
        hint: `Run \`opscrew ${verb}${service === undefined ? "" : ` --service ${service}`}${flags} --plan-only\` to make a new plan.${verb === "stop" ? ` ${KEEPS_RESTARTING_HINT}` : ""}`,
      },
    );
  }

  if (verb === "start" && allSelectedRunning && (!sel.wholeApp || !anyMarkerPresent)) {
    const summary =
      service === undefined
        ? "The app is already running."
        : `Service ${service} is already running.`;
    deps.reporter.info(summary);
    return {
      verb,
      changed: false,
      nothingToDo: true,
      summary,
      servers: [],
      checked: false,
    };
  }

  if (verb === "stop" && allSelectedStopped && (!sel.wholeApp || allHaveValidMarker)) {
    const summary =
      service === undefined
        ? "The app is already stopped."
        : `Service ${service} is already stopped.`;
    deps.reporter.info(summary);
    return {
      verb,
      changed: false,
      nothingToDo: true,
      summary,
      servers: [],
      checked: false,
    };
  }

  const markerOnlyStop =
    verb === "stop" && sel.wholeApp && allSelectedStopped && !allHaveValidMarker;

  // Read other OpsCrew apps on shared APP_SERVER (best-effort; skipped on localhost).
  let otherAppsOnAppServer: string[] = [];
  if (plan.target.provider !== "localhost" && involvedServers.includes(APP_SERVER)) {
    const others = await otherAppsOnServer(
      deps,
      plan,
      services.otherApps === undefined ? {} : { services: services.otherApps },
    );
    if (others.reached) {
      otherAppsOnAppServer = [
        ...new Set([...others.apps.map((a) => a.app), ...others.unreadable]),
      ].sort();
    }
  }

  // Note older controllers that predate `.stopped` on a whole-app stop (design 6).
  const staleControllers: string[] = [];
  if (sel.wholeApp && verb === "stop" && appFacts !== undefined) {
    if (
      appFacts.controllers.autoscale !== undefined &&
      appFacts.controllers.autoscale < MIN_MARKER_AWARE_CONTROLLER_VERSION
    ) {
      staleControllers.push(`autoscale v${appFacts.controllers.autoscale}`);
    }
    if (
      appFacts.controllers.crashLoop !== undefined &&
      appFacts.controllers.crashLoop < MIN_MARKER_AWARE_CONTROLLER_VERSION
    ) {
      staleControllers.push(`crash-loop v${appFacts.controllers.crashLoop}`);
    }
  }

  const planServers = involvedServers.map((name) => ({
    name,
    containers: factsByServer.get(name)?.containers ?? [],
    ...(name === APP_SERVER && otherAppsOnAppServer.length > 0
      ? { otherApps: otherAppsOnAppServer }
      : {}),
  }));

  const runId = makeAppControlRunId(deps.env, services.randomHex);

  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `plan app ${verb}`,
    target: involvedServers.join(", "),
    decision: "ask",
    detail: `env ${environment}; services ${sel.services.join(",")}; plan ${planHash}; run ${runId}`,
  });

  const request = appControlRequest({
    verb,
    app: plan.app.name,
    environment,
    ...(service !== undefined ? { service } : {}),
    planHash,
    servers: planServers,
    ...(stepsPlan.parkedCopies.length > 0 ? { parkedCopies: stepsPlan.parkedCopies } : {}),
    ...(stepsPlan.parkedWorkers !== undefined ? { parkedWorkers: stepsPlan.parkedWorkers } : {}),
    ...(staleControllers.length > 0 ? { staleControllers } : {}),
    ...(markerOnlyStop ? { markerOnly: true } : {}),
    ...(created.length > 0 ? { created } : {}),
    ...(run.unseenDeploy === undefined ? {} : { unseenDeploy: run.unseenDeploy }),
  });

  const approval = await deps.approvals.request(request);
  if (!approval.approved) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `${verb} app refused`,
      target: involvedServers.join(", "),
      decision: "deny",
      detail: `env ${environment}; services ${sel.services.join(",")}; plan ${planHash}; run ${runId}`,
    });
    const svcFlag = service === undefined ? "" : ` --service ${service}`;
    const confirmFlag = verb === "stop" ? ` --confirm ${plan.app.name}` : "";
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The app was not ${verbPast(verb)}${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew ${verb}${svcFlag}${flags}\` again and approve it, or pass --approve ${planHash}${confirmFlag} in a script (it works once).`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);

  const stoppedAt = utcSecondNow(deps.clock);
  const isLocalhost = plan.target.provider === "localhost";
  const changedServers: string[] = [];

  /** The servers from action `from` on; a stop comes back to the app's server for its databases. */
  const notYetChanged = (from: number): string =>
    listText([
      ...new Set(
        stepsPlan.actions
          .slice(from)
          .map(({ server }) =>
            verb === "stop" && changedServers.includes(server) ? `the rest of ${server}` : server,
          ),
      ),
    ]);

  /** Has `app` stop the created copies. One it can't reach stops nothing here: `app` goes on with it. */
  const stopCreated = async (): Promise<void> => {
    if (appShell === undefined) return;
    const onApp = (command: string, o: RemoteRunOptions) => appShell.remote.run(command, o);
    const all = await stopCreatedCopies(deps, plan, onApp, {
      service,
      wait: services.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    });
    changedServers.push(...created);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "stop the copies on servers created on demand",
      target: created.join(", "),
      decision: "approved",
      detail: `env ${environment}; ${all ? "" : "not all of them; "}plan ${planHash}; run ${runId}`,
    });
  };
  // A new one the autoscaler makes meanwhile starts afresh, as a restart wants it.
  if (verb === "restart") await stopCreated();

  for (let i = 0; i < stepsPlan.actions.length; i++) {
    const action = stepsPlan.actions[i] as (typeof stepsPlan.actions)[number];
    const docker = shells.get(action.server);
    const initialFacts = factsByServer.get(action.server);
    if (docker === undefined || initialFacts === undefined) {
      throw new OpsCrewError("INTERNAL", `Missing host shell for server ${action.server}.`);
    }

    const actionSteps = markerOnlyStop ? [] : action.steps;
    let marker: AppControlMarkerAction = "keep";
    if (sel.wholeApp) {
      if (action.phase === "stop" && verb === "stop") {
        marker = { write: { stoppedAt, runId } };
      } else if (action.phase === "start" || action.phase === "restart") {
        marker = "remove";
      }
    }

    // An earlier action of this run stopped containers on this server (a restart's stop phase, or a
    // stop that leaves the databases for last), so read its fingerprint again, once the container ids
    // and images are still the approved ones.
    let expected = containersFingerprint(initialFacts.containers);
    if (changedServers.includes(action.server)) {
      const refreshed = await readAppControl(docker, plan.app.name, { serverName: action.server });
      const initialIds = initialFacts.containers.map((c) => `${c.id}|${c.image}`).sort();
      const refreshedIds = refreshed.containers.map((c) => `${c.id}|${c.image}`).sort();
      if (initialIds.join("\n") !== refreshedIds.join("\n")) {
        throw new OpsCrewError(
          "PLAN_HASH_MISMATCH",
          `The containers on ${action.server} changed before ${action.phase === "start" ? "starting them again" : "stopping the rest"}. Already changed: ${listText(changedServers)}. Not yet changed: ${notYetChanged(i)}.`,
          { hint: `Run \`opscrew ${verb}${flags}\` again: a new plan covers what is left.` },
        );
      }
      expected = containersFingerprint(refreshed.containers);
    }

    deps.reporter.step(
      `${action.phase === "stop" ? "Stopping" : action.phase === "start" ? "Starting" : "Restarting"} on server ${action.server}`,
    );

    try {
      await applyAppControl(docker, {
        app: plan.app.name,
        steps: actionSteps,
        expected,
        marker,
        localhost: isLocalhost,
        serverName: action.server,
      });
    } catch (error) {
      const baseErr =
        error instanceof OpsCrewError
          ? error
          : new OpsCrewError("COMMAND_FAILED", deps.redactor.redact(errorText(error)));
      if (changedServers.length > 0) {
        throw new OpsCrewError(
          baseErr.code,
          `${baseErr.message} Already changed: ${listText(changedServers)}. Not yet changed: ${notYetChanged(i)}.`,
          {
            hint: `Run \`opscrew ${verb}${service === undefined ? "" : ` --service ${service}`}${flags}\` again: a new plan covers what is left.`,
          },
        );
      }
      throw baseErr;
    }

    if (!changedServers.includes(action.server)) changedServers.push(action.server);

    const touchedServices = [...new Set(actionSteps.flatMap((s) => s.services))];
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `${action.phase} app on ${action.server}`,
      target: action.server,
      decision: "approved",
      detail: `env ${environment}; services ${touchedServices.length > 0 ? touchedServices.join(",") : "marker"}; plan ${planHash}; run ${runId}`,
    });
    // The app's marker is there, so none starts again; its databases still run for a last job.
    if (i === 0 && verb === "stop") await stopCreated();
  }

  // After a whole-app start or restart of a web app (non-localhost), check that it answers.
  const shouldCheckHealth =
    sel.wholeApp &&
    (verb === "start" || verb === "restart") &&
    webProcessOf(plan) !== undefined &&
    !isLocalhost;

  const subject =
    service === undefined
      ? `the app ${plan.app.name} in ${environment}`
      : `service ${service} of ${plan.app.name} in ${environment}`;

  if (!shouldCheckHealth) {
    const summary = `${verbPastCap(verb)} ${subject}.`;
    deps.reporter.success(summary);
    return {
      verb,
      changed: true,
      nothingToDo: false,
      summary,
      planHash,
      servers: changedServers,
      checked: false,
    };
  }

  deps.reporter.step("Checking that the app answers (up to 5 minutes)");
  const health = await appHealth(run, {
    ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
    ...(services.now !== undefined ? { now: services.now } : {}),
  });
  if (health === undefined) {
    const summary = `${verbPastCap(verb)} ${subject}, but OpsCrew does not know the server's address on this computer, so it did not check the app: ${provisionedElsewhereHint(`opscrew verify${flags}`)}.`;
    deps.reporter.warn(summary);
    return {
      verb,
      changed: true,
      nothingToDo: false,
      summary,
      planHash,
      servers: changedServers,
      checked: false,
    };
  }
  const unasked = unaskedApp(health);
  if (unasked !== undefined) {
    const summary = deps.redactor.redact(`${verbPastCap(verb)} ${subject}. ${unasked}`);
    deps.reporter.success(summary);
    return {
      verb,
      changed: true,
      nothingToDo: false,
      summary,
      planHash,
      servers: changedServers,
      checked: false,
    };
  }
  if (health.status !== "pass") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `${verbPastCap(verb)} ${subject}, but the app did not answer: ${health.message}`,
      ),
      {
        hint: deps.redactor.redact(
          health.remediation ?? `Run \`opscrew logs${flags}\` to see why the app did not answer.`,
        ),
      },
    );
  }

  const summary = deps.redactor.redact(
    `${verbPastCap(verb)} ${subject}, and the app answers: ${health.message}`,
  );
  deps.reporter.success(summary);
  return {
    verb,
    changed: true,
    nothingToDo: false,
    summary,
    planHash,
    servers: changedServers,
    checked: true,
  };
}
