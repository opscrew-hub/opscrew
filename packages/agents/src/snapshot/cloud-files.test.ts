import type {
  ManagedCloudFileStore,
  ManagedCloudFilesResult,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedApprovalHandler,
} from "../testing";
import { approveCloudFiles, planCloudFiles, runCloudFiles } from "./cloud-files";
import { fileVersionsText } from "./cloud-files-text";
import { snapshotRun } from "./run";

const NOW = "2026-10-11T12:00:00.000Z";
const MOMENT = "2026-10-09T08:00:00.000Z";
const RESULT: ManagedCloudFilesResult = {
  found: { change: 1, back: 1, remove: 1 },
  same: 1,
  unknown: 0,
  bytes: 3 * 1024 ** 2,
  first: [
    { name: "a.png", what: "change" },
    { name: "b.png", what: "back" },
    { name: "c.png", what: "remove" },
  ],
  done: { change: 0, back: 0, remove: 0 },
  newer: 0,
  failed: 0,
  firstFailed: [],
};

/** A bucket with one file of each kind; `writes` are what was asked of it. */
function bucket() {
  const writes: string[] = [];
  const version = (
    name: string,
    at: number,
    more: Partial<ManagedCloudFileVersion> = {},
  ): ManagedCloudFileVersion => ({
    name,
    id: `${name}-${at}`,
    at: `2026-10-0${at}T00:00:00.000Z`,
    current: false,
    bytes: 1.5 * 1024 ** 2,
    checksum: `${name}-${at}`,
    ...more,
  });
  const store: ManagedCloudFileStore = {
    async *versions() {
      yield version("a.png", 1, { until: "2026-10-10T00:00:00.000Z" });
      yield version("a.png", 9, { at: "2026-10-10T00:00:00.000Z", current: true });
      yield version("b.png", 1, { until: "2026-10-10T00:00:00.000Z" });
      yield version("c.png", 9, { at: "2026-10-10T00:00:00.000Z", current: true });
      yield version("d.png", 1, { current: true });
    },
    async putBack({ id }) {
      writes.push(`copy ${id}`);
      return "done";
    },
    async remove({ id }) {
      writes.push(`delete ${id}`);
      return "done";
    },
  };
  return { store, writes };
}

type Cloud = (typeof MANAGED_CLOUDS)[number];

async function deployed(id: Cloud, options: ManagedCloudProjectOptions & { since?: string } = {}) {
  const { since = "2026-09-01T00:00:00Z", ...rest } = options;
  const { store, writes } = bucket();
  let now = NOW;
  const project = await managedCloudProject(id, {
    clock: { now: () => new Date(now) },
    edit: (plan) => {
      const { target } = plan;
      if (!("components" in target)) throw new Error("no cloud");
      const storage = {
        service:
          id === "azure" ? "blob-storage" : id === "aws" ? "s3-cloudfront-oac" : "cloud-storage",
        why: "fixture",
        monthlyCostUsd: 0.5,
        config: {},
        alternatives: [],
      };
      const components = { ...target.components, storage };
      return { ...plan, target: { ...target, components } } as typeof plan;
    },
    outputs: { files: { bucket: "files", ...(id === "aws" ? {} : { since }) } },
    cloud:
      id === "azure"
        ? {
            putFilesBack: async ({ write }) => {
              if (write) writes.push("copy a.png-1", "copy b.png-1", "delete c.png-9");
              return write ? { ...RESULT, done: RESULT.found } : RESULT;
            },
          }
        : { fileStore: () => store },
    ...rest,
  });
  const { deps, services, cloud } = project;
  const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
  const before = asked.length;
  return {
    ...project,
    run: await snapshotRun(deps, services),
    writes,
    requests: () => asked.slice(before),
    methods: () => cloud.calls.map(({ method }) => method),
    later: (to: string) => {
      now = to;
    },
  };
}

describe.each(MANAGED_CLOUDS)("an app's files put back on %s (feature 104)", (id) => {
  it("counts, asks for the counts and names with the app's name typed, and does it", async () => {
    const { run, writes, requests, deps } = await deployed(id);
    const plan = await planCloudFiles(run, { moment: MOMENT });
    expect(plan).toMatchObject({
      moment: MOMENT,
      through: NOW,
      complete: true,
      found: { change: 1, back: 1, remove: 1 },
      total: 3,
    });
    expect(writes).toEqual([]);
    expect(await approveCloudFiles(run, plan, "opscrew restore --files")).toBe(plan.hash);
    const [request, ...more] = requests();
    expect(more).toEqual([]);
    expect(request).toMatchObject({
      kind: "remote-exec",
      planHash: plan.hash,
      allowDestroy: true,
      confirmPhrase: "shop-api",
      title: expect.stringContaining(CLOUD_FACTS[id].name),
    });
    const details = request?.details ?? "";
    expect(details).toContain(
      "1 file gets the earlier content, 1 comes back and 1 that wasn't there is removed",
    );
    expect(details).toContain("a.png gets its earlier content");
    expect(details).toContain("It copies 3 MB");
    expect(details).toContain("this can be undone the same way");
    expect(details.includes("Azure doesn't say when a file was deleted")).toBe(id === "azure");

    const result = await runCloudFiles(run, plan);
    expect(result.done).toEqual(plan.found);
    expect([...writes].sort()).toEqual(["copy a.png-1", "copy b.png-1", "delete c.png-9"]);
    expect(JSON.stringify(deps.audit)).toContain("put the app's files back to a moment");
  });

  it("changes nothing without the approval, or in another account", async () => {
    const { run, writes, cloud } = await deployed(id, {
      approvalHandler: new ScriptedApprovalHandler(({ kind }) => kind !== "remote-exec"),
    });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    await expect(approveCloudFiles(run, plan, "opscrew restore --files")).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining("type shop-api"),
    });
    await expect(runCloudFiles(run, plan)).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(cloud.calls.some(({ input }) => (input as { write?: boolean })?.write === true)).toBe(
      false,
    );

    const other = await deployed(id, {});
    const its = await planCloudFiles(other.run, { moment: MOMENT });
    await approveCloudFiles(other.run, its, "opscrew restore --files");
    other.cloud.verifyCredentials = async () => ({ ok: true, accountId: "account-2" });
    await expect(runCloudFiles(other.run, its)).rejects.toThrow(/account-2/);
    expect(other.writes).toEqual([]);
  });

  it("binds the moment and what it found in the hash, which a script's second run has too", async () => {
    const { run, later } = await deployed(id);
    const one = await planCloudFiles(run, { moment: MOMENT });
    later("2026-10-11T12:05:00.000Z");
    const same = await planCloudFiles(run, { moment: "2026-10-09T10:00:00+02:00" });
    expect(same.hash).toBe(one.hash);
    expect(same.through).not.toBe(one.through);
    const other = await planCloudFiles(run, { moment: "2026-10-09T08:00:01Z" });
    expect(other.hash).not.toBe(one.hash);
    const found = { change: 2, back: 1, remove: 1 };
    const more = await deployed(id, {
      cloud: {
        putFilesBack: async () => ({ ...RESULT, found }),
      },
    });
    expect((await planCloudFiles(more.run, { moment: MOMENT })).hash).not.toBe(one.hash);
  });

  it("says what a moment from longer ago can't bring back", async () => {
    const { run } = await deployed(id);
    const plan = await planCloudFiles(run, { moment: "2026-10-01T08:00:00Z" });
    expect(plan.complete).toBe(false);
    expect(plan.lines.join("\n")).toContain("no longer has every version from then");
  });

  it("doesn't remove a file as new once its old version may have gone", async () => {
    const { run, later, writes } = await deployed(id);
    const plan = await planCloudFiles(run, { moment: "2026-10-05T12:00:00Z" });
    expect(plan.complete).toBe(true);
    await approveCloudFiles(run, plan, "opscrew restore --files");
    later("2026-10-12T11:00:00.000Z");
    await expect(runCloudFiles(run, plan)).rejects.toThrow(/longer ago than the bucket/);
    expect(writes).toEqual([]);
  });

  it("refuses what isn't a past moment, an app without a bucket, and one not provisioned since", async () => {
    const { run, methods } = await deployed(id);
    for (const moment of ["yesterday", "2026-10-12T00:00:00Z"]) {
      await expect(planCloudFiles(run, { moment })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
    expect(methods()).toEqual([]);

    const none = await deployed(id, { edit: (plan) => plan });
    await expect(planCloudFiles(none.run, { moment: MOMENT })).rejects.toThrow(
      /no file storage that OpsCrew made/,
    );
    const old = await deployed(id, { outputs: {} });
    await expect(planCloudFiles(old.run, { moment: MOMENT })).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew provision"),
    });
  });
});

describe("a run that doesn't get to the end", () => {
  it("says what is done and what failed, and how to go on", async () => {
    const { store } = bucket();
    const { run, deps } = await deployed("gcp", {
      cloud: {
        fileStore: () => ({
          ...store,
          putBack: async ({ name }) => {
            if (name === "a.png") throw new Error("quota\u0007 reached");
            return "changed";
          },
        }),
      },
    });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    await approveCloudFiles(run, plan, "opscrew restore --files");
    expect(await runCloudFiles(run, plan)).toMatchObject({
      done: { change: 0, back: 0, remove: 1 },
      newer: 1,
      failed: 1,
    });
    const { lines } = deps.reporter as unknown as { lines: { level: string; message: string }[] };
    const warned = lines.filter(({ level }) => level === "warn").at(-1)?.message ?? "";
    expect(warned).toContain("Not all files are back");
    expect(warned).toContain("a.png: quota");
    expect(warned).toContain("Run the same command again");
    expect(JSON.stringify(deps.audit)).toContain("1 failed");
  });

  it("is in the audit log when the cloud lost sight of it", async () => {
    let write = false;
    const { run, deps } = await deployed("azure", {
      cloud: {
        putFilesBack: async (input) => {
          write = input.write;
          if (write) throw new Error("the wait ended");
          return RESULT;
        },
      },
    });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    await approveCloudFiles(run, plan, "opscrew restore --files");
    await expect(runCloudFiles(run, plan)).rejects.toThrow("the wait ended");
    expect(write).toBe(true);
    expect(JSON.stringify(deps.audit)).toContain("not known how far it got");
  });

  it("is no plan when only a part could be counted", async () => {
    const { run } = await deployed("azure", {
      cloud: { putFilesBack: async () => ({ ...RESULT, stopped: "the listing broke off." }) },
    });
    await expect(planCloudFiles(run, { moment: MOMENT })).rejects.toThrow(
      /couldn't look through all of the app's files: the listing broke off\. Nothing was changed/,
    );
  });

  it("knows since when Azure and Google Cloud keep old versions", async () => {
    const { run } = await deployed("gcp", { since: "2026-10-10T00:00:00Z" });
    expect((await planCloudFiles(run, { moment: MOMENT })).complete).toBe(false);
  });
});

describe("what the approval of a provision says of old versions", () => {
  const text = (
    changes: { type: string; name: string; action: string }[],
    before: number | null,
    after: number | null,
  ) =>
    fileVersionsText({
      changes: changes as never,
      planJson: { output_changes: { files_kept_days: { before, after } } },
    });

  it("is that they are added, replace nothing and cost storage", () => {
    const update = [{ type: "google_storage_bucket", name: "app", action: "update" }];
    const added = text(update, null, 30);
    expect(added).toContain("for 30 days from now on");
    expect(added).toContain("neither is replaced");
    expect(added).toContain("cost storage");
    const s3 = [
      { type: "aws_s3_bucket_lifecycle_configuration", name: "uploads", action: "create" },
    ];
    expect(text(s3, null, 7)).toContain("more than 7 days ago are deleted for good");
    const azure = [
      { type: "azurerm_storage_account", name: "app", action: "update" },
      { type: "azurerm_container_app_job", name: "files_task", action: "create" },
    ];
    expect(text(azure, null, 7)).toContain("files task");
    const fresh = [{ type: "azurerm_storage_account", name: "app", action: "create" }];
    expect(text(fresh, null, 7)).not.toContain("neither is replaced");
  });

  it("is the new time when only that changes, and nothing otherwise", () => {
    expect(text([], 30, 7)).toContain("for 7 days instead of 30: older ones are deleted for good");
    expect(text([], 7, 30)).toContain("for 30 days instead of 7");
    expect(text([], 7, 7)).toBe("");
    expect(text([], null, null)).toBe("");
    expect(fileVersionsText({ changes: [], planJson: {} })).toBe("");
  });
});
