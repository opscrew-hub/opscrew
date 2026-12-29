/**
 * Wave 2 Amazon SES operations, drill isolation, shared-domain destroy protection, and
 * 6-dimension gate tests in `@opscrew/agents` (Feature 114, T11407–T11408).
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudDataTaskRun,
  ManagedCloudEmailStatus,
  PlanSummary,
} from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type ProjectFacts, RequirementsSchema, writeArtifact } from "@opscrew/plan-schema";
import { evaluateAwsRenderedFilesPolicies } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import { drillSnapshot } from "../snapshot/drill";
import { restoreSnapshot } from "../snapshot/restore";
import {
  createTestPhaseDeps,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  managedCloudProject,
} from "../testing";
import { runAwsDesign } from "./design";
import { loadAwsPlugin } from "./loader";
import { runAwsDestroy, runAwsStatus, runAwsVerify } from "./operations";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace(environment = "prod") {
  const root = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "ses-ops-"));
  cleanupDirs.push(root);
  await mkdir(path.join(root, "infra"), { recursive: true });
  const deps = await createTestPhaseDeps({ root, environment });
  return { root, deps };
}

const emailFacts: ProjectFacts = {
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
  domain: "example.com",
  dnsProvider: "none",
});

function makeDestroyEngine(
  outputs: Record<string, unknown>,
  changes: PlanSummary["changes"],
  onApply?: () => void,
): IacEngine {
  return {
    name: "tofu",
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (_dir: string, planFile: string) =>
      ({
        planFile,
        planHash: "c".repeat(64),
        counts: { create: 0, update: 0, delete: changes.length, replace: 0 },
        hasDestroy: changes.length > 0,
        changes,
        planJson: { resource_changes: [] },
      }) as unknown as PlanSummary,
    apply: async () => {
      onApply?.();
      return { ok: true, outputs, rawOutput: "", durationMs: 10 } as unknown as IacApplyResult;
    },
    output: async () => outputs,
    stateResources: async () => changes.map((c) => c.address),
  } as unknown as IacEngine;
}

describe("114 Wave 2 Amazon SES status, verify, drill isolation, and shared-domain destroy (T11407–T11408)", () => {
  it("status and verify report SES Sandbox mode, quota, and DKIM/MAIL FROM verification status", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: emailFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    let emailState: ManagedCloudEmailStatus = {
      domain: "example.com",
      productionAccess: false,
      identityExists: true,
      verifiedForSending: false,
      dkimStatus: "PENDING",
      mailFromDomain: "ses-bounce.example.com",
      mailFromStatus: "PENDING",
      sendQuota: { max24HourSend: 200, maxSendRate: 1, sentLast24Hours: 12 },
    };

    const connector: ManagedCloudConnector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE", desiredCount: 1, runningCount: 1 },
        services: [],
        alarms: [],
      }),
      readLogs: async () => [],
      writeSecrets: async () => ({ written: [] }),
      listSnapshots: async () => [],
      takeSnapshot: async () => {
        throw new Error("not used");
      },
      readEmailStatus: async () => emailState,
    };

    const sandboxStatus = await runAwsStatus(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(sandboxStatus.lines.join("\n")).toContain("SANDBOX");
    expect(sandboxStatus.lines.join("\n")).toContain("12/200");
    expect(sandboxStatus.lines.join("\n")).toContain("DKIM: PENDING");

    const sandboxVerify = await runAwsVerify(deps, {
      plan: designed.plan,
      connector,
      url: "https://example.com/health",
      allowWorkspaceFallback: true,
    });
    expect(sandboxVerify.ok).toBe(false);
    // Sandbox warns clearly without failing aws-ses-account on every new accountxregion (L6)
    expect(sandboxVerify.checks.find((c) => c.id === "aws-ses-account")?.ok).toBe(true);
    expect(sandboxVerify.checks.find((c) => c.id === "aws-ses-account")?.detail).toContain(
      "Sandbox",
    );
    expect(sandboxVerify.checks.find((c) => c.id === "aws-ses-identity")?.ok).toBe(false);

    // Verified DKIM/MAIL FROM while still in Sandbox passes verify with a Sandbox warning (L6)
    emailState = {
      ...emailState,
      verifiedForSending: true,
      dkimStatus: "SUCCESS",
      mailFromStatus: "SUCCESS",
    };
    const sandboxVerifiedOk = await runAwsVerify(
      { ...deps, fetch: async () => new Response("ok", { status: 200 }) },
      {
        plan: designed.plan,
        connector,
        url: "https://example.com/health",
        allowWorkspaceFallback: true,
      },
    );
    expect(sandboxVerifiedOk.ok).toBe(true);
    expect(sandboxVerifiedOk.checks.find((c) => c.id === "aws-ses-account")?.detail).toContain(
      "[WARNING]",
    );

    // Now move SES to Production + verified DKIM/MAIL FROM
    emailState = {
      domain: "example.com",
      productionAccess: true,
      identityExists: true,
      verifiedForSending: true,
      dkimStatus: "SUCCESS",
      mailFromDomain: "ses-bounce.example.com",
      mailFromStatus: "SUCCESS",
      sendQuota: { max24HourSend: 50000, maxSendRate: 14, sentLast24Hours: 100 },
    };
    const prodVerify = await runAwsVerify(
      { ...deps, fetch: async () => new Response("ok", { status: 200 }) },
      {
        plan: designed.plan,
        connector,
        url: "https://example.com/health",
        allowWorkspaceFallback: true,
      },
    );
    expect(prodVerify.ok).toBe(true);
    expect(prodVerify.checks.find((c) => c.id === "aws-ses-account")?.ok).toBe(true);
    expect(prodVerify.checks.find((c) => c.id === "aws-ses-identity")?.ok).toBe(true);
  });

  it("reports Amazon SES as stateless N/A on restore/drill when no database exists, and isolates production SES creds during DB drills", async () => {
    // 1. SES-only app (no managed database): restore/drill cleanly reports stateless N/A
    const sesOnly = await managedCloudProject("aws", {
      facts: { services: [{ kind: "email", evidence: ["dependency:nodemailer"] }], envVars: [] },
      setFlags: ["email.service=ses-smtp"],
      edit: (plan) => ({ ...plan, dns: { ...plan.dns, domain: "shop.example.com" } }),
    });
    await expect(
      restoreSnapshot(sesOnly.deps, "snap-1", { services: { engine: async () => sesOnly.engine } }),
    ).rejects.toThrow(/stateless outbound email.*N\/A/i);
    await expect(
      drillSnapshot(sesOnly.deps, undefined, { services: { engine: async () => sesOnly.engine } }),
    ).rejects.toThrow(/stateless outbound email.*N\/A/i);

    // 2. App with BOTH RDS database + Amazon SES: database drill NEVER receives SMTP_*/MAIL_FROM
    const fakeDb = fakeDatabaseServers();
    const both = await managedCloudProject("aws", {
      facts: {
        services: [
          { kind: "postgres", evidence: ["dependency:pg"], variable: "DATABASE_URL" },
          { kind: "email", evidence: ["dependency:nodemailer"] },
        ],
        envVars: [],
      },
      setFlags: ["email.service=ses-smtp"],
      edit: (plan) => ({ ...plan, dns: { ...plan.dns, domain: "shop.example.com" } }),
      outputs: {
        ...DATA_TASK_OUTPUTS,
        ses_mode: "smtp",
        ses_domain: "shop.example.com",
      },
      cloud: fakeDb.cloud,
    });
    const report = await drillSnapshot(both.deps, undefined, {
      services: {
        engine: async () => both.engine,
        sleep: async () => undefined,
      },
    });
    expect(report.outcome).toBe("healthy");
    expect(report.summary).toContain("Amazon SES (ses-smtp) is stateless outbound email");
    const taskRuns = both.cloud.calls
      .filter((c) => c.method === "runDataTask")
      .map((c) => c.input as ManagedCloudDataTaskRun);
    expect(taskRuns.length).toBeGreaterThanOrEqual(1);
    for (const run of taskRuns) {
      const vars = Object.keys(run.variables ?? {});
      expect(
        vars.some((v) => v.startsWith("SMTP_") || v === "MAIL_FROM" || v === "SES_REGION"),
      ).toBe(false);
    }
  });

  it("protects shared SES domain identities on destroy and deletes out-of-band IAM access keys before tofu destroy", async () => {
    const { root, deps } = await makeWorkspace("prod");
    const designed = await runAwsDesign(deps, {
      facts: emailFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });

    // Create a second environment `staging` that ALSO uses `example.com` (sharing the prod domain)
    const stagingDir = path.join(root, "opscrew", "environments", "staging");
    await mkdir(stagingDir, { recursive: true });
    // Put a staging plan whose domain is `staging.example.com` -> does NOT share `example.com`
    const stagingPlan = structuredClone(designed.plan);
    stagingPlan.app = { ...stagingPlan.app, name: "mailer-staging" };
    stagingPlan.environment = {
      name: "staging",
      deploySource: { from: "main" },
      runner: "github",
    };
    stagingPlan.dns = { ...stagingPlan.dns, domain: "example.com" };
    await writeArtifact("plan", path.join(stagingDir, "plan.yaml"), stagingPlan);

    // First verify: staging (`staging.example.com`) does NOT collide with prod (`example.com`),
    // so destroying prod deletes IAM access keys first, then calls tofu apply!
    const callOrder: string[] = [];
    const k1 = fakeSecret("aws-access-key-id");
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
      emailSmtpKeys: () => ({
        list: async () => [{ accessKeyId: k1, status: "Active" }],
        create: async () => {
          throw new Error("not used");
        },
        remove: async (id) => {
          callOrder.push(`delete-iam-key:${id}`);
        },
      }),
    };

    const destroyChanges: PlanSummary["changes"] = [
      {
        address: "aws_sesv2_email_identity.app",
        type: "aws_sesv2_email_identity",
        name: "app",
        provider: "aws",
        action: "delete",
      },
      {
        address: "aws_iam_user.ses_smtp",
        type: "aws_iam_user",
        name: "ses_smtp",
        provider: "aws",
        action: "delete",
      },
    ];
    const outputs = {
      ses_mode: "smtp",
      ses_domain: "example.com",
      ses_identity_managed: true,
      ses_smtp_user_name: "opscrew-mailer-prod-ses-smtp",
      ses_dkim_records: [
        { name: "t1._domainkey.example.com", type: "CNAME", value: "t1.dkim.amazonses.com" },
      ],
      ses_mail_from_mx: {
        name: "ses-bounce.example.com",
        type: "MX",
        priority: 10,
        value: "feedback-smtp.us-east-1.amazonaws.com",
      },
      ses_mail_from_spf: {
        name: "ses-bounce.example.com",
        type: "TXT",
        value: "v=spf1 include:amazonses.com ~all",
      },
    };

    const okResult = await runAwsDestroy(deps, {
      plan: designed.plan,
      engine: makeDestroyEngine(outputs, destroyChanges, () => callOrder.push("tofu-destroy")),
      connector,
      allowWorkspaceFallback: true,
    });
    expect(okResult.destroyed).toBe(true);
    // Out-of-band IAM access key was deleted BEFORE tofu destroy!
    expect(callOrder).toEqual([`delete-iam-key:${k1}`, "tofu-destroy"]);
    // Manual DNS instructions list the SES DKIM/MX/SPF records to clean up
    expect(okResult.recordsLeft.join("\n")).toContain("t1._domainkey.example.com");
    expect(okResult.recordsLeft.join("\n")).toContain("ses-bounce.example.com");

    // Now test SHARED-DOMAIN PROTECTION: add a second environment `staging` whose SES identity
    // IS `staging.example.com` AND a second app `admin` in `staging` that ALSO resolves to `staging.example.com`!
    const stagingDeps = await createTestPhaseDeps({ root, environment: "staging" });
    const adminDir = path.join(root, "opscrew", "apps", "admin");
    await mkdir(path.join(adminDir, "environments", "staging"), { recursive: true });
    await writeArtifact("app", path.join(adminDir, "app.yaml"), {
      schemaVersion: 1,
      dir: "admin",
    });
    const adminStagingPlan = structuredClone(stagingPlan);
    adminStagingPlan.app = { ...adminStagingPlan.app, key: "admin", name: "admin-staging" };
    await writeArtifact(
      "plan",
      path.join(adminDir, "environments", "staging", "plan.yaml"),
      adminStagingPlan,
    );

    let applyCalled = false;
    await expect(
      runAwsDestroy(stagingDeps, {
        plan: stagingPlan,
        engine: makeDestroyEngine(
          { ...outputs, ses_domain: "staging.example.com", ses_identity_managed: true },
          destroyChanges,
          () => {
            applyCalled = true;
          },
        ),
        connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/still used by another environment.*admin\/staging/i);
    expect(applyCalled).toBe(false);

    // If this environment only READS the shared identity (`ses_identity_managed: false`), destroy proceeds cleanly!
    const readerDestroy = await runAwsDestroy(stagingDeps, {
      plan: stagingPlan,
      engine: makeDestroyEngine(
        { ...outputs, ses_domain: "staging.example.com", ses_identity_managed: false },
        [
          {
            address: "aws_iam_user.ses_smtp",
            type: "aws_iam_user",
            name: "ses_smtp",
            provider: "aws",
            action: "delete",
          },
        ],
        () => {
          applyCalled = true;
        },
      ),
      connector,
      allowWorkspaceFallback: true,
    });
    expect(readerDestroy.destroyed).toBe(true);
    expect(applyCalled).toBe(true);
  });

  it("passes the Wave 2 6-dimension gate with zero secrets in HCL, state, or redacted errors (T11408)", async () => {
    const { deps } = await makeWorkspace("prod");
    const aws = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });

    // 1. Connection + Price dimension (Essentials $0.16/1k vs à-la-carte $0.10/1k, date read 2026-12-27)
    const designedSmtp = await runAwsDesign(deps, {
      facts: emailFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      setFlags: ["email.monthlyEmails=50000"],
      allowWorkspaceFallback: true,
    });
    const designedAlacarte = await runAwsDesign(deps, {
      facts: emailFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      setFlags: ["email.monthlyEmails=50000", "email.pricingPlan=a-la-carte"],
      allowWorkspaceFallback: true,
    });
    const designedApi = await runAwsDesign(deps, {
      facts: emailFacts,
      requirements: baseRequirements,
      optionId: "aws-balanced",
      setFlags: ["email.service=ses-api"],
      allowWorkspaceFallback: true,
    });
    expect(designedSmtp.plan.target.provider).toBe("aws");
    expect(designedAlacarte.plan.target.provider).toBe("aws");
    expect(designedApi.plan.target.provider).toBe("aws");
    if (
      designedSmtp.plan.target.provider !== "aws" ||
      designedAlacarte.plan.target.provider !== "aws" ||
      designedApi.plan.target.provider !== "aws"
    ) {
      throw new Error("expected aws target");
    }

    const smtpDecision = designedSmtp.plan.target.components.email;
    const alacarteDecision = designedAlacarte.plan.target.components.email;
    expect(smtpDecision?.service).toBe("ses-smtp");
    expect(alacarteDecision?.service).toBe("ses-smtp");
    expect(smtpDecision?.monthlyCostUsd ?? 0).toBeGreaterThan(
      alacarteDecision?.monthlyCostUsd ?? 0,
    );
    expect(smtpDecision?.why).toContain("2026-12-27");
    expect(
      smtpDecision?.alternatives.some(
        (a) => a.service === "ses-smtp-a-la-carte" && a.whyNot.includes("à-la-carte"),
      ),
    ).toBe(true);

    // 2. HCL + SecOps + zero-secret invariant (both ses-smtp and ses-api)
    const fakeKeyId = fakeSecret("aws-access-key-id", "gate-key");
    const fakeSecretKey = fakeSecret("aws-secret-access-key", "gate-secret");
    const fakeSmtpPass = `B${fakeSecret("aws-secret-access-key", "gate-smtp").slice(0, 43)}`;

    for (const target of [designedSmtp.plan.target, designedApi.plan.target]) {
      const files = aws.renderHcl({
        appName: "mailer",
        environment: "prod",
        target,
        domain: "example.com",
        githubRepo: "acme/mailer",
        containerPort: 3000,
        secretNames: ["SMTP_USER", "SMTP_PASS"],
      });
      const joinedHcl = files.map((f) => f.content).join("\n");
      // Zero static IAM access keys or secret literals in rendered HCL
      expect(joinedHcl).not.toContain("aws_iam_access_key");
      expect(joinedHcl).not.toContain(fakeKeyId);
      expect(joinedHcl).not.toContain(fakeSecretKey);
      expect(joinedHcl).not.toContain(fakeSmtpPass);

      const secops = evaluateAwsRenderedFilesPolicies(files);
      expect(secops.every((r) => r.passed)).toBe(true);
    }

    // SecOps fails closed if an aws_iam_access_key resource is ever injected into HCL
    const badSecops = evaluateAwsRenderedFilesPolicies([
      {
        path: "ses.tf",
        content: 'resource "aws_iam_access_key" "leak" {\n  user = "opscrew-ses"\n}\n',
      },
    ]);
    expect(
      badSecops.some((r) => !r.passed && r.policyId === "aws-no-iam-access-key-in-state"),
    ).toBe(true);

    // Redactor scrubs AWS access key IDs, secret keys, and registered SMTP passwords from error text
    const redactor = new Redactor();
    redactor.addLiteral(fakeSmtpPass, "SMTP_PASS");
    redactor.addLiteral(fakeSecretKey, "AWS_SECRET_ACCESS_KEY");
    const leaked = `SMTP failed for user=${fakeKeyId} pass=${fakeSmtpPass} secret=${fakeSecretKey}`;
    const scrubbed = redactor.redact(leaked);
    expect(scrubbed).not.toContain(fakeKeyId);
    expect(scrubbed).not.toContain(fakeSecretKey);
    expect(scrubbed).not.toContain(fakeSmtpPass);
  });
});
