/**
 * The app's R2 buckets in a move to another Cloudflare account (plan 4.4.5, 7.1 to 7.3, 7.7, 8.):
 * the app's own (`storage`) and the snapshots' copies (`backups`), each with a same-named bucket in
 * B that its root's shadow plan made. Prepare copies each once; the finish copies the app bucket's
 * last changes in a short maintenance window around step 1, which points the app at B, then the
 * snapshots' copies once more; A's buckets are emptied only once B is shown to hold each of their
 * files (B's at an abort, without that check). rclone runs on the app's server over SSH, or through
 * the user's Portainer's Docker proxy, with the buckets' keys only on its standard input or in its
 * container's configuration file (`shared/rclone.ts`). Each step is a `remote-exec` approval.
 */
import { type DockerClient, dockerClient } from "@opscrew/connector-docker";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import type { ApprovalRecord } from "@opscrew/contracts";
import {
  canonicalJson,
  HOLD_FILE,
  listText,
  OpsCrewError,
  plural,
  replaceNames,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import {
  appDir,
  portainerStackName,
  portainerTarget,
  processServices,
  providerBucket,
  STOPPED_MARKER,
} from "@opscrew/iac-templates";
import { APP_SERVER, backupsBucketOf, type DeployPlan } from "@opscrew/plan-schema";
import { changeCheckPause } from "../check/pause";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { workflowBranch } from "../environments/branches";
import { requireCopiesStopped, scaledCopies, stoppedCopiesNote } from "../move/copies";
import { resumeDeploys } from "../move/deploys";
import { moveShell } from "../move/shells";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { forgetStorageKey, requireOffsiteKey, requireStorageKey } from "../provision/storage";
import { bucketMinutes, syncMinutes } from "../retarget/bucket";
import { serverOps, startService, stopService } from "../retarget/server-ops";
import { appliesNow } from "../retarget/steps";
import {
  approveCommand,
  MAINTENANCE_WINDOW_TITLE,
  sizeText,
  windowMinutes,
} from "../retarget/texts";
import { portainerClientFor, type StorageLogin } from "../shared";
import {
  clearDeployPause,
  pauseForWindow,
  readableDeployPause,
  requireNoOtherPause,
  waitForDeploys,
} from "../shared/deploy-pause";
import { codeOf, hintOf } from "../shared/errors";
import {
  type BucketSize,
  dockerRclone,
  localRclone,
  type RcloneRunner,
  r2Remote,
  rcloneSize,
  sshRclone,
} from "../shared/rclone";
import { dockerRclone as localDockerRclone, rcloneHere } from "../snapshot/restore-offsite";
import { serverWords } from "./connector";
import { moveFolder, recordedHash, recordHash } from "./paths";
import {
  clearPending,
  clearWindow,
  type MovePlanKey,
  type MoveRoot,
  markWindow,
  readAppProgress,
  recordWindowStop,
  writePending,
} from "./progress";
import { requireNoPromotion } from "./promotion";
import {
  accountName,
  appCommand,
  appWords,
  bug,
  environmentDeps,
  lostWay,
  MOVE_PHASE,
  moveAudit,
  refusal,
} from "./texts";
import type { MoveBucketSize, MoveEnvironment, MoveSession, MoveSide, StepStop } from "./types";
import { windowHold } from "./window-hold";

const MINUTE = 60_000;
/** How long one copy of a bucket may run on the app's server: a first copy may take hours. */
const COPY_TIMEOUT_MS = 6 * 60 * MINUTE;

/** One of an environment's R2 buckets, of the same name in both accounts. */
export interface MoveBucket {
  /** The app's files (`storage`) or the snapshots' copies (`backups`). */
  root: Extract<MoveRoot, "storage" | "backups">;
  bucket: string;
}

/** The environment's buckets on R2: the app's, then the snapshots' copies. */
export function moveBuckets(plan: DeployPlan): MoveBucket[] {
  const buckets: MoveBucket[] = [];
  const own = providerBucket(plan);
  if (own?.provider === "r2") buckets.push({ root: "storage", bucket: own.bucket });
  const backups = backupsBucketOf(plan);
  if (backups?.provider === "r2") buckets.push({ root: "backups", bucket: backups.bucket });
  return buckets;
}

/** Forgets `side`'s kept key of each of the environment's R2 buckets; the other side's stay. */
export async function forgetBucketKeys(
  session: MoveSession,
  environment: MoveEnvironment,
  side: MoveSide,
): Promise<void> {
  const keys = { account: session.accounts[side].accountId, moveTo: session.accounts.b.accountId };
  for (const { bucket } of moveBuckets(environment.plan)) {
    await forgetStorageKey(environmentDeps(session, environment), { provider: "r2", bucket }, keys);
  }
}

/** `shop-uploads (the app's files)`. */
function bucketWords(bucket: MoveBucket): string {
  return `${bucket.bucket} (${bucket.root === "storage" ? "the app's files" : "the snapshots' copies"})`;
}

/** The account in words: its name as the session read it, else its id. */
function sideWords(session: MoveSession, side: MoveSide): string {
  const account = session.accounts[side];
  return `${side === "a" ? "the current" : "the new"} Cloudflare account ${accountName(account)}`;
}

/**
 * `bucket`'s key in the account of `side` (`requireStorageKey` or `requireOffsiteKey` with that
 * account): A's from the plain variables or its kept copy, B's from the `OPSCREW_NEW_*` ones or its
 * kept copy, else asked once in a terminal; registered with the redactor.
 */
export function bucketKey(
  session: MoveSession,
  environment: MoveEnvironment,
  bucket: MoveBucket,
  side: MoveSide,
): Promise<StorageLogin> {
  const deps = environmentDeps(session, environment);
  const options = { command: session.command, account: session.accounts[side].accountId };
  return bucket.root === "storage"
    ? requireStorageKey(deps, environment.plan, session.services, options)
    : requireOffsiteKey(deps, environment.plan, session.services, options);
}

/** rclone's remote of `side` (`a` or `b`, its account's R2 endpoint) with `key`. */
function remoteOf(session: MoveSession, side: MoveSide, key: StorageLogin): string[] {
  return r2Remote(side, session.accounts[side].accountId, key);
}

/** Where rclone runs for the app, and how its app stops and starts there. */
interface AppHost {
  /** The place in words: `the app's server`, `your server`, `your Portainer`. */
  words: string;
  /** Where rclone runs, in words: `in a one-off container on the app's server`. */
  where: string;
  /** How the keys reach rclone there, in words. */
  keys: string;
  rclone: RcloneRunner;
  /** Stops the app, its workers and its cron (not its services, not the edge). */
  stopApp(): Promise<void>;
  /** Starts what {@link AppHost.stopApp} stopped. */
  startApp(): Promise<void>;
  /** How to start the app by hand there. */
  byHand: string;
}

/** The Docker API of the user's Portainer environment (`services.docker` in tests). */
async function portainerDocker(
  session: MoveSession,
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<DockerClient> {
  const injected = session.services.docker?.(APP_SERVER);
  if (injected !== undefined) return dockerClient(injected);
  const connection = await requirePortainerConnection(deps, plan);
  const client = portainerClientFor(deps, {
    connection,
    token: requirePortainerToken(deps),
    client: session.services.portainer?.client,
  });
  // An app on a Docker Swarm is refused before this.
  return dockerClient(
    client.dockerProxyTransport(portainerTarget(plan.target).environmentId, undefined),
  );
}

/**
 * Where the environment's app runs: in the user's Portainer (through its Docker proxy: rclone in a
 * one-off container labelled with the app's stack, the stack's containers stopped and started),
 * else on its server as `deploy` over SSH (rclone in a one-off container, `docker compose stop`
 * and `up -d` in the app's folder), whose address what it says names in words. Once that server is
 * given up (`lost.ts`), rclone runs on this computer, and nothing is stopped or started.
 */
async function appHost(session: MoveSession, environment: MoveEnvironment): Promise<AppHost> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  const names = ["app", ...processServices(plan)];
  if (environment.lost === true) return thisComputer(deps);
  if (plan.target.provider === "portainer") {
    const docker = await portainerDocker(session, deps, plan);
    const stack = portainerStackName(plan);
    const containers = async () =>
      (await docker.listContainers([`${COMPOSE_PROJECT_LABEL}=${stack}`])).filter((container) =>
        names.includes(container.labels[COMPOSE_SERVICE_LABEL] ?? ""),
      );
    const words = "your Portainer";
    return {
      words,
      where: `in a one-off container on ${words}`,
      keys: "written into it through Docker's archive API only",
      rclone: dockerRclone(deps.redactor, docker, words, stack),
      stopApp: async () => {
        const found = await containers();
        if (!found.some((container) => container.labels[COMPOSE_SERVICE_LABEL] === "app")) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `Your Portainer runs no app container of the stack ${stack}, so OpsCrew can't stop ${appWords(environment)} for the window.`,
            {
              hint: `Check the stack ${stack} in your Portainer and deploy the app there again, then run \`${session.command}\` again.`,
            },
          );
        }
        for (const container of found) await docker.stopContainer(container.id);
      },
      startApp: async () => {
        for (const container of await containers()) await docker.startContainer(container.id);
      },
      byHand: `Start the containers of ${listText(names)} in the stack ${stack} in your Portainer`,
    };
  }
  const { remote } = await moveShell(deps, plan, session.services, APP_SERVER);
  const words = serverWords(plan);
  const ops = { ...serverOps(plan, deps.redactor), command: session.command };
  // What ssh or Compose said, and the hints, may name the server's address: words instead.
  const inWords = async (act: () => Promise<void>) => {
    try {
      await act();
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      const hint =
        error.hint === undefined ? {} : { hint: replaceNames(error.hint, [remote.host], words) };
      throw new OpsCrewError(error.code, replaceNames(error.message, [remote.host], words), hint);
    }
  };
  return {
    words,
    where: `in a one-off container on ${words}`,
    keys: "on its standard input only",
    rclone: sshRclone(deps.redactor, remote, words, lostWay(session.command)),
    stopApp: () => inWords(() => stopService(remote, "app", ops)),
    startApp: () => inWords(() => startService(remote, "app", ops)),
    byHand: `As deploy on ${words}, run \`docker compose up -d\` in ${appDir(plan)}`,
  };
}

/** This computer in place of a lost server: rclone as `opscrew restore --from offsite` runs it. */
function thisComputer(deps: PhaseDeps): AppHost {
  const nothing = async () => {
    throw bug("OpsCrew was about to stop or start the app on a server that is given up.");
  };
  return {
    words: "this computer",
    where: "on this computer",
    keys: "only in its environment",
    rclone: localRclone(deps.redactor, deps.runner, deps.env, (settings) =>
      rcloneHere({ deps }, localDockerRclone(settings), {
        why: "The app's server is given up, so OpsCrew copies its buckets with rclone on this computer",
      }),
    ),
    stopApp: nothing,
    startApp: nothing,
    byHand: "",
  };
}

/** The size of `bucket` in the account of `side`, by `rclone size` with that account's `key`. */
function sizeOf(
  session: MoveSession,
  host: AppHost,
  bucket: MoveBucket,
  side: MoveSide,
  key: StorageLogin,
): Promise<BucketSize> {
  return rcloneSize(host.rclone, {
    path: `${side}:${bucket.bucket}`,
    bucket: bucket.bucket,
    command: session.command,
    config: remoteOf(session, side, key),
    timeoutMs: 30 * MINUTE,
    what: `Measuring the bucket ${bucket.bucket} in ${sideWords(session, side)}`,
    hint: `Check that the key of the bucket ${bucket.bucket} in ${sideWords(session, side)} can list it, then run \`${session.command}\` again. Nothing was changed.`,
  });
}

/** A bucket with its key in A. */
interface KeyedBucket {
  bucket: MoveBucket;
  a: StorageLogin;
}

/** The size and objects of each of `keyed` in A, read through `host` with A's keys. */
async function measured(
  session: MoveSession,
  environment: MoveEnvironment,
  host: AppHost,
  keyed: readonly KeyedBucket[],
): Promise<MoveBucketSize[]> {
  const sizes: MoveBucketSize[] = [];
  for (const { bucket, a } of keyed) {
    session.deps.reporter.step(
      `Measuring the bucket ${bucketWords(bucket)} of ${appWords(environment)}`,
    );
    const size = await sizeOf(session, host, bucket, "a", a);
    sizes.push({
      environment: environment.environment,
      root: bucket.root,
      bucket: bucket.bucket,
      ...size,
    });
  }
  return sizes;
}

/**
 * The size and objects of each of the environment's R2 buckets in A, by `rclone size` on the
 * app's server or in the user's Portainer with A's keys only: for the summary before the first
 * change. None without a bucket on R2.
 */
export async function measureBuckets(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<MoveBucketSize[]> {
  const keyed: KeyedBucket[] = [];
  for (const bucket of moveBuckets(environment.plan)) {
    keyed.push({ bucket, a: await bucketKey(session, environment, bucket, "a") });
  }
  if (keyed.length === 0) return [];
  return measured(session, environment, await appHost(session, environment), keyed);
}

/** The stop of a non-interactive run: the step above waits for `--approve <hash>`. */
function pendingStop(
  session: MoveSession,
  hash: string,
  flags: readonly string[],
  what: string,
): StepStop {
  return {
    pendingPlanHash: hash,
    next: [
      `Review the step above, then run \`${approveCommand(session.command, hash, flags)}\` to ${what} and continue.`,
    ],
  };
}

/** An audit entry of the move: the app is its target; never a key or an address. */
function audit(
  session: MoveSession,
  environment: MoveEnvironment,
  entry: { action: string; decision: "approved" | "refused"; detail: string },
): Promise<void> {
  return moveAudit(session.deps, {
    kind: "remote-exec",
    target: environment.plan.app.name,
    ...entry,
  });
}

/** What one copy step copies, and how it is approved. */
interface CopyStep {
  buckets: MoveBucket[];
  key: MovePlanKey;
  /** The approval's title. */
  title: string;
  /** Rough minutes of a bucket's copy, from its size in A. */
  minutes: (size: BucketSize) => number;
  /**
   * The file that records, by the step's hash, that its copies ended: a run after them (before the
   * environment's record says so) asks and copies nothing again.
   */
  ended?: string;
  /**
   * Leaves a file alone that is newer in B: for a copy where nothing shows whether the app wrote to
   * B's bucket already.
   */
  keepNewer?: true;
}

/**
 * Copies each of `step.buckets` from A to B's bucket of the same name (`rclone copy --checksum
 * --metadata`: only what is missing, checksums and metadata compared and kept), in one-off
 * containers where the app runs, after one `remote-exec` approval bound to the step's hash that
 * lists each bucket with its size, objects and minutes. Both accounts' keys are read first, then
 * A's buckets measured; a non-interactive run without `--approve <hash>` shows the step, records it
 * as waiting and stops. Resumable: a run after an interruption copies what is still missing; with
 * `step.ended`, a run after the copies ended skips them.
 */
async function copyBuckets(
  session: MoveSession,
  environment: MoveEnvironment,
  step: CopyStep,
): Promise<StepStop | undefined> {
  if (step.buckets.length === 0) return undefined;
  const deps = environmentDeps(session, environment);
  const { a, b } = session.accounts;
  const hash = sha256Hex(
    canonicalJson({
      action: step.key.action,
      environment: environment.environment,
      app: environment.plan.app.name,
      from: a.accountId,
      to: b.accountId,
      buckets: step.buckets.map((bucket) => bucket.bucket),
    }),
  );
  if (step.ended !== undefined && (await recordedHash(step.ended)) === hash) {
    await clearPending(deps, step.key);
    return undefined;
  }
  // Both accounts' keys before anything runs: a script without one stops here.
  const keyed: (KeyedBucket & { b: StorageLogin })[] = [];
  for (const bucket of step.buckets) {
    keyed.push({
      bucket,
      b: await bucketKey(session, environment, bucket, "b"),
      a: await bucketKey(session, environment, bucket, "a"),
    });
  }
  const host = await appHost(session, environment);
  const sizes = await measured(session, environment, host, keyed);
  const details = [
    `From ${sideWords(session, "a")} into the bucket of the same name in ${sideWords(session, "b")}, with rclone copy ${host.where}, both keys ${host.keys}: it copies only what is missing there, comparing checksums and keeping the files' metadata.`,
    ...sizes.map(
      (size) =>
        `  ${bucketWords(size)}: ${sizeText(size.bytes)} in ${plural(size.count, "object")}, about ${step.minutes(size)} minutes`,
    ),
    environment.lost === true
      ? `Nothing in the current account changes.${step.keepNewer === true ? " A file that is newer in the new account stays, and one the app deleted since the first copy may be there again." : ""}`
      : "Nothing in the current account changes, and the app keeps using its bucket there until the finish.",
  ].join("\n");
  if (!appliesNow(session, hash)) {
    deps.reporter.info(`${step.title}\n${details}`);
    await writePending(deps, step.key, hash);
    return pendingStop(session, hash, [], "copy them");
  }
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: step.title,
    details,
    planHash: hash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The copy of ${appWords(environment)}'s R2 buckets to the new Cloudflare account was not approved. Nothing was changed.`,
      { hint: `Run \`${session.command}\` again when you are ready.` },
    );
  }
  for (const key of keyed) {
    const { bucket } = key;
    deps.reporter.step(
      `Copying the bucket ${bucketWords(bucket)} to ${sideWords(session, "b")}, from ${host.words}`,
    );
    await host.rclone({
      args: [
        "copy",
        `a:${bucket.bucket}`,
        `b:${bucket.bucket}`,
        "--checksum",
        "--metadata",
        ...(step.keepNewer === true ? ["--update"] : []),
      ],
      config: [...remoteOf(session, "a", key.a), ...remoteOf(session, "b", key.b)],
      // A copy that runs out of time is no harm: the next run copies only what is still missing.
      timeoutMs: COPY_TIMEOUT_MS,
      what: `Copying the bucket ${bucket.bucket} to the new Cloudflare account`,
      hint: `Check both accounts' keys of the bucket ${bucket.bucket}, then run \`${session.command}\` again: it copies what is missing.`,
    });
    await audit(session, environment, {
      action: "copy bucket",
      decision: "approved",
      detail: `${environment.environment}: copied the bucket ${bucket.bucket} from ${sideWords(session, "a")} to ${sideWords(session, "b")} with rclone`,
    });
  }
  if (step.ended !== undefined) {
    await recordHash(step.ended, hash);
  }
  await clearPending(deps, step.key);
  deps.reporter.success(
    `Copied ${listText(step.buckets.map(bucketWords))} to the new Cloudflare account.`,
  );
  return undefined;
}

/**
 * Prepare's first copies of the environment's R2 buckets into B's same-named buckets (plan 4.4.5),
 * once B's bucket keys are known: one `remote-exec` approval listing each bucket, its size, objects
 * and minutes, then `rclone copy --checksum --metadata` of each. A's buckets don't change. A script
 * stops with the step's hash (`--approve <hash>`). Once they ended (recorded in the move's folder),
 * a run asks and copies nothing again. Nothing to do without a bucket on R2.
 */
export function firstCopies(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<StepStop | undefined> {
  return copyBuckets(session, environment, {
    buckets: moveBuckets(environment.plan),
    key: { action: "copy", environment: environment.environment },
    title: `Copy the R2 buckets of ${appWords(environment)} to the new Cloudflare account`,
    minutes: bucketMinutes,
    ended: moveFolder(environment.paths, "first-copies.json"),
  });
}

/**
 * The finish's last copy of the snapshots' copies (plan 7.3), after step 1's deploy pointed the
 * server's copies at B's bucket: what A's bucket gained since the first copy goes to B's, through
 * the same approval as the first copies. Nothing to do without that bucket on R2.
 */
export function lastBackupsCopy(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<StepStop | undefined> {
  return copyBuckets(session, environment, {
    buckets: moveBuckets(environment.plan).filter((bucket) => bucket.root === "backups"),
    key: { action: "copy", environment: environment.environment, root: "backups" },
    title: `Copy the snapshots' copies of ${appWords(environment)} made since the first copy to the new Cloudflare account`,
    minutes: (size) => Math.max(1, syncMinutes(size.count)),
  });
}

/**
 * The app bucket's last copy when its server is lost (`lost.ts`), in place of the maintenance
 * window: nothing writes to A's bucket any more, so what changed there since the first copy goes to
 * B's from this computer, through the same approval as the first copies. Nothing to do without that
 * bucket on R2, or once it ended.
 */
export function lastAppCopy(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<StepStop | undefined> {
  return copyBuckets(session, environment, {
    buckets: moveBuckets(environment.plan).filter((bucket) => bucket.root === "storage"),
    key: { action: "copy", environment: environment.environment, root: "storage" },
    title: `Copy what changed in ${appWords(environment)}'s bucket since the first copy to the new Cloudflare account`,
    minutes: (size) => Math.max(1, syncMinutes(size.count)),
    ended: moveFolder(environment.paths, "last-app-copy.json"),
    keepNewer: true,
  });
}

/** The finish's step 1 (T2823): the app pointed at B, in its two parts. */
export interface PointAtB {
  /** B's secrets and values (the app's settings, `OPSCREW_OFFSITE_ENV`, …), written while the deploys are paused. */
  secrets(): Promise<void>;
  /** Once the deploys run again: the deploy (or Portainer's stack plan) that starts the app on them, awaited. */
  deploy(): Promise<void>;
}

/** What the finish's window is given. */
export interface WindowOptions {
  pointAtB: PointAtB;
  /**
   * Puts the app's secrets and values back to A's (step 1 undone, with what makes the app use them
   * again): after a failure before step 1's deploy succeeded, and when a run finds the app stopped
   * by an earlier window before it began pointing at B. Nothing to do when they are A's.
   */
  backToA: () => Promise<void>;
  /** `--allow-downtime`: a script approves the window. */
  allowDowntime?: boolean;
}

/**
 * Resumes the environment's scheduled check (under the window's `approval` when given, else asking
 * only when it is paused); a failure or a refusal is only a warning.
 */
export async function resumeCheck(
  session: MoveSession,
  environment: MoveEnvironment,
  approval?: ApprovalRecord,
): Promise<void> {
  const deps = environmentDeps(session, environment);
  const again = `\`${session.command}\` resumes it.`;
  try {
    const outcome = await changeCheckPause(
      deps,
      session.github,
      environment.plan,
      undefined,
      MOVE_PHASE,
      approval,
    );
    if (outcome === "refused") deps.reporter.warn(`The scheduled check stays paused; ${again}`);
  } catch (error) {
    deps.reporter.warn(
      `OpsCrew could not resume the scheduled check (${failureReason(error)}); ${again}`,
    );
  }
}

/** {@link windowHold} with the command that runs the finish again. */
async function holdOf(session: MoveSession, environment: MoveEnvironment) {
  return windowHold(session, environment, await appCommand(session, session.command));
}

/**
 * Starts the environment's app on A's settings: `backToA` while the deploys are still paused (so
 * none runs on B's values), then the window's deploy pause lifted, then the app, its workers and
 * cron started, and the window's hold ended ({@link windowHold}); the window's record forgotten. A failure keeps the record, so the next run goes on
 * from it, and stops plainly: when `backToA` fails the deploys stay paused; the app is offline
 * until it runs again.
 */
async function restartOnA(
  session: MoveSession,
  environment: MoveEnvironment,
  host: AppHost,
  backToA: () => Promise<void>,
): Promise<void> {
  const deps = environmentDeps(session, environment);
  const app = appWords(environment);
  deps.reporter.step(
    `Putting the current Cloudflare account's settings back and starting ${app} again on ${host.words}`,
  );
  try {
    await backToA();
  } catch (error) {
    const reason = deps.redactor.redact(failureReason(error));
    await audit(session, environment, {
      action: "window rollback",
      decision: "refused",
      detail: `${environment.environment}: putting the current account's settings back failed: ${reason}`,
    });
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not put the current Cloudflare account's settings of ${app} back: ${reason}. Its deploys stay paused, so none runs on the new account's settings, and the app stays stopped until they are back.`,
      {
        hint: `${hintOf(error)}Then run \`${session.command}\` again: it puts them back and starts the app first.`,
      },
    );
  }
  try {
    await clearDeployPause(deps, session.github, environment.plan, "move");
    await host.startApp();
    // Last: from here the controllers may start and stop copies again.
    await (await holdOf(session, environment))?.back();
  } catch (error) {
    const reason = deps.redactor.redact(failureReason(error));
    await audit(session, environment, {
      action: "window rollback",
      decision: "refused",
      detail: `${environment.environment}: starting the app on the current account's settings failed: ${reason}`,
    });
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not start ${appWords(environment)} again on the current Cloudflare account's settings: ${reason}. Your app is offline until it runs again.`,
      {
        hint: `${hintOf(error)}${host.byHand}, then run \`${session.command}\` again; it starts the app first.`,
      },
    );
  }
  await clearWindow(deps);
  await audit(session, environment, {
    action: "window rollback",
    decision: "approved",
    detail: `${environment.environment}: the app runs again on the current account's settings`,
  });
  deps.reporter.success(
    `${upperFirst(appWords(environment))} runs again on the current Cloudflare account's bucket.`,
  );
}

/**
 * When an earlier run began the window of the environment's app and died before the app's
 * settings pointed at B (the app's file holds the window's `stoppedAt` for it, without
 * `pointingAt`), the app is held again (it may have died before its hold, and something else may
 * hold the app since, which refuses the run), the secrets and values go back to A's (`backToA`), the deploy pause it left is
 * lifted, the app starts again and the scheduled check resumes, before anything else
 * ({@link restartOnA}). Nothing to do otherwise: a window past that only goes forward
 * ({@link bucketWindow}), and an ended one is done. The finish calls it first; `bucketWindow` does
 * too.
 */
export async function recoverWindow(
  session: MoveSession,
  environment: MoveEnvironment,
  backToA: () => Promise<void>,
): Promise<void> {
  const deps = environmentDeps(session, environment);
  const { window } = await readAppProgress(deps.paths);
  // `endedAt` comes after `pointingAt`.
  if (window?.environment !== environment.environment || window.pointingAt !== undefined) return;
  deps.reporter.warn(
    `An earlier run began the maintenance window of ${appWords(environment)} at ${window.stoppedAt} and did not end it. OpsCrew starts the app on the current Cloudflare account's settings first; the window is repeated.`,
  );
  await (await holdOf(session, environment))?.keep();
  await restartOnA(session, environment, await appHost(session, environment), backToA);
  await resumeCheck(session, environment);
}

/**
 * The window's end, once the app runs on B's settings with the deploys resumed: `endedAt`, the
 * scheduled check resumed (under the window's `approval` when this run has it), audited.
 */
async function endWindow(
  session: MoveSession,
  environment: MoveEnvironment,
  approval?: ApprovalRecord,
): Promise<void> {
  const deps = environmentDeps(session, environment);
  await markWindow(deps, "endedAt");
  await resumeCheck(session, environment, approval);
  await audit(session, environment, {
    action: "window",
    decision: "approved",
    detail: `${environment.environment}: maintenance window ended; the app uses the new account's bucket`,
  });
  deps.reporter.success(
    `${upperFirst(appWords(environment))} runs again, on the new Cloudflare account's bucket.`,
  );
}

/**
 * The stop of a failure once the app's settings point at B (`pointingAt`): OpsCrew never goes back
 * to A then, since the app may already write to B's bucket. Audited; the window's record stays, so
 * running the finish again completes the switch.
 */
async function forwardStop(
  session: MoveSession,
  environment: MoveEnvironment,
  cause: unknown,
  again: boolean,
): Promise<OpsCrewError> {
  const deps = environmentDeps(session, environment);
  const failed = again ? "failed again" : "failed";
  const reason = deps.redactor.redact(failureReason(cause));
  await audit(session, environment, {
    action: "window",
    decision: "refused",
    detail: `${environment.environment}: pointing the app at the new account ${failed}: ${reason}`,
  });
  return new OpsCrewError(
    codeOf(cause),
    `Pointing ${appWords(environment)} at the new Cloudflare account ${failed}: ${reason}. Its bucket's last changes are in the new account and its settings point there, so OpsCrew does not go back: the app runs on the new account's settings, or is down until its deploy succeeds. Don't start it with \`opscrew start\` until then: it would run on the old settings.`,
    { hint: `${hintOf(cause)}Then run \`${session.command}\` again: it completes the switch.` },
  );
}

/**
 * A window that an earlier run left once the app's settings pointed at B (`pointingAt`): the
 * bucket's last changes are in B and the app may have written there since, so it only goes
 * forward, never syncing again: B's secrets and values again, the deploy pause lifted, the deploy;
 * then the window's end and the scheduled check resumed. A failure keeps the record
 * ({@link forwardStop}), for the next run to go on.
 */
async function goForward(
  session: MoveSession,
  environment: MoveEnvironment,
  pointAtB: PointAtB,
): Promise<undefined> {
  const deps = environmentDeps(session, environment);
  const app = appWords(environment);
  deps.reporter.warn(
    `An earlier run stopped once ${app}'s settings pointed at the new Cloudflare account, where its bucket's last changes were copied. OpsCrew goes on pointing it there; it never goes back, since the app may have written to that bucket already.`,
  );
  try {
    await pointAtB.secrets();
    await (await holdOf(session, environment))?.forward();
    await clearDeployPause(deps, session.github, environment.plan, "move");
    await pointAtB.deploy();
  } catch (error) {
    throw await forwardStop(session, environment, error, true);
  }
  await endWindow(session, environment);
  return undefined;
}

/**
 * Refuses the window while its deploy, which starts the app again, would be skipped: a database's
 * promotion is being published ({@link requireNoPromotion}), or a rollback, a rotation or
 * PostgreSQL maintenance pauses the deploys. In the user's Portainer no workflow deploys, so a
 * rollback's pause stays there, through the window and after it. A pause of the move's own is what
 * an earlier window left.
 */
async function requireWindowDeploys(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<void> {
  await requireNoPromotion(session, environment);
  const { github } = session;
  const { plan } = environment;
  if ((await readableDeployPause(github, plan))?.reason === "move") return;
  await requireNoOtherPause(environmentDeps(session, environment), github, plan, {
    branch: workflowBranch(plan, github.defaultBranch),
    what: "the maintenance window",
    workflow: plan.target.provider !== "portainer",
    next: `Then run \`${await appCommand(session, session.command)}\` again.`,
  });
}

/**
 * The finish's maintenance window around step 1 (plan 7.2), with an app bucket on R2, recorded in
 * the app's file as it goes (`stoppedAt`, `pointingAt`, `endedAt`):
 * - refused while another environment's window has not ended;
 * - ended already: the window is skipped, and only step 1 runs again;
 * - left once the app's settings pointed at B: it goes forward ({@link goForward});
 * - left with the app stopped before that: the app starts on A first ({@link recoverWindow});
 * - refused while something else pauses the deploys ({@link requireWindowDeploys}).
 *
 * Then the `remote-exec` approval with the window's length (scripts: `allowDowntime`; its title is a
 * maintenance window's), the deploys paused and a running one awaited, refused while a copy that
 * doesn't scale by itself runs on another server ({@link requireCopiesStopped}), `stoppedAt` (so
 * a run that dies from here on is always recovered), the app held and
 * the autoscaler's copies stopped ({@link windowHold}), the scheduled check paused
 * under that approval, the app, its workers and cron stopped, `rclone sync --checksum
 * --metadata` from A's bucket to B's (B's was made by the move and never used yet, so `sync` deletes
 * there only what A no longer has), the other servers looked at once more, B's secrets and values,
 * `pointingAt`, the deploys resumed, the deploy that starts the app, `endedAt`, the check resumed. On a failure once the app stopped and
 * before `pointingAt`, `backToA` while the deploys are still paused, then the app started on A
 * ({@link restartOnA}); after it, never back ({@link forwardStop}), and `endedAt` waits until the
 * deploys run again. Without an app bucket on R2, step 1 runs as it is. Refused once the finish
 * adopted the environment in B.
 * @returns a script's stop when it lacks `allowDowntime`.
 */
export async function bucketWindow(
  session: MoveSession,
  environment: MoveEnvironment,
  options: WindowOptions,
): Promise<StepStop | undefined> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  const { pointAtB } = options;
  const app = appWords(environment);
  if (plan.cloudflareMove?.step === "adopted") {
    throw refusal(
      `${upperFirst(app)} runs on the new Cloudflare account since the finish adopted it there, so it has no maintenance window left.`,
      "This is a bug in OpsCrew; please report it.",
    );
  }
  const { window } = await readAppProgress(deps.paths);
  if (
    window !== undefined &&
    window.environment !== environment.environment &&
    window.endedAt === undefined
  ) {
    throw refusal(
      `The maintenance window of ${window.environment} began at ${window.stoppedAt} and has not ended, so OpsCrew does not start ${app}'s.`,
      `Finish ${window.environment} first: run \`${session.command}\` again.`,
    );
  }
  const own = window?.environment === environment.environment ? window : undefined;
  if (own?.endedAt !== undefined) {
    deps.reporter.info(
      `The maintenance window of ${app} ended at ${own.endedAt}: the app uses the new Cloudflare account's bucket.`,
    );
    await resumeCheck(session, environment);
    await pointAtB.secrets();
    await pointAtB.deploy();
    return undefined;
  }
  if (own?.pointingAt !== undefined) return goForward(session, environment, pointAtB);
  await recoverWindow(session, environment, options.backToA);
  const bucket = moveBuckets(plan).find((one) => one.root === "storage");
  if (bucket === undefined) {
    await pointAtB.secrets();
    await pointAtB.deploy();
    return undefined;
  }
  await requireWindowDeploys(session, environment);
  const keys = {
    a: await bucketKey(session, environment, bucket, "a"),
    b: await bucketKey(session, environment, bucket, "b"),
  };
  const host = await appHost(session, environment);
  // The last copy compares each of the bucket's objects: its count, read before the window.
  const { count } = await sizeOf(session, host, bucket, "a", keys.a);
  const sync = syncMinutes(count);
  const minutes = windowMinutes(0, plan.target.provider === "portainer") + sync;
  const downtime = `about ${minutes} minutes`;
  const stoppedCopies = stoppedCopiesNote(plan);
  if (!deps.interactive && options.allowDowntime !== true) {
    return {
      next: [
        `The finish stops ${app} on ${host.words} for ${downtime} while the last changes of its bucket ${bucket.bucket} are copied to the new Cloudflare account.`,
        `Run \`${session.command} --allow-downtime\` when that is acceptable.`,
        ...(stoppedCopies === undefined ? [] : [stoppedCopies]),
      ],
    };
  }
  const words = { again: await appCommand(session, session.command), noWayBack: true };
  const hold = await holdOf(session, environment);
  const scaled = scaledCopies(plan);
  const check = plan.observability?.check?.enabled === true;
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${MAINTENANCE_WINDOW_TITLE} stop ${app} on ${host.words} while its bucket's last changes are copied to the new Cloudflare account (${downtime} of downtime)`,
    details: [
      `About ${minutes} minutes: the app is stopped while what changed in its bucket ${bucket.bucket} (${plural(count, "object")}) since the first copy is copied to the new account.`,
      "  pause the app's deploys and wait for a running one to end",
      ...(check
        ? ["  pause the scheduled check, so it opens no issue while the app is offline"]
        : []),
      ...(hold === undefined
        ? []
        : [
            `  on ${host.words}: hold the app (${HOLD_FILE} and ${STOPPED_MARKER} in its folder), so no controller, restore or \`opscrew start\` runs it meanwhile`,
          ]),
      ...scaled.map(
        ({ server, services }) =>
          `  on server ${server}: stop ${listText(services)}, where the autoscaler runs ${services.length === 1 ? "it" : "them"} (a worker finishes its job first)`,
      ),
      `  on ${host.words}: stop the app, its workers and its cron`,
      `  copy what changed in ${bucket.bucket} into the new account's bucket of the same name (rclone sync in a one-off container, both keys ${host.keys})`,
      "  write the app's settings for the new account, then resume the deploys",
      "  deploy the app on them, which starts it",
      ...(check ? ["  resume the scheduled check"] : []),
      "If any of these fails before the deploy, OpsCrew puts the current account's settings back and starts the app again; its bucket there keeps every file. If the deploy fails, OpsCrew does not go back: running the finish again completes it.",
    ].join("\n"),
  });
  if (!approval.approved) {
    if (stoppedCopies !== undefined) deps.reporter.warn(stoppedCopies);
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The maintenance window was not approved. Nothing was changed; ${app} keeps using its bucket in the current Cloudflare account.`,
      {
        hint: `Run \`${session.command}\` again when the downtime is acceptable (\`--allow-downtime\` in scripts).`,
      },
    );
  }
  // The deploys stay paused until the record says the settings point at B, or until A's are back:
  // no deploy ever runs on B's values while a rerun would still take the app back to A.
  const { github } = session;
  await requireWindowDeploys(session, environment);
  await pauseForWindow(deps, github, plan, deps.clock.now().toISOString());
  let recorded = false;
  let stopped = false;
  try {
    await waitForDeploys(deps, github, plan, session.services, {
      outcome: "the maintenance window did not start. Nothing was changed on the servers.",
      hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions), then run \`${session.command}\` again.`,
    });
    // Looked at with the deploys paused: a deploy starts again what the user stopped there.
    await requireCopiesStopped(deps, plan, session.services, { ...words, stopsScaled: true });
    // Before the hold: a run that dies while it is taken leaves the record that ends it.
    await recordWindowStop(deps, environment.environment);
    recorded = true;
    if (hold !== undefined) {
      await hold.begin();
      if (scaled.length > 0) await requireCopiesStopped(deps, plan, session.services, words);
    }
    // The scheduled check opens no issue while the app is offline for the window.
    await changeCheckPause(deps, github, plan, "retarget", MOVE_PHASE, approval);
    stopped = true;
    await audit(session, environment, {
      action: "window",
      decision: "approved",
      detail: `${environment.environment}: maintenance window started, about ${minutes} minutes`,
    });
    deps.reporter.step(`Stopping ${app} on ${host.words}`);
    await host.stopApp();
    deps.reporter.step(
      `Copying what changed in the bucket ${bucket.bucket} to the new Cloudflare account`,
    );
    await host.rclone({
      args: ["sync", `a:${bucket.bucket}`, `b:${bucket.bucket}`, "--checksum", "--metadata"],
      config: [...remoteOf(session, "a", keys.a), ...remoteOf(session, "b", keys.b)],
      timeoutMs: (3 * sync + 5) * MINUTE,
      what: `Copying what changed in the bucket ${bucket.bucket} to the new Cloudflare account`,
      hint: `Check both accounts' keys of the bucket ${bucket.bucket}.`,
    });
    // What started a copy meanwhile (its controller, someone there) let it write to A's bucket.
    await requireCopiesStopped(deps, plan, session.services, words, true);
    deps.reporter.step(`Writing the new Cloudflare account's settings of ${app}`);
    await pointAtB.secrets();
    // From here the app's settings point at B: a failure goes forward, never back.
    await markWindow(deps, "pointingAt");
  } catch (error) {
    if (!stopped) {
      try {
        await hold?.back();
        // With the hold gone, nothing is left for the next run to recover.
        if (recorded) await clearWindow(deps);
      } catch (failed) {
        deps.reporter.warn(
          `${failureReason(failed)}. The app may stay held until \`${words.again}\` has run to its end.`,
        );
      }
      await resumeDeploys(deps, github, plan);
      await resumeCheck(session, environment, approval);
      if (stoppedCopies !== undefined) deps.reporter.warn(stoppedCopies);
      throw error;
    }
    throw await rollBack(session, environment, { host, cause: error, approval }, options.backToA);
  }
  try {
    // The deploy is refused under the hold; until it starts the app, no controller starts a copy.
    await hold?.forward();
    await clearDeployPause(deps, github, plan, "move");
    deps.reporter.step(`Deploying ${app} on the new Cloudflare account's settings`);
    await pointAtB.deploy();
  } catch (error) {
    throw await forwardStop(session, environment, error, false);
  }
  await endWindow(session, environment, approval);
  return undefined;
}

/**
 * Undoes a failed window ({@link restartOnA}, whose own failure stops instead), resumes the
 * scheduled check under the window's approval, and returns the error to throw: the cause, that the
 * app runs again on A's bucket with nothing else changed, and the way on.
 */
async function rollBack(
  session: MoveSession,
  environment: MoveEnvironment,
  failed: { host: AppHost; cause: unknown; approval: ApprovalRecord },
  backToA: () => Promise<void>,
): Promise<OpsCrewError> {
  const deps = environmentDeps(session, environment);
  const { cause } = failed;
  const reason = deps.redactor.redact(failureReason(cause));
  await audit(session, environment, {
    action: "window",
    decision: "refused",
    detail: `${environment.environment}: maintenance window failed: ${reason}`,
  });
  deps.reporter.warn(
    `The maintenance window failed: ${reason}. OpsCrew puts the current Cloudflare account's settings back and starts the app again.`,
  );
  const stoppedCopies = stoppedCopiesNote(environment.plan);
  if (stoppedCopies !== undefined) deps.reporter.warn(stoppedCopies);
  await restartOnA(session, environment, failed.host, backToA);
  await resumeCheck(session, environment, failed.approval);
  return new OpsCrewError(
    codeOf(cause),
    `The maintenance window failed: ${reason}. ${upperFirst(appWords(environment))} runs again on the current Cloudflare account's bucket, and nothing else changed.`,
    {
      hint: `${hintOf(cause)}Then run \`${session.command}\` again: it repeats the maintenance window.`,
    },
  );
}

/**
 * Before any change: A's buckets are emptied only once the finish adopted the environment in B
 * (`cloudflareMove.step` is `adopted`), B's only before that (an abort).
 */
function requireEmptyingStep(
  session: MoveSession,
  environment: MoveEnvironment,
  side: MoveSide,
): void {
  const adopted = environment.plan.cloudflareMove?.step === "adopted";
  const app = appWords(environment);
  if (side === "a" && !adopted) {
    throw refusal(
      `${upperFirst(app)} still uses its buckets in ${sideWords(session, "a")}: OpsCrew empties them only once the finish has moved the app to the new account.`,
      `Run \`${session.command}\` to finish the move first.`,
    );
  }
  if (side === "b" && adopted) {
    throw refusal(
      `${upperFirst(app)} uses its buckets in ${sideWords(session, "b")} since the finish moved it there, so OpsCrew does not empty them.`,
      "A finished move is not aborted: moving back is a move to the other account.",
    );
  }
}

/**
 * Empties the environment's R2 buckets in the account of `side`, each after its own `remote-exec`
 * approval with `allowDestroy` and the bucket's name typed, bound to the step's hash: at the
 * finish A's (`a`, once the environment is adopted in B), each only when `rclone check --one-way
 * --checksum`, run right before the deletion, shows that B's bucket holds every file of it; at an
 * abort B's (`b`, before the finish adopted it), without that check. `rclone delete` removes the
 * files; the bucket itself goes with its root's destroy plan. An empty bucket is skipped. A script
 * stops with the hash (`--confirm <bucket> --approve <hash>`), one bucket at a time. `only`: the
 * bucket roots to empty (default every one).
 */
export async function emptyBuckets(
  session: MoveSession,
  environment: MoveEnvironment,
  side: MoveSide,
  only?: readonly MoveRoot[],
): Promise<StepStop | undefined> {
  requireEmptyingStep(session, environment, side);
  const buckets = moveBuckets(environment.plan).filter(
    (bucket) => only === undefined || only.includes(bucket.root),
  );
  if (buckets.length === 0) return undefined;
  const deps = environmentDeps(session, environment);
  // Each bucket's key in the account emptied (`own`), and B's, which the finish's check reads too.
  const keyed: { bucket: MoveBucket; own: StorageLogin; b: StorageLogin }[] = [];
  for (const bucket of buckets) {
    const b = await bucketKey(session, environment, bucket, "b");
    const own = side === "a" ? await bucketKey(session, environment, bucket, "a") : b;
    keyed.push({ bucket, own, b });
  }
  const host = await appHost(session, environment);
  const where = sideWords(session, side);
  for (const { bucket, own, b } of keyed) {
    const { count } = await sizeOf(session, host, bucket, side, own);
    if (count === 0) {
      deps.reporter.success(`The bucket ${bucket.bucket} in ${where} is empty.`);
      continue;
    }
    const planKey: MovePlanKey = {
      action: side === "a" ? "a-empty" : "abort-empty",
      environment: environment.environment,
      root: bucket.root,
    };
    const hash = sha256Hex(
      canonicalJson({
        action: planKey.action,
        environment: environment.environment,
        app: environment.plan.app.name,
        account: session.accounts[side].accountId,
        bucket: bucket.bucket,
      }),
    );
    const title = `Empty the bucket ${bucket.bucket} in ${where}`;
    const details = [
      `Every file of ${bucketWords(bucket)} in ${where} (${plural(count, "object")}) is deleted with rclone delete ${host.where}, its key ${host.keys}. This cannot be undone.`,
      ...(side === "a"
        ? [
            `Right before it, rclone check confirms that the bucket of the same name in ${sideWords(session, "b")} holds every one of them (same size, and checksum where R2 has one); any difference stops the deletion.`,
          ]
        : []),
      "The bucket itself is deleted afterwards by its own plan. Type the bucket's name to approve.",
    ].join("\n");
    if (!appliesNow(session, hash)) {
      deps.reporter.info(`${title}\n${details}`);
      await writePending(deps, planKey, hash);
      return pendingStop(session, hash, ["--confirm", bucket.bucket], "empty it");
    }
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title,
      details,
      planHash: hash,
      allowDestroy: true,
      confirmPhrase: bucket.bucket,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The bucket ${bucket.bucket} in ${where} was not emptied. Nothing was deleted.`,
        {
          hint: `Run \`${session.command}\` again when you are ready, and type the bucket's name to approve (\`--confirm ${bucket.bucket}\` in scripts).`,
        },
      );
    }
    if (side === "a") {
      // Right before the deletion: whatever was written to A until now must be in B.
      deps.reporter.step(
        `Checking that the bucket ${bucket.bucket} in ${sideWords(session, "b")} holds every file of it in ${where}`,
      );
      await host.rclone({
        args: ["check", `a:${bucket.bucket}`, `b:${bucket.bucket}`, "--one-way", "--checksum"],
        config: [...remoteOf(session, "a", own), ...remoteOf(session, "b", b)],
        timeoutMs: COPY_TIMEOUT_MS,
        what: `Checking that the new Cloudflare account's bucket ${bucket.bucket} holds every file of the current one's`,
        hint: `Nothing was deleted: the bucket ${bucket.bucket} in ${where} keeps every file. A file the app changed since the switch has its newer version in the new account's bucket: delete those files from ${bucket.bucket} in ${where} in Cloudflare's dashboard, then run \`${session.command}\` again.`,
      });
    }
    deps.reporter.step(`Emptying the bucket ${bucket.bucket} in ${where}`);
    await host.rclone({
      args: ["delete", `${side}:${bucket.bucket}`],
      config: remoteOf(session, side, own),
      timeoutMs: COPY_TIMEOUT_MS,
      what: `Emptying the bucket ${bucket.bucket}`,
      hint: `Check the key of the bucket ${bucket.bucket} in ${where}, then run \`${session.command}\` again: it deletes what is left.`,
    });
    await audit(session, environment, {
      action: "bucket emptied",
      decision: "approved",
      detail: `${environment.environment}: emptied the bucket ${bucket.bucket} in ${where} with rclone`,
    });
    await clearPending(deps, planKey);
    deps.reporter.success(`Emptied the bucket ${bucket.bucket} in ${where}.`);
  }
  return undefined;
}
