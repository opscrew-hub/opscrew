/** The release command on AWS (feature 104): the deploy's rights, and what an app without one gets. */
import { describe, expect, it } from "vitest";
import { RELEASE } from "./__fixtures__/release";
import { AWS_MANAGED_PROVIDER, applyAwsOverrides, designAwsTarget } from "./index";

const target = (compute: string) =>
  applyAwsOverrides(
    designAwsTarget({
      facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced",
    }).target,
    [`compute.service=${compute}`],
  ).target;

const render = (compute: string, release?: typeof RELEASE) =>
  new Map(
    AWS_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target: target(compute),
      githubRepo: "acme/shop",
      secretNames: ["API_KEY"],
      ...(release === undefined ? {} : { release }),
    }).map(({ path, content }) => [path, content]),
  );
const workflow = (compute: string, release?: typeof RELEASE) =>
  AWS_MANAGED_PROVIDER.renderWorkflow?.({
    appName: "shop",
    environment: "prod",
    target: target(compute),
    githubRepo: "acme/shop",
    secretNames: ["API_KEY"],
    ...(release === undefined ? {} : { release }),
  } as Parameters<NonNullable<typeof AWS_MANAGED_PROVIDER.renderWorkflow>>[0]).content ?? "";

describe("the release command on AWS (feature 104)", () => {
  it.each(["ecs-fargate", "ecs-ec2"])(
    "adds only the deploy's rights to its own task on %s",
    (compute) => {
      const [without, files] = [render(compute), render(compute, RELEASE)];
      const added = [...files].filter(([name, content]) => without.get(name) !== content);
      expect(added.map(([name]) => name.replace("./", ""))).toEqual(["iam-oidc.tf"]);
      const [[name = "", role = ""] = []] = added;
      const before = without.get(name)?.split("\n") ?? [];
      const lines = role.split("\n");
      // All that was there is there still, but for the comma of what comes after it.
      const bare = (text: string) => text.replace(/,$/, "");
      for (const line of before) expect(lines.map(bare)).toContain(bare(line));
      expect(role).toContain('Action    = ["ecs:RunTask"]');
      const rights = lines.filter((line) => !before.includes(line)).join("\n");
      expect(rights).toContain("task-definition/${local.resource_name}_release:*");
      expect(rights).toContain('"ecs:cluster"');
      // No right on everything there is.
      expect(rights).not.toMatch(/Resource\s+= "\*"/);
    },
  );

  it("changes nothing on a server, whose own deploy runs it", () => {
    expect(render("ec2-compose", RELEASE)).toEqual(render("ec2-compose"));
  });

  it("puts nothing into the workflow that GitHub would evaluate, or a value", () => {
    const text = workflow("ecs-fargate", RELEASE);
    expect(text).toContain("# core's own part");
    expect(text).not.toContain("--to=${{ secrets.X }}");
    expect(workflow("ecs-fargate")).not.toMatch(/release command|releaseCommand/);
  });

  it.each(["lambda-web", "lightsail-containers"])("is refused on %s", (compute) => {
    expect(() => render(compute, RELEASE)).toThrow(/doesn't run a release command/);
    expect(() => workflow(compute, RELEASE)).toThrow(/doesn't run a release command/);
    const services = AWS_MANAGED_PROVIDER.appServices?.({ target: target(compute) });
    expect(services?.releaseCommand?.hint).toContain("compute.service=ecs-fargate");
  });
});
