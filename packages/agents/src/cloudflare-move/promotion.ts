/**
 * A move to another Cloudflare account beside a database's promotion (057, 100): the promotion
 * pauses the deploys until `opscrew provision` publishes its files, which during a move is all it
 * does (`provision/promotion.ts`). So the switch doesn't start while one is waiting, since the move
 * only goes forward after it, and the finish, which needs a deploy, stops before it changes
 * anything; both go on once provision has resumed the deploys.
 */
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { deployPauseOf, readableDeployPause } from "../shared/deploy-pause";
import { appCommand, FINISH_COMMAND, refusal, SWITCH_COMMAND } from "./texts";
import type { MoveEnvironment, MoveSession } from "./types";

/** What publishes the promotion that pauses `plan`'s deploys, as the start of a hint. */
async function publishFirst(
  session: MoveSession,
  plan: DeployPlan,
  environment: string,
): Promise<string> {
  const { root, app } = session.deps.paths;
  const provision = `opscrew provision${await commandFlags(root, environment, app)}`;
  return `Run \`${provision}\` (during this move it publishes only the promotion: its files, in a pull request into ${workflowBranch(plan, session.github.defaultBranch)}, and the deploy secrets it changed), merge the pull request, and run it once more to resume the deploys`;
}

/**
 * Refuses the finish's deploy while a database's promotion pauses the deploys: the branch's files
 * still have the database on its old primary's server, and a deploy would be skipped. `begun` when
 * the finish has changed something already.
 */
export async function requireNoPromotion(
  session: MoveSession,
  environment: MoveEnvironment,
  begun = false,
): Promise<void> {
  const { plan } = environment;
  const pause = await deployPauseOf(session.github, plan);
  if (pause?.reason !== "promote") return;
  const branch = workflowBranch(plan, session.github.defaultBranch);
  const message = `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for a database's promotion, and the finish needs a deploy from ${branch}, whose files may still have that database on its old primary's server.`;
  const hint = `${await publishFirst(session, plan, environment.environment)}, then run \`${await appCommand(session, FINISH_COMMAND)}\` again. Don't end the pause by hand: a deploy of the old files can start the database's old primary again.`;
  throw begun ? new OpsCrewError("PHASE_PRECONDITION", message, { hint }) : refusal(message, hint);
}

/**
 * Refuses the switch while a database's promotion pauses an environment's deploys, unless the
 * switch has `begun`, since the move can't be aborted then. A token that may not read the pause
 * counts as none, so the switch needs no new permission.
 */
export async function requireNoPromotionToSwitch(
  session: MoveSession,
  begun: () => Promise<boolean>,
): Promise<void> {
  for (const { plan, environment } of session.environments) {
    const pause = await readableDeployPause(session.github, plan);
    if (pause?.reason !== "promote") continue;
    if (await begun()) return;
    throw refusal(
      `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for a database's promotion whose files aren't published yet, and after the switch this move only goes forward, so ${session.zone} can't switch now.`,
      `${await publishFirst(session, plan, environment)}, then run \`${await appCommand(session, SWITCH_COMMAND)}\` again.`,
    );
  }
}
