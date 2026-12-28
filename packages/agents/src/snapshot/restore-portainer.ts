/**
 * `opscrew restore` in the user's Portainer (024 plan.md 4. and 6., D14), through its Docker API as
 * Portainer's snapshots are taken: the snapshot's record and the running version read from the
 * snapshots volume, the images from the stack's containers; once approved, the app's web, workers
 * and cron stop, the parts restored are copied as they are now (a snapshot by hand), and each part
 * is put back exactly as `partRestore` says (stop-only kinds stopped cleanly, put back by a busybox
 * one-off, started again; the databases loaded by a one-off of their own image with their
 * secrets), then the app starts. A restore that fails puts that copy back; when that fails too, the
 * app stays stopped and the message says where the copy is. What OpsCrew stopped is noted in the
 * snapshots volume (`StoppedByUs`), so a later restore that succeeds starts it again.
 */
import type { DockerContainer, MountSpec } from "@opscrew/connector-docker";
import type { GitHubClient } from "@opscrew/connector-github";
import { COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import { errorMessage, listText, OpsCrewError } from "@opscrew/core";
import {
  companionsInOrder,
  FILES_VOLUME,
  loginsLoadNotes,
  NO_VERSION_MARK,
  PORTAINER_COMPOSE_FILE,
  partRestore,
  portainerDeployBranch,
  portainerServiceEnvironment,
  portainerTarget,
  RESTORED_IMAGE_FILE,
  type SnapshotPart,
  SQLITE_VOLUME,
  snapshotParts,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { readSwarmDataNode } from "../portainer/swarm";
import { NOTHING_CHANGED } from "../promote/shared";
import { STOP_SECONDS } from "../retarget/sides/types";
import { shortDigest } from "../rollback/versions";
import { gitClient, githubClientFromToken, githubCoordinates } from "../shared";
import { lowDisk } from "./disk";
import { HELD_LINES, rollbackMarkScript } from "./marks";
import {
  appContainers,
  box,
  companionContainers,
  copyThere,
  DIR,
  deploysText,
  failed,
  isUp,
  noteChange,
  ofService,
  type PortainerPlace,
  type PortainerProbe,
  partlyChanged,
  portainerPlace,
  portainerProbe,
  portainerTake,
  readStopped,
  rememberStop,
  type StoppedByUs,
  saveStopped,
  secretsFile,
  serviceOneOff,
  stackContainers,
  stackValues,
  startAgain,
  startInPortainer,
  stopAgain,
  stopCleanly,
  volumesOf,
} from "./portainer";
import {
  approveRestore,
  checkImages,
  checkVersion,
  chooseParts,
  type Holder,
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
} from "./restore-checks";
import {
  type BucketAbout,
  bucketAbout,
  bucketServers,
  copyToPortainer,
  offsiteBucket,
  type RestoreServices,
} from "./restore-offsite";
import type { SnapshotRun } from "./run";
import { aboutOf, emptyParts, snapshotIdAt } from "./store";
import {
  createPortainerSwarmScaler,
  portainerSwarmScaleTransport,
  runSwarmScaledOperation,
} from "./swarm";

/**
 * The mark a rollback leaves on data it restored ({@link RESTORED_IMAGE_FILE}, 024 plan.md D19):
 * the image it is for, and the way out of a stuck rollback.
 */
export interface RestoredMark {
  image: string;
  /** The command that gets a stuck rollback out (the mark's second line). */
  wayOut: string;
  /**
   * The third line, `restored`: the data is the image's snapshot, whole, so the keep rollback to
   * that image may go ahead on it.
   */
  restored?: true;
}

/** Writes the mark ({@link rollbackMarkScript}). */
export function markScript(mark: RestoredMark): string {
  return rollbackMarkScript([
    mark.image,
    mark.wayOut,
    ...(mark.restored === true ? ["restored"] : []),
  ]);
}

/** Removes the mark. What says that data is partly changed stays. */
export const UNMARK = rollbackMarkScript([]);

/**
 * The rollback's mark in the snapshots volume (which exists), read-only; `undefined` without one.
 * It is the one beneath what says that data is partly changed, which `readStopped` reads.
 */
export async function readMarkIn(place: PortainerPlace): Promise<RestoredMark | undefined> {
  const read = await box(
    place,
    `if [ -f ${RESTORED_IMAGE_FILE} ]; then echo mark; cat ${RESTORED_IMAGE_FILE}; fi`,
    { readOnly: true },
  );
  if (read.exitCode !== 0) throw failed(`read ${RESTORED_IMAGE_FILE}`, read.exitCode);
  const [first, ...lines] = read.stdout.split(/\r?\n/);
  if (lines[0] === NO_VERSION_MARK) lines.splice(0, HELD_LINES);
  const [image = "", wayOut = "", third] = lines;
  if (first !== "mark" || image === "") return undefined;
  return { image, wayOut, ...(third === "restored" ? { restored: true as const } : {}) };
}

/**
 * True when the deploy branch's `compose.yaml` names `image` (by its digest), which Portainer
 * deploys; false when it names another or can't be read (`api` without `fileText` included).
 */
export async function deployBranchNames(
  plan: DeployPlan,
  github: { api: Partial<Pick<GitHubClient, "fileText">>; owner: string; repo: string },
  image: string,
): Promise<boolean> {
  const digest = image.slice(image.lastIndexOf("@") + 1);
  try {
    const text = await github.api.fileText?.(
      github.owner,
      github.repo,
      PORTAINER_COMPOSE_FILE,
      portainerDeployBranch(plan),
    );
    return text?.includes(`@${digest}`) === true;
  } catch {
    // Unread, it may name another version: the caller keeps that one off the data.
    return false;
  }
}

/** The record of the snapshot `id` in the volume (`about <json>`), when it is complete. */
export async function readRecord(
  place: PortainerPlace,
  id: string,
): Promise<BucketAbout | undefined> {
  const script = [
    `if [ -f ${DIR}/${id}/about.json ]; then printf 'about '; cat ${DIR}/${id}/about.json; fi`,
    "exit 0",
  ].join("\n");
  const result = await box(place, script, { readOnly: true });
  if (result.exitCode !== 0) throw failed("read its snapshots", result.exitCode);
  const text = /^about (\{.*\})$/m.exec(result.stdout)?.[1];
  const about = text === undefined ? undefined : aboutOf(text);
  return about?.id === id && text !== undefined ? { about, text } : undefined;
}

/**
 * The volume's probe with a free id for the copy taken just before a restore: the clock's second,
 * or the next one that neither holds a snapshot nor is `restoring`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the volume's disk is too low for the copy.
 */
export async function probeFree(
  run: SnapshotRun,
  place: PortainerPlace,
  restoring: string,
): Promise<{ saved: string; probed: PortainerProbe }> {
  const { clock } = run.deps;
  let saved = snapshotIdAt(clock.now());
  let probed = await portainerProbe(place, saved);
  for (let second = 1; saved === restoring || probed.taken; second++) {
    saved = snapshotIdAt(new Date(clock.now().getTime() + second * 1000));
    probed = await portainerProbe(place, saved);
  }
  const low = lowDisk(probed.disk, "in your Portainer");
  if (low !== undefined) throw low;
  return { saved, probed };
}

/** The app stack's volume of each part of the app's own: SQLite's and the kept folder's. */
const APP_VOLUMES: Partial<Record<SnapshotPart["kind"], string>> = {
  sqlite: SQLITE_VOLUME,
  files: FILES_VOLUME,
};

/** The image the first container of each service in `containers` runs, by service. */
export function imagesOf(containers: readonly DockerContainer[]): Map<string, string> {
  const images = new Map<string, string>();
  for (const container of containers) {
    const service = container.labels[COMPOSE_SERVICE_LABEL];
    if (service !== undefined && !images.has(service)) images.set(service, container.image);
  }
  return images;
}

/**
 * Puts each of `parts` back from the snapshot `from` (`partRestore`): a part that stops has its
 * running containers stopped cleanly (noted in `stopped` first), put back by a busybox one-off with
 * its volumes read-write and the snapshots volume read-only, and those in `ran` started and waited
 * for; `load` runs in a one-off of the service's image with its secrets on the stack's network. A
 * part in `empty` held nothing in that snapshot, so its volume is emptied. Any other has its file
 * there, checked before its data is emptied or dropped.
 */
export async function putBack(
  run: SnapshotRun,
  place: PortainerPlace,
  parts: readonly SnapshotPart[],
  from: string,
  ran: ReadonlySet<string>,
  stopped: StoppedByUs,
  empty: ReadonlySet<string>,
): Promise<void> {
  const { plan } = place;
  const values = await stackValues(run);
  for (const part of parts) {
    const restore = partRestore(part);
    const file = `${DIR}/${from}/${part.file}`;
    const there = copyThere(file);
    const containers = ofService(await stackContainers(place), part.name);
    const appVolume =
      part.kind === "volume" ? (part.volumeKey ?? part.name) : APP_VOLUMES[part.kind];
    const mounts: MountSpec[] =
      appVolume !== undefined
        ? [{ type: "volume", source: `${place.stack}_${appVolume}`, target: "/data" }]
        : volumesOf(containers).map((mount) => ({ ...mount, readOnly: false }));
    const started = containers.filter((container) => ran.has(container.id));
    const isSwarm = portainerTarget(plan.target).swarm === true;
    if (isSwarm && place.client !== undefined && restore.stop && restore.put !== undefined) {
      // B1 & FR-11310: on Portainer Swarm NEVER call docker stopContainer; scale service to 0 safely.
      const dataNodeId = (await readSwarmDataNode(run.deps.paths)) ?? "aaaaaaaaaaaaaaaaaaaaaaaaa";
      const scaler = createPortainerSwarmScaler(place.client, {
        environmentId: place.environmentId ?? portainerTarget(plan.target).environmentId,
        stackName: place.stack,
        ...(run.services.portainer?.wait?.sleep === undefined
          ? {}
          : { sleep: run.services.portainer.wait.sleep }),
      });
      const transport = portainerSwarmScaleTransport(run.deps.paths, scaler);
      const files = empty.has(part.name)
        ? "find /data -mindepth 1 -delete"
        : `${there}${restore.put(file)}`;
      await runSwarmScaledOperation(
        transport,
        {
          stack: place.stack,
          clusterId: "portainer-swarm",
          dataNodeId,
          reason: "restore",
          services: [part.stopsApp === true ? "app" : part.name],
        },
        async () => {
          const put = await box(place, files, { readOnly: true, mounts });
          if (put.exitCode !== 0) throw failed(`put back the files of ${part.name}`, put.exitCode);
        },
      );
    } else {
      if (restore.stop) {
        const running = containers.filter(isUp);
        await rememberStop(place, stopped, running);
        await stopCleanly(place, part, running, "restore its files");
      }
      if (restore.put !== undefined) {
        const files = empty.has(part.name)
          ? "find /data -mindepth 1 -delete"
          : `${there}${restore.put(file)}`;
        const put = await box(place, files, { readOnly: true, mounts });
        if (put.exitCode !== 0) throw failed(`put back the files of ${part.name}`, put.exitCode);
      }
      if (restore.stop) {
        await startAgain(run, place, part, started, stopped);
      }
    }
    if (restore.load !== undefined) {
      const service = plan.services.find((each) => each.name === part.name);
      if (service === undefined || part.image === undefined) {
        throw new OpsCrewError("INTERNAL", `The plan has no service ${part.name} to load.`, {
          hint: "This is a bug in OpsCrew; please report it.",
        });
      }
      const loaded = await serviceOneOff(place, {
        name: part.name,
        image: part.image,
        script: `${there}${restore.load(file)}`,
        secrets: secretsFile(run, portainerServiceEnvironment(plan, service), values, part.name),
        mounts: [{ type: "volume", source: place.volume, target: DIR, readOnly: true }],
        network: `${place.stack}_internal`,
      });
      if (loaded.exitCode !== 0) {
        throw failed(
          `restore ${part.name} (its output can quote data, so it is not shown)`,
          loaded.exitCode,
          `Check that ${part.name} runs in your Portainer (the stack ${place.stack}), then try again.`,
        );
      }
      for (const note of loginsLoadNotes(loaded.stderr)) run.deps.reporter.warn(note);
    }
    if (restore.after !== undefined) {
      const after = await box(place, restore.after, { readOnly: true, mounts });
      if (after.exitCode !== 0) throw failed(`finish the restore of ${part.name}`, after.exitCode);
    }
  }
}

/** The ids of the containers among `containers` that run, or that Docker keeps restarting. */
export function runningIds(containers: readonly DockerContainer[]): Set<string> {
  return new Set(containers.filter(isUp).map((container) => container.id));
}

/** How the app is once a restore ends. */
export interface AppAgain {
  /** For the middle of a sentence: `the app runs again`, `the app stays stopped`. */
  app: string;
  /** Whether OpsCrew started it. */
  started: boolean;
  /** Why it stays stopped and what to do, as sentences of their own, when OpsCrew keeps it so. */
  held?: string;
}

/** A restore's stop: what runs again once each put-back ends, and the app's start. */
export interface Stopping {
  /** The containers a restore of the snapshot starts: those that ran, and those OpsCrew stopped. */
  ran: Set<string>;
  /**
   * Those that putting the copy from just before back starts: not a service that OpsCrew keeps
   * stopped because an earlier restore left its files, and so that copy, partly changed.
   */
  before: Set<string>;
  /** The parts without a copy from just before: listed already, and OpsCrew could not copy them. */
  left: SnapshotPart[];
  /** The parts that held nothing just before. */
  empty: Set<string>;
  /**
   * Once the data is back: saves the note as `stopped` says it now, then starts the app and what
   * else OpsCrew stopped, unless data is still partly changed.
   */
  startApp(): Promise<AppAgain>;
}

/** Why the app stays stopped on what `stopped` lists, and the way back; `ours`: OpsCrew stopped it. */
async function keptOn(
  run: SnapshotRun,
  place: PortainerPlace,
  stopped: StoppedByUs,
  ours: boolean,
): Promise<string> {
  const { what, commands, older } = partlyChanged(run, stopped.parts);
  const then = ours
    ? "the app starts once all of it is back."
    : `OpsCrew has no record of stopping the app itself, so once all of it is back, start it with \`opscrew restart${run.flags}\`.`;
  return `${what}, so OpsCrew does not start the app on it. To put back the data from just before that restore, run ${commands}: ${then} ${older} ${await deploysText(place)}`;
}

/**
 * Before a restore in the user's Portainer: the app's running containers among `containers`, then
 * its companions', stop
 * (noted in `stopped` first), `parts` are copied as they are now into the snapshot `saved`
 * ({@link portainerTake}), what is about to change is noted, and `mark` runs (the rollback's mark).
 * When one of them fails, nothing was changed: the app starts again and the error adds `failure`,
 * which gets how the app is. With `hold`, an app that did not run stays stopped, for that reason.
 */
export async function stopAndSave(
  run: SnapshotRun,
  place: PortainerPlace,
  input: {
    containers: readonly DockerContainer[];
    stopped: StoppedByUs;
    saved: string;
    version: string;
    parts: readonly SnapshotPart[];
    failure: (app: string) => string;
    mark?: () => Promise<void>;
    hold?: string;
  },
): Promise<Stopping> {
  const { containers, stopped, saved, parts } = input;
  const running = runningIds(containers);
  const app = appContainers(run.plan, containers);
  const appRan = app.filter((container) => running.has(container.id));
  const companions = companionContainers(run.plan, containers);
  const companionsRan = companions.filter((container) => running.has(container.id));
  const earlier = new Map(stopped.parts);
  const ran = new Set([...running, ...stopped.containers.keys()]);
  const partly = [...earlier.keys()].flatMap((name) => ofService(containers, name));
  const before = new Set(ran);
  for (const { id } of partly) if (!running.has(id)) before.delete(id);
  const startApp = async (): Promise<AppAgain> => {
    // Before anything starts: a cut from here on leaves whole data noted as whole.
    await saveStopped(place, stopped).catch((error: unknown) => {
      run.deps.reporter.warn(
        `${errorMessage(error)} So it may still call data partly changed that is back, which keeps the next deploy from starting. Run the same restore again to correct it.`,
      );
    });
    // An app that ran when this restore began runs again: somebody had started it on that data.
    if (appRan.length === 0) {
      const ours = app.some(({ id }) => stopped.containers.has(id));
      const held = [
        ...(input.hold === undefined ? [] : [input.hold]),
        ...(stopped.parts.size === 0 ? [] : [await keptOn(run, place, stopped, ours)]),
      ];
      if (held.length > 0) {
        return { app: "the app stays stopped", started: false, held: held.join(" ") };
      }
    }
    const whole = (container: DockerContainer) =>
      stopped.containers.has(container.id) &&
      !stopped.parts.has(container.labels[COMPOSE_SERVICE_LABEL] ?? "");
    const own = app.filter(whole);
    const beside = companions.filter(whole);
    const services = containers.filter(
      (each) => whole(each) && !own.includes(each) && !beside.includes(each),
    );
    for (const container of [...services, ...beside, ...own]) {
      await place.docker.startContainer(container.id);
      stopped.containers.delete(container.id);
    }
    // Left as it was, it names containers started since, which the next read leaves out.
    await saveStopped(place, stopped).catch(() => undefined);
    return own.length > 0
      ? { app: "the app runs again", started: true }
      : { app: "the app stays stopped, as it was", started: false };
  };
  const isSwarm = portainerTarget(place.plan.target).swarm === true;
  if (isSwarm && place.client !== undefined) {
    // B1 & FR-11310: on Portainer Swarm NEVER call docker.stopContainer on the app/companions.
    // Scale app (+ companions) to 0 using the crash-safe scaler and restore them in startApp().
    const dataNodeId = (await readSwarmDataNode(run.deps.paths)) ?? "aaaaaaaaaaaaaaaaaaaaaaaaa";
    const swarmServices = ["app", ...companionsInOrder(place.plan).map((c) => c.name)];
    const scaler = createPortainerSwarmScaler(place.client, {
      environmentId: place.environmentId ?? portainerTarget(place.plan.target).environmentId,
      stackName: place.stack,
      ...(run.services.portainer?.wait?.sleep === undefined
        ? {}
        : { sleep: run.services.portainer.wait.sleep }),
    });
    const transport = portainerSwarmScaleTransport(run.deps.paths, scaler);
    const recorded: Record<string, number> = {};
    for (const svc of swarmServices) recorded[svc] = await scaler.getReplicas(svc);
    await transport.writeRecord({
      version: 1,
      stack: place.stack,
      clusterId: "portainer-swarm",
      dataNodeId,
      recordedAt: run.deps.clock.now().toISOString(),
      reason: "restore",
      services: recorded,
    });
    const swarmStartApp = async (): Promise<AppAgain> => {
      for (const [svc, count] of Object.entries(recorded)) {
        await scaler.setReplicas(svc, count);
      }
      await transport.clearRecord();
      return { app: "the app runs again", started: true };
    };
    try {
      for (const svc of swarmServices) await scaler.setReplicas(svc, 0);
      for (const svc of swarmServices) await scaler.waitStopped(svc);
      const take = { id: saved, version: input.version, parts, stopped };
      const { left, empty } = await portainerTake(run, place, take);
      await input.mark?.();
      return { ran, before, left, empty: new Set(empty), startApp: swarmStartApp };
    } catch (error) {
      const again = await swarmStartApp();
      throw new OpsCrewError(
        error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
        `${errorMessage(error)} ${input.failure(again.app)}${heldText(again)}`,
        error instanceof OpsCrewError && error.hint !== undefined ? { hint: error.hint } : {},
      );
    }
  }
  try {
    await rememberStop(place, stopped, [...appRan, ...companionsRan]);
    for (const container of appRan) await place.docker.stopContainer(container.id);
    // They write to the app's folders too: a database's files never change under it.
    for (const container of [...companionsRan].reverse()) {
      await place.docker.stopContainer(container.id, STOP_SECONDS);
    }
    const take = { id: saved, version: input.version, parts, stopped };
    const { left, empty } = await portainerTake(run, place, take);
    await noteChange(place, stopped, containers, parts, saved);
    await input.mark?.();
    return { ran, before, left, empty: new Set(empty), startApp };
  } catch (error) {
    stopped.parts = earlier;
    const again = await startApp();
    throw new OpsCrewError(
      error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
      `${errorMessage(error)} ${input.failure(again.app)}${heldText(again)}`,
      error instanceof OpsCrewError && error.hint !== undefined ? { hint: error.hint } : {},
    );
  }
}

/** {@link AppAgain.held} after another sentence. */
export function heldText(again: AppAgain): string {
  return again.held === undefined ? "" : ` ${again.held}`;
}

/**
 * True when the snapshot `about` holds data from before the restore that failed after taking the
 * copy `saved`: that copy, or an older snapshot. One taken since may hold the partly changed data.
 */
function fromBefore(about: BucketAbout["about"], saved: string): boolean {
  // A snapshot by hand is named by its time, as `saved` is; one before a release by its version.
  const when = /^\d{8}T\d{6}Z$/.test(about.id) ? about.id : snapshotIdAt(new Date(about.taken));
  return about.id === saved || when < saved;
}

/**
 * What the approval of a restore of `parts` says when an earlier one left some of them partly
 * changed, as `stopped` has it: what the app wrote to them since is replaced too, and how to keep
 * it. `undefined` when none is listed.
 */
function earlierText(
  run: SnapshotRun,
  parts: readonly SnapshotPart[],
  stopped: StoppedByUs,
): string | undefined {
  const among = (listed: ReadonlyMap<string, string>) =>
    parts.flatMap(({ name }) => (listed.has(name) ? [name] : []));
  const ended = among(stopped.ended);
  const listed = among(stopped.parts);
  const restart = `run \`opscrew restart${run.flags}\``;
  const start = `${startInPortainer(stopped.services)}, then ${restart}`;
  const said = [
    ...(ended.length === 0
      ? []
      : [
          `The app ran since an earlier restore left ${listText(ended)} partly changed, so this also replaces everything it wrote there since. To keep that instead, refuse this${stopped.services.length === 0 ? ` and ${restart}` : `, ${start}`}.`,
        ]),
    ...(listed.length === 0
      ? []
      : [
          `An earlier restore left ${listText(listed)} partly changed. If somebody ran the app after that restore, this also replaces everything it wrote there since. To keep that instead, refuse this, ${start}.`,
        ]),
  ];
  return said.length === 0 ? undefined : said.join(" ");
}

/** True when `mark`'s way out is the restore of the snapshot `id`. */
function leadsOut(mark: RestoredMark, id: string): boolean {
  return new RegExp(`^opscrew restore ${id}( |$)`).test(mark.wayOut);
}

/** The repository whose deploy branch {@link settleMark} reads, or `undefined` without one. */
async function repositoryOf(run: SnapshotRun) {
  const { deps, services } = run;
  try {
    const api = services.github === undefined ? await githubClientFromToken(deps) : services.github;
    if (api === undefined || api === null) return undefined;
    return { api, ...(await githubCoordinates(gitClient(deps), deps.env)) };
  } catch {
    return undefined;
  }
}

/**
 * Once the snapshot `id` of the version `version` (`sha256:<hex>`) is back whole: the mark a
 * stuck rollback left on the data ({@link RESTORED_IMAGE_FILE}), when its way out (its second line)
 * is this restore. When the deploy branch names that version, the mark goes and the stack's next
 * deploy starts; otherwise (or unread) Portainer would deploy another version on this data, so the
 * mark is rewritten for this version, whole, its way out the keep rollback to it, which writes it
 * back to the branch. Says which, and whether the app runs (`started`). True when there was one.
 */
async function settleMark(
  run: SnapshotRun,
  place: PortainerPlace,
  restored: { id: string; version: string; started: boolean },
): Promise<boolean> {
  const { id, version } = restored;
  const { deps, plan, environment } = run;
  const mark = await readMarkIn(place);
  if (mark === undefined || !leadsOut(mark, id)) return false;
  const image = `${mark.image.slice(0, mark.image.lastIndexOf("@"))}@${version}`;
  const repository = await repositoryOf(run);
  if (repository !== undefined && (await deployBranchNames(plan, repository, image))) {
    const removed = await box(place, UNMARK);
    if (removed.exitCode !== 0) throw failed(`remove ${RESTORED_IMAGE_FILE}`, removed.exitCode);
    deps.reporter.info(
      `OpsCrew removed ${RESTORED_IMAGE_FILE}, which a rollback left to keep other versions off the data it restored${restored.started ? ", and the app runs again." : ": the stack's next deploy starts the app again (redeploy it in Portainer)."}`,
    );
    return true;
  }
  // As `opscrew rollback` names itself: the app's and the environment's flags, always.
  const flags = `${await appFlag(deps.paths.root, deps.paths.app)} --env ${environment}`;
  const back = `opscrew rollback${flags} --to ${version} --database keep`;
  const marked = await box(place, markScript({ image, wayOut: back, restored: true }));
  if (marked.exitCode !== 0) throw failed(`rewrite ${RESTORED_IMAGE_FILE}`, marked.exitCode);
  const branch = portainerDeployBranch(plan);
  deps.reporter.warn(
    `The deploy branch ${branch} names another version than this snapshot's (${shortDigest(version)}), or OpsCrew could not read it, so Portainer would deploy that one on this data. OpsCrew marked the data for ${shortDigest(version)} in ${RESTORED_IMAGE_FILE} instead of removing the mark. Run \`${back}\`: it writes that version back to the branch, starts it, and removes the mark.`,
  );
  return true;
}

/**
 * The restore in the user's Portainer: the record in the snapshots volume (or in the bucket with
 * `--from offsite`, copied into the volume once approved), the running version and the stack's
 * images read and checked, approved, then restored ({@link putBack}) between the app's stop and
 * start, with the copy taken just before put back on failure. A whole restore of the running
 * version's data also removes the mark of a stuck rollback.
 */
export async function restoreInPortainer(
  run: SnapshotRun,
  services: RestoreServices,
  id: string,
  options: RestoreSnapshotOptions,
): Promise<RestoredSnapshot> {
  const { deps, plan, environment, flags } = run;
  const place = await portainerPlace(run);
  // 1. What the volume holds and the stack runs, read-only; a free id for the copy just before.
  let record = await readRecord(place, id);
  const { saved, probed } = await probeFree(run, place, id);
  const containers = await stackContainers(place);
  // 2. The record: in the volume, or in the bucket when the volume lacks it (a complete snapshot in
  // the volume is used as it is, also with --from offsite; the bucket's copy replaces a folder
  // without about.json, which never completed).
  const bucket =
    options.from === "offsite" && record === undefined
      ? await offsiteBucket(run, services, `opscrew restore ${id}${flags} --from offsite`)
      : undefined;
  if (bucket !== undefined) {
    record = (await bucketServers(run, bucket, id)).includes(APP_SERVER)
      ? await bucketAbout(run, bucket, options.identity as string, id, APP_SERVER)
      : undefined;
  }
  if (record === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no snapshot ${id}${bucket === undefined ? " in your Portainer" : ` in its off-server ${bucket.noun}`}. ${NOTHING_CHANGED}`,
      { hint: `\`opscrew snapshot list${flags}\` shows its snapshots.` },
    );
  }
  const found: Omit<Holder, "parts"> = {
    server: APP_SERVER,
    name: "your Portainer",
    about: record.about,
    text: record.text,
    images: imagesOf(containers),
    planParts: snapshotParts(plan),
  };
  const [holder] = chooseParts(run, id, [found], options.only);
  const parts = (holder as Holder).parts;
  const allow = options.allowOtherVersion === true;
  checkVersion(run, id, record.about.version, probed.version, allow);
  checkImages(run, id, [holder as Holder], allow);
  const where = "in your Portainer";
  const said = earlierText(run, parts, await readStopped(place, containers));
  await approveRestore(run, {
    id,
    holders: [holder as Holder],
    where,
    options,
    approvalFile: false,
    ...(said === undefined ? {} : { earlier: said }),
  });
  // 3. The copy from the bucket; then the app stops, the data is copied first, and restored.
  if (bucket !== undefined) {
    deps.reporter.step(
      `Copying the snapshot ${id} from the off-server ${bucket.noun} to your Portainer`,
    );
    await copyToPortainer(run, bucket, options.identity as string, place, {
      id,
      server: APP_SERVER,
      record,
    });
  }
  deps.reporter.step(
    `Restoring the snapshot ${id} in your Portainer: the app stops until its data is back`,
  );
  const whole = !allow && options.only === undefined;
  const stopped = await readStopped(place, containers);
  // Parts whose data from just before is itself what an earlier restore left.
  const earlier = new Map(stopped.parts);
  // Those this snapshot does not mend, since it was taken after that restore failed.
  const { about } = record;
  const unmended = parts.filter(({ name }) => {
    const first = earlier.get(name);
    return first !== undefined && !fromBefore(about, first);
  });
  const app = appContainers(plan, containers);
  // A rollback that did not end keeps its app stopped, until the restore that is its way out.
  const mark = app.some(isUp) ? undefined : await readMarkIn(place);
  // Part by part, as the note's commands go, it ends it too: with the last part it left partly
  // changed, the data is back.
  const lastPart =
    mark !== undefined &&
    mark.restored !== true &&
    earlier.size > 0 &&
    [...earlier.keys()].every((name) =>
      parts.some((part) => part.name === name && !unmended.includes(part)),
    );
  // Meanwhile another version's data does not count as back: that rollback's end needs its own.
  const foreign = mark !== undefined && mark.restored !== true && about.version !== probed.version;
  const ends = !allow && (whole || lastPart);
  const hold =
    mark === undefined || (ends && leadsOut(mark, id))
      ? undefined
      : `A rollback that did not end marked its data (${RESTORED_IMAGE_FILE}). Run \`${mark.wayOut}\`.`;
  // What was stopped before, by somebody else as far as OpsCrew can tell: it stays so.
  const stops = parts.filter((part) => partRestore(part).stop).map((part) => part.name);
  const others = [...app, ...stops.flatMap((name) => ofService(containers, name))].filter(
    (each) => !isUp(each) && !stopped.containers.has(each.id),
  );
  const { ran, before, left, empty, startApp } = await stopAndSave(run, place, {
    containers,
    stopped,
    saved,
    version: probed.version,
    parts,
    failure: (now) =>
      `So OpsCrew could not copy the current data before the restore, and changed nothing; ${now}.`,
    ...(hold === undefined ? {} : { hold }),
  });
  const audit = (outcome: string) =>
    deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "restore a snapshot",
      target: "portainer",
      decision: "approved",
      detail: `${id}: ${parts.map((part) => part.name).join(", ")}: ${outcome}`,
    });
  /** The copy from just before holds data that an earlier restore left partly changed. */
  const partly = parts.some((part) => earlier.has(part.name));
  const without = listText(left.map((part) => part.name));
  try {
    const again = unmended.length > 0 ? before : ran;
    await putBack(run, place, parts, id, again, stopped, emptyParts(about));
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    try {
      const copied = parts.filter((part) => !left.includes(part));
      await putBack(run, place, copied, saved, before, stopped, empty);
      // Without a copy from just before, a service stays as listed, and stopped.
      const now = (await stackContainers(place)).filter(isUp);
      const still = left.filter((part) => partRestore(part).stop);
      await stopAgain(
        place,
        stopped,
        still.flatMap((part) => ofService(now, part.name)),
      );
    } catch {
      await audit("failed, and its put-back failed too");
      const deploys = await deploysText(place);
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Restoring the snapshot ${id} failed (${said}), and putting the data back as it was before the restore failed too, so it may be partly changed, and the app was not started. The copy from just before the restore is the snapshot ${saved} in your Portainer${!partly ? "" : ", which holds what an earlier restore left partly changed"}.`,
        {
          hint:
            earlier.size === 0
              ? `Once the cause is fixed, restore it with \`opscrew restore ${saved}${flags}\`, then run \`opscrew status${flags}\`. ${deploys}`
              : `Once the cause is fixed, put back the data from before the first of them with ${partlyChanged(run, stopped.parts).commands}, then run \`opscrew status${flags}\`. ${partlyChanged(run, stopped.parts).older} ${deploys}`,
        },
      );
    }
    stopped.parts = new Map(earlier);
    const again = await startApp();
    await audit(`failed, put back as it was (${saved})`);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Restoring the snapshot ${id} failed (${said}), so OpsCrew put the data back as it was before the restore (the snapshot ${saved})${left.length === 0 ? `, and ${again.app}: nothing changed.` : `, except ${without}, which it could not copy first, and ${again.app}.`}${heldText(again)}`,
      { hint: "Fix what it names, then try again." },
    );
  }
  if (!foreign) {
    for (const part of parts) if (!unmended.includes(part)) stopped.parts.delete(part.name);
  }
  const { started, held } = await startApp();
  await audit("restored");
  // The data of the version that runs is back, whole: a stuck rollback's mark goes (D19).
  const settled =
    ends && (await settleMark(run, place, { id, version: record.about.version, started }));
  deps.reporter.success(
    `Restored the snapshot ${id} of ${environment} ${where} (${listText(parts.map((part) => part.name))}). ${
      partly
        ? `The data from just before, which an earlier restore left partly changed, is the snapshot ${saved}${left.length === 0 ? "" : `, without ${without}`}.`
        : `The data from just before is the snapshot ${saved}: \`opscrew restore ${saved}${flags}\` puts it back.`
    }`,
  );
  if (held !== undefined) {
    const one = parts.length === 1;
    const since = foreign
      ? ` The snapshot ${id} is of another version, and a rollback of this app did not end, so ${listText(parts.map((part) => part.name))} ${one ? "stays" : "stay"} on the list until a snapshot of the version that ran puts ${one ? "it" : "them"} back.`
      : unmended.length === 0
        ? ""
        : ` The snapshot ${id} was taken after an earlier restore failed, so it may hold partly changed data too.`;
    deps.reporter.warn(`The app stays stopped.${since} ${held}`);
  } else if (stopped.parts.size > 0) {
    const { what, commands, older } = partlyChanged(run, stopped.parts);
    deps.reporter.warn(
      `${what}. To put that data back, run ${commands}. ${older} ${await deploysText(place)}`,
    );
  } else if (others.length > 0 && !settled) {
    const names = [...imagesOf(others).keys()];
    const one = names.length === 1;
    deps.reporter.warn(
      `${listText(names)} ${one ? "was" : "were"} stopped before this restore, and OpsCrew has no record of stopping ${one ? "it, so it stays" : "them, so they stay"} stopped. \`opscrew restart${flags}\` starts everything in the app's stack again.`,
    );
  }
  return {
    id,
    where,
    services: parts.map((part) => ({ name: part.name })),
    saved: { [APP_SERVER]: saved },
  };
}
