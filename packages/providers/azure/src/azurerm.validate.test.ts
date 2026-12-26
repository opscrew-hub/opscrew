/**
 * Real OpenTofu schema validation against `hashicorp/azurerm ~> 5.0` (Feature 038, T3808).
 *
 * Skipped during offline unit test runs unless `OPSCREW_IT=1` is set (downloads the azurerm
 * provider once into `TF_PLUGIN_CACHE_DIR`). Validates Container Apps + PostgreSQL + Azure Managed
 * Redis + Key Vault + Storage, App Service + existingVnetId, and VM + Compose HCL outputs.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { applyAzureOverrides, designAzureTarget, renderAzureHcl } from "./index";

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

function sampleFacts(): ProjectFacts {
  return {
    schemaVersion: 1,
    name: "acme-az",
    language: "typescript",
    packageManager: "pnpm",
    appKind: "fullstack",
    platformExport: "none",
    port: 3000,
    healthEndpoint: "/health",
    services: [
      { kind: "postgres", confidence: "high", evidence: ["pg"] },
      { kind: "redis", confidence: "high", evidence: ["ioredis"] },
      { kind: "s3", confidence: "high", evidence: ["@aws-sdk/client-s3"] },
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
    provider: "azure",
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "important",
    domain: "app.example.com",
    dnsProvider: "cloudflare",
  } as unknown as Requirements;
}

async function runTofuValidate(files: readonly { path: string; content: string }[]) {
  const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
  const dir = await mkdtemp(path.join(baseTmp, "opscrew-azurerm-validate-"));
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

describe.skipIf(!IT_ENABLED)(
  "Azure HCL OpenTofu validation against hashicorp/azurerm (T3808)",
  () => {
    it("validates full Container Apps + Flexible Postgres + Managed Redis + Blob + Key Vault HCL", async () => {
      const { target } = designAzureTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "production-ha",
      });
      for (const fileRules of [
        undefined,
        { yours: true },
        {
          yours: false,
          left: "stshop1a2b",
        },
      ]) {
        const files = renderAzureHcl({
          appName: "acme-az",
          environment: "prod",
          target,
          domain: "app.example.com",
          dnsProvider: "cloudflare",
          dataTask: DATA_TASK,
          release: RELEASE,
          filesImage: "node@sha256:0",
          ...(fileRules === undefined ? {} : { fileRules }),
          ...(fileRules?.yours === false ? { keptBucket: fileRules.left } : {}),
          stateResources:
            fileRules?.yours === false
              ? []
              : ["azurerm_storage_management_policy.app", "terraform_data.files_since"],
          github: { owner: "acme", repo: "web", environmentName: "prod" },
          workers: [
            { name: "mailer", command: "node m.js", count: 2, single: false },
            { name: "beat", command: "node b.js", count: 1, single: true },
          ],
          jobs: [
            {
              ...{ name: "report", schedule: "0 3 * * *", start: ["node", "r.js"] },
              ...{ memoryMb: 512, timeoutSeconds: 86_400, callsApp: false },
            },
          ],
        });
        expect(files.map((file) => file.path)).toContain("processes.tf");
        const result = await runTofuValidate(files);
        expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
      }
    }, 600_000);

    it("validates App Service + existingVnetId and VM + Compose HCL", async () => {
      const base = designAzureTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "lean",
        pins: {
          existingVnetId:
            "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-core",
        },
      }).target;

      const appService = applyAzureOverrides(base, [
        "compute=app-service",
        "database.extensions=vector",
        "database.requireTls=false",
        "network.dataSubnetCidr=10.1.14.0/27",
      ]).target;
      const appServiceResult = await runTofuValidate(
        renderAzureHcl({
          appName: "acme-az",
          environment: "staging",
          target: appService,
          dataTask: DATA_TASK,
          release: RELEASE,
          filesImage: "node@sha256:0",
          github: { owner: "acme", repo: "web", environmentName: "staging" },
        }),
      );
      expect(appServiceResult.valid, JSON.stringify(appServiceResult.diagnostics, null, 2)).toBe(
        true,
      );

      const vmCompose = applyAzureOverrides(base, [
        "compute=vm-compose",
        "network.dataSubnetCidr=10.1.14.0/27",
      ]).target;
      const vmResult = await runTofuValidate(
        renderAzureHcl({
          appName: "acme-az",
          environment: "dev",
          target: vmCompose,
          dataTask: DATA_TASK,
          filesImage: "node@sha256:0",
          github: { owner: "acme", repo: "web", environmentName: "dev" },
        }),
      );
      expect(vmResult.valid, JSON.stringify(vmResult.diagnostics, null, 2)).toBe(true);
    }, 600_000);

    it("validates MySQL, and a plan from before the app had its own registry", async () => {
      const facts = {
        ...sampleFacts(),
        services: [
          { kind: "mysql", evidence: ["mysql2"] },
          { kind: "redis", evidence: ["ioredis"] },
        ],
      } as unknown as ProjectFacts;
      const { target } = designAzureTarget({ facts, requirements: sampleRequirements() });
      const before = structuredClone(target);
      delete before.components.registry;
      for (const one of [target, before]) {
        const result = await runTofuValidate(
          renderAzureHcl({
            appName: "acme-az",
            environment: "prod",
            target: one,
            github: { owner: "acme", repo: "web", environmentName: "prod" },
          }),
        );
        expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
      }
    }, 600_000);

    it("validates the domain's binding and managed certificate on Container Apps and App Service", async () => {
      const base = designAzureTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "lean",
      }).target;
      for (const sets of [
        ["compute.customDomain=true"],
        ["compute.customDomain=true", "compute.customDomainValidation=HTTP"],
        ["compute=app-service", "compute.customDomain=true"],
      ]) {
        const files = renderAzureHcl({
          appName: "acme-az",
          environment: "prod",
          target: applyAzureOverrides(base, sets).target,
          domain: "app.example.com",
          dnsProvider: "cloudflare",
          github: { owner: "acme", repo: "web", environmentName: "prod" },
        });
        expect(files.some((f) => f.path === "custom-domain.tf")).toBe(true);
        const result = await runTofuValidate(files);
        expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
      }
    }, 600_000);
  },
);
