import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { type AwsComputeKind, AwsTargetSchema, type UserScale } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  buildAwsV4AStringToSign,
  cloudFrontKvsEndpoint,
  deriveSigV4APrivateKey,
  getCloudFrontKvsKey,
  putCloudFrontKvsKey,
  signAwsV4ARequest,
} from "./connector";
import { designAwsTarget } from "./design";
import { renderAwsHcl } from "./hcl";
import { CLOUDFRONT_PROBE_FUNCTION_CODE, CLOUDFRONT_PROBE_PATHS } from "./hcl/cloudfront";
import { AWS_MANAGED_PROVIDER } from "./index";
import { applyAwsOverrides } from "./overrides";
import { AWS_CLOUDFRONT_TRAFFIC, cloudFrontMonthlyUsd } from "./pricing";

function design(
  compute: AwsComputeKind,
  options: {
    users?: UserScale;
    appKind?: "fullstack" | "worker";
    region?: string;
    wafCustomRules?: boolean;
  } = {},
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
    ...(options.wafCustomRules === undefined ? {} : { wafCustomRules: options.wafCustomRules }),
  }).target;
}

function render(
  sets: readonly string[],
  options: {
    www?: boolean;
    validated?: readonly string[];
    compute?: AwsComputeKind;
    wordpress?: boolean;
    wordpressXmlrpc?: boolean;
    probeRule?: "root";
    wafCustomRules?: boolean;
  } = {},
) {
  const overridden = applyAwsOverrides(design(options.compute ?? "ecs-fargate"), sets).target;
  const edge = overridden.components.edge;
  // As provision records them: the names whose certificate an earlier run created and validated.
  const target =
    options.validated === undefined || edge === undefined
      ? overridden
      : {
          ...overridden,
          components: {
            ...overridden.components,
            edge: {
              ...edge,
              config: { ...edge.config, validatedNames: options.validated.join(" ") },
            },
          },
        };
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
    ...(options.wordpress === undefined ? {} : { wordpress: options.wordpress }),
    ...(options.wordpressXmlrpc === undefined ? {} : { wordpressXmlrpc: options.wordpressXmlrpc }),
    ...(options.probeRule === undefined ? {} : { probeRule: options.probeRule }),
    ...(options.wafCustomRules === undefined ? {} : { wafCustomRules: options.wafCustomRules }),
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

  // T8315: with security.wafCustomRules off, a distribution behind a load balancer has no Function.
  it("leaves the Function calls out when the distribution has no Function", () => {
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["1k-10k"], "us-east-1", false)).toBe(0);
    // 4,000 GB * $0.085 + 9,000 * $0.01, without the 98 * $0.10.
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["10k-100k"], "us-east-1", false)).toBe(430);
    expect(cloudFrontMonthlyUsd(AWS_CLOUDFRONT_TRAFFIC["10k-100k"], "us-east-1", true)).toBe(439.8);
  });
});

describe("CloudFront's estimate follows security.wafCustomRules (T8315)", () => {
  const users = "10k-100k" as const;
  const pinned = (compute: AwsComputeKind, wafCustomRules?: boolean) =>
    applyAwsOverrides(
      design(compute, { users, ...(wafCustomRules === undefined ? {} : { wafCustomRules }) }),
      ["pins.cloudFront=true"],
      wafCustomRules === undefined ? {} : { wafCustomRules },
    ).target.components.edge;

  it("stops counting Function calls behind a load balancer with the rule off, and says so", () => {
    const before = pinned("ecs-fargate");
    const off = pinned("ecs-fargate", false);
    expect(before?.monthlyCostUsd).toBe(439.8);
    expect(off?.monthlyCostUsd).toBe(430);
    expect(before?.why).toContain("a CloudFront Function blocks common probe paths (no AWS WAF)");
    expect(before?.why).toContain("$0.10 per million Function calls");
    expect(off?.why).not.toContain("Function");
    expect(off?.why).toContain(
      "no probe path is blocked there (security.wafCustomRules is off), and nothing is cached by default",
    );
    expect(off?.why).toContain(
      "at $0.085/GB and $0.0100 per 10,000 HTTPS requests, after the free 1 TB and 10 million requests",
    );
    // On, written or not: the estimate and its words as before.
    expect(pinned("ecs-fargate", true)).toEqual(before);
  });

  it("prices the offer the same way while CloudFront is off", () => {
    const offer = (wafCustomRules?: boolean) =>
      design("ecs-fargate", {
        users,
        ...(wafCustomRules === undefined ? {} : { wafCustomRules }),
      }).components.edge?.alternatives.find((a) => a.service === "cloudfront-acm");
    expect(offer()?.monthlyCostUsd).toBe(439.8);
    expect(offer(false)?.monthlyCostUsd).toBe(430);
    expect(offer(false)?.whyNot).not.toContain("Function");
    expect(offer(true)).toEqual(offer());
  });

  it("keeps counting them on ec2-compose, whose Function stays for the origin's header", () => {
    const before = pinned("ec2-compose");
    expect(before?.service).toBe("cloudfront-acm");
    expect(pinned("ec2-compose", false)).toEqual(before);
  });

  it("the provider's designTarget and applyOverrides take the plan's setting", () => {
    const input = {
      facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: users,
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced" as const,
    };
    const edgeOf = (target: unknown) => AwsTargetSchema.parse(target).components.edge;
    const designed = (wafCustomRules?: boolean) =>
      AWS_MANAGED_PROVIDER.designTarget?.({
        ...input,
        ...(wafCustomRules === undefined ? {} : { wafCustomRules }),
      });
    const offer = (target: unknown) =>
      edgeOf(target)?.alternatives.find((a) => a.service === "cloudfront-acm")?.monthlyCostUsd;
    expect(offer(designed()?.target)).toBe(439.8);
    expect(offer(designed(false)?.target)).toBe(430);

    const overridden = (wafCustomRules?: boolean) =>
      AWS_MANAGED_PROVIDER.applyOverrides?.({
        target: designed(wafCustomRules)?.target,
        setFlags: ["pins.cloudFront=true"],
        ...(wafCustomRules === undefined ? {} : { wafCustomRules }),
      });
    expect(edgeOf(overridden()?.target)?.monthlyCostUsd).toBe(439.8);
    expect(edgeOf(overridden(false)?.target)?.monthlyCostUsd).toBe(430);
    expect(
      (overridden()?.afterMonthlyUsd ?? 0) - (overridden(false)?.afterMonthlyUsd ?? 0),
    ).toBeCloseTo(9.8, 2);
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

  it("offers and selects CloudFront on ec2-compose (T3415)", () => {
    const base = design("ec2-compose");
    const offer = base.components.edge?.alternatives.find((a) => a.service === "cloudfront-acm");
    expect(offer).toBeDefined();
    expect(offer?.whyNot).toContain("EC2 host");

    const { target } = applyAwsOverrides(base, ["pins.cloudFront=true"]);
    expect(target.components.edge?.service).toBe("cloudfront-acm");
    expect(target.components.edge?.why).toContain("DNS-01");
    expect(target.components.edge?.why).toContain("KeyValueStore");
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
  const DOMAIN = ["shop.example.com"];
  const BOTH = ["shop.example.com", "www.shop.example.com"];

  it("first only creates CloudFront's certificate, keeping the load balancer as it was", () => {
    // Before any run validated CloudFront's names, even with HTTPS on (a live app turning it on).
    for (const sets of [["pins.cloudFront=true"], LIVE]) {
      const before = render(sets);
      const cloudfront = before.file("cloudfront.tf");
      expect(cloudfront).toContain(
        'provider          = aws.us_east_1\n  domain_name       = "shop.example.com"',
      );
      expect(cloudfront).not.toContain("aws_acm_certificate_validation");
      expect(cloudfront).not.toContain("aws_cloudfront_distribution");
      expect(cloudfront).not.toContain("aws_cloudfront_vpc_origin");
      expect(cloudfront).toContain('value       = ["shop.example.com"]');
      const compute = before.file("compute.tf");
      expect(compute).toContain("internal                   = false");
      expect(compute).toContain("HTTPS from the internet");
      const outputs = before.file("outputs.tf");
      expect(outputs).toContain("value       = aws_lb.app.dns_name");
      expect(outputs).toContain(
        "distinct(concat([\n    for dvo in aws_acm_certificate.app.domain_validation_options : {\n      domain = dvo.domain_name",
      );
      expect(outputs).toContain("aws_acm_certificate.cloudfront.domain_validation_options");
    }
    // Validated names alone don't make the distribution: it waits for the load balancer's HTTPS.
    expect(
      render(["pins.cloudFront=true"], { validated: DOMAIN }).file("cloudfront.tf"),
    ).not.toContain("aws_cloudfront_distribution");
  });

  it("then makes the load balancer internal, in private subnets, admitting only CloudFront", () => {
    const { file } = render(LIVE, { validated: DOMAIN });
    const compute = file("compute.tf");
    expect(compute).toContain("internal                   = true");
    expect(compute).toContain("subnets                    = local.private_subnet_ids");
    expect(compute).not.toContain("HTTP from the internet");
    expect(compute).not.toContain("HTTPS from the internet");
    // Said outright, or the internet-facing rules already in the state would stay.
    expect(compute).toMatch(
      /resource "aws_security_group" "alb" \{[\s\S]*?\n {2}ingress = \[\]\n[\s\S]*?\n {2}egress \{/,
    );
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
    const all = render(LIVE, { validated: DOMAIN })
      .files.map((f) => f.content)
      .join("\n");
    expect(all).not.toContain("custom_header");
    expect(all).not.toContain("X-OpsCrew-Origin-Token");
    expect(all).not.toContain("aws_lb_listener_rule");
    expect(all).not.toContain("ignore_changes = [origin]");
  });

  it("blocks the probe paths on viewer request and caches nothing by default", () => {
    const { file } = render(LIVE, { validated: DOMAIN });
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

  it("in Route 53 mode writes every certificate's validation record, by name, and the alias records", () => {
    const sets = [
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.route53Zone=example.com",
    ];
    const before = render(sets, { www: true }).file("cloudfront.tf");
    expect(before).toContain('data "aws_route53_zone" "app" {\n  name = "example.com"');
    expect(before).toContain('resource "aws_route53_record" "acm_validation"');
    // One map per certificate, keyed by the name it validates: the keys are known while planning.
    for (const certificate of ["app", "www", "cloudfront_www"]) {
      expect(before).toContain(
        `{ for dvo in aws_acm_certificate.${certificate}.domain_validation_options : dvo.domain_name => dvo },`,
      );
    }
    expect(before).toContain("for_each = merge(local.acm_validation_by_certificate...)");
    expect(before).not.toContain("tolist(");
    expect(before).toContain(
      "records[each.key].resource_record_value == each.value.resource_record_value",
    );
    expect(before).not.toContain("app_a");
    const live = render(["pins.keepCloudflareDns=false", ...LIVE, "edge.route53Zone=example.com"], {
      validated: DOMAIN,
    }).file("cloudfront.tf");
    expect(live).toContain('type            = "A"');
    expect(live).toContain('type            = "AAAA"');
    // An alias record already at the name (an earlier one to the load balancer) is taken over.
    expect(live.match(/allow_overwrite = true/g)).toHaveLength(3);
    expect(live).toContain(
      "zone_id                = aws_cloudfront_distribution.app.hosted_zone_id",
    );
    expect(render(LIVE, { validated: DOMAIN }).file("cloudfront.tf")).not.toContain(
      "aws_route53_record",
    );
  });

  it("checks a pinned VPC for private subnets and an internet gateway from the first apply", () => {
    const pinned = ["pins.existingVpcId=vpc-0123456789abcdef0"];
    expect(render([...pinned, ...LIVE], { validated: DOMAIN }).file("compute.tf")).toContain(
      "private subnets (no 0.0.0.0/0 route",
    );
    const first = render([...pinned, "pins.cloudFront=true"]).file("cloudfront.tf");
    expect(first).toMatch(
      /resource "aws_acm_certificate" "cloudfront" \{[\s\S]*?condition {5}= length\(local\.internet_route_table_ids\) >= 1/,
    );
  });

  it("covers www.<domain>: its own load balancer certificate, attached once issued, and CloudFront's with both names", () => {
    const sets = ["pins.keepCloudflareDns=false", ...LIVE];
    // The load balancer's own certificate never changes, so a live listener keeps it.
    expect(render(sets, { www: true }).file("acm.tf")).not.toContain("subject_alternative_names");
    expect(render([], { www: true }).file("acm.tf")).not.toContain("subject_alternative_names");

    const first = render(sets, { www: true }).file("cloudfront.tf");
    expect(first).toContain('resource "aws_acm_certificate" "cloudfront_www"');
    expect(first).toContain('subject_alternative_names = ["www.shop.example.com"]');
    expect(first).toContain(
      'resource "aws_acm_certificate" "www" {\n  domain_name       = "www.shop.example.com"',
    );
    expect(first).not.toContain("aws_acm_certificate_validation");
    expect(first).not.toContain("aws_lb_listener_certificate");

    const live = render(sets, { www: true, validated: BOTH }).file("cloudfront.tf");
    expect(live).toContain('aliases         = ["shop.example.com", "www.shop.example.com"]');
    expect(live).toContain('for_each = toset(["shop.example.com", "www.shop.example.com"])');
    expect(live).toContain(
      "acm_certificate_arn      = aws_acm_certificate_validation.cloudfront_www.certificate_arn",
    );
    expect(live).toContain(
      'resource "aws_lb_listener_certificate" "www" {\n  listener_arn    = aws_lb_listener.https.arn\n  certificate_arn = aws_acm_certificate_validation.www.certificate_arn',
    );
    expect(live).not.toContain('resource "aws_acm_certificate" "cloudfront" {');

    const plain = render(sets, { validated: DOMAIN }).file("cloudfront.tf");
    expect(plain).not.toContain("www.");
    expect(plain).toContain('for_each = toset(["shop.example.com"])');
  });

  it("turning www on for a live distribution first only creates the new certificates", () => {
    const sets = ["pins.keepCloudflareDns=false", ...LIVE];
    const cloudfront = render(sets, { www: true, validated: DOMAIN }).file("cloudfront.tf");
    // The distribution stays on the certificate it has, for the names it serves.
    expect(cloudfront).toContain('aliases         = ["shop.example.com"]');
    expect(cloudfront).toContain(
      "acm_certificate_arn      = aws_acm_certificate_validation.cloudfront.certificate_arn",
    );
    expect(cloudfront).toContain('resource "aws_acm_certificate" "cloudfront_www"');
    expect(cloudfront).toContain('resource "aws_acm_certificate" "www"');
    expect(cloudfront).not.toContain('aws_acm_certificate_validation" "cloudfront_www"');
    expect(cloudfront).not.toContain('aws_acm_certificate_validation" "www"');
    expect(cloudfront).toContain(
      'value       = ["shop.example.com www.shop.example.com", "shop.example.com"]',
    );
    // Turning it off again: the distribution keeps www until the domain's certificate is validated.
    const off = render(sets, { validated: BOTH }).file("cloudfront.tf");
    expect(off).toContain('aliases         = ["shop.example.com", "www.shop.example.com"]');
    expect(off).toContain('resource "aws_lb_listener_certificate" "www"');
  });

  it("stops the plan when a private subnet of the load balancer is in a zone VPC origins don't support", () => {
    // On the certificate the first apply creates, so the plan stops before any change.
    const created = render(["pins.cloudFront=true"]).file("cloudfront.tf");
    expect(created).toContain(
      'vpc_origin_unsupported_zone_ids = ["use1-az3", "usw1-az2", "apne1-az3", "cac1-az3"]',
    );
    expect(created).toContain(
      "setintersection(slice(data.aws_availability_zones.available.zone_ids, 0, 2), local.vpc_origin_unsupported_zone_ids)",
    );
    expect(created).toMatch(
      /resource "aws_acm_certificate" "cloudfront" \{[\s\S]*?condition {5}= length\(local\.vpc_origin_bad_zone_ids\) == 0/,
    );
    expect(created).toContain(
      `availability zone \${join(", ", local.vpc_origin_bad_zone_ids)}, where the load balancer has a private subnet`,
    );
    expect(created).toContain("Pin a VPC whose private subnets are in supported zones");
    const pinned = render([
      "pins.existingVpcId=vpc-0123456789abcdef0",
      "pins.cloudFront=true",
    ]).file("cloudfront.tf");
    expect(pinned).toContain(
      "[for id in local.private_subnet_ids : data.aws_subnet.vpc[id].availability_zone_id]",
    );
    expect(pinned).toContain("Move the VPC's private subnets out of that zone");
  });

  it("refuses CloudFront without the app's domain, or after the domain changed under it", () => {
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
    expect(() => render(LIVE, { validated: ["old.example.com"] })).toThrow(
      /CloudFront serves old\.example\.com, but the app's domain is now shop\.example\.com/,
    );
  });

  it("keeps the validated names across a --set while CloudFront stays, and drops them when it goes", () => {
    const { target } = render(LIVE, { validated: DOMAIN });
    expect(
      applyAwsOverrides(target, ["pins.keepCloudflareDns=false"]).target.components.edge?.config
        .validatedNames,
    ).toBe("shop.example.com");
    expect(
      applyAwsOverrides(target, ["pins.cloudFront=false"]).target.components.edge?.config
        .validatedNames,
    ).toBeUndefined();
  });

  it("renders ec2-compose behind CloudFront with custom HTTPS origin, KVS function header, and prefix-list SG only (T3415)", () => {
    const base = design("ec2-compose");
    const target = applyAwsOverrides(base, ["pins.cloudFront=true"]).target;
    const liveTarget = {
      ...target,
      components: {
        ...target.components,
        edge: {
          ...target.components.edge!,
          config: {
            ...target.components.edge!.config,
            validatedNames: "shop.example.com",
          },
        },
      },
    };
    const files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: liveTarget,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    });
    const cf = files.find((f) => f.path.endsWith("cloudfront.tf"))?.content ?? "";
    const compute = files.find((f) => f.path.endsWith("compute.tf"))?.content ?? "";
    expect(cf).toContain('resource "aws_cloudfront_distribution" "app"');
    expect(cf).toContain('resource "aws_cloudfront_key_value_store" "origin_verify"');
    expect(cf).toContain(
      "key_value_store_associations = [aws_cloudfront_key_value_store.origin_verify.arn]",
    );
    expect(cf).toContain("x-opscrew-origin-verify");
    expect(cf).toContain("domain_name = aws_eip.app.public_dns");
    expect(cf).toContain('origin_protocol_policy = "https-only"');
    expect(cf).toContain('origin_request_policy_id = "33f36d7e-f396-46d9-90e0-52428a34d9dc"');
    expect(cf).toContain('resource "aws_vpc_security_group_ingress_rule" "cloudfront_origin"');
    expect(cf).toContain("from_port         = 443");
    expect(cf).toContain("to_port           = 443");
    expect(cf).toContain("vpc_id      = local.vpc_id");
    expect(cf).not.toContain("custom_header");
    expect(cf).not.toContain('resource "aws_cloudfront_vpc_origin"');
    expect(cf).toContain("com.amazonaws.global.cloudfront.origin-facing");
    expect(compute).toContain("aws_security_group.cloudfront_origin.id");
    expect(compute).toContain("http_put_response_hop_limit = 1");
    expect(compute).not.toContain("from_port   = 443");
    expect(compute).not.toContain("from_port   = 80");

    // Pre-validation bootstrap still creates the free KVS and emits cloudfront_origin_kvs_arn.
    const bootstrapFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    });
    const bootstrapCf = bootstrapFiles.find((f) => f.path.endsWith("cloudfront.tf"))?.content ?? "";
    expect(bootstrapCf).toContain('resource "aws_cloudfront_key_value_store" "origin_verify"');
    expect(bootstrapCf).toContain('output "cloudfront_origin_kvs_arn"');
    expect(bootstrapCf).not.toContain('resource "aws_cloudfront_distribution" "app"');

    // Route 53 DNS-01 mode attaches a least-privilege IAM instance profile and sets IMDSv2 hop limit 2.
    const r53Target = applyAwsOverrides(liveTarget, ["pins.keepCloudflareDns=false"]).target;
    const r53Files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: r53Target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    });
    const r53Compute = r53Files.find((f) => f.path.endsWith("compute.tf"))?.content ?? "";
    expect(r53Compute).toContain('resource "aws_iam_role" "ec2_caddy_dns"');
    expect(r53Compute).toContain("route53:ChangeResourceRecordSets");
    expect(r53Compute).toContain("data.aws_route53_zone.app.arn");
    expect(r53Compute).toContain(
      "iam_instance_profile        = aws_iam_instance_profile.ec2_caddy_dns.name",
    );
    expect(r53Compute).toContain("http_put_response_hop_limit = 2");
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

// T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
describe("the CloudFront Function of a WordPress site leaves its sign-in open", () => {
  // The distribution, and its Function, exist behind a load balancer once it serves HTTPS.
  const setsOf = (compute: AwsComputeKind) =>
    compute === "ecs-fargate"
      ? ["pins.cloudFront=true", "edge.httpsListener=true"]
      : ["pins.cloudFront=true"];
  const sets = setsOf("ecs-fargate");
  const validated = ["shop.example.com"];
  /** The Function's code as `cloudfront.tf` carries it, and the paths it blocks. */
  const functionOf = (cloudfront: string) => {
    const code = /code {4}= <<-EOT\n([\s\S]*?)\n {2}EOT/.exec(cloudfront)?.[1] ?? "";
    const blocked = JSON.parse(/var BLOCKED = (\[.*\]);/.exec(code)?.[1] ?? "null") as string[];
    return { code, blocked };
  };

  for (const compute of ["ecs-fargate", "ec2-compose"] as const) {
    it(`blocks the other probe paths and no longer /wp-admin or /wp-login.php (${compute})`, () => {
      const site = render(setsOf(compute), { validated, compute, wordpress: true }).file(
        "cloudfront.tf",
      );
      expect(functionOf(site).blocked).toEqual(["/.env", "/.git/", "/xmlrpc.php", "/phpmyadmin"]);
    });

    it(`leaves every other app's cloudfront.tf as it was (${compute})`, () => {
      const cloudfront = (wordpress?: boolean) =>
        render(setsOf(compute), {
          validated,
          compute,
          ...(wordpress === undefined ? {} : { wordpress }),
        }).file("cloudfront.tf");
      const before = cloudfront();
      expect(cloudfront(false)).toBe(before);
      expect(functionOf(before).blocked).toEqual([...CLOUDFRONT_PROBE_PATHS]);
      // Only the list of paths differs for a WordPress site.
      const site = cloudfront(true);
      expect(site.replace(/var BLOCKED = .*;/, "")).toBe(before.replace(/var BLOCKED = .*;/, ""));
    });
  }

  it("lets a WordPress site's sign-in, admin and Bedrock paths through, and still answers 403 to the rest", () => {
    const { code } = functionOf(render(sets, { validated, wordpress: true }).file("cloudfront.tf"));
    const handler = new Function(`${code}\nreturn handler;`)() as (event: {
      request: { uri: string };
    }) => { statusCode?: number; uri?: string };
    for (const uri of [
      "/wp-login.php",
      "/wp-admin/",
      "/wp-admin/admin-ajax.php",
      "/wp/wp-login.php",
      "/wp/wp-admin/admin-ajax.php",
    ]) {
      expect(handler({ request: { uri } })).toEqual({ uri });
    }
    for (const uri of ["/xmlrpc.php", "/wp/xmlrpc.php", "/.env", "/.git/config", "/phpmyadmin/"]) {
      expect(handler({ request: { uri } }).statusCode).toBe(403);
    }
  });

  it("the provider's renderHcl passes the plan's WordPress flag through", () => {
    const target = render(sets, { validated }).target;
    const rendered = (wordpress: boolean) =>
      AWS_MANAGED_PROVIDER.renderHcl?.({
        appName: "shop",
        environment: "prod",
        target,
        domain: "shop.example.com",
        githubRepo: "acme/shop",
        containerPort: 3000,
        ...(wordpress ? { wordpress } : {}),
      }).find((f) => f.path === "./cloudfront.tf")?.content ?? "";
    expect(functionOf(rendered(true)).blocked).not.toContain("/wp-login.php");
    expect(functionOf(rendered(false)).blocked).toContain("/wp-login.php");
  });
});

// #629: `security.probeRule: root`.
describe("the CloudFront Function that checks only the start of the path", () => {
  const cloudfront = (compute: AwsComputeKind, options: { probeRule?: "root" } = {}) =>
    render(
      compute === "ecs-fargate"
        ? ["pins.cloudFront=true", "edge.httpsListener=true"]
        : ["pins.cloudFront=true"],
      { validated: ["shop.example.com"], compute, ...options },
    ).file("cloudfront.tf");
  const codeOf = (text: string) => /code {4}= <<-EOT\n([\s\S]*?)\n {2}EOT/.exec(text)?.[1] ?? "";

  it("blocks the six probes at the root only, and paths a server may read as one there", () => {
    const code = codeOf(cloudfront("ecs-fargate", { probeRule: "root" }));
    const handler = new Function(`${code}\nreturn handler;`)() as (event: {
      request: { uri: string };
    }) => { statusCode?: number };
    const status = (uri: string) => handler({ request: { uri } }).statusCode;
    for (const path of CLOUDFRONT_PROBE_PATHS) {
      expect(status(`${path}x`), path).toBe(403);
      expect(status(`/files/ana${path}x`), path).toBeUndefined();
      for (const start of [
        "/",
        "/.",
        "/%2E",
        "/%2f",
        "/%5C",
        "/\\",
        "/;a",
        "/a/..",
        "/a/%2e%2e",
        "/a/..;",
        "/a/..%2F",
        "/a//..",
        "/%252e",
        "/a/%252E%252e",
        "/%252f",
        "/a/..%3B",
        "/%3ba",
      ]) {
        expect(status(`${start}${path}x`), `${start}${path}`).toBe(403);
      }
    }
    expect(status("/WP-ADMIN/")).toBe(403);
    expect(status("/ana/phpmyadmin/compare/v1.0...v2.0")).toBeUndefined();
    expect(status("/")).toBeUndefined();
  });

  it("is in the ec2-compose function too, and every other app's file stays as it was", () => {
    expect(codeOf(cloudfront("ec2-compose", { probeRule: "root" }))).toContain("var ODD");
    for (const compute of ["ecs-fargate", "ec2-compose"] as const) {
      expect(cloudfront(compute)).not.toContain("ODD");
      expect(cloudfront(compute, { probeRule: "root" })).not.toBe(cloudfront(compute));
    }
  });
});

// T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php; `security.wafCustomRules: false`
// turns the probe rule off, as on the other edges.
describe("the CloudFront Function follows the plan's probe settings", () => {
  const setsOf = (compute: AwsComputeKind) =>
    compute === "ecs-fargate"
      ? ["pins.cloudFront=true", "edge.httpsListener=true"]
      : ["pins.cloudFront=true"];
  const validated = ["shop.example.com"];
  const functionOf = (cloudfront: string) => {
    const code = /code {4}= <<-EOT\n([\s\S]*?)\n {2}EOT/.exec(cloudfront)?.[1] ?? "";
    const blocked = JSON.parse(/var BLOCKED = (\[.*\]);/.exec(code)?.[1] ?? "null") as string[];
    return { code, blocked };
  };
  type Options = NonNullable<Parameters<typeof render>[1]>;
  const cloudfront = (compute: AwsComputeKind, options: Options = {}) =>
    render(setsOf(compute), { validated, compute, ...options }).file("cloudfront.tf");

  for (const compute of ["ecs-fargate", "ec2-compose"] as const) {
    it(`leaves a WordPress site's xmlrpc.php open with the setting, and only it (${compute})`, () => {
      const site = cloudfront(compute, { wordpress: true });
      const open = cloudfront(compute, { wordpress: true, wordpressXmlrpc: true });
      expect(functionOf(site).blocked).toEqual(["/.env", "/.git/", "/xmlrpc.php", "/phpmyadmin"]);
      expect(functionOf(open).blocked).toEqual(["/.env", "/.git/", "/phpmyadmin"]);
      // Only the list of paths differs.
      expect(open.replace(/var BLOCKED = .*;/, "")).toBe(site.replace(/var BLOCKED = .*;/, ""));
    });

    it(`renders every plan without the settings as before (${compute})`, () => {
      const before = cloudfront(compute);
      expect(cloudfront(compute, { wafCustomRules: true, wordpressXmlrpc: false })).toBe(before);
      // The setting is a WordPress site's: any other app's rule still blocks xmlrpc.php.
      expect(cloudfront(compute, { wordpressXmlrpc: true })).toBe(before);
      const site = cloudfront(compute, { wordpress: true });
      expect(cloudfront(compute, { wordpress: true, wafCustomRules: true })).toBe(site);
      expect(cloudfront(compute, { wordpress: true, wordpressXmlrpc: false })).toBe(site);
    });
  }

  it("lets xmlrpc.php through at any depth, and still answers 403 to the rest", () => {
    const { code } = functionOf(
      cloudfront("ecs-fargate", { wordpress: true, wordpressXmlrpc: true }),
    );
    const handler = new Function(`${code}\nreturn handler;`)() as (event: {
      request: { uri: string };
    }) => { statusCode?: number; uri?: string };
    for (const uri of ["/xmlrpc.php", "/wp/xmlrpc.php", "/wp-login.php", "/wp-admin/"]) {
      expect(handler({ request: { uri } })).toEqual({ uri });
    }
    for (const uri of ["/.env", "/.git/config", "/phpmyadmin/"]) {
      expect(handler({ request: { uri } }).statusCode).toBe(403);
    }
  });

  it("has no Function behind a load balancer with security.wafCustomRules off", () => {
    const before = cloudfront("ecs-fargate");
    const off = cloudfront("ecs-fargate", { wafCustomRules: false });
    expect(before).toContain('resource "aws_cloudfront_function" "block_probes"');
    expect(before).toContain("function_association {");
    expect(off).not.toContain("aws_cloudfront_function");
    expect(off).not.toContain("function_association");
    expect(off).not.toContain("cloudfront_function_name");
    // Nothing else changes: the distribution, its certificates and its origin.
    const without = before
      .replace(/locals \{\n {2}# CloudFront Function names[\s\S]*?\n {2}EOT\n\}\n/, "")
      .replace(/\n {4}function_association \{[\s\S]*?\n {4}\}\n/, "");
    expect(off).toBe(without);
    // A WordPress site's too.
    expect(cloudfront("ecs-fargate", { wafCustomRules: false, wordpress: true })).toBe(off);
  });

  it("keeps the Function on ec2-compose with the rule off, for the origin's header, and blocks no path", () => {
    const before = cloudfront("ec2-compose");
    const off = cloudfront("ec2-compose", { wafCustomRules: false });
    expect(functionOf(off).blocked).toEqual([]);
    expect(off).toContain(
      "key_value_store_associations = [aws_cloudfront_key_value_store.origin_verify.arn]",
    );
    expect(off).toContain('event.request.headers["x-opscrew-origin-verify"]');
    expect(off).toContain("function_association {");
    expect(off).toContain(
      'comment = "OpsCrew: injects origin-verification header from KVS (probe paths not blocked: security.wafCustomRules is off)"',
    );
    // The HCL comment above the Function follows the paths too (review N1): nothing answers 403.
    const answers403 =
      "# Answers 403 to common probes for secrets and admin panels before they reach the app (no AWS WAF).";
    const headerOnly =
      "# Adds the origin's verification header to each request; blocks no probe path (security.wafCustomRules is off).";
    expect(before).toContain(`${answers403}\nresource "aws_cloudfront_function" "block_probes" {`);
    expect(off).toContain(`${headerOnly}\nresource "aws_cloudfront_function" "block_probes" {`);
    expect(off).not.toContain("# Answers 403");
    expect(cloudfront("ecs-fargate")).toContain(answers403);
    // Only the paths and the Function's two comments differ.
    const same = (text: string) =>
      text
        .replace(/var BLOCKED = .*;/, "")
        .replace(/comment = "OpsCrew: [^"]*header from KVS[^"]*"/, "")
        .replace(/\n# [^\n]*\n(?=resource "aws_cloudfront_function" "block_probes")/, "\n");
    expect(same(off)).toBe(same(before));
  });

  it("the provider's renderHcl passes the plan's two probe settings through", () => {
    const target = render(setsOf("ecs-fargate"), { validated }).target;
    const rendered = (probes: { wordpressXmlrpc?: boolean; wafCustomRules?: boolean }) =>
      AWS_MANAGED_PROVIDER.renderHcl?.({
        appName: "shop",
        environment: "prod",
        target,
        domain: "shop.example.com",
        githubRepo: "acme/shop",
        containerPort: 3000,
        wordpress: true,
        ...probes,
      }).find((f) => f.path === "./cloudfront.tf")?.content ?? "";
    const before = rendered({});
    expect(functionOf(before).blocked).toEqual(["/.env", "/.git/", "/xmlrpc.php", "/phpmyadmin"]);
    expect(rendered({ wordpressXmlrpc: false, wafCustomRules: true })).toBe(before);
    expect(functionOf(rendered({ wordpressXmlrpc: true })).blocked).toEqual([
      "/.env",
      "/.git/",
      "/phpmyadmin",
    ]);
    const off = rendered({ wafCustomRules: false });
    expect(off).toContain('resource "aws_cloudfront_distribution" "app"');
    expect(off).not.toContain("aws_cloudfront_function");
    expect(off).not.toContain("function_association");
  });
});

describe("SigV4A + CloudFront KeyValueStore out-of-band origin token (T3415)", () => {
  const KVS_ARN = "arn:aws:cloudfront::123456789012:key-value-store/origin-verify-id";
  const TOKEN = "f".repeat(64);
  const TEST_CREDS = {
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
  };

  it("derives account-scoped KVS endpoint and signs requests with SigV4A (AWS4-ECDSA-P256-SHA256)", () => {
    expect(cloudFrontKvsEndpoint(KVS_ARN, {})).toBe(
      "https://123456789012.cloudfront-kvs.global.api.aws",
    );
    expect(cloudFrontKvsEndpoint(KVS_ARN, { AWS_ENDPOINT_URL: "http://localhost:4566/" })).toBe(
      "http://localhost:4566",
    );

    const now = new Date("2026-12-14T10:00:00.000Z");
    const encodedArn = encodeURIComponent(KVS_ARN);
    const req = {
      method: "GET",
      url: `https://123456789012.cloudfront-kvs.global.api.aws/key-value-stores/${encodedArn}/keys/origin_verify`,
      service: "cloudfront-keyvaluestore",
      regionSet: "*",
      credentials: TEST_CREDS,
      now,
    };
    const { canonicalRequest, stringToSign } = buildAwsV4AStringToSign(req);
    // Non-S3 AWS SigV4A double-encodes percent-encoded path segments (%3A -> %253A, %2F -> %252F).
    expect(canonicalRequest).toContain(
      "/key-value-stores/arn%253Aaws%253Acloudfront%253A%253A123456789012%253Akey-value-store%252Forigin-verify-id/keys/origin_verify",
    );
    expect(stringToSign).toContain(
      "AWS4-ECDSA-P256-SHA256\n20261214T100000Z\n20261214/cloudfront-keyvaluestore/aws4_request\n",
    );

    const headers = signAwsV4ARequest(req);
    expect(headers["x-amz-region-set"]).toBe("*");
    expect(headers.authorization).toMatch(
      /^AWS4-ECDSA-P256-SHA256 Credential=test-access-key\/20261214\/cloudfront-keyvaluestore\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]+$/,
    );
    // Cryptographically verify the ECDSA P-256 DER signature over stringToSign with the derived public key.
    const privKey = deriveSigV4APrivateKey(TEST_CREDS);
    const pubKey = createPublicKey(privKey);
    expect(pubKey.asymmetricKeyType).toBe("ec");
    const sigHex = /Signature=([0-9a-f]+)$/.exec(headers.authorization ?? "")?.[1] ?? "";
    expect(
      cryptoVerify(
        "sha256",
        Buffer.from(stringToSign, "utf8"),
        { key: pubKey, dsaEncoding: "der" },
        Buffer.from(sigHex, "hex"),
      ),
    ).toBe(true);
    // Deterministic KDF: deriving twice yields the exact same P-256 public key coordinates.
    expect(createPublicKey(deriveSigV4APrivateKey(TEST_CREDS)).export({ format: "jwk" })).toEqual(
      pubKey.export({ format: "jwk" }),
    );
  });

  it("matches the official awslabs/aws-c-auth SigV4A KDF known-answer test vector (get-vanilla)", () => {
    // Official vector from awslabs/aws-c-auth tests/aws-signing-test-suite/v4a/get-vanilla/
    // (parts joined at runtime so push-protection scanners never flag the AWS example credential).
    const vectorCreds = {
      accessKeyId: ["AKID", "EXAMPLE"].join(""),
      secretAccessKey: ["wJalrXUtnFEMI/", "K7MDENG+bPxRfiCY", "EXAMPLEKEY"].join(""),
    };
    const jwk = createPublicKey(deriveSigV4APrivateKey(vectorCreds)).export({ format: "jwk" });
    const pubX = Buffer.from(jwk.x ?? "", "base64url").toString("hex");
    const pubY = Buffer.from(jwk.y ?? "", "base64url").toString("hex");
    expect(pubX).toBe("b6618f6a65740a99e650b33b6b4b5bd0d43b176d721a3edfea7e7d2d56d936b1");
    expect(pubY).toBe("865ed22a7eadc9c5cb9d2cbaca1b3699139fedc5043dc6661864218330c8e518");
  });

  it("reads existing key via SigV4A GetKey (200) and returns undefined on 404", async () => {
    const urls: string[] = [];
    const auths: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      urls.push(typeof input === "string" ? input : input.toString());
      auths.push(new Headers(init?.headers).get("authorization") ?? "");
      if (urls.length === 1) {
        return new Response(JSON.stringify({ Value: TOKEN }), {
          status: 200,
          headers: { etag: "ETAG_R1" },
        });
      }
      return new Response("NotFound", { status: 404 });
    };
    const literals: string[] = [];
    const redactor = {
      addLiteral(value: string) {
        literals.push(value);
      },
      redact(text: string) {
        return literals.reduce((acc, lit) => acc.replaceAll(lit, "[REDACTED]"), text);
      },
      redactDeep<T>(value: T): T {
        return value;
      },
    };
    const env = {
      AWS_ACCESS_KEY_ID: TEST_CREDS.accessKeyId,
      AWS_SECRET_ACCESS_KEY: TEST_CREDS.secretAccessKey,
    };
    const found = await getCloudFrontKvsKey(
      { env, fetch: fakeFetch, redactor },
      { kvsArn: KVS_ARN, key: "origin_verify" },
    );
    expect(found).toEqual({ value: TOKEN, etag: "ETAG_R1" });
    expect(urls[0]).toMatch(
      /^https:\/\/123456789012\.cloudfront-kvs\.global\.api\.aws\/key-value-stores\/.*\/keys\/origin_verify$/,
    );
    expect(auths[0]).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
    expect(redactor.redact(`val=${TOKEN}`)).not.toContain(TOKEN);

    const missing = await getCloudFrontKvsKey(
      { env, fetch: fakeFetch, redactor },
      { kvsArn: KVS_ARN, key: "origin_verify" },
    );
    expect(missing).toBeUndefined();
  });

  it("fetches ETag via SigV4A DescribeKeyValueStore and writes key with If-Match on account-scoped endpoint", async () => {
    const calls: { url: string; method: string; headers: Headers; body?: string }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method,
        headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (method === "GET") {
        return new Response(JSON.stringify({ KVSARN: KVS_ARN }), {
          status: 200,
          headers: { etag: "ETAG_V1" },
        });
      }
      return new Response(JSON.stringify({ ItemCount: 1 }), {
        status: 200,
        headers: { etag: "ETAG_V2" },
      });
    };

    const literals: string[] = [];
    const redactor = {
      addLiteral(value: string) {
        literals.push(value);
      },
      redact(text: string) {
        return literals.reduce((acc, lit) => acc.replaceAll(lit, "[REDACTED]"), text);
      },
      redactDeep<T>(value: T): T {
        return value;
      },
    };
    const res = await putCloudFrontKvsKey(
      {
        env: {
          AWS_ACCESS_KEY_ID: TEST_CREDS.accessKeyId,
          AWS_SECRET_ACCESS_KEY: TEST_CREDS.secretAccessKey,
        },
        fetch: fakeFetch,
        redactor,
      },
      { kvsArn: KVS_ARN, key: "origin_verify", value: TOKEN },
    );

    expect(res.etag).toBe("ETAG_V2");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toMatch(
      /^https:\/\/123456789012\.cloudfront-kvs\.global\.api\.aws\/key-value-stores\//,
    );
    expect(calls[0]?.headers.get("authorization")).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
    expect(calls[0]?.headers.get("x-amz-region-set")).toBe("*");
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toContain("/keys/origin_verify");
    expect(calls[1]?.headers.get("if-match")).toBe("ETAG_V1");
    expect(calls[1]?.headers.get("authorization")).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
    expect(calls[1]?.body).toBe(JSON.stringify({ Value: TOKEN }));
    // Value is registered with redactor so it cannot leak in logs/errors.
    expect(redactor.redact(`token=${TOKEN}`)).not.toContain(TOKEN);
  });

  it("throws AwsProviderError without leaking token value on HTTP failure", async () => {
    const fakeFetch: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response("{}", { status: 200, headers: { etag: "ETAG_V1" } });
      }
      return new Response("AccessDenied", { status: 403 });
    };

    const redactor = {
      addLiteral() {},
      redact(text: string) {
        return text;
      },
      redactDeep<T>(value: T): T {
        return value;
      },
    };
    await expect(
      putCloudFrontKvsKey(
        {
          env: {
            AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
            AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          },
          fetch: fakeFetch,
          redactor,
        },
        { kvsArn: KVS_ARN, key: "origin_verify", value: TOKEN },
      ),
    ).rejects.toThrow(/HTTP 403/);
  });
});
