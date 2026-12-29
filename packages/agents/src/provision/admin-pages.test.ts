import {
  EDGE_HOST_SUBNET,
  type HostPlan,
  hostPlanHash,
  type LinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
  UFW_ADMIN_EDGE_COMMENT_PREFIX,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { networkStatusLines } from "../status/network";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { provisionedPublicAdminPagesOf, requireSafeAdminPageTransition } from "./admin-pages";
import { applyCloudLinuxGsm } from "./linuxgsm";
import { runProvision } from "./run";

function webWithAdminPage(
  adminPorts: DeployPlan["adminPorts"],
  deploymentExtra: Partial<DeployPlan["deployment"]> = {},
): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
      www: false,
    },
    security: { ...base.security, httpAllowedFrom: "edge" },
    adminPorts,
    deployment: {
      ...base.deployment,
      lastApplyAt: "2026-12-28T00:00:00Z",
      ...deploymentExtra,
    },
  });
}

function nativeGamePlan(adminPorts: DeployPlan["adminPorts"]): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: undefined,
      healthPath: undefined,
      healthCheck: { kind: "process" },
      publicPorts: [{ port: 26900, protocol: "udp" }],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: {
      provider: "none",
      proxied: false,
      www: false,
    },
    security: { ...base.security, httpAllowedFrom: "edge" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "sdtdserver" },
    },
    adminPorts,
  });
}

describe("public admin page safe transitions (B4, L7)", () => {
  it("refuses switching from Cloudflare Access to allowedCidrs in one step via provision()", async () => {
    const { root } = await createProject();
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const switching = webWithAdminPage(
      [
        {
          name: "dashboard",
          port: 8080,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
      ],
      {
        publicAdminPages: [
          { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
        ],
      },
    );
    await writeArtifact("plan", deps.paths.files.plan, switching);

    let caught: unknown;
    try {
      await runProvision(deps, { planOnly: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpsCrewError);
    const err = caught as OpsCrewError;
    expect(err.code).toBe("PHASE_PRECONDITION");
    expect(err.message).toContain('changes public admin page "dashboard"');
    expect(err.message).toContain("Cloudflare Access to an IP allowlist (allowedCidrs)");
    expect(err.hint).toContain('Remove `public` from "dashboard"');
  });

  it("refuses changing a public admin page hostname or flipping gate on rename, while allowing removal and same-gate edits (B4)", async () => {
    const { root } = await createProject();
    const deps = await createTestPhaseDeps({ root });
    const renamedHost = webWithAdminPage(
      [
        {
          name: "dashboard",
          port: 8080,
          public: {
            hostname: "panel.example.com",
            cloudflareAccess: { allowedEmails: ["ops@example.com"] },
          },
        },
      ],
      {
        publicAdminPages: [
          { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
        ],
      },
    );
    await expect(
      requireSafeAdminPageTransition(deps, renamedHost, "opscrew provision"),
    ).rejects.toThrow(
      /changes the hostname of public admin page "dashboard" from admin\.example\.com to panel\.example\.com/,
    );

    // Also refuses renaming the page while flipping the gate on the same hostname.
    const renamedPage = webWithAdminPage(
      [
        {
          name: "panel",
          port: 8080,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
      ],
      {
        publicAdminPages: [
          { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
        ],
      },
    );
    await expect(
      requireSafeAdminPageTransition(deps, renamedPage, "opscrew provision"),
    ).rejects.toThrow(/changes the gate on admin\.example\.com/);

    // Removing `public` (step 1 of two-step transition) and editing emails (same gate & host) are allowed.
    const removedPublic = webWithAdminPage([{ name: "dashboard", port: 8080 }], {
      publicAdminPages: [
        { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
      ],
    });
    await expect(
      requireSafeAdminPageTransition(deps, removedPublic, "opscrew provision"),
    ).resolves.toBeUndefined();

    const editedEmails = webWithAdminPage(
      [
        {
          name: "dashboard",
          port: 8080,
          public: {
            hostname: "admin.example.com",
            cloudflareAccess: { allowedEmails: ["ops@example.com", "lead@example.com"] },
          },
        },
      ],
      {
        publicAdminPages: [
          { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
        ],
      },
    );
    await expect(
      requireSafeAdminPageTransition(deps, editedEmails, "opscrew provision"),
    ).resolves.toBeUndefined();
    expect(provisionedPublicAdminPagesOf(editedEmails)).toEqual([
      { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
    ]);

    // Round-2 L2: once step 1 records `deployment.publicAdminPages: []`, step 2 (re-adding `public`
    // with the new gate) is allowed and does NOT fall back to stale `HEAD:<planFile>`.
    let gitShowCalled = false;
    const step2Plan = webWithAdminPage(
      [
        {
          name: "dashboard",
          port: 8080,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
      ],
      { publicAdminPages: [] },
    );
    await expect(
      requireSafeAdminPageTransition(
        {
          paths: deps.paths,
          runner: {
            run: async () => {
              gitShowCalled = true;
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
        },
        step2Plan,
        "opscrew provision",
      ),
    ).resolves.toBeUndefined();
    expect(gitShowCalled).toBe(false);
  });
});

describe("removing a public admin page on a native game, starting from the command (B3, L1, L7)", () => {
  it("plans removal of ufw rules and edge site files, shows it in approval, applies it, and settles to in-place", async () => {
    const { root } = await createProject();
    const prompts: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler((req) => {
        prompts.push(req);
        return true;
      }),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const planWithoutPublic = nativeGamePlan([{ name: "dashboard", port: 8080 }]);
    const app = planWithoutPublic.app.name;
    const baseUnitSha = String(
      planLinuxGsm({
        app,
        enabled: true,
        serverScript: "sdtdserver",
        linuxgsmUrl: TOOLS.linuxgsm.url,
        linuxgsmSha256: TOOLS.linuxgsm.sha256,
        ufwPublicPorts: ["26900/udp"],
      }).steps[0]?.params.unitSha256 ?? "",
    );
    const serverState: LinuxGsmFacts = {
      userPresent: true,
      userIds: "998:997",
      homePresent: true,
      homeStat: "998:997:750",
      tmuxDirPresent: true,
      tmuxDirStat: "998:997:700",
      envPresent: false,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
      serverScriptPresent: true,
      gameFilesPresent: true,
      unitSha256: baseUnitSha,
      journalHelperSha256: sha256Hex(renderLinuxGsmJournalHelper(app)),
      journalSudoersSha256: sha256Hex(renderLinuxGsmJournalSudoers(app)),
      journalHelperStat: "0:0:755",
      journalSudoersStat: "0:0:440",
      unitActive: true,
      unitEnabled: true,
      unitFailed: false,
      ufwOpen: ["26900/udp"],
      ufwOwn: ["26900/udp"],
      // Stale public admin page state left on the server before `public` was removed:
      adminEdgeOwn: [`${EDGE_HOST_SUBNET}:8080`],
      adminEdgeSite: true,
    };

    const appliedPlans: HostPlan[] = [];
    const services = {
      remote: (host: string) => ({
        host,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
    };
    const host = {
      inspect: async () => ({ ...serverState }),
      apply: async (_remote: unknown, hostPlan: HostPlan) => {
        appliedPlans.push(hostPlan);
        // Simulate applying the removal: ufw rule and edge site files are gone.
        serverState.adminEdgeOwn = [];
        serverState.adminEdgeSite = false;
        return {
          planHash: hostPlanHash(hostPlan),
          applied: ["linuxgsm" as const],
          skipped: [],
          results: [],
        };
      },
    };

    const first = await applyCloudLinuxGsm(deps, {
      plan: planWithoutPublic,
      services,
      phase: "provision",
      command: "opscrew provision",
      host,
    });
    expect(first?.applied).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.details).toContain(
      `remove the game's admin page ufw edge-bridge rules (comment "${UFW_ADMIN_EDGE_COMMENT_PREFIX}${app}") and its edge site files from /srv/edge/sites`,
    );
    expect(appliedPlans[0]?.steps[0]?.params).toMatchObject({
      adminEdgePorts: "",
      adminEdgeComment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}${app}`,
    });

    // Running again now settles to in-place with zero prompts (L1).
    const second = await applyCloudLinuxGsm(deps, {
      plan: planWithoutPublic,
      services,
      phase: "provision",
      command: "opscrew provision",
      host,
    });
    expect(second?.applied).toBe(false);
    expect(prompts).toHaveLength(1);
  });

  it("preserves a native game's companion public admin page site and settles to in-place (Round-2 B2)", async () => {
    const { root } = await createProject();
    const prompts: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler((req) => {
        prompts.push(req);
        return true;
      }),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const base = testPlan();
    const companionPublicPlan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        port: undefined,
        healthPath: undefined,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 26900, protocol: "udp" }],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: {
        provider: "cloudflare",
        zone: "example.com",
        proxied: true,
        www: false,
      },
      security: { ...base.security, httpAllowedFrom: "edge" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "sdtdserver" },
      },
      companions: [
        {
          name: "panel",
          image: {
            repository: "ghcr.io/acme/panel",
            tag: "1.0",
            digest: `sha256:${"a".repeat(64)}`,
          },
          memoryMb: 256,
        },
      ],
      adminPorts: [
        {
          name: "panel-ui",
          companion: "panel",
          port: 3000,
          public: {
            hostname: "panel.example.com",
            cloudflareAccess: { allowedEmails: ["ops@example.com"] },
          },
        },
      ],
    });
    const app = companionPublicPlan.app.name;
    const baseUnitSha = String(
      planLinuxGsm({
        app,
        enabled: true,
        serverScript: "sdtdserver",
        linuxgsmUrl: TOOLS.linuxgsm.url,
        linuxgsmSha256: TOOLS.linuxgsm.sha256,
        ufwPublicPorts: ["26900/udp"],
      }).steps[0]?.params.unitSha256 ?? "",
    );
    const serverState: LinuxGsmFacts = {
      userPresent: true,
      userIds: "998:997",
      homePresent: true,
      homeStat: "998:997:750",
      tmuxDirPresent: true,
      tmuxDirStat: "998:997:700",
      envPresent: false,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
      serverScriptPresent: true,
      gameFilesPresent: true,
      unitSha256: baseUnitSha,
      journalHelperSha256: sha256Hex(renderLinuxGsmJournalHelper(app)),
      journalSudoersSha256: sha256Hex(renderLinuxGsmJournalSudoers(app)),
      journalHelperStat: "0:0:755",
      journalSudoersStat: "0:0:440",
      unitActive: true,
      unitEnabled: true,
      unitFailed: false,
      ufwOpen: ["26900/udp"],
      ufwOwn: ["26900/udp"],
      // No native ufw rules, but `/srv/edge/sites/<app>.caddy` exists for the companion page!
      adminEdgeOwn: [],
      adminEdgeSite: true,
    };

    let applyCalled = false;
    const outcome = await applyCloudLinuxGsm(deps, {
      plan: companionPublicPlan,
      services: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      },
      phase: "provision",
      command: "opscrew provision",
      host: {
        inspect: async () => ({ ...serverState }),
        apply: async (_remote, hostPlan) => {
          applyCalled = true;
          return {
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm" as const],
            skipped: [],
            results: [],
          };
        },
      },
    });
    expect(outcome?.applied).toBe(false);
    expect(applyCalled).toBe(false);
    expect(prompts).toHaveLength(0);
  });
});

describe("status network report for public admin pages (L8)", () => {
  it("explicitly states public admin page info comes from the plan rather than a live port probe", () => {
    const base = webWithAdminPage([
      {
        name: "dashboard",
        port: 8080,
        public: {
          hostname: "admin.example.com",
          cloudflareAccess: { allowedEmails: ["ops@example.com"] },
        },
      },
    ]);
    const plan = DeployPlanSchema.parse({
      ...base,
      network: {
        range: "10.200.4.0/24",
        publicSsh: false,
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"A".repeat(43)}=` },
        ],
        devices: [],
        grants: [],
      },
    });
    const lines = networkStatusLines(plan, [], []);
    expect(lines).toContainEqual(
      expect.stringContaining(
        "Public access to the admin page dashboard (TCP port 8080) (from plan): https://admin.example.com (Cloudflare Access (ops@example.com)); planned with port 8080 closed to the internet",
      ),
    );
  });
});
