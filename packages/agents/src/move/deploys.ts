/**
 * The app's deploys, paused during a move's maintenance window (feature 018): the repository
 * variable `OPSCREW_DEPLOY_PAUSED` names the app's environment with reason `move`, so the deploy
 * workflow skips its deploy job while the window runs, and the window starts only once no deploy
 * of the app runs. A credential rotation (feature 025) pauses them the same way, by its own entry.
 */
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { followsBranch } from "../environments/branches";
import type { GitHubSetup } from "../provision/credentials";
import type { ProvisionServices } from "../provision/types";
import {
  clearDeployPause,
  deployPauseOf,
  namedPauseOf,
  pauseForWindow,
  pinnedText,
  promoteWindowText,
  rotationWindowText,
  setDeployPause,
  waitForDeploys,
} from "../shared/deploy-pause";

type Deps = Pick<PhaseDeps, "audit" | "clock" | "reporter">;
type GitHub = Pick<GitHubSetup, "api" | "owner" | "repo">;

/**
 * Runs `window` with the app's deploys paused: the variable set, then a wait for the deploys that
 * run, and the variable cleared however `window` ends (a failure to clear it is a warning saying
 * how to clear it by hand); the pause of a database's promotion or a rollback stays as it is
 * ({@link pauseForWindow}).
 * `command` holds the pause (`opscrew retarget` in a move between
 * targets, else `opscrew provision`): a deploy that still runs says to run it again.
 */
export async function withDeploysPaused<T>(
  deps: Deps,
  github: GitHub,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "sleep" | "now">,
  command: string,
  window: () => Promise<T>,
): Promise<T> {
  await pauseForWindow(deps, github, plan, deps.clock.now().toISOString());
  try {
    await waitForDeploys(deps, github, plan, services, {
      outcome: "the maintenance window did not start. Nothing was changed on the servers.",
      hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions), then run \`${command}\` again.`,
    });
    return await window();
  } finally {
    await resumeDeploys(deps, github, plan);
  }
}

/**
 * Runs `deploy`, a run of the deploy workflow with an image, inside a window's
 * {@link withDeploysPaused}. The workflow of an environment that follows a branch deploys a named
 * image while its deploys are paused; one that takes only promotions skips it, so there the
 * window's own pause ends for the run. Then it is set again, with a wait for a deploy that came
 * meanwhile. When `deploy` fails the pause stays ended, as the window ends then.
 */
export async function withDeployInWindow<T>(
  deps: Deps,
  github: GitHub,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "sleep" | "now">,
  command: string,
  deploy: () => Promise<T>,
): Promise<T> {
  if (followsBranch(plan)) return deploy();
  await clearDeployPause(deps, github, plan, "move");
  const result = await deploy();
  await pauseForWindow(deps, github, plan, deps.clock.now().toISOString());
  await waitForDeploys(deps, github, plan, services, {
    outcome: "OpsCrew did not go on.",
    hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions), then run \`${command}\` again.`,
  });
  return result;
}

/**
 * Runs `window`, the credential rotation `hash`'s changes (or its undo), with the app's deploys
 * paused as {@link withDeploysPaused} does, by the rotation's own entry (`rotation`), but resumes
 * them only once `window` succeeds: a failed one keeps them paused, so no deploy runs on a change
 * made half way, until the rotation or its undo is run to its end (`command` goes on). When a
 * deploy still runs and `window` never starts, the deploys are paused as they were before (an
 * earlier run's pause stays); so they are when `ready`, asked once no deploy runs, stops it. A
 * whole-server restore's rotation marks its entry with `restore`.
 */
export async function withDeploysPausedUntilDone<T>(
  deps: Deps,
  github: GitHub,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "sleep" | "now">,
  rotation: {
    command: string;
    hash: string;
    /** The run, where its pause says which one it is. */
    run?: string;
    restore?: { server: string };
    ready?: () => Promise<void>;
  },
  window: () => Promise<T>,
): Promise<T> {
  const before = await setDeployPause(deps, github, plan, {
    reason: "rotation",
    since: deps.clock.now().toISOString(),
    hash: rotation.hash,
    ...(rotation.run === undefined ? {} : { run: rotation.run }),
    ...(rotation.restore === undefined ? {} : { restore: rotation.restore }),
  });
  try {
    await waitForDeploys(deps, github, plan, services, {
      outcome: "nothing was changed on the servers.",
      hint: `Let it end (https://github.com/${github.owner}/${github.repo}/actions), then run \`${rotation.command}\` again.`,
    });
    await rotation.ready?.();
  } catch (error) {
    if (before === undefined) await resumeDeploys(deps, github, plan, "rotation");
    throw error;
  }
  const result = await window();
  await resumeDeploys(deps, github, plan, "rotation");
  return result;
}

/**
 * Refuses, before any change, while a move or another credential rotation pauses the app's deploys
 * in GitHub (`OPSCREW_DEPLOY_PAUSED`), and while a rollback pins them: a rotation pauses them
 * itself and resumes them at its end, which would end the pin. Only the rotation's own pause (`own`:
 * its hash, once it began) is kept since it stopped. `again` goes on, `flags` are the commands'.
 * With `needsDeploy` the rotation doesn't pause the deploys but starts one, which any pause stops.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming what holds the deploys and how to end it.
 */
export async function requireNoOtherPause(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  github: { api: Pick<GitHubSetup["api"], "getRepoVariable">; owner: string; repo: string },
  plan: DeployPlan,
  rotation: { own: string | undefined; again: string; flags: string; needsDeploy?: boolean },
): Promise<void> {
  const { own, again, flags } = rotation;
  const pause = await deployPauseOf(github, plan);
  if (pause === undefined || (pause.reason === "rotation" && pause.hash === own)) return;
  const key = checkEnvironmentKey(plan);
  if (pause.reason === "postgres-rebuild") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The PostgreSQL rebuild has held the deploys of ${key} since ${pause.since}. Finish or recover it with opscrew provision before rotating credentials. Nothing was changed.`,
      { hint: `Run \`opscrew provision${flags}\` first, then \`${again}\` again.` },
    );
  }
  if (pause.reason === "rotation") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${key} are paused since ${pause.since} for ${await rotationWindowText(deps, plan, flags, pause.hash, pause.restore)}, so this rotation can't begin. Nothing was changed.`,
      {
        hint: `${namedPauseOf(pause.hash, deps.paths.environment, plan.app.name) === undefined ? "Finish or undo" : "Finish"} that rotation first, then run \`${again}\` again.`,
      },
    );
  }
  if (pause.reason === "move") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${key} are paused for a move since ${pause.since} (the repository variable ${DEPLOY_PAUSED_VARIABLE}), and OpsCrew does not rotate credentials while the app moves. Nothing was changed.`,
      {
        hint: `Let the move finish, then run \`${again}\` again. If no move runs (an earlier run of OpsCrew was stopped), remove ${key} from ${DEPLOY_PAUSED_VARIABLE} in the repository's Settings → Secrets and variables → Actions → Variables first.`,
      },
    );
  }
  if (pause.reason === "promote") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${key} are paused since ${pause.since} for ${promoteWindowText(flags)}, so this rotation can't begin. Nothing was changed.`,
      { hint: `Run \`opscrew provision${flags}\` first, then \`${again}\` again.` },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${key} are paused since ${pause.since}: ${pinnedText(pause)}. ${rotation.needsDeploy === true ? "This rotation needs a deploy, which that pin stops." : "A rotation pauses the deploys itself and resumes them at its end, which would end that pin."} Nothing was changed.`,
    { hint: `Run \`opscrew rollback${flags} --resume\` first, then \`${again}\` again.` },
  );
}

/**
 * Removes the app's environment's entry of `reason` (a `move`'s by default) from
 * `OPSCREW_DEPLOY_PAUSED` when it is there (after a window, or one an earlier run left when it was
 * stopped), never another reason's; a failure is a warning saying how to remove it by hand.
 */
export async function resumeDeploys(
  deps: Deps,
  github: GitHub,
  plan: DeployPlan,
  reason: "move" | "rotation" = "move",
): Promise<void> {
  await clearDeployPause(deps, github, plan, reason).catch((error: unknown) =>
    deps.reporter.warn(
      `OpsCrew could not resume the deploys of ${checkEnvironmentKey(plan)} (${failureReason(error)}). Remove ${checkEnvironmentKey(plan)} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables), or the deploys stay paused.`,
    ),
  );
}
