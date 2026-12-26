import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AUTOSCALE_CREDENTIAL_DISCLOSURE,
  AUTOSCALE_V1_NO_SAVINGS_NOTICE,
  type AutoscaleFacts,
  autoscaleRecipeText,
  copyControlPublicKeySha256,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { ACTIVE_COPIES_NOTICE_PREFIX, KEPT_START_SCRIPT } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { autoscaleDesignLines } from "../design/scaling";
import {
  clearApprovedControllerHash,
  readApprovedControllerHashes,
  recordApprovedControllerHash,
} from "../status/controllers";
import { createProject, createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { installedAutoscaleFacts } from "../testing/controllers";
import {
  type AutoscaleServerContext,
  applyAutoscaleController,
  autoscaleApprovalDetails,
  autoscaleConfirmPhrase,
  autoscalePricingOf,
  desiredAutoscaleOf,
  hadAutoscaleController,
  knownHostLineForAddress,
  requireDeployWorkflowSupportsAutoscale,
  requireValidAutoscaleInstall,
} from "./autoscale";
import type { LaterPlan } from "./types";

const PUB_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey opscrew-copy-control:shop";
const PUB_KEY_SHA = copyControlPublicKeySha256(PUB_KEY);
const HOST_KEY_LINE = "203.0.113.12 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestWeb2HostKey";

const EMPTY_AUTOSCALE_FACTS: AutoscaleFacts = {
  version: null,
  script: null,
  bundle: null,
  service: null,
  timer: null,
  instances: [],
};

const NOOP_REMOTE: RemoteExec = {
  host: "10.200.4.1",
  run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
};

function autoscalePlan(
  overrides: {
    allowScaleInRemoval?: boolean;
    monthlyBudgetCap?: { amount: number; currency: "EUR" | "USD" };
    billing?: "kept" | "per-copy";
    triggers?: Array<{
      metric: "cpu_percent" | "memory_percent";
      scaleOutAbove: number;
      scaleInBelow: number;
      sustainedSeconds: number;
    }>;
  } = {},
): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      servers: ["web-2"],
    },
    servers: [
      {
        name: "web-2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"A".repeat(42)}A=` },
        { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: `${"B".repeat(42)}A=` },
      ],
    },
    cost: {
      monthly: { amount: 9.02, currency: "EUR" },
      source: "static",
      pricesIncludeVat: false,
      asOf: "2026-10-12T00:00:00Z",
      breakdown: [
        {
          item: "Hetzner Cloud cx22 (app)",
          provider: "hetzner",
          monthly: { amount: 4.51, currency: "EUR" },
          priceSource: "catalog",
        },
        {
          item: "Hetzner Cloud cx22 (web-2)",
          provider: "hetzner",
          monthly: { amount: 4.51, currency: "EUR" },
          priceSource: "catalog",
        },
      ],
    },
    scaling: {
      loadBalancer: { kind: "edge" },
      autoscale: {
        app: base.app.name,
        environment: "prod",
        billing: overrides.billing ?? "kept",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        cooldownSeconds: 300,
        triggers: overrides.triggers ?? [
          {
            metric: "cpu_percent",
            scaleOutAbove: 70,
            scaleInBelow: 25,
            sustainedSeconds: 180,
          },
        ],
        monthlyBudgetCap: overrides.monthlyBudgetCap ?? { amount: 25, currency: "EUR" },
        allowScaleInRemoval: overrides.allowScaleInRemoval ?? false,
      },
    },
  });
}

function cleanCtx(overrides: Partial<AutoscaleServerContext> = {}): AutoscaleServerContext {
  return {
    otherApps: [],
    sharedWithPreviews: false,
    otherAppRunner: false,
    copyKeyMisplaced: false,
    hasAlertPath: true,
    autoscaleFacts: EMPTY_AUTOSCALE_FACTS,
    ...overrides,
  };
}

describe("autoscale controller provision approval, isolation, and design disclosures (ADR 0042 PR 6)", () => {
  it("discloses ADR 0042 D3 no-savings notice and D4 credential disclosure in design and approval", () => {
    const plan = autoscalePlan();
    const designLines = autoscaleDesignLines(plan);
    expect(designLines).toContain(AUTOSCALE_V1_NO_SAVINGS_NOTICE);
    expect(designLines).toContain(AUTOSCALE_CREDENTIAL_DISCLOSURE);

    const approvalLines = autoscaleApprovalDetails(plan);
    expect(approvalLines).toContain(AUTOSCALE_CREDENTIAL_DISCLOSURE);
    expect(approvalLines).toContain(AUTOSCALE_V1_NO_SAVINGS_NOTICE);
    expect(approvalLines.join("\n")).toContain("minCopies=1");
    expect(approvalLines.join("\n")).toContain("maxCopies=2");
    expect(approvalLines.join("\n")).toContain("monthlyBudgetCap=25 EUR/mo");
    expect(approvalLines.join("\n")).toContain("as of 2026-10-12");
  });

  it("rewrites pinned server known_hosts lines to the copy WireGuard address and port", () => {
    expect(knownHostLineForAddress("10.99.0.2", 22, [HOST_KEY_LINE])).toBe(
      "10.99.0.2 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestWeb2HostKey",
    );
    expect(knownHostLineForAddress("10.99.0.2", 2222, [HOST_KEY_LINE])).toBe(
      "[10.99.0.2]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestWeb2HostKey",
    );
  });

  it("enforces full-pool budget cap, isolation across copies, and alert path before showing any plan", () => {
    const plan = autoscalePlan({ monthlyBudgetCap: { amount: 5, currency: "EUR" } });
    const policy = plan.scaling?.autoscale;
    if (policy === undefined) throw new Error("expected autoscale policy");
    const { fullPoolMonthlyCost } = autoscalePricingOf(plan);
    expect(fullPoolMonthlyCost).toEqual({ amount: 9.02, currency: "EUR" });

    expect(() =>
      requireValidAutoscaleInstall(plan, {
        autoscale: policy,
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
        fullPoolMonthlyCost,
      }),
    ).toThrow(/exceeds monthlyBudgetCap/i);

    const okPlan = autoscalePlan();
    const okPolicy = okPlan.scaling?.autoscale;
    if (okPolicy === undefined) throw new Error("expected autoscale policy");
    expect(() =>
      requireValidAutoscaleInstall(okPlan, {
        autoscale: okPolicy,
        otherApps: ["other-app"],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: true,
        fullPoolMonthlyCost: { amount: 9.02, currency: "EUR" },
      }),
    ).toThrow(/shared with other app/i);

    expect(() =>
      requireValidAutoscaleInstall(okPlan, {
        autoscale: okPolicy,
        otherApps: [],
        sharedWithPreviews: false,
        otherAppRunner: false,
        copyKeyMisplaced: false,
        hasAlertPath: false,
        fullPoolMonthlyCost: { amount: 9.02, currency: "EUR" },
      }),
    ).toThrow(/alert path/i);
  });

  it("refuses install when the deploy workflow does not support .controllers/start.sh and active-copies", async () => {
    const project = await createProject();
    const plan = autoscalePlan();
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(wfFile, "name: Deploy\nrun: docker compose up -d\n", "utf8");

    await expect(requireDeployWorkflowSupportsAutoscale(project.root, plan)).rejects.toThrow(
      /does not support .*active-copies/i,
    );

    writeFileSync(
      wfFile,
      `name: Deploy\n${KEPT_START_SCRIPT}\necho "${ACTIVE_COPIES_NOTICE_PREFIX}web-2"\n`,
      "utf8",
    );
    await expect(
      requireDeployWorkflowSupportsAutoscale(project.root, plan),
    ).resolves.toBeUndefined();
  });

  it("requires confirmPhrase without allowDestroy when allowScaleInRemoval is false, and WITH allowDestroy when true", async () => {
    const runInstall = async (allowScaleInRemoval: boolean) => {
      const project = await createProject();
      const plan = autoscalePlan({ allowScaleInRemoval });
      const wfFile = join(project.root, plan.cicd.workflowPath);
      mkdirSync(dirname(wfFile), { recursive: true });
      writeFileSync(
        wfFile,
        `name: Deploy\n${KEPT_START_SCRIPT}\necho "${ACTIVE_COPIES_NOTICE_PREFIX}web-2"\n`,
        "utf8",
      );

      const requests: ApprovalRequest[] = [];
      const approvalHandler = new ScriptedApprovalHandler((req) => {
        requests.push(req);
        return {
          approved: true,
          ...(req.confirmPhrase !== undefined ? { confirmation: req.confirmPhrase } : {}),
        };
      });
      const deps = await createTestPhaseDeps({ root: project.root, approvalHandler });
      const appliedPlans: Array<{ hash: string; steps: string[] }> = [];

      const outcomes = await applyAutoscaleController(deps, {
        plan,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        serverReach: [{ name: "web-2", host: "10.200.4.2", knownHosts: HOST_KEY_LINE }],
        host: {
          appRemote: async () => NOOP_REMOTE,
          copyRemote: async () => NOOP_REMOTE,
          inspectApp: async () => cleanCtx(),
          inspectCopy: async () => cleanCtx(),
          ensureCopyKey: async () => ({ publicKey: PUB_KEY, sha256: PUB_KEY_SHA }),
          apply: async (_r, p) => {
            appliedPlans.push({
              hash: hostPlanHash(p),
              steps: p.steps.map((s) => s.id),
            });
            return { applied: p.steps.map((s) => s.id), skipped: [] };
          },
        },
      });

      const hashes = await readApprovedControllerHashes(deps.paths);
      const expectedDesired = desiredAutoscaleOf(plan, {
        copyKeySha256: PUB_KEY_SHA,
        hostKeys: { "web-2": [HOST_KEY_LINE] },
      });
      if (expectedDesired === undefined) throw new Error("expected desired autoscale");
      const expectedRecipeSha = sha256Hex(autoscaleRecipeText(plan.app.name, expectedDesired));
      return { plan, requests, appliedPlans, outcomes, hashes, expectedRecipeSha };
    };

    // 1. allowScaleInRemoval: false -> confirmPhrase present, allowDestroy ABSENT
    const nonDestructive = await runInstall(false);
    expect(nonDestructive.appliedPlans.map((p) => p.steps)).toEqual([
      ["copy-control"],
      ["autoscale"],
    ]);
    const autoReq1 = nonDestructive.requests[1];
    expect(autoReq1?.confirmPhrase).toBe(autoscaleConfirmPhrase(nonDestructive.plan));
    expect(autoReq1?.allowDestroy).toBeUndefined();
    expect(nonDestructive.hashes.autoscale).toBe(nonDestructive.expectedRecipeSha);

    // 2. allowScaleInRemoval: true -> confirmPhrase AND allowDestroy: true required (ADR 0042 D10)
    const destructive = await runInstall(true);
    const autoReq2 = destructive.requests[1];
    expect(autoReq2?.confirmPhrase).toBe(autoscaleConfirmPhrase(destructive.plan));
    expect(autoReq2?.allowDestroy).toBe(true);
    expect(destructive.hashes.autoscale).toBe(destructive.expectedRecipeSha);
  });

  it("refuses install if a copy server hosts another app (even when app server itself is clean)", async () => {
    const project = await createProject();
    const plan = autoscalePlan();
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: Deploy\n${KEPT_START_SCRIPT}\necho "${ACTIVE_COPIES_NOTICE_PREFIX}web-2"\n`,
      "utf8",
    );
    const deps = await createTestPhaseDeps({ root: project.root });

    await expect(
      applyAutoscaleController(deps, {
        plan,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        host: {
          appRemote: async () => NOOP_REMOTE,
          copyRemote: async () => NOOP_REMOTE,
          inspectApp: async () => cleanCtx(),
          inspectCopy: async () => cleanCtx({ otherApps: ["billing"] }),
          ensureCopyKey: async () => ({ publicKey: PUB_KEY, sha256: PUB_KEY_SHA }),
        },
      }),
    ).rejects.toThrow(/shared with other app.*billing/i);
  });

  it("removes installed autoscaler without allowDestroy and clears approved recipe hash when scaling.autoscale is removed", async () => {
    const project = await createProject();
    const base = testPlan();
    const requests: ApprovalRequest[] = [];
    const approvalHandler = new ScriptedApprovalHandler((req) => {
      requests.push(req);
      return {
        approved: true,
        ...(req.confirmPhrase !== undefined ? { confirmation: req.confirmPhrase } : {}),
      };
    });
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler });

    // The committed plan no longer has the setting either: the approved recipe says it was installed.
    expect(await hadAutoscaleController(deps)).toBe(false);
    await recordApprovedControllerHash(deps.paths, "autoscale", "c".repeat(64));
    expect(await hadAutoscaleController(deps)).toBe(true);

    const outcomes = await applyAutoscaleController(deps, {
      plan: base,
      services: {},
      phase: "provision",
      command: "opscrew provision",
      host: {
        appRemote: async () => NOOP_REMOTE,
        inspectApp: async () =>
          cleanCtx({
            autoscaleFacts: {
              ...EMPTY_AUTOSCALE_FACTS,
              version: 1,
              instances: [
                {
                  app: base.app.name,
                  dropIn: { mode: "644", owner: "root", sha256: "a".repeat(64) },
                  timerDropIn: { mode: "644", owner: "root", sha256: "b".repeat(64) },
                  recipe: { mode: "644", owner: "root", sha256: "c".repeat(64) },
                  timer: { enabled: true, active: true },
                },
              ],
            },
          }),
        apply: async (_r, p) => ({ applied: p.steps.map((s) => s.id), skipped: [] }),
      },
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.applied).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.confirmPhrase).toBe(autoscaleConfirmPhrase(base));
    expect(requests[0]?.allowDestroy).toBeUndefined();
    const hashes = await readApprovedControllerHashes(deps.paths);
    expect(hashes.autoscale).toBeUndefined();
  });

  it("records and clears nothing with planOnly (100, T10016)", async () => {
    const plan = autoscalePlan();
    const project = await createProject();
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: Deploy\n${KEPT_START_SCRIPT}\necho "${ACTIVE_COPIES_NOTICE_PREFIX}web-2"\n`,
      "utf8",
    );
    const approvalHandler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler });
    const recorded = async () => (await readApprovedControllerHashes(deps.paths)).autoscale;
    const applied: HostPlan[] = [];
    const run = (target: DeployPlan, autoscaleFacts: AutoscaleFacts, planOnly: boolean) =>
      applyAutoscaleController(deps, {
        plan: target,
        planOnly,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        serverReach: [{ name: "web-2", host: "10.200.4.2", knownHosts: HOST_KEY_LINE }],
        host: {
          appRemote: async () => NOOP_REMOTE,
          copyRemote: async () => NOOP_REMOTE,
          inspectApp: async () => cleanCtx({ autoscaleFacts }),
          inspectCopy: async () => cleanCtx(),
          ensureCopyKey: async () => ({ publicKey: PUB_KEY, sha256: PUB_KEY_SHA }),
          apply: async (_r, p) => {
            applied.push(p);
            return { applied: p.steps.map((s) => s.id), skipped: [] };
          },
        },
      });

    await run(plan, EMPTY_AUTOSCALE_FACTS, true);
    expect(await recorded()).toBeUndefined();
    expect(applied).toEqual([]);
    await run(plan, EMPTY_AUTOSCALE_FACTS, false);
    const hash = await recorded();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // Already up to date: only a real run records it.
    const inPlace = installedAutoscaleFacts(applied.at(-1) as HostPlan);
    await clearApprovedControllerHash(deps.paths, "autoscale");
    const outcome = (await run(plan, inPlace, true)).at(-1);
    expect(outcome?.plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["autoscale", "in-place"],
    ]);
    expect(await recorded()).toBeUndefined();
    await run(plan, inPlace, false);
    expect(await recorded()).toBe(hash);

    // Neither a removal that is only shown nor one with nothing to remove clears it.
    await run(testPlan(), inPlace, true);
    await run(testPlan(), EMPTY_AUTOSCALE_FACTS, true);
    expect(await recorded()).toBe(hash);
  });

  it("reads the controller's key with planOnly, never makes it, and shows its plans once it is there", async () => {
    const plan = autoscalePlan();
    const project = await createProject();
    const wfFile = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(wfFile), { recursive: true });
    writeFileSync(
      wfFile,
      `name: Deploy\n${KEPT_START_SCRIPT}\necho "${ACTIVE_COPIES_NOTICE_PREFIX}web-2"\n`,
      "utf8",
    );
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    const ran: string[] = [];
    let key = "";
    const remote: RemoteExec = {
      host: "10.200.4.1",
      run: async (command, options) => {
        ran.push(`${command}\n${options?.input ?? ""}`);
        return { stdout: command.includes(".pub") ? key : "", stderr: "", exitCode: 0 };
      },
    };
    const show = async () => {
      const later: LaterPlan[] = [];
      const outcomes = await applyAutoscaleController(deps, {
        plan,
        planOnly: true,
        later,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        serverReach: [{ name: "web-2", host: "10.200.4.2", knownHosts: HOST_KEY_LINE }],
        host: {
          appRemote: async () => remote,
          copyRemote: async () => remote,
          inspectApp: async () => cleanCtx(),
          inspectCopy: async () => cleanCtx(),
          apply: async () => {
            throw new Error("a plan-only run applies nothing");
          },
        },
      });
      return { later, steps: outcomes.flatMap((outcome) => outcome.plan.steps.map((s) => s.id)) };
    };

    const missing = await show();
    expect(missing.steps).toEqual([]);
    expect(missing.later).toEqual([
      {
        plan: "the autoscaling controller's host plans",
        why: expect.stringContaining(
          "The autoscaling controller's host plans follow once its SSH key is on the app's server",
        ),
      },
    ]);
    key = `${PUB_KEY}\n`;
    expect(await show()).toEqual({ later: [], steps: ["copy-control", "autoscale"] });
    expect(ran.filter((text) => /ssh-keygen|opscrew-host: \S*apply/.test(text))).toEqual([]);
    expect(handler.requests).toEqual([]);
  });

  it("deletes a pool's token that no program uses, as 0.2.17 could write it (100, T10021)", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    const applied: HostPlan[] = [];
    await applyAutoscaleController(deps, {
      plan: testPlan(),
      services: {},
      phase: "provision",
      command: "opscrew provision",
      host: {
        appRemote: async () => NOOP_REMOTE,
        inspectApp: async () =>
          cleanCtx({
            autoscaleFacts: {
              ...EMPTY_AUTOSCALE_FACTS,
              pool: { files: {}, timers: {}, tokens: ["shop"] },
            },
          }),
        apply: async (_r, p) => {
          applied.push(p);
          return { applied: p.steps.map((s) => s.id), skipped: [] };
        },
      },
    });
    expect(applied.map((p) => p.steps.map((s) => [s.id, s.params]))).toEqual([
      [["pool", { remove: true, app: "shop", shared: false }]],
    ]);
    expect(handler.requests.map((r) => r.allowDestroy)).toEqual([undefined]);
  });

  it("connects only when a controller may be there, and asks nothing when it is not (100, T10016)", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
    let connections = 0;
    const run = (inspected: boolean) =>
      applyAutoscaleController(deps, {
        plan: testPlan(),
        services: {},
        phase: "provision",
        command: "opscrew provision",
        host: {
          appRemote: async () => {
            connections += 1;
            return NOOP_REMOTE;
          },
          ...(inspected ? { inspectApp: async () => cleanCtx() } : {}),
        },
      });

    expect(await run(false)).toEqual([]);
    expect(connections).toBe(0);
    // Recorded here, but no longer there: looked for once, then forgotten.
    await recordApprovedControllerHash(deps.paths, "autoscale", "c".repeat(64));
    expect(await run(true)).toEqual([]);
    expect(connections).toBe(1);
    expect(await run(false)).toEqual([]);
    expect(connections).toBe(1);
    expect(handler.requests).toEqual([]);
  });
});
