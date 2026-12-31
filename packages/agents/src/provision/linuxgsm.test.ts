import {
  type HostPlan,
  hostPlanHash,
  type LinuxGsmFacts,
  linuxGsmUfwComment,
  linuxGsmUnitName,
  planLinuxGsm,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, linuxGsmService, renderLinuxGsmPortsHelper, TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import {
  createProject,
  createTestPhaseDeps,
  ownPlan,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { inventoryPlan } from "./__fixtures__/second-app";
import { requireValidGameServerPolicies } from "./game-agent";
import {
  applyCloudLinuxGsm,
  applyOwnLinuxGsm,
  bedrockPreexecutableNote,
  type CloudLinuxGsmHost,
  cloudLinuxGsmPlan,
  droppedRconNote,
  linuxGsmHostPorts,
  linuxGsmPortsOf,
  nativeToDockerWorldNote,
} from "./linuxgsm";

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

  it("provisions a typed native plan through the game-server SecOps policies (feature 089)", () => {
    const base = linuxGsmPlan({ withAgent: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      gameServer: {
        ...base.gameServer,
        agent: {
          ...base.gameServer?.agent,
          allowedActions: ["status", "restart", "config-edit"],
          writableConfigs: [
            {
              path: "serverfiles/armarserver_config.json",
              format: "json",
              fields: [
                { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
                { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
              ],
            },
          ],
        },
      },
    });
    expect(() => requireValidGameServerPolicies(plan)).not.toThrow();
    const host = cloudLinuxGsmPlan(plan, undefined);
    expect(host?.steps.map((step) => step.id)).toContain("linuxgsm");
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

  it("says that the game's config keeps RCON when the plan drops it and no agent can empty its password (091, FR-9113)", async () => {
    const plan = linuxGsmPlan({ serverScript: "armarserver", withAgent: true });
    const agent = plan.gameServer?.agent;
    if (agent === undefined) throw new Error("The plan has no agent.");
    const rcon = {
      port: 19999,
      passwordVar: "RCON_PASSWORD",
      protocol: "bercon",
      dialect: "arma-reforger",
    } as const;
    const install = async (current: Partial<LinuxGsmFacts>) => {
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
      await applyCloudLinuxGsm(deps, {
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
          inspect: async () => ({ ...(await notInstalled()), ...current }),
          apply: async (_remote, hostPlan) => ({
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          }),
        },
      });
      return approvals[0];
    };
    // The new plan may be committed already: what the server's agent has counts.
    const dropped = await install({ nativeAgentRcon: true });
    expect(dropped?.details).toContain(
      "the game's own config keeps RCON on the loopback address with its last password",
    );
    expect(dropped?.details).toContain(
      `/srv/gamesrv/${plan.app.name}/serverfiles/armarserver_config.json`,
    );
    // Without RCON before, no note; and it never changes the plan or its hash.
    const never = await install({});
    expect(never?.details).not.toContain("last password");
    expect(dropped?.planHash).toBe(never?.planHash);

    // An agent that keeps its controls mode and the config helper empties the password itself.
    const current = { nativeAgentRcon: true } as const;
    const withAgent = (part: object): DeployPlan => ({
      ...plan,
      gameServer: { runtime: "linuxgsm", ...plan.gameServer, agent: { ...agent, ...part } },
    });
    const emptied = { controls: [], allowedActions: ["status", "world-backup"] };
    expect(droppedRconNote(withAgent(emptied), current)).toBeUndefined();
    expect(droppedRconNote(withAgent({ controls: [] }), current)).toContain("last password");
    expect(droppedRconNote(withAgent({ rcon }), current)).toBeUndefined();
    expect(droppedRconNote(plan, {})).toBeUndefined();
  });

  it("says how to turn RCON off by hand, in the game's own files (#600)", () => {
    const current = { nativeAgentRcon: true } as const;
    const note = (serverScript: string) => {
      const plan = linuxGsmPlan({ serverScript, withAgent: true });
      const said = droppedRconNote(plan, current);
      if (said === undefined) throw new Error(`No note for ${serverScript}`);
      return said.replaceAll(`/srv/gamesrv/${plan.app.name}`, "HOME");
    };
    expect(note("cssserver")).toContain(
      "empty rcon_password in HOME/serverfiles/cstrike/cfg/cssserver.cfg",
    );
    const starbound = note("sbserver");
    expect(starbound).toContain("set runRconServer to false");
    expect(starbound).toContain("change rconServerPassword");
    // Without the block, LinuxGSM's public password would open their RCON.
    for (const script of ["fctrserver", "inssserver", "rustserver"]) {
      const kept = note(script);
      expect(kept).toContain(
        `Leave OpsCrew's block at the end of HOME/lgsm/config-lgsm/${script}/secrets-${script}.cfg`,
      );
      expect(kept).toContain("run `opscrew provision` before the game starts again");
      expect(kept).not.toContain("To turn RCON off");
    }
    expect(note("dayzserver")).toContain("remove RConPassword and RConPort from");
    expect(note("q3server")).toContain(
      "empty rconpassword in HOME/serverfiles/baseq3/q3server.cfg",
    );
    // Its console stays on, since LinuxGSM stops the game through it: only the password changes.
    expect(note("sdtdserver")).toContain(
      "stop the game, change TelnetPassword in HOME/serverfiles/sdtdserver.xml, and start",
    );
    expect(note("sfserver")).toContain("run server.InvalidateAPITokens");
  });

  it("claims RCON's port for the game on the server (#600)", () => {
    const plan = linuxGsmPlan({ serverScript: "cssserver", withAgent: true });
    expect(linuxGsmHostPorts(plan)).toEqual([]);
    const rcon = { port: 27015, passwordVar: "RCON_PASSWORD", protocol: "source" } as const;
    const agent = plan.gameServer?.agent;
    if (agent === undefined) throw new Error("The plan has no agent.");
    const over: DeployPlan = {
      ...plan,
      gameServer: { ...plan.gameServer, agent: { ...agent, console: "rcon", rcon } },
    } as DeployPlan;
    expect(linuxGsmHostPorts(over)).toEqual(["27015/tcp"]);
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

  it("removes a bare-metal service it finds on the server of a Docker game server, though the history shows none (#398)", async () => {
    const base = testPlan();
    const dockerGame = DeployPlanSchema.parse({ ...base, gameServer: { runtime: "docker" } });
    const { root } = await createProject(dockerGame);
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
    const services = {
      remote: (host: string) => ({
        host,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
    };
    const applied: Record<string, unknown>[] = [];
    const run = (facts: Awaited<ReturnType<NonNullable<CloudLinuxGsmHost["inspect"]>>>) =>
      applyCloudLinuxGsm(deps, {
        plan: dockerGame,
        services,
        phase: "provision",
        command: "opscrew provision",
        hadLinuxGsm: false,
        host: {
          inspect: async () => facts,
          apply: async (_remote, hostPlan) => {
            applied.push(...hostPlan.steps.map((step) => step.params));
            return {
              planHash: hostPlanHash(hostPlan),
              applied: ["linuxgsm"],
              skipped: [],
              results: [],
            };
          },
        },
      });
    const nothing = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: false,
      serverScriptPresent: false,
      unitActive: false,
    };
    // Nothing of it there: no plan, no approval.
    expect(await run(nothing)).toBeUndefined();
    expect(approvals).toHaveLength(0);

    // Its stopped unit is still there: the removal keeps the game's files.
    const outcome = await run({ ...nothing, unitSha256: "a".repeat(64) });
    expect(outcome?.applied).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(applied).toEqual([{ app: dockerGame.app.name, remove: true }]);
  });

  it("never inspects the server for an app that is no game server, or as a login without root", async () => {
    const base = testPlan();
    const ownTarget = {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      edge: "caddy",
    } as const;
    const plain = DeployPlanSchema.parse({ ...base, target: ownTarget });
    const dockerGame = DeployPlanSchema.parse({ ...plain, gameServer: { runtime: "docker" } });
    const { root } = await createProject(plain);
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    let inspections = 0;
    const own = (plan: DeployPlan, privilege?: "sudo-password") =>
      applyOwnLinuxGsm(deps, {
        plan,
        remote: { host: SERVER_IPV4, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
        ...(privilege === undefined ? {} : { privilege }),
        phase: "provision",
        command: "opscrew provision",
        hadLinuxGsm: false,
        host: {
          inspect: async () => {
            inspections++;
            return {
              userPresent: false,
              homePresent: false,
              tmuxDirPresent: false,
              serverScriptPresent: false,
              unitActive: false,
            };
          },
        },
      });
    expect(await own(plain)).toBeUndefined();
    expect(await own(dockerGame, "sudo-password")).toBeUndefined();
    expect(inspections).toBe(0);
    expect(await own(dockerGame)).toBeUndefined();
    expect(inspections).toBe(1);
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

  it("warns in the provision summary once when switching from native LinuxGSM to Docker, emits no note when removing gameServer, and keeps host plans and hashes byte-identical (T9213, FR-9271, D12)", async () => {
    const nativePlan = linuxGsmPlan({ serverScript: "armarserver" });
    expect(nativeToDockerWorldNote(nativePlan)).toBeUndefined();

    // (a) Removing `gameServer` entirely produces NO native-to-Docker note.
    const removedGameServer = testPlan();
    expect(removedGameServer.gameServer).toBeUndefined();
    expect(nativeToDockerWorldNote(removedGameServer)).toBeUndefined();

    const base = testPlan();
    const dockerGame = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const note = nativeToDockerWorldNote(dockerGame);
    expect(note).toContain(`/srv/gamesrv/${dockerGame.app.name}`);
    expect(note).toContain("opscrew game migrate");

    const installedFacts = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
      envPresent: false,
      serverScriptPresent: true,
      unitActive: true,
    };

    // (c) D12 byte identity: host plans and SHA-256 hashes are identical with and without the note.
    const expectedHostPlan = planLinuxGsm({
      app: dockerGame.app.name,
      enabled: false,
      keepAgentBounds: false,
      current: installedFacts,
    });
    const expectedHash = hostPlanHash(expectedHostPlan);
    const withNotePlan = cloudLinuxGsmPlan(dockerGame, installedFacts, { removing: true });
    const withoutNotePlan = cloudLinuxGsmPlan(removedGameServer, installedFacts, {
      removing: true,
    });
    expect(withNotePlan).toEqual(expectedHostPlan);
    expect(withoutNotePlan).toEqual(expectedHostPlan);
    expect(withNotePlan && hostPlanHash(withNotePlan)).toBe(expectedHash);
    expect(withoutNotePlan && hostPlanHash(withoutNotePlan)).toBe(expectedHash);

    const makeRemote = () => ({
      remote: (host: string) => ({
        host,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
    });

    // (a) applyCloudLinuxGsm when removing gameServer entirely shows NO note.
    {
      const { root } = await createProject(removedGameServer);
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

      const outcome = await applyCloudLinuxGsm(deps, {
        plan: removedGameServer,
        services: makeRemote(),
        phase: "provision",
        command: "opscrew provision",
        hadLinuxGsm: true,
        host: {
          inspect: async () => installedFacts,
          apply: async (_remote, hostPlan) => ({
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          }),
        },
      });
      expect(outcome?.applied).toBe(true);
      expect(outcome?.hash).toBe(expectedHash);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.details).not.toContain("starts a fresh world");
      expect(approvals[0]?.details).not.toContain("opscrew game migrate");
      expect(approvals[0]?.planHash).toBe(expectedHash);
    }

    // (b) Native -> Docker shows the note exactly once in the summary/approval, and omits it when
    // `skipNativeToDockerNote` is set (already shown by provisionFlow's approvalNotes).
    {
      const { root } = await createProject(dockerGame);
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

      const outcome = await applyCloudLinuxGsm(deps, {
        plan: dockerGame,
        services: makeRemote(),
        phase: "provision",
        command: "opscrew provision",
        hadLinuxGsm: true,
        host: {
          inspect: async () => installedFacts,
          apply: async (_remote, hostPlan) => ({
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          }),
        },
      });

      expect(outcome?.applied).toBe(true);
      expect(outcome?.hash).toBe(expectedHash);
      expect(approvals).toHaveLength(1);
      const details = approvals[0]?.details ?? "";
      expect(details.match(/opscrew game migrate/g)).toHaveLength(1);
      expect(details).toContain(`/srv/gamesrv/${dockerGame.app.name}`);
      expect(approvals[0]?.planHash).toBe(expectedHash);

      const skippedApprovals: ApprovalRequest[] = [];
      const deps2 = await createTestPhaseDeps({
        root,
        approvalHandler: new ScriptedApprovalHandler((req) => {
          skippedApprovals.push(req);
          return true;
        }),
      });
      await ensureDeployKey(deps2.paths, deps2.redactor);
      await recordServerAddress(deps2.paths, { ipv4: SERVER_IPV4 });
      const skipped = await applyCloudLinuxGsm(deps2, {
        plan: dockerGame,
        services: makeRemote(),
        phase: "provision",
        command: "opscrew provision",
        hadLinuxGsm: true,
        skipNativeToDockerNote: true,
        host: {
          inspect: async () => installedFacts,
          apply: async (_remote, hostPlan) => ({
            planHash: hostPlanHash(hostPlan),
            applied: ["linuxgsm"],
            skipped: [],
            results: [],
          }),
        },
      });
      expect(skipped?.hash).toBe(expectedHash);
      expect(skippedApprovals[0]?.details).not.toContain("opscrew game migrate");
    }
  });
});

/**
 * A Valheim world on `base` (a cloud server by default) with its ports: 2456/udp written as
 * LinuxGSM's `port` and 2457/udp the game derives, moved by `offset`, and `file`, a config field
 * written through the ports helper, when given.
 */
function portedGame(
  offset: number,
  base: DeployPlan = testPlan(),
  file?: { file: string; format: "json"; pointer: string },
): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: [
        { port: 2456 + offset, protocol: "udp" },
        { port: 2457 + offset, protocol: "udp" },
      ],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: [
          {
            name: "game",
            protocol: "udp",
            default: 2456,
            set: [{ lgsm: "port" }, ...(file === undefined ? [] : [file])],
          },
          { name: "query", protocol: "udp", default: 2457, set: "derived" },
        ],
        ...(offset === 0 ? {} : { portOffset: offset }),
      },
    },
  });
}

/** An inspection of a server where the game isn't installed yet. */
const notInstalled = async () => ({
  userPresent: false,
  homePresent: false,
  tmuxDirPresent: false,
  serverScriptPresent: false,
  unitActive: false,
});

describe("a native game's ports in the linuxgsm step (094 T9412)", () => {
  it("moves each written port by portOffset, and writes nothing for a derived one", () => {
    expect(linuxGsmPortsOf(portedGame(10))).toEqual({
      variables: [{ name: "port", value: 2466 }],
      files: [],
    });
    expect(linuxGsmHostPorts(portedGame(10))).toEqual(["2466/udp", "2467/udp"]);
    expect(linuxGsmPortsOf(linuxGsmPlan({}))).toBeUndefined();
    expect(linuxGsmHostPorts(linuxGsmPlan({}))).toEqual([]);
  });

  it("writes nothing for the port the agent's RCON writes, and still counts it (091, plan.md Q9)", () => {
    const base = portedGame(10);
    const linuxgsm = base.gameServer?.linuxgsm;
    const rcon = { name: "rcon", protocol: "udp", default: 19999, public: false, set: "agent" };
    const plan = DeployPlanSchema.parse({
      ...base,
      gameServer: {
        ...base.gameServer,
        linuxgsm: {
          ...linuxgsm,
          serverScript: "armarserver",
          ports: [...(linuxgsm?.ports ?? []), rcon],
        },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status"],
          rcon: {
            port: 20009,
            passwordVar: "RCON_PASSWORD",
            protocol: "bercon",
            dialect: "arma-reforger",
          },
        },
      },
    });
    expect(linuxGsmPortsOf(plan)).toEqual(linuxGsmPortsOf(base));
    expect(linuxGsmHostPorts(plan)).toEqual(["2466/udp", "2467/udp", "20009/udp"]);
  });

  it("brings the ports helper with a field of the game's config file", () => {
    const file = { file: "server_config.json", format: "json" as const, pointer: "/port" };
    expect(linuxGsmPortsOf(portedGame(10, testPlan(), file))).toEqual({
      variables: [{ name: "port", value: 2466 }],
      files: [{ ...file, value: 2466 }],
      helper: renderLinuxGsmPortsHelper().script,
    });
  });

  it("opens the game's public ports in ufw under its own comment on a server OpsCrew created", () => {
    const plan = portedGame(10);
    const step = cloudLinuxGsmPlan(plan, undefined)?.steps[0];
    expect(step?.params).toMatchObject({
      ufwPublicPorts: "2466/udp 2467/udp",
      ufwComment: linuxGsmUfwComment(plan.app.name),
    });
    expect(String(step?.params.portVariables)).toContain("2466");
  });

  it("binds the picked portOffset to the host plan's SHA-256 hash (constitution I)", () => {
    const hash = (offset: number) => {
      const hostPlan = cloudLinuxGsmPlan(portedGame(offset), undefined);
      if (hostPlan === undefined) throw new Error("expected a host plan");
      return hostPlanHash(hostPlan);
    };
    expect(hash(10)).not.toBe(hash(0));
    expect(hash(20)).not.toBe(hash(10));
    expect(hash(10)).toBe(hash(10));
  });

  it("installs a second app's native game as root through its login's Docker, as on a cloud server", async () => {
    const plan = portedGame(10, inventoryPlan());
    const { root } = await createProject(plan);
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    let seenPorts: unknown;
    let seenRootImage: string | undefined;
    let params: Record<string, unknown> | undefined;
    const outcome = await applyOwnLinuxGsm(deps, {
      plan,
      remote: { host: SERVER_IPV4, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      privilege: "docker",
      phase: "provision",
      command: "opscrew provision",
      host: {
        inspect: async (_remote, _app, _script, ports) => {
          seenPorts = ports;
          return notInstalled();
        },
        apply: async (_remote, hostPlan, opts) => {
          seenRootImage = opts.rootImage;
          params = hostPlan.steps[0]?.params;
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
    expect(seenRootImage).toBe(SECOND_APP_ROOT_IMAGE);
    expect(seenPorts).toEqual(linuxGsmPortsOf(plan));
    expect(params).toMatchObject({
      ufwPublicPorts: "2466/udp 2467/udp",
      ufwComment: linuxGsmUfwComment("inventory"),
    });
  });

  it("leaves ufw to the host plan's own step on the user's own server", () => {
    const step = cloudLinuxGsmPlan(portedGame(10, ownPlan()), undefined)?.steps[0];
    expect(step?.params).not.toHaveProperty("ufwPublicPorts");
    expect(step?.params).not.toHaveProperty("ufwComment");
  });

  it("keeps the app's public ports in ufw when provision switches the game to Docker on the user's own server, bound to the plan's hash", async () => {
    const base = ownPlan();
    const dockerGame = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        publicPorts: [
          { port: 2456, protocol: "udp" },
          { port: 2457, protocol: "udp" },
        ],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const { root } = await createProject(dockerGame);
    const approvals: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler((request) => {
        approvals.push(request);
        return true;
      }),
    });
    const installed = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
      serverScriptPresent: true,
      unitActive: true,
    };
    let applied: HostPlan | undefined;
    const outcome = await applyOwnLinuxGsm(deps, {
      plan: dockerGame,
      remote: { host: SERVER_IPV4, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      phase: "provision",
      command: "opscrew provision",
      hadLinuxGsm: true,
      host: {
        inspect: async () => installed,
        apply: async (_remote, hostPlan) => {
          applied = hostPlan;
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
    const removal = applied?.steps.find((step) => step.id === "linuxgsm");
    // ufw-docker lets the Docker game server's published ports in through ufw: they stay allowed.
    expect(removal?.params).toMatchObject({ remove: true, retainPorts: "2456/udp 2457/udp" });
    expect(removal?.title).toContain("ufw keeps allowing 2456/udp and 2457/udp");
    if (applied === undefined) throw new Error("expected the removal's host plan");
    const without = planLinuxGsm({
      app: dockerGame.app.name,
      enabled: false,
      keepAgentBounds: false,
      current: installed,
    });
    expect(approvals[0]?.planHash).toBe(hostPlanHash(applied));
    expect(hostPlanHash(applied)).not.toBe(hostPlanHash(without));
  });

  it("warns during provision when an mcbserver config sets preexecutable (#651)", () => {
    const mcb = linuxGsmPlan({ serverScript: "mcbserver" });
    const other = linuxGsmPlan({ serverScript: "valheimserver" });
    expect(bedrockPreexecutableNote(mcb, undefined)).toBeUndefined();
    expect(
      bedrockPreexecutableNote(other, { bedrockPreexecutable: "mcbserver.cfg" }),
    ).toBeUndefined();
    const note = bedrockPreexecutableNote(mcb, { bedrockPreexecutable: "mcbserver.cfg" });
    expect(note).toContain("/srv/gamesrv/shop/lgsm/config-lgsm/mcbserver/mcbserver.cfg");
    expect(note).toContain("preexecutable");
    expect(note).toContain("server-public-ip=<public-ip>");
    expect(note).toContain("/srv/gamesrv/shop/serverfiles/server.properties");
  });
});
