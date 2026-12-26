/**
 * Where `logs` reads containers' lines, through the access `status` already uses (FR-1701,
 * FR-1703): a server OpsCrew created as `deploy` with the project's deploy key, the user's own
 * server through its pinned admin login, the user's Portainer through its API, and this computer's
 * Docker; an extra server (feature 018) through its own shell. Each lists a part's containers and
 * reads or follows one container's lines, read-only. On the app's server and this computer, it also
 * reads the files the deploy keeps in the app's folder (`logs --failed`).
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type ContainerLogLine, sinceAfter } from "@opscrew/connector-portainer";
import {
  followSwarmServiceLogs,
  inspectSwarmHost,
  readSwarmServiceLogs,
  swarmServiceName,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, type Redactor, redactOutput } from "@opscrew/core";
import { appDir, portainerTarget, shellQuote } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { appFolder } from "../localhost/services";
import { resolveOwnSwarmNode } from "../own/swarm";
import { readSwarmDataNode } from "../portainer/swarm";
import { previewServer } from "../previews/host";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import type { ProvisionServices } from "../provision/types";
import { appServerShell, portainerClientFor, serverAddress } from "../shared";
import { connectAndInspectOwnServer, connectOwnServer } from "../shared/own-server";
import { hasExtraServers } from "../shared/servers";
import { serverShell } from "../status/servers";
import {
  dockerLogLine,
  isContainerName,
  journalHelperCommand,
  journalLogLine,
  type LogsQuery,
  listArgs,
  logsArgs,
  remoteFollow,
  remoteRead,
} from "./commands";
import { isSwarmPlan, presentSwarmParts } from "./parts";

/** The fakes `logs` takes in tests. */
export type LogServices = Pick<
  ProvisionServices,
  "remote" | "own" | "portainer" | "sleep" | "cloudflare" | "sharedCloudflare" | "engine"
>;

/** The containers (or Swarm service) of one part of the app: its Compose project / stack and service. */
export interface ContainersOf {
  project: string;
  composeService: string;
  /** Human-readable description of the part (present on `LogPart`, used in Swarm errors). */
  what?: string;
  /** True for Swarm one-shot services (`release`, `<service>-init`). */
  oneShot?: true;
}

/** A place whose containers' or Swarm services' lines `logs` reads. */
export interface DockerLogs {
  /** Where the containers are: `on the server`, `in your Portainer`, `on this computer`. */
  where: string;
  /** The audit entry's target, never an address. */
  audit: string;
  /** How logs are retained here (replaces the default Compose sentence when set). */
  kept?: string;
  /** The containers (or Swarm service targets) of the part: checked names, or Portainer's ids. */
  containers(part: ContainersOf): Promise<string[]>;
  /** One container's or Swarm service's latest lines. */
  read(container: string, query: Omit<LogsQuery, "follow">): Promise<ContainerLogLine[]>;
  /** One container's or Swarm service's new lines, each to `push`, until `signal` aborts. */
  follow(
    container: string,
    query: Omit<LogsQuery, "follow">,
    push: (line: ContainerLogLine) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Retention explanation shown in the first line for Docker Swarm service logs. */
const SWARM_KEPT =
  "Swarm combines the service's tasks across all nodes, finished ones included, and each keeps up to 30 MB of logs.";

/** How often a follow asks Portainer for new lines (it buffers `follow=1`, spike result 7). */
const POLL_MS = 2_000;

/** Runs `docker <args>`, read-only: a read, or a follow sending each line to `onLine`. */
type DockerExec = (
  args: string[],
  options: {
    follow: boolean;
    onLine?: (stream: "stdout" | "stderr", line: string) => void;
    signal?: AbortSignal;
  },
) => Promise<CommandResult>;

/** The lines of a `docker logs --timestamps` result, both streams, by time. */
function resultLines(result: CommandResult): ContainerLogLine[] {
  const of = (stream: "stdout" | "stderr", text: string) =>
    text.split(/\r?\n/).flatMap((line) => dockerLogLine(stream, line) ?? []);
  return [...of("stdout", result.stdout), ...of("stderr", result.stderr)].sort(byTime);
}

/** Docker's timestamps are fixed-width UTC, so text order is time order. */
export function byTime(a: { time: string }, b: { time: string }): number {
  return a.time < b.time ? -1 : a.time > b.time ? 1 : 0;
}

/**
 * {@link DockerLogs} over `exec`, which runs the fixed commands; `failed` turns a failed one into
 * the error to show.
 */
function commandLogs(
  exec: DockerExec,
  words: Pick<DockerLogs, "where" | "audit">,
  failed: (result: CommandResult) => OpsCrewError,
): DockerLogs {
  return {
    ...words,
    async containers({ project, composeService }) {
      const result = await exec(listArgs(project, composeService), { follow: false });
      if (result.exitCode !== 0) throw failed(result);
      // A name Docker would not give is never used in a command.
      return result.stdout
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(isContainerName);
    },
    async read(container, query) {
      const result = await exec(logsArgs(container, query), { follow: false });
      if (result.exitCode !== 0) throw failed(result);
      return resultLines(result);
    },
    async follow(container, query, push, signal) {
      let result: CommandResult;
      try {
        result = await exec(logsArgs(container, { ...query, follow: true }), {
          follow: true,
          onLine: (stream, text) => {
            const line = dockerLogLine(stream, text);
            if (line !== undefined) push(line);
          },
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (result.exitCode !== 0 && !signal.aborted) throw failed(result);
    },
  };
}

/**
 * Docker's (or ssh's) own last words on stderr, redacted, for a failed command's message: never a
 * line the container logged, which carries Docker's timestamp.
 */
function dockerSaid(result: CommandResult, redactor: Redactor): string {
  const own = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && dockerLogLine("stderr", line) === undefined);
  const said =
    redactOutput(own.join("\n"), redactor.redact).split("\n").at(-1)?.slice(0, 300) ?? "";
  return said === "" ? "" : `: ${said}`;
}

/** The plain error of a server that does not answer over SSH. */
function noAnswer(server: string): OpsCrewError {
  return new OpsCrewError(
    "COMMAND_FAILED",
    `${server} did not answer over SSH, so OpsCrew could not read the app's logs.`,
    {
      hint: "Check that it is on, then run `opscrew verify`: it checks the app from the outside and says what fails.",
    },
  );
}

/**
 * A login to the app's server: its shell, whether it reads Docker and the app's folder through
 * passwordless sudo, and how `logs` names the place.
 */
interface SshAccess {
  remote: RemoteExec;
  sudo: boolean;
  /** True when the login is not root and must invoke the read-only journal helper via `sudo -n`. */
  journalSudo: boolean;
  words: Pick<DockerLogs, "where" | "audit"> & { server: string };
}

/** {@link DockerLogs} over SSH: `sudo` when the login reads Docker through passwordless sudo. */
function sshLogs(
  deps: Pick<PhaseDeps, "redactor">,
  { remote, sudo, words }: SshAccess,
): DockerLogs {
  const exec: DockerExec = (args, { follow, onLine, signal }) =>
    remote.run(follow ? remoteFollow(args, sudo) : remoteRead(args, sudo), {
      // A follow runs until it is stopped.
      timeoutMs: follow ? Number.POSITIVE_INFINITY : 60_000,
      ...(onLine === undefined ? {} : { onLine }),
      ...(signal === undefined ? {} : { signal }),
    });
  return commandLogs(exec, words, (result) =>
    // ssh's own failure: the server did not answer (or refused the login).
    result.exitCode === 255 || result.timedOut === true
      ? noAnswer(words.server)
      : new OpsCrewError(
          "COMMAND_FAILED",
          `Docker ${words.where} could not read the app's logs (exit code ${result.exitCode})${dockerSaid(result, deps.redactor)}.`,
          { hint: "Run `opscrew status` to see what runs there, then try again." },
        ),
  );
}

/**
 * A server OpsCrew created: as `deploy` with the project's deploy key and the pinned host key, at
 * the address OpsCrew keeps on this computer, as `status` reads it.
 */
async function cloudServerSsh(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
): Promise<SshAccess> {
  const address = await serverAddress(deps, plan);
  if (address === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew does not know the server's address on this computer, so it could not read the app's logs.",
      {
        hint: "Run the command on the computer that ran `opscrew provision` (the address is kept there, in .opscrew/server.json).",
      },
    );
  }
  const remote = await appServerShell(
    deps,
    plan,
    { host: address.ipv4, port: 22 },
    {
      ...(services.remote !== undefined ? { remote: services.remote } : {}),
      // A quiet follow keeps its connection through NAT, and notices a server that went away.
      keepAliveSeconds: 15,
    },
  );
  const named = hasExtraServers(plan);
  return {
    remote,
    sudo: false,
    journalSudo: true,
    words: {
      where: named ? `on server ${APP_SERVER}` : "on the server",
      audit: "server",
      server: named ? `Server ${APP_SERVER}` : "The server",
    },
  };
}

/**
 * An extra server (feature 018): through its shell (`serverShell`), as `deploy` on a server
 * OpsCrew created or through the recorded admin login on the user's own, reading Docker through
 * passwordless sudo when `serverShell`'s probe says that login needs it.
 */
async function extraServerLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: LogServices,
): Promise<DockerLogs> {
  // A quiet follow keeps its connection through NAT, and notices a server that went away.
  const { remote, sudo } = await serverShell(deps, plan, name, services, {
    keepAliveSeconds: 15,
  });
  return sshLogs(deps, {
    remote,
    sudo,
    journalSudo: sudo,
    words: { where: `on server ${name}`, audit: `server ${name}`, server: `Server ${name}` },
  });
}

/**
 * The user's own server: through its recorded admin login with the pinned host key, as `status`
 * connects (`connectAndInspectOwnServer`), reading Docker as root through passwordless sudo when
 * the login is not root.
 */
async function ownServerSsh(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
  hostKey: string | undefined,
): Promise<SshAccess> {
  let connected: Awaited<ReturnType<typeof connectAndInspectOwnServer>>;
  try {
    connected = await connectAndInspectOwnServer(deps, {
      hostKey,
      services: services.own,
      detail: "the app's logs",
    });
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "COMMAND_FAILED") {
      throw new OpsCrewError("COMMAND_FAILED", error.message, {
        hint: `${error.hint === undefined ? "" : `${error.hint} `}Then run \`opscrew verify\`: it checks the app from the outside and says what fails.`,
        cause: error,
      });
    }
    throw error;
  }
  const { session, facts } = connected;
  const named = hasExtraServers(plan);
  return {
    remote: session.remote,
    sudo: facts.privilege === "sudo",
    journalSudo: facts.privilege === "sudo",
    words: {
      where: named ? `on server ${APP_SERVER}` : "on your server",
      audit: "own server",
      server: named ? `Server ${APP_SERVER}` : "Your server",
    },
  };
}

/**
 * The user's Portainer: its Docker API with the confirmed certificate and `PORTAINER_API_KEY`. A
 * follow asks for the lines after the last one every 2 seconds (spike result 7).
 */
async function portainerLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
): Promise<DockerLogs> {
  const client = portainerClientFor(deps, {
    connection: await requirePortainerConnection(deps, plan),
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  const environmentId = portainerTarget(plan.target).environmentId;
  const sleep = (ms: number, signal: AbortSignal) =>
    services.sleep?.(ms) ?? delay(ms, undefined, { signal }).catch(() => undefined);
  return {
    where: "in your Portainer",
    audit: "portainer",
    async containers({ project, composeService }) {
      const stack = (await client.listContainers(environmentId)).filter(
        (container) => container.project === project,
      );
      if (stack.length === 0) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "Your Portainer shows this access token none of the app's containers: a standard user's token sees only that user's own stacks, and the app may not be deployed yet.",
          {
            hint: "Use an administrator's access token, or the token of the user who deployed the app's stack, as PORTAINER_API_KEY, then try again. `opscrew status` shows whether the app runs.",
          },
        );
      }
      return stack
        .filter((container) => container.service === composeService)
        .map((container) => container.id);
    },
    read: (container, query) => client.containerLogs(environmentId, container, query),
    async follow(container, query, push, signal) {
      // Without a line yet, from the second the lines were read.
      let since = query.since ?? String(Math.floor(deps.clock.now().getTime() / 1000));
      for (;;) {
        await sleep(POLL_MS, signal);
        if (signal.aborted) return;
        const lines = await client.containerLogs(environmentId, container, {
          tail: query.tail,
          since,
        });
        for (const line of lines) push(line);
        const last = lines.at(-1);
        if (last !== undefined) since = sinceAfter(last.time);
      }
    },
  };
}

/** This computer's Docker, through the phase's runner (no shell). */
function localLogs(deps: Pick<PhaseDeps, "runner" | "redactor">): DockerLogs {
  const exec: DockerExec = (args, { follow, onLine, signal }) =>
    deps.runner.run("docker", args, {
      timeoutMs: follow ? Number.POSITIVE_INFINITY : 60_000,
      ...(onLine === undefined ? {} : { onLine: (line, stream) => onLine(stream, line) }),
      ...(signal === undefined ? {} : { signal }),
    });
  return commandLogs(
    exec,
    { where: "on this computer", audit: "this computer" },
    (result) =>
      new OpsCrewError(
        "COMMAND_FAILED",
        `Docker on this computer could not read the app's logs (exit code ${result.exitCode})${dockerSaid(result, deps.redactor)}.`,
        { hint: "Check that Docker runs, then try again. `opscrew status` shows what runs." },
      ),
  );
}

/** Connects to the plan's cloud or own app server over SSH, or returns `undefined` for non-server targets. */
async function serverSsh(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
  hostKey: string | undefined,
): Promise<SshAccess | undefined> {
  // A preview environment on another environment's server: through that environment's login.
  const server = await previewServer(deps, plan);
  const { provider } = server.plan.target;
  if (isCloudProvider(provider)) {
    return cloudServerSsh(server.deps, server.plan, services);
  }
  if (provider === "own") {
    return ownServerSsh(server.deps, server.plan, services, hostKey);
  }
  return undefined;
}

/**
 * Plain-English error when a requested Swarm service is not in the app's stack right now,
 * listing the readable services of the stack that are present now.
 */
function missingSwarmService(
  plan: DeployPlan,
  part: ContainersOf,
  where: string,
  stackServiceNames: readonly string[],
): OpsCrewError {
  const what = part.what ?? part.composeService;
  const present = presentSwarmParts(plan, part.project, stackServiceNames);
  const message =
    stackServiceNames.length === 0
      ? `There is no Swarm service for ${what} ${where} right now (stack ${part.project} has no services there), so it has no lines.`
      : present.length > 0
        ? `There is no Swarm service for ${what} ${where} right now, so it has no lines. The services of ${part.project} there now are ${listText(present)}.`
        : `There is no Swarm service for ${what} ${where} right now, so it has no lines.`;
  const hint =
    part.oneShot === true
      ? "One-shot services (release, <service>-init) are only in the stack while a deploy runs or after one fails. `opscrew status` shows what runs."
      : "`opscrew status` shows what runs. A part starts with the app's next deploy.";
  return new OpsCrewError("PHASE_PRECONDITION", message, { hint });
}

/**
 * The user's own Docker Swarm manager over SSH (`target.provider === "own"`, `target.swarm: true`):
 * connects with the pinned host key, checks Swarm state and the recorded `.opscrew/own-swarm.json`
 * cluster and data-node pin (as `verify` / `drift` do), scopes strictly to stack `opscrew-<app>`,
 * and reads or follows one service via `docker service logs --raw --timestamps` (covering tasks on
 * all nodes, finished ones included).
 */
async function ownSwarmLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
  hostKey: string | undefined,
): Promise<DockerLogs> {
  let session: Awaited<ReturnType<typeof connectOwnServer>>;
  try {
    deps.reporter.step("Connecting to your server");
    session = await connectOwnServer(deps, { hostKey, services: services.own });
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "COMMAND_FAILED") {
      throw new OpsCrewError("COMMAND_FAILED", error.message, {
        hint: `${error.hint === undefined ? "" : `${error.hint} `}Then run \`opscrew verify\`: it checks the app from the outside and says what fails.`,
        cause: error,
      });
    }
    throw error;
  }
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager (read-only)",
    target: "own server",
    decision: "allow",
    detail: "the app's logs",
  });
  await resolveOwnSwarmNode(deps.paths, plan, facts, "opscrew logs");

  const stack = swarmStackName(plan.app.name);
  const failed = (result: CommandResult) =>
    result.exitCode === 255 || result.timedOut === true
      ? noAnswer("Your server")
      : new OpsCrewError(
          "COMMAND_FAILED",
          `Docker on your server could not read the app's logs (exit code ${result.exitCode})${dockerSaid(result, deps.redactor)}.`,
          { hint: "Run `opscrew status` to see what runs there, then try again." },
        );

  return {
    where: "on your server",
    audit: "own server",
    kept: SWARM_KEPT,
    async containers(part) {
      const stackServices = facts.services.filter((svc) => svc.stack === stack);
      const wanted = swarmServiceName(stack, part.composeService);
      if (!stackServices.some((svc) => svc.name === wanted)) {
        throw missingSwarmService(
          plan,
          part,
          "on your server",
          stackServices.map((svc) => svc.name),
        );
      }
      return [part.composeService];
    },
    async read(service, query) {
      const result = await readSwarmServiceLogs(session.remote, stack, service, query);
      if (result.exitCode !== 0) throw failed(result);
      return resultLines(result);
    },
    async follow(service, query, push, signal) {
      let result: CommandResult;
      try {
        result = await followSwarmServiceLogs(session.remote, stack, service, query, {
          onLine: (stream, text) => {
            const line = dockerLogLine(stream, text);
            if (line !== undefined) push(line);
          },
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (result.exitCode !== 0 && !signal.aborted) throw failed(result);
    },
  };
}

/**
 * A Docker Swarm environment in the user's Portainer (`target.provider === "portainer"`,
 * `target.swarm: true`): checks the Swarm manager and recorded `.opscrew/portainer-swarm.json` node
 * pin, lists services of stack `opscrew-<app>` only, and reads `/docker/services/{id}/logs`
 * (covering tasks across all nodes, finished ones included); a follow polls every 2 seconds.
 */
async function portainerSwarmLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: LogServices,
): Promise<DockerLogs> {
  const client = portainerClientFor(deps, {
    connection: await requirePortainerConnection(deps, plan),
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  const environmentId = portainerTarget(plan.target).environmentId;
  const info = await client.dockerInfo(environmentId);
  if (!info.swarmActive) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This app deploys to a Docker Swarm, but Portainer's environment is not an active Swarm now, so OpsCrew cannot read its Swarm service logs.",
      { hint: "Check the environment in Portainer, or run `opscrew status` to inspect it." },
    );
  }
  if (info.swarmControlAvailable === false) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Portainer's environment points to a Docker Swarm worker node, which cannot read Swarm service logs.",
      {
        hint: "Point Portainer's environment at a Swarm manager node, then run `opscrew logs` again.",
      },
    );
  }
  const recordedNode = await readSwarmDataNode(deps.paths);
  if (
    recordedNode !== undefined &&
    info.swarmNodeId !== undefined &&
    recordedNode !== info.swarmNodeId
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your app's data is on the Swarm node ${recordedNode}, where OpsCrew first deployed it, but Portainer now reaches the node ${info.swarmNodeId}. OpsCrew did not read logs from another node.`,
      {
        hint: `Connect Portainer's environment to the node ${recordedNode} again, then run \`opscrew logs\` again.`,
      },
    );
  }
  const sleep = (ms: number, signal: AbortSignal) =>
    services.sleep?.(ms) ?? delay(ms, undefined, { signal }).catch(() => undefined);
  return {
    where: "in your Portainer",
    audit: "portainer",
    kept: SWARM_KEPT,
    async containers(part) {
      const stackServices = (await client.listSwarmServices(environmentId)).filter(
        (svc) => svc.stack === part.project,
      );
      if (stackServices.length === 0) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Your Portainer shows this access token no Swarm services for stack ${part.project}: a standard user's token sees only that user's own stacks, and the app may not be deployed yet.`,
          {
            hint: "Use an administrator's access token, or the token of the user who deployed the app's stack, as PORTAINER_API_KEY, then try again. `opscrew status` shows whether the app runs.",
          },
        );
      }
      const wanted = swarmServiceName(part.project, part.composeService);
      const found = stackServices.find((svc) => svc.name === wanted);
      if (found === undefined) {
        throw missingSwarmService(
          plan,
          part,
          "in your Portainer",
          stackServices.map((svc) => svc.name),
        );
      }
      return [found.id];
    },
    read: (serviceId, query) => client.serviceLogs(environmentId, serviceId, query),
    async follow(serviceId, query, push, signal) {
      let since = query.since ?? String(Math.floor(deps.clock.now().getTime() / 1000));
      for (;;) {
        await sleep(POLL_MS, signal);
        if (signal.aborted) return;
        const lines = await client.serviceLogs(environmentId, serviceId, {
          tail: query.tail,
          since,
        });
        for (const line of lines) push(line);
        const last = lines.at(-1);
        if (last !== undefined) since = sinceAfter(last.time);
      }
    },
  };
}

/**
 * The containers' (or Swarm services') place of the plan's target, connected (an own server's host
 * key checked): the app's server, or the extra server `server` that runs the part.
 */
export async function dockerLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    services?: LogServices | undefined;
    hostKey?: string | undefined;
    server?: string | undefined;
  },
): Promise<DockerLogs> {
  const services = options.services ?? {};
  if (isSwarmPlan(plan)) {
    return plan.target.provider === "own"
      ? ownSwarmLogs(deps, plan, services, options.hostKey)
      : portainerSwarmLogs(deps, plan, services);
  }
  if (options.server !== undefined && options.server !== APP_SERVER) {
    return extraServerLogs(deps, plan, options.server, services);
  }
  const access = await serverSsh(deps, plan, services, options.hostKey);
  if (access !== undefined) return sshLogs(deps, access);
  switch (plan.target.provider) {
    case "portainer":
      return portainerLogs(deps, plan, services);
    case "localhost":
      return localLogs(deps);
    default:
      throw new Error(`A site on ${plan.target.provider} has no containers.`);
  }
}

/** A place whose native systemd journal lines `logs` reads, read-only. */
export interface JournalLogs {
  where: string;
  audit: string;
  read(unit: string, query: Omit<LogsQuery, "follow">): Promise<ContainerLogLine[]>;
  follow(
    unit: string,
    query: Omit<LogsQuery, "follow">,
    push: (line: ContainerLogLine) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Notice journalctl prints on stderr with exit 0 when a user cannot read system unit journals. */
const JOURNAL_PERMISSION_NOTICE = "not seeing messages from other users and the system";

/** Stderr patterns indicating a server provisioned before the read-only journal helper existed. */
function isMissingJournalHelper(stderr: string): boolean {
  return (
    stderr.includes(JOURNAL_PERMISSION_NOTICE) ||
    stderr.includes("a password is required") ||
    // sudo-rs (Ubuntu 26.04): for a login that needs a password, and for one with no rule.
    stderr.includes("interactive authentication is required") ||
    stderr.includes("I'm afraid I can't do that") ||
    stderr.includes("command not found")
  );
}

/** {@link JournalLogs} over SSH for a native systemd service (e.g. LinuxGSM, #376). */
function sshJournalLogs(
  deps: Pick<PhaseDeps, "redactor">,
  app: string,
  { remote, sudo, journalSudo, words }: SshAccess,
): JournalLogs {
  const noJournalPermission = (unit: string): OpsCrewError =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `The SSH login ${words.where} cannot read the system journal for ${unit}.`,
      {
        hint: `Run \`opscrew provision\` again to install the read-only journal helper, or run \`sudo journalctl -u ${unit} -n 50\` from an administrator login on the server.`,
      },
    );
  const failed = (unit: string, result: CommandResult): OpsCrewError => {
    if (result.exitCode === 255 || result.timedOut === true) return noAnswer(words.server);
    if (result.exitCode === 127 || isMissingJournalHelper(result.stderr)) {
      return noJournalPermission(unit);
    }
    return new OpsCrewError(
      "COMMAND_FAILED",
      `Systemd journal ${words.where} could not read logs for ${unit} (exit code ${result.exitCode})${dockerSaid(result, deps.redactor)}.`,
      {
        hint: `Run \`sudo journalctl -u ${unit} -n 50\` from an administrator login on the server, or run \`opscrew status\` to inspect the service.`,
      },
    );
  };
  return {
    ...words,
    async read(unit, query) {
      const command = remoteRead(journalHelperCommand(app, query), journalSudo);
      const result = await remote.run(command, { timeoutMs: 60_000 });
      if (result.exitCode !== 0) throw failed(unit, result);
      if (result.stderr.includes(JOURNAL_PERMISSION_NOTICE)) throw noJournalPermission(unit);
      return result.stdout.split(/\r?\n/).flatMap((line) => journalLogLine(line) ?? []);
    },
    async follow(unit, query, push, signal) {
      const helper = journalHelperCommand(app, { ...query, follow: true });
      // On an own server with passwordless sudo, wrap in `sudo -n sh -c`. On a created server
      // (`sudo === false, journalSudo === true`), `deploy` may only sudo the journal helper itself
      // and cannot signal the root follower process, so stopping the follow relies on `journalctl`
      // exiting when SSH closes its stdout. On an own server as root (`journalSudo === false`),
      // run the helper directly without `sudo -n`.
      const command = sudo
        ? remoteFollow(helper, true)
        : journalSudo
          ? remoteFollow(`sudo -n ${helper}`, false)
          : remoteFollow(helper, false);
      let result: CommandResult;
      try {
        result = await remote.run(command, {
          timeoutMs: Number.POSITIVE_INFINITY,
          onLine: (_stream, text) => {
            const parsed = journalLogLine(text);
            if (parsed !== undefined) push(parsed);
          },
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (!signal.aborted) {
        if (result.exitCode !== 0) throw failed(unit, result);
        if (result.stderr.includes(JOURNAL_PERMISSION_NOTICE)) throw noJournalPermission(unit);
      }
    },
  };
}

/**
 * The native systemd journal place of the plan's app server, connected over SSH (cloud or own
 * server, including before a deployment PR exists).
 */
export async function journalLogs(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    services?: LogServices | undefined;
    hostKey?: string | undefined;
  },
): Promise<JournalLogs> {
  const access = await serverSsh(deps, plan, options.services ?? {}, options.hostKey);
  if (access === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Native systemd journal logs are only available on server targets, not ${plan.target.provider}.`,
    );
  }
  return sshJournalLogs(deps, plan.app.name, access);
}

/** A place whose files in the app's folder `logs --failed` reads, read-only. */
export interface AppFiles {
  /** Where the app's folder is: `on the server`, `on your server`, `on this computer`. */
  where: string;
  /** The audit entry's target, never an address. */
  audit: string;
  /**
   * The text of `path` in the app's folder, or undefined when there is no such file. `path` is
   * fixed text and names checked by the caller.
   */
  read(path: string): Promise<string | undefined>;
}

/**
 * The fixed read of `file`: `cat`, after `test`s that exit 3 for a missing folder or file and 4
 * for a folder the login cannot enter, so neither is read from an error's words. Through
 * `sudo -n` as one shell for a login that needs it: the folder is the deploy user's, 0700.
 */
function catCommand(file: string, sudo: boolean): string {
  const dir = posix.dirname(file);
  const read = `test -e ${dir} || exit 3; test -x ${dir} || exit 4; test -e ${file} || exit 3; cat ${file}`;
  return sudo ? `sudo -n sh -c ${shellQuote(read)}` : read;
}

/** {@link AppFiles} over SSH, in the server's app folder (`/srv/apps/<app>`). */
function sshFiles(
  deps: Pick<PhaseDeps, "redactor">,
  plan: DeployPlan,
  { remote, sudo, words }: SshAccess,
): AppFiles {
  return {
    where: words.where,
    audit: words.audit,
    async read(path) {
      const result = await remote.run(catCommand(`${appDir(plan)}/${path}`, sudo), {
        timeoutMs: 60_000,
      });
      if (result.exitCode === 3) return undefined;
      if (result.exitCode === 255 || result.timedOut === true) throw noAnswer(words.server);
      if (result.exitCode === 4) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The login cannot read the deploy user's folder ${words.where}, where the failed deploy's lines are kept.`,
          { hint: "Connect as root or with a login that has passwordless sudo, then try again." },
        );
      }
      if (result.exitCode !== 0) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `OpsCrew could not read the failed deploy's lines ${words.where} (exit code ${result.exitCode})${dockerSaid(result, deps.redactor)}.`,
          { hint: "Run `opscrew status` to see what runs there, then try again." },
        );
      }
      return result.stdout;
    },
  };
}

/** {@link AppFiles} in the app's folder on this computer (`<OpsCrew home>/local/srv/apps/<app>`). */
function localFiles(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan): AppFiles {
  return {
    where: "on this computer",
    audit: "this computer",
    async read(path) {
      try {
        return await readFile(join(appFolder(deps.paths, plan), path), "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return undefined;
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `OpsCrew could not read the failed deploy's lines on this computer (${code ?? "an unknown error"}).`,
          { hint: "Check that your user can read the app's folder, then try again.", cause: error },
        );
      }
    },
  };
}

/**
 * The app's folder on the plan's app server or this computer, connected as `logs` connects (an
 * own server's host key checked).
 */
export async function appFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { services?: LogServices | undefined; hostKey?: string | undefined },
): Promise<AppFiles> {
  const services = options.services ?? {};
  // A preview environment on another environment's server: through that environment's login.
  const server = await previewServer(deps, plan);
  const { provider } = server.plan.target;
  if (isCloudProvider(provider)) {
    return sshFiles(deps, plan, await cloudServerSsh(server.deps, server.plan, services));
  }
  switch (provider) {
    case "localhost":
      return localFiles(deps, plan);
    case "own":
      return sshFiles(
        deps,
        plan,
        await ownServerSsh(server.deps, server.plan, services, options.hostKey),
      );
    default:
      throw new Error(`OpsCrew has no shell on ${plan.target.provider}.`);
  }
}
