import type { AwsComputeKind, UserScale } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { designAwsTarget } from "./design";
import { renderAwsHcl } from "./hcl";
import { CLOUDFRONT_PROBE_FUNCTION_CODE, CLOUDFRONT_PROBE_PATHS } from "./hcl/cloudfront";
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

function render(sets: readonly string[], options: { www?: boolean } = {}) {
  const target = applyAwsOverrides(design("ecs-fargate"), sets).target;
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: ".",
    target,
    domain: "shop.example.com",
    ...(options.www === true ? { wwwAlias: true } : {}),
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

describe("design offers CloudFront in front of an ECS app's load balancer (T3413)", () => {
  it("lists it with its price as an alternative on ECS behind the ALB", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2"] as const) {
      const edge = design(compute, { users: "10k-100k" }).components.edge;
      expect(edge?.service).toBe("cloudflare-dns-acm");
      const offer = edge?.alternatives.find((a) => a.service === "cloudfront-acm");
      expect(offer?.monthlyCostUsd).toBe(439.8);
      expect(offer?.whyNot).toContain("--set pins.cloudFront=true");
      expect(offer?.whyNot).toContain("$0.085/GB");
    }
  });

  it("doesn't offer it on ec2-compose, Lightsail, Lambda or an ECS worker app", () => {
    for (const compute of ["ec2-compose", "lightsail-containers", "lambda-web"] as const) {
      expect(design(compute).components.edge?.alternatives).toEqual([]);
    }
    expect(design("ecs-fargate", { appKind: "worker" }).components.edge?.alternatives).toEqual([]);
  });

  it("picks it with pins.cloudFront, says why and prices it", () => {
    const { target } = render(["pins.cloudFront=true"]);
    const edge = target.components.edge;
    expect(edge?.service).toBe("cloudfront-acm");
    expect(edge?.monthlyCostUsd).toBe(0.8);
    expect(edge?.why).toContain("reached only through CloudFront's VPC origin");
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

  it("refuses the pin on ec2-compose for now, in plain words that name no task", () => {
    let message = "";
    try {
      applyAwsOverrides(design("ec2-compose"), ["pins.cloudFront=true"]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/can't put CloudFront in front of ec2-compose yet.*a later release/);
    expect(message).not.toMatch(/T\d{4}/);
  });

  it("says that turning it on replaces the load balancer, and where the app is unreachable", () => {
    const { warnings } = applyAwsOverrides(design("ecs-fargate"), ["pins.cloudFront=true"]);
    expect(warnings.join("\n")).toMatch(
      /replaces its internet-facing load balancer with an internal one.*unreachable at the load balancer's old address until the domain points at CloudFront/s,
    );
  });

  it("rebuilds the edge when pins.keepCloudflareDns changes alone", () => {
    const on = applyAwsOverrides(design("ecs-fargate"), ["pins.cloudFront=true"]).target;
    expect(on.components.edge?.config.keepCloudflareDns).toBe(true);
    const route53 = applyAwsOverrides(on, ["pins.keepCloudflareDns=false"]).target;
    expect(route53.components.edge?.service).toBe("cloudfront-acm");
    expect(route53.components.edge?.config.keepCloudflareDns).toBe(false);
    expect(route53.components.edge?.monthlyCostUsd).toBe(
      (on.components.edge?.monthlyCostUsd ?? 0) + 0.5,
    );
    const plain = applyAwsOverrides(design("ecs-fargate"), ["pins.keepCloudflareDns=false"]);
    expect(plain.target.components.edge?.service).toBe("route53-acm");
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

describe("CloudFront's HCL: an internal load balancer behind a VPC origin (T3413)", () => {
  const LIVE = ["pins.cloudFront=true", "edge.httpsListener=true"];

  it("keeps the load balancer as it was until the certificates are issued, adding only CloudFront's", () => {
    const before = render(["pins.cloudFront=true"]);
    const cloudfront = before.file("cloudfront.tf");
    expect(cloudfront).toContain(
      'provider          = aws.us_east_1\n  domain_name       = "shop.example.com"',
    );
    expect(cloudfront).not.toContain("aws_cloudfront_distribution");
    expect(cloudfront).not.toContain("aws_cloudfront_vpc_origin");
    const compute = before.file("compute.tf");
    expect(compute).toContain("internal                   = false");
    expect(compute).toContain("HTTPS from the internet");
    const outputs = before.file("outputs.tf");
    expect(outputs).toContain("value       = aws_lb.app.dns_name");
    expect(outputs).toContain(
      "distinct(concat([\n    for dvo in aws_acm_certificate.app.domain_validation_options",
    );
    expect(outputs).toContain("aws_acm_certificate.cloudfront.domain_validation_options");
  });

  it("then makes the load balancer internal, in private subnets, admitting only CloudFront", () => {
    const { file } = render(LIVE);
    const compute = file("compute.tf");
    expect(compute).toContain("internal                   = true");
    expect(compute).toContain("subnets                    = local.private_subnet_ids");
    expect(compute).not.toContain("HTTP from the internet");
    expect(compute).not.toContain("HTTPS from the internet");
    expect(compute).toContain(
      "security_groups            = [aws_security_group.alb.id, aws_security_group.cloudfront_origin.id]",
    );
    expect(compute).toMatch(/resource "aws_lb_listener" "https" \{[\s\S]*?type {13}= "forward"/);
    const cloudfront = file("cloudfront.tf");
    expect(cloudfront).toContain('name = "com.amazonaws.global.cloudfront.origin-facing"');
    expect(cloudfront).not.toContain("ipv6.cloudfront.origin-facing");
    expect(cloudfront).toContain(
      "prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id",
    );
    expect(cloudfront.match(/from_port {9}= 443/g)).toHaveLength(1);
    expect(cloudfront).toContain('resource "aws_cloudfront_vpc_origin" "app"');
    expect(cloudfront).toContain("arn                    = aws_lb.app.arn");
    expect(cloudfront).toContain("vpc_origin_id = aws_cloudfront_vpc_origin.app.id");
  });

  it("holds no shared secret: no custom header, listener rule or ignore_changes", () => {
    const all = render(LIVE)
      .files.map((f) => f.content)
      .join("\n");
    expect(all).not.toContain("custom_header");
    expect(all).not.toContain("X-OpsCrew-Origin-Token");
    expect(all).not.toContain("aws_lb_listener_rule");
    expect(all).not.toContain("ignore_changes = [origin]");
  });

  it("blocks the probe paths on viewer request and caches nothing by default", () => {
    const { file } = render(LIVE);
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
    expect(file("outputs.tf")).toContain(
      "value       = aws_cloudfront_distribution.app.domain_name",
    );
  });

  it("in Route 53 mode writes both certificates' validation record and the alias records itself", () => {
    const before = render([
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.route53Zone=example.com",
    ]).file("cloudfront.tf");
    expect(before).toContain('data "aws_route53_zone" "app" {\n  name = "example.com"');
    expect(before).toContain('resource "aws_route53_record" "acm_validation"');
    expect(before).toContain("aws_acm_certificate.app.domain_validation_options");
    expect(before).toContain("aws_acm_certificate.cloudfront.domain_validation_options");
    expect(before).toContain(
      "condition     = length(distinct([for dvo in each.value : dvo.resource_record_value])) == 1",
    );
    expect(before).not.toContain("app_a");
    const live = render([
      "pins.keepCloudflareDns=false",
      ...LIVE,
      "edge.route53Zone=example.com",
    ]).file("cloudfront.tf");
    expect(live).toContain('type    = "A"');
    expect(live).toContain('type    = "AAAA"');
    expect(live).toContain(
      "zone_id                = aws_cloudfront_distribution.app.hosted_zone_id",
    );
    expect(render(LIVE).file("cloudfront.tf")).not.toContain("aws_route53_record");
  });

  it("checks a pinned VPC for private subnets and an internet gateway", () => {
    const { file } = render(["pins.existingVpcId=vpc-0123456789abcdef0", ...LIVE]);
    expect(file("compute.tf")).toContain("private subnets (no 0.0.0.0/0 route");
    expect(file("cloudfront.tf")).toContain(
      "condition     = length(local.internet_route_table_ids) >= 1",
    );
  });

  it("covers www.<domain> with wwwAlias: a SAN on both certificates, an alias and its records", () => {
    const sets = ["pins.keepCloudflareDns=false", ...LIVE];
    const www = render(sets, { www: true });
    const san = 'subject_alternative_names = ["www.shop.example.com"]';
    expect(www.file("acm.tf")).toContain(san);
    const cloudfront = www.file("cloudfront.tf");
    expect(cloudfront.match(/subject_alternative_names/g)).toHaveLength(1);
    expect(cloudfront).toContain(san);
    expect(cloudfront).toContain('aliases         = ["shop.example.com", "www.shop.example.com"]');
    expect(cloudfront).toContain('for_each = toset(["shop.example.com", "www.shop.example.com"])');

    const plain = render(sets);
    expect(plain.file("acm.tf")).not.toContain("subject_alternative_names");
    expect(plain.file("cloudfront.tf")).not.toContain("subject_alternative_names");
    expect(plain.file("cloudfront.tf")).toContain('aliases         = ["shop.example.com"]');
    expect(plain.file("cloudfront.tf")).toContain('for_each = toset(["shop.example.com"])');
    // Without CloudFront the load balancer's certificate stays as it was.
    expect(render([], { www: true }).file("acm.tf")).not.toContain("subject_alternative_names");
  });

  it("stops the plan when a private subnet of the load balancer is in a zone VPC origins don't support", () => {
    const created = render(LIVE).file("cloudfront.tf");
    expect(created).toContain(
      'vpc_origin_unsupported_zone_ids = ["use1-az3", "usw1-az2", "apne1-az3", "cac1-az3"]',
    );
    expect(created).toContain(
      "setintersection(slice(data.aws_availability_zones.available.zone_ids, 0, 2), local.vpc_origin_unsupported_zone_ids)",
    );
    expect(created).toContain("condition     = length(local.vpc_origin_bad_zone_ids) == 0");
    expect(created).toContain(
      `availability zone \${join(", ", local.vpc_origin_bad_zone_ids)}, where the load balancer has a private subnet`,
    );
    expect(created).toContain("Pin a VPC whose private subnets are in supported zones");
    const pinned = render(["pins.existingVpcId=vpc-0123456789abcdef0", ...LIVE]).file(
      "cloudfront.tf",
    );
    expect(pinned).toContain(
      "[for id in local.private_subnet_ids : data.aws_subnet.vpc[id].availability_zone_id]",
    );
    expect(pinned).toContain("Move the VPC's private subnets out of that zone");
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
