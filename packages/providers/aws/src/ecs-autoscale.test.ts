// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { describe, expect, it } from "vitest";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  checkEcsAutoscaleBudget,
  designAwsTarget,
  ecsAutoscaleConfig,
  ecsAutoscaleMaxMonthlyCost,
  ecsAutoscaleSummary,
  renderAwsHcl,
} from "./index";

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function fargateTarget(
  sets: string[] = [],
  appKind: "fullstack" | "worker" = "fullstack",
  preset: "balanced" | "production-ha" = "balanced",
) {
  const { target } = designAwsTarget({
    facts: { appKind, languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset,
  });
  return applyAwsOverrides(target, sets);
}

function ec2Target(sets: string[] = []) {
  const { target } = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset: "balanced",
    computeOverride: "ecs-ec2",
  });
  return applyAwsOverrides(target, sets);
}

function render(target: ReturnType<typeof fargateTarget>["target"], endpointUrl?: string) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    ...(endpointUrl === undefined ? {} : { endpointUrl }),
  });
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  return {
    compute: byPath.get("infra/compute.tf") ?? "",
    iam: byPath.get("infra/iam-oidc.tf") ?? "",
    providers: byPath.get("infra/providers.tf") ?? "",
  };
}

describe("058 AWS ECS Application Auto Scaling (ADR 0042 D11)", () => {
  it("renders target tracking for CPU and ALB requests per target, ignores desired_count, and disables scale-in by default", () => {
    const res = fargateTarget([
      "compute.minCopies=1",
      "compute.maxCopies=4",
      "compute.cpuTargetPercent=70",
      "compute.requestsPerTarget=500",
      "pins.budgetCapUsd=120",
    ]);
    const autoscale = ecsAutoscaleConfig(res.target);
    expect(autoscale).toEqual({
      minCopies: 1,
      maxCopies: 4,
      cpuTargetPercent: 70,
      requestsPerTarget: 500,
      scaleOutCooldownSeconds: 60,
      scaleInCooldownSeconds: 300,
      allowScaleInRemoval: false,
      budgetCapUsd: 120,
    });
    expect(res.target.components.compute?.config.monthlyBudgetCapUsd).toBeUndefined();
    expect(res.warnings.some((w) => w.includes("ECS Application Auto Scaling"))).toBe(false);

    if (autoscale === undefined) return;
    const summary = ecsAutoscaleSummary(res.target, autoscale, "opscrew-shop-prod");
    expect(
      AWS_MANAGED_PROVIDER.describeAutoscale?.({
        target: res.target,
        serviceName: "opscrew-shop-prod",
      }),
    ).toEqual({ summary, allowScaleInRemoval: false });
    expect(summary).toContain("opscrew-shop-prod");
    expect(summary).toContain("fixed prices only");
    expect(summary).toContain("ALB LCU, data transfer, and logs");
    expect(summary).toContain("task count only rises");
    expect(summary).toContain(
      "anyone who can push to the deploy branch, edit the deploy workflow, or use its GitHub environment",
    );
    expect(summary).toContain("only pulls an elevated count back on a scale-in alarm");
    expect(summary).not.toMatch(/reconcil/i);

    const { compute, iam, providers } = render(res.target, "http://localhost:4566");
    expect(providers).toContain('appautoscaling = "http://localhost:4566"');
    expect(compute).toContain("ignore_changes = [task_definition, desired_count]");
    expect(compute).toContain('resource "aws_appautoscaling_target" "app"');
    expect(compute).toContain("min_capacity       = 1");
    expect(compute).toContain("max_capacity       = 4");
    expect(compute).toContain('scalable_dimension = "ecs:service:DesiredCount"');
    expect(compute).toContain('service_namespace  = "ecs"');
    expect(compute).toContain(
      'resource_id        = "service/${aws_ecs_cluster.app.name}/${aws_ecs_service.app.name}"',
    );
    expect(compute).toContain('resource "aws_appautoscaling_policy" "app_cpu"');
    expect(compute).toContain('predefined_metric_type = "ECSServiceAverageCPUUtilization"');
    expect(compute).toContain("target_value       = 70");
    expect(compute).toContain("scale_out_cooldown = 60");
    expect(compute).toContain("scale_in_cooldown  = 300");
    expect(compute).toContain("disable_scale_in   = true");

    expect(compute).toContain('resource "aws_appautoscaling_policy" "app_alb_requests"');
    expect(compute).toContain('predefined_metric_type = "ALBRequestCountPerTarget"');
    expect(compute).toContain(
      'resource_label         = "${aws_lb.app.arn_suffix}/${aws_lb_target_group.app.arn_suffix}"',
    );
    expect(compute).toContain("target_value       = 500");

    // Deploy role must never receive application-autoscaling or EC2 autoscaling permissions.
    expect(iam).not.toContain("application-autoscaling:");
    expect(iam).not.toContain("autoscaling:");
  });

  it("enables scale-in (disable_scale_in = false) and custom cooldowns when allowScaleInRemoval=true", () => {
    const res = fargateTarget([
      "compute.minCopies=2",
      "compute.maxCopies=5",
      "compute.cpuTargetPercent=65",
      "compute.scaleOutCooldownSeconds=90",
      "compute.scaleInCooldownSeconds=420",
      "compute.allowScaleInRemoval=true",
      "pins.budgetCapUsd=150",
    ]);
    expect(res.target.components.compute?.config.desiredCount).toBe(2);
    expect(res.target.components.compute?.config.monthlyBudgetCapUsd).toBeUndefined();
    const { compute } = render(res.target);
    expect(compute).toContain("desired_count                      = var.stopped ? 0 : 2");
    expect(compute).toContain("scale_out_cooldown = 90");
    expect(compute).toContain("scale_in_cooldown  = 420");
    expect(compute).toContain("disable_scale_in   = false");
    expect(compute).not.toContain("app_alb_requests");
  });

  it("bounds ECS on EC2 Auto Scaling group to minCopies..maxCopies, keeps instance_refresh within max_size, and checks budget at maxCopies instances", () => {
    const res = ec2Target([
      "compute.minCopies=1",
      "compute.maxCopies=3",
      "compute.cpuTargetPercent=75",
      "pins.budgetCapUsd=140",
    ]);
    const autoscale = ecsAutoscaleConfig(res.target);
    expect(autoscale).toBeDefined();
    if (autoscale === undefined) return;
    const maxCost = ecsAutoscaleMaxMonthlyCost(res.target, autoscale);
    expect(maxCost.maxTotalMonthlyUsd).toBeLessThanOrEqual(140);
    expect(ecsAutoscaleSummary(res.target, autoscale, "opscrew-shop-prod")).toContain(
      "EC2 Auto Scaling group (autoscaling:*)",
    );

    const { compute } = render(res.target);
    expect(compute).toContain("min_size              = 1");
    expect(compute).toContain("max_size              = 3");
    // Keyed on maxInstances === 1, not minInstances === 1, so an AMI refresh at maxCopies
    // never launches beyond max_size / the monthly budget cap.
    expect(compute).toContain("min_healthy_percentage       = 50");
    expect(compute).toContain("max_healthy_percentage       = 100");
    expect(compute).toContain('resource "aws_appautoscaling_target" "app"');
    expect(compute).toContain("ignore_changes = [task_definition, desired_count]");
  });

  it("refuses at design and render time when fixed cost plus maxCopies tasks exceeds the monthly cap", () => {
    expect(() =>
      fargateTarget([
        "compute.minCopies=1",
        "compute.maxCopies=10",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=50",
      ]),
    ).toThrow(/exceeds the monthly budget cap of \$50\.00\/mo/);

    // Even if a plan.yaml is hand-edited after design to lower pins.budgetCapUsd below max cost,
    // renderAwsHcl refuses it fail-closed.
    const ok = fargateTarget([
      "compute.minCopies=1",
      "compute.maxCopies=4",
      "compute.cpuTargetPercent=70",
      "pins.budgetCapUsd=150",
    ]).target;
    const tampered = structuredClone(ok);
    tampered.pins.budgetCapUsd = 30;
    const parsed = ecsAutoscaleConfig(tampered);
    expect(parsed?.budgetCapUsd).toBe(30);
    expect(() => checkEcsAutoscaleBudget(tampered, parsed as NonNullable<typeof parsed>)).toThrow(
      /exceeds the monthly budget cap/,
    );
    expect(() => render(tampered)).toThrow(/exceeds the monthly budget cap/);
  });

  it("refuses autoscaling on non-ECS computes, worker apps with ALB requests trigger, unpriced instance types, missing cap, or invalid bounds", () => {
    // Non-ECS compute
    expect(() =>
      fargateTarget([
        "compute.service=lightsail-containers",
        "compute.minCopies=1",
        "compute.maxCopies=3",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=100",
      ]),
    ).toThrow(/works only on ecs-fargate or ecs-ec2/);

    // Worker app (no ALB) cannot use ALBRequestCountPerTarget
    expect(() =>
      fargateTarget(
        [
          "compute.minCopies=1",
          "compute.maxCopies=3",
          "compute.requestsPerTarget=500",
          "pins.budgetCapUsd=100",
        ],
        "worker",
      ),
    ).toThrow(/requires an Application Load Balancer/);

    // Unpriced EC2 instance type cannot prove cap
    expect(() =>
      ec2Target([
        "compute.instanceType=c7g.large",
        "compute.minCopies=1",
        "compute.maxCopies=3",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=500",
      ]),
    ).toThrow(/no price for this compute configuration/);

    // Missing budget cap (pins.budgetCapUsd is the single cap field; compute.monthlyBudgetCapUsd is ignored)
    expect(() =>
      fargateTarget(["compute.minCopies=1", "compute.maxCopies=3", "compute.cpuTargetPercent=70"]),
    ).toThrow(/requires a positive monthly USD budget cap/);
    expect(() =>
      fargateTarget([
        "compute.minCopies=1",
        "compute.maxCopies=3",
        "compute.cpuTargetPercent=70",
        "compute.monthlyBudgetCapUsd=150",
      ]),
    ).toThrow(/requires a positive monthly USD budget cap/);

    // Missing trigger
    expect(() =>
      fargateTarget(["compute.minCopies=1", "compute.maxCopies=3", "pins.budgetCapUsd=150"]),
    ).toThrow(/requires at least one target-tracking trigger/);

    // maxCopies <= minCopies
    expect(() =>
      fargateTarget([
        "compute.minCopies=3",
        "compute.maxCopies=3",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=150",
      ]),
    ).toThrow(/maxCopies \(3\) must be greater than compute\.minCopies \(3\)/);

    // Explicit desiredCount outside [minCopies, maxCopies]
    expect(() =>
      fargateTarget([
        "compute.minCopies=2",
        "compute.maxCopies=4",
        "compute.desiredCount=5",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=200",
      ]),
    ).toThrow(/desiredCount \(5\) must be a whole number between/);
  });

  it("leaves non-autoscaling ECS services unchanged (no appautoscaling resources, ignore_changes keeps task_definition only)", () => {
    const res = fargateTarget([]);
    expect(ecsAutoscaleConfig(res.target)).toBeUndefined();
    const { compute } = render(res.target);
    expect(compute).not.toContain("aws_appautoscaling_target");
    expect(compute).toContain("ignore_changes = [task_definition]");
  });
});
