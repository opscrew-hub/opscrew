import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, TOOLS } from "@opscrew/iac-templates";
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
import { applyCloudLinuxGsm, cloudLinuxGsmPlan } from "./linuxgsm";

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
  it("builds a deterministic hash-bound linuxgsm host plan using pinned TOOLS.linuxgsm", () => {
    const planA = linuxGsmPlan({ serverScript: "valheimserver", memoryMb: 4096, withAgent: true });
    const planB = linuxGsmPlan({ serverScript: "valheimserver", memoryMb: 8192, withAgent: true });

    const hostA = cloudLinuxGsmPlan(planA, undefined);
    const hostB = cloudLinuxGsmPlan(planB, undefined);
    expect(hostA).toBeDefined();
    expect(hostB).toBeDefined();
    if (!hostA || !hostB) throw new Error("expected host plans");
    expect(hostA.steps).toHaveLength(1);
    expect(hostA.steps[0]?.id).toBe("linuxgsm");
    expect(hostA.steps[0]?.state).toBe("change");
    expect(hostA.steps[0]?.params.linuxgsmUrl).toBe(TOOLS.linuxgsm.url);
    expect(hostA.steps[0]?.params.linuxgsmSha256).toBe(TOOLS.linuxgsm.sha256);
    expect(hostA.steps[0]?.params.agentUser).toBe("deploy");
    expect(hostA.steps[0]?.params.console).toBe("linuxgsm");
    expect(hostPlanHash(hostA)).not.toBe(hostPlanHash(hostB));

    const noAgent = cloudLinuxGsmPlan(linuxGsmPlan({ withAgent: false }), undefined);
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
});
