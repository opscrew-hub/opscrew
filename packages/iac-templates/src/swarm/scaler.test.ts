import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  renderSwarmMetricsCollectorScript,
  renderSwarmScalerRecipe,
  renderSwarmScalerStack,
  SWARM_METRICS_COLLECTOR_SERVICE,
  SWARM_SCALER_BACKLOG_MAX_BYTES,
  SWARM_SCALER_INTERNAL_NETWORK,
  SWARM_SCALER_MANAGED_MARKER,
  SWARM_SCALER_SERVICE,
  swarmAutoscaleDisclosure,
  swarmBacklogDockerArgs,
  swarmScalerStackName,
} from "./scaler";

const DATA_NODE_ID = "a1b2c3d4e5f6g7h8i9j0k1l2m";
const PRICING = { billing: "kept" as const, monthlyTotal: 25, currency: "EUR" as const };
const FAKE_GATE_SCRIPT = "// bundled swarm-gate test fixture\nconsole.log('tick');\n";

function makeSwarmAutoscalePlan(options: { overlayEncrypted?: true } = {}) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T14:03:00.000Z",
    updatedAt: "2026-10-11T15:20:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      buildContext: ".",
      dockerfile: "Dockerfile",
      memoryMb: 512,
      maxBodyMb: 100,
      env: [],
    },
    target: {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 2,
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "caddy" },
      swarm: true,
      ...(options.overlayEncrypted ? { overlayEncrypted: true } : {}),
    },
    deploy: { strategy: "rolling", drainSeconds: 30 },
    processes: {
      workers: [
        {
          name: "jobs",
          command: "node worker.js",
          count: 1,
          enabled: true,
          source: "user",
          stopGraceSeconds: 30,
        },
      ],
      cron: [],
    },
    services: [],
    externalServices: [],
    scaling: {
      swarmAutoscale: {
        app: "shop",
        environment: "prod",
        billing: "kept",
        monthlyBudgetCap: { amount: 50, currency: "EUR" },
        web: {
          minCopies: 2,
          maxCopies: 6,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
          allowScaleInRemoval: true,
        },
        workers: [
          {
            worker: "jobs",
            minCopies: 0,
            maxCopies: 4,
            backlog: {
              command: "node queue.js",
              unit: "jobs",
              scaleOutAbove: 10,
              scaleInBelow: 2,
            },
            allowScaleInRemoval: true,
          },
        ],
      },
    },
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "live",
      asOf: "2026-10-11T14:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "auto", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
      www: false,
    },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
      deployTags: { enabled: false, release: false },
      imageRetention: { enabled: true, keep: 10 },
    },
    security: {
      sshAllowedCidrs: [],
      httpAllowedFrom: "edge",
      wafCustomRules: false,
      imageScan: true,
    },
    supplyChain: { sign: false },
    approvals: [],
  });
}

describe("Swarm scaler stack and global metrics collector (T11321)", () => {
  it("renders a GET-only deploy.mode: global Linux metrics collector on internal: true overlay for multi-node Swarms and mounts bundled gate script in --loop mode", () => {
    const plan = makeSwarmAutoscalePlan();
    const rendered = renderSwarmScalerStack(plan, {
      dataNodeId: DATA_NODE_ID,
      nodeCount: 3,
      pricing: PRICING,
      gateScript: FAKE_GATE_SCRIPT,
    });

    expect(rendered.stackName).toBe(swarmScalerStackName("shop"));
    expect(rendered.hasGlobalCollector).toBe(true);
    expect(rendered.yaml.startsWith(SWARM_SCALER_MANAGED_MARKER)).toBe(true);
    expect(rendered.yaml).not.toContain("PORTAINER_API_KEY");

    const doc = parse(rendered.yaml) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      configs: Record<string, unknown>;
    };

    // Network is internal: true overlay
    expect(doc.networks[SWARM_SCALER_INTERNAL_NETWORK]).toEqual({
      driver: "overlay",
      internal: true,
    });

    // Scale-gate is pinned to dataNodeId + manager, read_only, cap_drop ALL, no ports
    const gate = doc.services[SWARM_SCALER_SERVICE];
    expect(gate).toBeDefined();
    if (!gate) throw new Error("expected scale-gate service");
    expect(gate.command).toEqual(["node", "/run/opscrew/swarm-gate.mjs", "--loop"]);
    expect(gate.read_only).toBe(true);
    expect(gate.cap_drop).toEqual(["ALL"]);
    expect(gate.ports).toBeUndefined();
    expect(
      (gate.deploy as { restart_policy: { condition: string } }).restart_policy.condition,
    ).toBe("any");
    expect((gate.deploy as { placement: { constraints: string[] } }).placement.constraints).toEqual(
      [`node.id == ${DATA_NODE_ID}`, "node.role == manager"],
    );
    expect((gate.environment as Record<string, string>).OPSCREW_METRICS_MODE).toBe("global");
    expect((gate.environment as Record<string, string>).OPSCREW_COLLECTOR_HOST).toBe(
      `tasks.${SWARM_METRICS_COLLECTOR_SERVICE}`,
    );

    // Global metrics collector: mode: global (no replicas), Linux-only, read_only, cap_drop ALL, no host network
    const collector = doc.services[SWARM_METRICS_COLLECTOR_SERVICE];
    expect(collector).toBeDefined();
    expect(collector?.read_only).toBe(true);
    expect(collector?.cap_drop).toEqual(["ALL"]);
    expect(collector?.ports).toBeUndefined();
    expect(collector?.network_mode).toBeUndefined();
    expect(collector?.networks).toEqual([SWARM_SCALER_INTERNAL_NETWORK]);
    const collectorDeploy = collector?.deploy as {
      mode: string;
      replicas?: unknown;
      placement: { constraints: string[] };
    };
    expect(collectorDeploy.mode).toBe("global");
    expect(collectorDeploy.replicas).toBeUndefined();
    expect(collectorDeploy.placement.constraints).toEqual(["node.platform.os == linux"]);
    expect(rendered.configs).toHaveLength(3);
  });

  it("omits global metrics collector on single-node Swarms and uses local manager stats directly", () => {
    const plan = makeSwarmAutoscalePlan();
    const rendered = renderSwarmScalerStack(plan, {
      dataNodeId: DATA_NODE_ID,
      nodeCount: 1,
      pricing: PRICING,
      gateScript: FAKE_GATE_SCRIPT,
    });

    expect(rendered.hasGlobalCollector).toBe(false);
    const doc = parse(rendered.yaml) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(doc.services[SWARM_METRICS_COLLECTOR_SERVICE]).toBeUndefined();
    const singleGate = doc.services[SWARM_SCALER_SERVICE];
    expect(singleGate).toBeDefined();
    if (!singleGate) throw new Error("expected scale-gate service");
    expect(singleGate.command).toEqual(["node", "/run/opscrew/swarm-gate.mjs", "--loop"]);
    expect((singleGate.environment as Record<string, string>).OPSCREW_METRICS_MODE).toBe("local");
    expect(rendered.configs).toHaveLength(2);
  });

  it("enables overlay encryption on scaler_internal when target.overlayEncrypted is true", () => {
    const plan = makeSwarmAutoscalePlan({ overlayEncrypted: true });
    const rendered = renderSwarmScalerStack(plan, {
      dataNodeId: DATA_NODE_ID,
      nodeCount: 2,
      pricing: PRICING,
      gateScript: FAKE_GATE_SCRIPT,
    });
    const doc = parse(rendered.yaml) as {
      networks: Record<string, Record<string, unknown>>;
    };
    expect(doc.networks[SWARM_SCALER_INTERNAL_NETWORK]).toEqual({
      driver: "overlay",
      internal: true,
      driver_opts: { encrypted: "true" },
    });
  });

  it("renders a read-only metrics collector script filtered strictly to com.docker.stack.namespace", () => {
    const script = renderSwarmMetricsCollectorScript("opscrew-shop");
    expect(script).toContain('const STACK = "opscrew-shop"');
    expect(script).toContain("com.docker.stack.namespace");
    expect(script).toContain('method: "GET"');
    expect(script).not.toContain('method: "POST"');
  });

  it("renders hardened docker run flags for worker backlog probes with 64-byte cap", () => {
    const recipe = renderSwarmScalerRecipe(makeSwarmAutoscalePlan(), PRICING);
    expect(recipe.allowlistedServices).toEqual(["app", "jobs"]);

    const cmd = swarmBacklogDockerArgs({
      stackName: recipe.stackName,
      image: "ghcr.io/acme/shop@sha256:aaa",
      command: "node queue.js",
      timeoutSeconds: 15,
    });
    expect(cmd.args).toEqual([
      "run",
      "--rm",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--network",
      "opscrew-shop_internal",
      "ghcr.io/acme/shop@sha256:aaa",
      "/bin/sh",
      "-c",
      "node queue.js",
    ]);
    expect(cmd.timeoutSeconds).toBe(15);
    expect(cmd.maxStdoutBytes).toBe(SWARM_SCALER_BACKLOG_MAX_BYTES);
  });

  it("explicitly discloses both manager and multi-node worker Docker socket access (B6)", () => {
    const text = swarmAutoscaleDisclosure("shop", "portainer");
    expect(text).toContain("/var/run/docker.sock");
    expect(text).toContain("metrics-collector");
    expect(text).toContain("does not restrict Docker API writes");
  });
});
