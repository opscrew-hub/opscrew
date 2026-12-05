/**
 * T6802: a plan without a web process reaching a refused path in `@opscrew/agents` (a managed-cloud
 * render) throws `OpsCrewError("INTERNAL", "A plan without a web process reached <what>.")`.
 */
import type { IacEngine, ManagedCloudProviderDefinition } from "@opscrew/contracts";
import {
  ApprovalGate,
  CostLedger,
  MemoryApprovalStore,
  MemoryAuditLog,
  OpsCrewError,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import {
  AwsTargetSchema,
  AzureTargetSchema,
  type DeployPlan,
  DeployPlanSchema,
  GcpTargetSchema,
} from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { runAwsDrift } from "./aws/operations";
import { runAzureDrift } from "./azure/operations";
import type { PhaseDeps } from "./context";
import { runGcpDrift } from "./gcp/operations";

function makeDeps(): PhaseDeps {
  const paths = resolveProjectPaths("/tmp/opscrew-no-web-test", {
    homedir: "/tmp/opscrew-no-web-home",
  });
  const audit = new MemoryAuditLog();
  return {
    paths,
    reporter: {
      info: vi.fn(),
      step: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      success: vi.fn(),
    },
    approvals: new ApprovalGate({
      handler: {
        request: async () => ({
          approved: false,
          approver: "tester",
          decidedAt: "2026-12-04T00:00:00.000Z",
        }),
      },
      store: new MemoryApprovalStore(),
      audit,
    }),
    audit,
    state: {} as PhaseDeps["state"],
    costs: new CostLedger("/tmp/opscrew-no-web-test/.opscrew/costs.jsonl"),
    runner: {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })),
    },
    fetch: vi.fn(async () => new Response("ok", { status: 200 })) as unknown as PhaseDeps["fetch"],
    env: {},
    clock: { now: () => new Date("2026-12-04T00:00:00.000Z") },
    redactor: new Redactor(),
    interactive: false,
    version: "0.2.13",
  };
}

function noWebPlanWithTarget(target: DeployPlan["target"]): DeployPlan {
  const base = DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
    app: {
      name: "worker-bot",
      healthCheck: { kind: "process" },
      dockerfile: "Dockerfile",
      buildContext: ".",
      memoryMb: 512,
      maxBodyMb: 100,
      env: [],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      image: "ubuntu-24.04",
      backups: true,
      edge: "caddy",
    },
    deploy: { strategy: "recreate", drainSeconds: 30 },
    processes: { workers: [], cron: [] },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-04T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "auto", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: { provider: "none", proxied: false },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/deploy.yml",
      branch: "main",
    },
    security: {},
    deployment: {},
  });
  return { ...base, target };
}

function fakePlugin(id: "aws" | "azure" | "gcp"): ManagedCloudProviderDefinition {
  return {
    id,
    name: id.toUpperCase(),
    kind: "managed-cloud",
    designTarget: vi.fn(),
    applyOverrides: vi.fn(),
    renderHcl: vi.fn(() => []),
    renderWorkflow: vi.fn(),
    createConnector: vi.fn(),
  } as unknown as ManagedCloudProviderDefinition;
}

const dummyEngine = {} as IacEngine;

describe("no-web plan refusal in @opscrew/agents", () => {
  it("throws INTERNAL when a plan without a web process reaches the AWS render", async () => {
    const plan = noWebPlanWithTarget(
      AwsTargetSchema.parse({
        provider: "aws",
        mode: "aws-managed",
        region: "us-east-1",
        preset: "lean",
        compute: "lightsail-containers",
        components: {
          compute: {
            service: "lightsail-containers",
            why: "Lean container",
            alternatives: [],
            monthlyCostUsd: 7,
            config: { power: "nano", scale: 1 },
          },
        },
      }),
    );
    const error = await runAwsDrift(makeDeps(), {
      plan,
      engine: dummyEngine,
      githubRepo: "acme/worker-bot",
      plugin: fakePlugin("aws"),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INTERNAL");
    expect((error as OpsCrewError).message).toBe(
      "A plan without a web process reached the AWS render.",
    );
  });

  it("throws INTERNAL when a plan without a web process reaches the Azure render", async () => {
    const plan = noWebPlanWithTarget(
      AzureTargetSchema.parse({
        provider: "azure",
        mode: "azure-managed",
        region: "westeurope",
        preset: "lean",
        compute: "container-apps",
        components: {
          compute: {
            service: "container-apps",
            why: "Lean container",
            alternatives: [],
            monthlyCostUsd: 8,
            config: { minReplicas: 0, maxReplicas: 3 },
          },
        },
      }),
    );
    const error = await runAzureDrift(makeDeps(), {
      plan,
      engine: dummyEngine,
      githubRepo: "acme/worker-bot",
      plugin: fakePlugin("azure"),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INTERNAL");
    expect((error as OpsCrewError).message).toBe(
      "A plan without a web process reached the Azure render.",
    );
  });

  it("throws INTERNAL when a plan without a web process reaches the Google Cloud render", async () => {
    const plan = noWebPlanWithTarget(
      GcpTargetSchema.parse({
        provider: "gcp",
        mode: "gcp-managed",
        region: "us-central1",
        preset: "lean",
        compute: "cloud-run",
        components: {
          compute: {
            service: "cloud-run",
            why: "Lean container",
            alternatives: [],
            monthlyCostUsd: 5,
            config: { minInstances: 0, maxInstances: 4 },
          },
        },
      }),
    );
    const error = await runGcpDrift(makeDeps(), {
      plan,
      engine: dummyEngine,
      githubRepo: "acme/worker-bot",
      plugin: fakePlugin("gcp"),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INTERNAL");
    expect((error as OpsCrewError).message).toBe(
      "A plan without a web process reached the Google Cloud render.",
    );
  });
});
