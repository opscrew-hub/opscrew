/**
 * Wave 2 Amazon SES design & provision tests in `@opscrew/agents` (Feature 114, T11406):
 * - `runAwsDesign` wires SES component, derived env vars (`SMTP_*`/`MAIL_FROM` or `SES_REGION`/`MAIL_FROM`), and Sandbox warning
 * - `runAwsProvision` writes out-of-band SigV4 SMTP creds (never in HCL/state), syncs Cloudflare DNS
 *   (3 DKIM CNAMEs `proxied: false`, 1 MAIL FROM MX priority 10, 1 SPF TXT, non-destructive DMARC TXT),
 *   refuses MAIL FROM subdomain conflicts, and reads pre-existing/shared identities via `data` source
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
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

  it("preserves ses-smtp credentials on ec2-compose re-provision (apply and no-change paths) without creating a second key (B2)", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });

    const keyId = fakeSecret("aws-access-key-id", "ec2-ses-key-1");
    const smtpPass = `B${fakeSecret("aws-secret-access-key", "ec2-ses-pass-1").slice(0, 43)}`;
    const keys: { accessKeyId: string; status: "Active" | "Inactive" }[] = [];
    let createCount = 0;

    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ec2-compose", status: "ACTIVE" },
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
      emailSmtpKeys: () => ({
        list: async () => [...keys],
        create: async () => {
          createCount += 1;
          keys.push({ accessKeyId: keyId, status: "Active" });
          return { accessKeyId: keyId, smtpPassword: smtpPass };
        },
        remove: async (id) => {
          const idx = keys.findIndex((k) => k.accessKeyId === id);
          if (idx >= 0) keys.splice(idx, 1);
        },
      }),
    };

    const outputs = {
      app_endpoint: "203.0.113.10",
      server_host: "203.0.113.10",
      ses_mode: "smtp",
      ses_domain: "mailer.example.com",
      ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
      ses_smtp_port: 587,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
    };

    const valueServices = {};

    // First provision creates key #1 and returns SMTP_* in appEnvironment
    const first = await runAwsProvision(deps, {
      engine: makeFakeEngine(outputs),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector,
      valueServices,
      allowWorkspaceFallback: true,
    });
    expect(first.applied).toBe(true);
    expect(createCount).toBe(1);
    expect(first.appEnvironment?.appEnv).toContain(`SMTP_USER=${keyId}`);
    expect(first.appEnvironment?.appEnv).toContain(`SMTP_PASS=${smtpPass}`);

    // Second provision with ZERO infra changes (early-return path) MUST keep SMTP_USER/SMTP_PASS and NOT create a second key!
    const noChangeEngine: IacEngine = {
      ...makeFakeEngine(outputs),
      plan: async (_dir: string, planFile: string) =>
        ({
          planFile,
          planHash: "b".repeat(64),
          counts: { create: 0, update: 0, delete: 0, replace: 0 },
          hasDestroy: false,
          changes: [],
          planJson: { resource_changes: [] },
        }) as unknown as PlanSummary,
      stateResources: async () => ["aws_instance.app", "aws_iam_user.ses_smtp"],
    };
    const second = await runAwsProvision(deps, {
      engine: noChangeEngine,
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector,
      valueServices,
      allowWorkspaceFallback: true,
    });
    expect(second.applied).toBe(false);
    expect(createCount).toBe(1);
    expect(second.appEnvironment?.appEnv).toContain(`SMTP_USER=${keyId}`);
    expect(second.appEnvironment?.appEnv).toContain(`SMTP_PASS=${smtpPass}`);
    expect(second.appEnvironment?.names).toEqual(
      expect.arrayContaining(["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"]),
    );
  });

  it("deletes newly created IAM access key if secret-store write fails and recovers on rerun (B2)", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    const keys: { accessKeyId: string; status: "Active" | "Inactive" }[] = [];
    const store = new Map<string, string>();
    let seq = 1;
    let failWrite = true;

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
        if (failWrite) throw new Error("Simulated SSM PutParameter error");
        for (const s of secrets) {
          const short = s.name.split("/").pop() ?? s.name;
          store.set(short, s.value);
        }
        return { written: secrets.map((s) => s.name) };
      },
      readSecret: async ({ name }) => store.get(name.split("/").pop() ?? name),
      storedSecrets: async ({ names }) => names.filter((n) => store.has(n)),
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
      emailSmtpKeys: () => ({
        list: async () => [...keys],
        create: async () => {
          const id = fakeSecret("aws-access-key-id", `write-fail-${seq}`);
          const pass = `B${fakeSecret("aws-secret-access-key", `write-fail-${seq}`).slice(0, 43)}`;
          seq += 1;
          keys.push({ accessKeyId: id, status: "Active" });
          return { accessKeyId: id, smtpPassword: pass };
        },
        remove: async (id) => {
          const idx = keys.findIndex((k) => k.accessKeyId === id);
          if (idx >= 0) keys.splice(idx, 1);
        },
      }),
    };

    const outputs = {
      app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
      ses_mode: "smtp",
      ses_domain: "mailer.example.com",
      ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
      ses_smtp_port: 587,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
    };

    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine(outputs),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/Simulated SSM PutParameter error/);
    // Orphaned IAM access key was cleaned up on write failure!
    expect(keys).toEqual([]);

    // Now simulate an orphan active key left from a hard crash (not in store) -> rerun creates & stores a working key!
    const orphanId = fakeSecret("aws-access-key-id", "orphan-key");
    keys.push({ accessKeyId: orphanId, status: "Active" });
    failWrite = false;
    const recovered = await runAwsProvision(deps, {
      engine: makeFakeEngine(outputs),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(recovered.writtenSecretNames).toEqual(
      expect.arrayContaining(["/opscrew/mailer/prod/SMTP_USER", "/opscrew/mailer/prod/SMTP_PASS"]),
    );
    expect(store.get("SMTP_USER")).toBeDefined();
    expect(store.get("SMTP_USER")).not.toBe(orphanId);
  });

  it("inspects Route 53 pre-flight: refuses MAIL FROM conflict and omits ses_dmarc when _dmarc exists (B4) and hints on missing ses:GetAccount (L8)", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      setFlags: ["pins.keepCloudflareDns=false"],
      allowWorkspaceFallback: true,
    });

    // L8: missing ses:GetAccount permission gives clear plain-English hint
    const deniedConnector: ManagedCloudConnector = {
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
      readEmailStatus: async () => {
        throw new Error("AccessDeniedException: User is not authorized to perform: ses:GetAccount");
      },
    };
    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine({}),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector: deniedConnector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/Could not read Amazon SES status/i);

    // B4a: Route 53 MAIL FROM conflict refuses before planning
    const conflictConnector: ManagedCloudConnector = {
      ...deniedConnector,
      readEmailStatus: async () => ({
        domain: "mailer.example.com",
        productionAccess: true,
        identityExists: false,
        verifiedForSending: false,
      }),
      listEmailDnsRecords: async () => [
        { name: "ses-bounce.mailer.example.com", type: "MX", values: ["10 mail.other.com"] },
      ],
    };
    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine({}),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector: conflictConnector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/ses-bounce\.mailer\.example\.com in Route 53.*existing DNS record/i);

    // B4b: Route 53 existing _dmarc omits aws_route53_record.ses_dmarc cleanly
    const existingDmarcConnector: ManagedCloudConnector = {
      ...conflictConnector,
      listEmailDnsRecords: async () => [
        { name: "_dmarc.mailer.example.com", type: "TXT", values: ['"v=DMARC1; p=reject;"'] },
      ],
    };
    const r53Res = await runAwsProvision(deps, {
      engine: makeFakeEngine({
        app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
        ses_mode: "smtp",
        ses_domain: "mailer.example.com",
      }),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector: existingDmarcConnector,
      allowWorkspaceFallback: true,
    });
    expect(r53Res.applied).toBe(true);
    const sesTf = await readFile(path.join(root, designed.plan.infra.dir, "ses.tf"), "utf8");
    expect(sesTf).not.toContain('resource "aws_route53_record" "ses_dmarc"');
    expect(sesTf).toContain('resource "aws_route53_record" "ses_mail_from_mx"');
    expect(sesTf).toContain("allow_overwrite = false");
  });

  it("offers ses-smtp in runAwsDesign when code reads SMTP_HOST, skips when user sets external SMTP_HOST, and warns without dns.domain (B5)", async () => {
    const { deps } = await makeWorkspace();
    const readsSmtpFacts: ProjectFacts = {
      ...emailAppFacts,
      envVars: [
        { name: "SMTP_HOST", files: ["src/mail.ts"], clientExposed: false, secretLikely: false },
        { name: "SMTP_PORT", files: ["src/mail.ts"], clientExposed: false, secretLikely: false },
      ],
    };

    // Reading SMTP_HOST in code with domain set -> offers ses-smtp!
    const withDomain = await runAwsDesign(deps, {
      facts: readsSmtpFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(
      withDomain.plan.target.provider === "aws" && withDomain.plan.target.components.email?.service,
    ).toBe("ses-smtp");

    // User-supplied external SMTP_HOST value -> skips SES!
    const withExternal = await runAwsDesign(
      { ...deps, env: { ...deps.env, SMTP_HOST: "smtp.mailtrap.io" } },
      {
        facts: readsSmtpFacts,
        requirements: baseRequirements,
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
      },
    );
    expect(
      withExternal.plan.target.provider === "aws" && withExternal.plan.target.components.email,
    ).toBeUndefined();

    // Missing domain -> skips SES and warns cleanly instead of failing at provision!
    const { domain: _omit, ...noDomainReqs } = baseRequirements;
    const withoutDomain = await runAwsDesign(deps, {
      facts: readsSmtpFacts,
      requirements: noDomainReqs,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(
      withoutDomain.plan.target.provider === "aws" && withoutDomain.plan.target.components.email,
    ).toBeUndefined();
    expect(withoutDomain.warnings.some((w) => w.includes("dns.domain"))).toBe(true);
  });

  it("requests plan approval before creating IAM keys or writing secrets on a no-change plan with an empty store (Round-2 B1)", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    let createCalls = 0;
    let writeCalls = 0;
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
        writeCalls += 1;
        return { written: secrets.map((s) => s.name) };
      },
      storedSecrets: async () => [],
      readSecret: async () => undefined,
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
      emailSmtpKeys: () => ({
        list: async () => [],
        create: async () => {
          createCalls += 1;
          return {
            accessKeyId: fakeSecret("aws-access-key-id", "b1-key"),
            smtpPassword: `B${fakeSecret("aws-secret-access-key", "b1-pass").slice(0, 43)}`,
          };
        },
        remove: async () => undefined,
      }),
    };

    const outputs = {
      app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
      ses_mode: "smtp",
      ses_domain: "mailer.example.com",
      ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
      ses_smtp_port: 587,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
    };
    const noChangeEngine: IacEngine = {
      ...makeFakeEngine(outputs),
      plan: async (_dir: string, planFile: string) =>
        ({
          planFile,
          planHash: "e".repeat(64),
          counts: { create: 0, update: 0, delete: 0, replace: 0 },
          hasDestroy: false,
          changes: [],
          planJson: { resource_changes: [] },
        }) as unknown as PlanSummary,
      stateResources: async () => ["aws_ecs_service.app", "aws_iam_user.ses_smtp"],
    };

    // When iac-apply approval is declined (even though file-write was approved), MUST fail closed
    // with ZERO create() or writeSecrets() calls!
    const declinedHandler = new ScriptedApprovalHandler((req) => req.kind !== "iac-apply");
    const declinedDeps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: declinedHandler,
    });
    await expect(
      runAwsProvision(declinedDeps, {
        engine: noChangeEngine,
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not approved/i);
    const iacReq = declinedHandler.requests.find((r) => r.kind === "iac-apply");
    expect(iacReq).toBeDefined();
    expect(iacReq?.details).toContain("opscrew-mailer-prod-ses-smtp");
    expect(iacReq?.details).toContain("SMTP_PASS");
    expect(iacReq?.details).toContain("SMTP_USER");
    expect(createCalls).toBe(0);
    expect(writeCalls).toBe(0);

    // When approved, requests approval first and then creates key + writes secrets!
    const approvedHandler = new ScriptedApprovalHandler(() => true);
    const approvedDeps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: approvedHandler,
    });
    const res = await runAwsProvision(approvedDeps, {
      engine: noChangeEngine,
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(approvedHandler.requests.some((r) => r.kind === "iac-apply")).toBe(true);
    expect(res.applied).toBe(true);
    expect(createCalls).toBe(1);
    expect(writeCalls).toBe(1);
  });

  it("skips SES when SMTP_HOST is set to an external host in .env or OPSCREW_APP_ENV_FILE (Round-2 B2)", async () => {
    const { root, deps } = await makeWorkspace();
    const readsSmtpFacts: ProjectFacts = {
      ...emailAppFacts,
      envVars: [
        { name: "SMTP_HOST", files: ["src/mail.ts"], clientExposed: false, secretLikely: false },
        { name: "SMTP_USER", files: ["src/mail.ts"], clientExposed: false, secretLikely: false },
        { name: "SMTP_PASS", files: ["src/mail.ts"], clientExposed: false, secretLikely: true },
      ],
    };

    // 1. SMTP_HOST in `.env` -> skips SES and preserves user's SMTP_* env vars
    await writeFile(path.join(root, ".env"), "SMTP_HOST=smtp.sendgrid.net\n", "utf8");
    const fromDotenv = await runAwsDesign(deps, {
      facts: readsSmtpFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(
      fromDotenv.plan.target.provider === "aws" && fromDotenv.plan.target.components.email,
    ).toBeUndefined();
    expect(fromDotenv.plan.app.env.some((v) => v.name === "SMTP_HOST" && v.source === "user")).toBe(
      true,
    );

    // 2. Remove `.env` and put external SMTP_HOST in `OPSCREW_APP_ENV_FILE` -> skips SES too!
    await rm(path.join(root, ".env"));
    const customEnvPath = path.join(root, "prod.env");
    await writeFile(customEnvPath, "SMTP_HOST=smtp.postmarkapp.com\n", "utf8");
    const fromCustomFile = await runAwsDesign(
      { ...deps, env: { ...deps.env, OPSCREW_APP_ENV_FILE: customEnvPath } },
      {
        facts: readsSmtpFacts,
        requirements: baseRequirements,
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
      },
    );
    expect(
      fromCustomFile.plan.target.provider === "aws" && fromCustomFile.plan.target.components.email,
    ).toBeUndefined();
  });

  it("refuses unmanaged SES-looking Route 53 MAIL FROM records and omits ses_dmarc on CNAME _dmarc (Round-2 L2)", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      setFlags: ["pins.keepCloudflareDns=false"],
      allowWorkspaceFallback: true,
    });

    const baseConnector: ManagedCloudConnector = {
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

    // Unmanaged SES-looking MX record outside Terraform state MUST still refuse before planning (allow_overwrite = false)
    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine({}),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector: {
          ...baseConnector,
          listEmailDnsRecords: async () => [
            {
              name: "ses-bounce.mailer.example.com",
              type: "MX",
              values: ["10 feedback-smtp.us-east-1.amazonses.com"],
            },
          ],
        },
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/ses-bounce\.mailer\.example\.com in Route 53.*existing DNS record/i);

    // Delegated CNAME at _dmarc omits aws_route53_record.ses_dmarc cleanly
    const res = await runAwsProvision(deps, {
      engine: makeFakeEngine({
        app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
        ses_mode: "smtp",
        ses_domain: "mailer.example.com",
      }),
      githubRepo: "acme/mailer",
      plan: designed.plan,
      connector: {
        ...baseConnector,
        listEmailDnsRecords: async () => [
          {
            name: "_dmarc.mailer.example.com",
            type: "CNAME",
            values: ["dmarc.provider.example.net."],
          },
        ],
      },
      allowWorkspaceFallback: true,
    });
    expect(res.applied).toBe(true);
    const sesTf = await readFile(path.join(root, designed.plan.infra.dir, "ses.tf"), "utf8");
    expect(sesTf).not.toContain('resource "aws_route53_record" "ses_dmarc"');
  });

  it("writes SMTP_PASS before SMTP_USER and deletes the new IAM key if SMTP_PASS fails (Round-3 B2)", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    const keyId = fakeSecret("aws-access-key-id", "pass-fail-key-1");
    const smtpPass = `B${fakeSecret("aws-secret-access-key", "pass-fail-secret-1").slice(0, 43)}`;
    const removedKeys: string[] = [];
    const writtenOrder: string[] = [];

    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      }),
      readLogs: async () => [],
      storedSecrets: async () => [],
      writeSecrets: async (input) => {
        for (const s of input.secrets) {
          writtenOrder.push(s.name);
          if (s.name.endsWith("/SMTP_PASS") || s.name === "SMTP_PASS") {
            throw new Error("Simulated SMTP_PASS write failure");
          }
        }
        return { written: input.secrets.map((s) => s.name) };
      },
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
      emailSmtpKeys: () => ({
        list: async () => [],
        create: async () => ({ accessKeyId: keyId, smtpPassword: smtpPass }),
        remove: async (id) => {
          removedKeys.push(id);
        },
      }),
    };

    await expect(
      runAwsProvision(deps, {
        engine: makeFakeEngine({
          app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
          ses_mode: "smtp",
          ses_domain: "mailer.example.com",
          ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
          ses_smtp_port: 587,
          ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
        }),
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/Simulated SMTP_PASS write failure/);

    // SMTP_PASS must be attempted before SMTP_USER so SMTP_USER acts as the commit marker,
    // and the newly created IAM key MUST be deleted on SMTP_PASS failure.
    expect(writtenOrder.some((n) => n.endsWith("SMTP_PASS"))).toBe(true);
    expect(writtenOrder.some((n) => n.endsWith("SMTP_USER"))).toBe(false);
    expect(removedKeys).toEqual([keyId]);
  });

  it("discloses SES writes on ec2-compose missing record (with active-key warning) and ses-api missing settings (Round-3 B1/L4)", async () => {
    const { root, deps } = await makeWorkspace();
    const ec2Design = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });

    const existingKeyId = fakeSecret("aws-access-key-id", "existing-ec2-key");
    const noChangeEngine = (outputs: Record<string, unknown>): IacEngine => ({
      ...makeFakeEngine(outputs),
      plan: async (_dir: string, planFile: string) =>
        ({
          planFile,
          planHash: "f".repeat(64),
          counts: { create: 0, update: 0, delete: 0, replace: 0 },
          hasDestroy: false,
          changes: [],
          planJson: { resource_changes: [] },
        }) as unknown as PlanSummary,
      stateResources: async () => ["aws_instance.app", "aws_iam_user.ses_smtp"],
    });

    // 1. ec2-compose with missing local record & an existing active IAM key requests approval with disclosure + warning
    const ec2Handler = new ScriptedApprovalHandler((req) => req.kind !== "iac-apply");
    const ec2Deps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: ec2Handler,
    });
    await expect(
      runAwsProvision(ec2Deps, {
        engine: noChangeEngine({
          app_endpoint: "203.0.113.10",
          server_host: "203.0.113.10",
          ses_mode: "smtp",
          ses_domain: "mailer.example.com",
          ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
          ses_smtp_port: 587,
          ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
        }),
        githubRepo: "acme/mailer",
        plan: ec2Design.plan,
        connector: {
          verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
          readStatus: async () => ({
            healthy: true,
            region: "us-east-1",
            compute: { kind: "ec2-compose", status: "ACTIVE" },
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
          emailSmtpKeys: () => ({
            list: async () => [{ accessKeyId: existingKeyId, status: "Active" }],
            create: async () => {
              throw new Error("should not create when declined");
            },
            remove: async () => {},
          }),
        },
        valueServices: {},
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not approved/i);
    const ec2Req = ec2Handler.requests.find((r) => r.kind === "iac-apply");
    expect(ec2Req?.details).toContain("app_values.json");
    expect(ec2Req?.details).toContain(existingKeyId);
    expect(ec2Req?.details).toContain("2-key limit");

    // 2. ses-api with missing SES_REGION/MAIL_FROM requests approval disclosing both names
    const apiDesign = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      setFlags: ["email.service=ses-api"],
      allowWorkspaceFallback: true,
    });
    const apiHandler = new ScriptedApprovalHandler((req) => req.kind !== "iac-apply");
    const apiDeps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: apiHandler,
    });
    await expect(
      runAwsProvision(apiDeps, {
        engine: noChangeEngine({
          app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
          ses_mode: "api",
          ses_domain: "mailer.example.com",
        }),
        githubRepo: "acme/mailer",
        plan: apiDesign.plan,
        connector: {
          verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
          readStatus: async () => ({
            healthy: true,
            region: "us-east-1",
            compute: { kind: "ecs-fargate", status: "ACTIVE" },
            services: [],
          }),
          readLogs: async () => [],
          storedSecrets: async () => [],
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
        },
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not approved/i);
    const apiReq = apiHandler.requests.find((r) => r.kind === "iac-apply");
    expect(apiReq?.details).toContain("SES_REGION");
    expect(apiReq?.details).toContain("MAIL_FROM");
  });

  it("checks the IAM 2-key ceiling before approval: refuses 2 unmatched active keys and discloses inactive-key deletion (Round-4 B1)", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailAppFacts,
      requirements: { ...baseRequirements, dnsProvider: "none" },
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    const keyA = fakeSecret("aws-access-key-id", "r4-key-a");
    const keyB = fakeSecret("aws-access-key-id", "r4-key-b");
    const outputs = {
      app_endpoint: "opscrew-mailer-prod-123.us-east-1.elb.amazonaws.com",
      ses_mode: "smtp",
      ses_domain: "mailer.example.com",
      ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
      ses_smtp_port: 587,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
    };

    let applyCount = 0;
    const trackingEngine: IacEngine = {
      ...makeFakeEngine(outputs),
      apply: async () => {
        applyCount += 1;
        return { ok: true, log: "", outputs };
      },
    };

    const baseConnector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      }),
      readLogs: async () => [],
      storedSecrets: async () => [],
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

    // 1. Two unmatched Active keys MUST fail closed BEFORE iac-apply approval and BEFORE tofu apply!
    const twoActiveHandler = new ScriptedApprovalHandler(() => true);
    const twoActiveDeps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: twoActiveHandler,
    });
    await expect(
      runAwsProvision(twoActiveDeps, {
        engine: trackingEngine,
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector: {
          ...baseConnector,
          emailSmtpKeys: () => ({
            list: async () => [
              { accessKeyId: keyA, status: "Active" },
              { accessKeyId: keyB, status: "Active" },
            ],
            create: async () => {
              throw new Error("should not create");
            },
            remove: async () => {},
          }),
        },
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/already has 2 active access keys.*Nothing was changed/i);
    expect(twoActiveHandler.requests.some((r) => r.kind === "iac-apply")).toBe(false);
    expect(applyCount).toBe(0);

    // 2. 1 Active + 1 Inactive unmatched key MUST disclose deleting the inactive key in approvalDetails!
    const inactiveHandler = new ScriptedApprovalHandler((req) => req.kind !== "iac-apply");
    const inactiveDeps = await createTestPhaseDeps({
      root,
      environment: "prod",
      approvalHandler: inactiveHandler,
    });
    await expect(
      runAwsProvision(inactiveDeps, {
        engine: trackingEngine,
        githubRepo: "acme/mailer",
        plan: designed.plan,
        connector: {
          ...baseConnector,
          emailSmtpKeys: () => ({
            list: async () => [
              { accessKeyId: keyA, status: "Active" },
              { accessKeyId: keyB, status: "Inactive" },
            ],
            create: async () => {
              throw new Error("should not create when declined");
            },
            remove: async () => {},
          }),
        },
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not approved/i);
    const req = inactiveHandler.requests.find((r) => r.kind === "iac-apply");
    expect(req?.details).toContain(`delete inactive access key(s) (${keyB})`);
    expect(req?.details).toContain("2-key limit");
    expect(applyCount).toBe(0);
  });
});
