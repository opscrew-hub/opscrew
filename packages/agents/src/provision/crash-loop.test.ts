import { join } from "node:path";
import {
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  type CrashLoopFacts,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, PlanRefusedError, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import {
  applyCloudCrashLoop,
  type CloudCrashLoopContext,
  cloudCrashLoopPlan,
  crashLoopApprovalDetails,
  crashLoopConfirmPhrase,
  requireValidCrashLoopInstall,
} from "./crash-loop";

const EMPTY_FACTS: CrashLoopFacts = {
  version: null,
  script: null,
  bundle: null,
  service: null,
  timer: null,
  instances: [],
};

function crashLoopCloudPlan(overrides: Record<string, unknown> = {}): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    scaling: {
      crashLoopRollback: {
        app: base.app.name,
        environment: "prod",
        restartThreshold: 4,
        observationWindowSeconds: 420,
        previousReleaseSource: "recorded-digest",
        ...overrides,
      },
    },
  });
}

function cleanContext(overrides: Partial<CloudCrashLoopContext> = {}): CloudCrashLoopContext {
  return {
    crashLoopFacts: EMPTY_FACTS,
    otherApps: [],
    sharedWithPreviews: false,
    otherAppRunner: false,
    copyKeyMisplaced: false,
    hasAlertPath: true,
    ...overrides,
  };
}

describe("crash-loop controller provision approval and install checks (ADR 0042 PR 3)", () => {
  it("enforces controllerInstallIssues for shared servers, previews, non-server targets, opscrew-previous-tag, and missing alert paths", () => {
    const plan = crashLoopCloudPlan();
    const policy = plan.scaling?.crashLoopRollback;
    if (policy === undefined) throw new Error("expected crashLoopRollback policy");

    // 1. Clean dedicated server with alert path -> passes
    expect(() =>
      requireValidCrashLoopInstall(plan, {
        crashLoop: policy,
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
      }),
    ).not.toThrow();

    // 2. Shared server (otherApps non-empty) -> refused
    expect(() => cloudCrashLoopPlan(plan, cleanContext({ otherApps: ["billing"] }))).toThrow(
      /shared with other app.*billing/i,
    );

    // 3. Shared with previews -> refused
    expect(() => cloudCrashLoopPlan(plan, cleanContext({ sharedWithPreviews: true }))).toThrow(
      /pull-request previews/i,
    );

    // 4. Other app's deploy runner -> refused
    expect(() => cloudCrashLoopPlan(plan, cleanContext({ otherAppRunner: true }))).toThrow(
      /another app's deploy runner/i,
    );

    // 5. Missing alert path (no 017 check key and no 046 uptime report) -> refused
    expect(() => cloudCrashLoopPlan(plan, cleanContext({ hasAlertPath: false }))).toThrow(
      /alert path/i,
    );

    // 6. Preview environment -> refused
    const previewPlan = {
      ...plan,
      environment: { name: "preview", runner: "github" as const, previews: { cap: 3 } },
    } as unknown as DeployPlan;
    expect(() =>
      requireValidCrashLoopInstall(previewPlan, {
        crashLoop: { ...policy, environment: "preview" },
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
      }),
    ).toThrow(/preview environment/i);

    // 7. Non-server target (portainer / localhost) -> refused
    const portainerPlan = {
      ...plan,
      target: { provider: "portainer" },
    } as unknown as DeployPlan;
    expect(() =>
      requireValidCrashLoopInstall(portainerPlan, {
        crashLoop: policy,
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
      }),
    ).toThrow(/only run on a cloud server.*not portainer/i);

    // 8. opscrew-previous-tag on a server target -> refused
    expect(() =>
      requireValidCrashLoopInstall(plan, {
        crashLoop: {
          ...policy,
          previousReleaseSource: "opscrew-previous-tag" as unknown as "recorded-digest",
        },
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
      }),
    ).toThrow(OpsCrewError);
  });

  it("requests host-apply approval with confirmPhrase=<app>-<env>, NO allowDestroy, D4 disclosure, and every bound; refuses blanket approval without phrase and accepts exact hash + phrase", async () => {
    const plan = crashLoopCloudPlan();
    const project = await createProject(plan);
    const expectedPhrase = crashLoopConfirmPhrase(plan);
    expect(expectedPhrase).toBe(`${plan.app.name}-prod`);

    // 1. Verify blanket approval without confirmation phrase (--yes style) is REFUSED
    const blanketRequests: ApprovalRequest[] = [];
    const blanketDeps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      approvalHandler: new ScriptedApprovalHandler((req) => {
        blanketRequests.push(req);
        // Simulate --yes: approved without typing confirmPhrase
        return { approved: true, confirmation: "" };
      }),
    });
    await ensureDeployKey(blanketDeps.paths, blanketDeps.redactor);
    await recordServerAddress(blanketDeps.paths, { ipv4: SERVER_IPV4 });

    await expect(
      applyCloudCrashLoop(blanketDeps, {
        plan,
        services: {
          remote: (host) => ({
            host,
            run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          }),
        },
        phase: "provision",
        command: "opscrew provision",
        host: {
          inspectContext: async () => cleanContext(),
          apply: async () => {
            throw new Error("apply must not run when confirmPhrase is missing");
          },
        },
      }),
    ).rejects.toBeInstanceOf(PlanRefusedError);

    expect(blanketRequests).toHaveLength(1);
    const req = blanketRequests[0];
    if (req === undefined) throw new Error("expected approval request");
    expect(req.kind).toBe("host-apply");
    expect(req.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(req.confirmPhrase).toBe(`${plan.app.name}-prod`);
    expect(req.allowDestroy).toBeUndefined();
    expect(req.details).toContain(CRASH_LOOP_CREDENTIAL_DISCLOSURE);
    expect(req.details).toContain("restartThreshold=4");
    expect(req.details).toContain("observationWindowSeconds=420s");
    expect(req.details).toContain("recorded-digest");

    // 2. Verify exact --approve <hash> + matching confirmPhrase succeeds and applies
    const appliedHashes: string[] = [];
    const approvedDeps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew-2") },
      approvalHandler: new ScriptedApprovalHandler((r) => ({
        approved: true,
        confirmation: r.confirmPhrase,
      })),
    });
    await ensureDeployKey(approvedDeps.paths, approvedDeps.redactor);
    await recordServerAddress(approvedDeps.paths, { ipv4: SERVER_IPV4 });
    const expectedPlan = cloudCrashLoopPlan(plan, cleanContext());
    if (expectedPlan === undefined) throw new Error("expected cloud crash-loop plan");
    const expectedHash = hostPlanHash(expectedPlan);

    const outcome = await applyCloudCrashLoop(approvedDeps, {
      plan,
      services: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      },
      phase: "provision",
      command: "opscrew provision",
      host: {
        inspectContext: async () => cleanContext(),
        apply: async (_r, p, opts) => {
          appliedHashes.push(opts.approvedHash);
          expect(p.steps[0]?.id).toBe("crash-loop");
          return { applied: ["crash-loop"], skipped: [] };
        },
      },
    });

    expect(outcome?.applied).toBe(true);
    expect(outcome?.hash).toBe(expectedHash);
    expect(appliedHashes).toEqual([expectedHash]);
    expect(crashLoopApprovalDetails(plan).join("\n")).toContain(CRASH_LOOP_CREDENTIAL_DISCLOSURE);
  });
});
