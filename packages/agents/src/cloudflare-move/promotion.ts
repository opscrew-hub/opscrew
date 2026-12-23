/**
 * A move to another Cloudflare account beside a database's promotion (057, 100): the promotion
 * pauses the deploys until `opscrew provision` publishes its files, and provision waits for the
 * move. So the switch, after which the move only goes forward, doesn't start while one is waiting,
 * and the finish, which needs a deploy, stops before it changes anything.
 */
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { planFile } from "../runners/words";
import { deployPauseOf, readableDeployPause } from "../shared/deploy-pause";
import { ABORT_COMMAND, appCommand, refusal } from "./texts";
import type { MoveEnvironment, MoveSession } from "./types";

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
  const key = checkEnvironmentKey(plan);
  const { branch } = plan.cicd;
  const message = `The deploys of ${key} are paused since ${pause.since} for a database's promotion, and the finish needs a deploy from ${branch}, whose files may still have that database on its old primary's server.`;
  const hint = `OpsCrew can't finish this move yet: no command publishes the promotion's files during a move whose switch is done, since \`opscrew provision\` waits for the move. Until a later OpsCrew can, leave both Cloudflare accounts as they are: the app goes on running on the new primary. Don't remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE}: until ${branch} holds this computer's ${planFile(plan)} and deployment files, and the deploy secrets the database's new address, a deploy can start the database's old primary again. Please report it at https://github.com/opscrew-hub/opscrew/issues.`;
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
  for (const { plan } of session.environments) {
    const pause = await readableDeployPause(session.github, plan);
    if (pause?.reason !== "promote") continue;
    if (await begun()) return;
    throw refusal(
      `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for a database's promotion, and \`opscrew provision\`, which publishes its files, waits for this move, so ${session.zone} can't switch now.`,
      `Run \`${await appCommand(session, ABORT_COMMAND)}\`, then \`opscrew provision\` until it has resumed the deploys, then start the move again.`,
    );
  }
}
