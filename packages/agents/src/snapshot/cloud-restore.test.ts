/** `opscrew restore <id>` and `--undo` on AWS, Azure and Google Cloud (feature 104, US1, SC-10401). */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudConnector, ManagedCloudDataTaskRun } from "@opscrew/contracts";
import { DATA_TASK_MARK } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy";
import { runProvision } from "../provision";
import { keepDatabasePassword } from "../provision/managed-values";
import { rotateCloudAppSecrets } from "../rotate/cloud";
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeRestorableDatabase,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedApprovalHandler,
  ScriptedRunner,
  type TaskCut,
} from "../testing";
import { readRestoreRecord } from "./cloud-restore-record";
import { deleteSnapshot } from "./delete";
import { restoreSnapshot, undoRestore } from "./restore";
import type { RestoreSnapshotOptions } from "./restore-checks";
import { takeSnapshot } from "./take";

type Cloud = (typeof MANAGED_CLOUDS)[number];
type Engine = "postgres" | "mysql";
const ENGINES = ["postgres", "mysql"] as const;
const ID = "backup-1";
const URL = "https://shop.example.com";

/** What the live database is once a restore of `data` has ended. */
const ended = (data: string) => ({
  data,
  old: undefined,
  open: true,
  at: "none",
  run: undefined,
});

/** The app on `id` with a database that a restore can change. */
async function deployed(
  id: Cloud,
  o: Parameters<typeof fakeRestorableDatabase>[0] & {
    cloud?: Partial<ManagedCloudConnector>;
    project?: ManagedCloudProjectOptions;
  } = {},
) {
  const engine: Engine = o.engine ?? "postgres";
  const fake = fakeRestorableDatabase(o);
  const project = await managedCloudProject(id, {
    ...(engine === "mysql"
      ? { facts: { services: [{ kind: "mysql", evidence: ["DATABASE_URL"] }] } }
      : {}),
    runner: new ScriptedRunner((command, args) =>
      command === "git" && args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    ),
    ...o.project,
    cloud: { ...fake.cloud, ...o.cloud },
  });
  Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS);
  const { deps, cloud } = project;
  const password = randomBytes(16).toString("hex");
  await keepDatabasePassword(deps, engine, password);
  const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
    NonNullable<RestoreSnapshotOptions["services"]>["github"]
  >;
  const services = { ...project.services, sleep: async () => undefined, github };
  const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
  const before = asked.length;
  return {
    ...project,
    ...fake,
    cloud,
    engine: project.engine,
    password,
    services,
    restore: (snapshot = ID, more: RestoreSnapshotOptions = {}) =>
      restoreSnapshot(deps, snapshot, { services, ...more }),
    undo: () => undoRestore(deps, { services }),
    requests: () => asked.slice(before),
    details: () => asked.at(-1)?.details ?? "",
    called: (method: string) => cloud.calls.filter((call) => call.method === method),
    /** The calls that change something at the cloud, in their order. */
    changes: () =>
      cloud.calls.flatMap(({ method, input }) => {
        if (method !== "runDataTask") return CHANGES.has(method) ? [method] : [];
        const { lookOnly, variables } = input as ManagedCloudDataTaskRun;
        return lookOnly === true || variables.DATA_JOB === "look" ? [] : [variables.DATA_JOB];
      }),
    unfinished: async () => (await readRestoreRecord(deps)).unfinished,
    /** This computer forgets the restore, as another one never knew of it. */
    onAnotherComputer: () => rm(join(deps.paths.stateDir, "cloud-restore.json"), { force: true }),
  };
}
type Project = Awaited<ReturnType<typeof deployed>>;

const CHANGES = new Set([
  "makeDatabaseCopy",
  "setDatabasePassword",
  "takeSnapshot",
  "deleteDatabaseCopy",
]);

/** Where OpsCrew is killed: at a call of the cloud, before it does anything or once it is done. */
interface Kill {
  readonly what: string;
  readonly method: string;
  readonly when: "before" | "after";
  /** The data task's job, and where that one ends too. */
  readonly job?: string;
  readonly cut?: TaskCut;
}
const KILLS: readonly Kill[] = [
  { what: "as it asks for the throwaway server", method: "makeDatabaseCopy", when: "before" },
  { what: "once the server is there", method: "makeDatabaseCopy", when: "after" },
  { what: "as it sets the server's password", method: "setDatabasePassword", when: "before" },
  { what: "once the server has its password", method: "setDatabasePassword", when: "after" },
  { what: "as it asks for the way back", method: "takeSnapshot", when: "before" },
  { what: "once the way back is asked for", method: "takeSnapshot", when: "after" },
  { what: "as it starts the load", method: "runDataTask", job: "copy", when: "before" },
  ...(["loading", "ready", "emptied", "loaded"] as const).map(
    (cut): Kill => ({
      what: `with the data task cut at ${cut}`,
      method: "runDataTask",
      job: "copy",
      when: "after",
      cut,
    }),
  ),
  {
    what: "while the load goes on to its end",
    method: "runDataTask",
    job: "copy",
    when: "after",
  },
  { what: "as it ends the restore", method: "runDataTask", job: "finish", when: "before" },
  {
    what: "with the data task cut as it ends the restore",
    method: "runDataTask",
    job: "finish",
    when: "after",
    cut: "finishing",
  },
  { what: "once the database has ended it", method: "runDataTask", job: "finish", when: "after" },
  { what: "as it deletes the server", method: "deleteDatabaseCopy", when: "before" },
  { what: "once the server is deleted", method: "deleteDatabaseCopy", when: "after" },
];
/** The states that a kind of database doesn't have. */
const has = (engine: Engine, { cut }: Kill) => cut !== (engine === "mysql" ? "ready" : "emptied");

/** Runs a restore until `kill`, and leaves it there for good. */
async function killed(project: Project, kill: Kill): Promise<void> {
  const cloud = project.cloud as unknown as Record<string, (input: unknown) => Promise<unknown>>;
  const real = cloud[kill.method] as (input: unknown) => Promise<unknown>;
  let hit = () => {};
  const reached = new Promise<void>((done) => {
    hit = done;
  });
  cloud[kill.method] = async (input) => {
    const job = (input as Partial<ManagedCloudDataTaskRun>).variables?.DATA_JOB;
    if (kill.job !== undefined && (input as ManagedCloudDataTaskRun).lookOnly !== true) {
      if (job !== kill.job) return real(input);
    } else if (kill.job !== undefined) {
      return real(input);
    }
    cloud[kill.method] = real;
    if (kill.cut !== undefined) project.cuts.push(kill.cut);
    if (kill.when === "after") await real(input);
    hit();
    return new Promise(() => {});
  };
  const run = project.restore().then(() => {
    throw new Error(`the restore ended without ${kill.method}`);
  });
  await Promise.race([reached, run]);
  expect(project.cuts).toEqual([]);
}

describe.each(MANAGED_CLOUDS)("a restore on %s", (id) => {
  const { name, region } = CLOUD_FACTS[id];

  describe.each(ENGINES)("of %s", (engine) => {
    it("copies the snapshot into the app's own database, once approved", async () => {
      const project = await deployed(id, { engine });
      const { live, servers, snapshots, requests, details, changes, called } = project;
      const restored = await project.restore();
      expect(live).toEqual(ended(ID));
      expect(servers).toEqual([]);
      expect(await project.unfinished()).toBeUndefined();

      // The way back is done before the first change of the app's database.
      expect(changes()).toEqual([
        "makeDatabaseCopy",
        "setDatabasePassword",
        "takeSnapshot",
        "copy",
        "finish",
        "deleteDatabaseCopy",
      ]);
      const wayBack = snapshots.at(-1)?.id ?? "";
      expect(wayBack).toMatch(/-before-restore-\d{8}t\d{6}z$/);
      expect(restored).toEqual({
        id: ID,
        where: `on ${name}`,
        services: [{ name: engine }],
        saved: { app: wayBack },
      });
      expect(project.deps.reporter.text()).toContain(`opscrew restore ${wayBack}`);

      expect(requests()).toHaveLength(1);
      expect(requests()[0]).toMatchObject({
        kind: "remote-exec",
        allowDestroy: true,
        confirmPhrase: "shop-api",
        planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const made = called("makeDatabaseCopy")[0]?.input as { copyId: string; instance: string };
      expect(made.copyId).not.toBe(made.instance);
      expect(made.copyId.length).toBeLessThanOrEqual(63);
      for (const said of [
        `the snapshot ${ID} (taken by hand, 2026-10-10 03:00 UTC)`,
        "WHAT IS LOST: everything that was written to it after 2026-10-10 03:00 UTC, and what is written until the app has the old data.",
        "stays, with its address, its login and its settings",
        "The way back: Before anything is changed",
        {
          aws: "AWS charges for that by the GB",
          azure: "Azure keeps it for 7 days",
          gcp: "about $0.08 a month for each GB",
        }[id],
        engine === "postgres" ? "The app is away for seconds" : "THE APP IS AWAY FOR AS LONG AS",
        "OpsCrew doesn't know how long a load takes here",
        made.copyId,
        "$0.02 an hour",
        "account-1",
        region,
        "Don't deploy until it has ended",
        `\`opscrew restore ${ID}\` goes on, and \`opscrew restore --undo\` puts back`,
      ]) {
        expect(details()).toContain(said);
      }
      expect(details()).not.toContain("An earlier");
    });

    it("shows the database's password nowhere", async () => {
      const project = await deployed(id, { engine });
      const { password, called, deps } = project;
      const restored = await project.restore();
      expect(called("setDatabasePassword")).toMatchObject([
        { input: { instance: expect.stringContaining("-restore-"), user: "opscrew", password } },
      ]);
      const runs = called("runDataTask").map(({ input }) => input as ManagedCloudDataTaskRun);
      const seen = [
        JSON.stringify(project.requests()),
        deps.reporter.text(),
        JSON.stringify(deps.audit),
        JSON.stringify(restored),
        JSON.stringify(runs.map(({ variables }) => variables)),
        JSON.stringify(called("makeDatabaseCopy")),
        JSON.stringify(await readRestoreRecord(deps)),
      ];
      for (const text of seen) expect(text).not.toContain(password);
    });

    it.each(KILLS.filter((kill) => has(engine, kill)))(
      "killed $what, goes on when it is run again",
      async (kill) => {
        const project = await deployed(id, { engine });
        await killed(project, kill);
        // Whatever it left, a database without data is never one the app reaches.
        expect(project.live.open && project.live.data === undefined).toBe(false);
        expect(await project.unfinished()).toMatchObject({ snapshot: ID });
        await project.restore();
        expect(project.live).toEqual(ended(ID));
        expect(project.servers).toEqual([]);
        expect(await project.unfinished()).toBeUndefined();
      },
    );
  });
});

describe.each(ENGINES)("a restore of %s that another computer finds unfinished", (engine) => {
  const kills = KILLS.filter((kill) => has(engine, kill));

  it.each(kills)("killed $what, goes on there", async (kill) => {
    const project = await deployed("aws", { engine });
    await killed(project, kill);
    await project.onAnotherComputer();
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });

  it.each(kills)("killed $what, is undone where the data is still there", async (kill) => {
    const project = await deployed("azure", { engine });
    const { live } = project;
    await killed(project, kill);
    await project.onAnotherComputer();
    const back = live.at === "none" || live.data === "own" || live.old === "own";
    if (!back) {
      // MySQL's own data is gone once the load has begun: the texts name both ways on.
      const now = { ...live };
      await expect(project.undo()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("Nothing was changed"),
        hint: expect.stringContaining(`opscrew restore ${ID}`),
      });
      expect(live).toEqual(now);
      await project.restore();
      expect(live).toEqual(ended(ID));
    } else {
      const done = live.at === "none" ? live.data : "own";
      await project.undo();
      expect(live).toEqual(ended(done ?? ""));
    }
    expect(project.servers).toEqual([]);
    const asked = project.requests().length;
    if (back) await expect(project.undo()).resolves.toBe("nothing");
    expect(project.requests()).toHaveLength(asked);
  });
});

describe("a restore without room for both databases", () => {
  // 2 GB of the app's, 2 GB of the snapshot's and 1 GB of others need about 5.75 GB.
  const disk = 5;

  it("empties the app's own first, and the approval says why and for how long", async () => {
    const project = await deployed("gcp", { disk });
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.details()).toContain("THE APP IS AWAY FOR AS LONG AS THE LOAD TAKES");
    expect(project.details()).toContain("the disk has 5.0 GB, and 5.8 GB are needed to keep both");
    const copy = project
      .called("runDataTask")
      .map(({ input }) => (input as ManagedCloudDataTaskRun).variables)
      .find(({ DATA_JOB: job }) => job === "copy");
    expect(copy).toMatchObject({ DATA_WAY: "in-place", DATA_DISK_BYTES: String(5 * 1024 ** 3) });
  });

  it.each(KILLS.filter((kill) => has("mysql", kill)))(
    "killed $what, goes on when it is run again",
    async (kill) => {
      const project = await deployed("gcp", { disk });
      await killed(project, kill);
      await project.restore();
      expect(project.live).toEqual(ended(ID));
      expect(project.servers).toEqual([]);
    },
  );

  it("finds a snapshot larger than the app's data now, and knows it the next time", async () => {
    const project = await deployed("aws", { disk: 12, has: 2, holds: 8 });
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(/no room for a second copy.*The app has its database, with/s),
      hint: expect.stringContaining(`opscrew restore ${ID}`),
    });
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
    expect(project.details()).toContain("The app is away for seconds");
    await project.restore();
    expect(project.details()).toContain("THE APP IS AWAY FOR AS LONG AS THE LOAD TAKES");
    expect(project.live).toEqual(ended(ID));
  });

  it.each([
    [3, /has 3 GB, and the restore needs 3\.8 GB of it, even without keeping/, "Enlarge"],
    [0, /doesn't say how large the disk.*Nothing was changed/, "console"],
  ])("changes nothing with a disk of %s GB", async (size, message, hint) => {
    const project = await deployed("azure", { disk: size });
    await expect(project.restore()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(message),
      hint: expect.stringContaining(hint),
    });
    expect(project.requests()).toEqual([]);
    expect(project.changes()).toEqual([]);
  });
});

describe("a restore that doesn't go well", () => {
  it("changes nothing without the approval, or once the account is another", async () => {
    let approve = true;
    const refused = await deployed("aws", {
      project: { approvalHandler: new ScriptedApprovalHandler(() => approve) },
    });
    approve = false;
    await expect(refused.restore()).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringMatching(/restore backup-1` .*--confirm shop-api --approve/),
    });
    let accountId = "account-1";
    let switching = false;
    const changed = await deployed("aws", {
      cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      project: {
        approvalHandler: new ScriptedApprovalHandler(() => {
          if (switching) accountId = "account-2";
          return true;
        }),
      },
    });
    switching = true;
    await expect(changed.restore()).rejects.toThrow(/account-2/);
    for (const project of [refused, changed]) {
      expect(project.changes()).toEqual([]);
      expect(await project.unfinished()).toBeUndefined();
    }
  });

  it("binds the approval to the snapshot, the account, the size and what it found", async () => {
    const hash = async (o: Parameters<typeof deployed>[1] = {}, snapshot = ID) => {
      const project = await deployed("gcp", o);
      await project.restore(snapshot);
      return project.requests()[0]?.planHash;
    };
    const first = await hash();
    expect(await hash()).toBe(first);
    const others = [
      await hash({ snapshots: [ID, "backup-2"] }, "backup-2"),
      await hash({ size: "large" }),
      await hash({ disk: 30 }),
      await hash({ cloud: { verifyCredentials: async () => ({ ok: true, accountId: "other" }) } }),
    ];
    expect(new Set([first, ...others]).size).toBe(5);
  });

  it.each([
    ["makeDatabaseCopy", "the zone is full"],
    ["setDatabasePassword", "the server is busy"],
    ["takeSnapshot", "a backup runs already"],
  ])("leaves the app and the cloud as they were when %s fails", async (method, why) => {
    const project = await deployed("azure");
    const cloud = project.cloud as unknown as Record<string, unknown>;
    const real = cloud[method];
    cloud[method] = async () => {
      throw new Error(why);
    };
    await expect(project.restore()).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(
        new RegExp(`stopped before the load\\. ${why}.*The app has its database, with the data`),
      ),
      hint: `Run \`opscrew restore ${ID}\` to start it again.`,
    });
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
    expect(await project.unfinished()).toBeUndefined();
    cloud[method] = real;
    await project.restore();
    expect(project.live).toEqual(ended(ID));
  });

  it("waits for the way back, and doesn't load when the cloud couldn't take it", async () => {
    const statuses = ["creating", "creating", "available"];
    const waits = await deployed("aws");
    const list = waits.cloud.listSnapshots;
    waits.cloud.listSnapshots = async (input) =>
      (await list(input)).map((one) =>
        one.id === ID ? one : { ...one, status: statuses.shift() ?? "available" },
      );
    await waits.restore();
    expect(statuses).toEqual([]);

    const fails = await deployed("aws");
    const all = fails.cloud.listSnapshots;
    fails.cloud.listSnapshots = async (input) =>
      (await all(input)).map((one) => (one.id === ID ? one : { ...one, status: "failed" }));
    await expect(fails.restore()).rejects.toThrow(/couldn't take the snapshot .*failed/);
    expect(fails.changes()).not.toContain("copy");
    expect(fails.live).toEqual(ended("own"));
    expect(fails.servers).toEqual([]);
  });

  it("goes on once by itself, then says whether the app has its database", async () => {
    const once = await deployed("gcp", { engine: "mysql" });
    once.cuts.push("emptied");
    await once.restore();
    expect(once.live).toEqual(ended(ID));

    const twice = await deployed("gcp", { engine: "mysql" });
    twice.cuts.push("emptied", "emptied");
    await expect(twice.restore()).rejects.toMatchObject({
      message: expect.stringMatching(/THE APP CAN'T REACH ITS DATABASE now.*costs money until/),
      hint: expect.stringMatching(/opscrew restore backup-1` again.*opscrew restore --undo`/),
    });
    expect(twice.live).toMatchObject({ data: undefined, open: false });
    expect(twice.servers).toHaveLength(1);
    const snapshots = twice.snapshots.length;
    await twice.restore();
    expect(twice.live).toEqual(ended(ID));
    expect(twice.details()).toMatch(/after it had emptied the app's database.*What the app had is/);
    // The paid server is used again, and an emptied database isn't taken for a way back.
    expect(twice.called("makeDatabaseCopy")).toHaveLength(1);
    expect(twice.snapshots).toHaveLength(snapshots);

    const beside = await deployed("gcp");
    beside.cuts.push("loading", "loading");
    await expect(beside.restore()).rejects.toThrow(/wasn't restored.*The app has its database/s);
    expect(beside.live).toEqual(ended("own"));
    expect(beside.servers).toEqual([]);
  });

  it("says that the app may be out when the cloud no longer answers", async () => {
    const project = await deployed("aws");
    const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
    let gone = false;
    project.cloud.runDataTask = async (input) => {
      if (input.variables.DATA_JOB === "copy") gone = true;
      if (gone) throw new Error("the sign-in has ended");
      return run(input);
    };
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(/the sign-in has ended.*THE APP MAY NOT REACH ITS DATABASE/s),
      hint: expect.stringContaining(`opscrew restore ${ID}`),
    });
    expect(await project.unfinished()).toMatchObject({ step: "load" });
    gone = false;
    project.cloud.runDataTask = run;
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });

  it("waits for a load that goes on at the cloud from an earlier run", async () => {
    const project = await deployed("azure");
    await killed(project, {
      ...{ what: "", method: "runDataTask", job: "copy", when: "after" as const },
    });
    const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
    let busy = 3;
    project.cloud.runDataTask = async (input) => {
      if (input.lookOnly === true && busy-- > 0) {
        throw new Error("Another restore of this database still runs at Azure.");
      }
      return run(input);
    };
    await project.restore();
    expect(busy).toBe(-1);
    expect(project.deps.reporter.text()).toContain("OpsCrew waits until it ends");
    expect(project.live).toEqual(ended(ID));
    // Without an earlier restore, somebody else's task is none of this command's to wait for.
    const other = await deployed("azure", {
      cloud: {
        runDataTask: async () => {
          throw new Error("Another check of this database still runs at Azure.");
        },
      },
    });
    await expect(other.restore()).rejects.toThrow(/still runs/);
    expect(other.requests()).toEqual([]);
  });

  it("keeps what the app wrote when only the server's deletion was cut", async () => {
    const project = await deployed("gcp");
    await killed(project, { what: "", method: "deleteDatabaseCopy", when: "before" });
    expect(project.live).toEqual(ended(ID));
    project.live.data = "written since";
    await project.restore();
    expect(project.details()).toContain("This run only ends it");
    expect(project.live).toEqual(ended("written since"));
    expect(project.servers).toEqual([]);

    // Another computer can't tell, so its approval says how to keep the data.
    const other = await deployed("gcp");
    await killed(other, { what: "", method: "deleteDatabaseCopy", when: "before" });
    await other.onAnotherComputer();
    other.live.data = "written since";
    await other.restore();
    expect(other.details()).toContain("don't approve this: `opscrew restore --undo`");
  });
});

describe("the app's own answer after the load", () => {
  /** The app at its address: it answers until its database has the snapshot's data. */
  async function answering(engine: Engine, o: { before?: boolean; after?: boolean } = {}) {
    const states = { fetched: 0 };
    let live: Project["live"] | undefined;
    const project: Project = await deployed("aws", {
      engine,
      cloud: {
        readStatus: async () => ({
          healthy: true,
          region: "eu-central-1",
          accountId: "account-1",
          compute: { kind: "ecs-fargate", status: "ACTIVE", endpoint: URL },
          services: [],
          alarms: [],
        }),
      },
      project: {
        fetch: async () => {
          states.fetched += 1;
          const ok = live?.data === "own" ? o.before !== false : o.after === true;
          return new Response(ok ? "ok" : "no such column", { status: ok ? 200 : 500 });
        },
      },
    });
    live = project.live;
    return { ...project, states };
  }

  it("puts back what the app had when it no longer answers", async () => {
    const project = await answering("postgres");
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(
        /answered before the restore and didn't.*with the data it had/,
      ),
    });
    expect(project.changes()).toContain("undo");
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
    expect(await project.unfinished()).toBeUndefined();
  });

  it("keeps the snapshot's data where the app's is gone, and names the way back", async () => {
    const project = await answering("mysql");
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.deps.reporter.text()).toMatch(
      /answered before the restore and doesn't now.*before-restore/,
    );
  });

  it("ends the restore of an app that answers, or didn't before either", async () => {
    const well = await answering("postgres", { after: true });
    await well.restore();
    expect(well.live).toEqual(ended(ID));
    expect(well.states.fetched).toBeGreaterThanOrEqual(2);
    expect(well.deps.reporter.text()).toContain(", and the app answers");
    const down = await answering("postgres", { before: false });
    await down.restore();
    expect(down.live).toEqual(ended(ID));
    expect(down.deps.reporter.text()).toContain("it didn't before the restore either");
  });
});

describe("a restore stopped with Ctrl-C", () => {
  /** A restore stopped as `at` is called, whose own answer never comes. */
  async function stoppedAt(engine: Engine, at: string, job?: string) {
    const project = await deployed("aws", { engine });
    const controller = new AbortController();
    const cloud = project.cloud as unknown as Record<string, (input: unknown) => Promise<unknown>>;
    const real = cloud[at] as (input: unknown) => Promise<unknown>;
    cloud[at] = async (input) => {
      const { lookOnly, variables } = input as Partial<ManagedCloudDataTaskRun>;
      if (job !== undefined && (lookOnly === true || variables?.DATA_JOB !== job)) {
        return real(input);
      }
      cloud[at] = real;
      const answer = await real(input);
      controller.abort();
      return job === "finish" ? answer : new Promise(() => {});
    };
    let released = 0;
    const stop = () => ({
      signal: controller.signal,
      release: () => {
        released += 1;
      },
    });
    const error = await project.restore(ID, { stop }).then(
      () => undefined,
      (failed: { message: string; hint: string }) => failed,
    );
    expect(released).toBe(1);
    return { ...project, error, said: project.deps.reporter.text() };
  }

  it("before the load deletes the server and changes nothing", async () => {
    for (const at of ["setDatabasePassword", "takeSnapshot"]) {
      const { error, said, live, servers, changes, unfinished } = await stoppedAt("postgres", at);
      expect(said).toContain("Stopping: the app's database is as it was before this run");
      expect(error?.message).toMatch(/stopped from here.*The app has its database, with the data/);
      expect(live).toEqual(ended("own"));
      expect(servers).toEqual([]);
      expect(changes()).not.toContain("copy");
      expect(await unfinished()).toBeUndefined();
    }
  });

  it("during the load leaves it to the cloud and says how to go on", async () => {
    const project = await stoppedAt("mysql", "runDataTask", "copy");
    expect(project.said).toContain("Stopping: the load goes on at AWS by itself");
    expect(project.error?.message).toContain("THE APP MAY NOT REACH ITS DATABASE until it ends");
    expect(project.error?.hint).toContain("`opscrew restore backup-1`: it waits for the load");
    expect(project.servers).toHaveLength(1);
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });

  it("after the load still ends the restore", async () => {
    const project = await stoppedAt("postgres", "runDataTask", "finish");
    expect(project.error).toBeUndefined();
    expect(project.said).toContain("The app has the snapshot's data: OpsCrew only ends");
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });
});

describe("another restore while one hasn't ended", () => {
  it("is refused once the app has the other's data, with both ways out", async () => {
    const project = await deployed("aws", { snapshots: [ID, "backup-2"] });
    await killed(project, KILLS.find(({ job }) => job === "finish") as Kill);
    await project.onAnotherComputer();
    const now = { ...project.live };
    const asked = project.requests().length;
    await expect(project.restore("backup-2")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/restore of the snapshot backup-1 on AWS hasn't ended/),
      hint: expect.stringMatching(/`opscrew restore backup-1`, which only.*restore --undo`/),
    });
    expect(project.live).toEqual(now);
    expect(project.requests()).toHaveLength(asked);
  });

  it("takes its place before that, and first deletes what it left", async () => {
    const project = await deployed("aws", { snapshots: [ID, "backup-2"] });
    await killed(project, KILLS.find(({ cut }) => cut === "loading") as Kill);
    await project.restore("backup-2");
    expect(project.details()).toContain("It first deletes");
    expect(project.live).toEqual(ended("backup-2"));
    expect(project.servers).toEqual([]);
  });
});

/** The data task ends `job` with `said`, for as long as `on`. */
function answersWith(project: Project, job: string, said: string) {
  const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
  const state = { on: true };
  project.cloud.runDataTask = async (input) =>
    state.on && input.lookOnly !== true && input.variables.DATA_JOB === job
      ? { lines: [`${DATA_TASK_MARK} failed job=${job} ${said}`] }
      : run(input);
  return state;
}

describe("what the data task refuses", () => {
  it("a load while another job is at work leaves all to that one", async () => {
    const project = await deployed("aws");
    const other = answersWith(project, "copy", "step=alone reason=other-job app=unknown");
    await expect(project.restore()).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/still running.*depends on that one.*costs money until/s),
      hint: expect.stringMatching(/^Wait until it ends, then run `opscrew restore backup-1` again/),
    });
    expect(project.changes()).not.toContain("undo");
    expect(project.servers).toHaveLength(1);
    other.on = false;
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });

  it("a restore, an undo and a new password while another job is at work", async () => {
    const project = await deployed("gcp");
    const looks = answersWith(project, "look", "step=alone reason=other-job app=unknown");
    const asked = project.requests().length;
    const wait = expect.stringMatching(/^Wait until it ends, then run/);
    const { deps, plan, engine } = project;
    for (const command of [
      () => project.restore(),
      () => project.undo(),
      () => rotateCloudAppSecrets(deps, plan, ["database"], { engine }),
    ]) {
      await expect(command()).rejects.toMatchObject({ code: "PHASE_PRECONDITION", hint: wait });
    }
    expect(project.requests()).toHaveLength(asked);
    expect(project.changes()).toEqual([]);
    looks.on = false;
    await killed(project, KILLS.find(({ cut }) => cut === "ready") as Kill);
    answersWith(project, "undo", "step=alone reason=other-job app=unknown");
    await expect(project.undo()).rejects.toMatchObject({ hint: wait });
  });

  it("a copy that something keeps writing to, which goes with its server", async () => {
    const project = await deployed("azure", { engine: "mysql" });
    answersWith(project, "copy", "step=source reason=busy-source app=in");
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(
        /kept writing.*same event or job: stop it there.*The app has its database, with the data/s,
      ),
    });
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
  });

  it("a connection that broke off is tried once more with the same server", async () => {
    const project = await deployed("aws");
    const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
    let lost = 1;
    project.cloud.runDataTask = async (input) =>
      input.lookOnly !== true && input.variables.DATA_JOB === "copy" && lost-- > 0
        ? { lines: [`${DATA_TASK_MARK} failed job=copy step=schema reason=connection-lost app=in`] }
        : run(input);
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.called("makeDatabaseCopy")).toHaveLength(1);
  });

  it("logical replication stops a restore before there is a server", async () => {
    const project = await deployed("aws", { replicates: true });
    const asked = project.requests().length;
    await expect(project.restore()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/subscription or a logical replication slot.*Nothing was/s),
      hint: expect.stringContaining("DROP SUBSCRIPTION"),
    });
    expect(project.requests()).toHaveLength(asked);
    expect(project.changes()).toEqual([]);
  });
});

describe("a throwaway server from an earlier run", () => {
  it("is made anew while the app has its own data", async () => {
    const project = await deployed("gcp");
    await killed(project, KILLS.find(({ cut }) => cut === "loading") as Kill);
    await project.restore();
    expect(project.details()).toContain("It first deletes");
    expect(project.called("makeDatabaseCopy")).toHaveLength(2);
  });

  it("is used only by the same restore of an app that is out, and the approval says so", async () => {
    // Without room for both, PostgreSQL's own is emptied first.
    const project = await deployed("gcp", { has: 10, holds: 10, snapshots: [ID, "backup-2"] });
    await killed(project, KILLS.find(({ cut }) => cut === "emptied") as Kill);
    await project.restore();
    expect(project.details()).toMatch(/an earlier run made.*pg_cron.*has gone on in it since/);
    expect(project.called("makeDatabaseCopy")).toHaveLength(1);

    const other = await deployed("gcp", { has: 10, holds: 10, snapshots: [ID, "backup-2"] });
    await killed(other, KILLS.find(({ cut }) => cut === "emptied") as Kill);
    await other.restore("backup-2");
    expect(other.called("makeDatabaseCopy")).toHaveLength(2);
    expect(other.live).toEqual(ended("backup-2"));
  });
});

describe("commands beside an unfinished restore", () => {
  it.each([
    ["on this computer", false],
    ["on another one", true],
  ])("begun %s are refused until it has ended", async (_where, elsewhere) => {
    const project = await deployed("gcp");
    const { deps, engine, plan, cloud } = project;
    const { github: _github, ...services } = project.services;
    await killed(project, KILLS.find(({ cut }) => cut === "loaded") as Kill);
    if (elsewhere) await project.onAnotherComputer();
    cloud.calls.length = 0;
    const asked = project.requests().length;
    const commands: [string, () => Promise<unknown>][] = [
      [
        "change the database's password",
        () => rotateCloudAppSecrets(deps, plan, ["database"], { engine }),
      ],
      ["change the infrastructure", () => runProvision(deps, { services, push: false })],
      ["take a snapshot", () => takeSnapshot(deps, { services: project.services })],
      ["delete a snapshot", () => deleteSnapshot(deps, ID, { services })],
    ];
    for (const [what, command] of commands) {
      await expect(command(), what).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`so OpsCrew doesn't ${what} now. Nothing was changed.`),
        hint: expect.stringMatching(/opscrew restore .*opscrew restore --undo/),
      });
    }
    engine.pending = [
      { address: "example.app", type: "example", name: "app", action: "delete", destroys: true },
    ] as unknown as typeof engine.pending;
    await expect(runDestroy(deps, { services })).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew restore --undo"),
    });
    expect(project.requests()).toHaveLength(asked);
    expect(project.changes()).toEqual([]);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("deleteSnapshot");
  });

  it("rotate database asks the database itself, whose server may be gone", async () => {
    const project = await deployed("aws", { engine: "mysql" });
    const { deps, engine, plan, servers } = project;
    await killed(project, KILLS.find(({ cut }) => cut === "emptied") as Kill);
    await project.onAnotherComputer();
    servers.length = 0;
    await expect(rotateCloudAppSecrets(deps, plan, ["database"], { engine })).rejects.toMatchObject(
      { message: expect.stringContaining("hasn't ended") },
    );
  });

  it("a deploy that runs stops it, also one that began after the approval", async () => {
    const project = await deployed("aws");
    let runs: unknown[] = [];
    project.services.github = {
      listWorkflowRuns: async () => runs,
    } as unknown as typeof project.services.github;
    const take = project.cloud.takeSnapshot;
    project.cloud.takeSnapshot = async (input) => {
      runs = [{ id: 1, status: "in_progress", url: "https://github.com/acme/shop/actions/runs/1" }];
      return take(input);
    };
    await expect(project.restore()).rejects.toThrow(/deploy workflow is queued or in progress/);
    expect(project.changes()).not.toContain("copy");
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
    const asked = project.requests().length;
    await expect(project.restore()).rejects.toThrow(/deploy workflow is queued or in progress/);
    expect(project.requests()).toHaveLength(asked);
  });
});

describe("what the clouds do differently", () => {
  it("Azure's burstable servers go back to a point in time, which restore takes too", async () => {
    const project = await deployed("azure", { size: "B_Standard_B1ms" });
    const restored = await project.restore();
    expect(project.changes()).not.toContain("takeSnapshot");
    expect(project.details()).toContain("Azure takes no snapshot by hand of a server of this size");
    const time = restored.saved?.app ?? "";
    expect(time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const later = new Date(Date.parse(time) + 3_600_000);
    project.deps.clock = { now: () => later };
    await project.restore(time);
    expect(project.details()).toContain("as it was at ");
    expect(project.live.data).toBe(`as of ${new Date(time).toISOString()}`);
    for (const wrong of ["2020-01-01T00:00:00Z", "2099-01-01T00:00:00Z"]) {
      await expect(project.restore(wrong)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("refuses the options that a cloud's snapshot has nothing for", async () => {
    const project = await deployed("gcp");
    for (const more of [
      { from: "offsite" as const },
      { allowOtherVersion: true },
      { only: "redis" },
    ]) {
      await expect(project.restore(ID, more)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        hint: expect.stringContaining(`opscrew restore ${ID}`),
      });
    }
    await expect(project.restore("backup-9")).rejects.toThrow(/has no snapshot backup-9/);
    expect(project.changes()).toEqual([]);
  });

  it("says how long the last load took", async () => {
    let now = Date.parse("2026-10-11T12:00:00.000Z");
    const project = await deployed("gcp", { project: { clock: { now: () => new Date(now) } } });
    const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
    project.cloud.runDataTask = async (input) => {
      if (input.variables.DATA_JOB === "copy") now += 5 * 60_000;
      return run(input);
    };
    await project.restore();
    await project.restore();
    expect(project.details()).toContain("The last load took 5 minutes, with 2.0 GB of data.");
  });

  it("needs the database's password on this computer", async () => {
    const project = await deployed("aws");
    const { generatedValuesFile } = await import("../shared/app-secrets");
    await rm(generatedValuesFile(project.deps), { force: true });
    await expect(project.restore()).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew secrets restore"),
    });
    expect(project.changes()).toEqual([]);
  });
});
