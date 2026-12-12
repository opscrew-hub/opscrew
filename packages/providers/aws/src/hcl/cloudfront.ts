/**
 * Amazon CloudFront in front of a whole AWS app (T3413, research R8): the load balancer is internal,
 * in private subnets, and reached only through a CloudFront VPC origin (R8.8), so no shared secret
 * is involved. ACM certificates in `us-east-1` for the viewers, a CloudFront Function that blocks
 * common probe paths, and no caching by default.
 *
 * Until the domain's certificates are issued (`edge.httpsListener`), only CloudFront's certificate
 * is added and the load balancer stays as it was; the apply that creates the distribution also
 * replaces the load balancer with the internal one.
 */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsTarget,
  awsCloudFrontOrigin,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "../connector";
import { hclString, type RenderAwsHclContext } from "./index";

/** The distribution's one origin. */
export const AWS_CLOUDFRONT_ORIGIN_ID = "app";

/** The path parts CloudFront answers 403 to, as Bunny.net's probe rule blocks them. */
export const CLOUDFRONT_PROBE_PATHS = [
  "/.env",
  "/.git/",
  "/wp-admin",
  "/wp-login.php",
  "/xmlrpc.php",
  "/phpmyadmin",
] as const;

/** The CloudFront Function (viewer request, `cloudfront-js-2.0`) that blocks the probe paths. */
export const CLOUDFRONT_PROBE_FUNCTION_CODE = `var BLOCKED = ${JSON.stringify(CLOUDFRONT_PROBE_PATHS)};

function handler(event) {
  var uri = event.request.uri.toLowerCase();
  for (var i = 0; i < BLOCKED.length; i++) {
    if (uri.indexOf(BLOCKED[i]) !== -1) {
      return { statusCode: 403, statusDescription: "Forbidden" };
    }
  }
  return event.request;
}
`;

/** AWS's managed cache policy `CachingDisabled` (research R8.5). */
const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
/** AWS's managed origin request policy `AllViewer`, which forwards `Host` (research R8.2). */
const ALL_VIEWER = "216adef6-5c7f-47e4-b989-5492eafa07d3";

/**
 * CloudFront's managed prefix list for an IPv4 VPC origin (research R8.8): an internal load
 * balancer is IPv4, so the IPv6 list isn't needed.
 */
export const CLOUDFRONT_ORIGIN_PREFIX_LIST = "com.amazonaws.global.cloudfront.origin-facing";

/** The security group the internal load balancer joins to admit CloudFront, beside its own. */
export const CLOUDFRONT_ORIGIN_SECURITY_GROUP = "aws_security_group.cloudfront_origin.id";

/**
 * Whether CloudFront is in front of `target`'s load balancer: its edge is CloudFront on an ECS web
 * app (the target refuses it elsewhere).
 */
export function awsCloudFrontInFront(target: AwsTarget): boolean {
  return (
    target.components.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE &&
    awsCloudFrontOrigin(target) === "load balancer"
  );
}

/** The app's domain, required with CloudFront: its certificate and aliases are for it. */
function cloudFrontDomain(ctx: RenderAwsHclContext): string {
  const domain = ctx.domain?.trim();
  if (domain === undefined || domain === "") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "CloudFront in front of the app needs the app's domain (dns.domain in opscrew/plan.yaml): its certificate and the load balancer's are for that name.",
      { hint: "Set dns.domain, or remove pins.cloudFront, then run opscrew design again." },
    );
  }
  return domain;
}

/**
 * Whether the distribution exists yet: once the domain's certificates are issued, which the user
 * confirms with `--set edge.httpsListener=true` (a distribution before then would wait on a
 * certificate that can't be issued). The load balancer turns internal in the same apply.
 */
export function cloudFrontLive(ctx: RenderAwsHclContext): boolean {
  return (
    awsCloudFrontInFront(ctx.target) && ctx.target.components.edge?.config.httpsListener === true
  );
}

/**
 * The zone ids where CloudFront's VPC origins aren't supported (research R8.8, from
 * https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html#vpc-origins-supported-regions,
 * checked 2026-12-12): a private subnet the load balancer uses there stops the plan.
 */
export const VPC_ORIGIN_UNSUPPORTED_ZONE_IDS = [
  "use1-az3",
  "usw1-az2",
  "apne1-az3",
  "cac1-az3",
] as const;

/** The hostnames CloudFront serves: the domain, and `www.<domain>` with `wwwAlias`. */
function cloudFrontHostnames(ctx: RenderAwsHclContext): string[] {
  const domain = cloudFrontDomain(ctx);
  return ctx.wwwAlias === true ? [domain, `www.${domain}`] : [domain];
}

/**
 * The certificates' `subject_alternative_names` line for `www.<domain>`, with CloudFront in front
 * and `wwwAlias`; empty otherwise (the load balancer's certificate stays as it was).
 */
export function cloudFrontWwwSans(ctx: RenderAwsHclContext): string {
  if (!awsCloudFrontInFront(ctx.target) || ctx.wwwAlias !== true) return "";
  return `  subject_alternative_names = ["www.${hclString(cloudFrontDomain(ctx))}"]\n`;
}

/** Whether Terraform writes the domain's records in its Route 53 zone (`pins.keepCloudflareDns: false`). */
function inRoute53(ctx: RenderAwsHclContext): boolean {
  return ctx.target.components.edge?.config.keepCloudflareDns === false;
}

/**
 * In Route 53 mode, both certificates' validation records, once per name, and the zone they go in.
 * AWS gives both certificates the same record (research R8.2); if it ever gave two values for one
 * name, the apply stops instead of writing one over the other.
 */
function renderRoute53Validation(ctx: RenderAwsHclContext, domain: string): string {
  const edge = ctx.target.components.edge?.config ?? {};
  const zone = typeof edge.route53Zone === "string" ? edge.route53Zone : domain;
  return `
# The domain's Route 53 zone (${hclString(zone)}; --set edge.route53Zone=<zone> names another).
data "aws_route53_zone" "app" {
  name = "${hclString(zone)}"
}

# ACM's validation records of both certificates, by the name each validates (the same record).
resource "aws_route53_record" "acm_validation" {
  for_each = {
    for dvo in concat(tolist(aws_acm_certificate.app.domain_validation_options), tolist(aws_acm_certificate.cloudfront.domain_validation_options)) :
    dvo.domain_name => dvo...
  }

  zone_id         = data.aws_route53_zone.app.zone_id
  name            = each.value[0].resource_record_name
  type            = each.value[0].resource_record_type
  records         = [each.value[0].resource_record_value]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    precondition {
      condition     = length(distinct([for dvo in each.value : dvo.resource_record_value])) == 1
      error_message = "AWS Certificate Manager gave the two certificates of \${each.key} different validation values, and one DNS name holds only one record, so OpsCrew wrote neither. Compare them in AWS Certificate Manager (us-east-1 and the app's region), or remove CloudFront (pins.cloudFront=false)."
    }
  }
}
`;
}

/** `cloudfront.tf`: everything CloudFront adds, or `undefined` when the app's edge isn't it. */
export function renderCloudFrontTf(ctx: RenderAwsHclContext): string | undefined {
  if (!awsCloudFrontInFront(ctx.target)) return undefined;
  const name = cloudFrontDomain(ctx);
  const domain = hclString(name);
  const hostnames = cloudFrontHostnames(ctx).map((h) => `"${hclString(h)}"`);
  const route53 = inRoute53(ctx);
  const alias = (type: "A" | "AAAA") => `
resource "aws_route53_record" "app_${type.toLowerCase()}" {
  for_each = toset([${hostnames.join(", ")}])

  zone_id = data.aws_route53_zone.app.zone_id
  name    = each.value
  type    = "${type}"

  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = aws_cloudfront_distribution.app.hosted_zone_id
    evaluate_target_health = false
  }
}
`;
  const vpcId = ctx.target.pins.existingVpcId;
  // The zone ids of the load balancer's private subnets, read at plan time.
  const zoneIds =
    vpcId === undefined
      ? "slice(data.aws_availability_zones.available.zone_ids, 0, 2)"
      : "[for id in local.private_subnet_ids : data.aws_subnet.vpc[id].availability_zone_id]";
  const internetGateway =
    vpcId === undefined
      ? ""
      : `
    precondition {
      condition     = length(local.internet_route_table_ids) >= 1
      error_message = "CloudFront reaches the app through a VPC origin, which needs the VPC ${hclString(vpcId)} to have an internet gateway (a route table with a 0.0.0.0/0 route to it). Add one, or remove pins.existingVpcId to let OpsCrew create the VPC."
    }
`;
  const fix =
    vpcId === undefined
      ? "Pin a VPC whose private subnets are in supported zones (--set pins.existingVpcId=<vpc-id>)"
      : "Move the VPC's private subnets out of that zone, or pin another VPC (--set pins.existingVpcId=<vpc-id>)";
  const live = cloudFrontLive(ctx)
    ? `
# The internal load balancer admits HTTPS only from CloudFront's origin-facing servers, through
# its own group: the list counts as 55 of a group's 60 rules.
data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "${CLOUDFRONT_ORIGIN_PREFIX_LIST}"
}

resource "aws_security_group" "cloudfront_origin" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-cloudfront-origin"
  description = "HTTPS from CloudFront's VPC origin only."
  vpc_id      = local.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "cloudfront_origin" {
  security_group_id = aws_security_group.cloudfront_origin.id
  description       = "HTTPS from CloudFront (managed prefix list)"
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

# Waits until ACM has issued the viewer certificate.
resource "aws_acm_certificate_validation" "cloudfront" {
  provider        = aws.us_east_1
  certificate_arn = aws_acm_certificate.cloudfront.arn
}

locals {
  # Zones where CloudFront's VPC origins aren't supported (research R8.8).
  vpc_origin_unsupported_zone_ids = [${VPC_ORIGIN_UNSUPPORTED_ZONE_IDS.map((id) => `"${id}"`).join(", ")}]
  vpc_origin_bad_zone_ids         = setintersection(${zoneIds}, local.vpc_origin_unsupported_zone_ids)
  # CloudFront Function names are limited to 64 characters.
  cloudfront_function_name = "\${trimsuffix(substr("opscrew-\${var.app_name}-\${var.environment}", 0, 56), "-")}-probes"
}

# Answers 403 to common probes for secrets and admin panels before they reach the app (no AWS WAF).
resource "aws_cloudfront_function" "block_probes" {
  name    = local.cloudfront_function_name
  runtime = "cloudfront-js-2.0"
  comment = "OpsCrew: 403 for common probes of secrets and admin panels"
  publish = true
  code    = <<-EOT
${CLOUDFRONT_PROBE_FUNCTION_CODE.trimEnd()
  .split("\n")
  .map((line) => (line === "" ? "" : `    ${line}`))
  .join("\n")}
  EOT
}

# CloudFront's private way to the internal load balancer: only this account's distributions use it.
resource "aws_cloudfront_vpc_origin" "app" {
  vpc_origin_endpoint_config {
    name                   = "opscrew-\${var.app_name}-\${var.environment}"
    arn                    = aws_lb.app.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "https-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  lifecycle {
    precondition {
      condition     = length(local.vpc_origin_bad_zone_ids) == 0
      error_message = "CloudFront's VPC origins aren't supported in availability zone \${join(", ", local.vpc_origin_bad_zone_ids)}, where the load balancer has a private subnet, so OpsCrew changed nothing. ${fix}, or remove CloudFront (--set pins.cloudFront=false)."
    }
${internetGateway}  }
}

resource "aws_cloudfront_distribution" "app" {
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  comment         = "OpsCrew \${var.app_name} \${var.environment}"
  aliases         = [${hostnames.join(", ")}]

  origin {
    origin_id   = "${AWS_CLOUDFRONT_ORIGIN_ID}"
    domain_name = aws_lb.app.dns_name

    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.app.id
    }
  }

  default_cache_behavior {
    target_origin_id       = "${AWS_CLOUDFRONT_ORIGIN_ID}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    # Managed-CachingDisabled: no response is ever served to another visitor.
    cache_policy_id = "${CACHING_DISABLED}"
    # Managed-AllViewer: headers (Host included), cookies and query strings reach the app.
    origin_request_policy_id = "${ALL_VIEWER}"

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.block_probes.arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.cloudfront.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}
${route53 ? `${alias("A")}${alias("AAAA")}` : ""}`
    : "";
  return `# Amazon CloudFront in front of the app's load balancer (research R8.8): once the certificates
# are issued, the load balancer is internal and reached only through CloudFront's VPC origin.

# CloudFront's certificates must be in us-east-1; validated by DNS like the load balancer's.
resource "aws_acm_certificate" "cloudfront" {
  provider          = aws.us_east_1
  domain_name       = "${domain}"
  validation_method = "DNS"
${cloudFrontWwwSans(ctx)}
  lifecycle {
    create_before_destroy = true
  }
}
${route53 ? renderRoute53Validation(ctx, name) : ""}${live}`;
}
