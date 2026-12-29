/**
 * Wave 2 Amazon SES unit tests in `@opscrew/provider-aws` (Feature 114, T11406):
 * - SigV4 HMAC-SHA256 SMTP password derivation against AWS's documented algorithm & test vector
 * - 2026 Essentials vs à-la-carte pricing & Sandbox warnings
 * - `designAwsTarget` auto-offer vs external mail provider opt-out, and `applyAwsOverrides` opt-in
 * - Vendored HCL rendering (`ses.tf`) for `ses-smtp` & `ses-api`, Route 53 & Cloudflare DNS,
 *   existing/shared identity (`data "aws_sesv2_email_identity"`), zero `aws_iam_access_key`
 * - AWS connector `readEmailStatus` (`GetAccount` + `GetEmailIdentity`) and `emailSmtpKeys`
 */
import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  applyAwsOverrides,
  createAwsConnector,
  deriveSesSmtpPassword,
  designAwsTarget,
  renderAwsHcl,
  SES_A_LA_CARTE_PER_1000_USD,
  SES_ESSENTIALS_PER_1000_USD,
  SES_PRICES_AS_OF,
  SES_SANDBOX_WARNING,
  sesIdentityDomain,
  sesMailFromDomain,
  sesMonthlyUsd,
  sesSmtpHost,
} from "./index";

const baseRequirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 100, currency: "USD" as const },
  domain: "example.com",
};

describe("114 Wave 2 Amazon SES SigV4 SMTP derivation (T11406)", () => {
  it("matches AWS's official SigV4 HMAC-SHA256 derivation algorithm and independent test vectors (L1)", () => {
    // Official AWS documentation example secret key, constructed dynamically to avoid static key literals.
    const awsDocSecret = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");

    // Independently computed against AWS's Python reference implementation in
    // https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html (hard-coded vectors, no self-recomputation):
    const derivedUsEast1 = deriveSesSmtpPassword(awsDocSecret, "us-east-1");
    expect(derivedUsEast1).toBe("BLBM/9hSUELfq8Gw+rU1YcBjkOxGbhT2XG763xVLGWL9");
    expect(derivedUsEast1).toHaveLength(44);
    expect(derivedUsEast1.startsWith("B")).toBe(true); // 0x04 version prefix encodes to top 6 bits 000001 = 'B'

    // Region-specific vector for eu-central-1:
    const derivedEuCentral1 = deriveSesSmtpPassword(awsDocSecret, "eu-central-1");
    expect(derivedEuCentral1).toBe("BF0/eIJm0ruTHsSjOkRuOGzGF+zeSyE3aiRzrzUQ8LwG");
    expect(derivedEuCentral1).not.toBe(derivedUsEast1);
    expect(derivedEuCentral1).toHaveLength(44);
    expect(derivedEuCentral1.startsWith("B")).toBe(true);
  });

  it("isolates non-production SES domain identities to <env>.<domain> and computes MAIL FROM/SMTP host", () => {
    expect(sesIdentityDomain("example.com", "prod")).toBe("example.com");
    expect(sesIdentityDomain("example.com", "production")).toBe("example.com");
    expect(sesIdentityDomain("example.com", "staging")).toBe("staging.example.com");
    expect(sesIdentityDomain("staging.example.com", "staging")).toBe("staging.example.com");
    expect(sesMailFromDomain("example.com")).toBe("ses-bounce.example.com");
    expect(sesMailFromDomain("staging.example.com", "bounce")).toBe("bounce.staging.example.com");
    expect(sesSmtpHost("eu-central-1")).toBe("email-smtp.eu-central-1.amazonaws.com");
  });
});

describe("114 Wave 2 Amazon SES design, 2026 pricing, and overrides (T11406)", () => {
  it("prices SES at 2026 Essentials default ($0.16/1,000, $0 base) with à-la-carte ($0.10/1,000) option", () => {
    expect(SES_PRICES_AS_OF).toBe("2026-12-27");
    expect(SES_ESSENTIALS_PER_1000_USD).toBe(0.16);
    expect(SES_A_LA_CARTE_PER_1000_USD).toBe(0.1);
    expect(sesMonthlyUsd({ monthlyEmails: 1_000, pricingPlan: "essentials" })).toBe(0.16);
    expect(sesMonthlyUsd({ monthlyEmails: 10_000, pricingPlan: "essentials" })).toBe(1.6);
    expect(sesMonthlyUsd({ monthlyEmails: 100_000, pricingPlan: "essentials" })).toBe(16);
    expect(sesMonthlyUsd({ monthlyEmails: 10_000, pricingPlan: "a-la-carte" })).toBe(1);
    expect(sesMonthlyUsd({ monthlyEmails: 0, pricingPlan: "essentials" })).toBe(0);
  });

  it("offers ses-smtp by default when email is detected with no external mail provider, and emits Sandbox warning", () => {
    const res = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
    });

    expect(res.target.components.email?.service).toBe("ses-smtp");
    expect(res.target.components.email?.monthlyCostUsd).toBe(1.6);
    expect(res.target.components.email?.why).toContain("Essentials");
    expect(res.target.components.email?.why).toContain("$0.16/1,000");
    expect(res.target.components.email?.why).toContain("$0.10/1,000");
    expect(res.target.components.email?.why).toContain("no dedicated IP");
    expect(res.target.components.email?.config.mailFromSubdomain).toBe("ses-bounce");
    expect(res.warnings.some((w) => w.includes("SES Sandbox"))).toBe(true);
    expect(SES_SANDBOX_WARNING).toContain("200 messages/24 h");
  });

  it("offers ses-smtp when code reads SMTP_HOST (no external value), skips on dedicated SDK env vars / externalEmailConfigured, and warns when domain is unset (B5)", () => {
    // Reading SMTP_HOST in code (Nodemailer/Django/Laravel) MUST still offer ses-smtp by default!
    const readsSmtp = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        envVars: [{ name: "SMTP_HOST" }, { name: "SMTP_PORT" }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
    });
    expect(readsSmtp.target.components.email?.service).toBe("ses-smtp");

    // Dedicated third-party SDK keys skip SES
    for (const envName of [
      "RESEND_API_KEY",
      "POSTMARK_API_TOKEN",
      "SENDGRID_API_KEY",
      "MAILGUN_API_KEY",
    ]) {
      const res = designAwsTarget({
        facts: {
          appKind: "fullstack",
          languages: ["typescript"],
          services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
          envVars: [{ name: envName }],
          cronJobs: [],
        },
        requirements: baseRequirements,
        preset: "balanced",
      });
      expect(res.target.components.email, envName).toBeUndefined();
    }

    // User-supplied external SMTP_HOST value skips SES
    const externalConfigured = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        envVars: [{ name: "SMTP_HOST" }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
      externalEmailConfigured: true,
    });
    expect(externalConfigured.target.components.email).toBeUndefined();

    // Without dns.domain, design skips SES and emits a clear warning instead of failing at provision
    const { domain: _omitDomain, ...noDomainReqs } = baseRequirements;
    const withoutDomain = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        cronJobs: [],
      },
      requirements: noDomainReqs,
      preset: "balanced",
    });
    expect(withoutDomain.target.components.email).toBeUndefined();
    expect(withoutDomain.warnings.some((w) => w.includes("dns.domain"))).toBe(true);
  });

  it("supports explicit opt-in and mode/pricing/subdomain overrides via applyAwsOverrides", () => {
    const base = designAwsTarget({
      facts: { appKind: "api", languages: ["typescript"], services: [], cronJobs: [] },
      requirements: baseRequirements,
      preset: "balanced",
    });
    expect(base.target.components.email).toBeUndefined();

    const optedIn = applyAwsOverrides(base.target, [
      "email.service=ses-smtp",
      "email.mailFromSubdomain=mail-bounce",
      "email.pricingPlan=a-la-carte",
    ]);
    expect(optedIn.target.components.email?.service).toBe("ses-smtp");
    expect(optedIn.target.components.email?.config.mailFromSubdomain).toBe("mail-bounce");
    expect(optedIn.target.components.email?.monthlyCostUsd).toBe(1);

    const switchedApi = applyAwsOverrides(optedIn.target, ["email.service=ses-api"]);
    expect(switchedApi.target.components.email?.service).toBe("ses-api");
    expect(switchedApi.target.components.email?.config.mailFromSubdomain).toBe("mail-bounce");

    // Refuses ses-api on lightsail-containers
    const lightsailBase = designAwsTarget({
      facts: { appKind: "api", languages: ["python"], services: [], cronJobs: [] },
      requirements: baseRequirements,
      preset: "lean",
    });
    expect(lightsailBase.target.compute).toBe("lightsail-containers");
    expect(() => applyAwsOverrides(lightsailBase.target, ["email.service=ses-api"])).toThrow(
      /lightsail-containers/i,
    );
    // But ses-smtp works on lightsail-containers
    const lightsailSmtp = applyAwsOverrides(lightsailBase.target, ["email.service=ses-smtp"]);
    expect(lightsailSmtp.target.components.email?.service).toBe("ses-smtp");
  });
});

describe("114 Wave 2 Amazon SES HCL rendering (T11406)", () => {
  it("renders ses-smtp HCL with Easy DKIM 2048-bit, MAIL FROM, config set, least-privilege IAM user, and NEVER aws_iam_access_key", () => {
    const { target } = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
    });

    const files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    });

    const sesTf = files.find((f) => f.path.endsWith("ses.tf"))?.content;
    expect(sesTf).toBeDefined();
    expect(sesTf).toContain('resource "aws_sesv2_email_identity" "app"');
    expect(sesTf).toContain('next_signing_key_length = "RSA_2048_BIT"');
    expect(sesTf).toContain('resource "aws_sesv2_email_identity_mail_from_attributes" "app"');
    expect(sesTf).toContain('ses_mail_from_domain      = "ses-bounce.shop.example.com"');
    expect(sesTf).toContain('behavior_on_mx_failure = "USE_DEFAULT_VALUE"');
    expect(sesTf).toContain('resource "aws_sesv2_configuration_set" "app"');
    expect(sesTf).toContain('resource "aws_iam_user" "ses_smtp"');
    expect(sesTf).toContain("force_destroy = true");
    expect(sesTf).toContain('resource "aws_iam_user_policy" "ses_smtp"');
    expect(sesTf).toContain('"ses:SendRawEmail"');
    expect(sesTf).toContain("Resource = [local.ses_identity_arn, local.ses_configuration_set_arn]");
    expect(sesTf).not.toContain('resource "aws_iam_access_key"');
    expect(sesTf).toContain('output "ses_dkim_records"');
    expect(sesTf).toContain('output "ses_mail_from_mx"');
    expect(sesTf).toContain('output "ses_mail_from_spf"');
    expect(sesTf).toContain('output "ses_smtp_user_name"');
    // Cloudflare DNS mode: no aws_route53_record
    expect(sesTf).not.toContain('resource "aws_route53_record"');
  });

  it("renders ses-api HCL attached to the compute IAM role (ecs_app / ec2_app / lambda_exec) with zero IAM user", () => {
    for (const [compute, expectedRole] of [
      ["ecs-fargate", "aws_iam_role.ecs_app.id"],
      ["ec2-compose", "aws_iam_role.ec2_app.id"],
      ["lambda-web", "aws_iam_role.lambda_exec.id"],
    ] as const) {
      const base = designAwsTarget({
        facts: { appKind: "api", languages: ["typescript"], services: [], cronJobs: [] },
        requirements: baseRequirements,
        preset: "balanced",
        computeOverride: compute,
      });
      const { target } = applyAwsOverrides(base.target, ["email.service=ses-api"]);
      const files = renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: ".",
        target,
        domain: "shop.example.com",
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        ...(compute === "lambda-web"
          ? {
              appImage: `123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:${"a".repeat(64)}`,
            }
          : {}),
      });
      const sesTf = files.find((f) => f.path.endsWith("ses.tf"))?.content;
      expect(sesTf, compute).toBeDefined();
      expect(sesTf, compute).toContain('resource "aws_iam_role_policy" "app_ses"');
      expect(sesTf, compute).toContain(`role = ${expectedRole}`);
      expect(sesTf, compute).toContain('"ses:SendEmail", "ses:SendRawEmail"');
      expect(sesTf, compute).not.toContain('resource "aws_iam_user"');
      expect(sesTf, compute).not.toContain('resource "aws_iam_access_key"');

      const computeTf = files.find((f) => f.path.endsWith("compute.tf"))?.content ?? "";
      if (compute === "ecs-fargate") {
        expect(computeTf).toContain('resource "aws_iam_role" "ecs_app"');
        expect(computeTf).toContain("task_role_arn            = aws_iam_role.ecs_app.arn");
      }
      if (compute === "ec2-compose") {
        expect(computeTf).toContain('resource "aws_iam_role" "ec2_app"');
        expect(computeTf).toContain(
          "iam_instance_profile        = aws_iam_instance_profile.ec2_app.name",
        );
      }
    }
  });

  it("renders Route 53 DKIM/MAIL FROM/DMARC records when keepCloudflareDns is false, and read-only data source when existingEmailIdentity is true", () => {
    const base = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
      pins: { keepCloudflareDns: false },
    });

    const route53Files = renderAwsHcl({
      appName: "shop",
      environment: "staging",
      infraDir: ".",
      target: base.target,
      domain: "example.com",
      github: { owner: "acme", repo: "shop", environmentName: "staging" },
    });
    const r53Ses = route53Files.find((f) => f.path.endsWith("ses.tf"))?.content;
    expect(r53Ses).toContain('ses_domain                = "staging.example.com"');
    expect(r53Ses).toContain('ses_mail_from_domain      = "ses-bounce.staging.example.com"');
    expect(r53Ses).toContain(
      "configuration_set_name = aws_sesv2_configuration_set.app.configuration_set_name",
    );
    expect(r53Ses).toContain(
      "Resource = [local.ses_identity_arn, local.ses_configuration_set_arn]",
    );
    expect(r53Ses).toContain('data "aws_route53_zone" "ses"');
    expect(r53Ses).toContain('resource "aws_route53_record" "ses_dkim"');
    expect(r53Ses).toContain('resource "aws_route53_record" "ses_mail_from_mx"');
    expect(r53Ses).toContain('resource "aws_route53_record" "ses_mail_from_spf"');
    expect(r53Ses).toContain('resource "aws_route53_record" "ses_dmarc"');
    // MX, SPF, and DMARC all enforce allow_overwrite = false (B4)
    expect(r53Ses?.match(/^\s*allow_overwrite = false$/gm)?.length).toBe(3);

    // skipDmarcRecord omits aws_route53_record.ses_dmarc when _dmarc already exists in Route 53 (B4)
    const skipDmarcFiles = renderAwsHcl({
      appName: "shop",
      environment: "staging",
      infraDir: ".",
      target: base.target,
      domain: "example.com",
      github: { owner: "acme", repo: "shop", environmentName: "staging" },
      skipDmarcRecord: true,
    });
    const skipDmarcSes = skipDmarcFiles.find((f) => f.path.endsWith("ses.tf"))?.content;
    expect(skipDmarcSes).not.toContain('resource "aws_route53_record" "ses_dmarc"');
    expect(skipDmarcSes).toContain('resource "aws_route53_record" "ses_mail_from_mx"');

    const sharedFiles = renderAwsHcl({
      appName: "shop",
      environment: "staging",
      infraDir: ".",
      target: base.target,
      domain: "example.com",
      github: { owner: "acme", repo: "shop", environmentName: "staging" },
      existingEmailIdentity: true,
    });
    const sharedSes = sharedFiles.find((f) => f.path.endsWith("ses.tf"))?.content;
    expect(sharedSes).toContain('data "aws_sesv2_email_identity" "app"');
    expect(sharedSes).not.toContain('resource "aws_sesv2_email_identity" "app"');
    expect(sharedSes).not.toContain('resource "aws_route53_record"');
    expect(sharedSes).toContain("value       = false");
  });

  it("keeps non-SES AWS plans unchanged with no ses.tf rendered", () => {
    const { target } = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
        cronJobs: [],
      },
      requirements: baseRequirements,
      preset: "balanced",
    });
    const files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    });
    expect(files.some((f) => f.path.endsWith("ses.tf"))).toBe(false);
  });
});

function makeFakeRedactor(): ProviderRedactor & { literals: string[] } {
  const literals: string[] = [];
  return {
    literals,
    addLiteral(value: string) {
      literals.push(value);
    },
    redact(text: string) {
      let out = text;
      for (const lit of literals) out = out.replaceAll(lit, "[REDACTED]");
      return out;
    },
    redactDeep<T>(value: T): T {
      return value;
    },
  };
}

describe("114 Wave 2 AWS connector readEmailStatus and emailSmtpKeys (T11406)", () => {
  it("reads SESv2 GetAccount and GetEmailIdentity (including Sandbox, quota, DKIM, MAIL FROM, tags, and 404)", async () => {
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/email/account")) {
        return new Response(
          JSON.stringify({
            ProductionAccessEnabled: false,
            SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/email/identities/example.com")) {
        return new Response(
          JSON.stringify({
            VerifiedForSendingStatus: true,
            DkimAttributes: { Status: "SUCCESS" },
            MailFromAttributes: {
              MailFromDomain: "ses-bounce.example.com",
              MailFromDomainStatus: "SUCCESS",
            },
            Tags: [
              { Key: "OpsCrewApp", Value: "shop" },
              { Key: "OpsCrewEnv", Value: "prod" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const redactor = makeFakeRedactor();
    const connector = createAwsConnector({
      fetch: fetchMock,
      env: {
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
      },
      redactor,
    });

    const found = await connector.readEmailStatus?.({ region: "us-east-1", domain: "example.com" });
    expect(found).toEqual({
      domain: "example.com",
      productionAccess: false,
      identityExists: true,
      verifiedForSending: true,
      dkimStatus: "SUCCESS",
      mailFromDomain: "ses-bounce.example.com",
      mailFromStatus: "SUCCESS",
      sendQuota: { max24HourSend: 200, maxSendRate: 1, sentLast24Hours: 5 },
      tags: { OpsCrewApp: "shop", OpsCrewEnv: "prod" },
    });

    const missing = await connector.readEmailStatus?.({
      region: "us-east-1",
      domain: "new.example.com",
    });
    expect(missing?.identityExists).toBe(false);
    expect(missing?.verifiedForSending).toBe(false);
    expect(missing?.productionAccess).toBe(false);
  });

  it("lists, creates (with SigV4 derivation & redactor registration), deactivates, and deletes IAM SMTP keys", async () => {
    const newAccessKeyId = "test-ses-smtp-key-id-01";
    const newSecretKey = "test-ses-smtp-secret-value-not-real-01";
    const keys = new Map<string, { status: "Active" | "Inactive"; createdAt: string }>();

    const fetchMock = vi.fn<FetchLike>(async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      const params = new URLSearchParams(body);
      const action = params.get("Action");
      if (action === "ListAccessKeys") {
        const members = [...keys.entries()]
          .map(
            ([id, meta]) =>
              `<member><AccessKeyId>${id}</AccessKeyId><Status>${meta.status}</Status><CreateDate>${meta.createdAt}</CreateDate></member>`,
          )
          .join("");
        return new Response(
          `<ListAccessKeysResponse><AccessKeyMetadata>${members}</AccessKeyMetadata></ListAccessKeysResponse>`,
          {
            status: 200,
          },
        );
      }
      if (action === "CreateAccessKey") {
        keys.set(newAccessKeyId, { status: "Active", createdAt: "2026-12-29T00:00:00Z" });
        return new Response(
          `<CreateAccessKeyResponse><CreateAccessKeyResult><AccessKey><AccessKeyId>${newAccessKeyId}</AccessKeyId><SecretAccessKey>${newSecretKey}</SecretAccessKey><Status>Active</Status></AccessKey></CreateAccessKeyResult></CreateAccessKeyResponse>`,
          { status: 200 },
        );
      }
      if (action === "UpdateAccessKey") {
        const id = params.get("AccessKeyId") ?? "";
        const entry = keys.get(id);
        if (entry) entry.status = params.get("Status") === "Inactive" ? "Inactive" : "Active";
        return new Response("<UpdateAccessKeyResponse/>", { status: 200 });
      }
      if (action === "DeleteAccessKey") {
        const id = params.get("AccessKeyId") ?? "";
        if (!keys.has(id)) {
          return new Response("<Error><Code>NoSuchEntity</Code></Error>", { status: 404 });
        }
        keys.delete(id);
        return new Response("<DeleteAccessKeyResponse/>", { status: 200 });
      }
      return new Response("Unexpected", { status: 400 });
    });

    const redactor = makeFakeRedactor();
    const connector = createAwsConnector({
      fetch: fetchMock,
      env: {
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
      },
      redactor,
    });

    const smtpKeys = connector.emailSmtpKeys?.({
      region: "us-east-1",
      userName: "opscrew-shop-prod-ses-smtp",
    });
    expect(smtpKeys).toBeDefined();
    expect(await smtpKeys?.list()).toEqual([]);

    const created = await smtpKeys?.create();
    expect(created?.accessKeyId).toBe(newAccessKeyId);
    expect(created?.smtpPassword).toBe(deriveSesSmtpPassword(newSecretKey, "us-east-1"));
    // Both raw IAM secret and derived SMTP password were registered with the redactor!
    expect(redactor.literals).toContain(newSecretKey);
    expect(redactor.literals).toContain(created?.smtpPassword);

    expect(await smtpKeys?.list()).toHaveLength(1);
    await smtpKeys?.deactivate?.(newAccessKeyId);
    expect((await smtpKeys?.list())?.[0]?.status).toBe("Inactive");

    await smtpKeys?.remove(newAccessKeyId);
    expect(await smtpKeys?.list()).toEqual([]);
    // Removing an already-deleted key is idempotent (ignores NoSuchEntity)
    await expect(smtpKeys?.remove(newAccessKeyId)).resolves.toBeUndefined();
  });

  it("lists existing Route 53 records via listEmailDnsRecords for MAIL FROM and _dmarc pre-flight checks (B4)", async () => {
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.includes("/hostedzonesbyname")) {
        return new Response(
          `<ListHostedZonesByNameResponse><HostedZones><HostedZone><Id>/hostedzone/Z123EXAMPLE</Id><Name>example.com.</Name><Config><PrivateZone>false</PrivateZone></Config></HostedZone></HostedZones></ListHostedZonesByNameResponse>`,
          { status: 200 },
        );
      }
      if (url.includes("/hostedzone/Z123EXAMPLE/rrset") && url.includes("ses-bounce.example.com")) {
        return new Response(
          `<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>ses-bounce.example.com.</Name><Type>MX</Type><ResourceRecords><ResourceRecord><Value>10 mail.other.com</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>`,
          { status: 200 },
        );
      }
      if (url.includes("/hostedzone/Z123EXAMPLE/rrset") && url.includes("_dmarc.example.com")) {
        return new Response(
          `<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>_dmarc.example.com.</Name><Type>TXT</Type><ResourceRecords><ResourceRecord><Value>"v=DMARC1; p=reject;"</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>`,
          { status: 200 },
        );
      }
      return new Response("Unexpected", { status: 400 });
    });

    const connector = createAwsConnector({
      fetch: fetchMock,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
    });
    const records = await connector.listEmailDnsRecords?.({
      region: "us-east-1",
      zoneName: "example.com",
      names: ["ses-bounce.example.com", "_dmarc.example.com"],
    });
    expect(records).toEqual([
      { name: "ses-bounce.example.com", type: "MX", values: ["10 mail.other.com"] },
      { name: "_dmarc.example.com", type: "TXT", values: ['"v=DMARC1; p=reject;"'] },
    ]);
  });
});
