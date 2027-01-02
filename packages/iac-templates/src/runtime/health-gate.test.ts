// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation assertions.
/**
 * Feature 112 (T11202): Health-check gate inside each web server's `app-proxy` behind a provider's
 * managed load balancer (FR-11202, D2, D3, SC-11203).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { APP_SERVER, type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { renderInfra } from "../infra";
import {
  loadBalancerHealthIntervalSeconds,
  loadBalancerHealthPortActive,
  loadBalancerPrivateBind,
} from "../load-balancer";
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
const LB_PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.flatMap((decl) =>
  decl.loadBalancer === undefined
    ? []
    : [
        {
          id: decl.id as CloudProvider,
          lb: decl.loadBalancer,
          def: cloudProvider(decl.id as CloudProvider),
        },
      ],
);
/** The ones whose balancer checks a port of its own; `traffic-check.test.ts` has the others. */
const OWN_PORT = LB_PROVIDERS.filter(({ lb }) => lb.checkPort === "own");

function providerPlan(
  provider: CloudProvider,
  options: { withAutoscale?: boolean; stage?: "prepare" | "active" } = {},
) {
  const base = testPlan({ domain: "shop.example.com" });
  const entry = LB_PROVIDERS.find((p) => p.id === provider);
  if (entry === undefined) throw new Error(`Provider ${provider} has no managed load balancer`);
  const { lb: lbDecl, def } = entry;
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: def.samples.location,
    serverType: def.samples.serverType,
    backups: false,
  };
  const privateNet = def.terraform.loadBalancerModule?.privateNetwork;
  return DeployPlanSchema.parse({
    ...base,
    target,
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: {
      ...base.security,
      httpAllowedFrom: lbDecl.sourceFiltering ? "edge" : "any",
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
        size: lbDecl.defaultSize,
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
                currency: lbDecl.currency,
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
              ...(privateNet !== undefined
                ? {
                    serverPrivateIps: {
                      app: privateNet.serverIp(0),
                      web2: privateNet.serverIp(1),
                    },
                  }
                : {}),
            },
          }
        : base.deployment,
  });
}

describe("feature 112 (T11202): health-check gate inside app-proxy", () => {
  it("renders the gate listener inside app-proxy on every provider with a managed LB only when provider LB + kept autoscale are combined (FR-11202, D2)", () => {
    expect(OWN_PORT.length).toBeGreaterThanOrEqual(2);
    for (const entry of OWN_PORT) {
      const { id: provider, def } = entry;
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

      const expectedAppAddr = loadBalancerPrivateBind(plan, APP_SERVER)?.bindAddress;
      const expectedCopyAddr = loadBalancerPrivateBind(plan, "web2")?.bindAddress;
      expect(expectedAppAddr).toBeTruthy();
      expect(expectedCopyAddr).toBeTruthy();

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
      // to each web server firewall on providers whose server firewall admits the LB).
      const infra = renderInfra(plan, testContext({ cloudflare: testCloudflare() }));
      const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      expect(main).toMatch(new RegExp(`health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`));
      if (def.terraform.loadBalancerModule?.serverFirewallArg !== undefined) {
        const matches = main.match(
          new RegExp(`load_balancer_health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`, "g"),
        );
        expect(matches).toHaveLength(2); // app + web2
      }

      // Every managed LB module configures retries / unhealthy_threshold = LB_HEALTH_CHECK_RETRIES (D3).
      const lbMain = infra.find((f) => f.path.endsWith("-load-balancer/main.tf"))?.content ?? "";
      expect(lbMain).toMatch(
        new RegExp(`(retries|unhealthy_threshold)\\s*=\\s*${LB_HEALTH_CHECK_RETRIES}`),
      );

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
    for (const def of OWN_PORT) {
      const lbOnly = providerPlan(def.id, { withAutoscale: false, stage: "active" });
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

  it("embeds a resilient Perl gate listener that restarts on exit, only forwards the exact healthPath, and rejects invalid paths (L1, L2, L4)", () => {
    const script = healthGatePerlScript({ healthPath: "/api/health" });
    expect(script).toContain("use IO::Socket::INET;");
    expect(script).toContain("while (1) {");
    expect(script).toContain("if (!defined $c)");
    expect(script).toContain("my $hp = '/api/health';");
    expect(script).toContain("if ($target ne $hp)");
    expect(script).toContain("404 Not Found");
    expect(script).toContain("sysread");
    expect(script).toContain("syswrite");
    expect(script).toContain("(GET|HEAD)");
    expect(script).toContain("Connection: close");
    expect(script).toContain("503 Service Unavailable");
    expect(script).toContain("400 Bad Request");

    // Rejects invalid/unsafe healthPath characters (quotes, %, whitespace).
    for (const bad of ["health", "/health%i", "/health;rm", "/a b", "/h'x"]) {
      expect(() => healthGatePerlScript({ healthPath: bad })).toThrow(/unsupported characters/i);
    }

    // Entrypoint wraps Perl in a shell restart loop while keeping kamal-proxy PID 1 (L1).
    const firstLb = OWN_PORT[0];
    expect(firstLb).toBeDefined();
    if (!firstLb) return;
    const plan = providerPlan(firstLb.id, { withAutoscale: true, stage: "active" });
    const appCompose = parseYaml(renderCompose(plan).content) as {
      services: Record<string, { entrypoint?: string[] }>;
    };
    const entry = appCompose.services[APP_KAMAL_PROXY_SERVICE]?.entrypoint?.[2] ?? "";
    expect(entry).toContain("(while true; do perl -e ");
    expect(entry).toContain("; sleep 1; done) &");
    expect(entry).toContain(`my $$hp = '\\''${plan.app.healthPath ?? "/health"}'\\'';`);
  });

  it("pins every managed load balancer module's retry count (source HCL and generated bundle) to LB_HEALTH_CHECK_RETRIES and shares one interval helper (L5, N3)", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
    expect(LB_PROVIDERS.length).toBeGreaterThanOrEqual(2);
    for (const entry of LB_PROVIDERS) {
      // Each setting that says how many failed checks take a server out, under any provider's name.
      const retriesIn = (tf: string) =>
        [
          ...tf.matchAll(
            /\b(?:\w*retries(?:_down)?|unhealthy_threshold|check_attempts|health_check_fall)\s*=\s*(\d+)/g,
          ),
        ].map(([, count]) => Number(count));
      const generatedMain = entry.def.terraform.loadBalancerModule?.files["main.tf"] ?? "";
      const generated = retriesIn(generatedMain);
      expect(generated, `${entry.id} generated loadBalancerModule main.tf`).not.toEqual([]);
      expect(generated.every((count) => count === LB_HEALTH_CHECK_RETRIES)).toBe(true);

      const sourceTfPath = resolve(
        repoRoot,
        "packages",
        "providers",
        entry.id,
        "load-balancer",
        "main.tf",
      );
      const sourceTf = readFileSync(sourceTfPath, "utf8");
      expect(retriesIn(sourceTf), `${entry.id} source load-balancer/main.tf`).toEqual(generated);

      const basePlan = providerPlan(entry.id, { withAutoscale: true, stage: "active" });
      expect(loadBalancerHealthIntervalSeconds(basePlan)).toBe(
        Math.max(15, entry.lb.minHealthIntervalSeconds),
      );
      const prevLb = basePlan.deployment.loadBalancer;
      expect(prevLb).toBeDefined();
      if (!prevLb) return;
      const recordedPlan = DeployPlanSchema.parse({
        ...basePlan,
        deployment: {
          ...basePlan.deployment,
          loadBalancer: {
            ...prevLb,
            healthCheckIntervalSeconds: 25,
          },
        },
      });
      expect(loadBalancerHealthIntervalSeconds(recordedPlan)).toBe(25);
    }
  });

  it("keeps module.load_balancer on :18090 during healthGate prepare while opening firewalls and Compose :18091 (L8)", () => {
    for (const entry of OWN_PORT) {
      const plan = providerPlan(entry.id, { withAutoscale: true, stage: "active" });
      expect(loadBalancerHealthPortActive(plan, "prepare")).toBe(false);
      expect(loadBalancerHealthPortActive(plan, "active")).toBe(true);

      const prepareInfra = renderInfra(
        plan,
        testContext({ cloudflare: testCloudflare(), loadBalancerHealthGate: "prepare" }),
      );
      const prepareMain = prepareInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      expect(prepareMain).not.toMatch(/^\s*health_port\s*=/m);
      if (entry.def.terraform.loadBalancerModule?.serverFirewallArg !== undefined) {
        expect(prepareMain).toMatch(
          new RegExp(`load_balancer_health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`),
        );
      }
      // Compose STILL publishes :18091 during prepare so the user's deploy starts the gate first.
      expect(renderCompose(plan).content).toContain(`:${APP_COPY_HEALTH_GATE_PORT}:`);

      const activeInfra = renderInfra(
        plan,
        testContext({ cloudflare: testCloudflare(), loadBalancerHealthGate: "active" }),
      );
      const activeMain = activeInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      expect(activeMain).toMatch(new RegExp(`health_port\\s+=\\s+${APP_COPY_HEALTH_GATE_PORT}`));
    }
  });
});
