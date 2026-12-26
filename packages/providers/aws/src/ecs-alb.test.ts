import { describe, expect, it } from "vitest";
import {
  AWS_MANAGED_PROVIDER,
  AWS_UNIT_RATES_USD,
  applyAwsOverrides,
  designAwsTarget,
  renderAwsHcl,
} from "./index";

const webFacts = {
  appKind: "fullstack" as const,
  languages: ["python" as const],
  services: [],
  cronJobs: [],
};
const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 80, currency: "USD" as const },
};

function render(
  target: ReturnType<typeof designAwsTarget>["target"],
  extra: { domain?: string; containerPort?: number; healthPath?: string } = {},
): Map<string, string> {
  return new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      ...extra,
    }).map((f) => [f.path, f.content]),
  );
}

function roundTo2(n: number): number {
  return Math.round(n * 100) / 100;
}

describe("034 AWS ECS web compute behind an Application Load Balancer (ADR 0040 D7)", () => {
  it("puts ecs-fargate web tasks behind an internet-facing ALB reachable only from the ALB", () => {
    const { target } = designAwsTarget({ facts: webFacts, requirements, preset: "balanced" });
    expect(target.components.compute?.config.alb).toBe(true);
    const files = render(target, { containerPort: 3000, healthPath: "/healthz" });
    const compute = files.get("infra/compute.tf") ?? "";

    expect(compute).toContain('resource "aws_lb" "app"');
    expect(compute).toContain("internal                   = false");
    expect(compute).toContain('load_balancer_type         = "application"');
    expect(compute).toContain("subnets                    = local.public_subnet_ids");
    expect(compute).toContain("security_groups            = [aws_security_group.alb.id]");

    expect(compute).toContain('resource "aws_lb_target_group" "app"');
    expect(compute).toContain('target_type          = "ip"');
    expect(compute).toContain("port                 = 3000");
    expect(compute).toContain('path    = "/healthz"');

    expect(compute).toContain('resource "aws_lb_listener" "http"');
    expect(compute).toContain('type             = "forward"');
    expect(compute).not.toContain('resource "aws_lb_listener" "https"');

    // ALB security group: 80/443 from the internet; app tasks admit the port only from the ALB.
    const albSg = compute.slice(
      compute.indexOf('resource "aws_security_group" "alb"'),
      compute.indexOf('resource "aws_lb" "app"'),
    );
    expect(albSg).toContain("from_port   = 80");
    expect(albSg).toContain("from_port   = 443");
    const appSg = compute.slice(
      compute.indexOf('resource "aws_security_group" "app"'),
      compute.indexOf('resource "aws_ecs_service" "app"'),
    );
    expect(appSg).toContain("security_groups = [aws_security_group.alb.id]");
    expect(appSg).toContain("from_port       = 3000");
    expect(appSg.split("ingress {")[1]?.split("egress {")[0]).not.toContain("0.0.0.0/0");

    // ECS service: registered in the target group, rolling deploys keep a healthy task serving.
    expect(compute).toContain("containerPort = 3000");
    expect(compute).toContain("load_balancer {");
    expect(compute).toContain("target_group_arn = aws_lb_target_group.app.arn");
    expect(compute).toContain('container_name   = "app"');
    expect(compute).toContain("container_port   = 3000");
    expect(compute).toContain("health_check_grace_period_seconds  = 60");
    expect(compute).toContain("deployment_minimum_healthy_percent = 100");
    expect(compute).toContain("deployment_maximum_percent         = 200");
    expect(compute).toContain("depends_on = [aws_lb_listener.http]");
    expect(compute).toContain("ignore_changes = [task_definition]");
    // ADR 0040 D9 stays: lean/noNat tasks keep public subnets + public IP for ECR without NAT.
    expect(compute).toContain("assign_public_ip = true");

    const outputs = files.get("infra/outputs.tf") ?? "";
    expect(outputs).toContain('output "app_endpoint"');
    expect(outputs).toContain("value       = aws_lb.app.dns_name");
  });

  it("defaults the container port and health path when the caller gives none", () => {
    const { target } = designAwsTarget({ facts: webFacts, requirements, preset: "balanced" });
    const compute = render(target).get("infra/compute.tf") ?? "";
    expect(compute).toContain("port                 = 8080");
    expect(compute).toContain('path    = "/health"');
  });

  it("serves HTTPS with the issued ACM certificate and redirects HTTP once edge.httpsListener is set", () => {
    const { target } = designAwsTarget({ facts: webFacts, requirements, preset: "balanced" });
    const pending = render(target, { domain: "shop.example.com" }).get("infra/compute.tf") ?? "";
    expect(pending).not.toContain('resource "aws_lb_listener" "https"');
    expect(pending).not.toContain("aws_acm_certificate_validation");
    expect(pending).toContain('type             = "forward"');

    const issued = applyAwsOverrides(target, ["edge.httpsListener=true"]).target;
    const compute = render(issued, { domain: "shop.example.com" }).get("infra/compute.tf") ?? "";
    expect(compute).toContain('resource "aws_acm_certificate_validation" "app"');
    expect(compute).toContain('resource "aws_lb_listener" "https"');
    expect(compute).toContain('protocol          = "HTTPS"');
    expect(compute).toContain(
      "certificate_arn   = aws_acm_certificate_validation.app.certificate_arn",
    );
    expect(compute).toContain('type = "redirect"');
    expect(compute).toContain('protocol    = "HTTPS"');
    expect(compute).toContain('status_code = "HTTP_301"');
    expect(compute).toContain("depends_on = [aws_lb_listener.http, aws_lb_listener.https]");

    // No certificate without a domain: the flag alone never renders an HTTPS listener.
    expect(render(issued).get("infra/compute.tf")).not.toContain(
      'resource "aws_lb_listener" "https"',
    );
  });

  it("keeps production-ha tasks in private subnets behind an ALB in the public subnets", () => {
    const { target } = designAwsTarget({ facts: webFacts, requirements, preset: "production-ha" });
    const compute = render(target, { containerPort: 8000 }).get("infra/compute.tf") ?? "";
    expect(compute).toContain("subnets                    = local.public_subnet_ids");
    expect(compute).toContain("subnets          = local.private_subnet_ids");
    expect(compute).toContain("assign_public_ip = false");
    expect(compute).toContain("desired_count                      = var.stopped ? 0 : 2");
  });

  it("puts ecs-ec2 web tasks behind the ALB too", () => {
    const { target } = designAwsTarget({
      facts: webFacts,
      requirements,
      preset: "balanced",
      computeOverride: "ecs-ec2",
    });
    expect(target.components.compute?.config.alb).toBe(true);
    const compute = render(target, { containerPort: 3000 }).get("infra/compute.tf") ?? "";
    // On the instances of its capacity provider (#87), registered by instance and host port.
    expect(compute).toContain("capacity_provider = aws_ecs_capacity_provider.ec2.name");
    expect(compute).toContain('target_type          = "instance"');
    expect(compute).toContain('resource "aws_lb" "app"');
    expect(compute).toContain("container_port   = 3000");
  });

  it("gives a worker app (no web port) no ALB, no port and no ALB cost", () => {
    const web = designAwsTarget({ facts: webFacts, requirements, preset: "balanced" });
    const worker = designAwsTarget({
      facts: { ...webFacts, appKind: "worker" },
      requirements,
      preset: "balanced",
    });
    expect(worker.target.compute).toBe("ecs-fargate");
    expect(worker.target.components.compute?.config.alb).toBe(false);
    expect(worker.target.components.compute?.why).not.toContain("ALB");
    const webUsd = web.target.components.compute?.monthlyCostUsd ?? 0;
    const workerUsd = worker.target.components.compute?.monthlyCostUsd ?? 0;
    expect(roundTo2(webUsd - workerUsd)).toBe(
      AWS_UNIT_RATES_USD.albBaseMonthly + 2 * AWS_UNIT_RATES_USD.publicIpv4Monthly,
    );

    const files = render(worker.target, { containerPort: 3000 });
    const compute = files.get("infra/compute.tf") ?? "";
    expect(compute).toContain('resource "aws_ecs_service" "app"');
    expect(compute).not.toContain("aws_lb");
    expect(compute).not.toContain("load_balancer {");
    expect(compute).not.toContain("portMappings");
    expect(compute).not.toContain("health_check_grace_period_seconds");
    expect(compute).not.toContain("ingress {");
    expect(files.get("infra/outputs.tf")).not.toContain("app_endpoint");
  });
});

describe("034 the provider contract carries the plan's port and health route (#87)", () => {
  it("renderHcl checks the plan's health route on the ALB, renderWorkflow deploys its port", () => {
    const { target } = designAwsTarget({ facts: webFacts, requirements, preset: "balanced" });
    const files = AWS_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target,
      githubRepo: "acme/shop",
      containerPort: 3000,
      healthPath: "/up",
    });
    const compute = files?.find((f) => f.path.endsWith("compute.tf"))?.content ?? "";
    expect(compute).toContain('path    = "/up"');
    expect(compute).toContain("container_port   = 3000");

    const lightsail = applyAwsOverrides(target, ["compute.service=lightsail-containers"]).target;
    const workflow = AWS_MANAGED_PROVIDER.renderWorkflow?.({
      appName: "shop",
      environment: "prod",
      target: lightsail,
      containerPort: 3000,
      healthPath: "/up",
    });
    expect(workflow?.content).toContain('APP_PORT: "3000"');
    expect(workflow?.content).toContain('HEALTH_PATH: "/up"');
  });
});
