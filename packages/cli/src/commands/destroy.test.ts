import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type DestroyServices, readServerAddresses } from "@opscrew/agents";
import {
  appWithProgram,
  createdServer,
  FakeDestroyGitHub,
  FakeServerPool,
  FakeServers,
  firstAppLook,
  NO_ANSWER,
  NO_PROGRAM,
  POOL_RECORD,
  recordedApp,
  ScriptedDestroyEngine,
  testPlan,
} from "@opscrew/agents/testing";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  RemoteExec,
} from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { cloudTarget } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { type DeployProject, DeployRunner, deployProject } from "../ui/__fixtures__/deploy";
import { CANCEL, GIT, projectContext, run, ScriptedPrompts } from "../ui/__fixtures__/harness";

let project: DeployProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** Answers yes to whatever reaches it and records the requests. */
class RecordingApprovals implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return { approved: true, approver: "test", decidedAt: "2026-10-12T12:00:00.000Z" };
  }
}

async function setup(
  options: { interactive?: boolean; typed?: unknown; services?: DestroyServices } = {},
) {
  project = await deployProject(
    testPlan({ deployed: true, httpAllowedFrom: "any", userSecret: false }),
  );
  const approvals = new RecordingApprovals();
  const prompts = new ScriptedPrompts(options.typed === undefined ? [] : [options.typed]);
  const ctx = projectContext(project, {
    interactive: options.interactive ?? false,
    services: { runner: new DeployRunner(), approvalHandler: approvals, prompts },
  });
  const paths = resolveProjectPaths(project.root, { env: ctx.env });
  await mkdir(paths.files.tfstateDir, { recursive: true });
  await writeFile(
    path.join(paths.files.tfstateDir, "prod.tfstate"),
    '{"version":4,"resources":[{}]}',
  );
  await mkdir(path.join(project.root, "opscrew/infra/prod"), { recursive: true });
  await writeFile(
    path.join(project.root, "opscrew/infra/prod/variables.tf"),
    'variable "delete_protection" {\n  type    = bool\n  default = true\n}\n',
  );
  await mkdir(paths.projectHomeDir, { recursive: true });
  await writeFile(
    paths.files.statePassphrase,
    `${"p".repeat(43)}
`,
  );
  const engine = new ScriptedDestroyEngine();
  const servers = new FakeServers();
  const github = new FakeDestroyGitHub();
  withServices(ctx, {
    destroy: {
      engine: async () => engine,
      provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      servers,
      cloudflare: null,
      github,
      sleep: async () => undefined,
      // No app from another repository on the server.
      otherApps: await firstAppLook(paths),
      ...options.services,
    },
  });
  const fakes = {
    /** The plan kinds applied, in order. */
    applied: () => engine.applied.map((apply) => apply.kind),
    /** The ids of the servers snapshotted, in order. */
    snapshots: () => servers.snapshots.map((snapshot) => snapshot.serverId),
    deletedSecrets: github.deleted,
  };
  return { ctx, fakes, approvals, prompts, paths };
}

describe.skipIf(!GIT)("opscrew destroy", () => {
  it("names no provider in --help", async () => {
    const { ctx } = await setup();
    expect(await run(ctx, "destroy", "--help")).toBe(0);
    expect(ctx.output).toContain("Take a snapshot of the server first");
    expect(ctx.output).toContain("Do not take a snapshot of the server first");
    expect(ctx.output).not.toMatch(/hetzner|digitalocean/i);
  });

  it("refuses a non-interactive run without --confirm and says how to run it", async () => {
    const { ctx, fakes } = await setup();
    expect(await run(ctx, "destroy")).toBe(1);
    expect(ctx.errors).toContain("opscrew destroy --confirm shop");
    expect(fakes.applied()).toEqual([]);
    expect(fakes.snapshots()).toEqual([]);
  });

  it("refuses a --confirm that is not the server name before anything happens", async () => {
    const { ctx, fakes } = await setup();
    expect(await run(ctx, "destroy", "--confirm", "shpo")).toBe(1);
    expect(ctx.errors).toContain("does not match the server name");
    expect(fakes.applied()).toEqual([]);
    expect(fakes.snapshots()).toEqual([]);
  });

  it("tears everything down without prompts with --confirm <server name>", async () => {
    const { ctx, fakes, approvals, paths } = await setup();
    expect(await run(ctx, "destroy", "--confirm", "shop")).toBe(0);
    expect(fakes.snapshots()).toEqual(["4711"]);
    expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
    expect(fakes.deletedSecrets).toContain("OPSCREW_HOST");
    expect(approvals.requests).toEqual([]);
    const plan = await readArtifact("plan", paths.files.plan);
    expect(plan.deployment.destroyedAt).toBeDefined();
    expect((await readServerAddresses(paths)).deployment).toBeUndefined();
    expect(ctx.output).toContain("`opscrew provision` to deploy again");
  });

  it("tears down a plan with web copies on demand and no pool, saying they are left out (100)", async () => {
    const { ctx, fakes, paths } = await setup();
    const file = paths.files.plan;
    await writeFile(
      file,
      `${await readFile(file, "utf8")}scaling:\n  autoscale:\n    app: shop\n    environment: prod\n    poolMode: on-demand\n    statelessCopies: [pool-1, pool-2]\n    minCopies: 1\n    maxCopies: 3\n    triggers:\n      - { metric: cpu_percent, scaleOutAbove: 70, scaleInBelow: 25 }\n    monthlyBudgetCap: { amount: 40, currency: EUR }\n`,
    );
    expect(await run(ctx, "destroy", "--confirm", "shop")).toBe(0);
    expect(ctx.errors).toMatch(/scaling\.pool is required.*goes on without it/);
    expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
    const plan = await readArtifact("plan", file);
    expect(plan.deployment.destroyedAt).toBeDefined();
    expect(plan.scaling).toBeUndefined();
  });

  it("skips the snapshot when no data lives only on the server, unless --snapshot asks", async () => {
    const { ctx, fakes, paths } = await setup();
    const plan = await readArtifact("plan", paths.files.plan);
    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      services: plan.services.filter((service) => service.kind !== "postgres"),
      target: { ...cloudTarget(plan.target), backups: false },
    });
    expect(await run(ctx, "destroy", "--confirm", "shop", "--snapshot")).toBe(0);
    expect(fakes.snapshots()).toEqual(["4711"]);
  });

  it("takes no snapshot by default when no data lives only on the server", async () => {
    const { ctx, fakes, paths } = await setup();
    const plan = await readArtifact("plan", paths.files.plan);
    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      services: plan.services.filter((service) => service.kind !== "postgres"),
      target: { ...cloudTarget(plan.target), backups: false },
    });
    expect(await run(ctx, "destroy", "--confirm", "shop")).toBe(0);
    expect(fakes.snapshots()).toEqual([]);
    expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
  });

  it("changes nothing when the typed name is wrong, not even a snapshot", async () => {
    const { ctx, fakes, prompts } = await setup({ interactive: true, typed: "shpo" });
    expect(await run(ctx, "destroy")).toBe(1);
    expect(prompts.calls[0]?.message).toContain("Type shop to delete everything listed above");
    expect(ctx.errors).toContain("nothing was deleted and nothing was changed");
    expect(fakes.applied()).toEqual([]);
    expect(fakes.snapshots()).toEqual([]);
  });

  it("changes nothing when the prompt is cancelled", async () => {
    const { ctx, fakes } = await setup({ interactive: true, typed: CANCEL });
    expect(await run(ctx, "destroy")).toBe(1);
    expect(fakes.applied()).toEqual([]);
  });

  it("deletes after the typed name and still asks before removing the GitHub secrets", async () => {
    const { ctx, fakes, approvals } = await setup({ interactive: true, typed: "shop" });
    expect(await run(ctx, "destroy", "--no-snapshot")).toBe(0);
    expect(fakes.snapshots()).toEqual([]);
    expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
    expect(approvals.requests.map((r) => r.kind)).toEqual(["github-secrets"]);
    expect(ctx.output).toContain("confirmed with the server name");
  });

  describe("with servers on demand (100, T10021)", () => {
    /** `app` as `on` says; the provider has web-9. */
    async function withPool(on: "program" | "silent" | "made anew") {
      const pool = new FakeServerPool(createdServer("web-9", 1));
      let remote: DestroyServices["remote"];
      const world = await setup({
        services: { serverPool: pool.open, remote: (host) => remote?.(host) as RemoteExec },
      });
      const { paths } = world;
      const app = await recordedApp(paths, on === "silent" ? NO_ANSWER : NO_PROGRAM);
      remote = on === "program" ? appWithProgram(pool).remote : app.remote;
      const record = path.join(paths.stateDir, "pool.json");
      await writeFile(record, JSON.stringify(POOL_RECORD));
      return { ...world, pool, record: async () => JSON.parse(await readFile(record, "utf8")) };
    }
    /** The arguments of the last command `text` prints that has an `--approve`. */
    const printed = (text: string) => {
      const command = /opscrew (destroy(?: --[a-z-]+(?: [a-z0-9-]+)?)* --approve [^\n`]*)/g;
      const found = [...text.matchAll(command)].at(-1)?.[1];
      if (found === undefined) throw new Error(`no command in: ${text}`);
      return found.trim().replace(/\.$/, "").split(" ");
    };

    it("runs in a script with exactly the command a refused run prints", async () => {
      for (const on of ["program", "silent", "made anew"] as const) {
        const { ctx, fakes, pool, record, approvals } = await withPool(on);
        expect(await run(ctx, "destroy", "--no-snapshot", "--confirm", "shop"), on).toBe(1);
        expect(ctx.errors).toMatch(/go on costing money|Nothing on /);
        expect([fakes.applied(), pool.deleted, pool.resources.length], on).toEqual([[], [], 2]);
        expect(await record()).toEqual(POOL_RECORD);

        const args = printed(ctx.errors);
        expect(args.slice(0, 4)).toEqual(["destroy", "--no-snapshot", "--confirm", "shop"]);
        expect(args.slice(-2)).toEqual(["--confirm", "shop-prod"]);
        expect(await run(ctx, ...args), `${on}: ${ctx.errors}`).toBe(0);
        expect(pool.resources).toEqual([]);
        expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
        expect(await record()).toEqual({ version: 1, gone: true });
        expect(approvals.requests).toEqual([]);
        await project?.cleanup();
      }
    });

    it("prints with --plan-only the command that then runs", async () => {
      const { ctx, fakes, pool } = await withPool("program");
      expect(await run(ctx, "destroy", "--plan-only", "--no-snapshot")).toBe(0);
      expect([fakes.applied(), pool.resources.length]).toEqual([[], 2]);
      const args = printed(ctx.output);
      expect(args).not.toContain("--plan-only");
      expect(await run(ctx, ...args), ctx.errors).toBe(0);
      expect(pool.resources).toEqual([]);
      expect(fakes.applied()).toEqual(["unprotect", "destroy"]);
    });

    it("takes neither flag alone, nor the server's name, for their approval", async () => {
      const { ctx, fakes, pool } = await withPool("program");
      const script = ["destroy", "--no-snapshot", "--confirm", "shop"];
      expect(await run(ctx, ...script)).toBe(1);
      const args = printed(ctx.errors);
      const hash = args[args.indexOf("--approve") + 1] as string;
      for (const extra of [
        ["--confirm", "shop-prod"],
        ["--approve", hash],
        ["--approve", "f".repeat(64), "--confirm", "shop-prod"],
      ]) {
        expect(await run(ctx, ...script, ...extra), extra.join(" ")).toBe(1);
      }
      expect([fakes.applied(), pool.resources.length]).toEqual([[], 2]);
    });
  });
});
