/**
 * The first step of `opscrew benchmark` (feature 106, FR-10601, FR-10618): which server it is, how
 * OpsCrew logs in there, and what it reads there before it proposes anything. It changes nothing.
 */
import { type BenchmarkFacts, inspectBenchmark, probePrivilege } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, type OpsCrewError } from "@opscrew/core";
import { shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isManagedCloudProvider,
  isServerlessProvider,
  onOneServer,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { refusedBeforeChange } from "../previews/host";
import { connectOwnServer, readOwnServerRecord, SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { appServers, targetOf } from "../shared/servers";
import { serverShell } from "../status/servers";

/** Stand-ins in tests: the shell on a server, by its address. */
export interface BenchmarkServices {
  remote?: (host: string) => RemoteExec;
}

/** The server to measure, and the ways in. */
export interface BenchmarkServer {
  /** Its name in the app's plan: `app`, or an extra server's. */
  name: string;
  /** The app's plan; none for a server the user recorded before the app was designed. */
  plan?: DeployPlan;
  /** The login's own shell. */
  remote: RemoteExec;
  /** The shell that reaches Docker. */
  docker: RemoteExec;
  /** The image a login without sudo becomes root in, on a server OpsCrew created. */
  rootImage?: string;
}

/** The refusal of a target that has no server OpsCrew could measure (FR-10618). */
export function noServerToMeasure(plan: DeployPlan, name: string): OpsCrewError | undefined {
  const target = targetOf(plan, name);
  if (target === undefined) return undefined;
  const { provider } = target;
  if (onOneServer(provider)) return undefined;
  // Its one EC2 machine is a server like any other.
  if (provider === "aws" && "compute" in target && target.compute === "ec2-compose") {
    return undefined;
  }
  const refuse = (message: string, hint: string) =>
    refusedBeforeChange("PHASE_PRECONDITION", message, hint);
  if (provider === "localhost") {
    return refuse(
      "This app runs on your own computer, which OpsCrew doesn't measure: what else you have open would decide the result.",
      "Run the benchmark on a server: one OpsCrew creates, or your own.",
    );
  }
  if (provider === "portainer") {
    return refuse(
      "This app runs in your Portainer, which gives OpsCrew no login to the machine, so a benchmark could neither read it nor be sure that it removed everything.",
      "Your NAS or host may have a performance test of its own.",
    );
  }
  if (provider === "hosting") {
    return refuse(
      "This app runs on a shared hosting account: the server belongs to the hoster and other customers use it too, so OpsCrew runs no benchmark there.",
      "`opscrew status` shows how the app itself does.",
    );
  }
  if (isServerlessProvider(provider)) {
    return refuse(
      `This is a site on ${provider === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"}, which has no server to measure.`,
      "There is nothing to tune or to size for it.",
    );
  }
  return refuse(
    isManagedCloudProvider(provider)
      ? "This app runs on a cloud's managed services, which have no server OpsCrew could measure."
      : `The target ${provider} has no server OpsCrew could measure.`,
    "The provider's console shows how much of its size each service uses.",
  );
}

/** The shell that reaches Docker through `remote`: with `sudo -n` when only that does. */
async function dockerShell(remote: RemoteExec): Promise<RemoteExec> {
  if ((await probePrivilege(remote)) !== "sudo") return remote;
  return {
    host: remote.host,
    run: (command, options) => remote.run(`sudo -n sh -c ${shellQuote(command)}`, options),
  };
}

/**
 * The server `name` (the app's own by default) of the environment `deps` belong to, or the user's
 * own server recorded by the interview while there is no plan yet.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a target without a server, or without a login here;
 * `INVALID_INPUT` for a server the plan doesn't have.
 */
export async function benchmarkServer(
  deps: PhaseDeps,
  name: string = APP_SERVER,
  services: BenchmarkServices = {},
): Promise<BenchmarkServer> {
  const plan = await readOptionalArtifact("plan", deps.paths.files.plan);
  if (plan === undefined) {
    if (name !== APP_SERVER) {
      throw refusedBeforeChange(
        "INVALID_INPUT",
        `There is no opscrew/plan.yaml yet, so OpsCrew knows no server ${name}.`,
        "Leave --server-name out to measure the server you gave in the interview.",
      );
    }
    if ((await readOwnServerRecord(deps.paths)) === undefined) {
      throw refusedBeforeChange(
        "PHASE_PRECONDITION",
        "There is no opscrew/plan.yaml yet, and OpsCrew has no login to a server of yours, so there is nothing to measure.",
        "Run `opscrew interview` and give your own server's address and login, or run the benchmark after `opscrew provision` has made the server.",
      );
    }
    const { remote } = services;
    const session = await connectOwnServer(deps, {
      services: remote === undefined ? {} : { remote: (connection) => remote(connection.host) },
    });
    return {
      name,
      remote: session.remote,
      docker: await dockerShell(session.remote),
    };
  }
  if (!appServers(plan).includes(name)) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The plan has no server named ${name}.`,
      `It has: ${listText(appServers(plan))}.`,
    );
  }
  const refusal = noServerToMeasure(plan, name);
  if (refusal !== undefined) throw refusal;
  const shell = await serverShell(deps, plan, name, services);
  return {
    name,
    plan,
    remote: shell.remote,
    docker: shell.docker,
    // A second app's login on a server OpsCrew created becomes root as the first app's does.
    ...(shell.login.own &&
    plan.target.provider === "own" &&
    !("shares" in plan.target && plan.target.shares)
      ? {}
      : { rootImage: SECOND_APP_ROOT_IMAGE }),
  };
}

/** Reads the server, changing nothing, and records that in the audit log. */
export async function readBenchmarkFacts(
  deps: PhaseDeps,
  server: BenchmarkServer,
): Promise<BenchmarkFacts> {
  deps.reporter.step("Reading the server's hardware and load (nothing changes there)");
  let facts: BenchmarkFacts | undefined;
  try {
    facts = await inspectBenchmark(server.docker);
    return facts;
  } finally {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the server for a benchmark (read-only)",
      target: `server ${server.name}`,
      decision: "allow",
      detail: facts === undefined ? "not read" : "read",
    });
  }
}

const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const percent = (value: number): string => `${value.toFixed(value < 10 ? 1 : 0)} %`;

/** What the look found, in plain words: `--check` prints this and stops. */
export function describeFacts(facts: BenchmarkFacts): string[] {
  const { cpu, memory, disk, network } = facts;
  const { conntrack } = network;
  return [
    `CPU: ${cpu.model}, ${cpu.cores} ${cpu.cores === 1 ? "core" : "cores"}, ${facts.virtualization === "none" ? "a machine of its own (no virtual server)" : `a virtual server (${facts.virtualization})`}.`,
    `Memory: ${gb(memory.totalBytes)}, of which ${gb(memory.availableBytes)} is free for programs.`,
    memory.swapBytes === 0
      ? "Swap: none."
      : `Swap: ${gb(memory.swapBytes)}${memory.zram ? " (compressed memory, zram)" : ""}, of which ${gb(memory.swapUsedBytes)} is in use.`,
    `Disk: ${gb(disk.freeBytes)} free${disk.data === undefined ? "" : `, and ${gb(disk.data.freeBytes)} where the apps keep their data`}.`,
    `Load: ${facts.load.toFixed(2)} on ${cpu.cores} ${cpu.cores === 1 ? "core" : "cores"}${facts.pressure === undefined ? "" : `; in the last minute programs waited for the CPU ${percent(facts.pressure.cpu)}, for memory ${percent(facts.pressure.memory)} and for the disk ${percent(facts.pressure.io)} of the time`}.`,
    `CPU time the host gave to others just now: ${percent(facts.stealPercent)}.`,
    `Network, since the last restart: ${network.udpReceiveErrors} UDP packets dropped, ${network.listenOverflows} connections refused because a program's queue was full${conntrack === undefined ? "" : `, ${conntrack.used} of ${conntrack.max} tracked connections in use`}.`,
    appsHere(facts),
  ];
}

/** The apps and containers on the server, as `describeFacts` and the plan name them. */
export function appsOnServer(facts: BenchmarkFacts): string[] {
  const names = new Set([
    ...facts.apps,
    ...facts.containers.flatMap((container) => container.project ?? []),
    ...facts.games.map((unit) => unit.replace(/^opscrew-gamesrv-(.+)\.service$/, "$1")),
  ]);
  return [...names].sort();
}

function appsHere(facts: BenchmarkFacts): string {
  const apps = appsOnServer(facts);
  return apps.length === 0 ? "Apps here: none." : `Apps here: ${listText(apps)}.`;
}
