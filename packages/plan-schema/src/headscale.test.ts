import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import {
  checkHeadscaleUpgrade,
  DeployPlanSchema,
  HEADSCALE_DEFAULT_ADMIN_USER,
  HEADSCALE_DEFAULT_BASE_DOMAIN,
  HEADSCALE_MEMORY_DEFAULT_MB,
  HeadscaleSchema,
  headscaleOf,
  parseHeadscaleVersion,
  readArtifact,
} from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

async function basePlan() {
  return readArtifact("plan", PLAN_FIXTURE);
}

describe("HeadscaleSchema and DeployPlanSchema.headscale", () => {
  it("applies hardened defaults for minimal self-hosted Headscale config", () => {
    const parsed = HeadscaleSchema.parse({
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
    });
    expect(parsed.baseDomain).toBe(HEADSCALE_DEFAULT_BASE_DOMAIN);
    expect(parsed.adminUsers).toEqual([HEADSCALE_DEFAULT_ADMIN_USER]);
    expect(parsed.memoryMb).toBe(HEADSCALE_MEMORY_DEFAULT_MB);
  });

  it("refuses floating tags, invalid versions, and autogroup entries in adminUsers", () => {
    expect(
      HeadscaleSchema.safeParse({
        enabled: true,
        version: "latest",
        hostname: "hs.example.com",
      }).success,
    ).toBe(false);
    expect(
      HeadscaleSchema.safeParse({
        enabled: true,
        version: "v0.29.8",
        hostname: "hs.example.com",
      }).success,
    ).toBe(false);
    expect(
      HeadscaleSchema.safeParse({
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
        adminUsers: ["autogroup:admin"],
      }).success,
    ).toBe(false);
  });

  it("accepts a valid Headscale coordinator on a cloud or own server plan", async () => {
    const base = await basePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
        baseDomain: "tail.internal",
        adminUsers: ["alice@example.com"],
        memoryMb: 512,
      },
    });
    const hs = headscaleOf(plan);
    expect(hs).toEqual({
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
      baseDomain: "tail.internal",
      adminUsers: ["alice@example.com"],
      memoryMb: 512,
    });
  });

  it("returns undefined from headscaleOf when absent or disabled", async () => {
    const base = await basePlan();
    expect(headscaleOf(base)).toBeUndefined();
    const disabled = DeployPlanSchema.parse({
      ...base,
      headscale: {
        enabled: false,
        version: "0.29.8",
        hostname: "hs.example.com",
      },
    });
    expect(headscaleOf(disabled)).toBeUndefined();
  });

  it("refuses Headscale in preview environments", async () => {
    const preview = await previewPlanOf(await basePlan());
    const result = DeployPlanSchema.safeParse({
      ...preview,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join(".") === "headscale.enabled")).toBe(true);
    }
  });

  it("refuses Headscale hostname colliding with app domain, www alias, or Gitea", async () => {
    const base = await basePlan();
    const onAppDomain = DeployPlanSchema.safeParse({
      ...base,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: base.dns.domain,
      },
    });
    expect(onAppDomain.success).toBe(false);

    const onGitea = DeployPlanSchema.safeParse({
      ...base,
      gitea: {
        enabled: true,
        version: "28.4.0",
        hostname: "hs.example.com",
        adminEmail: "ops@example.com",
      },
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
      },
    });
    expect(onGitea.success).toBe(false);
    if (!onGitea.success) {
      expect(onGitea.error.issues.some((i) => i.path.join(".") === "headscale.hostname")).toBe(
        true,
      );
    }
  });

  it("refuses Headscale hostname outside Cloudflare zone", async () => {
    const base = await basePlan();
    const result = DeployPlanSchema.safeParse({
      ...base,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.other-domain.net",
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join(".") === "headscale.hostname")).toBe(true);
    }
  });
});

describe("checkHeadscaleUpgrade (sequential minor-version enforcement)", () => {
  it("parses versions with or without leading v", () => {
    expect(parseHeadscaleVersion("0.29.8")).toEqual({
      major: 0,
      minor: 29,
      patch: 8,
      normalized: "0.29.8",
    });
    expect(parseHeadscaleVersion("v0.29.8")).toEqual({
      major: 0,
      minor: 29,
      patch: 8,
      normalized: "0.29.8",
    });
    expect(parseHeadscaleVersion("latest")).toBeUndefined();
  });

  it("allows same version, patch bumps, and sequential +1 minor upgrades", () => {
    expect(checkHeadscaleUpgrade("0.29.8", "0.29.8")).toEqual({
      allowed: true,
      kind: "same",
      from: "0.29.8",
      to: "0.29.8",
    });
    expect(checkHeadscaleUpgrade("0.29.5", "0.29.8")).toEqual({
      allowed: true,
      kind: "patch",
      from: "0.29.5",
      to: "0.29.8",
    });
    expect(checkHeadscaleUpgrade("v0.28.4", "v0.29.8")).toEqual({
      allowed: true,
      kind: "minor",
      from: "0.28.4",
      to: "0.29.8",
    });
  });

  it("refuses skipping a minor version and names the required intermediate minor", () => {
    const skipped = checkHeadscaleUpgrade("0.28.0", "0.30.0");
    expect(skipped.allowed).toBe(false);
    if (!skipped.allowed) {
      expect(skipped.nextMinor).toBe("0.29.x");
      expect(skipped.reason).toContain("skipping minor versions");
      expect(skipped.reason).toContain("0.29.x");
    }
  });

  it("refuses patch, minor, and major downgrades as well as major jumps", () => {
    for (const [from, to] of [
      ["0.29.8", "0.29.7"],
      ["0.29.8", "0.28.9"],
      ["1.0.0", "0.29.8"],
      ["0.29.8", "1.0.0"],
      ["0.29.8", "latest"],
    ] as const) {
      const res = checkHeadscaleUpgrade(from, to);
      expect(res.allowed, `${from} -> ${to}`).toBe(false);
    }
  });
});
