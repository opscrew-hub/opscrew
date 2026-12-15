// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import {
  type DeployPlan,
  type GameServerAgent,
  gameServerAgentOf,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import {
  GAME_AGENT_AUDIT_LOG_FILE,
  GAME_AGENT_BACKUP_PREFIX,
  GAME_AGENT_BOUNDS_FILE,
  GAME_AGENT_CONTROL_PREFIX,
  GAME_AGENT_DATA_PREFIX,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  GAME_CONSOLE_RELAY_SERVICE,
  gameConsoleOf,
} from "../runtime/game-agent";
import { printfFormat, secret } from "./shared";

/** Per-environment bearer token secret for the game-server action agent (ADR 0043 D2). */
export const GAME_AGENT_TOKEN_SECRET = "OPSCREW_GAME_AGENT_TOKEN";

/** Repository variable holding the outbound WebSocket URL (`wss://...`) for the game agent. */
export const GAME_AGENT_URL_VARIABLE = "OPSCREW_GAME_AGENT_URL";

/** Upload step `env:` lines delivering the game-server agent URL and per-environment token. */
export function gameAgentUploadEnv(plan: DeployPlan): string[] {
  if (linuxGsmOf(plan) !== undefined || gameServerAgentOf(plan) === undefined) return [];
  return [
    `    ${GAME_AGENT_URL_VARIABLE}: \${{ vars.${GAME_AGENT_URL_VARIABLE} }}`,
    `    ${GAME_AGENT_TOKEN_SECRET}: ${secret(plan, GAME_AGENT_TOKEN_SECRET)}`,
  ];
}

/**
 * The folders the game agent's Compose services bind-mount, relative to the app's folder, which
 * the deploy (and a restore drill, in its own folder) creates as the deploy user before Compose
 * would create them as root: `game-data/<dataDir>`, its `<worldDir>` when set,
 * `game-backups/<backupLimits.dir>` when set, and `game-control/<dataDir>` with `game-update`.
 */
export function gameAgentFolders(agent: GameServerAgent): string[] {
  const dataRoot = `${GAME_AGENT_DATA_PREFIX}/${agent.dataDir}`;
  return [
    dataRoot,
    ...(agent.worldDir !== undefined ? [`${dataRoot}/${agent.worldDir}`] : []),
    ...(agent.backupLimits !== undefined
      ? [`${GAME_AGENT_BACKUP_PREFIX}/${agent.backupLimits.dir}`]
      : []),
    ...(agent.allowedActions.includes("game-update")
      ? [`${GAME_AGENT_CONTROL_PREFIX}/${agent.dataDir}`]
      : []),
  ];
}

/**
 * Upload step lines run as the `deploy` user on the app's server before `docker compose up`:
 * - writes `game-agent.env` via stdin with `umask 077` (never in command args or logs);
 * - records `OPSCREW_DEPLOY_UID` / `OPSCREW_DEPLOY_GID` in `.env` (idempotently, preserving other keys);
 * - pre-creates `game-data/<dataDir>`, `game-data/<dataDir>/<worldDir>` (when set), isolated
 *   sibling `game-backups/<backupLimits.dir>` (when set), `game-control/<dataDir>` (with
 *   `game-update`), and the `game-agent.audit.jsonl` file
 *   (`chmod 0640`) so Docker never creates root-owned directories in their place.
 */
export function gameAgentUploadLines(
  plan: DeployPlan,
  dir: string,
  on: (command: string) => string,
): string[] {
  const agent = gameServerAgentOf(plan);
  if (linuxGsmOf(plan) !== undefined || agent === undefined) return [];
  const ids =
    '{ sed "/^OPSCREW_DEPLOY_[UG]ID=/d" .env 2> /dev/null || true; printf "OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n" "$(id -u)" "$(id -g)"; } > .env.ids && mv -f .env.ids .env';
  const prepare = `mkdir -p ${gameAgentFolders(agent).join(" ")} && touch ${GAME_AGENT_AUDIT_LOG_FILE} && chmod 0640 ${GAME_AGENT_AUDIT_LOG_FILE}`;
  return [
    `    printf '${GAME_AGENT_URL_VARIABLE}=%s\\n${GAME_AGENT_TOKEN_SECRET}=%s\\n' "\${${GAME_AGENT_URL_VARIABLE}:-}" "\${${GAME_AGENT_TOKEN_SECRET}:-}" | ${on(`umask 077 && cat > ${dir}/${GAME_AGENT_ENV_FILE}`)}`,
    `    ${on(`cd ${dir} && ${ids} && ${prepare}`)}`,
  ];
}

/**
 * Recreates the game-server action agent and its scoped proxy after a deploy switch, and the
 * console relay with `console: linuxgsm`.
 */
export function gameAgentRestart(plan: DeployPlan, folder: string): string[] {
  const relay = gameConsoleOf(plan) === "linuxgsm" ? [GAME_CONSOLE_RELAY_SERVICE] : [];
  const services = [GAME_AGENT_PROXY_SERVICE, GAME_AGENT_SERVICE, ...relay].join(" ");
  return [
    `if ! docker compose up -d --no-deps --force-recreate ${services}; then`,
    `  printf ${printfFormat(`::warning::The new version serves, but the game-server action agent did not start again (the reason is above). Check docker compose logs ${GAME_AGENT_SERVICE} in %s on the server.`)} ${folder}`,
    "fi",
  ];
}

/**
 * Cleanly stops and removes the game-server action agent, its scoped proxy, its console relay,
 * `game-agent.env`, any legacy `game-agent.bounds.json`, and `game-agent/` when `gameServer.agent`
 * is disabled or removed (ADR 0043 D1). Keeps `game-agent.audit.jsonl`, `game-data/`, and
 * `game-backups/` intact; safe no-op when absent.
 */
export function gameAgentRemoval(project: string): string[] {
  return [
    `for service in ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE} ${GAME_CONSOLE_RELAY_SERVICE}; do`,
    `  ids="$(docker ps -aq --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=$service)"`,
    '  if [ -n "$ids" ]; then docker rm -f $ids > /dev/null; fi',
    "done",
    `rm -f ${GAME_AGENT_ENV_FILE} ${GAME_AGENT_BOUNDS_FILE}`,
    "rm -rf game-agent",
  ];
}
