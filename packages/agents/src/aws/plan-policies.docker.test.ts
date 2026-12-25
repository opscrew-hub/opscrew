/**
 * The first provision's policy gate on a real OpenTofu plan of every AWS compute (issue #87).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, Docker (the `floci/floci` emulator) and OpenTofu
 * (`OPSCREW_TOFU_BIN` or `tofu` on PATH). Each variant goes through `runAwsProvision` with
 * `planOnly`: the same rendered files, `tofu init`/`plan` and `@opscrew/secops` gate a first
 * provision in a new account runs, so an IAM policy OpenTofu only knows after apply is refused here
 * as it would be there.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import {
  ApprovalGate,
  CostLedger,
  MemoryApprovalStore,
  MemoryAuditLog,
  NodeCommandRunner,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import { selectEngine } from "@opscrew/iac-engine";
import { DeclaredAppSchema, type ProjectFacts, writeArtifact } from "@opscrew/plan-schema";
import { blockingPolicyFailures } from "@opscrew/secops";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PhaseDeps } from "../context";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { runAwsDesign, runAwsProvision } from "./index";

const execFileAsync = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();

const facts: ProjectFacts = {
  name: "shop-api",
  languages: ["typescript"],
  packageManager: "pnpm",
  frameworks: [{ name: "nextjs", path: "." }],
  appKind: "fullstack",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  port: 3000,
  runtimeVersions: { node: "22" },
  envVars: [],
  services: [
    { kind: "postgres", evidence: ["DATABASE_URL"], variable: "DATABASE_URL" },
    { kind: "redis", evidence: ["REDIS_URL"], variable: "REDIS_URL" },
  ],
  docker: {},
  healthEndpoint: "/api/health",
  monorepo: false,
  appDir: ".",
  git: { owner: "acme", repo: "shop", defaultBranch: "main" },
};

const processes = {
  workers: [{ name: "mailer", command: "node m.js" }],
  cron: [
    { name: "report", schedule: "@daily", command: "node r.js" },
    { name: "tick", schedule: "@hourly", route: "/api/tick" },
  ],
};

/**
 * Every compute kind, with the presets and pins that change its IAM or networking. Not
 * ec2-compose: its host reads AWS's public Ubuntu image parameter, which the emulator neither has
 * nor accepts (`/aws` names are reserved); provider-aws' plan-time test covers its policies.
 */
const VARIANTS: ReadonlyArray<{
  name: string;
  optionId: string;
  setFlags: string[];
  /** Without a database or cache, which neither Lambda nor Lightsail reaches. */
  alone?: true;
  /** What runs beside the web process. */
  processes?: unknown;
}> = [
  {
    name: "lambda-web",
    alone: true,
    optionId: "aws-lean",
    setFlags: ["compute.service=lambda-web"],
  },
  {
    name: "lightsail-containers",
    alone: true,
    optionId: "aws-lean",
    setFlags: ["compute.service=lightsail-containers"],
  },
  {
    name: "ecs-fargate lean, no NAT",
    optionId: "aws-lean",
    setFlags: ["compute.service=ecs-fargate", "pins.noNat=true"],
  },
  { name: "ecs-fargate production-ha", optionId: "aws-production-ha", setFlags: [] },
  { name: "ecs-ec2", optionId: "aws-balanced", setFlags: ["compute.service=ecs-ec2"] },
  { name: "ecs-fargate with workers and jobs", optionId: "aws-balanced", setFlags: [], processes },
  {
    name: "ecs-ec2 with workers and jobs",
    optionId: "aws-balanced",
    setFlags: ["compute.service=ecs-ec2", "compute.instanceType=t4g.xlarge"],
    processes,
  },
  {
    name: "lambda-web with a job",
    alone: true,
    optionId: "aws-lean",
    setFlags: ["compute.service=lambda-web"],
    processes: { cron: processes.cron.slice(1) },
  },
  {
    name: "lightsail-containers with a job",
    alone: true,
    optionId: "aws-lean",
    setFlags: ["compute.service=lightsail-containers"],
    processes: { cron: processes.cron.slice(1) },
  },
];

async function testDeps(
  endpoint: string,
  services: ProjectFacts["services"],
): Promise<{ deps: PhaseDeps; root: string }> {
  const root = await mkdtemp(path.join(TMP, "opscrew-aws-policies-"));
  const paths = resolveProjectPaths(root, { homedir: path.join(root, ".home") });
  const audit = new MemoryAuditLog();
  const deps: PhaseDeps = {
    paths,
    reporter: { info: vi.fn(), step: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
    approvals: new ApprovalGate({
      handler: {
        // The workflow is written before the plan; nothing else is approved.
        request: async (request) => ({
          approved: request.kind === "repo-write",
          approver: "tester",
          decidedAt: "2026-12-02T12:00:00.000Z",
        }),
      },
      store: new MemoryApprovalStore(),
      audit,
    }),
    audit,
    state: {} as PhaseDeps["state"],
    costs: new CostLedger(path.join(root, ".opscrew", "costs.jsonl")),
    runner: new NodeCommandRunner(),
    fetch: fetch as PhaseDeps["fetch"],
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_REGION: "us-east-1",
      AWS_ENDPOINT_URL: endpoint,
      TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? path.join(TMP, "tofu-plugin-cache"),
    },
    clock: { now: () => new Date("2026-12-02T12:00:00.000Z") },
    redactor: new Redactor(),
    interactive: false,
    version: "0.2.13",
  };
  await writeArtifact("architecture", paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-02T12:00:00.000Z",
    generator: { tool: "opscrew", version: "0.2.13" },
    facts: { ...facts, services },
    summary: "A Next.js app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", paths.files.requirements, {
    schemaVersion: 1,
    answeredAt: "2026-12-02T12:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 200, currency: "USD" },
    provider: "aws",
    region: "us-east",
    uptime: "standard",
    dataCriticality: "important",
    keepExternalServices: {},
    domain: "shop.example.com",
    dnsProvider: "cloudflare",
  });
  return { deps, root };
}

const connector = {
  verifyCredentials: async () => ({ ok: true, accountId: "000000000000" }),
} as unknown as ManagedCloudConnector;

describe.skipIf(!RUN)("AWS first-provision policy gate on a real OpenTofu plan (#87)", () => {
  const container = `opscrew-floci-policies-${process.pid}`;
  const endpoint = `http://127.0.0.1:${15000 + (process.pid % 500)}`;
  const roots: string[] = [];

  beforeAll(async () => {
    await execFileAsync("docker", [
      "run",
      "-d",
      "--rm",
      "--name",
      container,
      "-p",
      `${endpoint.slice("http://".length)}:4566`,
      "floci/floci:latest",
    ]);
    const deadline = Date.now() + 45_000;
    for (;;) {
      try {
        await fetch(endpoint);
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    // A new account as provision expects it: GitHub's OIDC provider exists.
    const iam = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        Action: "CreateOpenIDConnectProvider",
        Version: "2010-05-08",
        Url: "https://token.actions.githubusercontent.com",
        "ClientIDList.member.1": "sts.amazonaws.com",
      }),
    });
    expect(iam.ok).toBe(true);
  }, 120_000);

  afterAll(async () => {
    await execFileAsync("docker", ["rm", "-f", "-v", container]).catch(() => undefined);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  for (const variant of VARIANTS) {
    it(`passes ${variant.name} with no refusal`, async () => {
      const { deps, root } = await testDeps(endpoint, variant.alone ? [] : facts.services);
      roots.push(root);
      const designed = await runAwsDesign(deps, {
        optionId: variant.optionId,
        setFlags: variant.setFlags,
        ...(variant.processes === undefined
          ? {}
          : {
              declared: DeclaredAppSchema.parse({
                schemaVersion: 1,
                processes: variant.processes,
              }),
            }),
        allowWorkspaceFallback: true,
      });
      const engine = await selectEngine("tofu", {
        runner: deps.runner,
        env: deps.env,
        redactor: deps.redactor,
      });
      const result = await runAwsProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: {
          ...connector,
          // OpsCrew's function calls the app's, which Lambda has from its first image on.
          ...(variant.processes === undefined
            ? {}
            : { latestImage: async () => `repo@sha256:${"a".repeat(64)}` }),
        },
        // The app's domain is on Cloudflare: without its zone, provision stops before it plans.
        cloudflare: fakeManagedZone().managed,
        allowWorkspaceFallback: true,
        planOnly: true,
      });
      expect(result.applied).toBe(false);
      expect(blockingPolicyFailures([...result.policyResults])).toEqual([]);
      // No password or secret has a value in the plan (#540).
      const planJson = JSON.stringify(result.planSummary.planJson);
      expect(planJson.includes('"aws_scheduler_schedule"')).toBe(variant.processes !== undefined);
      expect(planJson.includes('"aws_db_instance"')).toBe(variant.alone !== true);
      expect(
        planJson.match(/"(?:password|password_wo|auth_token|secret_string)":"[^"]+"/g),
      ).toBeNull();
    }, 300_000);
  }
});
