/**
 * Amazon CloudFront in front of a whole AWS app (T3413, research R8): the origin admits only
 * CloudFront's managed prefix lists and requests carrying a secret origin header, ACM certificates
 * in `us-east-1` for the viewers, a CloudFront Function that blocks common probe paths, and no
 * caching by default.
 *
 * The origin header's value is never in this HCL, the plan or the state: the distribution and the
 * load balancer's rule start with a placeholder (the rule answers 403 to it), Terraform ignores
 * both afterwards, and OpsCrew writes the value through the AWS API after apply, under the approved
 * plan's hash (`planCloudFrontOriginHeader`).
 */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsTarget,
  awsCloudFrontOrigin,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "../connector";
import { hclString, type RenderAwsHclContext } from "./index";

/** The header CloudFront adds to every origin request, with the app's secret value. */
export const AWS_CLOUDFRONT_ORIGIN_HEADER = "X-OpsCrew-Origin-Token";

/**
 * The value the distribution and the load balancer's rule start with, until OpsCrew writes the
 * secret after apply. Not a secret: the rule answers 403 to it. `@opscrew/secops` refuses any
 * other value in a plan (policy `aws-cloudfront-origin-header-out-of-state`).
 */
export const AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER = "opscrew-origin-token-not-set";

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

/** The CloudFront managed prefix lists (research R8.1). */
export const CLOUDFRONT_PREFIX_LISTS = {
  ipv4: "com.amazonaws.global.cloudfront.origin-facing",
  ipv6: "com.amazonaws.global.ipv6.cloudfront.origin-facing",
} as const;

/** What CloudFront fronts on `target` (its load balancer or its host), when its edge is CloudFront. */
export function awsCloudFrontFronts(target: AwsTarget): "load balancer" | "host" | undefined {
  if (target.components.edge?.service !== AWS_CLOUDFRONT_EDGE_SERVICE) return undefined;
  return awsCloudFrontOrigin(target);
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
 * confirms with `--set edge.httpsListener=true` (OpsCrew writes their validation records after the
 * first apply, so a distribution before then would wait on a certificate that can't be issued).
 */
export function cloudFrontLive(ctx: RenderAwsHclContext): boolean {
  return (
    awsCloudFrontFronts(ctx.target) !== undefined &&
    ctx.target.components.edge?.config.httpsListener === true
  );
}

/** The security groups CloudFront's origin joins, beside its own. */
export const CLOUDFRONT_SECURITY_GROUPS =
  "aws_security_group.cloudfront_ipv4.id, aws_security_group.cloudfront_ipv6.id";

/** The address CloudFront reaches the origin on. */
function originAddress(fronts: "load balancer" | "host"): string {
  return fronts === "load balancer" ? "aws_lb.app.dns_name" : "aws_eip.app.public_dns";
}

/** A load balancer's 403 answer, for requests without CloudFront's origin header. */
export const ACCESS_DENIED_ACTION = `type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Access denied"
      status_code  = "403"
    }`;

/**
 * The load balancer's HTTPS listener behind CloudFront: 403 by default, and a rule for requests
 * carrying the origin header, which OpsCrew points at the app's target group once it has written
 * the header's value (until then the rule answers 403 too).
 */
export function renderCloudFrontListener(certificateArn: string): string {
  return `
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.app.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = ${certificateArn}

  # Only CloudFront reaches this listener (its prefix list), and only with the origin header.
  default_action {
    ${ACCESS_DENIED_ACTION}
  }
}

# Requests carrying CloudFront's secret origin header. OpsCrew writes the header's value and the
# forward to the app through the AWS API after apply, under the approved plan's hash, so the value
# never reaches this file, the plan or the state; until then this rule answers 403 as well. A new
# target group replaces the rule, which OpsCrew then writes again.
resource "aws_lb_listener_rule" "cloudfront_origin" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 1

  action {
    ${ACCESS_DENIED_ACTION}
  }

  condition {
    http_header {
      http_header_name = "${AWS_CLOUDFRONT_ORIGIN_HEADER}"
      values           = ["${AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER}"]
    }
  }

  lifecycle {
    ignore_changes       = [action, condition]
    replace_triggered_by = [aws_lb_target_group.app.id]
  }
}
`;
}

/** `cloudfront.tf`: everything CloudFront adds, or `undefined` when the app's edge isn't it. */
export function renderCloudFrontTf(ctx: RenderAwsHclContext): string | undefined {
  const fronts = awsCloudFrontFronts(ctx.target);
  if (fronts === undefined) return undefined;
  const domain = hclString(cloudFrontDomain(ctx));
  const edge = ctx.target.components.edge?.config ?? {};
  const group = (family: "ipv4" | "ipv6") => `resource "aws_security_group" "cloudfront_${family}" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-cloudfront-${family}"
  description = "HTTPS from CloudFront's origin-facing servers (${family === "ipv4" ? "IPv4" : "IPv6"}) only."
  vpc_id      = local.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "cloudfront_${family}" {
  security_group_id = aws_security_group.cloudfront_${family}.id
  description       = "HTTPS from CloudFront (${family === "ipv4" ? "IPv4" : "IPv6"} managed prefix list)"
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_${family}.id
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}
`;
  const zone = typeof edge.route53Zone === "string" ? edge.route53Zone : cloudFrontDomain(ctx);
  const alias = (type: "A" | "AAAA") => `resource "aws_route53_record" "app_${type.toLowerCase()}" {
  zone_id = data.aws_route53_zone.app.zone_id
  name    = "${domain}"
  type    = "${type}"

  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = aws_cloudfront_distribution.app.hosted_zone_id
    evaluate_target_health = false
  }
}
`;
  const route53 =
    edge.keepCloudflareDns === false
      ? `
# The domain's alias records in its Route 53 zone (${hclString(zone)}; --set edge.route53Zone=<zone>
# names another), IPv4 and IPv6.
data "aws_route53_zone" "app" {
  name = "${hclString(zone)}"
}

${alias("A")}
${alias("AAAA")}`
      : "";
  const distribution = cloudFrontLive(ctx)
    ? `
# Waits until ACM has issued the viewer certificate (its acm_validation_records are in DNS).
resource "aws_acm_certificate_validation" "cloudfront" {
  provider        = aws.us_east_1
  certificate_arn = aws_acm_certificate.cloudfront.arn
}

locals {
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

resource "aws_cloudfront_distribution" "app" {
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  comment         = "OpsCrew \${var.app_name} \${var.environment}"
  aliases         = ["${domain}"]

  origin {
    origin_id   = "${AWS_CLOUDFRONT_ORIGIN_ID}"
    domain_name = ${originAddress(fronts)}

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }

    # A placeholder: OpsCrew writes the secret value after apply (see the file's header).
    custom_header {
      name  = "${AWS_CLOUDFRONT_ORIGIN_HEADER}"
      value = "${AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER}"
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

  lifecycle {
    # OpsCrew keeps the origin (its secret header and its address) through the CloudFront API.
    ignore_changes = [origin]
  }
}
${route53}`
    : "";
  return `# Amazon CloudFront in front of the app's ${fronts} (research R8). The ${fronts} admits only
# CloudFront's origin-facing servers, and only requests carrying the secret origin header.
data "aws_ec2_managed_prefix_list" "cloudfront_ipv4" {
  name = "${CLOUDFRONT_PREFIX_LISTS.ipv4}"
}

data "aws_ec2_managed_prefix_list" "cloudfront_ipv6" {
  name = "${CLOUDFRONT_PREFIX_LISTS.ipv6}"
}

# One group per list: CloudFront's list counts as 55 of a group's 60 rules.
${group("ipv4")}
${group("ipv6")}
# CloudFront's certificates must be in us-east-1; validated by DNS like the ${fronts === "load balancer" ? "load balancer's" : "domain's"}.
resource "aws_acm_certificate" "cloudfront" {
  provider          = aws.us_east_1
  domain_name       = "${domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}
${distribution}`;
}

/** The outputs CloudFront adds: what OpsCrew writes the origin header with after apply. */
export function cloudFrontOutputs(ctx: RenderAwsHclContext): string {
  const fronts = awsCloudFrontFronts(ctx.target);
  if (fronts === undefined || !cloudFrontLive(ctx)) return "";
  const rule =
    fronts === "load balancer"
      ? `
output "cloudfront_origin_rule_arn" {
  description = "The load balancer rule that forwards requests carrying CloudFront's origin header."
  value       = aws_lb_listener_rule.cloudfront_origin.arn
}

output "alb_target_group_arn" {
  description = "The app's target group, which that rule forwards to."
  value       = aws_lb_target_group.app.arn
}
`
      : "";
  return `
output "cloudfront_distribution_id" {
  description = "The CloudFront distribution in front of the app."
  value       = aws_cloudfront_distribution.app.id
}

output "cloudfront_origin_domain" {
  description = "The address CloudFront reaches the app's ${fronts} on."
  value       = ${originAddress(fronts)}
}
${rule}`;
}
