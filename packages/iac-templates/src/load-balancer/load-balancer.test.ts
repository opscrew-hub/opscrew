// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL and shell interpolation snippets in assertions.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { APP_SERVER, type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { renderInfra } from "../infra";
import { renderCaddyfile, renderCompose, renderServerCompose } from "../runtime";
import { fakeBin, runSh, shWorks } from "../workflow/__fixtures__/sh";
import {
  copyServerSwitchCommands,
  proxyHosts,
  switchCommands,
  writeEnvKeepingExisting,
} from "../workflow/switch";
import {
  allocateLoadBalancerPrivateIps,
  effectiveLoadBalancerStage,
  loadBalancerCutoverPlan,
  loadBalancerPrivateBind,
  managedLoadBalancerActive,
  managedLoadBalancerCost,
  renderManagedLoadBalancerFiles,
} from "./index";

const WG_KEY = (n: number) => `${String(n).repeat(42)}A=`;

function scaledPlan(
  provider: CloudProvider,
  lb: {
    kind: "edge" | "provider";
    policy?: "round_robin" | "least_conn" | "ip_hash";
    size?: string;
    healthCheckIntervalSeconds?: number;
  },
  deploymentLb?: {
    id: string;
    stage: "prepare" | "active" | "rollback";
    size?: string;
    policy?: "round_robin" | "least_conn" | "ip_hash";
  },
) {
  const base = testPlan({ domain: "shop.example.com" });
  const sample = cloudProvider(provider).samples;
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: sample.location,
    serverType: sample.serverType,
    backups: true,
    edge: "caddy" as const,
  };
  const copyTarget = {
    provider,
    mode: "vps-compose" as const,
    location: sample.location,
    serverType: sample.serverType,
    backups: false,
  };
  return DeployPlanSchema.parse({
    ...base,
    target,
    security: {
      ...base.security,
      httpAllowedFrom:
        provider === "hetzner" && lb.kind === "provider" ? "any" : base.security.httpAllowedFrom,
    },
    app: { ...base.app, healthPath: "/api/health", servers: ["web2"] },
    servers: [{ name: "web2", target: copyTarget }],
    scaling: { loadBalancer: lb },
    deployment: {
      ...base.deployment,
      ...(deploymentLb !== undefined ? { loadBalancer: deploymentLb } : {}),
    },
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
      ],
    },
  });
}

describe("Feature 058 Wave A: managed cloud load balancers (Hetzner & DigitalOcean)", () => {
  it("computes dated published per-size costs from static-prices.ts and refuses unknown sizes", () => {
    expect(managedLoadBalancerCost(scaledPlan("hetzner", { kind: "edge" }))).toBeUndefined();

    const hetznerDefault = managedLoadBalancerCost(scaledPlan("hetzner", { kind: "provider" }));
    expect(hetznerDefault).toMatchObject({
      kind: "provider",
      providerName: "Hetzner Cloud",
      size: "lb11",
      monthlyAmount: 7.49,
      currency: "EUR",
      pricesAsOf: "2026-12-30T00:00:00.000Z",
    });
    expect(hetznerDefault?.note).not.toContain("live provider pricing");

    const hetzner21 = managedLoadBalancerCost(
      scaledPlan("hetzner", { kind: "provider", size: "lb21" }),
    );
    expect(hetzner21?.monthlyAmount).toBe(21.49);

    const hetzner31 = managedLoadBalancerCost(
      scaledPlan("hetzner", { kind: "provider", size: "lb31" }),
    );
    expect(hetzner31?.monthlyAmount).toBe(42.99);

    const doCost = managedLoadBalancerCost(
      scaledPlan("digitalocean", { kind: "provider", size: "2" }),
    );
    expect(doCost).toMatchObject({
      kind: "provider",
      providerName: "DigitalOcean",
      size: "2",
      monthlyAmount: 24,
      currency: "USD",
    });

    const badSizePlan = {
      ...scaledPlan("hetzner", { kind: "provider" }),
      scaling: {
        loadBalancer: { kind: "provider" as const, policy: "round_robin" as const, size: "lb99" },
      },
    };
    expect(() => managedLoadBalancerCost(badSizePlan)).toThrow(
      /does not offer managed load balancer size "lb99"/,
    );
  });

  it("defaults to prepare when no load balancer exists yet, keeping DNS and edge balancing on the front server", () => {
    const plan = scaledPlan("hetzner", { kind: "provider", policy: "least_conn" });
    expect(effectiveLoadBalancerStage(plan)).toBe("prepare");
    expect(managedLoadBalancerActive(plan)).toBe(false);

    const ctx = testContext({ cloudflare: testCloudflare() });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(main).toContain('module "load_balancer"');
    expect(main).toContain('source = "../modules/hetzner-load-balancer"');
    // DNS stays on the front server during default prepare stage.
    expect(main).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
    expect(main).not.toContain("module.load_balancer.load_balancer_ipv4");

    // Front server keeps balancing across web2 during prepare.
    const caddy = renderCaddyfile(plan, ctx).content;
    expect(caddy).toContain("10.200.4.2:18090");
  });

  it("cuts over DNS and retires front-server edge balancing in active stage, and reverses cleanly in rollback and edge", () => {
    const activePlan = scaledPlan(
      "hetzner",
      { kind: "provider", policy: "least_conn", size: "lb21" },
      { id: "77", stage: "active", size: "lb21", policy: "least_conn" },
    );
    expect(effectiveLoadBalancerStage(activePlan)).toBe("active");
    expect(managedLoadBalancerActive(activePlan)).toBe(true);

    const ctx = testContext({ cloudflare: testCloudflare() });
    const activeMain =
      renderInfra(activePlan, ctx).find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(activeMain).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
    expect(activeMain).toMatch(/ipv6\s+=\s+module\.load_balancer\.load_balancer_ipv6/);
    expect(renderCaddyfile(activePlan, ctx).content).not.toContain("10.200.4.2:18090");

    // Switching back to kind: "edge" while deployment.loadBalancer is active defaults to "rollback":
    // keeps module.load_balancer alive in Terraform while restoring DNS and front-server balancing,
    // AND drops the private :18090 bind from Compose so the rollback deploy unbinds it before "edge" destroys the network.
    const rollbackPlan = scaledPlan(
      "hetzner",
      { kind: "edge", policy: "least_conn" },
      { id: "77", stage: "active", size: "lb21", policy: "least_conn" },
    );
    expect(effectiveLoadBalancerStage(rollbackPlan)).toBe("rollback");
    const rollbackMain =
      renderInfra(rollbackPlan, ctx).find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(rollbackMain).toContain('module "load_balancer"');
    expect(rollbackMain).toMatch(/load_balancer_type\s+=\s+"lb21"/);
    expect(rollbackMain).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
    expect(renderCaddyfile(rollbackPlan, ctx).content).toContain("10.200.4.2:18090");
    const rollbackAppCompose = parseYaml(renderCompose(rollbackPlan).content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(rollbackAppCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toBeUndefined();
    const rollbackCopyCompose = parseYaml(renderServerCompose(rollbackPlan, "web2").content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(rollbackCopyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
    ]);

    // Step 2 ("edge"): omits module.load_balancer so Terraform deletes it.
    const edgeMain =
      renderInfra(rollbackPlan, { ...ctx, loadBalancerStage: "edge" }).find((f) =>
        f.path.endsWith("/main.tf"),
      )?.content ?? "";
    expect(edgeMain).not.toContain('module "load_balancer"');
    expect(edgeMain).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
  });

  it("terminates TLS at the Hetzner LB via uploaded origin cert data source (no key in roots), preserves stable private IPs, and checks app interface before recreating app-proxy", () => {
    const plan = scaledPlan("hetzner", { kind: "provider", policy: "least_conn", size: "lb11" });
    const ctx = testContext({ cloudflare: testCloudflare() });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const lbMain =
      infra.find((f) => f.path.endsWith("/hetzner-load-balancer/main.tf"))?.content ?? "";

    // Rendered roots NEVER hold a private key; Hetzner looks up the uploaded origin cert by data source.
    for (const file of infra) {
      expect(file.content).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|private_key/);
    }
    expect(lbMain).toContain('data "hcloud_certificate" "app"');
    expect(lbMain).not.toContain("hcloud_managed_certificate");
    expect(lbMain).toContain("certificates  = [data.hcloud_certificate.app.id]");
    expect(lbMain).toContain('protocol         = "https"');
    expect(lbMain).toContain("destination_port = var.target_port");
    expect(lbMain).toContain("redirect_http = false");
    expect(lbMain).toContain("use_private_ip   = true");
    expect(lbMain).toContain('protocol = "http"');
    expect(lbMain).toContain("port     = coalesce(var.health_port, var.target_port)");
    expect(lbMain).toContain("path         = var.health_path");
    expect(lbMain).toContain("tls          = false");

    // Root passes certificate_name, target_port = 18090, health_path = "/api/health", domains, and private IPs for BOTH app and web2.
    expect(main).toMatch(/certificate_name\s+=\s+"shop-lb-origin"/);
    expect(main).toMatch(new RegExp(`target_port\\s+=\\s+${APP_COPY_PROXY_PORT}`));
    expect(main).toMatch(/health_path\s+=\s+"\/api\/health"/);
    expect(main).toMatch(/domains\s+=\s+\["shop\.example\.com"\]/);
    expect(main).toContain(
      '"app" = { server_id = tonumber(module.server.server_id), private_ip = "10.10.1.10" }',
    );
    expect(main).toContain(
      '"web2" = { server_id = tonumber(module.server_web2.server_id), private_ip = "10.10.1.11" }',
    );
    expect(main).toMatch(/web\s+=\s+false/);

    // Stable private IP allocation: removing a middle copy (`web2`) NEVER renumbers `web3`!
    const copyServer = plan.servers?.[0];
    if (copyServer === undefined) throw new Error("expected web2 copy server");
    const afterRemoveMiddle = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["web3"] },
      servers: [{ name: "web3", target: copyServer.target }],
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
          { name: "web3", address: "10.200.4.3", port: 51820, publicKey: WG_KEY(3) },
        ],
      },
      deployment: {
        ...plan.deployment,
        loadBalancer: {
          id: "42",
          stage: "active",
          serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11", web3: "10.10.1.12" },
        },
      },
    });
    expect(allocateLoadBalancerPrivateIps(afterRemoveMiddle)).toEqual({
      app: "10.10.1.10",
      web3: "10.10.1.12",
    });

    // Every web target (front server `app` AND copy `web2`) publishes app-proxy on port 18090 matching the LB target_port.
    const appCompose = parseYaml(renderCompose(plan).content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(appCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.10.1.10:${APP_COPY_PROXY_PORT}:80`,
    ]);

    const copyCompose = parseYaml(renderServerCompose(plan, "web2").content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(copyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
      `10.10.1.11:${APP_COPY_PROXY_PORT}:80`,
    ]);

    // Front server deploy checks 10.10.1.10 is up on a host interface BEFORE recreating app-proxy!
    const appSwitch = switchCommands(plan, []).join("\n");
    const checkPos = appSwitch.indexOf("ip -4 -o addr show");
    const upPos = appSwitch.indexOf("docker compose up -d --no-deps app-proxy");
    expect(checkPos).toBeGreaterThan(-1);
    expect(upPos).toBeGreaterThan(checkPos);

    // Copy deploy registers app-proxy with health path `/api/health` and without restrictive --host so LB health checks pass on the copy.
    expect(proxyHosts(plan, undefined)).toBe("");
    const copySwitch = copyServerSwitchCommands(plan, "web2").join("\n");
    expect(copySwitch).toContain("--health-check-path '/api/health'");
    expect(copySwitch).toContain(`10.200.4.2:${APP_COPY_PROXY_PORT}/api/health`);
  });

  it("terminates TLS at the DigitalOcean LB directly by certificate_name (no data source, no port-80 redirect), restricts port 443 to Cloudflare CIDRs via firewall, and preserves OPSCREW_PRIVATE_IPV4 across deploys, moves, and rotations", () => {
    const cfRanges = ["173.245.48.0/20", "2400:cb00::/32"];
    const plan = scaledPlan("digitalocean", { kind: "provider", policy: "round_robin", size: "1" });
    const ctx = testContext({ cloudflare: testCloudflare(), cloudflareRanges: cfRanges });
    const infra = renderInfra(plan, ctx);
    const main = infra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const varsTf = infra.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      infra.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    ) as { http_allowed_cidrs?: string[]; lb_probe_cidrs?: string[] };
    const lbMain =
      infra.find((f) => f.path.endsWith("/digitalocean-load-balancer/main.tf"))?.content ?? "";
    const dropletMain =
      infra.find((f) => f.path.endsWith("/digitalocean-droplet/main.tf"))?.content ?? "";

    // Rendered roots NEVER hold a private key; DigitalOcean passes certificate_name directly (no data source),
    // drops redirect_http_to_https, filters public 443 to IPv4 CIDRs only (DO rejects IPv6 in firewall.allow),
    // and in prepare stage includes var.lb_probe_cidrs (TF_VAR_lb_probe_cidrs, default []) so Run 2's probe works.
    for (const file of infra) {
      expect(file.content).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|private_key/);
    }
    expect(lbMain).not.toContain('data "digitalocean_certificate"');
    expect(lbMain).not.toContain('resource "digitalocean_certificate"');
    expect(lbMain).not.toContain("redirect_http_to_https");
    expect(lbMain).toContain("certificate_name = var.certificate_name");
    expect(lbMain).toContain('dynamic "firewall"');
    expect(lbMain).toContain('!strcontains(cidr, ":")');
    expect(lbMain).toContain('allow_any = contains(var.allowed_cidrs, "0.0.0.0/0")');
    expect(lbMain).toContain('allow = [for cidr in local.restricted_cidrs : "cidr:${cidr}"]');
    expect(lbMain).toContain("target_port      = var.target_port");
    expect(lbMain).toContain('target_protocol  = "http"');
    expect(lbMain).toContain('protocol                 = "http"');
    expect(lbMain).toContain(
      "port                     = coalesce(var.health_port, var.target_port)",
    );
    expect(lbMain).toContain("path                     = var.health_path");
    expect(main).toMatch(
      /allowed_cidrs\s+=\s+concat\(var\.http_allowed_cidrs,\s+var\.lb_probe_cidrs\)/,
    );
    expect(varsTf).toContain('variable "lb_probe_cidrs"');
    expect(tfvars.http_allowed_cidrs).toEqual(cfRanges);
    expect(tfvars.lb_probe_cidrs).toBeUndefined();

    // Droplet firewall opens ONLY TCP 18090 to source_load_balancer_uids; copy stays web = false.
    expect(dropletMain).toContain('for_each = length(var.load_balancer_uids) > 0 ? ["18090"] : []');
    expect(dropletMain).toContain("source_load_balancer_uids = var.load_balancer_uids");
    expect(main).toMatch(/certificate_name\s+=\s+"shop-lb-origin"/);
    expect(main).toMatch(/load_balancer_uids\s+=\s+\[module\.load_balancer\.load_balancer_id\]/);
    expect(main).toMatch(/web\s+=\s+false/);
    expect(main).toMatch(new RegExp(`target_port\\s+=\\s+${APP_COPY_PROXY_PORT}`));
    expect(main).toMatch(/health_path\s+=\s+"\/api\/health"/);
    expect(main).toMatch(/domains\s+=\s+\["shop\.example\.com"\]/);

    // Both `app` and `web2` bind app-proxy:18090 on OPSCREW_PRIVATE_IPV4 (never 0.0.0.0).
    const appBind = loadBalancerPrivateBind(plan, APP_SERVER);
    expect(appBind).toMatchObject({ port: APP_COPY_PROXY_PORT, deterministic: false });
    const appCompose = parseYaml(renderCompose(plan).content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(appCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `${appBind?.bindAddress}:${APP_COPY_PROXY_PORT}:80`,
    ]);
    const copyCompose = parseYaml(renderServerCompose(plan, "web2").content) as {
      services: Record<string, { ports?: string[] }>;
    };
    expect(copyCompose.services[APP_KAMAL_PROXY_SERVICE]?.ports).toEqual([
      `10.200.4.2:${APP_COPY_PROXY_PORT}:80`,
      `${appBind?.bindAddress}:${APP_COPY_PROXY_PORT}:80`,
    ]);

    // Deploy script reads DigitalOcean metadata 169.254.169.254 (no awk) and writes OPSCREW_PRIVATE_IPV4 into .env.
    const copySwitch = copyServerSwitchCommands(plan, "web2").join("\n");
    expect(copySwitch).toContain(
      "http://169.254.169.254/metadata/v1/interfaces/private/0/ipv4/address",
    );
    expect(copySwitch).not.toContain("awk");
    expect(copySwitch).toContain("--health-check-path '/api/health'");
    expect(proxyHosts(plan, undefined)).toBe("");

    // Real shell check: metadata lookup persists OPSCREW_PRIVATE_IPV4 into .env so a subsequent
    // plain `docker compose ps` (without OPSCREW_PRIVATE_IPV4 exported in the shell) succeeds!
    if (shWorks()) {
      const work = mkdtempSync(join(tmpdir(), "opscrew-do-lb-env-"));
      try {
        fakeBin(work, {
          curl: [
            "#!/bin/sh",
            'case "$*" in *169.254.169.254/metadata/v1/interfaces/private/0/ipv4/address*) printf "10.114.0.5"; exit 0 ;; esac',
            "exit 0",
          ].join("\n"),
          ip: [
            "#!/bin/sh",
            'printf "3: eth1    inet 10.114.0.5/20 brd 10.114.15.255 scope global eth1\\n"',
          ].join("\n"),
          docker: [
            "#!/bin/sh",
            'if [ "${1:-}" = compose ] && [ "${2:-}" = ps ]; then',
            '  if ! grep -qxF "OPSCREW_PRIVATE_IPV4=10.114.0.5" .env 2>/dev/null; then',
            '    echo "error: OPSCREW_PRIVATE_IPV4 is not set in .env" >&2; exit 1',
            "  fi",
            '  echo "NAME STATUS"; exit 0',
            "fi",
            "exit 0",
          ].join("\n"),
        });
        const allLines = copyServerSwitchCommands(plan, "web2");
        const startIdx = allLines.findIndex((l) => l.includes("169.254.169.254"));
        const endIdx = allLines.findIndex(
          (l, i) => i > startIdx && l.includes("mv .env.lb.tmp .env"),
        );
        expect(startIdx).toBeGreaterThan(-1);
        expect(endIdx).toBeGreaterThan(startIdx);

        const res = runSh(
          [
            "set -eu",
            'cd "$WORK"',
            'printf "APP_IMAGE=ghcr.io/acme/shop@sha256:0000\\nOPSCREW_DEPLOY_UID=1000\\nOPSCREW_DEPLOY_GID=1000\\n" > .env',
            ...allLines.slice(startIdx, endIdx + 1),
            // Simulate a deploy/moveWaiting/rotate .env rewrite (with OPSCREW_PRIVATE_IPV4 unset in shell):
            "unset OPSCREW_PRIVATE_IPV4",
            'APP_IMAGE="ghcr.io/acme/shop@sha256:1111"',
            writeEnvKeepingExisting(),
            "docker compose ps",
            'APP_IMAGE="ghcr.io/acme/shop@sha256:2222"',
            writeEnvKeepingExisting({ withPrivateIpv4: true }),
            "docker compose ps",
          ],
          [],
          { WORK: work },
        );
        expect(res.status, res.output).toBe(0);
        const envText = readFileSync(join(work, ".env"), "utf8");
        expect(envText).toContain("APP_IMAGE=ghcr.io/acme/shop@sha256:2222");
        expect(envText).toContain("OPSCREW_PRIVATE_IPV4=10.114.0.5");
        expect(envText).toContain("OPSCREW_DEPLOY_UID=1000");
        expect(envText).toContain("OPSCREW_DEPLOY_GID=1000");
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }

    // moveWaiting in switchCommands also preserves OPSCREW_PRIVATE_IPV4 on DigitalOcean managed LB plans.
    const appSwitch = switchCommands(plan, []).join("\n");
    const moveStart = appSwitch.indexOf("docker compose up --no-start --no-deps app");
    const moveEnd = appSwitch.indexOf("waiting $APP_IMAGE", moveStart);
    expect(moveStart).toBeGreaterThan(-1);
    expect(moveEnd).toBeGreaterThan(moveStart);
    expect(appSwitch.slice(moveStart, moveEnd)).toContain("OPSCREW_PRIVATE_IPV4");

    // Active DigitalOcean LB disables AAAA (DO LB is IPv4-only) and drops var.lb_probe_cidrs.
    const activeInfra = renderInfra(plan, { ...ctx, loadBalancerStage: "active" });
    const activeMain = activeInfra.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const activeVars = activeInfra.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    expect(activeMain).toMatch(/ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/);
    expect(activeMain).toMatch(/ipv6_record\s+=\s+false/);
    expect(activeMain).toMatch(/allowed_cidrs\s+=\s+var\.http_allowed_cidrs/);
    expect(activeMain).not.toContain("lb_probe_cidrs");
    expect(activeVars).not.toContain("lb_probe_cidrs");
  });

  it("renders vendored LB modules only when a managed LB is present and returns ordered cutover steps", () => {
    expect(renderManagedLoadBalancerFiles(scaledPlan("hetzner", { kind: "edge" }))).toEqual([]);
    const files = renderManagedLoadBalancerFiles(scaledPlan("hetzner", { kind: "provider" }));
    expect(files.map((f) => f.path)).toEqual([
      "opscrew/infra/modules/hetzner-load-balancer/main.tf",
      "opscrew/infra/modules/hetzner-load-balancer/outputs.tf",
      "opscrew/infra/modules/hetzner-load-balancer/variables.tf",
      "opscrew/infra/modules/hetzner-load-balancer/versions.tf",
    ]);

    expect(loadBalancerCutoverPlan("to-managed").map((s) => s.stage)).toEqual([
      "prepare",
      "active",
    ]);
    expect(loadBalancerCutoverPlan("to-edge").map((s) => s.stage)).toEqual(["rollback", "edge"]);
  });
});

const tofuBin = process.env.OPSCREW_TOFU_BIN ?? findExecutable("tofu");
const NETWORK_ERROR =
  /failed to query available provider packages|dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|network is unreachable|TLS handshake|context deadline exceeded|could not connect/i;

describe.skipIf(!tofuBin)(
  "Feature 058 Wave A: tofu validate on every provider's rendered load balancer root",
  () => {
    for (const provider of CLOUD_PROVIDERS.filter(
      (p) => p.terraform.loadBalancerModule !== undefined,
    ).map((p) => p.id as CloudProvider)) {
      for (const stage of ["prepare", "active", "rollback"] as const) {
        it(`validates ${provider} root at stage "${stage}" with tofu validate & fmt`, {
          timeout: 120_000,
        }, async (test) => {
          const size = CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === provider)?.loadBalancer
            ?.defaultSize;
          const plan = scaledPlan(
            provider,
            stage === "rollback"
              ? { kind: "edge", policy: "least_conn" }
              : {
                  kind: "provider",
                  policy: "least_conn",
                  size,
                },
            stage === "prepare"
              ? undefined
              : {
                  id: "8801",
                  stage: stage === "rollback" ? "active" : stage,
                  size,
                  policy: "least_conn",
                },
          );
          // The servers a balancer of an app's own network left there, as the prepare run records.
          const network = cloudProvider(provider).terraform.loadBalancerModule;
          const ips = network?.network === undefined ? undefined : network.privateNetwork;
          if (stage !== "prepare" && ips !== undefined) {
            plan.deployment.privateNetwork = {
              provider,
              servers: { [APP_SERVER]: ips.serverIp(0), web2: ips.serverIp(1) },
            };
          }
          const ctx = testContext({
            cloudflare: testCloudflare(),
            cloudflareRanges: ["173.245.48.0/20", "2400:cb00::/32"],
            loadBalancerStage: stage,
          });
          const files = renderInfra(plan, ctx);
          const root = await mkdtemp(join(tmpdir(), `opscrew-lb-validate-${provider}-${stage}-`));
          try {
            for (const file of files) {
              const target = join(root, file.path);
              await mkdir(dirname(target), { recursive: true });
              await writeFile(target, file.content);
            }
            const main = files.find(
              (f) => f.path.endsWith("/main.tf") && !f.path.includes("/modules/"),
            );
            const cwd = join(root, dirname(main?.path ?? ""));
            const runner = new NodeCommandRunner();
            const init = await runner.run(
              tofuBin as string,
              ["init", "-backend=false", "-input=false", "-no-color"],
              { cwd },
            );
            if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) {
              test.skip(`tofu could not download providers: ${init.stderr.split("\n")[0]}`);
            }
            expect(init.exitCode, init.stdout + init.stderr).toBe(0);
            const validate = await runner.run(tofuBin as string, ["validate", "-no-color"], {
              cwd,
            });
            expect(validate.exitCode, validate.stdout + validate.stderr).toBe(0);
            const fmt = await runner.run(
              tofuBin as string,
              ["fmt", "-check", "-diff", "-recursive", "-no-color", ".."],
              { cwd },
            );
            expect(fmt.exitCode, fmt.stdout + fmt.stderr).toBe(0);
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        });
      }
    }
  },
);
