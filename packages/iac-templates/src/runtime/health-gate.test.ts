// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation assertions.
/**
 * Feature 112 (T11202): Health-check gate inside each web server's `app-proxy` behind a provider's
 * managed load balancer (FR-11202, D2, D3, SC-11203).
 */
import { APP_SERVER, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { renderInfra } from "../infra";
import { renderWorkflowFiles } from "../workflow";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  copyServerSwitchCommands,
  switchCommands,
} from "../workflow/switch";
import {
  APP_COPY_HEALTH_GATE_CONTAINER_PORT,
  APP_COPY_HEALTH_GATE_PORT,
  HEALTH_GATE_CONTAINER_DIR,
  HEALTH_GATE_CONTAINER_OUT_FILE,
  HEALTH_GATE_DIR_REL,
  HEALTH_GATE_MEMORY_MB,
  healthGatePerlScript,
  LB_HEALTH_CHECK_RETRIES,
  usesProviderBalancerGate,
} from "./health-gate";
import { renderCompose, renderServerCompose } from "./index";

const WG_KEY = (n: number) => `${"A".repeat(42)}${"AEIMQUYcgkosw048"[n % 16]}=`;

function providerPlan(
  provider: "hetzner" | "digitalocean",
  options: { withAutoscale?: boolean; stage?: "prepare" | "active" } = {},
) {
  const base = testPlan({ domain: "shop.example.com" });
  const target =
    provider === "hetzner"
      ? {
          provider: "hetzner" as const,
          mode: "vps-compose" as const,
          location: "nbg1",
          serverType: "cpx22",
          backups: false,
        }
      : {
          provider: "digitalocean" as const,
          mode: "vps-compose" as const,
          location: "fra1",
          serverType: "s-2vcpu-4gb",
          backups: false,
        };
  return DeployPlanSchema.parse({
    ...base,
    target,
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: {
      ...base.security,
      httpAllowedFrom: provider === "hetzner" ? "any" : "edge",
    },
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
      loadBalancer: {
        kind: "provider",
        policy: "round_robin",
        size: provider === "hetzner" ? "lb11" : "1",
      },
      ...(options.withAutoscale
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
              monthlyBudgetCap: {
                amount: 60,
                currency: provider === "hetzner" ? ("EUR" as const) : ("USD" as const),
              },
              allowScaleInRemoval: true,
            },
          }
        : {}),
    },
    deployment:
      options.stage === "active"
        ? {
            ...base.deployment,
            loadBalancer: {
              id: "lb-42",
              stage: "active",
              ...(provider === "hetzner"
                ? { serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" } }
                : {}),
            },
          }
        : base.deployment,
  });
}

describe("feature 112 (T11202): health-check gate inside app-proxy", () => {
  it("renders the gate listener inside app-proxy on Hetzner and DigitalOcean only when provider LB + kept autoscale are combined (FR-11202, D2)", () => {
    for (const provider of ["hetzner", "digitalocean"] as const) {
      const plan = providerPlan(provider, { withAutoscale: true, stage: "active" });
      expect(usesProviderBalancerGate(plan)).toBe(true);

      const appCompose = parseYaml(renderCompose(plan).content) as {
        services: Record<
          string,
          { ports?: string[]; volumes?: string[]; entrypoint?: string[]; mem_limit?: string }
        >;
      };
      const copyCompose = parseYaml(renderServerCompose(plan, "web2").content) as {
        services: Record<
          string,
          { ports?: string[]; volumes?: string[]; entrypoint?: string[]; mem_limit?: string }
        >;
      };

      // D2: no new container — gate is a second listener inside app-proxy.
      expect(Object.keys(copyCompose.services)).toEqual(["app", APP_KAMAL_PROXY_SERVICE]);

      const expectedAppAddr =
        provider === "hetzner"
          ? "10.10.1.10"
          : "${OPSCREW_PRIVATE_IPV4:?OPSCREW_PRIVATE_IPV4 is not set}";
      const expectedCopyAddr =
        provider === "hetzner"
          ? "10.10.1.11"
          : "${OPSCREW_PRIVATE_IPV4:?OPSCREW_PRIVATE_IPV4 is not set}";

      expect(appCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
        `${expectedAppAddr}:${APP_COPY_PROXY_PORT}:80`,
        `${expectedAppAddr}:${APP_COPY_HEALTH_GATE_PORT}:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
      ]);
      expect(copyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
        `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
        `${expectedCopyAddr}:${APP_COPY_PROXY_PORT}:80`,
        `${expectedCopyAddr}:${APP_COPY_HEALTH_GATE_PORT}:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
      ]);

      for (const svc of [
        appCompose.services[APP_KAMAL_PROXY_SERVICE],
        copyCompose.services[APP_KAMAL_PROXY_SERVICE],
      ]) {
        // Gate port is NEVER bound to 0.0.0.0.
        expect(svc?.ports?.some((p) => p.startsWith("0.0.0.0:"))).toBe(false);
        expect(svc?.volumes).toContain(`./${HEALTH_GATE_DIR_REL}:${HEALTH_GATE_CONTAINER_DIR}:ro`);
        expect(svc?.mem_limit).toBe(`${HEALTH_GATE_MEMORY_MB}m`);
        const entry = svc?.entrypoint?.[2] ?? "";
        expect(entry).toContain("perl -e");
        expect(entry).toContain(HEALTH_GATE_CONTAINER_OUT_FILE);
        expect(entry).toContain("503 Service Unavailable");
        // kamal-proxy stays PID 1.
        expect(entry).toContain('exec kamal-proxy run > "$$fifo"');
      }

      // Root Terraform passes health_port = 18091 to the LB module (and load_balancer_health_port
      // to each web server firewall on DigitalOcean).
      const infra = renderInfra(plan, testContext({ cloudflare: testCloudflare() }));
      const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      expect(main).toMatch(new RegExp(`health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`));
      if (provider === "digitalocean") {
        const matches = main.match(
          new RegExp(`load_balancer_health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`, "g"),
        );
        expect(matches).toHaveLength(2); // app + web2
      }

      // Both providers' LB modules configure retries = LB_HEALTH_CHECK_RETRIES (D3).
      const lbMain = infra.find((f) => f.path.endsWith("-load-balancer/main.tf"))?.content ?? "";
      if (provider === "hetzner") {
        expect(lbMain).toContain(`retries  = ${LB_HEALTH_CHECK_RETRIES}`);
      } else {
        expect(lbMain).toContain(`unhealthy_threshold      = ${LB_HEALTH_CHECK_RETRIES}`);
      }

      // Deploy scripts create .controllers/gate (0755) before starting app-proxy and preserve
      // inactive scaled-in copies across deploys.
      const appSwitch = switchCommands(plan, []).join("\n");
      expect(appSwitch).toContain(
        `mkdir -p ${HEALTH_GATE_DIR_REL} && chmod 755 ${HEALTH_GATE_DIR_REL}`,
      );
      expect(appSwitch).toContain(ACTIVE_COPIES_NOTICE_PREFIX);
      const copySwitch = copyServerSwitchCommands(plan, "web2").join("\n");
      expect(copySwitch).toContain(
        `mkdir -p ${HEALTH_GATE_DIR_REL} && chmod 755 ${HEALTH_GATE_DIR_REL}`,
      );
      expect(copySwitch).toContain('if [ "$MODE" = inactive ]; then');
      expect(copySwitch).toContain(
        `docker compose port ${APP_KAMAL_PROXY_SERVICE} ${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
      );
    }
  });

  it("renders byte-identical Compose, root Terraform, and workflows for plans without provider LB + autoscale (SC-11203)", () => {
    for (const provider of ["hetzner", "digitalocean"] as const) {
      const lbOnly = providerPlan(provider, { withAutoscale: false, stage: "active" });
      expect(usesProviderBalancerGate(lbOnly)).toBe(false);

      const appCompose = renderCompose(lbOnly).content;
      const copyCompose = renderServerCompose(lbOnly, "web2").content;
      expect(appCompose).not.toContain(String(APP_COPY_HEALTH_GATE_PORT));
      expect(appCompose).not.toContain("opscrew-gate");
      expect(appCompose).not.toContain("perl -e");
      expect(copyCompose).not.toContain(String(APP_COPY_HEALTH_GATE_PORT));
      expect(copyCompose).not.toContain("opscrew-gate");
      expect(copyCompose).not.toContain("perl -e");

      const ctx = testContext({ cloudflare: testCloudflare() });
      const infra = renderInfra(lbOnly, ctx);
      const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      expect(main).not.toContain("health_port");
      expect(main).not.toContain("load_balancer_health_port");

      const appSwitch = switchCommands(lbOnly, []).join("\n");
      expect(appSwitch).not.toContain(HEALTH_GATE_DIR_REL);
      expect(appSwitch).not.toContain(ACTIVE_COPIES_NOTICE_PREFIX);
      const copySwitch = copyServerSwitchCommands(lbOnly, "web2").join("\n");
      expect(copySwitch).not.toContain(HEALTH_GATE_DIR_REL);
      expect(copySwitch).not.toContain('if [ "$MODE" = inactive ]; then');

      const workflows = renderWorkflowFiles(lbOnly, ctx);
      const deployYml = workflows.find((f) => f.path.includes("deploy"))?.content ?? "";
      expect(deployYml).not.toContain("active_copies_set");
    }

    // Edge LB + autoscale is also untouched by the provider gate.
    const base = testPlan({ domain: "shop.example.com" });
    const edgeAutoscale = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web2"] },
      servers: [
        {
          name: "web2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
          { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
        ],
      },
      scaling: {
        loadBalancer: { kind: "edge" },
        autoscale: {
          app: base.app.name,
          environment: "prod",
          poolMode: "kept",
          billing: "kept",
          statelessCopies: ["web2"],
          minCopies: 1,
          maxCopies: 2,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
          monthlyBudgetCap: { amount: 60, currency: "EUR" },
        },
      },
    });
    expect(usesProviderBalancerGate(edgeAutoscale)).toBe(false);
    expect(renderCompose(edgeAutoscale).content).not.toContain("opscrew-gate");
    expect(renderServerCompose(edgeAutoscale, "web2").content).not.toContain("opscrew-gate");
  });

  it("embeds a strict Perl gate listener that only allows GET/HEAD and forces Connection: close", () => {
    const script = healthGatePerlScript();
    expect(script).toContain("use IO::Socket::INET;");
    expect(script).toContain("sysread");
    expect(script).toContain("syswrite");
    expect(script).toContain("GET|HEAD");
    expect(script).toContain("Connection: close");
    expect(script).toContain("503 Service Unavailable");
    expect(script).toContain("400 Bad Request");
  });
});
