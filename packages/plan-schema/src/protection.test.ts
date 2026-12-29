import { describe, expect, it } from "vitest";
import { DeployPlanSchema } from "./plan";

function basePlan(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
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
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    ...overrides,
  };
}

describe("environment protection schema (055)", () => {
  it("accepts security.basicAuth with username + default realm only (no hash in plan.yaml)", () => {
    const plan = DeployPlanSchema.parse(
      basePlan({
        security: {
          basicAuth: { username: "preview" },
        },
      }),
    );
    expect(plan.security.basicAuth).toEqual({
      username: "preview",
      realm: "Restricted",
    });

    // Rejects unknown fields such as passwordHash so hashes never land in plan.yaml.
    const withHash = DeployPlanSchema.safeParse(
      basePlan({
        security: {
          basicAuth: {
            username: "preview",
            passwordHash: "$2b$10$.TtQJ4Jr6isd4Hp.mVfZeuh6Gws4rOQ/vdBczhDx.19NFK0Y84Dle",
          },
        },
      }),
    );
    expect(withHash.success).toBe(false);
  });

  it("refuses unsafe app.healthPath characters when Basic Auth or Cloudflare Access is enabled", () => {
    for (const badPath of ["/health*", "/health;auth_basic", "/health{x}", "/health?ok=1"]) {
      const basic = DeployPlanSchema.safeParse(
        basePlan({
          app: { name: "shop", port: 3000, healthPath: badPath, env: [] },
          security: { basicAuth: { username: "preview" } },
        }),
      );
      expect(basic.success, `basicAuth should reject ${badPath}`).toBe(false);

      const access = DeployPlanSchema.safeParse(
        basePlan({
          app: { name: "shop", port: 3000, healthPath: badPath, env: [] },
          security: {
            httpAllowedFrom: "edge",
            cloudflareAccess: { allowedEmails: ["alice@example.com"] },
          },
        }),
      );
      expect(access.success, `cloudflareAccess should reject ${badPath}`).toBe(false);
    }
  });

  it("refuses security.basicAuth on Cloudflare Workers and points to security.cloudflareAccess", () => {
    const result = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          site: { tool: "none", outputDir: "public" },
        },
        security: { basicAuth: { username: "preview" } },
      }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("security.cloudflareAccess");
    }
  });

  it("accepts security.cloudflareAccess on Workers (workersDev/previewUrls off) and proxied servers with httpAllowedFrom: edge", () => {
    const workersPlan = DeployPlanSchema.parse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          workersDev: false,
          previewUrls: false,
          site: { tool: "none", outputDir: "public" },
        },
        security: { cloudflareAccess: { allowedEmails: ["alice@example.com"] } },
      }),
    );
    expect(workersPlan.security.cloudflareAccess).toEqual({
      allowedEmails: ["alice@example.com"],
    });

    const serverPlan = DeployPlanSchema.parse(
      basePlan({
        security: {
          httpAllowedFrom: "edge",
          cloudflareAccess: { allowedEmails: ["alice@example.com", "bob@example.com"] },
        },
      }),
    );
    expect(serverPlan.security.cloudflareAccess?.allowedEmails).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  it("refuses security.cloudflareAccess with httpAllowedFrom: any on proxied servers and workersDev/previewUrls on Workers", () => {
    const bypassServer = DeployPlanSchema.safeParse(
      basePlan({
        security: {
          httpAllowedFrom: "any",
          cloudflareAccess: { allowedEmails: ["alice@example.com"] },
        },
      }),
    );
    expect(bypassServer.success).toBe(false);
    if (!bypassServer.success) {
      expect(
        bypassServer.error.issues.some((i) => i.path.join(".") === "security.httpAllowedFrom"),
      ).toBe(true);
    }

    const workersDev = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          workersDev: true,
          previewUrls: false,
          site: { tool: "none", outputDir: "public" },
        },
        security: { cloudflareAccess: { allowedEmails: ["alice@example.com"] } },
      }),
    );
    expect(workersDev.success).toBe(false);
    if (!workersDev.success) {
      expect(workersDev.error.issues.some((i) => i.path.join(".") === "target.workersDev")).toBe(
        true,
      );
    }

    const previewUrls = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "single-page-application",
          workersDev: false,
          previewUrls: true,
          site: { tool: "none", outputDir: "public" },
        },
        security: { cloudflareAccess: { allowedEmails: ["alice@example.com"] } },
      }),
    );
    expect(previewUrls.success).toBe(false);
    if (!previewUrls.success) {
      expect(previewUrls.error.issues.some((i) => i.path.join(".") === "target.previewUrls")).toBe(
        true,
      );
    }
  });

  it("refuses security.cloudflareAccess on GitHub Pages, DNS-only servers, or empty emails", () => {
    const pages = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "github-pages",
          mode: "pages-workflow",
          site: { tool: "none", outputDir: "public" },
        },
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
        },
        security: { wafCustomRules: false, cloudflareAccess: { allowedEmails: ["a@example.com"] } },
      }),
    );
    expect(pages.success).toBe(false);

    const dnsOnly = DeployPlanSchema.safeParse(
      basePlan({
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
        },
        security: {
          httpAllowedFrom: "edge",
          cloudflareAccess: { allowedEmails: ["a@example.com"] },
        },
      }),
    );
    expect(dnsOnly.success).toBe(false);

    const empty = DeployPlanSchema.safeParse(
      basePlan({
        security: {
          httpAllowedFrom: "edge",
          cloudflareAccess: { allowedEmails: [] },
        },
      }),
    );
    expect(empty.success).toBe(false);

    for (const web of [{ mode: "caddy" }, { mode: "tunnel" }]) {
      const portainer = DeployPlanSchema.safeParse(
        basePlan({
          target: {
            provider: "portainer",
            mode: "portainer-stack",
            environmentId: 1,
            arch: "amd64",
            redeploy: "updater",
            web,
          },
          security: { cloudflareAccess: { allowedEmails: ["a@example.com"] } },
        }),
      );
      expect(portainer.success).toBe(false);
      if (!portainer.success) {
        expect(
          portainer.error.issues.some(
            (i) =>
              i.path.join(".") === "security.cloudflareAccess" && i.message.includes("Portainer"),
          ),
        ).toBe(true);
      }
    }

    const portainerBasicAuth = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "caddy" },
        },
        security: { basicAuth: { username: "reviewer" } },
      }),
    );
    expect(portainerBasicAuth.success).toBe(true);

    // Portainer Swarm accepts security.cloudflareAccess in tunnel mode and proxied caddy+edge mode (FR-11313).
    const portainerSwarmTunnel = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "tunnel" },
          swarm: true,
        },
        security: { cloudflareAccess: { allowedEmails: ["a@example.com"] } },
      }),
    );
    expect(portainerSwarmTunnel.success).toBe(true);

    const portainerSwarmCaddy = DeployPlanSchema.safeParse(
      basePlan({
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "caddy" },
          swarm: true,
        },
        security: {
          httpAllowedFrom: "edge",
          cloudflareAccess: { allowedEmails: ["a@example.com"] },
        },
      }),
    );
    expect(portainerSwarmCaddy.success).toBe(true);
  });

  it("refuses security.cloudflareAccess on shared hosting and managed clouds (AWS, Azure, GCP)", () => {
    const unsupportedTargets: Array<{ label: string; target: Record<string, unknown> }> = [
      {
        label: "shared hosting",
        target: {
          provider: "hosting",
          panel: "cpanel",
          app: "php",
          webRoot: "public",
        },
      },
      {
        label: "aws",
        target: {
          provider: "aws",
          mode: "aws-managed",
          region: "us-east-1",
          preset: "lean",
          compute: "lightsail-containers",
          components: {
            compute: {
              service: "lightsail-containers",
              why: "Flat-rate container.",
              alternatives: [],
              monthlyCostUsd: 7,
              config: { power: "nano", scale: 1 },
            },
            database: {
              service: "rds-postgres",
              why: "Managed PostgreSQL.",
              alternatives: [],
              monthlyCostUsd: 14,
              config: { instanceClass: "db.t4g.micro", multiAz: false },
            },
            network: {
              service: "vpc-public-strict-sg",
              why: "Public VPC with strict SG.",
              alternatives: [],
              monthlyCostUsd: 0,
              config: { natGateway: false },
            },
          },
        },
      },
      {
        label: "azure",
        target: {
          provider: "azure",
          mode: "azure-managed",
          region: "westeurope",
          preset: "lean",
          compute: "container-apps",
          components: {
            compute: {
              service: "container-apps",
              why: "Consumption container apps.",
              alternatives: [],
              monthlyCostUsd: 8,
              config: { minReplicas: 0, maxReplicas: 3 },
            },
            database: {
              service: "flexible-postgres",
              why: "Managed PostgreSQL.",
              alternatives: [],
              monthlyCostUsd: 15,
              config: { sku: "B_Standard_B1ms", zoneRedundant: false },
            },
            network: {
              service: "vnet-private-delegation",
              why: "Private VNet delegation.",
              alternatives: [],
              monthlyCostUsd: 0,
              config: { natGateway: false },
            },
          },
        },
      },
      {
        label: "gcp",
        target: {
          provider: "gcp",
          mode: "gcp-managed",
          region: "us-central1",
          preset: "lean",
          compute: "cloud-run",
          components: {
            compute: {
              service: "cloud-run",
              why: "Scale-to-zero Cloud Run.",
              alternatives: [],
              monthlyCostUsd: 5,
              config: { minInstances: 0, maxInstances: 4 },
            },
            database: {
              service: "cloud-sql-postgres",
              why: "Managed Cloud SQL.",
              alternatives: [],
              monthlyCostUsd: 11,
              config: { tier: "db-f1-micro", regionalHa: false },
            },
            network: {
              service: "direct-vpc-egress",
              why: "Direct VPC egress.",
              alternatives: [],
              monthlyCostUsd: 0,
              config: { cloudNat: false },
            },
          },
        },
      },
    ];

    for (const { label, target } of unsupportedTargets) {
      const result = DeployPlanSchema.safeParse(
        basePlan({
          target,
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
          },
          security: {
            cloudflareAccess: { allowedEmails: ["alice@example.com"] },
          },
        }),
      );
      expect(result.success, `cloudflareAccess should be refused on ${label}`).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (i) =>
              i.path.join(".") === "security.cloudflareAccess" &&
              i.message.includes("not supported"),
          ),
          `expected security.cloudflareAccess refusal on ${label}, got: ${JSON.stringify(result.error.issues)}`,
        ).toBe(true);
      }
    }
  });
});
