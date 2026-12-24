/**
 * What a promotion that stopped part way left (feature 100, ADR 0042's "one hold"): the app held on
 * its servers and its deploys paused. While the old primary still runs as before, the promotion can
 * end without being finished: `opscrew db promote` offers that, behind an approval of its own, once
 * its plan was not approved. Once OpsCrew began to stop the old primary, only finishing the
 * promotion ends it.
 *
 * Another run may be at work on another computer, on this database or another, so everything is
 * read again right before it is ended, and only what this run began, or what the user approved
 * ending, goes: a hold or a pause that began at another time, or names another database or none, stays.
 */

import { STOPPED_MARKER } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, HOLD_FILE, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { workflowBranch } from "../environments/branches";
import type { MoveShell } from "../move/shells";
import type { GitHubSetup } from "../provision/credentials";
import { serverWords } from "../shared";
import { type Holder, heldSince } from "../shared/app-hold";
import { clearDeployPause, type DeployPause, deployPauseOf } from "../shared/deploy-pause";
import { restartPolicy } from "./commands";
import { branchPlanText, whyStayPaused } from "./stay-paused";

/** A hold an earlier run left: where, and when it began. */
export interface LeftHold {
  server: string;
  since: string;
}

/** What an earlier run of the same promotion left. */
export interface LeftPromotion {
  /** The holds of the app it left. */
  holds: LeftHold[];
  /** The servers that didn't say whether it left one there. */
  unread: string[];
  /** The old primary runs as before, so the promotion can end without being finished. */
  endable: boolean;
}

/** What {@link leftPromotion} finds. */
export interface Leftovers {
  /** What an earlier run left; absent when none stopped part way. */
  left?: LeftPromotion;
  /** Why the pause that stands is not offered to end, and how it ends by hand. */
  kept?: string;
}

/** A promotion's entry in `OPSCREW_DEPLOY_PAUSED`. */
export type PromotePause = Extract<DeployPause, { reason: "promote" }>;

/** What {@link leftPromotion} and {@link endPause} look at: the database, its servers, GitHub. */
export interface PromotionAt {
  plan: DeployPlan;
  db: string;
  /** The primary's server as the plan has it, and the standby's. */
  from: string;
  to: string;
  github: GitHubSetup;
  /** The deploys' pause of any database's promotion, as it was before this run. */
  pause: PromotePause | undefined;
  shell: (server: string) => Promise<MoveShell>;
}

/** The pause as it was before this run, when it names this database: never another's or a nameless one. */
const ownPause = (at: PromotionAt): PromotePause | undefined =>
  at.pause?.db === at.db ? at.pause : undefined;

/** Whose promotion `pause` is of, in words. */
export function pauseOwner(pause: PromotePause): string {
  return pause.db === undefined
    ? "a database's promotion whose name it doesn't say"
    : `the promotion of ${pause.db}`;
}

/** How the pause ends by hand, after "remove": which key, of which variable, where. */
export const pauseByHand = (plan: DeployPlan): string =>
  `${checkEnvironmentKey(plan)} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables)`;

/** Why the deploys may not resume yet ({@link whyStayPaused}), by this computer's plan as it is now. */
async function whyPaused(deps: Pick<PhaseDeps, "paths">, at: PromotionAt) {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  return whyStayPaused(plan, await branchPlanText(at.github, plan), {
    shell: at.shell,
    branch: workflowBranch(plan, at.github.defaultBranch),
    except: at.db,
  });
}

/**
 * Whether a fence of the database began on `primary`, read-only: `none` only when it still starts by
 * itself there, `silent` when the server doesn't answer.
 */
export async function fenceState(
  primary: MoveShell,
  target: { app: string; db: string },
): Promise<"none" | "began" | "silent"> {
  const read = await primary.remote.run(restartPolicy(target).command, { timeoutMs: 60_000 });
  if (read.exitCode === 255 || read.timedOut === true) return "silent";
  const policy = read.stdout.trim();
  return read.exitCode !== 0 || policy === "" || policy === "no" ? "began" : "none";
}

/**
 * What an earlier run of `holder`'s promotion left, read-only: its holds on `servers`, or only its
 * pause of the deploys, when it stopped before it held the app. `asBefore` says whether the old
 * primary still runs as before that promotion. A pause that can't be ended that way comes with why.
 */
export async function leftPromotion(
  deps: Pick<PhaseDeps, "paths">,
  at: PromotionAt,
  holder: Holder,
  o: { servers: readonly string[]; asBefore: () => Promise<boolean> },
): Promise<Leftovers> {
  const holds: LeftHold[] = [];
  const unread: string[] = [];
  for (const server of o.servers) {
    const shell = await at.shell(server);
    try {
      const since = await heldSince(shell, at.plan, holder);
      if (since !== undefined) holds.push({ server, since });
    } catch {
      unread.push(server);
    }
  }
  const branch = workflowBranch(at.plan, at.github.defaultBranch);
  const nameless =
    at.pause === undefined || at.pause.db !== undefined
      ? {}
      : {
          kept: `That pause doesn't name its database (OpsCrew 0.2.17 or earlier wrote it), so OpsCrew never offers to end it. If no promotion is under way or finished, and ${branch} holds this computer's files, remove ${pauseByHand(at.plan)}.`,
        };
  if (holds.length === 0) {
    // A pause without a hold may also be a finished promotion's that is not published yet.
    if (ownPause(at) === undefined) return nameless;
    const why = await whyPaused(deps, at).catch(failureReason);
    if (why !== undefined) {
      return {
        kept: `OpsCrew doesn't offer to end that pause without promoting: ${why}. Once this computer and ${branch} have the same files (\`git pull\`, or merge the pull request), \`${holder.again}\` offers it. If no promotion is under way or finished by then, you can also remove ${pauseByHand(at.plan)}.`,
      };
    }
  }
  return { ...nameless, left: { holds, unread, endable: await o.asBefore() } };
}

/** What an ending says of the servers it couldn't read; nothing when it read them all. */
function unreadLine(left: LeftPromotion, again: string): string[] {
  if (left.unread.length === 0) return [];
  return [
    `OpsCrew could not read ${listText(left.unread.map(serverWords))}, so a hold of that promotion there stays, and refuses every deploy on it. Once it answers, run \`${again}\` again and don't approve its plan: OpsCrew then asks whether to end that hold.`,
  ];
}

/**
 * Ends the deploys' pause that began at `since` for this database's promotion, which ends before it
 * changed anything; without `since`, or with any other pause there now, nothing. It stays, too,
 * while a deploy could start a database's old primary ({@link whyStayPaused}). Says so when the
 * deploys stay paused, and how they resume. A failure is a warning that says how to go on by hand.
 * Returns whether the pause begun at `since` is gone.
 */
export async function endPause(
  deps: PhaseDeps,
  at: PromotionAt,
  since: string | undefined,
): Promise<boolean> {
  const { github, plan, db } = at;
  const branch = workflowBranch(plan, github.defaultBranch);
  const key = checkEnvironmentKey(plan);
  const byHand = `remove ${pauseByHand(plan)}`;
  const stay = (why: string) =>
    deps.reporter.warn(
      deps.redactor.redact(
        `The deploys of ${key} stay paused: ${why}, so a deploy from there could start a database's old primary again. Once ${branch} holds this computer's files, ${byHand}.`,
      ),
    );
  try {
    const now = await deployPauseOf(github, plan);
    if (now?.reason !== "promote") return true;
    if (now.db === undefined) {
      stay(
        `they are since ${now.since}, for ${pauseOwner(now)}, and ${branch} may still have it on its old primary's server`,
      );
      return true;
    }
    if (now.db !== db) {
      deps.reporter.info(
        `The deploys of ${key} stay paused, as they are since ${now.since} for ${pauseOwner(now)}: \`opscrew provision\` resumes them once ${branch} holds its rewritten plan.`,
      );
      return true;
    }
    if (now.since !== since) return true;
    const why = await whyPaused(deps, at);
    if (why === undefined) return await clearDeployPause(deps, github, plan, "promote", since);
    stay(why);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not resume the deploys of ${key} (${failureReason(error)}). Once GitHub answers, ${byHand}, or the deploys stay paused.`,
      ),
    );
  }
  return false;
}

/** The start of the title of {@link endLeftPromotion}'s approval. */
const END_TITLE = "End the promotion of ";

/** True for the approval that ends a promotion without promoting, never for the promotion's own. */
export function isPromotionEnding(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(END_TITLE) &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** What the ending's approval says of the deploys. */
function deploysLine(at: PromotionAt): string[] {
  const { pause } = at;
  if (pause === undefined) return [];
  return [
    ownPause(at) === undefined
      ? `The app's deploys stay paused: they are since ${pause.since} for ${pauseOwner(pause)} (the repository variable ${DEPLOY_PAUSED_VARIABLE}).`
      : `The app's deploys, paused since ${pause.since} for that promotion (the repository variable ${DEPLOY_PAUSED_VARIABLE}), resume, unless a deploy could start another database's old primary again.`,
  ];
}

/**
 * Asks whether to end the promotion that `left` says stopped part way, without promoting, after
 * its plan was refused with `refused`; then, when nothing changed while it asked, ends it: each hold
 * with `release`, the app's own server last, and the pause. A server that fails is a warning, and
 * its hold is offered again by the next run.
 * @throws OpsCrewError `refused`, with how to end it in a script, when that is not approved either;
 * `PHASE_PRECONDITION` when another run went on meanwhile (nothing changed); `COMMAND_FAILED` when a
 * hold is left.
 */
export async function endLeftPromotion(
  deps: PhaseDeps,
  at: PromotionAt,
  left: LeftPromotion,
  o: {
    holder: Holder;
    /** The flags of the commands its texts name. */
    flags: string;
    refused: OpsCrewError;
    /** Reads both servers of the database again. */
    asBefore: () => Promise<boolean>;
    release: (hold: LeftHold) => Promise<void>;
    /** Whether the app runs on its own server; `undefined` when OpsCrew can't tell. */
    runs: () => Promise<boolean | undefined>;
  },
): Promise<void> {
  const { plan, db, from, to } = at;
  const { again } = o.holder;
  const app = plan.app.name;
  const key = checkEnvironmentKey(plan);
  const pause = ownPause(at);
  const hash = sha256Hex(
    canonicalJson({
      endPromotion: db,
      app,
      environment: deps.paths.environment,
      from,
      to,
      holds: left.holds,
      ...(pause === undefined ? {} : { pausedSince: pause.since }),
    }),
  );
  const where = listText(left.holds.map(({ server }) => serverWords(server)));
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${END_TITLE}${db} that stopped part way, without promoting it`,
    details: [
      `An earlier run of \`${again}\` stopped before it changed ${db}: ${db} still runs on ${serverWords(from)} as the primary, and the app uses it.`,
      ...(left.holds.length === 0
        ? []
        : [
            `OpsCrew removes that run's hold of the app on ${where} (${HOLD_FILE} in its folder, and ${STOPPED_MARKER} on the app's server when that run wrote it), so deploys, restores and the autoscaler work again. Nothing is started or stopped.`,
          ]),
      ...unreadLine(left, again),
      ...deploysLine(at),
      `Approve this only when no \`${again}\` still runs, here or on another computer.`,
      `Ending hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(o.refused.code, o.refused.message, {
      hint: `${o.refused.hint ?? ""} To end the promotion that stopped part way instead, run \`${again}\` again and approve that (in a script: --approve ${hash}).`.trim(),
    });
  }
  if (!(await o.asBefore())) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${db} on ${serverWords(from)} or its standby no longer runs as before, so the promotion can't end without being finished. Nothing was changed.`,
      { hint: `Run \`${again}\` again to finish it, unless it still runs somewhere.` },
    );
  }
  if (!(await asAsked(at, left, o.holder))) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `What the promotion of ${db} holds or pauses changed while OpsCrew asked, or can't be read, so another run may have gone on with it. Nothing was changed.`,
      { hint: `Run \`${again}\` again once no other run is left: it shows what is there then.` },
    );
  }
  const failed: string[] = [];
  for (const hold of [...left.holds].reverse()) {
    try {
      await o.release(hold);
    } catch (error) {
      failed.push(hold.server);
      deps.reporter.warn(`${failureReason(error)}.`);
    }
  }
  if (failed.length > 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The app is still held on ${listText(failed.map(serverWords))} by the promotion of ${db} that stopped part way.`,
      { hint: `Run \`${again}\` again once it answers: it offers to end that again.` },
    );
  }
  await endPause(deps, at, pause?.since);
  deps.reporter.success(
    `The promotion of ${db} that stopped part way is ended, and nothing was promoted: ${db} still runs on ${serverWords(from)}, and the promotion no longer holds ${app} (${key}).`,
  );
  for (const line of unreadLine(left, again)) deps.reporter.warn(line);
  // A server that restarted under the hold may have left the app down: an encrypted one's stays so.
  const runs = await o.runs();
  const start = `start it with \`npx opscrew start${o.flags}\``;
  if (runs === false) {
    deps.reporter.warn(`${app} does not run on the app's server: ${start}.`);
  } else if (runs === undefined) {
    deps.reporter.warn(
      `OpsCrew could not see whether ${app} runs on the app's server. If it doesn't, ${start}.`,
    );
  }
}

/** True while each hold and the pause are the ones the ending's approval showed. */
async function asAsked(at: PromotionAt, left: LeftPromotion, holder: Holder): Promise<boolean> {
  for (const { server, since } of left.holds) {
    const now = await at
      .shell(server)
      .then((shell) => heldSince(shell, at.plan, holder))
      .catch(() => undefined);
    if (now !== since) return false;
  }
  const pause = ownPause(at);
  if (pause === undefined) return true;
  const now = await deployPauseOf(at.github, at.plan);
  return now?.reason === "promote" && now.db === pause.db && now.since === pause.since;
}
