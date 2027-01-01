// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation, not JavaScript templates.
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  CICD_HOSTS,
  DEFAULT_CICD_PROVIDER,
  type DeployPlan,
  dockerCommandRconProtocol,
  dockerRconMayBePublic,
  GAME_APP_TMUX_ROOT,
  GAME_CONTROL_HANDLERS,
  GAME_RCON_DIALECTS,
  type GameControl,
  type GameControlHandler,
  type GameControlParam,
  type GameRconDialect,
  type GameRconDialectId,
  type GameRconPermission,
  type GameServerAction,
  type GameServerAgent,
  GameServerAgentSchema,
  type GameServerBackupLimits,
  type GameServerConsole,
  type GameServerQuery,
  type GameServerRcon,
  type GameServerTypedConfig,
  GameServerTypedConfigSchema,
  type GameServerUpdateLimits,
  type GameServerWritableConfig,
  gameControlHandlerParams,
  gameRconPermission,
  gameRconZeroId,
  gameServerAgentOf,
  gameServerDataDirIssue,
  gameServerPathIssue,
  LINUXGSM_RCON_PROTOCOLS,
  type LinuxGsmRconGame,
  type LinuxGsmRconProtocol,
  linuxGsmOf,
  linuxGsmRconGame,
  linuxGsmRconReachable,
  linuxGsmRconRefusal,
  linuxGsmRconTransport,
  normalizeContainerPath,
  normalizeGameRelativePath,
  onGitHub,
  onOneServer,
  secretsOnServer,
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
import { gameAgentVariables } from "../workflow/game-agent";
import { PIPELINE_FACTS } from "../workflow/git-host-facts";
import { environmentName, planFilePath } from "../workflow/shared";
import { memoryLimit } from "./components";
import { GAME_RELAY_CONSOLE_DIR, renderConsoleRelayScript } from "./console-relay-script";
import { GAME_CONFIG_CAPABILITY, renderGameAgentScript, usesControls } from "./game-agent-script";
import { linuxGsmService } from "./linuxgsm";
import { NATIVE_CONFIG_KEY } from "./native-game-data";
import { hardened } from "./services";

/** Game-server action agent Compose service name (ADR 0043). */
export const GAME_AGENT_SERVICE = "opscrew-game-agent";

/** Scoped Docker proxy Compose service name for the game-server action agent. */
export const GAME_AGENT_PROXY_SERVICE = "opscrew-game-agent-proxy";

/** Isolated outbound-only bridge network for the game-server action agent. */
export const GAME_AGENT_NETWORK = "game-agent";

/**
 * With `console: rcon`, the network (`internal: true`, no way out) that only `app` and
 * `opscrew-game-agent` join, on which the agent reaches the game's RCON port (ADR 0043,
 * 2026-12-11 amendment). The game listens on all its networks, so the app's other services on
 * `internal` reach that port too, behind the generated password.
 */
export const GAME_RCON_NETWORK = "game-rcon";

/**
 * With `gameServer.agent.query`, the network (`internal: true`, no way out) that only `app` and
 * `opscrew-game-agent` join, on which the agent asks the game for its player counts (feature 090,
 * ADR 0043's 2026-12-17 amendment). Separate from {@link GAME_RCON_NETWORK}, so each network has
 * one reason to exist.
 */
export const GAME_QUERY_NETWORK = "game-query";

/**
 * Memory limit (MB) for the game-server action agent container: {@link GAME_AGENT_HEAP} and what
 * Node.js needs outside its heap. The largest config files take up to 73 MB of it (#593).
 */
const GAME_AGENT_MEMORY_MB = 96;

/**
 * The agent's heap limit in that container; its config adapters cap what they keep to fit in it,
 * also with a fifth less (`game-config-heap.test.ts`).
 */
export const GAME_AGENT_HEAP = "--max-old-space-size=48";

/** Memory limit (MB) for the game-server agent's scoped Docker proxy container. */
export const GAME_AGENT_PROXY_MEMORY_MB = 32;

/** File name of the read-only target-enforced bounds manifest (ADR 0043 D2). */
export const GAME_AGENT_BOUNDS_FILE = "game-agent.bounds.json";

/** Root-owned host directory where the hash-approved host plan installs per-app bounds manifests. */
export const GAME_AGENT_HOST_BOUNDS_DIR = "/etc/opscrew/game-agent";

/** Fixed host subdirectory prefix under the app folder holding game data (`./game-data/<dataDir>`). */
export const GAME_AGENT_DATA_PREFIX = "game-data";

/** Fixed sibling host subdirectory prefix holding backups (`./game-backups/<dir>`), never mounted in `app`. */
export const GAME_AGENT_BACKUP_PREFIX = "game-backups";

/**
 * Fixed sibling host subdirectory prefix of the agent's control folder
 * (`./game-control/<dataDir>`), there only with `game-update`: writable by `opscrew-game-agent`
 * alone, read-only in `app`.
 */
export const GAME_AGENT_CONTROL_PREFIX = "game-control";

/**
 * Fixed sibling host subdirectory prefix of the agent's config recovery folder
 * (`./game-config-recovery/<dataDir>`), there only with typed config grants (feature 089): it
 * holds one recovery copy per typed file, writable by `opscrew-game-agent` alone and never
 * mounted in `app` or its workers.
 */
export const GAME_AGENT_RECOVERY_PREFIX = "game-config-recovery";

/**
 * The console relay's Compose service (`console: linuxgsm`, ADR 0043's 2026-12-10 amendment): the
 * game's own image, as the game's user, with no network, holding the game's tmux socket.
 */
export const GAME_CONSOLE_RELAY_SERVICE = "opscrew-console-relay";

/** Memory limit (MB) of the console relay. */
export const GAME_CONSOLE_RELAY_MEMORY_MB = 32;

/**
 * Named volume of the game's tmux folder, mounted at {@link GAME_TMUX_PATH} in `app` and in the
 * console relay alone. It sits at tmux's own default path, so every tmux call in the game's
 * container finds it, the image's cron jobs too, which never see Compose's environment.
 */
export const GAME_TMUX_VOLUME = "game-tmux";

/**
 * Named volume of the relay's pipe and reply, mounted in the console relay (at
 * {@link GAME_RELAY_CONSOLE_DIR}) and the agent alone.
 */
export const GAME_CONSOLE_VOLUME = "game-console";

/** The console relay's script, relative to the runtime folder; mounted read-only. */
export const GAME_CONSOLE_RELAY_SCRIPT_FILE = "game-agent/console-relay.sh";

/** Where the console relay's script is mounted inside its container. */
export const GAME_RELAY_SCRIPT_PATH = "/opscrew-console-relay.sh";

/** File name of the redacted JSONL audit log on the target (ADR 0043 D4). */
export const GAME_AGENT_AUDIT_LOG_FILE = "game-agent.audit.jsonl";

/** Mount path of the read-only bounds manifest inside the agent container. */
export const GAME_AGENT_CONTAINER_BOUNDS_PATH = "/etc/opscrew/game-agent.bounds.json";

/** Mount path of the redacted audit log inside the agent container. */
export const GAME_AGENT_CONTAINER_AUDIT_LOG_PATH = "/var/log/opscrew/game-agent.audit.jsonl";

/** Mount path of the shared game data folder inside both `app` and `opscrew-game-agent`. */
export const GAME_AGENT_CONTAINER_DATA_DIR = "/game-data";

/** Mount path of the isolated backup folder inside `opscrew-game-agent` alone (never mounted in `app`). */
export const GAME_AGENT_CONTAINER_BACKUP_DIR = "/game-backups";

/** Mount path of the config recovery folder inside `opscrew-game-agent` alone, read-write. */
export const GAME_AGENT_CONTAINER_RECOVERY_DIR = "/game-config-recovery";

/** Mount path of the control folder inside `opscrew-game-agent`, read-write. */
export const GAME_AGENT_CONTAINER_CONTROL_DIR = "/game-control";

/**
 * Mount path, inside `opscrew-game-agent`, of the folder it shares with the console relay (with
 * `console: linuxgsm`): the relay's pipe and its reply.
 */
export const GAME_AGENT_CONTAINER_CONSOLE_DIR = "/game-console";

/**
 * Mount path of the control folder inside the game's `app` container, read-only: its entrypoint
 * reads {@link GAME_AGENT_UPDATE_REQUEST_FILE} there.
 */
export const GAME_AGENT_APP_CONTROL_DIR = "/opscrew-control";

/**
 * The file in the control folder through which `game-update` asks the game for its own update:
 * one line, the request's id, written after the world backup and before the game starts again.
 */
export const GAME_AGENT_UPDATE_REQUEST_FILE = "update-request";

/** Env file holding ONLY the game-server agent's per-environment bearer token and WebSocket URL. */
export const GAME_AGENT_ENV_FILE = "game-agent.env";

/**
 * RCON's settings in the bounds: the plan's, and natively in the new mode (feature 091) the game's
 * config file the data helper writes them into and the game permission OpsCrew sets there.
 */
export type GameAgentRconBounds = GameServerRcon & {
  /** Natively: `<serverScript>_config.json` in `serverfiles`, derived from the plan. */
  configFile?: string;
  /** Natively: the permission {@link gameRconPermission} derives from the controls. */
  permission?: GameRconPermission;
  /** With `console: rcon` natively (#600): the game's settings files. */
  game?: LinuxGsmRconFiles;
};

/** What the native agent needs of a game's entry in `LINUXGSM_RCON_GAMES` (#600). */
export type LinuxGsmRconFiles = Pick<
  LinuxGsmRconGame,
  | "writes"
  | "whenStopped"
  | "emptyIsOff"
  | "adminPassword"
  | "keepPassword"
  | "logsPassword"
  | "token"
  | "zeroId"
>;

/** The target-enforced read-only JSON bounds manifest installed by a hash-approved host plan. */
export interface GameAgentBoundsManifest {
  /**
   * 3 in feature 091's new mode (`rcon.protocol`, `rcon.dialect` or `controls`) and with
   * `rcon.commands` (#666), with or without
   * typed config grants; 2 with a typed config grant (feature 089); 1 otherwise. Each agent loads
   * only the version it was rendered for.
   */
  schemaVersion: 1 | 2 | 3;
  app: string;
  environment: string;
  service: string;
  hostBoundsPath: string;
  dataDir: string;
  worldDir?: string;
  auditLogPath: string;
  redactionSource: "container-env-and-agent-token" | "agent-token";
  allowedActions: readonly GameServerAction[];
  writableConfigs: readonly GameServerWritableConfig[];
  updateLimits?: GameServerUpdateLimits;
  backupLimits?: GameServerBackupLimits;
  /** How `console-command` reaches the game, when not the default `attach`. */
  console?: Exclude<GameServerConsole, "attach">;
  /** RCON's port and password variable, and in the new mode its protocol and dialect. */
  rcon?: GameAgentRconBounds;
  /**
   * Natively, without `rcon` and with controls (#600): the settings files of a game OpsCrew sets
   * RCON up for, so the agent turns off what an earlier plan's RCON left there.
   */
  rconOff?: LinuxGsmRconFiles;
  /** The game's query protocol and port, with `gameServer.agent.query` (feature 090). */
  query?: GameServerQuery;
  /** The granted controls, exactly as the plan lists them (feature 091, plan.md D4). */
  controls?: readonly GameControl[];
  disclosure: string;
}

/** Root-owned host path of the bounds manifest: `/etc/opscrew/game-agent/<app>/bounds.json`. */
export function gameAgentHostBoundsPath(plan: Pick<DeployPlan, "app">): string {
  return `${GAME_AGENT_HOST_BOUNDS_DIR}/${plan.app.name}/bounds.json`;
}

/** Host path of the redacted JSONL audit log on the target: `<appDir>/game-agent.audit.jsonl`. */
export function gameAgentAuditLogPath(plan: DeployPlan): string {
  return `${appDir(plan)}/${GAME_AGENT_AUDIT_LOG_FILE}`;
}

/**
 * How `console-command` reaches the game in `plan`: `gameServer.agent.console`, `attach` when it
 * is absent; `undefined` without an enabled agent that allows `console-command`.
 */
export function gameConsoleOf(plan: Pick<DeployPlan, "gameServer">): GameServerConsole | undefined {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined || !agent.allowedActions.includes("console-command")) return undefined;
  return agent.console ?? "attach";
}

/** The game's query protocol and port in `plan`, from its enabled agent (feature 090). */
function gameQueryOf(plan: Pick<DeployPlan, "gameServer">): GameServerQuery | undefined {
  return gameServerAgentOf(plan)?.query;
}

/** The controls whose handler runs through RCON's dialect: the moderation handlers. */
function rconControls(agent: GameServerAgent): GameControl[] {
  return (agent.controls ?? []).filter((control) => {
    const handler: GameControlHandler = GAME_CONTROL_HANDLERS[control.handler];
    return handler.moderation === true;
  });
}

/**
 * Whether `console-command` goes over RCON with `console: linuxgsm` (`rcon.commands`, #666), which
 * the plan's schema takes only in Docker.
 */
function gameCommandsOverRcon(plan: Pick<DeployPlan, "gameServer">): boolean {
  return gameConsoleOf(plan) === "linuxgsm" && gameServerAgentOf(plan)?.rcon?.commands === true;
}

/**
 * Whether the agent reaches the game's RCON: `console-command` over it (`console: rcon` or
 * `rcon.commands`), or a control whose handler runs through RCON's dialect (feature 091). Natively
 * always on loopback; in Docker on {@link GAME_RCON_NETWORK}.
 */
function gameRconReached(plan: Pick<DeployPlan, "gameServer">): boolean {
  if (gameConsoleOf(plan) === "rcon" || gameCommandsOverRcon(plan)) return true;
  const agent = gameServerAgentOf(plan);
  return agent?.rcon?.dialect !== undefined && rconControls(agent).length > 0;
}

/**
 * Plain-English Constitution I / ADR 0043 D7 disclosure stating who on the server can exceed the
 * game-server action agent's standing-approval bounds, with `console: linuxgsm` what the console
 * relay's tmux socket reaches (the 2026-12-10 amendment), with `console: rcon` or `rcon.commands`
 * (#666) what the private
 * network and the game's inspect reach (the 2026-12-11 amendment), with RCON for controls alone
 * the same reach (feature 091), and in Docker with a game query what its private network reaches
 * (the 2026-12-17 amendment).
 */
export function gameServerBoundsDisclosure(
  plan?: Pick<DeployPlan, "app" | "environment" | "gameServer">,
): string {
  const scope =
    plan === undefined ? "this app and environment" : `${plan.app.name} (${environmentName(plan)})`;
  const hostPath =
    plan === undefined
      ? `${GAME_AGENT_HOST_BOUNDS_DIR}/<app>/bounds.json`
      : gameAgentHostBoundsPath(plan);
  if (plan !== undefined && linuxGsmOf(plan) !== undefined) {
    return (
      `The native game action agent connects outbound for ${scope}. The hash-approved host plan installs ` +
      `its systemd unit, fixed commands and root-owned bounds at ${hostPath}. The agent checks the approved ` +
      "SHA-256 digest before each request. Root, users who can edit units, sudoers or bounds, and anyone " +
      "with equivalent privileges (including deploy in the docker group) can exceed those limits. " +
      "Anyone able to change the deploy workflow or dashboard URL can redirect the bearer token."
    );
  }
  const commandsOverRcon = plan !== undefined && gameCommandsOverRcon(plan);
  return (
    `The game-server action agent's bearer token is scoped to ${scope} and enforces the ` +
    `root-owned read-only bounds in ${hostPath} on the server (installed only by a SHA-256 ` +
    `hash-approved host plan and verified against its plan-approved SHA-256 digest at startup). ` +
    `However, anything with root on the server, access to the deploy user, access to the ` +
    `Docker daemon (including a self-hosted deploy runner running repository code in the ` +
    `\`docker\` group on that server), or anyone who can push to the deploy branch (whose CI ` +
    `workflow deploys as the deploy user and uploads \`game-agent/game-agent.mjs\` and ` +
    `\`game-agent/Caddyfile\`) can alter the agent, proxy, or game container directly and ` +
    `exceed these bounds.` +
    (plan !== undefined && gameConsoleOf(plan) === "linuxgsm"
      ? ` With \`console: linuxgsm\`, OpsCrew's console relay holds the game's tmux socket: a ` +
        `tampered agent can only type one line at a time into the game's console, but a tampered ` +
        `relay (its script \`${GAME_CONSOLE_RELAY_SCRIPT_FILE}\` ships with each deploy) can run ` +
        `commands as the game's own user inside the game's container, though not as root, on the ` +
        `host or in another container.`
      : "") +
    (plan !== undefined && (gameConsoleOf(plan) === "rcon" || commandsOverRcon)
      ? ` With \`${commandsOverRcon ? "rcon.commands: true" : "console: rcon"}\`, the agent and the game share a network that no other container ` +
        `joins: a tampered agent can reach any port of the game's container on it, not only ` +
        `RCON's (Docker can't limit a network to one port), and gets the game's full RCON ` +
        `console, the reach console-command already gives. And through the game container's ` +
        `inspect, the agent can read the game's environment, RCON's password included, as ` +
        `redaction already requires; it still mounts none of the app's env files. The game's RCON ` +
        `port is also reachable from the app's other services on its internal network, as every ` +
        `port the game listens on is, behind the generated 32-character password.`
      : "") +
    (plan !== undefined &&
    gameConsoleOf(plan) !== "rcon" &&
    !commandsOverRcon &&
    gameRconReached(plan)
      ? ` With RCON for controls, the agent and the game share a network that no other ` +
        `container joins: a tampered agent can reach any port of the game's container on it, ` +
        `not only RCON's (Docker can't limit a network to one port), and through the game ` +
        `container's inspect it can read RCON's password and use the game's full RCON console, ` +
        `at the permission the game's image sets, beyond the granted controls.`
      : "") +
    (plan !== undefined && gameQueryOf(plan) !== undefined
      ? ` With a game query, the agent and the game share a network, \`${GAME_QUERY_NETWORK}\`, ` +
        `that no other container joins: a tampered agent can reach any port of the game's ` +
        `container on it, not only the query port (Docker can't limit a network to one port), as ` +
        `with RCON's network.`
      : "")
  );
}

/**
 * Validates that the game-server action agent can be rendered for `plan`:
 * - target must be a cloud VPS or own Linux server (never serverless, hosting, managed cloud,
 *   Portainer, localhost, or a preview environment);
 * - the app must run as a single recreated container (`deploy.strategy: "recreate"`, no `scaling`,
 *   no extra `app.servers`) so the scoped proxy's `<project>-app-1` container name matches;
 * - no service, worker, or cron job may collide with the game agent's reserved Compose service names.
 * @throws OpsCrewError `INVALID_INPUT`
 */
export function checkGameServerAgent(plan: DeployPlan): void {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return;
  // The data helper writes RCON's settings into the game's config, and only these two actions
  // install it with its sudo rule: RCON adds no sudo rule of its own (feature 091, FR-9163).
  if (
    linuxGsmOf(plan) !== undefined &&
    agent.rcon !== undefined &&
    !["config-edit", "world-backup"].some((action) =>
      (agent.allowedActions as readonly string[]).includes(action),
    )
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "On a LinuxGSM server, gameServer.agent.rcon needs world-backup or config-edit in gameServer.agent.allowedActions: OpsCrew's helper for the game's files, which sets up RCON in the game's config, comes with those two.",
      {
        hint: `Add world-backup (with worldDir and backupLimits) or config-edit (with writableConfigs) to gameServer.agent in ${planFilePath(plan)}, or remove rcon and its controls, then run \`opscrew provision\` again.`,
      },
    );
  }
  if (linuxGsmOf(plan) !== undefined) {
    if (!GameServerAgentSchema.safeParse(agent).success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "The LinuxGSM agent has incomplete or unsafe action bounds.",
        {
          hint: "Review allowedActions, writableConfigs, worldDir, updateLimits and backupLimits before provisioning.",
        },
      );
    }
    if (
      agent.allowedActions.includes("config-edit") &&
      agent.writableConfigs?.some(
        (cfg) =>
          "allowedKeys" in cfg && cfg.allowedKeys.some((key) => !NATIVE_CONFIG_KEY.test(key)),
      )
    ) {
      throw new OpsCrewError("INVALID_INPUT", "A native game config key cannot be safely edited.", {
        hint: "Allow only single key names with letters, digits, dots, underscores and hyphens, up to 128 characters.",
      });
    }
    const script = linuxGsmOf(plan)?.serverScript ?? "";
    const own = linuxGsmRconGame(script);
    if (agent.console === "rcon" && own === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `gameServer.agent.console can't be rcon for ${script} on bare metal: ${linuxGsmRconRefusal(script)}.`,
        { hint: "Set gameServer.agent.console to linuxgsm and remove gameServer.agent.rcon." },
      );
    }
    // There, whoever may start a pipeline may replace a variable for that run, so they would choose
    // a password that works from the internet. A token only the game makes can't be chosen.
    if (
      PIPELINE_FACTS[plan.cicd.provider].pinsServerAddress &&
      (agent.console === "rcon" || agent.rcon?.dialect !== undefined) &&
      own?.token !== true &&
      (linuxGsmRconReachable(own) || own?.adminPassword === true)
    ) {
      const what =
        agent.console === "rcon"
          ? "gameServer.agent.console can't be rcon"
          : `gameServer.agent.rcon with dialect ${agent.rcon?.dialect} can't run`;
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${what} for ${script} on ${CICD_HOSTS[plan.cicd.provider].platform}: ${linuxGsmRconReachable(own) ? "the game's remote console answers on its public port" : "RCON's password also makes a player an admin in the game"}, and anyone allowed to start a pipeline there can replace the password for that run with one they know.`,
        {
          hint: "Set gameServer.agent.console to linuxgsm and remove gameServer.agent.rcon: console commands then reach the game without a password. In opscrew/declared.yaml the two are game.agent.console and game.agent.rcon.",
        },
      );
    }
    if (agent.console !== "linuxgsm" && agent.console !== "rcon") {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "The native game agent requires the linuxgsm console, or for some games rcon.",
        {
          hint: "Set gameServer.agent.console to linuxgsm or disable the agent.",
        },
      );
    }
  }
  if (!onOneServer(plan.target.provider) || plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game-server action agent runs only on a persistent cloud server or your own Linux server (not ${plan.target.provider}${plan.environment?.previews ? " preview" : ""}).`,
      {
        hint: `Disable or remove \`gameServer.agent\` in ${planFilePath(plan)}, then run \`opscrew provision\` again.`,
      },
    );
  }
  if (plan.deploy.strategy !== "recreate") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game-server action agent requires \`deploy.strategy: "recreate"\` in ${planFilePath(plan)} so the game server runs as a single stable container.`,
      {
        hint: `Set \`deploy.strategy: "recreate"\` in ${planFilePath(plan)}, then run \`opscrew provision\` again.`,
      },
    );
  }
  if (plan.scaling !== undefined || (plan.app.servers?.length ?? 0) > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game-server action agent requires a single game-server container (no \`scaling\` and no extra \`app.servers\`) in ${planFilePath(plan)}.`,
      {
        hint: `Remove \`scaling\` and extra \`app.servers\` in ${planFilePath(plan)}, then run \`opscrew provision\` again.`,
      },
    );
  }
  const names = [
    ...plan.services.map((service) => ({ what: "service", name: service.name })),
    ...plan.processes.workers.map((worker) => ({ what: "worker", name: worker.name })),
    ...plan.processes.cron.map((job) => ({ what: "cron job", name: job.name })),
  ];
  const taken = names.find(
    ({ name }) =>
      name === GAME_AGENT_SERVICE ||
      name === GAME_AGENT_PROXY_SERVICE ||
      name === GAME_CONSOLE_RELAY_SERVICE,
  );
  if (taken !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${taken.what} \`${taken.name}\` in ${planFilePath(plan)} has a name the game-server action agent uses for itself.`,
      { hint: `Rename it in ${planFilePath(plan)}, then run \`opscrew provision\` again.` },
    );
  }
}

/** Validates and normalizes `gameServer.agent.dataDir` before placing it under `./game-data/`. */
function safeDataMountSubpath(rawPath: string): string {
  const issue = gameServerDataDirIssue(rawPath);
  if (issue !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `gameServer.agent.dataDir "${rawPath}" is not allowed: ${issue}.`,
    );
  }
  return normalizeGameRelativePath(rawPath);
}

/** Validates and normalizes a relative path before placing it under `./game-backups/`. */
function safeRelativeMountPath(rawPath: string, label: string): string {
  const issue = gameServerPathIssue(rawPath);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${label} "${rawPath}" is not allowed: ${issue}.`);
  }
  return normalizeGameRelativePath(rawPath);
}

/**
 * Shared folder bind mount added to the `app` Compose service when `gameServer.agent.enabled === true`
 * so the game container and `opscrew-game-agent` operate on the exact same isolated folder
 * (`./game-data/<dataDir>:<appDataPath>`, `/game-data` by default, never colliding with runtime
 * folders like `game-agent/` or `edge/`), and with `game-update` the agent's control folder read-only
 * (`./game-control/<dataDir>:/opscrew-control:ro`), and with `console: linuxgsm` the game's tmux
 * folder shared with the console relay (`game-tmux:/tmp/tmux-<the deploy user's UID>`). Returns
 * `[]` when `gameServer.agent` is absent or disabled (keeping existing plans byte-identical).
 */
export function gameAgentAppVolumes(plan: DeployPlan): string[] {
  return [
    ...gameDataVolumes(plan),
    ...(gameConsoleOf(plan) === "linuxgsm" ? [`${GAME_TMUX_VOLUME}:${GAME_TMUX_PATH}`] : []),
  ];
}

/**
 * The networks of the game's `app` service: its project's `internal`, with `console: rcon` (and
 * `console-command`), `rcon.commands` (#666) or a control run through RCON's dialect
 * {@link GAME_RCON_NETWORK}, on which the agent reaches RCON over TCP or UDP, and with a game query
 * {@link GAME_QUERY_NETWORK}, on
 * which it asks the game for its counts. `{}` with neither, keeping `app` as it was.
 */
export function gameAgentAppNetworks(plan: DeployPlan): { networks?: string[] } {
  const rcon = gameRconReached(plan);
  const query = gameQueryOf(plan) !== undefined;
  if (!rcon && !query) return {};
  return {
    networks: [
      "internal",
      ...(rcon ? [GAME_RCON_NETWORK] : []),
      ...(query ? [GAME_QUERY_NETWORK] : []),
    ],
  };
}

/** The game's data folder and, with `game-update`, the agent's control folder read-only. */
function gameDataVolumes(plan: DeployPlan): string[] {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return [];
  const dataDir = safeDataMountSubpath(agent.dataDir);
  return [
    `./${GAME_AGENT_DATA_PREFIX}/${dataDir}:${normalizeContainerPath(agent.appDataPath)}`,
    ...(agent.allowedActions.includes("game-update")
      ? [`./${GAME_AGENT_CONTROL_PREFIX}/${dataDir}:${GAME_AGENT_APP_CONTROL_DIR}:ro`]
      : []),
  ];
}

/**
 * The game's data and control folders, read-only: the mounts of the app's workers on the app's own
 * server, so a template's reader of the game's data folder (lock files, the console log) can run
 * as a worker and see the agent's update requests. Never the game's tmux folder. `[]` without an
 * enabled `gameServer.agent`.
 */
export function gameAgentWorkerVolumes(plan: DeployPlan): string[] {
  return gameDataVolumes(plan).map((volume) => (volume.endsWith(":ro") ? volume : `${volume}:ro`));
}

/** The typed `writableConfigs` entries of `plan`'s enabled game agent (feature 089). */
function typedGameConfigs(plan: Pick<DeployPlan, "gameServer">): GameServerTypedConfig[] {
  return (gameServerAgentOf(plan)?.writableConfigs ?? []).filter(
    (entry): entry is GameServerTypedConfig => "fields" in entry,
  );
}

/**
 * The bounds manifest's schema version for `plan`: 3 in feature 091's new mode (`rcon.protocol`,
 * `rcon.dialect` or `controls`, plan.md D7), with or without typed entries; otherwise 2 with a
 * typed `writableConfigs` entry (feature 089, plan.md D3), and 1 without, so the bounds of every
 * earlier plan keep their bytes and their hash. Agents older than a version refuse to load it, and
 * the Docker agent loads only the version it was rendered for: controls mode for 3, typed mode for
 * 2.
 */
export function gameAgentManifestVersion(plan: Pick<DeployPlan, "gameServer">): 1 | 2 | 3 {
  const agent = gameServerAgentOf(plan);
  if (agent !== undefined && usesControls(agent, linuxGsmOf(plan) !== undefined)) return 3;
  return typedGameConfigs(plan).length > 0 ? 2 : 1;
}

/**
 * The typed config grants in words, for the approval note and the design summary (spec FR-8940):
 * each typed file with its format and the fields owners may change; a `root: home` file with its
 * full path on the server (spec FR-8965). `undefined` without a typed
 * entry or without `config-edit`, which alone reads and changes them.
 */
export function gameAgentTypedConfigLine(
  plan: Pick<DeployPlan, "app" | "gameServer">,
): string | undefined {
  const typed = typedGameConfigs(plan);
  if (typed.length === 0 || !gameServerAgentOf(plan)?.allowedActions.includes("config-edit")) {
    return undefined;
  }
  const files = typed.map((entry) => {
    const writable = entry.fields
      .filter((field) => field.access !== "read")
      .map((field) => field.pointer);
    const readOnly = entry.fields.length - writable.length;
    const fields = (n: number) => `${n} ${n === 1 ? "field" : "fields"}`;
    const grant =
      writable.length === 0
        ? `${fields(readOnly)}, all read-only`
        : `owners may change ${writable.join(", ")}${readOnly === 0 ? "" : `; ${fields(readOnly)} more read-only`}`;
    const stopped =
      entry.requireStopped === true ? " (changed only while the game is stopped)" : "";
    const path = entry.root === "home" ? `/srv/gamesrv/${plan.app.name}/${entry.path}` : entry.path;
    return `${path} (${entry.format})${stopped}: ${grant}`;
  });
  const writable = typed.filter((entry) => entry.fields.some((field) => field.access !== "read"));
  const creates = writable.some((entry) =>
    (GAME_CONFIG_CAPABILITY.newFiles as readonly string[]).includes(entry.format),
  );
  const addsBlocks = writable.some((entry) => entry.format === "miniyaml");
  return (
    `Typed game config grants (ADR 0043, 2026-12-16 and 2026-12-24 amendments): config-edit reads the granted fields ` +
    `of these files and changes only the read-write ones, within their types and limits, and can ` +
    `undo its last change to each: ${files.join("; ")}.${
      creates
        ? ` Where one of these files (other than json, xml, lua and sii) isn't there, a change creates it with only the settings it sets; where an ini file has no section for a setting, a change adds it${
            addsBlocks
              ? "; so it does where a miniyaml file has no top-level block for a setting directly in it"
              : ""
          }.`
        : ""
    }`
  );
}

/**
 * The parameters a control takes, as the agents check them: the dialect's or handler's own with
 * the plan's narrowed limits in their place, or with `test.ping` the control's own.
 */
function controlParamsOf(
  control: GameControl,
  dialect?: GameRconDialectId,
): Readonly<Record<string, GameControlParam>> {
  const params = gameControlHandlerParams(control.handler, dialect);
  if (params === "any") return control.params ?? {};
  return { ...params, ...control.params };
}

/** A control parameter and its limits in words. */
function paramWords(name: string, param: GameControlParam): string {
  switch (param.type) {
    case "integer":
      return `${name} from ${param.min} to ${param.max}`;
    case "boolean":
      return `${name} true or false`;
    case "enum":
      return `${name} one of ${param.values.join(", ")}`;
    case "string":
      return `${name} of at most ${param.maxLength} characters matching ${param.pattern}`;
  }
}

/**
 * The controls and RCON in words, for the approval note and the design summary (feature 091, spec
 * FR-9180): each control with its id, version, handler and parameter limits; RCON's protocol,
 * dialect and port and where it is reachable; the game permission OpsCrew sets natively, and what
 * `admin` lets the password do; and what ADR 0043's 2026-12-17 amendments widen. `undefined`
 * without `rcon.protocol`, `rcon.dialect`, `rcon.commands` or `controls`.
 */
export function gameAgentControlsLine(
  plan: Pick<DeployPlan, "gameServer"> & Partial<Pick<DeployPlan, "cicd">>,
): string | undefined {
  const agent = gameServerAgentOf(plan);
  const native = linuxGsmOf(plan) !== undefined;
  if (agent === undefined || !usesControls(agent, native)) return undefined;
  const lines: string[] = [];
  if (agent.controls !== undefined) {
    const listed = agent.controls.map((control) => {
      const params = Object.entries(controlParamsOf(control, agent.rcon?.dialect)).map(
        ([name, param]) => paramWords(name, param),
      );
      return `${control.id} version ${control.version} (${control.handler}${params.length === 0 ? "" : `: ${params.join(", ")}`})`;
    });
    lines.push(
      listed.length === 0
        ? "Game controls (ADR 0043, 2026-12-17 amendment, #391): none granted."
        : `Game controls (ADR 0043, 2026-12-17 amendment, #391): the agent runs only these controls, each at its version, with its arguments within these limits, one at a time and within its 60-a-minute limit: ${listed.join("; ")}.`,
    );
  }
  const own =
    agent.rcon !== undefined && (agent.console === "rcon" || agent.rcon.dialect !== undefined)
      ? linuxGsmRconGame(linuxGsmOf(plan)?.serverScript)
      : undefined;
  if (own !== undefined && agent.rcon !== undefined) {
    const github = onGitHub({ provider: plan.cicd?.provider ?? DEFAULT_CICD_PROVIDER });
    const secrets = github ? "GitHub's secrets" : "the Git host's deploy secrets";
    lines.push(linuxGsmRconLine(own, agent.rcon, agent.allowedActions, secrets));
    if (agent.rcon.dialect === undefined) return lines.join(" ");
    const handlers = [...new Set(rconControls(agent).map((control) => control.handler))];
    const reads = handlers.includes("players.list") || handlers.includes("bans.list");
    const acting = handlers.filter(
      (handler) => handler !== "players.list" && handler !== "bans.list",
    );
    const token = [
      ...(acting.length > 0
        ? [`run ${acting.join(", ")} within the granted controls and their limits`]
        : []),
      ...(reads ? ["read players' names and game ids"] : []),
    ];
    lines.push(
      `Moderation dialect (ADR 0043, 2026-12-26 amendment, #634): ${agent.rcon.dialect} (${GAME_RCON_DIALECTS[agent.rcon.dialect].protocol} over ${GAME_RCON_DIALECTS[agent.rcon.dialect].transport.toUpperCase()}). None of the dialects has been tried on a live server.` +
        (token.length > 0
          ? ` A leaked agent token can ${token.join(", and ")}; players' addresses never leave the server.`
          : ""),
    );
    return lines.join(" ");
  }
  const rcon = agent.rcon;
  if (rcon !== undefined) {
    const protocol = rcon.protocol ?? "source";
    const transport = linuxGsmRconTransport({ protocol }).toUpperCase();
    const permission = gameRconPermission(agent);
    const consolePublic = !native && dockerRconMayBePublic(rcon);
    const where = native
      ? "only on the server's loopback address; the firewall never opens its port"
      : `only on the private ${GAME_RCON_NETWORK} network that the game and the agent alone join${consolePublic ? "" : ", with no port published"}`;
    const setting = !native
      ? " OpsCrew doesn't set the game's RCON permission in Docker: the game's image does."
      : permission === "admin"
        ? " OpsCrew sets the game's RCON permission to admin: whoever holds RCON's password can run any RCON command, beyond the granted controls, including any kick, ban, restart or shutdown."
        : permission === "monitor"
          ? " OpsCrew sets the game's RCON permission to monitor: the game itself refuses RCON commands that change its state."
          : "";
    lines.push(
      `RCON (ADR 0043, 2026-12-17 amendment, #383 and #391): ${protocol} over ${transport} on port ${rcon.port}` +
        `${rcon.dialect === undefined ? "" : ` with the ${rcon.dialect} dialect`}, reached ${where}. ` +
        `Each reply that uses it says whether the command reached the game, and the agent never sends a command twice.${native ? ` ${refusedLine("password")}` : ""}${setting}`,
    );
    if (gameRconZeroId(rcon)) {
      lines.push(
        "This game's answers don't say which command they belong to (zeroId), so the agent opens a new connection for each command and takes what the game sends there, up to a short pause, as its answer.",
      );
    }
  }
  const commandsOverRcon = gameCommandsOverRcon(plan);
  if (commandsOverRcon) {
    lines.push(
      "Console commands go over this RCON instead of the game's tmux session (#666), under the same limits, and the reply carries the game's answer. When RCON fails, the command fails too: it is never sent again through the game's console. In some games, ARK and Palworld among them, RCON's password is also the one players become admins with: whoever knows it is an admin in the game.",
    );
    if (dockerRconMayBePublic(agent.rcon)) {
      const port = agent.rcon?.port;
      lines.push(
        `FiveM's console listens on the game's own port, ${port}/UDP, and where that port is public players reach it from the internet, so no firewall rule can keep it private: anyone on the internet can try passwords there, and only the password protects it, 32 random letters and digits that OpsCrew generates. OpsCrew allows this in Docker only for FiveM. The console is off until the game has a password, so it is this setting that opens it to the internet. The game takes the password readable in each command, so the agent uses the console only on that private network; don't use the password from another computer. Whoever holds the password can run any command of the game's console from anywhere on the internet.`,
      );
    } else if (dockerCommandRconProtocol(agent.rcon) !== undefined) {
      lines.push(
        "This protocol sends the password and the answers readable, so they stay on that private network inside the server.",
      );
    }
  }
  const handlers = [...new Set(rconControls(agent).map((control) => control.handler))];
  const reads = handlers.includes("players.list") || handlers.includes("bans.list");
  const acting = handlers.filter(
    (handler) => handler !== "players.list" && handler !== "bans.list",
  );
  const token = [
    ...(acting.length > 0
      ? [`run ${acting.join(", ")} within the granted controls and their limits`]
      : []),
    ...(reads ? ["read players' names and game ids"] : []),
  ];
  const widens = [
    ...(token.length > 0 ? [`a leaked agent token can ${token.join(", and ")}`] : []),
    ...(reads
      ? [
          "players' names and game ids leave the server in replies to the dashboard, and the agent keeps none of them",
        ]
      : []),
    ...(commandsOverRcon
      ? [
          "the game's answers to console commands, which can name players and their addresses, leave the server in replies to the dashboard with the secrets the agent knows masked, and the agent's log keeps only their length",
        ]
      : []),
    ...(rcon !== undefined && native
      ? [
          "RCON's password is in the game's config and in the deploy user's game-agent.env: whoever holds it on the server reaches RCON at its permission, beyond the grants, and any local process can reach the loopback port",
          "before each login the agent checks that the game's own user holds that port, but a program that takes it between the check and the login gets the password",
        ]
      : []),
    ...(rcon?.protocol === "bercon" && !native
      ? [
          "UDP adds no reach in Docker: the agent already reaches every port of the game's container on that network",
        ]
      : []),
  ];
  if (widens.length > 0) lines.push(`What this widens: ${widens.join("; ")}.`);
  return lines.join(" ");
}

/** What the native agent does after a refused login (spec FR-9115). */
const refusedLine = (secret: "password" | "token"): string =>
  `A ${secret} the game refuses isn't sent again until the game has started again or a deploy delivers another, also after the agent itself restarts: for that the agent keeps a salted hash of it on the server, never the ${secret}.`;

/** How each protocol of a public console sends its secret, in words that follow "The game takes". */
const PUBLIC_CONSOLE_SECRET: Partial<Record<LinuxGsmRconProtocol, string>> = {
  goldsrc: "the password readable in each command",
  quake: "the password readable in each command",
  fivem: "the password readable in each command",
  quakeworld:
    "with each command a hash of the password and the time, which whoever reads it can send again within a minute",
  darkplaces: "with each command a hash of the password that works once",
};

/**
 * `console: rcon` on bare metal in words (#600, #601, ADR 0043's 2026-12-25 amendments): what
 * OpsCrew writes and where, when, where RCON is reachable, and what a leaked token or password can
 * do.
 */
function linuxGsmRconLine(
  game: LinuxGsmRconGame,
  { port, passwordVar }: GameServerRcon,
  actions: readonly GameServerAction[],
  secrets: string,
): string {
  const transport = linuxGsmRconTransport(game).toUpperCase();
  const files = game.writes.map(({ root, file }) =>
    root === "data" ? `serverfiles/${file}` : file,
  );
  const isPublic = game.port === "public";
  const reachable = linuxGsmRconReachable(game);
  const loopback = game.writes.some((write) => write.address !== undefined);
  const cycle = actions.includes("stop") && actions.includes("start");
  const issue = reachable || (LINUXGSM_RCON_PROTOCOLS as readonly string[]).includes(game.protocol);
  const intro = `RCON for console-command (ADR 0043, 2026-12-25 amendment, ${issue ? "#601" : "#600"}): ${game.protocol} over ${transport} on port ${port}. `;
  const counts =
    "A command counts as done only when the game answered it, the agent never sends one twice, and never falls back to the game's console.";
  const untried = game.checkedLive
    ? []
    : ["OpsCrew hasn't tried this game's RCON on a live server yet."];
  if (game.token === true) {
    return [
      `${intro}This is the game's own HTTPS API, on the port players use, so it is open to the internet with or without OpsCrew, and OpsCrew can't close it without closing the game.`,
      `The game takes a token instead of a password. You make it in the game's console and store it as ${passwordVar}; OpsCrew neither makes nor replaces it, and changes nothing in the game's files.`,
      "The agent sends the token only inside this server, over a connection whose certificate the game signs itself, after it has checked that the game's own user holds the port.",
      counts,
      "A token the game refuses isn't sent again until the game has started again or a deploy delivers another.",
      ...untried,
      `What this widens: a leaked agent token can run any command of the game's console. The game's own token is in ${secrets} and in the deploy user's game-agent.env, and whoever holds it can run any function of that API from anywhere on the internet: console commands, new settings and passwords, loading or deleting saved games, and stopping the server. If it leaks, run server.InvalidateAPITokens in the game's console, which ends every token.`,
    ].join(" ");
  }
  return [
    `${intro}OpsCrew turns it on with a password it generates${reachable ? " (32 random letters and digits)" : ""}, writes only RCON's own settings in ${files.join(" and ")} in the game user's home folder, and takes them back when a later plan drops RCON.`,
    ...(isPublic
      ? [
          `The console listens on the game's own public port, ${port}/${transport}, which players reach from the internet, so no firewall rule can keep it private: anyone on the internet can try passwords there, and only the password protects it. OpsCrew allows this only for the games it lists by name.`,
          `The game takes ${PUBLIC_CONSOLE_SECRET[game.protocol]}, so the agent uses the console only inside this server; don't use the password from another computer.`,
        ]
      : []),
    game.whenStopped === true
      ? `The game may write that file itself, so OpsCrew changes it only while the game is stopped${
          cycle ? "; a restart through the agent stops the game, writes and starts it" : ""
        }.`
      : "The game reads the settings when it next starts.",
    "The agent never restarts the game on its own.",
    ...(game.alsoPublic === true
      ? [
          `The agent uses RCON over ${transport}, for which OpsCrew opens no port. But the game takes the same password over UDP on its own public port, ${port}/UDP, which players reach from the internet, so no firewall rule can keep the console private: anyone on the internet can try passwords there, and only the password protects it. OpsCrew allows this only for the games it lists by name.`,
          "There the game takes the password readable in each command, so don't use it from another computer.",
        ]
      : []),
    ...(reachable
      ? []
      : [
          loopback
            ? "The game listens for RCON on the server's loopback address alone, and the firewall opens no port for it."
            : `The game may listen for RCON on every address of the server, so the firewall is what keeps it private: OpsCrew opens no ${transport} port for it.`,
        ]),
    ...(game.protocol === "telnet" || game.protocol === "webrcon"
      ? [
          "The game takes the password readable, so the agent uses the console only inside this server.",
        ]
      : []),
    counts,
    "A password the game refuses isn't sent again until the game has started again.",
    ...(game.adminPassword === true
      ? [
          "For this game RCON's password is also the one players become admins with in the game. An admin password already there that OpsCrew didn't write stays, and RCON stays off until you empty it. The one exception is a password that looks like LinuxGSM's own (admin and eight letters, digits or underscores), which its install makes: OpsCrew replaces it.",
        ]
      : []),
    ...(game.offAtFirst === true
      ? [
          "This console is off until it has a password, so it is OpsCrew that opens it to the internet. A password already there that OpsCrew didn't write stays, and RCON stays off until you empty it.",
        ]
      : []),
    ...(game.keepPassword === true && game.offAtFirst !== true
      ? [
          "LinuxGSM's install usually turns this console on already, with admin and eight letters, digits or underscores as the password: OpsCrew replaces a password of that form. Any other password already there stays, and RCON stays off until you empty it.",
        ]
      : []),
    ...(game.logsPassword === true
      ? [
          "The game writes each command with its password to its own log on the server. Before each command the agent reads the game's config, autoexec.cfg, valve.rc and the configs they run (exec), and RCON stays off while one of them sends that log to another server (logaddress or logaddress_add), one can't be read, or there are more than 32 configs, or one over 1 MiB. It doesn't see what a plugin, the mod's own files, a map's own config, the game's _downloads and _addon folders, a start parameter or a command typed in the game's console sends away: check those yourself.",
        ]
      : []),
    ...(game.startParameter === true
      ? [
          "LinuxGSM passes RCON's password to this game as a start parameter, so every user of the server can read it in the process list while the game runs.",
        ]
      : []),
    ...(game.deprecated === true
      ? ["The game's developer has deprecated its RCON and may remove it."]
      : []),
    ...untried,
    refusedLine(game.token === true ? "token" : "password"),
    reachable
      ? `What this widens: a leaked agent token can run any RCON command of the game, as it already can in the game's console, and with one of them it can set another RCON password, which works from anywhere on the internet until the game's next start. RCON's password is in that file, in ${secrets} and in the deploy user's game-agent.env, and whoever holds it can run any RCON command from anywhere on the internet: kick and ban players, change the map and the settings, run the game's other config files, and stop the game. Before each command the agent checks that the game's own user holds the port, but a program that takes it between the check and the command gets what the agent sends.`
      : "What this widens: a leaked agent token can run any RCON command of the game, as it already can in the game's console; RCON's password is in that file and in the deploy user's game-agent.env, and whoever holds it can run any RCON command from any program on the server; before each login the agent checks that the game's own user holds the port, but a program that takes it between the check and the login gets the password.",
  ].join(" ");
}

/** The part of a game's entry its bounds carry (#600). */
function rconFilesOf(game: LinuxGsmRconGame): LinuxGsmRconFiles {
  const { writes, whenStopped, emptyIsOff, adminPassword, keepPassword, logsPassword } = game;
  const { token, zeroId } = game;
  return {
    writes: structuredClone(writes),
    ...(whenStopped === true ? { whenStopped } : {}),
    ...(emptyIsOff === true ? { emptyIsOff } : {}),
    ...(adminPassword === true ? { adminPassword } : {}),
    ...(keepPassword === true ? { keepPassword } : {}),
    ...(logsPassword === true ? { logsPassword } : {}),
    ...(token === true ? { token } : {}),
    ...(zeroId === true ? { zeroId } : {}),
  };
}

/**
 * RCON's settings for the bounds: the plan's, and natively in the new mode (feature 091, spec
 * FR-9113, FR-9156) the game's config file, `<serverScript>_config.json` in `serverfiles`, and the
 * permission {@link gameRconPermission} derives, which the native agent's sync writes there. In
 * Docker the game's image sets the permission, so the bounds carry none, and `zeroId` is there for a
 * dialect that implies it too.
 */
function rconBounds(
  plan: DeployPlan,
  agent: GameServerAgent,
  rcon: GameServerRcon,
): GameAgentRconBounds {
  const linuxGsm = linuxGsmOf(plan);
  if (linuxGsm === undefined || !usesControls(agent, true)) {
    return { ...rcon, ...(gameRconZeroId(rcon) ? { zeroId: true } : {}) };
  }
  const own =
    agent.console === "rcon" || rcon.dialect !== undefined
      ? linuxGsmRconGame(linuxGsm.serverScript)
      : undefined;
  if (own !== undefined) {
    // The protocol always spelled out, as the agent's check wants it.
    return { ...rcon, protocol: own.protocol, game: rconFilesOf(own) };
  }
  const permission = gameRconPermission(agent);
  const configFile =
    rcon.dialect !== undefined
      ? (GAME_RCON_DIALECTS[rcon.dialect] as GameRconDialect).configFile
      : undefined;
  return {
    ...rcon,
    ...(configFile !== undefined ? { configFile } : {}),
    ...(permission !== undefined ? { permission } : {}),
  };
}

/**
 * Builds the target-enforced bounds manifest object from `plan.gameServer.agent` (ADR 0043 D2).
 * Returns `undefined` when `plan.gameServer.agent` is absent or disabled.
 */
export function buildGameAgentBounds(plan: DeployPlan): GameAgentBoundsManifest | undefined {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) return undefined;
  const native = linuxGsmOf(plan) !== undefined;
  const ownRcon = linuxGsmRconGame(linuxGsmOf(plan)?.serverScript);
  return {
    schemaVersion: gameAgentManifestVersion(plan),
    app: plan.app.name,
    environment: environmentName(plan),
    service: native ? linuxGsmService(plan) : "app",
    hostBoundsPath: gameAgentHostBoundsPath(plan),
    dataDir: agent.dataDir,
    ...(agent.worldDir !== undefined ? { worldDir: agent.worldDir } : {}),
    auditLogPath: gameAgentAuditLogPath(plan),
    redactionSource: native ? "agent-token" : "container-env-and-agent-token",
    allowedActions: [...agent.allowedActions],
    // A typed entry as the plan's schema outputs it, every field's access spelled out: the
    // agents' edit core reads a missing access as read-only (feature 089).
    writableConfigs: (agent.writableConfigs ?? []).map((entry) =>
      "allowedKeys" in entry
        ? { path: entry.path, allowedKeys: [...entry.allowedKeys] }
        : GameServerTypedConfigSchema.parse(entry),
    ),
    ...(agent.updateLimits !== undefined ? { updateLimits: { ...agent.updateLimits } } : {}),
    ...(agent.backupLimits !== undefined ? { backupLimits: { ...agent.backupLimits } } : {}),
    // Only when set (attach is the default), so the bounds of earlier plans keep their hash.
    ...(agent.console !== undefined && agent.console !== "attach"
      ? { console: agent.console }
      : {}),
    ...(agent.rcon !== undefined ? { rcon: rconBounds(plan, agent, agent.rcon) } : {}),
    ...(ownRcon !== undefined &&
    ownRcon.writes.length > 0 &&
    agent.rcon === undefined &&
    agent.controls !== undefined
      ? { rconOff: rconFilesOf(ownRcon) }
      : {}),
    // Only when set, so the bounds of plans without a query keep their bytes and their hash.
    ...(agent.query !== undefined ? { query: { ...agent.query } } : {}),
    // Only when set (feature 091), exactly as the plan lists them.
    ...(agent.controls !== undefined ? { controls: structuredClone(agent.controls) } : {}),
    disclosure: gameServerBoundsDisclosure(plan),
  };
}

/**
 * Renders the deterministic JSON content of the bounds manifest for `plan` (for host-plan
 * installation to `/etc/opscrew/game-agent/<app>/bounds.json` and inspection), or `undefined`
 * when `gameServer.agent` is absent or disabled.
 *
 * Note: this file is NOT emitted into repository runtime uploads (`renderGameAgentFiles`); it is
 * installed solely by the root-owned, SHA-256 hash-approved `game-agent` host step so CI cannot
 * widen bounds without re-approval (ADR 0043 D1).
 */
export function renderGameAgentBounds(plan: DeployPlan): RenderedFile | undefined {
  const bounds = buildGameAgentBounds(plan);
  if (bounds === undefined) return undefined;
  return {
    path: `${runtimeDir(plan)}/${GAME_AGENT_BOUNDS_FILE}`,
    // Versions 2 and 3 are one line: indented, typed grants under the schema's 40 KiB (an enum's
    // values one per line) would pass the agents' 64 KiB limits, and controls add to them. Version
    // 1 keeps its bytes and its hash.
    content:
      bounds.schemaVersion === 1
        ? `${JSON.stringify(bounds, null, 2)}\n`
        : `${JSON.stringify(bounds)}\n`,
    kind: "runtime",
  };
}

/**
 * Deterministic SHA-256 hex digest of the rendered bounds manifest (ADR 0043 D1), or `undefined`
 * when `gameServer.agent` is absent or disabled. Embedded in Compose and bound into the
 * hash-approved host plan so any bound change requires a fresh hash-approved host plan.
 */
export function gameAgentBoundsHash(plan: DeployPlan): string | undefined {
  const file = renderGameAgentBounds(plan);
  if (file === undefined) return undefined;
  return sha256Hex(file.content);
}

/** Off GitHub, where a native game's deploy takes its agent's address and token from (#637). */
function nativeAgentPlaces(plan: DeployPlan): string {
  const { provider } = plan.cicd;
  if (linuxGsmOf(plan) === undefined || onGitHub(plan.cicd)) return "";
  if (secretsOnServer(plan)) {
    return " Each deploy takes the dashboard's address and the agent's token from the app's deploy secrets on its own server; until they are there the agent waits.";
  }
  const stored = PIPELINE_FACTS[provider].valuesPlace(gameAgentVariables(plan));
  return ` Each deploy takes the dashboard's address and the agent's token from ${stored}. You store them there; until then the agent waits.`;
}

/**
 * Plain-English standing-approval summary for host/provision plan prompts (ADR 0043 D1 & D7),
 * naming the approved actions, the exact bounds manifest SHA-256 digest, the typed config grants,
 * the game query and the controls and RCON ({@link gameAgentControlsLine}) when the plan has them,
 * and who on the server can exceed those bounds. Returns `undefined` when `gameServer.agent` is
 * absent or disabled.
 */
export function gameAgentApprovalNote(plan: DeployPlan): string | undefined {
  const agent = gameServerAgentOf(plan);
  const hash = gameAgentBoundsHash(plan);
  if (agent === undefined || hash === undefined) return undefined;
  const typed = gameAgentTypedConfigLine(plan);
  const controls = gameAgentControlsLine(plan);
  const query = agent.query;
  const queryLine =
    query === undefined
      ? ""
      : `Game query (ADR 0043, 2026-12-17 amendment): while it answers status for a running game, ` +
        `the agent asks the game itself, on the server, for its player counts and map with ` +
        `${query.protocol} on port ${query.port}: at most two datagrams a query, one query at a ` +
        `time, a result kept 10 seconds, and never to another host or port. `;
  return (
    `Game-server standing approval (ADR 0043): permits [${agent.allowedActions.join(", ")}] ` +
    `on ${plan.app.name} (${environmentName(plan)}); root-owned bounds at ` +
    `${gameAgentHostBoundsPath(plan)} with SHA-256 ${hash} (any change to these bounds requires ` +
    `a new hash-approved host plan). ${typed === undefined ? "" : `${typed} `}${queryLine}` +
    `${controls === undefined ? "" : `${controls} `}${gameServerBoundsDisclosure(plan)}` +
    nativeAgentPlaces(plan)
  );
}

/**
 * Renders the runtime files uploaded with Compose for the game-server action agent
 * (`game-agent/Caddyfile`, `game-agent/game-agent.mjs`, and with `console: linuxgsm` the console
 * relay's `game-agent/console-relay.sh`), or `[]` when `plan.gameServer?.agent?.enabled !== true`.
 *
 * Deliberately excludes the bounds manifest: `/etc/opscrew/game-agent/<app>/bounds.json` is
 * installed only by the root-owned, SHA-256 hash-approved host plan (never uploaded from CI).
 */
export function renderGameAgentFiles(plan: DeployPlan): RenderedFile[] {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined || linuxGsmOf(plan) !== undefined) return [];
  checkGameServerAgent(plan);
  const delivery = gameConsoleOf(plan);
  const caddyfile: RenderedFile = {
    path: `${runtimeDir(plan)}/game-agent/Caddyfile`,
    content: renderGameAgentCaddyfile({
      project: plan.app.name,
      service: "app",
      allowedActions: agent.allowedActions,
      ...(delivery === undefined ? {} : { console: delivery }),
    }),
    kind: "runtime",
  };
  const rconClient = dockerCommandRconProtocol(agent.rcon);
  const scriptFile: RenderedFile = {
    path: `${runtimeDir(plan)}/game-agent/game-agent.mjs`,
    content: renderGameAgentScript({
      typedConfigs: typedGameConfigs(plan).length > 0,
      query: agent.query !== undefined,
      controls: usesControls(agent),
      rconCommands: agent.rcon?.commands === true,
      ...(rconClient === undefined ? {} : { rconClient }),
      ...(gameRconZeroId(agent.rcon) ? { rconZeroId: true } : {}),
      ...(agent.rcon?.dialect === undefined ? {} : { dialect: agent.rcon.dialect }),
    }),
    kind: "runtime",
  };
  const relayFile: RenderedFile[] =
    delivery === "linuxgsm"
      ? [
          {
            path: `${runtimeDir(plan)}/${GAME_CONSOLE_RELAY_SCRIPT_FILE}`,
            content: renderConsoleRelayScript(),
            kind: "runtime",
          },
        ]
      : [];
  return [caddyfile, scriptFile, ...relayFile];
}

/**
 * A named volume in memory, owned by the game's user (the deploy user), holding one of the relay's
 * folders: nothing on it runs, and it holds no setuid file or device.
 */
function relayTmpfs(mode: string): object {
  const owner = `uid=${deployId("OPSCREW_DEPLOY_UID")},gid=${deployId("OPSCREW_DEPLOY_GID")}`;
  return {
    driver_opts: {
      type: "tmpfs",
      device: "tmpfs",
      o: `size=1m,${owner},mode=${mode},noexec,nosuid,nodev`,
    },
  };
}

/**
 * The console relay's Compose service (`console: linuxgsm`): the game's image (`appImage`, its
 * digest included), as the game's user (the deploy user, {@link gameAgentAppEnvironment}), with
 * no network, a read-only root and no capabilities, mounting only its script (read-only), the
 * game's tmux folder and the folder it shares with the agent. No env file: it gets none of the
 * app's secrets.
 */
function consoleRelayService(appImage: string): object {
  return {
    image: appImage,
    entrypoint: ["/bin/sh", GAME_RELAY_SCRIPT_PATH],
    restart: "unless-stopped",
    user: DEPLOY_USER_IDS,
    network_mode: "none",
    volumes: [
      `./${GAME_CONSOLE_RELAY_SCRIPT_FILE}:${GAME_RELAY_SCRIPT_PATH}:ro`,
      `${GAME_TMUX_VOLUME}:${GAME_TMUX_PATH}`,
      `${GAME_CONSOLE_VOLUME}:${GAME_RELAY_CONSOLE_DIR}`,
    ],
    read_only: true,
    // The image's own health check is the game's, which the relay does not run.
    healthcheck: { disable: true },
    ...memoryLimit(GAME_CONSOLE_RELAY_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
  };
}

/** A Compose variable the deploy writes into `.env`, required. */
function deployId(name: string): string {
  return `\${${name}:?${name} is not set; deploy with the OpsCrew workflow}`;
}

/** The deploy user's `<uid>:<gid>`: the agent's user, and with `console: linuxgsm` the game's. */
const DEPLOY_USER_IDS = `${deployId("OPSCREW_DEPLOY_UID")}:${deployId("OPSCREW_DEPLOY_GID")}`;

/** The game's tmux folder with `console: linuxgsm`: tmux's default for the deploy user. */
const GAME_TMUX_PATH = `${GAME_APP_TMUX_ROOT}/tmux-${deployId("OPSCREW_DEPLOY_UID")}`;

/**
 * The game's user on a LinuxGSM image (`console: linuxgsm`, whatever the actions): LinuxGSM's
 * `UID` and `GID`, which its entrypoint gives `/data` to at each start and runs the game as, set
 * to the deploy user's. So the agent edits the game's files as their owner, and the console relay
 * reaches the game's tmux session. `{}` otherwise.
 */
export function gameAgentAppEnvironment(plan: DeployPlan): Record<string, string> {
  return gameServerAgentOf(plan)?.console === "linuxgsm"
    ? { UID: deployId("OPSCREW_DEPLOY_UID"), GID: deployId("OPSCREW_DEPLOY_GID") }
    : {};
}

/**
 * Compose services, isolated network, and scoped proxy socket volume for the game-server action
 * agent (ADR 0043 D2 & D4):
 * - `opscrew-game-agent`: outbound WebSocket (`wss://`) only (zero published ports), read-only
 *   root, no capabilities, 96 MB limit, mounts `game-agent/game-agent.mjs` (`:ro`) and the
 *   root-owned host bounds manifest `/etc/opscrew/game-agent/<app>/bounds.json` (`:ro`), verifies
 *   `OPSCREW_GAME_BOUNDS_SHA256` (fail-closed) at startup, uses `required: false` for
 *   `game-agent.env` so `docker compose up` never fails before token setup, mounts
 *   `./game-data/<dataDir>:/game-data` (`:ro` when `config-edit` is off), isolated sibling
 *   `./game-backups/<dir>:/game-backups` (never mounted in `app`), with `game-update` its control
 *   folder `./game-control/<dataDir>:/game-control` (read-only in `app`), with typed config
 *   grants its recovery folder `./game-config-recovery/<dataDir>:/game-config-recovery` (in no
 *   other service), and never mounts
 *   `/var/run/docker.sock`, `.env`, `app.env`, `agent.env`, or SSH keys;
 * - `opscrew-game-agent-proxy`: `network_mode: "none"` Caddy proxy exposing only the approved
 *   actions on the single game service container `<project>-app-1` (never `containers/json`);
 * - with `console: linuxgsm`, `opscrew-console-relay` on the game's image `appImage`, and the two
 *   in-memory volumes it shares: the game's tmux folder with `app`, its pipe and reply with the
 *   agent (mounted at `/game-console`). The agent, the relay and the game all run as the deploy
 *   user;
 * - with `console: rcon`, `rcon.commands` (#666) or a control run through RCON's dialect, the agent
 *   also joins {@link GAME_RCON_NETWORK} (`internal: true`), which only `app` shares
 *   ({@link gameAgentAppNetworks}), for `source` (TCP) and `bercon` (UDP) alike, with no port
 *   published;
 * - with a game query, the agent also joins {@link GAME_QUERY_NETWORK} (`internal: true`), which
 *   only `app` shares: nothing is published, and the scoped proxy gains no route.
 * The agent takes the console's delivery and RCON's settings from the approved bounds.
 */
export function gameAgentServices(
  plan: DeployPlan,
  opscrewVersion: string | undefined,
  appImage: string,
): {
  services: Record<string, object>;
  networks: Record<string, object>;
  volumes: Record<string, object>;
} {
  const agent = gameServerAgentOf(plan);
  if (agent === undefined || linuxGsmOf(plan) !== undefined) {
    return { services: {}, networks: {}, volumes: {} };
  }
  checkGameServerAgent(plan);
  const boundsHash = gameAgentBoundsHash(plan);
  if (boundsHash === undefined) {
    return { services: {}, networks: {}, volumes: {} };
  }

  const volumes: Array<string | object> = [
    "./game-agent/game-agent.mjs:/game-agent/game-agent.mjs:ro",
    {
      type: "bind",
      source: gameAgentHostBoundsPath(plan),
      target: GAME_AGENT_CONTAINER_BOUNDS_PATH,
      read_only: true,
      bind: { create_host_path: false },
    },
    `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
    `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
  ];

  const needsConfigWrite = agent.allowedActions.includes("config-edit");
  const needsBackup =
    agent.allowedActions.includes("world-backup") || agent.allowedActions.includes("game-update");
  const dialectSpec: GameRconDialect | undefined =
    agent.rcon?.dialect !== undefined ? GAME_RCON_DIALECTS[agent.rcon.dialect] : undefined;
  const needsBanListFile =
    dialectSpec?.banListFile !== undefined &&
    rconControls(agent).some(
      (control) => control.handler === "bans.list" || control.handler === "bans.remove",
    );

  if (needsConfigWrite || needsBackup || needsBanListFile) {
    const dataDir = safeDataMountSubpath(agent.dataDir);
    volumes.push(
      needsConfigWrite
        ? `./${GAME_AGENT_DATA_PREFIX}/${dataDir}:${GAME_AGENT_CONTAINER_DATA_DIR}`
        : `./${GAME_AGENT_DATA_PREFIX}/${dataDir}:${GAME_AGENT_CONTAINER_DATA_DIR}:ro`,
    );
  }
  if (needsBackup && agent.backupLimits !== undefined) {
    // Sibling folder mounted ONLY inside opscrew-game-agent (never in `app`), eliminating
    // symlink-mount races and preventing a compromised game server from corrupting backups.
    const backupDir = safeRelativeMountPath(agent.backupLimits.dir, "backupLimits.dir");
    volumes.push(`./${GAME_AGENT_BACKUP_PREFIX}/${backupDir}:${GAME_AGENT_CONTAINER_BACKUP_DIR}`);
  }
  if (typedGameConfigs(plan).length > 0) {
    // Typed config grants: the recovery copies, in a folder of the agent's own, which no grant
    // can name and the game can't reach (feature 089, research.md R7).
    const dataDir = safeDataMountSubpath(agent.dataDir);
    volumes.push(`./${GAME_AGENT_RECOVERY_PREFIX}/${dataDir}:${GAME_AGENT_CONTAINER_RECOVERY_DIR}`);
  }
  if (agent.allowedActions.includes("game-update")) {
    // The one folder game-update writes: its update request for the game's entrypoint, which
    // `app` mounts read-only. World data stays read-only here unless config-edit is allowed.
    const dataDir = safeDataMountSubpath(agent.dataDir);
    volumes.push(`./${GAME_AGENT_CONTROL_PREFIX}/${dataDir}:${GAME_AGENT_CONTAINER_CONTROL_DIR}`);
  }
  const relay = gameConsoleOf(plan) === "linuxgsm";
  if (relay) volumes.push(`${GAME_CONSOLE_VOLUME}:${GAME_AGENT_CONTAINER_CONSOLE_DIR}`);
  const rcon = gameRconReached(plan);
  const query = agent.query !== undefined;

  const service = {
    image: IMAGES.nodeAlpine.ref,
    command: ["node", GAME_AGENT_HEAP, "/game-agent/game-agent.mjs"],
    restart: "unless-stopped",
    user: DEPLOY_USER_IDS,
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
    networks: [
      GAME_AGENT_NETWORK,
      ...(rcon ? [GAME_RCON_NETWORK] : []),
      ...(query ? [GAME_QUERY_NETWORK] : []),
    ],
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
      ...(relay ? { [GAME_CONSOLE_RELAY_SERVICE]: consoleRelayService(appImage) } : {}),
    },
    networks: {
      [GAME_AGENT_NETWORK]: {},
      ...(rcon ? { [GAME_RCON_NETWORK]: { internal: true } } : {}),
      ...(query ? { [GAME_QUERY_NETWORK]: { internal: true } } : {}),
    },
    volumes: {
      [GAME_AGENT_PROXY_VOLUME]: {},
      ...(relay
        ? { [GAME_TMUX_VOLUME]: relayTmpfs("0700"), [GAME_CONSOLE_VOLUME]: relayTmpfs("0755") }
        : {}),
    },
  };
}
