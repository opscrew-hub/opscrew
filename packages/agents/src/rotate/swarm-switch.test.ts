// Feature 113, T11304 (#631): the rounds a rotation's switch takes on a Docker Swarm.
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import {
  type HeldServiceState,
  leavingValues,
  requireReleaseAtRest,
  requireSteadyStack,
  roundServices,
  type SwitchRound,
  switchRounds,
  waitForRound,
} from "./swarm-switch";
import type { RotationValues } from "./values-pending";

const value = (name: string) => fakeSecret("generic-password", `swarm switch ${name}`);
const pair = (name: string) => ({ old: value(`${name} old`), new: value(`${name} new`) });
const DB = pair("db");
const VALUES: RotationValues = { names: ["db"], services: { db: { password: DB } } };

/** The app on a Swarm with PostgreSQL, whose clients reach it through PgBouncer with `pooler`. */
function plan(pooler = false): DeployPlan {
  const base = swarmPlan();
  return DeployPlanSchema.parse({
    ...base,
    services: base.services.map((service) =>
      pooler ? { ...service, options: { logins: "separate", pooler: "pgbouncer" } } : service,
    ),
  });
}

/** The rounds of {@link VALUES} on {@link plan}: the app's, then PostgreSQL's. */
function appAndLast(): [app: SwitchRound, last: SwitchRound] {
  const [app, last, ...more] = switchRounds(plan(), VALUES, "new");
  if (app === undefined || last === undefined || more.length > 0) {
    throw new Error("Two rounds were expected.");
  }
  return [app, last];
}

/** One service of the stack whose copy runs its present settings. */
function running(name: string, holds: string[] = []): HeldServiceState {
  const task = { id: `task-${name}`, state: "running", current: true };
  return { name: `opscrew-shop_${name}`, replicas: 1, holds, tasks: [task] };
}

/** The stack in `state`, looked at without waiting. */
const wait = (state: HeldServiceState[]) => ({
  stack: "opscrew-shop",
  clock: { now: () => new Date(0) },
  sleep: async () => undefined,
  state: async () => state,
});

const RESEND = "Send the stack again.";

describe("switchRounds", () => {
  it("switches the app, then starts a service again that takes both values until then", () => {
    const [app, last] = appAndLast();
    expect(app.what).toBe("switching the app to the new values");
    expect(last.what).toBe("starting db again with the new value");
    const sides = { old: { db: { password: DB.old } }, new: { db: { password: DB.new } } };
    expect(roundServices(plan(), app, sides).db).toEqual({ password: DB.old });
    expect(roundServices(plan(), last, sides).db).toEqual({ password: DB.new });
  });

  it("starts PostgreSQL's PgBouncer again before the app, which logs in through it", () => {
    expect(switchRounds(plan(true), VALUES, "new").map(({ what }) => what)).toEqual([
      "starting db again with the new value",
      "switching the app to the new values",
    ]);
  });

  it("takes back only the rounds that began, in the same order", () => {
    expect(switchRounds(plan(), VALUES, "old", 0)).toEqual([]);
    const one = switchRounds(plan(), VALUES, "old", 1);
    expect(one.map(({ what }) => what)).toEqual(["switching the app back to the old values"]);
    expect(one.map(({ sides }) => [sides.app, sides.last])).toEqual([["old", "old"]]);
    const both = switchRounds(plan(), VALUES, "old", 2);
    expect(both.map(({ sides }) => [sides.app, sides.last])).toEqual([
      ["old", "new"],
      ["old", "old"],
    ]);
  });

  it("has the app's round alone for the app's own secrets", () => {
    const values: RotationValues = {
      names: ["app:SESSION_SECRET"],
      services: {},
      app: { SESSION_SECRET: pair("session") },
    };
    expect(switchRounds(plan(), values, "new").map(({ what }) => what)).toEqual([
      "switching the app to the new values",
    ]);
  });
});

describe("leavingValues", () => {
  it("names each value the switch leaves, but not one the app keeps beside the new one", () => {
    const key = pair("app key");
    const values: RotationValues = {
      ...VALUES,
      app: { APP_KEY: key, APP_PREVIOUS_KEYS: { old: "", new: key.old } },
    };
    expect(leavingValues(values, "new")).toEqual({ "db's password": DB.old });
    expect(leavingValues(values, "old")).toEqual({ "db's password": DB.new, APP_KEY: key.new });
  });
});

describe("waitForRound", () => {
  it("passes once every copy runs on it, whatever a service of a later round still holds", async () => {
    const [app, last] = appAndLast();
    const state = [running("app"), running("db", ["db's password"])];
    await expect(waitForRound(wait(state), plan(), app, RESEND)).resolves.toBeUndefined();
    await expect(waitForRound(wait(state), plan(), last, RESEND)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("db still has db's password from before."),
    });
  });

  it("stops when the app runs healthy on the old value, as after a rollback Swarm forgot", async () => {
    const [app] = appAndLast();
    const state = [running("app", ["db's password"]), running("db", ["db's password"])];
    await expect(waitForRound(wait(state), plan(), app, RESEND)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("app still has db's password from before."),
      hint: expect.stringContaining(RESEND),
    });
  });

  it("stops while a copy with the settings before still runs", async () => {
    const [app] = appAndLast();
    const state = running("app");
    state.tasks.push({ id: "task-before", state: "running", current: false });
    await expect(
      waitForRound(wait([state, running("db")]), plan(), app, RESEND),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("Copies of app from before this step still run"),
    });
  });
});

describe("before a rotation begins", () => {
  it("refuses a stack whose services don't all run, or that holds a release command", async () => {
    const down: HeldServiceState = { ...running("app"), tasks: [] };
    await expect(requireSteadyStack(wait([down, running("db")]), plan())).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed."),
    });
    const release: HeldServiceState = { ...running("release"), release: "run" };
    await expect(requireReleaseAtRest(wait([release]))).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("stopped at its release command"),
    });
    const atRest = wait([running("app"), { ...release, release: "skip" }]);
    await expect(requireReleaseAtRest(atRest)).resolves.toBeUndefined();
  });
});
