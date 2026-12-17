// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import type { ManagedCloudWorker } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/**
 * Feature 083 (T8311): the app's plain environment variables (`appEnv`, a PHP runtime's sizer and
 * Octane settings, Symfony's APP_ENV) and the web container's stop grace reach ECS's container,
 * in the HCL and in the task definition the deploy registers, never as a secret.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

const APP_ENV = { OPSCREW_PHP_MEMORY_LIMIT: "256M", APP_ENV: "prod" };
const WORKERS: readonly ManagedCloudWorker[] = [
  { name: "queue", command: "php artisan queue:work", count: 1, single: false },
];

function target(sets: string[] = []) {
  const { target } = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["php"], services: [], cronJobs: [] },
    requirements,
    preset: "balanced",
  });
  return applyAwsOverrides(target, sets).target;
}

function rendered(
  t: ReturnType<typeof target>,
  extra: { appEnv?: Record<string, string>; stopGraceSeconds?: number; secretNames?: string[] },
) {
  const common = {
    appName: "shop",
    environment: "prod",
    target: t,
    containerPort: 8080,
    workers: WORKERS,
    ...extra,
  };
  const files = renderAwsHcl({
    ...common,
    infraDir: "infra",
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
  });
  const workflow = renderAwsDeployWorkflow({
    ...common,
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
  }).content;
  return { compute: files.find((f) => f.path === "infra/compute.tf")?.content ?? "", workflow };
}

/** The JSON of a workflow `env:` line holding a task definition (or the workers' map). */
function workflowJson(workflow: string, name: string): Record<string, unknown> {
  const line = workflow.match(new RegExp(`^\\s+${name}: (.+)$`, "m"))?.[1];
  expect(line).toBeDefined();
  return JSON.parse(JSON.parse(line ?? '""')) as Record<string, unknown>;
}

type Container = { environment?: unknown; stopTimeout?: unknown; secrets?: unknown };
const container = (td: Record<string, unknown>) =>
  (td.containerDefinitions as Container[] | undefined)?.[0] ?? {};

describe("083 T8311 the app's plain environment and stop grace on ECS", () => {
  for (const [name, sets, timeout] of [
    ["Fargate", [], 120],
    ["ECS on EC2", ["compute.service=ecs-ec2", "compute.desiredCount=2"], 150],
  ] as const) {
    it(`${name}: the web and worker containers get each variable, the web its stop grace`, () => {
      const { compute, workflow } = rendered(target([...sets]), {
        appEnv: APP_ENV,
        stopGraceSeconds: 150,
      });
      const web = compute.slice(compute.indexOf('resource "aws_ecs_task_definition" "app"'));
      expect(web).toMatch(/name\s+= "APP_ENV"\n\s+value = "prod"/);
      expect(web).toMatch(/name\s+= "OPSCREW_PHP_MEMORY_LIMIT"\n\s+value = "256M"/);
      expect(web).toMatch(new RegExp(`stopTimeout\\s+= ${timeout}`));
      const worker = compute.slice(compute.indexOf('resource "aws_ecs_task_definition" "worker"'));
      expect(worker).toMatch(/name\s+= "APP_ENV"\n\s+value = "prod"/);

      // The deploy's revision carries the same, sorted by name, so it never differs from the HCL.
      const env = [
        { name: "APP_ENV", value: "prod" },
        { name: "OPSCREW_PHP_MEMORY_LIMIT", value: "256M" },
      ];
      const td = container(workflowJson(workflow, "TASK_DEFINITION"));
      expect(td.environment).toEqual(env);
      expect(td.stopTimeout).toBe(timeout);
      const workers = workflowJson(workflow, "WORKER_TASK_DEFINITIONS");
      expect(container(workers.queue as Record<string, unknown>).environment).toEqual(env);
    });
  }

  it("without them, nothing changes: no environment and ECS's default stop timeout", () => {
    const { compute, workflow } = rendered(target(), {});
    const web = compute.slice(compute.indexOf('resource "aws_ecs_task_definition" "app"'));
    const definition = web.split('resource "aws_ecs_service"')[0];
    expect(definition).not.toMatch(/environment\s+= \[/);
    expect(definition).not.toContain("stopTimeout");
    const td = container(workflowJson(workflow, "TASK_DEFINITION"));
    expect(td.environment).toBeUndefined();
    expect(td.stopTimeout).toBeUndefined();
  });

  it("refuses a planned secret's name as a plain variable, in the HCL and the workflow", () => {
    const t = target();
    expect(() => rendered(t, { appEnv: { APP_SECRET: "x" }, secretNames: ["APP_SECRET"] })).toThrow(
      /APP_SECRET is one of the app's secrets/,
    );
    expect(() =>
      renderAwsDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
        branch: "main",
        target: t,
        secretNames: ["APP_SECRET"],
        appEnv: { APP_SECRET: "x" },
      }),
    ).toThrow(/APP_SECRET is one of the app's secrets/);
  });

  it("refuses plain variables on a compute that can't take them, and bad names or values", () => {
    const lambda = target(["compute.service=lambda-web"]);
    expect(() =>
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: "infra",
        target: lambda,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        appEnv: APP_ENV,
      }),
    ).toThrow(/only on ECS, not on lambda-web/);
    expect(() => rendered(target(), { appEnv: { "1BAD": "x" } })).toThrow(/can't name a variable/);
    expect(() => rendered(target(), { appEnv: { A: "x\ny" } })).toThrow(/single line/);
    expect(() => rendered(target(), { appEnv: { A: "${{ secrets.X }}" } })).toThrow(
      /GitHub Actions would evaluate/,
    );
  });
});
