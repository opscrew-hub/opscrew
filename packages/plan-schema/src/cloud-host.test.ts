import { describe, expect, it } from "vitest";
import { AwsComputeKindSchema } from "./aws";
import { AzureComputeKindSchema } from "./azure";
import { hasCloudFront, isCloudHostTarget } from "./cloud-host";
import { GcpComputeKindSchema } from "./gcp";

const TARGETS = [
  ...AwsComputeKindSchema.options.map((compute) => ({ provider: "aws", compute })),
  ...AzureComputeKindSchema.options.map((compute) => ({ provider: "azure", compute })),
  ...GcpComputeKindSchema.options.map((compute) => ({ provider: "gcp", compute })),
  ...["own", "hetzner", "portainer", "localhost"].map((provider) => ({ provider })),
];

describe("a managed cloud's server", () => {
  it("is AWS's EC2 host with Compose and no other compute of any cloud", () => {
    expect(TARGETS.filter(isCloudHostTarget)).toEqual([
      { provider: "aws", compute: "ec2-compose" },
    ]);
  });

  it("is behind CloudFront only when its edge is that service", () => {
    const behind = (compute: string, edge?: { service: string }) =>
      hasCloudFront({ provider: "aws", compute, components: { edge } });
    expect(behind("ec2-compose", { service: "cloudfront-acm" })).toBe(true);
    expect(behind("ec2-compose", { service: "none" })).toBe(false);
    expect(behind("ec2-compose")).toBe(false);
    expect(behind("ecs-fargate", { service: "cloudfront-acm" })).toBe(false);
    expect(TARGETS.some(hasCloudFront)).toBe(false);
  });
});
