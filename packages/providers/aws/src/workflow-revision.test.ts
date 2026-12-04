// Revision guard for AWS_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4):
// every AWS compute mode renders a fixed fixture whose pin-normalized contentDigest is recorded in
// `__snapshots__/workflow-revision.txt`. Changing output without bumping workflowTemplate.revision
// fails here; refreshing an action pin does not. After a revision bump, update with `vitest -u`.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type AwsTarget, AwsTargetSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AWS_MANAGED_PROVIDER, AWS_WORKFLOW_ACTIONS, renderAwsDeployWorkflow } from "./index";

const TABLE = "./__snapshots__/workflow-revision.txt";
const ACTION_COMMIT = /(?<![\w./-])([\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;
const PINNED_USES = /^\s*uses:\s+[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/;

function normalizedDigest(text: string): string {
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(ACTION_COMMIT, (_m, action: string) => `${action}@<pin>`);
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}

function targetFor(compute: AwsTarget["compute"], arch: "amd64" | "arm64" = "amd64"): AwsTarget {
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
          ...(arch === "arm64" ? { arch: "arm64" } : {}),
        },
        monthlyCostUsd: 20,
        why: "fixture",
      },
    },
  });
}

const FIXTURES: readonly { name: string; target: AwsTarget }[] = [
  { name: "ecs-fargate-amd64", target: targetFor("ecs-fargate", "amd64") },
  { name: "ecs-fargate-arm64", target: targetFor("ecs-fargate", "arm64") },
  { name: "lightsail-containers", target: targetFor("lightsail-containers") },
  { name: "lambda-web", target: targetFor("lambda-web") },
  { name: "ec2-compose", target: targetFor("ec2-compose") },
];

interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

const template = AWS_MANAGED_PROVIDER.workflowTemplate;

function entries(): Entry[] {
  if (template === undefined) return [];
  return FIXTURES.map(({ name, target }) => {
    const file = renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target,
    });
    return {
      key: `${name}:${file.path}`,
      id: template.id,
      revision: template.revision,
      digest: normalizedDigest(file.content),
    };
  });
}

const formatTable = (table: readonly Entry[]) =>
  table.map((e) => `${e.key} ${e.id}@${e.revision} ${e.digest}\n`).join("");

function parseTable(text: string): Entry[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [key = "", tpl = "", digest = ""] = line.split(" ");
      const [id = "", rev = ""] = tpl.split("@");
      return { key, id, revision: Number(rev), digest };
    });
}

function unbumped(recorded: readonly Entry[], current: readonly Entry[]): string[] {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump AWS_MANAGED_PROVIDER.workflowTemplate.revision`]
      : [];
  });
}

describe("AWS workflow template revision guard (061)", () => {
  it("sets workflowTemplate to aws-deploy and pins every action as owner/name@<sha> # vX.Y.Z", () => {
    expect(AWS_MANAGED_PROVIDER.workflowTemplate).toEqual({
      id: "aws-deploy",
      revision: expect.any(Number),
    });
    for (const { target } of FIXTURES) {
      const wf = renderAwsDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
        branch: "main",
        target,
      });
      const usesLines = wf.content.split("\n").filter((line) => /^\s*uses:/.test(line));
      expect(usesLines.length).toBeGreaterThan(0);
      for (const line of usesLines) {
        expect(line, line).toMatch(PINNED_USES);
      }
    }
  });

  it("ignores an action pin refresh and flags an unbumped content change", () => {
    const wf = renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target: targetFor("ecs-fargate"),
    });
    const refreshed = wf.content.replaceAll(
      AWS_WORKFLOW_ACTIONS.checkout,
      `actions/checkout@${"f".repeat(40)} # v9.9.9`,
    );
    expect(refreshed).not.toBe(wf.content);
    expect(normalizedDigest(refreshed)).toBe(normalizedDigest(wf.content));

    const entry = (digest: string, revision = 1): Entry => ({
      key: "ecs-fargate-amd64:.github/workflows/opscrew-deploy.yml",
      id: "aws-deploy",
      revision,
      digest,
    });
    expect(
      unbumped([entry(`sha256:${"a".repeat(64)}`)], [entry(`sha256:${"b".repeat(64)}`)]),
    ).toEqual([
      "ecs-fargate-amd64:.github/workflows/opscrew-deploy.yml changed: bump AWS_MANAGED_PROVIDER.workflowTemplate.revision",
    ]);
  });

  it("matches the recorded digest table or has a bumped revision", async () => {
    const current = entries();
    const recorded = existsSync(new URL(TABLE, import.meta.url))
      ? parseTable(readFileSync(new URL(TABLE, import.meta.url), "utf8"))
      : [];
    const stale = unbumped(recorded, current);
    expect(stale, stale.join("\n")).toEqual([]);
    await expect(formatTable(current)).toMatchFileSnapshot(TABLE);
  });
});
