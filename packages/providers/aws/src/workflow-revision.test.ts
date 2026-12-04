// Revision guard for AWS_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4):
// every AWS compute mode renders a fixed fixture whose pin-normalized contentDigest is recorded in
// `__snapshots__/workflow-revision.txt`. Changing output without bumping workflowTemplate.revision
// fails here; refreshing an action pin does not. After a revision bump, update with `vitest -u`.
import { type AwsTarget, AwsTargetSchema } from "@opscrew/plan-schema";
import { expect, it } from "vitest";
import {
  defineManagedWorkflowRevisionSuite,
  normalizedWorkflowDigest,
} from "../../managed-workflow-revision";
import { AWS_MANAGED_PROVIDER, AWS_WORKFLOW_ACTIONS, renderAwsDeployWorkflow } from "./index";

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
  { name: "ec2-compose", target: targetFor("ec2-compose") },
];

defineManagedWorkflowRevisionSuite({
  label: "AWS",
  providerSymbol: "AWS_MANAGED_PROVIDER",
  expectedTemplateId: "aws-deploy",
  provider: AWS_MANAGED_PROVIDER,
  checkoutAction: AWS_WORKFLOW_ACTIONS.checkout,
  fixtures: FIXTURES,
  render,
  snapshotUrl: new URL("./__snapshots__/workflow-revision.txt", import.meta.url),
});

it("guards x86_64 and arm64 ECS Fargate workflows as distinct digests", () => {
  const amd64 = render(targetFor("ecs-fargate", "x86_64"));
  const arm64 = render(targetFor("ecs-fargate", "arm64"));
  expect(amd64.content).not.toContain("setup-qemu-action");
  expect(arm64.content).toContain("setup-qemu-action");
  expect(normalizedWorkflowDigest(amd64.content)).not.toBe(normalizedWorkflowDigest(arm64.content));
});
