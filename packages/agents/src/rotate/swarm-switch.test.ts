// Feature 113, T11304 (#631): the rounds a rotation's switch takes on a Docker Swarm.
import { fakeSecret } from "@opscrew/core/testing";
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import {
  type HeldServiceState,
  leavingValues,
  presentSides,
  requireReleaseAtRest,
  requireSteadyStack,
  roundSides,
  runInService,
  type SwitchRound,
  sideValues,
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
    const sent = (round: SwitchRound) => sideValues(roundSides(plan(), round), sides).db;
    expect(sent(app)).toEqual({ password: DB.old });
    expect(sent(last)).toEqual({ password: DB.new });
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

  it("switches the app last once an old value was dropped, as its new copies have to log in (113)", () => {
    const rounds = switchRounds(plan(), VALUES, "new", 0, true);
    expect(rounds.map(({ what }) => what)).toEqual([
      "starting db again with the new value",
      "switching the app to the new values",
    ]);
    expect(rounds.map(({ sides }) => [sides.app, sides.last])).toEqual([
      ["old", "new"],
      ["new", "new"],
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

describe("presentSides", () => {
  /** What the undo's rounds send while the app and PostgreSQL have those sides on the Swarm. */
  async function sent(app: "old" | "new", db: "old" | "new") {
    const holds = (side: string) => (side === "new" ? ["db's password"] : []);
    const state = [running("app", holds(app)), running("db", holds(db))];
    return Promise.all(
      switchRounds(plan(), VALUES, "old", 2).map(async (round) => {
        const { app, services } = await presentSides(wait(state), plan(), round);
        return [app, services.db];
      }),
    );
  }

  it("sends what a round has not taken back yet as the Swarm has it now", async () => {
    // Stopped before PostgreSQL's round was sent, or after: it isn't started with the new value.
    expect(await sent("new", "old")).toEqual([
      ["old", "old"],
      ["old", "old"],
    ]);
    expect(await sent("new", "new")).toEqual([
      ["old", "new"],
      ["old", "old"],
    ]);
  });

  it("leaves the app on the new values when only a service got its old one back (113)", async () => {
    const [first] = switchRounds(plan(), VALUES, "new", 0, true);
    if (first === undefined) throw new Error("Two rounds were expected.");
    const db = running("db", ["db's password"]);
    const app = async (holds: string[], worker: string[] = holds) => {
      const state = [running("app", holds), running("jobs", worker), db];
      return (await presentSides(wait(state), plan(), first)).app;
    };
    expect(await app([])).toBe("new");
    expect(await app(["db's password"])).toBe("old");
    // A worker that got it back too gets the new one again with the app's round.
    expect(await app([], ["db's password"])).toBe("new");
  });

  it("leaves the app on the old values until its round when the rotation never switched it", async () => {
    const [first] = switchRounds(plan(true), VALUES, "old", 2);
    if (first === undefined) throw new Error("Two rounds were expected.");
    const db = running("db", ["db's password"]);
    const before = await presentSides(wait([running("app"), db]), plan(true), first);
    expect([before.app, before.services.db]).toEqual(["old", "old"]);
    const after = await presentSides(
      wait([running("app", ["db's password"]), db]),
      plan(true),
      first,
    );
    expect([after.app, after.services.db]).toEqual(["new", "old"]);
  });
});

describe("runInService", () => {
  /** `name`, whose task is in one of `states` at each look, and stays in the last. */
  function looks(name: string, ...states: string[]) {
    let state = "";
    return {
      ...wait([]),
      state: async (): Promise<HeldServiceState[]> => {
        state = states.shift() ?? state;
        return [{ ...running(name), tasks: [{ id: "a", state, current: true }] }];
      },
    };
  }

  /** A command that ends with each of `codes` in turn, and with the last from then on. */
  function command(...codes: (number | undefined)[]) {
    const ran: (number | undefined)[] = [];
    const exec = async () => {
      const code = codes[Math.min(ran.length, codes.length - 1)];
      ran.push(code);
      return code;
    };
    return { exec, ran };
  }

  it("waits for the container Swarm still replaces, however its last update went", async () => {
    const before = { ...running("db"), tasks: [{ id: "a", state: "running", current: false }] };
    const { exec, ran } = command(0);
    await expect(runInService(wait([before]), plan(), "db", exec)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("OpsCrew could not change the value of db"),
    });
    expect(ran).toEqual([]);
    const back: HeldServiceState = { ...running("db"), update: "rollback_completed" };
    expect(await runInService(wait([back]), plan(), "db", exec)).toBe(0);
  });

  it("tries a command while a service whose data keeps its login starts, until it passes (113)", async () => {
    // The server doesn't answer yet, then has no container for a moment.
    const early = command(1, undefined, 0);
    expect(await runInService(looks("db", "starting"), plan(), "db", early.exec)).toBe(0);
    expect(early.ran).toEqual([1, undefined, 0]);
    // Once it is healthy, how the command ends counts.
    const failing = command(1, 2);
    const healthy = looks("db", "starting", "running");
    expect(await runInService(healthy, plan(), "db", failing.exec)).toBe(2);
    expect(failing.ran).toEqual([1, 2]);

    const never = command(1);
    await expect(
      runInService(looks("db", "starting"), plan(), "db", never.exec),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("db: didn't start, or didn't pass its health check"),
    });
  });

  it("runs no command before a service that takes its login as it starts is healthy (113)", async () => {
    const { defaultVersion, licence, memory } = serviceSpec("valkey");
    const base = plan();
    const withCache = DeployPlanSchema.parse({
      ...base,
      services: [
        ...base.services,
        {
          name: "cache",
          kind: "valkey",
          version: defaultVersion,
          memoryMb: memory.defaultMb,
          enabled: true,
          options: { mode: "cache" },
          reason: "The app uses it.",
          licence: licence.id,
        },
      ],
    });
    const { exec, ran } = command(0);
    const states = looks("cache", "starting", "starting", "running");
    expect(await runInService(states, withCache, "cache", exec)).toBe(0);
    expect(ran).toEqual([0]);
    await expect(
      runInService(looks("cache", "starting"), withCache, "cache", exec),
    ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect(ran).toEqual([0]);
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
