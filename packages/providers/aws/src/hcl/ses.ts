// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL's syntax, not JavaScript templates.
/**
 * Wave 2 Amazon SES vendored OpenTofu/Terraform HCL renderer (Feature 114, D2).
 *
 * Renders `ses.tf` for `ses-smtp` and `ses-api`:
 * - `aws_sesv2_email_identity` (Easy DKIM 2048-bit, tagged `OpsCrewApp`/`OpsCrewEnv`) when
 *   creating a new identity, or `data "aws_sesv2_email_identity"` (read-only) when the domain
 *   identity already exists in the account and region (shared-domain destroy protection, D2.7).
 * - `aws_sesv2_email_identity_mail_from_attributes` (default `ses-bounce.<domain>`,
 *   `behavior_on_mx_failure = "USE_DEFAULT_VALUE"`).
 * - `aws_sesv2_configuration_set` per app/environment.
 * - `ses-smtp`: `aws_iam_user.ses_smtp` (`force_destroy = true`) + least-privilege inline
 *   `aws_iam_user_policy.ses_smtp` (`ses:SendRawEmail` strictly scoped to `local.ses_identity_arn`).
 *   NEVER renders `aws_iam_access_key` (Constitution IV).
 * - `ses-api`: least-privilege `aws_iam_role_policy.app_ses` (`ses:SendEmail`, `ses:SendRawEmail`
 *   strictly scoped to `local.ses_identity_arn`) attached to the compute's app IAM role.
 * - Route 53 DNS records (`aws_route53_record`) when `keepCloudflareDns === false` and OpsCrew
 *   manages the identity; otherwise exports structured DNS outputs for Cloudflare (`proxied = false`)
 *   or manual DNS setup.
 */
import type { AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "../connector";
import {
  awsSesConfig,
  SES_SMTP_PORT,
  sesIdentityDomain,
  sesMailFromDomain,
  sesSmtpUserName,
} from "../ses-smtp";
import { appRole } from "./files";
import { hclString, type RenderAwsHclContext } from "./index";

/** True when `target` uses Amazon SES via IAM role (`ses-api`), which needs the compute's app role. */
export function isSesApi(target: Pick<AwsTarget, "components">): boolean {
  return target.components.email?.service === "ses-api";
}

/** Renders `ses.tf`, or `undefined` when `target.components.email` is not an Amazon SES service. */
export function renderSesTf(ctx: RenderAwsHclContext): string | undefined {
  const ses = awsSesConfig(ctx.target);
  if (ses === undefined) return undefined;

  if (ses.mode === "api" && ctx.target.compute === "lightsail-containers") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      'Amazon SES "ses-api" is not supported on lightsail-containers because Lightsail container services have no app IAM role.',
      {
        hint: "Use `--set email.service=ses-smtp` or switch compute to ec2-compose, ecs-fargate, ecs-ec2, or lambda-web.",
      },
    );
  }

  const rawDomain = ctx.domain?.trim();
  if (rawDomain === undefined || rawDomain === "") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "Amazon SES requires a domain in `dns.domain` (opscrew/plan.yaml) to create a verified domain identity, DKIM CNAMEs, and custom MAIL FROM records.",
      {
        hint: "Set `dns.domain` (e.g. `opscrew dns --domain example.com`) or remove `components.email` from opscrew/plan.yaml.",
      },
    );
  }

  const identityDomain = sesIdentityDomain(rawDomain, ctx.environment);
  const mailFromDomain = sesMailFromDomain(identityDomain, ses.mailFromSubdomain);
  const existing = ctx.existingEmailIdentity === true;
  const route53 = ctx.target.components.edge?.config.keepCloudflareDns === false;
  const route53Zone =
    typeof ctx.target.components.edge?.config.route53Zone === "string"
      ? ctx.target.components.edge.config.route53Zone
      : rawDomain;

  const identityRef = existing
    ? "data.aws_sesv2_email_identity.app"
    : "aws_sesv2_email_identity.app";

  const identityBlock = existing
    ? `# Shared/existing SES domain identity in this account and region — read only, never modified or destroyed by this environment.
data "aws_sesv2_email_identity" "app" {
  email_identity = local.ses_domain
}
`
    : `# Amazon SESv2 domain identity with Easy DKIM (2048-bit RSA keys) attached to the app's configuration set.
resource "aws_sesv2_email_identity" "app" {
  email_identity         = local.ses_domain
  configuration_set_name = aws_sesv2_configuration_set.app.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }

  tags = {
    OpsCrewManaged = "true"
    OpsCrewApp     = var.app_name
    OpsCrewEnv     = var.environment
  }
}

# Custom MAIL FROM subdomain aligns Return-Path with the app's domain for SPF and DMARC.
resource "aws_sesv2_email_identity_mail_from_attributes" "app" {
  email_identity         = aws_sesv2_email_identity.app.email_identity
  mail_from_domain       = local.ses_mail_from_domain
  behavior_on_mx_failure = "${hclString(ses.behaviorOnMxFailure)}"
}
`;

  const iamDepends = existing
    ? "\n\n  depends_on = [aws_sesv2_configuration_set.app]"
    : "\n\n  depends_on = [aws_sesv2_email_identity.app, aws_sesv2_configuration_set.app]";

  const iamBlock =
    ses.mode === "smtp"
      ? `# IAM user shell ONLY — OpsCrew never creates IAM access keys in HCL because Terraform stores
# secret keys and SMTP passwords in plaintext in .tfstate (Constitution IV).
# OpsCrew creates and rotates access keys out-of-band via IAM CreateAccessKey + SigV4 derivation.
resource "aws_iam_user" "ses_smtp" {
  name          = "${hclString(sesSmtpUserName(ctx.appName, ctx.environment))}"
  force_destroy = true
}

resource "aws_iam_user_policy" "ses_smtp" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ses-smtp"
  user = aws_iam_user.ses_smtp.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SesSendRawEmail"
        Effect   = "Allow"
        Action   = ["ses:SendRawEmail"]
        Resource = [local.ses_identity_arn, local.ses_configuration_set_arn]
      }
    ]
  })${iamDepends}
}
`
      : `# Zero-secret IAM role policy for SESv2 HTTPS API sending, scoped strictly to this domain identity and configuration set.
resource "aws_iam_role_policy" "app_ses" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ses-api"
  role = aws_iam_role.${appRole(ctx.target)}.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SesApiSend"
        Effect   = "Allow"
        Action   = ["ses:SendEmail", "ses:SendRawEmail"]
        Resource = [local.ses_identity_arn, local.ses_configuration_set_arn]
      }
    ]
  })${iamDepends}
}
`;

  const dmarcRecord =
    ses.dmarcPolicy === "off" || ctx.skipDmarcRecord === true
      ? ""
      : `
# Non-destructive DMARC policy (omitted automatically when _dmarc already exists in Route 53).
resource "aws_route53_record" "ses_dmarc" {
  zone_id         = data.aws_route53_zone.ses.zone_id
  name            = "_dmarc.\${local.ses_domain}"
  type            = "TXT"
  ttl             = 300
  records         = ["v=DMARC1; p=${hclString(ses.dmarcPolicy)};"]
  allow_overwrite = false
}
`;

  const route53Block =
    route53 && !existing
      ? `
# Route 53 hosted zone for Amazon SES DKIM and custom MAIL FROM records (${hclString(route53Zone)}).
data "aws_route53_zone" "ses" {
  name = "${hclString(route53Zone)}"
}

# 3 Easy DKIM 2048-bit CNAME records for domain verification and DKIM signing.
resource "aws_route53_record" "ses_dkim" {
  count = 3

  zone_id         = data.aws_route53_zone.ses.zone_id
  name            = "\${aws_sesv2_email_identity.app.dkim_signing_attributes[0].tokens[count.index]}._domainkey.\${local.ses_domain}"
  type            = "CNAME"
  ttl             = 300
  records         = ["\${aws_sesv2_email_identity.app.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
  allow_overwrite = true
}

# Exactly one MX record on the custom MAIL FROM subdomain (multiple MX records fail SES verification).
resource "aws_route53_record" "ses_mail_from_mx" {
  zone_id         = data.aws_route53_zone.ses.zone_id
  name            = local.ses_mail_from_domain
  type            = "MX"
  ttl             = 300
  records         = ["10 feedback-smtp.\${var.aws_region}.amazonses.com"]
  allow_overwrite = false
}

# SPF TXT record authorizing Amazon SES on the custom MAIL FROM subdomain (allow_overwrite = false protects existing TXT records).
resource "aws_route53_record" "ses_mail_from_spf" {
  zone_id         = data.aws_route53_zone.ses.zone_id
  name            = local.ses_mail_from_domain
  type            = "TXT"
  ttl             = 300
  records         = ["v=spf1 include:amazonses.com ~all"]
  allow_overwrite = false
}
${dmarcRecord}`
      : "";

  const modeOutputs =
    ses.mode === "smtp"
      ? `
output "ses_smtp_host" {
  description = "Amazon SES SMTP STARTTLS endpoint (mandatory TLS on port ${SES_SMTP_PORT})."
  value       = "email-smtp.\${var.aws_region}.amazonaws.com"
}

output "ses_smtp_port" {
  description = "Amazon SES SMTP STARTTLS port."
  value       = ${SES_SMTP_PORT}
}

output "ses_smtp_user_name" {
  description = "IAM user name whose out-of-band access keys derive SMTP_USER and SMTP_PASS (never in state)."
  value       = aws_iam_user.ses_smtp.name
}
`
      : `
output "ses_region" {
  description = "AWS region for the SESv2 HTTPS API client (zero static keys; uses runtime IAM role)."
  value       = var.aws_region
}
`;

  return `# Amazon SES outbound transactional email (${ses.service}, Feature 114 Wave 2).
locals {
  ses_domain                = "${hclString(identityDomain)}"
  ses_mail_from_domain      = "${hclString(mailFromDomain)}"
  ses_identity_arn          = "arn:\${local.partition}:ses:\${var.aws_region}:\${local.account_id}:identity/\${local.ses_domain}"
  ses_configuration_set_arn = "arn:\${local.partition}:ses:\${var.aws_region}:\${local.account_id}:configuration-set/opscrew-\${var.app_name}-\${var.environment}"
}

${identityBlock}
resource "aws_sesv2_configuration_set" "app" {
  configuration_set_name = "opscrew-\${var.app_name}-\${var.environment}"

  sending_options {
    sending_enabled = true
  }
}

${iamBlock}${route53Block}
output "ses_mode" {
  description = "Amazon SES connection mode (smtp or api)."
  value       = "${ses.mode}"
}

output "ses_domain" {
  description = "Amazon SES sending domain identity."
  value       = local.ses_domain
}

output "ses_identity_arn" {
  description = "Amazon SES domain identity ARN."
  value       = local.ses_identity_arn
}

output "ses_identity_managed" {
  description = "True when this environment owns and manages the SES domain identity; false when reading an existing/shared identity."
  value       = ${existing ? "false" : "true"}
}

output "ses_mail_from_domain" {
  description = "Custom MAIL FROM subdomain configured on the SES identity."
  value       = local.ses_mail_from_domain
}

output "ses_dkim_records" {
  description = "Easy DKIM 2048-bit CNAME records (must be proxied = false on Cloudflare)."
  value = [
    for token in ${identityRef}.dkim_signing_attributes[0].tokens : {
      name  = "\${token}._domainkey.\${local.ses_domain}"
      type  = "CNAME"
      value = "\${token}.dkim.amazonses.com"
    }
  ]
}

output "ses_mail_from_mx" {
  description = "Custom MAIL FROM MX record (priority 10, DNS only)."
  value = {
    name     = local.ses_mail_from_domain
    type     = "MX"
    priority = 10
    value    = "feedback-smtp.\${var.aws_region}.amazonses.com"
  }
}

output "ses_mail_from_spf" {
  description = "Custom MAIL FROM SPF TXT record."
  value = {
    name  = local.ses_mail_from_domain
    type  = "TXT"
    value = "v=spf1 include:amazonses.com ~all"
  }
}
${modeOutputs}`;
}
