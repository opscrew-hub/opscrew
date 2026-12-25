import { describe, expect, it } from "vitest";
import { activeEdgeProvider, DeployPlanSchema } from "./plan";

function basePlan(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
    },
    dns: {
      provider: "dnssrv",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { wafCustomRules: false, httpAllowedFrom: "any" },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 4.5, currency: "EUR" },
      breakdown: [{ item: "Hetzner cx23", monthly: { amount: 4.5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-05T00:00:00.000Z",
    },
    ...overrides,
  };
}

describe('OpsCrew Managed DNS (dns.provider: "dnssrv") (#187)', () => {
  it("accepts dnssrv on cloud VPS, own server, and Portainer with proxied: false, zone, and www", () => {
    const direct = DeployPlanSchema.parse(basePlan());
    expect(direct.dns.provider).toBe("dnssrv");
    expect(direct.dns.proxied).toBe(false);
    expect(direct.dns.www).toBe(true);
    expect(activeEdgeProvider(direct)).toBeUndefined();

    const own = DeployPlanSchema.parse(
      basePlan({
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      }),
    );
    expect(own.dns.provider).toBe("dnssrv");

    const portainer = DeployPlanSchema.parse(
      basePlan({
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          arch: "amd64",
          environmentId: 1,
          redeploy: "updater",
          web: { mode: "caddy" },
        },
      }),
    );
    expect(portainer.dns.provider).toBe("dnssrv");
  });

  it("accepts dnssrv paired with explicit dns.edge (bunny, gcore, fastly) when proxied: true, including default wafCustomRules", () => {
    for (const edge of ["bunny", "gcore", "fastly"] as const) {
      const plan = DeployPlanSchema.parse(
        basePlan({
          dns: {
            provider: "dnssrv",
            edge,
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
            www: false,
          },
          security: { wafCustomRules: true, httpAllowedFrom: "edge" },
        }),
      );
      expect(plan.dns.provider).toBe("dnssrv");
      expect(plan.dns.edge).toBe(edge);
      expect(plan.security.wafCustomRules).toBe(true);
      expect(activeEdgeProvider(plan)).toBe(edge);
    }
  });

  it("accepts a minimal dnssrv plan when security.wafCustomRules uses its default (true)", () => {
    const plan = DeployPlanSchema.parse(basePlan({ security: { httpAllowedFrom: "any" } }));
    expect(plan.dns.provider).toBe("dnssrv");
    expect(plan.security.wafCustomRules).toBe(true);
  });

  it("refuses proxied: true without dns.edge and missing dns.domain", () => {
    const proxiedWithoutEdge = DeployPlanSchema.safeParse(
      basePlan({
        dns: {
          provider: "dnssrv",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: true,
          www: false,
        },
      }),
    );
    expect(proxiedWithoutEdge.success).toBe(false);
    expect(proxiedWithoutEdge.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["dns", "proxied"],
          message: expect.stringContaining('dns.provider is "dnssrv" without dns.edge'),
        }),
      ]),
    );

    const noDomain = DeployPlanSchema.safeParse(
      basePlan({
        dns: { provider: "dnssrv", proxied: false, www: false },
      }),
    );
    expect(noDomain.success).toBe(false);
    expect(noDomain.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["dns", "domain"],
          message: 'is required when dns.provider is "dnssrv"',
        }),
      ]),
    );
  });

  it("refuses Cloudflare-only options (Cloudflare Tunnel, Cloudflare Access), unsupported targets (hosting), and previews until Wave 4", () => {
    const tunnel = DeployPlanSchema.safeParse(
      basePlan({
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
      }),
    );
    expect(tunnel.success).toBe(false);
    expect(tunnel.error?.issues.some((i) => i.path.join(".") === "target.access")).toBe(true);

    const access = DeployPlanSchema.safeParse(
      basePlan({
        security: {
          wafCustomRules: false,
          httpAllowedFrom: "any",
          access: { emails: ["ops@example.com"] },
        },
      }),
    );
    expect(access.success).toBe(false);

    const hosting = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "hosting",
          panel: "cpanel",
          app: "static",
          webRoot: ".",
        },
      }),
    );
    expect(hosting.success).toBe(false);
    expect(hosting.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["dns", "provider"],
          message: expect.stringContaining('not "hosting"'),
        }),
      ]),
    );
  });

  it("accepts PR preview environments on dnssrv (ADR 0026 amendment, #203) and refuses invalid combinations", () => {
    const valid = DeployPlanSchema.parse(
      basePlan({
        app: { name: "shop-preview", port: 3000, healthPath: "/health", env: [] },
        environment: {
          name: "preview",
          previews: { domain: "preview.example.com" },
        },
        dns: { provider: "dnssrv", zone: "example.com", proxied: false, www: false },
        security: { wafCustomRules: false, httpAllowedFrom: "any" },
      }),
    );
    expect(valid.dns.provider).toBe("dnssrv");
    expect(valid.environment?.previews?.domain).toBe("preview.example.com");
    expect(activeEdgeProvider(valid)).toBeUndefined();

    // Refuses httpAllowedFrom: "edge" on DNS-only dnssrv previews
    const edgeHttp = DeployPlanSchema.safeParse(
      basePlan({
        app: { name: "shop-preview", port: 3000, healthPath: "/health", env: [] },
        environment: { name: "preview", previews: { domain: "preview.example.com" } },
        dns: { provider: "dnssrv", zone: "example.com", proxied: false, www: false },
        security: { wafCustomRules: false, httpAllowedFrom: "edge" },
      }),
    );
    expect(edgeHttp.success).toBe(false);
    expect(edgeHttp.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ["security", "httpAllowedFrom"],
          message: expect.stringContaining(
            'must be "any" with OpsCrew Managed DNS (dnssrv) previews',
          ),
        }),
      ]),
    );

    // Refuses proxied: true, dns.edge, dns.www: true, dns.domain, missing dns.zone, and domain outside zone
    const badCases = [
      { dns: { provider: "dnssrv", zone: "example.com", proxied: true, www: false } },
      {
        dns: { provider: "dnssrv", edge: "bunny", zone: "example.com", proxied: true, www: false },
      },
      { dns: { provider: "dnssrv", zone: "example.com", proxied: false, www: true } },
      {
        dns: {
          provider: "dnssrv",
          domain: "preview.example.com",
          zone: "example.com",
          proxied: false,
          www: false,
        },
      },
      { dns: { provider: "dnssrv", proxied: false, www: false } },
      { dns: { provider: "dnssrv", zone: "other.example.net", proxied: false, www: false } },
    ];
    for (const override of badCases) {
      const parsed = DeployPlanSchema.safeParse(
        basePlan({
          app: { name: "shop-preview", port: 3000, healthPath: "/health", env: [] },
          environment: { name: "preview", previews: { domain: "preview.example.com" } },
          security: { wafCustomRules: false, httpAllowedFrom: "any" },
          ...override,
        }),
      );
      expect(parsed.success, JSON.stringify(override)).toBe(false);
    }
  });
});

describe("the names of an edge in front of OpsCrew Managed DNS (#599)", () => {
  const edgeNames = { edge: "bunny", hostnames: ["shop.example.com"] };

  it("records which hostnames the edge's certificate was asked for, and when it was applied", () => {
    const asked = DeployPlanSchema.parse(basePlan({ deployment: { edgeNames } }));
    expect(asked.deployment.edgeNames).toEqual(edgeNames);
    // None points there yet, on DNS that the same infrastructure plan writes (#607).
    const none = { edge: "bunny", hostnames: [] };
    expect(
      DeployPlanSchema.parse(basePlan({ deployment: { edgeNames: none } })).deployment.edgeNames,
    ).toEqual(none);
    const applied = { ...edgeNames, at: "2026-12-25T10:00:00.000Z" };
    expect(
      DeployPlanSchema.parse(basePlan({ deployment: { edgeNames: applied } })).deployment.edgeNames,
    ).toEqual(applied);
    expect(DeployPlanSchema.parse(basePlan()).deployment.edgeNames).toBeUndefined();
  });

  it("names Managed DNS among Fastly's DNS hosts", () => {
    const refused = DeployPlanSchema.safeParse(
      basePlan({
        dns: { provider: "none", edge: "fastly", domain: "shop.example.com", proxied: true },
      }),
    );
    expect(JSON.stringify(refused.error?.issues)).toContain("dnssrv");
  });
});
