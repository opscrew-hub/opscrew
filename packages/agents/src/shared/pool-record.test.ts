// Feature 100, T10021 (ADR 0042, amendment of 2026-12-23, point 15): servers on demand that left the
// plan count until the provider's list was empty.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ProjectPaths } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlApp } from "../app-control/run";
import { moveWorld } from "../move/__fixtures__/world";
import { requireNoCopiesElsewhere, runningCopies } from "../move/copies";
import { switchWorld } from "../replica/__fixtures__/switch";
import { PROMOTE_COMMAND } from "../replica/commands";
import { promoteReplica } from "../replica/promote";
import { databaseStep } from "../rollback/database";
import { snapshotWorld, splitStagingPlan } from "../snapshot/__fixtures__/world";
import { restoreSnapshot } from "../snapshot/restore";
import { createTestPhaseDeps, testPlan } from "../testing";
import { POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  clearPoolRecord,
  leftPool,
  leftPoolLine,
  poolRecordFile,
  poolRecordOf,
  readPoolRecord,
  requireNoLeftPool,
  writePoolRecord,
} from "./pool-record";

const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

/** The refusal of a command, `why` it stops and what to run `again`. */
const refusal = (why: string, again: string) => ({
  code: "PHASE_PRECONDITION",
  message: expect.stringContaining(`so ${why}`),
  hint: expect.stringMatching(
    new RegExp(`^Run \`opscrew provision.*it deletes them.*Then run \`${again}`),
  ),
});

describe("the record of a pool", () => {
  it("is the plan's pool, without its addresses or keys, and without an id: no plan knows that", () => {
    const plan = withCreatedCopies(testPlan(), { installed: true });
    const { poolId: _id, ...record } = POOL_RECORD;
    expect(poolRecordOf(plan)).toEqual(record);
    expect(poolRecordOf(testPlan())).toBeUndefined();
  });

  it("counts as left once the plan drops a slot, or has the pool elsewhere", async () => {
    const { paths } = await createTestPhaseDeps();
    const plan = withCreatedCopies(testPlan());
    expect(await leftPool({ paths }, testPlan())).toBeUndefined();
    await writePoolRecord(paths, POOL_RECORD);
    expect(await leftPool({ paths }, plan)).toBeUndefined();
    for (const other of [testPlan(), withCreatedCopies(testPlan(), { web: false })]) {
      expect(await leftPool({ paths }, other)).toEqual(POOL_RECORD);
    }
    await writePoolRecord(paths, { ...POOL_RECORD, location: "fsn1" });
    expect(await leftPool({ paths }, plan)).toMatchObject({ location: "fsn1" });
    await clearPoolRecord(paths);
    expect(await leftPool({ paths }, testPlan())).toBeUndefined();
  });

  it("stops everything when it is damaged: that isn't no pool", async () => {
    const { paths } = await createTestPhaseDeps();
    await mkdir(dirname(poolRecordFile(paths)), { recursive: true });
    await writeFile(poolRecordFile(paths), '{"version":1,"servers":[');
    expect(await caught(readPoolRecord(paths))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("pool.json is damaged"),
    });
    expect(await leftPoolLine({ paths }, testPlan())).toContain("pool.json is damaged");
  });
});

describe("a pool whose servers carry another name, or whose end isn't sure", () => {
  const renamed = () => {
    const plan = testPlan();
    return { ...plan, app: { ...plan.app, name: "store" } };
  };

  it("stops for a renamed app or environment, also with the pool in the plan", async () => {
    const { paths } = await createTestPhaseDeps();
    await writePoolRecord(paths, POOL_RECORD);
    for (const plan of [renamed(), withCreatedCopies(renamed())]) {
      expect(await caught(leftPool({ paths }, plan))).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/web-9 and job-9.* carry the name shop \(prod\) at hetzner/),
        hint: expect.stringMatching(/^Put shop back as app\.name.*take scaling\.pool out/),
      });
      expect(await leftPoolLine({ paths }, plan)).toContain("carry the name shop (prod)");
    }
    await clearPoolRecord(paths);
    expect(await leftPool({ paths }, renamed())).toBeUndefined();
  });

  it("is still named after its list was empty while app never answered", async () => {
    const { paths } = await createTestPhaseDeps();
    await writePoolRecord(paths, { ...POOL_RECORD, emptied: true });
    for (const plan of [testPlan(), withCreatedCopies(testPlan())]) {
      const line = await leftPoolLine({ paths }, plan);
      expect(line).toMatch(/hetzner listed none.*may make web-9 and job-9 again, at most .*22\.32/);
      expect(line).toContain("`opscrew destroy` asks");
    }
  });

  it("doesn't send a stopped `provision` to `provision` and back", async () => {
    const deps = await createTestPhaseDeps();
    await writePoolRecord(deps.paths, POOL_RECORD);
    const words = { why: "it does nothing", again: "opscrew provision" };
    expect(await caught(requireNoLeftPool(deps, testPlan(), words))).toMatchObject({
      hint: "Run `opscrew provision` again: it deletes them at the provider first.",
    });
  });
});

describe("the commands that would miss servers the plan doesn't have any more", () => {
  const left = (paths: ProjectPaths, plan?: DeployPlan) =>
    writePoolRecord(paths, {
      ...POOL_RECORD,
      ...(plan === undefined
        ? {}
        : { app: plan.app.name, environment: plan.environment?.name ?? "prod" }),
    });

  it("name them and `provision`", async () => {
    const deps = await createTestPhaseDeps();
    await left(deps.paths);
    const words = { why: "it does nothing", again: "opscrew stop" };
    expect(await caught(requireNoLeftPool(deps, testPlan(), words))).toMatchObject({
      message:
        "shop may still run on servers OpsCrew created on demand (web-9 and job-9), which the plan doesn't have any more and which aren't known to be deleted. OpsCrew can't reach them from here, so it does nothing. Nothing was changed.",
      hint: "Run `opscrew provision`: it deletes them at the provider. Then run `opscrew stop` again.",
    });
  });

  it("say what to look at when the provider listed none while app never answered", async () => {
    const deps = await createTestPhaseDeps();
    await writePoolRecord(deps.paths, { ...POOL_RECORD, emptied: true });
    const words = { why: "it does nothing", again: "opscrew db promote" };
    const byHand =
      "If app is gone for good, look in the provider's console: once the pool's project has no server, address or disk, delete .opscrew/pool.json. Then run `opscrew db promote` again.";
    expect(await caught(requireNoLeftPool(deps, testPlan(), words))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "hetzner listed none of the servers OpsCrew created on demand for shop (web-9 and job-9) when OpsCrew last looked, but the server app didn't answer, and the program on it may have made some again since. OpsCrew can't tell from here, so it does nothing. Nothing was changed.",
      hint: `If the server app answers again, run \`opscrew provision\`: it makes sure that none is left. ${byHand}`,
    });
    // `provision` waits for a move that is under way.
    const leftHint = () => "Run the abort first";
    expect(await caught(requireNoLeftPool(deps, testPlan(), { ...words, leftHint }))).toMatchObject(
      { hint: byHand },
    );
  });

  it("promote and restore", async () => {
    const replica = await switchWorld();
    await left(replica.deps.paths);
    expect(
      await caught(promoteReplica(replica.deps, { services: replica.services })),
    ).toMatchObject(refusal("it does not promote db", PROMOTE_COMMAND));
    expect(replica.log).toEqual([]);

    const world = await snapshotWorld(splitStagingPlan());
    await left(world.deps.paths, world.plan);
    expect(
      await caught(restoreSnapshot(world.deps, "20261127T120000Z", { services: world.services })),
    ).toMatchObject(refusal("it doesn't restore a snapshot", "opscrew restore 20261127T120000Z"));
  });

  it("stop and restart, but not of a service that never ran there", async () => {
    const { deps, plan, services } = await snapshotWorld(splitStagingPlan());
    await left(deps.paths, plan);
    const control = (verb: "start" | "stop" | "restart", service?: string) =>
      caught(
        controlApp(deps, {
          verb,
          ...(service === undefined ? {} : { service }),
          services: {
            github: services.github,
            remote: () => {
              throw new Error("connected");
            },
          },
        }),
      );
    expect(await control("stop")).toMatchObject(
      refusal("it does not stop the app", "opscrew stop"),
    );
    expect(await control("restart", "app")).toMatchObject(
      refusal("it does not restart app", "opscrew restart --service app"),
    );
    for (const go of [await control("stop", "cache"), await control("start")]) {
      expect(String(go)).not.toContain("created on demand");
    }
  });

  it("a move, at its start and at its window", async () => {
    const start = await moveWorld({ step: "started" });
    await left(start.deps.paths);
    const words = { what: "a move", again: "opscrew retarget" };
    expect(await caught(requireNoCopiesElsewhere(start.deps, start.plan, words))).toMatchObject(
      refusal("a move can't tell whether a copy there", "opscrew retarget"),
    );
    const window = await moveWorld({ step: "deployed" });
    await left(window.deps.paths);
    const again = { again: "opscrew provision" };
    expect(
      await caught(runningCopies(window.deps, window.plan, window.services, again)),
    ).toMatchObject({
      message: expect.stringContaining("so it can't tell whether a copy there"),
      hint: "Run `opscrew provision` again: it deletes them at the provider first.",
    });
    expect(window.servers.data.calls).toEqual([]);
  });

  it("a database rollback offers only to keep the database", async () => {
    const base = testPlan({ deployed: true });
    const deps = await createTestPhaseDeps();
    await left(deps.paths);
    const digest = (c: string) => `ghcr.io/a/b@sha256:${c.repeat(64)}`;
    const step = databaseStep(
      {
        deps,
        plan: { ...base, deploy: { ...base.deploy, snapshots: true } },
        environment: "prod",
        flags: "",
        command: "opscrew rollback",
        options: { database: "snapshot" as const },
        services: {},
      },
      { current: digest("1"), target: digest("2"), words: "the earlier version" },
    );
    await expect(step).rejects.toThrow(/runs app copies on web-9 and job-9/);
  });
});
