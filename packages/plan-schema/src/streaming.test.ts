import path from "node:path";
import { describe, expect, it } from "vitest";
import { DeclaredAppSchema, DeployPlanSchema, readArtifact } from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

describe("app.streaming: answers that never end", () => {
  it("is absent from an older plan, which still parses to the same value", async () => {
    const plan = await readArtifact("plan", PLAN_FIXTURE);
    expect("streaming" in plan.app).toBe(false);
    expect(DeployPlanSchema.parse(plan)).toEqual(plan);
  });

  it("is true or absent in the plan and in the declared app", async () => {
    const plan = await readArtifact("plan", PLAN_FIXTURE);
    const inPlan = (streaming: unknown) =>
      DeployPlanSchema.safeParse({ ...plan, app: { ...plan.app, streaming } });
    const declared = (streaming: unknown) =>
      DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { streaming } });
    expect(inPlan(true).data?.app.streaming).toBe(true);
    expect(declared(true).data?.app?.streaming).toBe(true);
    for (const value of [false, "yes"]) {
      expect(inPlan(value).success).toBe(false);
      expect(declared(value).success).toBe(false);
    }
  });
});
