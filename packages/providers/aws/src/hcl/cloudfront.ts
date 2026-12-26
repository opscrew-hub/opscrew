/**
 * Amazon CloudFront in front of a whole AWS app (T3413, research R8): the load balancer is internal,
 * in private subnets, and reached only through a CloudFront VPC origin (R8.8), so no shared secret
 * is involved. ACM certificates in `us-east-1` for the viewers, a CloudFront Function that blocks
 * common probe paths, and no caching by default.
 *
 * No apply waits on a validation record that isn't in public DNS. The apply that adds
 * certificates for new names only creates them, and provision writes their records after it. A
 * later run reads the names from that apply, records them (`edge.validatedNames`) once their
 * records resolve, and only then does its apply validate them and move the distribution to them.
 * The distribution exists once the load balancer serves HTTPS (`edge.httpsListener`), and the
 * load balancer turns internal in the same apply. The load balancer's own certificate never
 * changes: `www.<domain>` gets a certificate of its own, attached once it is issued.
 */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsTarget,
  awsCloudFrontLiveNames,
  awsCloudFrontNames,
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

/**
 * The probe paths a WordPress site needs open (T8313): it signs in at `/wp-login.php` and is run
 * from `/wp-admin` (Bedrock's are under `/wp`). `/xmlrpc.php` stays blocked for it too.
 */
const WORDPRESS_OPEN_PATHS: readonly string[] = ["/wp-admin", "/wp-login.php"];

/**
 * The path parts CloudFront answers 403 to in front of the app: {@link CLOUDFRONT_PROBE_PATHS},
 * without {@link WORDPRESS_OPEN_PATHS} for a WordPress site, nor `/xmlrpc.php` for one that leaves
 * it open (`wordpressXmlrpc`, T8315); none with the plan's `security.wafCustomRules` off.
 */
function cloudFrontProbePaths(
  ctx: Pick<RenderAwsHclContext, "wordpress" | "wordpressXmlrpc" | "wafCustomRules">,
): readonly string[] {
  if (ctx.wafCustomRules === false) return [];
  if (ctx.wordpress !== true) return CLOUDFRONT_PROBE_PATHS;
  const open =
    ctx.wordpressXmlrpc === true ? [...WORDPRESS_OPEN_PATHS, "/xmlrpc.php"] : WORDPRESS_OPEN_PATHS;
  return CLOUDFRONT_PROBE_PATHS.filter((path) => !open.includes(path));
}

/** What a server may read as the slash that ends a path segment, or as the end of its name. */
const SEPARATORS = ["/", "\\", ";", "%2f", "%5c", "%3b"];

/**
 * Parts of a path (in lower case) a server may read as one closer to the root than it looks: a
 * second slash at the start (`ODD_START`), a `.` or `..` segment, an encoded dot or a character
 * encoded twice (`ODD`). CloudFront
 * hands the Function the path as the viewer sent it, so the Function that checks only the start
 * of the path (`security.probeRule: root`, #629) blocks a probe anywhere in such a path.
 */
const ROOT_DECLARATIONS = `var ODD_START = ${JSON.stringify(SEPARATORS.map((mark) => `/${mark}`))};
var ODD = ${JSON.stringify([...SEPARATORS.flatMap((mark) => [`..${mark}`, `/.${mark}`]), "%2e", "%25"])};
`;
const ROOT_CHECK = `  var odd = false;
  for (var s = 0; s < ODD_START.length; s++) {
    if (uri.indexOf(ODD_START[s]) === 0) odd = true;
  }
  for (var o = 0; o < ODD.length; o++) {
    if (uri.indexOf(ODD[o]) !== -1) odd = true;
  }
`;

/** What the Function needs, and when it blocks, for `root` (the start of the path) or not. */
function probeCheck(root: boolean): { declarations: string; check: string; blocks: string } {
  return root
    ? {
        declarations: ROOT_DECLARATIONS,
        check: ROOT_CHECK,
        blocks: "uri.indexOf(BLOCKED[i]) === 0 || (odd && uri.indexOf(BLOCKED[i]) !== -1)",
      }
    : { declarations: "", check: "", blocks: "uri.indexOf(BLOCKED[i]) !== -1" };
}

/**
 * The CloudFront Function (viewer request, `cloudfront-js-2.0`) that blocks the probe `paths`:
 * anywhere in the request's path, or with `root` only at its start.
 */
function probeFunctionCode(paths: readonly string[], root = false): string {
  const { declarations, check, blocks } = probeCheck(root);
  return `var BLOCKED = ${JSON.stringify(paths)};
${declarations}
function handler(event) {
  var uri = event.request.uri.toLowerCase();
${check}  for (var i = 0; i < BLOCKED.length; i++) {
    if (${blocks}) {
      return { statusCode: 403, statusDescription: "Forbidden" };
    }
  }
  return event.request;
}
`;
}

/** {@link probeFunctionCode} for every app but a WordPress site: all of the probe paths. */
export const CLOUDFRONT_PROBE_FUNCTION_CODE = probeFunctionCode(CLOUDFRONT_PROBE_PATHS);

/**
 * CloudFront Function (viewer request, `cloudfront-js-2.0`) for `ec2-compose` origins (T3415):
 * blocks the probe `paths` with 403 and injects `X-OpsCrew-Origin-Verify` from the attached
 * CloudFront KeyValueStore so the secret never enters Terraform HCL or state (Constitution IV).
 */
function ec2FunctionCode(paths: readonly string[], root = false): string {
  const { declarations, check, blocks } = probeCheck(root);
  return `import cf from 'cloudfront';
var BLOCKED = ${JSON.stringify(paths)};
${declarations}var kvsHandle = cf.kvs();

async function handler(event) {
  var uri = event.request.uri.toLowerCase();
${check}  for (var i = 0; i < BLOCKED.length; i++) {
    if (${blocks}) {
      return { statusCode: 403, statusDescription: "Forbidden" };
    }
  }
  try {
    var token = await kvsHandle.get("origin_verify");
    if (token) {
      event.request.headers["x-opscrew-origin-verify"] = { value: token };
    }
  } catch (err) {
    // Missing key fails closed at Caddy (403 without header).
  }
  return event.request;
}
`;
}

/** AWS's managed cache policy `CachingDisabled` (research R8.5). */
const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
/** AWS's managed origin request policy `AllViewer`, which forwards `Host` (research R8.2). */
const ALL_VIEWER = "216adef6-5c7f-47e4-b989-5492eafa07d3";
/**
 * AWS's managed origin request policy `AllViewerAndCloudFrontHeaders-2022-06`: forwards `Host`
 * (required so CloudFront validates Caddy's certificate against the app's domain rather than
 * `aws_eip.app.public_dns`) AND `CloudFront-Viewer-Address` for `ec2-compose` real-IP logging.
 */
const ALL_VIEWER_AND_CLOUDFRONT_HEADERS = "33f36d7e-f396-46d9-90e0-52428a34d9dc";

/**
 * CloudFront's managed prefix list for an IPv4 VPC origin (research R8.8): an internal load
 * balancer is IPv4, so the IPv6 list isn't needed.
 */
export const CLOUDFRONT_ORIGIN_PREFIX_LIST = "com.amazonaws.global.cloudfront.origin-facing";

/** The security group the internal load balancer joins to admit CloudFront, beside its own. */
export const CLOUDFRONT_ORIGIN_SECURITY_GROUP = "aws_security_group.cloudfront_origin.id";

/**
 * Whether CloudFront is in front of `target`: its edge is CloudFront on an ECS web app behind an
 * ALB or on an `ec2-compose` host (the target refuses it elsewhere).
 */
export function awsCloudFrontInFront(target: AwsTarget): boolean {
  return (
    target.components.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE &&
    awsCloudFrontOrigin(target) !== undefined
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
 * The names the distribution serves (`edge.validatedNames`, once `edge.httpsListener` is on), or
 * `undefined` while there is no distribution. They are for the app's domain: OpsCrew can't move a
 * distribution to another domain in place.
 */
function cloudFrontLiveNames(ctx: RenderAwsHclContext): string[] | undefined {
  if (!awsCloudFrontInFront(ctx.target)) return undefined;
  const live = awsCloudFrontLiveNames(ctx.target);
  if (live === undefined) return undefined;
  const domain = cloudFrontDomain(ctx);
  if (live[0] !== domain) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `CloudFront serves ${live.join(" and ")}, but the app's domain is now ${domain}, and OpsCrew can't move the distribution to another domain in place.`,
      {
        hint: "Turn CloudFront off (--set pins.cloudFront=false) and run opscrew provision, then turn it on again for the new domain.",
      },
    );
  }
  return live;
}

/** Whether the distribution exists: its names are validated and the load balancer serves HTTPS. */
export function cloudFrontLive(ctx: RenderAwsHclContext): boolean {
  return cloudFrontLiveNames(ctx) !== undefined;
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

/** CloudFront's certificate resource for a set of names: the domain alone, or with `www.`. */
function certificateResource(names: readonly string[]): "cloudfront" | "cloudfront_www" {
  return names.length > 1 ? "cloudfront_www" : "cloudfront";
}

/**
 * CloudFront's certificates: one for the names it should serve, and, while it still serves others,
 * the one it serves them with.
 */
function cloudFrontCertificates(ctx: RenderAwsHclContext): { resource: string; names: string[] }[] {
  const wanted = awsCloudFrontNames(cloudFrontDomain(ctx), ctx.wwwAlias === true);
  const live = cloudFrontLiveNames(ctx);
  const sets =
    live === undefined || live.join(" ") === wanted.join(" ") ? [wanted] : [wanted, live];
  return sets.map((names) => ({ resource: certificateResource(names), names }));
}

/** Whether `www.<domain>` needs the load balancer's certificate of its own (ALB origins only). */
function wwwCertificate(ctx: RenderAwsHclContext): boolean {
  if (ctx.target.compute === "ec2-compose") return false;
  return cloudFrontCertificates(ctx).some(({ names }) => names.length > 1);
}

/**
 * Every ACM certificate the app's HCL declares, by resource name (`aws_acm_certificate.<name>`):
 * the load balancer's (for ALB origins), and with CloudFront in front, `www.<domain>`'s (ALB) and
 * CloudFront's viewer certificate(s) in `us-east-1`.
 */
export function acmCertificateResources(ctx: RenderAwsHclContext): string[] {
  if (ctx.target.compute === "ec2-compose") {
    return awsCloudFrontInFront(ctx.target)
      ? cloudFrontCertificates(ctx).map(({ resource }) => resource)
      : [];
  }
  if (!awsCloudFrontInFront(ctx.target)) return ["app"];
  return [
    "app",
    ...(wwwCertificate(ctx) ? ["www"] : []),
    ...cloudFrontCertificates(ctx).map(({ resource }) => resource),
  ];
}

/** Whether Terraform writes the domain's records in its Route 53 zone (`pins.keepCloudflareDns: false`). */
function inRoute53(ctx: RenderAwsHclContext): boolean {
  return ctx.target.components.edge?.config.keepCloudflareDns === false;
}

/**
 * In Route 53 mode, every certificate's validation records, once per name, and the zone they go in.
 * Each certificate's records are keyed by the name they validate (known while planning, unlike the
 * records themselves). AWS gives every certificate of one name the same record (research R8.2); if
 * it ever gave two values, the apply stops instead of writing one over the other.
 */
function renderRoute53Validation(ctx: RenderAwsHclContext, domain: string): string {
  const edge = ctx.target.components.edge?.config ?? {};
  const zone = typeof edge.route53Zone === "string" ? edge.route53Zone : domain;
  const maps = acmCertificateResources(ctx).map(
    (name) =>
      `    { for dvo in aws_acm_certificate.${name}.domain_validation_options : dvo.domain_name => dvo },`,
  );
  return `
# The domain's Route 53 zone (${hclString(zone)}; --set edge.route53Zone=<zone> names another).
data "aws_route53_zone" "app" {
  name = "${hclString(zone)}"
}

locals {
  # Each certificate's validation records, by the name each validates.
  acm_validation_by_certificate = [
${maps.join("\n")}
  ]
}

# ACM's validation records, once per name (every certificate of a name gets the same record).
resource "aws_route53_record" "acm_validation" {
  for_each = merge(local.acm_validation_by_certificate...)

  zone_id         = data.aws_route53_zone.app.zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true

  lifecycle {
    precondition {
      condition = alltrue([
        for records in local.acm_validation_by_certificate :
        records[each.key].resource_record_value == each.value.resource_record_value
        if contains(keys(records), each.key)
      ])
      error_message = "AWS Certificate Manager gave two certificates of \${each.key} different validation values, and one DNS name holds only one record, so OpsCrew wrote neither. Compare them in AWS Certificate Manager (us-east-1 and the app's region), or remove CloudFront (pins.cloudFront=false)."
    }
  }
}
`;
}

/**
 * The checks that stop the plan before any change when CloudFront's VPC origin can't work in the
 * app's network: a private subnet of the load balancer in a zone VPC origins don't support, or a
 * pinned VPC without an internet gateway. They sit on the certificate the first apply creates.
 */
function vpcOriginPreconditions(ctx: RenderAwsHclContext): string {
  const vpcId = ctx.target.pins.existingVpcId;
  const fix =
    vpcId === undefined
      ? "Pin a VPC whose private subnets are in supported zones (--set pins.existingVpcId=<vpc-id>)"
      : "Move the VPC's private subnets out of that zone, or pin another VPC (--set pins.existingVpcId=<vpc-id>)";
  const internetGateway =
    vpcId === undefined
      ? ""
      : `
    precondition {
      condition     = length(local.internet_route_table_ids) >= 1
      error_message = "CloudFront reaches the app through a VPC origin, which needs the VPC ${hclString(vpcId)} to have an internet gateway (a route table with a 0.0.0.0/0 route to it). Add one, or remove pins.existingVpcId to let OpsCrew create the VPC."
    }
`;
  return `
    precondition {
      condition     = length(local.vpc_origin_bad_zone_ids) == 0
      error_message = "CloudFront's VPC origins aren't supported in availability zone \${join(", ", local.vpc_origin_bad_zone_ids)}, where the load balancer has a private subnet, so OpsCrew changed nothing. ${fix}, or remove CloudFront (--set pins.cloudFront=false)."
    }
${internetGateway}`;
}

/** `cloudfront.tf`: everything CloudFront adds, or `undefined` when the app's edge isn't it. */
export function renderCloudFrontTf(ctx: RenderAwsHclContext): string | undefined {
  if (!awsCloudFrontInFront(ctx.target)) return undefined;
  const isEc2 = ctx.target.compute === "ec2-compose";
  const probePaths = cloudFrontProbePaths(ctx);
  const rootOnly = ctx.probeRule === "root" && ctx.wordpress !== true && probePaths.length > 0;
  // Behind a load balancer the Function only blocks probes; on ec2-compose it also carries the
  // origin's header, so it stays when `security.wafCustomRules` is off (T8315).
  const hasFunction = isEc2 || probePaths.length > 0;
  const functionComment = !isEc2
    ? "OpsCrew: 403 for common probes of secrets and admin panels"
    : probePaths.length > 0
      ? "OpsCrew: 403 for common probes and injects origin-verification header from KVS"
      : "OpsCrew: injects origin-verification header from KVS (probe paths not blocked: security.wafCustomRules is off)";
  // The HCL comment above the Function follows the paths as well (T8315 review N1).
  const functionNote =
    probePaths.length > 0
      ? "# Answers 403 to common probes for secrets and admin panels before they reach the app (no AWS WAF)."
      : "# Adds the origin's verification header to each request; blocks no probe path (security.wafCustomRules is off).";
  const name = cloudFrontDomain(ctx);
  const domain = hclString(name);
  const route53 = inRoute53(ctx);
  const certificates = cloudFrontCertificates(ctx);
  const live = cloudFrontLiveNames(ctx);
  const vpcId = ctx.target.pins.existingVpcId;
  // The zone ids of the load balancer's private subnets, read at plan time (ALB VPC origin only).
  const zoneIds =
    vpcId === undefined
      ? "slice(data.aws_availability_zones.available.zone_ids, 0, 2)"
      : "[for id in local.private_subnet_ids : data.aws_subnet.vpc[id].availability_zone_id]";
  const quoted = (names: readonly string[]) => names.map((n) => `"${hclString(n)}"`).join(", ");

  const certificateTf = certificates
    .map(
      ({ resource, names }, index) => `
# CloudFront's certificate for ${names.join(" and ")}, in us-east-1 as CloudFront requires.
resource "aws_acm_certificate" "${resource}" {
  provider          = aws.us_east_1
  domain_name       = "${domain}"
  validation_method = "DNS"
${names.length > 1 ? `  subject_alternative_names = [${quoted(names.slice(1))}]\n` : ""}
  lifecycle {
    create_before_destroy = true
${!isEc2 && index === 0 ? vpcOriginPreconditions(ctx) : ""}  }
}
`,
    )
    .join("");
  const wwwTf = wwwCertificate(ctx)
    ? `
# The load balancer's certificate for www.${domain}, beside the domain's own, which never changes:
# CloudFront asks the load balancer for the name each visitor used.
resource "aws_acm_certificate" "www" {
  domain_name       = "www.${domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}
`
    : "";

  const liveTf =
    live === undefined
      ? ""
      : `
# The internal load balancer admits HTTPS only from CloudFront's origin-facing servers, through
# its own group: the list counts as 55 of a group's 60 rules.
data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "${CLOUDFRONT_ORIGIN_PREFIX_LIST}"
}

resource "aws_security_group" "cloudfront_origin" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-cloudfront-origin"
  description = "HTTPS from the VPC origin of CloudFront only."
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

# Waits until ACM has issued the viewer certificate (an earlier run wrote its records).
resource "aws_acm_certificate_validation" "${certificateResource(live)}" {
  provider        = aws.us_east_1
  certificate_arn = aws_acm_certificate.${certificateResource(live)}.arn
}
${
  !isEc2 && live.length > 1
    ? `
# The load balancer also answers www.${domain}, once its certificate is issued.
resource "aws_acm_certificate_validation" "www" {
  certificate_arn = aws_acm_certificate.www.arn
}

resource "aws_lb_listener_certificate" "www" {
  listener_arn    = aws_lb_listener.https.arn
  certificate_arn = aws_acm_certificate_validation.www.certificate_arn
}
`
    : ""
}
${
  hasFunction
    ? `locals {
  # CloudFront Function names are limited to 64 characters.
  cloudfront_function_name = "\${trimsuffix(substr("opscrew-\${var.app_name}-\${var.environment}", 0, 56), "-")}-probes"
}
${functionNote}
resource "aws_cloudfront_function" "block_probes" {
  name    = local.cloudfront_function_name
  runtime = "cloudfront-js-2.0"
  comment = "${functionComment}"
  publish = true
${isEc2 ? "  key_value_store_associations = [aws_cloudfront_key_value_store.origin_verify.arn]\n" : ""}  code    = <<-EOT
${(isEc2 ? ec2FunctionCode(probePaths, rootOnly) : probeFunctionCode(probePaths, rootOnly))
  .trimEnd()
  .split("\n")
  .map((line) => (line === "" ? "" : `    ${line}`))
  .join("\n")}
  EOT
}
`
    : ""
}${
  isEc2
    ? ""
    : `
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
}
`
}
resource "aws_cloudfront_distribution" "app" {
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  comment         = "OpsCrew \${var.app_name} \${var.environment}"
  aliases         = [${quoted(live)}]

  origin {
    origin_id   = "${AWS_CLOUDFRONT_ORIGIN_ID}"
    domain_name = ${isEc2 ? "aws_eip.app.public_dns" : "aws_lb.app.dns_name"}

${
  isEc2
    ? `    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }`
    : `    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.app.id
    }`
}
  }

  default_cache_behavior {
    target_origin_id       = "${AWS_CLOUDFRONT_ORIGIN_ID}"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    # Managed-CachingDisabled: no response is ever served to another visitor.
    cache_policy_id = "${CACHING_DISABLED}"
    # ${isEc2 ? "Managed-AllViewerAndCloudFrontHeaders-2022-06: forwards Host (for origin TLS SNI/cert validation against the app domain rather than aws_eip.app.public_dns), CloudFront-Viewer-Address, cookies, and query strings." : "Managed-AllViewer: headers (Host included), cookies and query strings reach the app."}
    origin_request_policy_id = "${isEc2 ? ALL_VIEWER_AND_CLOUDFRONT_HEADERS : ALL_VIEWER}"
${
  hasFunction
    ? `
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.block_probes.arn
    }
`
    : ""
}  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.${certificateResource(live)}.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}
${route53 ? (["A", "AAAA"] as const).map((type) => routeAlias(type, quoted(live))).join("") : ""}`;

  const vpcOriginLocals = isEc2
    ? ""
    : `
locals {
  # Zones where CloudFront's VPC origins aren't supported (research R8.8).
  vpc_origin_unsupported_zone_ids = [${VPC_ORIGIN_UNSUPPORTED_ZONE_IDS.map((id) => `"${id}"`).join(", ")}]
  vpc_origin_bad_zone_ids         = setintersection(${zoneIds}, local.vpc_origin_unsupported_zone_ids)
}
`;
  const kvsTf = isEc2
    ? `
# KeyValueStore holding the origin-verification token out-of-band (never in HCL or Terraform state).
# Created on the first apply (free, no DNS dependency) so provision can seed origin_verify immediately.
resource "aws_cloudfront_key_value_store" "origin_verify" {
  name    = "\${trimsuffix(substr("opscrew-\${var.app_name}-\${var.environment}", 0, 56), "-")}-origin"
  comment = "OpsCrew: origin-verification header token for ec2-compose (written out-of-band)"
}

output "cloudfront_origin_kvs_arn" {
  description = "ARN of the CloudFront KeyValueStore holding the origin-verification token out-of-band (never in state)."
  value       = aws_cloudfront_key_value_store.origin_verify.arn
}
`
    : "";
  const header = isEc2
    ? "# Amazon CloudFront in front of the ec2-compose host (T3415): once the viewer certificate is\n# issued, the host's security group admits HTTPS (443) only from CloudFront's managed prefix list\n# and the viewer-request function injects X-OpsCrew-Origin-Verify from a KeyValueStore."
    : "# Amazon CloudFront in front of the app's load balancer (research R8.8): once the certificates\n# are issued, the load balancer is internal and reached only through CloudFront's VPC origin.";

  return `${header}
${vpcOriginLocals}${certificateTf}${wwwTf}${route53 ? renderRoute53Validation(ctx, name) : ""}${kvsTf}${liveTf}
output "cloudfront_certificate_names" {
  description = "The names of each CloudFront certificate: provision moves the distribution to them once their validation records resolve."
  value       = [${certificates.map(({ names }) => `"${hclString(names.join(" "))}"`).join(", ")}]
}
`;
}

/** A Route 53 alias record of `type` to the distribution for each name it serves. */
function routeAlias(type: "A" | "AAAA", names: string): string {
  return `
resource "aws_route53_record" "app_${type.toLowerCase()}" {
  for_each = toset([${names}])

  zone_id         = data.aws_route53_zone.app.zone_id
  name            = each.value
  type            = "${type}"
  allow_overwrite = true

  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = aws_cloudfront_distribution.app.hosted_zone_id
    evaluate_target_health = false
  }
}
`;
}
