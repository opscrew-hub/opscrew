/**
 * `opscrew restore <id>` on the user's own Docker Swarm (feature 113), as on a single server:
 * everything that uses the data stops once, the data as it is now is copied into a snapshot of its
 * own, the chosen one goes back, and when that fails that copy does.
 *
 * Before the first change `.swarm-scale` says which parts may be half changed, and until all of them
 * are whole again nothing starts their services, also after a lost connection or a restart (R1).
 */
import {
  inspectSwarmServiceImages,
  listOwnSwarmSnapshots,
  readSwarmScaleRecord,
  runningSwarmServices,
  SwarmCommandBusyError,
  SwarmHoldLostError,
  SwarmVolumePartialRestoreError,
  swarmOnlineRestore,
  swarmStackName,
  swarmVolumeArchive,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  IMAGES,
  type SnapshotPart,
  snapshotParts,
  swarmFolderPart,
  swarmOnlineExecRestoreCommand,
  swarmRestoreServices,
  swarmStackServices,
  swarmStopWaitSeconds,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { requireSwarmLogins } from "./generations";
import {
  approveRestore,
  checkImages,
  checkVersion,
  digestOf,
  type Holder,
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
} from "./restore-checks";
import type { SnapshotRun } from "./run";
import { type About, restorableNames } from "./store";
import {
  archiveSwarmVolume,
  connectOwnSwarm,
  dumpsOnline,
  endCommandText,
  ownSwarmScaleTransport,
  parseAboutLine,
  type RestoreMarks,
  requireSwarmRoom,
  requireVolumeKey,
  runSwarmScaledOperation,
  type SwarmPlace,
  swarmServicesText,
  takeOwnSwarmOnlinePart,
  underSwarmHold,
  writeSwarmSnapshot,
} from "./swarm";

/** The command that puts `part` back while its service runs; undefined for one that must stop. */
function onlineRestore(part: SnapshotPart): string | undefined {
  return part.online ? swarmOnlineExecRestoreCommand(part) : undefined;
}

/** True for a cache or a queue, whose copy a Swarm's restore doesn't put back (yet). */
function leftAsItIs(part: SnapshotPart): boolean {
  const memory = part.kind === "valkey" || part.kind === "redis" || part.kind === "dragonfly";
  return memory && onlineRestore(part) === undefined;
}

/**
 * What stops while `parts` go back, in the order it stops: the app, its workers, its cron and every
 * companion, which may use any of the data, then each service whose own files are replaced.
 */
function stopsFor(plan: DeployPlan, parts: readonly SnapshotPart[]): string[] {
  const files = parts.filter((part) => !swarmFolderPart(part) && onlineRestore(part) === undefined);
  return [...new Set([...swarmRestoreServices(plan, parts), ...files.map(({ name }) => name)])];
}

/**
 * Refuses while the stack runs a service that isn't in `plan`, such as a worker taken out of it since
 * the last deploy: nothing says what it writes to, and it isn't among what stops.
 */
async function requireNoOthers(
  remote: RemoteExec,
  place: SwarmPlace,
  run: SnapshotRun,
): Promise<void> {
  const known = swarmStackServices(run.plan);
  const others = (await runningSwarmServices(remote, place.stackName)).filter(
    (name) => !known.has(name),
  );
  if (others.length === 0) return;
  const one = others.length === 1;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(others)} still run${one ? "s" : ""} in the app's stack, though the plan no longer has ${one ? "it" : "them"}, and may write to the data while it goes back. ${NOTHING_CHANGED}`,
    {
      hint: `Run \`opscrew provision${run.flags}\` first, which removes ${one ? "it" : "them"}, then restore again.`,
    },
  );
}

/** The approval's words on the caches and queues of the snapshot that stay as they are. */
function leftText(parts: readonly SnapshotPart[]): string[] {
  const stay = (names: readonly string[]) =>
    `${listText(names)} stay${names.length === 1 ? "s" : ""}`;
  const names = (cache: boolean) =>
    parts.filter((part) => (part.mode === "cache") === cache).map(({ name }) => name);
  const [caches, queues] = [names(true), names(false)];
  return [
    ...(caches.length === 0
      ? []
      : [`${stay(caches)} as now: a cache fills again by itself, so OpsCrew doesn't put it back.`]),
    ...(queues.length === 0
      ? []
      : [`${stay(queues)} as now: OpsCrew can't put a queue back on a Docker Swarm yet.`]),
  ];
}

/** The approval's words on what stops and what is copied first. */
function stopsText(
  stops: readonly string[],
  work: readonly string[],
  half: readonly string[],
): string {
  const broken = work.filter((name) => half.includes(name));
  const kept = work.length > broken.length;
  return [
    `While it runs, ${swarmServicesText(stops)} stop${stops.length === 1 ? "s" : ""}, so the app isn't reachable until its data is back; then ${stops.length === 1 ? "it starts" : "they start"} again.`,
    ...(kept
      ? [
          "OpsCrew first copies the data as it is now into a snapshot of its own, and puts that copy back if the restore fails.",
        ]
      : []),
    ...(broken.length === 0
      ? []
      : [
          `An earlier restore stopped partway through ${listText(broken)}, so OpsCrew makes no copy of ${broken.length === 1 ? "that" : "those"} first: if this restore fails too, the app stays stopped.`,
        ]),
  ].join(" ");
}

/** The snapshot `id` on the data node, with its `about.json` as read. */
async function requireSwarmSnapshot(
  remote: RemoteExec,
  place: SwarmPlace,
  id: string,
): Promise<{ about: About; text: string }> {
  const ids: string[] = [];
  for (const text of await listOwnSwarmSnapshots(remote, place.app)) {
    const about = parseAboutLine(text);
    if (about?.id === id) return { about, text };
    if (about !== undefined) ids.push(about.id);
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `No snapshot ${id} was found on your Docker Swarm (node ${place.dataNodeId}). ${NOTHING_CHANGED}`,
    {
      hint:
        ids.length === 0
          ? "It holds no snapshot of the app yet."
          : `The newest ones there: ${listText(ids.sort().slice(-5).reverse())}.`,
    },
  );
}

/** The parts of the plan that `about` holds a copy of, or the one of them `--only` names. */
function chosenParts(plan: DeployPlan, about: About, only: string | undefined): SnapshotPart[] {
  const copied = restorableNames(about);
  const held = snapshotParts(plan).filter((part) => copied.has(part.name));
  const chosen = held.filter(({ name }) => only === undefined || name === only);
  if (chosen.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      only === undefined
        ? `Snapshot ${about.id} holds none of this plan's data parts. ${NOTHING_CHANGED}`
        : `Snapshot ${about.id} holds no copy of a part named "${only}". ${NOTHING_CHANGED}`,
      held.length === 0
        ? {}
        : { hint: `It holds a copy of ${listText(held.map(({ name }) => name))}.` },
    );
  }
  // A queue's .rdb can't be put back on a Swarm yet: a full restore leaves the queue as it is, and
  // asking for that part alone is refused before anything is approved or touched.
  const queue = chosen.find((part) => leftAsItIs(part) && part.mode !== "cache");
  if (queue !== undefined && only !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Restoring ${queue.kind} queue service "${queue.name}" from an .rdb dump is not supported on Own Swarm yet. ${NOTHING_CHANGED}`,
      { hint: `Pass \`--only <part>\` to restore another part from snapshot ${about.id}.` },
    );
  }
  if (chosen.every(leftAsItIs)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is nothing to put back from snapshot ${about.id}. ${leftText(chosen).join(" ")} ${NOTHING_CHANGED}`,
    );
  }
  return chosen;
}

/** The snapshot's version and images against those that run now, before any change (the version rule). */
async function requireSameVersions(
  remote: RemoteExec,
  run: SnapshotRun,
  place: SwarmPlace,
  holder: Omit<Holder, "images">,
  allow: boolean,
): Promise<Holder> {
  const services = holder.parts.filter((part) => !swarmFolderPart(part)).map(({ name }) => name);
  const images = await inspectSwarmServiceImages(remote, place.stackName, ["app", ...services]);
  const running = digestOf(images.get("app") ?? "");
  const { id, version } = holder.about;
  checkVersion(run, id, version, running.startsWith("sha256:") ? running : "", allow);
  const checked = { ...holder, images };
  checkImages(run, id, [checked], allow);
  return checked;
}

/** Puts `part` back from the snapshot `id`, whatever uses it stopped. */
async function putBack(
  held: RemoteExec,
  place: SwarmPlace,
  part: SnapshotPart,
  id: string,
): Promise<void> {
  const { app, stackName, clusterId, dataNodeId } = place;
  const archivePath = `/srv/apps/${app}/.snapshots/${id}/${part.file}`;
  const restoreCommand = onlineRestore(part);
  if (restoreCommand !== undefined) {
    await swarmOnlineRestore(held, {
      ...{ stackName, clusterId, dataNodeId, archivePath, restoreCommand },
      serviceName: part.name,
    });
    return;
  }
  await swarmVolumeArchive(held, {
    ...{ stackName, clusterId, dataNodeId, archivePath },
    volumeKey: requireVolumeKey(part),
    mode: "restore",
    busyboxImage: IMAGES.busybox.ref,
  });
}

/**
 * With everything that uses `work` stopped: copies it as it is now, puts back the snapshot `id`, and
 * when a part fails puts the copy back. Returns the copy's id, `undefined` when an earlier restore
 * had left all of `work` half changed, which is worth no copy.
 */
async function replaceData(
  held: RemoteExec,
  run: SnapshotRun,
  place: SwarmPlace,
  input: { id: string; work: readonly SnapshotPart[]; marks: RestoreMarks },
): Promise<string | undefined> {
  const { reporter } = run.deps;
  const { id, work, marks } = input;
  const names = work.map(({ name }) => name);
  // One that came since the approval, or that a run which was cut off had stopped, writes too.
  await requireNoOthers(held, place, run);
  const half = marks.partial;
  const others = half.filter((name) => !names.includes(name));
  const whole = work.filter(({ name }) => !half.includes(name));
  let saved: string | undefined;
  if (whole.length > 0) {
    reporter.step(`Copying ${listText(whole.map(({ name }) => name))} as it is now`);
    const copy = await writeSwarmSnapshot(held, run, place, whole, async (part, path) =>
      dumpsOnline(part)
        ? (await takeOwnSwarmOnlinePart(held, { ...place, part, targetPath: path })).size
        : archiveSwarmVolume(held, place, { volumeKey: requireVolumeKey(part), archivePath: path }),
    );
    saved = copy.id;
    reporter.info(`The data from just before the restore is the snapshot ${saved}.`);
  }
  // Until the last part is back: some parts of one snapshot beside others of now don't fit either.
  await marks.mark([...others, ...names]);
  const changed: SnapshotPart[] = [];
  try {
    for (const part of work) {
      reporter.step(`Restoring ${part.name} on your Docker Swarm`);
      try {
        await putBack(held, place, part, id);
      } catch (error) {
        if (error instanceof SwarmVolumePartialRestoreError || loadState(error) !== undefined) {
          changed.push(part);
        }
        throw error;
      }
      changed.push(part);
    }
  } catch (error) {
    if (error instanceof SwarmHoldLostError) throw error;
    const load = loadState(error);
    const { left, after } =
      load !== undefined
        ? { left: changed, after: load }
        : await undo(held, run, place, { changed, whole, saved });
    // What an earlier restore left half changed and this one didn't put back whole is still so.
    const still = work.filter(
      (part) => left.includes(part) || (!whole.includes(part) && !changed.includes(part)),
    );
    // When it can't be recorded, all of it counts as half changed, and `marks.partial` says so.
    await marks.mark([...others, ...still.map(({ name }) => name)]).catch(() => undefined);
    const { partial } = marks;
    throw afterFailure(error, run, { saved, partial, after, changed: changed.length > 0 });
  }
  await marks.mark(others);
  return saved;
}

/**
 * What became of a load that a restore can't put anything over: it may still `run`, or its database
 * `restarts`, because that ended it. Undefined when it has ended by itself.
 */
type LoadState = "runs" | "restarts";
function loadState(error: unknown): LoadState | undefined {
  if (error instanceof SwarmCommandBusyError) return "runs";
  if (!(error instanceof SwarmVolumePartialRestoreError)) return undefined;
  return error.mayRun ? "runs" : error.restarts ? "restarts" : undefined;
}

/**
 * Puts `changed` back from the copy `saved`. `left`: those it could not, or holds no copy of.
 * `after`: why it stopped, when that is the restore's own load, or its.
 */
async function undo(
  held: RemoteExec,
  run: SnapshotRun,
  place: SwarmPlace,
  input: {
    changed: readonly SnapshotPart[];
    whole: readonly SnapshotPart[];
    saved?: string | undefined;
  },
): Promise<{ left: SnapshotPart[]; after: LoadState | undefined }> {
  const { changed, whole, saved } = input;
  const left: SnapshotPart[] = [];
  let after: LoadState | undefined;
  for (const part of changed) {
    if (after !== undefined || saved === undefined || !whole.includes(part)) {
      left.push(part);
      continue;
    }
    run.deps.reporter.step(`Putting ${part.name} back as it was before the restore`);
    try {
      await putBack(held, place, part, saved);
    } catch (error) {
      if (error instanceof SwarmHoldLostError) throw error;
      left.push(part);
      after = loadState(error);
    }
  }
  return { left, after };
}

/** The restore's failure with what became of the data, and what to do next. */
function afterFailure(
  error: unknown,
  run: SnapshotRun,
  o: {
    saved?: string | undefined;
    partial: readonly string[];
    after: LoadState | undefined;
    changed: boolean;
  },
): OpsCrewError {
  const { flags, plan } = run;
  const { saved, partial, after } = o;
  const why = error instanceof Error ? error.message : String(error);
  if (partial.length > 0) {
    const from =
      saved === undefined
        ? `\`opscrew restore <id>${flags}\` with a snapshot whose copy is whole`
        : `\`opscrew restore ${saved}${flags}\` puts back the copy from just before this restore, or take another snapshot's id`;
    const notBack =
      saved === undefined
        ? "changed nothing more"
        : `did not put the copy from just before the restore (the snapshot ${saved}) back over it`;
    const over = {
      runs: ` A command of this restore may still run on the Swarm's manager, so OpsCrew ${notBack}.`,
      restarts: ` While that database starts, OpsCrew ${notBack}.`,
    };
    const first = {
      runs: `Wait until that command has ended.${endCommandText(plan, partial)} Then finish the restore`,
      restarts: `Wait until \`docker stack ps ${swarmStackName(plan.app.name)}\` on the manager shows that database running, then finish the restore`,
    };
    return Object.assign(
      new SwarmVolumePartialRestoreError(
        `${why}${after === undefined ? "" : over[after]} ${listText(partial)} may be half changed, so the services that use the data stay stopped.`,
        `${after === undefined ? "Fix the cause, then finish the restore" : first[after]}: ${from}. The app starts once ${listText(partial)} ${partial.length === 1 ? "is" : "are"} whole again.`,
      ),
      { cause: error },
    );
  }
  if (!o.changed) {
    return error instanceof OpsCrewError
      ? error
      : new OpsCrewError("COMMAND_FAILED", why, { cause: error });
  }
  return new OpsCrewError(
    "COMMAND_FAILED",
    `${why} OpsCrew put the data back as it was before the restore (the snapshot ${saved}), and the app starts again.`,
    { hint: "Fix the cause, or pick another snapshot, then try again.", cause: error },
  );
}

/**
 * End-to-end Own Swarm `opscrew restore <id>` implementation (B1), wired directly from
 * `restoreSnapshot`.
 */
export async function restoreOnOwnSwarm(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions = {},
): Promise<RestoredSnapshot> {
  const { deps, plan, flags } = run;
  const { remote, place } = await connectOwnSwarm(run, `opscrew restore ${id}`);
  const { about, text } = await requireSwarmSnapshot(remote, place, id);
  const chosen = chosenParts(plan, about, options.only);
  const names = chosen.map(({ name }) => name);
  // S1: if an earlier restore left specific part(s) half changed, refuse any restore whose selected
  // parts do NOT include at least one of those — before asking or touching data!
  const before = await readSwarmScaleRecord(remote, place.app, {
    stack: place.stackName,
    clusterId: place.clusterId,
    dataNodeId: place.dataNodeId,
  });
  const half = before?.status === "partial-restore" ? (before.partialVolumes ?? []) : [];
  if (half.length > 0 && !half.some((name) => names.includes(name))) {
    const one = half.length === 1;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Volume${one ? "" : "s"} ${listText(half)} of ${place.stackName} ${one ? "was" : "were"} left partially restored by an earlier run, so OpsCrew refuses to restore ${listText(names)} while ${one ? "it stays" : "they stay"} incomplete. ${NOTHING_CHANGED}`,
      {
        hint: `Restore ${listText(half)} first with \`opscrew restore ${id}${flags} --only ${half[0]}\` (or run a full \`opscrew restore ${id}${flags}\`).`,
      },
    );
  }
  const work = chosen.filter((part) => !leftAsItIs(part));
  const stops = stopsFor(plan, work);
  const holder = await requireSameVersions(
    remote,
    run,
    place,
    {
      server: APP_SERVER,
      name: `your Docker Swarm (node ${place.dataNodeId})`,
      about,
      text,
      planParts: snapshotParts(plan),
      parts: work,
    },
    options.allowOtherVersion === true,
  );
  await requireSwarmLogins(
    run,
    about,
    work.map(({ name }) => name),
  );
  await requireNoOthers(remote, place, run);
  await requireSwarmRoom(
    remote,
    place,
    work.filter(({ name }) => !half.includes(name)),
    "restore the snapshot",
  );
  const where = `on your Docker Swarm (node ${place.dataNodeId})`;
  await approveRestore(run, {
    id,
    holders: [holder],
    where,
    options,
    approvalFile: false,
    stops: [
      stopsText(
        stops,
        work.map(({ name }) => name),
        half,
      ),
      ...leftText(chosen.filter(leftAsItIs)),
    ].join("\n"),
  });

  for (const part of chosen.filter(leftAsItIs)) {
    if (part.mode === "cache") {
      deps.reporter.info(
        `Skipping ephemeral cache part "${part.name}" during restore; it rebuilds from live traffic.`,
      );
    } else {
      deps.reporter.warn(
        `Left the queue "${part.name}" as it is: OpsCrew can't restore a ${part.kind} queue on Own Swarm yet.`,
      );
    }
  }
  const saved = await underSwarmHold(remote, place, deps.reporter, async (held) => {
    deps.reporter.step(`Stopping ${swarmServicesText(stops)} on your Docker Swarm`);
    const { result } = await runSwarmScaledOperation(
      ownSwarmScaleTransport(held, {
        ...place,
        stopTimeoutMs: swarmStopWaitSeconds(plan) * 1000,
      }),
      {
        stack: place.stackName,
        clusterId: place.clusterId,
        dataNodeId: place.dataNodeId,
        reason: "restore",
        services: stops,
        restores: work.map(({ name }) => name),
      },
      (marks) => replaceData(held, run, place, { id, work, marks }),
    );
    return result;
  });

  const left = half.filter((name) => !names.includes(name));
  if (left.length > 0) {
    deps.reporter.warn(
      `The app stays stopped, because an earlier restore stopped partway through ${listText(left)}. Run \`opscrew restore ${id}${flags} --only ${left[0]}\` to finish and start it again.`,
    );
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `restore Own Swarm snapshot ${id} (${work.map(({ name }) => name).join(", ")}${saved === undefined ? "" : `; the data before it is ${saved}`})`,
    target: "own server",
    decision: "allow",
  });
  return {
    id,
    saved: saved === undefined ? {} : { [APP_SERVER]: saved },
    where,
    services: work.map(({ name }) => ({ name })),
  };
}
