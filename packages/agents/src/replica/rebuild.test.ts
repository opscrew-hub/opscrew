/**
 * `opscrew db replica rebuild` (057, plan 21., design 7.): the guard before anything is deleted,
 * one approval with `allowDestroy` and the standby's server typed, then `fence` (an old primary),
 * `clearStandby`, the copy and the wait, and the record written without `fencedAt`.
 */
import { OpsCrewError } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dbOf, type SwitchWorld, switchWorld } from "./__fixtures__/switch";
import { rebuildReplica } from "./rebuild";

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

async function planOnDisk(w: SwitchWorld): Promise<DeployPlan> {
  return readArtifact("plan", w.deps.paths.files.plan);
}

/** Every command any of the three servers ran. */
function allCalls(w: SwitchWorld): string[] {
  return Object.values(w.servers).flatMap((server) => server.calls.map((call) => call.command));
}

/**
 * The world after a promotion: `db` runs on `standby`, its old primary on `data` is fenced and
 * holds its old data, and the new primary's readings name `data` and its slot.
 */
async function promotedWorld(): Promise<SwitchWorld> {
  const w = await switchWorld();
  const db = dbOf(w.plan);
  const promoted = DeployPlanSchema.parse({
    ...w.plan,
    services: w.plan.services.map((s) =>
      s === db ? { ...s, server: "standby", replica: { server: "data" } } : s,
    ),
    deployment: {
      ...w.plan.deployment,
      placement: { db: "standby" },
      replicas: { db: { server: "data", major: 17, fencedAt: "2026-10-11T11:00:00.000Z" } },
    },
  });
  await writeArtifact("plan", w.deps.paths.files.plan, promoted);
  const { data, standby } = w.servers;
  standby.slot = undefined;
  standby.seen = "notConnected";
  w.state.standby.inRecovery = false;
  w.state.standby.peer = { server: "data", slot: "opscrew_data" };
  data.copied = true;
  data.primary = standby;
  return { ...w, plan: promoted };
}

describe("the guard before clearing", () => {
  it("refuses a server deployment.replicas does not record, before anything is read or deleted", async () => {
    const w = await switchWorld();
    // A fenced record lets replica.server differ: data is recorded, standby is not.
    const db = dbOf(w.plan);
    await writeArtifact("plan", w.deps.paths.files.plan, {
      ...w.plan,
      deployment: {
        ...w.plan.deployment,
        replicas: { db: { server: "data", major: 17, fencedAt: "2026-10-11T11:00:00.000Z" } },
      },
    });
    expect(db.replica?.server).toBe("standby");
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      "OpsCrew deletes db's data only on the server deployment.replicas.db records as its standby or its stopped old primary (server data)",
    );
    expect(allCalls(w)).toEqual([]);
    expect(w.handler.requests).toEqual([]);
  });

  it("refuses a stale plan: the record says standby, but the database there answers as a primary", async () => {
    const w = await switchWorld();
    // Promoted elsewhere: the database on standby takes writes, but this plan still says standby.
    w.state.standby.inRecovery = false;
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      "db on server standby answers as a primary (pg_is_in_recovery() is false), though opscrew/plan.yaml records it as db's standby: this plan may be out of date. OpsCrew deletes nothing there. Nothing was changed.",
    );
    expect(error.hint).toBe(
      "Pull the latest opscrew/plan.yaml (`git pull`) and check where db runs with `npx opscrew status`, then run `npx opscrew db replica rebuild` again.",
    );
    expect(w.handler.requests).toEqual([]);
    expect(w.log).toEqual([]);
    expect(allCalls(w).some((c) => c.includes("-delete"))).toBe(false);
  });

  it("clears a standby whose database is stopped without reading it", async () => {
    const w = await switchWorld();
    w.servers.data.slot = { active: false, walStatus: "lost" };
    w.servers.data.seen = "notConnected";
    w.servers.standby.running.delete("db");
    await rebuildReplica(w.deps, { services: w.services });
    expect(
      w.servers.standby.calls.some((c) => c.input?.includes("pg_is_in_recovery") === true),
    ).toBe(false);
    expect(w.log).toEqual(["standby: clear"]);
  });

  it("deletes nothing when Docker there can't say whether the database runs", async () => {
    const w = await switchWorld();
    w.state.standby.inRecovery = false;
    w.servers.standby.fail = /docker ps --filter/;
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("could not see what of shop runs on server standby");
    expect(error.hint).toContain("then run `npx opscrew db replica rebuild` again.");
    expect(w.handler.requests).toEqual([]);
    expect(w.log).toEqual([]);
  });

  it("clears a standby provision never recorded (a failed first copy) behind the typed name", async () => {
    const w = await switchWorld();
    const { replicas: _none, ...deployment } = w.plan.deployment;
    await writeArtifact("plan", w.deps.paths.files.plan, { ...w.plan, deployment });
    // The first copy failed part way: its files are left, and nothing runs there.
    w.servers.standby.copied = false;
    w.servers.standby.partial = true;
    w.servers.standby.running.delete("db");
    w.servers.data.slot = { active: false, walStatus: "reserved" };
    w.servers.data.seen = "notConnected";
    const plan = await rebuildReplica(w.deps, { services: w.services });

    const [request] = w.handler.requests;
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "standby" });
    expect(request?.details).toContain(
      "server standby holds a standby of db that provision never recorded (a first copy that failed part way or never streamed). Everything in its data folder is deleted first.",
    );
    expect(w.log).toEqual(["standby: clear"]);
    expect(plan.deployment.replicas).toEqual({ db: { server: "standby", major: 17 } });
  });

  it("refuses an unrecorded standby whose database answers as a primary", async () => {
    const w = await switchWorld();
    const { replicas: _none, ...deployment } = w.plan.deployment;
    await writeArtifact("plan", w.deps.paths.files.plan, { ...w.plan, deployment });
    w.state.standby.inRecovery = false;
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("db on server standby answers as a primary");
    expect(w.handler.requests).toEqual([]);
    expect(w.log).toEqual([]);
  });
});

describe("opscrew db replica rebuild", () => {
  it("copies a lost standby again behind one destroy-grade approval, without a fence", async () => {
    const w = await switchWorld();
    w.servers.data.slot = { active: false, walStatus: "lost" };
    w.servers.data.seen = "notConnected";
    const plan = await rebuildReplica(w.deps, { services: w.services });

    expect(w.handler.requests).toHaveLength(1);
    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Copy the standby of db on server standby again, deleting its data there",
      allowDestroy: true,
      confirmPhrase: "standby",
    });
    expect(request?.details).toContain(
      "The standby of db on server standby is copied again from db on server data (50.0 MB)",
    );
    expect(request?.details).toContain(`find "$PGDATA" -mindepth 1 -delete`);
    expect(request?.details).toContain("pg_basebackup -h");
    expect(request?.details).not.toContain("docker update --restart=no");
    expect(request?.details).toContain(`Rebuild hash: ${request?.planHash}`);
    expect(w.log).toEqual(["standby: clear"]);
    const standby = w.servers.standby.calls.map((c) => c.command);
    expect(standby.findIndex((c) => c.includes("-delete"))).toBeLessThan(
      standby.findIndex((c) => c.includes("pg_basebackup")),
    );
    expect(plan.deployment.replicas).toEqual({ db: { server: "standby", major: 17 } });
    const actions = w.deps.audit.entries.map((e) => e.action);
    expect(actions).toContain("delete the data of db's standby for its rebuild");
    expect(actions).toContain("copy db to its standby");
    expect(actions).toContain("record the rebuilt standby of db");
  });

  it("fences, clears and copies an old primary, then records it without fencedAt", async () => {
    const w = await promotedWorld();
    const plan = await rebuildReplica(w.deps, { services: w.services });

    const [request] = w.handler.requests;
    expect(request?.confirmPhrase).toBe("data");
    expect(request?.details).toContain(
      "server data holds db's old primary, stopped since a promotion (2026-10-11T11:00:00.000Z)",
    );
    expect(request?.details).toContain("copy its folder first, as the guide shows");
    expect(w.log).toEqual([
      "data: fence",
      "data: release",
      "standby: release",
      "app: release",
      "data: clear",
    ]);
    const data = w.servers.data.calls.map((c) => c.command);
    expect(data.findIndex((c) => c.includes("-delete"))).toBeLessThan(
      data.findIndex((c) => c.includes("pg_basebackup")),
    );
    expect(data.find((c) => c.includes("pg_basebackup"))).toContain("-S opscrew_data");
    expect(plan.deployment.replicas).toEqual({ db: { server: "data", major: 17 } });
    expect((await planOnDisk(w)).deployment.replicas).toEqual(plan.deployment.replicas);
  });

  it("ends the hold its promotion left on an old primary that was off, and no other", async () => {
    const w = await promotedWorld();
    w.state.data.held.line = "promotion db:2026-10-11T11:00:00.000Z";
    w.state.data.held.stopped = '{"stoppedAt":"2026-10-11T11:00:00Z","runId":"promotion-db"}';
    await rebuildReplica(w.deps, { services: w.services });
    expect(w.handler.requests[0]?.details).toContain(
      "If that promotion still holds the app on server data, server standby and the app's server (.snapshots/.held in its folder begins with promotion db: when a server was off as it ended), OpsCrew ends that hold. Any other hold stays.",
    );
    expect(w.state.data.held.line).toBeUndefined();
    expect(w.state.data.held.stopped).toBeUndefined();
    expect(w.deps.audit.entries.map((e) => e.action)).toContain(
      "end the hold of the promotion of db",
    );

    for (const line of ["", "rotation 3f2a", "promotion db2:2026-10-11T11:00:00.000Z"]) {
      const other = await promotedWorld();
      other.state.data.held.line = line;
      await rebuildReplica(other.deps, { services: other.services });
      expect(other.state.data.held.line).toBe(line);
    }
  });

  it("ends its promotion's hold on every server, and goes on without one that is silent", async () => {
    const HELD = "promotion db:2026-10-11T11:00:00.000Z";
    const w = await promotedWorld();
    w.state.standby.held.line = HELD;
    w.state.app.held.line = HELD;
    w.state.app.held.stopped = '{"stoppedAt":"2026-10-11T11:00:00Z","runId":"promotion-db"}';
    await rebuildReplica(w.deps, { services: w.services });
    expect([w.state.standby.held.line, w.state.app.held.line]).toEqual([undefined, undefined]);
    expect(w.state.app.held.stopped).toBeUndefined();

    const silent = await promotedWorld();
    silent.state.app.held.line = HELD;
    silent.state.app.unreachable = true;
    const plan = await rebuildReplica(silent.deps, { services: silent.services });
    expect(plan.deployment.replicas?.db?.fencedAt).toBeUndefined();
    expect(silent.state.app.held.line).toBe(HELD);
    expect(silent.deps.reporter.text()).toContain(
      "Could not end the hold of the app on the app's server",
    );
    expect(silent.deps.reporter.text()).toContain(
      "run `npx opscrew db promote` and don't approve its plan, and OpsCrew asks whether to end that hold.",
    );
  });

  it("refuses while its promotion, or one without a name, is not published, and changes nothing", async () => {
    const since = "2026-10-11T11:00:00.000Z";
    for (const db of ["db", undefined]) {
      const w = await promotedWorld();
      const pause = JSON.stringify({
        "shop/prod": { reason: "promote", since, ...(db === undefined ? {} : { db }) },
      });
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, pause);
      const error = await failure(rebuildReplica(w.deps, { services: w.services }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`The deploys of shop/prod are paused since ${since}`);
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("`opscrew provision`");
      expect(w.handler.requests).toEqual([]);
      expect(w.log).toEqual([]);
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pause);
      expect((await planOnDisk(w)).deployment.replicas?.db?.fencedAt).toBe(since);
    }

    // No record of a promotion: a standby that is gone can't finish or end one with the command.
    const begun = await switchWorld();
    begun.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "promote", since, db: "db" } }),
    );
    const error = await failure(rebuildReplica(begun.deps, { services: begun.services }));
    expect(error.hint).toContain("Finish or end the promotion with `npx opscrew db promote db`");
    expect(error.hint).toContain(
      "If the standby no longer answers and no promotion finished, end the promotion by hand",
    );
    expect(begun.log).toEqual([]);

    const other = await promotedWorld();
    other.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "promote", since, db: "db2" } }),
    );
    await rebuildReplica(other.deps, { services: other.services });
    expect(other.log).toContain("data: clear");
  });

  it("says nothing of a hold for a standby that was no primary", async () => {
    const w = await switchWorld();
    w.servers.data.slot = { active: false, walStatus: "lost" };
    w.servers.data.seen = "notConnected";
    await rebuildReplica(w.deps, { services: w.services });
    expect(w.handler.requests[0]?.details).not.toContain("holds the app");
    expect(w.log).toEqual(["standby: clear"]);
  });

  it("changes nothing when the approval is refused", async () => {
    const w = await promotedWorld();
    w.answers.approve = false;
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain(`--confirm data --approve ${w.handler.requests[0]?.planHash}`);
    expect(w.log).toEqual([]);
    expect(w.servers.data.copied).toBe(true);
    expect((await planOnDisk(w)).deployment.replicas?.db?.fencedAt).toBeDefined();
  });

  it("stops at a failed clear, saying how to go on", async () => {
    const w = await promotedWorld();
    w.servers.data.fail = /-delete/;
    const error = await failure(rebuildReplica(w.deps, { services: w.services }));
    expect(error.message).toContain("Could not empty the data folder of db on server data");
    expect(error.hint).toContain("then run `npx opscrew db replica rebuild` again.");
    expect(w.servers.data.calls.some((c) => c.command.includes("pg_basebackup"))).toBe(false);
    expect((await planOnDisk(w)).deployment.replicas?.db?.fencedAt).toBeDefined();
  });
});
