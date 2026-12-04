import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { accessHostnames, markContents, parseMarks } from "../../cloudflare-move/marks";
import { sharedDesired, zeroTrustAuthDomain } from "../../provision/shared-cloudflare";
import { accessTokenPermissions, CLOUDFLARE_ACCESS_PERMISSIONS } from "../../provision/zero-trust";
import { siteRulesDesired } from "./rules";

function workersPlan(accessEmails?: string[]) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "docs-staging", port: 3000, healthPath: "/health", env: [] },
    environment: { name: "staging" },
    target: {
      provider: "cloudflare-workers",
      mode: "workers-assets",
      worker: "docs-staging",
      render: "static",
      notFound: "single-page-application",
      site: { tool: "none", outputDir: "public" },
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: {
      provider: "cloudflare",
      domain: "staging.example.com",
      zone: "example.com",
      proxied: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {
      ...(accessEmails === undefined ? {} : { cloudflareAccess: { allowedEmails: accessEmails } }),
    },
  });
}

describe("Cloudflare Access shared desired plan (055)", () => {
  it("requests Zero Trust org and one-time PIN IdP for Workers with security.cloudflareAccess", () => {
    const plan = workersPlan(["alice@example.com"]);
    const desired = siteRulesDesired(plan, "example.com");
    expect(desired.access).toEqual({
      authDomain: zeroTrustAuthDomain("example.com"),
      oneTimePin: true,
    });
    expect(sharedDesired(plan, "example.com").access).toEqual(desired.access);
  });

  it("omits Access from shared desired plan when security.cloudflareAccess is absent", () => {
    const plan = workersPlan();
    expect(siteRulesDesired(plan, "example.com").access).toBeUndefined();
    expect(sharedDesired(plan, "example.com").access).toBeUndefined();
  });

  it("requests Zero Trust org and one-time PIN IdP for a proxied server with security.cloudflareAccess", () => {
    const serverPlan = DeployPlanSchema.parse({
      schemaVersion: 1,
      createdAt: "2026-10-11T12:00:00.000Z",
      updatedAt: "2026-10-11T12:00:00.000Z",
      app: { name: "shop-staging", port: 3000, healthPath: "/health", env: [] },
      environment: { name: "staging" },
      target: {
        provider: "hetzner",
        mode: "vps-compose",
        location: "nbg1",
        serverType: "cx23",
        backups: true,
      },
      services: [],
      externalServices: [],
      cost: {
        monthly: { amount: 7.09, currency: "EUR" },
        breakdown: [{ item: "server", monthly: { amount: 7.09, currency: "EUR" } }],
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-06-15T00:00:00.000Z",
      },
      codeChanges: [],
      infra: {},
      dns: {
        provider: "cloudflare",
        domain: "staging.example.com",
        zone: "example.com",
        proxied: true,
      },
      cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
      security: {
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    expect(sharedDesired(serverPlan, "example.com").access).toEqual({
      authDomain: zeroTrustAuthDomain("example.com"),
      oneTimePin: true,
    });
  });

  it("includes security.cloudflareAccess hostnames in Cloudflare move marks (kind: app and app-health) and round-trips", () => {
    const plan = workersPlan(["alice@example.com"]);
    const hostnames = accessHostnames(plan, "example.com");
    expect(hostnames).toEqual([
      { hostname: "staging.example.com", kind: "app" },
      { hostname: "staging.example.com/health", kind: "app-health" },
    ]);

    const mark = {
      app: "docs",
      envs: ["staging"],
      hosts: ["staging.example.com"],
      sites: [{ worker: "docs-staging", domains: ["staging.example.com"] }],
      access: [
        { hostname: "staging.example.com", kind: "app" as const, environment: "staging" },
        {
          hostname: "staging.example.com/health",
          kind: "app-health" as const,
          environment: "staging",
        },
      ],
    };
    const contents = markContents(mark);
    const parsed = parseMarks(
      contents.map((content, idx) => ({
        id: `txt-${idx}`,
        type: "TXT",
        name: "_opscrew-move.docs-12345678.example.com",
        content,
        ttl: 1,
        proxied: false,
      })),
    );
    expect(parsed.damaged).toEqual([]);
    expect(parsed.marks[0]?.mark.access).toEqual(mark.access);
  });

  it("lists both standalone Cloudflare Access token permissions", () => {
    const perms = accessTokenPermissions();
    for (const perm of CLOUDFLARE_ACCESS_PERMISSIONS) {
      expect(perms).toContain(perm);
    }
    expect(perms).toContain("Access: Apps and Policies");
    expect(perms).toContain("Access: Organizations, Identity Providers, and Groups");
  });
});
