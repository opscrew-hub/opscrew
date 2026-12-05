import { AwsTargetSchema, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { edgeProxy } from "./index";

/** The test plan on an AWS target with `compute`. */
function awsPlan(compute: string): DeployPlan {
  return {
    ...testPlan(),
    target: AwsTargetSchema.parse({
      provider: "aws",
      mode: "aws-managed",
      preset: "lean",
      region: "eu-central-1",
      compute,
      components: {
        compute: { service: compute, config: {}, monthlyCostUsd: 12, why: "fixture" },
      },
    }),
  };
}

/** The test plan on a managed cloud's target, of which `edgeProxy` reads only the provider. */
function managedPlan(provider: "azure" | "gcp"): DeployPlan {
  return { ...testPlan(), target: { provider } } as unknown as DeployPlan;
}

describe("the reverse proxy of a managed cloud's target (#87)", () => {
  it("runs Caddy on an ec2-compose host, deployed as OpsCrew's servers are", () => {
    expect(edgeProxy(awsPlan("ec2-compose"))).toBe("caddy");
  });

  it("refuses every other AWS compute, Azure and Google Cloud", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2", "lightsail-containers", "lambda-web"]) {
      expect(() => edgeProxy(awsPlan(compute)), compute).toThrow(
        "OpsCrew's server reverse proxy isn't available for a AWS managed target.",
      );
    }
    expect(() => edgeProxy(managedPlan("azure"))).toThrow(
      "OpsCrew's server reverse proxy isn't available for a AZURE managed target.",
    );
    expect(() => edgeProxy(managedPlan("gcp"))).toThrow(
      "OpsCrew's server reverse proxy isn't available for a GCP managed target.",
    );
  });
});
