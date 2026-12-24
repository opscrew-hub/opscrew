/**
 * A move to another Cloudflare account beside a database's promotion (057, 100): the promotion
 * pauses the deploys until `opscrew provision` publishes its files, which during a move is all it
 * does (`provision/promotion.ts`). So the switch doesn't start while one is waiting, since the move
 * only goes forward after it, and the finish, which needs a deploy, stops before it changes
 * anything; both go on once provision has resumed the deploys.
 * A rotation's or PostgreSQL maintenance's pause ends only outside a move, so the move neither
 * begins nor switches under one. A whole-server restore goes on during a move, so the move only
 * waits for its end.
 */
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import {
  accessTokenPauseHash,
  deployPauseOf,
  readableDeployPause,
  rotationWindowText,
} from "../shared/deploy-pause";
import {
  ABORT_COMMAND,
  appCommand,
  environmentDeps,
  FINISH_COMMAND,
  MOVE_COMMAND,
  refusal,
  SWITCH_COMMAND,
} from "./texts";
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
 * What a rotation's or PostgreSQL maintenance's pause waits for, with the command that ends it;
 * `restore` is a whole-server restore's command, which goes on during a move.
 */
async function maintenancePause(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<{ paused: string; restore?: string } | undefined> {
  const pause = await readableDeployPause(session.github, environment.plan);
  if (pause?.reason !== "rotation" && pause?.reason !== "postgres-rebuild") return undefined;
  const { root, app } = session.deps.paths;
  const flags = await commandFlags(root, environment.environment, app);
  let window: string;
  if (pause.reason === "postgres-rebuild") {
    window = `PostgreSQL maintenance: \`opscrew provision${flags}\` ends it`;
  } else if (
    pause.hash === accessTokenPauseHash(environment.environment, environment.plan.app.name)
  ) {
    window = `the Cloudflare Access token's rotation: \`opscrew rotate access-token${flags}\` ends it`;
  } else {
    const deps = environmentDeps(session, environment);
    window = await rotationWindowText(deps, flags, pause.hash, pause.restore);
  }
  const paused = `The deploys of ${checkEnvironmentKey(environment.plan)} are paused since ${pause.since} for ${window}`;
  if (pause.reason !== "rotation" || pause.restore === undefined) return { paused };
  return { paused, restore: `opscrew restore --server ${pause.restore.server}${flags}` };
}

/** The refusal while a whole-server restore (`restore` its command) isn't finished. */
function finishRestore(paused: string, restore: string, again: string): OpsCrewError {
  return refusal(
    `${paused}. The move goes on once the restore is finished.`,
    `Finish it with \`${restore}\`, then run \`${again}\` again.`,
  );
}

/** How to end that pause and go on; `recorded`: the move is, so it's called off first. */
async function endMaintenance(session: MoveSession, recorded: boolean): Promise<string> {
  const start = await appCommand(session, `${MOVE_COMMAND} --to ${session.accounts.b.accountId}`);
  return recorded
    ? `Run \`${await appCommand(session, ABORT_COMMAND)}\` first, since neither a rotation nor \`opscrew provision\` goes on during a move. End that pause with its command, then run \`${start}\` again.`
    : `End that pause with its command, then run \`${start}\` again.`;
}

/**
 * Refuses the prepare, before any change, while a rotation, a whole-server restore or PostgreSQL
 * maintenance pauses the deploys of an environment still to prepare: the finish needs those
 * deploys, and only the restore goes on during the move.
 */
export async function requireNoMaintenanceToPrepare(session: MoveSession): Promise<void> {
  const recorded = session.environments.some((one) => one.plan.cloudflareMove !== undefined);
  for (const environment of session.environments) {
    if (environment.plan.cloudflareMove?.step === "prepared") continue;
    const maintenance = await maintenancePause(session, environment);
    if (maintenance === undefined) continue;
    const { paused, restore } = maintenance;
    if (restore !== undefined) {
      const start = `${MOVE_COMMAND} --to ${session.accounts.b.accountId}`;
      throw finishRestore(paused, restore, await appCommand(session, start));
    }
    throw refusal(
      `${paused}. It can't go on during the move, whose finish needs those deploys, so ${session.zone} can't move now.`,
      await endMaintenance(session, recorded),
    );
  }
}

/**
 * Refuses the switch while an environment's deploys are paused for a database's promotion, or for
 * a rotation, a whole-server restore or PostgreSQL maintenance, of which only the restore goes on
 * during the move; unless the switch has `begun`, since the move can't be aborted then. A token that may not read
 * the pause counts as none, so the switch needs no new permission.
 */
export async function requireNoPauseToSwitch(
  session: MoveSession,
  begun: () => Promise<boolean>,
): Promise<void> {
  const forward = `after the switch this move only goes forward, so ${session.zone} can't switch now.`;
  for (const one of session.environments) {
    const { plan, environment } = one;
    const maintenance = await maintenancePause(session, one);
    if (maintenance !== undefined) {
      if (await begun()) return;
      const { paused, restore } = maintenance;
      if (restore !== undefined) {
        throw finishRestore(paused, restore, await appCommand(session, SWITCH_COMMAND));
      }
      throw refusal(
        `${paused}. It can't go on during the move, and ${forward}`,
        await endMaintenance(session, true),
      );
    }
    const pause = await readableDeployPause(session.github, plan);
    if (pause?.reason !== "promote") continue;
    if (await begun()) return;
    throw refusal(
      `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for a database's promotion whose files aren't published yet, and ${forward}`,
      `${await publishFirst(session, plan, environment)}, then run \`${await appCommand(session, SWITCH_COMMAND)}\` again.`,
    );
  }
}
