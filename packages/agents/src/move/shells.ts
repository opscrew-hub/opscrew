/**
 * How a move reaches the app's servers (feature 018): as `deploy` with the project's deploy key on
 * each one, as the deploy does, so the database dump each server writes is the one `scp -3` reads.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { appServerShell, connectionReach, serverLogin, serverWords } from "../shared";
import { hintOf } from "../shared/errors";

/** One of the app's servers as a move reaches it. */
export interface MoveShell {
  /** `app` or an extra server's name. */
  name: string;
  /** The deploy user's shell there. */
  remote: RemoteExec;
  /** The SSH port OpsCrew connects to there, with `remote.host`. */
  port: number;
}

/**
 * The deploy user's shell on the server `name` (`app` or an extra server), where the deploy logs
 * in, with the project's deploy key (`appServerShell`): at its login's address and port, or once
 * public SSH is closed at its private address and the port sshd listens on there
 * (`connectionReach`), its host key pinned under it, saying when this computer's tunnel looks down.
 * `services.remote` stands in for ssh in tests.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the server's address or login is not on this
 * computer.
 */
export async function moveShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  name: string,
): Promise<MoveShell> {
  const login = await serverLogin(deps, plan, name);
  const { port } = (await connectionReach(deps, plan, name, login)) ?? login;
  const remote = await appServerShell(deps, plan, login, services, name);
  return { name, remote, port };
}

/**
 * The services of the app's Compose project running on `shell`'s server (read-only); none when the
 * project is not there yet, or when Docker answers with an error. Where "nothing runs" lets data be
 * copied or deleted, use {@link confirmedServices}.
 * @throws OpsCrewError `COMMAND_FAILED` when the server does not answer over SSH.
 */
export async function runningServices(shell: MoveShell, plan: DeployPlan): Promise<string[]> {
  const result = await shell.remote.run(
    `cd ${appDir(plan)} && docker compose ps --status running --services`,
    { timeoutMs: 60_000 },
  );
  requireAnswer(shell, result, "opscrew provision");
  return result.exitCode === 0 ? linesOf(result.stdout) : [];
}

/**
 * {@link runningServices} for a step that loses data when it is wrong: none only when Docker says
 * so. Asks Compose where the app's folder has its compose file, and Docker for the containers with
 * the project's label either way, so a folder without that file can't hide them. `again` is the
 * command to run again after a stop.
 * @throws OpsCrewError `COMMAND_FAILED` when the server does not answer, or either answers with an
 * error.
 */
export async function confirmedServices(
  shell: MoveShell,
  plan: DeployPlan,
  again: string,
): Promise<string[]> {
  const running = await confirmedContainers(shell, plan, again);
  return [...new Set(running.map((one) => one.service))];
}

/** A running container of the app's Compose project. */
export interface RunningContainer {
  service: string;
  /** The image it was started from, where Docker named it. */
  image?: string;
}

/**
 * {@link confirmedServices}' containers with their images; a service may be there twice. `gone` is
 * the way on when the server doesn't answer because it no longer exists, added to that hint.
 */
export async function confirmedContainers(
  shell: MoveShell,
  plan: DeployPlan,
  again: string,
  gone?: string,
): Promise<RunningContainer[]> {
  const dir = appDir(plan);
  const look = shell.remote.run(
    `if [ -f ${dir}/compose.yaml ]; then cd ${dir} && docker compose ps --status running --services || exit 1; fi; docker ps --filter label=com.docker.compose.project=${plan.app.name} --format '{{.Label "com.docker.compose.service"}}|{{.Image}}'`,
    { timeoutMs: 60_000 },
  );
  let result: CommandResult;
  try {
    result = await look;
    requireAnswer(shell, result, again);
  } catch (error) {
    // Over the private network, a server that doesn't answer is an error of its own.
    if (gone === undefined || !(error instanceof OpsCrewError)) throw error;
    throw new OpsCrewError(error.code, error.message, { hint: `${hintOf(error)}${gone}` });
  }
  if (result.exitCode !== 0) {
    const server = serverWords(shell.name);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not see what of ${plan.app.name} runs on ${server}: Docker there answered with an error (exit code ${result.exitCode}), so OpsCrew goes no further.`,
      {
        hint: `On ${server}, run \`docker ps\` and, in ${dir}, \`docker compose ps\` as deploy to see why, fix that, then run \`${again}\` again.`,
      },
    );
  }
  return linesOf(result.stdout).map((line) => {
    const [service = "", image] = line.split("|");
    return { service, ...(image === undefined || image === "" ? {} : { image }) };
  });
}

/** @throws OpsCrewError `COMMAND_FAILED` when `shell`'s server did not answer over SSH. */
function requireAnswer(shell: MoveShell, result: CommandResult, again: string): void {
  if (result.exitCode !== 255 && result.timedOut !== true) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not reach ${serverWords(shell.name)} over SSH to see what runs there.`,
    { hint: `Check that it is on and reachable, then run \`${again}\` again.` },
  );
}

function linesOf(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}
