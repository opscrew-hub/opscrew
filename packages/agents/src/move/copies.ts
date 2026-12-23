/**
 * The app's copies on other servers and a move (feature 100, decision 11). A move's window stops
 * the app on its own server only, so a web copy or a worker on another server would keep writing
 * while the data is copied, and those writes would be lost. So a server's move (`retarget`), a
 * service's move and the bucket's window of a move to another Cloudflare account refuse while the
 * plan has such copies ({@link requireNoCopiesElsewhere}), and again at the window while one still
 * runs ({@link requireCopiesStopped}): a plan already scaled back may not be deployed yet.
 */
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import { appCopyServers, type DeployPlan, hasRemoteAppCopies } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import { serverWords } from "../shared";
import { confirmedServices, moveShell } from "./shells";

/** How a refusal names the move. */
export interface MoveWords {
  /** The move as the subject of a sentence: `a move to another server or host`. */
  what: string;
  /** The command to run again once the app runs on one server only. */
  again: string;
  /** The command that undoes the move in progress, which provision waits for. */
  abort?: string;
}

/**
 * Stops while `plan` runs the app's web process or a worker on other servers, naming them and how
 * to scale back. Reads only local files.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireNoCopiesElsewhere(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  words: MoveWords,
): Promise<void> {
  if (!hasRemoteAppCopies(plan)) return;
  const { paths } = deps;
  const flags = await commandFlags(paths.root, paths.environment, paths.app);
  const file = toPosixRelative(paths.root, paths.files.plan);
  const scaleBack = `cale back to one server: in ${file}, remove app.servers, each worker's servers and scaling.autoscale, and take each server that then runs nothing out of servers. Run \`opscrew design${flags}\`, then \`opscrew provision${flags}\`, merge its pull request and wait for the deploy to succeed. Then run \`${words.again}\` again; add the copies back after the move.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} also runs on ${listText(appCopyServers(plan).map(serverWords))}, and ${words.what} stops the app on its own server only: the copies there would keep writing while the data is copied, and those writes would be lost. Nothing was changed.`,
    {
      hint:
        words.abort === undefined
          ? `S${scaleBack}`
          : `Run \`${words.abort}\` first (\`opscrew provision${flags}\` waits for the move in progress), then s${scaleBack}`,
    },
  );
}

/** The app's web process and workers that run on one of its other servers. */
export interface RunningCopy {
  server: string;
  services: string[];
}

/**
 * The app's web process and workers that run on its other servers now, whatever the plan says
 * (read-only, over SSH as deploy); none, without a connection, for an app on one server.
 * @throws OpsCrewError when a server can't be reached or its Docker answers with an error: what
 * runs there is not known then.
 */
export async function runningCopies(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  again: string,
): Promise<RunningCopy[]> {
  const names = new Set(["app", ...plan.processes.workers.map((worker) => worker.name)]);
  const copies: RunningCopy[] = [];
  for (const { name: server } of plan.servers ?? []) {
    const shell = await moveShell(deps, plan, services, server);
    const running = (await confirmedServices(shell, plan, again)).filter((name) => names.has(name));
    if (running.length > 0) copies.push({ server, services: running });
  }
  return copies;
}

/** The stop for `copies` that still run at a move's window, with how to stop them. */
export function copiesStillRun(
  plan: DeployPlan,
  copies: readonly RunningCopy[],
  again: string,
): OpsCrewError {
  const where = copies.map((copy) => `${listText(copy.services)} on ${serverWords(copy.server)}`);
  const byHand = copies.map(
    (copy) =>
      `on ${serverWords(copy.server)}, run \`cd ${appDir(plan)} && docker compose stop ${copy.services.join(" ")}\``,
  );
  // A plan that still has the copies starts them again with its next deploy.
  const next = hasRemoteAppCopies(plan)
    ? `As deploy, stop them for the move: ${byHand.join("; ")}. Then run \`${again}\` again. The deploy it runs starts them again.`
    : `If the deploy that removes them has not run yet, merge its pull request and wait for it to succeed. Otherwise stop them by hand, as deploy: ${byHand.join("; ")}. Then run \`${again}\` again.`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} still runs on other servers (${listText(where)}). The copies there would keep writing while the data is copied, and those writes would be lost, so OpsCrew did not start the maintenance window: it stopped and copied nothing.`,
    { hint: next },
  );
}

/** Stops while the app's web process or a worker runs on another server ({@link runningCopies}). */
export async function requireCopiesStopped(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  again: string,
): Promise<void> {
  const copies = await runningCopies(deps, plan, services, again);
  if (copies.length > 0) throw copiesStillRun(plan, copies, again);
}
