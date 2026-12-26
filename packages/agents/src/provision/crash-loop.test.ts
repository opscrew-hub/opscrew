import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  type CrashLoopFacts,
  crashLoopRecipeText,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { KEPT_START_SCRIPT, RELEASE_RECORD } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { ensureDeployKey, PlanRefusedError, recordServerAddress } from "../shared";
import { readApprovedControllerHashes, recordApprovedControllerHash } from "../status/controllers";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { installedCrashLoopFacts } from "../testing/controllers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  applyCloudCrashLoop,
  buildCloudIsolationProbeCommand,
  type CloudCrashLoopContext,
  type CloudCrashLoopHost,
  cloudCrashLoopPlan,
  crashLoopApprovalDetails,
  crashLoopConfirmPhrase,
  desiredCrashLoopOf,
  hadCrashLoopController,
  parseCloudIsolationProbe,
  requireCrashLoopOnOneServer,
  requireDeployWorkflowSupportsCrashLoop,
  requireValidCrashLoopInstall,
} from "./crash-loop";
import { runProvision } from "./run";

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

    // 9. Multi-server app (extra web copies in app.servers) -> refused for single-server PR 3 controller
    const multiServerPlan = {
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
    } as unknown as DeployPlan;
    expect(() =>
      requireValidCrashLoopInstall(multiServerPlan, {
        crashLoop: policy,
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
      }),
    ).toThrow(/extra web copies.*web-2/i);
  });

  it("refuses worker copies on other servers, and only of workers that run (100, T10016)", () => {
    const plan = crashLoopCloudPlan();
    const withWorker = (worker: object) =>
      ({
        ...plan,
        processes: { ...plan.processes, workers: [{ name: "mailer", enabled: true, ...worker }] },
      }) as unknown as DeployPlan;
    expect(() => cloudCrashLoopPlan(withWorker({ servers: ["w-2"] }), cleanContext())).toThrow(
      /workers run on other servers \(w-2\).*Remove scaling\.crashLoopRollback/,
    );
    expect(() => cloudCrashLoopPlan(withWorker({}), cleanContext())).not.toThrow();
    expect(() =>
      cloudCrashLoopPlan(withWorker({ servers: ["w-2"], enabled: false }), cleanContext()),
    ).not.toThrow();
  });

  it.each([
    ["web", true],
    ["web", false],
    ["worker", true],
    ["worker", false],
  ])(
    "stops a provision with a %s copy before anything (--plan-only: %s) (100, T10016)",
    async (kind, planOnly) => {
      const base = networked(splitPlan()).plan;
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, ...(kind === "web" ? { servers: ["data"] } : {}) },
        processes: {
          ...base.processes,
          workers:
            kind === "worker"
              ? [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }]
              : base.processes.workers,
        },
        scaling: crashLoopCloudPlan().scaling,
      });
      const project = await createProject(plan);
      const handler = new ScriptedApprovalHandler(() => true);
      const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
      const reached = async () => {
        throw new Error("nothing may be reached");
      };
      await expect(
        runProvision(deps, {
          planOnly,
          services: { engine: reached, remote: () => ({ host: "server", run: reached }) },
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /^Cannot install the crash-loop rollback controller: .*\(data\).* Nothing was changed\.$/,
        ),
      });
      expect(handler.requests).toEqual([]);
    },
  );

  it("refuses install when the deploy workflow does not write .release and .controllers/start.sh yet", async () => {
    const plan = crashLoopCloudPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(wfFile, "name: deploy\njobs:\n  deploy:\n    steps: []\n", "utf8");

    await expect(requireDeployWorkflowSupportsCrashLoop(project.root, plan)).rejects.toThrow(
      /does not write \.release records and \.controllers\/start\.sh yet/i,
    );

    writeFileSync(
      wfFile,
      `name: deploy\n# writes ${RELEASE_RECORD} and ${KEPT_START_SCRIPT}\n`,
      "utf8",
    );
    await expect(
      requireDeployWorkflowSupportsCrashLoop(project.root, plan),
    ).resolves.toBeUndefined();
  });

  it("executes buildCloudIsolationProbeCommand through real sh and detects otherApps, previews, otherAppRunner, and alert path", async () => {
    const shCheck = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" });
    if (shCheck.status !== 0) return;

    const root = await tempDir("opscrew-cloud-probe-");
    const appsDir = join(root, "apps");
    const runnersDir = join(root, "runners");
    const akPath = join(root, "authorized_keys");
    mkdirSync(join(appsDir, "shop"), { recursive: true });
    mkdirSync(join(appsDir, "billing", "bin"), { recursive: true });
    writeFileSync(join(appsDir, "billing", "bin", "opscrew-preview"), "#!/bin/sh\n", "utf8");
    mkdirSync(join(runnersDir, "shop"), { recursive: true });
    mkdirSync(join(runnersDir, "other-app"), { recursive: true });
    writeFileSync(akPath, "ssh-ed25519 AAAA opscrew-check-shop\n", "utf8");

    const toPosix = (p: string) => {
      const n = p.replaceAll("\\", "/");
      return /^[A-Za-z]:\//.test(n) ? `/${n[0]?.toLowerCase()}${n.slice(2)}` : n;
    };

    const cmd = buildCloudIsolationProbeCommand("shop", {
      appsDir: toPosix(appsDir),
      runnersDir: toPosix(runnersDir),
      authorizedKeysPath: toPosix(akPath),
    });
    const run = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(parseCloudIsolationProbe(run.stdout)).toEqual({
      otherApps: ["billing"],
      sharedWithPreviews: true,
      otherAppRunner: true,
      copyKeyMisplaced: false,
      hasAlertPath: true,
    });
  });

  it("requests host-apply approval with confirmPhrase=<app>-<env>, NO allowDestroy, D4 disclosure, and every bound; refuses blanket approval without phrase and accepts exact hash + phrase", async () => {
    const plan = crashLoopCloudPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# writes ${RELEASE_RECORD} and ${KEPT_START_SCRIPT}\n`,
      "utf8",
    );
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
    // The approved recipe is recorded, so a removal committed before the next run is still seen.
    const desired = desiredCrashLoopOf(plan);
    if (desired === undefined) throw new Error("expected the desired controller");
    expect((await readApprovedControllerHashes(approvedDeps.paths))["crash-loop"]).toBe(
      sha256Hex(crashLoopRecipeText(plan.app.name, desired)),
    );
    expect(crashLoopApprovalDetails(plan).join("\n")).toContain(CRASH_LOOP_CREDENTIAL_DISCLOSURE);
  });

  it("carries deploy.healthTimeoutSeconds to the controller when the plan sets it (#621)", () => {
    const plan = crashLoopCloudPlan();
    expect(desiredCrashLoopOf(plan)).not.toHaveProperty("healthTimeoutSeconds");
    const slow = { ...plan, deploy: { ...plan.deploy, healthTimeoutSeconds: 600 } };
    expect(desiredCrashLoopOf(slow)).toMatchObject({ healthTimeoutSeconds: 600 });
  });

  it("removes an installed cloud crash-loop controller when scaling.crashLoopRollback is removed from plan.yaml", async () => {
    const plain = testPlan();
    const project = await createProject(plain);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew-rm") },
      approvalHandler: new ScriptedApprovalHandler((r) => ({
        approved: true,
        confirmation: r.confirmPhrase,
      })),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const installedFacts: CrashLoopFacts = {
      version: 1,
      script: null,
      bundle: null,
      service: null,
      timer: null,
      instances: [
        {
          app: plain.app.name,
          dropIn: { mode: "644", owner: "root", sha256: "a".repeat(64) },
          timerDropIn: null,
          recipe: { mode: "644", owner: "root", sha256: "b".repeat(64) },
          timer: { enabled: true, active: true },
          paused: false,
          disarmed: false,
        },
      ],
    };

    // The committed plan no longer has the setting either: the approved recipe says it was installed.
    expect(await hadCrashLoopController(deps)).toBe(false);
    await recordApprovedControllerHash(deps.paths, "crash-loop", "b".repeat(64));
    expect(await hadCrashLoopController(deps)).toBe(true);

    const appliedParams: Array<Record<string, unknown>> = [];
    const outcome = await applyCloudCrashLoop(deps, {
      plan: plain,
      services: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      },
      phase: "provision",
      command: "opscrew provision",
      host: {
        inspectContext: async () => cleanContext({ crashLoopFacts: installedFacts }),
        apply: async (_r, p) => {
          appliedParams.push(p.steps[0]?.params ?? {});
          return { applied: ["crash-loop"], skipped: [] };
        },
      },
    });
    expect(outcome?.applied).toBe(true);
    expect(appliedParams).toEqual([{ remove: true, apps: plain.app.name, shared: true }]);
    expect(await hadCrashLoopController(deps)).toBe(false);
  });

  it("records and clears nothing with planOnly (100, T10016)", async () => {
    const plan = crashLoopCloudPlan();
    const plain = testPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(wfFile, `name: deploy\n# ${RELEASE_RECORD} and ${KEPT_START_SCRIPT}\n`, "utf8");
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const recorded = async () => (await readApprovedControllerHashes(deps.paths))["crash-loop"];
    const run = (target: DeployPlan, crashLoopFacts: CrashLoopFacts, planOnly: boolean) =>
      applyCloudCrashLoop(deps, {
        plan: target,
        planOnly,
        services: {
          remote: (host) => ({
            host,
            run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          }),
        },
        phase: "provision",
        command: "opscrew provision",
        host: {
          inspectContext: async () => cleanContext({ crashLoopFacts }),
          apply: async () => {
            throw new Error("nothing may be applied");
          },
        },
      });
    const inPlace = installedCrashLoopFacts(cloudCrashLoopPlan(plan, cleanContext()) as HostPlan);
    const recipe = inPlace.instances[0]?.recipe?.sha256;

    // Already up to date: only a real run records it.
    await run(plan, inPlace, true);
    expect(await recorded()).toBeUndefined();
    await run(plan, inPlace, false);
    expect(await recorded()).toBe(recipe);

    // Neither a removal that is only shown nor one with nothing to remove clears it.
    await run(plain, inPlace, true);
    await run(plain, EMPTY_FACTS, true);
    expect(await recorded()).toBe(recipe);
    await run(plain, EMPTY_FACTS, false);
    expect(await recorded()).toBeUndefined();
    expect(handler.requests).toEqual([]);
  });

  it("connects only when a controller may be there, and asks nothing when it is not (100, T10016)", async () => {
    const plain = testPlan();
    const project = await createProject(plain);
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const connections: string[] = [];
    const run = (host?: CloudCrashLoopHost) =>
      applyCloudCrashLoop(deps, {
        plan: plain,
        services: {
          remote: (address) => {
            connections.push(address);
            return { host: address, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
          },
        },
        phase: "provision",
        command: "opscrew provision",
        ...(host === undefined ? {} : { host }),
      });

    expect(await run()).toBeUndefined();
    expect(connections).toEqual([]);

    // Recorded here, but no longer there: looked for once, then forgotten.
    await recordApprovedControllerHash(deps.paths, "crash-loop", "b".repeat(64));
    expect(await run({ inspectContext: async () => cleanContext() })).toBeUndefined();
    expect(connections).toHaveLength(1);
    expect(await run()).toBeUndefined();
    expect(connections).toHaveLength(1);
    expect(handler.requests).toEqual([]);
  });
});

describe("with copies on servers created on demand (100, T10017)", () => {
  it("refuses the web's and the workers'", () => {
    const only = (options: { web?: boolean; worker?: boolean }) => () => {
      const plan = withCreatedCopies(testPlan(), options);
      requireCrashLoopOnOneServer({
        ...plan,
        scaling: { ...plan.scaling, crashLoopRollback: {} as never },
      });
    };
    expect(only({ worker: false })).toThrow(/extra web copies \(web-9\)/);
    expect(only({ web: false })).toThrow(
      /workers run on other servers \(job-9\).*and from scaling\.workerAutoscale in the plan/,
    );
  });
});
