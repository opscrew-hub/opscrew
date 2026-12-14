import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DeployPlanSchema, OwnTargetSchema, parseArtifact } from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

async function loadPlanFixture() {
  return parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "plan.yaml");
}

describe("OwnTargetSchema.swarm (T7507 / ADR 0045)", () => {
  const baseOwn = {
    provider: "own" as const,
    mode: "vps-compose" as const,
    arch: "amd64" as const,
    access: "public" as const,
  };

  it("accepts swarm: true on an own target and rejects swarm: false", () => {
    const ok = OwnTargetSchema.safeParse({ ...baseOwn, swarm: true });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.swarm).toBe(true);
    }

    const absent = OwnTargetSchema.safeParse(baseOwn);
    expect(absent.success).toBe(true);
    if (absent.success) {
      expect(absent.data.swarm).toBeUndefined();
    }

    const invalid = OwnTargetSchema.safeParse({ ...baseOwn, swarm: false });
    expect(invalid.success).toBe(false);
  });

  it("refuses swarm: true combined with shares, home, or created", () => {
    const withShares = OwnTargetSchema.safeParse({
      ...baseOwn,
      swarm: true,
      shares: { app: "first", provider: "hetzner" },
    });
    expect(withShares.success).toBe(false);
    if (!withShares.success) {
      expect(withShares.error.issues.some((i) => i.path.includes("shares"))).toBe(true);
    }

    const withHome = OwnTargetSchema.safeParse({
      ...baseOwn,
      swarm: true,
      home: { ipv4: true },
    });
    expect(withHome.success).toBe(false);
    if (!withHome.success) {
      expect(withHome.error.issues.some((i) => i.path.includes("home"))).toBe(true);
    }

    const withCreated = OwnTargetSchema.safeParse({
      ...baseOwn,
      swarm: true,
      created: { provider: "hetzner", serverType: "cpx22" },
    });
    expect(withCreated.success).toBe(false);
    if (!withCreated.success) {
      expect(withCreated.error.issues.some((i) => i.path.includes("created"))).toBe(true);
    }
  });

  it("refuses dataEncryption on an own Docker Swarm target with a clear message", async () => {
    const base = await loadPlanFixture();
    const result = DeployPlanSchema.safeParse({
      ...base,
      target: { ...baseOwn, swarm: true },
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.includes("dataEncryption"));
      expect(issue).toBeDefined();
      expect(issue?.message).toContain("Docker Swarm on your own server");
    }
  });

  it("parses a full DeployPlan with an own Swarm target (public or tunnel)", async () => {
    const base = await loadPlanFixture();
    const publicPlan = DeployPlanSchema.safeParse({
      ...base,
      target: { ...baseOwn, swarm: true },
    });
    expect(publicPlan.success).toBe(true);

    const tunnelPlan = DeployPlanSchema.safeParse({
      ...base,
      target: { ...baseOwn, access: "tunnel", swarm: true },
    });
    expect(tunnelPlan.success).toBe(true);
  });
});
