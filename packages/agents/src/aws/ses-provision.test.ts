/**
 * Wave 2 Amazon SES design & provision tests in `@opscrew/agents` (Feature 114, T11406):
 * - `runAwsDesign` wires SES component, derived env vars (`SMTP_*`/`MAIL_FROM` or `SES_REGION`/`MAIL_FROM`), and Sandbox warning
 * - `runAwsProvision` writes out-of-band SigV4 SMTP creds (never in HCL/state), syncs Cloudflare DNS
 *   (3 DKIM CNAMEs `proxied: false`, 1 MAIL FROM MX priority 10, 1 SPF TXT, non-destructive DMARC TXT),
 *   refuses MAIL FROM subdomain conflicts, and reads pre-existing/shared identities via `data` source
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudEmailStatus,
  ManagedCloudSecretWrite,
  PlanSummary,
} from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type ProjectFacts, RequirementsSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { ManagedDnsZone } from "../shared/managed-dns";
import { createTestPhaseDeps } from "../testing";
import { runAwsDesign } from "./design";
import { runAwsProvision } from "./provision";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace() {
  const root = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "ses-w2-"));
  cleanupDirs.push(root);
  await mkdir(path.join(root, "infra"), { recursive: true });
  const deps = await createTestPhaseDeps({ root });
  return { root, deps };
}

const emailAppFacts: ProjectFacts = {
  name: "mailer",
  appKind: "fullstack",
  languages: ["typescript"],
  frameworks: [{ name: "nextjs", path: "." }],
  platformExport: { platform: "none", evidence: [] },
  build: {},
  docker: {},
  port: 3000,
  runtimeVersions: { node: "22" },
  packageManager: "pnpm",
  healthEndpoint: "/health",
  monorepo: false,
  appDir: ".",
  services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
  envVars: [],
  git: { owner: "acme", repo: "mailer", defaultBranch: "main" },
};

const baseRequirements = RequirementsSchema.parse({
  schemaVersion: 1,
  answeredAt: "2026-12-29T00:00:00.000Z",
  provider: "aws",
  region: "us-east",
  expectedMonthlyUsers: "1k-10k",
  uptime: "standard",
  dataCriticality: "important",
  budgetMonthly: { amount: 100, currency: "USD" },
  domain: "mailer.example.com",
  dnsProvider: "cloudflare",
});

function makeFakeCloudflareZone(
  initialRecords: Array<{
    id: string;
    type: string;
    name: string;
    content: string;
    proxied?: boolean;
    priority?: number;
    comment?: string;
  }> = [],
): {
  zone: ManagedDnsZone;
  created: Array<{
    type: string;
    name: string;
    content?: string;
    proxied?: boolean;
    priority?: number;
  }>;
} {
  const records = [...initialRecords];
  const created: Array<{
    type: string;
    name: string;
    content?: string;
    proxied?: boolean;
    priority?: number;
  }> = [];
  const zone: ManagedDnsZone = {
    zoneId: "zone-123",
    zoneName: "example.com",
    client: {
      listDnsRecords: async (_zoneId, filter) =>
        records
          .filter(
            (r) =>
              (filter?.name === undefined || r.name.toLowerCase() === filter.name.toLowerCase()) &&
              (filter?.type === undefined || r.type === filter.type),
          )
          .map((r) => ({ ...r, ttl: 1 })),
      createZoneRecords: async (_zoneId, batch) => {
        for (const item of batch) {
          created.push({
            type: item.type,
            name: item.name,
            ...(item.content === undefined ? {} : { content: item.content }),
            ...(item.proxied === undefined ? {} : { proxied: item.proxied }),
            ...(item.priority === undefined ? {} : { priority: item.priority }),
          });
          records.push({
            id: `rec-${records.length + 1}`,
            type: item.type,
            name: item.name,
            content: item.content ?? "",
            ...(item.proxied === undefined ? {} : { proxied: item.proxied }),
            ...(item.priority === undefined ? {} : { priority: item.priority }),
            comment: item.comment ?? OPSCREW_MANAGED_COMMENT,
          });
        }
        return [];
      },
      updateRecord: async () => ({
        id: "updated",
        type: "TXT",
        name: "",
        content: "",
        ttl: 1,
      }),
    },
  };
  return { zone, created };
}

function makeFakeEngine(
  outputs: Record<string, unknown>,
  planResources: unknown[] = [],
): IacEngine {
  return {
    name: "tofu",
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (_dir: string, planFile: string) =>
      ({
        planFile,
        planHash: "b".repeat(64),
        counts: { create: 5, update: 0, delete: 0, replace: 0 },
        hasDestroy: false,
        changes: [
          {
            address: "aws_sesv2_email_identity.app",
            type: "aws_sesv2_email_identity",
            name: "app",
            action: "create",
          },
        ],
        planJson: {
          planned_values: { root_module: { resources: planResources } },
          resource_changes: [],
        },
      }) as unknown as PlanSummary,
    apply: async () =>
      ({
        ok: true,
        outputs,
        rawOutput: "",
        durationMs: 10,
      }) as unknown as IacApplyResult,
    output: async () => outputs,
    stateResources: async () => [],
  } as unknown as IacEngine;
}

describe("114 Wave 2 Amazon SES design & provision orchestration (T11406)", () => {
  it("designs ses-smtp with derived SMTP_* + MAIL_FROM variables and Sandbox warning", async () => {
    const { deps } = await makeWorkspace();
    const res = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    expect(res.target.components.email?.service).toBe("ses-smtp");
    expect(res.plan.app.env.map((v) => v.name)).toEqual(
      expect.arrayContaining(["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"]),
    );
    expect(res.warnings.some((w) => w.includes("SES Sandbox"))).toBe(true);
  });

  it("provisions ses-smtp out-of-band SMTP credentials + Cloudflare DKIM/MAIL FROM/DMARC records (all proxied = false) with zero secrets in HCL", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    const writtenSecrets: ManagedCloudSecretWrite[] = [];
    const fakeKeyId = fakeSecret("aws-access-key-id");
    const fakeSmtpPass = `B${fakeSecret("aws-secret-access-key").slice(0, 43)}`;
    let keyCreated = false;

    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      }),
      readLogs: async () => [],
      writeSecrets: async ({ secrets }) => {
        writtenSecrets.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
      storedSecrets: async () => [],
      listSnapshots: async () => [],
      takeSnapshot: async () => {
        throw new Error("not used");
      },
      readEmailStatus: async (): Promise<ManagedCloudEmailStatus> => ({
        domain: "mailer.example.com",
        productionAccess: false,
        identityExists: false,
        verifiedForSending: false,
        sendQuota: { max24HourSend: 200, maxSendRate: 1, sentLast24Hours: 0 },
      }),
      emailSmtpKeys: () => ({
        list: async () => [],
        create: async () => {
          keyCreated = true;
          return { accessKeyId: fakeKeyId, smtpPassword: fakeSmtpPass };
        },
        remove: async () => undefined,
      }),
    };

    const outputs = {
      app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
      ses_mode: "smtp",
      ses_domain: "mailer.example.com",
      ses_identity_managed: true,
      ses_mail_from_domain: "ses-bounce.mailer.example.com",
      ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
      ses_smtp_port: 587,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
      ses_dkim_records: [
        {
          name: "tok1._domainkey.mailer.example.com",
          type: "CNAME",
          value: "tok1.dkim.amazonses.com",
        },
        {
          name: "tok2._domainkey.mailer.example.com",
          type: "CNAME",
          value: "tok2.dkim.amazonses.com",
        },
        {
          name: "tok3._domainkey.mailer.example.com",
          type: "CNAME",
          value: "tok3.dkim.amazonses.com",
        },
      ],
      ses_mail_from_mx: {
        name: "ses-bounce.mailer.example.com",
        type: "MX",
        priority: 10,
        value: "feedback-smtp.us-east-1.amazonses.com",
      },
      ses_mail_from_spf: {
        name: "ses-bounce.mailer.example.com",
        type: "TXT",
        value: "v=spf1 include:amazonses.com ~all",
      },
    };

    const { zone, created } = makeFakeCloudflareZone();
    const result = await runAwsProvision(deps, {
      engine: makeFakeEngine(outputs),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      cloudflare: zone,
      connector: connector,
      allowWorkspaceFallback: true,
    });

    expect(result.applied).toBe(true);
    expect(keyCreated).toBe(true);
    expect(result.writtenSecretNames).toEqual(
      expect.arrayContaining([
        "/opscrew/mailer/prod/SMTP_HOST",
        "/opscrew/mailer/prod/SMTP_PORT",
        "/opscrew/mailer/prod/SMTP_USER",
        "/opscrew/mailer/prod/SMTP_PASS",
        "/opscrew/mailer/prod/MAIL_FROM",
      ]),
    );

    const byName = Object.fromEntries(
      writtenSecrets.map((s) => [s.name.split("/").pop(), s.value]),
    );
    expect(byName.SMTP_HOST).toBe("email-smtp.us-east-1.amazonaws.com");
    expect(byName.SMTP_PORT).toBe("587");
    expect(byName.SMTP_USER).toBe(fakeKeyId);
    expect(byName.SMTP_PASS).toBe(fakeSmtpPass);
    expect(byName.MAIL_FROM).toBe("noreply@mailer.example.com");

    // Verify rendered ses.tf never contains aws_iam_access_key or the secret password
    const sesTf = await readFile(path.join(root, designed.plan.infra.dir, "ses.tf"), "utf8");
    expect(sesTf).not.toContain("aws_iam_access_key");
    expect(sesTf).not.toContain(fakeSmtpPass);

    // Verify Cloudflare records: 3 DKIM CNAMEs (proxied=false), 1 MX (priority 10), 1 SPF TXT, 1 DMARC TXT
    const dkimRecords = created.filter((r) => r.name.includes("._domainkey."));
    expect(dkimRecords).toHaveLength(3);
    expect(dkimRecords.every((r) => r.type === "CNAME" && r.proxied === false)).toBe(true);

    const mxRecords = created.filter((r) => r.type === "MX");
    expect(mxRecords).toEqual([
      {
        type: "MX",
        name: "ses-bounce.mailer.example.com",
        content: "feedback-smtp.us-east-1.amazonses.com",
        proxied: false,
        priority: 10,
      },
    ]);

    const spfRecord = created.find(
      (r) => r.type === "TXT" && r.name === "ses-bounce.mailer.example.com",
    );
    expect(spfRecord?.content).toContain("v=spf1 include:amazonses.com ~all");

    const dmarcRecord = created.find(
      (r) => r.type === "TXT" && r.name === "_dmarc.mailer.example.com",
    );
    expect(dmarcRecord?.content).toContain("v=DMARC1; p=none;");
  });

  it("refuses MAIL FROM subdomain conflict when a non-OpsCrew DNS record already exists there", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    const { zone } = makeFakeCloudflareZone([
      {
        id: "foreign-1",
        type: "MX",
        name: "ses-bounce.mailer.example.com",
        content: "mail.external-provider.net",
        priority: 10,
        comment: "User's existing mail server",
      },
    ]);

    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      }),
      readLogs: async () => [],
      writeSecrets: async () => ({ written: [] }),
      listSnapshots: async () => [],
      takeSnapshot: async () => {
        throw new Error("not used");
      },
      readEmailStatus: async () => ({
        domain: "mailer.example.com",
        productionAccess: true,
        identityExists: false,
        verifiedForSending: false,
      }),
    };

    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine({}),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        cloudflare: zone,
        connector: connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/ses-bounce\.mailer\.example\.com.*existing DNS record/i);
  });

  it("does not overwrite an existing user DMARC record and uses data source for pre-existing shared SES identity", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      setFlags: ["email.service=ses-api"],
      allowWorkspaceFallback: true,
    });

    const writtenSecrets: ManagedCloudSecretWrite[] = [];
    let smtpKeysCalled = false;
    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      }),
      readLogs: async () => [],
      writeSecrets: async ({ secrets }) => {
        writtenSecrets.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
      storedSecrets: async () => [],
      listSnapshots: async () => [],
      takeSnapshot: async () => {
        throw new Error("not used");
      },
      readEmailStatus: async () => ({
        domain: "mailer.example.com",
        productionAccess: true,
        identityExists: true,
        verifiedForSending: true,
        dkimStatus: "SUCCESS",
        mailFromStatus: "SUCCESS",
        tags: { OpsCrewApp: "other-app", OpsCrewEnv: "prod" },
      }),
      emailSmtpKeys: () => {
        smtpKeysCalled = true;
        throw new Error("ses-api must never touch IAM SMTP keys");
      },
    };

    const { zone, created } = makeFakeCloudflareZone([
      {
        id: "user-dmarc",
        type: "TXT",
        name: "_dmarc.mailer.example.com",
        content: '"v=DMARC1; p=reject; rua=mailto:dmarc@example.com"',
        comment: "User custom DMARC",
      },
    ]);

    const res = await runAwsProvision(deps, {
      engine: makeFakeEngine({
        app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
        ses_mode: "api",
        ses_domain: "mailer.example.com",
        ses_identity_managed: false,
      }),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      cloudflare: zone,
      connector: connector,
      allowWorkspaceFallback: true,
    });

    expect(res.applied).toBe(true);
    expect(smtpKeysCalled).toBe(false);
    expect(res.writtenSecretNames).toEqual(
      expect.arrayContaining(["/opscrew/mailer/prod/SES_REGION", "/opscrew/mailer/prod/MAIL_FROM"]),
    );
    // Pre-existing shared identity rendered as read-only data source
    const sesTf = await readFile(path.join(root, designed.plan.infra.dir, "ses.tf"), "utf8");
    expect(sesTf).toContain('data "aws_sesv2_email_identity" "app"');
    expect(sesTf).not.toContain('resource "aws_sesv2_email_identity" "app"');
    // Existing user DMARC untouched
    expect(created.some((r) => r.name.startsWith("_dmarc."))).toBe(false);
  });
});
