import { join } from "node:path";
import { type CrashLoopFacts, hostPlanHash, planCrashLoopRearm } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { gitRemote } from "./__fixtures__/versions";
import { type RollbackGitHubApi, rollback } from "./index";

function fakeGitHub(vars: Record<string, string> = {}): RollbackGitHubApi {
  const store = new Map(Object.entries(vars));
  return {
    getRepo: async () => ({ defaultBranch: "main" }),
    getRepoVariable: async (_o: string, _r: string, name: string) => store.get(name),
    setRepoVariable: async (_o: string, _r: string, name: string, value: string) => {
      store.set(name, value);
    },
    deleteRepoVariable: async (_o: string, _r: string, name: string) => {
      store.delete(name);
    },
    listWorkflowRuns: async () => [],
    dispatchWorkflow: async () => {},
    getWorkflowRun: async () => {
      throw new Error("unexpected getWorkflowRun");
    },
    listPackageVersions: async () => [],
    getImageDigest: async () => undefined,
  } as unknown as RollbackGitHubApi;
}

const PAUSED_AND_DISARMED_FACTS: CrashLoopFacts = {
  version: 1,
  script: null,
  bundle: null,
  service: null,
  timer: null,
  instances: [
    {
      app: "shop",
      dropIn: null,
      timerDropIn: null,
      recipe: null,
      timer: { enabled: true, active: true },
      paused: true,
      disarmed: true,
    },
  ],
};

describe("opscrew rollback --resume crash-loop controller re-arming (ADR 0042 D7)", () => {
  it("clears .controllers/paused and re-arms the controller via hash-approved host plan with NO confirmPhrase and NO allowDestroy", async () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop" },
      scaling: {
        crashLoopRollback: {
          app: "shop",
          environment: "prod",
          restartThreshold: 3,
          observationWindowSeconds: 300,
          previousReleaseSource: "recorded-digest",
        },
      },
    });
    const project = await createProject(plan);
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler((req) => {
        requests.push(req);
        return true;
      }),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const appliedSteps: Array<{ id: string; params: Record<string, unknown>; hash: string }> = [];
    const expectedHash = hostPlanHash(
      planCrashLoopRearm({ app: "shop", facts: PAUSED_AND_DISARMED_FACTS }),
    );

    const result = await rollback(deps, {
      resume: true,
      services: {
        github: fakeGitHub(), // No GitHub OPSCREW_DEPLOY_PAUSED variable — only on-server crash-loop pause!
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        crashLoopHost: {
          inspect: async () => PAUSED_AND_DISARMED_FACTS,
          apply: async (_r, p, opts) => {
            const step = p.steps[0];
            if (step === undefined) throw new Error("expected crash-loop rearm step");
            appliedSteps.push({
              id: step.id,
              params: step.params,
              hash: opts.approvedHash,
            });
            return { applied: ["crash-loop"], skipped: [] };
          },
        },
      },
    });

    expect(result).toEqual({
      kind: "resumed",
      wasPaused: true,
      rearmedController: true,
    });
    expect(appliedSteps).toEqual([
      {
        id: "crash-loop",
        params: { rearm: true, app: "shop" },
        hash: expectedHash,
      },
    ]);

    // ADR 0042 D7: hash-approved host plan, NO typed phrase, NO allowDestroy!
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "host-apply",
      planHash: expectedHash,
    });
    expect(requests[0]?.confirmPhrase).toBeUndefined();
    expect(requests[0]?.allowDestroy).toBeUndefined();
  });

  it("still clears .controllers/paused via probe even after scaling.crashLoopRollback is removed from plan.yaml", async () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop" },
    });
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew-removed") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const appliedSteps: string[] = [];
    const result = await rollback(deps, {
      resume: true,
      services: {
        github: fakeGitHub(),
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "paused:yes disarmed:no\n", stderr: "" }),
        }),
        crashLoopHost: {
          apply: async (_r, p) => {
            appliedSteps.push(p.steps[0]?.id ?? "");
            return { applied: ["crash-loop"], skipped: [] };
          },
        },
      },
    });
    expect(result).toEqual({
      kind: "resumed",
      wasPaused: true,
      rearmedController: true,
    });
    expect(appliedSteps).toEqual(["crash-loop"]);
  });
});
