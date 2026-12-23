// Feature 098: the design option recorded in the plan (T9801).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";

const PLAN = new URL("./__fixtures__/plan.yaml", import.meta.url);
const olderPlan = async () => parseArtifact("plan", await readFile(PLAN, "utf8"), "fixture");

describe("designOption", () => {
  it("keeps the recorded option through a round trip", async () => {
    const plan = { ...(await olderPlan()), designOption: "hetzner-single-cx23-nbg1" };
    const text = serializeArtifact("plan", plan);
    expect(parseArtifact("plan", text, "plan.yaml").designOption).toBe("hetzner-single-cx23-nbg1");
  });

  it("is refused when empty", async () => {
    const result = DeployPlanSchema.safeParse({ ...(await olderPlan()), designOption: "" });
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(["designOption"]);
  });

  it("stays absent from an older plan", async () => {
    const plan = await olderPlan();
    expect(plan).not.toHaveProperty("designOption");
    expect(serializeArtifact("plan", plan)).not.toContain("designOption");
  });
});
