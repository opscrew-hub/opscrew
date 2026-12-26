import { dockerStops32Bit } from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { isOwnSwarmPlan } from "../own/swarm";
import { checkResult } from "../shared";
import {
  DOCKER_UPDATE_HINT,
  docker32BitProblem,
  isDockerGame,
  readDockerVersion,
} from "../shared/docker-32bit";

/**
 * A warning when the app's server runs the Docker in which 32-bit programs can't use the network
 * (#653); nothing on any other version, for a native game, or when it can't be read.
 */
export async function docker32BitChecks(
  deps: Pick<PhaseDeps, "audit" | "paths">,
  plan: DeployPlan,
  shell: () => Promise<RemoteExec | undefined>,
  flag: string,
): Promise<CheckResult[]> {
  if (linuxGsmOf(plan) !== undefined) return [];
  const remote = await shell().catch(() => undefined);
  if (remote === undefined) return [];
  const version = await readDockerVersion(remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read Docker's version (read-only)",
    target: plan.target.provider === "own" ? "own server" : "server",
    decision: "allow",
  });
  if (!dockerStops32Bit(version)) return [];
  const game = await isDockerGame(deps, plan);
  // Only the host plan of an app with its own server upgrades Docker, and only for a game.
  const planned =
    game &&
    plan.target.provider === "own" &&
    plan.target.shares === undefined &&
    !isOwnSwarmPlan(plan);
  return [
    checkResult(
      "docker-32-bit",
      "32-bit programs can use the network",
      "medium",
      "warn",
      `${docker32BitProblem("The server")} ${game ? "SteamCMD, which installs and updates many games, is one, so the game may not install or update." : "If your app's image has one, it can't connect."}`,
      {
        remediation: planned
          ? `Run \`opscrew provision${flag}\`: its host plan updates Docker, once you approve it. Then restart the game with \`opscrew restart${flag}\`.`
          : DOCKER_UPDATE_HINT,
      },
    ),
  ];
}
