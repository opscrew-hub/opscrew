import { splitFollowUps } from "../interview/follow-ups";
import {
  answersToOwnServer,
  answersToSharedServer,
  askServerQuestions,
  type OwnServerContext,
  SERVER_FIELDS,
  type ServerQuestion,
} from "../interview/own-server";
import type { InterviewAnswers } from "../interview/questions";
import { firstAppFolderNeeded } from "../shares/reference";
import { RUN_COMMAND } from "./texts";
import type { RetargetOptions } from "./types";

/**
 * The new side's answers for `opscrew retarget --to own`, as `opscrew interview` takes them
 * (FR-3021): from `given` (an answers file's `server.*`), else asked in a terminal (`ask`, in the
 * interview's rounds: which kind of server first). `server.shares*` name the repository folder of
 * another app, whose server the move goes onto (`sharedServer`), read before the own server's login
 * answers (`ownServer`), which refuse them. `context.root` is where a relative folder is read
 * from. Nothing is recorded here: the move's start does that. The server's facts in place of that
 * folder (feature 095) stop here, before any change: the move beside an app reads its folder.
 * @throws OpsCrewError `INVALID_INPUT` naming each missing or invalid answer;
 * `PHASE_PRECONDITION` for the server's facts.
 */
export async function moveServerAnswers(input: {
  given?: InterviewAnswers;
  ask?: (questions: ServerQuestion[]) => Promise<InterviewAnswers>;
  context: OwnServerContext;
}): Promise<Pick<RetargetOptions, "ownServer" | "sharedServer">> {
  const { context } = input;
  const answers =
    input.given ?? (input.ask === undefined ? {} : await askServerQuestions(input.ask, context));
  const split = splitFollowUps(answers, "server", SERVER_FIELDS);
  const shares = await answersToSharedServer(split, context);
  if (shares !== undefined && "facts" in shares) {
    const name = shares.facts.plan.app.name;
    throw firstAppFolderNeeded(
      shares,
      "Moving this app beside another app",
      `Run \`${RUN_COMMAND} --to own\` with server.shares naming the repository folder of "${name}" on a computer that has it, or move this app to a server of its own (\`${RUN_COMMAND} --to <provider>\`).`,
    );
  }
  return shares !== undefined
    ? { sharedServer: shares }
    : { ownServer: answersToOwnServer(split, context) };
}
