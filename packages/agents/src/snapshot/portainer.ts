/**
 * The app's snapshots in the user's Portainer (024 plan.md 1. and 4.): its snapshots volume, read
 * and changed through Portainer's Docker proxy, 023's path. The online kinds are copied by one-off
 * containers of each service's own image, with the service's secrets in a mode-600 file put through
 * the archive API (never in the container's environment or command); a stop-only service is
 * stopped alone with 023's clean stop and its volumes tarred by the pinned busybox, which also
 * lists, deletes and finishes each snapshot (`about.json`, written last).
 */
import {
  ContainerLeftError,
  type DockerClient,
  type DockerContainer,
  dockerClient,
  type MountSpec,
  type OneOffResult,
  runOneOff,
  tarStream,
} from "@opscrew/connector-docker";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type PortainerClient,
} from "@opscrew/connector-portainer";
import { errorMessage, listText, OpsCrewError } from "@opscrew/core";
import {
  companionsInOrder,
  IMAGES,
  NO_VERSION_MARK,
  PORTAINER_STACK_VARIABLES,
  type PortainerSnapshotPart,
  portainerSecretVariables,
  portainerServiceEnvironment,
  portainerSnapshotParts,
  portainerSnapshotsVolume,
  portainerStackName,
  portainerTarget,
  processServices,
  RESTORED_IMAGE_FILE,
  RUNNING_IMAGE_FILE,
  type SnapshotPart,
  shellQuote,
  snapshotParts,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { readSwarmDataNode } from "../portainer/swarm";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { STOP_SECONDS } from "../retarget/sides/types";
import { pollUntil, portainerClientFor, readValidJson } from "../shared";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { type Disk, diskCommand, readDisk } from "./disk";
import { HELD, HELD_LINES } from "./marks";
import type { SnapshotRun } from "./run";
import { type Listing, offsiteLines, readListing, SNAPSHOT_ID, versionLine } from "./store";
import {
  createPortainerSwarmScaler,
  portainerSwarmScaleTransport,
  runSwarmScaledOperation,
} from "./swarm";

/** Where every container of a snapshot mounts the snapshots volume. */
export const DIR = "/snapshots";
/** The label on every one-off container of a snapshot, with the snapshots volume's name. */
export const ONE_OFF_LABEL = "opscrew.snapshot";
/** Where an online part's container finds its service's secrets (mode 600, root's). */
const SECRETS_FILE = "/tmp/opscrew-snapshot.env";
/** Docker's exit code of a container it killed: at the end of its stop timeout, or out of memory. */
const KILLED = 137;
/** The exit code of a one-off whose snapshot folder, or its copy there, is not there. */
const MISSING = 5;

/** The line of a put-back that ends it before any data goes when the copy `file` is not there, or
 * is empty, which no copy ever is. */
export function copyThere(file: string): string {
  return `[ -s ${file} ] || exit ${MISSING}\n`;
}

/**
 * The exit code of SQLite's copy when its volume is empty. Another kind's tool may end with it for a
 * reason of its own (`mysqldump` does), so for those it is a failure.
 */
const NOTHING = 3;

/** The app's snapshots volume in the user's Portainer, and the Docker API that reaches it. */
export interface PortainerPlace {
  client?: PortainerClient;
  environmentId?: number;
  docker: DockerClient;
  plan: DeployPlan;
  /** The app's stack: its containers' Compose project. */
  stack: string;
  /** The snapshots volume ({@link portainerSnapshotsVolume}). */
  volume: string;
  /** The stack's volumes the last apply recorded (destroy `--delete-data` deletes exactly these). */
  recorded: readonly string[];
  /** The flags of the commands its messages name (`SnapshotRun.flags`). */
  flags: string;
  /** {@link stackGuarded} for the app's stack. */
  guarded: () => Promise<boolean>;
}

/**
 * True when the stack `name`, as Portainer last deployed it, holds the check that keeps the app, its
 * workers and cron from starting while {@link RESTORED_IMAGE_FILE} names another version or none:
 * the snapshot before each release has it. False without that snapshot, on a stack from an older
 * OpsCrew, on a Swarm (whose services don't wait for each other), and when it can't be read.
 */
export async function stackGuarded(
  client: Pick<PortainerClient, "listStacks" | "getStackFile">,
  plan: DeployPlan,
  name: string,
): Promise<boolean> {
  const { environmentId, swarm } = portainerTarget(plan.target);
  if (swarm === true) return false;
  try {
    const found = (await client.listStacks(environmentId)).find((stack) => stack.name === name);
    if (found === undefined) return false;
    return (await client.getStackFile(found.id)).includes(RESTORED_IMAGE_FILE);
  } catch {
    return false;
  }
}

/**
 * The app's snapshots volume through Portainer's Docker proxy, with the confirmed certificate and
 * `PORTAINER_API_KEY`; Portainer's address is registered with the redactor.
 */
export async function portainerPlace(run: SnapshotRun): Promise<PortainerPlace> {
  const { deps, plan, services } = run;
  const connection = await requirePortainerConnection(deps, plan);
  const client = portainerClientFor(deps, {
    connection,
    token: requirePortainerToken(deps),
    client: services.portainer?.client,
  });
  const environment = portainerTarget(plan.target).environmentId;
  return placeOf(client, dockerClient(client.dockerProxyTransport(environment)), {
    plan,
    recorded: connection.created.volumes,
    flags: run.flags,
  });
}

/** The {@link PortainerPlace} of the app of `plan`, which `docker` reaches through `client`. */
export function placeOf(
  client: PortainerClient,
  docker: DockerClient,
  of: Pick<PortainerPlace, "plan" | "recorded" | "flags">,
): PortainerPlace {
  const stack = portainerStackName(of.plan);
  return {
    ...of,
    client,
    environmentId: portainerTarget(of.plan.target).environmentId,
    docker,
    stack,
    volume: portainerSnapshotsVolume(of.plan),
    guarded: () => stackGuarded(client, of.plan, stack),
  };
}

/** A pinned busybox with the snapshots volume (read-only with `readOnly`) and `mounts`, no network. */
export function box(
  place: PortainerPlace,
  script: string,
  options: { readOnly?: boolean; mounts?: MountSpec[] } = {},
): Promise<OneOffResult> {
  return runOneOff(place.docker, {
    image: IMAGES.busybox.ref,
    cmd: ["sh", "-c", script],
    labels: { [ONE_OFF_LABEL]: place.volume },
    mounts: [
      { type: "volume", source: place.volume, target: DIR, readOnly: options.readOnly === true },
      ...(options.mounts ?? []),
    ],
    network: "none",
  });
}

/** The plain error of a step in the user's Portainer that exited `exitCode`. */
export function failed(what: string, exitCode: number, hint?: string): OpsCrewError {
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not ${what} in your Portainer (exit code ${exitCode}).`,
    {
      hint: hint ?? "Check that your Portainer environment runs and has free disk, then try again.",
    },
  );
}

/**
 * The snapshots in the volume: each complete one's `about.json` and its `offsite.done`. None
 * before the volume exists, which a list never creates.
 */
export async function portainerListing(place: PortainerPlace): Promise<Listing> {
  return readListing(await portainerListingText(place));
}

/** {@link portainerListing}'s text, as `readListing` reads it: `""` before the volume exists. */
export async function portainerListingText(place: PortainerPlace): Promise<string> {
  if (!(await place.docker.volumeExists(place.volume))) return "";
  const script = [
    `for d in ${DIR}/*; do`,
    '  case "$d" in *.partial | *.taking) continue ;; esac',
    '  if [ -f "$d"/about.json ]; then cat "$d"/about.json; fi',
    "done",
    offsiteLines(DIR),
  ].join("\n");
  const result = await box(place, script, { readOnly: true });
  if (result.exitCode !== 0) throw failed("list the snapshots", result.exitCode);
  return result.stdout;
}

/** Deletes the snapshot `id` (checked letters and digits); `already gone` when it is not there. */
export async function portainerDelete(
  place: PortainerPlace,
  id: string,
): Promise<"deleted" | "already gone"> {
  const result = await box(place, `[ -d ${DIR}/${id} ] || exit ${MISSING}; rm -rf ${DIR}/${id}`);
  if (result.exitCode === MISSING) return "already gone";
  if (result.exitCode !== 0) throw failed(`delete the snapshot ${id}`, result.exitCode);
  return "deleted";
}

/** What a snapshot by hand needs to know first: the volume's disk, the version, a free id. */
export interface PortainerProbe {
  disk: Disk;
  /** The running image's digest (`sha256:<hex>`, the stamp's `.running`), or empty. */
  version: string;
  /** True when a snapshot `id` is there already. */
  taken: boolean;
}

/** Reads the snapshots volume's disk, the running version and whether `id` is taken. */
export async function portainerProbe(place: PortainerPlace, id: string): Promise<PortainerProbe> {
  const script = [
    diskCommand(DIR),
    `sed -n 's/^.*@sha256:\\([0-9a-f]\\{64\\}\\)$/version \\1/p' ${RUNNING_IMAGE_FILE} 2> /dev/null`,
    `if [ -e ${DIR}/${id} ]; then echo taken; fi`,
    "exit 0",
  ].join("\n");
  const result = await box(place, script, { readOnly: true });
  const disk = result.exitCode === 0 ? readDisk(result.stdout) : undefined;
  if (disk === undefined) {
    throw failed("read the free disk of its snapshots volume", result.exitCode);
  }
  return { disk, version: versionLine(result.stdout), taken: /^taken$/m.test(result.stdout) };
}

/**
 * The stack variables' values the services' secrets come from, from this computer's generated
 * values, each registered with the redactor; the database and user are the catalog's `app`, as
 * the stack's are.
 */
export async function stackValues(run: SnapshotRun): Promise<Map<string, string>> {
  const { deps, plan } = run;
  const generated = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  const values = new Map<string, string>([
    [PORTAINER_STACK_VARIABLES.dbUser, "app"],
    [PORTAINER_STACK_VARIABLES.dbName, "app"],
  ]);
  for (const { service, secret, variable } of portainerSecretVariables(plan)) {
    const value =
      variable === PORTAINER_STACK_VARIABLES.dbPassword
        ? generated?.dbPassword
        : generated?.services?.[service]?.[secret];
    if (value === undefined) continue;
    deps.redactor.addLiteral(value, "service-secret");
    values.set(variable, value);
  }
  return values;
}

/** A shell variable's name: what an env file a shell reads may set. */
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The secrets file of `service`'s part: its stack environment with each `${VARIABLE}` filled in,
 * one `NAME='value'` line each.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer lacks one of its secrets.
 */
export function secretsFile(
  run: SnapshotRun,
  environment: Record<string, string>,
  values: Map<string, string>,
  service: string,
): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (!SHELL_NAME.test(name)) continue;
    const filled = value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_reference, variable: string) => {
      const known = values.get(variable);
      if (known === undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `OpsCrew does not have the secrets of ${service} on this computer, so it can't copy it. Nothing was changed.`,
          {
            hint: `Run \`opscrew snapshot${run.flags}\` on the computer that provisioned the app (it keeps them in OpsCrew's folder there).`,
          },
        );
      }
      return known;
    });
    lines.push(`${name}=${shellQuote(filled)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The volume mounts of the containers `of`, at the same places, read-only. */
export function volumesOf(of: readonly DockerContainer[]): MountSpec[] {
  return of.flatMap((container) =>
    container.mounts.flatMap((mount): MountSpec[] =>
      mount.type === "volume" && mount.name !== undefined
        ? [{ type: "volume", source: mount.name, target: mount.destination, readOnly: true }]
        : [],
    ),
  );
}

/** The stack's containers of the service `name` among `containers` (Compose or Docker Swarm). */
export function ofService(containers: readonly DockerContainer[], name: string): DockerContainer[] {
  return containers.filter(
    (container) =>
      container.labels[COMPOSE_SERVICE_LABEL] === name ||
      container.labels["com.docker.swarm.service.name"]?.endsWith(`_${name}`) === true,
  );
}

/** The app stack's containers (Compose project label or Swarm stack namespace label). */
export function stackContainers(place: PortainerPlace): Promise<DockerContainer[]> {
  const swarm = portainerTarget(place.plan.target).swarm === true;
  const label = swarm ? "com.docker.stack.namespace" : COMPOSE_PROJECT_LABEL;
  return place.docker.listContainers([`${label}=${place.stack}`]);
}

/**
 * Each stop-only part's data in bytes, by its name: its containers' volumes, from Docker's disk
 * usage (a volume Docker can't measure counts as nothing).
 */
export async function stopOnlySizes(
  place: PortainerPlace,
  parts: readonly SnapshotPart[],
): Promise<Map<string, number>> {
  const stopOnly = parts.filter((part) => !part.online);
  if (stopOnly.length === 0) return new Map();
  const containers = await stackContainers(place);
  const sizes = await place.docker.volumeSizes();
  return new Map(
    stopOnly.map((part) => [
      part.name,
      volumesOf(ofService(containers, part.name)).reduce(
        (total, mount) => total + (sizes.get(mount.source) ?? 0),
        0,
      ),
    ]),
  );
}

/** The app's web, workers and cron among the stack's containers, which use its data. */
export function appContainers(plan: DeployPlan, containers: readonly DockerContainer[]) {
  const names = ["app", ...processServices(plan)];
  return containers.filter((container) =>
    names.includes(container.labels[COMPOSE_SERVICE_LABEL] ?? ""),
  );
}

/** The companions among the stack's containers, which use its folders too, in the order they start. */
export function companionContainers(plan: DeployPlan, containers: readonly DockerContainer[]) {
  return companionsInOrder(plan).flatMap(({ name }) => ofService(containers, name));
}

/** True for a container that runs, or that Docker keeps restarting: it can write its data. */
export function isUp(container: DockerContainer): boolean {
  return container.state === "running" || container.state === "restarting";
}

/**
 * What OpsCrew keeps in {@link STOPPED_FILE} about the stack (#571): the containers it stopped and
 * did not start again, written before each stop, and what a restore left partly changed. So it is
 * there after a restore that failed or a computer that went away, and a later run can tell its own
 * stops from the user's, and whole data from partly changed data.
 */
export interface StoppedByUs {
  /**
   * Each container OpsCrew stopped, by its id, with when it had started: once somebody started it
   * since, Docker's time differs, and the container is no longer OpsCrew's to start.
   */
  containers: Map<string, string>;
  /** Each part a restore left partly changed, with the snapshot of its data from just before. */
  parts: Map<string, string>;
  /**
   * Of the parts the file lists, those that no longer count, as somebody ran the app on them since:
   * the file still lists them until the next {@link saveStopped}, and they would count again once
   * something replaced the app's containers.
   */
  ended: Map<string, string>;
  /**
   * The app's containers when the parts changed, whoever stopped them, with when each had started:
   * they tell whether somebody ran the app on that data since. They never cause a start.
   */
  app: Map<string, string>;
  /**
   * Of {@link parts}, those whose own service OpsCrew keeps stopped: the app alone does not end them,
   * their container has to be started too.
   */
  services: string[];
  /** The file's lines as this run last read or wrote them: a save changes only what differs. */
  lines: Set<string>;
  /** The last save failed, or its answer was lost: the file may hold {@link lines} or not. */
  unsure: boolean;
  /** Whether {@link RESTORED_IMAGE_FILE} keeps every version off the data, for {@link parts}. */
  marked: boolean;
}

/** What {@link readStopped}'s script prints when the mark keeps every version off the data. */
const MARKED = "marked";

/** {@link StoppedByUs} in the snapshots volume: a `container`, `app` or `part` line for each. */
const STOPPED_FILE = `${DIR}/.stopped-by-opscrew`;

/** The lines {@link STOPPED_FILE} should hold for `stopped`. */
function stoppedLines(stopped: StoppedByUs): Set<string> {
  return new Set([
    ...[...stopped.containers].map(([id, startedAt]) => `container ${id} ${startedAt}`),
    ...[...stopped.parts].map(([name, saved]) => `part ${name} ${saved}`),
    ...(stopped.parts.size === 0
      ? []
      : [...stopped.app].map(([id, startedAt]) => `app ${id} ${startedAt}`)),
  ]);
}

/**
 * Reads {@link StoppedByUs} for the stack's `containers`, leaving out what no longer holds: a
 * container that runs, is gone or was started since; and the parts once a container of the app runs
 * or was started since, as somebody then took that data as it is. A part whose own service OpsCrew
 * keeps stopped stays all the same. Without any container of the app, the parts stay. The mark that
 * keeps every version off the data may disagree with the parts, after a cut or once somebody ran the
 * app: the next {@link saveStopped} sets that right.
 */
export async function readStopped(
  place: PortainerPlace,
  containers: readonly DockerContainer[],
): Promise<StoppedByUs> {
  const { docker, plan } = place;
  const stopped: StoppedByUs = {
    containers: new Map(),
    parts: new Map(),
    ended: new Map(),
    app: new Map(),
    services: [],
    lines: new Set(),
    unsure: false,
    marked: false,
  };
  // Mounting the volume would create it.
  if (!(await docker.volumeExists(place.volume))) return stopped;
  const script = `if [ -f ${STOPPED_FILE} ]; then cat ${STOPPED_FILE}; fi; if ${HELD}; then echo ${MARKED}; fi`;
  const read = await box(place, script, { readOnly: true });
  if (read.exitCode !== 0) {
    throw failed("read what an earlier restore or snapshot left stopped", read.exitCode);
  }
  stopped.lines = new Set(read.stdout.split(/\r?\n/).filter((line) => line !== ""));
  stopped.marked = stopped.lines.delete(MARKED);
  const down = new Set(containers.filter((each) => !isUp(each)).map((each) => each.id));
  const names = new Set(snapshotParts(plan).map((part) => part.name));
  const noted = new Map<string, string>();
  for (const line of stopped.lines) {
    const [kind, name = "", value = "", ...more] = line.split(" ");
    if (value === "" || more.length > 0) continue;
    // Printed in commands, so only what OpsCrew itself writes there; the first copy is the good one.
    if (kind === "part" && names.has(name) && SNAPSHOT_ID.test(value) && !stopped.parts.has(name)) {
      stopped.parts.set(name, value);
    }
    if (kind === "app") noted.set(name, value);
    if (kind === "container" && down.has(name) && (await docker.startedAt(name)) === value) {
      stopped.containers.set(name, value);
    }
  }
  if (stopped.parts.size === 0) return stopped;
  stopped.services = [...stopped.parts.keys()].filter((name) =>
    ofService(containers, name).some(({ id }) => stopped.containers.has(id)),
  );
  const app = appContainers(plan, containers);
  let ranSince = app.some(isUp);
  for (const { id } of ranSince ? [] : app) {
    const startedAt = await docker.startedAt(id);
    stopped.app.set(id, startedAt);
    // One that is not noted replaced those that are; Docker dates one that never ran to the year 1.
    if (startedAt !== noted.get(id) && !startedAt.startsWith("0001-")) ranSince = true;
  }
  if (!ranSince) return stopped;
  for (const [name, saved] of [...stopped.parts]) {
    if (stopped.services.includes(name)) continue;
    stopped.parts.delete(name);
    stopped.ended.set(name, saved);
  }
  return stopped;
}

/** True when what the volume says of the parts is no longer so: the next save sets it right. */
export function outOfDate(stopped: StoppedByUs): boolean {
  return stopped.ended.size > 0 || stopped.marked !== stopped.parts.size > 0;
}

/**
 * Before OpsCrew replaces the app's containers, which tell whether somebody ran the app on what a
 * restore left partly changed: writes down that they did.
 */
export async function settleStopped(place: PortainerPlace): Promise<void> {
  const stopped = await readStopped(place, await stackContainers(place));
  if (outOfDate(stopped)) await saveStopped(place, stopped);
}

/**
 * Writes down that no part is partly changed any more. When that fails, `stopped` still lists them,
 * as the file does.
 */
export async function saveWhole(place: PortainerPlace, stopped: StoppedByUs): Promise<void> {
  const { parts } = stopped;
  stopped.parts = new Map();
  try {
    await saveStopped(place, stopped);
  } catch (error) {
    stopped.parts = parts;
    throw error;
  }
}

/**
 * Brings {@link STOPPED_FILE} to what `stopped` says, whole or not at all: only the lines that
 * differ from what this run last read or wrote, so what another command wrote meanwhile stays. The
 * file goes once it is empty. In the same script, {@link RESTORED_IMAGE_FILE} says that no version may
 * start while a part is listed, and stops saying it once none is: before the first part is listed and
 * after the last is gone, so a cut in between keeps the app from starting. After a save that failed,
 * which may have written the file all the same, the next one writes every line again.
 */
export async function saveStopped(place: PortainerPlace, stopped: StoppedByUs): Promise<void> {
  const lines = stoppedLines(stopped);
  const { unsure } = stopped;
  const gone = [...stopped.lines].filter((line) => unsure || !lines.has(line));
  const added = [...lines].filter((line) => unsure || !stopped.lines.has(line));
  const partly = stopped.parts.size > 0;
  if (!unsure && gone.length === 0 && added.length === 0 && stopped.marked === partly) return;
  const keep =
    gone.length === 0
      ? `cat ${STOPPED_FILE}`
      : `grep -vxF ${gone.map((line) => `-e ${shellQuote(line)}`).join(" ")} ${STOPPED_FILE}`;
  const mark = `${RESTORED_IMAGE_FILE}.tmp`;
  const below = `tail -n +${HELD_LINES + 1} ${RESTORED_IMAGE_FILE}`;
  // Until its answer is here, the file may hold these lines or those from before.
  stopped.lines = new Set([...stopped.lines, ...lines]);
  stopped.unsure = true;
  const written = await box(
    place,
    [
      `t=$(mktemp ${STOPPED_FILE}.XXXXXX) || exit 1`,
      // grep answers 1 when no line is left.
      `if [ -f ${STOPPED_FILE} ]; then ${keep} > "$t"; [ $? -le 1 ] || exit 1; fi`,
      ...(added.length === 0
        ? []
        : [`printf '%s\\n' ${added.map(shellQuote).join(" ")} >> "$t" || exit 1`]),
      ...(partly
        ? [
            `if ${HELD}; then b=$(${below}); else b=$(cat ${RESTORED_IMAGE_FILE} 2> /dev/null); fi`,
            `(umask 077 && { printf '%s\\n' ${[NO_VERSION_MARK, `opscrew status${place.flags}`, "partly"].map((line) => shellQuote(line)).join(" ")}; if [ -n "$b" ]; then printf '%s\\n' "$b"; fi; } > ${mark}) && mv ${mark} ${RESTORED_IMAGE_FILE} || exit 1`,
          ]
        : []),
      `mv "$t" ${STOPPED_FILE} || exit 1`,
      ...(partly
        ? []
        : [
            // Another command may have listed a part meanwhile: its mark stays.
            `if ! grep -q '^part ' ${STOPPED_FILE} && ${HELD}; then`,
            `  b=$(${below})`,
            `  if [ -n "$b" ]; then (umask 077 && printf '%s\\n' "$b" > ${mark}) && mv ${mark} ${RESTORED_IMAGE_FILE} || exit 1`,
            `  else rm -f ${RESTORED_IMAGE_FILE} || exit 1; fi`,
            "fi",
          ]),
      `[ -s ${STOPPED_FILE} ] || rm -f ${STOPPED_FILE}`,
    ].join("\n"),
  );
  if (written.exitCode !== 0) {
    throw failed("write down what it stops and changes", written.exitCode);
  }
  stopped.lines = lines;
  stopped.unsure = false;
  stopped.marked = partly;
  stopped.ended = new Map();
}

/** Notes in `stopped` and its file that OpsCrew is about to stop `containers`, which run. */
export async function rememberStop(
  place: PortainerPlace,
  stopped: StoppedByUs,
  containers: readonly DockerContainer[],
): Promise<void> {
  for (const { id } of containers) stopped.containers.set(id, await place.docker.startedAt(id));
  await saveStopped(place, stopped);
}

/**
 * Notes in `stopped` and its file that the data of `parts` is about to change, with `saved`, its
 * copy from just before. A part that is listed already keeps its first copy: a later one holds what
 * the restore before left. `containers` are the stack's, the app stopped.
 */
export async function noteChange(
  place: PortainerPlace,
  stopped: StoppedByUs,
  containers: readonly DockerContainer[],
  parts: readonly SnapshotPart[],
  saved: string,
): Promise<void> {
  for (const { name } of parts) if (!stopped.parts.has(name)) stopped.parts.set(name, saved);
  for (const { id } of appContainers(place.plan, containers)) {
    stopped.app.set(id, await place.docker.startedAt(id));
  }
  await saveStopped(place, stopped);
}

/** Stops `containers` again after a start, noted with the start that was. */
export async function stopAgain(
  place: PortainerPlace,
  stopped: StoppedByUs,
  containers: readonly DockerContainer[],
): Promise<void> {
  await rememberStop(place, stopped, containers);
  for (const { id } of containers) await place.docker.stopContainer(id, STOP_SECONDS);
  // One that Docker kept restarting may have started once more in between.
  await rememberStop(place, stopped, containers);
}

/** What ends the list of {@link StoppedByUs.parts}, with its {@link StoppedByUs.services}. */
export function startInPortainer(services: readonly string[]): string {
  return services.length === 0
    ? "start the app's container in Portainer"
    : `start the containers of ${listText(["the app", ...services])} in Portainer`;
}

/**
 * The parts an earlier restore left partly changed (`parts`, each with the snapshot of its data
 * from just before): what is wrong, the commands that put that data back, the other way when a copy
 * is gone, and how to keep what the app wrote if somebody ran it since, which the containers can't
 * tell once a deploy replaced them. All of the plan's parts from one snapshot take one restore of
 * it; otherwise each takes its own. `services` are {@link StoppedByUs.services}.
 */
export function partlyChanged(
  run: Pick<SnapshotRun, "plan" | "flags">,
  parts: ReadonlyMap<string, string>,
  services: readonly string[] = [],
): { what: string; commands: string; older: string; keep: string } {
  const [first, ...others] = new Set(parts.values());
  const whole =
    others.length === 0 && snapshotParts(run.plan).every((part) => parts.has(part.name));
  const restores = whole
    ? [`opscrew restore ${first}${run.flags}`]
    : [...parts].map(([name, saved]) => `opscrew restore ${saved}${run.flags} --only ${name}`);
  return {
    what: `An earlier restore left ${listText([...parts.keys()])} partly changed`,
    commands: listText(restores.map((command) => `\`${command}\``)),
    older:
      "If a copy named here is gone, a snapshot of the same service from before that one works too.",
    keep: `That replaces everything the app wrote since, if somebody ran it after that restore. To keep what it wrote instead, ${startInPortainer(services)}, then run \`opscrew restart${run.flags}\`.`,
  };
}

/** What keeps a deploy off partly changed data in the app's stack, as a sentence, or that nothing does. */
export async function deploysText(place: Pick<PortainerPlace, "guarded">): Promise<string> {
  return (await place.guarded())
    ? "Until then the stack's own check keeps every deploy from starting the app, its workers and cron."
    : "Until then, don't deploy and don't start the app: this stack has no check that keeps a deploy, or a start in Portainer, from running the app on that data (the check comes with `deploy.snapshots`).";
}

/** What a snapshot by hand in the user's Portainer copies. */
export interface PortainerTake {
  id: string;
  /** The running version ({@link PortainerProbe}). */
  version: string;
  /** The parts to copy, in the plan's order; the others are listed as skipped. */
  parts: readonly SnapshotPart[];
  /** What OpsCrew stopped, when a restore that takes this copy keeps it; else read here. */
  stopped?: StoppedByUs;
}

/** What {@link portainerTake} could not copy as it should be. */
export interface PortainerTaken {
  /**
   * The listed parts it left out, as they could not be copied or are empty now: their good copy is
   * in the note.
   */
  left: SnapshotPart[];
  /** Of the parts it copied, those an earlier restore left partly changed, with their good copy. */
  partly: Map<string, string>;
  /** The parts with nothing to copy (an empty SQLite volume), which the snapshot records as empty. */
  empty: string[];
}

/**
 * Takes the snapshot `take.id` in the snapshots volume (plan.md 1.): into `<id>.taking`, an online
 * part at a time by a one-off of its own image ({@link portainerSnapshotParts}) and a stop-only one
 * by stopping it cleanly alone, tarring its volumes and starting it again; then `about.json`,
 * last, and the folder renamed `<id>`. A failure removes the partial folder and stops, with every
 * stopped service started again, one that an earlier run stopped and never started included. A part
 * that an earlier restore left partly changed may fail its start or its copy: the snapshot goes on
 * without it.
 */
export async function portainerTake(
  run: SnapshotRun,
  place: PortainerPlace,
  take: PortainerTake,
): Promise<PortainerTaken> {
  const { plan } = place;
  const folder = `${DIR}/${take.id}.taking`;
  // Each online part's copy and secrets file, before anything changes.
  const taken = new Set(take.parts.map((part) => part.name));
  const online = portainerSnapshotParts(plan).filter((part) => taken.has(part.name));
  const values = await stackValues(run);
  const copies = new Map(
    online.map((part) => {
      const { service } = part;
      const secrets =
        service === undefined
          ? "\n"
          : secretsFile(run, portainerServiceEnvironment(plan, service), values, service.name);
      return [part.name, { part, secrets }];
    }),
  );
  const begun = await box(
    place,
    `rm -rf ${DIR}/*.taking && mkdir ${folder} && chmod 1777 ${folder}`,
  );
  if (begun.exitCode !== 0) throw failed("start the snapshot", begun.exitCode);
  /** What this snapshot keeps itself, and so saves once it ends. */
  let own: StoppedByUs | undefined;
  const left: SnapshotPart[] = [];
  try {
    const containers = await stackContainers(place);
    const stopped = take.stopped ?? (await readStopped(place, containers));
    if (take.stopped === undefined) own = stopped;
    const copied = new Map<string, boolean>();
    const copyPart = async (part: SnapshotPart): Promise<boolean> => {
      const of = ofService(containers, part.name);
      if (!part.online) {
        await stopAndTar(run, place, part, of, folder, stopped);
        return true;
      }
      const copy = copies.get(part.name);
      if (copy === undefined) {
        throw new OpsCrewError("INTERNAL", `The stack has no online copy of ${part.name}.`, {
          hint: "This is a bug in OpsCrew; please report it.",
        });
      }
      // Its copy needs it running: one that a restore stopped and never started starts first.
      const asleep = of.filter(({ id }) => stopped.containers.has(id));
      await startAgain(run, place, part, asleep, stopped);
      return copyOnline(place, copy.part, copy.secrets, folder);
    };
    for (const part of take.parts) {
      try {
        const held = await copyPart(part);
        const good = stopped.parts.get(part.name);
        if (held || good === undefined) {
          copied.set(part.name, held);
          continue;
        }
        left.push(part);
        run.deps.reporter.warn(
          `OpsCrew left ${part.name} out of this copy: its volume is empty now, but an earlier restore left it partly changed, so that may be why. Its good copy is the snapshot ${good}.`,
        );
      } catch (error) {
        const good = stopped.parts.get(part.name);
        if (good === undefined) throw error;
        left.push(part);
        run.deps.reporter.warn(
          `OpsCrew could not copy ${part.name} as it is now, which an earlier restore left partly changed: ${errorMessage(error)} Its good copy is the snapshot ${good}, so OpsCrew goes on without this one.`,
        );
      }
    }
    const all = snapshotParts(plan).map((part) => ({ ...part, copied: copied.get(part.name) }));
    const finished = await box(place, finishScript(take.id, take.version, all));
    if (finished.exitCode !== 0) throw failed("finish the snapshot", finished.exitCode);
    const partly = [...stopped.parts].filter(([name]) => copied.get(name) === true);
    return { left, partly: new Map(partly), empty: emptyNames(all) };
  } catch (error) {
    await box(place, `rm -rf ${folder}`).catch(() => undefined);
    throw error;
  } finally {
    // Left as it was, it names containers started since, which the next read leaves out.
    if (own !== undefined) await saveStopped(place, own).catch(() => undefined);
  }
}

/** The names of `parts` whose copy found nothing: they were empty. */
function emptyNames(parts: readonly { name: string; copied?: boolean }[]): string[] {
  return parts.filter((part) => part.copied === false).map((part) => part.name);
}

/**
 * One online part's copy into `folder`, by a one-off of its image with the part's own mounts and
 * the snapshots volume, on the stack's internal network (none for SQLite); `secrets` (its
 * service's, filled in) at {@link SECRETS_FILE}, put before it starts and removed once read. Its
 * output can quote data, so it is never shown. Returns false when SQLite's volume was empty.
 */
async function copyOnline(
  place: PortainerPlace,
  part: PortainerSnapshotPart,
  secrets: string,
  folder: string,
): Promise<boolean> {
  const { service } = part;
  const file = `${folder}/${part.file}`;
  const script = [
    ...(part.file.includes("/") ? [`mkdir -p ${folder}/volumes`] : []),
    `t=${file}.tmp`,
    `(umask 077 && ${part.copy}); r=$?`,
    `if [ "$r" = 0 ] && mv "$t" ${file}; then exit 0; fi`,
    'rm -f "$t"',
    `if [ "$r" = ${NOTHING} ]; then exit ${NOTHING}; fi`,
    "exit 1",
  ].join("\n");
  const result = await serviceOneOff(place, {
    name: part.name,
    image: part.image,
    script,
    secrets,
    mounts: [
      ...part.mounts.map(
        (mount): MountSpec => ({
          type: "volume",
          source: `${place.stack}_${mount.volume}`,
          target: mount.target,
          readOnly: mount.readOnly,
        }),
      ),
      { type: "volume", source: place.volume, target: DIR },
    ],
    network: service === undefined ? "none" : `${place.stack}_internal`,
  });
  if (part.kind === "sqlite" && result.exitCode === NOTHING) return false;
  if (result.exitCode !== 0) {
    throw failed(
      `copy ${part.name} (its output can quote data, so it is not shown)`,
      result.exitCode,
      `Check that ${part.name} runs in your Portainer (the stack ${place.stack}), then try again.`,
    );
  }
  return true;
}

/** A one-off of a service's own image: `script` (sh) with the service's secrets, filled in. */
export interface ServiceOneOff {
  /** The part's name, for messages. */
  name: string;
  image: string;
  script: string;
  /** The env file of the service's secrets ({@link secretsFile}), read before `script`. */
  secrets: string;
  mounts: MountSpec[];
  network: string;
}

/**
 * Runs `input.script` in a one-off of `input.image` with `input.mounts`, on `input.network`, after
 * the secrets file (mode 600, root's, at {@link SECRETS_FILE}) is put into it before it starts and
 * read and removed first thing. Its output can quote data: callers never show it.
 * @throws OpsCrewError `COMMAND_FAILED` that names the secrets file when the container could not
 * be removed.
 */
export async function serviceOneOff(
  place: PortainerPlace,
  input: ServiceOneOff,
): Promise<OneOffResult> {
  const secretsEntry = {
    name: SECRETS_FILE.slice(1),
    type: "file",
    mode: 0o600,
    uid: 0,
    gid: 0,
    data: Buffer.from(input.secrets),
  } as const;
  return runOneOff(
    place.docker,
    {
      image: input.image,
      cmd: ["sh", "-c", `. ${SECRETS_FILE} && rm -f ${SECRETS_FILE}\n${input.script}`],
      labels: { [ONE_OFF_LABEL]: place.volume },
      mounts: input.mounts,
      network: input.network,
    },
    (id) => place.docker.putArchive(id, "/", tarStream([secretsEntry])),
  ).catch((error: unknown) => {
    // A container left behind may hold the service's secrets file: never silently.
    if (!(error instanceof ContainerLeftError)) throw error;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${error.message} It may hold the secrets file of ${input.name}.`,
      { ...(error.hint === undefined ? {} : { hint: error.hint }) },
    );
  });
}

/**
 * Stops each of `ran` (a part's running containers) with {@link STOP_SECONDS} to stop cleanly
 * (023's clean stop), and waits for each to exit.
 * @throws OpsCrewError `COMMAND_FAILED` when Docker killed one (exit 137): its files are not whole,
 * so OpsCrew does not `what` (`copy its files`).
 */
export async function stopCleanly(
  place: PortainerPlace,
  part: Pick<SnapshotPart, "name">,
  ran: readonly DockerContainer[],
  what: string,
): Promise<void> {
  for (const container of ran) await place.docker.stopContainer(container.id, STOP_SECONDS);
  for (const container of ran) {
    if ((await place.docker.waitContainer(container.id)) === KILLED) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `${part.name} did not stop cleanly within ${STOP_SECONDS} seconds (Docker killed it when the time ran out, or it ran out of memory), so OpsCrew did not ${what}.`,
        {
          hint: "Check its logs in Portainer: its program may ignore the stop signal, or need more time or memory. Then try again.",
        },
      );
    }
  }
}

/**
 * A stop-only part (023's clean stop): each of its running containers stopped with
 * {@link STOP_SECONDS} to stop cleanly, its volumes tarred into `<folder>/<file>` from their places
 * in the container (as on servers), and started again; a container Docker killed (exit 137) is not
 * copied. One that OpsCrew stopped before (`stopped`) starts too, unless a restore left its files
 * partly changed.
 */
async function stopAndTar(
  run: SnapshotRun,
  place: PortainerPlace,
  part: SnapshotPart,
  containers: readonly DockerContainer[],
  folder: string,
  stopped: StoppedByUs,
): Promise<void> {
  const volumes = volumesOf(containers);
  if (volumes.length === 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Your Portainer has no container of ${part.name} with its data in the stack ${place.stack}, so OpsCrew could not copy it.`,
      { hint: "Run `opscrew status` to see what runs there, then try again." },
    );
  }
  const isSwarm = portainerTarget(place.plan.target).swarm === true;
  if (isSwarm && place.client !== undefined) {
    // B1 & FR-11310: on Portainer Swarm NEVER call docker stopContainer (Swarm respawns it).
    // Scale affected Swarm services to 0 safely with persisted .swarm-scale counts and scale back.
    const dataNodeId = (await readSwarmDataNode(run.deps.paths)) ?? "aaaaaaaaaaaaaaaaaaaaaaaaa";
    const serviceNames = [part.stopsApp === true ? "app" : part.name];
    const scaler = createPortainerSwarmScaler(place.client, {
      environmentId: place.environmentId ?? portainerTarget(place.plan.target).environmentId,
      stackName: place.stack,
      ...(run.services.portainer?.wait?.sleep === undefined
        ? {}
        : { sleep: run.services.portainer.wait.sleep }),
    });
    const transport = portainerSwarmScaleTransport(run.deps.paths, scaler);
    const dirs = volumes.map((mount) => shellQuote(mount.target.replace(/^\//, ""))).join(" ");
    await runSwarmScaledOperation(
      transport,
      {
        stack: place.stack,
        clusterId: "portainer-swarm",
        dataNodeId,
        reason: "snapshot",
        services: serviceNames,
      },
      async () => {
        const tarred = await box(
          place,
          `umask 077 && tar -C / -cf ${folder}/${part.file}.tmp ${dirs} && tar -tf ${folder}/${part.file}.tmp >/dev/null && mv -f ${folder}/${part.file}.tmp ${folder}/${part.file}`,
          { mounts: volumes },
        );
        if (tarred.exitCode !== 0) throw failed(`copy the files of ${part.name}`, tarred.exitCode);
      },
    );
    return;
  }
  const ran = containers.filter(isUp);
  const again = containers.filter(
    (container) =>
      isUp(container) || (stopped.containers.has(container.id) && !stopped.parts.has(part.name)),
  );
  let copyError: unknown;
  try {
    await rememberStop(place, stopped, ran);
    await stopCleanly(place, part, ran, "copy its files");
    const dirs = volumes.map((mount) => shellQuote(mount.target.replace(/^\//, ""))).join(" ");
    const tarred = await box(place, `umask 077 && tar -C / -cf ${folder}/${part.file} ${dirs}`, {
      mounts: volumes,
    });
    if (tarred.exitCode !== 0) throw failed(`copy the files of ${part.name}`, tarred.exitCode);
  } catch (error) {
    copyError = error;
  }
  await startAgain(run, place, part, again, stopped);
  if (copyError !== undefined) throw copyError;
}

/**
 * Starts a part's `containers` and waits until they serve: only then do they leave `stopped`. When
 * they don't, a part that is listed as partly changed stops again; another goes on as it is.
 * @throws OpsCrewError `COMMAND_FAILED` when one does not start or serve.
 */
export async function startAgain(
  run: SnapshotRun,
  place: PortainerPlace,
  part: SnapshotPart,
  containers: readonly DockerContainer[],
  stopped: StoppedByUs,
): Promise<void> {
  if (containers.length === 0) return;
  try {
    try {
      for (const { id } of containers) await place.docker.startContainer(id);
    } catch {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `${part.name} did not start again in your Portainer.`,
        { hint: `Start it in Portainer (the stack ${place.stack}), then run \`opscrew status\`.` },
      );
    }
    await waitReady(run, place, part, containers);
  } catch (error) {
    const note = stopped.parts.has(part.name) ? stopAgain : rememberStop;
    await note(place, stopped, containers).catch(() => undefined);
    throw error;
  }
  for (const { id } of containers) stopped.containers.delete(id);
}

/** How long a stop-only service has to run again after its copy, healthy where it has a check. */
const READY_TIMEOUT_MS = 5 * 60_000;

/**
 * Waits until each of `started` (a stop-only service's containers) runs again, and answers its
 * health check where it has one, so the next service stops only once this one serves again.
 * @throws OpsCrewError `COMMAND_FAILED` when it does not within {@link READY_TIMEOUT_MS}.
 */
async function waitReady(
  run: SnapshotRun,
  place: PortainerPlace,
  part: SnapshotPart,
  started: readonly DockerContainer[],
): Promise<void> {
  if (started.length === 0) return;
  const ids = new Set(started.map((container) => container.id));
  const wait = run.services.portainer?.wait;
  const ready = await pollUntil(
    async () => {
      const now = (await stackContainers(place)).filter((container) => ids.has(container.id));
      const up = now.every(
        (container) =>
          container.state === "running" &&
          (container.health === undefined || container.health === "healthy"),
      );
      return now.length === ids.size && up ? true : undefined;
    },
    {
      timeoutMs: READY_TIMEOUT_MS,
      intervalMs: 5_000,
      ...(wait?.sleep === undefined ? {} : { sleep: wait.sleep }),
      ...(wait?.now === undefined ? {} : { now: wait.now }),
    },
  );
  if (ready !== undefined) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${part.name} did not run again and answer its health check within 5 minutes of its copy in your Portainer, so OpsCrew stopped no other service.`,
    {
      hint: `See why in Portainer (the stack ${place.stack}, the ${part.name} container's logs), then run \`opscrew status\`.`,
    },
  );
}

/**
 * The busybox script that writes `about.json` in `<id>.taking` (plan.md 1.: each part's kind, file,
 * size and image (a service's, the catalog's pin the stack runs), or `skipped`, with `empty` when
 * there was nothing to copy), makes it root's
 * with files 600 and the folder 700, and renames it `<id>`. Every name, kind and file is the plan's
 * (checked letters, digits and hyphens), the id letters and digits, the version a checked digest.
 */
function finishScript(
  id: string,
  version: string,
  parts: readonly (SnapshotPart & { copied?: boolean })[],
): string {
  const folder = `${DIR}/${id}.taking`;
  const entries = parts.flatMap((part, index) => [
    ...(index > 0 ? ["  printf ,"] : []),
    part.copied === true
      ? `  printf '{"name":"${part.name}","kind":"${part.kind}","file":"${part.file}","size":%s${part.image === undefined ? "" : `,"image":"${part.image}"`}}' "$(stat -c %s ${folder}/${part.file})"`
      : `  printf '{"name":"${part.name}","kind":"${part.kind}","skipped":true${part.copied === false ? ',"empty":true' : ""}}'`,
  ]);
  const permissions = parts.some((part) => part.file.includes("/"))
    ? `chown -R 0:0 ${folder} && find ${folder} -type d -exec chmod 700 {} + && find ${folder} -type f -exec chmod 600 {} +`
    : `chown -R 0:0 ${folder} && chmod 600 ${folder}/* && chmod 700 ${folder}`;
  return [
    "set -e",
    "{",
    `  printf '{"id":"${id}","kind":"manual","taken":"%s","version":"${version}","services":[' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"`,
    ...entries,
    "  printf ']}\\n'",
    `} > ${folder}/.about`,
    `mv ${folder}/.about ${folder}/about.json`,
    permissions,
    `rm -rf ${DIR}/${id} && mv ${folder} ${DIR}/${id}`,
  ].join("\n");
}
