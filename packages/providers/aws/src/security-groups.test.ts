// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

/**
 * EC2 refuses a security group, or a rule of one, whose description has another character than
 * these (docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSecurityGroup.html and
 * API_IpRange.html). OpenTofu's plan doesn't notice.
 */
const ALLOWED = /^[A-Za-z0-9 ._:/()#,@[\]+=&;{}!$*-]{0,255}$/;

const rendered = (compute: string, sets: string[], proxied: boolean) =>
  renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: applyAwsOverrides(
      designAwsTarget({
        facts: {
          appKind: "fullstack",
          languages: ["typescript"],
          // Lambda doesn't reach a database or cache of OpsCrew's.
          services: compute.startsWith("lambda")
            ? []
            : [
                { kind: "postgres", evidence: ["pg"] },
                { kind: "redis", evidence: ["ioredis"] },
              ],
          cronJobs: [],
        },
        requirements: {
          region: "us-east",
          expectedMonthlyUsers: "1k-10k",
          uptime: "standard",
          dataCriticality: "important",
          budgetMonthly: { amount: 200, currency: "USD" },
        },
        preset: "balanced",
      }).target,
      [`compute.service=${compute}`, ...sets],
    ).target,
    domain: "shop.example.com",
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    dataTask: DATA_TASK,
    sshAllowedCidrs: ["203.0.113.0/24", "2001:db8::/32"],
    ...(proxied ? { webAllowedCidrs: ["173.245.48.0/20"] } : {}),
  });

/** Every description of a security group or its rules, by the block it is in. */
function descriptions(hcl: string): string[] {
  return hcl
    .split(/\n(?=resource "|data "|output "|variable "|locals \{)/)
    .filter((block) => /^resource "aws_(?:vpc_)?security_group/.test(block))
    .flatMap((block) =>
      [...block.matchAll(/^\s*description\s*=\s*"(.*)"$/gm)].map(([, text = ""]) =>
        // What HCL fills in here is a name, a number or an address.
        text.replaceAll(/\$\{[^}]*\}/g, "x"),
      ),
    );
}

describe("the descriptions of AWS's security groups and their rules", () => {
  it.each([
    ["ecs-fargate", [], false],
    ["ecs-fargate", ["pins.cloudFront=true"], false],
    ["ecs-ec2", [], false],
    ["ec2-compose", [], false],
    ["ec2-compose", [], true],
    ["lambda-web", [], false],
  ] as const)("have only what EC2 takes on %s %j, proxied: %s", (compute, sets, proxied) => {
    const texts = rendered(compute, [...sets], proxied).flatMap(({ content }) =>
      descriptions(content),
    );
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter((text) => !ALLOWED.test(text))).toEqual([]);
  });
});
