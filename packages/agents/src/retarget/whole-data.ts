import { OpsCrewError } from "@opscrew/core";
import { commandFlags } from "../environments/choice";
import { codeOf, hintOf, reasonOf } from "../shared/errors";
import { type MoveBase, moveOf } from "./session";
import { sideWords } from "./sides";
import type { MoveSide } from "./sides/types";
import { abortWords, RUN_COMMAND } from "./texts";

/**
 * Refuses to copy data that an earlier restore left partly changed on the `old` side (#571), and
 * when it can't tell. `at` is the move's start, with nothing recorded yet, or its copy: a restore is
 * refused while the app moves, so the way on there undoes the move first. For a side that still
 * answers only: a lost one is never read.
 */
export async function requireWholeData(
  session: MoveBase,
  old: MoveSide,
  at: "start" | "copy",
): Promise<void> {
  if (old.partlyChanged === undefined) return;
  const { deps, plan } = session;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const where = sideWords(moveOf(session).from.target, "old");
  const nothing =
    at === "start"
      ? "Nothing was changed."
      : `The move stays where it is, and nothing in ${where} was stopped.`;
  let partly: Awaited<ReturnType<typeof old.partlyChanged>>;
  try {
    partly = await old.partlyChanged(session);
  } catch (error) {
    const reason = deps.redactor.redact(reasonOf(error));
    throw new OpsCrewError(
      codeOf(error),
      `OpsCrew can't tell whether an earlier restore left the app's data in ${where} partly changed, so it does not copy that data: ${reason}. ${nothing}`,
      {
        hint: `${hintOf(error)}${at === "start" ? "Then start the move again." : `Then run \`${RUN_COMMAND}${flags}\` again.`}`,
        cause: error,
      },
    );
  }
  if (partly === undefined) return;
  const { what, commands, older, keep } = partly;
  const { command, restart } = abortWords(plan, flags);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${what} in ${where}, so OpsCrew does not copy that data to ${sideWords(plan.target, "new")}. ${nothing}`,
    {
      hint:
        at === "start"
          ? `Run ${commands} first, then start the move again. ${older} ${keep}`
          : `OpsCrew restores nothing while the app moves: undo the move with \`${command}\` first, then run ${commands}, then start the move again with \`${restart}\`. ${older} ${keep}`,
    },
  );
}
