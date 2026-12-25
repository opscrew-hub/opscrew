import { sha256Hex } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderInfra } from "./index";

/** A server app's plan with `dns`, as the edge tests of this folder have it. */
function planWith(dns: Record<string, unknown>, deployment: Record<string, unknown> = {}) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
    },
    dns: { domain: "app.example.com", zone: "example.com", proxied: true, www: true, ...dns },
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
      asOf: "2026-12-25T00:00:00.000Z",
    },
    deployment,
  });
}

function rootOf(plan: ReturnType<typeof planWith>) {
  const split = plan.dns.provider !== "none" && plan.dns.provider !== "dnssrv";
  const files = renderInfra(plan, {
    opscrewVersion: "0.2.17",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey test@opscrew",
    cloudflareRanges: ["173.245.48.0/20"],
    edgeRanges: ["23.235.32.0/20"],
    ...(split ? { edge: { dnsZoneId: 42, dnsZoneName: "example.com" } } : {}),
  }).filter((file) => !file.path.includes("/modules/"));
  const named = (end: string) => files.find((file) => file.path.endsWith(end))?.content ?? "";
  return {
    main: named("/main.tf"),
    outputs: named("/outputs.tf"),
    hash: sha256Hex(JSON.stringify(files.map((file) => [file.path, file.content]))),
  };
}

describe("the root of an app deployed behind an edge is what it was before #599 and #607", () => {
  it.each([
    ["bunny", undefined, "39c09b505193c90d454f71a0bb351d3f085cea1373d63255668bcb2ab9669315"],
    ["gcore", undefined, "05d2263551a882ef3851f1b59633451484786c3a579f63e262c52a1dc0d4ae75"],
    ["none", "bunny", "8d4661ebe89490e0d7b479154a1c7503523c7566fb70de393ea1f32524d50208"],
    ["none", "gcore", "e707863a8574db381bb3fa47306a436b9479bcf4ba50043af45203e05c54ff3a"],
    ["bunny", "fastly", "03baa58006de3e170f9156b306ba51e32a7e1576f87837a8484490377e6f5586"],
    ["gcore", "fastly", "905a54e280cdb4d8457666f3d5102731e4cab4971f6caf1f4f9b2b9d0167d423"],
  ] as const)("DNS at %s, edge %s", (provider, edge, hash) => {
    const dns = { provider, ...(edge === undefined ? {} : { edge }) };
    const deployed = { lastApplyAt: "2026-12-25T00:00:00.000Z" };
    expect(rootOf(planWith(dns, deployed)).hash).toBe(hash);
  });

  it("asks Bunny for a new app's certificate only later, wherever its DNS is (#607)", () => {
    for (const dns of [
      { provider: "bunny" },
      { provider: "gcore", edge: "bunny" },
      { provider: "none", edge: "bunny" },
    ]) {
      const { main } = rootOf(planWith(dns, { edgeNames: { edge: "bunny", hostnames: [] } }));
      expect(main).toMatch(/certificate_later\s+= \["app.example.com", "www.app.example.com"\]/);
    }
    expect(rootOf(planWith({ provider: "bunny", edge: "gcore" })).main).not.toContain(
      "certificate_later",
    );
  });
});

describe("an edge's root in front of OpsCrew Managed DNS (#599)", () => {
  const at = "2026-12-25T00:00:00.000Z";

  it("shows what the records need, under the same names for every edge", () => {
    for (const edge of ["bunny", "gcore", "fastly"]) {
      const { outputs, main } = rootOf(planWith({ provider: "dnssrv", edge }));
      expect(outputs).toContain('output "edge_cname_target"');
      expect(main).not.toContain('module "dns"');
    }
    const fastly = rootOf(planWith({ provider: "dnssrv", edge: "fastly" }));
    expect(fastly.outputs).toContain('output "edge_ipv4_targets"');
    expect(fastly.outputs).toContain('output "edge_ipv6_targets"');
    expect(fastly.outputs).toContain('output "edge_tls_validation_records"');
  });

  it("leaves out Fastly's wait for a record that is written after the apply", () => {
    const { main } = rootOf(planWith({ provider: "dnssrv", edge: "fastly" }));
    expect(main).not.toContain("fastly_tls_subscription_validation");
  });

  it("reads Gcore's CNAME target", () => {
    const { main } = rootOf(planWith({ provider: "dnssrv", edge: "gcore" }));
    expect(main).toMatch(/external_dns\s+= true/);
  });

  it("asks Bunny for a certificate only for the names that point at it", () => {
    const dns = { provider: "dnssrv", edge: "bunny" };
    const first = rootOf(planWith(dns)).main;
    expect(first).toMatch(/certificate_later\s+= \["app.example.com", "www.app.example.com"\]/);
    const names = (edge: string, hostnames: string[]) =>
      rootOf(planWith(dns, { edgeNames: { edge, hostnames, at } })).main;
    expect(names("bunny", ["app.example.com"])).toMatch(
      /certificate_later\s+= \["www.app.example.com"\]/,
    );
    expect(names("bunny", ["app.example.com", "www.app.example.com"])).not.toContain(
      "certificate_later",
    );
    // The names of another edge don't count.
    expect(names("gcore", ["app.example.com", "www.app.example.com"])).toBe(first);
  });
});
