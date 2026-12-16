/**
 * T8304g: AWS, Azure and Google Cloud design refuse, before writing the plan, a PHP runtime their
 * chosen compute can't run (`requireManagedPhpTarget`).
 */
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ApprovalGate,
  CostLedger,
  MemoryApprovalStore,
  MemoryAuditLog,
  OpsCrewError,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import type { DeclaredApp, ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAwsDesign } from "./aws";
import { runAzureDesign } from "./azure";
import type { PhaseDeps } from "./context";
import { runGcpDesign } from "./gcp";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeDeps(): Promise<PhaseDeps> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-managed-php-"));
  tempDirs.push(root);
  const audit = new MemoryAuditLog();
  return {
    paths: resolveProjectPaths(root, { homedir: path.join(root, ".home") }),
    reporter: { info: vi.fn(), step: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
    approvals: new ApprovalGate({
      handler: {
        request: async () => ({
          approved: false,
          approver: "tester",
          decidedAt: "2026-12-16T00:00:00.000Z",
        }),
      },
      store: new MemoryApprovalStore(),
      audit,
    }),
    audit,
    state: {} as PhaseDeps["state"],
    costs: new CostLedger(path.join(root, ".opscrew", "costs.jsonl")),
    runner: { run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })) },
    fetch: vi.fn(async () => new Response("ok", { status: 200 })) as unknown as PhaseDeps["fetch"],
    env: {},
    clock: { now: () => new Date("2026-12-16T00:00:00.000Z") },
    redactor: new Redactor(),
    interactive: false,
    version: "0.2.18",
  };
}

function laravelFacts(): ProjectFacts {
  return {
    name: "shop",
    languages: ["php"],
    packageManager: "none",
    frameworks: [{ name: "laravel", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    port: 8080,
    runtimeVersions: {},
    envVars: [],
    services: [],
    docker: {},
    healthEndpoint: "/up",
    monorepo: false,
    appDir: ".",
    git: { owner: "acme", repo: "shop", defaultBranch: "main" },
  };
}

function requirements(provider: "aws" | "azure" | "gcp"): Requirements {
  return {
    schemaVersion: 1,
    answeredAt: "2026-12-16T00:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 200, currency: "USD" },
    provider,
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "important",
    keepExternalServices: {},
    dnsProvider: "none",
  };
}

function declared(build: NonNullable<NonNullable<DeclaredApp["app"]>["build"]>): DeclaredApp {
  return { schemaVersion: 1, app: { build } };
}

async function refusalOf(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

async function planWritten(deps: PhaseDeps): Promise<boolean> {
  return access(deps.paths.files.plan).then(
    () => true,
    () => false,
  );
}

describe("managed-cloud design refuses a PHP runtime its compute can't run (T8304g)", () => {
  it("Google Cloud: refuses a request timeout longer than Cloud Run's 10-second stop grace", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runGcpDesign(deps, {
        optionId: "gcp-balanced",
        facts: laravelFacts(),
        requirements: requirements("gcp"),
        declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 30 }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("Cloud Run on Google Cloud is not offered for this app");
    expect(error.hint).toContain("10 or less");
    expect(await planWritten(deps)).toBe(false);
  });

  it("Google Cloud: refuses a PHP runtime moved to Compute Engine by --set", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runGcpDesign(deps, {
        optionId: "gcp-balanced",
        setFlags: ["compute=compute-engine"],
        facts: laravelFacts(),
        requirements: requirements("gcp"),
        declared: declared({ phpRuntime: "frankenphp-octane" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain("compute-engine on Google Cloud is not offered for this app");
    expect(error.hint).toContain("--set compute=cloud-run");
    expect(await planWritten(deps)).toBe(false);
  });

  it("Azure: refuses an app that keeps files on Container Apps", async () => {
    const deps = await makeDeps();
    const error = await refusalOf(
      runAzureDesign(deps, {
        optionId: "azure-balanced",
        facts: { ...laravelFacts(), files: { dir: "storage" } },
        requirements: requirements("azure"),
        declared: declared({ phpRuntime: "php-fpm" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain("Container Apps on Azure is not offered for this app");
    expect(error.message).toContain("Azure Files, which OpsCrew doesn't mount yet");
    expect(await planWritten(deps)).toBe(false);
  });

  it("AWS: refuses a PHP runtime on Lightsail and accepts it on ECS Fargate within 120 seconds", async () => {
    const refused = await makeDeps();
    const error = await refusalOf(
      runAwsDesign(refused, {
        optionId: "aws-lean",
        facts: laravelFacts(),
        requirements: requirements("aws"),
        declared: declared({ phpRuntime: "php-fpm" }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(error.message).toContain(
      "lightsail-containers on AWS is not offered for this app: OpsCrew applies PHP runtime settings (app.build.phpRuntime in opscrew/declared.yaml) on AWS only on ECS Fargate",
    );
    expect(error.hint).toContain("--set compute.service=ecs-fargate");
    expect(await planWritten(refused)).toBe(false);

    const tooLong = await makeDeps();
    const timeout = await refusalOf(
      runAwsDesign(tooLong, {
        optionId: "aws-balanced",
        facts: laravelFacts(),
        requirements: requirements("aws"),
        declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 300 }),
        allowWorkspaceFallback: true,
      }),
    );
    expect(timeout.message).toContain("ECS Fargate gives a stopping container at most 120 seconds");

    const accepted = await makeDeps();
    const res = await runAwsDesign(accepted, {
      optionId: "aws-balanced",
      facts: laravelFacts(),
      requirements: requirements("aws"),
      declared: declared({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 120 }),
      allowWorkspaceFallback: true,
    });
    expect(res.target.compute).toBe("ecs-fargate");
    expect(await planWritten(accepted)).toBe(true);
  });
});
