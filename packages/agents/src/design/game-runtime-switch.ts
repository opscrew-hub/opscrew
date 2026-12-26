/**
 * Eligibility checks and clean transitions when `opscrew design` switches a deployed Docker game
 * to bare-metal LinuxGSM (or switches between Docker and native LinuxGSM), so `opscrew game
 * migrate` can apply it safely and unsupported targets stay refused (issue #632).
 */
import { DOCKER_LINUXGSM_HOME, isGameMigrationDenied } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  DEFAULT_GAME_APP_DATA_PATH,
  type DeployPlan,
  type GameServerWritableConfig,
  gameServerAgentOf,
  isCloudTarget,
  normalizeContainerPath,
} from "@opscrew/plan-schema";
import { rebaseAgentDataPath, rebaseWritableConfigEntry } from "../game-migrate/plans";
import { hasDeployment } from "../shared";

type Worker = DeployPlan["processes"]["workers"][number];
type GameAgent = NonNullable<NonNullable<DeployPlan["gameServer"]>["agent"]>;

/** Name of the container worker shipped in OpsCrew's Docker game catalog templates. */
export const CATALOG_AGENT_WORKER_NAME = "agent";

/**
 * Matches the command used by OpsCrew's Docker game catalog `agent` worker (`node agent.mjs`,
 * `node ./agent.mjs`, `node /app/agent.mjs`, `node /game-agent/game-agent.mjs`, etc.) without
 * matching custom user workers such as `node custom-agent.mjs`.
 */
const CATALOG_AGENT_WORKER_COMMAND_RE =
  /^node\s+(?:(?:\.\/|\/(?:[A-Za-z0-9._-]+\/)*)?(?:game-)?agent\.m?js)(?:\s+.*)?$/;

/** Plain-English note emitted when `design` drops the Docker catalog `agent` worker for native LinuxGSM. */
export const DROPPED_CATALOG_AGENT_WORKER_NOTE =
  'Dropped worker "agent": bare-metal LinuxGSM runs no container workers (its native game agent runs under systemd instead).';

export function isCatalogAgentWorker(worker: Worker): boolean {
  return (
    worker.name === CATALOG_AGENT_WORKER_NAME &&
    worker.enabled &&
    CATALOG_AGENT_WORKER_COMMAND_RE.test(worker.command.trim())
  );
}

/**
 * Handles `processes.workers` when designing a bare-metal LinuxGSM plan (issue #632, re-review
 * finding 2):
 * - Drops an enabled `agent` worker when switching from Docker to native OR when it matches the
 *   Docker catalog's `agent` worker command (so repeated `opscrew design` runs with the catalog's
 *   `declared.yaml` keep dropping it without manual edits).
 * - Leaves disabled workers untouched (preserving unchanged native plan bytes).
 * - Refuses any other enabled worker by name in `design` (without changing `plan.yaml`).
 */
export function dropNativeCatalogAgentWorker(
  workers: readonly Worker[],
  options: { isNative: boolean; switchingFromDockerToNative: boolean },
): { workers: Worker[]; dropped: boolean; note?: string } {
  if (!options.isNative) return { workers: [...workers], dropped: false };
  const kept: Worker[] = [];
  const refusedWorkers: Worker[] = [];
  let dropped = false;
  for (const worker of workers) {
    if (!worker.enabled) {
      kept.push(worker);
      continue;
    }
    if (
      worker.name === CATALOG_AGENT_WORKER_NAME &&
      (options.switchingFromDockerToNative ||
        CATALOG_AGENT_WORKER_COMMAND_RE.test(worker.command.trim()))
    ) {
      dropped = true;
      continue;
    }
    refusedWorkers.push(worker);
  }
  if (refusedWorkers.length > 0) {
    const names = refusedWorkers.map((w) => `"${w.name}"`).join(", ");
    const label = refusedWorkers.length === 1 ? `worker ${names}` : `workers ${names}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Bare-metal LinuxGSM has no app image, so it cannot run ${label}. opscrew/plan.yaml was not changed.`,
      {
        hint: `Remove ${names} from processes.workers (or set enabled: false) in opscrew/declared.yaml, then run \`opscrew design\` again.`,
      },
    );
  }
  return {
    workers: kept,
    dropped,
    ...(dropped ? { note: DROPPED_CATALOG_AGENT_WORKER_NOTE } : {}),
  };
}

/**
 * Rebases runtime-relative agent paths (`worldDir`, `writableConfigs`, `buildMarkerPath`) and sets
 * `appDataPath` and `console` when switching `game.runtime` between `"docker"` and `"linuxgsm"`
 * without an explicit `game.agent` replacement in `opscrew/declared.yaml` (issue #632 item 6).
 *
 * Reuses {@link rebaseAgentDataPath} and {@link rebaseWritableConfigEntry} (built on
 * `canonicalAgentHomePath` in `game-migrate/plans.ts`) so `design` and `game migrate` never drift
 * apart. Refuses by field name when a user-written path has no counterpart on the target runtime.
 * Returns `agent` unchanged when the runtime does not change.
 */
export function rebaseAgentForRuntimeSwitch(
  agent: GameAgent | undefined,
  fromRuntime: "docker" | "linuxgsm" | undefined,
  toRuntime: "docker" | "linuxgsm" | undefined,
  options: { skipBuildMarker?: boolean } = {},
): GameAgent | undefined {
  if (
    agent === undefined ||
    fromRuntime === undefined ||
    toRuntime === undefined ||
    fromRuntime === toRuntime
  ) {
    return agent;
  }
  // Only `docker-linuxgsm` Docker games (`appDataPath: "/data"`) use the LinuxGSM `/data/serverfiles/`
  // layout. Undeployed non-LinuxGSM Docker plans (e.g. custom `appDataPath: "/island"` in FR-8967)
  // keep their paths for `nativeGameAgent` to adjust console/RCON; deployed ones are already refused
  // by `checkDockerToNativeSwitch`.
  if (
    fromRuntime === "docker" &&
    toRuntime === "linuxgsm" &&
    normalizeContainerPath(agent.appDataPath) !== DOCKER_LINUXGSM_HOME
  ) {
    return agent;
  }
  const unmappable: string[] = [];
  let worldDir = agent.worldDir;
  if (agent.worldDir !== undefined) {
    const rebased = rebaseAgentDataPath(agent.worldDir, fromRuntime, toRuntime);
    if (rebased === undefined) {
      unmappable.push(`gameServer.agent.worldDir ("${agent.worldDir}")`);
    } else {
      worldDir = rebased;
    }
  }
  let writableConfigs = agent.writableConfigs;
  if (agent.writableConfigs !== undefined) {
    const next: GameServerWritableConfig[] = [];
    for (const cfg of agent.writableConfigs) {
      const rebased = rebaseWritableConfigEntry(cfg, fromRuntime, toRuntime);
      if (rebased === undefined) {
        unmappable.push(`gameServer.agent.writableConfigs ("${cfg.path}")`);
      } else {
        next.push(rebased);
      }
    }
    writableConfigs = next;
  }
  let buildMarkerPath = agent.updateLimits?.buildMarkerPath;
  if (options.skipBuildMarker !== true && agent.updateLimits?.buildMarkerPath !== undefined) {
    const rebased = rebaseAgentDataPath(agent.updateLimits.buildMarkerPath, fromRuntime, toRuntime);
    if (rebased === undefined) {
      unmappable.push(
        `gameServer.agent.updateLimits.buildMarkerPath ("${agent.updateLimits.buildMarkerPath}")`,
      );
    } else {
      buildMarkerPath = rebased;
    }
  }
  if (unmappable.length > 0) {
    const toLabel = toRuntime === "linuxgsm" ? "bare-metal LinuxGSM" : "Docker";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot switch game runtime to ${toLabel} because ${unmappable.join(", ")} ${unmappable.length === 1 ? "has" : "have"} no counterpart on ${toLabel} (native paths live under serverfiles/). plan.yaml was not changed.`,
      {
        hint: `Update ${unmappable.join(", ")} in opscrew/declared.yaml (or opscrew/plan.yaml) so each path fits ${toLabel}, or keep the current game.runtime, then run \`opscrew design\` again.`,
      },
    );
  }
  const updateLimits =
    agent.updateLimits === undefined
      ? undefined
      : {
          ...agent.updateLimits,
          ...(buildMarkerPath === undefined ? {} : { buildMarkerPath }),
        };
  return {
    ...agent,
    ...(toRuntime === "docker"
      ? { appDataPath: DOCKER_LINUXGSM_HOME, console: "linuxgsm" as const }
      : { appDataPath: DEFAULT_GAME_APP_DATA_PATH }),
    ...(worldDir === undefined ? {} : { worldDir }),
    ...(writableConfigs === undefined ? {} : { writableConfigs }),
    ...(updateLimits === undefined ? {} : { updateLimits }),
  };
}

export interface DockerToNativeSwitchInput {
  readonly previous: DeployPlan;
  readonly fresh: DeployPlan;
  readonly gameServer: DeployPlan["gameServer"];
  readonly ownServerApps?: readonly string[] | undefined;
}

function targetLabel(plan: DeployPlan): string {
  const { target } = plan;
  if (target.provider === "portainer") return "Portainer";
  if (target.provider === "own" && target.swarm === true) return "a Docker Swarm server";
  if (target.provider === "localhost") return "this computer (localhost)";
  return `"${target.provider}"`;
}

function isMigrationTarget(plan: DeployPlan): boolean {
  return (
    isCloudTarget(plan.target) || (plan.target.provider === "own" && plan.target.swarm !== true)
  );
}

/**
 * Checks whether an existing deployed Docker plan (`previous`) may switch to bare-metal LinuxGSM
 * in `opscrew design` so the user can apply the switch with `opscrew game migrate`.
 *
 * Returns `false` when this is not a deployed Docker -> native transition.
 * Returns `true` when the transition is eligible for `opscrew game migrate`.
 * Throws `PHASE_PRECONDITION` with the exact plain-English reason (leaving `plan.yaml` unchanged)
 * whenever `opscrew game migrate` cannot perform the move (Portainer, Swarm, a shared server,
 * encryption at rest, Cloudflare move, another Docker image, or a denied game).
 */
export function checkDockerToNativeSwitch(input: DockerToNativeSwitchInput): boolean {
  const { previous, fresh, gameServer, ownServerApps } = input;
  if (
    gameServer?.runtime !== "linuxgsm" ||
    previous.gameServer?.runtime === "linuxgsm" ||
    !hasDeployment(previous)
  ) {
    return false;
  }

  const refuseError = (reason: string, hint: string): OpsCrewError =>
    new OpsCrewError("PHASE_PRECONDITION", `${reason} plan.yaml was not changed.`, { hint });

  // 1. Supported target (cloud VPS OpsCrew created or standalone user-owned Linux server).
  if (!isMigrationTarget(previous) || !isMigrationTarget(fresh)) {
    const where = !isMigrationTarget(previous) ? targetLabel(previous) : targetLabel(fresh);
    throw refuseError(
      `An existing Docker deployment on ${where} cannot switch to bare-metal LinuxGSM: \`opscrew game migrate\` works only on a cloud server OpsCrew created or a standalone Linux server you own.`,
      "Set game.runtime back to docker in opscrew/declared.yaml and run `opscrew design` again, or move the app to a dedicated cloud or Linux server first.",
    );
  }

  // 2. Shared server (`target.shares`, other OpsCrew apps on the server, or shared cloud state).
  const sharedWith =
    (previous.target.provider === "own" ? previous.target.shares?.app : undefined) ??
    (fresh.target.provider === "own" ? fresh.target.shares?.app : undefined);
  if (sharedWith !== undefined) {
    throw refuseError(
      `An existing Docker deployment sharing "${sharedWith}"'s server (\`target.shares\`) cannot switch to bare-metal LinuxGSM: \`opscrew game migrate\` requires a server of its own.`,
      "Set game.runtime back to docker in opscrew/declared.yaml, or move this app to a server of its own with `opscrew retarget` first.",
    );
  }
  const otherApps = (ownServerApps ?? []).filter((name) => name !== previous.app.name);
  if (otherApps.length > 0) {
    throw refuseError(
      `An existing Docker deployment on a shared server (also running ${otherApps.join(", ")}) cannot switch to bare-metal LinuxGSM: \`opscrew game migrate\` requires a server of its own.`,
      "Set game.runtime back to docker in opscrew/declared.yaml, or move the other apps off this server first.",
    );
  }
  if (
    isCloudTarget(previous.target) &&
    ((previous.target.sharedPorts !== undefined && previous.target.sharedPorts.length > 0) ||
      previous.target.sharedWeb !== undefined)
  ) {
    throw refuseError(
      "An existing Docker deployment on a shared server cannot switch to bare-metal LinuxGSM: other OpsCrew apps share this server, and `opscrew game migrate` requires a server of its own.",
      "Set game.runtime back to docker in opscrew/declared.yaml, or remove the other apps from this server first.",
    );
  }

  // 3. Encryption at rest (`dataEncryption`) or Cloudflare move in progress.
  if (previous.dataEncryption !== undefined || fresh.dataEncryption !== undefined) {
    throw refuseError(
      "An existing Docker deployment with encryption at rest (`dataEncryption`) cannot switch to bare-metal LinuxGSM: `opscrew game migrate` does not support `dataEncryption` yet.",
      "Set game.runtime back to docker in opscrew/declared.yaml, or disable `dataEncryption` and run `opscrew provision` first.",
    );
  }
  if (previous.cloudflareMove !== undefined) {
    throw refuseError(
      "An existing Docker deployment cannot switch to bare-metal LinuxGSM while a Cloudflare move is in progress.",
      "Finish or abort the Cloudflare move with `opscrew cloudflare move --finish` or `--abort` first, then run `opscrew design` again.",
    );
  }

  // 4. Docker source must be a `docker-linuxgsm` game (`agent.enabled`, `appDataPath: /data`, `console: linuxgsm`).
  const prevAgent = gameServerAgentOf(previous);
  if (prevAgent === undefined) {
    throw refuseError(
      "An existing Docker deployment without an enabled `docker-linuxgsm` game agent cannot switch to bare-metal LinuxGSM in place. Both would use the same game ports, and `opscrew game migrate` only moves `docker-linuxgsm` games.",
      "Set game.runtime back to docker in opscrew/declared.yaml and run `opscrew design` again. To switch another image, back up the game and use a fresh dedicated server.",
    );
  }
  if (normalizeContainerPath(prevAgent.appDataPath) !== DOCKER_LINUXGSM_HOME) {
    throw refuseError(
      `An existing Docker deployment using \`gameServer.agent.appDataPath: "${prevAgent.appDataPath}"\` (not "${DOCKER_LINUXGSM_HOME}") cannot switch to bare-metal LinuxGSM: \`opscrew game migrate\` only moves \`docker-linuxgsm\` images.`,
      "Set game.runtime back to docker in opscrew/declared.yaml and run `opscrew design` again. To switch another image, back up the game and use a fresh dedicated server.",
    );
  }
  if (prevAgent.console !== "linuxgsm") {
    throw refuseError(
      `An existing Docker deployment using \`gameServer.agent.console: "${prevAgent.console ?? "attach"}"\` (not "linuxgsm") cannot switch to bare-metal LinuxGSM: \`opscrew game migrate\` only moves \`docker-linuxgsm\` images.`,
      "Set game.runtime back to docker in opscrew/declared.yaml and run `opscrew design` again. To switch another image, back up the game and use a fresh dedicated server.",
    );
  }

  // 5. Denylist (`hytserver`).
  const serverScript = gameServer.linuxgsm?.serverScript;
  if (serverScript !== undefined && isGameMigrationDenied(serverScript)) {
    throw refuseError(
      `Game "${serverScript}" cannot switch from Docker to bare-metal LinuxGSM: its saved credentials depend on /etc/machine-id and \`opscrew game migrate\` refuses it.`,
      `Keep "${serverScript}" on Docker in opscrew/declared.yaml, or set up a fresh server on bare-metal LinuxGSM.`,
    );
  }

  return true;
}

/** Plain-English note shown by `design` when a deployed Docker game switches to bare-metal LinuxGSM. */
export function dockerToNativeDesignNote(flags = ""): string {
  return `This plan switches an existing Docker game to bare-metal LinuxGSM. Apply it with \`opscrew game migrate${flags}\` — \`opscrew provision\` and other deploy commands will refuse it so the Docker and native game servers never run together.`;
}
