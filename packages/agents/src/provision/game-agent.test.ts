import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  GAME_AGENT_SERVICE,
  gameAgentBoundsHash,
  gameAgentHostBoundsPath,
  IMAGES,
  runtimeDir,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  projectRunner,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import {
  applyCloudGameAgent,
  cloudGameAgentPlan,
  committedHasGameAgent,
  requireValidGameServerPolicies,
} from "./game-agent";
import { followingPlans } from "./more-plans";
import { deploymentRenderContext } from "./render";
import type { LaterPlan } from "./types";

function gameCloudPlan(agent: Record<string, unknown>): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { agent },
  });
}

describe("cloud game-server standing approval host plan (ADR 0043 D1, N1)", () => {
  it("builds a host plan whose hash changes whenever any bound changes", () => {
    const planA = gameCloudPlan({
      enabled: true,
      allowedActions: ["status", "restart"],
    });
    const planB = gameCloudPlan({
      enabled: true,
      allowedActions: ["status", "restart", "config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: ["motd"] }],
    });

    const hostA = cloudGameAgentPlan(planA, undefined);
    const hostB = cloudGameAgentPlan(planB, gameAgentBoundsHash(planA));
    expect(hostA).toBeDefined();
    expect(hostB).toBeDefined();
    if (!hostA || !hostB) throw new Error("expected host plans");
    expect(hostA.steps).toHaveLength(1);
    expect(hostA.steps[0]?.id).toBe("game-agent");
    expect(hostA.steps[0]?.state).toBe("change");
    expect(hostA.steps[0]?.params.boundsSha256).toBe(gameAgentBoundsHash(planA));
    expect(hostPlanHash(hostA)).not.toBe(hostPlanHash(hostB));

    const inPlace = cloudGameAgentPlan(planA, gameAgentBoundsHash(planA));
    expect(inPlace?.steps[0]?.state).toBe("in-place");

    const disabled = gameCloudPlan({ enabled: false, allowedActions: ["status"] });
    const remove = cloudGameAgentPlan(disabled, gameAgentBoundsHash(planA));
    expect(remove?.steps[0]?.state).toBe("change");
    expect(remove?.steps[0]?.params).toEqual({ app: disabled.app.name, remove: true });

    expect(cloudGameAgentPlan(testPlan(), undefined)).toBeUndefined();
  });

  it("provisions a typed Docker plan through the game-server SecOps policies (feature 089)", () => {
    const plan = gameCloudPlan({
      enabled: true,
      allowedActions: ["status", "restart", "config-edit"],
      writableConfigs: [
        { path: "server.properties", allowedKeys: ["motd"] },
        {
          path: "serverfiles/armarserver_config.json",
          format: "json",
          fields: [
            { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
            { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
          ],
        },
      ],
    });
    expect(() => requireValidGameServerPolicies(plan)).not.toThrow();
    const host = cloudGameAgentPlan(plan, undefined);
    expect(host?.steps[0]?.params.boundsSha256).toBe(gameAgentBoundsHash(plan));
  });

  it("refuses unsafe raw game-server bounds before building or approving a host plan (D6, N2)", () => {
    const base = testPlan();
    const rollingRaw = {
      ...base,
      deploy: { ...base.deploy, strategy: "rolling" as const },
      gameServer: {
        agent: { enabled: true, dataDir: "data", allowedActions: ["status" as const] },
      },
    } as DeployPlan;
    expect(() => requireValidGameServerPolicies(rollingRaw)).toThrow(OpsCrewError);
    expect(() => cloudGameAgentPlan(rollingRaw, undefined)).toThrow(/single container|recreate/i);

    const traversalRaw = {
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" as const },
      gameServer: {
        agent: {
          enabled: true,
          dataDir: "data",
          allowedActions: ["config-edit" as const],
          writableConfigs: [{ path: "../.env", allowedKeys: ["motd"] }],
        },
      },
    } as DeployPlan;
    expect(() => requireValidGameServerPolicies(traversalRaw)).toThrow(OpsCrewError);
  });

  it.each([
    ["on, on a new server", true, false, 1],
    ["off, on a new server", false, false, 0],
    ["off, on a server that had it and can't be reached", false, true, 1],
  ])(
    "names its host plan with --plan-only only when one may follow: %s",
    async (_, enabled, had, count) => {
      const plan = gameCloudPlan({ enabled, allowedActions: ["status", "restart"] });
      const project = await createProject(plan);
      const deps = await createTestPhaseDeps({ root: project.root });
      const later: LaterPlan[] = [];
      const outcome = await applyCloudGameAgent(deps, {
        plan,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        planOnly: true,
        hadGameAgent: had,
        later,
      });
      expect(outcome).toBeUndefined();
      expect(followingPlans({ later })).toHaveLength(count);
    },
  );

  it("applies root-owned bounds via approveAndApplyHostPlan with pinned rootImage and disclosure intro", async () => {
    const plan = gameCloudPlan({
      enabled: true,
      allowedActions: ["status", "restart"],
    });
    const project = await createProject(plan);
    const seen: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      approvalHandler: new ScriptedApprovalHandler((req) => {
        seen.push(req);
        return true;
      }),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const appliedCalls: Array<{ rootImage: string | undefined; planHash: string }> = [];
    const outcome = await applyCloudGameAgent(deps, {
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
        readBoundsSha256: async () => undefined,
        apply: async (_remote, hostPlan, opts) => {
          appliedCalls.push({ rootImage: opts.rootImage, planHash: opts.approvedHash });
          return {
            planHash: opts.approvedHash,
            applied: hostPlan.steps.map((s) => s.id),
            skipped: [],
          };
        },
      },
    });

    expect(outcome?.applied).toBe(true);
    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0]?.rootImage).toBe(IMAGES.caddy.ref);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.details).toContain(gameAgentHostBoundsPath(plan));
    expect(seen[0]?.details).toContain(gameAgentBoundsHash(plan) ?? "");
    expect(seen[0]?.details).toMatch(/root on the server/i);
    expect(seen[0]?.details).toMatch(/deploy user/i);
  });

  it("sets gameAgent: removed and removes root-owned bounds when the whole gameServer block is deleted (S-c)", async () => {
    const plain = testPlan();
    const project = await createProject(plain);
    const composePath = join(project.root, runtimeDir(plain), "compose.yaml");
    await mkdir(dirname(composePath), { recursive: true });
    // Commit compose.yaml WITH opscrew-game-agent, then overwrite working copy WITHOUT it
    // (simulating `--plan-only` or step 4 rewriting compose.yaml before applyCloudGameAgent runs).
    await writeFile(composePath, `services:\n  ${GAME_AGENT_SERVICE}:\n    image: node\n`, "utf8");
    await project.git(project.root, "add", `${runtimeDir(plain)}/compose.yaml`);
    await project.git(project.root, "commit", "-m", "add game agent");
    await writeFile(composePath, "services:\n  app:\n    image: node\n", "utf8");

    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: projectRunner(),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const hadGameAgent = await committedHasGameAgent(project.root, plain, deps.runner);
    expect(hadGameAgent).toBe(true);

    const ctx = await deploymentRenderContext(deps, {
      plan: plain,
      requirements: undefined,
      github: { owner: "acme", repo: "shop" },
      deployPublicKey: "ssh-ed25519 AAAA test",
      cloudflare: undefined,
      hadGameAgent,
    });
    expect(ctx.gameAgent).toBe("removed");

    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const removedSteps: string[] = [];
    const outcome = await applyCloudGameAgent(deps, {
      plan: plain,
      services: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
      },
      phase: "provision",
      command: "opscrew provision",
      hadGameAgent,
      host: {
        readBoundsSha256: async () => "a".repeat(64),
        apply: async (_remote, hostPlan, opts) => {
          removedSteps.push(
            ...hostPlan.steps.map((s) => `${s.id}:${String(s.params.remove ?? false)}`),
          );
          return { planHash: opts.approvedHash, applied: ["game-agent"], skipped: [] };
        },
      },
    });
    expect(outcome?.applied).toBe(true);
    expect(removedSteps).toEqual(["game-agent:true"]);
  });
});
