import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

/** The app's image in its ECR repository, which `lambda-web` needs before its function is planned. */
const APP_IMAGE =
  "123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:" + "a".repeat(64);

/**
 * Every web compute has an `app_endpoint` output, a bare host name, which OpsCrew writes as the
 * domain's CNAME target (#86, #87).
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function outputsTf(compute: string): string {
  const designed = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset: "lean",
  });
  return (
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: applyAwsOverrides(designed.target, [`compute.service=${compute}`]).target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      appImage: APP_IMAGE,
    }).find((f) => f.path === "infra/outputs.tf")?.content ?? ""
  );
}

/** The `value` expression of one output. */
function outputValue(hcl: string, name: string): string | undefined {
  return hcl.match(new RegExp(`output "${name}" \\{[\\s\\S]*?\\n  value\\s+= (.+)\\n`))?.[1];
}

describe("034 AWS app_endpoint for Lightsail and Lambda (#87)", () => {
  it("Lightsail: the container service's default domain, without scheme or trailing slash", () => {
    expect(outputValue(outputsTf("lightsail-containers"), "app_endpoint")).toBe(
      'trimsuffix(trimprefix(aws_lightsail_container_service.app.url, "https://"), "/")',
    );
  });

  it("Lambda: the function URL's host, without scheme or trailing slash", () => {
    expect(outputValue(outputsTf("lambda-web"), "app_endpoint")).toBe(
      'trimsuffix(trimprefix(aws_lambda_function_url.app.function_url, "https://"), "/")',
    );
  });

  it("every web compute has exactly one app_endpoint", () => {
    for (const compute of [
      "lightsail-containers",
      "lambda-web",
      "ec2-compose",
      "ecs-fargate",
      "ecs-ec2",
    ]) {
      expect(outputsTf(compute).match(/output "app_endpoint"/g), compute).toHaveLength(1);
    }
  });
});
