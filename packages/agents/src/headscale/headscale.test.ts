import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ApprovalDecision,
  ApprovalRequest,
  CommandResult,
  RemoteExec,
} from "@opscrew/contracts";
import { Redactor, resolveProjectPaths } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { ownPlan } from "../testing";
import {
  describeHeadscaleStatus,
  HEADSCALE_VERSION,
  headscaleDisable,
  headscaleEnable,
  headscaleStatusOf,
} from "./index";

const PLAN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../plan-schema/src/__fixtures__/plan.yaml",
);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace(approve = true): Promise<{
  deps: PhaseDeps;
  approvals: ApprovalRequest[];
  remote: RemoteExec;
  calls: string[];
  warnings: string[];
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-headscale-agent-"));
  tempDirs.push(dir);
  const home = path.join(dir, "home");
  const root = path.join(dir, "repo");
  const paths = resolveProjectPaths(root, { homedir: home, env: {} });
  const rawBase = await readArtifact("plan", PLAN_FIXTURE);
  const base = { ...rawBase, dns: { ...rawBase.dns, proxied: false } };
  await writeArtifact("plan", paths.files.plan, base);

  const approvals: ApprovalRequest[] = [];
  const calls: string[] = [];
  const warnings: string[] = [];
  const redactor = new Redactor();
  const remote: RemoteExec = {
    host: "198.51.100.10",
    async run(command): Promise<CommandResult> {
      calls.push(command);
      if (command.includes("echo state=change") && command.includes("echo state=in-place")) {
        return { exitCode: 0, stdout: "state=change\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  };

  const deps = {
    paths,
    env: {},
    redactor,
    audit: { async append(): Promise<void> {} },
    reporter: {
      info: () => {},
      warn: (msg: string) => warnings.push(msg),
      error: () => {},
      success: () => {},
      step: () => {},
    },
    approvals: {
      async request(req: ApprovalRequest): Promise<ApprovalDecision> {
        approvals.push(req);
        return {
          approved: approve,
          approver: "test-user",
          decidedAt: "2026-12-06T00:00:00.000Z",
          ...(approve ? {} : { reason: "declined" }),
        };
      },
    },
    clock: { now: () => new Date("2026-12-06T00:00:00.000Z") },
    interactive: false,
  } as unknown as PhaseDeps;

  return { deps, approvals, remote, calls, warnings };
}

describe("self-hosted Headscale agent lifecycle", () => {
  it("enables Headscale v0.29.9 behind Caddy under hash approval and writes plan.yaml", async () => {
    const { deps, approvals, remote, warnings } = await makeWorkspace(true);
    const plan = await readArtifact("plan", deps.paths.files.plan);

    const res = await headscaleEnable(deps, plan, {
      hostname: "hs",
      baseDomain: "tail.internal",
      adminUsers: ["alice@example.com"],
      skipOtherAppsCheck: true,
      services: { remote },
    });

    expect(res.hostApplied).toBe(true);
    expect(res.policies.every((p) => p.passed)).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.kind).toBe("host-apply");
    expect(approvals[0]?.planHash).toBe(res.hostPlanHash);
    expect(res.status).toMatchObject({
      enabled: true,
      version: HEADSCALE_VERSION,
      hostname: "hs.example.com",
      url: "https://hs.example.com",
      baseDomain: "tail.internal",
      adminUsers: ["alice@example.com"],
    });
    expect(warnings.some((w) => w.includes("Cloudflare"))).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("--skip-other-apps-check")]);

    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.headscale?.enabled).toBe(true);
    expect(saved.headscale?.version).toBe(HEADSCALE_VERSION);
    expect(saved.headscale?.hostname).toBe("hs.example.com");
  });

  it("refuses while the app moves to another server, before touching anything (#791)", async () => {
    const { deps, approvals, remote, calls } = await makeWorkspace(true);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const moving = {
      ...plan,
      retarget: {
        from: { target: plan.target, deploy: plan.deploy },
        step: "switched" as const,
        empty: [],
        startedAt: "2026-10-13T12:00:00.000Z",
      },
    };
    await expect(
      headscaleEnable(deps, moving, {
        hostname: "hs.example.com",
        skipOtherAppsCheck: true,
        services: { remote },
      }),
    ).rejects.toThrow(/move/i);
    expect(approvals).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("refuses enabling Headscale on a Cloudflare-proxied plan", async () => {
    const { deps, remote } = await makeWorkspace(true);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const proxied = {
      ...plan,
      dns: { ...plan.dns, provider: "cloudflare" as const, proxied: true },
    };

    await expect(
      headscaleEnable(deps, proxied, {
        hostname: "hs.example.com",
        skipOtherAppsCheck: true,
        services: { remote },
      }),
    ).rejects.toThrow(/dns\.proxied/i);
  });

  it("supports --plan-only without modifying plan.yaml or contacting the server", async () => {
    const { deps, approvals, remote, calls } = await makeWorkspace(true);
    const plan = await readArtifact("plan", deps.paths.files.plan);

    const res = await headscaleEnable(deps, plan, {
      hostname: "hs.example.com",
      planOnly: true,
      skipOtherAppsCheck: true,
      services: { remote },
    });

    expect(res.hostApplied).toBe(false);
    expect(res.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(approvals).toHaveLength(0);
    expect(calls).toHaveLength(0);
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.headscale).toBeUndefined();
  });

  it("enforces sequential minor-version upgrades and refuses skipping minors or downgrading", async () => {
    const { deps, remote } = await makeWorkspace(true);
    const base = await readArtifact("plan", deps.paths.files.plan);
    const on028 = {
      ...base,
      headscale: {
        enabled: true,
        version: "0.28.4",
        hostname: "hs.example.com",
        baseDomain: "mesh.internal",
        adminUsers: ["admin@"],
        memoryMb: 256,
      },
    };

    // Skipping minor (0.28.4 -> 0.30.0) must be refused before any host call
    await expect(
      headscaleEnable(deps, on028, {
        version: "0.30.0",
        skipOtherAppsCheck: true,
        services: { remote },
      }),
    ).rejects.toThrow(/skipping minor versions/i);

    // Downgrade (0.28.4 -> 0.27.1) must be refused
    await expect(
      headscaleEnable(deps, on028, {
        version: "0.27.1",
        skipOtherAppsCheck: true,
        services: { remote },
      }),
    ).rejects.toThrow(/Downgrading Headscale/i);

    // Sequential +1 minor (0.28.4 -> 0.29.8) succeeds
    const upgraded = await headscaleEnable(deps, on028, {
      version: "0.29.8",
      skipOtherAppsCheck: true,
      services: { remote },
    });
    expect(upgraded.hostApplied).toBe(true);
    expect(upgraded.status.version).toBe("0.29.8");
  });

  it("refuses disabling Headscale while plan.network.mesh still points at it", async () => {
    const { deps, remote } = await makeWorkspace(true);
    const base = await readArtifact("plan", deps.paths.files.plan);
    const withActiveMesh = {
      ...base,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
        baseDomain: "mesh.internal",
        adminUsers: ["admin@"],
        memoryMb: 256,
      },
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "headscale" as const,
          controlUrl: "https://hs.example.com",
          tags: ["tag:opscrew-demo"],
          acceptDns: false,
          nodes: [],
        },
      },
    };

    await expect(
      headscaleDisable(deps, withActiveMesh, {
        skipOtherAppsCheck: true,
        services: { remote },
      }),
    ).rejects.toThrow(/still points to https:\/\/hs\.example\.com/);
  });

  it("disables Headscale keeping data by default, and requires allowDestroy + confirmPhrase with keepData: false", async () => {
    const { deps, approvals, remote } = await makeWorkspace(true);
    const base = await readArtifact("plan", deps.paths.files.plan);
    const enabled = {
      ...base,
      headscale: {
        enabled: true,
        version: "0.29.8",
        hostname: "hs.example.com",
        baseDomain: "mesh.internal",
        adminUsers: ["admin@"],
        memoryMb: 256,
      },
    };

    const kept = await headscaleDisable(deps, enabled, {
      skipOtherAppsCheck: true,
      services: { remote },
    });
    expect(kept.hostApplied).toBe(true);
    expect(approvals[0]?.allowDestroy).toBeUndefined();

    const destroyed = await headscaleDisable(deps, enabled, {
      keepData: false,
      skipOtherAppsCheck: true,
      services: { remote },
    });
    expect(destroyed.hostApplied).toBe(true);
    expect(approvals[1]?.allowDestroy).toBe(true);
    expect(approvals[1]?.confirmPhrase).toBe("hs.example.com");

    const offSummary = describeHeadscaleStatus(headscaleStatusOf(base));
    expect(offSummary).toBe("Self-hosted Headscale: off.");
  });
});

describe("Headscale on your own server, whose deploy login is root only through Docker (#790)", () => {
  it("is enabled and removed as root in the pinned image", async () => {
    const { deps } = await makeWorkspace();
    const own = ownPlan({ deployed: true });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...own,
      dns: { ...own.dns, proxied: false },
    });
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options): Promise<CommandResult> {
        const answer = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
        if (command.includes("# opscrew-host: privilege")) return answer("docker\n");
        const asRoot =
          command.startsWith("docker run --rm -i --privileged") &&
          command.includes(IMAGES.caddy.ref);
        if (!asRoot) return answer("", 1);
        const script = options?.input ?? "";
        const check =
          script.includes("echo state=change") && script.includes("echo state=in-place");
        return answer(check ? "state=change\n" : "");
      },
    };
    const services = { remote };
    const enabled = await headscaleEnable(deps, await readArtifact("plan", deps.paths.files.plan), {
      hostname: "hs.example.com",
      baseDomain: "tail.internal",
      adminUsers: ["alice@example.com"],
      skipOtherAppsCheck: true,
      services,
    });
    expect(enabled.hostApplied).toBe(true);
    const after = await readArtifact("plan", deps.paths.files.plan);
    expect(after.headscale?.enabled).toBe(true);
    const disabled = await headscaleDisable(deps, after, { skipOtherAppsCheck: true, services });
    expect(disabled.hostApplied).toBe(true);
    expect((await readArtifact("plan", deps.paths.files.plan)).headscale).toBeUndefined();
  });
});
