/**
 * `opscrew db promote [<db>]` (feature 057, plan 7., 19., 20., design 7.): the app switched to its
 * database's standby through one plan approved by its hash, with `allowDestroy` and the standby's
 * server name typed (and the old server's name too when it can't be reached, to confirm it is off).
 * In order, each step audited: the app's deploys paused, the app held on every server,
 * the old primary fenced, the standby promoted and proven to take a write, the new primary's pooler and the app's processes on every
 * server that runs them restarted on env files that name the new primary, the health route
 * checked, and `opscrew/plan.yaml` rewritten (plan 20.). A failed step stops the run, saying what
 * was done and the command that goes on from there; the plan file changes only at the end.
 *
 * Copies on servers created on demand (100) only `app` reaches: it gets their new settings with its
 * own and brings each copy to them. When `app` itself is gone nothing can, so those servers are taken
 * off the app's private network instead. Neither ever stops a promotion.
 */
import {
  CREATED_GIVEN_UP_TEXT,
  dropNetworkPeers,
  readAppControl,
  STOPPED_MARKER,
} from "@opscrew/connector-ssh-host";
import {
  canonicalJson,
  durationText,
  HOLD_FILE,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import {
  appDir,
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  edgeProxy,
  IMAGES,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  createdCopies,
  type DeployPlan,
  DeployPlanSchema,
  isCloudProvider,
  networkInterface,
  poolerName,
  postgresPooler,
  type ReplicaRecord,
  readArtifact,
  webProcessOf,
} from "@opscrew/plan-schema";
import { idleServices, scaledWorkerNames } from "../app-control/plan";
import { ServerBusyError } from "../benchmark/refusal";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { commandFlags } from "../environments/choice";
import { failureDetail, reloadAgent, writeMask } from "../move/app-env";
import { type MoveShell, moveShell } from "../move/shells";
import { createdServerPeers, withoutSlotKeys } from "../provision/created-servers";
import { setupGitHub } from "../provision/credentials";
import { appReadyTimeoutMs, serverOps, waitAppReady } from "../retarget/server-ops";
import { sizeText } from "../retarget/texts";
import { planFile } from "../runners/words";
import {
  hasDeployment,
  requireGitRepo,
  requireNoLeftPool,
  serverWords,
  writePlanIfChanged,
} from "../shared";
import {
  HeldByOtherError,
  type Holder,
  type HoldTaken,
  releaseHold,
  stoppedBy,
  takeHold,
} from "../shared/app-hold";
import { bringCommand, bringCreatedCopies } from "../shared/created-copies";
import {
  type DeployPause,
  deployPauseOf,
  setDeployPause,
  waitForDeploys,
} from "../shared/deploy-pause";
import { codeOf, hintOf } from "../shared/errors";
import { refuseDatabaseOnCloud } from "../shared/managed-cloud";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import {
  primaryServer,
  type ReplicatedService,
  reachableHint,
  readStandby,
  runAudited,
  standbyCopyOf,
} from "./bootstrap";
import {
  fence,
  PROMOTE_COMMAND,
  promote,
  proveWrite,
  REBUILD_COMMAND,
  type ServerCommand,
  shownCommand,
} from "./commands";
import { createdSwitch, type EnvFileChange, serverSwitches, withEnvChanges } from "./env-switches";
import {
  endLeftPromotion,
  endPause,
  fenceState,
  leftPromotion,
  type PromotionAt,
  pauseOwner,
} from "./left-over";
import {
  type PrimaryReading,
  parsePrimaryReading,
  primaryScript,
  readingCommand,
  type StandbyReading,
} from "./readings";
import {
  againCommand,
  chooseReplica,
  type ReplicaCommandOptions,
  refuseMailReplica,
} from "./rebuild";

/** The command that sets the app up again once its own server is lost (105), and its guide. */
const retargetCommand = (flags: string) =>
  `npx opscrew retarget --to <target> --server-lost ${APP_SERVER}${flags}`;
const RETARGET_GUIDE = "https://docs.opscrew.dev/retarget/";

/** `plan` once `service`'s standby is its primary and the old primary is fenced (plan 20.). */
function promotedPlan(
  plan: DeployPlan,
  service: ReplicatedService,
  record: ReplicaRecord,
  fencedAt: string,
): DeployPlan {
  const from = primaryServer(service);
  const to = service.replica.server;
  const { server: _primary, ...rest } = service;
  const moved = {
    ...rest,
    ...(to === APP_SERVER ? {} : { server: to }),
    replica: { ...service.replica, server: from },
  };
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((s) => (s.name === service.name ? moved : s)),
    deployment: {
      ...plan.deployment,
      placement: { ...plan.deployment.placement, [service.name]: to },
      replicas: {
        ...plan.deployment.replicas,
        [service.name]: { server: from, major: record.major, fencedAt },
      },
    },
  });
}

/**
 * What the promotion of `db` says while the app's zone moves to another Cloudflare account:
 * `opscrew provision` then publishes only the promotion, and needs the app's server for it, as the
 * move does; without that server (`appServerDown`) the move ends without it, then the app goes
 * elsewhere (105).
 * Nothing without a recorded move.
 */
function cloudflareMoveNote(plan: DeployPlan, appServerDown: boolean, flags: string): string[] {
  const move = plan.cloudflareMove;
  if (move === undefined) return [];
  const run = `opscrew cloudflare move${plan.app.key === undefined ? "" : ` --app ${plan.app.key}`}`;
  return [
    appServerDown
      ? `${move.zone} is moving to another Cloudflare account, and that move ends before the app gets a new server. If the app's own server is gone for good, run \`${run} --abort --server-lost ${APP_SERVER}\` before the zone's switch, or \`${run} --finish --server-lost ${APP_SERVER}\` once the switch has begun, then \`${retargetCommand(flags)}\`.`
      : `${move.zone} is moving to another Cloudflare account. Until that move ends, \`opscrew provision${flags}\` publishes only this promotion: its files, the deploy secrets it changes, then the deploys go on. The move's switch and its finish wait for that.`,
  ];
}

/** Files with the variables that change in each, as the approval and the audit log name them. */
function changedNames(files: readonly EnvFileChange[]): string {
  return files.map(({ file, changes }) => `${file} (${[...changes.keys()].join(", ")})`).join(", ");
}

/** The command that recreates `services` in the app's folder, never starting what they depend on. */
function restartCommand(plan: DeployPlan, services: readonly string[]): string {
  return `cd ${appDir(plan)} && docker compose up -d --no-deps --force-recreate ${services.join(" ")}`;
}

/** {@link restartCommand} for processes the autoscaler has stopped: created again, not started. */
function recreateCommand(plan: DeployPlan, services: readonly string[]): string {
  return `cd ${appDir(plan)} && docker compose up --no-start --no-deps --force-recreate ${services.join(" ")}`;
}

/** The processes of `services` that the autoscaler may have stopped on `server`. */
function scalable(plan: DeployPlan, server: string, services: readonly string[]): string[] {
  const web = plan.scaling?.autoscale?.statelessCopies ?? [];
  const workers = scaledWorkerNames(plan);
  return services.filter((name) => (name === "app" ? web.includes(server) : workers.has(name)));
}

/** {@link runAudited} as each step of the promotion runs: its hint names `again`. */
function auditedStep(
  deps: Pick<PhaseDeps, "audit" | "redactor">,
  shell: MoveShell,
  command: ServerCommand,
  what: { action: string; failed: string; again: string },
): Promise<void> {
  return runAudited(deps, shell, command, {
    action: what.action,
    phase: "provision",
    failed: what.failed,
    hint: reachableHint(shell.name, what.again),
  });
}

/** What the old primary's server answered to the primary's readings. */
interface PrimaryProbe {
  /** False when it did not answer over SSH. */
  reachable: boolean;
  /** The readings, when its database answered them. */
  reading?: PrimaryReading;
}

/** The old primary's readings, read-only; its server unreachable, or its database not answering. */
async function probePrimary(
  shell: MoveShell,
  copy: { app: string; db: string; server: string; slot: string },
): Promise<PrimaryProbe> {
  const result = await shell.remote.run(readingCommand(copy), {
    input: primaryScript(),
    timeoutMs: 60_000,
  });
  if (result.exitCode === 255 || result.timedOut === true) return { reachable: false };
  try {
    return { reachable: true, reading: parsePrimaryReading(result, copy) };
  } catch {
    // Its server answers, so the fence reaches it; how far behind the standby is stays unknown.
    return { reachable: true };
  }
}

/** The approval's line on how far behind the standby was: the writes the switch can lose. */
function lagLine(
  db: string,
  standby: StandbyReading,
  primary: PrimaryProbe,
  oldWords: string,
): string {
  const replayed =
    standby.lastReplayAt === undefined
      ? "it has replayed no change yet"
      : `its last replayed change was committed at ${standby.lastReplayAt}`;
  const state = primary.reading?.standby;
  if (state === undefined || state.state === "notConnected") {
    const why =
      state === undefined
        ? `OpsCrew could not read ${db} on ${oldWords}`
        : `${db} on ${oldWords} sees no standby connected`;
    return `How far behind the standby is: unknown, since ${why}; ${replayed}. Writes ${db} took after that are lost in the switch.`;
  }
  return `How far behind the standby was at its last reading: ${sizeText(state.lagBytes)} (${state.state}, replay ${state.replayLagSec.toFixed(1)} s); ${replayed}. Writes it has not received are lost in the switch.`;
}

/**
 * `opscrew db promote [<db>]` on the environment `deps` belong to (design 7.):
 * - before any change: the database chosen (`options.db`, needed only when several have a
 *   replica), its standby recorded and not fenced, no other operation holding the deploys, the
 *   standby read (it must answer) and the old primary read when it can be reached;
 * - one `remote-exec` approval with `allowDestroy` and the standby's server name typed, whose
 *   details show the lag and every command; when the old primary can't be reached, a second one
 *   with its server's name typed to confirm it is off, under the same hash; nothing changes
 *   until both are given;
 * - then, each audited: the deploys paused (`OPSCREW_DEPLOY_PAUSED`, unless a promotion of this
 *   or another database pauses them already) and the wait until none runs; the app held on each
 *   server until the end; what this run held and paused is taken back when it stops before the
 *   fence and no other run went on meanwhile, and left for the next run after it; `fence` on the old primary; `promote` (not again when an earlier run did it) and
 *   `proveWrite` on the standby; the pooler beside it restarted; on every server that runs the app
 *   the env files rewritten from the rendering of the promoted plan and the app's processes
 *   recreated, those the autoscaler has stopped without starting them; the copies on servers
 *   created on demand brought along by the app's own server, or, when that one is gone, their
 *   servers taken off the private network right after the fence; the health route checked;
 *   `opscrew/plan.yaml` rewritten (plan 20.).
 *
 * What a run left that was stopped before the fence ({@link leftPromotion}) can end without a
 * promotion: when the plan is not approved, a second approval asks for that alone.
 *
 * The deploys stay paused until `opscrew provision` finds the rewritten files on their branch.
 * Returns the plan as written.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a refusal and `APPROVAL_REFUSED` when an approval
 * is not given (nothing changed either way); when a step fails, its error, saying what was done
 * and that the same command goes on from there.
 */
export async function promoteReplica(
  deps: PhaseDeps,
  options: ReplicaCommandOptions = {},
): Promise<DeployPlan> {
  const services = options.services ?? {};
  const plan = await readArtifact("plan", deps.paths.files.plan);
  refuseMailReplica(plan, "opscrew db promote");
  refuseDatabaseOnCloud(plan, "promote a database's standby");
  const key = checkEnvironmentKey(plan);
  const service = chooseReplica(plan, options.db);
  const db = service.name;
  const again = await againCommand(deps, PROMOTE_COMMAND, options.db);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const record = plan.deployment.replicas?.[db];
  const from = primaryServer(service);
  const to = service.replica.server;
  const [oldWords, newWords] = [serverWords(from), serverWords(to)];
  await requireNoLeftPool(deps, plan, {
    why: `it does not promote ${db}: copies there would keep using the old primary`,
    again,
  });
  if (!hasDeployment(plan) || record === undefined || record.fencedAt !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      record?.fencedAt !== undefined
        ? `${db}'s replica on ${newWords} is its old primary, stopped since a promotion (${record.fencedAt}), so it can't be promoted. Nothing was changed.`
        : `${db} has no standby that streams yet on ${newWords}, so there is nothing to promote. Nothing was changed.`,
      {
        hint:
          record?.fencedAt !== undefined
            ? `Run \`${REBUILD_COMMAND}\` to make it a standby again first.`
            : "Run `npx opscrew provision`: it copies the standby and records it once it streams.",
      },
    );
  }
  // The promotion's time: its pause's start and the old primary's fencedAt (provision resumes the
  // deploys once the published plan records a fence at or after the pause).
  const at = deps.clock.now().toISOString();
  let after = promotedPlan(plan, service, record, at);
  const switches = await serverSwitches(deps, plan, after);
  const created = createdCopies(plan).map((copy) => copy.server);
  const createdFiles = await createdSwitch(deps, plan, after);
  const github = await setupGitHub(deps, await requireGitRepo(deps), services);
  /** The pause there now, a promotion's; another operation's stops this run. */
  const promotionPause = async (said = "") => {
    const now: DeployPause | undefined = await deployPauseOf(github, plan);
    if (now === undefined || now.reason === "promote") return now;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${key} are paused since ${now.since} by another operation (${now.reason}), so OpsCrew does not promote ${db} now.${said}`,
      {
        hint: `Finish that operation first, then run \`${again}\` again. If none runs, remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables).`,
      },
    );
  };
  const pause = await promotionPause(" Nothing was changed.");
  const shell = (name: string) => moveShell(deps, plan, services, name);
  const standby = await shell(to);
  const primary = await shell(from);
  const target = { app: plan.app.name, db };
  const standbyReading = await readStandby(standby, target);
  const promoted = !standbyReading.inRecovery;
  const probe = await probePrimary(primary, standbyCopyOf(plan, service));
  // The app's own server failed with the old primary on it: nothing reaches it, so the app is
  // pointed at the new primary only where it runs elsewhere, and it needs a server again.
  const appServerDown = from === APP_SERVER && !probe.reachable;
  const reached = appServerDown ? switches.filter((s) => s.server !== APP_SERVER) : switches;
  // Only the app's own server brings created copies along, and only it made their servers' keys: with
  // it gone they reach no database any more, with the settings they have.
  const slotKeys = (plan.scaling?.pool?.slots ?? []).flatMap((slot) => slot.publicKey ?? []);
  const peers = appServerDown && slotKeys.length > 0 ? createdServerPeers(plan) : [];
  const cutOff = (plan.network?.members ?? []).filter(
    ({ name }) => name !== APP_SERVER && peers.includes(name),
  );
  const createdFollow = !appServerDown && createdFiles.length > 0;
  if (appServerDown) after = withoutSlotKeys(after);
  const commands = {
    fence: fence({ ...target, pooler: postgresPooler(service) }),
    promote: promote(target),
    proveWrite: proveWrite(target),
    pooler: postgresPooler(service)
      ? `cd ${appDir(plan)} && docker compose up -d --no-deps --force-recreate ${poolerName(service)}`
      : undefined,
  };
  // Every server something changes on, the app's own first: its hold stops the controllers.
  const held = [
    ...new Set([...reached.map((s) => s.server), to, ...(probe.reachable ? [from] : [])]),
  ];
  const binding = {
    promote: db,
    app: plan.app.name,
    environment: deps.paths.environment,
    from,
    to,
    fence: probe.reachable ? commands.fence : "confirmed off",
    promoted,
    commands: [
      ...(promoted ? [] : [commands.promote]),
      commands.proveWrite,
      ...(commands.pooler === undefined ? [] : [commands.pooler]),
    ],
    servers: reached.map(({ server, files, restart }) => ({
      server,
      files: files.map(({ file, changes }) => ({ file, names: [...changes.keys()] })),
      restart: restartCommand(plan, restart),
      ...(scalable(plan, server, restart).length === 0
        ? {}
        : { idle: recreateCommand(plan, scalable(plan, server, restart)) }),
    })),
    hold: held,
    ...(createdFollow
      ? {
          created: {
            servers: created,
            files: createdFiles.map(({ file, uploaded, changes }) => ({
              file,
              uploaded,
              names: [...changes.keys()],
            })),
            bring: bringCommand(plan, "promotion"),
          },
        }
      : {}),
    ...(appServerDown && created.length > 0
      ? {
          created: {
            servers: created,
            offNetwork: cutOff.map((member) => `${member.name} ${networkInterface(member)}`),
          },
        }
      : {}),
    ...(appServerDown
      ? { appServer: "unreachable" }
      : { marker: STOPPED_MARKER, whenStopped: "--no-start" }),
  };
  const hash = sha256Hex(canonicalJson(binding));
  const holder: Holder = { by: "promotion", what: db, again };
  const position: PromotionAt = { plan, db, from, to, github, pause, shell };
  /**
   * No run has begun to stop the old primary: whatever a run left can end without a promotion.
   * Both servers are read again each time.
   */
  const asBefore = async () => {
    const now = await readStandby(standby, target).catch(() => undefined);
    const { reading } = await probePrimary(primary, standbyCopyOf(plan, service));
    return (
      now?.inRecovery === true &&
      reading !== undefined &&
      (await fenceState(primary, target)) === "none"
    );
  };
  /**
   * No other run went on with the promotion since this one began, as far as the servers say: a run
   * stops an old primary that answers before it promotes, so a standby that went silent is no sign.
   */
  const alone = async () => {
    const state = await fenceState(primary, target);
    if (state === "began" || promoted) return false;
    const now = await readStandby(standby, target).catch(() => undefined);
    if (now === undefined) return state === "none";
    return now.inRecovery && (state === "none" || !probe.reachable);
  };
  // Not in the hash: ending an earlier run's hold must not make the reviewed plan another one.
  const { left, kept } = await leftPromotion(deps, position, holder, { servers: held, asBefore });
  const moving = cloudflareMoveNote(plan, appServerDown, flags);
  const web = webProcessOf(plan);
  const health =
    web === undefined ? "its process check" : `http://app:${web.port}${web.healthPath}`;
  const lines = [
    `${db} switches to its standby on ${newWords}, which becomes the primary; ${db} on ${oldWords} is stopped for good.`,
    ...(left === undefined
      ? []
      : [
          left.endable
            ? `An earlier run of this command stopped before it changed ${db}${left.holds.length === 0 ? "" : `, and the app is still held on ${listText(left.holds.map(({ server }) => serverWords(server)))}`}. To end that promotion without promoting ${db}, don't approve this plan: OpsCrew then asks whether to end it.`
            : `An earlier run of this command stopped part way, and ${db} on ${oldWords} no longer runs as before (or OpsCrew can't tell), so only running this command to its end ends its hold.`,
        ]),
    ...(promoted
      ? [
          `${db} on ${newWords} takes writes already: an earlier run promoted it, so it is not promoted again.`,
        ]
      : [lagLine(db, standbyReading, probe, oldWords)]),
    pause === undefined
      ? `The app's deploys are paused (the repository variable ${DEPLOY_PAUSED_VARIABLE}; a deploy started meanwhile skips its deploy job) until ${appServerDown ? `\`${retargetCommand(flags)}\` moves the app` : "the next `npx opscrew provision` publishes the new files"}, and OpsCrew waits until no deploy runs.`
      : `The app's deploys are paused already, since ${pause.since} for ${pauseOwner(pause)} (the repository variable ${DEPLOY_PAUSED_VARIABLE}), and stay so until ${appServerDown ? `\`${retargetCommand(flags)}\` moves the app` : "`npx opscrew provision` finds every rewritten file published"}. OpsCrew waits until no deploy runs.`,
    ...(kept === undefined ? [] : [kept]),
    `Then the app is held on ${listText(held.map(serverWords))} until the end (${HOLD_FILE} in its folder${appServerDown ? "" : `, and ${STOPPED_MARKER} on the app's server`}), so no restore, start or stop and no autoscaler or crash-loop controller touches it meanwhile. A step that fails before ${db} is stopped ends the hold and the pause this run began; after that, only \`${again}\` ends them.`,
    ...(probe.reachable
      ? [
          `On ${oldWords}, as deploy (stops ${db}${commands.pooler === undefined ? "" : " and its pooler"} with the restart off, so ${commands.pooler === undefined ? "it never starts" : "they never start"} again, even after a reboot):`,
          ...shownCommand(commands.fence),
        ]
      : [
          `OpsCrew can't reach ${oldWords} over SSH, so it can't stop ${db} there. Turn that server off first (in its provider's console): a second approval asks you to type ${from} to confirm it is off. If ${db} comes back there later, the next deploy stops it, since its folder holds no standby copy.`,
        ]),
    ...(promoted
      ? []
      : [
          `On ${newWords}, as deploy (promotes the standby, waiting up to 60 seconds):`,
          ...shownCommand(commands.promote),
        ]),
    `On ${newWords}, as deploy (checks that ${db} takes a write):`,
    ...shownCommand(commands.proveWrite),
    ...(commands.pooler === undefined
      ? []
      : [
          `On ${newWords}, as deploy (creates ${db}'s pooler again, so it reads its env file as it is now and opens fresh connections):`,
          `  ${commands.pooler}`,
        ]),
    ...reached.flatMap(({ server, files, restart }) => [
      `On ${serverWords(server)}, as deploy: ${changedNames(files)} get ${db}'s address on ${newWords}, then the app's processes are created again on them:`,
      `  ${restartCommand(plan, restart)}`,
      ...(scalable(plan, server, restart).length === 0
        ? []
        : [
            "Those the autoscaler has stopped there are left out of it and stay stopped, created again with:",
            `  ${recreateCommand(plan, scalable(plan, server, restart))}`,
          ]),
    ]),
    ...(createdFollow
      ? [
          `The copies on servers created on demand (${listText(created)}) follow the app's server. There, as deploy: ${changedNames(createdFiles)} get ${db}'s address too, and so do the files the last deploy uploaded (${listText(createdFiles.map(({ uploaded }) => uploaded))}). Then it brings each copy that runs to them, up to 15 minutes in all, and a web copy gets no requests until it has them:`,
          `  ${bringCommand(plan, "promotion")}`,
          `One that can't be reached doesn't stop the promotion: it gets no requests, and the app's server deletes it ${CREATED_GIVEN_UP_TEXT}.`,
        ]
      : []),
    ...(appServerDown && created.length > 0
      ? [
          `Only the app's server can update the copies on servers created on demand (${listText(created)}), so they stay as they are.${cutOff.length === 0 ? "" : ` Before ${db} is promoted, OpsCrew takes their servers off the app's private network on ${listText(cutOff.map(({ name }) => serverWords(name)))}, as root, so nothing there reaches the app's data any more; a server that doesn't answer doesn't stop the promotion.`} Their servers may still run and cost money: delete them in your provider's console. They hold no data.`,
        ]
      : []),
    appServerDown
      ? `The app's server, where ${db}'s old primary ran, can't be reached, so OpsCrew neither points the app there at ${db} on ${newWords} nor checks its health. The app has no server until you move it with \`${retargetCommand(flags)}\` (${RETARGET_GUIDE}).`
      : web === undefined
        ? `On the app's server: ${health}.`
        : `On the app's server: a health check of ${health}.`,
    ...(appServerDown
      ? []
      : [
          "If you stopped the app on purpose (`npx opscrew stop`), it stays so: what does not run is created again with --no-start in place of -d, and an app that is stopped gets no health check. A single service you stopped (`npx opscrew stop --service <name>`) is started again, as a deploy does.",
        ]),
    `Then opscrew/plan.yaml is rewritten: ${db}'s server is ${to}, its replica.server ${from}, deployment.replicas.${db} records ${from} as the old primary, stopped (fencedAt), and deployment.placement.${db} is ${to}.`,
    appServerDown
      ? `Before that move, merge the rewritten opscrew/plan.yaml into the deploys' branch: they stay paused until the move ends the pause, right before its first deploy. \`${REBUILD_COMMAND}\` afterwards gives ${db} a standby again.`
      : `Run \`npx opscrew provision\` afterwards: it publishes the files and resumes the deploys. \`${REBUILD_COMMAND}\` then makes ${oldWords} the standby again.`,
    ...moving,
    `If a step fails, OpsCrew stops, says what it did, and \`${again}\` goes on from there; opscrew/plan.yaml changes only at the end.`,
    `Typing ${to} approves it.`,
    `Promotion hash: ${hash}`,
  ];
  /** What each server is held by: `new` by this run, `ours` by an earlier one. */
  const holds = new Map<string, HoldTaken>(left?.holds.map(({ server }) => [server, "ours"]));
  /** The servers in `holds`, the app's own last: it holds the controllers. */
  const heldNow = () => held.filter((server) => holds.has(server)).reverse();
  const audit = (action: string, server: string, detail?: string) =>
    deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      phase: "provision",
      target: `server ${server}`,
      decision: "approved",
      ...(detail === undefined ? {} : { detail }),
    });
  /** Ends the hold on `server`, with `since` only the one begun then; one that can't be ended stays in `holds`. */
  const release = async (server: string, since?: string) => {
    await releaseHold(deps, await shell(server), plan, holder, {
      ...(since === undefined ? {} : { since }),
      runs: server === APP_SERVER,
    });
    holds.delete(server);
    await audit(`end the hold of the promotion of ${db}`, server);
  };
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Promote the standby of ${db} on ${newWords} and switch ${plan.app.name} (${key}) to it`,
    details: lines.join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: to,
  });
  if (!approval.approved) {
    const refused = typedApprovalRefused(
      `${db} was not promoted`,
      approval.reason,
      again,
      to,
      hash,
    );
    if (left?.endable !== true) throw refused;
    await endLeftPromotion(deps, position, left, {
      holder,
      flags,
      refused,
      asBefore,
      release: ({ server, since }) => release(server, since),
      runs: async () => {
        try {
          const app = await shell(APP_SERVER);
          const facts = await readAppControl(app.remote, plan.app.name, { serverName: APP_SERVER });
          return facts.containers.some(
            (one) => one.service === "app" && ["running", "restarting"].includes(one.state),
          );
        } catch {
          return undefined;
        }
      },
    });
    return plan;
  }
  if (!probe.reachable) {
    const off = await deps.approvals.request({
      kind: "remote-exec",
      title: `Confirm that ${oldWords} is off before ${db} is promoted`,
      details: [
        `OpsCrew can't reach ${oldWords} over SSH, so it can't stop ${db} there, and two primaries must never take writes at once.`,
        `Turn ${oldWords} off first, in its provider's console. Typing ${from} confirms it is off.`,
        `Promotion hash: ${hash}`,
      ].join("\n"),
      planHash: hash,
      allowDestroy: true,
      confirmPhrase: from,
    });
    if (!off.approved) {
      // A script types the old server with --confirm-off, beside the standby's --confirm.
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `${db} was not promoted: ${oldWords} was not confirmed off${off.reason === undefined ? "" : `: ${off.reason}`}. Nothing was changed.`,
        {
          hint: `Run \`${again}\` again and type ${to}, then ${from} (in a script: --confirm ${to} --confirm-off ${from} --approve ${hash}).`,
        },
      );
    }
  }

  const done: string[] = [];
  let fenced = false;
  /** This run paused the deploys, or tried to. */
  let paused = false;
  /** The app was started on the new primary and passed its check. */
  let answers = false;
  const stopped = (error: unknown) => {
    const changed =
      done.length > 0
        ? `Done so far: ${done.join("; ")}.`
        : `Nothing was changed.${left?.endable === true ? " What an earlier run held or paused stays: run the command again and don't approve its plan to end that without promoting." : ""}`;
    const stays =
      " The app stays held until the promotion ends, so nothing else deploys, restores or scales it.";
    return new OpsCrewError(
      codeOf(error),
      `The promotion of ${db} stopped: ${failureReason(error)}. ${changed}${holds.size === 0 ? "" : stays} opscrew/plan.yaml is unchanged.`,
      {
        hint: `${hintOf(error)}Then run \`${again}\` again${done.length > 0 ? ": it goes on from there" : ""}.`,
        cause: error,
      },
    );
  };
  const hold = async (server: string, maySilent: boolean) => {
    const on = await shell(server);
    const before = holds.get(server);
    // Until it answers: a server that fails halfway may hold already.
    if (before !== "ours") holds.set(server, "silent");
    let taken: HoldTaken;
    try {
      taken = await takeHold(deps, on, plan, holder, {
        since: at,
        flags,
        maySilent,
        // The controllers of earlier versions wait for that marker only.
        stopped: server === APP_SERVER,
      });
    } catch (error) {
      if (error instanceof HeldByOtherError || error instanceof ServerBusyError) {
        holds.delete(server);
      }
      throw error;
    }
    holds.set(server, taken);
    if (taken !== before) {
      await audit(
        `hold the app for the promotion of ${db}`,
        server,
        taken === "silent" ? "no answer" : undefined,
      );
    }
    return taken;
  };
  /**
   * Pauses the deploys, unless a promotion pauses them already, of this database or another: that
   * one stays as it is, and so does its end. Returns when the pause there began.
   */
  const keepPaused = async (): Promise<string> => {
    const now = await promotionPause();
    if (now !== undefined) return now.since;
    paused = true;
    await setDeployPause(deps, github, plan, { reason: "promote", since: at, db }, true);
    if (done.length === 0) done.push("the app's deploys paused");
    return at;
  };
  /**
   * Before this run changed anything, what it held and paused goes, never what an earlier run left:
   * only the user ends that. It all stays when another run went on with the promotion meanwhile.
   */
  const giveBack = async () => {
    const mine = () => heldNow().filter((server) => holds.get(server) !== "ours");
    if ((paused || mine().length > 0) && !(await alone())) {
      deps.reporter.warn(
        `OpsCrew leaves this run's hold and pause as they are: ${db} on ${oldWords} or its standby isn't as it was before the promotion, or doesn't answer, so another run may have gone on with it. Run \`${again}\` again: it goes on, or offers to end it.`,
      );
      return;
    }
    for (const server of mine()) {
      try {
        await release(server, at);
      } catch (error) {
        deps.reporter.warn(
          `${failureReason(error)}. The app may be held there still: once it answers, run \`${again}\` again, which goes on or ends that hold.`,
        );
      }
    }
    // A pause without a hold would still stop every deploy; one that stays says how it ends.
    if (mine().length > 0) return;
    if (await endPause(deps, position, paused ? at : undefined)) done.length = 0;
  };
  const sleep = services.sleep ?? realSleep;
  try {
    deps.reporter.step(`Pausing the deploys of ${key}`);
    await keepPaused();
    await waitForDeploys(deps, github, plan, services, {
      outcome: `${db} was not promoted.`,
      hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions).`,
    });
    deps.reporter.step(`Holding ${plan.app.name}, so nothing else changes it meanwhile`);
    for (const server of held) {
      // A copy that is down must not stop a promotion: nothing changes there until it answers.
      const spare = server !== APP_SERVER && server !== to && (server !== from || !probe.reachable);
      if ((await hold(server, spare)) === "silent") {
        deps.reporter.warn(
          `${serverWords(server)} does not answer, so the app is not held there yet; OpsCrew tries again before it changes the app there. If it never comes back, take it out of opscrew/plan.yaml (app.servers and the workers' servers), then run \`${again}\` again: the promotion can't end without it.`,
        );
      }
    }
    // Under the hold, so what the autoscaler or the user has stopped stays so. The copies of an app
    // whose own server is down all start: nothing says which were stopped.
    const read = async (server: string) =>
      readAppControl((await shell(server)).remote, plan.app.name, { serverName: server });
    const facts = appServerDown ? undefined : await read(APP_SERVER);
    const marker = facts?.marker;
    const stoppedByUser =
      marker !== undefined && (marker === "unreadable" || marker.runId !== stoppedBy(holder));
    // Closed for maintenance (feature 107): what is stopped stays so, until `maintenance off`.
    let closed = facts?.closed !== undefined;
    for (const { server } of appServerDown ? reached : []) {
      if (closed || holds.get(server) === "silent") continue;
      closed = (await read(server)).closed !== undefined;
    }
    const idle = new Map<string, string[]>();
    for (const { server, restart } of reached) {
      if (!stoppedByUser && !closed) {
        idle.set(server, idleServices(facts, server, scalable(plan, server, restart)));
        continue;
      }
      // The user stopped or closed the app: only what runs all the same starts again.
      const there =
        server === APP_SERVER
          ? facts
          : holds.get(server) === "silent"
            ? undefined
            : await read(server);
      const runs = (there?.containers ?? [])
        .filter((container) => ["running", "restarting"].includes(container.state))
        .map((container) => container.service);
      idle.set(
        server,
        restart.filter((name) => !runs.includes(name)),
      );
    }
    const appStays = idle.get(APP_SERVER)?.includes("app") === true;
    // What an earlier run left may have gone meanwhile, when that run was still at work and ended.
    await keepPaused();
    for (const server of held) if (holds.get(server) === "ours") await hold(server, false);
    // From here a stopped run leaves its holds: the app is between two databases.
    fenced = true;
    if (probe.reachable) {
      deps.reporter.step(`Stopping ${db} on ${oldWords} for good`);
      await auditedStep(deps, primary, commands.fence, {
        action: `fence the old primary ${db}`,
        failed: `Could not stop ${db}`,
        again,
      });
    } else {
      await audit(`fence the old primary ${db}`, from, "unreachable: confirmed off by the user");
    }
    done.push(`${db} on ${oldWords} stopped for good`);
    for (const member of cutOff) {
      const words = serverWords(member.name);
      deps.reporter.step(
        `Taking the servers created on demand off the private network on ${words}`,
      );
      try {
        await dropNetworkPeers(
          (await shell(member.name)).remote,
          { interface: networkInterface(member), publicKeys: slotKeys },
          { rootImage: IMAGES.caddy.ref },
        );
        await audit("take the servers created on demand off the private network", member.name);
      } catch (error) {
        deps.reporter.warn(
          `${failureReason(error)}. Until the next \`opscrew provision${flags}\` with ${words} up, a server created on demand that still runs may reach what runs there: delete ${listText(created)} in your provider's console.`,
        );
      }
    }
    if (!promoted) {
      deps.reporter.step(`Promoting the standby of ${db} on ${newWords}`);
      await auditedStep(deps, standby, commands.promote, {
        action: `promote the standby ${db}`,
        failed: `Could not promote ${db}`,
        again,
      });
      done.push(`${db} on ${newWords} promoted`);
    }
    await auditedStep(deps, standby, commands.proveWrite, {
      action: `prove that ${db} takes a write`,
      failed: `${db} did not take a write`,
      again,
    });
    if (commands.pooler !== undefined) {
      await auditedStep(
        deps,
        standby,
        { command: commands.pooler },
        {
          action: `restart the pooler of ${db}`,
          failed: `Could not restart ${db}'s pooler`,
          again,
        },
      );
    }
    for (const { server, files, restart } of reached) {
      const at = await shell(server);
      deps.reporter.step(
        `Pointing ${plan.app.name} on ${serverWords(server)} at ${db} on ${newWords}`,
      );
      if (holds.get(server) !== "new") await hold(server, false);
      for (const { file, changes } of files) await rewrite(deps, at, plan, file, changes);
      await audit(
        `point the app at ${db} on ${to}`,
        server,
        files.map(({ file, changes }) => `${file}: ${[...changes.keys()].join(", ")}`).join("; "),
      );
      if (server === APP_SERVER) {
        // Both the set they follow now and the upload the next deploy replaces: whatever brings them
        // along from here on gives them these.
        for (const { file, uploaded, changes } of createdFiles) {
          for (const each of [file, uploaded]) {
            await rewrite(deps, at, plan, each, changes, { optional: true });
          }
        }
        if (createdFiles.length > 0) {
          await audit(
            `point the copies on created servers at ${db} on ${to}`,
            server,
            changedNames(createdFiles),
          );
        }
        await writeMask(at, plan, deps.redactor);
        await reloadAgent(deps, at, plan);
      }
      const stays = idle.get(server) ?? [];
      const runs = restart.filter((name) => !stays.includes(name));
      if (runs.length > 0) {
        await auditedStep(
          deps,
          at,
          { command: restartCommand(plan, runs) },
          { action: `restart ${runs.join(" ")}`, failed: "Could not restart the app", again },
        );
      }
      if (stays.length > 0) {
        await auditedStep(
          deps,
          at,
          { command: recreateCommand(plan, stays) },
          {
            action: `create ${stays.join(" ")} again, left stopped`,
            failed: "Could not create the app's stopped processes again",
            again,
          },
        );
      }
      done.push(`the app on ${serverWords(server)} pointed at ${db} on ${newWords}`);
    }
    // An app the user had stopped has none that runs: the load brings new ones once it is started.
    if (createdFollow && !stoppedByUser) {
      const app = await shell(APP_SERVER);
      const all = await bringCreatedCopies(
        deps,
        plan,
        (command, options) => app.remote.run(command, options),
        "promotion",
      );
      await audit(
        `bring the copies on created servers to ${db} on ${to}`,
        APP_SERVER,
        all ? undefined : "not all of them",
      );
    }
    if (!appServerDown && !appStays) {
      deps.reporter.step(
        web === undefined
          ? `Checking that the app passes its process check (up to ${durationText(appReadyTimeoutMs(plan))})`
          : "Checking that the app answers (up to 5 minutes)",
      );
      await waitAppReady((await shell(APP_SERVER)).remote, plan, {
        ...serverOps(plan, deps.redactor),
        edge: edgeProxy(plan),
        sleep,
        ...(services.now === undefined ? {} : { now: services.now }),
      });
      await audit("check the app's health", APP_SERVER, health);
    }
    answers = !appServerDown && !appStays;
    // The pause outlives the holds, until the deploys' branch has the plan this run writes.
    const pausedSince = await keepPaused();
    // Never older than the pause, or provision would not see that this fence is what it waits for.
    if (Date.parse(pausedSince) > Date.parse(at)) {
      after = promotedPlan(plan, service, record, pausedSince);
      if (appServerDown) after = withoutSlotKeys(after);
    }
    // Before the plan is written: run again after that, the command would refuse. The app's own
    // server last, so its controllers start nothing on a copy that is still held.
    for (const server of heldNow()) await release(server);
  } catch (error) {
    if (!fenced) await giveBack();
    throw stopped(error);
  }
  await writePlanIfChanged(deps, after);
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: `record the promotion of ${db}`,
    phase: "provision",
    target: `server ${to}`,
    detail: `${db} runs on ${to}; the old primary on ${from} is fenced since ${at}`,
  });
  // An earlier run may have held the app on the old primary's server before that went off. The
  // promotion is done, so this never fails it: the rebuild of that server ends the hold too.
  if (!held.includes(from) && (left !== undefined || pause !== undefined)) {
    try {
      await release(from);
    } catch (error) {
      deps.reporter.warn(
        `${failureReason(error)}. An earlier run may have held the app there: if ${oldWords} comes back, deploys, restores and \`opscrew start\` refuse there until \`${REBUILD_COMMAND}\` makes it the standby of ${db} again, which ends that hold.`,
      );
    }
  }
  if (appServerDown) {
    deps.reporter.warn(
      `${db} runs on ${newWords} now. The app has no server: its own server, where ${db}'s old primary ran, is off. Move the app to a new server with \`${retargetCommand(flags)}\` (${RETARGET_GUIDE}); it gets ${db}'s address on ${newWords} there.${isCloudProvider(plan.target.provider) ? " Delete the old server in its provider's console first: that command refuses while the provider still has it." : ""}`,
    );
    deps.reporter.info(
      `First commit the rewritten ${planFile(plan)} and merge it into the branch the deploys of ${key} read. They stay paused, so that deploys nothing, and the move ends the pause before its first deploy.`,
    );
    if (created.length > 0) {
      deps.reporter.warn(
        `Servers OpsCrew created on demand (${listText(created)}) may still run and cost money, and the server that deleted them is gone. Look for them in your provider's console and delete them: they hold no data.`,
      );
    }
  } else {
    deps.reporter.success(
      `${db} runs on ${newWords} now${answers ? ", and the app answers there" : ""}. Its old primary on ${oldWords} is stopped for good.`,
    );
    if (!answers) {
      deps.reporter.info(
        `${plan.app.name} stays stopped, as it was before: start it with \`npx opscrew start${flags}\`. It uses ${db} on ${newWords} then.`,
      );
    }
    deps.reporter.info(
      `Run \`npx opscrew provision\`: it publishes the rewritten files and resumes the deploys of ${key}, which stay paused until then. Then \`${REBUILD_COMMAND}\` makes ${oldWords} the standby of ${db} again.`,
    );
  }
  for (const line of moving) deps.reporter.warn(line);
  return after;
}

/** What {@link rewrite}'s read ends with for a file that isn't there. */
const NO_FILE = 4;

/**
 * Rewrites `file` in the app's folder on `shell`'s server with `changes`, owner-only, in one step.
 * An `optional` one that isn't there stays so: no deploy wrote it yet.
 */
async function rewrite(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  plan: DeployPlan,
  file: string,
  changes: Map<string, [string, string]>,
  options: { optional?: boolean } = {},
): Promise<void> {
  const path = `${appDir(plan)}/${file}`;
  const read = await shell.remote.run(
    options.optional === true
      ? `if [ -f ${path} ]; then cat ${path}; else exit ${NO_FILE}; fi`
      : `cat ${path}`,
    { timeoutMs: 60_000 },
  );
  if (options.optional === true && read.exitCode === NO_FILE) return;
  if (read.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read ${path} on ${serverWords(shell.name)}${failureDetail(read, deps.redactor)}`,
      { hint: `Check that the app is deployed on ${serverWords(shell.name)}.` },
    );
  }
  const written = await shell.remote.run(
    `umask 077 && cat > ${path}.opscrew && mv ${path}.opscrew ${path}`,
    { input: withEnvChanges(read.stdout, changes), timeoutMs: 60_000 },
  );
  if (written.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not write ${path} on ${serverWords(shell.name)}${failureDetail(written, deps.redactor)}`,
      { hint: `Check the free disk space on ${serverWords(shell.name)} (\`df -h /srv\`).` },
    );
  }
}
