// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected contents, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, GAME_SERVER_ACTIONS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import {
  GAME_AGENT_PROXY_SOCKET,
  GAME_AGENT_PROXY_SOCKET_DIR,
  GAME_AGENT_PROXY_VOLUME,
  gameAgentPostPathPattern,
  gameAgentReadPathPattern,
} from "../addons/proxy";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import { inEnvironment, withProcesses } from "../workflow/__fixtures__/plans";
import {
  buildGameAgentBounds,
  GAME_AGENT_AUDIT_LOG_FILE,
  GAME_AGENT_BOUNDS_FILE,
  GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
  GAME_AGENT_CONTAINER_BOUNDS_PATH,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_NETWORK,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  type GameAgentBoundsManifest,
  gameAgentAuditLogPath,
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
  env_file?: string[];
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
    expect(renderGameAgentFiles(base)).toEqual([]);
    expect(renderGameAgentFiles(disabled)).toEqual([]);

    expect(renderCompose(disabled)).toEqual(renderCompose(base));
    expect(renderRuntimeFiles(disabled)).toEqual(renderRuntimeFiles(base));
  });
});

describe("when gameServer.agent is enabled", () => {
  it("adds outbound-only game-agent service + scoped proxy with :ro bounds mount and zero published ports", () => {
    const plan = gamePlan();
    const file = renderCompose(plan, { opscrewVersion: VERSION });
    const doc = parse(file.content) as Compose;
    const before = parse(renderCompose(testPlan(), { opscrewVersion: VERSION }).content) as Compose;

    expect(Object.keys(doc.services)).toEqual([
      ...Object.keys(before.services),
      GAME_AGENT_SERVICE,
      GAME_AGENT_PROXY_SERVICE,
    ]);
    for (const name of Object.keys(before.services)) {
      expect(doc.services[name]).toEqual(before.services[name]);
    }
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

    // Never mounts .env, app.env, agent.env, or SSH keys
    expect(agent.env_file).toEqual([GAME_AGENT_ENV_FILE]);
    for (const volume of agent.volumes ?? []) {
      expect(volume).not.toMatch(/(?:^|\/)\.env(?::|$)/);
      expect(volume).not.toContain("app.env");
      expect(volume).not.toContain("agent.env");
      expect(volume).not.toContain(".ssh");
    }

    // Read-only bounds manifest mount, audit log mount, and approved config/backup mounts
    expect(agent.volumes).toContain(
      `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
    );
    expect(agent.volumes).toContain(
      `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
    );
    expect(agent.volumes).toContain("./game-data/server.properties:/game-data/server.properties");
    expect(agent.volumes).toContain("./game-data/config/world.toml:/game-data/config/world.toml");
    expect(agent.volumes).toContain("./game-data/backups/worlds:/game-backups/backups/worlds");

    expect(agent.environment).toEqual({
      OPSCREW_APP: "shop",
      OPSCREW_ENVIRONMENT: "prod",
      OPSCREW_PROJECT: "shop",
      OPSCREW_GAME_SERVICE: "app",
      OPSCREW_GAME_BOUNDS_FILE: GAME_AGENT_CONTAINER_BOUNDS_PATH,
      OPSCREW_GAME_AUDIT_LOG: GAME_AGENT_CONTAINER_AUDIT_LOG_PATH,
      OPSCREW_GAME_HOST_AUDIT_LOG: "/srv/apps/shop/game-agent.audit.jsonl",
      DOCKER_HOST: GAME_AGENT_PROXY_SOCKET,
      OPSCREW_VERSION: VERSION,
    });

    expect(file.content).toMatchSnapshot();
  });

  it("renders game-agent.bounds.json whose target-enforced bounds payload matches plan.yaml exactly", () => {
    const plan = gamePlan();
    const files = renderRuntimeFiles(plan);
    const before = renderRuntimeFiles(testPlan());
    expect(files.slice(0, before.length)).toEqual(before);

    const added = files.slice(before.length);
    expect(added.map((f) => [f.path, f.kind])).toEqual([
      ["opscrew/runtime/game-agent.bounds.json", "runtime"],
      ["opscrew/runtime/game-agent/Caddyfile", "runtime"],
    ]);

    const boundsFile = added[0];
    expect(boundsFile?.content.endsWith("}\n")).toBe(true);
    const parsed = JSON.parse(boundsFile?.content ?? "{}") as GameAgentBoundsManifest;
    expect(parsed).toEqual({
      schemaVersion: 1,
      app: plan.app.name,
      environment: "prod",
      service: "app",
      auditLogPath: gameAgentAuditLogPath(plan),
      allowedActions: plan.gameServer?.agent?.allowedActions,
      writableConfigs: plan.gameServer?.agent?.writableConfigs,
      updateLimits: plan.gameServer?.agent?.updateLimits,
      backupLimits: plan.gameServer?.agent?.backupLimits,
      disclosure: gameServerBoundsDisclosure(plan),
    });
    expect(boundsFile?.content).toMatchSnapshot();
  });

  it("reflects staging environment and minimal read-only bounds without extra mounts or POST routes", () => {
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
    expect(bounds?.updateLimits).toBeUndefined();
    expect(bounds?.backupLimits).toBeUndefined();

    const doc = parse(renderCompose(plan).content) as Compose;
    const agent = doc.services[GAME_AGENT_SERVICE] as Service;
    expect(agent.volumes).toEqual([
      `./${GAME_AGENT_BOUNDS_FILE}:${GAME_AGENT_CONTAINER_BOUNDS_PATH}:ro`,
      `./${GAME_AGENT_AUDIT_LOG_FILE}:${GAME_AGENT_CONTAINER_AUDIT_LOG_PATH}`,
      `${GAME_AGENT_PROXY_VOLUME}:${GAME_AGENT_PROXY_SOCKET_DIR}`,
    ]);
    expect(agent.environment?.OPSCREW_VERSION).toBeUndefined();

    const files = renderGameAgentFiles(plan);
    const caddyfile = files.find((f) => f.path.endsWith("/game-agent/Caddyfile"))?.content ?? "";
    expect(caddyfile).toContain("method GET HEAD");
    expect(caddyfile).not.toContain("method POST");
    expect(caddyfile).toContain("respond 403");
  });

  it("scopes the game-agent Docker proxy strictly to the single game service and declared actions", () => {
    const readRe = new RegExp(
      gameAgentReadPathPattern({
        project: "mc",
        service: "app",
        allowedActions: ["status", "console-stream"],
      }),
    );
    expect(readRe.test("/_ping")).toBe(true);
    expect(readRe.test("/v1.47/containers/json")).toBe(true);
    expect(readRe.test("/v1.47/containers/mc-app-1/json")).toBe(true);
    expect(readRe.test("/v1.47/containers/mc-app-1/logs")).toBe(true);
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
    // stop was not allowed, exec/kill/create/other containers are never allowed
    expect(postRe.test("/v1.47/containers/mc-app-1/stop")).toBe(false);
    expect(postRe.test("/v1.47/containers/mc-app-1/exec")).toBe(false);
    expect(postRe.test("/v1.47/containers/mc-app-1/kill")).toBe(false);
    expect(postRe.test("/v1.47/containers/other-app-1/start")).toBe(false);
    expect(postRe.test("/v1.47/containers/create")).toBe(false);

    expect(
      gameAgentPostPathPattern({
        project: "mc",
        service: "app",
        allowedActions: ["status", "console-stream"],
      }),
    ).toBeUndefined();
  });

  it("includes plain-English ADR 0043 D7 disclosure naming root, deploy user, and docker-group deploy runner", () => {
    const disclosure = gameServerBoundsDisclosure(gamePlan());
    expect(disclosure).toContain("shop (prod)");
    expect(disclosure).toMatch(/\broot\b/i);
    expect(disclosure).toMatch(/deploy user/i);
    expect(disclosure).toMatch(/deploy runner/i);
    expect(disclosure).toMatch(/`docker` group/i);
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
