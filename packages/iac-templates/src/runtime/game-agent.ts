// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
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

/** Env file holding ONLY the game-server agent's per-environment bearer token and WebSocket URL. */
export const GAME_AGENT_ENV_FILE = "game-agent.env";

/** The target-enforced read-only JSON bounds manifest written to `game-agent.bounds.json`. */
export interface GameAgentBoundsManifest {
  schemaVersion: 1;
  app: string;
  environment: string;
  service: "app";
  auditLogPath: string;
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
    `read-only bounds in ${GAME_AGENT_BOUNDS_FILE} on the server. However, anything with root ` +
    `on the server, access to the deploy user, or access to the Docker daemon (including a ` +
    `self-hosted deploy runner running repository code in the \`docker\` group on that server) ` +
    `can alter the bounds manifest or the game container directly and exceed these bounds.`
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
    auditLogPath: gameAgentAuditLogPath(plan),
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
 * Renders all runtime files needed for the game-server action agent (`game-agent.bounds.json` and
 * `game-agent/Caddyfile`), or an empty array when `plan.gameServer?.agent?.enabled !== true`.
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
  return [boundsFile, caddyfile];
}

/** A Compose variable the deploy writes into `.env`, required. */
function deployId(name: string): string {
  return `\${${name}:?${name} is not set; deploy with the OpsCrew workflow}`;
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
 * Compose services, isolated network, and scoped proxy socket volume for the game-server action
 * agent (ADR 0043 D2 & D4):
 * - `opscrew-game-agent`: outbound WebSocket only (zero published ports), read-only root, no
 *   capabilities, 64 MB limit, mounts `game-agent.bounds.json` read-only (`:ro`), mounts ONLY its
 *   scoped proxy socket, audit log, and approved config/backup paths — never `/var/run/docker.sock`,
 *   `.env`, `app.env`, `agent.env`, or SSH keys;
 * - `opscrew-game-agent-proxy`: `network_mode: "none"` Caddy proxy exposing only the approved
 *   actions on the single game service container.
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

  const volumes: string[] = [
    `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
    `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
    `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
  ];

  if (agent.allowedActions.includes("config-edit") && agent.writableConfigs !== undefined) {
    for (const entry of agent.writableConfigs) {
      const rel = safeRelativeMountPath(entry.path, "writableConfigs.path");
      volumes.push(`./game-data/${rel}:/game-data/${rel}`);
    }
  }

  if (
    (agent.allowedActions.includes("world-backup") ||
      agent.allowedActions.includes("game-update")) &&
    agent.backupLimits !== undefined
  ) {
    const dir = safeRelativeMountPath(agent.backupLimits.dir, "backupLimits.dir");
    volumes.push(`./game-data/${dir}:/game-backups/${dir}`);
  }

  const service = {
    image: IMAGES.nodeAlpine.ref,
    command: ["node", "--max-old-space-size=32", "/game-agent/game-agent.mjs"],
    restart: "unless-stopped",
    user: `${deployId("OPSCREW_DEPLOY_UID")}:${deployId("OPSCREW_DEPLOY_GID")}`,
    env_file: [GAME_AGENT_ENV_FILE],
    environment: {
      OPSCREW_APP: plan.app.name,
      OPSCREW_ENVIRONMENT: environmentName(plan),
      OPSCREW_PROJECT: plan.app.name,
      OPSCREW_GAME_SERVICE: "app",
      OPSCREW_GAME_BOUNDS_FILE: GAME_AGENT_CONTAINER_BOUNDS_PATH,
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
