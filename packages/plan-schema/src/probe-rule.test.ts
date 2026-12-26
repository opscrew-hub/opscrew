// #629: `security.probeRule: root`, which has the edge's probe rule check only the start of the path.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DeclaredAppSchema, DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const text = () => readFile(new URL("plan.yaml", FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await text(), "fixture");

describe("security.probeRule", () => {
  it("is absent by default, in the parsed plan and in the file written from it", async () => {
    const plan = await validPlan();
    expect(plan.security).not.toHaveProperty("probeRule");
    expect(serializeArtifact("plan", plan)).not.toContain("probeRule");
  });

  it("is kept as written", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, wafCustomRules: true, probeRule: "root" },
    });
    expect(parsed.security.probeRule).toBe("root");
    const written = serializeArtifact("plan", parsed);
    expect(written).toContain("probeRule: root");
    expect(parseArtifact("plan", written, "plan.yaml").security.probeRule).toBe("root");
  });

  it("refuses any other value, and a list of paths", async () => {
    const plan = await validPlan();
    for (const probeRule of ["anywhere", true, null, ["/.env"]]) {
      const result = DeployPlanSchema.safeParse({
        ...plan,
        security: { ...plan.security, wafCustomRules: true, probeRule },
      });
      expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
        "security.probeRule",
      ]);
    }
  });

  it("is refused with the probe rule turned off", async () => {
    const plan = await validPlan();
    const result = DeployPlanSchema.safeParse({
      ...plan,
      security: { ...plan.security, wafCustomRules: false, probeRule: "root" },
    });
    expect(result.error?.issues).toMatchObject([
      {
        path: ["security", "probeRule"],
        message:
          "can't go with security.wafCustomRules: false, which turns the probe rule off; remove one of the two",
      },
    ]);
  });

  it("can be declared, alone of the plan's security settings", () => {
    const declared = (security: object) =>
      DeclaredAppSchema.safeParse({ schemaVersion: 1, security });
    expect(declared({ probeRule: "root" }).data?.security).toEqual({ probeRule: "root" });
    expect(declared({ probeRule: "all" }).success).toBe(false);
    for (const other of [
      { wafCustomRules: false },
      { wordpressXmlrpc: true },
      { imageScan: false },
    ]) {
      expect(declared(other).success, JSON.stringify(other)).toBe(false);
    }
  });
});
