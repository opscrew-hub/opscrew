// Feature 100 (T10017): the commands that can't reach the app's copies on servers created on
// demand (ADR 0042, amendment of 2026-12-23, point 12).
import type { DeployPlan } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { controlApp } from "../app-control/run";
import { moveWorld } from "../move/__fixtures__/world";
import {
  lostWritesNote,
  requireNoCopiesElsewhere,
  runningCopies,
  stoppedCopiesNote,
} from "../move/copies";
import { databaseStep } from "../rollback/database";
import { snapshotWorld, splitStagingPlan } from "../snapshot/__fixtures__/world";
import { restoreSnapshot } from "../snapshot/restore";
import { createTestPhaseDeps, testPlan } from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { createdCopiesLine, requireNoCreatedCopies } from "./created-copies";

/** What a command reads from the plan's file: the schema refuses copies on demand until T10008. */
const read = vi.hoisted(() => ({ change: undefined as ((plan: never) => unknown) | undefined }));
vi.mock("@opscrew/plan-schema", async (original) => {
  const real = await original<typeof import("@opscrew/plan-schema")>();
  return {
    ...real,
    readArtifact: async (kind: "plan", file: string) => {
      const artifact = await real.readArtifact(kind, file);
      return kind === "plan" && read.change ? read.change(artifact as never) : artifact;
    },
  };
});
const onDemand = (options?: Parameters<typeof withCreatedCopies>[1]) => {
  read.change = (plan: DeployPlan) => withCreatedCopies(plan, options);
};
beforeEach(() => {
  read.change = undefined;
});

const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

describe("requireNoCreatedCopies", () => {
  it("names the servers, what to take out of the plan and the command to run again", async () => {
    const deps = await createTestPhaseDeps();
    const words = { why: "it does nothing", again: "opscrew stop" };
    expect(
      await caught(requireNoCreatedCopies(deps, withCreatedCopies(testPlan()), words)),
    ).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "shop also runs on servers OpsCrew creates on demand (web-9 and job-9). OpsCrew can't reach those servers yet, so it does nothing. Nothing was changed.",
      hint: 'Take scaling.pool and each scaling policy with poolMode: "on-demand" (scaling.autoscale, scaling.workerAutoscale) out of opscrew/plan.yaml, run `opscrew design` and `opscrew provision`, then run `opscrew stop` again. Put them back afterwards.',
    });
    await requireNoCreatedCopies(deps, testPlan(), words);
  });
});

describe("createdCopiesLine", () => {
  it("says what may be created, and nothing for another plan", () => {
    expect(createdCopiesLine(withCreatedCopies(testPlan()))).toBe(
      "On demand: up to 2 more servers, created when needed and deleted afterwards: web-9 (web), job-9 (worker mailer).",
    );
    expect(createdCopiesLine(testPlan())).toBeUndefined();
  });
});

describe("the commands that change every copy", () => {
  it("restore counts them among the app's copies", async () => {
    const world = await snapshotWorld(splitStagingPlan());
    onDemand();
    const error = await caught(
      restoreSnapshot(world.deps, "20261127T120000Z", { services: world.services }),
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("runs app copies on web-9 and job-9, which would keep"),
      hint: expect.stringContaining("remove app.servers, scaling.pool and each scaling policy"),
    });
  });

  it("a database rollback offers only to keep the database", async () => {
    const base = withCreatedCopies(testPlan({ deployed: true }));
    const digest = (c: string) => `ghcr.io/a/b@sha256:${c.repeat(64)}`;
    const step = databaseStep(
      {
        deps: await createTestPhaseDeps(),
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

  it("stop and restart refuse, for the app and for a service they run", async () => {
    const { deps, services } = await snapshotWorld(splitStagingPlan());
    onDemand();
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
    expect(await control("stop")).toMatchObject({
      message: expect.stringContaining(
        "it does not stop the app: copies there would go on running",
      ),
      hint: expect.stringContaining("`opscrew stop"),
    });
    expect(await control("restart", "mailer")).toMatchObject({
      message: expect.stringContaining("it does not restart mailer"),
      hint: expect.stringContaining("`opscrew restart --service mailer"),
    });
    // A service no created server runs, and a start, go on to the servers.
    for (const go of [await control("stop", "cache"), await control("start")]) {
      expect(String(go)).not.toContain("creates on demand");
    }
  });
});

describe("a move", () => {
  it("does not start, and says to take the pool out too", async () => {
    const w = await moveWorld({ step: "started" });
    const words = { what: "a move", again: "opscrew retarget" };
    expect(
      await caught(requireNoCopiesElsewhere(w.deps, withCreatedCopies(w.plan), words)),
    ).toMatchObject({
      message: expect.stringContaining("shop also runs on server web-9 and server job-9, and"),
      hint: expect.stringContaining("each worker's servers, scaling.pool, scaling.autoscale and"),
    });
  });

  it("says what to do instead when the app's own server is gone, which provision needs", async () => {
    const w = await moveWorld({ step: "started" });
    const words = { what: "a move", again: "opscrew retarget" };
    const lost =
      "If the app's own server is gone for good, leave out `opscrew provision` and the deploy, which need it: commit the changed plan and merge it yourself, and delete web-9 and job-9 in your provider's console";
    expect(
      await caught(requireNoCopiesElsewhere(w.deps, withCreatedCopies(w.plan), words)),
    ).toMatchObject({ hint: expect.stringContaining(lost) });
    // A move that runs is undone first, and needs that server for it.
    const abort = { command: "opscrew retarget --abort", restart: "opscrew retarget" };
    const running = await caught(
      requireNoCopiesElsewhere(w.deps, withCreatedCopies(w.plan), { ...words, abort }),
    );
    expect((running as { hint?: string }).hint).not.toContain("gone for good");
  });

  it("stops at its window for copies added since, before it connects", async () => {
    const w = await moveWorld({ step: "deployed" });
    const words = { again: "opscrew provision" };
    expect(
      await caught(runningCopies(w.deps, withCreatedCopies(w.plan), w.services, words)),
    ).toMatchObject({
      message: expect.stringContaining("it can't tell whether a copy there would keep writing"),
      hint: expect.stringContaining("No move starts with such copies"),
    });
    expect(w.servers.data.calls).toEqual([]);
  });

  it("never tells the user to start one by hand, but names it where writes may be missing", async () => {
    const plan = withCreatedCopies(testPlan());
    expect(stoppedCopiesNote(plan)).toBeUndefined();
    expect(lostWritesNote(plan, "the new server")).toContain("server web-9 and server job-9");
  });
});
