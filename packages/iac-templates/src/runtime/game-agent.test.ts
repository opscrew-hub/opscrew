// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected contents, not JavaScript templates.
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  DEFAULT_GAME_DATA_DIR,
  type DeployPlan,
  DeployPlanSchema,
  GAME_SERVER_ACTIONS,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import {
  GAME_AGENT_PROXY_SOCKET,
  GAME_AGENT_PROXY_SOCKET_DIR,
  GAME_AGENT_PROXY_VOLUME,
  gameAgentPostPathPattern,
  gameAgentReadPathPattern,
} from "../addons/proxy";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { inEnvironment, withProcesses } from "../workflow/__fixtures__/plans";
import {
  GAME_AGENT_TOKEN_SECRET,
  GAME_AGENT_URL_VARIABLE,
  gameAgentRemoval,
} from "../workflow/game-agent";
import {
  buildGameAgentBounds,
  GAME_AGENT_AUDIT_LOG_FILE,
  GAME_AGENT_BOUNDS_FILE,
  GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
  GAME_AGENT_CONTAINER_BOUNDS_PATH,
  GAME_AGENT_CONTAINER_DATA_DIR,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_NETWORK,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  type GameAgentBoundsManifest,
  gameAgentApprovalNote,
  gameAgentAppVolumes,
  gameAgentAuditLogPath,
  gameAgentBoundsHash,
  gameServerBoundsDisclosure,
  renderGameAgentBounds,
  renderGameAgentFiles,
} from "./game-agent";
import { renderCompose, renderRuntimeFiles } from "./index";

const VERSION = "0.2.14";

interface Service {
  image?: string;
  command?: string[];
  user?: string;
  env_file?: Array<string | { path: string; required?: boolean }>;
  environment?: Record<string, string>;
  volumes?: string[];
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
      path: "config/world.toml",
      allowedKeys: ["view-distance", "gamemode"],
    },
  ],
  updateLimits: {
    requireBackupFirst: true as const,
    minIntervalSeconds: 600,
    minFreeDiskMb: 2048,
  },
  backupLimits: {
    dir: "backups/worlds",
    maxCount: 14,
    minFreeDiskMb: 2048,
  },
};

function gamePlan(
  agent: Record<string, unknown> | undefined = FULL_GAME_AGENT,
  base: DeployPlan = testPlan(),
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
  it("adds outbound-only game-agent service + scoped proxy, shared data folder mount on app, :ro bounds/script mounts, and zero published ports", () => {
    const plan = gamePlan();
    const file = renderCompose(plan, { opscrewVersion: VERSION });
    const doc = parse(file.content) as Compose;
    const before = parse(renderCompose(testPlan(), { opscrewVersion: VERSION }).content) as Compose;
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
    // Both `app` and `opscrew-game-agent` share the exact same game data folder mount.
    expect(doc.services.app?.volumes).toContain(
      `./${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_CONTAINER_DATA_DIR}`,
    );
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
    expect([agent.mem_limit, agent.memswap_limit]).toEqual(["64m", "64m"]);

    // Never raw Docker socket on agent; proxy has network_mode: none
    expect(agent.volumes?.some((v) => v.includes("docker.sock"))).toBe(false);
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
      expect(volume).not.toMatch(/(?:^|\/)\.env(?::|$)/);
      expect(volume).not.toContain("app.env");
      expect(volume).not.toContain("agent.env");
      expect(volume).not.toContain(".ssh");
    }

    // Read-only script + bounds manifest mounts, audit log mount, and shared data folder mount (no fragile single-file config mounts!)
    expect(agent.volumes).toEqual([
      "./game-agent/game-agent.mjs:/game-agent/game-agent.mjs:ro",
      `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
      `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
      `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
      `./${DEFAULT_GAME_DATA_DIR}:${GAME_AGENT_CONTAINER_DATA_DIR}`,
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

  it("renders game-agent.bounds.json, Caddyfile, and bounded game-agent.mjs whose payload matches plan.yaml and hash", () => {
    const plan = gamePlan();
    const files = renderRuntimeFiles(plan);
    const before = renderRuntimeFiles(testPlan());
    expect(files.slice(0, before.length)).toEqual(before);

    const added = files.slice(before.length);
    expect(added.map((f) => [f.path, f.kind])).toEqual([
      ["opscrew/runtime/game-agent.bounds.json", "runtime"],
      ["opscrew/runtime/game-agent/Caddyfile", "runtime"],
      ["opscrew/runtime/game-agent/game-agent.mjs", "runtime"],
    ]);

    const boundsFile = added[0];
    expect(boundsFile?.content.endsWith("}\n")).toBe(true);
    expect(gameAgentBoundsHash(plan)).toBe(sha256Hex(boundsFile?.content ?? ""));

    const parsed = JSON.parse(boundsFile?.content ?? "{}") as GameAgentBoundsManifest;
    expect(parsed).toEqual({
      schemaVersion: 1,
      app: plan.app.name,
      environment: "prod",
      service: "app",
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
    const changedPlan = gamePlan({ ...FULL_GAME_AGENT, allowedActions: ["status"] });
    expect(gameAgentBoundsHash(changedPlan)).not.toBe(gameAgentBoundsHash(plan));

    // Bounded script enforces hash verification, O_NOFOLLOW, realpath, O_APPEND, and pre-update backup.
    const script = added[2]?.content ?? "";
    expect(script).toContain("OPSCREW_GAME_BOUNDS_SHA256");
    expect(script).toContain("O_NOFOLLOW");
    expect(script).toContain("realpathSync");
    expect(script).toContain("O_APPEND");
    expect(script).toContain("requireBackupFirst !== true");
    expect(script).toContain("Config?.Env");

    expect(boundsFile?.content).toMatchSnapshot();
  });

  it("mounts /game-data read-only when config-edit is absent and world-backup is enabled", () => {
    const backupOnly = gamePlan({
      enabled: true,
      dataDir: "mc-data",
      worldDir: "world",
      allowedActions: ["status", "world-backup"],
      backupLimits: { dir: "backups", maxCount: 7, minFreeDiskMb: 512 },
    });
    const doc = parse(renderCompose(backupOnly).content) as Compose;
    expect(doc.services.app?.volumes).toContain("./mc-data:/game-data");
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(agent.volumes).toContain("./mc-data:/game-data:ro");
    expect(agent.volumes).toContain("./mc-data/backups:/game-data/backups");
  });

  it("reflects staging environment and minimal read-only bounds without data mounts or POST routes", () => {
    const staging = inEnvironment(testPlan(), { name: "staging" });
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
    expect(bounds?.auditLogPath).toBe("/srv/apps/shop-staging/game-agent.audit.jsonl");
    expect(bounds?.allowedActions).toEqual(["status"]);
    expect(bounds?.writableConfigs).toEqual([]);
    expect(bounds?.worldDir).toBeUndefined();
    expect(bounds?.updateLimits).toBeUndefined();
    expect(bounds?.backupLimits).toBeUndefined();

    const doc = parse(renderCompose(plan).content) as Compose;
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(agent.volumes).toEqual([
      "./game-agent/game-agent.mjs:/game-agent/game-agent.mjs:ro",
      `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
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

    // game-update allows restart/start/stop on <project>-app-1 (still never exec/create/images)
    const updatePost = gameAgentPostPathPattern({
      project: "mc",
      service: "app",
      allowedActions: ["game-update", "world-backup"],
    });
    const updateRe = new RegExp(updatePost ?? "");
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

  it("wires deploy workflow preparation, env delivery, recreate, and clean removal when disabled", () => {
    const plan = gamePlan();
    const wf = workflowWithScripts(plan, testContext()).content;
    expect(wf).toContain(GAME_AGENT_URL_VARIABLE);
    expect(wf).toContain(GAME_AGENT_TOKEN_SECRET);
    expect(wf).toContain(`umask 077 && cat > /srv/apps/shop/${GAME_AGENT_ENV_FILE}`);
    expect(wf).toContain("mkdir -p game-data game-data/world game-data/backups/worlds");
    expect(wf).toContain(`touch ${GAME_AGENT_AUDIT_LOG_FILE}`);
    expect(wf).toContain(`--force-recreate ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE}`);

    const disabled = gamePlan({ enabled: false, allowedActions: ["status"] });
    const disabledWf = workflowWithScripts(disabled, testContext()).content;
    for (const line of gameAgentRemoval("shop")) {
      expect(disabledWf).toContain(line);
    }

    // Non-game plans stay 100% free of game-agent workflow lines.
    const plainWf = workflowWithScripts(testPlan(), testContext()).content;
    expect(plainWf).not.toContain(GAME_AGENT_SERVICE);
    expect(plainWf).not.toContain(GAME_AGENT_ENV_FILE);
  });

  it("includes plain-English ADR 0043 D7 disclosure and bounds SHA-256 in approval note", () => {
    const plan = gamePlan();
    const disclosure = gameServerBoundsDisclosure(plan);
    expect(disclosure).toContain("shop (prod)");
    expect(disclosure).toMatch(/\broot\b/i);
    expect(disclosure).toMatch(/deploy user/i);
    expect(disclosure).toMatch(/deploy runner/i);
    expect(disclosure).toMatch(/`docker` group/i);

    const note = gameAgentApprovalNote(plan);
    expect(note).toContain(gameAgentBoundsHash(plan));
    expect(note).toContain(disclosure);
  });

  it("refuses plans whose service, worker, or cron job collides with game-agent service names", () => {
    const badService = gamePlan(
      FULL_GAME_AGENT,
      withServices([{ kind: "valkey", name: GAME_AGENT_SERVICE }]),
    );
    expect(() => renderCompose(badService)).toThrow(OpsCrewError);
    expect(() => renderRuntimeFiles(badService)).toThrow(OpsCrewError);

    const badWorker = gamePlan(
      FULL_GAME_AGENT,
      withProcesses(testPlan(), {
        workers: [{ name: GAME_AGENT_PROXY_SERVICE, command: "node worker.js" }],
      }),
    );
    expect(() => renderCompose(badWorker)).toThrow(OpsCrewError);
  });
});
