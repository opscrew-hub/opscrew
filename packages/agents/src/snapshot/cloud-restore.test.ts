/** `opscrew restore <id>` and `--undo` on AWS, Azure and Google Cloud (feature 104, US1, SC-10401). */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudConnector, ManagedCloudDataTaskRun } from "@opscrew/contracts";
import { DATA_TASK_MARK } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy";
import { runProvision } from "../provision";
import { databasePassword, keepDatabasePassword } from "../provision/managed-values";
import { runRetarget } from "../retarget";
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
import { readRestoreRecord, restoreRun, writeRestoreRecord } from "./cloud-restore-record";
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
  ...(["loading", "ready", "closed", "locked", "emptied", "loaded"] as const).map(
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
const ENDED = KILLS.find(({ job, when, cut }) => job === "finish" && when === "after" && !cut);
/** The states that a kind of database doesn't have. */
const MISSING: Readonly<Record<Engine | "in place", readonly (TaskCut | undefined)[]>> = {
  postgres: ["locked", "emptied"],
  mysql: ["ready", "closed"],
  // PostgreSQL without room for both.
  "in place": ["closed"],
};
const has = (kind: Engine | "in place", { cut }: Kill) =>
  cut === undefined || !MISSING[kind].includes(cut);

/** Runs a restore, or `command`, until `kill`, and leaves it there for good. */
async function killed(
  project: Project,
  kill: Kill,
  command: () => Promise<unknown> = () => project.restore(),
): Promise<void> {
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
  const run = command().then(() => {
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
        savedAt: expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      });
      const taken = restored.savedAt?.replace(/[-:]/g, "").toLowerCase();
      expect(wayBack.endsWith(`-before-restore-${taken}`)).toBe(true);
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
        // It had ended just before, which this computer can't know.
        if (kill === ENDED) await expect(project.restore()).rejects.toThrow(/has ended already/);
        else await project.restore();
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

  it.each(KILLS.filter((kill) => has("in place", kill)))(
    "killed $what, goes on when it is run again",
    async (kill) => {
      const project = await deployed("gcp", { disk });
      await killed(project, kill);
      if (kill === ENDED) await expect(project.restore()).rejects.toThrow(/has ended already/);
      else await project.restore();
      expect(project.live).toEqual(ended(ID));
      expect(project.servers).toEqual([]);
    },
  );

  it("finds a snapshot larger than the app's data now, and knows it the next time", async () => {
    const project = await deployed("aws", { disk: 12, has: 2, holds: 8 });
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(/no room for a second copy.*changed nothing in the app's/s),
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
        new RegExp(
          `stopped before the load\\. ${why}.*changed nothing in the app's database, which the app reaches`,
        ),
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

  it("says that it let the app in again, when that is all it did", async () => {
    const project = await deployed("aws", { engine: "mysql" });
    await killed(project, KILLS.find(({ cut }) => cut === "locked") as Kill);
    project.cloud.takeSnapshot = async () => {
      throw new Error("no more snapshots");
    };
    const { error } = await told(project, () => project.restore());
    expect(error?.message).toMatch(/let the app back into its database, which an earlier run had/);
    expect(error?.message).not.toContain("changed nothing in the app's database");
    expect(project.live).toEqual(ended("own"));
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
      hint: expect.stringMatching(
        /opscrew restore backup-1` again.*What the app had before: `opscrew restore .*-before-restore-/,
      ),
    });
    expect(twice.live).toMatchObject({ data: undefined, open: false });
    expect(twice.servers).toHaveLength(1);
    const snapshots = twice.snapshots.length;
    await twice.restore();
    expect(twice.live).toEqual(ended(ID));
    expect(twice.details()).toMatch(/after it had emptied the app's database.*What the app had: `/);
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
    expect(project.details()).toContain("This run only deletes what is left of it at the cloud");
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
  async function answering(
    engine: Engine,
    o: { before?: boolean; after?: boolean; login?: () => boolean } = {},
  ) {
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
          if (o.login?.() === true) {
            const location = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop";
            return new Response(null, { status: 302, headers: { location } });
          }
          const ok = live?.data === "own" ? o.before !== false : o.after === true;
          return new Response(ok ? "ok" : "no such column", { status: ok ? 200 : 500 });
        },
      },
    });
    live = project.live;
    return { ...project, states };
  }

  it("is asked again by a repeat on another computer, which can then put it back", async () => {
    const project = await answering("postgres");
    await killed(project, KILLS.find(({ cut }) => cut === "ready") as Kill);
    await project.onAnotherComputer();
    await expect(project.restore()).rejects.toThrow(/answered before the restore and didn't/);
    expect(project.live).toEqual(ended("own"));
  });

  it("keeps what the app had when Ctrl-C comes before it", async () => {
    const project = await answering("postgres");
    const controller = new AbortController();
    const fetched = project.states;
    const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
    const sleep = async () => {
      if (project.live.at === "loaded" && fetched.fetched > 1) controller.abort();
    };
    project.services.sleep = sleep as typeof project.services.sleep;
    const stop = () => ({ signal: controller.signal, release: () => undefined });
    await expect(project.restore(ID, { stop })).rejects.toMatchObject({
      message: expect.stringMatching(/stopped before the app answered.*still beside it/),
      hint: expect.stringMatching(/`opscrew restore backup-1` only ends it.*restore --undo`/),
    });
    expect(project.live).toMatchObject({ data: ID, old: "own", at: "loaded", open: true });
    expect(project.changes()).not.toContain("finish");
    project.cloud.runDataTask = run;
    await project.undo();
    expect(project.live).toEqual(ended("own"));
  });

  it("is in the approval of a run that only ends the restore", async () => {
    const project = await answering("postgres");
    await killed(project, KILLS.find(({ cut }) => cut === "loaded") as Kill);
    await project.restore();
    expect(project.details()).toMatch(/THE APP DOESN'T ANSWER.*`opscrew restore --undo` still can/);
  });

  it("keeps both on another computer, which can't know whether it answered before", async () => {
    for (const next of ["restore", "undo"] as const) {
      const project = await answering("postgres");
      await killed(project, KILLS.find(({ cut }) => cut === "loaded") as Kill);
      await killed(project, UNDO_KILLS.find(({ cut }) => cut === "undoing") as Kill, () =>
        project.undo(),
      );
      await project.onAnotherComputer();
      await expect(project.restore()).rejects.toMatchObject({
        message: expect.stringMatching(/doesn't answer.*doesn't know whether.*still beside it/),
        hint: expect.stringMatching(/`opscrew restore backup-1` only ends it.*restore --undo`/),
      });
      expect(project.changes()).not.toContain("finish");
      expect(project.live).toMatchObject({ data: ID, old: "own", at: "loaded", open: true });
      await project[next]();
      expect(project.live).toEqual(ended(next === "undo" ? "own" : ID));
      expect(project.servers).toEqual([]);
    }
  });

  it("puts back what the app had when it no longer answers", async () => {
    const project = await answering("postgres");
    await expect(project.restore()).rejects.toMatchObject({
      message: expect.stringMatching(
        /answered before the restore and didn't.*with the data it had before\. What was written to it since the change is lost/,
      ),
    });
    expect(project.changes()).toContain("undo");
    expect(project.live).toEqual(ended("own"));
    expect(project.servers).toEqual([]);
    expect(await project.unfinished()).toBeUndefined();
  });

  it("can't be told behind Cloudflare Access's login page: the restore ends, and says so (#756)", async () => {
    for (const engine of ["postgres", "mysql"] as const) {
      const project = await answering(engine, { login: () => true });
      await project.restore();
      // It gives nothing back for a page that isn't the app's, and claims nothing of the app.
      expect(project.live).toEqual(ended(ID));
      expect(project.changes()).not.toContain("undo");
      const said = project.deps.reporter.text();
      expect(said).toContain(
        "OpsCrew couldn't ask the app itself: Cloudflare Access's login page answers at its address.",
      );
      expect(said).not.toContain(", and the app answers");
      expect(said).not.toContain("doesn't answer");
      expect(await project.unfinished()).toBeUndefined();
    }
  });

  it("isn't taken for one when the login page came after an answer (#756)", async () => {
    let login = false;
    const project = await answering("postgres", { login: () => login });
    await killed(project, KILLS.find(({ cut }) => cut === "loaded") as Kill);
    login = true;
    await project.restore();
    expect(project.details()).toMatch(
      /can't ask the app whether it works with this data: Cloudflare Access's login page/,
    );
    expect(project.live).toEqual(ended(ID));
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
      expect(said).toContain("Stopping: this run hasn't replaced anything in the app's database");
      expect(error?.message).toMatch(/stopped from here.*This run changed nothing in the app's/);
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
      hint: expect.stringMatching(/`opscrew restore backup-1` only ends it.*restore --undo`/),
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
        /kept writing.*same event or job: stop it there.*This run changed nothing in the app's/s,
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
      ["move the app", () => runRetarget(deps, { to: "hetzner", services })],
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

describe.each([
  ["with a record", true],
  ["with only a server", false],
] as const)("a restore %s whose database refuses this computer's password", (_what, record) => {
  /** Cut with the app out, and then the password here is another one. */
  async function refusing(engine: Engine, o: Parameters<typeof deployed>[1] = {}, cut?: TaskCut) {
    const project = await deployed("aws", { engine, ...o });
    const at = cut ?? (engine === "mysql" ? "locked" : "closed");
    await killed(project, KILLS.find((kill) => kill.cut === at) as Kill);
    if (!record) await project.onAnotherComputer();
    project.cloud.calls.length = 0;
    const looks = answersWith(project, "look", "step=alone reason=login app=unknown");
    const rotate = () =>
      rotateCloudAppSecrets(project.deps, project.plan, ["database"], { engine: project.engine });
    return { project, looks, rotate, server: project.servers[0]?.id ?? "" };
  }
  const commands = (project: Project): [string, () => Promise<unknown>][] => [
    ["restore", () => project.restore()],
    ["undo", () => project.undo()],
    ["snapshot", () => takeSnapshot(project.deps, { services: project.services })],
  ];

  it("gets a new one on PostgreSQL, and the restore goes on with that", async () => {
    const { project, looks, rotate, server } = await refusing("postgres");
    for (const [what, command] of commands(project)) {
      await expect(command(), what).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringMatching(/^[^`]*`opscrew secrets restore`.*`opscrew rotate database`/),
      });
    }
    expect(project.changes()).toEqual([]);
    await rotate();
    expect(project.deps.reporter.text()).toMatch(/Go on only if no restore runs on another/);
    expect(project.deps.reporter.text()).toContain(server);
    const password = await databasePassword(project.deps);
    expect(password).not.toBe(project.password);
    expect(project.called("setDatabasePassword").at(-1)?.input).toMatchObject({ password });
    looks.on = false;
    await project.restore();
    expect(project.live).toEqual(ended(ID));
    expect(project.servers).toEqual([]);
  });

  it("doesn't keep provision from setting a new one on PostgreSQL", async () => {
    const { project } = await refusing("postgres");
    const { github: _github, ...services } = project.services;
    await runProvision(project.deps, { services, push: false }).catch(() => undefined);
    expect(project.deps.reporter.text()).toMatch(/Go on only if no restore runs on another/);
  });

  it("says on MySQL how to end it without that password", async () => {
    const { project, rotate, server } = await refusing("mysql");
    const { deps } = project;
    const { github: _github, ...services } = project.services;
    const hint = expect.stringMatching(
      new RegExp(
        `^[^\`]*\`opscrew secrets restore\`.*nowhere.*delete ${server} in AWS's console.*${record ? "cloud-restore\\.json.*" : ""}\`opscrew rotate database\`.*DATABASE_URL`,
      ),
    );
    for (const [what, command] of [
      ...commands(project),
      ["rotate", rotate] as const,
      ["provision", () => runProvision(deps, { services, push: false })] as const,
    ]) {
      await expect(command(), what).rejects.toMatchObject({ code: "PHASE_PRECONDITION", hint });
    }
    await expect(rotate()).rejects.toThrow(/only the password it had then lets the app in again/);
    expect(project.changes()).toEqual([]);
    // As the hint says.
    project.servers.length = 0;
    if (record) await project.onAnotherComputer();
    await rotate();
    expect(await databasePassword(deps)).not.toBe(project.password);
  });

  it.runIf(record)("gives a server it uses again the new password", async () => {
    const { project, looks, rotate, server } = await refusing(
      "postgres",
      { has: 10, holds: 10 },
      "emptied",
    );
    await rotate();
    looks.on = false;
    await project.restore();
    const password = await databasePassword(project.deps);
    expect(project.called("makeDatabaseCopy")).toEqual([]);
    expect(project.called("setDatabasePassword").at(-1)?.input).toMatchObject({
      instance: server,
      password,
    });
    expect(project.live).toEqual(ended(ID));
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

/** A clock that goes on with each look at it, so that no two snapshots have one name. */
function ticking(start = "2026-10-11T12:00:00.000Z") {
  let now = Date.parse(start);
  return {
    now: () => {
      now += 1000;
      return new Date(now);
    },
    later: (hours: number) => {
      now += hours * 3_600_000;
    },
  };
}

/** Runs `command`; all that the user was told by it, its approval included. */
async function told(project: Project, command: () => Promise<unknown>) {
  const reported = project.deps.reporter.text().length;
  const asked = project.requests().length;
  const error = await command().then(
    () => undefined,
    (failed: { message: string; hint?: string }) => failed,
  );
  const details = project
    .requests()
    .slice(asked)
    .map((one) => one.details ?? "")
    .join("\n");
  const said = project.deps.reporter.text().slice(reported);
  return {
    error,
    details,
    said,
    all: [details, said, error?.message ?? "", error?.hint ?? ""].join("\n"),
  };
}

const UNDO_KILLS: readonly Kill[] = [
  { what: "as the undo begins", method: "runDataTask", job: "undo", when: "before" },
  ...(["undoing", "undone"] as const).map(
    (cut): Kill => ({
      what: `with the undo cut at ${cut}`,
      method: "runDataTask",
      job: "undo",
      when: "after",
      cut,
    }),
  ),
  { what: "once the database has undone it", method: "runDataTask", job: "undo", when: "after" },
  { what: "as the undo deletes the server", method: "deleteDatabaseCopy", when: "before" },
  { what: "once the undo has deleted the server", method: "deleteDatabaseCopy", when: "after" },
];

describe.each([
  { kind: "postgres", options: { engine: "postgres" } },
  { kind: "in place", options: { engine: "postgres", disk: 5 } },
  { kind: "mysql", options: { engine: "mysql" } },
] as const)("what the app wrote, with $kind", ({ kind, options }) => {
  const cuts = [
    ...KILLS.filter((kill) => has(kind, kill)).map((kill) => ({ ...kill, undo: false })),
    // Only what is still beside the snapshot's data can be undone once the app has that.
    ...(kind === "postgres" ? UNDO_KILLS.map((kill) => ({ ...kill, undo: true })) : []),
  ];
  const cases = cuts.flatMap((kill) =>
    (["restore", "undo"] as const).flatMap((next) =>
      [true, false].map((record) => ({ ...kill, kill, next, record })),
    ),
  );

  it.each(cases)(
    "is there or in a snapshot that is named: killed $what, then $next (record: $record)",
    async ({ kill, next, record }) => {
      const clock = ticking();
      const project = await deployed("aws", { ...options, project: { clock } });
      const { live, contents } = project;
      const writes = () => {
        if (live.open && live.data !== undefined) live.data += "+";
      };
      if (kill.undo) {
        await killed(project, KILLS.find(({ job }) => job === "finish") as Kill);
        writes();
        await killed(project, kill, () => project.undo());
      } else {
        await killed(project, kill);
      }
      clock.later(5);
      writes();
      if (!record) await project.onAnotherComputer();
      const before = { ...live };
      const { error, details, all } = await told(project, () =>
        next === "undo" ? project.undo() : project.restore(),
      );

      const kept = (data: string | undefined) =>
        data === undefined ||
        live.data === data ||
        [...contents].some(([id, what]) => what === data && all.includes(id));
      // What the app wrote last. An undo gives it up for what it had before, and says so.
      if (before.open && !(next === "undo" && before.at === "loaded")) {
        expect(kept(before.data), all).toBe(true);
      }
      if (next === "undo" && before.at === "loaded" && before.old !== undefined) {
        expect(details).toContain("WHAT IS LOST: everything that was written to the database");
        expect(live).toEqual(ended(before.old));
      }
      // What it had before the restore.
      const own = [live.data, ...contents.values()].some((data) => data?.startsWith("own"));
      expect(own).toBe(true);
      if (live.data?.startsWith(ID) && before.at !== "none") {
        expect([...contents].some(([id, what]) => what.startsWith("own") && all.includes(id))).toBe(
          true,
        );
      }

      expect(all).not.toMatch(/undefined|\[object/);
      if (/Restored backup-1 of/.test(all)) expect(live.data).toMatch(/^backup-1/);
      if (/Undid the restore/.test(all)) expect(live.data).toMatch(/^own/);
      if (error === undefined) {
        expect(live).toEqual(ended(live.data ?? ""));
        expect(live.data).toBeDefined();
        expect(project.servers).toEqual([]);
        expect(await project.unfinished()).toBeUndefined();
      } else {
        expect(live).toEqual(before);
      }
    },
  );
});

describe("a repeat once all is loaded and the app went on with its own data", () => {
  const ready = KILLS.find(({ cut }) => cut === "ready") as Kill;

  it("takes a new way back, and says how old the loaded data is", async () => {
    const clock = ticking();
    const project = await deployed("gcp", { project: { clock } });
    await killed(project, ready);
    clock.later(72);
    project.live.data = "written since";
    const from = project.cloud.calls.length;
    const { details } = await told(project, () => project.restore());
    const calls = project.cloud.calls.slice(from).map(({ method }) => method);
    expect(calls).toContain("takeSnapshot");
    expect(calls).not.toContain("makeDatabaseCopy");
    expect(project.contents.get(project.snapshots.at(-1)?.id ?? "")).toBe("written since");
    for (const said of [
      "THE LOADED DATA IS AS IT WAS 4 DAYS AGO",
      "What the app wrote since is lost, but for the snapshot this run takes first",
      "WHAT IS LOST",
      "The way back: Before anything is changed",
    ]) {
      expect(details).toContain(said);
    }
    expect(project.live).toEqual(ended(ID));
  });

  it("lets the app in first where that run had closed its database, for the new way back", async () => {
    const project = await deployed("aws", { project: { clock: ticking() } });
    await killed(project, KILLS.find(({ cut }) => cut === "closed") as Kill);
    // By a session that was open already.
    project.live.data = "written since";
    const from = project.changes().length;
    const { details } = await told(project, () => project.restore());
    expect(details).toMatch(
      /closed the app's database.*first lets the app in again.*WHAT IS LOST/s,
    );
    expect(project.changes().slice(from)).toEqual([
      "open",
      "takeSnapshot",
      "copy",
      "finish",
      "deleteDatabaseCopy",
    ]);
    expect(project.contents.get(project.snapshots.at(-1)?.id ?? "")).toBe("written since");
    expect(project.live).toEqual(ended(ID));
  });

  it("looks for a deploy before the change, and keeps the app's data when one runs", async () => {
    const project = await deployed("aws", { project: { clock: ticking() } });
    await killed(project, ready);
    project.live.data = "written since";
    let runs: unknown[] = [];
    project.services.github = {
      listWorkflowRuns: async () => runs,
    } as unknown as typeof project.services.github;
    const take = project.cloud.takeSnapshot;
    project.cloud.takeSnapshot = async (input) => {
      runs = [{ id: 1, status: "in_progress", url: "https://github.com/acme/shop/actions/runs/1" }];
      return take(input);
    };
    await expect(project.restore()).rejects.toThrow(/deploy workflow is queued.*The app has its/s);
    expect(project.live).toEqual(ended("written since"));
  });
});

describe("a restore that ended before", () => {
  const deleted = KILLS.at(-1) as Kill;

  it("isn't begun anew by the command that goes on with it", async () => {
    const project = await deployed("aws", { project: { clock: ticking() } });
    await killed(project, deleted);
    project.live.data = "written since";
    const asked = project.requests().length;
    const jobs = project.jobs.length;
    const { error, said } = await told(project, () => project.restore());
    expect(error).toBeUndefined();
    expect(said).toMatch(/restore of backup-1 on AWS had ended already.*wasn't changed now/);
    expect(project.live).toEqual(ended("written since"));
    expect(project.requests()).toHaveLength(asked);
    expect(project.jobs.slice(jobs)).toEqual(["look"]);
    expect(await project.unfinished()).toBeUndefined();
    // Run once more, it is a new one.
    await project.restore();
    expect(project.live).toEqual(ended(ID));
  });
});

describe("this computer's record of a restore that another one ended", () => {
  /** Killed here with the data loaded, then `other` on another computer; the record here is back. */
  async function elsewhere(other: (project: Project) => Promise<unknown>) {
    const project = await deployed("aws", { project: { clock: ticking() } });
    await killed(project, KILLS.find(({ job }) => job === "finish") as Kill);
    const record = await readRestoreRecord(project.deps);
    await project.onAnotherComputer();
    await other(project);
    await writeRestoreRecord(project.deps, record);
    return project;
  }

  it.each([
    ["ended", (project: Project) => project.restore()],
    ["undone", (project: Project) => project.undo()],
  ])("is dropped by the next command once it was %s", async (_what, other) => {
    const project = await elsewhere(other);
    const now = { ...project.live };
    await takeSnapshot(project.deps, { services: project.services });
    expect(project.deps.reporter.text()).toContain(
      "restore of backup-1 that was begun here has ended",
    );
    expect(await project.unfinished()).toBeUndefined();
    expect(project.live).toEqual(now);
  });

  it("keeps the command waiting while the database can't be asked, without a way that loses data", async () => {
    const project = await elsewhere((one) => one.restore());
    const run = project.cloud.runDataTask;
    project.cloud.runDataTask = async () => {
      throw new Error("the sign-in has ended");
    };
    const refused = takeSnapshot(project.deps, { services: project.services });
    await expect(refused).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/couldn't ask the database.*the sign-in has ended/),
      hint: expect.not.stringContaining("--undo"),
    });
    expect(await project.unfinished()).toBeDefined();
    project.cloud.runDataTask = run;
    await takeSnapshot(project.deps, { services: project.services });
  });

  it("isn't dropped while the restore may be about to ask for its server", async () => {
    const clock = ticking();
    const project = await deployed("aws", { project: { clock } });
    await killed(project, KILLS[0] as Kill);
    const take = () => takeSnapshot(project.deps, { services: project.services });
    await expect(take()).rejects.toMatchObject({
      message: expect.stringContaining("may still run"),
      hint: expect.stringContaining("`opscrew restore --undo` forgets it"),
    });
    clock.later(3);
    await take();
    expect(await project.unfinished()).toBeUndefined();
  });
});

describe("what another computer does while a restore runs", () => {
  it("an undo in the last minutes isn't called a restore", async () => {
    for (const engine of ENGINES) {
      const project = await deployed("aws", { engine });
      let copied = false;
      const run = project.cloud.runDataTask as NonNullable<ManagedCloudConnector["runDataTask"]>;
      project.cloud.runDataTask = async (input) => {
        if (copied) Object.assign(project.live, ended("own"));
        const end = await run(input);
        copied = input.variables.DATA_JOB === "copy";
        return end;
      };
      const { error, said } = await told(project, () => project.restore());
      expect(error?.message).toMatch(/was ended or undone from elsewhere while this run/);
      expect(said).not.toContain("Restored");
      expect(project.jobs).not.toContain("finish");
      expect(project.servers).toEqual([]);
    }
  });

  it("the data that it loaded isn't undone by a run that gives up", async () => {
    const project = await deployed("aws", { snapshots: [ID, "backup-2"] });
    const theirs = {
      ...{ data: "backup-2", old: "own", open: true, at: "loaded" as const },
      run: restoreRun("backup-2"),
    };
    const take = project.cloud.takeSnapshot;
    project.cloud.takeSnapshot = async (input) => {
      Object.assign(project.live, theirs);
      return take(input);
    };
    const { error } = await told(project, () => project.restore());
    expect(error?.message).toMatch(/isn't as it was when you approved.*has loaded its own data/s);
    expect(error?.message).not.toContain("with the data it had before");
    expect(error?.hint).toContain("`opscrew restore backup-2` only ends it");
    expect(project.live).toEqual(theirs);
    expect(project.changes()).not.toContain("undo");
    expect(project.changes()).not.toContain("copy");
  });
});

describe("texts of a restore", () => {
  it("name the snapshots that earlier restores took, and the time of this one's", async () => {
    const project = await deployed("aws", { project: { clock: ticking() } });
    const first = await told(project, () => project.restore());
    expect(first.details).not.toContain("Earlier restores took");
    expect(first.said).toMatch(/The data as it was at 2026-10-11 12:\d\d UTC, before the change/);
    const older = project.snapshots.at(-1)?.id ?? "";
    const second = await told(project, () => project.restore());
    for (const text of [second.details, second.said]) {
      expect(text).toMatch(new RegExp(`Earlier restores took a snapshot first.*${older}.*money`));
    }
    expect(second.details).toContain("opscrew snapshot delete <its id>");
  });

  it("say that what runs by itself in the copy does so for real", async () => {
    for (const [engine, what] of [
      ["postgres", /jobs of pg_cron and subscriptions.*subscription in it can take changes meant/],
      ["mysql", /MySQL's events.*a second time/],
    ] as const) {
      const project = await deployed("aws", { engine });
      await project.restore();
      expect(project.details()).toMatch(what);
      expect(project.details()).toContain("FOR REAL");
    }
  });

  it("say that the app goes on with a half filled database where nothing can close that", async () => {
    // As MongoDB Atlas: the load empties the app's database, which the app reaches all along.
    const project = await deployed("aws", { engine: "mysql" });
    const { readDatabase, runDataTask } = project.cloud;
    project.cloud.readDatabase = async (input) => ({
      ...(await (readDatabase as NonNullable<typeof readDatabase>)(input)),
      staysOpen: true,
    });
    project.cloud.runDataTask = async (input) => {
      const end = await (runDataTask as NonNullable<typeof runDataTask>)(input);
      return { ...end, lines: end.lines.map((line) => line.replace("app=out", "app=in")) };
    };
    // Both tries of the load end once the database is empty.
    project.cuts.push("emptied", "emptied");
    const failed = await told(project, () => project.restore());
    expect(failed.details).toMatch(
      /THE APP KEEPS RUNNING ON A DATABASE THAT IS EMPTIED.*`opscrew stop`.*`opscrew start`/,
    );
    expect(failed.details).not.toContain("THE APP IS AWAY");
    expect(failed.error?.message).toMatch(
      /THE APP REACHES ITS DATABASE, WHICH IS EMPTY OR HAS A PART/,
    );
    expect(failed.error?.message).not.toContain("CAN'T REACH");
    const again = await told(project, () => project.restore());
    expect(again.details).toContain("This one loads it anew. What the app had");
    expect(project.live).toEqual(ended(ID));
  });

  it("say that what is written before OpsCrew puts the app's data back is lost", async () => {
    const project = await deployed("aws");
    await project.restore();
    expect(project.details()).toContain(
      "what was written to the database in those minutes is lost",
    );
  });

  it("name what brings back an emptied database, by cloud, from another computer", async () => {
    const emptied = KILLS.find(({ cut }) => cut === "emptied") as Kill;
    for (const [id, options, what] of [
      [
        "azure",
        { size: "B_Standard_B1ms" },
        /`opscrew restore 20\d\d-[^`]*Z` puts it back, as it was when that restore made its/,
      ],
      [
        "gcp",
        { ownIds: true },
        /`opscrew restore 1760000001` puts it back, as it was at 20[^.]*UTC(?!\. That is the newest)/,
      ],
      [
        "gcp",
        { ownIds: true, noNames: true },
        /`opscrew restore 1760009999` puts it back.*newest snapshot taken by hand/,
      ],
      ["aws", {}, /-before-restore-\d{8}t\d{6}z` puts it back, as it was at 20/],
    ] as const) {
      const project = await deployed(id, { engine: "mysql", ...options });
      await killed(project, emptied);
      await project.onAnotherComputer();
      // One the user took since, which no restore took first.
      const [first] = project.snapshots;
      if (id === "gcp" && first !== undefined) {
        project.snapshots.push({
          ...first,
          id: "1760009999",
          createdAt: "2026-10-20T03:00:00.000Z",
        });
      }
      const undo = await told(project, () => project.undo());
      expect(undo.error?.hint).toMatch(what);
      await project.restore();
      expect(project.details()).toMatch(what);
    }
  });
});
