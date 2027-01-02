/**
 * Who else holds the app before a restore stops it (feature 100, ADR 0042's "one hold"): a
 * rotation, a move or a promotion is changing the app's data or settings, and a restore that took
 * its hold over would start the app in the middle of that and then remove the hold. Read here too,
 * since a server may still have a `snapshot.sh` that doesn't know every holder.
 */
import { HOLD_FILE, holdTest, OpsCrewError, parseHold } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { APP_SERVER } from "@opscrew/plan-schema";
import { failureReason } from "../destroy/deletion";
import { NOTHING_CHANGED } from "../promote/shared";
import { serverWords } from "../shared";
import { promoteWindowText, readableDeployPause } from "../shared/deploy-pause";
import { holdWords } from "../shared/hold-unit";
import { hostFailure, READ_TIMEOUT_MS, type ScriptHost, serverHost } from "./hosts";
import type { SnapshotRun } from "./run";

/** True when `text`, what {@link HOLD_FILE} says (`undefined` without one), is someone else's hold. */
function isOther(text: string | undefined): text is string {
  return text !== undefined && parseHold(text).by !== "restore";
}

/**
 * Refuses while `text`, what {@link HOLD_FILE} says (`undefined` without one), is anyone's hold but
 * a restore's, whose own next run goes on with it.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming who holds the app and the command that ends it.
 */
export async function refuseOtherHold(
  run: Pick<SnapshotRun, "deps" | "flags">,
  text: string | undefined,
): Promise<void> {
  if (!isOther(text)) return;
  const { who, end } = await holdWords(run.deps, parseHold(text), run.flags);
  throw new OpsCrewError("PHASE_PRECONDITION", `${who} holds the app. ${NOTHING_CHANGED}`, {
    hint: end,
  });
}

/** What {@link HOLD_FILE} says, and when it was last written (`20261107T120000Z`), if it is known. */
export interface ReadHold {
  text: string;
  since?: string;
}

/** Everything {@link HOLD_FILE} says on `app`, or `undefined` when nothing holds the app. */
export async function readHold(run: SnapshotRun, app: ScriptHost): Promise<string | undefined> {
  return (await readHoldFile(run, app))?.text;
}

/** {@link readHold} with the time of the hold. */
export async function readHoldFile(
  run: SnapshotRun,
  app: ScriptHost,
): Promise<ReadHold | undefined> {
  const read = await app.run(
    `if ${holdTest()}; then echo "since $(date -u -r ${HOLD_FILE} +%Y%m%dT%H%M%SZ 2> /dev/null)"; echo "held $(cat ${HOLD_FILE})"; fi`,
    READ_TIMEOUT_MS,
  );
  if (read.exitCode !== 0 || read.timedOut === true) {
    throw hostFailure(run, app, read, "see whether something else holds the app");
  }
  const text = /^held ?([\s\S]*)$/m.exec(read.stdout)?.[1]?.trim();
  if (text === undefined) return undefined;
  const since = /^since (\d{8}T\d{6}Z)$/m.exec(read.stdout)?.[1];
  return { text, ...(since === undefined ? {} : { since }) };
}

/** {@link refuseOtherHold} on what the app's server (`app`), or this computer, says now. */
export async function requireNoOtherHold(run: SnapshotRun, app: ScriptHost): Promise<void> {
  await refuseOtherHold(run, await readHold(run, app));
}

/**
 * Refuses to rebuild `server` from a whole-server snapshot in the middle of another change (feature
 * 100): while a move or a promotion pauses the app's deploys, or anything but a restore, or this
 * restore's own rotation (`own`, its hash), holds the app there or on the app's server. That server
 * may be dead, which the rebuild repairs, so one that doesn't answer refuses nothing: a warning
 * says that its hold couldn't be read, once for each server in `unread`.
 * @throws OpsCrewError `PHASE_PRECONDITION` saying whose it is and what ends it.
 */
export async function requireNoOtherChange(
  run: SnapshotRun,
  /** `undefined` for a repository elsewhere, whose deploys OpsCrew never pauses. */
  github: Parameters<typeof readableDeployPause>[0] | undefined,
  o: { server: string; own: string; again: string; unread: Set<string> },
): Promise<void> {
  const { deps, plan, flags } = run;
  const key = checkEnvironmentKey(plan);
  const pause = github === undefined ? undefined : await readableDeployPause(github, plan);
  if (pause?.reason === "move" || pause?.reason === "promote") {
    const what = pause.reason === "move" ? "a move's maintenance window" : promoteWindowText(flags);
    const end =
      pause.reason === "move"
        ? "Let the move finish"
        : `Finish the promotion with \`opscrew db promote${flags}\`, then run \`opscrew provision${flags}\``;
    const risk =
      pause.reason === "move"
        ? "a deploy can then start the app in the middle of the move, before all its data is copied"
        : `until ${plan.cicd.branch} holds the promoted files, a deploy can start the database's old primary again`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${key} are paused since ${pause.since} for ${what}, so OpsCrew does not restore a server from an older snapshot now. ${NOTHING_CHANGED}`,
      {
        hint: `${end}, then run \`${o.again}\` again. If that can't end any more, for example because this server is gone, remove ${key} from ${DEPLOY_PAUSED_VARIABLE} in the repository's Settings → Secrets and variables → Actions → Variables first: ${risk}.`,
      },
    );
  }
  for (const server of new Set([o.server, APP_SERVER])) {
    let text: string | undefined;
    try {
      text = await readHold(run, await serverHost(run, server));
    } catch (error) {
      if (!o.unread.has(server)) {
        o.unread.add(server);
        deps.reporter.warn(
          deps.redactor.redact(
            `OpsCrew could not read on ${serverWords(server)} whether something else holds the app (${failureReason(error)}), so make sure that no rotation, move or promotion is at work there. The restore goes on: it may be what repairs that server.`,
          ),
        );
      }
      continue;
    }
    const hold = text === undefined ? undefined : parseHold(text);
    if (hold?.by === "rotation" && hold.id === o.own) continue;
    await refuseOtherHold(run, text);
  }
}

/** True when the app's hold, if any, is a restore's; false too when it can't be read. */
export async function restoreMayResume(run: SnapshotRun, app: ScriptHost): Promise<boolean> {
  return readHold(run, app).then(
    (text) => !isOther(text),
    () => false,
  );
}
