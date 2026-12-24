/**
 * An ordinary move whose old side dies on the way (feature 105, decision 12): the same flag gives it
 * up. `opscrew retarget --finish --server-lost app` ends the move after the switch, `--abort
 * --server-lost app` undoes it before the data's copy, and with the copy on the new side
 * `opscrew retarget --server-lost app` goes on with the switch. The old side is asked in full first,
 * and one approval bound to its hash, with `app` typed, says what is given up. Nothing after that
 * needs the old side.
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
import { byItsData, hasWholeCopy } from "./copied";
import { oldSideTarget } from "./layouts";
import { comesBackText, giveUpAnswer, notLost, requireConfirmOff, rotationText } from "./lost";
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
 * ({@link byItsData}), before anything is asked:
 * whether this run gives the old side up. A move that began without it needs no word for that.
 * @throws OpsCrewError `INVALID_INPUT` for another name, `PHASE_PRECONDITION` where the move goes on
 * with another command.
 */
export function givesUp(
  move: Pick<Retarget, "step" | "abort" | "lost">,
  mode: GiveUpMode,
  options: GiveUpOptions,
  flags: string,
): boolean {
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
  const command = giveUpCommand(move);
  if (command === `${COMMANDS[mode]} ${LOST_FLAG}`) return true;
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

/** What giving the old side up means for this command, line by line. */
function consequences(session: MoveSession, mode: GiveUpMode, wentBack: boolean): string[] {
  const { plan } = session;
  const move = moveOf(session);
  const from = oldSideTarget(move);
  const { name } = plan.app;
  const old = sideWords(from, "old");
  const fresh = sideWords(plan.target, "new");
  const created = isCloudProvider(from.provider);
  if (mode === "abort") {
    return [
      `The move of ${name} to ${placeWords(plan.target)} is undone: ${fresh} goes, and opscrew/plan.yaml names ${old} again.`,
      move.oldAppStoppedAt === undefined
        ? `What the move had copied to ${fresh} so far goes with it. That was only a first copy.`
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
 * once. From then on `session.gaveUp` is set, and no step of this run needs the old side.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it answers or OpsCrew can't tell, and
 * `APPROVAL_REFUSED`; nothing was changed then.
 */
export async function giveUpOldSide(
  session: MoveSession,
  mode: GiveUpMode,
  options: GiveUpOptions,
): Promise<void> {
  const { deps, plan } = session;
  const from = oldSideTarget(moveOf(session));
  const created = isCloudProvider(from.provider);
  const old = sideWords(from, "old");
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const command = `${COMMANDS[mode]} ${LOST_FLAG}`;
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
  const recorded = (await readServerAddresses(deps.paths)).retarget?.gaveUp;
  if (answer.kind !== "lost") {
    if (recorded !== undefined) await record(session, undefined);
    const without = `Run \`${COMMANDS[mode]}${flags}\` without --server-lost`;
    const hint =
      mode === "finish" && created
        ? `${without}: it deletes the server there and needs no answer from it.`
        : `${without} if it runs. ${answer.hint}`;
    throw notLost(old, answer, NOTHING, answer.kind === "answers" ? hint : answer.hint);
  }
  if (recorded?.mode !== mode) {
    const comesBack = !(created && answer.proof === "deleted");
    const details = [
      `${upperFirst(old)} is given up.`,
      "",
      "What OpsCrew asked, and what answered:",
      ...answer.lines.map((line) => `  - ${line}`),
      "",
      ...consequences(session, mode, await hasWholeCopy(deps, moveOf(session))),
      ...(comesBack ? ["", comesBackText(plan, from)] : []),
      ...rotationText(plan, flags),
    ].join("\n");
    const hash = sha256Hex(
      canonicalJson({ environment, mode, target: plan.target, from, details }),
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
    await record(session, { mode, confirmedAt: deps.clock.now().toISOString() });
  }
  await auditMove(session, {
    kind: "phase",
    action: "retarget server lost",
    decision: "approved",
    detail: `${old} counts as lost (proof: ${answer.proof}). ${answer.lines.join(" ")}`,
  });
  session.gaveUp = {
    proof: answer.proof,
    confirmedAt: recorded?.confirmedAt ?? deps.clock.now().toISOString(),
  };
  // Every command a stop names keeps the flag.
  session.command = command;
  if (!created) return;
  if (mode === "finish") {
    // One its provider cancelled ends by itself, and one that isn't proven deleted may still be
    // there: the removal takes only what is around it.
    if (answer.proof === "silent") await forgetOldServer(session);
    return;
  }
  // The state still has that server, and an engine that looked for it would want to make it again.
  // Until it is out of the root, plans go by the state alone.
  session.env = { ...session.env, TF_CLI_ARGS_plan: "-refresh=false" };
}

async function record(
  session: MoveSession,
  gaveUp: { mode: GiveUpMode; confirmedAt: string } | undefined,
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
    const way =
      move.lost === undefined
        ? `If ${old} is gone for good, run \`${giveUpCommand(await byItsData(session.deps, move))}${flags}\`: it asks whether it still exists, and goes on without it.`
        : `Or switch that server off, which counts as gone, and run \`${FINISH_COMMAND}${flags}\` again: OpsCrew then only forgets it.`;
    throw new OpsCrewError(codeOf(error), error.message, {
      hint: `${error.hint === undefined ? "" : `${error.hint} `}${way}`,
      cause: error,
    });
  }
}
