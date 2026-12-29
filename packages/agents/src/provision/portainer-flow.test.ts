import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { PortainerClient } from "@opscrew/connector-portainer";
import type { ApprovalRequest } from "@opscrew/contracts";
import {
  runSwarmScaleGateTick,
  SWARM_STACK_NAMESPACE_LABEL,
  type SwarmDockerApi,
  type SwarmGateLock,
  type SwarmGatePersistedState,
  type SwarmGateStore,
} from "@opscrew/controllers";
import { ProjectStateStore, Redactor, resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { renderSwarmScalerRecipe } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { portainerPlan, portainerProject } from "../drift/__fixtures__/portainer-project";
import {
  requireValidPortainerSwarmAutoscale,
  syncPortainerSwarmScalerStack,
} from "./portainer-flow";
import { runProvision } from "./run";

const DATA_NODE_ID = "a1b2c3d4e5f6g7h8i9j0k1l2m";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makePortainerSwarmPlan(withAutoscale: boolean) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T14:03:00.000Z",
    updatedAt: "2026-10-11T15:20:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      buildContext: ".",
      dockerfile: "Dockerfile",
      memoryMb: 512,
      maxBodyMb: 100,
      env: [],
    },
    target: {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 2,
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "caddy" },
      swarm: true,
    },
    deploy: { strategy: "rolling", drainSeconds: 30 },
    processes: { workers: [], cron: [] },
    services: [],
    externalServices: [],
    ...(withAutoscale
      ? {
          scaling: {
            swarmAutoscale: {
              app: "shop",
              environment: "prod",
              billing: "kept",
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              web: {
                minCopies: 2,
                maxCopies: 5,
                triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
                allowScaleInRemoval: true,
              },
            },
          },
        }
      : {}),
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "live",
      asOf: "2026-10-11T14:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "auto", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
      www: false,
    },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
      deployTags: { enabled: false, release: false },
      imageRetention: { enabled: true, keep: 10 },
    },
    security: {
      sshAllowedCidrs: [],
      httpAllowedFrom: "edge",
      wafCustomRules: false,
      imageScan: true,
    },
    observability: { check: { enabled: true, intervalMinutes: 5 } },
    supplyChain: { sign: false },
    approvals: [],
  });
}

async function makeDeps(): Promise<{ deps: PhaseDeps; approvals: ApprovalRequest[] }> {
  const dir = await mkdtemp(`${tmpdir()}/opscrew-portainer-scaler-`);
  dirs.push(dir);
  const paths = resolveProjectPaths(dir);
  const state = new ProjectStateStore(paths.stateDir);
  const approvals: ApprovalRequest[] = [];
  const deps = {
    version: "0.2.18",
    paths,
    state,
    audit: {
      async append() {},
    },
    approvals: {
      async request(req: ApprovalRequest) {
        approvals.push(req);
        return {
          id: `apr-${approvals.length}`,
          kind: req.kind,
          title: req.title,
          approved: true,
          approver: "tester",
          decidedAt: "2026-12-29T00:00:00.000Z",
          ...(req.planHash === undefined ? {} : { planHash: req.planHash }),
        };
      },
    },
    redactor: new Redactor(),
    reporter: {
      step() {},
      info() {},
      warn() {},
      error() {},
      success() {},
    },
    clock: { now: () => new Date("2026-12-29T00:00:00.000Z") },
    env: {},
    interactive: true,
  } as unknown as PhaseDeps;
  return { deps, approvals };
}

describe("Portainer Swarm static non-Git autoscaler stack installer (T11323)", () => {
  it("installs opscrew-<app>-scaler as a static non-Git stack with typed <app>-<env>, allowDestroy, immutable Swarm config, and zero PORTAINER_API_KEY, then removes it cleanly", async () => {
    const { deps, approvals } = await makeDeps();
    const stacks: Array<{ id: number; name: string; compose: string }> = [];
    const createdConfigs: Array<{ name: string; data: string }> = [];

    const client: Pick<
      PortainerClient,
      | "listStacks"
      | "getStackFile"
      | "createSwarmStringStack"
      | "removeStack"
      | "createSwarmConfig"
      | "listSwarmConfigs"
    > = {
      async listStacks() {
        return stacks.map((s) => ({
          id: s.id,
          name: s.name,
          status: 1,
          envKeys: [],
          deploymentStatus: [],
        }));
      },
      async getStackFile(id) {
        return stacks.find((s) => s.id === id)?.compose ?? "";
      },
      async listSwarmConfigs() {
        return createdConfigs.map((c, i) => ({
          id: `cfg-${i}`,
          name: c.name,
          sha256: sha256Hex(c.data),
        }));
      },
      async createSwarmConfig(_envId, spec) {
        createdConfigs.push({ name: spec.name, data: spec.content });
      },
      async createSwarmStringStack(_envId, _swarmId, spec) {
        expect(spec.env).toEqual([]);
        expect(spec.compose).not.toContain("PORTAINER_API_KEY");
        const entry = { id: 700 + stacks.length, name: spec.name, compose: spec.compose };
        stacks.push(entry);
        return { id: entry.id, name: entry.name, status: 1, envKeys: [], deploymentStatus: [] };
      },
      async removeStack(id) {
        const idx = stacks.findIndex((s) => s.id === id);
        if (idx >= 0) stacks.splice(idx, 1);
        return "removed";
      },
    };

    const withAutoscale = makePortainerSwarmPlan(true);
    const installed = await syncPortainerSwarmScalerStack(deps, client, withAutoscale, {
      environmentId: 2,
      swarmId: "swarm-1",
      dataNodeId: DATA_NODE_ID,
      nodeCount: 2,
    });
    expect(installed.action).toBe("installed");
    expect(installed.stackName).toBe("opscrew-shop-scaler");
    expect(stacks).toHaveLength(1);
    expect(createdConfigs).toHaveLength(3); // recipe + bundled gate script + global collector script
    expect(approvals[0]).toMatchObject({
      kind: "stack-apply",
      confirmPhrase: "shop-prod",
      allowDestroy: true,
    });
    expect(approvals[0]?.details).toContain("zero PORTAINER_API_KEY");
    expect(approvals[0]?.details).toContain("/var/run/docker.sock");

    // L2: re-syncing unchanged compose is a no-op with zero extra approvals or churn
    const secondSync = await syncPortainerSwarmScalerStack(deps, client, withAutoscale, {
      environmentId: 2,
      swarmId: "swarm-1",
      dataNodeId: DATA_NODE_ID,
      nodeCount: 2,
    });
    expect(secondSync.action).toBe("noop");
    expect(approvals).toHaveLength(1);

    // B5-R2: refuses --plan-only before any mutation when alert path is absent
    const noAlert = DeployPlanSchema.parse({
      ...withAutoscale,
      observability: { check: { enabled: false } },
    });
    expect(() => requireValidPortainerSwarmAutoscale(noAlert, stacks)).toThrow(/alert path/i);
    await expect(
      syncPortainerSwarmScalerStack(deps, client, noAlert, {
        environmentId: 2,
        swarmId: "swarm-1",
        dataNodeId: DATA_NODE_ID,
        nodeCount: 2,
        planOnly: true,
      }),
    ).rejects.toThrow(/alert path/i);

    // B5-R2: refuses --plan-only when Swarm is shared with PR previews
    stacks.push({ id: 799, name: "opscrew-preview-edge", compose: "" });
    expect(() => requireValidPortainerSwarmAutoscale(withAutoscale, stacks)).toThrow(
      /pull-request previews/i,
    );
    await expect(
      syncPortainerSwarmScalerStack(deps, client, withAutoscale, {
        environmentId: 2,
        swarmId: "swarm-1",
        dataNodeId: DATA_NODE_ID,
        nodeCount: 2,
        planOnly: true,
      }),
    ).rejects.toThrow(/pull-request previews/i);
    stacks.pop();

    // Removing scaling.swarmAutoscale deletes the static stack cleanly
    const withoutAutoscale = makePortainerSwarmPlan(false);
    const removed = await syncPortainerSwarmScalerStack(deps, client, withoutAutoscale, {
      environmentId: 2,
      swarmId: "swarm-1",
      dataNodeId: DATA_NODE_ID,
      nodeCount: 2,
    });
    expect(removed.action).toBe("removed");
    expect(stacks).toHaveLength(0);
  });

  it("scale-gate yields while UpdateStatus.State is updating on the app stack and reconciles once the rolling update finishes", async () => {
    const plan = makePortainerSwarmPlan(true);
    const renderedRecipe = renderSwarmScalerRecipe(plan, {
      billing: "kept",
      monthlyTotal: 0,
      currency: "EUR",
    });

    let updateState: "updating" | "completed" = "updating";
    let replicas = 2;
    let updateCalls = 0;

    const docker: SwarmDockerApi = {
      async inspectService() {
        return {
          ID: "svc-app",
          Version: { Index: 12 },
          Spec: {
            Name: "opscrew-shop_app",
            Labels: { [SWARM_STACK_NAMESPACE_LABEL]: "opscrew-shop" },
            Mode: { Replicated: { Replicas: replicas } },
          },
          UpdateStatus: { State: updateState },
        };
      },
      async updateService(_id, _ver, spec) {
        updateCalls += 1;
        replicas = spec.Mode?.Replicated?.Replicas ?? replicas;
        return { ok: true };
      },
    };
    const lock: SwarmGateLock = {
      async tryAcquire() {
        return async () => {};
      },
    };
    let persisted: SwarmGatePersistedState = {};
    const store: SwarmGateStore = {
      async readState() {
        return structuredClone(persisted);
      },
      async writeState(next) {
        persisted = structuredClone(next);
      },
      async appendActionLog() {},
    };

    const NOW = 1_760_000_000_000;
    // Tick 1: rolling update in progress -> yields (noop, 0 Docker mutations)
    const tick1 = await runSwarmScaleGateTick({
      rawRecipe: renderedRecipe.recipeJson,
      expectedRecipeSha256: sha256Hex(renderedRecipe.recipeJson),
      docker,
      lock,
      store,
      holder: "tick-updating",
      nowMs: NOW,
      webMetrics: { cpu_percent: { value: 92, sustainedSeconds: 120 } },
    });
    expect(tick1).toMatchObject({ status: "noop", decision: { action: "noop" } });
    expect(updateCalls).toBe(0);

    // Tick 2: rolling update completed -> reconciles cleanly to 3 replicas
    updateState = "completed";
    const tick2 = await runSwarmScaleGateTick({
      rawRecipe: renderedRecipe.recipeJson,
      expectedRecipeSha256: sha256Hex(renderedRecipe.recipeJson),
      docker,
      lock,
      store,
      holder: "tick-reconcile",
      nowMs: NOW + 60_000,
      webMetrics: { cpu_percent: { value: 92, sustainedSeconds: 180 } },
    });
    expect(tick2).toMatchObject({
      status: "scaled",
      decision: { action: "scale-out", targetCopies: 3 },
    });
    expect(updateCalls).toBe(1);
    expect(replicas).toBe(3);
  });

  it("provisionPortainer --plan-only refuses via unfiltered listStacks when opscrew-preview-edge or opscrew-runner-other exists (B1-R3)", async () => {
    const base = portainerPlan({ web: { mode: "proxy", port: 8080 } });
    const autoscalePlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      observability: { check: { enabled: true, intervalMinutes: 5 } },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 5,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
        },
      },
    });

    if (base.target.provider !== "portainer") throw new Error("expected portainer target");
    const envId = base.target.environmentId;
    const sPreview = await portainerProject({ plan: autoscalePlan, swarm: true });
    sPreview.fake.stacks.push({
      Id: 901,
      Name: "opscrew-preview-edge",
      Type: 1,
      EndpointId: envId,
      Status: 1,
      Env: [],
      DeploymentStatus: [],
      owner: "user",
      file: "",
    });
    await expect(
      runProvision(sPreview.deps, {
        planOnly: true,
        services: sPreview.services,
      }),
    ).rejects.toThrow(/pull-request previews/i);

    const sRunner = await portainerProject({ plan: autoscalePlan, swarm: true });
    sRunner.fake.stacks.push({
      Id: 902,
      Name: "opscrew-runner-other",
      Type: 1,
      EndpointId: envId,
      Status: 1,
      Env: [],
      DeploymentStatus: [],
      owner: "user",
      file: "",
    });
    await expect(
      runProvision(sRunner.deps, {
        planOnly: true,
        services: sRunner.services,
      }),
    ).rejects.toThrow(/deploy runner/i);
  });
});
