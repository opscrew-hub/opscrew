import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  ED25519_FINGERPRINT,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  FakeSwarmManager,
  freshFacts,
  OWN_IPV4,
  ownPlan,
  ownSwarmPlan,
  PUBLIC_CHANGES,
} from "@opscrew/agents/testing";
import type { ApprovalHandler } from "@opscrew/contracts";
import { RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { type DeployProject, deployProject } from "../ui/__fixtures__/deploy";
import { GIT, git, projectContext, run } from "../ui/__fixtures__/harness";
import {
  fakeHome,
  OwnRunner,
  ownProvisionServices,
  ownServices,
  recordOwnLogin,
} from "../ui/__fixtures__/own";
import { PLAN_ONLY_FILES_NOTE } from "../ui/deploy";

let project: DeployProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

interface Setup {
  host?: FakeHostServer;
  approvals?: ApprovalHandler;
}

/** A non-interactive context (the real `--approve`/`--yes` handler) with own-server fakes. */
async function context(p: DeployProject, options: Setup = {}) {
  const engine = new FakeEngine({ changes: PUBLIC_CHANGES, planJson: {} });
  const github = new FakeGitHub();
  const host = options.host ?? new FakeHostServer();
  const ctx = projectContext(p, {
    services: {
      runner: new OwnRunner(),
      ...(options.approvals === undefined ? {} : { approvalHandler: options.approvals }),
    },
  });
  const own = ownServices(host, await fakeHome(p));
  withServices(ctx, { provision: ownProvisionServices(engine, github, own) });
  return { ctx, engine, github, host };
}

async function ownProject(): Promise<DeployProject> {
  const p = await deployProject(ownPlan());
  await recordOwnLogin(p);
  return p;
}

/** Approves every request, with what a plan asks the user to type. */
const APPROVE_ALL: ApprovalHandler = {
  request: async (request) => ({
    approved: true,
    approver: "test",
    decidedAt: "2026-12-26T00:00:00.000Z",
    ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
  }),
};

/** The labelled hashes printed by a `--plan-only` run on an own server. */
function printedHashes(output: string): { cloudflare: string; infra: string; host: string } {
  const cloudflare = /Cloudflare plan:\s+([0-9a-f]{64})/.exec(output)?.[1];
  const infra = /infrastructure \(Cloudflare\):\s+([0-9a-f]{64})/.exec(output)?.[1];
  const host = /host plan for your server:\s+([0-9a-f]{64})/.exec(output)?.[1];
  if (cloudflare === undefined || infra === undefined || host === undefined) {
    throw new Error(`No plan hashes in:\n${output}`);
  }
  return { cloudflare, infra, host };
}

describe.skipIf(GIT === undefined)("opscrew provision on a server the user owns", () => {
  it("--plan-only prints both hashes and one command; repeated --approve applies exactly those plans", async () => {
    project = await ownProject();
    const first = await context(project);
    const planOnly = ["provision", "--plan-only", "--host-key", ED25519_FINGERPRINT, "--yes"];
    expect(await run(first.ctx, ...planOnly), first.ctx.errors).toBe(0);
    expect(first.ctx.output).toContain(PLAN_ONLY_FILES_NOTE);
    expect(first.engine.calls).not.toContain("apply");
    expect(first.host.applies).toEqual([]);
    const { cloudflare, infra, host } = printedHashes(first.ctx.output);
    expect(first.ctx.output).toContain(
      `    opscrew provision --approve ${cloudflare} --approve ${infra} --approve ${host} --host-key ${ED25519_FINGERPRINT} --yes\n`,
    );
    // The host key is pinned on this first connection; the address stays in the local state.
    const paths = resolveProjectPaths(project.root, { env: project.env });
    expect(await readFile(paths.files.knownHosts, "utf8")).toContain(OWN_IPV4);

    const second = await context(project);
    const approve = [
      "provision",
      "--approve",
      cloudflare,
      "--approve",
      infra,
      "--approve",
      host,
      "--yes",
    ];
    expect(await run(second.ctx, ...approve), second.ctx.errors).toBe(0);
    expect(second.engine.applied[0]?.approval.approvedPlanHash).toBe(infra);
    expect(second.host.applies).toHaveLength(1);
    expect(second.host.applies[0]?.options.approvedHash).toBe(host);
    const plan = await readArtifact("plan", path.join(project.root, "opscrew", "plan.yaml"));
    expect(plan.approvals.map((a) => [a.kind, a.planHash])).toEqual([
      ["cloudflare-apply", cloudflare],
      ["iac-apply", infra],
      ["host-apply", host],
    ]);
    expect(second.ctx.output).toContain(
      "before you merge the first deploy, run `opscrew benchmark` if you want to know what the new server can do",
    );
    // The CLI names no address for an own server (the agents keep it in the local state).
    expect(second.ctx.output).not.toContain("Created or updated the server at");
    expect(await readFile(paths.files.plan, "utf8")).not.toContain(OWN_IPV4);
    expect(second.ctx.output).toContain("`opscrew verify`");
  });

  it("grants the host plan only for a listed hash: the infrastructure hash alone stops before the server changes", async () => {
    project = await ownProject();
    const first = await context(project);
    await run(first.ctx, "provision", "--plan-only", "--host-key", ED25519_FINGERPRINT, "--yes");
    const { cloudflare, infra, host } = printedHashes(first.ctx.output);

    const second = await context(project);
    const approve = ["provision", "--approve", cloudflare, "--approve", infra, "--yes"];
    expect(await run(second.ctx, ...approve)).toBe(1);
    expect(second.engine.applied).toHaveLength(1);
    expect(second.host.applies).toEqual([]);
    expect(second.ctx.errors).toContain("The host plan was not approved");
    expect(second.ctx.errors).toContain(`--approve ${host}`);
  });

  it("never grants the host plan through --yes", async () => {
    project = await ownProject();
    const { ctx, engine, host } = await context(project);
    expect(await run(ctx, "provision", "--host-key", ED25519_FINGERPRINT, "--yes")).toBe(1);
    expect(engine.calls).not.toContain("apply");
    expect(host.applies).toEqual([]);
  });

  it("needs --host-key on the first connection when nobody can confirm it, and names the fingerprint", async () => {
    project = await ownProject();
    const { ctx, host } = await context(project);
    expect(await run(ctx, "provision", "--plan-only", "--yes")).toBe(1);
    expect(ctx.errors).toContain("--host-key");
    expect(ctx.errors).toContain(ED25519_FINGERPRINT);
    expect(host.inspections).toBe(0);
  });

  it("stops with a plain message when a different host key is pinned", async () => {
    project = await deployProject(ownPlan());
    await recordOwnLogin(project, { hostKey: `SHA256:${"A".repeat(43)}` });
    const { ctx, host } = await context(project);
    expect(await run(ctx, "provision", "--plan-only", "--yes")).toBe(1);
    expect(ctx.errors).toContain("changed since you confirmed it");
    expect(host.inspections).toBe(0);
  });

  it("--password-logins keep is the explicit choice a server with password-only users needs", async () => {
    project = await ownProject();
    const facts = freshFacts();
    facts.loginUsers = [
      { name: "root", uid: 0, password: false, keys: true },
      { name: "alice", uid: 1000, password: true, keys: false },
    ];
    const blocked = await context(project, { host: new FakeHostServer(facts) });
    const base = ["provision", "--plan-only", "--host-key", ED25519_FINGERPRINT, "--yes"];
    expect(await run(blocked.ctx, ...base)).toBe(1);
    expect(blocked.ctx.errors).toContain("--password-logins");

    const kept = await context(project, { host: new FakeHostServer(facts) });
    expect(await run(kept.ctx, ...base, "--password-logins", "keep"), kept.ctx.errors).toBe(0);
    const { host } = printedHashes(kept.ctx.output);
    expect(kept.ctx.output).toContain(
      `--approve ${host} --host-key ${ED25519_FINGERPRINT} --password-logins keep --yes`,
    );
  });

  it("rejects malformed flags with exit 2", async () => {
    project = await ownProject();
    const { ctx, engine } = await context(project);
    expect(await run(ctx, "provision", "--password-logins", "maybe")).toBe(2);
    expect(await run(ctx, "provision", "--approve", "a".repeat(64), "--approve", "nope")).toBe(2);
    expect(ctx.errors).toContain("--approve expects the 64-character SHA-256 plan hash");
    expect(await run(ctx, "provision", "--host-key", "not-a-fingerprint", "--plan-only")).toBe(2);
    expect(ctx.errors).toContain("--host-key expects");
    expect(engine.calls).toEqual([]);
  });

  it("shows the own-server options in --help", async () => {
    project = await ownProject();
    const { ctx } = await context(project);
    expect(await run(ctx, "provision", "--help")).toBe(0);
    for (const option of ["--host-key <fingerprint>", "--password-logins <choice>", "--approve"]) {
      expect(ctx.output).toContain(option);
    }
    expect(ctx.output).toMatch(/once per plan/);
  });
});

describe.skipIf(GIT === undefined)(
  "opscrew provision on the user's own Docker Swarm (#619)",
  () => {
    it("says at the end of each run which command puts a version live", async () => {
      project = await deployProject(ownSwarmPlan());
      await recordOwnLogin(project, { serve: "dns-only", swarm: true });
      const manager = new FakeSwarmManager();
      const github = new FakeGitHub();
      const provision = async (...args: string[]) => {
        const ctx = projectContext(project as DeployProject, {
          services: { runner: new OwnRunner(), approvalHandler: APPROVE_ALL },
        });
        withServices(ctx, {
          provision: {
            github,
            own: { remote: () => manager.remote },
            sleep: async () => undefined,
          },
        });
        const code = await run(ctx, "provision", "--host-key", ED25519_FINGERPRINT, ...args);
        expect(code, ctx.errors).toBe(0);
        return ctx.output;
      };
      expect(await provision("--plan-only")).toContain("has no image of the app");
      expect(await provision()).toContain(
        "run `opscrew provision` again on the updated main: it deploys the app to your Swarm",
      );
      // The user merges the pull request, and the workflow builds the image.
      const { env, root } = project;
      await git(env, root, "checkout", "main");
      await git(env, root, "merge", "opscrew/deploy-setup");
      await git(env, root, "push", "origin", "main");
      const digest = `sha256:${"a".repeat(64)}`;
      github.registry.build(digest, {
        runId: 42,
        commit: "c".repeat(40),
        environment: "prod",
        branch: "main",
      });
      github.registry.tags.set("opscrew-prod.next", digest);
      const live = await provision();
      expect(manager.inputs("swarm-deploy")).toHaveLength(1);
      expect(live).toContain("`opscrew verify`");
      expect(live).toContain("A push deploys nothing by itself");
      expect(live).not.toContain("merging it deploys the app");
    });

    it("lists in the report each plan beside the stack that wasn't approved, with its hash (113)", async () => {
      const base = ownSwarmPlan();
      project = await deployProject(
        DeployPlanSchema.parse({
          ...base,
          observability: {
            check: { enabled: true, intervalMinutes: 5 },
            beszel: {
              enabled: true,
              version: "0.21.1",
              mode: "hub",
              access: "local",
              memoryMb: { hub: 192, agent: 64 },
            },
          },
          snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
          scaling: {
            swarmAutoscale: {
              app: base.app.name,
              environment: "prod",
              billing: "kept",
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              web: {
                minCopies: 2,
                maxCopies: 5,
                triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
              },
            },
          },
        }),
      );
      await recordOwnLogin(project, { serve: "dns-only", swarm: true });
      const manager = new FakeSwarmManager();
      const github = new FakeGitHub();
      const digest = `sha256:${"a".repeat(64)}`;
      github.registry.build(digest, {
        runId: 42,
        commit: "c".repeat(40),
        environment: "prod",
        branch: "main",
      });
      github.registry.tags.set("opscrew-prod.next", digest);
      const file = path.join(project.dir, "report.json");
      const report = async (...args: string[]) => {
        const ctx = projectContext(project as DeployProject, {
          services: { runner: new OwnRunner() },
        });
        withServices(ctx, {
          provision: {
            github,
            own: { remote: () => manager.remote },
            sleep: async () => undefined,
          },
        });
        const flags = ["--host-key", ED25519_FINGERPRINT, "--yes", ...args];
        expect(await run(ctx, "--report", file, "provision", ...flags), ctx.errors).toBe(0);
        return RunReportSchema.parse(JSON.parse(await readFile(file, "utf8")));
      };
      const planned = (await report("--plan-only")).plans.map(({ planHash }) => planHash);
      expect(planned).toHaveLength(4);
      const [stack = "", ...beside] = planned;

      // Only the stack's own plan is approved: the run ends well, and says what it left out.
      const { status, plans } = await report("--approve", stack);
      expect(status).toBe("ok");
      expect(manager.inputs("swarm-deploy")).toHaveLength(1);
      const hashed = plans.filter(({ planHash }) => planHash !== undefined);
      expect(hashed.map(({ planHash, approved }) => [planHash, approved])).toEqual([
        [stack, true],
        ...beside.map((hash) => [hash, false]),
      ]);
    });
  },
);
