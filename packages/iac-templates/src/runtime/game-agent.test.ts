// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected contents, not JavaScript templates.
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  DEFAULT_GAME_DATA_DIR,
  type DeployPlan,
  DeployPlanSchema,
  GAME_CONFIG_LIMITS,
  GAME_SERVER_ACTIONS,
  gameServerAgentOf,
} from "@opscrew/plan-schema";
import {
  GAME_CONFIG_SCRIPT,
  GAME_CONTROLS_SCRIPT,
  GAME_QUERY_SCRIPT,
  GAME_RCON_DIALECT_SCRIPTS,
} from "@opscrew/server-agent";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testContext, testPlan } from "../__fixtures__/plans";
import {
  GAME_AGENT_PROXY_SOCKET,
  GAME_AGENT_PROXY_SOCKET_DIR,
  GAME_AGENT_PROXY_VOLUME,
  gameAgentPostPathPattern,
  gameAgentReadPathPattern,
} from "../addons/proxy";
import { withServices } from "../catalog/__fixtures__/plans";
import { drillCommand } from "../drill/script";
import { IMAGES } from "../pins";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { inEnvironment, splitPlan, withProcesses } from "../workflow/__fixtures__/plans";
import {
  GAME_AGENT_TOKEN_SECRET,
  GAME_AGENT_URL_VARIABLE,
  gameAgentRemoval,
} from "../workflow/game-agent";
import { renderConsoleRelayScript } from "./console-relay-script";
import {
  buildGameAgentBounds,
  checkGameServerAgent,
  GAME_AGENT_APP_CONTROL_DIR,
  GAME_AGENT_AUDIT_LOG_FILE,
  GAME_AGENT_BACKUP_PREFIX,
  GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
  GAME_AGENT_CONTAINER_BACKUP_DIR,
  GAME_AGENT_CONTAINER_BOUNDS_PATH,
  GAME_AGENT_CONTAINER_CONTROL_DIR,
  GAME_AGENT_CONTAINER_DATA_DIR,
  GAME_AGENT_CONTAINER_RECOVERY_DIR,
  GAME_AGENT_CONTROL_PREFIX,
  GAME_AGENT_DATA_PREFIX,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_NETWORK,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_RECOVERY_PREFIX,
  GAME_AGENT_SERVICE,
  GAME_CONSOLE_RELAY_SERVICE,
  GAME_CONSOLE_VOLUME,
  GAME_QUERY_NETWORK,
  GAME_RCON_NETWORK,
  GAME_TMUX_VOLUME,
  type GameAgentBoundsManifest,
  gameAgentApprovalNote,
  gameAgentAppVolumes,
  gameAgentAuditLogPath,
  gameAgentBoundsHash,
  gameAgentControlsLine,
  gameAgentHostBoundsPath,
  gameAgentManifestVersion,
  gameAgentTypedConfigLine,
  gameAgentWorkerVolumes,
  gameServerBoundsDisclosure,
  renderGameAgentBounds,
  renderGameAgentFiles,
} from "./game-agent";
import { renderGameAgentScript } from "./game-agent-script";
import { renderCompose, renderRuntimeFiles, renderServerCompose } from "./index";

const VERSION = "0.2.14";

/** The deploy user's UID and GID, which the deploy writes into `.env` for Compose. */
const DEPLOY_UID =
  "${OPSCREW_DEPLOY_UID:?OPSCREW_DEPLOY_UID is not set; deploy with the OpsCrew workflow}";
const DEPLOY_GID =
  "${OPSCREW_DEPLOY_GID:?OPSCREW_DEPLOY_GID is not set; deploy with the OpsCrew workflow}";

interface Service {
  image?: string;
  entrypoint?: string[];
  command?: string[];
  stdin_open?: boolean;
  user?: string;
  env_file?: Array<string | { path: string; required?: boolean }>;
  environment?: Record<string, string>;
  volumes?: Array<string | Record<string, unknown>>;
  networks?: string[];
  network_mode?: string;
  ports?: unknown;
  expose?: unknown;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  mem_limit?: string;
  memswap_limit?: string;
  security_opt?: string[];
  healthcheck?: unknown;
}

interface Compose {
  services: Record<string, Service>;
  networks: Record<string, unknown>;
  volumes?: Record<string, unknown>;
}

const FULL_GAME_AGENT = {
  enabled: true,
  dataDir: DEFAULT_GAME_DATA_DIR,
  worldDir: "world",
  allowedActions: [...GAME_SERVER_ACTIONS],
  writableConfigs: [
    {
      path: "server.properties",
      allowedKeys: ["motd", "difficulty", "max-players", "pvp"],
    },
    {
      path: "config/world.ini",
      allowedKeys: ["view-distance", "gamemode"],
    },
  ],
  updateLimits: {
    requireBackupFirst: true as const,
    minIntervalSeconds: 600,
    minFreeDiskMb: 2048,
    buildMarkerPath: "version.txt",
  },
  backupLimits: {
    dir: "worlds",
    maxCount: 14,
    minFreeDiskMb: 2048,
  },
};

function recreateBase(base: DeployPlan = testPlan()): DeployPlan {
  return {
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
  };
}

function gamePlan(
  agent: Record<string, unknown> | undefined = FULL_GAME_AGENT,
  base: DeployPlan = recreateBase(),
): DeployPlan {
  if (agent === undefined) return base;
  return DeployPlanSchema.parse({
    ...base,
    gameServer: { agent },
  });
}

describe("when gameServer.agent is absent or disabled", () => {
  it("renders nothing and keeps compose.yaml and runtime files 100% byte-identical", () => {
    const base = testPlan();
    const disabled = gamePlan({ enabled: false, allowedActions: ["status"] }, base);

    expect(buildGameAgentBounds(base)).toBeUndefined();
    expect(buildGameAgentBounds(disabled)).toBeUndefined();
    expect(renderGameAgentBounds(base)).toBeUndefined();
    expect(renderGameAgentBounds(disabled)).toBeUndefined();
    expect(gameAgentBoundsHash(base)).toBeUndefined();
    expect(gameAgentBoundsHash(disabled)).toBeUndefined();
    expect(gameAgentApprovalNote(base)).toBeUndefined();
    expect(gameAgentAppVolumes(base)).toEqual([]);
    expect(gameAgentAppVolumes(disabled)).toEqual([]);
    expect(renderGameAgentFiles(base)).toEqual([]);
    expect(renderGameAgentFiles(disabled)).toEqual([]);

    expect(renderCompose(disabled)).toEqual(renderCompose(base));
    expect(renderRuntimeFiles(disabled)).toEqual(renderRuntimeFiles(base));
  });
});

describe("when gameServer.agent is enabled", () => {
  it("mounts root-owned host bounds :ro, isolated ./game-data and sibling ./game-backups, outbound-only network, and zero published ports", () => {
    const base = recreateBase();
    const plan = gamePlan(FULL_GAME_AGENT, base);
    const file = renderCompose(plan, { opscrewVersion: VERSION });
    const doc = parse(file.content) as Compose;
    const before = parse(renderCompose(base, { opscrewVersion: VERSION }).content) as Compose;
    const expectedHash = gameAgentBoundsHash(plan);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(file.content).toContain(
      `# Game-server standing approval bounds SHA-256: ${expectedHash}`,
    );

    expect(Object.keys(doc.services)).toEqual([
      ...Object.keys(before.services),
      GAME_AGENT_SERVICE,
      GAME_AGENT_PROXY_SERVICE,
    ]);
    // Both `app` and `opscrew-game-agent` share the fixed-prefix ./game-data/<dataDir> mount (N3);
    // `app` reads the agent's control folder only, for its update requests.
    expect(doc.services.app?.volumes).toEqual([
      `./${GAME_AGENT_DATA_PREFIX}/${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_CONTAINER_DATA_DIR}`,
      `./${GAME_AGENT_CONTROL_PREFIX}/${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_APP_CONTROL_DIR}:ro`,
    ]);
    // `app` NEVER mounts the sibling backup folder (N4).
    expect(
      doc.services.app?.volumes?.some((v) =>
        typeof v === "string" ? v.includes(GAME_AGENT_BACKUP_PREFIX) : false,
      ),
    ).toBe(false);
    // `console-command` enables stdin_open: true on `app` so Docker attach stdin reaches the game (M2).
    expect(doc.services.app?.stdin_open).toBe(true);
    expect(before.services.app?.stdin_open).toBeUndefined();
    expect(doc.networks).toEqual({ ...before.networks, [GAME_AGENT_NETWORK]: {} });
    expect(doc.volumes).toEqual({ ...before.volumes, [GAME_AGENT_PROXY_VOLUME]: {} });

    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    const proxy = doc.services[GAME_AGENT_PROXY_SERVICE] as Service;

    // Zero inbound listening ports
    expect(agent.ports).toBeUndefined();
    expect(agent.expose).toBeUndefined();
    expect(proxy.ports).toBeUndefined();
    expect(proxy.expose).toBeUndefined();

    // Isolated outbound-only network (never internal or opscrew-edge)
    expect(agent.networks).toEqual([GAME_AGENT_NETWORK]);
    expect(agent.network_mode).toBeUndefined();
    for (const [name, svc] of Object.entries(doc.services)) {
      if (name !== GAME_AGENT_SERVICE) {
        expect(svc.networks ?? []).not.toContain(GAME_AGENT_NETWORK);
      }
    }

    // Hardened container settings and pinned Node image
    expect(agent.image).toBe(IMAGES.nodeAlpine.ref);
    expect(agent.read_only).toBe(true);
    expect(agent.cap_drop).toEqual(["ALL"]);
    expect(agent.cap_add).toBeUndefined();
    expect(agent.security_opt).toEqual(["no-new-privileges:true"]);
    expect([agent.mem_limit, agent.memswap_limit]).toEqual(["96m", "96m"]);

    // Never raw Docker socket on agent; proxy has network_mode: none
    expect(
      agent.volumes?.some((v) => (typeof v === "string" ? v.includes("docker.sock") : false)),
    ).toBe(false);
    expect(agent.volumes).toContain(`${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`);
    expect(agent.environment?.DOCKER_HOST).toBe(GAME_AGENT_PROXY_SOCKET);

    expect(proxy.network_mode).toBe("none");
    expect(proxy.networks).toBeUndefined();
    expect(proxy.read_only).toBe(true);
    expect(proxy.volumes).toEqual([
      "./game-agent/Caddyfile:/etc/caddy/Caddyfile:ro",
      "/var/run/docker.sock:/var/run/docker.sock",
      `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
    ]);

    // Optional env_file so docker compose up never fails before token delivery; never mounts .env/app.env/agent.env/SSH keys
    expect(agent.env_file).toEqual([{ path: GAME_AGENT_ENV_FILE, required: false }]);
    for (const volume of agent.volumes ?? []) {
      const text = typeof volume === "string" ? volume : JSON.stringify(volume);
      expect(text).not.toMatch(/(?:^|\/)\.env(?::|$)/);
      expect(text).not.toContain("app.env");
      expect(text).not.toContain("agent.env");
      expect(text).not.toContain(".ssh");
    }

    // Root-owned host bounds manifest :ro with create_host_path: false (N1, S-a), audit log, scoped proxy socket, fixed-prefix data dir (N3), sibling backup dir (N4)
    expect(agent.volumes).toEqual([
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
      `./${GAME_AGENT_DATA_PREFIX}/${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_CONTAINER_DATA_DIR}`,
      `./${GAME_AGENT_BACKUP_PREFIX}/worlds:${GAME_AGENT_CONTAINER_BACKUP_DIR}`,
      `./${GAME_AGENT_CONTROL_PREFIX}/${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_CONTAINER_CONTROL_DIR}`,
    ]);

    expect(agent.environment).toEqual({
      OPSCREW_APP: "shop",
      OPSCREW_ENVIRONMENT: "prod",
      OPSCREW_PROJECT: "shop",
      OPSCREW_GAME_SERVICE: "app",
      OPSCREW_GAME_BOUNDS_FILE: GAME_AGENT_CONTAINER_BOUNDS_PATH,
      OPSCREW_GAME_BOUNDS_SHA256: expectedHash,
      OPSCREW_GAME_AUDIT_LOG: GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
      OPSCREW_GAME_HOST_AUDIT_LOG: "/srv/apps/shop/game-agent.audit.jsonl",
      DOCKER_HOST: GAME_AGENT_PROXY_SOCKET,
      OPSCREW_VERSION: VERSION,
    });

    expect(file.content).toMatchSnapshot();
  });

  it("excludes bounds manifest from CI runtime uploads (N1) while rendering deterministic bounds + hardened game-agent.mjs", () => {
    const base = recreateBase();
    const plan = gamePlan(FULL_GAME_AGENT, base);
    const files = renderRuntimeFiles(plan);
    const before = renderRuntimeFiles(base);
    expect(files.slice(0, before.length)).toEqual(before);

    // CI runtime uploads ONLY include Caddyfile + game-agent.mjs — NEVER game-agent.bounds.json (N1).
    const added = files.slice(before.length);
    expect(added.map((f) => [f.path, f.kind])).toEqual([
      ["opscrew/runtime/game-agent/Caddyfile", "runtime"],
      ["opscrew/runtime/game-agent/game-agent.mjs", "runtime"],
    ]);
    expect(files.some((f) => f.path.endsWith("bounds.json"))).toBe(false);

    // Host-plan bounds renderer produces deterministic JSON matching plan.yaml and SHA-256 hash.
    const boundsFile = renderGameAgentBounds(plan);
    expect(boundsFile?.content.endsWith("}\n")).toBe(true);
    expect(gameAgentBoundsHash(plan)).toBe(sha256Hex(boundsFile?.content ?? ""));

    const parsed = JSON.parse(boundsFile?.content ?? "{}") as GameAgentBoundsManifest;
    expect(parsed).toEqual({
      schemaVersion: 1,
      app: plan.app.name,
      environment: "prod",
      service: "app",
      hostBoundsPath: "/etc/opscrew/game-agent/shop/bounds.json",
      dataDir: DEFAULT_GAME_DATA_DIR,
      worldDir: "world",
      auditLogPath: gameAgentAuditLogPath(plan),
      redactionSource: "container-env-and-agent-token",
      allowedActions: plan.gameServer?.agent?.allowedActions,
      writableConfigs: plan.gameServer?.agent?.writableConfigs,
      updateLimits: plan.gameServer?.agent?.updateLimits,
      backupLimits: plan.gameServer?.agent?.backupLimits,
      disclosure: gameServerBoundsDisclosure(plan),
    });

    // Changing any bound changes the SHA-256 bounds hash (D1).
    const changedPlan = gamePlan({ ...FULL_GAME_AGENT, allowedActions: ["status"] }, base);
    expect(gameAgentBoundsHash(changedPlan)).not.toBe(gameAgentBoundsHash(plan));

    // Bounded script enforces all S1-S7 invariants.
    const script = added[1]?.content ?? "";
    expect(script).toContain("/^[0-9a-f]{64}$/.test(EXPECTED_SHA256)"); // S7 fail-closed hash
    expect(script).toContain('parsedUrl.protocol !== "wss:"'); // S3 wss:// enforcement
    expect(script).toContain("RATE_LIMIT_MAX_REQUESTS"); // S3 rate limit
    expect(script).toContain("let updateInFlight = false;"); // S1 concurrency lock
    expect(script).toContain("/stop"); // S1 stop before backup
    expect(script).toContain("BACKUP_ROOT"); // N4 isolated sibling backup root
    expect(script).toContain("redactValue"); // S2 recursive JSON-escape-safe redaction
    expect(script).toContain("buildMarkerPath"); // S4 optional build marker + fallback
    expect(script).toContain("fchmodSync"); // S5 preserve POSIX permissions
    expect(script).toContain('action === "console-stream"'); // S6 bounded redacted logs
    expect(script).toContain('action === "console-command"'); // S6 single-line attach stdin
    expect(script).toContain("O_NOFOLLOW");
    expect(script).toContain("realpathSync");
    expect(script).toContain("O_APPEND");

    expect(boundsFile?.content).toMatchSnapshot();
  });

  it("mounts /game-data read-only and sibling /game-backups writable (zero nested mounts) when config-edit is absent (N4)", () => {
    const backupOnly = gamePlan({
      enabled: true,
      dataDir: "mc-data",
      worldDir: "world",
      allowedActions: ["status", "world-backup"],
      backupLimits: { dir: "worlds", maxCount: 7, minFreeDiskMb: 512 },
    });
    const doc = parse(renderCompose(backupOnly).content) as Compose;
    expect(doc.services.app?.volumes).toContain("./game-data/mc-data:/game-data");
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(agent.volumes).toContain("./game-data/mc-data:/game-data:ro");
    expect(agent.volumes).toContain("./game-backups/worlds:/game-backups");
    expect(
      agent.volumes?.some((v) => (typeof v === "string" ? v.includes(":/game-data/") : false)),
    ).toBe(false);
    expect(doc.services.app?.stdin_open).toBeUndefined();
  });

  it("gives game-update alone a control folder: writable in the agent, read-only in app, never world data", () => {
    const update = gamePlan({
      enabled: true,
      dataDir: "mc-data",
      worldDir: "world",
      allowedActions: ["status", "game-update"],
      updateLimits: { requireBackupFirst: true },
      backupLimits: { dir: "worlds" },
    });
    const doc = parse(renderCompose(update).content) as Compose;
    expect(doc.services.app?.volumes).toEqual([
      "./game-data/mc-data:/game-data",
      "./game-control/mc-data:/opscrew-control:ro",
    ]);
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    // World data stays read-only in the agent: game-update writes only its control folder.
    expect(agent.volumes?.slice(-3)).toEqual([
      "./game-data/mc-data:/game-data:ro",
      "./game-backups/worlds:/game-backups",
      "./game-control/mc-data:/game-control",
    ]);
    const wf = workflowWithScripts(update, testContext()).content;
    expect(wf).toContain(
      "mkdir -p game-data/mc-data game-data/mc-data/world game-backups/worlds game-control/mc-data",
    );

    // Without game-update, no service mounts the control folder and the deploy makes none.
    for (const actions of [["status", "world-backup"], ["status"], ["config-edit"]]) {
      const other = gamePlan({
        enabled: true,
        dataDir: "mc-data",
        worldDir: "world",
        allowedActions: actions,
        backupLimits: { dir: "worlds" },
        writableConfigs: [{ path: "server.properties", allowedKeys: ["motd"] }],
      });
      expect(gameAgentAppVolumes(other)).toEqual(["./game-data/mc-data:/game-data"]);
      const text = renderCompose(other).content;
      expect(text).not.toContain(GAME_AGENT_CONTROL_PREFIX);
      expect(text).not.toContain(GAME_AGENT_APP_CONTROL_DIR);
      expect(workflowWithScripts(other, testContext()).content).not.toContain(
        GAME_AGENT_CONTROL_PREFIX,
      );
    }
  });

  it("mounts the shared data folder at appDataPath in app, and at /game-data in the agent", () => {
    const linuxGsm = gamePlan({
      enabled: true,
      dataDir: "mc-data",
      appDataPath: "/data",
      worldDir: "world",
      allowedActions: ["status", "game-update"],
      updateLimits: { requireBackupFirst: true },
      backupLimits: { dir: "worlds" },
    });
    expect(gameAgentAppVolumes(linuxGsm)).toEqual([
      "./game-data/mc-data:/data",
      "./game-control/mc-data:/opscrew-control:ro",
    ]);
    const doc = parse(renderCompose(linuxGsm).content) as Compose;
    expect(doc.services[GAME_AGENT_SERVICE]?.volumes).toContain(
      "./game-data/mc-data:/game-data:ro",
    );
    // The bounds manifest, and so its approved hash, does not carry it.
    expect(JSON.stringify(buildGameAgentBounds(linuxGsm))).not.toContain("appDataPath");
  });

  it("reflects staging environment and minimal read-only bounds without data mounts or POST routes", () => {
    const staging = recreateBase(inEnvironment(testPlan(), { name: "staging" }));
    const plan = gamePlan(
      {
        enabled: true,
        allowedActions: ["status"],
      },
      staging,
    );

    const bounds = buildGameAgentBounds(plan);
    expect(bounds?.app).toBe("shop-staging");
    expect(bounds?.environment).toBe("staging");
    expect(bounds?.hostBoundsPath).toBe("/etc/opscrew/game-agent/shop-staging/bounds.json");
    expect(bounds?.auditLogPath).toBe("/srv/apps/shop-staging/game-agent.audit.jsonl");
    expect(bounds?.allowedActions).toEqual(["status"]);
    expect(bounds?.writableConfigs).toEqual([]);
    expect(bounds?.worldDir).toBeUndefined();
    expect(bounds?.updateLimits).toBeUndefined();
    expect(bounds?.backupLimits).toBeUndefined();

    const doc = parse(renderCompose(plan).content) as Compose;
    expect(doc.services.app?.stdin_open).toBeUndefined();
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(agent.volumes).toEqual([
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
    ]);
    expect(agent.environment?.OPSCREW_VERSION).toBeUndefined();

    const files = renderGameAgentFiles(plan);
    const caddyfile = files.find((f) => f.path.endsWith("/game-agent/Caddyfile"))?.content ?? "";
    expect(caddyfile).toContain("method GET HEAD");
    expect(caddyfile).not.toContain("method POST");
    expect(caddyfile).not.toContain("containers/json");
    expect(caddyfile).toContain("respond 403");
  });

  it("scopes the game-agent Docker proxy strictly to <project>-app-1 (never containers/json or other apps)", () => {
    const readRe = new RegExp(
      gameAgentReadPathPattern({
        project: "mc",
        service: "app",
        allowedActions: ["status", "console-stream"],
      }),
    );
    expect(readRe.test("/_ping")).toBe(true);
    expect(readRe.test("/v1.47/containers/mc-app-1/json")).toBe(true);
    expect(readRe.test("/v1.47/containers/mc-app-1/logs")).toBe(true);
    // Container listing is blocked so other apps on a shared server are never exposed (D2 / ADR 0035).
    expect(readRe.test("/containers/json")).toBe(false);
    expect(readRe.test("/v1.47/containers/json")).toBe(false);
    expect(readRe.test("/v1.47/containers/mc-app-2/json")).toBe(false);
    expect(readRe.test("/v1.47/containers/other-app-1/logs")).toBe(false);
    expect(readRe.test("/v1.47/containers/mc-db-1/json")).toBe(false);
    expect(readRe.test("/v1.47/containers/mc-app-1/exec")).toBe(false);
    expect(readRe.test("/v1.47/volumes")).toBe(false);
    expect(readRe.test("/v1.47/images/json")).toBe(false);

    const postPattern = gameAgentPostPathPattern({
      project: "mc",
      service: "app",
      allowedActions: ["start", "restart", "console-command"],
    });
    expect(postPattern).toBeDefined();
    const postRe = new RegExp(postPattern ?? "");
    expect(postRe.test("/v1.47/containers/mc-app-1/start")).toBe(true);
    expect(postRe.test("/v1.47/containers/mc-app-1/restart")).toBe(true);
    expect(postRe.test("/v1.47/containers/mc-app-1/attach")).toBe(true);
    expect(postRe.test("/v1.47/containers/mc-app-1/stop")).toBe(false);
    expect(postRe.test("/v1.47/containers/mc-app-1/exec")).toBe(false);
    expect(postRe.test("/v1.47/containers/mc-app-1/kill")).toBe(false);
    expect(postRe.test("/v1.47/containers/other-app-1/start")).toBe(false);
    expect(postRe.test("/v1.47/containers/create")).toBe(false);

    // game-update allows stop/start/restart on <project>-app-1 (still never exec/create/images)
    const updatePost = gameAgentPostPathPattern({
      project: "mc",
      service: "app",
      allowedActions: ["game-update", "world-backup"],
    });
    const updateRe = new RegExp(updatePost ?? "");
    expect(updateRe.test("/v1.47/containers/mc-app-1/stop")).toBe(true);
    expect(updateRe.test("/v1.47/containers/mc-app-1/start")).toBe(true);
    expect(updateRe.test("/v1.47/containers/mc-app-1/restart")).toBe(true);
    expect(updateRe.test("/v1.47/containers/mc-app-1/exec")).toBe(false);

    expect(
      gameAgentPostPathPattern({
        project: "mc",
        service: "app",
        allowedActions: ["status", "console-stream"],
      }),
    ).toBeUndefined();
  });

  it("wires deploy workflow preparation, env delivery, recreate, and clean removal when disabled or deleted (S7)", () => {
    const plan = gamePlan();
    const wf = workflowWithScripts(plan, testContext()).content;
    expect(wf).toContain(GAME_AGENT_URL_VARIABLE);
    expect(wf).toContain(GAME_AGENT_TOKEN_SECRET);
    expect(wf).toContain(`umask 077 && cat > /srv/apps/shop/.upload/${GAME_AGENT_ENV_FILE}`);
    expect(wf).toContain(
      "mkdir -p game-data/data game-data/data/world game-backups/worlds game-control/data",
    );
    expect(wf).toContain(`touch ${GAME_AGENT_AUDIT_LOG_FILE}`);
    expect(wf).toContain(`--force-recreate ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE}`);

    const disabled = gamePlan({ enabled: false, allowedActions: ["status"] });
    const disabledWf = workflowWithScripts(disabled, testContext()).content;
    for (const line of gameAgentRemoval("shop")) {
      expect(disabledWf).toContain(line);
    }
    // The console relay goes too, whichever console the agent had.
    expect(disabledWf).toContain(
      `for service in ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE} ${GAME_CONSOLE_RELAY_SERVICE}; do`,
    );

    // S7: removing the entire gameServer block with ctx.gameAgent === "removed" still cleans up.
    const removedWf = workflowWithScripts(testPlan(), {
      ...testContext(),
      gameAgent: "removed",
    }).content;
    for (const line of gameAgentRemoval("shop")) {
      expect(removedWf).toContain(line);
    }

    // Non-game plans stay 100% free of game-agent workflow lines.
    const plainWf = workflowWithScripts(testPlan(), testContext()).content;
    expect(plainWf).not.toContain(GAME_AGENT_SERVICE);
    expect(plainWf).not.toContain(GAME_AGENT_ENV_FILE);
  });

  it("includes plain-English ADR 0043 D7 disclosure and root-owned host bounds path in approval note", () => {
    const plan = gamePlan();
    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain("shop (prod)");
    expect(disclosure).toContain("/etc/opscrew/game-agent/shop/bounds.json");
    expect(disclosure).toMatch(/\broot\b/i);
    expect(disclosure).toMatch(/deploy user/i);
    expect(disclosure).toMatch(/deploy runner/i);
    expect(disclosure).toMatch(/`docker` group/i);
    expect(disclosure).toMatch(/push to the deploy branch/i);

    const note = gameAgentApprovalNote(plan);
    expect(note).toContain(gameAgentBoundsHash(plan));
    expect(note).toContain("/etc/opscrew/game-agent/shop/bounds.json");
    expect(note).toContain(disclosure);
  });

  it("refuses plans whose strategy is not recreate or whose services collide with game-agent names", () => {
    // Defense-in-depth N2 check even if an unparsed rolling plan reaches renderCompose.
    const rollingRaw = {
      ...testPlan(),
      deploy: { ...testPlan().deploy, strategy: "rolling" as const },
      gameServer: {
        agent: { enabled: true, dataDir: "data", allowedActions: ["status" as const] },
      },
    } as DeployPlan;
    expect(() => renderCompose(rollingRaw)).toThrow(OpsCrewError);
    expect(() => renderRuntimeFiles(rollingRaw)).toThrow(OpsCrewError);

    const badService = gamePlan(
      FULL_GAME_AGENT,
      recreateBase(withServices([{ kind: "valkey", name: GAME_AGENT_SERVICE }])),
    );
    expect(() => renderCompose(badService)).toThrow(OpsCrewError);
    expect(() => renderRuntimeFiles(badService)).toThrow(OpsCrewError);

    const badWorker = gamePlan(
      FULL_GAME_AGENT,
      recreateBase(
        withProcesses(testPlan(), {
          workers: [{ name: GAME_AGENT_PROXY_SERVICE, command: "node worker.js" }],
        }),
      ),
    );
    expect(() => renderCompose(badWorker)).toThrow(OpsCrewError);
  });
});

describe("typed config grants (feature 089)", () => {
  /** Arma Reforger's config, as plan.md D5 grants it; the input leaves most accesses out. */
  const ARMA = {
    path: "serverfiles/armarserver_config.json",
    format: "json",
    fields: [
      { pointer: "/game/name", type: "string", maxLength: 64 },
      { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
      { pointer: "/game/visible", type: "boolean" },
      { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean" },
      { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
    ],
  };
  const ARK = {
    path: "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini",
    format: "ini",
    requireStopped: true,
    fields: [
      {
        pointer: "/ServerSettings/ServerPort",
        type: "integer",
        min: 1,
        max: 65535,
        access: "read",
      },
    ],
  };
  const LEGACY = { path: "server.properties", allowedKeys: ["motd"] };
  const TYPED_AGENT = {
    enabled: true,
    dataDir: "data",
    worldDir: "world",
    allowedActions: ["status", "config-edit", "restart", "world-backup"],
    writableConfigs: [ARMA, ARK, LEGACY],
    backupLimits: { dir: "worlds", maxCount: 3, minFreeDiskMb: 1024 },
  };
  const typedPlan = () => gamePlan(TYPED_AGENT);
  const legacyPlan = () => gamePlan({ ...TYPED_AGENT, writableConfigs: [LEGACY] });
  const RECOVERY_MOUNT = `./${GAME_AGENT_RECOVERY_PREFIX}/data:${GAME_AGENT_CONTAINER_RECOVERY_DIR}`;
  const servicesOf = (plan: DeployPlan) =>
    (parse(renderCompose(plan, { opscrewVersion: VERSION }).content) as Compose).services;

  it("gives the bounds manifest version 2 with a typed entry, and keeps version 1 without one", () => {
    expect(gameAgentManifestVersion(typedPlan())).toBe(2);
    expect(gameAgentManifestVersion(legacyPlan())).toBe(1);
    expect(buildGameAgentBounds(typedPlan())?.schemaVersion).toBe(2);
    expect(buildGameAgentBounds(legacyPlan())?.schemaVersion).toBe(1);
    // Version 2 is one line, its hash the one Compose and the approval note carry.
    const bounds = renderGameAgentBounds(typedPlan())?.content ?? "";
    expect(bounds.split("\n")).toHaveLength(2);
    expect(JSON.parse(bounds)).toEqual(buildGameAgentBounds(typedPlan()));
    expect(gameAgentBoundsHash(typedPlan())).toBe(sha256Hex(bounds));
    expect(
      servicesOf(typedPlan())[GAME_AGENT_SERVICE]?.environment?.OPSCREW_GAME_BOUNDS_SHA256,
    ).toBe(sha256Hex(bounds));
  });

  it("spells out every typed field's access in the manifest, as the plan's schema outputs it", () => {
    const [arma, ark, legacy] = buildGameAgentBounds(typedPlan())?.writableConfigs ?? [];
    expect(arma).toEqual({
      ...ARMA,
      fields: ARMA.fields.map((field) => ({ access: "read-write", ...field })),
    });
    expect(ark).toEqual(ARK);
    expect(legacy).toEqual(LEGACY);
    // The plan's own parse already filled them in; a plan built by hand gets them too.
    const unparsed = {
      ...typedPlan(),
      gameServer: { agent: { ...TYPED_AGENT, writableConfigs: [ARMA] } },
    } as DeployPlan;
    const fields = buildGameAgentBounds(unparsed)?.writableConfigs[0];
    expect(fields && "fields" in fields ? fields.fields.map((f) => f.access) : []).toEqual([
      "read-write",
      "read-write",
      "read-write",
      "read-write",
      "read",
    ]);
  });

  it("keeps the manifest at the largest grants the schema allows under 48 KiB (SC-8908)", () => {
    /** The plan with every action and `writableConfigs`, when the schema takes it. */
    const plan = (writableConfigs: unknown[]) =>
      DeployPlanSchema.safeParse({
        ...recreateBase(),
        gameServer: {
          agent: {
            ...TYPED_AGENT,
            console: "rcon",
            rcon: { port: 25575, passwordVar: "RCON_PASSWORD" },
            allowedActions: [...GAME_SERVER_ACTIONS],
            updateLimits: { requireBackupFirst: true, buildMarkerPath: "version.txt" },
            writableConfigs,
          },
        },
      });
    /** `count` fields of `field`'s shape, as many to a file as it may grant, each pointer `extra` characters longer. */
    const grant =
      (field: (pointer: string) => Record<string, unknown>, count: number) => (extra: number) =>
        Array.from({ length: Math.ceil(count / GAME_CONFIG_LIMITS.fieldsPerFile) }, (_, f) => ({
          path: `c${f}.json`,
          format: "json",
          fields: Array.from(
            {
              length: Math.min(
                GAME_CONFIG_LIMITS.fieldsPerFile,
                count - f * GAME_CONFIG_LIMITS.fieldsPerFile,
              ),
            },
            (_, i) => field(`/f${f}/k${String(i).padStart(2, "0")}${"x".repeat(extra)}`),
          ),
        }));
    /** The plan with the largest `grow` the schema still takes. */
    const largest = (grow: (n: number) => unknown[]): DeployPlan => {
      let n = 1;
      while (plan(grow(n + 1)).success) n += 1;
      const most = plan(grow(n));
      if (!most.success) throw new Error("The schema takes no such grant.");
      return most.data;
    };
    const ENUM = Array.from({ length: 32 }, (_, i) => `v${i}`);
    const plans = [
      // 400 fields, their pointers grown to the budget.
      largest(
        grant((pointer) => ({ pointer, type: "integer", min: 1, max: 2, access: "read" }), 400),
      ),
      largest(
        grant(
          (pointer) => ({ pointer, type: "string", maxLength: 256, enum: ENUM.slice(0, 2) }),
          400,
        ),
      ),
      // As many fields with 32-value enums as fit.
      largest((count) =>
        grant((pointer) => ({ pointer, type: "string", maxLength: 8, enum: ENUM }), count)(0),
      ),
    ];
    for (const most of plans) {
      const configs = JSON.stringify(gameServerAgentOf(most)?.writableConfigs);
      expect(new TextEncoder().encode(configs).length).toBeGreaterThan(39 * 1024);
      const bounds = renderGameAgentBounds(most)?.content ?? "";
      expect(new TextEncoder().encode(bounds).length).toBeLessThan(48 * 1024);
    }
    // Indented, the enums' manifest would pass even the agents' 64 KiB limits.
    const enums = renderGameAgentBounds(plans[2] as DeployPlan)?.content ?? "";
    expect(JSON.stringify(JSON.parse(enums), null, 2).length).toBeGreaterThan(64 * 1024);
  });

  it("mounts the recovery folder in opscrew-game-agent alone, only with a typed entry", () => {
    const services = servicesOf(typedPlan());
    expect(services[GAME_AGENT_SERVICE]?.volumes).toContain(RECOVERY_MOUNT);
    expect(services[GAME_AGENT_SERVICE]?.volumes).toContain(
      `./${GAME_AGENT_DATA_PREFIX}/data:${GAME_AGENT_CONTAINER_DATA_DIR}`,
    );
    for (const [name, service] of Object.entries(services)) {
      if (name === GAME_AGENT_SERVICE) continue;
      expect(JSON.stringify(service.volumes ?? []), name).not.toContain(GAME_AGENT_RECOVERY_PREFIX);
    }
    expect(gameAgentAppVolumes(typedPlan()).join()).not.toContain(GAME_AGENT_RECOVERY_PREFIX);
    expect(gameAgentWorkerVolumes(typedPlan()).join()).not.toContain(GAME_AGENT_RECOVERY_PREFIX);
    expect(renderCompose(legacyPlan()).content).not.toContain(GAME_AGENT_RECOVERY_PREFIX);
  });

  it("makes the recovery folder with mkdir -m 0700 for the deploy and the restore drill, only with a typed entry", () => {
    const deploy = workflowWithScripts(typedPlan(), testContext()).content;
    expect(deploy).toContain(
      'if [ -f .move.waiting ] && [ "$(cat .move.waiting)" != copied ]; then mkdir -p game-data/data game-backups/worlds; else mkdir -p game-data/data game-data/data/world game-backups/worlds; fi && mkdir -p -m 0700 game-config-recovery/data && touch game-agent.audit.jsonl',
    );
    expect(workflowWithScripts(legacyPlan(), testContext()).content).not.toContain(
      GAME_AGENT_RECOVERY_PREFIX,
    );
    const withDrill = (plan: DeployPlan) =>
      DeployPlanSchema.parse({ ...plan, snapshots: { ...plan.snapshots, schedule: {} } });
    const drill = drillCommand(withDrill(typedPlan())).join("\n");
    expect(drill).toContain(
      '"$_drill_dir"/game-backups/worlds && mkdir -p -m 0700 "$_drill_dir"/game-config-recovery/data) || drill_finish failed files',
    );
    expect(drillCommand(withDrill(legacyPlan())).join("\n")).not.toContain(
      GAME_AGENT_RECOVERY_PREFIX,
    );
  });

  it("renders the agent in typed mode only with a typed entry", () => {
    const script = (plan: DeployPlan) =>
      renderGameAgentFiles(plan).find((file) => file.path.endsWith("/game-agent.mjs"))?.content ??
      "";
    const typed = script(typedPlan());
    expect(typed).toContain(GAME_CONFIG_SCRIPT.trimEnd());
    expect(typed).toContain('const RECOVERY_ROOT = "/game-config-recovery";');
    expect(typed).toContain(
      'const CONFIG_CAPABILITY = {"protocol":1,"formats":{"json":1,"ini":2,"properties":1,"keyvalue":1,"cvars":1,"xml":1,"yaml":1,"armacfg":1,"sii":1,"toml":1,"lua":1,"unturned":1,"miniyaml":1},"readPointers":50,"newFiles":["ini","properties","keyvalue","cvars","yaml","armacfg","toml","unturned","miniyaml"]};',
    );
    expect(typed).toContain("actions: bounds.allowedActions, config: CONFIG_CAPABILITY }");
    const legacy = script(legacyPlan());
    expect(legacy).toBe(renderGameAgentScript());
    expect(legacy).not.toContain("OpsCrewGameConfig");
  });

  it("lists every typed file with its read-write fields in the approval note, the disclosure unchanged", () => {
    const line = gameAgentTypedConfigLine(typedPlan());
    expect(line).toBe(
      "Typed game config grants (ADR 0043, 2026-12-16 and 2026-12-24 amendments): config-edit reads the granted fields of these files and changes only the read-write ones, within their types and limits, and can undo its last change to each: " +
        "serverfiles/armarserver_config.json (json): owners may change /game/name, /game/maxPlayers, /game/visible, /game/gameProperties/disableThirdPerson; 1 field more read-only; " +
        "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini (ini) (changed only while the game is stopped): 1 field, all read-only.",
    );
    // A writable field in a format that starts from nothing can bring its file into being.
    const plan = gamePlan({
      ...TYPED_AGENT,
      writableConfigs: [
        {
          path: "Saved/Game.ini",
          format: "ini",
          fields: [{ pointer: "/Rules/Lives", type: "integer", min: 0, max: 9 }],
        },
      ],
    });
    expect(gameAgentTypedConfigLine(plan)).toContain(
      "owners may change /Rules/Lives. Where one of these files (other than json, xml, lua and sii) isn't there, a change creates it with only the settings it sets; where an ini file has no section for a setting, a change adds it.",
    );
    const openra = gamePlan({
      ...TYPED_AGENT,
      writableConfigs: [
        {
          path: "Support/settings.yaml",
          format: "miniyaml",
          fields: [{ pointer: "/Server/Name", type: "string", maxLength: 64 }],
        },
      ],
    });
    expect(gameAgentTypedConfigLine(openra)).toContain(
      "has no section for a setting, a change adds it; so it does where a miniyaml file has no top-level block for a setting directly in it.",
    );
    expect(gameAgentTypedConfigLine(plan)).not.toContain("miniyaml");
    const note = gameAgentApprovalNote(typedPlan()) ?? "";
    expect(note).toContain(`a new hash-approved host plan). ${line} `);
    expect(note).toContain(gameAgentBoundsHash(typedPlan()));
    // The disclosure, which the manifest carries, is the same with or without typed entries.
    expect(gameServerBoundsDisclosure(typedPlan())).toBe(gameServerBoundsDisclosure(legacyPlan()));
    expect(buildGameAgentBounds(typedPlan())?.disclosure).toBe(
      buildGameAgentBounds(legacyPlan())?.disclosure,
    );
    expect(note.endsWith(gameServerBoundsDisclosure(typedPlan()))).toBe(true);
    // Without a typed entry, or without config-edit to read them, no line.
    expect(gameAgentTypedConfigLine(legacyPlan())).toBeUndefined();
    expect(gameAgentApprovalNote(legacyPlan())).not.toContain("Typed game config grants");
    expect(
      gameAgentTypedConfigLine(gamePlan({ ...TYPED_AGENT, allowedActions: ["status"] })),
    ).toBeUndefined();
  });

  it("shows a file in the game user's home folder with its full path (FR-8965)", () => {
    const plan = DeployPlanSchema.parse({
      ...noWebProcessPlan({ provider: "own" }),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "ets2server" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "config-edit"],
          writableConfigs: [
            {
              root: "home",
              path: ".local/share/Euro Truck Simulator 2/server_config.sii",
              format: "sii",
              fields: [{ pointer: "/server_config/max_players", type: "integer", min: 1, max: 8 }],
            },
          ],
        },
      },
    });
    const full = `/srv/gamesrv/${plan.app.name}/.local/share/Euro Truck Simulator 2/server_config.sii (sii): owners may change /server_config/max_players`;
    expect(gameAgentTypedConfigLine(plan)).toContain(full);
    expect(gameAgentApprovalNote(plan)).toContain(full);
    expect(buildGameAgentBounds(plan)?.writableConfigs[0]).toMatchObject({ root: "home" });
  });

  describe("natively", () => {
    const nativePlan = (writableConfigs: unknown[]) =>
      DeployPlanSchema.parse({
        ...noWebProcessPlan({ provider: "own" }),
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "arkserver" },
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "config-edit"],
            writableConfigs,
          },
        },
      });
    const SECTION = {
      path: "serverfiles/ShooterGame/Saved/Config/LinuxServer/Game.ini",
      format: "ini",
      fields: [
        // Tokens NATIVE_CONFIG_KEY would refuse: sections with slashes and with a space.
        { pointer: "/~1Script~1ShooterGame.ShooterGameMode/bUseCorpseLocator", type: "boolean" },
        { pointer: "/Server Settings/MaxPlayers", type: "integer", min: 1, max: 70 },
      ],
    };

    it("checks typed entries' tokens by the pointer rule, and legacy keys by NATIVE_CONFIG_KEY", () => {
      const plan = nativePlan([SECTION, LEGACY]);
      expect(() => checkGameServerAgent(plan)).not.toThrow();
      expect(buildGameAgentBounds(plan)?.schemaVersion).toBe(2);
      // A legacy key outside NATIVE_CONFIG_KEY is still refused.
      const badKey = nativePlan([{ path: "server.cfg", allowedKeys: ["Max Players"] }]);
      expect(() => checkGameServerAgent(badKey)).toThrow(
        "A native game config key cannot be safely edited.",
      );
      // A typed token the pointer rule refuses (secret-shaped) never reaches the agent.
      const secret = structuredClone(plan);
      const entry = secret.gameServer?.agent?.writableConfigs?.[0];
      if (entry === undefined || !("fields" in entry)) throw new Error("no typed entry");
      entry.fields = [
        { pointer: "/ServerSettings/AdminPassword", type: "boolean", access: "read" },
      ];
      expect(() => checkGameServerAgent(secret)).toThrow(
        "The LinuxGSM agent has incomplete or unsafe action bounds.",
      );
    });
  });
});

describe("controls and RCON protocols (feature 091)", () => {
  const RCON = { port: 25575, passwordVar: "RCON_PASSWORD" };
  const BERCON = {
    port: 19999,
    passwordVar: "RCON_PASSWORD",
    protocol: "bercon",
    dialect: "arma-reforger",
  };
  const STOP = { id: "gamesrv.stop-now", version: 1, handler: "stop" };
  const ROSTER = { id: "players.roster", version: 1, handler: "players.list" };
  const KICK = { id: "players.boot", version: 2, handler: "players.kick" };
  /** Arma Reforger in Docker: console-command and controls over BattlEye's RCON. */
  const CONTROLS_AGENT = {
    enabled: true,
    dataDir: "mc-data",
    appDataPath: "/data",
    console: "rcon",
    rcon: BERCON,
    allowedActions: ["status", "console-command", "stop"],
    controls: [STOP, ROSTER, KICK],
  };
  const { controls: _controls, ...NO_CONTROLS } = CONTROLS_AGENT;
  /** The same agent before feature 091: console-command over Source RCON. */
  const SOURCE_AGENT = { ...NO_CONTROLS, rcon: RCON };
  const native = (agent: Record<string, unknown>) =>
    DeployPlanSchema.parse({
      ...recreateBase(),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"], ...agent },
      },
    });
  const composeOf = (plan: DeployPlan) =>
    parse(renderCompose(plan, { opscrewVersion: VERSION }).content) as Compose;
  const script = (plan: DeployPlan) =>
    renderGameAgentFiles(plan).find((file) => file.path.endsWith("/game-agent.mjs"))?.content ?? "";

  /** The error `run` throws, as `message hint`. */
  const thrown = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(OpsCrewError);
      const { message, hint } = error as OpsCrewError;
      return `${message} ${hint ?? ""}`;
    }
    throw new Error("expected an error");
  };

  it("renders them in Docker, and natively, where RCON needs the helper that writes its settings", () => {
    for (const agent of [
      CONTROLS_AGENT,
      { ...SOURCE_AGENT, rcon: { ...RCON, protocol: "source" } },
      { ...FULL_GAME_AGENT, controls: [STOP] },
    ]) {
      const plan = gamePlan(agent);
      expect(() => checkGameServerAgent(plan)).not.toThrow();
      expect(() => renderCompose(plan)).not.toThrow();
    }
    const backups = {
      allowedActions: ["status", "world-backup"],
      worldDir: "world",
      backupLimits: { dir: "copies", maxCount: 1, minFreeDiskMb: 100 },
    };
    for (const agent of [{ rcon: BERCON, controls: [KICK] }, { rcon: BERCON }]) {
      expect(() => checkGameServerAgent(native({ ...backups, ...agent }))).not.toThrow();
      expect(thrown(() => checkGameServerAgent(native(agent)))).toMatch(
        /gameServer\.agent\.rcon needs world-backup or config-edit in gameServer\.agent\.allowedActions.*Add world-backup .* or remove rcon/,
      );
    }
    const status = { id: "gamesrv.status-now", version: 1, handler: "status" };
    expect(() => checkGameServerAgent(native({ controls: [status] }))).not.toThrow();
    expect(() => checkGameServerAgent(native({}))).not.toThrow();
    expect(() => checkGameServerAgent(gamePlan(SOURCE_AGENT))).not.toThrow();
  });

  it("gives the bounds version 3 on one line with the controls and RCON's protocol and dialect, and keeps version 1 without them", () => {
    const plan = gamePlan(CONTROLS_AGENT);
    const bounds = buildGameAgentBounds(plan);
    expect(gameAgentManifestVersion(plan)).toBe(3);
    expect(bounds).toMatchObject({
      schemaVersion: 3,
      console: "rcon",
      rcon: BERCON,
      controls: [STOP, ROSTER, KICK],
    });
    // In Docker the game's image sets RCON's permission: the bounds name no config file or one.
    expect(bounds?.rcon).toEqual(BERCON);
    const file = renderGameAgentBounds(plan);
    expect(file?.content).toBe(`${JSON.stringify(bounds)}\n`);
    expect(gameAgentBoundsHash(plan)).toBe(sha256Hex(file?.content ?? ""));
    expect(
      composeOf(plan).services[GAME_AGENT_SERVICE]?.environment?.OPSCREW_GAME_BOUNDS_SHA256,
    ).toBe(gameAgentBoundsHash(plan));

    // rcon.protocol alone is the new mode too.
    const protocol = gamePlan({ ...SOURCE_AGENT, rcon: { ...RCON, protocol: "source" } });
    expect(buildGameAgentBounds(protocol)?.schemaVersion).toBe(3);
    expect(buildGameAgentBounds(protocol)?.rcon).toEqual({ ...RCON, protocol: "source" });
    expect(buildGameAgentBounds(protocol)).not.toHaveProperty("controls");

    // Without them, version 1 with its bytes and its hash.
    const legacy = buildGameAgentBounds(gamePlan(SOURCE_AGENT));
    expect(legacy?.schemaVersion).toBe(1);
    expect(legacy).not.toHaveProperty("controls");
    expect(legacy?.rcon).toEqual(RCON);
    expect(renderGameAgentBounds(gamePlan(SOURCE_AGENT))?.content).toBe(
      `${JSON.stringify(legacy, null, 2)}\n`,
    );
  });

  it("names natively the game's config file and the permission the controls need", () => {
    const kick = buildGameAgentBounds(native({ rcon: BERCON, controls: [KICK] }));
    expect(kick?.schemaVersion).toBe(3);
    expect(kick?.rcon).toEqual({
      ...BERCON,
      configFile: "armarserver_config.json",
      permission: "admin",
    });
    const roster = buildGameAgentBounds(native({ rcon: BERCON, controls: [ROSTER] }));
    expect(roster?.rcon).toEqual({
      ...BERCON,
      configFile: "armarserver_config.json",
      permission: "monitor",
    });
  });

  it("keeps typed config grants in version 3, with the recovery folder", () => {
    const typed = {
      enabled: true,
      dataDir: "data",
      allowedActions: ["status", "config-edit"],
      writableConfigs: [
        {
          path: "serverfiles/armarserver_config.json",
          format: "json",
          fields: [{ pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 }],
        },
      ],
    };
    const plan = gamePlan({
      ...typed,
      controls: [{ id: "gamesrv.ping", version: 1, handler: "test.ping" }],
    });
    expect(buildGameAgentBounds(plan)?.schemaVersion).toBe(3);
    expect(buildGameAgentBounds(plan)?.writableConfigs).toEqual(
      buildGameAgentBounds(gamePlan(typed))?.writableConfigs,
    );
    expect(composeOf(plan).services[GAME_AGENT_SERVICE]?.volumes).toContain(
      `./${GAME_AGENT_RECOVERY_PREFIX}/data:${GAME_AGENT_CONTAINER_RECOVERY_DIR}`,
    );
    // Both fragments, which share one require.
    const both = script(plan);
    expect(both).toContain(GAME_CONFIG_SCRIPT.trimEnd());
    expect(both).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
    expect(both.split("const require = createRequire(import.meta.url);")).toHaveLength(2);
  });

  it("renders the agent in controls mode only with version 3, and as before without it", () => {
    const controls = script(gamePlan(CONTROLS_AGENT));
    expect(controls).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
    expect(controls).toContain(GAME_RCON_DIALECT_SCRIPTS["arma-reforger"]?.trimEnd() ?? "");
    expect(controls).not.toContain(GAME_RCON_DIALECT_SCRIPTS["minecraft-java"]?.trimEnd() ?? "");
    expect(controls).toContain("const GAME_CONTROLS = globalThis.OpsCrewGameControls;");
    expect(controls).toContain("...controlsHello(bounds)");
    expect(controls).toContain("parsed.schemaVersion !== 3");
    // Controls without a dialect embed no dialect fragment (T9138).
    const noDialect = script(
      gamePlan({
        enabled: true,
        allowedActions: ["status"],
        controls: [{ id: "gamesrv.ping", version: 1, handler: "test.ping" }],
      }),
    );
    expect(noDialect).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
    for (const [id, fragment] of Object.entries(GAME_RCON_DIALECT_SCRIPTS)) {
      expect(noDialect, id).not.toContain(fragment.trimEnd());
    }
    // Its RCON client is the fragment's: the legacy Source client is gone.
    expect(controls).not.toContain('import net from "node:net";');
    expect(controls).not.toContain("function rconCommand(");
    for (const agent of [SOURCE_AGENT, FULL_GAME_AGENT]) {
      const legacy = script(gamePlan(agent));
      expect(legacy).toBe(renderGameAgentScript());
      expect(legacy).not.toContain("OpsCrewGameControls");
    }
  });

  it("reaches BattlEye's RCON over UDP on the same private network as Source's, publishing nothing", () => {
    const bercon = composeOf(gamePlan(CONTROLS_AGENT));
    const source = composeOf(gamePlan(SOURCE_AGENT));
    expect(bercon.networks).toEqual(source.networks);
    expect(bercon.networks[GAME_RCON_NETWORK]).toEqual({ internal: true });
    expect(bercon.services.app).toEqual(source.services.app);
    expect(bercon.services.app?.networks).toEqual(["internal", GAME_RCON_NETWORK]);
    expect(bercon.services.app?.ports).toBeUndefined();
    /** The agent's service, but for its bounds' hash. */
    const agentOf = (doc: Compose): Service => {
      const { environment, ...agent } = doc.services[GAME_AGENT_SERVICE] as Service;
      const { OPSCREW_GAME_BOUNDS_SHA256: _hash, ...rest } = environment ?? {};
      return { ...agent, environment: rest };
    };
    expect(agentOf(bercon)).toEqual(agentOf(source));
    expect(agentOf(bercon).networks).toEqual([GAME_AGENT_NETWORK, GAME_RCON_NETWORK]);
    expect(agentOf(bercon).ports).toBeUndefined();
  });

  it("sends console-command over RCON beside console: linuxgsm with rcon.commands alone (#666)", () => {
    const agent = {
      enabled: true,
      dataDir: "mc-data",
      appDataPath: "/data",
      console: "linuxgsm",
      allowedActions: ["status", "console-command"],
    };
    const rcon = { ...RCON, commands: true };
    const plan = gamePlan({ ...agent, rcon });
    const plain = gamePlan(agent);
    const doc = composeOf(plan);
    // The private network alone is new: the relay, its volumes and the game's user stay.
    expect(doc.networks[GAME_RCON_NETWORK]).toEqual({ internal: true });
    const { networks, ...app } = doc.services.app ?? {};
    expect(networks).toEqual(["internal", GAME_RCON_NETWORK]);
    const { networks: _networks, ...plainApp } = composeOf(plain).services.app ?? {};
    expect(app).toEqual(plainApp);
    expect(doc.services[GAME_AGENT_SERVICE]?.networks).toEqual([
      GAME_AGENT_NETWORK,
      GAME_RCON_NETWORK,
    ]);
    expect(doc.services[GAME_CONSOLE_RELAY_SERVICE]).toEqual(
      composeOf(plain).services[GAME_CONSOLE_RELAY_SERVICE],
    );

    const bounds = buildGameAgentBounds(plan);
    expect(bounds).toMatchObject({ schemaVersion: 3, console: "linuxgsm" });
    expect(bounds?.rcon).toEqual(rcon);
    expect(script(plan)).toContain("bounds.rcon?.commands === true");
    const files = (from: DeployPlan) =>
      renderGameAgentFiles(from).filter((file) => !file.path.endsWith(".mjs"));
    expect(files(plan)).toEqual(files(plain));

    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain(" With `console: linuxgsm`, OpsCrew's console relay holds");
    expect(disclosure).toContain(
      " With `rcon.commands: true`, the agent and the game share a network that no other container joins",
    );
    const line = gameAgentControlsLine(plan);
    expect(line).toContain("source over TCP on port 25575, reached only on the private game-rcon");
    expect(line).toContain("it is never sent again through the game's console");
    expect(line).toContain("the game's answers to console commands, which can name players");
    expect(gameAgentApprovalNote(plan)).toContain(line);

    // Rust's and 7 Days to Die's protocols take the bare-metal agent's client along.
    expect(script(plan)).not.toContain("OpsCrewGameRcon");
    for (const protocol of ["webrcon", "telnet"]) {
      const own = gamePlan({ ...agent, rcon: { ...rcon, protocol } });
      expect(script(own)).toContain("globalThis.OpsCrewGameRcon");
      expect(composeOf(own).services.app).toEqual(doc.services.app);
      const text = gameAgentControlsLine(own);
      expect(text).toContain(
        `${protocol} over TCP on port 25575, reached only on the private game-rcon`,
      );
      expect(text).toContain("sends the password and the answers readable");
    }
    expect(line).not.toContain("sends the password and the answers readable");
    // FiveM's console is on the players' port, and the approval says who opens it (T9141).
    const fivem = gamePlan({ ...agent, rcon: { ...rcon, port: 30120, protocol: "fivem" } });
    expect(script(fivem)).toContain("globalThis.OpsCrewGameRcon");
    const open = gameAgentControlsLine(fivem);
    expect(open).toContain("fivem over UDP on port 30120");
    expect(open).not.toContain("with no port published");
    expect(open).toContain("anyone on the internet can try passwords there");
    expect(open).toContain("it is this setting that opens it to the internet");
    expect(line).not.toContain("anyone on the internet");

    // Without console-command, RCON is not reached and nothing says it is.
    const off = gamePlan({ ...agent, allowedActions: ["status"], rcon });
    expect(composeOf(off).networks).not.toHaveProperty(GAME_RCON_NETWORK);
    expect(gameServerBoundsDisclosure(off)).not.toContain("rcon.commands");
    expect(gameAgentControlsLine(off)).not.toContain("Console commands go over");

    // A dialect's controls beside the same console keep the script they had.
    const controls = { ...agent, rcon: BERCON, controls: [ROSTER] };
    expect(script(gamePlan(controls))).not.toContain("rcon?.commands");
    const both = gamePlan({ ...controls, rcon: { ...BERCON, commands: true } });
    expect(script(both)).toContain("bounds.rcon?.commands === true");
    expect(gameServerBoundsDisclosure(both)).not.toContain("With RCON for controls");
  });

  it("carries rcon.zeroId to the bounds, the script and the approval, and changes nothing without it (#505)", () => {
    const agent = {
      enabled: true,
      dataDir: "mc-data",
      console: "rcon",
      allowedActions: ["status", "console-command"],
    };
    const plan = gamePlan({ ...agent, rcon: { ...RCON, zeroId: true } });
    expect(buildGameAgentBounds(plan)).toMatchObject({
      schemaVersion: 3,
      rcon: { ...RCON, zeroId: true },
    });
    expect(script(plan)).toContain("zeroId: true,");
    expect(gameAgentControlsLine(plan)).toContain("don't say which command they belong to");
    // The network, the proxy and the services stay as they are for any RCON.
    const named = gamePlan({ ...agent, rcon: { ...RCON, protocol: "source" } });
    expect(composeOf(plan).services.app).toEqual(composeOf(named).services.app);

    // Every other plan, one with a dialect whose game sends unasked packets with id 0 included.
    const ark = gamePlan({
      ...agent,
      console: "linuxgsm",
      appDataPath: "/data",
      rcon: { ...RCON, protocol: "source", dialect: "ark", commands: true },
    });
    for (const other of [gamePlan({ ...agent, rcon: RCON }), named, ark]) {
      expect(buildGameAgentBounds(other)?.rcon).toEqual(other.gameServer?.agent?.rcon);
      expect(script(other)).not.toContain("zeroId");
      expect(gameAgentControlsLine(other) ?? "").not.toContain("don't say which command");
    }
  });

  it("joins game-rcon for a dialect's controls without console-command, and names its reach in the disclosure", () => {
    const rosterOnly = {
      enabled: true,
      dataDir: "mc-data",
      appDataPath: "/data",
      allowedActions: ["status"],
      rcon: BERCON,
      controls: [ROSTER],
    };
    const plan = gamePlan(rosterOnly);
    const doc = composeOf(plan);
    expect(doc.networks[GAME_RCON_NETWORK]).toEqual({ internal: true });
    expect(doc.services.app?.networks).toEqual(["internal", GAME_RCON_NETWORK]);
    expect(doc.services[GAME_AGENT_SERVICE]?.networks).toEqual([
      GAME_AGENT_NETWORK,
      GAME_RCON_NETWORK,
    ]);
    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain(
      " With RCON for controls, the agent and the game share a network that no other container joins: a tampered agent can reach any port of the game's container on it, not only RCON's (Docker can't limit a network to one port), and through the game container's inspect it can read RCON's password and use the game's full RCON console, at the permission the game's image sets, beyond the granted controls.",
    );
    expect(buildGameAgentBounds(plan)?.disclosure).toBe(disclosure);
    // console: rcon keeps its own sentence alone.
    expect(gameServerBoundsDisclosure(gamePlan(CONTROLS_AGENT))).toBe(
      gameServerBoundsDisclosure(gamePlan(SOURCE_AGENT)),
    );
    // Controls of actions alone reach no RCON.
    const { rcon: _rcon, ...noRcon } = rosterOnly;
    const actions = gamePlan({ ...noRcon, allowedActions: ["stop"], controls: [STOP] });
    expect(composeOf(actions).networks).not.toHaveProperty(GAME_RCON_NETWORK);
    expect(composeOf(actions).services[GAME_AGENT_SERVICE]?.networks).toEqual([GAME_AGENT_NETWORK]);
    expect(gameServerBoundsDisclosure(actions)).not.toContain("RCON");
  });

  it("lists each control, RCON's protocol, dialect, port and reach, and what they widen, in the approval note", () => {
    const plan = gamePlan(CONTROLS_AGENT);
    const line = gameAgentControlsLine(plan);
    expect(line).toBe(
      "Game controls (ADR 0043, 2026-12-17 amendment, #391): the agent runs only these controls, each at its version, with its arguments within these limits, one at a time and within its 60-a-minute limit: " +
        "gamesrv.stop-now version 1 (stop); players.roster version 1 (players.list); " +
        "players.boot version 2 (players.kick: playerId from 0 to 2147483647, playerName of at most 64 characters matching ^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$). " +
        `RCON (ADR 0043, 2026-12-17 amendment, #383 and #391): bercon over UDP on port 19999 with the arma-reforger dialect, reached only on the private ${GAME_RCON_NETWORK} network that the game and the agent alone join, with no port published. ` +
        "Each reply that uses it says whether the command reached the game, and the agent never sends a command twice. " +
        "OpsCrew doesn't set the game's RCON permission in Docker: the game's image does. " +
        "What this widens: a leaked agent token can run players.kick within the granted controls and their limits, and read players' names and game ids; " +
        "players' names and game ids leave the server in replies to the dashboard, and the agent keeps none of them; " +
        "UDP adds no reach in Docker: the agent already reaches every port of the game's container on that network.",
    );
    const note = gameAgentApprovalNote(plan) ?? "";
    expect(note).toContain(`a new hash-approved host plan). ${line} `);
    expect(note).toContain(gameAgentBoundsHash(plan));
    expect(note.endsWith(gameServerBoundsDisclosure(plan))).toBe(true);

    // Natively: loopback, the permission OpsCrew sets, and the password on the server.
    const nativeLine = gameAgentControlsLine(native({ rcon: BERCON, controls: [KICK] })) ?? "";
    expect(nativeLine).toContain(
      "reached only on the server's loopback address; the firewall never opens its port.",
    );
    expect(nativeLine).toContain(
      "A password the game refuses isn't sent again until the game has started again or a deploy delivers another, also after the agent itself restarts: for that the agent keeps a salted hash of it on the server, never the password.",
    );
    expect(nativeLine).toContain(
      "OpsCrew sets the game's RCON permission to admin: whoever holds RCON's password can run any RCON command, beyond the granted controls, including any kick, ban, restart or shutdown.",
    );
    expect(nativeLine).toContain("RCON's password is in the game's config");
    expect(nativeLine).toContain(
      "before each login the agent checks that the game's own user holds that port, but a program that takes it between the check and the login gets the password",
    );
    expect(gameAgentControlsLine(native({ rcon: BERCON, controls: [ROSTER] }))).toContain(
      "OpsCrew sets the game's RCON permission to monitor: the game itself refuses RCON commands that change its state.",
    );

    // Without the new fields, no line, and the note as it was.
    expect(gameAgentControlsLine(gamePlan(SOURCE_AGENT))).toBeUndefined();
    expect(gameAgentApprovalNote(gamePlan(SOURCE_AGENT))).not.toContain("Game controls");
    expect(gameAgentApprovalNote(gamePlan(SOURCE_AGENT))).not.toContain("RCON (ADR 0043");
  });
});

describe("console: linuxgsm, the console relay", () => {
  const LINUXGSM_AGENT = {
    enabled: true,
    dataDir: "mc-data",
    appDataPath: "/data",
    console: "linuxgsm",
    allowedActions: ["status", "console-command"],
  };
  // tmux's own folder for the game's user, the deploy user.
  const tmuxFolder = `${GAME_TMUX_VOLUME}:/tmp/tmux-${DEPLOY_UID}`;
  const relayVolumes = [
    "./game-agent/console-relay.sh:/opscrew-console-relay.sh:ro",
    tmuxFolder,
    `${GAME_CONSOLE_VOLUME}:/opscrew-console`,
  ];

  it("runs on the game's image as the game's user, the deploy user, with no network, sharing the tmux folder with app alone and the pipe with the agent alone", () => {
    const base = recreateBase();
    const plan = gamePlan(LINUXGSM_AGENT, base);
    const file = renderCompose(plan, { opscrewVersion: VERSION });
    const doc = parse(file.content) as Compose;
    const before = parse(renderCompose(base, { opscrewVersion: VERSION }).content) as Compose;

    expect(Object.keys(doc.services)).toEqual([
      ...Object.keys(before.services),
      GAME_AGENT_SERVICE,
      GAME_AGENT_PROXY_SERVICE,
      GAME_CONSOLE_RELAY_SERVICE,
    ]);
    const app = doc.services.app as Service;
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    const relay = doc.services[GAME_CONSOLE_RELAY_SERVICE] as Service;

    // The game's own image and digest, so its tmux client matches the game's tmux server.
    expect(relay.image).toBe(app.image);
    expect(relay.entrypoint).toEqual(["/bin/sh", "/opscrew-console-relay.sh"]);
    expect(relay.command).toBeUndefined();
    expect(relay.user).toBe(`${DEPLOY_UID}:${DEPLOY_GID}`);
    expect(relay.network_mode).toBe("none");
    expect(relay.networks).toBeUndefined();
    expect(relay.ports).toBeUndefined();
    expect(relay.read_only).toBe(true);
    expect(relay.cap_drop).toEqual(["ALL"]);
    expect(relay.cap_add).toBeUndefined();
    expect(relay.security_opt).toEqual(["no-new-privileges:true"]);
    expect(relay.healthcheck).toEqual({ disable: true });
    // None of the app's secrets.
    expect(relay.env_file).toBeUndefined();
    expect(relay.environment).toBeUndefined();
    expect(relay.volumes).toEqual(relayVolumes);

    // The game types nothing from stdin and gets its tmux folder on the shared volume. LinuxGSM's
    // entrypoint runs it as UID and GID: the deploy user, so the agent and the relay share its uid.
    expect(app.stdin_open).toBeUndefined();
    expect(app.volumes).toEqual(["./game-data/mc-data:/data", tmuxFolder]);
    expect(app.environment).toEqual({ PORT: "3000", UID: DEPLOY_UID, GID: DEPLOY_GID });
    // The agent keeps its deploy uid and reaches only the relay's pipe and reply.
    expect(agent.user).toBe(`${DEPLOY_UID}:${DEPLOY_GID}`);
    expect(agent.volumes).toContain(`${GAME_CONSOLE_VOLUME}:/game-console`);
    // The agent takes its delivery from the approved bounds, not from Compose.
    expect(agent.environment).not.toHaveProperty("OPSCREW_GAME_CONSOLE");
    expect(buildGameAgentBounds(plan)?.console).toBe("linuxgsm");

    const mounting = (volume: string) =>
      Object.entries(doc.services)
        .filter(([, svc]) =>
          (svc.volumes ?? []).some((v) => typeof v === "string" && v.startsWith(`${volume}:`)),
        )
        .map(([name]) => name);
    expect(mounting(GAME_TMUX_VOLUME)).toEqual(["app", GAME_CONSOLE_RELAY_SERVICE]);
    expect(mounting(GAME_CONSOLE_VOLUME)).toEqual([GAME_AGENT_SERVICE, GAME_CONSOLE_RELAY_SERVICE]);

    // Both in memory and owned by the game's user; tmux wants its folder private.
    const owned = `size=1m,uid=${DEPLOY_UID},gid=${DEPLOY_GID}`;
    expect(doc.volumes).toEqual({
      ...before.volumes,
      [GAME_AGENT_PROXY_VOLUME]: {},
      [GAME_TMUX_VOLUME]: {
        driver_opts: {
          type: "tmpfs",
          device: "tmpfs",
          o: `${owned},mode=0700,noexec,nosuid,nodev`,
        },
      },
      [GAME_CONSOLE_VOLUME]: {
        driver_opts: {
          type: "tmpfs",
          device: "tmpfs",
          o: `${owned},mode=0755,noexec,nosuid,nodev`,
        },
      },
    });

    expect(file.content).toMatchSnapshot();
  });

  it("sends console-command through the relay: no attach in the proxy, the relay's script uploaded, the relay recreated on deploy", () => {
    const plan = gamePlan(LINUXGSM_AGENT);
    const files = renderGameAgentFiles(plan);
    expect(files.map((f) => f.path)).toEqual([
      "opscrew/runtime/game-agent/Caddyfile",
      "opscrew/runtime/game-agent/game-agent.mjs",
      "opscrew/runtime/game-agent/console-relay.sh",
    ]);
    expect(files[0]?.content).not.toContain("attach");
    expect(files[2]?.content).toBe(renderConsoleRelayScript());
    expect(
      gameAgentPostPathPattern({
        project: "shop",
        service: "app",
        allowedActions: ["console-command", "restart"],
        console: "linuxgsm",
      }),
    ).toBe("^(/v1\\.[0-9]+)?/containers/shop-app-1/(restart)$");

    const wf = workflowWithScripts(plan, testContext()).content;
    expect(wf).toContain(
      `docker compose up -d --no-deps --force-recreate ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE} ${GAME_CONSOLE_RELAY_SERVICE}; then`,
    );
  });

  it("names the relay's reach in the approved disclosure, so the bounds hash changes with it", () => {
    const linuxGsm = gamePlan(LINUXGSM_AGENT);
    const attach = gamePlan({ ...LINUXGSM_AGENT, console: "attach" });
    expect(gameServerBoundsDisclosure(linuxGsm)).toContain(
      "a tampered relay (its script `game-agent/console-relay.sh` ships with each deploy) can run commands as the game's own user inside the game's container",
    );
    expect(gameServerBoundsDisclosure(attach)).not.toContain("console relay");
    expect(buildGameAgentBounds(linuxGsm)?.disclosure).toBe(gameServerBoundsDisclosure(linuxGsm));
    expect(gameAgentBoundsHash(linuxGsm)).not.toBe(gameAgentBoundsHash(attach));
  });

  it("adds nothing for attach, explicit or absent, and without console-command only the game's user", () => {
    const { console: _, ...absent } = LINUXGSM_AGENT;
    const attach = gamePlan({ ...LINUXGSM_AGENT, console: "attach" });
    expect(renderCompose(attach).content).toBe(renderCompose(gamePlan(absent)).content);
    expect(renderGameAgentFiles(attach)).toEqual(renderGameAgentFiles(gamePlan(absent)));
    const doc = parse(renderCompose(attach).content) as Compose;
    expect(doc.services[GAME_CONSOLE_RELAY_SERVICE]).toBeUndefined();
    expect(doc.services.app?.stdin_open).toBe(true);
    expect(doc.services.app?.environment).toEqual({ PORT: "3000" });
    expect(renderCompose(attach).content).not.toContain(GAME_TMUX_VOLUME);
    expect(renderCompose(attach).content).not.toContain(GAME_CONSOLE_VOLUME);

    const noCommand = { ...LINUXGSM_AGENT, allowedActions: ["status"] };
    const { console: __, ...noCommandAbsent } = noCommand;
    const withoutRelay = parse(renderCompose(gamePlan(noCommand)).content) as Compose;
    const app = withoutRelay.services.app as Service;
    expect(app.environment).toEqual({ PORT: "3000", UID: DEPLOY_UID, GID: DEPLOY_GID });
    // Nothing else: no relay, no tmux folder, no pipe. The bounds name the console, so their
    // hash differs.
    const withoutConsole = parse(renderCompose(gamePlan(noCommandAbsent)).content) as Compose;
    app.environment = { PORT: "3000" };
    const agentEnvironment = (doc: Compose) => doc.services[GAME_AGENT_SERVICE]?.environment ?? {};
    expect(agentEnvironment(withoutRelay).OPSCREW_GAME_BOUNDS_SHA256).toBe(
      gameAgentBoundsHash(gamePlan(noCommand)),
    );
    agentEnvironment(withoutRelay).OPSCREW_GAME_BOUNDS_SHA256 =
      agentEnvironment(withoutConsole).OPSCREW_GAME_BOUNDS_SHA256 ?? "";
    expect(withoutRelay).toEqual(withoutConsole);
  });

  it("gives the game's files to the deploy user, which config-edit writes as, with or without the relay", () => {
    const configEdit = {
      ...LINUXGSM_AGENT,
      allowedActions: ["status", "config-edit"],
      writableConfigs: [{ path: "serverfiles/server.properties", allowedKeys: ["motd"] }],
    };
    for (const agentSettings of [
      configEdit,
      { ...configEdit, allowedActions: ["status", "console-command", "config-edit"] },
    ]) {
      const doc = parse(renderCompose(gamePlan(agentSettings)).content) as Compose;
      const app = doc.services.app as Service;
      const agent = doc.services[GAME_AGENT_SERVICE] as Service;
      // LinuxGSM's entrypoint hands /data to UID and GID at each start and runs the game as them.
      expect(app.environment?.UID).toBe(DEPLOY_UID);
      expect(app.environment?.GID).toBe(DEPLOY_GID);
      expect(agent.user).toBe(`${DEPLOY_UID}:${DEPLOY_GID}`);
      expect(agent.volumes).toContain("./game-data/mc-data:/game-data");
      expect(agent.cap_drop).toEqual(["ALL"]);
      expect(agent.cap_add).toBeUndefined();
    }
  });

  it("keeps the tmux folder from the workers and the relay's name from the plan's own services", () => {
    const plan = withProcesses(gamePlan(LINUXGSM_AGENT), {
      workers: [{ name: "reader", command: "node reader.js" }],
    });
    const doc = parse(renderCompose(plan).content) as Compose;
    expect(doc.services.reader?.volumes).toEqual(["./game-data/mc-data:/data:ro"]);

    const taken = gamePlan(
      LINUXGSM_AGENT,
      recreateBase(withServices([{ kind: "valkey", name: GAME_CONSOLE_RELAY_SERVICE }])),
    );
    expect(() => renderCompose(taken)).toThrow(OpsCrewError);
  });
});

describe("console: rcon, the game's RCON on a private network", () => {
  const RCON = { port: 25575, passwordVar: "RCON_PASSWORD" };
  const RCON_AGENT = {
    enabled: true,
    dataDir: "mc-data",
    appDataPath: "/data",
    console: "rcon",
    rcon: RCON,
    allowedActions: ["status", "console-command", "restart"],
  };
  const { console: _console, rcon: _rcon, ...ATTACH_AGENT } = RCON_AGENT;

  it("puts the game and the agent alone on an internal network, with no stdin, no published port and no relay", () => {
    const base = recreateBase();
    const plan = gamePlan(RCON_AGENT, base);
    const file = renderCompose(plan, { opscrewVersion: VERSION });
    const doc = parse(file.content) as Compose;
    const attach = parse(renderCompose(gamePlan(ATTACH_AGENT, base)).content) as Compose;

    expect(doc.networks).toEqual({
      ...attach.networks,
      [GAME_RCON_NETWORK]: { internal: true },
    });
    const onRcon = Object.entries(doc.services)
      .filter(([, svc]) => JSON.stringify(svc.networks ?? []).includes(GAME_RCON_NETWORK))
      .map(([name]) => name);
    expect(onRcon).toEqual(["app", GAME_AGENT_SERVICE]);

    const app = doc.services.app as Service;
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(app.networks).toEqual(["internal", GAME_RCON_NETWORK]);
    expect(agent.networks).toEqual([GAME_AGENT_NETWORK, GAME_RCON_NETWORK]);
    // RCON's port is reached on the private network only: nothing is published, and the agent
    // still listens on nothing.
    expect(app.ports).toBeUndefined();
    expect(agent.ports).toBeUndefined();
    expect(agent.expose).toBeUndefined();
    // The game reads no console from stdin, and no relay or LinuxGSM user comes with rcon.
    expect(app.stdin_open).toBeUndefined();
    expect(attach.services.app?.stdin_open).toBe(true);
    expect(app.environment).toEqual({ PORT: "3000" });
    expect(doc.services[GAME_CONSOLE_RELAY_SERVICE]).toBeUndefined();
    expect(agent.environment).not.toHaveProperty("OPSCREW_GAME_CONSOLE");
    // The agent reads the password from the game's inspect: it mounts no env file of the app.
    expect(agent.env_file).toEqual([{ path: GAME_AGENT_ENV_FILE, required: false }]);
    expect(agent.volumes).toEqual(attach.services[GAME_AGENT_SERVICE]?.volumes);

    expect(file.content).toMatchSnapshot();
  });

  it("gives the scoped proxy no attach route, and uploads no relay script", () => {
    const files = renderGameAgentFiles(gamePlan(RCON_AGENT));
    expect(files.map((f) => f.path)).toEqual([
      "opscrew/runtime/game-agent/Caddyfile",
      "opscrew/runtime/game-agent/game-agent.mjs",
    ]);
    expect(files[0]?.content).not.toContain("attach");
    expect(files[0]?.content).toContain("/(restart)$");
    expect(
      gameAgentPostPathPattern({
        project: "shop",
        service: "app",
        allowedActions: ["console-command", "restart"],
        console: "rcon",
      }),
    ).toBe("^(/v1\\.[0-9]+)?/containers/shop-app-1/(restart)$");
  });

  it("carries console and rcon in the bounds only when set, so the bounds of earlier plans keep their hash", () => {
    const rcon = buildGameAgentBounds(gamePlan(RCON_AGENT));
    expect(rcon).toMatchObject({ console: "rcon", rcon: RCON });
    const linuxGsm = buildGameAgentBounds(gamePlan({ ...ATTACH_AGENT, console: "linuxgsm" }));
    expect(linuxGsm?.console).toBe("linuxgsm");
    expect(linuxGsm).not.toHaveProperty("rcon");
    for (const agent of [ATTACH_AGENT, { ...ATTACH_AGENT, console: "attach" }, FULL_GAME_AGENT]) {
      const bounds = buildGameAgentBounds(gamePlan(agent));
      expect(bounds).not.toHaveProperty("console");
      expect(bounds).not.toHaveProperty("rcon");
    }
    expect(gameAgentBoundsHash(gamePlan({ ...ATTACH_AGENT, console: "attach" }))).toBe(
      gameAgentBoundsHash(gamePlan(ATTACH_AGENT)),
    );
    // A change of RCON's port or variable is a change of the bounds.
    const otherPort = gamePlan({ ...RCON_AGENT, rcon: { ...RCON, port: 27015 } });
    expect(gameAgentBoundsHash(otherPort)).not.toBe(gameAgentBoundsHash(gamePlan(RCON_AGENT)));
  });

  it("names what the private network and the game's inspect reach in the approved disclosure", () => {
    const plan = gamePlan(RCON_AGENT);
    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain(
      "a tampered agent can reach any port of the game's container on it, not only RCON's (Docker can't limit a network to one port)",
    );
    expect(disclosure).toContain("the game's full RCON console");
    expect(disclosure).toContain(
      "through the game container's inspect, the agent can read the game's environment, RCON's password included",
    );
    expect(buildGameAgentBounds(plan)?.disclosure).toBe(disclosure);
    expect(gameAgentApprovalNote(plan)).toContain(disclosure);
    expect(gameServerBoundsDisclosure(gamePlan(ATTACH_AGENT))).not.toContain("RCON");
  });

  it("adds no network and no reach without console-command", () => {
    const noCommand = { ...RCON_AGENT, allowedActions: ["status", "restart"] };
    const { console: _, rcon: __, ...noCommandAttach } = noCommand;
    const doc = parse(renderCompose(gamePlan(noCommand)).content) as Compose;
    const without = parse(renderCompose(gamePlan(noCommandAttach)).content) as Compose;
    expect(doc.networks).toEqual(without.networks);
    expect(doc.services.app).toEqual(without.services.app);
    expect(doc.services[GAME_AGENT_SERVICE]?.networks).toEqual([GAME_AGENT_NETWORK]);
    expect(gameServerBoundsDisclosure(gamePlan(noCommand))).not.toContain("RCON");
  });
});

describe("query: player counts from the game's query port (feature 090)", () => {
  const QUERY = { protocol: "a2s", port: 27016 };
  const STATUS_AGENT = {
    enabled: true,
    dataDir: "mc-data",
    appDataPath: "/data",
    allowedActions: ["status", "restart"],
  };
  const QUERY_AGENT = { ...STATUS_AGENT, query: QUERY };
  const RCON_QUERY_AGENT = {
    ...QUERY_AGENT,
    console: "rcon",
    rcon: { port: 25575, passwordVar: "RCON_PASSWORD" },
    allowedActions: ["status", "console-command", "restart"],
  };
  const { query: _query, ...RCON_AGENT } = RCON_QUERY_AGENT;
  const named = (name: string): DeployPlan => {
    const base = recreateBase();
    return { ...base, app: { ...base.app, name } };
  };
  const script = (plan: DeployPlan) =>
    renderGameAgentFiles(plan).find((file) => file.path.endsWith("/game-agent.mjs"))?.content ?? "";

  it("carries query in the bounds only when the plan has it, without a schema version change", () => {
    const bounds = buildGameAgentBounds(gamePlan(QUERY_AGENT));
    expect(bounds?.query).toEqual(QUERY);
    expect(bounds?.schemaVersion).toBe(1);
    for (const agent of [STATUS_AGENT, RCON_AGENT, FULL_GAME_AGENT]) {
      expect(buildGameAgentBounds(gamePlan(agent))).not.toHaveProperty("query");
    }
    // The bounds hash changes with the query, and with its port.
    const hash = gameAgentBoundsHash(gamePlan(QUERY_AGENT));
    expect(hash).not.toBe(gameAgentBoundsHash(gamePlan(STATUS_AGENT)));
    expect(
      gameAgentBoundsHash(gamePlan({ ...QUERY_AGENT, query: { ...QUERY, port: 27015 } })),
    ).not.toBe(hash);
  });

  it("renders the agent in query mode only with a query", () => {
    const query = script(gamePlan(QUERY_AGENT));
    expect(query).toContain(GAME_QUERY_SCRIPT.trimEnd());
    expect(query).toContain('import dgram from "node:dgram";');
    expect(query).toContain("const QUERY_HOST = SERVICE;");
    for (const agent of [STATUS_AGENT, RCON_AGENT, FULL_GAME_AGENT]) {
      const legacy = script(gamePlan(agent));
      expect(legacy).not.toContain("OpsCrewGameQuery");
      expect(legacy).not.toContain("node:dgram");
      expect(legacy).not.toContain("QUERY_HOST");
    }
    expect(script(gamePlan(STATUS_AGENT))).toBe(renderGameAgentScript());
  });

  it("puts the game and the agent alone on an internal game-query network, publishing nothing", () => {
    const plan = gamePlan(QUERY_AGENT);
    const doc = parse(renderCompose(plan, { opscrewVersion: VERSION }).content) as Compose;
    const without = parse(
      renderCompose(gamePlan(STATUS_AGENT), { opscrewVersion: VERSION }).content,
    ) as Compose;

    expect(doc.networks).toEqual({ ...without.networks, [GAME_QUERY_NETWORK]: { internal: true } });
    const onQuery = Object.entries(doc.services)
      .filter(([, svc]) => JSON.stringify(svc.networks ?? []).includes(GAME_QUERY_NETWORK))
      .map(([name]) => name);
    expect(onQuery).toEqual(["app", GAME_AGENT_SERVICE]);
    expect(doc.services.app?.networks).toEqual(["internal", GAME_QUERY_NETWORK]);
    expect(doc.services[GAME_AGENT_SERVICE]?.networks).toEqual([
      GAME_AGENT_NETWORK,
      GAME_QUERY_NETWORK,
    ]);
    // Nothing else of the two services changes: nothing is published, nothing is mounted.
    for (const name of ["app", GAME_AGENT_SERVICE, GAME_AGENT_PROXY_SERVICE]) {
      const { networks: _a, environment: _b, ...rest } = doc.services[name] as Service;
      const { networks: _c, environment: _d, ...before } = without.services[name] as Service;
      expect(rest, name).toEqual(before);
    }
    expect(doc.services.app?.ports).toBeUndefined();
    expect(doc.services[GAME_AGENT_SERVICE]?.ports).toBeUndefined();
    expect(doc.services[GAME_AGENT_SERVICE]?.expose).toBeUndefined();
    // The scoped proxy's Caddyfile gains no route.
    const caddyfile = (agent: Record<string, unknown>) =>
      renderGameAgentFiles(gamePlan(agent)).find((file) => file.path.endsWith("/Caddyfile"))
        ?.content;
    expect(caddyfile(QUERY_AGENT)).toBe(caddyfile(STATUS_AGENT));
    expect(caddyfile(RCON_QUERY_AGENT)).toBe(caddyfile(RCON_AGENT));
  });

  it("keeps RCON's network beside the query's, each with its own reason", () => {
    const doc = parse(renderCompose(gamePlan(RCON_QUERY_AGENT)).content) as Compose;
    expect(doc.services.app?.networks).toEqual(["internal", GAME_RCON_NETWORK, GAME_QUERY_NETWORK]);
    expect(doc.services[GAME_AGENT_SERVICE]?.networks).toEqual([
      GAME_AGENT_NETWORK,
      GAME_RCON_NETWORK,
      GAME_QUERY_NETWORK,
    ]);
    expect(doc.networks[GAME_RCON_NETWORK]).toEqual({ internal: true });
    expect(doc.networks[GAME_QUERY_NETWORK]).toEqual({ internal: true });
  });

  it("gives two apps each their own game-query network, and each bounds its own port", () => {
    const first = gamePlan(QUERY_AGENT, named("arma"));
    const second = gamePlan({ ...QUERY_AGENT, query: { ...QUERY, port: 17777 } }, named("cs"));
    for (const [plan, port] of [
      [first, 27016],
      [second, 17777],
    ] as const) {
      const doc = parse(renderCompose(plan).content) as Compose;
      // Compose scopes a network to its project, the app's name.
      expect(doc.networks[GAME_QUERY_NETWORK]).toEqual({ internal: true });
      expect(doc.networks[GAME_QUERY_NETWORK]).not.toHaveProperty("name");
      expect(doc.networks[GAME_QUERY_NETWORK]).not.toHaveProperty("external");
      expect(buildGameAgentBounds(plan)?.query).toEqual({ protocol: "a2s", port });
    }
  });

  it("names the protocol and the port in the approval note, and the network in the disclosure", () => {
    const plan = gamePlan(QUERY_AGENT);
    const note = gameAgentApprovalNote(plan) ?? "";
    expect(note).toContain("a2s");
    expect(note).toContain("port 27016");
    expect(note).toContain("asks the game itself, on the server");
    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain(
      `With a game query, the agent and the game share a network, \`${GAME_QUERY_NETWORK}\`, that no other container joins: a tampered agent can reach any port of the game's container on it, not only the query port (Docker can't limit a network to one port), as with RCON's network.`,
    );
    expect(buildGameAgentBounds(plan)?.disclosure).toBe(disclosure);
    expect(note).toContain(disclosure);
    // Without a query, both texts are as they were.
    const without = gamePlan(STATUS_AGENT);
    expect(gameServerBoundsDisclosure(without)).toBe(
      disclosure.replace(/ With a game query, .*$/, ""),
    );
    expect(gameAgentApprovalNote(without)).not.toContain("a2s");
    expect(gameAgentApprovalNote(without)).not.toContain("query");
  });

  it("adds no Docker sentence to a native plan's disclosure, but names the query in its note", () => {
    const native = (query?: object) =>
      DeployPlanSchema.parse({
        ...noWebProcessPlan({ provider: "own" }),
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "restart"],
            ...(query === undefined ? {} : { query }),
          },
        },
      });
    const plan = native({ protocol: "a2s", port: 17777 });
    expect(gameServerBoundsDisclosure(plan)).toBe(gameServerBoundsDisclosure(native()));
    expect(gameAgentApprovalNote(plan)).toContain("a2s on port 17777");
    expect(buildGameAgentBounds(plan)?.query).toEqual({ protocol: "a2s", port: 17777 });
    expect(buildGameAgentBounds(native())).not.toHaveProperty("query");
  });
});

describe("the workers beside a game server", () => {
  const reader = { workers: [{ name: "reader", command: "node reader.js" }] };

  it("read the game's data folder and the agent's control folder read-only on the app's server", () => {
    const plan = withProcesses(
      gamePlan({
        enabled: true,
        dataDir: "mc-data",
        appDataPath: "/data",
        worldDir: "world",
        allowedActions: ["status", "game-update"],
        updateLimits: { requireBackupFirst: true },
        backupLimits: { dir: "worlds" },
      }),
      reader,
    );
    const doc = parse(renderCompose(plan).content) as Compose;
    expect(doc.services.reader?.volumes).toEqual([
      "./game-data/mc-data:/data:ro",
      "./game-control/mc-data:/opscrew-control:ro",
    ]);
    // The game itself keeps its read-write data folder.
    expect(doc.services.app?.volumes?.[0]).toBe("./game-data/mc-data:/data");
  });

  it("get no control folder without game-update, and nothing without the agent", () => {
    const status = withProcesses(
      gamePlan({ enabled: true, dataDir: "mc-data", allowedActions: ["status"] }),
      reader,
    );
    const doc = parse(renderCompose(status).content) as Compose;
    expect(doc.services.reader?.volumes).toEqual(["./game-data/mc-data:/game-data:ro"]);

    const off = withProcesses(gamePlan({ enabled: false, allowedActions: ["status"] }), reader);
    expect((parse(renderCompose(off).content) as Compose).services.reader?.volumes).toBeUndefined();
  });

  it("give a worker placed on another server neither mount, since only the app's server has them", () => {
    const split = gamePlan(
      { enabled: true, dataDir: "mc-data", allowedActions: ["status"] },
      recreateBase(splitPlan()),
    );
    const plan = DeployPlanSchema.parse({
      ...split,
      processes: {
        workers: [{ source: "user", name: "reader", command: "node reader.js", servers: ["data"] }],
        cron: [],
      },
    });
    const onApp = parse(renderCompose(plan).content) as Compose;
    expect(onApp.services.reader?.volumes).toEqual(["./game-data/mc-data:/game-data:ro"]);
    const onData = parse(renderServerCompose(plan, "data").content) as Compose;
    expect(onData.services.reader).toBeDefined();
    expect(onData.services.reader?.volumes).toBeUndefined();
  });

  it("mounts /game-data read-only for Docker minecraft-java when bans.list is granted, and renders native dialect bounds cleanly (T9119-T9121)", () => {
    const mcDocker = gamePlan({
      enabled: true,
      dataDir: "mc-data",
      appDataPath: "/data",
      console: "rcon",
      rcon: {
        port: 25575,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "minecraft-java",
      },
      allowedActions: ["status", "console-command"],
      controls: [
        { id: "players.list", version: 1, handler: "players.list" },
        { id: "bans.list", version: 1, handler: "bans.list" },
      ],
    });
    const doc = parse(renderCompose(mcDocker).content) as Compose;
    expect(doc.services["opscrew-game-agent"]?.volumes).toContain(
      "./game-data/mc-data:/game-data:ro",
    );

    const q3Native = DeployPlanSchema.parse({
      ...noWebProcessPlan({ provider: "own" }),
      app: {
        ...noWebProcessPlan({ provider: "own" }).app,
        publicPorts: [{ port: 27960, protocol: "udp" }],
        env: [{ name: "RCON_PASSWORD", secret: true, source: "generated" }],
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "q3server" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          rcon: {
            port: 27960,
            passwordVar: "RCON_PASSWORD",
            protocol: "quake",
            dialect: "quake3",
          },
          allowedActions: ["status", "world-backup"],
          worldDir: "baseq3",
          backupLimits: { dir: "backups", maxCount: 3, minFreeDiskMb: 512 },
          controls: [
            { id: "players.list", version: 1, handler: "players.list" },
            { id: "players.kick", version: 1, handler: "players.kick" },
          ],
        },
      },
    });
    const bounds = buildGameAgentBounds(q3Native);
    expect(bounds?.rcon).toMatchObject({
      port: 27960,
      protocol: "quake",
      dialect: "quake3",
    });
    expect(bounds?.rcon).toHaveProperty("game");
    const note = gameAgentApprovalNote(q3Native) ?? "";
    expect(note).toContain("quake3");
    expect(note).toContain("None of the dialects has been tried on a live server");
  });
});
