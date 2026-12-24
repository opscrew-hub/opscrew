/**
 * A lost server's data, back on the new one from its copy off the server (feature 105, plan 2.4 to
 * 2.6). It takes the place of the maintenance window, after the new side's first deploy, which
 * brought up only the app's services (the move's marker says `waiting`):
 * - the copy is read again and must be the one the user approved, by the SHA-256 of its record;
 * - it is opened on this computer and streamed to the new server, which never gets the key;
 * - the app's hold keeps every deploy out, then each part is restored by the server's own
 *   `snapshot.sh restore`, and a service whose password changed since gets today's again;
 * - only then may the app start: the marker says `copied`, and a deploy runs the release command
 *   and the app on that data.
 * A run that broke off leaves the app off, and the next one restores from the start.
 * {@link RestoreRecord} on this computer says how far it got; a failed start doesn't restore again.
 * Until the data is back, the user may take another copy or start a part empty
 * ({@link changeSources}).
 */
import {
  canonicalJson,
  HOLD_FILE,
  listText,
  OpsCrewError,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import { MOVE_COPIED, MOVE_WAITING, snapshotParts } from "@opscrew/iac-templates";
import { APP_SERVER, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { commandFlags } from "../environments/choice";
import { waitForDeploys } from "../shared/deploy-pause";
import { codeOf, hintOf, reasonOf } from "../shared/errors";
import {
  deployHost,
  hostFailure,
  READ_TIMEOUT_MS,
  type ScriptHost,
  scriptCommand,
} from "../snapshot/hosts";
import { requireNoOtherHold } from "../snapshot/other-hold";
import { reloginOn, restoreOn } from "../snapshot/restore";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { bucketAbout, copyToServer, hideIdentity, offsiteNoun } from "../snapshot/restore-offsite";
import type { SnapshotRun } from "../snapshot/run";
import { SERVER_SNAPSHOTS } from "../snapshot/store";
import {
  LOST_FLAG,
  LOST_NAME,
  lostParts,
  NOTHING,
  partWords,
  refused,
  SERVER_LOST_TITLE,
} from "./lost-refusals";
import {
  dataLines,
  forgetRestoreRecord,
  type LostCopy,
  type LostData,
  lostBucket,
  lostCopy,
  lostData,
  lostRun,
  newRestoreRecord,
  ownerOf,
  type RestoreRecord,
  readRestoreRecord,
  writeRestoreRecord,
} from "./lost-source";
import { auditMove, auditStep, type MoveSession, moveOf, saveMove } from "./session";
import { moveSide, sideWords } from "./sides";
import { emptyPostgres } from "./sides/postgres";
import type { MoveSide } from "./sides/types";
import { forgetDeployed } from "./steps";
import { FINISH_COMMAND, RUN_COMMAND } from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";
import {
  audited,
  copiesData,
  emptyArchive,
  postgresOn,
  quietly,
  startOnData,
  stepBefore,
  withoutAddresses,
} from "./window";

/** The option every run needs until the data is back. */
const KEY_FLAG = "--key-file <file>";

/** Puts the app's hold in place, as a restore's: every deploy stops at it, and no app starts. */
const HOLD = `(umask 077 && mkdir -p ${SERVER_SNAPSHOTS} && : > ${HOLD_FILE})`;
/** Ends a restore's hold, and nobody else's. */
const UNHOLD = `if [ -f ${HOLD_FILE} ]; then h="$(head -n 1 ${HOLD_FILE})"; if [ -z "$h" ] || [ "$h" = restore ]; then rm -f ${HOLD_FILE}; fi; fi`;

/** Ends this run's own hold, which is empty, and no other command's. */
const DROP_HOLD = `[ -s ${HOLD_FILE} ] || rm -f ${HOLD_FILE}`;
/** Whether the app waits for its data: `none` without the marker, `copied` once it may start. */
const READ_MARKER = `cat ${MOVE_WAITING} 2> /dev/null || echo none`;

/** Another run started the app on its data meanwhile: this one must not write over it. */
class StartedMeanwhile extends OpsCrewError {}

/**
 * The snapshot's parts an earlier run may have begun to put back on the new server. Without this
 * computer's record another one may have begun with any of them, once the services are there.
 */
function begunParts(
  { plan }: Pick<MoveSession, "plan">,
  record: RestoreRecord | undefined,
): string[] {
  if (record !== undefined) return record.begun;
  if (plan.retarget === undefined || stepBefore(plan.retarget.step, "deployed")) return [];
  return snapshotParts(plan, APP_SERVER)
    .filter((part) => ownerOf(part) !== undefined)
    .map((part) => part.name);
}

const flagsOf = ({ deps }: Pick<MoveSession, "deps">): Promise<string> =>
  commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);

/**
 * Stops on `--restore` or `--key-file` where no server is lost: a move copies its data itself.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export function requireRestoreOptions(
  options: Pick<RetargetOptions, "restore" | "identity">,
  lost: boolean,
): void {
  if (lost || (options.restore === undefined && options.identity === undefined)) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${options.restore === undefined ? "--key-file" : "--restore"} brings back the data of a server that is lost, so it needs ${LOST_FLAG}. ${NOTHING}`,
    {
      hint: `A move copies the data from the old server itself. If that server is gone for good, start the move with \`${RUN_COMMAND} --to <target> ${LOST_FLAG}\`.`,
    },
  );
}

/** The approval of data that comes from elsewhere than the user approved so far. */
async function approveSources(
  session: MoveSession,
  data: LostData,
  input: { why: string; flags: string },
): Promise<void> {
  const { deps, plan } = session;
  const { why, flags } = input;
  const details = [why, "", ...dataLines(plan, data, flags)].join("\n");
  const hash = sha256Hex(
    canonicalJson({
      environment: deps.paths.environment,
      move: moveOf(session).startedAt,
      empty: data.empty,
      details,
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${SERVER_LOST_TITLE} choose where ${plan.app.name}'s data comes back from`,
    details,
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: LOST_NAME,
  });
  if (!approval.approved) {
    const again = [
      `${RUN_COMMAND}${flags}`,
      ...data.empty.map((part) => `--empty ${part}`),
      ...(data.copy === undefined ? [] : [`--restore ${data.copy.id}`, KEY_FLAG]),
    ].join(" ");
    throw typedApprovalRefused(
      "The data was not brought back",
      approval.reason,
      again,
      LOST_NAME,
      hash,
    );
  }
  if (session.approve === hash) session.approve = undefined;
  await auditMove(session, {
    kind: "phase",
    action: "retarget data source",
    decision: "approved",
    detail:
      data.copy === undefined
        ? `every part starts empty: ${data.empty.join(", ")}`
        : `the data comes back from the copy ${data.copy.id} (record ${data.copy.sha256})${data.empty.length === 0 ? "" : `, starting empty: ${data.empty.join(", ")}`}`,
  });
}

/**
 * `--restore` or `--empty` on a later run of a move off a lost server: until the data is back, it
 * comes from there instead, once the user approved it. A copy that breaks the app would otherwise
 * end the move for good, as there is nothing to go back to.
 */
export async function changeSources(
  session: MoveSession,
  options: Pick<RetargetOptions, "empty" | "restore" | "nameEmpty">,
  flags: string,
): Promise<void> {
  const { deps, plan, services } = session;
  const move = moveOf(session);
  if (move.lost === undefined) return;
  const more = (options.empty ?? []).filter((part) => !move.empty.includes(part));
  const other = options.restore !== undefined && options.restore !== move.lost.restore;
  if (more.length === 0 && !other) return;
  const { name } = plan.app;
  if (!stepBefore(move.step, "migrated")) {
    throw refused(
      `${name}'s data is on the new server already, and the app started with it.`,
      `Run \`${RUN_COMMAND}${flags}\` to go on. After \`${FINISH_COMMAND}${flags}\` you can put a copy back with \`opscrew restore <id> --from offsite ${KEY_FLAG}${flags}\`.`,
    );
  }
  if (move.lost.restore === undefined) {
    if (!other) {
      deps.reporter.warn(`--empty changes nothing: each part starts empty already.`);
      return;
    }
    throw refused(
      `This move started with every part empty, so ${name} may already run with new data on the new server.`,
      `Run \`${RUN_COMMAND}${flags}\` to go on. After \`${FINISH_COMMAND}${flags}\` you can put the copy back with \`opscrew restore ${options.restore} --from offsite ${KEY_FLAG}${flags}\`.`,
    );
  }
  const empty = [...move.empty, ...more];
  const restore = options.restore ?? move.lost.restore;
  const all = lostParts(plan).every((part) => empty.includes(part));
  const data = await lostData(
    deps,
    plan,
    services,
    {
      empty,
      ...(all && !other ? {} : { restore }),
      ...(session.identity === undefined ? {} : { identity: session.identity }),
      ...(options.nameEmpty === undefined ? {} : { nameEmpty: options.nameEmpty }),
      to: plan.target.provider,
      again: ({ empty: named = more, more: rest = "" }) =>
        [
          `${RUN_COMMAND}${flags}`,
          ...named.map((part) => `--empty ${part}`),
          ...(other && !lostParts(plan).every((part) => named.includes(part))
            ? [`--restore ${restore}`]
            : []),
        ].join(" ") + rest,
    },
    flags,
  );
  const before = await readRestoreRecord(session);
  const versions =
    !stepBefore(move.step, "deployed") &&
    data.copy !== undefined &&
    before?.copy !== undefined &&
    before.copy.version !== data.copy.version
      ? ` The version of ${name} that is on the new server already stays there, and this copy was made with another one: its release command runs on the copy's data.`
      : "";
  await approveSources(session, data, {
    flags,
    why: `You take ${name}'s data from elsewhere than you approved before. What an earlier run already put back on the new server is replaced.${versions}`,
  });
  await recordSources(session, data);
}

/** Records the approved `data`, so that a run that breaks off in between restores nothing else. */
async function recordSources(session: MoveSession, data: LostData): Promise<void> {
  const { deps } = session;
  const move = moveOf(session);
  if (move.lost === undefined) return;
  const before = await readRestoreRecord(session);
  if (before?.restored === true) await writeRestoreRecord(deps, { ...before, restored: false });
  const { restore: _before, ...lost } = move.lost;
  await saveMove(session, {
    ...move,
    empty: data.empty,
    lost: data.copy === undefined ? lost : { ...lost, restore: data.copy.id },
  });
  const { startedAt } = move;
  // Every part starts empty after all, and nothing was put back: an ordinary first deploy.
  if (
    data.copy === undefined &&
    stepBefore(move.step, "deployed") &&
    (before?.begun ?? []).length === 0
  ) {
    await forgetRestoreRecord(deps);
    // One that ran already, held for the data, started no app: it runs again.
    await forgetDeployed(session);
    return;
  }
  const record: RestoreRecord =
    data.copy === undefined
      ? { startedAt, begun: [], restored: false, ran: false }
      : newRestoreRecord(startedAt, data.copy);
  await writeRestoreRecord(deps, {
    ...record,
    begun: begunParts(session, before),
    ran: before?.ran ?? false,
  });
}

/** The restore's own view of the move: the new server's shell, and the snapshot commands' run. */
interface Restoring {
  session: MoveSession;
  fresh: MoveSide;
  host: ScriptHost;
  run: SnapshotRun;
  /** The new server in words. */
  words: string;
  flags: string;
}

/** Runs `command` in the app's folder on the new server; a failure says it could not do `what`. */
async function onHost(ctx: Restoring, command: string, what: string): Promise<string> {
  const result = await ctx.host.run(command, READ_TIMEOUT_MS);
  if (result.exitCode !== 0 || result.timedOut === true) {
    throw hostFailure(ctx.run, ctx.host, result, what);
  }
  return result.stdout;
}

/**
 * Brings a lost server's data back and starts the app on it, for a move at step `deployed`; the
 * step is `migrated` afterwards. Returns a stop without the key, or `undefined` once done, or when
 * the move has nothing to bring back.
 */
export async function restoreLost(session: MoveSession): Promise<RetargetResult | undefined> {
  const { deps, plan, services } = session;
  const record = await readRestoreRecord(session);
  const id = moveOf(session).lost?.restore;
  const fresh = moveSide(session, "new");
  const words = sideWords(plan.target, "new");
  const nothing = record === undefined && !copiesData(plan);
  if (fresh.shell === undefined || fresh.deployed === undefined) {
    if (nothing) return undefined;
    throw new Error("A lost server's data goes to a server.");
  }
  const flags = await flagsOf(session);
  const run = lostRun(deps, plan, services, flags);
  const host = deployHost(plan, await fresh.shell(session), words);
  const ctx: Restoring = { session, fresh, host, run, words, flags };
  const marker = await readMarker(ctx);
  // The first deploy started the app already, on parts that all start empty. One that still waits
  // was held for a copy, and another computer changed that since.
  if (nothing && marker !== "") return undefined;
  const { image } = await fresh.deployed(session);
  if (image === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't tell which version of ${plan.app.name} the deploy put on ${words} (its .env in the app's folder names no image by digest), so it did not start to bring the data back. The app stays off.`,
      {
        hint: `Run the deploy workflow on ${plan.cicd.branch} (the deploy secrets point to ${words}), then run \`${RUN_COMMAND}${flags} ${KEY_FLAG}\` again.`,
      },
    );
  }
  // Without this computer's record (another computer ran the restore) the marker says it.
  const back =
    record === undefined ? marker === MOVE_COPIED : record.restored && record.copy?.id === id;
  if (!back) {
    if (id !== undefined && session.identity === undefined) return keyStop(session, id, words);
    const source = id === undefined ? undefined : await approvedCopy(ctx, record, id);
    // What a failed start left running stops first; until the end no deploy starts the app.
    if (marker === MOVE_COPIED || marker === "none") {
      await audited(session, "hold the app for its data", words, async () =>
        fresh.markMove?.(session, "waiting"),
      );
      await audited(session, "stop app", words, () => fresh.stopApp(session));
    }
    await bringBack(ctx, source);
  } else {
    await onHost(ctx, UNHOLD, "end the restore's hold on the app");
  }
  const now = await readRestoreRecord(session);
  if (now !== undefined && !now.ran) await writeRestoreRecord(deps, { ...now, ran: true });
  await startOnData(session, { fresh, image, detail: "on the data brought back" });
  await saveMove(session, { ...moveOf(session), step: "migrated" });
  await auditStep(session, "migrated", `the app runs on its data on ${words}`);
  await forgetRestoreRecord(deps);
  deps.reporter.success(
    `${plan.app.name} runs on ${words} with its data; its users reach it once its web server starts.`,
  );
  return undefined;
}

const readMarker = async (ctx: Restoring): Promise<string> =>
  (await onHost(ctx, READ_MARKER, "read whether the app waits for its data")).trim();

/** Stops before this run writes to data on which another one started the app meanwhile. */
async function requireStillWaits(ctx: Restoring): Promise<void> {
  if ((await readMarker(ctx)) === "") return;
  const { session, words, flags } = ctx;
  throw new StartedMeanwhile(
    "PHASE_PRECONDITION",
    `Another OpsCrew command started ${session.plan.app.name} on ${words} on its data meanwhile, so this one stopped before it wrote over that.`,
    { hint: `Run \`${RUN_COMMAND}${flags}\` to go on from where the other one is.` },
  );
}

/** The stop of a run without the key: nothing failed, and the app stays off. */
function keyStop(session: MoveSession, id: string, words: string): RetargetResult {
  const { name } = session.plan.app;
  return {
    step: moveOf(session).step,
    done: false,
    next: [
      `${name}'s data isn't back yet, so the app stays off on ${words}. OpsCrew needs your age key to open the copy ${id}.`,
      `Run \`${RUN_COMMAND} ${KEY_FLAG}\` with the key's file, the one \`--key-out\` wrote. The key stays on this computer.`,
    ],
  };
}

/** Every part back from the approved copy, or emptied, under the app's hold (none half-way). */
async function bringBack(
  ctx: Restoring,
  source: Awaited<ReturnType<typeof approvedCopy>> | undefined,
): Promise<void> {
  const { session, host, run, words, flags } = ctx;
  const { deps, plan, services } = session;
  const move = moveOf(session);
  const copy = source?.copy;
  let record =
    (await readRestoreRecord(session)) ??
    ({
      startedAt: move.startedAt,
      begun: begunParts(session, undefined),
      restored: false,
      ran: false,
    } as RestoreRecord);
  const save = async (change: Partial<RestoreRecord>) => {
    record = { ...record, ...change };
    await writeRestoreRecord(deps, record);
  };
  await waitForDeploys(deps, session.github, plan, services, {
    outcome: `OpsCrew did not start to bring the data back. The app stays off on ${words}.`,
    hint: `Wait until it ended, or cancel it in the repository's Actions tab, then run \`${RUN_COMMAND}${flags} ${KEY_FLAG}\` again.`,
  });
  await requireNoOtherHold(run, host);
  try {
    await onHost(ctx, HOLD, "hold the app for its restore");
    // What an earlier run began to put back and no longer comes back starts empty.
    const parts = copy?.parts.flatMap((each) => each.parts) ?? [];
    const names = parts.map((part) => part.name);
    const left = record.begun.filter((part) => !names.includes(part));
    if (left.length > 0) {
      await requireStillWaits(ctx);
      await emptyParts(ctx, left);
      await save({ begun: record.begun.filter((part) => names.includes(part)) });
    }
    if (source !== undefined && copy !== undefined) {
      const { bucket, identity } = source;
      if (!(await alreadyThere(ctx, copy))) {
        deps.reporter.step(
          `Copying ${copy.id} from the off-server ${offsiteNoun(plan)} to ${words}`,
        );
        await copyToServer(
          run,
          {},
          bucket,
          identity,
          host,
          { id: copy.id, server: APP_SERVER, record: copy.record },
          () => ctx.fresh.docker(session),
        );
        await auditMove(session, {
          kind: "remote-exec",
          action: "put a copy of the data on the server",
          target: words,
          decision: "approved",
          detail: `${copy.id} (record ${copy.sha256})`,
        });
      }
      for (const part of parts) {
        await requireStillWaits(ctx);
        await save({ begun: [...new Set([...record.begun, part.name])] });
        await restorePart(ctx, copy, part.name, record.ran);
      }
    }
    await save({ restored: true });
    await onHost(ctx, UNHOLD, "end the restore's hold on the app");
    if (copy !== undefined) {
      deps.reporter.success(
        `Brought ${listText(copy.parts.map(({ owner }) => partWords(owner)))} back on ${words}, as at ${formatUtc(copy.taken)}.`,
      );
    }
  } catch (error) {
    const clean = await withoutAddresses(session);
    if (error instanceof StartedMeanwhile) {
      await quietly(session, clean, `end the restore's hold on ${words}`, async () => {
        await onHost(ctx, DROP_HOLD, "end it");
      });
      throw error;
    }
    // The marker keeps the app off, so nothing is lost by ending the hold. A hold that stays is
    // the next run's to take over.
    await quietly(session, clean, `end the restore's hold on ${words}`, async () => {
      await onHost(ctx, UNHOLD, "end it");
    });
    throw notBack(ctx, error, clean, copy);
  }
}

/** The error of a restore that broke off: the app stays off, and each way on. */
function notBack(
  ctx: Restoring,
  error: unknown,
  clean: (text: string) => string,
  copy: LostCopy | undefined,
): OpsCrewError {
  const { session, words, flags } = ctx;
  const { redactor } = session.deps;
  const { name } = session.plan.app;
  const said = (text: string) =>
    redactor.redact(clean(text)).replaceAll("opscrew restore again", "opscrew retarget again");
  const cause = said(reasonOf(error)).replace(/\.?$/, ".");
  const hint = said(hintOf(error)).trim();
  const first = hint === "" || /[.!?]$/.test(hint) ? hint : `${hint}.`;
  return new OpsCrewError(
    codeOf(error),
    `${upperFirst(cause)} ${name} stays off on ${words}: it never starts on part of its data.`,
    {
      hint: [
        first,
        copy === undefined
          ? `Then run \`${RUN_COMMAND}${flags}\` again.`
          : `Then run \`${RUN_COMMAND}${flags} ${KEY_FLAG}\` again: it restores from the start. For another copy, add \`--restore <id>\`. To start a part without its data, add \`--empty <name>\` (${listText(copy.parts.map(({ owner }) => owner))}).`,
      ]
        .filter((line) => line !== "")
        .join(" "),
    },
  );
}

/**
 * The copy `id`, read again from the bucket: the one the user approved, by its record's SHA-256.
 * One this computer doesn't know (another computer started the move), or whose record changed, is
 * approved anew first.
 */
async function approvedCopy(ctx: Restoring, before: RestoreRecord | undefined, id: string) {
  const { session, run, flags } = ctx;
  const { deps, plan, services } = session;
  const { empty } = moveOf(session);
  const identity = session.identity ?? "";
  hideIdentity(run, identity);
  deps.reporter.step(`Reading the copy ${id} in the off-server ${offsiteNoun(plan)}`);
  if (snapshotOffsiteOf(plan) === undefined) {
    throw refused(
      `opscrew/plan.yaml no longer says where the copies off the server are (snapshots.offsite), so OpsCrew can't read the copy ${id}.`,
      "Put snapshots.offsite back as it was, then run the same command again.",
    );
  }
  const bucket = await lostBucket(run, services, `${RUN_COMMAND}${flags} ${KEY_FLAG}`);
  const record = await bucketAbout(run, bucket, identity, id, APP_SERVER);
  const { copy, why } = await lostCopy(run, record, empty);
  const back = copy.parts.map(({ owner }) => owner);
  const lacks = lostParts(plan).filter((part) => !empty.includes(part) && !back.includes(part));
  if (lacks.length > 0) {
    throw refused(
      `The copy ${id} can't bring back ${listText(lacks.map((part) => `${partWords(part)}${why.has(part) ? ` (${why.get(part)})` : ""}`))}.`,
      `Take another copy (\`${RUN_COMMAND}${flags} --restore <id> ${KEY_FLAG}\`), or start without that data: add ${lacks.map((part) => `\`--empty ${part}\``).join(" ")}.`,
    );
  }
  if (before?.copy?.id !== id || before.copy.sha256 !== copy.sha256) {
    const data: LostData = { empty: [...empty], copy };
    await approveSources(session, data, {
      flags,
      why:
        before?.copy?.id === id
          ? `The record of the copy ${id} changed since you approved it.`
          : `This computer has no record that you approved the copy ${id}: another computer may have started this move.`,
    });
    await recordSources(session, data);
  }
  return { copy, bucket, identity };
}

/** True when an earlier run put this very copy on the server; another one of its name goes. */
async function alreadyThere(ctx: Restoring, copy: LostCopy): Promise<boolean> {
  const folder = `${SERVER_SNAPSHOTS}/${copy.id}`;
  const about = (
    await onHost(
      ctx,
      `cat ${folder}/about.json 2> /dev/null || :`,
      "look for the copy an earlier run put there",
    )
  ).trim();
  if (about === "") return false;
  if (sha256Hex(about) === copy.sha256) return true;
  await onHost(ctx, `rm -rf ${folder}`, `remove an earlier copy ${copy.id}`);
  return false;
}

/** One part back from the copy on the server, with today's password when it was rotated since. */
async function restorePart(
  ctx: Restoring,
  copy: LostCopy,
  part: string,
  ran: boolean,
): Promise<void> {
  const { session, host, run, words } = ctx;
  session.deps.reporter.step(`Bringing ${part} back on ${words}`);
  const relogins = copy.relogins.filter(({ service }) => service === part);
  const outcome = await restoreOn(run, host, {
    id: copy.id,
    only: part,
    parts: [part],
    action: "restore a snapshot",
    noWait: relogins.map(({ service }) => service),
  });
  // The script's own copy of what was there: nothing, or part of an earlier try. It stays when the
  // app ran there meanwhile.
  if (outcome.saved !== undefined && !ran) {
    await host
      .run(scriptCommand(["delete", outcome.saved]), READ_TIMEOUT_MS)
      .catch(() => undefined);
  }
  if (outcome.state === "stuck") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Bringing ${part} back broke off on ${words}, so its data there is not whole.`,
      {
        hint: `Check that the server is on and has free disk (the output is in ${SERVER_SNAPSHOTS} in the app's folder there).`,
      },
    );
  }
  const failed = outcome.error ?? (await reloginOn(run, host, copy.id, relogins));
  if (failed !== undefined) throw failed;
}

/** Empties what an earlier run put back of `parts`, whose data no longer comes from a copy. */
async function emptyParts(ctx: Restoring, parts: readonly string[]): Promise<void> {
  const { session, fresh, words } = ctx;
  const { plan } = session;
  const services = new Map(plan.services.map((service) => [service.name, service.kind]));
  // The app's own files are emptied together: a copy that has some of them puts those back after.
  const owners = new Set(parts.map((part) => (services.has(part) ? part : "app")));
  const mounts = await fresh.volumes(session);
  const docker = await fresh.docker(session);
  try {
    for (const owner of owners) {
      await audited(session, `empty ${owner}`, words, async () => {
        if (services.get(owner) === "postgres") {
          await emptyPostgres(docker, await postgresOn(session, fresh, owner));
          return;
        }
        const stops = owner === "app" ? [] : [owner];
        if (stops.length > 0) await fresh.stopServices(session, stops);
        for (const mount of mounts.filter((each) => each.owner === owner)) {
          await docker.carrier.writeVolume(mount.source, emptyArchive());
        }
        if (stops.length > 0) await fresh.startServices(session, stops);
      });
    }
  } finally {
    await docker.close();
  }
}
