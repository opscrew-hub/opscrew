/**
 * Feature 079 (T7904): `opscrew start`, `opscrew stop` and `opscrew restart` on a standalone
 * Portainer target through Portainer's stack API (`stopStack` / `startStack` / `getStack`).
 */
import { type DockerContainer, dockerClient } from "@opscrew/connector-docker";
import {
  answerLost,
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type PortainerClient,
} from "@opscrew/connector-portainer";
import { durationText, errorText, listText, OpsCrewError, realSleep } from "@opscrew/core";
import {
  portainerSnapshotsVolume,
  portainerStackName,
  portainerTarget,
  RUNNING_IMAGE_FILE,
  snapshotParts,
} from "@opscrew/iac-templates";
import { parse } from "yaml";
import { z } from "zod";
import { NOTHING_CHANGED } from "../promote/shared";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { portainerClientFor } from "../shared";
import {
  appContainers,
  box,
  isUp,
  noteChange,
  outOfDate,
  type PortainerPlace,
  partlyChanged,
  readStopped,
  rememberStop,
  type StoppedByUs,
  saveStopped,
  stackContainers,
  stackGuarded,
} from "../snapshot/portainer";
import type { SnapshotRun } from "../snapshot/run";
import {
  type AppControlVerb,
  appControlHash,
  appControlRequest,
  hashListed,
  type PlannedContainer,
} from "./plan";
import { type AppControlServices, makeAppControlRunId } from "./servers";

const PORTAINER_WAIT_TIMEOUT_MS = 10 * 60_000;
const PORTAINER_POLL_INTERVAL_MS = 2_000;

type PortainerStack = NonNullable<Awaited<ReturnType<PortainerClient["getStack"]>>>;

export interface PortainerControlResult {
  verb: AppControlVerb;
  changed: boolean;
  nothingToDo: boolean;
  summary: string;
  planHash?: string;
  servers: string[];
  checked: boolean;
  stackId: number;
}

/** The clock and the pause between two reads of a stack. */
interface Wait {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** A stop or a start of a stack that OpsCrew asked Portainer for. */
interface Asked {
  /** When it did: the wait's limit counts from here. */
  at: number;
  /** Portainer's answer was lost ({@link answerLost}), with the stack as it was before. */
  before?: PortainerStack;
}

/**
 * The stack now. `"open"` while an answer that was lost leaves open how the stop or start ended: the
 * stack still has the error from before it, or this read's answer was lost too. A new error is told
 * by its entry's time as well, as Portainer may start its entries anew with each stop or start.
 */
async function readStack(
  client: PortainerClient,
  stackId: number,
  { before }: Asked,
): Promise<PortainerStack | "open" | undefined> {
  let current: PortainerStack | undefined;
  try {
    current = await client.getStack(stackId);
  } catch (error) {
    if (before === undefined || !answerLost(error)) throw error;
    return "open";
  }
  return before?.status === 4 &&
    current?.status === 4 &&
    current.deploymentStatus.length === before.deploymentStatus.length &&
    current.deploymentStatus.at(-1)?.time === before.deploymentStatus.at(-1)?.time
    ? "open"
    : current;
}

async function waitForPortainerStop(
  client: PortainerClient,
  stackId: number,
  name: string,
  wait: Wait,
  asked: Asked,
): Promise<PortainerStack> {
  for (;;) {
    const read = await readStack(client, stackId, asked);
    if (read === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer removed the stack ${name} while stopping it.`,
        { hint: "Look at Portainer's Stacks view to confirm its state." },
      );
    }
    const current = read === "open" ? undefined : read;
    if (current?.status === 2) return current;
    if (current?.status === 4) {
      const msg = current.deploymentStatus.at(-1)?.message;
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer could not stop the stack ${name}: "${msg ?? "an error, without a reason"}".`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    const elapsed = wait.now() - asked.at;
    if (elapsed >= PORTAINER_WAIT_TIMEOUT_MS) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The stack ${name} is still not stopped after waiting in Portainer.`,
        { hint: "Check the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    await wait.sleep(Math.min(PORTAINER_POLL_INTERVAL_MS, PORTAINER_WAIT_TIMEOUT_MS - elapsed));
  }
}

/**
 * Waits for Portainer's startStack to reach status 1 (active), matching `waitForDeploy`'s start
 * rule: status 2 (stopped) and 3 (deploying) keep polling; 4 (error) fails with Portainer's
 * message and hint. `started` is Portainer's answer, `undefined` when it was lost.
 */
async function waitForPortainerStart(
  client: PortainerClient,
  stackId: number,
  started: PortainerStack | undefined,
  name: string,
  wait: Wait,
  asked: Asked,
): Promise<void> {
  let current = started;
  for (;;) {
    if (current?.status === 1) return;
    if (current?.status === 4) {
      const msg = current.deploymentStatus.at(-1)?.message;
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The stack ${name} did not start: Portainer reports "${msg ?? "an error, without a reason"}".`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    const elapsed = wait.now() - asked.at;
    if (elapsed >= PORTAINER_WAIT_TIMEOUT_MS) {
      const waited = durationText(PORTAINER_WAIT_TIMEOUT_MS);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        current === undefined || current.status === 2
          ? `The stack ${name} is still stopped ${waited} after OpsCrew started it.`
          : `The stack ${name} is still deploying after ${waited}.`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    await wait.sleep(Math.min(PORTAINER_POLL_INTERVAL_MS, PORTAINER_WAIT_TIMEOUT_MS - elapsed));
    const next = await readStack(client, stackId, asked);
    if (next === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer removed the stack ${name} while starting it.`,
        { hint: "Look at Portainer's logs, then try again." },
      );
    }
    if (next !== "open") current = next;
  }
}

async function resolveAppStack(
  client: PortainerClient,
  environmentId: number,
  stackName: string,
  recordedId: number | undefined,
): Promise<PortainerStack | undefined> {
  if (recordedId !== undefined) {
    const byId = await client.getStack(recordedId);
    if (byId !== undefined) return byId;
  }
  const all = await client.listStacks(environmentId);
  const found = all.find((s) => s.name === stackName);
  if (found === undefined) return undefined;
  return client.getStack(found.id);
}

/** What {@link longLived} reads of a stack file. */
const StackFileSchema = z.object({
  services: z.record(z.string(), z.object({ restart: z.string().optional() })),
});

/** The services of the stack file `text` that keep running, unlike its one-time steps. */
function longLived(text: string): Set<string> {
  const { services } = StackFileSchema.parse(parse(text));
  return new Set(
    Object.entries(services).flatMap(([name, { restart }]) =>
      restart === undefined || restart === "no" ? [] : [name],
    ),
  );
}

/**
 * After a start whose app the stack's own check kept from starting: notes the containers that
 * never ran as OpsCrew's to start, so the restore that brings the data back starts them. Only when
 * they are of the version that ran last: a newer one goes through the stack's own steps first (its
 * release), which a restore would skip. True when noted.
 */
async function noteHeld(
  place: PortainerPlace,
  stopped: StoppedByUs,
  containers: readonly DockerContainer[],
  stackFile: () => Promise<string>,
): Promise<boolean> {
  const read = await box(place, `cat ${RUNNING_IMAGE_FILE} 2> /dev/null; exit 0`, {
    readOnly: true,
  });
  const ran = read.stdout.trim();
  const [web] = appContainers(place.plan, containers);
  if (ran === "" || web === undefined || web.image !== ran) return false;
  const lasting = longLived(await stackFile());
  await rememberStop(
    place,
    stopped,
    containers.filter(
      (each) => each.state === "created" && lasting.has(each.labels[COMPOSE_SERVICE_LABEL] ?? ""),
    ),
  );
  return true;
}

/**
 * Starts, stops or restarts an app stack in a standalone Portainer target (US4, design 8, T7904).
 * While a restore's data is partly changed (#571), a restart is refused, and a start brings up a
 * stopped stack's databases only, for the restore: the stack's own check keeps the app, its workers
 * and cron down ({@link stackGuarded}); without that check it is refused too.
 */
export async function controlPortainerApp(
  run: SnapshotRun,
  options: {
    verb: AppControlVerb;
    service?: string;
    approved?: readonly string[];
    services?: AppControlServices;
  },
): Promise<PortainerControlResult> {
  const { deps, plan, environment, flags } = run;
  const { verb, service } = options;
  const services = options.services ?? {};

  if (service !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Portainer starts and stops a whole stack, so --service is not available on Portainer, nothing was changed. Run the command without --service.",
    );
  }

  const connection = await requirePortainerConnection(deps, plan);
  const client = portainerClientFor(deps, {
    connection,
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  const environmentId = portainerTarget(plan.target).environmentId;
  const stackName = portainerStackName(plan);
  const recordedId = connection.created.stacks.find((s) => s.role === "app")?.id;
  const stack = await resolveAppStack(client, environmentId, stackName, recordedId);
  if (stack === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The stack ${stackName} is not in Portainer yet. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\` to deploy it first.` },
    );
  }

  if (stack.status === 3) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Portainer is deploying the stack ${stack.name}; try again when it is done. ${NOTHING_CHANGED}`,
    );
  }

  // An app on a Docker Swarm is refused before this.
  const docker = dockerClient(client.dockerProxyTransport(environmentId, undefined));
  const rawContainers = await docker.listContainers([`${COMPOSE_PROJECT_LABEL}=${stack.name}`]);
  const containers: PlannedContainer[] = rawContainers.map((c) => ({
    id: c.id,
    service: c.labels[COMPOSE_SERVICE_LABEL] ?? c.name.replace(/^\//, ""),
    state: c.state,
    startedAt: "",
    image: c.image,
  }));

  // Data that a restore left partly changed (#571): the app must not start on it.
  const place: PortainerPlace = {
    docker,
    plan,
    stack: stack.name,
    volume: portainerSnapshotsVolume(plan),
    recorded: connection.created.volumes,
    flags,
    guarded: () => stackGuarded(client, plan, stack.name),
  };
  const stopped = await readStopped(place, rawContainers);
  const { parts } = stopped;
  // Read before the containers that tell it may go; written once this is approved.
  const settle = outOfDate(stopped);
  /** Why the app stays down in a start that brings up its databases only. */
  let held: string | undefined;
  if (parts.size > 0) {
    const { what, commands, older, keep } = partlyChanged(run, parts, stopped.services);
    // Portainer removes a stopped stack's containers, and a restore needs the databases'.
    const down = stack.status === 2;
    const guarded = await place.guarded();
    if (verb === "start" && down && guarded) {
      held = `${what} in your Portainer, so only the stack's databases and other services start: the stack's own check keeps the app, its workers and cron from starting until that data is back. Once this is done, run ${commands}.`;
      deps.reporter.warn(`${held} ${older} ${keep}`);
    } else if (verb !== "stop") {
      const back = `the data from just before that restore back: run ${commands}. ${older} ${keep}`;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${what} in your Portainer, so OpsCrew does not ${verb} the app on it. ${NOTHING_CHANGED}`,
        {
          hint: !down
            ? `Put ${back}`
            : guarded
              ? `Run \`opscrew start${flags}\`, which starts the stack's databases without the app, then put ${back}`
              : `A restore needs the stack's databases, and this stack has no check that keeps the app from starting with them, so the app will run on that data until the restore stops it. Start the stack in Portainer, then at once put ${back}`,
        },
      );
    } else if (!down) {
      deps.reporter.warn(
        `${what} in your Portainer. A restore needs the stack's databases, which Portainer removes when it stops the stack. ${guarded ? `\`opscrew start${flags}\` brings them up again without the app, or put that data back first` : "This stack has no check that keeps the app from starting with them again, so put that data back before you stop it"}: run ${commands}. ${older}`,
      );
    }
  }

  const runId = makeAppControlRunId(deps.env, services.randomHex);
  const planHash = appControlHash({
    verb,
    app: plan.app.name,
    environment,
    target: {
      provider: "portainer",
      stackId: stack.id,
      stackStatus: stack.status,
      ...(held === undefined ? {} : { held: [...parts.keys()] }),
    },
    servers: [{ name: stack.name, containers }],
  });

  // Check --approve hash before nothing-to-do so re-running Run 2 twice fails with PLAN_HASH_MISMATCH.
  if (
    options.approved !== undefined &&
    options.approved.length > 0 &&
    !hashListed(options.approved, planHash)
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The app changed since that plan was made (a deploy, a start, a stop or a restart), so ${NOTHING_CHANGED.toLowerCase()}`,
      { hint: `Run \`opscrew ${verb}${flags} --plan-only\` to make a new plan.` },
    );
  }

  if (verb === "stop" && stack.status === 2) {
    const summary = `The stack ${stack.name} in Portainer is already stopped.`;
    deps.reporter.info(summary);
    return {
      verb,
      changed: false,
      nothingToDo: true,
      summary,
      servers: [],
      checked: false,
      stackId: stack.id,
    };
  }

  if (verb === "start" && stack.status === 1) {
    const summary = `The stack ${stack.name} in Portainer is already running.`;
    deps.reporter.info(summary);
    return {
      verb,
      changed: false,
      nothingToDo: true,
      summary,
      servers: [],
      checked: false,
      stackId: stack.id,
    };
  }

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `plan app ${verb}`,
    target: `portainer stack ${stack.id}`,
    decision: "ask",
    detail: `env ${environment}; plan ${planHash}; run ${runId}`,
  });

  const request = appControlRequest({
    verb,
    app: plan.app.name,
    environment,
    planHash,
    servers: [{ name: stack.name, containers }],
    stack: { id: stack.id, name: stack.name, status: stack.status ?? 0 },
    ...(held === undefined ? {} : { held }),
  });
  const approval = await deps.approvals.request(request);
  if (!approval.approved) {
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: `${verb} app refused`,
      target: `portainer stack ${stack.id}`,
      decision: "deny",
      detail: `env ${environment}; plan ${planHash}; run ${runId}`,
    });
    const confirmFlag = verb === "stop" ? ` --confirm ${plan.app.name}` : "";
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The app was not ${verb === "stop" ? "stopped" : verb === "start" ? "started" : "restarted"}${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew ${verb}${flags}\` again and approve it, or pass --approve ${planHash}${confirmFlag} in a script (it works once).`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);

  const wait = {
    now: services.now ?? Date.now,
    sleep: services.sleep ?? realSleep,
  };

  /**
   * After a stop or a start whose answer was lost, which Portainer may still be working on: says that
   * OpsCrew goes by the stack's status. Any other failure ends it.
   */
  const goOn = (error: unknown, verb: "stop" | "start") => {
    if (!answerLost(error)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        deps.redactor.redact(
          `Portainer could not ${verb} stack ${stack.name}: ${errorText(error)}`,
        ),
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    deps.reporter.info(
      `Portainer's answer to that did not arrive (a proxy in front of it may give up sooner than Portainer needs), so OpsCrew watches the stack until it is done, for up to ${durationText(PORTAINER_WAIT_TIMEOUT_MS)}.`,
    );
  };

  /** The stack as it was before the next stop or start. */
  let before = stack;

  const doStop = async () => {
    deps.reporter.step(`Stopping Portainer stack ${stack.name}`);
    const asked: Asked = { at: wait.now() };
    try {
      await client.stopStack(stack.id, environmentId);
    } catch (error) {
      goOn(error, "stop");
      asked.before = before;
    }
    before = await waitForPortainerStop(client, stack.id, stack.name, wait, asked);
  };

  const doStart = async () => {
    deps.reporter.step(`Starting Portainer stack ${stack.name}`);
    const asked: Asked = { at: wait.now() };
    let started: PortainerStack | undefined;
    try {
      started = await client.startStack(stack.id, environmentId);
    } catch (error) {
      goOn(error, "start");
      asked.before = before;
    }
    await waitForPortainerStart(client, stack.id, started, stack.name, wait, asked);
  };

  /** A start whose app the stack's check keeps down: Portainer reports that as a failed start. */
  const doHeldStart = async (): Promise<string> => {
    const failed = await doStart().then(
      () => undefined,
      (error: unknown) => error,
    );
    const now = await stackContainers(place);
    const app = appContainers(plan, now);
    const ran = app.filter(isUp);
    if (ran.length > 0) {
      for (const { id } of ran) await docker.stopContainer(id);
      // That start was this one's own, and the stop too: nobody took the data as it is.
      for (const { id } of ran) stopped.containers.set(id, await docker.startedAt(id));
      await noteChange(place, stopped, now, [], "");
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The stack ${stack.name} started the app although its data is partly changed, so OpsCrew stopped the app again.`,
        { hint: `Put that data back: run ${partlyChanged(run, parts).commands}.` },
      );
    }
    // Compose made the app's containers and stopped before them: that is the check. Any other
    // failure is the stack's own.
    if (app.length === 0) {
      throw (
        failed ??
        new OpsCrewError("PROVIDER_ERROR", `Portainer started no container of ${stack.name}.`, {
          hint: "Look at the stack in Portainer (Stacks → the stack), then try again.",
        })
      );
    }
    const noted = await noteHeld(place, stopped, now, () => client.getStackFile(stack.id));
    const services = snapshotParts(plan).flatMap(({ name }) =>
      now.filter((each) => each.labels[COMPOSE_SERVICE_LABEL] === name),
    );
    const names = (of: readonly DockerContainer[]) =>
      listText([...new Set(of.map((each) => each.labels[COMPOSE_SERVICE_LABEL] ?? each.name))]);
    const off = services.filter((each) => !isUp(each));
    if (off.length > 0) {
      deps.reporter.warn(
        `${names(off)} did not start: partly changed files can be why. See the container's log in Portainer; the restore puts them back.`,
      );
    }
    const up = services.filter(isUp);
    const { commands } = partlyChanged(run, parts);
    return `${up.length === 0 ? "The stack has no database that runs" : `${names(up)} run${up.length === 1 ? "s" : ""}`}, and the app, its workers and cron stay down, as their data is still partly changed. Now run ${commands}${noted ? ": the app starts once all of it is back" : `, then \`opscrew restart${flags}\` to start the app`}. Portainer shows this start as failed ("snapshot didn't complete") until the next deploy or \`opscrew restart${flags}\`.`;
  };

  // Whatever starts goes by the mark on the data, now or at the next deploy, and a stop removes the
  // containers that tell whether somebody ran the app since.
  if (settle) await saveStopped(place, stopped);
  let outcome: string | undefined;
  if (verb === "stop") {
    await doStop();
  } else if (held !== undefined) {
    outcome = await doHeldStart();
  } else if (verb === "start") {
    await doStart();
  } else {
    if (stack.status !== 2) await doStop();
    await doStart();
  }

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `${verb} app in portainer`,
    target: `portainer stack ${stack.id}`,
    decision: "approved",
    detail: `env ${environment}; plan ${planHash}; run ${runId}`,
  });

  const past = verb === "stop" ? "Stopped" : verb === "start" ? "Started" : "Restarted";
  const summary = `${past} Portainer stack ${stack.name} (id ${stack.id}).${outcome === undefined ? "" : ` ${outcome}`}`;
  deps.reporter.success(summary);
  return {
    verb,
    changed: true,
    nothingToDo: false,
    summary,
    planHash,
    servers: [stack.name],
    checked: false,
    stackId: stack.id,
  };
}
