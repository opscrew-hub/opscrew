/**
 * A move while the deploys are paused for a database's promotion (057, 100, T10022): the app's own
 * server held the primary, so `opscrew provision`, which publishes a promotion and ends its pause,
 * can't. The move ends it itself, right before its first deploy, after provision's own checks
 * (`replica/stay-paused.ts`): the deploys' branch holds the promoted plan, with each service on the
 * server it runs on now. Until it does, the move stops before it creates or stores anything, since
 * a deploy of the branch's old files would start an empty old primary on the new server.
 */
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { moveShell } from "../move/shells";
import { promotionNotRecorded } from "../provision/promotion";
import type { PromotePause } from "../replica/left-over";
import { promotionOnBranch, promotionRecorded } from "../replica/stay-paused";
import { planFile } from "../runners/words";
import { clearDeployPause, deployPauseOf, readableDeployPause } from "../shared/deploy-pause";
import { type MoveSession, moveOf } from "./session";
import { sideWords } from "./sides";
import { ABORT_COMMAND, RUN_COMMAND } from "./texts";
import { stepBefore } from "./window";

/**
 * The promotion's pause that the new side's first deploy has to end; `undefined` when the deploys
 * are paused for none. Read-only: the move asks before it starts, creates or stores anything.
 * `unchanged` ends its refusals.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the pause can't end yet: this computer's plan
 * doesn't record the promotion, or the branch's doesn't, or a deploy from there could still start a
 * database's old primary.
 */
export async function promotionToEnd(
  session: MoveSession,
  unchanged: string,
): Promise<PromotePause | undefined> {
  const { deps, plan, github, services } = session;
  const replicas = plan.deployment.replicas ?? {};
  // Without a promotion on record, a token that can't read the pause is stopped later, as always.
  const promoted = Object.values(replicas).some((record) => record.fencedAt !== undefined);
  const pause = await (promoted ? deployPauseOf : readableDeployPause)(github, plan);
  if (pause?.reason !== "promote") return undefined;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const again = `${RUN_COMMAND}${flags}`;
  if (!promotionRecorded(replicas, pause.since)) {
    throw promotionNotRecorded(plan, pause, {
      rerun: again,
      flags,
      defaultBranch: github.defaultBranch,
    });
  }
  // A plan keeps only stopped old primaries during a move, so no standby is read through this.
  const { merged, why } = await promotionOnBranch(github, plan, pause.since, (server) =>
    moveShell(deps, plan, services, server),
  );
  if (merged && why === undefined) return pause;
  const branch = workflowBranch(plan, github.defaultBranch);
  const file = planFile(plan);
  const { step, lost } = moveOf(session);
  // A server that is lost (105) publishes nothing, and its move can't be undone once it created one.
  const undo =
    step !== "started" && (lost === undefined || stepBefore(step, "created"))
      ? ` \`${ABORT_COMMAND}${flags}\` undoes the move.`
      : step === "started" && lost === undefined
        ? ` While the app's server still answers, \`opscrew provision${flags}\` publishes the promotion instead.`
        : "";
  const merge = `Commit this computer's ${file}, push it and merge it into ${branch}: the deploys stay paused, so that deploys nothing. Then run \`${again}\` again: it proposes the deployment files itself and ends the pause before its first deploy.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    deps.redactor.redact(
      `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for a database's promotion, and ${why ?? `${branch} does not hold the promoted ${file} yet`}. The first deploy on ${sideWords(plan.target, "new")} could point the app at the database's old primary. ${unchanged}`,
    ),
    {
      hint: `${
        why === undefined || why.startsWith(branch)
          ? merge
          : `Pull the latest ${file} (\`git pull\`), or check that database's servers, then run \`${again}\` again.`
      }${undo}`,
    },
  );
}

/**
 * Ends the promotion's pause for the new side's first deploy, after {@link promotionToEnd}'s
 * checks once more: the branch may have changed since. Asked once the branch holds the new side's
 * deploy files and the deploy secrets are the new side's, with the promoted database's address, so
 * every deploy from then on is of the promoted app.
 */
export async function endPromotionPause(session: MoveSession): Promise<void> {
  const { deps, plan, github } = session;
  const pause = await promotionToEnd(
    session,
    `The deploy secrets point to ${sideWords(plan.target, "new")} already; nothing was deployed.`,
  );
  if (pause === undefined) return;
  if (!(await clearDeployPause(deps, github, plan, "promote", pause.since))) return;
  deps.reporter.success(
    `The deploys of ${checkEnvironmentKey(plan)} resume: ${workflowBranch(plan, github.defaultBranch)} holds the promoted plan and the new side's files, and the deploy secrets the database's new address.`,
  );
}
