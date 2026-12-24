/**
 * Feature 079 (T7904): `opscrew start`, `opscrew stop` and `opscrew restart` on a standalone
 * Portainer target through Portainer's stack API (`stopStack` / `startStack` / `getStack`).
 */
import { dockerClient } from "@opscrew/connector-docker";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type PortainerClient,
} from "@opscrew/connector-portainer";
import { durationText, errorText, OpsCrewError, realSleep } from "@opscrew/core";
import {
  portainerSnapshotsVolume,
  portainerStackName,
  portainerTarget,
} from "@opscrew/iac-templates";
import { NOTHING_CHANGED } from "../promote/shared";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { portainerClientFor } from "../shared";
import { partlyChanged, readStopped } from "../snapshot/portainer";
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

async function waitForPortainerStop(
  client: PortainerClient,
  stackId: number,
  name: string,
  wait: { now: () => number; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  const start = wait.now();
  for (;;) {
    const current = await client.getStack(stackId);
    if (current === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer removed the stack ${name} while stopping it.`,
        { hint: "Look at Portainer's Stacks view to confirm its state." },
      );
    }
    if (current.status === 2) return;
    if (current.status === 4) {
      const msg = current.deploymentStatus.at(-1)?.message;
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer could not stop the stack ${name}: "${msg ?? "an error, without a reason"}".`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    const elapsed = wait.now() - start;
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
 * message and hint.
 */
async function waitForPortainerStart(
  client: PortainerClient,
  started: PortainerStack,
  name: string,
  wait: { now: () => number; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  const start = wait.now();
  let current: PortainerStack = started;
  for (;;) {
    if (current.status === 1) return;
    if (current.status === 4) {
      const msg = current.deploymentStatus.at(-1)?.message;
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The stack ${name} did not start: Portainer reports "${msg ?? "an error, without a reason"}".`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    const elapsed = wait.now() - start;
    if (elapsed >= PORTAINER_WAIT_TIMEOUT_MS) {
      const waited = durationText(PORTAINER_WAIT_TIMEOUT_MS);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        current.status === 2
          ? `The stack ${name} is still stopped ${waited} after OpsCrew started it.`
          : `The stack ${name} is still deploying after ${waited}.`,
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    await wait.sleep(Math.min(PORTAINER_POLL_INTERVAL_MS, PORTAINER_WAIT_TIMEOUT_MS - elapsed));
    const next = await client.getStack(started.id);
    if (next === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer removed the stack ${name} while starting it.`,
        { hint: "Look at Portainer's logs, then try again." },
      );
    }
    current = next;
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

/**
 * Starts, stops or restarts an app stack in a standalone Portainer target (US4, design 8, T7904).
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

  const docker = dockerClient(client.dockerProxyTransport(environmentId));
  const rawContainers = await docker.listContainers([`${COMPOSE_PROJECT_LABEL}=${stack.name}`]);
  const containers: PlannedContainer[] = rawContainers.map((c) => ({
    id: c.id,
    service: c.labels[COMPOSE_SERVICE_LABEL] ?? c.name.replace(/^\//, ""),
    state: c.state,
    startedAt: "",
    image: c.image,
  }));

  // Data that a restore left partly changed (#571): the app must not start on it.
  const { parts } = await readStopped(
    {
      docker,
      plan,
      stack: stack.name,
      volume: portainerSnapshotsVolume(plan),
      recorded: connection.created.volumes,
    },
    rawContainers,
  );
  if (parts.size > 0) {
    const { what, commands, older } = partlyChanged(run, parts);
    // Portainer removes a stopped stack's containers, and starts them only all together.
    const needs =
      "A restore needs the stack's databases, which Portainer removes when it stops the stack and starts only together with the app";
    if (verb !== "stop") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${what} in your Portainer, so OpsCrew does not ${verb} the app on it. ${NOTHING_CHANGED}`,
        {
          hint: `${stack.status === 2 ? `${needs}. So start the stack in Portainer yourself, stop the app's own containers there at once, and put` : "Put"} the data from just before that restore back: run ${commands}. ${older}`,
        },
      );
    }
    if (stack.status !== 2) {
      deps.reporter.warn(
        `${what} in your Portainer. ${needs}, so put that data back before you stop the stack: run ${commands}. ${older}`,
      );
    }
  }

  const runId = makeAppControlRunId(deps.env, services.randomHex);
  const planHash = appControlHash({
    verb,
    app: plan.app.name,
    environment,
    target: { provider: "portainer", stackId: stack.id, stackStatus: stack.status },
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

  const doStop = async () => {
    deps.reporter.step(`Stopping Portainer stack ${stack.name}`);
    try {
      await client.stopStack(stack.id, environmentId);
    } catch (error) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        deps.redactor.redact(`Portainer could not stop stack ${stack.name}: ${errorText(error)}`),
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    await waitForPortainerStop(client, stack.id, stack.name, wait);
  };

  const doStart = async () => {
    deps.reporter.step(`Starting Portainer stack ${stack.name}`);
    let started: PortainerStack;
    try {
      started = await client.startStack(stack.id, environmentId);
    } catch (error) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        deps.redactor.redact(`Portainer could not start stack ${stack.name}: ${errorText(error)}`),
        { hint: "Look at the stack in Portainer (Stacks → the stack), then try again." },
      );
    }
    await waitForPortainerStart(client, started, stack.name, wait);
  };

  if (verb === "stop") {
    await doStop();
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
  const summary = `${past} Portainer stack ${stack.name} (id ${stack.id}).`;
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
