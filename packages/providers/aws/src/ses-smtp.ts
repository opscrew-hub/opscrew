/**
 * Wave 2 Amazon SES transactional email helpers, 2026 Essentials pricing, and SigV4 SMTP
 * credential derivation (Feature 114, D2).
 *
 * Single source of truth for `ses-smtp` and `ses-api`:
 * - Dated 2026 pricing (`us-east-1`, verified `2026-12-27`, `specs/114-aws-services/research.md` R3.6):
 *   Essentials default (`$0.16 / 1,000` emails, `$0/mo` base, VDM included) vs à-la-carte
 *   (`$0.10 / 1,000`, switchable immediately), `$0.12/GB` attachments, `$0` assumed EC2 free tier,
 *   no dedicated IP (`$24.95/IP/mo`) or Pro (`$105/mo`) by default.
 * - Region-specific SigV4 HMAC-SHA256 SMTP password derivation per AWS docs
 *   (`DATE="11111111"`, `SERVICE="ses"`, `TERMINAL="aws4_request"`, `MESSAGE="SendRawEmail"`,
 *   `VERSION=0x04`) using Node built-in `node:crypto` (zero new dependencies).
 * - Shared-domain isolation: non-production environments default their SES domain identity to
 *   `<env>.<domain>` so destroying staging never touches production's root domain identity.
 */
import { createHmac } from "node:crypto";
import {
  AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN,
  type AwsComponentAlternative,
  type AwsComponentDecision,
  type AwsComputeKind,
  type AwsSesEmailService,
  type AwsTarget,
  isAwsSesEmailService,
  type UserScale,
} from "@opscrew/plan-schema";
import { roundUsd } from "./pricing";

/** Date Amazon SES 2026 pricing was verified against official AWS SES pricing pages & JSON. */
export const SES_PRICES_AS_OF = "2026-12-27" as const;

/** AWS SES 2026 Essentials plan rate ($0.16 / 1,000 emails, 0–10M/mo, $0/mo base, VDM included). */
export const SES_ESSENTIALS_PER_1000_USD = 0.16 as const;

/** AWS SES à-la-carte outbound rate ($0.10 / 1,000 emails, $0/mo base, switchable immediately). */
export const SES_A_LA_CARTE_PER_1000_USD = 0.1 as const;

/** AWS SES outbound attachment rate ($0.12 / GB). */
export const SES_ATTACHMENTS_PER_GB_USD = 0.12 as const;

/** Standard Amazon SES SMTP STARTTLS port (mandatory TLS; EC2 throttles port 25). */
export const SES_SMTP_PORT = 587 as const;

/**
 * Dedicated third-party email SDK env vars whose presence in app code indicates the app already
 * integrates a specific external email service. Generic `SMTP_HOST` is intentionally excluded here
 * because Nodemailer/Django/Laravel/Rails apps read `SMTP_HOST` to connect to Amazon SES itself;
 * an already-configured external `SMTP_HOST` value is checked separately via `externalEmailConfigured`.
 */
export const EXTERNAL_EMAIL_ENV_VARS: readonly string[] = [
  "RESEND_API_KEY",
  "POSTMARK_API_TOKEN",
  "SENDGRID_API_KEY",
  "MAILGUN_API_KEY",
];

/** Plain-English SES Sandbox warning displayed at design, provision, status, and verify. */
export const SES_SANDBOX_WARNING =
  "Amazon SES starts every new AWS account and region in the SES Sandbox (verified recipients only, 200 messages/24 h, 1 message/sec). Request production access in the AWS SES console (Account dashboard -> Request production access) for this region before launching to real users.";

/** Monthly transactional email volume estimates scaled by `expectedMonthlyUsers`. */
export const SES_TRAFFIC_MONTHLY_EMAILS: Readonly<Record<UserScale, number>> = {
  "<1k": 1_000,
  "1k-10k": 10_000,
  "10k-100k": 100_000,
  ">100k": 500_000,
};

/** SigV4 SMTP password derivation constants from AWS SES documentation (`smtp-credentials.html`). */
const SES_SIGV4_DATE = "11111111";
const SES_SIGV4_SERVICE = "ses";
const SES_SIGV4_TERMINAL = "aws4_request";
const SES_SIGV4_MESSAGE = "SendRawEmail";
const SES_SIGV4_VERSION = 0x04;

function hmacSha256(key: Buffer | string, message: string): Buffer {
  return createHmac("sha256", key).update(message, "utf8").digest();
}

/**
 * Derives a region-specific Amazon SES SMTP password from an IAM Secret Access Key using AWS's
 * documented Signature Version 4 HMAC-SHA256 algorithm (`VERSION = 0x04`).
 *
 * Source: https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html
 */
export function deriveSesSmtpPassword(secretAccessKey: string, region: string): string {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, SES_SIGV4_DATE);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, SES_SIGV4_SERVICE);
  const kTerminal = hmacSha256(kService, SES_SIGV4_TERMINAL);
  const kMessage = hmacSha256(kTerminal, SES_SIGV4_MESSAGE);
  return Buffer.concat([Buffer.from([SES_SIGV4_VERSION]), kMessage]).toString("base64");
}

/** Returns the Amazon SES SMTP endpoint hostname for `region`. */
export function sesSmtpHost(region: string): string {
  return `email-smtp.${region}.amazonaws.com`;
}

/** Returns the IAM user name created for `ses-smtp` (without any Terraform-managed access keys). */
export function sesSmtpUserName(appName: string, environment: string): string {
  return `opscrew-${appName}-${environment}-ses-smtp`;
}

/**
 * Resolves the SES domain identity for `domain` and `environment` (Feature 114, D2.7):
 * - Production (`prod` / `production`) uses `domain` directly (e.g. `example.com`).
 * - Non-production environments default to `<env>.<domain>` (e.g. `staging.example.com`) unless
 *   `domain` already starts with `<env>.`, isolating staging destroys from production's identity.
 */
export function sesIdentityDomain(domain: string, environment: string): string {
  const clean = domain.trim().toLowerCase().replace(/\.$/, "");
  const env = environment.trim().toLowerCase();
  if (env === "" || env === "prod" || env === "production") return clean;
  if (clean.startsWith(`${env}.`)) return clean;
  return `${env}.${clean}`;
}

/** Returns the custom MAIL FROM domain (`<subdomain>.<identityDomain>`). */
export function sesMailFromDomain(
  identityDomain: string,
  subdomain: string = AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN,
): string {
  return `${subdomain.trim().toLowerCase()}.${identityDomain.trim().toLowerCase().replace(/\.$/, "")}`;
}

/** Returns true when detected env vars indicate an external email provider is already configured. */
export function hasExternalEmailProvider(envVarNames: readonly string[]): boolean {
  const set = new Set(envVarNames.map((n) => n.trim().toUpperCase()));
  return EXTERNAL_EMAIL_ENV_VARS.some((name) => set.has(name));
}

/** Estimates monthly Amazon SES spend in USD (2026 Essentials default vs à-la-carte; $0 base). */
export function sesMonthlyUsd(input: {
  readonly monthlyEmails: number;
  readonly pricingPlan?: "essentials" | "a-la-carte";
}): number {
  const rate =
    input.pricingPlan === "a-la-carte" ? SES_A_LA_CARTE_PER_1000_USD : SES_ESSENTIALS_PER_1000_USD;
  return roundUsd((Math.max(0, input.monthlyEmails) / 1000) * rate);
}

/** Parsed SES configuration extracted from `target.components.email`. */
export interface AwsSesConfig {
  readonly service: AwsSesEmailService;
  readonly mode: "smtp" | "api";
  readonly mailFromSubdomain: string;
  readonly behaviorOnMxFailure: "USE_DEFAULT_VALUE" | "REJECT_MESSAGE";
  readonly dmarcPolicy: "none" | "quarantine" | "reject" | "off";
  readonly pricingPlan: "essentials" | "a-la-carte";
  readonly monthlyEmails: number;
}

/** Extracts normalized SES configuration from `target.components.email`, or `undefined` if absent. */
export function awsSesConfig(target: Pick<AwsTarget, "components">): AwsSesConfig | undefined {
  const email = target.components.email;
  if (email === undefined || !isAwsSesEmailService(email.service)) return undefined;
  const cfg = email.config;
  const mailFromSubdomain =
    typeof cfg.mailFromSubdomain === "string" && cfg.mailFromSubdomain.trim() !== ""
      ? cfg.mailFromSubdomain.trim().toLowerCase()
      : AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN;
  const behaviorOnMxFailure =
    cfg.behaviorOnMxFailure === "REJECT_MESSAGE" ? "REJECT_MESSAGE" : "USE_DEFAULT_VALUE";
  const dmarcPolicy =
    cfg.dmarcPolicy === "quarantine" || cfg.dmarcPolicy === "reject" || cfg.dmarcPolicy === "off"
      ? cfg.dmarcPolicy
      : "none";
  const pricingPlan = cfg.pricingPlan === "a-la-carte" ? "a-la-carte" : "essentials";
  const monthlyEmails =
    typeof cfg.monthlyEmails === "number" &&
    Number.isInteger(cfg.monthlyEmails) &&
    cfg.monthlyEmails >= 0
      ? cfg.monthlyEmails
      : SES_TRAFFIC_MONTHLY_EMAILS["1k-10k"];
  return {
    service: email.service,
    mode: email.service === "ses-api" ? "api" : "smtp",
    mailFromSubdomain,
    behaviorOnMxFailure,
    dmarcPolicy,
    pricingPlan,
    monthlyEmails,
  };
}

/** Builds a validated `AwsComponentDecision` for Amazon SES (`ses-smtp` or `ses-api`). */
export function buildSesDecision(input: {
  readonly service: AwsSesEmailService;
  readonly compute: AwsComputeKind;
  readonly expectedMonthlyUsers?: UserScale;
  readonly monthlyEmails?: number;
  readonly pricingPlan?: "essentials" | "a-la-carte";
  readonly mailFromSubdomain?: string;
  readonly behaviorOnMxFailure?: "USE_DEFAULT_VALUE" | "REJECT_MESSAGE";
  readonly dmarcPolicy?: "none" | "quarantine" | "reject" | "off";
}): AwsComponentDecision {
  const monthlyEmails =
    input.monthlyEmails ?? SES_TRAFFIC_MONTHLY_EMAILS[input.expectedMonthlyUsers ?? "1k-10k"];
  const pricingPlan = input.pricingPlan ?? "essentials";
  const mailFromSubdomain = input.mailFromSubdomain ?? AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN;
  const behaviorOnMxFailure = input.behaviorOnMxFailure ?? "USE_DEFAULT_VALUE";
  const dmarcPolicy = input.dmarcPolicy ?? "none";
  const essentialsUsd = sesMonthlyUsd({ monthlyEmails, pricingPlan: "essentials" });
  const aLaCarteUsd = sesMonthlyUsd({ monthlyEmails, pricingPlan: "a-la-carte" });
  const monthlyCostUsd = pricingPlan === "a-la-carte" ? aLaCarteUsd : essentialsUsd;
  const rateNote =
    pricingPlan === "a-la-carte"
      ? `priced at $${SES_A_LA_CARTE_PER_1000_USD.toFixed(2)}/1,000 à-la-carte ($0/mo base; 2026 Essentials default is $${SES_ESSENTIALS_PER_1000_USD.toFixed(2)}/1,000 with VDM)`
      : `priced at AWS's 2026 Essentials default ($${SES_ESSENTIALS_PER_1000_USD.toFixed(2)}/1,000 with VDM, $0/mo base; accounts may switch to à-la-carte at $${SES_A_LA_CARTE_PER_1000_USD.toFixed(2)}/1,000 immediately)`;
  const pricingDetails = `${monthlyEmails.toLocaleString("en-US")} emails/mo ${rateNote}, $${SES_ATTACHMENTS_PER_GB_USD.toFixed(2)}/GB attachments, $0 assumed EC2 free tier, shared IP pool (no dedicated IP); prices as of ${SES_PRICES_AS_OF}`;

  const why =
    input.service === "ses-api"
      ? `Amazon SES via SESv2 HTTPS API with runtime IAM role permissions (zero static keys, Easy DKIM 2048-bit, custom MAIL FROM ${mailFromSubdomain}.<domain>); ${pricingDetails}.`
      : `Amazon SES via SMTP STARTTLS on port ${SES_SMTP_PORT} (zero code rewrite, out-of-band SigV4 credentials never in Terraform state, Easy DKIM 2048-bit, custom MAIL FROM ${mailFromSubdomain}.<domain>); ${pricingDetails}.`;

  const alternatives: AwsComponentAlternative[] = [];
  if (input.service === "ses-smtp" && input.compute !== "lightsail-containers") {
    alternatives.push({
      service: "ses-api",
      monthlyCostUsd,
      whyNot:
        "Opt-in via `--set email.service=ses-api` for apps using the AWS SESv2 SDK directly: grants IAM role permissions with zero static SMTP keys.",
    });
  } else if (input.service === "ses-api") {
    alternatives.push({
      service: "ses-smtp",
      monthlyCostUsd,
      whyNot:
        "Standard SMTP interface (port 587 STARTTLS) for apps using nodemailer, Django, Laravel, or Rails without AWS SDK changes.",
    });
  }
  if (pricingPlan === "essentials") {
    alternatives.push({
      service: `${input.service}-a-la-carte`,
      monthlyCostUsd: aLaCarteUsd,
      whyNot: `Accounts can switch from Essentials ($${SES_ESSENTIALS_PER_1000_USD.toFixed(2)}/1,000 with VDM) to à-la-carte ($${SES_A_LA_CARTE_PER_1000_USD.toFixed(2)}/1,000) immediately in the SES console.`,
    });
  }

  return {
    service: input.service,
    why,
    alternatives,
    monthlyCostUsd,
    config: {
      mailFromSubdomain,
      behaviorOnMxFailure,
      dmarcPolicy,
      pricingPlan,
      monthlyEmails,
    },
  };
}
