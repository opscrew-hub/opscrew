import { readFile } from "node:fs/promises";
import { DeployPlanSchema, parseArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AWS_CLOUDFRONT_ORIGIN_HEADER, renderCaddyfile } from "./index";

const PLAN_FIXTURE = new URL("../../../plan-schema/src/__fixtures__/plan.yaml", import.meta.url);

async function makeEc2CloudFrontPlan(keepCloudflareDns: boolean) {
  const base = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "plan.yaml");
  return DeployPlanSchema.parse({
    ...base,
    dns: { ...base.dns, domain: "shop.example.com", proxied: false },
    target: {
      provider: "aws",
      mode: "aws-managed",
      region: "us-east-1",
      preset: "lean",
      compute: "ec2-compose",
      pins: { cloudFront: true, keepCloudflareDns },
      components: {
        compute: {
          service: "ec2-compose",
          why: "Single EC2 host with Docker Compose",
          alternatives: [],
          monthlyCostUsd: 8,
          config: { instanceType: "t4g.micro", volumeGb: 20 },
        },
        edge: {
          service: "cloudfront-acm",
          why: "CloudFront in front of EC2 host",
          alternatives: [],
          monthlyCostUsd: 1,
          config: { keepCloudflareDns, cloudFront: true },
        },
      },
    },
  });
}

describe("renderCaddyfile for AWS ec2-compose behind CloudFront (T3415)", () => {
  it("uses DNS-01 (cloudflare) and enforces the origin-verification header with 403", async () => {
    const plan = await makeEc2CloudFrontPlan(true);
    const file = renderCaddyfile(plan, { acmeEmail: "ops@example.com" });
    expect(file.content).toContain("tls ops@example.com {");
    expect(file.content).toContain("dns cloudflare {env.CLOUDFLARE_API_TOKEN}");
    expect(file.content).toContain(`/srv/edge/tls/${plan.app.name}.origin`);
    expect(file.content).toContain(`header_up -${AWS_CLOUDFRONT_ORIGIN_HEADER}`);
    expect(file.content).toContain("CloudFront-Viewer-Address");
  });

  it("uses DNS-01 (route53) when keepCloudflareDns is false", async () => {
    const plan = await makeEc2CloudFrontPlan(false);
    const file = renderCaddyfile(plan, { acmeEmail: "ops@example.com" });
    expect(file.content).toContain("tls ops@example.com {");
    expect(file.content).toContain("dns route53");
    expect(file.content).toContain(`/srv/edge/tls/${plan.app.name}.origin`);
  });
});
