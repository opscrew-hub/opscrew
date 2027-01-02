/**
 * `opscrew restore <id> [--only <service>] [--allow-other-version] [--from offsite]` (US3, US6,
 * FR-2404, FR-2407; 024 plan.md 6., D8, D13, D18): puts a data snapshot back where its data lives.
 * - **Before any change:** the snapshot's records (`about.json`) and what runs are read, the
 *   version and the stop-only services' images checked ({@link checkVersion}, {@link checkImages}),
 *   then the restore is approved like a destroy ({@link approveRestore}).
 * - **Servers and this computer:** each machine's `snapshot.sh restore`, after the one-time
 *   approval file the script requires; it copies the data as it is now and puts that copy back on
 *   failure. The app's server's `snapshot.sh hold` runs first and `snapshot.sh resume` after (D8):
 *   while held, no restore lets a request through or starts the app. A pre-release snapshot is
 *   restored by its digest the same way (D18: `restore <hex> --only <s>`). A service rotated since
 *   its copy gets its current values again once its machine's restore is done (025 plan.md 12.,
 *   {@link restoreRelogins}); when that fails, its data is put back like a failed restore's.
 * - **The user's Portainer:** through its Docker API ({@link restoreInPortainer}).
 * - **A mail server:** through a host plan, mailcow's own restore ({@link restoreMailServer}).
 * - **`--from offsite`:** the copy is downloaded and decrypted on this computer and streamed into
 *   the snapshots' folder first ({@link copyToServer}); the servers never hold the key.
 * Nothing it prints, audits or asks holds a password, a key, an address or data.
 */
import { APP_CONTROL_RUN_ID_ERE } from "@opscrew/connector-ssh-host";
import type { CommandResult } from "@opscrew/contracts";
import {
  closedTest,
  errorMessage,
  HOLD_FILE,
  listText,
  OpsCrewError,
  parseHold,
  type UnfinishedService,
} from "@opscrew/core";
import {
  canClose,
  loginsLoadNotes,
  RESTORE_APPROVAL_FILE,
  RESTORE_STUCK,
  restoreApprovalLine,
  type SnapshotPart,
  STOPPED_MARKER,
  shellQuote,
  snapshotParts,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopies,
  createdCopies,
  hasRemoteAppCopies,
  linuxGsmOf,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { windowOpenSince } from "../cloudflare-move/progress";
import type { PhaseDeps } from "../context";
import { requireNoUnfinishedMove, requireUnlockedHost } from "../crypt";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate";
import { restoreHostingSnapshot } from "../hosting/snapshot";
import { isOwnSwarmPlan } from "../own/swarm";
import { NOTHING_CHANGED } from "../promote/shared";
import { APPROVAL_SECONDS } from "../rollback/database";
import { ON_DEMAND_FIELDS } from "../shared/created-copies";
import { requireNoLeftPool } from "../shared/pool-record";
import { serverWords } from "../shared/server-address";
import { snapshotsAtCloud } from "./cloud";
import { type UndoneRestore, undoAtCloud } from "./cloud-restore";
import { restoreFromCloud } from "./cloud-restore-files";
import { ensureColdFence } from "./cold-fence";
import { coldPostgresPlan, coldPostgresScript, coldReceipt } from "./cold-postgres";
import { requireNoFinishingCopies } from "./finishing-copies";
import { type Relogin, reloginCommand, restoreRelogins } from "./generations";
import {
  dataHosts,
  dataServers,
  hostFailure,
  READ_TIMEOUT_MS,
  type ScriptHost,
  scriptCommand,
  scriptSaid,
  serverHost,
} from "./hosts";
import {
  MARKER_COMMANDS,
  type NativeGame,
  nativeGameOf,
  releaseNativeGame,
  requireGameStopped,
  startNativeGame,
  stopNativeGame,
} from "./native-game";
import { readHoldFile, refuseOtherHold, requireNoOtherHold, restoreMayResume } from "./other-hold";
import {
  approveRestore,
  checkImages,
  checkVersion,
  chooseParts,
  type Holder,
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
  snapshotVersion,
} from "./restore-checks";
import { restoreInCluster, undoInCluster } from "./restore-kubernetes";
import { restoreMailServer } from "./restore-mail-server";
import {
  type BucketAbout,
  bucketAbout,
  bucketServers,
  copyToServer,
  hideIdentity,
  type OffsiteBucket,
  offsiteBucket,
  offsiteNoun,
  type RestoreServices,
} from "./restore-offsite";
import { restoreInPortainer } from "./restore-portainer";
import { requireNoDeployOrMove, type SnapshotRun, snapshotRun, snapshotTarget } from "./run";
import { type About, aboutOf, requireSnapshotId, versionLine } from "./store";
import { refusePortainerSwarmManualSnapshot } from "./swarm";
import { restoreOnOwnSwarm } from "./swarm-restore";
import {
  compactTime,
  earlierUnfinished,
  type Listed,
  stillUnfinished,
  takeHoldLines,
  unfinishedWay,
  unfinishedWords,
  withUnfinished,
  writeHoldLines,
} from "./unfinished";

/** How long one machine's restore may take: its copy first, then the restore. */
const RESTORE_TIMEOUT_MS = 6 * 60 * 60_000;

/**
 * What giving the restored services their current values may take past their boot times
 * ({@link Relogin.seconds}): a recreation and the waits for their health checks.
 */
const RELOGIN_MARGIN_SECONDS = 120;

/**
 * The version that runs on a machine, as `snapshot.sh`'s `snapshot_version` records it:
 * `version <hex>` of `.env`'s digest, of `.running`'s on an extra server, or of a local build's
 * image ID on this computer.
 */
const VERSION_COMMAND = [
  "if [ -f .env ]; then",
  `  v="$(sed -n 's/^APP_IMAGE=//p' .env)"`,
  '  case "$v" in',
  `    *@sha256:*) printf '%s\\n' "$v" | sed -n 's/^.*@sha256:\\([0-9a-f]\\{64\\}\\)$/version \\1/p' ;;`,
  `    ?*) docker image inspect --format '{{.Id}}' "$v" 2> /dev/null | sed -n 's/^sha256:\\([0-9a-f]\\{64\\}\\)$/version \\1/p' ;;`,
  "  esac",
  "elif [ -f .running ]; then",
  `  sed -n 's/^[^=]*@sha256:\\([0-9a-f]\\{64\\}\\)$/version \\1/p' .running`,
  "fi",
].join("\n");

/** What one machine says before the approval, read-only. */
interface Probe {
  /** The snapshot's record there, with its bytes. */
  record?: BucketAbout;
  /** Every snapshot there, and that machine's time. */
  listed: Listed;
  /** The running version (`sha256:<hex>`), or empty. */
  version: string;
  /** The image each of its services' containers runs, by service. */
  images: Map<string, string>;
}

/**
 * Reads, in one command on `host` and changing nothing: the snapshot `id`'s `about.json` through
 * `snapshot.sh list` (with `list`, a machine with parts), the version that runs, and the image of
 * each of `services`' containers.
 */
async function probe(
  run: SnapshotRun,
  host: ScriptHost,
  id: string,
  services: readonly string[],
  list: boolean,
): Promise<Probe> {
  const lines = [
    ...(list ? [`${scriptCommand(["list"])} || exit $?`] : []),
    VERSION_COMMAND,
    'echo "now $(date -u +%Y%m%dT%H%M%SZ)"',
    ...(services.length === 0
      ? []
      : [
          `for s in ${services.join(" ")}; do c="$(docker compose ps -q "$s" 2> /dev/null | head -n 1)"; if [ -n "$c" ]; then echo "image $s $(docker inspect --format '{{.Config.Image}}' "$c")"; fi; done`,
        ]),
    "exit 0",
  ];
  const result = await host.run(lines.join("\n"), READ_TIMEOUT_MS);
  if (result.exitCode !== 0) throw hostFailure(run, host, result, "read its snapshots");
  const images = new Map(
    [...result.stdout.matchAll(/^image ([a-z0-9-]+) (\S+)$/gm)].map(
      (match) => [match[1] ?? "", match[2] ?? ""] as const,
    ),
  );
  return {
    ...recordOf(result.stdout, id),
    listed: {
      abouts: result.stdout
        .split(/\r?\n/)
        .map((line) => (line.trim().startsWith("{") ? aboutOf(line.trim()) : undefined))
        .filter((about): about is About => about !== undefined),
      now:
        /^now (\d{8}T\d{6}Z)$/m.exec(result.stdout)?.[1] ??
        compactTime(run.deps.clock.now().toISOString()),
    },
    version: versionLine(result.stdout),
    images,
  };
}

/** The record of `id` among the `about.json` lines `stdout` holds. */
export function recordOf(stdout: string, id: string): { record?: BucketAbout } {
  for (const raw of stdout.split(/\r?\n/)) {
    const text = raw.trim();
    const about = text.startsWith("{") ? aboutOf(text) : undefined;
    if (about?.id === id) return { record: { about, text } };
  }
  return {};
}

/** The stop when `--from offsite` can't be used: no off-server copy, or no key given. */
function requireOffsite(run: SnapshotRun, id: string, options: RestoreSnapshotOptions): void {
  const { environment, flags } = run;
  if (isOwnSwarmPlan(run.plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew makes no copy of a Docker Swarm's snapshots off the server, so there is none to restore from. ${NOTHING_CHANGED}`,
      {
        hint: `Restore a snapshot on the Swarm's data node: \`opscrew restore ${id}${flags}\`. To use one you copied elsewhere yourself, put its folder back in /srv/apps/${run.plan.app.name}/.snapshots first.`,
      },
    );
  }
  if (snapshotOffsiteOf(run.plan) === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no off-server copy (snapshots.offsite in its plan), so there is no copy to restore from. ${NOTHING_CHANGED}`,
      { hint: `Restore a snapshot on its machines: \`opscrew restore ${id}${flags}\`.` },
    );
  }
  if (options.identity === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The copies in the off-server ${offsiteNoun(run.plan)} are encrypted to the recovery copy's age key, and none was given, so OpsCrew can't read the copy ${id}. ${NOTHING_CHANGED}`,
      { hint: "Give the file with your age key (the one `--key-out` wrote), then try again." },
    );
  }
}

/** The one-time approval of the restore, written in the app's folder as the deploy user's. */
function approvalCommand(line: string): string {
  const file = RESTORE_APPROVAL_FILE;
  return `umask 077 && printf '%s\\n' ${shellQuote(line)} > ${file} && chmod 600 ${file}`;
}

/**
 * The restore on the app's servers or this computer (plan.md 6., D8): the records read on each
 * machine with data, checked and approved; with `--from offsite`, the bucket's record of each part
 * a machine lacks, its copy put in place once approved (a machine that holds the complete snapshot
 * already keeps its own); then each machine's restore ({@link restoreEach}).
 */
async function restoreOnHosts(
  run: SnapshotRun,
  services: RestoreServices,
  id: string,
  options: RestoreSnapshotOptions,
  local: boolean,
): Promise<RestoredSnapshot> {
  const { deps, plan, environment, flags } = run;
  const hosts = await dataHosts(run);
  const servers = [...hosts.keys()];
  const app = hosts.get(APP_SERVER) ?? (await serverHost(run, APP_SERVER));
  const guarded = { what: "restore a snapshot", environment, flags };
  await requireUnlockedHost(plan, app, guarded);
  await requireNoUnfinishedMove(plan, app, guarded);
  const hold = await readHoldFile(run, app);
  await refuseOtherHold(run, hold?.text);
  await requireNoFinishingCopies(run, app);
  const partsOf = (server: string): SnapshotPart[] =>
    local ? snapshotParts(plan) : snapshotParts(plan, server);
  // 1. What each machine holds and runs, read-only.
  const probes = new Map<string, Probe>();
  for (const server of servers) {
    const named = partsOf(server).filter((part) => part.image !== undefined);
    const host = hosts.get(server) as ScriptHost;
    probes.set(
      server,
      await probe(
        run,
        host,
        id,
        named.map((part) => part.name),
        true,
      ),
    );
  }
  const running = (probes.get(APP_SERVER) ?? (await probe(run, app, id, [], false))).version;
  // 2. The records: on the machines, and in the bucket for the parts they lack.
  const records = new Map<string, BucketAbout>();
  for (const [server, read] of probes)
    if (read.record !== undefined) records.set(server, read.record);
  let bucket: OffsiteBucket | undefined;
  const copies = new Set<string>();
  if (options.from === "offsite") {
    bucket = await offsiteBucket(run, services, `opscrew restore ${id}${flags} --from offsite`);
    for (const server of await bucketServers(run, bucket as OffsiteBucket, id)) {
      // A folder without about.json there is an incomplete copy: the bucket's replaces it.
      if (!servers.includes(server) || records.has(server)) continue;
      const identity = options.identity as string;
      records.set(server, await bucketAbout(run, bucket as OffsiteBucket, identity, id, server));
      copies.add(server);
    }
  }
  if (records.size === 0) {
    const offsite = snapshotOffsiteOf(plan) !== undefined && options.from === undefined;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no snapshot ${id}${options.from === "offsite" ? `, on its machines or in its off-server ${offsiteNoun(plan)}` : ""}. ${NOTHING_CHANGED}`,
      {
        hint: `\`opscrew snapshot list${flags}\` shows its snapshots${offsite ? `; one only in the off-server ${offsiteNoun(plan)} is restored with \`opscrew restore ${id}${flags} --from offsite\`` : ""}.`,
      },
    );
  }
  const found = [...records].map(([server, record]) => ({
    server,
    name: (hosts.get(server) as ScriptHost).name,
    about: record.about,
    text: record.text,
    images: probes.get(server)?.images ?? new Map<string, string>(),
    planParts: partsOf(server),
  }));
  // 3. What goes back, the checks, the approval.
  const holders = chooseParts(run, id, found, options.only);
  const allow = options.allowOtherVersion === true;
  checkVersion(run, id, snapshotVersion(holders), running, allow);
  checkImages(run, id, holders, allow);
  const relogins = await restoreRelogins(run, id, holders);
  const where = `on ${listText(holders.map((holder) => holder.name))}`;
  const probedCold =
    options.only && plan.deployment.postgresDataGenerations?.[options.only]
      ? await coldPostgresPlan(app, plan, options.only, id)
      : undefined;
  const native = await nativeGameOf(run, app);
  if (probedCold) requireGameStopped(native);
  const cold = probedCold ? await ensureColdFence(run, app, id, probedCold) : undefined;
  const game = cold === undefined ? native : undefined;
  const listed = new Map([...probes].map(([server, read]) => [server, read.listed]));
  const left = cold ? [] : stillUnfinished(earlierUnfinished(run, hold, listed, holders), holders);
  const approval = {
    id,
    holders,
    where,
    options,
    approvalFile: !cold,
    relogins,
    ...(cold ? { coldPostgres: cold } : {}),
    ...(game === undefined ? {} : { game }),
    ...(left.length === 0
      ? {}
      : { left: { services: left, text: leftText(run, app, left, native?.commands.start) } }),
  };
  await approveRestore(run, approval);
  // Again after the wait for an answer: a provision may have taken a copy off meanwhile.
  await requireNoFinishingCopies(run, app);
  // 4. The copies from the bucket, then the restores.
  for (const holder of holders.filter((each) => copies.has(each.server))) {
    const host = hosts.get(holder.server) as ScriptHost;
    deps.reporter.step(
      `Copying the snapshot ${id} from the off-server ${offsiteNoun(plan)} to ${host.name}`,
    );
    await copyToServer(run, services, bucket as OffsiteBucket, options.identity as string, host, {
      id,
      server: holder.server,
      record: records.get(holder.server) as BucketAbout,
    });
  }
  if (cold) {
    const checked = await coldPostgresPlan(app, plan, cold.service, id);
    if (
      !checked?.archive ||
      checked.machine !== cold.machine ||
      checked.compose !== cold.compose ||
      checked.generation !== cold.generation ||
      (cold.fence &&
        (!checked.fence ||
          cold.fence.parent !== checked.fence.parent ||
          cold.fence.dataRoot !== checked.fence.dataRoot ||
          cold.fence.uid !== checked.fence.uid ||
          cold.fence.authority !== checked.fence.authority ||
          (cold.fence.ready && !checked.fence.ready))) ||
      (cold.archive && cold.archive !== checked.archive)
    )
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The replacement server, its backup or runtime changed after approval. Review the cold restore again.",
      );
    const fresh = await ensureColdFence(run, app, id, checked);
    if (!cold.archive) await approveRestore(run, { ...approval, coldPostgres: fresh });
    await requireNoOtherHold(run, app);
    requireGameStopped(await nativeGameOf(run, app));
    const restored = await app.run(coldPostgresScript(plan, id, fresh), RESTORE_TIMEOUT_MS);
    if (
      restored.exitCode !== 0 ||
      restored.timedOut ||
      restored.stdout.trim() !== `restored ${coldReceipt(id, fresh)}`
    )
      throw new OpsCrewError(
        "COMMAND_FAILED",
        "The replacement server did not confirm installing the verified PostgreSQL generation. Keep the app offline; inspect the generation and retry the approved restore.",
      );
    for (const note of loginsLoadNotes(restored.stderr)) deps.reporter.warn(note);
    await auditOn(
      run,
      app,
      "restore the PostgreSQL generation on a replacement server",
      `${id}: ${cold.service}`,
    );
    deps.reporter.success(
      `Restored ${cold.service} into its verified generation on the replacement server. Run the normal deployment to start the app.`,
    );
    return { id, where, services: [{ name: cold.service, server: APP_SERVER }], saved: {} };
  }
  const { saved, started, unfinished } = await restoreEach(run, id, options, holders, hosts, {
    app,
    relogins,
    listed,
    ...(game === undefined ? {} : { game }),
  });
  const restored = holders.flatMap((holder) =>
    holder.parts.map((part) => ({
      name: part.name,
      ...(local ? {} : { server: holder.server }),
    })),
  );
  const before = Object.values(saved);
  deps.reporter.success(
    `Restored the snapshot ${id} of ${environment} ${where}.${before.length === 0 ? "" : ` The data from just before is the snapshot ${listText([...new Set(before)])}: \`opscrew restore\` puts it back.`}${
      game === undefined || unfinished.length > 0
        ? ""
        : started
          ? " The game runs again."
          : ` The game is still stopped: start it on its server with \`${game.commands.start}\`.`
    }`,
  );
  if (unfinished.length > 0)
    deps.reporter.warn(leftText(run, app, unfinished, native?.commands.start));
  return { id, where, services: restored, saved };
}

/** How one machine's `snapshot.sh restore` ended. */
export interface Outcome {
  /** Restored; or its data as it was before (`back`); or maybe partly changed (`stuck`). */
  state: "restored" | "back" | "stuck";
  /** The copy it took just before, once it took one (`saved <id>`). */
  saved?: string;
  error?: OpsCrewError;
}

/** A machine that threw, as one that did not answer. */
function unanswered(error: unknown): CommandResult {
  return { exitCode: 255, stdout: "", stderr: String(error) };
}

/** Audits `action` run on `host` (`detail`); an audit log that can't be written only warns. */
async function auditOn(
  run: SnapshotRun,
  host: ScriptHost,
  action: string,
  detail: string,
): Promise<void> {
  const { deps } = run;
  await deps.audit
    .append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      target: host.audit,
      decision: "approved",
      detail,
    })
    .catch((error: unknown) => {
      deps.reporter.warn(
        `OpsCrew could not write "${action}" ${host.where} in its audit log: ${deps.redactor.redact(errorMessage(error))}`,
      );
    });
}

/**
 * `snapshot.sh restore <id> [--only s]` on `host` after its one-time approval, audited
 * ({@link auditOn}). A restore that did not end well, or did not end at all, has its approval file
 * removed, should it not have been read. A machine that did not answer may have changed anything:
 * `stuck`, as a failed put-back ({@link RESTORE_STUCK}).
 */
export async function restoreOn(
  run: SnapshotRun,
  host: ScriptHost,
  input: {
    id: string;
    only?: string;
    parts: readonly string[];
    action: string;
    /** The services it starts without waiting for their health checks (their re-login's). */
    noWait?: readonly string[];
    /** `id` is the copy taken just before: a SQLite volume that was empty then is emptied (#571). */
    putBack?: boolean;
  },
): Promise<Outcome> {
  const { deps } = run;
  const { id, only } = input;
  const expiry = Math.floor(deps.clock.now().getTime() / 1000) + APPROVAL_SECONDS;
  const args = [
    "restore",
    id,
    ...(only === undefined ? [] : ["--only", only]),
    ...(input.noWait ?? []).flatMap((service) => ["--no-wait", service]),
  ];
  let written: CommandResult | undefined;
  let result: CommandResult | undefined;
  try {
    written = await host.run(
      approvalCommand(restoreApprovalLine(id, only, expiry)),
      READ_TIMEOUT_MS,
    );
    result =
      written.exitCode === 0
        ? await host.run(scriptCommand(args, input.putBack), RESTORE_TIMEOUT_MS)
        : written;
  } finally {
    if (result?.exitCode !== 0) {
      await host.run(`rm -f ${RESTORE_APPROVAL_FILE}`, READ_TIMEOUT_MS).catch(() => undefined);
    }
  }
  const silent = result.exitCode === 255 || result.timedOut === true;
  const state =
    result.exitCode === 0
      ? "restored"
      : result.exitCode === RESTORE_STUCK || (silent && written.exitCode === 0)
        ? "stuck"
        : "back";
  await auditOn(run, host, input.action, `${id}: ${input.parts.join(", ")}: ${state}`);
  if (result.exitCode === 0) {
    for (const note of loginsLoadNotes(result.stderr)) deps.reporter.warn(note);
  }
  const saved = /^saved ([0-9A-Za-z]+)$/m.exec(result.stdout)?.[1];
  return {
    state,
    ...(saved === undefined ? {} : { saved }),
    ...(result.exitCode === 0
      ? {}
      : {
          error: hostFailure(
            run,
            host,
            result,
            written.exitCode === 0
              ? `restore the snapshot ${id}`
              : "leave the restore's one-time approval",
          ),
        }),
  };
}

/**
 * Gives the services of `relogins` restored on `host` their current values
 * ({@link reloginCommand}, the values on stdin), audited; returns the error when it failed. Nothing
 * runs without one.
 */
export async function reloginOn(
  run: SnapshotRun,
  host: ScriptHost,
  id: string,
  relogins: readonly Relogin[],
): Promise<OpsCrewError | undefined> {
  if (relogins.length === 0) return undefined;
  const { deps } = run;
  const names = listText(relogins.map((relogin) => relogin.service));
  const their = relogins.length === 1 ? "its" : "their";
  deps.reporter.step(`Giving ${names} ${their} current passwords again ${host.where}`);
  const { command, input } = reloginCommand(relogins);
  const result = await host
    .run(
      command,
      (relogins.reduce((sum, relogin) => sum + relogin.seconds, 0) + RELOGIN_MARGIN_SECONDS) * 1000,
      input,
    )
    .catch(unanswered);
  await auditOn(
    run,
    host,
    "set the current passwords of restored services",
    `${id}: ${relogins.map((relogin) => `${relogin.service} from generation ${relogin.from} to ${relogin.to}`).join(", ")}: ${result.exitCode === 0 ? "done" : "failed"}`,
  );
  if (result.exitCode === 0) return undefined;
  return hostFailure(run, host, result, `give ${names} ${their} current passwords again`);
}

/** A machine whose data may be partly changed, with its copy from just before when it is known. */
interface Stuck {
  host: ScriptHost;
  copy?: string;
}

/** What {@link UNMARK_STOPPED} prints when there was a mark. */
const UNMARKED = "opscrew-unmarked";

/**
 * Takes the mark of `opscrew stop` away once a restore started the app (#590), as a start does; not
 * while the app is closed for maintenance, which starts nothing, and never the mark of anything else
 * (a promotion, a move), which ends it itself.
 */
const UNMARK_STOPPED = `if [ -f ${STOPPED_MARKER} ] && ! ${closedTest()} && grep -qE '"runId":"${APP_CONTROL_RUN_ID_ERE}"' ${STOPPED_MARKER}; then rm -f ${STOPPED_MARKER} && echo ${UNMARKED}; fi`;

/** The command that ends a restore's hold on the app's server by hand, once its data is whole. */
function resumeCommand(run: SnapshotRun): string {
  return markerOnly(run) ? `rm ${HOLD_FILE}` : "sh snapshot.sh resume";
}

/** True for a native game's host without `snapshot.sh`: its data is on other servers alone (093). */
function markerOnly(run: SnapshotRun): boolean {
  return linuxGsmOf(run.plan) !== undefined && !dataServers(run.plan).includes(APP_SERVER);
}

/**
 * What an earlier restore left (`left`), which stays so: what stays stopped, and how to end it.
 * `start` starts a native game by hand.
 */
function leftText(
  run: SnapshotRun,
  app: ScriptHost,
  left: readonly UnfinishedService[],
  start?: string,
): string {
  const native = linuxGsmOf(run.plan) !== undefined;
  const one = left.length === 1;
  return `An earlier restore didn't finish: ${unfinishedWords(run, left)} may still be partly changed, and this restore doesn't put ${one ? "it" : "them"} back (a snapshot taken since then may hold partly changed data too). So ${native ? "the game stays stopped and deploys stay held" : "the app stays stopped"} until ${one ? "it is" : "each of them is"} back: ${unfinishedWay(run, app, left, { resume: resumeCommand(run), ...(start === undefined ? {} : { start }) })}`;
}

/**
 * The error when a machine's data may be partly changed: the app stays stopped, so no version runs
 * on data that doesn't match, and the way back of each of `unfinished`, those of an earlier restore
 * included, is named. Those of this one are `since`.
 */
function stuckError(
  run: SnapshotRun,
  app: ScriptHost,
  cause: string,
  unfinished: readonly UnfinishedService[],
  o: { since: readonly UnfinishedService[]; game?: { starts: boolean; start: string } },
): OpsCrewError {
  const { game } = o;
  const servers = [...new Set(unfinished.map((each) => each.server))];
  const where = app.local
    ? app.where
    : listText(servers.map((server) => `on ${serverWords(server)}`));
  const then =
    game === undefined
      ? `That starts the app again${canClose(run.plan) ? ", unless it is closed for maintenance" : ""}.`
      : `That lets deploys through again${game.starts ? " and starts the game" : `; then start the game on its server with \`${game.start}\``}.`;
  return new OpsCrewError(
    "COMMAND_FAILED",
    `${cause} So the data ${where} may be partly changed, and ${game !== undefined ? "deploys stay held and the game stays stopped until that data is back." : "the app stays stopped: no version runs on data that doesn't match."}`,
    {
      hint: `Once the cause is fixed, put the data from just before the restore back: ${unfinishedWay(run, app, unfinished, { resume: resumeCommand(run), ...(game === undefined ? {} : { start: game.start }), then, since: o.since })}`,
    },
  );
}

/** How the restores ended when one failed: its error, and the machines that may be partly changed. */
interface Failed {
  /** What to throw; with `stuck`, only its message, as the cause. */
  error: OpsCrewError;
  stuck: Stuck[];
}

/**
 * Each holder's restore ({@link restoreOn}), the extra servers first, each machine noted in `begun`
 * before it starts and its copy from just before in `saved`. When one fails, the machines restored
 * before it are put back too, in reverse, from the copies they took just before, under the same
 * hold and approval. `undefined` when every one was restored.
 */
async function restoreAll(
  run: SnapshotRun,
  input: {
    id: string;
    only?: string;
    ordered: readonly Holder[];
    hosts: ReadonlyMap<string, ScriptHost>;
    saved: Record<string, string>;
    begun: ScriptHost[];
    relogins: readonly Relogin[];
  },
): Promise<Failed | undefined> {
  const { deps } = run;
  const { id, only, hosts, saved, begun } = input;
  const done: Holder[] = [];
  for (const holder of input.ordered) {
    const host = hosts.get(holder.server) as ScriptHost;
    deps.reporter.step(`Restoring the snapshot ${id} ${host.where}`);
    begun.push(host);
    const relogins = input.relogins.filter((relogin) => relogin.server === holder.server);
    const outcome = await restoreOn(run, host, {
      id,
      ...(only === undefined ? {} : { only }),
      parts: holder.parts.map((part) => part.name),
      action: "restore a snapshot",
      noWait: relogins.map((relogin) => relogin.service),
    });
    if (outcome.saved !== undefined) saved[holder.server] = outcome.saved;
    let said: string;
    const left: Stuck[] = [];
    if (outcome.state === "restored") {
      done.push(holder);
      const failed = await reloginOn(run, host, id, relogins);
      if (failed === undefined) continue;
      // Its data is put back below with the others restored.
      said = failed.message;
    } else {
      said = (outcome.error as OpsCrewError).message;
      if (outcome.state === "stuck") {
        left.push({ host, ...(outcome.saved === undefined ? {} : { copy: outcome.saved }) });
      }
    }
    const failedBack: Stuck[] = [];
    for (const restored of [...done].reverse()) {
      const back = hosts.get(restored.server) as ScriptHost;
      const copy = saved[restored.server];
      deps.reporter.step(`Putting the data ${back.where} back as it was before the restore`);
      const put =
        copy === undefined
          ? undefined
          : await restoreOn(run, back, {
              id: copy,
              ...(only === undefined ? {} : { only }),
              parts: restored.parts.map((part) => part.name),
              action: "put back a restore",
              putBack: true,
            });
      if (put?.state !== "restored") {
        failedBack.push({ host: back, ...(copy === undefined ? {} : { copy }) });
      }
    }
    left.push(...failedBack);
    if (left.length > 0) {
      const cause =
        failedBack.length === 0
          ? said
          : `${said} OpsCrew could not put the data back as it was before the restore on ${listText(failedBack.map((each) => each.host.name))}, which it had restored.`;
      return { stuck: left, error: new OpsCrewError("COMMAND_FAILED", cause) };
    }
    if (done.length === 0) return { stuck: [], error: outcome.error as OpsCrewError };
    return {
      stuck: [],
      error: new OpsCrewError(
        "COMMAND_FAILED",
        `${said} OpsCrew put the data back as it was before the restore on ${listText(done.map((each) => (hosts.get(each.server) as ScriptHost).name))} too, which it had restored: nothing changed.`,
        { hint: "Fix what it names, then try again." },
      ),
    };
  }
  return undefined;
}

/**
 * The restores of `holders` ({@link restoreAll}) between the app's server's `snapshot.sh hold` and
 * `resume` (D8): while held, no restore lets a request through or starts the app, so nothing is
 * written before every machine is done. `resume` runs on every way out, but when a machine's data
 * may be partly changed (a put-back that failed or a machine that didn't answer, or any other error
 * once a restore began): then the app stays stopped and each machine's copy is named
 * ({@link stuckError}). A hold that fails resumes best effort. Refused right before `hold` while
 * anything else holds the app ({@link requireNoOtherHold}), whose hold is never resumed here. A native
 * LinuxGSM game (`game`, 093) is stopped by its unit after the hold and started before the resume,
 * only when it ran ({@link stopNativeGame}); with its data on other servers only, no `snapshot.sh` is
 * on the game host, so the marker is written there directly ({@link MARKER_COMMANDS}). From the
 * hold on, the marker names every service that isn't back yet ({@link writeHoldLines}), those an
 * earlier restore left included: while one is left, however this restore ends, nothing starts and
 * the hold stays. Returns the copies taken just before, by server, whether it started the game, and
 * what is left unfinished.
 */
async function restoreEach(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions,
  holders: readonly Holder[],
  hosts: ReadonlyMap<string, ScriptHost>,
  input: {
    app: ScriptHost;
    relogins: readonly Relogin[];
    listed: ReadonlyMap<string, Listed>;
    game?: NativeGame;
  },
): Promise<{
  saved: Record<string, string>;
  started: boolean;
  unfinished: readonly UnfinishedService[];
}> {
  const { deps, flags } = run;
  const { app, relogins, listed, game } = input;
  const ordered = [
    ...holders.filter((holder) => holder.server !== APP_SERVER),
    ...holders.filter((holder) => holder.server === APP_SERVER),
  ];
  const native = linuxGsmOf(run.plan) !== undefined;
  const marker = markerOnly(run);
  const script = (command: "hold" | "resume") =>
    marker ? MARKER_COMMANDS[command] : scriptCommand([command]);
  const appRun = (command: string) => app.run(command, READ_TIMEOUT_MS).catch(unanswered);
  // A Cloudflare move under way relies on the mark, also when `opscrew stop` left it before. Read
  // before anything changes: a record that can't be read stops the restore here.
  const moving = !native && (await windowOpenSince(deps.paths)) !== undefined;
  // Again right before the hold: something else may have taken one since the approval.
  const before = await readHoldFile(run, app);
  await refuseOtherHold(run, before?.text);
  const hold = parseHold(before?.text ?? "");
  let starts = hold.by === "restore" && hold.game === true;
  // What an unfinished restore left stays held, unless this one puts it back.
  const earlier = earlierUnfinished(run, before, listed, holders);
  const begins = (server: string) => ({
    mark: "began" as const,
    at: listed.get(server)?.now ?? compactTime(deps.clock.now().toISOString()),
  });
  // Until it ends well, each service it puts back counts as unfinished, should it be cut off.
  const all = withUnfinished(earlier, holders, begins);
  const write = (unfinished: readonly UnfinishedService[]) =>
    writeHoldLines(unfinished, { game: starts });
  /** Lets the app go again, or leaves it held for what an earlier restore left. */
  const release = async (left: readonly UnfinishedService[]) => {
    if (left.length === 0) {
      if (native || moving) return appRun(script("resume"));
      const unmarked = ({ exitCode, stdout }: CommandResult) =>
        exitCode === 0 && stdout.split(/\r?\n/).includes(UNMARKED);
      const note = (host: ScriptHost) =>
        auditOn(
          run,
          host,
          "take away the mark of a stopped app",
          `${id}: the restore started the app`,
        );
      const resumed = await appRun(`${script("resume")} && ${UNMARK_STOPPED}`);
      if (unmarked(resumed)) {
        await note(app);
        for (const host of hosts.values()) {
          if (host.server === APP_SERVER) continue;
          if (unmarked(await host.run(UNMARK_STOPPED, READ_TIMEOUT_MS).catch(unanswered))) {
            await note(host);
          }
        }
        deps.reporter.info(
          `\`opscrew stop\` had stopped the app, and the restore started it, so it no longer counts as stopped. If a service of it still doesn't run, \`opscrew start${flags}\` starts it.`,
        );
      }
      return resumed;
    }
    const kept = await appRun(write(left));
    if (kept.exitCode !== 0) {
      deps.reporter.warn(
        `OpsCrew could not write in the app's hold (${HOLD_FILE}) ${app.where} which data still has to go back, so it may name more services than are left.`,
      );
    }
    return kept;
  };
  deps.reporter.step(
    native
      ? `Holding the deploys ${app.where}`
      : `Holding the app's requests and stopping it ${app.where}`,
  );
  const held = await appRun(takeHoldLines(script("hold"), earlier, all, { game: starts }));
  if (held.exitCode !== 0) {
    // A hold that stopped part-way lets the app go again, best effort; never another's hold.
    if (before === undefined && (await restoreMayResume(run, app))) await release([]);
    throw hostFailure(
      run,
      app,
      held,
      `hold the ${native ? "deploys" : "app's requests"} before the restore`,
    );
  }
  if (game !== undefined) {
    const note = async () => {
      starts = true;
      const noted = await appRun(write(all));
      if (noted.exitCode !== 0) throw hostFailure(run, app, noted, "note that the game ran");
    };
    const words =
      earlier.length === 0 ? undefined : leftText(run, app, earlier, game.commands.start);
    try {
      starts = await stopNativeGame(run, game, note, words);
    } catch (error) {
      // What the hold says of the game stays true: `game` when OpsCrew has tried to stop it.
      await release(earlier);
      throw error;
    }
  }
  const saved: Record<string, string> = {};
  const begun: ScriptHost[] = [];
  let failed: Failed | undefined;
  let unexpected: unknown;
  try {
    failed = await restoreAll(run, {
      id,
      ...(options.only === undefined ? {} : { only: options.only }),
      ordered,
      hosts,
      saved,
      begun,
      relogins,
    });
  } catch (error) {
    if (begun.length === 0) {
      unexpected = error;
    } else {
      const said = deps.redactor.redact(errorMessage(error)).replace(/\.?$/, ".");
      const stuck = begun.map((host) => ({
        host,
        ...(saved[host.server] === undefined ? {} : { copy: saved[host.server] }),
      }));
      failed = {
        stuck,
        error: new OpsCrewError("COMMAND_FAILED", `OpsCrew stopped during the restore: ${said}`),
      };
    }
  }
  const done = failed === undefined && unexpected === undefined;
  const stuck = failed?.stuck ?? [];
  const left = withUnfinished(
    done ? stillUnfinished(earlier, holders) : earlier,
    holders.filter((holder) => stuck.some((each) => each.host.server === holder.server)),
    (server) => {
      const copy = stuck.find((each) => each.host.server === server)?.copy;
      return copy === undefined ? begins(server) : { mark: "copy", at: copy };
    },
  );
  if (left.length > 0) {
    await release(left);
    if (done) return { saved, started: false, unfinished: left };
    if (failed !== undefined && stuck.length > 0) {
      throw stuckError(run, app, failed.error.message, left, {
        since: left.filter((each) => !earlier.includes(each)),
        ...(game === undefined ? {} : { game: { starts, start: game.commands.start } }),
      });
    }
    const error = failed?.error ?? unexpected;
    throw new OpsCrewError(
      error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
      deps.redactor.redact(errorMessage(error)),
      { hint: leftText(run, app, left, game?.commands.start), cause: error },
    );
  }
  // Its data is whole again: the game first, while the hold still keeps a deploy out.
  const notStarted = game !== undefined && starts ? await startNativeGame(run, game) : undefined;
  if (game !== undefined && !starts) await releaseNativeGame(run, game);
  const resumed = await release([]);
  if (resumed.exitCode !== 0) {
    const said = scriptSaid(resumed, deps.redactor.redact);
    const message = `OpsCrew could not ${native ? "let the deploys through again" : "start the app again and let its requests through"} ${app.where} (exit code ${resumed.exitCode})${said === "" ? "" : `: ${said}`}.`;
    const first =
      failed?.error ?? (unexpected instanceof Error ? unexpected : undefined) ?? notStarted;
    if (notStarted !== undefined && first !== notStarted) {
      deps.reporter.warn(`${notStarted.message} ${notStarted.hint ?? ""}`);
    }
    throw new OpsCrewError(
      first instanceof OpsCrewError ? first.code : "COMMAND_FAILED",
      first === undefined ? message : `${first.message} ${message}`,
      {
        hint: `${native ? "Do that" : "Start it"} as the deploy user in the app's folder there with \`${resumeCommand(run)}\` (${run.plan.app.name}'s runbook has the SSH command), then run \`opscrew status${flags}\`.`,
      },
    );
  }
  if (unexpected !== undefined) {
    if (notStarted !== undefined) {
      deps.reporter.warn(`${notStarted.message} ${notStarted.hint ?? ""}`);
    }
    throw unexpected;
  }
  if (failed !== undefined && notStarted !== undefined) {
    throw new OpsCrewError(failed.error.code, `${failed.error.message} ${notStarted.message}`, {
      hint: notStarted.hint ?? "",
      cause: failed.error,
    });
  }
  if (failed !== undefined) throw failed.error;
  if (notStarted !== undefined) {
    throw new OpsCrewError(
      notStarted.code,
      `OpsCrew restored the snapshot ${id}, and deploys go through again. ${notStarted.message}`,
      { hint: notStarted.hint ?? "", cause: notStarted },
    );
  }
  return { saved, started: starts, unfinished: [] };
}

/**
 * `opscrew restore <id>` on the environment `deps` belong to: refused while a deploy or a move
 * runs, for a snapshot it doesn't have, one of another version (unless `--allow-other-version`), a
 * stop-only service whose image changed, and when the approval is not given; otherwise restores it
 * where its data lives.
 * @throws OpsCrewError `INVALID_INPUT` for an id that isn't letters and digits or a wrong `--only`,
 * `PHASE_PRECONDITION` for each refusal, `CREDENTIALS_MISSING` without the bucket's key,
 * `SECRETS_KEY_REJECTED` for another age key, `APPROVAL_REFUSED`, and `COMMAND_FAILED` when a
 * restore fails (its data put back as it was).
 */
export async function restoreSnapshot(
  deps: PhaseDeps,
  id: string,
  options: RestoreSnapshotOptions = {},
): Promise<RestoredSnapshot> {
  const services = options.services ?? {};
  const run = await snapshotRun(deps, services, "restore");
  await requireNoUnmigratedRuntimeSwitch(deps, run.plan, `opscrew restore${run.flags}`, {
    flags: run.flags,
  });
  if (run.plan.target.provider === "hosting") return restoreHostingSnapshot(run, id, options);
  refusePortainerSwarmManualSnapshot(run.plan, "restore a snapshot", run.flags);
  hideIdentity(run, options.identity);
  if (snapshotsAtCloud(run)) return restoreFromCloud(run, id, options);
  if (options.files === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--files is for an app on AWS, Azure or Google Cloud. Elsewhere a snapshot has the app's kept folder in it. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew restore ${id}${run.flags}\` without it.` },
    );
  }
  requireSnapshotId(id);
  const target = snapshotTarget(run);
  if (target === "servers" && hasRemoteAppCopies(run.plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${run.environment} runs app copies on ${listText(appCopies(run.plan).map((copy) => copy.server))}, which would keep serving and writing to the database while OpsCrew restores it. Restoring a snapshot in place with remote copies is not supported yet. ${NOTHING_CHANGED}`,
      {
        hint: `Scale back to one server (remove app.servers${createdCopies(run.plan).length === 0 ? "" : `, ${ON_DEMAND_FIELDS}`} and worker servers in opscrew/plan.yaml and run \`opscrew provision${run.flags}\`) before running \`opscrew restore ${id}${run.flags}\`.`,
      },
    );
  }
  if (target === "servers") {
    await requireNoLeftPool(run.deps, run.plan, {
      why: "it doesn't restore a snapshot: copies there would keep writing to the database",
      again: `opscrew restore ${id}${run.flags}`,
    });
  }
  if (target === "cluster") return restoreInCluster(run, services, id, options);
  if (options.from === "offsite") requireOffsite(run, id, options);
  await requireNoDeployOrMove(run, "restore a snapshot");
  if (run.plan.mailServer !== undefined) {
    return restoreMailServer(run, run.plan.mailServer, services, id, options);
  }
  if (isOwnSwarmPlan(run.plan)) return restoreOnOwnSwarm(run, id, options);
  if (target === "portainer") return restoreInPortainer(run, services, id, options);
  return restoreOnHosts(run, services, id, options, target === "computer");
}

/**
 * `opscrew restore --undo`: ends a restore at a cloud or in a Kubernetes cluster that was cut. On a server, in Portainer and on a hosting account a restore undoes itself when it fails.
 * @throws OpsCrewError `PHASE_PRECONDITION` elsewhere, and as {@link undoAtCloud} and {@link undoInCluster} say.
 */
export async function undoRestore(
  deps: PhaseDeps,
  options: Pick<RestoreSnapshotOptions, "services"> = {},
): Promise<UndoneRestore> {
  const services = options.services ?? {};
  const run = await snapshotRun(deps, services, "restore");
  if (snapshotsAtCloud(run)) return undoAtCloud(run);
  if (snapshotTarget(run) === "cluster") return undoInCluster(run, services);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Only a restore on AWS, Azure or Google Cloud, or in a Kubernetes cluster, is undone with --undo. ${NOTHING_CHANGED}`,
    {
      hint: `Elsewhere a restore takes a snapshot of the data first and names it: \`opscrew restore <its id>${run.flags}\` puts that back.`,
    },
  );
}
