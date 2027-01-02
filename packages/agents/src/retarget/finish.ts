import { rm } from "node:fs/promises";
import { isUserFacingError, listText, lowerFirst, OpsCrewError, upperFirst } from "@opscrew/core";
import {
  type DeployPlan,
  type DeployTarget,
  isCloudProvider,
  isServerlessTarget,
  type PortainerDeployTarget,
  readArtifact,
} from "@opscrew/plan-schema";
import { resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import {
  earlierSnapshotsLine,
  forgetHostKeys,
  listEarlierSnapshots,
  readSnapshotRecord,
  remainingAfterDeletion,
  removeSnapshotRecord,
} from "../destroy/deletion";
import { deleteDeployBranch } from "../destroy/portainer";
import { cancelTerm, destroyTexts, snapshotsOutlive } from "../destroy/texts";
import { commandFlags } from "../environments/choice";
import { lostWritesNote } from "../move/copies";
import { publishDeploySetup } from "../provision";
import { settleStoreMove } from "../provision/server-secrets";
import { previousBucketKeyFile } from "../provision/storage";
import { deployBranchOf, endBilling, readOldOwnServer, trackedFiles } from "../shared";
import { reasonOf } from "../shared/errors";
import { runPhase } from "../shared/phase-status";
import { moveProvider } from "../shared/vps-target";
import { movedSiteLines } from "../shares/web-ports";
import { deleteOldBucket, movingBucketKeys, writeStorageFiles } from "./bucket";
import { dnssrvMove, restoreDnssrvTtl } from "./dnssrv";
import { givesUp, giveUpOldSide, needsOldSide } from "./gave-up";
import { oldSideTarget, previousCloud, previousTarget } from "./layouts";
import {
  asksOldSide,
  comesBackText,
  inPlace,
  isLostMove,
  oldSideReturned,
  rotationText,
  slotLines,
} from "./lost";
import { dropKeptState } from "./lost-state";
import { inCloudMove } from "./managed";
import { finishBackMove } from "./managed-back-end";
import { inBackMove } from "./managed-back-side";
import { finishCloudMove } from "./managed-end";
import { resumeEnd } from "./managed-ended";
import { endMoveKey, leaveMoveNetwork } from "./network";
import { clearPending } from "./pending";
import { planBounded, planThenApply } from "./plans";
import { forgetRunner, sideRunnerName } from "./runner";
import { endMoveServers } from "./servers";
import {
  auditStep,
  layoutOf,
  type MoveSession,
  moveOf,
  newServer,
  openSession,
  planFilePath,
  recordApply,
  savePlan,
  useLayout,
  warnUnusedApproval,
  writeFinalFiles,
} from "./session";
import { givesSharedKey, keyToGive } from "./shared-key";
import { cloudProviders, moveSide, placeWords, sideWords } from "./sides";
import { finishSiteMove } from "./site-end";
import { pendingStop } from "./steps";
import { startStoppedApp } from "./stopped-app";
import { requireSameStoreSetting } from "./store";
import { requireSwitchSettled } from "./switch";
import {
  ABORT_COMMAND,
  FINISH_ABORT_HINT,
  FINISH_COMMAND,
  noMove,
  providerWords,
  RUN_COMMAND,
} from "./texts";
import type { FinishRetargetOptions, RetargetResult } from "./types";

/** Paths among `paths` that git tracks (a deleted tracked file is staged with `git add`). */
async function trackedPaths(session: MoveSession, paths: readonly string[]): Promise<string[]> {
  const tracked = new Set(await trackedFiles(session.deps, paths));
  return paths.filter((path) => tracked.has(path));
}

/** The snapshot the old cloud server's removal took (or an earlier run took), from its record. */
async function takenSnapshot(session: MoveSession): Promise<string | undefined> {
  const recorded = await readSnapshotRecord(session.deps, "retarget", undefined);
  return recorded?.provider === previousCloud(moveOf(session)).provider
    ? recorded.snapshotId
    : undefined;
}

/**
 * The whole-server snapshots taken earlier of the old cloud server, where they outlive it
 * (`listEarlierSnapshots`): read once, before every approval, and never after, since a provider may
 * not answer for them once it is gone. It is found by the app's name: a move always changes the
 * provider, so the old provider holds no other server of that name.
 */
async function earlierSnapshots(session: MoveSession): Promise<string[] | undefined> {
  const { provider } = previousCloud(moveOf(session));
  if (!snapshotsOutlive(provider)) return undefined;
  const servers = session.services.servers?.[provider];
  return listEarlierSnapshots(
    { deps: session.deps, provider, app: session.plan.app.name, command: session.command },
    { ids: [], ...(servers ? { servers } : {}) },
  );
}

/**
 * `--finish`'s removal of the old side, through the side's `remove` after the typed app name: a
 * cloud server (a snapshot first when wanted), only the app on the user's own server (a teardown
 * host plan; a second app's, on the server OpsCrew created for another app, removes only its own
 * parts and keeps the edge for that app), only the app's stacks and volumes in their Portainer.
 * Never the user's server,
 * Portainer or its environment (SC-2304). Without a `confirm` hook nothing is confirmed, so nothing
 * is deleted. Returns a script's stop, else the snapshot a cloud side kept and, where the provider
 * cancelled the old server at the end of its term, when its contract ends (`cancelled`).
 */
export async function removeOldSide(
  session: MoveSession,
  options: Pick<FinishRetargetOptions, "snapshot" | "confirm">,
): Promise<
  { stop: RetargetResult } | { snapshotId: string | undefined; cancelled?: readonly string[] }
> {
  let cancelled: readonly string[] = [];
  const side = moveSide(session, "old", {
    ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    onCancelled: (lines) => {
      cancelled = lines;
    },
  });
  const stop = await side.remove(session, options.confirm ?? (async () => false));
  if (stop !== undefined) return { stop };
  return {
    snapshotId: side.kind === "cloud" ? await takenSnapshot(session) : undefined,
    ...(cancelled.length > 0 ? { cancelled } : {}),
  };
}

/**
 * After a move from Portainer: deletes the deploy branch the old side's stack was built from,
 * behind a `git-push` approval of its own. Returns what remains when it stays: refused, or GitHub
 * failed (a warning says so; the move is finished either way).
 */
export async function deleteOldDeployBranch(
  session: MoveSession,
  from: PortainerDeployTarget,
): Promise<string | undefined> {
  const { deps, github } = session;
  const plan = { ...session.plan, target: from };
  const deleted = await deleteDeployBranch(
    deps,
    { api: session.githubApi, owner: github.owner, repo: github.repo },
    plan,
    { phase: "retarget", ask: true },
  );
  if (deleted) return undefined;
  const branch = deployBranchOf(plan);
  return `The branch ${branch} of ${github.owner}/${github.repo}, from which your Portainer built the app's stack: delete it on GitHub (or with \`git push origin --delete ${branch}\`).`;
}

/**
 * The programs that watched the app from the lost server and that a move doesn't put on the new one:
 * they start last, once the new server serves, and go on from what they find there (126, D9).
 */
function controllersLeft(plan: DeployPlan, flags: string): string[] {
  const { autoscale, crashLoopRollback } = plan.scaling ?? {};
  // The servers on demand have a line of their own (`lost-pool.ts`).
  const watched = [
    ...(autoscale !== undefined && plan.scaling?.pool === undefined ? ["the autoscaler"] : []),
    ...(crashLoopRollback !== undefined ? ["the crash-loop rollback"] : []),
  ];
  if (watched.length === 0) return [];
  return [
    `${upperFirst(listText(watched))} ${watched.length === 1 ? "isn't" : "aren't"} on the new server yet: run \`opscrew provision${flags}\`. Until then your app's servers stay as they are now.`,
  ];
}

/** What a lost server may have left at its provider, which OpsCrew neither lists nor deletes. */
function lostLeft(provider: DeployTarget["provider"], app: string): string[] {
  if (!isCloudProvider(provider)) return [];
  const texts = destroyTexts(provider);
  const left = snapshotsOutlive(provider) ? "Snapshots, backups and volumes" : "Volumes";
  return [
    `${left} of the lost ${texts.noun} ${app} may still be in ${texts.console} and bill you: OpsCrew deleted none. Keep a snapshot as long as you may need its data, then delete it there yourself.`,
  ];
}

/**
 * The deploy key that extra servers at the new server's provider share in the root, or shared until
 * they were all given up: the old side's removal moves it into the new server's module, and where
 * that plans nothing (the old side was no cloud server, or is gone) a plan of its own does. Without
 * it the next provision would delete the key and make the same one again, which a provider refuses.
 */
async function giveSharedKey(session: MoveSession): Promise<RetargetResult | undefined> {
  const whose = await keyToGive(session);
  if (whose === undefined) return undefined;
  const { deps, plan } = session;
  const { name, noun } = providerWords(moveProvider(plan.target));
  deps.reporter.step(`Giving the deploy key at ${name} to the new ${noun} in OpsCrew's records`);
  const outcome = await planThenApply(session, {
    action: "finish-key",
    files: await useLayout(session, "finish"),
    check: planBounded({
      lead: "The plan would do more than rename resources in the infrastructure state, so OpsCrew stopped. Nothing was changed by it.",
      move: (move) => givesSharedKey(plan, move),
      hint: `The infrastructure no longer matches what OpsCrew applied. Look at the changes above in ${destroyTexts(moveProvider(plan.target)).console}, put back what someone changed there, then run \`${session.command}\` again.`,
    }),
    notes: [
      `This only renames the app's deploy key at ${name} (and its tag, where there is one) in OpsCrew's infrastructure state: ${whose === "given up" ? `servers you gave up shared it, and now it is the new ${noun}'s alone` : `from now on it is kept with the new ${noun}, and the app's other servers there use it too`}. Nothing changes in your cloud.`,
    ],
    costDelta: null,
  });
  if (outcome.kind === "pending") return pendingStop(session, outcome);
  if (outcome.kind === "applied") await recordApply(session, outcome);
  return undefined;
}

async function finish(
  session: MoveSession,
  options: FinishRetargetOptions,
): Promise<RetargetResult> {
  const { deps } = session;
  const move = moveOf(session);
  const app = session.plan.app.name;
  const from = move.from.target;
  const fresh = session.plan.target;
  const old = sideWords(from, "old");
  // A lost server at a provider has nothing left to delete: what it left went with the new one.
  const cloud = isCloudProvider(from.provider) && !isLostMove(session);

  // 0. The new side must answer through the app's URL (edge started, URL checked); else the old
  // side is kept. `switched` is recorded right after the DNS switch, before this check.
  await requireSwitchSettled(session);
  // 0a. OpsCrew Managed DNS (#187): the switch is settled, so the records get their 300-second TTL
  // back, approved by its hash.
  if (dnssrvMove(session.plan)) {
    const restored = await restoreDnssrvTtl(session, newServer(session));
    if ("stop" in restored) return restored.stop;
  }
  // A server that was lost (105) is asked once more: it has nothing to remove unless it came back.
  const lost = isLostMove(session);
  const comesBack = lost && (await asksOldSide(session));
  const sameAddress = lost && (await inPlace(session));
  // One given up since (`gave-up.ts`) is not asked again: what is left of a cloud server goes through
  // its provider, and of anything else nothing.
  const { gaveUp } = session;
  const reachable = gaveUp !== undefined ? cloud : !lost || (await oldSideReturned(session));
  // Both buckets' keys when the move took the bucket along, before anything is deleted.
  const keys = await movingBucketKeys(session);

  // 0b. The old cloud server's snapshots taken earlier, which stay: read before every approval.
  const earlier = cloud ? await earlierSnapshots(session) : undefined;
  // Said before the typed name, so the user approves knowing which snapshots stay and bill.
  const earlierLine = cloud
    ? earlierSnapshotsLine(previousCloud(move).provider, app, earlier, await takenSnapshot(session))
    : undefined;
  if (earlierLine !== undefined) deps.reporter.info(earlierLine);

  // A move an older OpsCrew switched may have copied the data while copies elsewhere wrote.
  const missed =
    lost || gaveUp !== undefined
      ? undefined
      : lostWritesNote(session.plan, sideWords(fresh, "new"));
  if (missed !== undefined) {
    deps.reporter.warn(
      `${missed} ${upperFirst(old)} still has it until this finish removes it: check, and copy over what is missing, before you type ${app}.`,
    );
  }

  // 0c. The old app server leaves the private network of the servers that stay.
  const left = await leaveMoveNetwork(session);
  if (left !== undefined) return left;

  // The old server's runner at GitHub, known by its login, which the removal may forget.
  const runner = await sideRunnerName(session, "old");
  // 1. The old side's removal, after the typed name. No look for other apps on an old server
  // OpsCrew created (FR-3012): the move's start refused while one shared it, and no app joins a
  // server whose first app is moving (`firstApp`); after the switch the recorded address is the
  // new server's anyway.
  const removed = !reachable
    ? { snapshotId: undefined }
    : cloud
      ? await removeOldSide(session, options)
      : await needsOldSide(session, () => removeOldSide(session, options));
  if ("stop" in removed) return removed.stop;
  const { snapshotId, cancelled = [] } = removed;
  // The old side's running cost items end with its removal (031 US4).
  const removedAt =
    (!reachable && (move.lost ?? gaveUp)?.confirmedAt) || deps.clock.now().toISOString();
  const gone = !reachable
    ? `OpsCrew forgot ${old}, which was lost`
    : cloud
      ? `${old} is ${cancelTerm(from.provider) === undefined ? "deleted" : "cancelled"}`
      : `the app is removed from ${from.provider === "own" ? old : "your Portainer"}`;

  // 1a. The key that servers given up at the new server's provider shared goes to that server.
  const key = await giveSharedKey(session);
  if (key !== undefined) return key;

  // 1b. The bucket the move took along: the one being left, after its own typed name (FR-2311).
  const bucket = keys === undefined ? { remaining: [] } : await deleteOldBucket(session, keys);
  if ("stop" in bucket) return bucket.stop;

  // 2. Cleanup: host keys, the Portainer deploy branch, final files, plan, snapshot record, phase.
  const remaining: string[] = [
    ...bucket.remaining,
    ...(await forgetRunner(session, "old", runner)),
  ];
  // The devices' configurations name the old app server, with its key and address.
  const devices = session.plan.network?.devices.map((device) => device.name) ?? [];
  if (move.from.member !== undefined && devices.length > 0) {
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    remaining.push(
      `The WireGuard configurations of your devices (${listText(devices)}) still name ${old} as the app's server: get each device a new one with \`opscrew vpn add <device> --again${flag}\` and import it in its WireGuard app.`,
    );
  }
  if (from.provider === "portainer") {
    const branch = await deleteOldDeployBranch(session, from);
    if (branch !== undefined) remaining.push(branch);
  } else if (sameAddress) {
    // Its key was forgotten when the new server's took its place.
  } else if (session.servers.from === undefined) {
    // Host keys are pinned by address; without it they cannot be told from the new server's.
    deps.reporter.info(
      `OpsCrew no longer knows the address of ${old} on this computer, so its SSH host key stays in OpsCrew's known_hosts (${deps.paths.files.knownHosts}). It is harmless; you can delete its lines there.`,
    );
  } else if (
    (await forgetHostKeys(deps, [
      session.servers.from.ipv4,
      session.servers.from.ipv6,
      // The user's own old server: its admin login's host too, where OpsCrew pinned its key.
      ...(from.provider === "own" ? [(await readOldOwnServer(deps.paths))?.host] : []),
    ])) > 0
  ) {
    deps.reporter.info(`Removed the SSH host key of ${old} from OpsCrew's known_hosts.`);
  }
  const { retarget: _finished, ...moved } = session.plan;
  const finalPlan = { ...moved, cost: endBilling(moved.cost, move.from.running ?? [], removedAt) };
  const written = await writeFinalFiles(
    session,
    finalPlan,
    layoutOf(session, lost ? "finish" : "switched"),
    "all",
  );
  const storage = keys === undefined ? [] : await writeStorageFiles(session, finalPlan);
  await endMoveKey(deps, move, "finished");
  await settleStoreMove(deps, "new");
  await savePlan(session, finalPlan);
  await removeSnapshotRecord(deps, "retarget");
  await clearPending(deps);
  // A run killed while the engine ran may have left the key of the bucket being left there.
  await rm(previousBucketKeyFile(deps.paths), { force: true });
  await endMoveServers(deps, session.servers.next);
  await dropKeptState(deps);
  const place = placeWords(fresh);
  await deps.state.markPhase("retarget", "ok", `moved to ${place}`);
  if (cloud) {
    const { provider, backups } = previousTarget(move);
    remaining.unshift(
      ...remainingAfterDeletion({ provider, app, snapshotId, earlierSnapshots: earlier, backups }),
    );
  }
  if (lost || gaveUp !== undefined) {
    const { root, environment, app: key } = deps.paths;
    const rotate = rotationText(session.plan, await commandFlags(root, environment, key));
    remaining.push(
      ...slotLines(session.plan, await commandFlags(root, environment, key)),
      ...(reachable || !(comesBack || gaveUp !== undefined)
        ? []
        : [comesBackText(session.plan, oldSideTarget(move))]),
      ...(lost ? controllersLeft(finalPlan, await commandFlags(root, environment, key)) : []),
      ...(lost ? lostLeft(from.provider, app) : []),
      ...(rotate.length === 0 ? [] : [rotate.join("\n")]),
    );
  }
  // The new server's runner is installed without them, and a move schedules none.
  if (isCloudProvider(fresh.provider) && finalPlan.snapshots?.drills !== undefined) {
    remaining.push(
      `The restore drills are not scheduled on ${sideWords(fresh, "new")} yet: the next \`opscrew provision${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)}\` schedules them.`,
    );
  }
  // A website beside a first app whose server's firewall doesn't fit it yet (108).
  remaining.push(...(await movedSiteLines(deps, finalPlan)));
  // The cancelled old server, billed until its contract ends.
  remaining.unshift(...cancelled);
  await auditStep(
    session,
    "finished",
    `${gone}${snapshotId !== undefined ? `, snapshot ${snapshotId} kept` : ""}; the deployment runs on ${fresh.provider}`,
  );
  deps.reporter.success(`The move of ${app} to ${place} is finished; ${gone}.`);
  // The scheduled check watches the app again (it was paused for the maintenance window).
  await resumeCheck(deps, session.github, finalPlan, {
    command: "opscrew provision",
    phase: "retarget",
  });

  // 3. The final files in a pull request, with the recovery copy when OpsCrew's local files
  // changed (a failure here does not undo the finished move).
  const branch = finalPlan.cicd.branch;
  const byHand = `commit the changed files under opscrew/ and open a pull request into ${branch} yourself, so the repository describes the new deployment.`;
  let publish: string;
  try {
    const published = await publishDeploySetup(deps, {
      git: session.git,
      github: session.github,
      plan: finalPlan,
      paths: [
        ...written.files.map((file) => file.path),
        ...storage.map((file) => file.path),
        planFilePath(session),
        ...(await trackedPaths(session, written.removed)),
      ],
      push: true,
      secretsStored: true,
      phase: "retarget",
    });
    publish = published.prUrl
      ? `Merge ${published.prUrl} so the repository describes the new deployment.`
      : `Push the branch ${published.branch} and open a pull request into ${branch} so the repository describes the new deployment.`;
  } catch (error) {
    // A branch check (an earlier run's pull request) stops before anything is committed, and so
    // does a recovery copy another computer updated (restored first, then published by hand).
    const stopped = isUserFacingError(error) && error.code === "PHASE_PRECONDITION";
    const elsewhere = isUserFacingError(error) && error.code === "SECRETS_COPY_CHANGED_ELSEWHERE";
    deps.reporter.warn(
      deps.redactor.redact(
        stopped
          ? `The move is finished, but ${lowerFirst(error.message)}`
          : `The move is finished, but publishing the final files failed: ${reasonOf(error)}.`,
      ),
    );
    publish =
      stopped && error.hint !== undefined
        ? deps.redactor.redact(error.hint)
        : elsewhere && error.hint !== undefined
          ? `${error.hint} Then ${byHand}`
          : upperFirst(byHand);
  }
  if (remaining.length > 0) {
    deps.reporter.info(["What remains:", ...remaining.map((item) => `  - ${item}`)].join("\n"));
  }
  return {
    step: "finished",
    done: true,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    next: [publish, ...remaining],
  };
}

/**
 * `opscrew retarget --finish` (only after the switch): checks that the new side serves the app,
 * removes the old side after the typed app name (a cloud server with its snapshot first when
 * wanted; only the app on the user's own server or in their Portainer, never the server or the
 * environment), forgets the old server's host key or deletes the old Portainer deploy branch,
 * writes the final files and publishes them in a pull request, and clears the move from
 * `opscrew/plan.yaml`. With `options.serverLost` an old side that died since is given up first, and
 * nothing asks it any more (`gave-up.ts`).
 */
export async function finishRetarget(
  deps: PhaseDeps,
  options: FinishRetargetOptions = {},
): Promise<RetargetResult> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const move = plan.retarget;
  if (move === undefined) {
    const ended = await resumeEnd(deps, "finished", options.services);
    if (ended !== undefined) return ended;
    throw noMove("finish");
  }
  await requireSameStoreSetting(deps, plan, move);
  // A site's move between site hosts finishes in steps of its own (plan.md "6.").
  if (isServerlessTarget(plan.target)) return finishSiteMove(deps, plan, options);
  if (inCloudMove(plan)) return finishCloudMove(deps, plan, options);
  if (inBackMove(plan)) return finishBackMove(deps, plan, options);
  if (move.abort !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The move is being aborted, so it cannot be finished. Nothing was changed.",
      { hint: FINISH_ABORT_HINT },
    );
  }
  const { root, environment, app } = deps.paths;
  const gone = givesUp(move, "finish", options, await commandFlags(root, environment, app));
  if (move.step !== "switched") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Traffic does not go to ${sideWords(plan.target, "new")} yet, so the move cannot be finished. Nothing was changed.`,
      { hint: `Run \`${RUN_COMMAND}\` to continue the move, or \`${ABORT_COMMAND}\` to undo it.` },
    );
  }
  return runPhase(deps, "retarget", async () => {
    const services = options.services ?? {};
    const engine = options.engine !== undefined ? { engine: options.engine } : {};
    if (!gone) await startStoppedApp(deps, plan, { command: FINISH_COMMAND, services, ...engine });
    const session = await openSession(deps, plan, {
      command: FINISH_COMMAND,
      providers: cloudProviders({ plan }),
      services,
      oldServerOptional: true,
      ...engine,
      ...(options.approvePlanHash !== undefined
        ? { approvePlanHash: options.approvePlanHash }
        : {}),
    });
    if (gone) await giveUpOldSide(session, "finish", options);
    const result = await finish(session, options);
    warnUnusedApproval(session);
    return result;
  });
}
