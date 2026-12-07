// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose/Swarm interpolation in expected YAML, not JavaScript templates.
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { portainerTestPlan, TEST_ENV } from "../portainer-target/__fixtures__/plans";
import { withBuild, withSqlite } from "../workflow/__fixtures__/plans";
import {
  DEFAULT_STATEFUL_CONSTRAINT,
  renderSwarmDeployCommand,
  renderSwarmStack,
  swarmStackEnvKeys,
  validateSwarmStack,
} from "./index";

type SwarmDoc = {
  version: string;
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, unknown>;
  configs?: Record<string, { content: string }>;
};

describe("renderSwarmStack", () => {
  it("renders a valid v3.8 Swarm stack with start-first rolling updates, deploy.resources, overlay networks, and no unsupported Compose keys", () => {
    const plan = portainerTestPlan({ web: { mode: "caddy" }, postgres: true });
    const file = renderSwarmStack(plan, testContext(), { replicas: 2 });

    expect(file.path).toBe("opscrew/runtime/swarm-stack.yaml");
    expect(validateSwarmStack(file.content)).toEqual([]);

    const doc = parse(file.content) as SwarmDoc;
    expect(doc.version).toBe("3.8");
    expect(doc.networks.edge).toEqual({ driver: "overlay", attachable: true });
    expect(doc.networks.internal).toEqual({
      driver: "overlay",
      internal: true,
      attachable: true,
    });

    const app = doc.services.app;
    expect(app).toBeDefined();
    expect(app?.mem_limit).toBeUndefined();
    expect(app?.restart).toBeUndefined();
    expect(app?.depends_on).toBeUndefined();
    expect(app?.env_file).toBeUndefined();
    expect(app?.security_opt).toBeUndefined();
    expect(app?.cap_drop).toEqual(["ALL"]);
    expect(app?.healthcheck).toBeDefined();
    expect(app?.deploy).toEqual({
      mode: "replicated",
      replicas: 2,
      update_config: {
        parallelism: 1,
        delay: "10s",
        failure_action: "rollback",
        monitor: "30s",
        order: "start-first",
      },
      rollback_config: {
        parallelism: 1,
        order: "start-first",
      },
      restart_policy: {
        condition: "any",
        delay: "5s",
      },
      resources: {
        limits: {
          memory: `${plan.app.memoryMb}M`,
        },
      },
    });

    // Backing database is pinned to manager with replicas: 1 and stop-first so local named volumes never drift nodes.
    const db = doc.services.db;
    expect(db).toBeDefined();
    expect(db?.depends_on).toBeUndefined();
    expect(db?.env_file).toBeUndefined();
    expect(db?.networks).toEqual(["internal"]);
    expect(db?.deploy).toMatchObject({
      mode: "replicated",
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: { constraints: [DEFAULT_STATEFUL_CONSTRAINT] },
    });

    // Caddy publishes 80/443 on edge overlay network and uses inline configs.
    expect(doc.services.caddy?.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
    expect(doc.services.caddy?.networks).toEqual(["edge"]);
    expect(doc.configs?.caddyfile?.content).toContain("reverse_proxy app:");
  });

  it("supports tunnel mode with cloudflared on edge overlay network and no published host ports", () => {
    const plan = portainerTestPlan({ web: { mode: "tunnel" } });
    const file = renderSwarmStack(plan, testContext());

    expect(validateSwarmStack(file.content)).toEqual([]);
    const doc = parse(file.content) as SwarmDoc;
    expect(doc.services.caddy?.ports).toBeUndefined();
    expect(doc.services.caddy?.read_only).toBe(true);
    expect(doc.services.cloudflared).toBeDefined();
    expect(doc.services.cloudflared?.networks).toEqual(["edge"]);
    expect(doc.services.cloudflared?.environment).toEqual({
      TUNNEL_TOKEN: "${OPSCREW_TUNNEL_TOKEN}",
    });
    expect(doc.services.cloudflared?.deploy).toMatchObject({
      update_config: { order: "start-first" },
    });
  });

  it("supports proxy mode publishing only the chosen port", () => {
    const plan = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
    const file = renderSwarmStack(plan, testContext());

    expect(validateSwarmStack(file.content)).toEqual([]);
    const doc = parse(file.content) as SwarmDoc;
    expect(doc.services.caddy?.ports).toEqual(["8080:80"]);
    expect(doc.services.cloudflared).toBeUndefined();
  });

  it("switches app to stop-first, replicas: 1, and placement constraint for SQLite/recreate apps", () => {
    const base = portainerTestPlan({ web: { mode: "caddy" } });
    const plan = withSqlite(withBuild(base, "railpack"), { dir: "data" });
    const file = renderSwarmStack(plan, testContext(), {
      replicas: 3,
      statefulConstraint: "node.hostname == swarm-node-1",
    });

    expect(validateSwarmStack(file.content)).toEqual([]);
    const doc = parse(file.content) as SwarmDoc;
    expect(doc.services.app?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: { constraints: ["node.hostname == swarm-node-1"] },
    });
    expect(doc.volumes).toHaveProperty("sqlite");
  });

  it("renders non-web apps without edge network or caddy ingress", () => {
    const base = testPlan();
    const { port: _port, healthPath: _hp, ...restApp } = base.app;
    const nonWeb = DeployPlanSchema.parse({
      ...base,
      app: { ...restApp, healthCheck: { kind: "process" } },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    });
    const file = renderSwarmStack(nonWeb, testContext());

    expect(validateSwarmStack(file.content)).toEqual([]);
    const doc = parse(file.content) as SwarmDoc;
    expect(doc.services.caddy).toBeUndefined();
    expect(doc.networks.edge).toBeUndefined();
    expect(doc.networks.internal).toEqual({
      driver: "overlay",
      internal: true,
      attachable: true,
    });
    expect(doc.services.app?.networks).toEqual(["internal"]);
  });

  it("keeps secret values out of YAML and lists expected env keys", () => {
    const base = portainerTestPlan({ web: { mode: "caddy" }, postgres: true });
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, env: TEST_ENV } });
    const file = renderSwarmStack(plan, testContext());
    const keys = swarmStackEnvKeys(plan);

    expect(keys).toContain("DATABASE_URL");
    expect(keys.length).toBeGreaterThan(1);
    for (const key of keys) {
      expect(file.content).toContain(key);
    }
    expect(file.content).not.toContain("env_file");
  });
});

describe("validateSwarmStack", () => {
  it("flags unsupported Swarm keys, missing deploy limits, and non-overlay networks", () => {
    const badYaml = [
      'version: "3.9"',
      "services:",
      "  app:",
      `    image: ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
      "    mem_limit: 512m",
      "    restart: unless-stopped",
      "    depends_on:",
      "      db:",
      "        condition: service_healthy",
      "    env_file: stack.env",
      "    security_opt:",
      "      - no-new-privileges:true",
      "networks:",
      "  internal:",
      "    driver: bridge",
    ].join("\n");

    const problems = validateSwarmStack(badYaml);
    expect(problems.some((p) => p.includes('version "3.8"'))).toBe(true);
    expect(problems.some((p) => p.includes('"mem_limit"'))).toBe(true);
    expect(problems.some((p) => p.includes('"restart"'))).toBe(true);
    expect(problems.some((p) => p.includes('"depends_on"'))).toBe(true);
    expect(problems.some((p) => p.includes('"env_file"'))).toBe(true);
    expect(problems.some((p) => p.includes('"security_opt"'))).toBe(true);
    expect(problems.some((p) => p.includes("missing a deploy block"))).toBe(true);
    expect(problems.some((p) => p.includes("driver: overlay"))).toBe(true);
  });
});

describe("renderSwarmDeployCommand", () => {
  it("renders a quoted docker stack deploy command with --with-registry-auth and --prune", () => {
    expect(renderSwarmDeployCommand("opscrew-shop", "/srv/opscrew/shop/swarm-stack.yaml")).toBe(
      "docker stack deploy -c '/srv/opscrew/shop/swarm-stack.yaml' --with-registry-auth --prune --resolve-image always 'opscrew-shop'",
    );
  });

  it("refuses invalid stack names", () => {
    expect(() => renderSwarmDeployCommand("Bad Name!", "stack.yaml")).toThrow(
      /Invalid Docker Swarm stack name/,
    );
  });
});
