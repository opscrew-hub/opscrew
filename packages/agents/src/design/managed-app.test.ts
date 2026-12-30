import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, nextPostgresFacts, testPlan } from "../testing";
import { withManagedApp } from "./managed-app";

function managedPlan(
  provider: "aws" | "azure" | "gcp",
  compute: string,
  extra: Record<string, unknown> = {},
) {
  const base = testPlan();
  const target =
    provider === "aws"
      ? {
          provider: "aws",
          mode: "aws-managed",
          preset: "balanced",
          region: "eu-central-1",
          compute,
          components: {},
        }
      : provider === "azure"
        ? {
            provider: "azure",
            mode: "azure-managed",
            preset: "balanced",
            region: "westeurope",
            compute,
            components: {},
          }
        : {
            provider: "gcp",
            mode: "gcp-managed",
            preset: "balanced",
            region: "europe-west3",
            compute,
            components: {},
          };
  return DeployPlanSchema.parse({
    ...base,
    services: [],
    deploy: { strategy: "rolling", drainSeconds: 30 },
    target,
    ...extra,
  });
}

describe("withManagedApp: app.single (#623)", () => {
  it.each([
    ["aws", "ecs-fargate", "Amazon ECS", "ec2-compose"],
    ["azure", "container-apps", "Azure Container Apps", "vm-compose"],
    ["gcp", "cloud-run", "Cloud Run", "compute-engine"],
  ] as const)(
    "refuses app.single on %s %s and names %s",
    async (provider, compute, place, server) => {
      const deps = await createTestPhaseDeps();
      const plan = managedPlan(provider, compute);
      const error = await withManagedApp(deps, {
        plan,
        facts: nextPostgresFacts(),
        declared: { schemaVersion: 1, app: { single: true } },
        previous: undefined,
        services: {},
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining(`is refused on ${place}`),
        hint: expect.stringContaining(`--set compute=${server}`),
      });
    },
  );

  it.each([
    ["aws", "ec2-compose", "short pause"],
    ["azure", "vm-compose", "short pause"],
    ["gcp", "compute-engine", "Visitors get an error for that moment"],
  ] as const)(
    "keeps app.single from a previous plan on %s %s and forces recreate",
    async (provider, compute, visitors) => {
      const deps = await createTestPhaseDeps();
      const base = managedPlan(provider, compute);
      const previous = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, single: true },
        deploy: { ...base.deploy, strategy: "recreate" },
      });
      const result = await withManagedApp(deps, {
        plan: base,
        facts: nextPostgresFacts(),
        declared: undefined,
        previous,
        services: {},
      });
      expect(result.plan.app.single).toBe(true);
      expect(result.plan.deploy.strategy).toBe("recreate");
      expect(result.plan.deploy.reason).toContain(visitors);
      expect(result.lines).toContain(
        "Kept app.single from opscrew/plan.yaml: the app's web process never runs twice. To let it, remove app.single in opscrew/plan.yaml.",
      );
    },
  );
});

describe("withManagedApp: app.streaming", () => {
  it("keeps it from a previous plan, and sets none by itself", async () => {
    const deps = await createTestPhaseDeps();
    const base = managedPlan("aws", "ec2-compose");
    const design = (previous: typeof base) =>
      withManagedApp(deps, {
        plan: base,
        facts: nextPostgresFacts(),
        declared: undefined,
        previous,
        services: {},
      });
    const streams = DeployPlanSchema.parse({ ...base, app: { ...base.app, streaming: true } });
    const kept = await design(streams);
    expect(kept.plan.app.streaming).toBe(true);
    expect(kept.lines.join("\n")).toContain("Kept app.streaming from opscrew/plan.yaml");
    const none = await design(base);
    expect(none.plan.app.streaming).toBeUndefined();
    expect(none.lines.join("\n")).not.toContain("app.streaming");
  });
});
