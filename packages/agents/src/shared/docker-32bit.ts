/**
 * Docker Engine 29.4.2 stops 32-bit programs in containers from using the network (#653): SteamCMD,
 * which installs and updates many games, is one. A game in Docker stops before any change there;
 * any other app gets a warning, since OpsCrew can't tell whether its image has such a program.
 */
import {
  DOCKER_32BIT_FIXED,
  DOCKER_WITHOUT_32BIT,
  dockerStops32Bit,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";

/** Updates Docker from Docker's own apt repository. */
export const DOCKER_UPDATE_COMMAND =
  "sudo apt-get update && sudo apt-get install --only-upgrade docker-ce docker-ce-cli containerd.io";

const FIX = `Update Docker on it to ${DOCKER_32BIT_FIXED} or newer`;
const RESTARTS = "Containers on it may restart meanwhile, other apps' too.";

/** How to update Docker on a server the user reaches themselves. */
export const DOCKER_UPDATE_HINT = `${FIX}: with Docker's own packages, run \`${DOCKER_UPDATE_COMMAND}\` as a user with sudo, or as root without \`sudo\` (on a server OpsCrew created, from the provider's console). ${RESTARTS} Then restart the app with \`opscrew restart\` if it already runs there.`;

/** What Docker 29.4.2 does on `where` ("Your server"). */
export function docker32BitProblem(where: string): string {
  return `${where} runs Docker ${DOCKER_WITHOUT_32BIT}, which stops 32-bit programs in containers from using the network.`;
}

/** True for a game that runs in Docker, not under native LinuxGSM (whose SteamCMD needs no Docker). */
export function isDockerGame(plan: Pick<DeployPlan, "gameServer">): boolean {
  return plan.gameServer !== undefined && linuxGsmOf(plan) === undefined;
}

/** Docker's version on the server of `remote` (read-only), or undefined when it can't be read. */
export async function readDockerVersion(remote: RemoteExec): Promise<string | undefined> {
  try {
    const result = await remote.run("docker version --format '{{.Server.Version}}'", {
      timeoutMs: 30_000,
    });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * {@link readDockerVersion} over the connection `open` makes, or undefined when it can't be made
 * either (no address yet, a tunnel that is down): what needs the server says so later on.
 */
export async function dockerVersionOver(
  open: () => Promise<RemoteExec | undefined>,
): Promise<string | undefined> {
  const remote = await open().catch(() => undefined);
  return remote === undefined ? undefined : readDockerVersion(remote);
}

/** Stops a game in Docker on a Docker OpsCrew doesn't upgrade; `hint` says how to update it. */
export function requireDockerFor32Bit(
  version: string | null | undefined,
  where: string,
  command: string,
  hint: string = DOCKER_UPDATE_HINT,
): void {
  if (!dockerStops32Bit(version)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${docker32BitProblem(where)} SteamCMD, which installs and updates many games, is one, so the game may not install or update there. Nothing was changed.`,
    { hint: `${hint} Run \`${command}\` again afterwards.` },
  );
}

/**
 * For the Docker `version` of an app OpsCrew doesn't upgrade it for: {@link requireDockerFor32Bit}
 * for a game in Docker, a warning for any other app in Docker, nothing for a native game.
 */
export function checkDockerFor32Bit(
  warn: (message: string) => void,
  plan: Pick<DeployPlan, "gameServer">,
  version: string | null | undefined,
  input: { where: string; command: string; hint?: string },
): void {
  if (isDockerGame(plan)) {
    requireDockerFor32Bit(version, input.where, input.command, input.hint);
  } else if (linuxGsmOf(plan) === undefined && dockerStops32Bit(version)) {
    warn(
      `${docker32BitProblem(input.where)} If your app's image has one, it can't connect. ${input.hint ?? DOCKER_UPDATE_HINT}`,
    );
  }
}

/** {@link DOCKER_UPDATE_HINT} for the host of the user's Portainer, which OpsCrew never changes. */
export const PORTAINER_DOCKER_HINT = `Update Docker on Portainer's host to ${DOCKER_32BIT_FIXED} or newer yourself, as you installed it there (OpsCrew never changes that host): containers there may restart meanwhile. Then restart the app's stack in Portainer.`;
