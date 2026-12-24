// Feature 100, T10021 (ADR 0042, amendment of 2026-12-23, points 15 and 16): taking away the servers
// on demand that the plan doesn't have (any more), or all of them.
import {
  HostApplyError,
  type HostPlan,
  parseAutoscaleFacts,
  poolDropInPath,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownProject, provisionOwn } from "../drift/__fixtures__/own-project";
import {
  clearPoolRecord,
  type PoolRecord,
  readPoolFile,
  readPoolRecord,
  writePoolRecord,
} from "../shared/pool-record";
import { readApprovedControllerHashes, recordApprovedControllerHash } from "../status/controllers";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  createdServer,
  FakeServerPool,
  NO_ANSWER,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { createdServersLine, removeCreatedServers } from "./pool-removal";
import { runProvision } from "./run";

const PLAN = testPlan({ deployed: true });
const PROGRAM: Partial<CommandResult> = { stdout: "pool_program:yes\n" };
const NO_PROGRAM: Partial<CommandResult> = { stdout: "pool_program:no\n" };

/** `app` with the program and the recipe of `location` with web-9 and job-9. */
const installed = (location = "nbg1") =>
  parseAutoscaleFacts(
    [
      `pool ${poolDropInPath("shop")} 644 root ${"a".repeat(64)}`,
      "pool-token shop",
      `pool-recipe shop hetzner ${location} web-9 job-9`,
    ].join("\n"),
  );

async function world(
  options: {
    app?: Partial<CommandResult>;
    record?: PoolRecord | null;
    fails?: string;
    location?: string;
  } = {},
) {
  const handler = new ScriptedApprovalHandler();
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  if (options.record !== null) await writePoolRecord(deps.paths, options.record ?? POOL_RECORD);
  await recordApprovedControllerHash(deps.paths, "pool", "c".repeat(64));
  const app = await recordedApp(deps.paths, options.app ?? PROGRAM);
  const pool = new FakeServerPool(createdServer("web-9", 1));
  const applied: HostPlan[] = [];
  const run = (plan: DeployPlan, what: "left" | "everything" = "left") =>
    removeCreatedServers(deps, {
      plan,
      what,
      command: "opscrew provision",
      phase: "provision",
      inspect: async () => installed(options.location),
      services: {
        remote: app.remote,
        serverPool: pool,
        sleep: async () => undefined,
        own: {
          host: {
            apply: async (_remote, plan) => {
              applied.push(plan);
              if (options.fails !== undefined) {
                throw new HostApplyError("COMMAND_FAILED", options.fails, []);
              }
              return { applied: plan.steps.map((step) => step.id), skipped: [] };
            },
          },
        },
      },
    });
  const approvedPool = async () => (await readApprovedControllerHashes(deps.paths)).pool;
  return { deps, handler, app, pool, applied, run, approvedPool };
}

describe("removeCreatedServers", () => {
  it("has the program on app delete a pool that left the plan, then forgets it", async () => {
    const w = await world();
    const approvals = await w.run(PLAN);
    expect(approvals).toHaveLength(1);
    expect(w.applied.map((plan) => plan.steps.map((step) => [step.id, step.params]))).toEqual([
      [["pool", { remove: true, app: "shop", shared: true }]],
    ]);
    expect(w.handler.requests).toMatchObject([
      { kind: "host-apply", allowDestroy: true, confirmPhrase: "shop-prod" },
    ]);
    expect(w.pool.lists).toBe(0);
    expect(await readPoolFile(w.deps.paths)).toBe("gone");
    expect(await w.approvedPool()).toBeUndefined();
  });

  it("leaves a pool alone that the plan has as it is, or with more slots", async () => {
    const w = await world({ record: { ...POOL_RECORD, servers: POOL_RECORD.servers.slice(0, 1) } });
    expect(await w.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(w.app.commands).toEqual([]);
  });

  it("empties the old one before a slot is dropped or the pool moves", async () => {
    const dropped = await world();
    await dropped.run(withCreatedCopies(PLAN, { worker: false }));
    expect(dropped.applied).toHaveLength(1);
    const moved = await world({ record: { ...POOL_RECORD, location: "fsn1" } });
    await moved.run(withCreatedCopies(PLAN));
    expect(moved.applied).toHaveLength(1);
  });

  it("names what is left, what it costs and what to run, and keeps the record", async () => {
    const w = await world({
      fails:
        "OpsCrew stopped while deleting shop's servers on demand: The servers on demand aren't all gone: web-9. Hetzner said no.",
    });
    await expect(w.run(PLAN)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/web-9 may still cost money, at most .*7\.\d+/),
      hint: expect.stringMatching(/`opscrew provision` again.*opscrew rotate controller-token/),
    });
    expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
    expect(await w.approvedPool()).toBe("c".repeat(64));
  });

  it("deletes them from this computer when app is lost, or was made anew", async () => {
    for (const app of [NO_ANSWER, NO_PROGRAM]) {
      const w = await world({ app });
      expect(await w.run(PLAN)).toHaveLength(1);
      expect(w.pool.deleted).toEqual(["web-9"]);
      expect(w.applied).toEqual([]);
      expect(await readPoolFile(w.deps.paths)).toBe("gone");
      expect(await w.approvedPool()).toBeUndefined();
    }
  });

  it("finds a pool that another computer installed", async () => {
    const w = await world({ record: null });
    expect(await w.run(PLAN)).toHaveLength(1);
    expect(w.applied).toHaveLength(1);
    // The plan has it: nothing to do.
    const kept = await world({ record: null });
    expect(await kept.run(withCreatedCopies(PLAN))).toEqual([]);
    expect(kept.applied).toEqual([]);
    const moved = await world({ record: null, location: "fsn1" });
    expect(await moved.run(withCreatedCopies(PLAN))).toHaveLength(1);
  });

  it("asks an app without a pool one question, and changes nothing", async () => {
    for (const app of [NO_PROGRAM, NO_ANSWER]) {
      for (const what of ["left", "everything"] as const) {
        const w = await world({ record: null, app });
        expect(await w.run(PLAN, what)).toEqual([]);
        expect(w.app.commands).toHaveLength(1);
        expect(w.handler.requests).toEqual([]);
        expect(w.pool.lists).toBe(0);
      }
    }
  });

  it("takes everything when the app goes, also a pool only the plan knows of", async () => {
    const w = await world();
    await w.run(withCreatedCopies(PLAN), "everything");
    expect(w.applied).toHaveLength(1);

    const plan = withCreatedCopies(PLAN, { installed: true });
    const lost = await world({ record: null, app: NO_ANSWER });
    await lost.run(plan, "everything");
    expect(lost.pool.deleted).toEqual(["web-9"]);
    // A second run needs neither the provider nor the token.
    const lists = lost.pool.lists;
    expect(await lost.run(plan, "everything")).toEqual([]);
    expect(lost.pool.lists).toBe(lists);
  });
});

describe.skipIf(!findExecutable("git"))("provision", () => {
  it("doesn't go on over servers that left the plan, and finishes once they are gone", async () => {
    const s = await ownProject();
    await provisionOwn(s);
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "opscrew/deploy-setup");
    await writePoolRecord(s.deps.paths, POOL_RECORD);
    const pool = new FakeServerPool(createdServer("web-9", 1));
    pool.keeps.add("2");
    const services = {
      ...s.services,
      serverPool: pool,
      remote: (host: string): RemoteExec => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stdout: command.includes("pool_program") ? "pool_program:no\n" : "",
          stderr: "",
        }),
      }),
    };
    await expect(runProvision(s.deps, { services })).rejects.toMatchObject({
      message: expect.stringContaining("address of web-9 (id 2)"),
      hint: expect.stringContaining("Then run `opscrew provision"),
    });
    expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);

    pool.keeps.clear();
    await runProvision(s.deps, { services });
    expect(await readPoolFile(s.deps.paths)).toBe("gone");
    const { approvals } = await readArtifact("plan", s.deps.paths.files.plan);
    const deletion = s.handler.requests.findLast((r) => r.title.includes("servers on demand"));
    expect(approvals.map((approval) => approval.planHash)).toContain(deletion?.planHash);
  });
});

describe("createdServersLine", () => {
  it("names the servers that go too, until they are gone", async () => {
    const deps = await createTestPhaseDeps();
    expect(await createdServersLine(deps, PLAN)).toBeUndefined();
    await writePoolRecord(deps.paths, POOL_RECORD);
    expect(await createdServersLine(deps, PLAN)).toContain("those of web-9 and job-9");
    await clearPoolRecord(deps.paths);
    expect(
      await createdServersLine(deps, withCreatedCopies(PLAN, { installed: true })),
    ).toBeUndefined();
  });
});
