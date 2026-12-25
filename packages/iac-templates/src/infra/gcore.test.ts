import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderInfra } from "./index";

function baseCtx() {
  return {
    opscrewVersion: "0.2.12",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey test@opscrew",
    cloudflareRanges: ["173.245.48.0/20"],
  };
}

function makeGcorePlan(opts: {
  dnsProvider?: "gcore" | "none";
  edge?: "gcore" | undefined;
  domain?: string;
  zone?: string;
  proxied?: boolean;
  www?: boolean;
}) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
    },
    dns: {
      provider: opts.dnsProvider ?? "gcore",
      ...(opts.edge === undefined ? {} : { edge: opts.edge }),
      domain: opts.domain ?? "app.example.com",
      zone: opts.zone ?? "example.com",
      proxied: opts.proxied ?? true,
      www: opts.www ?? true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { httpAllowedFrom: "edge", wafCustomRules: true },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 4.5, currency: "EUR" },
      breakdown: [{ item: "Hetzner cx23", monthly: { amount: 4.5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-11-26T00:00:00.000Z",
    },
  });
}

describe("Gcore infrastructure rendering (036 PR 3)", () => {
  it("renders gcore provider, gcore-edge vendored module, open dynamic-ips firewall, and zero static_request_headers", () => {
    const files = renderInfra(makeGcorePlan({ dnsProvider: "gcore" }), baseCtx());
    const byPath = (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.content ?? "";

    const versions = byPath("/versions.tf");
    expect(versions).toContain('source  = "G-Core/gcore"');
    expect(versions).toContain('version = "~> 0.37.2"');
    expect(versions).not.toContain("cloudflare/cloudflare");

    const main = byPath("/main.tf");
    expect(main).toContain('provider "gcore" {}');
    expect(main).toContain('module "edge"');
    expect(main).toContain('source = "../modules/gcore-edge"');
    expect(main).toContain("manage_dns");
    expect(main).toContain("= true");

    const outputs = byPath("/outputs.tf");
    expect(outputs).toContain('output "gcore_cdn_resource_id"');
    expect(outputs).toContain("value = module.edge.url");

    const tfvars = JSON.parse(byPath("/terraform.tfvars.json")) as Record<string, unknown>;
    expect(tfvars.gcore_dns_zone).toBe("example.com");
    expect(tfvars.gcore_origin_group_name).toBe("opscrew-shop");
    expect(tfvars.gcore_waf_custom_rules).toBe(true);
    expect(tfvars.http_allowed_cidrs).toEqual(["0.0.0.0/0", "::/0"]);

    const moduleMain = byPath("modules/gcore-edge/main.tf");
    expect(moduleMain).toContain('data "gcore_cdn_client" "this"');
    expect(moduleMain).toContain('resource "gcore_cdn_origingroup" "this"');
    expect(moduleMain).toContain('resource "gcore_cdn_sslcert" "this"');
    expect(moduleMain).toContain('resource "gcore_cdn_resource" "this"');
    expect(moduleMain).toContain("ssl_enabled         = true");
    expect(moduleMain).toContain('resource "gcore_cdn_rule" "block_probes"');
    expect(moduleMain).toContain("force_return {");
    expect(moduleMain).toContain(`content = "\${data.gcore_cdn_client.this[0].cname}."`);
    expect(moduleMain).not.toContain(`content = "\${gcore_cdn_resource.this[0].cname}."`);
    expect(moduleMain).toContain("ignore_changes = [options[0].static_request_headers]");
    expect(moduleMain).not.toMatch(/static_request_headers\s*\{/);
    expect(moduleMain).not.toContain("X-OpsCrew-Origin-Token");
  });

  it("uses looked-up ctx.edge.dnsZoneName for subdomains when plan.dns.zone is omitted", () => {
    const plan = DeployPlanSchema.parse({
      ...makeGcorePlan({ dnsProvider: "gcore", domain: "app.example.com" }),
      dns: { provider: "gcore", domain: "app.example.com", proxied: true, www: false },
    });
    const files = renderInfra(plan, { ...baseCtx(), edge: { dnsZoneName: "example.com" } });
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    ) as Record<string, unknown>;
    expect(tfvars.gcore_dns_zone).toBe("example.com");
  });

  it("supports external DNS + Gcore edge (dns.provider: none, dns.edge: gcore) with manage_dns = false", () => {
    const files = renderInfra(
      makeGcorePlan({ dnsProvider: "none", edge: "gcore", domain: "example.com" }),
      baseCtx(),
    );
    const byPath = (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.content ?? "";

    expect(byPath("/versions.tf")).not.toContain("cloudflare/cloudflare");
    expect(byPath("/versions.tf")).toContain("G-Core/gcore");
    expect(byPath("/main.tf")).toContain('module "edge"');
    expect(byPath("/main.tf")).toContain("manage_dns");
    expect(byPath("/main.tf")).toContain("= false");

    const tfvars = JSON.parse(byPath("/terraform.tfvars.json")) as Record<string, unknown>;
    expect(tfvars.gcore_proxied).toBe(true);
    expect(tfvars.gcore_dns_zone).toBeUndefined();
    expect(tfvars.http_allowed_cidrs).toEqual(["0.0.0.0/0", "::/0"]);
  });

  it.each([
    ["bunny", "gcore", "module.edge.cdn_cname_target"],
    ["gcore", "bunny", "module.edge.pullzone_hostname"],
  ] as const)(
    "points a name in %s's DNS at %s's edge, at the apex too (#607)",
    (dns, edge, target) => {
      const base = makeGcorePlan({ domain: "example.com" });
      const plan = DeployPlanSchema.parse({ ...base, dns: { ...base.dns, provider: dns, edge } });
      const files = renderInfra(plan, {
        ...baseCtx(),
        edge: { dnsZoneId: 4321, dnsZoneName: "example.com" },
      });
      const main = files.find((f) => f.path.endsWith("/main.tf") && !f.path.includes("modules"));
      expect(main?.content).toMatch(
        new RegExp(`edge_cname_target\\s+= ${target.replaceAll(".", "\\.")}`),
      );
      expect(main?.content).toMatch(/split_dns\s+= true/);
      // Bunny.net asks for its certificate only once the names point at it.
      expect(main?.content.includes("certificate_later")).toBe(edge === "bunny");
    },
  );
});
