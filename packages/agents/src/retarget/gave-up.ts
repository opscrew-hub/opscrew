/**
 * An ordinary move whose old side dies on the way (feature 105, decision 12): the same flag gives it
 * up. `opscrew retarget --finish --server-lost app` ends the move after the switch, `--abort
 * --server-lost app` undoes it before the data's copy, and with the copy on the new side
 * `opscrew retarget --server-lost app` goes on with the switch. The old side is asked in full first,
 * and one approval bound to its hash, with `app` typed, says what is given up. Nothing after that
 * needs the old side. When the new side dies too, with the copy on it, `--abort --server-lost app`
 * undoes the move without either (`both-lost.ts`).
 *
 * This computer's record keeps that approval (`retarget.gaveUp` in `.opscrew/server.json`), so a run
 * that goes on asks the old side again but not the user. `plan.retarget.lost` stays unset: it says
 * that a move began without the old side, whose server was then never renamed in the state.
 */
import {
  canonicalJson,
  isUserFacingError,
  OpsCrewError,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import { isCloudProvider, type Retarget } from "@opscrew/plan-schema";
import { commandFlags } from "../environments/choice";
import { lostWritesNote } from "../move/copies";
import { readServerAddresses, serverOfProvider, updateServerAddresses } from "../shared";
import { codeOf } from "../shared/errors";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { askNewSide, newSideNotLost } from "./both-lost";
import { byItsData, copyKnownElsewhere, hasWholeCopy } from "./copied";
import { oldSideTarget } from "./layouts";
import { comesBackText, giveUpAnswer, notLost, requireConfirmOff, rotationText } from "./lost";
import type { LostAnswer } from "./lost-check";
import { forgetOldServer } from "./lost-provider";
import { LOST_FLAG, LOST_NAME, NOTHING, refused, SERVER_LOST_TITLE } from "./lost-refusals";
import { oldPrimaries } from "./old-primary";
import { auditMove, type MoveSession, moveOf, stateOutputs, useLayout } from "./session";
import { placeWords, sideWords } from "./sides";
import { ABORT_COMMAND, FINISH_COMMAND, RUN_COMMAND } from "./texts";
import type { GiveUpOptions } from "./types";

/** What the move does without its old side: it goes on to the switch, ends, or is undone. */
export type GiveUpMode = "run" | "finish" | "abort";

const COMMANDS: Record<GiveUpMode, string> = {
  run: RUN_COMMAND,
  finish: FINISH_COMMAND,
  abort: ABORT_COMMAND,
};

/** The command that takes the move on without the old side, from where it stands. */
export function giveUpCommand(move: Pick<Retarget, "step" | "abort">): string {
  const mode: GiveUpMode =
    move.step === "switched"
      ? "finish"
      : move.step === "migrated" && move.abort === undefined
        ? "run"
        : "abort";
  return `${COMMANDS[mode]} ${LOST_FLAG}`;
}

/**
 * Checks `--server-lost` and `--confirm-off` against the recorded `move`, as its data stands
 * ({@link byItsData}), before anything is asked: whether this run gives the old side up, or `both`
 * when the new one has the whole copy, so only its own loss can undo the move. A move that began
 * without its old side needs no word for that.
 * @throws OpsCrewError `INVALID_INPUT` for another name, `PHASE_PRECONDITION` where the move goes on
 * with another command.
 */
export function givesUp(
  move: Pick<Retarget, "step" | "abort" | "lost"> & { copyUnknown?: true },
  mode: GiveUpMode,
  options: GiveUpOptions,
  flags: string,
): false | "old" | "both" {
  const { serverLost } = options;
  requireConfirmOff(options.confirmOff, serverLost !== undefined || move.lost !== undefined);
  if (serverLost === undefined || move.lost !== undefined) return false;
  if (serverLost !== LOST_NAME) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--server-lost ${serverLost}: a move leaves the app's own server, whose name is ${LOST_NAME}. ${NOTHING}`,
      { hint: `Run \`${COMMANDS[mode]} ${LOST_FLAG}${flags}\`.` },
    );
  }
  if (mode === "abort" && move.step === "migrated" && move.abort === undefined) return "both";
  const command = giveUpCommand(move);
  if (command === `${COMMANDS[mode]} ${LOST_FLAG}`) return "old";
  if (move.copyUnknown) {
    throw refused(
      "OpsCrew can't tell from this computer whether the new side has all of the app's data: another computer ran the maintenance window.",
      copyKnownElsewhere(flags),
    );
  }
  const where =
    move.step === "switched"
      ? "Traffic goes to the new side already, so the move only has to be finished."
      : move.step === "migrated"
        ? "The new side has all of the app's data already, so the move goes on without the old one."
        : "The app's data was not copied in full yet, so this move can't go on without the old side.";
  const then =
    move.step === "switched" || move.step === "migrated"
      ? ""
      : ` That undoes it; then \`${RUN_COMMAND} --to <target> ${LOST_FLAG}${flags}\` sets the app up without that server.`;
  throw refused(where, `Run \`${command}${flags}\`.${then}`);
}

/** The old cloud server's id at its provider, from the infrastructure state's outputs. */
async function oldServerId(session: MoveSession): Promise<string | undefined> {
  const { provider } = moveOf(session).from.target;
  if (!isCloudProvider(provider)) return undefined;
  const outputs = await stateOutputs(session).catch(() => undefined);
  return outputs === undefined ? undefined : serverOfProvider(outputs, provider)?.id;
}

/** What it means that the new side, which had the whole copy, is gone as well, line by line. */
function bothConsequences(session: MoveSession): string[] {
  const { plan } = session;
  const { name } = plan.app;
  const { provider } = plan.target;
  const old = sideWords(oldSideTarget(moveOf(session)), "old");
  const fresh = sideWords(plan.target, "new");
  return [
    `The copy of ${name}'s data on ${fresh} is lost, and so is what ${old} had: OpsCrew knows of no other copy as new as that.`,
    `The move of ${name} to ${placeWords(plan.target)} is undone, and opscrew/plan.yaml names ${old} again.`,
    isCloudProvider(provider)
      ? `What ${fresh} left (such as its firewall and its SSH key) goes with a plan you approve next. The server itself only leaves OpsCrew's records: OpsCrew doesn't delete it, and one that is still there keeps costing money until you do.`
      : `OpsCrew removes nothing from ${fresh}: it only forgets it.`,
    `${name} is offline then, until you set it up without either server: \`${RUN_COMMAND} --to <target> ${LOST_FLAG}\` looks for copies kept elsewhere, such as your snapshots off the server, and asks what may start empty.`,
  ];
}

/** What giving the old side up means for this command, line by line. */
async function consequences(session: MoveSession, mode: GiveUpMode): Promise<string[]> {
  const { plan } = session;
  const move = moveOf(session);
  const from = oldSideTarget(move);
  const { name } = plan.app;
  const old = sideWords(from, "old");
  const fresh = sideWords(plan.target, "new");
  const created = isCloudProvider(from.provider);
  const { copyUnknown } = await byItsData(session.deps, move);
  const wentBack = await hasWholeCopy(session.deps, move);
  if (mode === "abort") {
    return [
      `The move of ${name} to ${placeWords(plan.target)} is undone: ${fresh} goes, and opscrew/plan.yaml names ${old} again.`,
      move.oldAppStoppedAt === undefined
        ? `What the move had copied to ${fresh} so far goes with it. That was only a first copy.`
        : copyUnknown
          ? `The maintenance window had begun on another computer, and OpsCrew can't tell from this computer whether it copied everything: ${fresh} may hold the last copy of the app's data, and it goes too. That computer can go on with a whole copy: run \`${RUN_COMMAND} ${LOST_FLAG}\` there instead of approving this.`
          : `The maintenance window had begun, so ${fresh} may hold the last copy of the app's data, whole or in part, and it goes too. If you have no other copy, copy it off ${fresh} before you approve this.`,
      `${name} is offline then, until you set it up without that server: \`${RUN_COMMAND} --to <target> ${LOST_FLAG}\`.`,
    ];
  }
  const primaries = oldPrimaries(plan);
  const missed = lostWritesNote(plan, fresh);
  return [
    mode === "run"
      ? `The move of ${name} to ${placeWords(plan.target)} goes on: ${fresh} has all the data the maintenance window copied. There is no way back to ${old}.`
      : `The move of ${name} to ${placeWords(plan.target)} is finished without ${old}.`,
    ...(wentBack
      ? [
          `OpsCrew was starting the app on ${old} again when that server stopped answering. If the app did run there, what was written there after that copy is lost.`,
        ]
      : []),
    ...(missed === undefined ? [] : [`${missed} It is lost with ${old}.`]),
    ...primaries.map(
      ({ name: db, folder }) => `What the stopped old primary of ${db} left in ${folder} is lost.`,
    ),
    ...(mode === "run"
      ? []
      : [
          created
            ? `What ${placeWords(from)} still has of that server (such as its firewall and its SSH key) goes with a plan you approve next.`
            : `OpsCrew removes nothing there: it only forgets ${old}.`,
        ]),
  ];
}

/**
 * Gives the old side of an ordinary move up: asks it in full (again on every run), then the user,
 * once. From then on `session.gaveUp` is set, and no step of this run needs the old side. With
 * `both` (or a run that goes on from that) the new side is asked first.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it answers or OpsCrew can't tell, and
 * `APPROVAL_REFUSED`; nothing was changed then.
 */
export async function giveUpOldSide(
  session: MoveSession,
  mode: GiveUpMode,
  options: GiveUpOptions,
  /** The new side has the whole copy, so it must be gone too. */
  both = false,
): Promise<void> {
  const { deps, plan } = session;
  const from = oldSideTarget(moveOf(session));
  const created = isCloudProvider(from.provider);
  const old = sideWords(from, "old");
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const command = `${COMMANDS[mode]} ${LOST_FLAG}`;
  const recorded = (await readServerAddresses(deps.paths)).retarget?.gaveUp;
  const abortStep = moveOf(session).abort?.step;
  const without = both || (mode === "abort" && recorded?.mode === "abort" && !!recorded.both);
  let fresh: Extract<LostAnswer, { kind: "lost" }> | undefined;
  // Once it is out of OpsCrew's records, nothing is left to ask about.
  if (without && (abortStep === undefined || abortStep === "started")) {
    const asked = await askNewSide(session, options.confirmOff !== undefined);
    if (asked.kind !== "lost") {
      if (recorded !== undefined) await record(session, undefined);
      throw newSideNotLost(session, asked, flags);
    }
    fresh = asked;
  }
  const answer = await giveUpAnswer(session, {
    confirmedOff: options.confirmOff !== undefined,
    id: await oldServerId(session),
    // After the switch the domain leads to the new side.
    domain: mode !== "finish",
    state: async () => ({
      ...session,
      prepare: () => useLayout(session, mode === "finish" ? "switched" : "both"),
    }),
  });
  if (answer.kind !== "lost") {
    if (recorded !== undefined) await record(session, undefined);
    const plain = `Run \`${COMMANDS[mode]}${flags}\` without --server-lost`;
    const hint =
      mode === "finish" && created
        ? `${plain}: it deletes the server there and needs no answer from it.`
        : `${plain} if it runs. ${answer.hint}`;
    throw notLost(old, answer, NOTHING, answer.kind === "answers" ? hint : answer.hint);
  }
  if (recorded?.mode !== mode || (without && recorded.both !== true)) {
    const comesBack = !(created && answer.proof === "deleted");
    const details = [
      without
        ? `${upperFirst(old)} and ${sideWords(plan.target, "new")} are given up.`
        : `${upperFirst(old)} is given up.`,
      "",
      "What OpsCrew asked, and what answered:",
      ...[...answer.lines, ...(fresh?.lines ?? [])].map((line) => `  - ${line}`),
      "",
      ...(without ? bothConsequences(session) : await consequences(session, mode)),
      ...(comesBack ? ["", comesBackText(plan, from)] : []),
      ...(without && !(isCloudProvider(plan.target.provider) && fresh?.proof === "deleted")
        ? ["", comesBackText(plan, plan.target, "new")]
        : []),
      ...rotationText(plan, flags),
    ].join("\n");
    const hash = sha256Hex(
      canonicalJson({
        environment,
        mode,
        target: plan.target,
        from,
        details,
        ...(without ? { both: true } : {}),
      }),
    );
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `${SERVER_LOST_TITLE} ${mode === "abort" ? "undo" : mode === "finish" ? "finish" : "go on with"} the move of ${plan.app.name} without it`,
      details,
      planHash: hash,
      allowDestroy: true,
      confirmPhrase: LOST_NAME,
    });
    if (!approval.approved) {
      throw typedApprovalRefused(
        "The old server was not given up",
        approval.reason,
        `${command}${flags}`,
        LOST_NAME,
        hash,
      );
    }
    if (session.approve === hash) session.approve = undefined;
    await record(session, {
      mode,
      confirmedAt: deps.clock.now().toISOString(),
      ...(without ? { both: true } : {}),
    });
  }
  await auditMove(session, {
    kind: "phase",
    action: "retarget server lost",
    decision: "approved",
    detail: `${old} counts as lost (proof: ${answer.proof}). ${answer.lines.join(" ")}${fresh === undefined ? "" : ` So does ${sideWords(plan.target, "new")} (proof: ${fresh.proof}). ${fresh.lines.join(" ")}`}`,
  });
  session.gaveUp = {
    proof: answer.proof,
    confirmedAt: recorded?.confirmedAt ?? deps.clock.now().toISOString(),
    ...(without ? { both: true } : {}),
  };
  // Every command a stop names keeps the flag.
  session.command = command;
  if (!created && !(without && isCloudProvider(plan.target.provider))) return;
  if (mode === "finish") {
    // One its provider cancelled ends by itself, and one that isn't proven deleted may still be
    // there: the removal takes only what is around it.
    if (answer.proof === "silent") await forgetOldServer(session);
    return;
  }
  // The state still has that server (or the new one that is gone too), and an engine that looked for
  // it would want to make it again.
  // Until it is out of the root, plans go by the state alone.
  session.env = { ...session.env, TF_CLI_ARGS_plan: "-refresh=false" };
}

async function record(
  session: MoveSession,
  gaveUp: { mode: GiveUpMode; confirmedAt: string; both?: true } | undefined,
): Promise<void> {
  await updateServerAddresses(session.deps.paths, (current) => {
    const { gaveUp: _before, ...move } = current.retarget ?? {};
    return { ...current, retarget: gaveUp === undefined ? move : { ...move, gaveUp } };
  });
}

/**
 * Runs a step that needs the old side: when it fails, the hint also names the way without it.
 */
export async function needsOldSide<T>(
  session: Pick<MoveSession, "plan" | "deps">,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const move = session.plan.retarget;
    if (move === undefined || !isUserFacingError(error) || error.code === "APPROVAL_REFUSED") {
      throw error;
    }
    const { root, environment, app } = session.deps.paths;
    const flags = await commandFlags(root, environment, app);
    const old = sideWords(move.from.target, "old");
    const stands = await byItsData(session.deps, move);
    const way =
      move.lost === undefined
        ? stands.copyUnknown
          ? `If ${old} is gone for good: ${copyKnownElsewhere(flags)}`
          : `If ${old} is gone for good, run \`${giveUpCommand(stands)}${flags}\`: it asks whether it still exists, and goes on without it.`
        : `Or switch that server off, which counts as gone, and run \`${FINISH_COMMAND}${flags}\` again: OpsCrew then only forgets it.`;
    throw new OpsCrewError(codeOf(error), error.message, {
      hint: `${error.hint === undefined ? "" : `${error.hint} `}${way}`,
      cause: error,
    });
  }
}
