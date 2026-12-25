/** `opscrew restore` with the app's files on AWS, Azure and Google Cloud (feature 104, US1.3, FR-10407). */
import { randomBytes } from "node:crypto";
import type {
  ManagedCloudDataTaskRun,
  ManagedCloudFileStore,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { keepDatabasePassword } from "../provision/managed-values";
import { runProvision } from "../provision/run";
import {
  DATA_TASK_OUTPUTS,
  fakeRestorableDatabase,
  MANAGED_CLOUDS,
  managedCloudProject,
  ScriptedApprovalHandler,
  ScriptedRunner,
} from "../testing";
import { walkFiles } from "./cloud-files-walk";
import { readRestoreRecord } from "./cloud-restore-record";
import { restoreSnapshot, undoRestore } from "./restore";
import type { RestoreSnapshotOptions } from "./restore-checks";

type Cloud = (typeof MANAGED_CLOUDS)[number];
const ID = "backup-1";
/** What the bucket has now, and had when the snapshot was taken. */
const NOW = { "a.png": "new", "c.png": "added" };
const THEN = { "a.png": "old", "b.png": "deleted since" };

/** A bucket that keeps every version, at the time of `clock`, which passes with each look at it. */
function fakeBucket(clock: { now: number }) {
  type Version = ManagedCloudFileVersion & { content: string };
  const versions: Version[] = [];
  const at = (day: string) => `2026-10-${day}T00:00:00.000Z`;
  const version = (name: string, content: string, from: string, until?: string) =>
    versions.push({
      name,
      id: `${name}-${versions.length}`,
      at: from,
      ...(until === undefined ? {} : { until }),
      current: until === undefined,
      bytes: content.length,
      checksum: content,
      content,
    });
  version("a.png", "old", at("01"), at("11"));
  version("a.png", "new", at("11"));
  version("b.png", "deleted since", at("01"), at("11"));
  version("c.png", "added", at("11"));
  const failing = new Set<string>();
  const time = async () => {
    clock.now += 60_000;
    return new Date(clock.now).toISOString();
  };
  const ends = (name: string, now: string) => {
    const its = versions.findIndex((one) => one.name === name && one.current);
    if (its >= 0) versions[its] = { ...(versions[its] as Version), current: false, until: now };
  };
  const written: string[] = [];
  const writes = (name: string) => {
    if (failing.has(name)) throw new Error("access denied");
    written.push(name);
  };
  const store: ManagedCloudFileStore = {
    time,
    async *versions() {
      const byName = (a: Version, b: Version) => a.name.localeCompare(b.name);
      yield* [...versions].reverse().sort(byName);
    },
    async putBack({ name, id }) {
      writes(name);
      const now = await time();
      ends(name, now);
      version(name, versions.find((one) => one.id === id)?.content ?? "", now);
      return "done";
    },
    async remove({ name }) {
      writes(name);
      ends(name, await time());
      return "done";
    },
  };
  const has = () =>
    Object.fromEntries(
      versions
        .filter(({ current }) => current)
        .map(({ name, content }) => [name, content] as const)
        .sort(),
    );
  return { store, has, failing, written };
}

/** The app on `id` with a database and a bucket. */
async function deployed(
  id: Cloud,
  o: { storage?: false; approve?: (nth: number) => boolean } = {},
) {
  const clock = { now: Date.parse("2026-10-11T12:00:00.000Z") };
  const database = fakeRestorableDatabase();
  const bucket = fakeBucket(clock);
  let asking = Number.NEGATIVE_INFINITY;
  const approvals = new ScriptedApprovalHandler(() => o.approve?.(++asking) ?? true);
  const project = await managedCloudProject(id, {
    approvalHandler: approvals,
    clock: { now: () => new Date(clock.now) },
    runner: new ScriptedRunner((command, args) =>
      command === "git" && args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    ),
    edit: (plan) => {
      const { target } = plan;
      if (o.storage === false || !("components" in target)) return plan;
      const service = { aws: "s3-cloudfront-oac", azure: "blob-storage", gcp: "cloud-storage" }[id];
      const storage = { service, why: "x", monthlyCostUsd: 0.5, config: {}, alternatives: [] };
      const components = { ...target.components, storage };
      return { ...plan, target: { ...target, components } } as typeof plan;
    },
    outputs: { files: { bucket: "files", since: "2026-09-01T00:00:00Z" } },
    cloud: {
      ...database.cloud,
      ...(id === "azure"
        ? { putFilesBack: async (ask) => walkFiles(bucket.store, ask, { redact: (text) => text }) }
        : { fileStore: () => bucket.store }),
    },
  });
  Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS);
  const { deps, cloud } = project;
  const { github: _github, ...forProvision } = project.services;
  await keepDatabasePassword(deps, "postgres", randomBytes(16).toString("hex"));
  const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
    NonNullable<RestoreSnapshotOptions["services"]>["github"]
  >;
  const services = { ...project.services, sleep: async () => undefined, github };
  asking = 0;
  const before = approvals.requests.length;
  return {
    ...database,
    ...bucket,
    deps,
    cloud,
    restore: (snapshot: string, more: RestoreSnapshotOptions = {}) =>
      restoreSnapshot(deps, snapshot, { services, ...more }),
    undo: () => undoRestore(deps, { services }),
    requests: () => approvals.requests.slice(before),
    details: () => approvals.requests.slice(before).map(({ details }) => details ?? ""),
    record: () => readRestoreRecord(deps),
    /** `opscrew provision`, with the bucket's `config` in the design, or without the bucket. */
    provision: async (config: Record<string, boolean> | undefined) => {
      const plan = await readArtifact("plan", deps.paths.files.plan);
      if (!("components" in plan.target)) throw new Error("a plan for a cloud");
      const { storage, ...others } = plan.target.components;
      const components = {
        ...others,
        ...(config === undefined || storage === undefined
          ? {}
          : { storage: { ...storage, config } }),
      };
      const changed = { ...plan, target: { ...plan.target, components } } as typeof plan;
      await writeArtifact("plan", deps.paths.files.plan, changed);
      return runProvision(deps, { services: forProvision, push: false });
    },
  };
}
type Project = Awaited<ReturnType<typeof deployed>>;

/** Hangs for good at the first call of `at` with `job`, as when OpsCrew is killed there. */
function killAt(project: Project, job: string) {
  const cloud = project.cloud;
  const real = cloud.runDataTask as NonNullable<typeof cloud.runDataTask>;
  return new Promise<void>((hit) => {
    cloud.runDataTask = async (input: ManagedCloudDataTaskRun) => {
      if (input.lookOnly === true || input.variables.DATA_JOB !== job) return real(input);
      cloud.runDataTask = real;
      hit();
      return new Promise(() => {});
    };
  });
}

describe.each(MANAGED_CLOUDS)("a restore of files on %s", (id) => {
  it("with the database: both approvals first, then the database, then the files", async () => {
    const project = await deployed(id);
    const { live, has, written, jobs, cloud, requests, details, restore } = project;
    const seen: unknown[] = [];
    const finish = cloud.runDataTask as NonNullable<typeof cloud.runDataTask>;
    cloud.runDataTask = async (input) => {
      if (input.variables.DATA_JOB === "copy") {
        seen.push(requests().length, [...written]);
      }
      return finish(input);
    };
    const restored = await restore(ID, { files: true });
    expect(seen).toEqual([2, []]);
    // The database is asked again right before each step that replaces or drops data.
    expect(jobs).toEqual(["look", "look", "copy", "look", "finish"]);
    expect(live).toMatchObject({ data: ID, open: true, at: "none" });
    expect(has()).toEqual(THEN);
    expect((await project.record()).files).toBeUndefined();

    const [database = "", files = ""] = details();
    expect(database).toContain("The app's files go back to the same time after it");
    expect(database).toContain(`\`opscrew restore ${ID} --files\` goes on`);
    expect(files).toContain("a.png gets its earlier content");
    expect(files).toContain("The app's files go back to 2026-10-10 03:00 UTC");
    const [one, two] = requests();
    expect(one?.planHash).not.toBe(two?.planHash);
    for (const request of [one, two]) {
      expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-api" });
    }

    // Each half has its own way back, which the result names.
    expect(restored.services.map(({ name }) => name)).toEqual(["postgres", "files"]);
    const undo = restored.saved.files ?? "";
    expect(project.deps.reporter.text()).toContain(`opscrew restore ${undo} --only files`);
    const now = { ...live };
    await restore(undo, { only: "files" });
    // Azure doesn't say when a file was deleted, so there the plan names what stays.
    expect(has()).toMatchObject(NOW);
    if (id !== "azure") expect(has()).toEqual(NOW);
    expect(live).toEqual(now);
  });

  it("alone, to a snapshot's time or a moment, without the database", async () => {
    for (const to of [ID, "2026-10-10T03:00:00Z"]) {
      const project = await deployed(id);
      const restored = await project.restore(to, { only: "files" });
      expect(restored.services).toEqual([{ name: "files" }]);
      expect(project.has()).toEqual(THEN);
      expect(project.live.data).toBe("own");
      expect(project.jobs).toEqual([]);
      expect(project.requests()).toHaveLength(1);
      // Again, there is nothing to approve.
      await project.restore(to, { only: "files" });
      expect(project.requests()).toHaveLength(1);
      expect(project.deps.reporter.text()).toContain("No file has to change");
    }
  });

  it("changes nothing when one of the two approvals is refused", async () => {
    for (const refused of [1, 2]) {
      const project = await deployed(id, { approve: (nth) => nth !== refused });
      await expect(project.restore(ID, { files: true })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
        message: expect.stringContaining("Nothing was changed"),
        hint: expect.stringMatching(
          refused === 1
            ? /restore backup-1 --files`/
            : /--files .*--approve [0-9a-f]{64}`.*--approve/,
        ),
      });
      expect(project.live.data).toBe("own");
      expect(project.servers).toEqual([]);
      expect(project.has()).toEqual(NOW);
      expect(await project.record()).toEqual({ version: 1, loads: {} });
    }
  });

  it("leaves the files as they are when the database's restore fails", async () => {
    const project = await deployed(id);
    project.cuts.push("loading", "loading");
    await expect(project.restore(ID, { files: true })).rejects.toMatchObject({
      message: expect.stringContaining("The app has its database, with the data it had before"),
      hint: expect.stringContaining(`opscrew restore ${ID} --files`),
    });
    expect(project.written).toEqual([]);
    expect((await project.record()).files).toBeUndefined();
    await project.restore(ID, { files: true });
    expect(project.live.data).toBe(ID);
    expect(project.has()).toEqual(THEN);
  });

  it("says how the database is when files fail, and goes on with the files alone", async () => {
    for (const again of [{ files: true }, { only: "files" }]) {
      const project = await deployed(id);
      project.failing.add("a.png");
      await expect(project.restore(ID, { files: true })).rejects.toMatchObject({
        code: "COMMAND_FAILED",
        message: `The database's restore of ${ID} has ended. Not all of the app's files are back to that time.`,
        hint: expect.stringContaining(`\`opscrew restore ${ID} --only files\`: it does only`),
      });
      expect(project.has()).toEqual({ "a.png": "new", "b.png": "deleted since" });
      project.failing.clear();
      // What the app writes to its database meanwhile is safe from the second run.
      project.live.data = "written since";
      const jobs = project.jobs.length;
      await project.restore(ID, again);
      expect(project.has()).toEqual(THEN);
      expect(project.live.data).toBe("written since");
      expect(project.jobs).toHaveLength(jobs);
      expect((await project.record()).files).toBeUndefined();
      // The two runs together are undone from before the first one.
      expect(project.deps.reporter.text()).toMatch(/An earlier run of it.*began at 2026-10-11T12/);
    }
  });
});

describe.each(MANAGED_CLOUDS)("a provision on %s while files haven't all gone back", (id) => {
  const stopped = async () => {
    const project = await deployed(id);
    project.failing.add("a.png");
    await expect(project.restore(ID, { only: "files" })).rejects.toThrow(/Not all/);
    return { ...project, asked: project.requests().length };
  };

  it("doesn't take the app from its bucket, nor the bucket away", async () => {
    for (const config of [{ appAccess: false }, undefined]) {
      const project = await stopped();
      await expect(project.provision(config)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /^A restore of the app's files on .* to backup-1 was begun here at 2026-10-11T.* and hasn't ended, so OpsCrew doesn't take the app's bucket from it now\. Nothing was changed\.$/,
        ),
        hint: expect.stringMatching(
          /another terminal.*`opscrew restore backup-1 --only files`.*cloud-restore\.json/,
        ),
      });
      expect(project.requests()).toHaveLength(project.asked);
    }
  });

  it("goes on when the app stays on it, and once the restore has ended", async () => {
    const unfinished = /restore of the app's files/;
    const project = await stopped();
    const outcome = (config: Record<string, boolean>) =>
      project.provision(config).then(
        () => "done",
        (error: unknown) => String(error),
      );
    for (const config of [{}, { appAccess: true }]) {
      expect(await outcome(config)).not.toMatch(unfinished);
    }
    project.failing.clear();
    await project.restore(ID, { only: "files" });
    expect(await outcome({ appAccess: false })).not.toMatch(unfinished);
  });
});

describe("a restore of the database and the files that is cut", () => {
  it("goes on with both when the command is run again, with --files or without", async () => {
    for (const more of [{ files: true }, {}]) {
      const project = await deployed("aws");
      const killed = killAt(project, "copy");
      void project.restore(ID, { files: true });
      await killed;
      expect(project.written).toEqual([]);
      await project.restore(ID, more);
      expect(project.live).toMatchObject({ data: ID, at: "none" });
      expect(project.has()).toEqual(THEN);
      expect(project.servers).toEqual([]);
    }
  });

  it("goes on with the files alone once the database's restore had ended", async () => {
    for (const more of [{ files: true }, { only: "files" }, {}]) {
      const project = await deployed("aws");
      const real = project.cloud.deleteDatabaseCopy as NonNullable<
        typeof project.cloud.deleteDatabaseCopy
      >;
      const killed = new Promise<void>((hit) => {
        project.cloud.deleteDatabaseCopy = async (input) => {
          project.cloud.deleteDatabaseCopy = real;
          await real(input);
          hit();
          return new Promise(() => {});
        };
      });
      void project.restore(ID, { files: true });
      await killed;
      expect(project.written).toEqual([]);
      project.live.data = "written since";
      const jobs = project.jobs.length;
      await project.restore(ID, more);
      expect(project.live).toMatchObject({ data: "written since", at: "none" });
      expect(project.jobs.slice(jobs).filter((job) => job !== "look")).toEqual([]);
      expect(project.has()).toEqual(THEN);
      expect(project.servers).toEqual([]);
    }
  });

  it("doesn't say that all has ended while its server is still there", async () => {
    const project = await deployed("aws");
    project.failing.add("a.png");
    project.cloud.deleteDatabaseCopy = async () => {
      throw Object.assign(new Error("no right to delete it"), { hint: "Give the right." });
    };
    await expect(project.restore(ID, { files: true })).rejects.toMatchObject({
      message: expect.stringMatching(
        /throwaway server is still there and costs money.*restore --undo` deletes it/,
      ),
    });
    expect(project.live).toMatchObject({ data: ID, at: "none" });
  });

  it("is undone before the database has the data, and the files with it stay", async () => {
    const project = await deployed("gcp");
    const killed = killAt(project, "finish");
    void project.restore(ID, { files: true });
    await killed;
    expect(await project.undo()).toBe("undone");
    expect(project.live).toMatchObject({ data: "own", at: "none" });
    expect(project.has()).toEqual(NOW);
    expect((await project.record()).files).toBeUndefined();
  });

  it("names what goes on with the files when only they are left", async () => {
    const project = await deployed("aws");
    project.failing.add("b.png");
    await expect(project.restore(ID, { files: true })).rejects.toThrow(/Not all/);
    expect(await project.undo()).toBe("nothing");
    expect(project.deps.reporter.text()).toContain(`opscrew restore ${ID} --only files`);
    expect(project.live.data).toBe(ID);
  });

  it("doesn't begin the files after Ctrl-C", async () => {
    const project = await deployed("aws");
    const controller = new AbortController();
    const real = project.cloud.runDataTask as NonNullable<typeof project.cloud.runDataTask>;
    project.cloud.runDataTask = async (input) => {
      if (input.variables.DATA_JOB === "finish") controller.abort();
      return real(input);
    };
    const stop = () => ({ signal: controller.signal, release: () => undefined });
    await expect(project.restore(ID, { files: true, stop })).rejects.toMatchObject({
      message: expect.stringMatching(
        /restore of backup-1 has ended\..*files weren't put back.*stopped/,
      ),
      hint: expect.stringContaining(`opscrew restore ${ID} --only files`),
    });
    expect(project.live).toMatchObject({ data: ID, at: "none" });
    expect(project.written).toEqual([]);
    await project.restore(ID, { files: true });
    expect(project.has()).toEqual(THEN);
  });
});

describe("a restore of the database alone", () => {
  it("says that the files stay, where the app has some", async () => {
    const project = await deployed("azure");
    await project.restore(ID);
    expect(project.details()[0]).toContain("The app's files stay as they are now");
    expect(project.details()[0]).toContain(`opscrew restore ${ID} --only files`);
    expect(project.has()).toEqual(NOW);
    const none = await deployed("azure", { storage: false });
    await none.restore(ID);
    expect(none.details()[0]).not.toContain("--files");
  });

  it("is what --files refuses for an app without a bucket, before any change", async () => {
    const project = await deployed("gcp", { storage: false });
    for (const more of [{ files: true }, { only: "files" }]) {
      await expect(project.restore(ID, more)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("no files to put back. Nothing was changed."),
      });
    }
    expect(project.requests()).toEqual([]);
    expect(project.live.data).toBe("own");
  });
});
