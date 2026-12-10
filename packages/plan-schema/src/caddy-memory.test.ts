import { describe, expect, it } from "vitest";
import { CADDY_MEMORY_MB_RANGE, DeployPlanSchema } from "./plan";

const HETZNER = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "fsn1",
  serverType: "cx23",
  backups: true,
};
const OWN = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
const LOCALHOST = {
  provider: "localhost",
  mode: "local-compose",
  arch: "arm64",
  ports: { https: 443, http: 80 },
  image: "registry",
};
const PORTAINER = {
  provider: "portainer",
  mode: "portainer-stack",
  environmentId: 1,
  arch: "amd64",
  redeploy: "updater",
  web: { mode: "proxy", port: 8080 },
};

function plan(target: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target,
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 4.5, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 4.5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-10T00:00:00.000Z",
    },
    ...extra,
  };
}

/** The messages of the issues at `target.caddyMemoryMb` when `input` is refused. */
function refusals(input: unknown): string[] {
  const result = DeployPlanSchema.safeParse(input);
  if (result.success) return [];
  return result.error.issues
    .filter((issue) => issue.path.join(".") === "target.caddyMemoryMb")
    .map((issue) => issue.message);
}

describe("target.caddyMemoryMb", () => {
  it("is absent unless set: Caddy keeps its default", () => {
    for (const target of [HETZNER, OWN, LOCALHOST, PORTAINER]) {
      const parsed = DeployPlanSchema.parse(plan(target));
      expect("caddyMemoryMb" in parsed.target, target.provider).toBe(false);
    }
  });

  it("is kept on every target that runs Caddy: a server OpsCrew creates, yours, this computer and Portainer", () => {
    for (const target of [HETZNER, OWN, LOCALHOST, PORTAINER]) {
      for (const mb of [CADDY_MEMORY_MB_RANGE.min, 128, CADDY_MEMORY_MB_RANGE.max]) {
        const parsed = DeployPlanSchema.parse(plan({ ...target, caddyMemoryMb: mb }));
        expect(parsed.target, `${target.provider} ${mb}`).toMatchObject({ caddyMemoryMb: mb });
      }
    }
  });

  it("refuses a value that is not a whole number of MB from 64 to 4096", () => {
    const message =
      "must be a whole number of MB from 64 to 4096, such as 128: below 64 MB a `caddy reload` can run out of memory";
    for (const value of [63, 0, -128, 4097, 128.5, "128", "128m", null]) {
      expect(refusals(plan({ ...HETZNER, caddyMemoryMb: value })), String(value)).toEqual([
        message,
      ]);
    }
  });

  it("is refused with nginx or OpenLiteSpeed, which have no Caddy", () => {
    for (const edge of ["nginx", "openlitespeed"]) {
      for (const target of [HETZNER, OWN, LOCALHOST]) {
        expect(refusals(plan({ ...target, edge, caddyMemoryMb: 128 })), edge).toEqual([
          `is for Caddy only, and this server's proxy is ${edge} (target.edge): remove target.caddyMemoryMb, or set target.edge to "caddy"`,
        ]);
      }
    }
  });

  it("is not a setting of an extra server, which runs no edge", () => {
    const servers = [{ name: "db", target: { ...HETZNER, caddyMemoryMb: 128 } }];
    const result = DeployPlanSchema.safeParse(plan(HETZNER, { servers }));
    expect(result.success).toBe(false);
    expect(
      result.error?.issues.some(
        (issue) =>
          issue.path.join(".").startsWith("servers.0.target") &&
          JSON.stringify(issue).includes("caddyMemoryMb"),
      ),
    ).toBe(true);
  });
});
