/**
 * Real OpenTofu schema validation against `hashicorp/google ~> 8.0` (Feature 039, T3908).
 * Skipped during offline unit tests unless `OPSCREW_IT=1` is set.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { applyGcpOverrides, designGcpTarget, renderGcpHcl } from "./index";

const execFileAsync = promisify(execFile);
const IT_ENABLED = process.env.OPSCREW_IT === "1";
const TOFU_BIN = process.env.OPSCREW_TOFU_BIN || "tofu";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function sampleFacts(dbKind: "postgres" | "mysql" = "postgres"): ProjectFacts {
  return {
    schemaVersion: 1,
    name: "acme-gcp",
    language: "typescript",
    packageManager: "pnpm",
    appKind: "fullstack",
    platformExport: "none",
    port: 3000,
    healthEndpoint: "/health",
    services: [
      { kind: dbKind, confidence: "high", evidence: [dbKind] },
      { kind: "redis", confidence: "high", evidence: ["ioredis"] },
      { kind: "queue", confidence: "high", evidence: ["bullmq"] },
    ],
    envVars: [],
    hasDockerfile: true,
    hasDockerignore: true,
    warnings: [],
  } as unknown as ProjectFacts;
}

function sampleRequirements(): Requirements {
  return {
    schemaVersion: 1,
    expectedMonthlyUsers: "10k-100k",
    budgetMonthly: { amount: 250, currency: "USD" },
    provider: "gcp",
    region: "us-east",
    uptime: "standard",
    dataCriticality: "important",
    domain: "app.example.com",
    dnsProvider: "cloudflare",
  } as unknown as Requirements;
}

async function runTofuValidate(files: readonly { path: string; content: string }[]) {
  const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
  const dir = await mkdtemp(path.join(baseTmp, "opscrew-google-validate-"));
  tempDirs.push(dir);
  for (const file of files) {
    await writeFile(path.join(dir, file.path), file.content, "utf8");
  }
  await execFileAsync(TOFU_BIN, ["init", "-backend=false", "-no-color"], {
    cwd: dir,
    timeout: 480_000,
    env: process.env,
  });
  try {
    const { stdout } = await execFileAsync(TOFU_BIN, ["validate", "-json", "-no-color"], {
      cwd: dir,
      timeout: 120_000,
      env: process.env,
    });
    return JSON.parse(stdout) as { valid: boolean; diagnostics: unknown[] };
  } catch (err) {
    const out = (err as { stdout?: string }).stdout;
    if (typeof out === "string" && out.trim().startsWith("{")) {
      return JSON.parse(out) as { valid: boolean; diagnostics: unknown[] };
    }
    throw err;
  }
}

interface PlanJson {
  resource_changes: { address: string; change: { actions: string[]; after: unknown } }[];
  output_changes: Record<string, { after?: unknown }>;
}

/** The plan of `files` as JSON, on a state that holds `held`; nothing reaches Google Cloud. */
async function tofuPlan(
  files: readonly { path: string; content: string }[],
  held: readonly { type: string; name: string; key?: string; id: string }[],
): Promise<PlanJson> {
  const dir = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "opscrew-gp-"));
  tempDirs.push(dir);
  for (const file of files) await writeFile(path.join(dir, file.path), file.content, "utf8");
  const instances = (one: { key?: string; id: string }) => [
    {
      ...(one.key === undefined ? {} : { index_key: one.key }),
      schema_version: 0,
      attributes: { id: one.id },
    },
  ];
  const state = {
    version: 4,
    terraform_version: "1.11.0",
    serial: 1,
    lineage: "00000000-0000-0000-0000-000000000000",
    outputs: {},
    resources: held.map((one) => ({
      mode: "managed",
      type: one.type,
      name: one.name,
      provider: 'provider["registry.opentofu.org/hashicorp/google"]',
      instances: instances(one),
    })),
  };
  await writeFile(path.join(dir, "terraform.tfstate"), JSON.stringify(state), "utf8");
  const env = {
    ...process.env,
    GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic",
    TF_VAR_project_id: "acme-dev-1234",
  };
  const tofu = (...args: string[]) =>
    execFileAsync(TOFU_BIN, args, { cwd: dir, timeout: 480_000, env, maxBuffer: 64 * 1024 * 1024 });
  await tofu("init", "-no-color");
  await tofu("plan", "-refresh=false", "-no-color", "-out=plan.tfplan");
  return JSON.parse((await tofu("show", "-json", "plan.tfplan")).stdout) as PlanJson;
}

describe.skipIf(!IT_ENABLED)("what a plan on Google Cloud does (#540)", () => {
  it("deletes nothing an earlier OpsCrew made, and has no value of the app in it", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "balanced",
    });
    const secret = "projects/acme-dev-1234/secrets/DATABASE_URL";
    const held = [
      { type: "google_secret_manager_secret", name: "app", key: "DATABASE_URL", id: secret },
      {
        type: "google_secret_manager_secret_iam_member",
        name: "runtime_accessor",
        key: "DATABASE_URL",
        id: `${secret}/roles/secretmanager.secretAccessor/x`,
      },
      {
        type: "google_memorystore_instance",
        name: "app",
        id: "projects/acme-dev-1234/locations/us-central1/instances/valkey-shop",
      },
    ];
    const files = renderGcpHcl({
      appName: "shop",
      environment: "prod",
      target,
      domain: "app.example.com",
      secretNames: ["DATABASE_URL"],
      stateResources: held.map(
        ({ type, name, key }) => `${type}.${name}${key === undefined ? "" : `["${key}"]`}`,
      ),
      github: { owner: "acme", repo: "web", environmentName: "prod" },
    });
    const plan = await tofuPlan(files, held);
    const done = plan.resource_changes.map(({ address, change }) => [address, ...change.actions]);
    expect(done.filter(([, action]) => action !== "create")).toEqual([
      ["google_memorystore_instance.app", "forget"],
      ['google_secret_manager_secret.app["DATABASE_URL"]', "forget"],
      ['google_secret_manager_secret_iam_member.runtime_accessor["DATABASE_URL"]', "forget"],
    ]);
    // OpsCrew makes the app's database user after the apply: its name is known, no password is.
    expect(plan.output_changes.database_user?.after).toBe("opscrew");
    const passwords: string[] = [];
    JSON.stringify(plan.resource_changes, (key, value: unknown) => {
      if (/password|secret_data/.test(key) && typeof value === "string") passwords.push(key);
      return value;
    });
    expect(passwords).toEqual([]);
  }, 600_000);
});

describe.skipIf(!IT_ENABLED)("GCP HCL OpenTofu validation against hashicorp/google (T3908)", () => {
  it("validates full Cloud Run v2 + Artifact Registry + Secrets + Cloud SQL Postgres + Memorystore Valkey + PSC + Global ALB HCL, and what an earlier OpsCrew made", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "production-ha",
    });
    const files = renderGcpHcl({
      appName: "acme-gcp",
      environment: "prod",
      target,
      domain: "app.example.com",
      dnsProvider: "cloudflare",
      secretNames: ["APP_SECRET", "DATABASE_URL"],
      appEnv: { APP_ENV: "prod" },
      stateResources: [
        'google_secret_manager_secret.app["APP_SECRET"]',
        'google_secret_manager_secret_iam_member.runtime_accessor["APP_SECRET"]',
        "google_memorystore_instance.app",
      ],
      github: { owner: "acme", repo: "web", environmentName: "prod" },
    });
    const result = await runTofuValidate(files);
    expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
  }, 600_000);

  it("validates Compute Engine + Compose + Caddy + IAP + instance-scoped IAM + existingVpcId + MySQL + branch-mode WIF HCL", async () => {
    const base = designGcpTarget({
      facts: sampleFacts("mysql"),
      requirements: sampleRequirements(),
      preset: "lean",
      pins: {
        projectId: "acme-dev-1234",
        existingVpcId: "projects/acme-dev-1234/global/networks/shared-vpc",
      },
    }).target;
    const gce = applyGcpOverrides(base, ["compute=compute-engine"]).target;
    const result = await runTofuValidate(
      renderGcpHcl({
        appName: "acme-gcp",
        environment: "dev",
        target: gce,
        domain: "dev.example.com",
        secretNames: ["DATABASE_URL"],
        github: { owner: "acme", repo: "web", branch: "main" },
      }),
    );
    expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
  }, 600_000);
});
