import { rm } from "node:fs/promises";
import type { ComputeCatalog } from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import { appDir, edgeProxy, runtimeDir, usesOriginMtls } from "@opscrew/iac-templates";
import {
  type CloudDeployTarget,
  type CostEstimate,
  type DeployPlan,
  isCloudProvider,
  isServerlessTarget,
  readArtifact,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import { costFor } from "../design";
import { withLoadBalancerCost } from "../design/scaling";
import { forgetHostKeys } from "../destroy/deletion";
import type { DestroyPreview } from "../destroy/types";
import { commandFlags } from "../environments/choice";
import { providerProfile, vpsConnector } from "../providers";
import { settleStoreMove } from "../provision/server-secrets";
import { previousBucketKeyFile } from "../provision/storage";
import {
  abortedCost,
  pollUntil,
  readServerAddresses,
  restoreOldConnection,
  type ServerAddress,
  stopBilling,
} from "../shared";
import { askClosedAgain } from "../shared/closed";
import { reasonOf } from "../shared/errors";
import { runPhase } from "../shared/phase-status";
import { forgetNewSide, newSideOnRecord } from "./both-lost";
import { movingBucketKeys, removeNewBucket, renameBucketBack, writeStorageFiles } from "./bucket";
import { openCommand, planBeforeMove, unrecordedStops } from "./closed";
import { byItsData } from "./copied";
import { dnssrvMove, pointDnssrvBack } from "./dnssrv";
import { edgeApiStep, edgeMove, edgeOriginAt, recordEdgeOrigin } from "./edge";
import { givesUp, giveUpOldSide, needsOldSide } from "./gave-up";
import { previousTarget } from "./layouts";
import { inPlace, isLostMove, LOST_NAME, noWayBack, requireLostAbort } from "./lost";
import { abortLeftovers } from "./lost-provider";
import { forgetRestoreRecord } from "./lost-source";
import { putStateBack } from "./lost-state";
import { inCloudMove } from "./managed";
import { abortBackMove } from "./managed-back-end";
import { inBackMove } from "./managed-back-side";
import { abortCloudMove } from "./managed-end";
import { resumeEnd } from "./managed-ended";
import { endMoveKey, networkBeforeMove, undoMoveNetwork } from "./network";
import { clearPending } from "./pending";
import { applyInfraPlan, type InfraPlanInput, planBounded, prepareInfraPlan } from "./plans";
import { approveRunnerBack, forgetRunner, sideRunnerName } from "./runner";
import { isAppHealthy } from "./server-ops";
import { endMoveServers, oldServer } from "./servers";
import {
  auditStep,
  layoutOf,
  type MoveSession,
  moveBase,
  moveOf,
  openSession,
  recordApply,
  remoteFor,
  saveMove,
  savePlan,
  useLayout,
  waitsOf,
  warnUnusedApproval,
  writeFinalFiles,
} from "./session";
import { cloudProviders, type MoveSideOptions, moveSide, placeWords, sideWords } from "./sides";
import { abortSiteMove } from "./site-end";
import {
  appliesNow,
  deployFilesChanged,
  pendingStop,
  proposeDeployFiles,
  storeDeploySecrets,
} from "./steps";
import { requireSameStoreSetting } from "./store";
import { dnsSwitchPlan } from "./switch";
import {
  ABORT_COMMAND,
  edgeName,
  FINISH_COMMAND,
  managedDns,
  noMove,
  noSideCost,
  RUN_COMMAND,
  rootSwitches,
} from "./texts";
import type { AbortRetargetOptions, RetargetResult } from "./types";
import {
  type HeldApp,
  recoverInterruptedWindow,
  removeLeftoverDumps,
  restartOldApp,
  stepBefore,
} from "./window";

/**
 * The old server's monthly cost, priced again from its provider's catalogue (the injected one,
 * else the live one, else the dated price list) as `opscrew design` priced it; `undefined` when
 * the server type is not listed any more.
 */
async function previousCost(
  session: MoveSession,
  target: CloudDeployTarget,
): Promise<CostEstimate | undefined> {
  const { deps, services } = session;
  const injected = services.catalogs?.[target.provider];
  const catalogs: ComputeCatalog[] = injected
    ? [injected]
    : [
        vpsConnector(target.provider, deps, { now: () => deps.clock.now() }).catalog(),
        vpsConnector(target.provider, { ...deps, env: {} }).catalog(),
      ];
  for (const catalog of catalogs) {
    try {
      const offer = (await catalog.listOffers(target.location)).find(
        (o) => o.id === target.serverType && o.location === target.location,
      );
      if (offer === undefined) continue;
      const baseCost = costFor(offer, await catalog.extras(target.location), {
        backups: target.backups,
        backupPercent: providerProfile(target.provider).backupPercent,
      });
      return withLoadBalancerCost({ ...session.plan, target }, baseCost);
    } catch {
      // Try the next catalogue.
    }
  }
  return undefined;
}

/**
 * `--abort`'s removal of the new side, through the side's `remove` after the typed app name: a
 * cloud server, only the app on the user's own server (a teardown host plan), only the app's
 * stacks and volumes in their Portainer. Never the user's server, Portainer or its environment
 * (SC-2304). The typed name commits to the abort, so `retarget.abort` is recorded as soon as it is
 * confirmed, before the side changes anything; without a `confirm` hook nothing is confirmed, so
 * nothing is deleted. `beforeRemoval` runs right after that record. Where the provider cancelled a cloud server at the end of its term,
 * `onCancelled` receives when its contract ends. Returns a script's stop.
 */
export async function removeNewSide(
  session: MoveSession,
  options: Pick<AbortRetargetOptions, "confirm"> &
    Pick<MoveSideOptions, "onCancelled"> & { beforeRemoval?: () => Promise<void> },
): Promise<RetargetResult | undefined> {
  const confirm = async (preview: DestroyPreview) => {
    const confirmed = (await options.confirm?.(preview)) === true;
    if (confirmed) {
      await recordAbort(session);
      await options.beforeRemoval?.();
    }
    return confirmed;
  };
  const side = moveSide(
    session,
    "new",
    options.onCancelled !== undefined ? { onCancelled: options.onCancelled } : {},
  );
  return side.remove(session, confirm);
}

/** Progress of an abort: nothing done (no record yet), new side removed, secrets restored. */
const ABORT_PROGRESS = { started: 0, "new-removed": 1, "secrets-restored": 2 } as const;

function abortProgress(session: MoveSession): number {
  return ABORT_PROGRESS[moveOf(session).abort?.step ?? "started"];
}

/**
 * Records that the abort began (`retarget.abort`) at its first change or typed confirmation, so a
 * refusal before that leaves the move as it was (it can still be continued).
 */
async function recordAbort(session: MoveSession): Promise<void> {
  if (moveOf(session).abort !== undefined) return;
  await saveMove(session, { ...moveOf(session), abort: { step: "started" } });
  await auditStep(session, "abort started", `abort from step ${moveOf(session).step}`);
}

/** Records the abort's progress once it began (nothing to record when nothing changed yet). */
async function recordAbortStep(
  session: MoveSession,
  step: "new-removed" | "secrets-restored",
  detail: string,
): Promise<void> {
  if (moveOf(session).abort === undefined) return;
  await saveMove(session, { ...moveOf(session), abort: { step } });
  await auditStep(session, `abort ${step}`, detail);
}

/**
 * A DNS switch that failed half-way may have left records pointing at the new side: a plan in
 * the `both` layout (DNS follows the old side) points them back first, approved by its hash.
 * Returns a stop for a non-interactive run.
 */
async function pointDnsBack(
  session: MoveSession,
  flags: readonly string[],
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const move = moveOf(session);
  if (dnssrvMove(plan) && !stepBefore(move.step, "deployed")) {
    // OpsCrew Managed DNS (#187): the records back at the old side with the standard TTL (after
    // a lowered TTL, or a switch that failed half-way), approved by its hash.
    const old = sideWords(move.from.target, "old");
    deps.reporter.step(`Checking that the DNS records of ${plan.dns.domain} point to ${old}`);
    // The abort is recorded before anything is written, as for the Cloudflare records.
    const back = await pointDnssrvBack(session, oldServer(session), old, flags, () =>
      recordAbort(session),
    );
    return "stop" in back ? back.stop : undefined;
  }
  if (!rootSwitches(plan) || stepBefore(move.step, "deployed")) return undefined;
  const old = sideWords(move.from.target, "old");
  const behind = edgeMove(plan);
  if (behind && usesOriginMtls(plan)) return pointEdgeBack(session, old, flags);
  const provider = managedDns(plan) ? undefined : edgeName(plan);
  deps.reporter.step(
    behind
      ? `Checking that ${provider}'s origin server is ${old}`
      : `Checking that the DNS records of ${plan.dns.domain} point to ${old}`,
  );
  const files = await useLayout(session, "both");
  const dns = dnsSwitchPlan(
    session,
    "old",
    behind ? "origin server's restore" : "DNS restore",
    provider === undefined
      ? `Check the records in the Cloudflare dashboard (DNS → Records), then run \`${ABORT_COMMAND}\` again.`
      : `Put what is listed above back in ${provider}'s dashboard, then run \`${ABORT_COMMAND}\` again. \`opscrew drift\` and \`opscrew provision\` work again once the move is undone.`,
  );
  const input: InfraPlanInput = {
    action: "abort-dns",
    files,
    costDelta: null,
    check: dns.check,
    notes: [
      behind
        ? `A switch that failed half-way left ${provider}'s origin server pointing at the new side; this points it back to ${old}, where the app runs.`
        : `A switch that failed half-way left some DNS records of ${plan.dns.domain} pointing at the new side; this points them back to ${old}, where the app runs.`,
      ...dns.notes,
    ],
  };
  const prepared = await prepareInfraPlan(session, input);
  if (prepared.kind === "pending") return pendingStop(session, prepared, flags);
  if (prepared.kind === "unchanged") {
    if ((await edgeOriginAt(session)) !== undefined) await recordEdgeOrigin(session, "old");
    return undefined;
  }
  await recordAbort(session);
  const applied = await applyInfraPlan(session, input, prepared.planHash);
  await recordEdgeOrigin(session, "old");
  await recordApply(session, { planHash: prepared.planHash, ...applied });
  if (behind) {
    deps.reporter.success(`${provider} sends visitors to ${old} again.`);
    return undefined;
  }
  deps.reporter.success(`The DNS records of ${plan.dns.domain} point to ${old} again.`);
  return undefined;
}

/** {@link pointDnsBack} for an edge whose origin server OpsCrew sets through the edge's API (#607). */
async function pointEdgeBack(
  session: MoveSession,
  old: string,
  flags: readonly string[],
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const name = edgeName(plan);
  deps.reporter.step(`Checking that ${name}'s origin server is ${old}`);
  if (!deps.interactive) {
    const { hash } = await edgeApiStep(session, "old", { planOnly: true });
    if (hash !== undefined && !appliesNow(session, hash)) return pendingStop(session, hash, flags);
  }
  const { written } = await edgeApiStep(session, "old", {
    beforeWrite: () => recordAbort(session),
  });
  if (written) deps.reporter.success(`${name} sends visitors to ${old} again.`);
  return undefined;
}

/**
 * The moves-only plan that renames the old cloud server back to `module.server` (only a cloud old
 * side has a module in the root). Returns a stop for a non-interactive run.
 */
async function renameBack(
  session: MoveSession,
  flags: readonly string[],
): Promise<RetargetResult | undefined> {
  const { deps } = session;
  const from = previousTarget(moveOf(session));
  const old = sideWords(from, "old");
  deps.reporter.step(`Renaming ${old} back in the infrastructure state`);
  // The layout renders the old server with its own WireGuard port (`retarget.from.member`).
  const files = await useLayout(session, "abort-rename");
  const network = networkBeforeMove(session.plan);
  const input: InfraPlanInput = {
    action: "abort-rename",
    files,
    deployPlan: { ...session.plan, target: from, ...(network !== undefined ? { network } : {}) },
    check: planBounded({
      lead: "The rename-back plan would do more than rename resources in the infrastructure state, so OpsCrew stopped. Nothing was changed.",
      move: (m) =>
        m.from.startsWith("module.server_previous.") && m.to.startsWith("module.server."),
      hint: `The infrastructure no longer matches what OpsCrew applied. Check the servers in your provider consoles (\`opscrew drift\` works again once the move is cleared), then run \`${ABORT_COMMAND}\` again.`,
    }),
    notes: [
      `This only renames ${old} from module.server_previous back to module.server in OpsCrew's infrastructure state. Nothing changes in your cloud.`,
    ],
    costDelta: null,
  };
  const prepared = await prepareInfraPlan(session, input);
  if (prepared.kind === "pending") return pendingStop(session, prepared, flags);
  if (prepared.kind === "ready") {
    await recordAbort(session);
    const applied = await applyInfraPlan(session, input, prepared.planHash);
    await recordApply(session, { planHash: prepared.planHash, ...applied });
  } else {
    deps.reporter.info("The infrastructure state already uses the original names.");
  }
  return undefined;
}

/**
 * The old side's monthly cost again: a cloud server's priced anew, nothing for the user's own, and
 * for a second app the server of the app it shares.
 */
async function oldCost(session: MoveSession): Promise<CostEstimate | undefined> {
  const { deps, plan } = session;
  const target = moveOf(session).from.target;
  if (isCloudProvider(target.provider)) {
    const from = previousTarget(moveOf(session));
    const cost = await previousCost(session, from);
    if (cost === undefined) {
      deps.reporter.warn(
        `OpsCrew could not price ${sideWords(from, "old")} again (${from.serverType} is no longer listed), so opscrew/plan.yaml keeps the new side's cost. Run \`opscrew design\` to refresh it.`,
      );
    }
    return cost;
  }
  // A second app on another app's server keeps that app's item, as its design wrote it.
  return noSideCost(
    target.provider === "own" ? target : { provider: "portainer" },
    plan.cost.monthly.currency,
    deps.clock.now().toISOString(),
  );
}

/** How long an aborted move waits for the old app to answer again: a start, with its health check. */
const ABORT_HEALTH_WAIT_MS = 2 * 60_000;

/** Whether the app is closed for maintenance on the old side, once the plan is restored. */
async function closedThere(
  session: MoveSession,
  oldAddress: ServerAddress | undefined,
): Promise<boolean> {
  const { deps, plan, services, deployKey } = session;
  // `new` is the plan's target: with the move cleared, that is the old side.
  const remote = !isCloudProvider(plan.target.provider)
    ? await moveSide(session, "new").shell?.(session)
    : oldAddress && remoteFor(deps, services, deployKey.privateKeyFile, oldAddress.ipv4);
  const said = remote && (await askClosedAgain(remote, plan.app.name, services.sleep));
  return said !== undefined && said !== "open";
}

/**
 * Once the plan is restored: whether the app answers on the old side, in words. The old side is
 * the plan's target again, reached as provision reaches it: a cloud server at `oldAddress`, the
 * user's own server or Portainer through its restored connection (so a rerun after an interrupted
 * abort checks the same way). A check that cannot run says the same as an app that does not
 * answer. Only a cloud server's address is said; never that of the user's own server or Portainer.
 */
export async function reportAborted(
  session: MoveSession,
  oldAddress: ServerAddress | undefined,
): Promise<void> {
  const { deps, plan } = session;
  const { target } = plan;
  const app = plan.app.name;
  const words = sideWords(target, "old");
  const cloud = isCloudProvider(target.provider);
  // An app that `opscrew maintenance on` closed (107) doesn't answer, and shouldn't.
  if (await closedThere(session, oldAddress)) {
    deps.reporter.warn(
      `The move is aborted; ${app} on ${words} is still closed for maintenance. \`${await openCommand(deps)}\` opens it.`,
    );
    return;
  }
  const check = async (): Promise<boolean> => {
    if (cloud) {
      if (oldAddress === undefined) return false;
      const web = requireWebProcess(plan, "retarget abort");
      return isAppHealthy(
        remoteFor(deps, session.services, session.deployKey.privateKeyFile, oldAddress.ipv4),
        web.port,
        web.healthPath,
        edgeProxy(plan),
        app,
      ).catch(() => false);
    }
    // `new` is the plan's target: with the move cleared, that is the old side.
    return moveSide(session, "new")
      .healthy(session)
      .catch(() => false);
  };
  // The old app may have just been started again: it gets the time a start takes (found live: a
  // single check right after the restart warned about a healthy app).
  const healthy =
    (await pollUntil(async () => ((await check()) ? true : undefined), {
      timeoutMs: Math.max(ABORT_HEALTH_WAIT_MS, (plan.deploy.healthTimeoutSeconds ?? 0) * 1000),
      intervalMs: 5000,
      ...waitsOf(session.services),
    })) === true;
  // Never the server's address (SC-2303): the user knows their server by its words.
  if (healthy) {
    deps.reporter.success(`The move is aborted; ${app} runs on ${words}.`);
    return;
  }
  const look =
    target.provider === "portainer"
      ? "Check its containers and their logs in your Portainer."
      : cloud
        ? `Check it over SSH as deploy, with the project's deploy key: \`cd ${appDir(plan)} && docker compose ps\`.`
        : `Check it over your SSH login to that server with \`cd ${appDir(plan)} && docker compose ps\`.`;
  deps.reporter.warn(
    `The move is aborted, but the app on ${words} does not answer its health check. ${look}`,
  );
}

async function abort(
  session: MoveSession,
  options: AbortRetargetOptions,
  /** The old side's app stays stopped, on data a restore left partly changed (#571). */
  held?: HeldApp,
): Promise<RetargetResult> {
  const { deps } = session;
  const app = session.plan.app.name;
  const flags = ["--confirm", app];
  const move = moveOf(session);
  const from = move.from.target;
  const to = session.plan.target;
  // Both buckets' keys when the move takes the bucket along, before anything is changed.
  const keys = await movingBucketKeys(session);
  const cloudLost = isLostMove(session) && isCloudProvider(from.provider);
  // The new side is gone as well: nothing asks it, and only what is left around it goes.
  const bothLost = session.gaveUp?.both === true;
  // The deploy secrets may point to the new side from the deploy step on. They go back before it is
  // removed: a push deploys to the old side then, and never puts the app on the new one again,
  // wherever the abort stops. Every run stores them until that step is on record.
  let secretsBack = stepBefore(move.step, "created");
  const pointSecretsBack = async () => {
    if (secretsBack) return;
    await recordAbort(session);
    // Asked before the secrets change, so that nothing did when it is refused.
    const giveBack = await approveRunnerBack(session);
    await needsOldSide(session, () => storeDeploySecrets(session, "old"));
    await giveBack();
    secretsBack = true;
  };
  // When the new server's contract ends, where its provider cancels it at the end of its term.
  let cancelled: readonly string[] = [];
  // The new server's runner at GitHub, known by its login, which the removal may forget.
  const runner = await sideRunnerName(session, "new");
  let runnerLeft: readonly string[] = [];

  // 1. DNS back to the old side, then the new side (it can only exist once the rename was
  // recorded).
  if (abortProgress(session) < ABORT_PROGRESS["new-removed"]) {
    // The servers that stay link to the old app server as before, without the new one (it can
    // only have joined from step `created` on).
    if (!stepBefore(move.step, "created")) {
      const networkStop = await undoMoveNetwork(session, () => recordAbort(session));
      if (networkStop !== undefined) return networkStop;
    }
    // Once the state forgot the new server, a plan of the move's root would make it again; the
    // records were pointed back before that.
    if ((!bothLost && move.abort === undefined) || (await newSideOnRecord(session))) {
      const dnsStop = await pointDnsBack(session, flags);
      if (dnsStop !== undefined) return dnsStop;
    }
    // With a created server lost, only what an apply that stopped part way made is left to remove.
    const anythingLeft = async () => {
      if (cloudLost) return abortLeftovers(session);
      if (!bothLost) return true;
      await recordAbort(session);
      return forgetNewSide(session);
    };
    if (move.step !== "started" && (await anythingLeft())) {
      const stop = await removeNewSide(session, {
        ...options,
        beforeRemoval: pointSecretsBack,
        onCancelled: (lines) => {
          cancelled = lines;
        },
      });
      if (stop !== undefined) return stop;
    }
    runnerLeft = await forgetRunner(session, "new", runner);
    await forgetHostKeys(deps, [session.servers.next?.ipv4, session.servers.next?.ipv6]);
    await recordAbortStep(session, "new-removed", "the new side is removed");
  }

  // 2. The deploy secrets, when nothing of the new side was left to remove.
  if (abortProgress(session) < ABORT_PROGRESS["secrets-restored"]) {
    await pointSecretsBack();
    await recordAbortStep(session, "secrets-restored", "the deploy secrets point to the old side");
  }

  // 2b. The new bucket of a move that takes the bucket along, after its own typed name (its plan
  // finds nothing to delete once it is gone).
  if (keys !== undefined) {
    const bucketStop = await removeNewBucket(session, keys, () => recordAbort(session));
    if (bucketStop !== undefined) return bucketStop;
  }

  // 3. A cloud old server's rename back to `module.server`.
  if (isCloudProvider(from.provider) && !cloudLost) {
    const stop = await renameBack(session, flags);
    if (stop !== undefined) return stop;
  }
  // The bucket being left is the app's bucket again in its root's state.
  if (keys !== undefined) {
    const bucketStop = await renameBucketBack(session, keys);
    if (bucketStop !== undefined) return bucketStop;
  }

  // 4. The old side's connection back in its usual slot, the plan as before the move, and the
  // original files; the deploy files too when the move changed them (asked while the old side's
  // login is still set aside).
  const filesMoved = await deployFilesChanged(session);
  if (isLostMove(session) && (await inPlace(session))) {
    // The machine set up anew there keeps its key to itself: the lost server's is in its record.
    await forgetHostKeys(deps, [(await readServerAddresses(deps.paths)).own?.host]);
  }
  await restoreOldConnection(deps.paths, { from: from.provider, to: to.provider });
  const cost = await oldCost(session);
  const removedAt = deps.clock.now().toISOString();
  const moved = session.plan;
  const restored: DeployPlan = {
    ...planBeforeMove(moved),
    // The old side's items run on from their start; the new side's, removed, end now (031 US4).
    // Without the old side's price the plan keeps the new side's lines, no longer billed.
    cost:
      cost === undefined
        ? stopBilling(session.plan.cost, removedAt)
        : abortedCost(cost, move.from.running ?? [], session.plan.cost, removedAt),
  };
  // Nothing was created, so OpsCrew's state has the lost server again.
  if (cloudLost) await putStateBack(session);
  // A lost server was never renamed, so the layout of its module alone is the plan's own.
  await writeFinalFiles(
    session,
    restored,
    layoutOf(session, cloudLost ? "finish" : "both"),
    "infra",
  );
  if (keys !== undefined) await writeStorageFiles(session, restored);
  const oldAddress = session.servers.from;
  await endMoveKey(deps, move, "aborted");
  // The old server's store is the app's again; the new one's went with its server.
  await settleStoreMove(deps, "old");
  await savePlan(session, restored);
  await clearPending(deps);
  // A run killed while the engine ran may have left the key of the bucket being left there.
  await rm(previousBucketKeyFile(deps.paths), { force: true });
  await endMoveServers(deps, oldAddress);
  const place = placeWords(from);
  await forgetRestoreRecord(deps);
  await deps.state.markPhase("retarget", "skipped", `move to ${placeWords(to)} aborted`);
  await auditStep(session, "aborted", `the deployment stays on ${from.provider}`);
  // The scheduled check watches the app again, when the maintenance window paused it.
  await resumeCheck(deps, session.github, restored, {
    command: "opscrew provision",
    phase: "retarget",
  });

  const lost = move.lost !== undefined || session.gaveUp !== undefined;
  if (lost) {
    deps.reporter.success(
      `The move is undone: opscrew/plan.yaml and this computer's records name ${sideWords(from, "old")} again. Nothing on it was changed, and ${app} is offline until that server runs again or you move it.`,
    );
  } else if (held !== undefined) deps.reporter.warn(`The move is aborted. ${held.said}`);
  else await reportAborted(session, oldAddress);
  const unknownStops = unrecordedStops(moved);
  if (unknownStops.length > 0) {
    deps.reporter.warn(
      `An earlier version of OpsCrew started this move and did not record which services your scheduled snapshots stop for their copy. If they stopped ${orText(unknownStops)} before the move, name that again in snapshots.schedule.stop of opscrew/plan.yaml, then run \`opscrew provision${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)}\`.`,
    );
  }
  // Deploy files the move merged for the new side go back to the old side's.
  const files = filesMoved ? await restoreDeployFiles(session, restored) : undefined;
  return {
    step: "aborted",
    done: true,
    next: [
      ...(held === undefined ? [] : [held.next]),
      ...(files === undefined
        ? lost
          ? []
          : [`${app} stays on ${place}; pushes to ${restored.cicd.branch} deploy there again.`]
        : [files]),
      lost
        ? `To set it up elsewhere, run \`${RUN_COMMAND} --to <target> --server-lost ${LOST_NAME}\`.`
        : `To move later, run \`${RUN_COMMAND} --to ${to.provider}\` again.`,
      ...runnerLeft,
      // The cancelled new server, billed until its contract ends.
      ...cancelled,
    ],
  };
}

/**
 * The old side's deploy files back on GitHub, after a move whose new side has other ones (its pull
 * request may have put those there): a pull request of its own. Returns what remains to do (merge
 * it, or commit them by hand when the pull request could not be opened), or `undefined` when
 * GitHub has the old ones.
 */
async function restoreDeployFiles(
  session: MoveSession,
  restored: DeployPlan,
): Promise<string | undefined> {
  const { deps } = session;
  const byHand = `Commit ${restored.cicd.workflowPath} and the files in ${runtimeDir(restored)} as they are in this folder and merge them into ${restored.cicd.branch}, so pushes deploy to ${placeWords(restored.target)} again.`;
  try {
    const proposal = await proposeDeployFiles(session, restored);
    if (proposal.kind === "merged") return undefined;
    return proposal.kind === "proposed"
      ? `${proposal.merge}: it puts the deploy files for ${placeWords(restored.target)} back, so pushes deploy there again.`
      : `${proposal.why.join(" ")} ${byHand}`;
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `The move is aborted, but OpsCrew could not propose the deploy files back: ${reasonOf(error)}.`,
      ),
    );
    return byHand;
  }
}

/**
 * `opscrew retarget --abort` (only before the switch): starts the old app again when OpsCrew
 * stopped it; removes the new side when it exists, after the typed app name (a cloud server; only
 * the app on the user's own server or in their Portainer, never the server or the environment);
 * points the deploy secrets back to the old side; renames an old cloud server back with a
 * moves-only plan; puts the old side's connection back; restores the plan's target and cost, the
 * original files, and forgets the new host key. Each step is recorded in `retarget.abort.step`,
 * so an interrupted abort continues. With `options.serverLost` an old side that died before the
 * data's copy is given up first, and nothing asks it any more (`gave-up.ts`); after the copy only
 * when the new side is gone as well (`both-lost.ts`).
 */
export async function abortRetarget(
  deps: PhaseDeps,
  options: AbortRetargetOptions = {},
): Promise<RetargetResult> {
  let plan = await readArtifact("plan", deps.paths.files.plan);
  const move = plan.retarget;
  if (move === undefined) {
    const ended = await resumeEnd(deps, "aborted", options.services);
    if (ended !== undefined) return ended;
    throw noMove("abort");
  }
  await requireSameStoreSetting(deps, plan, move);
  // A site's move between site hosts is undone in steps of its own (plan.md "6.").
  if (isServerlessTarget(plan.target)) return abortSiteMove(deps, plan, options);
  if (inCloudMove(plan)) return abortCloudMove(deps, plan, options);
  if (inBackMove(plan)) return abortBackMove(deps, plan, options);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const gone = givesUp(await byItsData(deps, move), "abort", options, flags);
  if (move.step === "switched" && move.lost !== undefined) throw noWayBack(flags);
  if (move.step === "switched") {
    const from = move.from.target;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Traffic already goes to ${sideWords(plan.target, "new")}, so the move can no longer be aborted. Nothing was changed.`,
      {
        hint: `To go back to ${placeWords(from)}, finish this move with \`${FINISH_COMMAND}\` and then move again with \`${RUN_COMMAND} --to ${from.provider}\`.`,
      },
    );
  }
  return runPhase(deps, "retarget", async () => {
    const services = options.services ?? {};
    // Users first: the old app runs again before anything else is checked (no provider token
    // needed; the infrastructure state names the servers when the local record is gone). Not on
    // data that a restore left partly changed: that restore is refused until the move is undone.
    let held: HeldApp | undefined;
    if (move.oldAppStoppedAt !== undefined && !gone) {
      const base = await moveBase(deps, plan, {
        command: ABORT_COMMAND,
        services,
        ...(options.engine !== undefined ? { engine: options.engine } : {}),
      });
      const onHeld = (app: HeldApp) => {
        held = app;
      };
      await needsOldSide(base, async () => {
        if (stepBefore(move.step, "migrated")) await recoverInterruptedWindow(base, onHeld);
        else await restartOldApp(base, "", undefined, onHeld);
      });
      plan = base.plan;
    }
    const session = await openSession(deps, plan, {
      command: ABORT_COMMAND,
      providers: cloudProviders({ plan }),
      services,
      ...(options.engine !== undefined ? { engine: options.engine } : {}),
      ...(options.approvePlanHash !== undefined
        ? { approvePlanHash: options.approvePlanHash }
        : {}),
    });
    if (gone) await giveUpOldSide(session, "abort", options, gone === "both");
    // A server that is lost (105) has nothing to go back to once the new side exists.
    await requireLostAbort(session);
    // A copy before the window that was killed may have left its database dumps on the old side,
    // which stays (an interrupted window's were removed above).
    if (
      !gone &&
      move.step === "deployed" &&
      move.abort === undefined &&
      move.oldAppStoppedAt === undefined
    ) {
      await removeLeftoverDumps(session, ["old"]);
    }
    const result = await abort(session, options, held);
    warnUnusedApproval(session);
    return result;
  });
}
