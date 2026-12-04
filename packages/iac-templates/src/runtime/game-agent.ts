// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation, not JavaScript templates.
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  type GameServerAction,
  type GameServerBackupLimits,
  type GameServerUpdateLimits,
  type GameServerWritableConfig,
  gameServerAgentOf,
  gameServerPathIssue,
  normalizeGameRelativePath,
  onOneServer,
} from "@opscrew/plan-schema";
import {
  GAME_AGENT_PROXY_SOCKET,
  GAME_AGENT_PROXY_SOCKET_DIR,
  GAME_AGENT_PROXY_VOLUME,
  gameAgentProxyService,
  renderGameAgentCaddyfile,
} from "../addons/proxy";
import { appDir } from "../edge";
import { IMAGES } from "../pins";
import { runtimeDir } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { environmentName, planFilePath } from "../workflow/shared";
import { memoryLimit } from "./components";
import { renderGameAgentScript } from "./game-agent-script";
import { hardened } from "./services";

/** Game-server action agent Compose service name (ADR 0043). */
export const GAME_AGENT_SERVICE = "opscrew-game-agent";

/** Scoped Docker proxy Compose service name for the game-server action agent. */
export const GAME_AGENT_PROXY_SERVICE = "opscrew-game-agent-proxy";

/** Isolated outbound-only bridge network for the game-server action agent. */
export const GAME_AGENT_NETWORK = "game-agent";

/** Memory limit (MB) for the game-server action agent container. */
export const GAME_AGENT_MEMORY_MB = 64;

/** Memory limit (MB) for the game-server agent's scoped Docker proxy container. */
export const GAME_AGENT_PROXY_MEMORY_MB = 32;

/** File name of the read-only target-enforced bounds manifest (ADR 0043 D2). */
export const GAME_AGENT_BOUNDS_FILE = "game-agent.bounds.json";

/** File name of the redacted JSONL audit log on the target (ADR 0043 D4). */
export const GAME_AGENT_AUDIT_LOG_FILE = "game-agent.audit.jsonl";

/** Mount path of the read-only bounds manifest inside the agent container. */
export const GAME_AGENT_CONTAINER_BOUNDS_PATH = "/etc/opscrew/game-agent.bounds.json";

/** Mount path of the redacted audit log inside the agent container. */
export const GAME_AGENT_CONTAINER_AUDIT_LOG_PATH = "/var/log/opscrew/game-agent.audit.jsonl";

/** Mount path of the shared game data folder inside both `app` and `opscrew-game-agent`. */
export const GAME_AGENT_CONTAINER_DATA_DIR = "/game-data";

/** Env file holding ONLY the game-server agent's per-environment bearer token and WebSocket URL. */
export const GAME_AGENT_ENV_FILE = "game-agent.env";

/** The target-enforced read-only JSON bounds manifest written to `game-agent.bounds.json`. */
export interface GameAgentBoundsManifest {
  schemaVersion: 1;
  app: string;
  environment: string;
  service: "app";
  dataDir: string;
  worldDir?: string;
  auditLogPath: string;
  redactionSource: "container-env-and-agent-token";
  allowedActions: readonly GameServerAction[];
  writableConfigs: readonly GameServerWritableConfig[];
  updateLimits?: GameServerUpdateLimits;
  backupLimits?: GameServerBackupLimits;
  disclosure: string;
}

/** Host path of the redacted JSONL audit log on the target: `<appDir>/game-agent.audit.jsonl`. */
export function gameAgentAuditLogPath(plan: DeployPlan): string {
  return `${appDir(plan)}/${GAME_AGENT_AUDIT_LOG_FILE}`;
}

/**
 * Plain-English Constitution I / ADR 0043 D7 disclosure stating who on the server can exceed the
 * game-server action agent's standing-approval bounds.
 */
export function gameServerBoundsDisclosure(plan?: Pick<DeployPlan, "app" | "environment">): string {
  const scope =
    plan === undefined ? "this app and environment" : `${plan.app.name} (${environmentName(plan)})`;
  return (
    `The game-server action agent's bearer token is scoped to ${scope} and enforces the ` +
    `read-only bounds in ${GAME_AGENT_BOUNDS_FILE} on the server (verified against its ` +
    `plan-approved SHA-256 digest at startup). However, anything with root on the server, ` +
    `access to the deploy user, or access to the Docker daemon (including a self-hosted deploy ` +
    `runner running repository code in the \`docker\` group on that server) can alter the ` +
    `bounds manifest or the game container directly and exceed these bounds.`
  );
}

/**
 * Validates that the game-server action agent can be rendered for `plan`:
 * - target must be a cloud VPS or own Linux server (never serverless, hosting, managed cloud,
 *   Portainer, localhost, or a preview environment);
 * - no service, worker, or cron job may collide with the game agent's reserved Compose service names.
 * @throws OpsCrewError `INVALID_INPUT`
 */
export function checkGameServerAgent(plan: DeployPlan): void {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return;
  if (!onOneServer(plan.target.provider) || plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game-server action agent runs only on a persistent cloud server or your own Linux server (not ${plan.target.provider}${plan.environment?.previews ? " preview" : ""}).`,
      {
        hint: `Disable or remove \`gameServer.agent\` in ${planFilePath(plan)}, then run \`opscrew provision\` again.`,
      },
    );
  }
  const names = [
    ...plan.services.map((service) => ({ what: "service", name: service.name })),
    ...plan.processes.workers.map((worker) => ({ what: "worker", name: worker.name })),
    ...plan.processes.cron.map((job) => ({ what: "cron job", name: job.name })),
  ];
  const taken = names.find(
    ({ name }) => name === GAME_AGENT_SERVICE || name === GAME_AGENT_PROXY_SERVICE,
  );
  if (taken !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${taken.what} \`${taken.name}\` in ${planFilePath(plan)} has a name the game-server action agent uses for itself.`,
      { hint: `Rename it in ${planFilePath(plan)}, then run \`opscrew provision\` again.` },
    );
  }
}

/** Validates and normalizes a relative path before placing it in a Compose volume mount. */
function safeRelativeMountPath(rawPath: string, label: string): string {
  const issue = gameServerPathIssue(rawPath);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${label} "${rawPath}" is not allowed: ${issue}.`);
  }
  return normalizeGameRelativePath(rawPath);
}

/**
 * Shared folder bind mount added to the `app` Compose service when `gameServer.agent.enabled === true`
 * so the game container and `opscrew-game-agent` operate on the exact same game data folder.
 * Returns `[]` when `gameServer.agent` is absent or disabled (keeping existing plans byte-identical).
 */
export function gameAgentAppVolumes(plan: DeployPlan): string[] {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return [];
  const dataDir = safeRelativeMountPath(agent.dataDir, "gameServer.agent.dataDir");
  return [`./${dataDir}:${GAME_AGENT_CONTAINER_DATA_DIR}`];
}

/**
 * Builds the target-enforced bounds manifest object from `plan.gameServer.agent` (ADR 0043 D2).
 * Returns `undefined` when `plan.gameServer.agent` is absent or disabled.
 */
export function buildGameAgentBounds(plan: DeployPlan): GameAgentBoundsManifest | undefined {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return undefined;
  return {
    schemaVersion: 1,
    app: plan.app.name,
    environment: environmentName(plan),
    service: "app",
    dataDir: agent.dataDir,
    ...(agent.worldDir !== undefined ? { worldDir: agent.worldDir } : {}),
    auditLogPath: gameAgentAuditLogPath(plan),
    redactionSource: "container-env-and-agent-token",
    allowedActions: [...agent.allowedActions],
    writableConfigs: (agent.writableConfigs ?? []).map((entry) => ({
      path: entry.path,
      allowedKeys: [...entry.allowedKeys],
    })),
    ...(agent.updateLimits !== undefined ? { updateLimits: { ...agent.updateLimits } } : {}),
    ...(agent.backupLimits !== undefined ? { backupLimits: { ...agent.backupLimits } } : {}),
    disclosure: gameServerBoundsDisclosure(plan),
  };
}

/**
 * Renders `<runtimeDir>/game-agent.bounds.json` for `plan`, or `undefined` when `gameServer.agent`
 * is absent or disabled.
 */
export function renderGameAgentBounds(plan: DeployPlan): RenderedFile | undefined {
  const bounds = buildGameAgentBounds(plan);
  if (bounds === undefined) return undefined;
  return {
    path: `${runtimeDir(plan)}/${GAME_AGENT_BOUNDS_FILE}`,
    content: `${JSON.stringify(bounds, null, 2)}\n`,
    kind: "runtime",
  };
}

/**
 * Deterministic SHA-256 hex digest of the rendered `game-agent.bounds.json` manifest (ADR 0043 D1),
 * or `undefined` when `gameServer.agent` is absent or disabled. Embedded in Compose and surfaced
 * in host/provision plan approvals so any bound change requires a newly hash-approved plan.
 */
export function gameAgentBoundsHash(plan: DeployPlan): string | undefined {
  const file = renderGameAgentBounds(plan);
  if (file === undefined) return undefined;
  return sha256Hex(file.content);
}

/**
 * Plain-English standing-approval summary for host/provision plan prompts (ADR 0043 D1 & D7),
 * naming the approved actions, the exact bounds manifest SHA-256 digest, and who on the server can
 * exceed those bounds. Returns `undefined` when `gameServer.agent` is absent or disabled.
 */
export function gameAgentApprovalNote(plan: DeployPlan): string | undefined {
  const agent = gameServerAgentOf(plan);
  const hash = gameAgentBoundsHash(plan);
  if (agent === undefined || hash === undefined) return undefined;
  return (
    `Game-server standing approval (ADR 0043): permits [${agent.allowedActions.join(", ")}] ` +
    `on ${plan.app.name} (${environmentName(plan)}); bounds SHA-256 ${hash} (any change to ` +
    `these bounds requires a new hash-approved plan). ${gameServerBoundsDisclosure(plan)}`
  );
}

/**
 * Renders all runtime files needed for the game-server action agent (`game-agent.bounds.json`,
 * `game-agent/Caddyfile`, and `game-agent/game-agent.mjs`), or `[]` when
 * `plan.gameServer?.agent?.enabled !== true`.
 */
export function renderGameAgentFiles(plan: DeployPlan): RenderedFile[] {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return [];
  checkGameServerAgent(plan);
  const boundsFile = renderGameAgentBounds(plan);
  if (boundsFile === undefined) return [];
  const caddyfile: RenderedFile = {
    path: `${runtimeDir(plan)}/game-agent/Caddyfile`,
    content: renderGameAgentCaddyfile({
      project: plan.app.name,
      service: "app",
      allowedActions: agent.allowedActions,
    }),
    kind: "runtime",
  };
  const scriptFile: RenderedFile = {
    path: `${runtimeDir(plan)}/game-agent/game-agent.mjs`,
    content: renderGameAgentScript(),
    kind: "runtime",
  };
  return [boundsFile, caddyfile, scriptFile];
}

/** A Compose variable the deploy writes into `.env`, required. */
function deployId(name: string): string {
  return `\${${name}:?${name} is not set; deploy with the OpsCrew workflow}`;
}

/**
 * Compose services, isolated network, and scoped proxy socket volume for the game-server action
 * agent (ADR 0043 D2 & D4):
 * - `opscrew-game-agent`: outbound WebSocket only (zero published ports), read-only root, no
 *   capabilities, 64 MB limit, mounts `game-agent/game-agent.mjs` (`:ro`) and
 *   `game-agent.bounds.json` (`:ro`), verifies `OPSCREW_GAME_BOUNDS_SHA256` at startup, uses
 *   `required: false` for `game-agent.env` so `docker compose up` never fails before token setup,
 *   mounts the shared game data folder (never fragile single-file mounts) only when data actions
 *   are enabled, and never mounts `/var/run/docker.sock`, `.env`, `app.env`, `agent.env`, or SSH keys;
 * - `opscrew-game-agent-proxy`: `network_mode: "none"` Caddy proxy exposing only the approved
 *   actions on the single game service container `<project>-app-1` (never `containers/json`).
 */
export function gameAgentServices(
  plan: DeployPlan,
  opscrewVersion?: string,
): {
  services: Record<string, object>;
  networks: Record<string, object>;
  volumes: Record<string, object>;
} {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) {
    return { services: {}, networks: {}, volumes: {} };
  }
  checkGameServerAgent(plan);
  const boundsHash = gameAgentBoundsHash(plan);
  if (boundsHash === undefined) {
    return { services: {}, networks: {}, volumes: {} };
  }

  const volumes: string[] = [
    "./game-agent/game-agent.mjs:/game-agent/game-agent.mjs:ro",
    `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
    `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
    `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
  ];

  const needsConfigWrite = agent.allowedActions.includes("config-edit");
  const needsBackup =
    agent.allowedActions.includes("world-backup") || agent.allowedActions.includes("game-update");

  if (needsConfigWrite || needsBackup) {
    const dataDir = safeRelativeMountPath(agent.dataDir, "gameServer.agent.dataDir");
    if (needsConfigWrite) {
      // Folder mount avoids host-symlink mount pitfalls and supports atomic temp+rename writes;
      // game-agent.mjs confines edits to allowlisted paths/keys with O_NOFOLLOW + realpath.
      volumes.push(`./${dataDir}:${GAME_AGENT_CONTAINER_DATA_DIR}`);
    } else if (agent.backupLimits !== undefined) {
      // When config-edit is disabled, mount the live data folder read-only and only the
      // separate non-overlapping backup folder writable.
      const backupDir = safeRelativeMountPath(agent.backupLimits.dir, "backupLimits.dir");
      volumes.push(`./${dataDir}:${GAME_AGENT_CONTAINER_DATA_DIR}:ro`);
      volumes.push(`./${dataDir}/${backupDir}:${GAME_AGENT_CONTAINER_DATA_DIR}/${backupDir}`);
    }
  }

  const service = {
    image: IMAGES.nodeAlpine.ref,
    command: ["node", "--max-old-space-size=32", "/game-agent/game-agent.mjs"],
    restart: "unless-stopped",
    user: `${deployId("OPSCREW_DEPLOY_UID")}:${deployId("OPSCREW_DEPLOY_GID")}`,
    env_file: [{ path: GAME_AGENT_ENV_FILE, required: false }],
    environment: {
      OPSCREW_APP: plan.app.name,
      OPSCREW_ENVIRONMENT: environmentName(plan),
      OPSCREW_PROJECT: plan.app.name,
      OPSCREW_GAME_SERVICE: "app",
      OPSCREW_GAME_BOUNDS_FILE: GAME_AGENT_CONTAINER_BOUNDS_PATH,
      OPSCREW_GAME_BOUNDS_SHA256: boundsHash,
      OPSCREW_GAME_AUDIT_LOG: GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
      OPSCREW_GAME_HOST_AUDIT_LOG: gameAgentAuditLogPath(plan),
      DOCKER_HOST: GAME_AGENT_PROXY_SOCKET,
      ...(opscrewVersion !== undefined ? { OPSCREW_VERSION: opscrewVersion } : {}),
    },
    volumes,
    networks: [GAME_AGENT_NETWORK],
    read_only: true,
    ...memoryLimit(GAME_AGENT_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
  };

  return {
    services: {
      [GAME_AGENT_SERVICE]: service,
      [GAME_AGENT_PROXY_SERVICE]: gameAgentProxyService(
        GAME_AGENT_PROXY_MEMORY_MB,
        "./game-agent/Caddyfile",
      ),
    },
    networks: { [GAME_AGENT_NETWORK]: {} },
    volumes: { [GAME_AGENT_PROXY_VOLUME]: {} },
  };
}
