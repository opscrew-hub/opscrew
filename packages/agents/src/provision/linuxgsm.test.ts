import { hostPlanHash, linuxGsmUnitName } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, linuxGsmService, TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { applyCloudLinuxGsm, applyOwnLinuxGsm, cloudLinuxGsmPlan } from "./linuxgsm";

function linuxGsmPlan(overrides: {
  serverScript?: string;
  aptPackages?: string[];
  memoryMb?: number;
  withAgent?: boolean;
}): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: overrides.serverScript ?? "valheimserver",
        ...(overrides.aptPackages ? { aptPackages: overrides.aptPackages } : {}),
        ...(overrides.memoryMb ? { memoryMb: overrides.memoryMb } : {}),
      },
      ...(overrides.withAgent
        ? {
            agent: {
              enabled: true,
              console: "linuxgsm",
              allowedActions: ["status", "restart", "console-command"],
            },
          }
        : {}),
    },
  });
}

describe("cloud bare-metal LinuxGSM host plan (feature 082, ADR 0043)", () => {
  it("binds native file and update limits with the game unit for all supported actions", () => {
    const base = linuxGsmPlan({ withAgent: true });
    const withLimits = (maxCount: number) =>
      DeployPlanSchema.parse({
        ...base,
        gameServer: {
          ...base.gameServer,
          agent: {
            ...base.gameServer?.agent,
            allowedActions: [
              "start",
              "stop",
              "restart",
              "status",
              "console-stream",
              "console-command",
              "config-edit",
              "world-backup",
              "game-update",
            ],
            worldDir: "world",
            writableConfigs: [{ path: "settings.ini", allowedKeys: ["Motd"] }],
            updateLimits: { requireBackupFirst: true, minIntervalSeconds: 600, minFreeDiskMb: 512 },
            backupLimits: { dir: "archives", maxCount, minFreeDiskMb: 512 },
          },
        },
      });
    const plan = cloudLinuxGsmPlan(withLimits(3), undefined);
    const changed = cloudLinuxGsmPlan(withLimits(2), undefined);
    if (!plan || !changed) throw new Error("Missing native plan");
    const agent = plan.steps[1];
    expect(agent?.params.script).toContain("--backup-before-update");
    expect(agent?.params.script).toContain("--build-after-update");
    expect(JSON.parse(String(agent?.params.boundsJson))).toMatchObject({
      service: linuxGsmUnitName(base.app.name),
      updateLimits: { minIntervalSeconds: 600 },
      backupLimits: { maxCount: 3 },
    });
    expect(hostPlanHash(plan)).not.toBe(hostPlanHash(changed));
    expect(agent?.params.installationSha256).not.toBe(changed.steps[1]?.params.installationSha256);
  });

  it("checks the same systemd unit that the LinuxGSM host step installs", () => {
    const plan = linuxGsmPlan({});
    expect(linuxGsmService(plan)).toBe(linuxGsmUnitName(plan.app.name));
  });

  it("builds a deterministic hash-bound linuxgsm host plan using pinned TOOLS.linuxgsm", () => {
    const planA = linuxGsmPlan({ serverScript: "valheimserver", memoryMb: 4096, withAgent: true });
    const planB = linuxGsmPlan({ serverScript: "valheimserver", memoryMb: 8192, withAgent: true });

    const hostA = cloudLinuxGsmPlan(planA, undefined);
    const hostB = cloudLinuxGsmPlan(planB, undefined);
    expect(hostA).toBeDefined();
    expect(hostB).toBeDefined();
    if (!hostA || !hostB) throw new Error("expected host plans");
    expect(hostA.steps.map((step) => step.id)).toEqual(["linuxgsm", "game-agent"]);
    expect(hostA.steps[0]?.id).toBe("linuxgsm");
    expect(hostA.steps[0]?.state).toBe("change");
    expect(hostA.steps[0]?.params.linuxgsmUrl).toBe(TOOLS.linuxgsm.url);
    expect(hostA.steps[0]?.params.linuxgsmSha256).toBe(TOOLS.linuxgsm.sha256);
    const agent = hostA.steps[1];
    expect(agent?.params.native).toBe(true);
    expect(agent?.params.allowedActions).toBe("status,restart,console-command");
    expect(agent?.params.script).toContain("OPSCREW_GAME_AGENT_TOKEN");
    expect(agent?.params.boundsSha256).toMatch(/^[a-f0-9]{64}$/);
    const statusOnly = DeployPlanSchema.parse({
      ...planA,
      gameServer: {
        ...planA.gameServer,
        agent: { ...planA.gameServer?.agent, allowedActions: ["status"] },
      },
    });
    const narrower = cloudLinuxGsmPlan(statusOnly, undefined);
    if (!narrower) throw new Error("expected status-only host plan");
    expect(hostPlanHash(narrower)).not.toBe(hostPlanHash(hostA));
    expect(hostPlanHash(hostA)).not.toBe(hostPlanHash(hostB));

    const noAgent = cloudLinuxGsmPlan(linuxGsmPlan({ withAgent: false }), undefined);
    expect(noAgent?.steps.map((step) => step.id)).toEqual(["linuxgsm"]);
    expect(noAgent?.steps[0]?.params.agentUser).toBeUndefined();
    expect(noAgent?.steps[0]?.params.sudoersSha256).toBeUndefined();

    expect(cloudLinuxGsmPlan(testPlan(), undefined)).toBeUndefined();
  });

  it("refuses plans failing bare-metal LinuxGSM SecOps policies before building a host plan", () => {
    const base = testPlan();
    const badApt = {
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" as const },
      gameServer: {
        runtime: "linuxgsm" as const,
        linuxgsm: { serverScript: "valheimserver", aptPackages: ["not-allowlisted-pkg"] },
      },
    } as unknown as DeployPlan;
    expect(() => cloudLinuxGsmPlan(badApt, undefined)).toThrow(OpsCrewError);
  });

  it("inspects, approves, and applies the bare-metal LinuxGSM host plan via rootImage", async () => {
    const plan = linuxGsmPlan({ serverScript: "valheimserver", memoryMb: 4096, withAgent: true });
    const { root } = await createProject(plan);
    const approvals: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler((req) => {
        approvals.push(req);
        return true;
      }),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    let appliedRootImage: string | undefined;
    let appliedStepId: string | undefined;
    const outcome = await applyCloudLinuxGsm(deps, {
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
        inspect: async () => ({
          userPresent: false,
          homePresent: false,
          tmuxDirPresent: false,
          serverScriptPresent: false,
          unitActive: false,
        }),
        apply: async (_remote, hostPlan, opts) => {
          appliedRootImage = opts.rootImage;
          appliedStepId = hostPlan.steps[0]?.id;
          return {
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          };
        },
      },
    });

    expect(outcome?.applied).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(appliedRootImage).toBe(IMAGES.caddy.ref);
    expect(appliedStepId).toBe("linuxgsm");
  });

  it("removes bare-metal LinuxGSM on cloud server when switching back to docker (hadLinuxGsm)", async () => {
    const dockerPlan = testPlan();
    const { root } = await createProject(dockerPlan);
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    let removeParams: Record<string, unknown> | undefined;
    const outcome = await applyCloudLinuxGsm(deps, {
      plan: dockerPlan,
      services: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      },
      phase: "provision",
      command: "opscrew provision",
      hadLinuxGsm: true,
      purgeData: true,
      host: {
        inspect: async () => ({
          userPresent: true,
          homePresent: true,
          tmuxDirPresent: true,
          envPresent: true,
          serverScriptPresent: true,
          unitActive: true,
        }),
        apply: async (_remote, hostPlan) => {
          removeParams = hostPlan.steps[0]?.params;
          return {
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          };
        },
      },
    });

    expect(outcome?.applied).toBe(true);
    expect(removeParams).toEqual({
      app: dockerPlan.app.name,
      remove: true,
      purgeData: true,
    });
  });

  it("installs bare-metal LinuxGSM on a user-owned server without rootImage", async () => {
    const base = testPlan();
    const ownPlan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        edge: "caddy",
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "valheimserver", memoryMb: 4096 },
      },
    });
    const { root } = await createProject(ownPlan);
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });

    let seenRootImage: string | undefined = "sentinel";
    let appliedStepId: string | undefined;
    const outcome = await applyOwnLinuxGsm(deps, {
      plan: ownPlan,
      remote: {
        host: SERVER_IPV4,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
      phase: "provision",
      command: "opscrew provision",
      host: {
        inspect: async () => ({
          userPresent: false,
          homePresent: false,
          tmuxDirPresent: false,
          serverScriptPresent: false,
          unitActive: false,
        }),
        apply: async (_remote, hostPlan, opts) => {
          seenRootImage = opts.rootImage;
          appliedStepId = hostPlan.steps[0]?.id;
          return {
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          };
        },
      },
    });

    expect(outcome?.applied).toBe(true);
    expect(seenRootImage).toBeUndefined();
    expect(appliedStepId).toBe("linuxgsm");
  });
});
