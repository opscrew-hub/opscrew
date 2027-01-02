/**
 * Feature 126 (T12603, D2): the answer to a load balancer that can check only the port its visitors
 * use. One path in the app's own kamal-proxy, from the provider's declaration alone.
 */
import { APP_SERVER, BALANCER_CHECK_PATH, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { renderInfra } from "../infra";
import { loadBalancerHealthPortActive } from "../load-balancer";
import { copyServerSwitchCommands, switchCommands } from "../workflow/switch";
import {
  APP_COPY_HEALTH_GATE_PORT,
  BALANCER_CHECK_DEPLOY,
  BALANCER_CHECK_SERVICE,
  balancerCheck,
  HEALTH_GATE_CONTAINER_DIR,
  HEALTH_GATE_DIR_REL,
  HEALTH_GATE_MEMORY_MB,
  trafficCheckPerlScript,
} from "./health-gate";
import { renderCompose, renderServerCompose } from "./index";

// A provider that has every other part of a load balancer, with its check moved to the traffic port.
vi.mock("@opscrew/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/contracts")>();
  return {
    ...actual,
    CLOUD_PROVIDER_DECLARATIONS: actual.CLOUD_PROVIDER_DECLARATIONS.map((declaration) =>
      declaration.id === "hetzner" && declaration.loadBalancer !== undefined
        ? {
            ...declaration,
            loadBalancer: { ...declaration.loadBalancer, checkPort: "traffic" as const },
          }
        : declaration,
    ),
  };
});

const WG_KEY = (n: number) => `${"A".repeat(42)}${"AEIMQUYcgkosw048"[n % 16]}=`;

function plan(options: { autoscale?: boolean; stage?: "active" | "rollback" } = {}) {
  const base = testPlan({ domain: "shop.example.com" });
  const target = {
    provider: "hetzner" as const,
    mode: "vps-compose" as const,
    location: "nbg1",
    serverType: "cpx22",
    backups: false,
  };
  return DeployPlanSchema.parse({
    ...base,
    target,
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
    app: { ...base.app, servers: ["web2"] },
    servers: [{ name: "web2", target }],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
      ],
    },
    scaling: {
      loadBalancer:
        options.stage === "rollback"
          ? { kind: "edge" }
          : { kind: "provider", policy: "round_robin", size: "lb11" },
      ...(options.autoscale
        ? {
            autoscale: {
              app: base.app.name,
              environment: "prod",
              poolMode: "kept" as const,
              billing: "kept" as const,
              statelessCopies: ["web2"],
              minCopies: 1,
              maxCopies: 2,
              triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
              monthlyBudgetCap: { amount: 60, currency: "EUR" },
              allowScaleInRemoval: true,
            },
          }
        : {}),
    },
    deployment: {
      ...base.deployment,
      loadBalancer: {
        id: "lb-42",
        stage: options.stage ?? "active",
        serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
      },
    },
  });
}

type Compose = {
  services: Record<
    string,
    { ports?: string[]; volumes?: string[]; entrypoint?: string[]; mem_limit?: string }
  >;
};

describe("a load balancer's check on its visitors' port (126, D2)", () => {
  it("adds the listener and the gate beside kamal-proxy, and no port of its own", () => {
    for (const autoscale of [false, true]) {
      const p = plan({ autoscale });
      expect(balancerCheck(p)).toBe("traffic");
      for (const [content, ports] of [
        [renderCompose(p).content, [`10.10.1.10:${APP_COPY_PROXY_PORT}:80`]],
        [
          renderServerCompose(p, "web2").content,
          [`10.200.4.2:${APP_COPY_PROXY_PORT}:80`, `10.10.1.11:${APP_COPY_PROXY_PORT}:80`],
        ],
      ] as const) {
        const proxy = (parseYaml(content) as Compose).services[APP_KAMAL_PROXY_SERVICE];
        expect(proxy?.ports).toEqual(ports);
        expect(proxy?.volumes).toContain(
          `./${HEALTH_GATE_DIR_REL}:${HEALTH_GATE_CONTAINER_DIR}:ro`,
        );
        expect(proxy?.mem_limit).toBe(`${HEALTH_GATE_MEMORY_MB}m`);
        // On the container's own address: nothing but its kamal-proxy reaches it.
        expect(proxy?.entrypoint?.[2]).toContain("LocalAddr => '\\''127.0.0.1'\\''");
        expect(proxy?.entrypoint?.[2]).toContain("Host: shop.example.com");
        expect(proxy?.entrypoint?.[2]).toContain("X-Forwarded-Proto: https");
        expect(content).not.toContain(String(APP_COPY_HEALTH_GATE_PORT));
      }
    }
  });

  it("sends the path there before the app's own switch, never under a hostname", () => {
    expect(BALANCER_CHECK_DEPLOY).not.toContain("--host");
    for (const autoscale of [false, true]) {
      const p = plan({ autoscale });
      for (const script of [
        switchCommands(p, []).join("\n"),
        copyServerSwitchCommands(p, "web2").join("\n"),
      ]) {
        expect(script).toContain(`mkdir -p ${HEALTH_GATE_DIR_REL}`);
        const route = script.indexOf(`kamal-proxy ${BALANCER_CHECK_DEPLOY}`);
        // An earlier one is in the function that puts the last release back.
        const app = script.indexOf(`kamal-proxy deploy ${p.app.name} `, route);
        expect(route).toBeGreaterThan(script.indexOf("docker compose up -d"));
        expect(app).toBeGreaterThan(route);
        // A failure to set it up stops the deploy before the app changes.
        expect(script.slice(route, app)).toMatch(/::error::[^\n]*health check[^\n]*\n\s*exit 1/);
      }
    }
  });

  it("takes the path out again once the app is back on the edge", () => {
    const p = plan({ stage: "rollback" });
    const script = switchCommands(p, []).join("\n");
    expect(script).toContain(`kamal-proxy remove ${BALANCER_CHECK_SERVICE}`);
    expect(script).not.toContain(BALANCER_CHECK_DEPLOY);
  });

  it("has the load balancer ask for the path, on the port the visitors use", () => {
    for (const autoscale of [false, true]) {
      const p = plan({ autoscale });
      expect(loadBalancerHealthPortActive(p)).toBe(false);
      const files = renderInfra(p, testContext({ cloudflare: testCloudflare() }));
      const main = files.find(({ path }) => path.endsWith("/main.tf"))?.content ?? "";
      expect(main).toMatch(new RegExp(`health_path\\s+= "${BALANCER_CHECK_PATH}"`));
      expect(main).not.toContain("health_port");
    }
  });

  it("refuses a health path or hostname that could leave the request it writes", () => {
    for (const healthPath of ["/a b", "/h'x", "/a\r\nX: y", "/a?b=1"]) {
      expect(() => trafficCheckPerlScript({ healthPath, host: "shop.example.com" })).toThrow();
    }
    expect(() => trafficCheckPerlScript({ healthPath: "/up", host: "a b" })).toThrow();
  });
});
