/**
 * What an earlier command left unfinished when the app's server was lost (feature 105, decision
 * 13): a credential rotation, a rollback, a restore of the whole server or a PostgreSQL maintenance.
 * Each paused the app's deploys, and each ends only with that server's help, so the move either
 * ends it itself, as its first approval says, or refuses with a way on that needs no lost server.
 *
 * Nothing ends before the new server exists: until then an abort gives everything back.
 */
import { listText } from "@opscrew/core";
import {
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  postgresPauseVariable,
  runtimeDir,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { readPromotion, writePromotion } from "../promote/record";
import { pendingPostgresFile, pendingPostgresRelease } from "../provision/postgres-rebuild-stage";
import { rotateBesidesApp, serversBesidesApp } from "../rotate/server";
import { completePendingRotation } from "../rotate/values";
import {
  ADDON_ROTATION_HASH,
  dropPendingRotation,
  type PendingRotation,
  readPendingRotation,
  rotateCommand,
} from "../rotate/values-pending";
import { planFile } from "../runners/words";
import {
  clearDeployPause,
  type DeployPause,
  readableDeployPause,
  requireNoOtherPause,
} from "../shared/deploy-pause";
import { continued } from "../shared/errors";
import { serverWords } from "../shared/server-address";
import { hasExtraServers } from "../shared/servers";
import { refused } from "./lost-refusals";
import type { MoveSession } from "./session";
import { RUN_COMMAND } from "./texts";

/** Where a repository's variables are, for a hint that ends a pause by hand. */
const VARIABLES = "in GitHub: Settings → Secrets and variables → Actions → Variables";

/** How the user ends the environment's pause by hand. */
function removePause(plan: DeployPlan, variables: readonly string[] = []): string {
  const others = variables.map((name) => `, and delete the variable ${name}`).join("");
  return `remove ${checkEnvironmentKey(plan)} from the repository variable ${DEPLOY_PAUSED_VARIABLE}${others} (${VARIABLES}; delete ${DEPLOY_PAUSED_VARIABLE} when it holds nothing else)`;
}

/** The variable that also holds the deploys during a PostgreSQL maintenance. */
const postgresVariables = (plan: DeployPlan): string[] => {
  const variable = postgresPauseVariable(plan);
  return variable === undefined ? [] : [variable];
};

/**
 * Refuses while a PostgreSQL maintenance of the app is unfinished by this computer's record: what it
 * staged is in the plan and the release files already, and the server that held the rest is gone.
 * Everything it changed is in the repository, so the way on puts that back and forgets the rest.
 */
export async function requireNoPostgresRebuild(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<void> {
  const pending = await pendingPostgresRelease(deps);
  if (pending === undefined) return;
  const record = pendingPostgresFile(deps);
  if (pending.completed === true) {
    throw refused(
      `The PostgreSQL maintenance of ${pending.service} was done, but its record on this computer still waits for the lost server.`,
      `Delete ${record}, then run the same command again.`,
    );
  }
  const files = [
    planFile(plan),
    `${runtimeDir(plan)}/compose.yaml`,
    ...pending.workflowChanges.map((change) => change.path),
  ];
  throw refused(
    `The PostgreSQL maintenance of ${pending.service} never finished, and what it prepared was on the lost server.`,
    [
      "Nothing of it is needed any more. Undo it by hand:",
      `1. put its files back as they were before it: \`git checkout ${pending.base.slice(0, 12)} -- ${[...new Set(files)].join(" ")}\`, then commit them and merge them into ${pending.branch};`,
      `2. ${removePause(plan, postgresVariables(plan))};`,
      `3. delete ${record};`,
      "4. run the same command again. A copy of the data made before the maintenance fits those files.",
    ].join("\n"),
  );
}

/** A rotation that changed something already: more than shown, and no add-on's. */
const begun = (pending: PendingRotation): boolean =>
  pending.step !== "planned" && pending.hash !== ADDON_ROTATION_HASH;

/** What the first approval says of this computer's unfinished rotation. */
function rotationLine(plan: DeployPlan, pending: PendingRotation, flags: string): string {
  const names = listText(pending.names);
  if (pending.step === "planned") {
    return `The rotation of ${names} was planned but never approved. OpsCrew forgets it.`;
  }
  if (!begun(pending)) {
    return `The rotation of ${names} never finished. OpsCrew forgets its new values; after the move, \`${rotateCommand(pending.names, flags)}\` makes new ones.`;
  }
  const others = serversBesidesApp(plan, pending).map(serverWords);
  return `The rotation of ${names} never finished. The move finishes it: the new server starts with the new values${others.length === 0 ? "" : `, and OpsCrew gives them to ${listText(others)} too`}.`;
}

/**
 * What the move ends of an earlier command, for the approval that gives the lost server up.
 * Read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION` for what it can't end, with a way on that works without
 * the lost server.
 */
export async function lostLeftovers(session: MoveSession, old: DeployPlan): Promise<string[]> {
  const { deps, plan, github } = session;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const pending = await readPendingRotation(deps);
  const pause = await readableDeployPause(github, old);
  const again = "then run the same command again";
  if (pause?.reason === "postgres-rebuild") {
    throw refused(
      `The deploys of ${checkEnvironmentKey(old)} are paused since ${pause.since} for a PostgreSQL maintenance that another computer began, and what it prepared was on the lost server.`,
      `Run the same command on that computer: it says which files to put back. If you don't have it any more, make sure ${workflowBranch(old, github.defaultBranch)} holds opscrew/plan.yaml and the deployment files as they were before that maintenance, ${removePause(old, postgresVariables(old))}, ${again}.`,
    );
  }
  const lines = pending === undefined ? [] : [rotationLine(old, pending, flags)];
  if (pause?.reason === "rollback") return [...lines, rollbackLine(plan, pause, flags)];
  if (pause?.reason !== "rotation") {
    await requireNoOtherPause(deps, github, old, {
      branch: workflowBranch(old, github.defaultBranch),
      what: "the move",
      next: `Then run \`${RUN_COMMAND}\` again.`,
    });
    return lines;
  }
  const since = `The deploys of ${checkEnvironmentKey(old)} are paused since ${pause.since} for`;
  if (pause.restore !== undefined) {
    const { server: id } = pause.restore;
    if (!hasExtraServers(old)) {
      return [
        ...lines,
        `A restore of the lost server from the snapshot ${id} never finished. It ends here, and the deploys go on with the new server.`,
      ];
    }
    throw refused(
      `${since} a restore of a whole server from the snapshot ${id}, and OpsCrew can't tell which of the app's servers that was.`,
      `If it was the lost server, nothing is left to restore: ${removePause(old)}, ${again}. If it was one of the others, first check that its services run, since that restore did not end.`,
    );
  }
  if (pending?.hash === pause.hash && begun(pending)) return lines;
  throw refused(
    `${since} a credential rotation that began on another computer, which alone has its new values.`,
    `Run the same command on that computer: the move finishes the rotation. If you don't have it any more, ${removePause(old)}, ${again}: the new server then starts with the values this computer has.`,
  );
}

/** What the first approval says of a rollback, whose version the new side starts with. */
function rollbackLine(
  plan: DeployPlan,
  pause: Extract<DeployPause, { reason: "rollback" }>,
  flags: string,
): string {
  const version = `The app was rolled back to ${pause.commit.slice(0, 7)} on ${pause.since.slice(0, 10)}, and it starts with that version again.`;
  return stays(plan)
    ? `${version} Its deploys stay paused, as the rollback left them; once it runs again, \`opscrew rollback --resume${flags}\` ends that.`
    : `${version} Its deploys go on with the new server.`;
}

/** The workflow deploys a rolled-back image while its pin stays, except where only promotions do. */
const stays = (plan: DeployPlan): boolean =>
  followsBranch(plan) || plan.target.provider === "portainer";

/**
 * Ends what {@link lostLeftovers} said, right before the new side's deploy secrets are made: a
 * begun rotation's new values go to the app's servers that still run and become this computer's.
 * Each step can run again, so a run that stopped here goes on.
 */
export async function endLostLeftovers(session: MoveSession): Promise<void> {
  const { deps, plan, github, services } = session;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const pending = await readPendingRotation(deps);
  if (pending !== undefined && !begun(pending)) {
    await dropPendingRotation(deps);
    deps.reporter.info(`Forgot the unfinished rotation of ${listText(pending.names)}.`);
  } else if (pending !== undefined) {
    try {
      await rotateBesidesApp(
        deps,
        plan,
        pending,
        { again: `${RUN_COMMAND}${flags}`, flags },
        services.remote === undefined ? {} : { remote: services.remote },
      );
    } catch (error) {
      throw continued(error, {
        said: "The rotation that was unfinished when the server was lost has to end there first. Nothing was deployed.",
        fallback: "Fix what it names. ",
        next: `Then run \`${RUN_COMMAND}${flags}\` again to go on.`,
      });
    }
    // Before this computer forgets which rotation it was: the pause is found by its hash.
    await clearDeployPause(deps, github, plan, "rotation", pending.hash);
    // The report on the new server gets its dates when it is set up there.
    await completePendingRotation(deps, plan, stillPlanned(plan, pending), { report: false });
    deps.reporter.success(
      `Finished the rotation of ${listText(pending.names)}: ${plan.app.name} starts with the new values.`,
    );
  }
  const pause = await readableDeployPause(github, plan);
  if (pause?.reason === "rotation" && pause.restore !== undefined) {
    await clearDeployPause(deps, github, plan, "rotation", pause.hash);
  } else if (pause?.reason === "rollback" && !stays(plan)) {
    await keepRolledBack(session, pause);
    await clearDeployPause(deps, github, plan, "rollback", pause.since);
  }
}

/** The rotation without the services the plan no longer has, whose values nothing needs. */
function stillPlanned(plan: DeployPlan, pending: PendingRotation): PendingRotation {
  const names = new Set(plan.services.map((service) => service.name));
  return {
    ...pending,
    services: Object.fromEntries(
      Object.entries(pending.services).filter(([name]) => names.has(name)),
    ),
  };
}

/** Records the version the pause pinned, which another computer may have rolled back to. */
async function keepRolledBack(
  { deps, plan }: MoveSession,
  pause: Extract<DeployPause, { reason: "rollback" }>,
): Promise<void> {
  const { deploySource } = plan.environment ?? {};
  if ((await readPromotion(deps.paths))?.digest === pause.image) return;
  await writePromotion(deps.paths, {
    digest: pause.image,
    source: deploySource?.from === "promote" ? deploySource.source : "",
    runUrl: "",
    at: pause.since,
    services: plan.services.filter((service) => service.enabled).map(({ name }) => name),
  });
}
