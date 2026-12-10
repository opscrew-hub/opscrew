// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose/Swarm interpolation in expected YAML, not JavaScript templates.
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { portainerTestPlan, TEST_ENV } from "../portainer-target/__fixtures__/plans";
import { withBuild, withProcesses, withSqlite } from "../workflow/__fixtures__/plans";
import {
  renderSwarmDeployCommand,
  renderSwarmStack,
  type SwarmStackOptions,
  swarmStackEnvKeys,
  validateSwarmStack,
} from "./index";

type SwarmDoc = {
  version: string;
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, unknown>;
  configs?: Record<string, Record<string, unknown>>;
};

/** A Swarm node id as `docker info` reports it (25 lower-case letters and digits). */
const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const IMAGE = `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`;
const FILE: SwarmStackOptions = { configs: "file", dataNodeId: NODE };

/** `plan` without snapshots, which a Swarm stack does not take yet. */
function noSnapshots(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, deploy: { ...plan.deploy, snapshots: false } });
}

function swarmPlan(o: Parameters<typeof portainerTestPlan>[0] = {}): DeployPlan {
  return noSnapshots(portainerTestPlan(o));
}

function render(plan: DeployPlan, options: Partial<SwarmStackOptions> = {}) {
  const rendered = renderSwarmStack(plan, testContext(), { ...FILE, ...options });
  return { ...rendered, doc: parse(rendered.stack.content) as SwarmDoc };
}

/** A non-web `shop` (process health check, recreate) on a Hetzner plan with Postgres. */
function nonWebPlan(): DeployPlan {
  const base = testPlan();
  const { port: _port, healthPath: _hp, ...restApp } = base.app;
  return noSnapshots(
    DeployPlanSchema.parse({
      ...base,
      app: { ...restApp, healthCheck: { kind: "process" } },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    }),
  );
}

describe("renderSwarmStack", () => {
  it("renders a valid v3.8 Swarm stack with start-first rolling updates, deploy.resources, and no unsupported Compose keys", () => {
    const plan = swarmPlan({ web: { mode: "caddy" }, postgres: true });
    const { stack, doc } = render(plan, { replicas: 2 });

    expect(stack.path).toBe("opscrew/runtime/swarm-stack.yaml");
    expect(validateSwarmStack(stack.content)).toEqual([]);
    expect(doc.version).toBe("3.8");

    const app = doc.services.app;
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
      rollback_config: { parallelism: 1, order: "start-first" },
      restart_policy: { condition: "any", delay: "5s" },
      resources: { limits: { memory: `${plan.app.memoryMb}M` } },
    });
    expect(doc.services.caddy?.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
  });

  it("pins every service that keeps data to the inspected node by its id, never by its role", () => {
    const plan = swarmPlan({ web: { mode: "caddy" }, postgres: true });
    const { stack, doc } = render(plan);

    const pinned = { constraints: [`node.id == ${NODE}`] };
    expect(doc.services.db?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: pinned,
    });
    // Caddy keeps its certificates in a volume.
    expect(doc.services.caddy?.deploy).toMatchObject({ replicas: 1, placement: pinned });
    // The stateless app may run anywhere.
    expect(doc.services.app?.deploy).not.toHaveProperty("placement");
    expect(stack.content).not.toContain("node.role");

    const sqlite = withSqlite(withBuild(swarmPlan({ web: { mode: "caddy" } }), "railpack"), {
      dir: "data",
    });
    const pinnedApp = render(sqlite, { replicas: 3 });
    expect(validateSwarmStack(pinnedApp.stack.content)).toEqual([]);
    expect(pinnedApp.doc.services.app?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: pinned,
    });
    expect(pinnedApp.doc.volumes).toHaveProperty("sqlite");
  });

  it("refuses a data node that is not a Swarm node id", () => {
    expect(() => render(swarmPlan(), { dataNodeId: "node.role == manager" })).toThrow(
      /is not a Docker Swarm node id/,
    );
  });

  it("gives each worker its count of replicas", () => {
    const plan = withProcesses(swarmPlan({ postgres: true }), {
      workers: [
        { name: "worker", command: "bin/jobs", count: 3 },
        { name: "mailer", command: "bin/mailer" },
      ],
    });
    const { doc } = render(plan);
    expect(doc.services.worker?.deploy).toMatchObject({ replicas: 3 });
    expect(doc.services.mailer?.deploy).toMatchObject({ replicas: 1 });
  });

  it("keeps the backing services on the internal network alone and gives every other container a way out", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "tunnel" }, postgres: true }), {
      workers: [{ name: "worker", command: "bin/jobs" }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
    const { doc } = render(plan);

    expect(doc.networks.internal).toEqual({ driver: "overlay", internal: true, attachable: true });
    expect(doc.networks.edge).toEqual({ driver: "overlay", attachable: true });
    expect(doc.networks.edge).not.toHaveProperty("internal");
    expect(doc.services.db?.networks).toEqual(["internal"]);
    for (const name of ["app", "worker", "cron"]) {
      expect(doc.services[name]?.networks, name).toEqual(["edge", "internal"]);
    }
    expect(doc.services.caddy?.networks).toEqual(["edge"]);
    expect(doc.services.cloudflared?.networks).toEqual(["edge"]);

    const nonWeb = render(nonWebPlan(), { web: { mode: "none" } });
    expect(validateSwarmStack(nonWeb.stack.content)).toEqual([]);
    expect(nonWeb.doc.services.caddy).toBeUndefined();
    expect(nonWeb.doc.services.app?.networks).toEqual(["edge", "internal"]);
  });

  it("supports tunnel mode with cloudflared and no published host ports", () => {
    const { stack, doc } = render(swarmPlan({ web: { mode: "tunnel" } }));
    expect(validateSwarmStack(stack.content)).toEqual([]);
    expect(doc.services.caddy?.ports).toBeUndefined();
    expect(doc.services.caddy?.read_only).toBe(true);
    expect(doc.services.cloudflared?.environment).toEqual({
      TUNNEL_TOKEN: "${OPSCREW_TUNNEL_TOKEN}",
    });
    expect(doc.services.cloudflared?.deploy).toMatchObject({
      update_config: { order: "start-first" },
    });
  });

  it("supports proxy mode publishing only the chosen port", () => {
    const { stack, doc } = render(swarmPlan({ web: { mode: "proxy", port: 8080 } }));
    expect(validateSwarmStack(stack.content)).toEqual([]);
    expect(doc.services.caddy?.ports).toEqual(["8080:80"]);
    expect(doc.services.cloudflared).toBeUndefined();
  });

  it("names each settings file after its content, as a file next to the stack or a config created before it", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "caddy" } }), {
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
    const file = render(plan);
    const caddy = file.configs.find((config) => config.path === "configs/caddyfile");
    expect(caddy).toBeDefined();
    if (caddy === undefined) return;
    expect(caddy.content).toContain("reverse_proxy app:");
    expect(caddy.sha256).toBe(sha256Hex(caddy.content));
    expect(caddy.name).toBe(`opscrew-shop-caddyfile-${caddy.sha256.slice(0, 12)}`);
    expect(file.doc.configs?.caddyfile).toEqual({ name: caddy.name, file: "./configs/caddyfile" });
    expect(file.doc.configs?.crontab).toMatchObject({ file: "./configs/crontab" });
    expect(file.doc.services.caddy?.configs).toEqual([
      { source: "caddyfile", target: "/etc/caddy/Caddyfile" },
    ]);
    // No inline content, which `docker stack deploy` refuses.
    expect(JSON.stringify(file.doc.configs)).not.toContain('"content"');

    const external = render(plan, { configs: "external" });
    expect(external.configs).toEqual(file.configs);
    expect(external.doc.configs?.caddyfile).toEqual({ name: caddy.name, external: true });

    // Another Caddyfile is another config: Swarm never changes a config's data.
    const other = render(swarmPlan({ web: { mode: "caddy" }, domain: "other.example.com" }));
    const otherCaddy = other.configs.find((config) => config.path === "configs/caddyfile");
    expect(otherCaddy?.name).not.toBe(caddy.name);

    // A long app name still fits Docker's 64 characters.
    const long = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, name: "a".repeat(41) } });
    for (const config of render(long).configs) {
      expect(config.name.length).toBeLessThanOrEqual(64);
      expect(config.name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*[a-zA-Z0-9]$/);
    }
  });

  it("refuses each plan feature a Swarm stack does not do yet, naming it, rather than leaving it out", () => {
    const PROXY_TARGET = portainerTestPlan({ web: { mode: "proxy", port: 8080 } }).target;
    const refusal = (plan: DeployPlan, ctx = testContext(), options = {}) => {
      try {
        renderSwarmStack(plan, ctx, { ...FILE, ...options });
      } catch (error) {
        return String(error);
      }
      return "rendered";
    };
    expect(refusal(swarmPlan({ releaseCommand: "bin/migrate" }))).toMatch(
      /cannot deploy shop to a Docker Swarm yet: it uses a release command/,
    );
    expect(
      refusal(
        noSnapshots(
          withServices(
            [{ name: "docs", kind: "mongodb", enabled: true, options: { replicaSet: true } }],
            {
              target: PROXY_TARGET,
            },
          ),
        ),
      ),
    ).toMatch(/MongoDB docs's one-time setup/);
    expect(
      refusal(
        noSnapshots(
          withServices([{ name: "search", kind: "opensearch", enabled: true }], {
            target: PROXY_TARGET,
          }),
        ),
      ),
    ).toMatch(/OpenSearch search, which needs the kernel setting vm\.max_map_count/);
    const caddy = swarmPlan({ web: { mode: "caddy" } });
    expect(
      refusal(
        DeployPlanSchema.parse({
          ...caddy,
          security: { basicAuth: { username: "team", realm: "Restricted" } },
        }),
      ),
    ).toMatch(/HTTP Basic Auth \(security\.basicAuth\)/);
    expect(
      refusal(caddy, testContext({ originTls: { hostnames: ["shop.example.com"] } } as never)),
    ).toMatch(/Cloudflare origin TLS/);
    // Behind a tunnel the stack's Caddy is no origin, so origin TLS does not apply there.
    expect(
      refusal(
        swarmPlan({ web: { mode: "tunnel" } }),
        testContext({ originTls: { hostnames: ["shop.example.com"] } } as never),
      ),
    ).toBe("rendered");
    // A plan with Postgres snapshots before each release unless it says otherwise.
    expect(refusal(portainerTestPlan({ postgres: true }))).toMatch(/snapshots of the app's data/);
    expect(
      refusal(
        DeployPlanSchema.parse({
          ...swarmPlan({ postgres: true }),
          snapshots: { schedule: { every: "daily" } },
        }),
      ),
    ).toMatch(/snapshots of the app's data/);
    expect(
      refusal(
        swarmPlan({
          env: [{ name: "OPSCREW_TOKEN", secret: true, source: "user", optional: false }],
        }),
      ),
    ).toMatch(/the app's variable OPSCREW_TOKEN/);
    expect(refusal(swarmPlan(), testContext(), { image: "ghcr.io/acme/shop:latest" })).toMatch(
      /the image ghcr\.io\/acme\/shop:latest, which is not a GitHub Container Registry image pinned by digest/,
    );
    expect(refusal(swarmPlan(), testContext(), { image: IMAGE })).toBe("rendered");
  });
});

describe("swarmStackEnvKeys", () => {
  it("lists every variable the rendered stack interpolates, the services' secrets included", () => {
    const base = swarmPlan({ web: { mode: "tunnel" }, postgres: true, redis: true });
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, env: TEST_ENV } });
    const { stack } = render(plan);
    const keys = swarmStackEnvKeys(stack.content);

    expect(keys).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "OPSCREW_DB_PASSWORD",
        "OPSCREW_DB_USER",
        "OPSCREW_DB_NAME",
        "OPSCREW_TUNNEL_TOKEN",
      ]),
    );
    for (const key of keys) expect(stack.content).toContain(`\${${key}}`);
    // Every `${…}` of the stack is listed (a `$${…}` is an escape the container's shell reads).
    const unescaped = stack.content.replaceAll("$$", "");
    const referenced = [...unescaped.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(
      (match) => match[1],
    );
    expect(new Set(keys)).toEqual(new Set(referenced));
    expect(stack.content).not.toContain("env_file");
  });

  it("skips `$$` escapes and reads defaults and bare references", () => {
    expect(swarmStackEnvKeys("a: $$HOME ${A} ${B:-x} $C $${D}")).toEqual(["A", "B", "C"]);
  });
});

describe("validateSwarmStack", () => {
  it("flags unsupported Swarm keys, missing deploy limits, and non-overlay networks", () => {
    const badYaml = [
      'version: "3.9"',
      "services:",
      "  app:",
      `    image: ${IMAGE}`,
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
