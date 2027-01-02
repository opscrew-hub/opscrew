import { appDirs } from "@opscrew/connector-ssh-host";
import { exists, listText, OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  gameServerAgentOf,
  isCloudTarget,
  isServerlessProvider,
  isServerlessTarget,
  linuxGsmOf,
  readArtifact,
  webProcessOf,
} from "@opscrew/plan-schema";
import { refuseBesideBenchmark } from "../benchmark/refusal";
import type { PhaseDeps } from "../context";
import { refuseEncryptedMove } from "../crypt";
import { commandFlags } from "../environments/choice";
import { requirePipeline } from "../environments/no-runner";
import {
  hasGameMigration,
  requireNoGameMigration,
  requireNoUnmigratedRuntimeSwitch,
} from "../game-migrate";
import { lostWritesNote, requireNoCopiesElsewhere, requireNoRemovedServers } from "../move/copies";
import { requireNoSharedPreviews } from "../previews/host";
import { requireNoCloudflareMove } from "../provision/guard";
import { requireMovedBack } from "../provision/server-secrets";
import { settleRecoveryKeys } from "../secrets/recipients";
import { platformBesideGitHub } from "../shared/git-platform";
import { withMoveHostKeys } from "../shared/host-keys";
import { refuseMailServer } from "../shared/mail-server";
import { managedDeployed } from "../shared/managed-cloud";
import { runPhase } from "../shared/phase-status";
import { serverAddress } from "../shared/server-address";
import { hasExtraServers } from "../shared/servers";
import { requireNoOtherApps } from "../shares/guard";
import { restoredDatabase } from "../snapshot/cloud";
import { requireNoUnfinishedRestore } from "../snapshot/cloud-restore-record";
import { requireOldSideOpen } from "./closed";
import { byItsData } from "./copied";
import { dnssrvMove } from "./dnssrv";
import { givesUp, giveUpOldSide, needsOldSide } from "./gave-up";
import {
  inPlace,
  isLostMove,
  lookAtOldSide,
  refuseUnsupportedLost,
  requireConfirmOff,
} from "./lost";
import { balancerServes } from "./lost-balancer";
import { requireNoPostgresRebuild } from "./lost-leftovers";
import { LOST_NAME } from "./lost-refusals";
import { changeSources, requireRestoreOptions } from "./lost-restore";
import { cloudMoveOf, runCloudMove } from "./managed";
import { backMoveOf, runBackMove } from "./managed-back-run";
import { settleRunnerLabel } from "./runner";
import { type MoveSession, moveBase, moveOf, openSession, warnUnusedApproval } from "./session";
import { cloudProviders, moveSide, placeWords, sideWords } from "./sides";
import { runSiteMove } from "./site";
import { nativeServersNoMove, singleWebNoMove, siteServerNoMove, startMove } from "./start";
import { deployStep, prepareStep, renameStep } from "./steps";
import { startStoppedApp } from "./stopped-app";
import { refuseNoServerThere, requireSameStoreSetting } from "./store";
import { completeSwitch, manualRecords, switchStep } from "./switch";
import {
  ABORT_COMMAND,
  abortWords,
  FINISH_ABORT_HINT,
  MOVE_WHAT,
  RUN_COMMAND,
  rootSwitches,
} from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";
import { recoverInterruptedWindow, startOnWholeCopy, stepBefore } from "./window";

/** Opens the run for a move that is already recorded in `opscrew/plan.yaml`. */
async function continueMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<MoveSession> {
  const move = moveOf({ plan });
  const to = placeWords(plan.target);
  if (move.abort !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The move to ${to} is being aborted, so it cannot continue.`,
      { hint: FINISH_ABORT_HINT },
    );
  }
  if (options.to !== undefined && options.to !== plan.target.provider) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A move to ${to} is already in progress, so OpsCrew will not start another one.`,
      {
        hint: `Run \`${RUN_COMMAND}\` to continue it, or \`${ABORT_COMMAND}\` before the switch to undo it.`,
      },
    );
  }
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  // The old side of a move that began with it died since: with the data copied the move goes on.
  const gone = givesUp(await byItsData(deps, move), "run", options, flags);
  requireRestoreOptions(options, move.lost !== undefined);
  if (options.option !== undefined) {
    deps.reporter.warn(
      `--option only applies when a move starts; the move to ${to} continues with the server it chose.`,
    );
  }
  const startOnly = [
    ...(options.ownServer !== undefined ||
    options.sharedServer !== undefined ||
    options.portainer !== undefined
      ? ["the new side's answers"]
      : []),
    ...(options.hostKey !== undefined ? ["--host-key"] : []),
    ...(options.portainerAddress !== undefined ? ["--portainer-address"] : []),
    // A move off a lost server may still take its data from elsewhere (`changeSources`).
    ...(options.empty !== undefined && move.lost === undefined ? ["--empty"] : []),
  ];
  if (startOnly.length > 0) {
    deps.reporter.warn(
      `Only a move's start uses ${listText(startOnly)}; the move to ${to} continues as it started.`,
    );
  }
  if (options.keepBucket !== undefined) {
    deps.reporter.warn(
      "--keep-bucket: the bucket's choice was made at the start; it stays as chosen.",
    );
  }
  const services = options.services ?? {};
  // Users first: an interrupted maintenance window left the old app stopped. Starting it again
  // only needs the deploy key (and the infrastructure state when the local record is gone; the
  // Portainer token for the user's Portainer), so a missing cloud token cannot keep it offline.
  let current = plan;
  if (!gone && move.oldAppStoppedAt !== undefined && stepBefore(move.step, "migrated")) {
    const base = await moveBase(deps, plan, {
      command: RUN_COMMAND,
      services,
      ...(options.engine !== undefined ? { engine: options.engine } : {}),
    });
    await needsOldSide(base, () => recoverInterruptedWindow(base));
    current = base.plan;
  }
  // The same after a run that died while the edge's check (#607) had the old app stopped.
  if (!gone) {
    await startStoppedApp(deps, current, {
      command: RUN_COMMAND,
      services,
      ...(options.engine !== undefined ? { engine: options.engine } : {}),
    });
  }
  // The app serves on the old side, with nothing of a window left: the move goes no further while
  // the app has copies on other servers (100, decision 11), and an abort undoes it.
  // A lost old side (105) serves nothing, so copies elsewhere have nothing left to write to there.
  if (move.lost === undefined && !gone && stepBefore(move.step, "migrated")) {
    await requireNoCopiesElsewhere(deps, current, {
      what: MOVE_WHAT,
      again: `${RUN_COMMAND}${flags}`,
      abort: abortWords(plan, flags),
      ending: `OpsCrew takes the move no further, and the app keeps running on ${sideWords(move.from.target, "old")}.`,
    });
  } else if (move.lost === undefined && move.step === "migrated" && !gone) {
    // Copied by a version without that refusal, with the app stopped: refusing would only keep it
    // offline. The switch still asks, and an abort goes back to the old side's data.
    const lost = lostWritesNote(current, sideWords(current.target, "new"));
    if (lost !== undefined) {
      deps.reporter.warn(
        `${lost} The old side still has it: run \`${ABORT_COMMAND}${flags}\` to go back there, before the switch. After the switch the move can't be aborted.`,
      );
    }
  }
  const session = await openSession(deps, current, {
    command: RUN_COMMAND,
    providers: cloudProviders({ plan }),
    services,
    ...(options.engine !== undefined ? { engine: options.engine } : {}),
    ...(options.approvePlanHash !== undefined ? { approvePlanHash: options.approvePlanHash } : {}),
  });
  // An app closed since the move began (107) opens nowhere before `opscrew maintenance off`.
  if (!gone && stepBefore(move.step, "migrated")) await requireOldSideOpen(session, "run");
  if (options.confirmOff !== undefined) session.confirmedOff = true;
  if (options.identity !== undefined) session.identity = options.identity;
  if (gone) {
    await giveUpOldSide(session, "run", options);
    // The way back to the old side had stopped the new app and held it for another copy.
    if (stepBefore(moveOf(session).step, "migrated")) await startOnWholeCopy(session);
  }
  await lookAtOldSide(session);
  await changeSources(session, options, flags);
  return session;
}

/**
 * With the old side lost the app is offline until its records change: without managed DNS the user
 * gets the new address as soon as OpsCrew has it, unless it is the old one.
 */
async function sayNewAddress(session: MoveSession): Promise<void> {
  const { plan, servers, deps } = session;
  if (!isLostMove(session) || servers.next === undefined || balancerServes(plan)) return;
  if (rootSwitches(plan) || dnssrvMove(plan) || (await inPlace(session))) return;
  deps.reporter.info(
    [
      ...manualRecords(plan, servers.next),
      "You can change them now: the app answers there once OpsCrew has deployed it.",
    ].join("\n"),
  );
}

/** Runs the steps from the last completed one until the move switched or a step stops. */
async function runSteps(session: MoveSession, options: RetargetOptions): Promise<RetargetResult> {
  for (;;) {
    const move = moveOf(session);
    let stop: RetargetResult | undefined;
    switch (move.step) {
      case "started":
        stop = await renameStep(session);
        break;
      case "renamed":
        stop = await prepareStep(session, options);
        if (stop === undefined) await sayNewAddress(session);
        break;
      case "created":
        stop = await deployStep(session, options);
        break;
      case "deployed":
        stop =
          (await settleRunnerLabel(session, moveSide(session, "new", options))) ??
          (await switchStep(session, options));
        break;
      case "migrated":
        stop = await switchStep(session, options);
        break;
      case "switched":
        return completeSwitch(session);
    }
    if (stop !== undefined) return stop;
  }
}

/**
 * The refusal for a Docker game with OpsCrew's game agent (#433): the agent keeps the game's world,
 * backups, config recovery copies and action log in the app's folder (`/srv/apps/<app>`), outside
 * the data folder a move copies, and the old side's teardown deletes them. Refused before any
 * change until the move copies them; a move recorded before this refusal can still be aborted.
 * `flags` are the environment's command flags (` --app <key> --env <name>`, or none).
 */
function dockerGameNoMove(plan: DeployPlan, flags: string): OpsCrewError {
  const folder = appDirs(plan.app.name).app;
  const started = plan.retarget !== undefined;
  // A snapshot stays in the app's folder on the same server, which the old side's teardown
  // deletes: only an off-site copy, or the folders copied off the server, keep the world.
  const keep = `copy ${folder}/game-data and ${folder}/game-backups off the server first (a snapshot stays in ${folder}/.snapshots on the same server, unless it has an off-site copy: \`npx opscrew snapshot offsite on --to <bucket>${flags}\`, then \`npx opscrew snapshot${flags}\`)`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew retarget can't move ${plan.app.name} yet: its game agent keeps the game's world, backups, config recovery copies and action log in ${folder} (game-data, game-backups, game-config-recovery and game-agent.audit.jsonl) on ${placeWords(plan.target)}, and a move does not copy them, so the game would start with a fresh world and the old ones would be deleted. ${started ? "The move that already started is left as it is." : "Nothing was changed."}`,
    {
      hint: started
        ? `Run \`${ABORT_COMMAND}${flags}\` to stop the move and keep the game where it is. To take its world elsewhere by hand, ${keep}.`
        : `Keep the game on its server for now. To take its world elsewhere by hand, ${keep}, and say in an issue that you need the move.`,
    },
  );
}

/**
 * Stops a move before it asks, connects or changes anything when the app isn't deployed from
 * GitHub (#594): its deploys, their pause and the workflow's run are GitHub's.
 */
async function requireOnGitHub(deps: PhaseDeps, plan: DeployPlan): Promise<void> {
  const elsewhere = await platformBesideGitHub(deps, plan);
  if (elsewhere === undefined) return;
  const onGitHub = (await platformBesideGitHub(deps, undefined)) === undefined;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `\`${RUN_COMMAND}\` works only for a repository on GitHub so far, and this app is deployed from ${elsewhere}. Nothing was changed.`,
    {
      hint: onGitHub
        ? `If the repository is on GitHub now, run \`opscrew design${flags} --set cicd.provider=github-actions\` and \`opscrew provision${flags}\` first.`
        : "Keep the app where it is for now, and say in an issue that you need the move. It works once the repository is on GitHub.",
    },
  );
}

/**
 * `opscrew retarget`: moves a live deployment between any two server targets (a cloud provider,
 * the user's own server, the user's Portainer; ADR 0027) inside the same root module and state
 * (ADR 0007), resuming from the last step recorded in `plan.retarget`: start (the new target,
 * the refusals, the data's sizes and what starts empty, the summary, `confirmStart`) → rename (a
 * cloud old side's moves-only plan) → create (the new side's `prepare`: a server's plan, a host
 * plan, Portainer checked) → deploy (deploy secrets, the workflow's pull request when it differs,
 * the new side's deploy, its edge stopped) → maintenance window (every data mount copied, Postgres
 * dumped, rolled back on any failure) → switch (DNS plan, or the user's confirmation without
 * managed DNS) → the new edge, URL check, old app stopped. Every plan goes through its approval
 * bound to its hash; non-interactive runs stop with the hash (`pendingPlanHash`) and continue
 * with `approvePlanHash`. A site moves between Cloudflare's hosting and GitHub Pages in steps of
 * its own (`runSiteMove`); between a site and a server nothing moves. A move to a cloud's managed
 * services has its own steps too (`runCloudMove`), and so has one from there to a server (`runBackMove`).
 */
export async function runRetarget(
  given: PhaseDeps,
  options: RetargetOptions = {},
): Promise<RetargetResult> {
  const deps = await withMoveHostKeys(given, options.hostKey);
  const plan = await readArtifact("plan", deps.paths.files.plan);
  await requirePipeline(deps.paths, plan, "move the app to another server");
  if (options.confirmOff !== undefined && plan.retarget === undefined) {
    requireConfirmOff(options.confirmOff, options.serverLost !== undefined);
  }
  if (plan.retarget === undefined) requireRestoreOptions(options, options.serverLost !== undefined);
  // Before the refusals below, whose way on needs the server that is gone.
  const startsLost = options.serverLost !== undefined && plan.retarget === undefined;
  const refuseNoServer = async (to: NonNullable<RetargetOptions["to"]>) =>
    refuseNoServerThere(
      plan,
      to,
      await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
      startsLost,
    );
  if (plan.retarget !== undefined) await requireSameStoreSetting(deps, plan, plan.retarget);
  else if (options.to !== undefined) await refuseNoServer(options.to);
  // Without the server nothing is left to wait for: the next provision finds no store on the new one.
  if (plan.retarget === undefined && !startsLost) await requireMovedBack(deps, plan);
  if (startsLost && options.serverLost !== undefined) {
    // Its staged files are why the plan names a PostgreSQL this version can't move.
    if (options.serverLost === LOST_NAME) await requireNoPostgresRebuild(deps, plan);
    refuseUnsupportedLost(
      plan,
      options.serverLost,
      await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
    );
  }
  const retargetFlags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  if (hasGameMigration(plan)) {
    requireNoGameMigration(plan, `opscrew retarget${retargetFlags}`, { flags: retargetFlags });
  }
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew retarget${retargetFlags}`, {
    flags: retargetFlags,
  });
  refuseMailServer(
    plan,
    "opscrew retarget",
    "OpsCrew can't move the mailboxes to another server yet",
    "Keep the mail server where it is. To move by hand, follow mailcow's guide for a migration to another server.",
  );
  if (plan.retarget === undefined) await requireOnGitHub(deps, plan);
  // Before any phase, connection or file (093, D7).
  if (linuxGsmOf(plan) !== undefined && hasExtraServers(plan)) throw nativeServersNoMove(plan);
  if (gameServerAgentOf(plan) !== undefined && linuxGsmOf(plan) === undefined) {
    // The flags only read local files: still before any connection or change.
    throw dockerGameNoMove(
      plan,
      await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
    );
  }
  if (webProcessOf(plan) === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "opscrew retarget can't move an app without a web process yet: its switch and its window check the app's domain. Keep the app on its server, and say in an issue that you need the move.",
    );
  }
  if (Object.keys(plan.deployment.postgresDataGenerations ?? {}).length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Moving a server with a migrated PostgreSQL data generation requires a generation-aware restore. Keep its current server in place.",
    );
  }
  // Never while the app's zone moves to another Cloudflare account.
  requireNoCloudflareMove(plan, { lost: options.serverLost !== undefined });
  const name = deps.paths.environment;
  if (plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} is a preview environment: its previews come and go with pull requests, so OpsCrew does not move it away from ${placeWords(plan.target)}. Nothing was changed.`,
      {
        hint: `To run the previews elsewhere, remove the environment (\`opscrew destroy --env ${name}\`, then \`opscrew env remove ${name}\`) and add it again with \`opscrew env add ${name} --previews --target <provider>\`.`,
      },
    );
  }
  // Not while another environment's previews run on this one's server (FR-2230).
  const flags = await commandFlags(deps.paths.root, name, deps.paths.app);
  refuseEncryptedMove(plan, { what: "retarget this environment", environment: name, flags });
  const again = `opscrew retarget${flags}`;
  // Before any connection or change; a move in progress refuses once its old side serves again.
  if (plan.retarget === undefined && !startsLost) {
    const words = {
      what: MOVE_WHAT,
      again: `${RUN_COMMAND} --to ${options.to ?? "<target>"}${flags}`,
    };
    await requireNoCopiesElsewhere(deps, plan, words);
    await requireNoRemovedServers(deps, plan, words);
  }
  // A restore of the cloud's database that hasn't ended has a server and data of its own there.
  if (plan.retarget === undefined && (await managedDeployed(deps.paths, plan))) {
    await requireNoUnfinishedRestore(
      deps,
      plan,
      "move the app",
      restoredDatabase(deps, plan, options.services?.engine),
    );
  }
  await requireNoSharedPreviews(
    deps.paths,
    `moving ${name} away from ${placeWords(plan.target)}`,
    again,
  );
  // What would stop the recovery copy's update in the middle of the move stops its start.
  if (plan.retarget === undefined) await settleRecoveryKeys(deps);
  return runPhase(deps, "retarget", async () => {
    // A site moves between site hosts, in steps of its own (plan.md "6."); an app with a server
    // never moves to one.
    if (isServerlessTarget(plan.target)) return runSiteMove(deps, plan, options);
    if (options.to !== undefined && isServerlessProvider(options.to)) {
      throw siteServerNoMove(plan);
    }
    // Nor while apps from other repositories share the server a move starts from (FR-3012), looked
    // at once its address is known (from the state when this computer's record lacks it). Without
    // the deploy key here the move stops on that first, as it can't start without it.
    if (plan.retarget === undefined && !startsLost && (await exists(deps.paths.files.deployKey))) {
      const services = options.services ?? {};
      if (isCloudTarget(plan.target)) {
        await serverAddress(deps, plan, { engine: services.engine, preference: options.engine });
      }
      await requireNoOtherApps(deps, plan, "moving the app off it", again, {
        skip: options.skipOtherAppsCheck,
        services: services.otherApps,
      });
      await refuseBesideBenchmark(deps, plan, "move the app", { services });
    }
    // To a cloud's managed services in steps of its own, beside the old side (feature 104).
    const cloud = await cloudMoveOf(deps, plan, options.to);
    if (cloud !== undefined && plan.retarget === undefined) await refuseNoServer(cloud);
    // From one to a server likewise.
    const server = cloud === undefined ? await backMoveOf(deps, plan, options.to) : undefined;
    // The trial of either runs beside the old side.
    if (
      (cloud ?? server) !== undefined &&
      plan.retarget === undefined &&
      plan.app.single !== undefined
    ) {
      throw singleWebNoMove(plan);
    }
    if (cloud !== undefined) return runCloudMove(deps, plan, cloud, options);
    if (server !== undefined) return runBackMove(deps, plan, server, options);
    const session =
      plan.retarget === undefined
        ? await startMove(deps, plan, options)
        : await continueMove(deps, plan, options);
    const result = await runSteps(session, options);
    warnUnusedApproval(session);
    return result;
  });
}
