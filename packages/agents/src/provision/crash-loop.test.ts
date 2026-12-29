import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  type CrashLoopFacts,
  copyControlStepScripts,
  crashLoopCredentialDisclosure,
  crashLoopRecipeText,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  KEPT_START_SCRIPT,
  RELEASE_RECORD,
} from "@opscrew/iac-templates";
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
import { applyAutoscaleController } from "./autoscale";
import {
  applyCloudCrashLoop,
  applyMultiServerCrashLoop,
  buildCloudIsolationProbeCommand,
  type CloudCrashLoopContext,
  type CloudCrashLoopHost,
  cloudCrashLoopPlan,
  crashLoopApprovalDetails,
  crashLoopConfirmPhrase,
  desiredCrashLoopOf,
  hadCrashLoopController,
  parseCloudIsolationProbe,
  requireDeployWorkflowSupportsCrashLoop,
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

    // 9. Multi-server app (extra web and worker copies) -> accepted since Feature 115
    const multiServerPlan = {
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
      processes: {
        ...plan.processes,
        workers: [{ name: "mailer", enabled: true, servers: ["w-2"] }],
      },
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
    ).not.toThrow();
  });

  it("allows created copies alongside crash-loop rollback (Feature 115, FR-11509)", () => {
    const base = withCreatedCopies(testPlan());
    const policy = crashLoopCloudPlan().scaling?.crashLoopRollback;
    if (policy === undefined) throw new Error("expected crashLoopRollback policy");
    const plan = {
      ...base,
      scaling: { ...base.scaling, crashLoopRollback: policy },
    } as DeployPlan;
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
  });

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

describe("multi-server crash-loop controller provisioning (Feature 115, T11503)", () => {
  function multiServerCrashLoopPlan(): DeployPlan {
    const base = networked(splitPlan()).plan;
    const extraTarget = base.servers?.[0]?.target;
    if (extraTarget === undefined) throw new Error("expected extra server target");
    const network = base.network as NonNullable<DeployPlan["network"]>;
    const workerIp = (network.range ?? "10.200.4.0/24").replace(/\.0\/\d+$/, ".3");
    return DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["data"] },
      processes: {
        ...base.processes,
        workers: [
          {
            name: "mailer",
            command: "node mailer.js",
            source: "user",
            servers: ["worker1"],
          },
        ],
      },
      servers: [...(base.servers ?? []), { name: "worker1", target: extraTarget }],
      network: {
        ...network,
        members: [
          ...network.members,
          {
            name: "worker1",
            address: workerIp,
            port: 51820,
            publicKey: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA=",
          },
        ],
      },
      scaling: crashLoopCloudPlan().scaling,
    });
  }

  it("lists every server it may switch, what it never does (FR-11507), and D4 disclosure in approval details", () => {
    const plan = multiServerCrashLoopPlan();
    const details = crashLoopApprovalDetails(plan).join("\n");
    expect(details).toContain(crashLoopCredentialDisclosure(["data", "worker1"]));
    expect(details).toContain("servers it may switch in order=[app, data, worker1]");
    expect(details).toContain("web copies: data");
    expect(details).toContain("worker servers: worker1");
    expect(details).toContain("edge active-copies list");
    expect(details).toContain("never runs a migration or release command");
    expect(details).toContain("never changes or restores a database or volume");
    expect(details).toContain("never creates, resizes, or deletes a server");
    expect(details).toContain("never takes the last healthy copy out of the load");
    expect(details).toContain("stops halfway");

    // Single-server plans keep single-server disclosure byte-identical (SC-11504).
    const single = crashLoopApprovalDetails(crashLoopCloudPlan());
    expect(single).toHaveLength(2);
    expect(single[0]).toBe(CRASH_LOOP_CREDENTIAL_DISCLOSURE);
  });

  it("requires copy-server start.sh and settingsHash in the deploy workflow for multi-server plans", async () => {
    const plan = multiServerCrashLoopPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# writes ${RELEASE_RECORD} and ${KEPT_START_SCRIPT}\n`,
      "utf8",
    );
    await expect(requireDeployWorkflowSupportsCrashLoop(project.root, plan)).rejects.toThrow(
      /does not save \.controllers\/start\.sh and settingsHash on copy servers yet/i,
    );

    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );
    await expect(
      requireDeployWorkflowSupportsCrashLoop(project.root, plan),
    ).resolves.toBeUndefined();
  });

  it("refuses install when a kept copy server hosts another app (ADR 0042 D4)", async () => {
    const plan = multiServerCrashLoopPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    const fakeRemote = (host: string) => ({
      host,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });

    await expect(
      applyMultiServerCrashLoop(deps, {
        plan,
        services: { remote: fakeRemote },
        phase: "provision",
        command: "opscrew provision",
        host: {
          appRemote: async () => fakeRemote("app"),
          copyRemote: async (server) => fakeRemote(server),
          inspectApp: async () => cleanContext(),
          inspectCopy: async (_r, _app, server) => ({
            otherApps: server === "worker1" ? ["other-app"] : [],
            sharedWithPreviews: false,
            otherAppRunner: false,
            copyKeyMisplaced: false,
            hasAlertPath: false,
          }),
          apply: async () => {
            throw new Error("must not apply");
          },
        },
      }),
    ).rejects.toThrow(/shared with other app.*other-app/i);
    expect(handler.requests).toEqual([]);
  });

  it("installs copy-control v8 on web and worker copies and multi-server crash-loop v9 on app, and skips single-server applyCloudCrashLoop", async () => {
    const plan = multiServerCrashLoopPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );

    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => {
        requests.push(r);
        return { approved: true, confirmation: r.confirmPhrase };
      }),
    });

    // applyCloudCrashLoop is a no-op for multi-server plans.
    expect(
      await applyCloudCrashLoop(deps, {
        plan,
        services: {
          remote: () => {
            throw new Error("should not connect");
          },
        },
        phase: "provision",
        command: "opscrew provision",
      }),
    ).toBeUndefined();

    const appliedSteps: Array<{ host: string; id: string; params: Record<string, unknown> }> = [];
    const fakeRemote = (host: string) => ({
      host,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    });
    const copyKeySha = sha256Hex("ssh-ed25519 AAAA copy-key");
    const dataIp = plan.network?.members.find((m) => m.name === "data")?.address ?? "";
    const workerIp = plan.network?.members.find((m) => m.name === "worker1")?.address ?? "";
    const outcomes = await applyMultiServerCrashLoop(deps, {
      plan,
      services: { remote: fakeRemote },
      phase: "provision",
      command: "opscrew provision",
      serverReach: [
        { name: "data", host: dataIp, knownHosts: `${dataIp} ssh-ed25519 AAAA_DATA\n` },
        {
          name: "worker1",
          host: workerIp,
          knownHosts: `${workerIp} ssh-ed25519 AAAA_WORKER1\n`,
        },
      ],
      host: {
        appRemote: async () => fakeRemote("app"),
        copyRemote: async (server) => fakeRemote(server),
        inspectApp: async () => cleanContext(),
        inspectCopy: async () => ({
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: false,
        }),
        ensureCopyKey: async () => ({
          publicKey: "ssh-ed25519 AAAA copy-key",
          sha256: copyKeySha,
        }),
        apply: async (r, p) => {
          for (const step of p.steps) {
            appliedSteps.push({ host: r.host, id: step.id, params: step.params });
          }
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    expect(outcomes).toHaveLength(3);
    expect(appliedSteps.map((s) => `${s.host}:${s.id}`)).toEqual([
      "data:copy-control",
      "worker1:copy-control",
      "app:crash-loop",
    ]);
    // Both kept copies get rollback: true; worker-only copy gets least-privilege workers list.
    expect(appliedSteps[0]?.params.rollback).toBe(true);
    expect(appliedSteps[0]?.params.workers).toBeUndefined();
    expect(appliedSteps[1]?.params.rollback).toBe(true);
    expect(appliedSteps[1]?.params.workers).toBe("mailer");
    // App crash-loop approval requires typed <app>-<env>, NO allowDestroy, and lists servers + FR-11507.
    const appReq = requests.at(-1);
    expect(appReq?.confirmPhrase).toBe(`${plan.app.name}-prod`);
    expect(appReq?.allowDestroy).toBeUndefined();
    expect(appReq?.details).toContain("servers it may switch in order=[app, data, worker1]");
    expect(appReq?.details).toContain("never runs a migration or release command");
    // Approved controller recipe hash recorded locally.
    expect((await readApprovedControllerHashes(deps.paths))["crash-loop"]).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("settles an already-installed multi-server crash-loop plan with pinned hostKeys to in-place with zero approvals (B2)", async () => {
    const plan = multiServerCrashLoopPlan();
    const project = await createProject(plan);
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );

    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => {
        requests.push(r);
        return { approved: true, confirmation: r.confirmPhrase };
      }),
    });

    const inPlaceRemote = (host: string) => ({
      host,
      run: async (cmd: string) => {
        if (cmd.includes("opscrew-host: privilege"))
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        return { exitCode: 0, stdout: "state=in-place\n", stderr: "" };
      },
    });
    const copyKeySha = sha256Hex("ssh-ed25519 AAAA copy-key");
    const dataIp = plan.network?.members.find((m) => m.name === "data")?.address ?? "";
    const workerIp = plan.network?.members.find((m) => m.name === "worker1")?.address ?? "";

    const outcomes = await applyMultiServerCrashLoop(deps, {
      plan,
      services: { remote: inPlaceRemote },
      phase: "provision",
      command: "opscrew provision",
      serverReach: [
        { name: "data", host: dataIp, knownHosts: `${dataIp} ssh-ed25519 AAAA_DATA\n` },
        {
          name: "worker1",
          host: workerIp,
          knownHosts: `${workerIp} ssh-ed25519 AAAA_WORKER1\n`,
        },
      ],
      host: {
        appRemote: async () => inPlaceRemote("app"),
        copyRemote: async (server) => inPlaceRemote(server),
        inspectApp: async () => cleanContext(),
        inspectCopy: async () => ({
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: false,
        }),
        ensureCopyKey: async () => ({
          publicKey: "ssh-ed25519 AAAA copy-key",
          sha256: copyKeySha,
        }),
        apply: async () => {
          throw new Error("must not apply when every step settled to in-place");
        },
      },
    });

    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((o) => o.applied === false)).toBe(true);
    expect(requests).toEqual([]);
  });

  it("removes copy-control keys from copy servers when scaling.crashLoopRollback is removed without autoscale (B4)", async () => {
    const installedPlan = multiServerCrashLoopPlan();
    const removedPlan = DeployPlanSchema.parse({
      ...installedPlan,
      scaling: undefined,
    });
    const project = await createProject(removedPlan);
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => {
        requests.push(r);
        return { approved: true, confirmation: r.confirmPhrase };
      }),
    });

    const appliedSteps: Array<{ host: string; id: string; params: Record<string, unknown> }> = [];
    const copyRemote = (host: string) => ({
      host,
      run: async () => ({
        exitCode: 0,
        stdout: `copy_keys:read\ncopy_key:${removedPlan.app.name}\n`,
        stderr: "",
      }),
    });
    const appRemote = {
      host: "app",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };

    const copyKeySha = sha256Hex("ssh-ed25519 AAAA copy-key");
    const installedHostPlan = cloudCrashLoopPlan(installedPlan, cleanContext(), {
      copyKeySha256: copyKeySha,
    });
    if (installedHostPlan === undefined) throw new Error("expected installed host plan");
    const outcomes = await applyMultiServerCrashLoop(deps, {
      plan: removedPlan,
      services: { remote: copyRemote },
      phase: "provision",
      command: "opscrew provision",
      hadCrashLoop: true,
      host: {
        appRemote: async () => appRemote,
        copyRemote: async (server) => copyRemote(server),
        inspectApp: async () =>
          cleanContext({
            crashLoopFacts: installedCrashLoopFacts(installedHostPlan),
          }),
        apply: async (r, p) => {
          for (const step of p.steps) {
            appliedSteps.push({ host: r.host, id: step.id, params: step.params });
          }
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    expect(outcomes).toHaveLength(3);
    expect(appliedSteps.map((s) => `${s.host}:${s.id}:${String(s.params.remove)}`)).toEqual([
      "app:crash-loop:true",
      "data:copy-control:true",
      "worker1:copy-control:true",
    ]);
  });

  it("passes non-default sshPort from serverReach knownHosts into copiesJson (L2)", async () => {
    const ownPlan = multiServerCrashLoopPlan();
    const project = await createProject(ownPlan);
    const wfFile = join(project.root, ownPlan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => ({
        approved: true,
        confirmation: r.confirmPhrase,
      })),
    });

    const appliedSteps: Array<{ host: string; id: string; params: Record<string, unknown> }> = [];
    const fakeRemote = (host: string) => ({
      host,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    });
    const copyKeySha = sha256Hex("ssh-ed25519 AAAA copy-key");
    const dataIp = ownPlan.network?.members.find((m) => m.name === "data")?.address ?? "";

    await applyMultiServerCrashLoop(deps, {
      plan: ownPlan,
      services: { remote: fakeRemote },
      phase: "provision",
      command: "opscrew provision",
      serverReach: [
        { name: "data", host: dataIp, knownHosts: `[${dataIp}]:2222 ssh-ed25519 AAAA_DATA\n` },
      ],
      host: {
        appRemote: async () => fakeRemote("app"),
        copyRemote: async (server) => fakeRemote(server),
        inspectApp: async () => cleanContext(),
        inspectCopy: async () => ({
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: false,
        }),
        ensureCopyKey: async () => ({
          publicKey: "ssh-ed25519 AAAA copy-key",
          sha256: copyKeySha,
        }),
        apply: async (r, p) => {
          for (const step of p.steps) {
            appliedSteps.push({ host: r.host, id: step.id, params: step.params });
          }
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    const appStep = appliedSteps.find((s) => s.host === "app" && s.id === "crash-loop");
    const copies = JSON.parse(String(appStep?.params.copiesJson ?? "[]")) as Array<{
      name: string;
      sshPort: number;
    }>;
    expect(copies.find((c) => c.name === "data")?.sshPort).toBe(2222);
    expect(copies.find((c) => c.name === "worker1")?.sshPort).toBe(22);
  });

  it("produces identical copy-control plans for autoscale and crash-loop on a kept web copy with workerAutoscale behind a provider LB (Round-2 B1)", async () => {
    const base = multiServerCrashLoopPlan();
    const providerLbPlan = DeployPlanSchema.parse({
      ...base,
      dns: {
        ...base.dns,
        provider: "cloudflare",
        domain: "shop.example.com",
        proxied: true,
      },
      app: {
        ...base.app,
        servers: ["worker1"],
      },
      cost: {
        ...base.cost,
        monthly: {
          amount: Number(((base.cost?.monthly.amount ?? 0) + 7).toFixed(2)),
          currency: base.cost?.monthly.currency ?? "EUR",
        },
        breakdown: [
          ...(base.cost?.breakdown ?? []),
          { item: "Server worker1 (cx22 in fsn1)", monthly: { amount: 7, currency: "EUR" } },
        ],
      },
      processes: {
        ...base.processes,
        workers: [
          {
            source: "user",
            name: "mailer",
            command: "node worker.js",
            count: 1,
            servers: ["worker1"],
          },
        ],
      },
      scaling: {
        loadBalancer: {
          kind: "provider",
          healthCheckIntervalSeconds: 10,
        },
        workerAutoscale: {
          monthlyBudgetCap: { amount: 25, currency: "EUR" },
          workers: [
            {
              worker: "mailer",
              copies: ["worker1"],
              minCopies: 1,
              maxCopies: 2,
              backlog: {
                command: 'node queue.js --size "$QUEUE"',
                unit: "jobs",
                scaleOutAbove: 100,
                scaleInBelow: 10,
              },
              monthlyShare: { amount: 10, currency: "EUR" },
              allowScaleInRemoval: false,
            },
          ],
        },
        crashLoopRollback: base.scaling?.crashLoopRollback,
      },
    });
    const project = await createProject(providerLbPlan);
    const wfFile = join(project.root, providerLbPlan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: deploy\n# ${RELEASE_RECORD} ${KEPT_START_SCRIPT} ${ACTIVE_COPIES_NOTICE_PREFIX} ${ACTIVE_WORKERS_NOTICE_PREFIX} opscrew-copy-start.sh settingsHash\n`,
      "utf8",
    );

    const copyKey = {
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForProviderLbGateTest1234567890",
      sha256: sha256Hex(
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForProviderLbGateTest1234567890",
      ),
    };
    const workerIp =
      providerLbPlan.network?.members.find((m) => m.name === "worker1")?.address ?? "";
    const autoscalePlans: HostPlan[] = [];
    const crashLoopPlans: HostPlan[] = [];

    const deps1 = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => ({
        approved: true,
        confirmation: r.confirmPhrase,
      })),
    });
    const changeRemote = (host: string) => ({
      host,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    });

    await applyAutoscaleController(deps1, {
      plan: providerLbPlan,
      services: { remote: changeRemote },
      phase: "provision",
      command: "opscrew provision",
      deferLeftCopyKeys: true,
      serverReach: [
        { name: "worker1", host: workerIp, knownHosts: `${workerIp} ssh-ed25519 AAAA_W1\n` },
      ],
      host: {
        appRemote: async () => changeRemote("app"),
        copyRemote: async (server) => changeRemote(server),
        inspectApp: async () => ({
          autoscaleFacts: undefined,
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: true,
        }),
        inspectCopy: async () => ({
          autoscaleFacts: undefined,
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: false,
        }),
        ensureCopyKey: async () => copyKey,
        apply: async (r, p) => {
          if (r.host === "worker1") autoscalePlans.push(p);
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    // Now run crash-loop where `worker1` already has the copy-control script installed by autoscale.
    const installedCopyStep = autoscalePlans[0]?.steps[0];
    expect(installedCopyStep?.params).toMatchObject({
      workers: "mailer",
      gate: true,
      rollback: true,
    });
    expect(installedCopyStep?.params.selfStartJson).toBeUndefined();
    const installedScripts =
      installedCopyStep === undefined ? undefined : copyControlStepScripts(installedCopyStep);
    expect(installedScripts?.apply).not.toContain('"$SS_GATE_OUT"');

    const crashLoopRequests: ApprovalRequest[] = [];
    const deps2 = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => {
        crashLoopRequests.push(r);
        return { approved: true, confirmation: r.confirmPhrase };
      }),
    });
    const settledCopyRemote = (host: string) => ({
      host,
      run: async (cmd: string) => {
        if (cmd.includes("opscrew-host: privilege")) {
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        }
        // Only settle to in-place if the script SHA-256 matches what autoscale installed!
        const expectedSha = String(installedCopyStep?.params.scriptSha256 ?? "");
        if (host === "worker1" && cmd.includes(expectedSha)) {
          return { exitCode: 0, stdout: "state=in-place\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "state=change\n", stderr: "" };
      },
    });

    await applyMultiServerCrashLoop(deps2, {
      plan: providerLbPlan,
      services: { remote: settledCopyRemote },
      phase: "provision",
      command: "opscrew provision",
      serverReach: [
        { name: "worker1", host: workerIp, knownHosts: `${workerIp} ssh-ed25519 AAAA_W1\n` },
      ],
      host: {
        appRemote: async () => changeRemote("app"),
        copyRemote: async (server) => settledCopyRemote(server),
        inspectApp: async () => cleanContext(),
        inspectCopy: async () => ({
          otherApps: [],
          sharedWithPreviews: false,
          otherAppRunner: false,
          copyKeyMisplaced: false,
          hasAlertPath: false,
        }),
        ensureCopyKey: async () => copyKey,
        apply: async (_r, p) => {
          crashLoopPlans.push(p);
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    // `worker1` settled to in-place (zero copy-control apply, zero approval for `worker1`); only `app` applied.
    expect(crashLoopPlans.map((p) => p.steps[0]?.id)).toEqual(["crash-loop"]);
    expect(crashLoopRequests).toHaveLength(1);
    expect(crashLoopRequests[0]?.confirmPhrase).toBe(`${providerLbPlan.app.name}-prod`);
  });

  it("removes copy-control keys from remaining plan.servers when the last kept copy is removed (Round-2 L1)", async () => {
    const base = multiServerCrashLoopPlan();
    // Remove all kept copies from app.servers and worker servers, while `data` (running postgres) remains in plan.servers.
    const scaledDownPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: undefined },
      servers: (base.servers ?? []).filter((s) => s.name === "data"),
      network:
        base.network === undefined
          ? undefined
          : {
              ...base.network,
              members: base.network.members.filter((m) => m.name === "app" || m.name === "data"),
            },
      processes: undefined,
      scaling: undefined,
    });
    const project = await createProject(scaledDownPlan);
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((r) => ({
        approved: true,
        confirmation: r.confirmPhrase,
      })),
    });

    const appliedSteps: Array<{ host: string; id: string; remove: unknown }> = [];
    const copyRemote = (host: string) => ({
      host,
      run: async () => ({
        exitCode: 0,
        stdout: `copy_keys:read\ncopy_key:${scaledDownPlan.app.name}\n`,
        stderr: "",
      }),
    });

    const outcomes = await applyMultiServerCrashLoop(deps, {
      plan: scaledDownPlan,
      services: { remote: copyRemote },
      phase: "provision",
      command: "opscrew provision",
      hadCrashLoop: true,
      host: {
        copyRemote: async (server) => copyRemote(server),
        apply: async (r, p) => {
          for (const step of p.steps) {
            appliedSteps.push({ host: r.host, id: step.id, remove: step.params.remove });
          }
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });

    expect(outcomes).toHaveLength(1);
    expect(appliedSteps).toEqual([{ host: "data", id: "copy-control", remove: true }]);
  });
});
