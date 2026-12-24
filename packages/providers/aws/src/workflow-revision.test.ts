// Revision guard for AWS_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4):
// every AWS compute mode renders a fixed fixture whose pin-normalized digest is recorded in
// `__snapshots__/workflow-revision.txt`. Changing output without bumping workflowTemplate.revision
// fails here; refreshing an action pin does not. After a revision bump, update with `vitest -u`.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type AwsTarget, AwsTargetSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AWS_MANAGED_PROVIDER, AWS_WORKFLOW_ACTIONS, renderAwsDeployWorkflow } from "./index";

const ACTION_COMMIT =
  /(?<![\w./-])((?:https?:\/\/[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;
const PINNED_USES = /^\s*uses:\s+[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/;
const SNAPSHOT = fileURLToPath(new URL("./__snapshots__/workflow-revision.txt", import.meta.url));

interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

const digest = (text: string) =>
  `sha256:${createHash("sha256")
    .update(text.replace(/\r\n/g, "\n").replace(ACTION_COMMIT, (_m, a: string) => `${a}@<pin>`))
    .digest("hex")}`;

const formatTable = (rows: readonly Entry[]) =>
  rows.map((e) => `${e.key} ${e.id}@${e.revision} ${e.digest}\n`).join("");

const parseTable = (text: string): Entry[] =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [key = "", tpl = "", hash = ""] = line.split(" ");
      const [id = "", rev = ""] = tpl.split("@");
      return { key, id, revision: Number(rev), digest: hash };
    });

const unbumped = (recorded: readonly Entry[], current: readonly Entry[]) => {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump AWS_MANAGED_PROVIDER.workflowTemplate.revision`]
      : [];
  });
};

function targetFor(compute: AwsTarget["compute"], architecture?: "arm64" | "x86_64"): AwsTarget {
  return AwsTargetSchema.parse({
    provider: "aws",
    mode: "aws-managed",
    preset: "balanced",
    region: "eu-central-1",
    compute,
    components: {
      compute: {
        service: compute,
        config: {
          cpu: 512,
          memoryMb: 1024,
          desiredCount: 1,
          ...(architecture !== undefined ? { architecture } : {}),
        },
        monthlyCostUsd: 20,
        why: "fixture",
      },
    },
  });
}

const render = (target: AwsTarget) =>
  renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target,
  });

const FIXTURES: readonly { name: string; target: AwsTarget }[] = [
  { name: "ecs-fargate-amd64", target: targetFor("ecs-fargate", "x86_64") },
  { name: "ecs-fargate-arm64", target: targetFor("ecs-fargate", "arm64") },
  { name: "lightsail-containers", target: targetFor("lightsail-containers") },
  { name: "lambda-web", target: targetFor("lambda-web") },
  // Not ec2-compose: OpsCrew's server deploy workflow deploys it, not an AWS one (#87).
];

describe("AWS workflow template revision guard (061)", () => {
  it("sets workflowTemplate to aws-deploy and pins every action as owner/name@<sha> # vX.Y.Z", () => {
    expect(AWS_MANAGED_PROVIDER.workflowTemplate).toEqual({
      id: "aws-deploy",
      revision: expect.any(Number),
    });
    for (const { target } of FIXTURES) {
      const uses = render(target)
        .content.split("\n")
        .filter((line) => /^\s*uses:/.test(line));
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses) expect(line, line).toMatch(PINNED_USES);
    }
  });

  it("ignores an action pin refresh and flags an unbumped content change", () => {
    const first = FIXTURES[0] as { name: string; target: AwsTarget };
    const wf = render(first.target);
    const refreshed = wf.content.replaceAll(
      AWS_WORKFLOW_ACTIONS.checkout,
      `actions/checkout@${"f".repeat(40)} # v9.9.9`,
    );
    expect(refreshed).not.toBe(wf.content);
    expect(digest(refreshed)).toBe(digest(wf.content));

    const key = `${first.name}:${wf.path}`;
    const row = (hash: string): Entry => ({ key, id: "aws-deploy", revision: 1, digest: hash });
    expect(unbumped([row(`sha256:${"a".repeat(64)}`)], [row(`sha256:${"b".repeat(64)}`)])).toEqual([
      `${key} changed: bump AWS_MANAGED_PROVIDER.workflowTemplate.revision`,
    ]);
  });

  it("matches the recorded digest table or has a bumped revision", async () => {
    const template = AWS_MANAGED_PROVIDER.workflowTemplate;
    const current: Entry[] =
      template === undefined
        ? []
        : FIXTURES.map(({ name, target }) => {
            const file = render(target);
            return {
              key: `${name}:${file.path}`,
              id: template.id,
              revision: template.revision,
              digest: digest(file.content),
            };
          });
    const recorded = existsSync(SNAPSHOT) ? parseTable(readFileSync(SNAPSHOT, "utf8")) : [];
    const stale = unbumped(recorded, current);
    expect(stale, stale.join("\n")).toEqual([]);
    await expect(formatTable(current)).toMatchFileSnapshot(SNAPSHOT);
  });

  it("guards x86_64 and arm64 ECS Fargate workflows as distinct digests", () => {
    const amd64 = render(targetFor("ecs-fargate", "x86_64"));
    const arm64 = render(targetFor("ecs-fargate", "arm64"));
    expect(amd64.content).not.toContain("setup-qemu-action");
    expect(arm64.content).toContain("setup-qemu-action");
    expect(digest(amd64.content)).not.toBe(digest(arm64.content));
  });
});

describe("what the image is built from (#540)", () => {
  const workflow = (extra: object = {}) =>
    AWS_MANAGED_PROVIDER.renderWorkflow?.({
      appName: "shop",
      environment: "prod",
      branch: "main",
      target: targetFor("ecs-fargate"),
      ...extra,
    })?.content ?? "";

  it("builds the app's own Dockerfile, with the values a browser gets anyway", () => {
    const content = workflow({
      dockerfile: "apps/web/Dockerfile",
      buildArgs: { VITE_API: "https://a.example/$(id)", VITE_TEXT: "${{ secrets.X }}" },
    });
    expect(content).toMatch(
      /docker .*build.* -f "\$DOCKERFILE" --build-arg VITE_API --build-arg VITE_TEXT -t/,
    );
    expect(content).toContain('DOCKERFILE: "apps/web/Dockerfile"');
    // A value is in the step's environment only, never in its script, and is no expression.
    expect(content).toContain('VITE_API: "https://a.example/$(id)"');
    expect(content.split("https://a.example/")).toHaveLength(2);
    expect(content).toContain("VITE_TEXT: \"${{ '${{' }} secrets.X }}\"");
  });

  it("stays as it was without them", () => {
    expect(workflow()).not.toMatch(/DOCKERFILE|--build-arg/);
  });
});
