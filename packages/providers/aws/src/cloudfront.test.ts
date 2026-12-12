import type { AwsComputeKind, UserScale } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { designAwsTarget } from "./design";
import { renderAwsHcl } from "./hcl";
import {
  AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER,
  CLOUDFRONT_PROBE_FUNCTION_CODE,
  CLOUDFRONT_PROBE_PATHS,
} from "./hcl/cloudfront";
import { applyAwsOverrides } from "./overrides";
import { AWS_CLOUDFRONT_TRAFFIC, cloudFrontMonthlyUsd } from "./pricing";

function design(
  compute: AwsComputeKind,
  options: { users?: UserScale; appKind?: "fullstack" | "worker"; region?: string } = {},
) {
  return designAwsTarget({
    facts: {
      appKind: options.appKind ?? "fullstack",
      languages: ["python"],
      services: [],
      cronJobs: [],
    },
    requirements: {
      region: "us-east",
      expectedMonthlyUsers: options.users ?? "1k-10k",
      uptime: "standard",
      dataCriticality: "important",
      budgetMonthly: { amount: 200, currency: "USD" },
    },
    preset: "balanced",
    computeOverride: compute,
    ...(options.region === undefined ? {} : { pins: { region: options.region } }),
  }).target;
}

function render(sets: readonly string[], compute: AwsComputeKind = "ecs-fargate") {
  const target = applyAwsOverrides(design(compute), sets).target;
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: ".",
    target,
    domain: "shop.example.com",
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    sshAllowedCidrs: ["0.0.0.0/0"],
  });
  const file = (name: string) => files.find((f) => f.path === `./${name}`)?.content ?? "";
  return { target, files, file };
}

describe("CloudFront's price (research R8.6)", () => {
  it("counts GB out, HTTPS requests and Function calls past their free tiers", () => {
    expect(
      cloudFrontMonthlyUsd({ monthlyRequests: 1_000_000, monthlyGbOut: 50 }, "us-east-1"),
    ).toBe(0);
    // 8M Function calls past the free 2M: $0.80.
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["1k-10k"], "us-east-1")).toBe(0.8);
    // 4,000 GB * $0.085 + 9,000 * $0.01 + 98 * $0.10.
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["10k-100k"], "us-east-1")).toBe(439.8);
    // Europe's request rate: 9,000 * $0.012.
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["10k-100k"], "eu-central-1")).toBe(457.8);
  });
});

describe("design offers CloudFront where the origin can admit CloudFront alone (T3413)", () => {
  it("lists it with its price as an alternative on ECS behind the ALB and on ec2-compose", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2", "ec2-compose"] as const) {
      const edge = design(compute, { users: "10k-100k" }).components.edge;
      expect(edge?.service).toBe("cloudflare-dns-acm");
      const offer = edge?.alternatives.find((a) => a.service === "cloudfront-acm");
      expect(offer?.monthlyCostUsd).toBe(439.8);
      expect(offer?.whyNot).toContain("--set pins.cloudFront=true");
      expect(offer?.whyNot).toContain("$0.085/GB");
    }
  });

  it("doesn't offer it on Lightsail, Lambda or an ECS worker app", () => {
    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      expect(design(compute).components.edge?.alternatives).toEqual([]);
    }
    expect(design("ecs-fargate", { appKind: "worker" }).components.edge?.alternatives).toEqual([]);
  });

  it("picks it with pins.cloudFront, says why and prices it", () => {
    const { target } = render(["pins.cloudFront=true"]);
    const edge = target.components.edge;
    expect(edge?.service).toBe("cloudfront-acm");
    expect(edge?.monthlyCostUsd).toBe(0.8);
    expect(edge?.why).toContain("admits only CloudFront's managed prefix list");
    expect(edge?.why).toContain("secret origin header");
    expect(edge?.alternatives[0]?.service).toBe("cloudflare-dns-acm");
    expect(target.pins.cloudFront).toBe(true);
  });

  it("refuses the pin on Lightsail and Lambda in plain words", () => {
    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      expect(() => applyAwsOverrides(design(compute), ["pins.cloudFront=true"])).toThrow(
        /no security group to hold CloudFront's prefix list/,
      );
    }
    expect(() =>
      applyAwsOverrides(design("ecs-fargate"), [
        "pins.cloudFront=true",
        "compute.service=lightsail-containers",
      ]),
    ).toThrow(/CloudFront/);
  });

  it("turns back off with the pin, keeping the edge's other settings", () => {
    const on = applyAwsOverrides(design("ecs-fargate"), [
      "pins.cloudFront=true",
      "edge.httpsListener=true",
    ]).target;
    const off = applyAwsOverrides(on, ["pins.cloudFront=false"]).target;
    expect(off.components.edge?.service).toBe("cloudflare-dns-acm");
    expect(off.components.edge?.config.httpsListener).toBe(true);
    expect(off.components.edge?.config.cloudFront).toBeUndefined();
  });
});

describe("CloudFront's HCL in front of the load balancer (T3413)", () => {
  it("admits only CloudFront's prefix lists, each in its own group, on 443", () => {
    const { file } = render(["pins.cloudFront=true"]);
    const cloudfront = file("cloudfront.tf");
    expect(cloudfront).toContain('name = "com.amazonaws.global.cloudfront.origin-facing"');
    expect(cloudfront).toContain('name = "com.amazonaws.global.ipv6.cloudfront.origin-facing"');
    expect(cloudfront).toContain(
      "prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_ipv4.id",
    );
    expect(cloudfront.match(/from_port {9}= 443/g)).toHaveLength(2);
    const compute = file("compute.tf");
    expect(compute).not.toContain('cidr_blocks = ["0.0.0.0/0"]\n  }\n\n  ingress');
    expect(compute).not.toContain("HTTPS from the internet");
    expect(compute).toContain(
      "security_groups            = [aws_security_group.alb.id, aws_security_group.cloudfront_ipv4.id, aws_security_group.cloudfront_ipv6.id]",
    );
  });

  it("creates the viewer certificate in us-east-1 and waits for it before the distribution", () => {
    const before = render(["pins.cloudFront=true"]);
    const cloudfront = before.file("cloudfront.tf");
    expect(cloudfront).toContain(
      'provider          = aws.us_east_1\n  domain_name       = "shop.example.com"',
    );
    expect(cloudfront).not.toContain("aws_cloudfront_distribution");
    expect(before.file("outputs.tf")).not.toContain("app_endpoint");
    expect(before.file("outputs.tf")).toContain(
      "distinct(concat([\n    for dvo in aws_acm_certificate.app.domain_validation_options",
    );
    expect(before.file("outputs.tf")).toContain(
      "aws_acm_certificate.cloudfront.domain_validation_options",
    );
  });

  it("answers 403 on the load balancer without the origin header, which never reaches the HCL", () => {
    const { file, files } = render(["pins.cloudFront=true", "edge.httpsListener=true"]);
    const compute = file("compute.tf");
    expect(compute).toMatch(/resource "aws_lb_listener" "https" \{[\s\S]*?status_code {2}= "403"/);
    expect(compute).toContain('resource "aws_lb_listener_rule" "cloudfront_origin"');
    expect(compute).toContain('http_header_name = "X-OpsCrew-Origin-Token"');
    expect(compute).toContain("ignore_changes       = [action, condition]");
    expect(compute).toContain("replace_triggered_by = [aws_lb_target_group.app.id]");
    const cloudfront = file("cloudfront.tf");
    expect(cloudfront).toContain(`value = "${AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER}"`);
    expect(cloudfront).toContain("ignore_changes = [origin]");
    expect(compute).toContain(`values           = ["${AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER}"]`);
    expect(files.map((f) => f.content).join("\n")).not.toMatch(/[0-9a-f]{64}/);
  });

  it("blocks the probe paths on viewer request and caches nothing by default", () => {
    const { file } = render(["pins.cloudFront=true", "edge.httpsListener=true"]);
    const cloudfront = file("cloudfront.tf");
    expect(cloudfront).toContain('runtime = "cloudfront-js-2.0"');
    expect(cloudfront).toContain('event_type   = "viewer-request"');
    expect(cloudfront).toContain('cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"');
    expect(cloudfront).toContain(
      'origin_request_policy_id = "216adef6-5c7f-47e4-b989-5492eafa07d3"',
    );
    expect(cloudfront).toContain('origin_protocol_policy = "https-only"');
    expect(cloudfront).toContain('aliases         = ["shop.example.com"]');
    expect(cloudfront).toContain(
      "acm_certificate_arn      = aws_acm_certificate_validation.cloudfront.certificate_arn",
    );
    expect(cloudfront).toContain("domain_name = aws_lb.app.dns_name");
    const outputs = file("outputs.tf");
    expect(outputs).toContain("value       = aws_cloudfront_distribution.app.domain_name");
    expect(outputs).toContain('output "cloudfront_origin_rule_arn"');
    expect(outputs).toContain('output "alb_target_group_arn"');
  });

  it("points the domain at the distribution with Route 53 alias records when DNS is there", () => {
    const { file } = render([
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.route53Zone=example.com",
    ]);
    const cloudfront = file("cloudfront.tf");
    expect(cloudfront).toContain('data "aws_route53_zone" "app" {\n  name = "example.com"');
    expect(cloudfront).toContain('type    = "A"');
    expect(cloudfront).toContain('type    = "AAAA"');
    expect(cloudfront).toContain(
      "zone_id                = aws_cloudfront_distribution.app.hosted_zone_id",
    );
    expect(
      render(["pins.cloudFront=true", "edge.httpsListener=true"]).file("cloudfront.tf"),
    ).not.toContain("aws_route53_record");
  });

  it("refuses CloudFront without the app's domain", () => {
    const target = applyAwsOverrides(design("ecs-fargate"), ["pins.cloudFront=true"]).target;
    expect(() =>
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: ".",
        target,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
      }),
    ).toThrow(/needs the app's domain/);
  });
});

describe("CloudFront's HCL in front of an ec2-compose host (T3413)", () => {
  it("drops the host's web ingress, keeps SSH, and points the distribution at its Elastic IP", () => {
    const { file } = render(["pins.cloudFront=true", "edge.httpsListener=true"], "ec2-compose");
    const compute = file("compute.tf");
    expect(compute).not.toContain("to Caddy");
    expect(compute).toContain("SSH for the OpsCrew deploy");
    expect(compute).toContain(
      "vpc_security_group_ids      = [aws_security_group.app.id, aws_security_group.cloudfront_ipv4.id, aws_security_group.cloudfront_ipv6.id]",
    );
    expect(file("cloudfront.tf")).toContain("domain_name = aws_eip.app.public_dns");
    const outputs = file("outputs.tf");
    expect(outputs).toContain("value       = aws_cloudfront_distribution.app.domain_name");
    expect(outputs).toContain('output "instance_public_ip"');
    expect(outputs).not.toContain("cloudfront_origin_rule_arn");
  });
});

describe("the CloudFront Function blocks probes for secrets and admin panels", () => {
  const handler = new Function(`${CLOUDFRONT_PROBE_FUNCTION_CODE}\nreturn handler;`)() as (event: {
    request: { uri: string };
  }) => { statusCode?: number; uri?: string };

  it("answers 403 to each of Bunny.net's probe paths, and passes everything else", () => {
    for (const path of CLOUDFRONT_PROBE_PATHS) {
      expect(handler({ request: { uri: `/app${path}x` } }).statusCode).toBe(403);
    }
    expect(handler({ request: { uri: "/WP-ADMIN/" } }).statusCode).toBe(403);
    expect(handler({ request: { uri: "/environment" } })).toEqual({ uri: "/environment" });
    expect(handler({ request: { uri: "/" } })).toEqual({ uri: "/" });
  });
});
