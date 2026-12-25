import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ManagedCloudFileRules,
  ManagedCloudFileStore,
  ManagedCloudFilesAsk,
  ManagedCloudFilesResult,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { runAwsDrift } from "../aws/operations";
import { runAzureDrift } from "../azure/operations";
import { runGcpDrift } from "../gcp/operations";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  ScriptedApprovalHandler,
} from "../testing";
import { approveCloudFiles, planCloudFiles, runCloudFiles } from "./cloud-files";
import { deletesOldVersions, fileVersionsText } from "./cloud-files-text";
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
  through: "2026-10-11T12:00:00.000Z",
};
const UNDO = "2026-10-11T11:59:59.000Z";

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
    time: async () => NOW,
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

async function deployed(
  id: Cloud,
  options: ManagedCloudProjectOptions & { since?: string; ownRules?: true } = {},
) {
  const { since = "2026-09-01T00:00:00Z", ownRules, ...rest } = options;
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
    outputs: {
      files: { bucket: "files", ...(ownRules === true ? { own_rules: true } : { since }) },
    },
    cloud:
      id === "azure"
        ? {
            putFilesBack: async ({ write }) => {
              if (write) writes.push("copy a.png-1", "copy b.png-1", "delete c.png-9");
              return write ? { ...RESULT, done: RESULT.found, undo: UNDO } : RESULT;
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
    expect(details.includes("gets back what it had first")).toBe(id === "azure");
    expect(details.includes("written in place")).toBe(id === "azure");
    expect(details.includes("no record of a run that began right after")).toBe(id === "azure");

    const result = await runCloudFiles(run, plan);
    expect(result.done).toEqual(plan.found);
    const { lines } = deps.reporter as unknown as { lines: { message: string }[] };
    // Not when OpsCrew looked: what the app wrote until the run would go back too.
    expect(lines.at(-1)?.message).toContain(`put the files back to ${UNDO}`);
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

  it("removes no file as new where the user's own rules end the old versions", async () => {
    const { run } = await deployed(id, { ownRules: true });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    expect(plan.complete).toBe(false);
    expect(plan.lines.join("\n")).toContain("OpsCrew can't be sure");
  });

  it("takes when it looked from the cloud's clock, not from this computer's", async () => {
    const { run, later } = await deployed(id);
    later("2026-10-11T15:00:00.000Z");
    expect((await planCloudFiles(run, { moment: MOMENT })).through).toBe(NOW);
  });

  it("says what a moment from longer ago can't bring back", async () => {
    const { run } = await deployed(id);
    const plan = await planCloudFiles(run, { moment: "2026-10-01T08:00:00Z" });
    expect(plan.complete).toBe(false);
    expect(plan.lines.join("\n")).toContain("OpsCrew can't be sure");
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

describe("an undo of a run on Azure", () => {
  it("is what the plan says, binds and hands on, when the run's end is known", async () => {
    const asks: ManagedCloudFilesAsk[] = [];
    const undoes = "2026-10-09T13:00:00.000Z";
    const { run } = await deployed("azure", {
      cloud: {
        putFilesBack: async (input) => {
          asks.push(input);
          return { ...RESULT, undoes };
        },
      },
    });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    const lines = plan.lines.join("\n");
    expect(lines).toContain("This undoes OpsCrew's run that ended on");
    expect(lines).not.toContain("no record of a run");
    expect(lines).toContain("the app itself deleted while that run went on");
    await approveCloudFiles(run, plan, "opscrew restore --files");
    await runCloudFiles(run, plan);
    expect(asks.map(({ write, undoes: its }) => [write, its])).toEqual([
      [false, undefined],
      [true, undoes],
    ]);
    const plain = await deployed("azure");
    expect((await planCloudFiles(plain.run, { moment: MOMENT })).hash).not.toBe(plan.hash);
  });

  it("says that files stay when it was too long ago", async () => {
    const { run } = await deployed("azure", {
      cloud: { putFilesBack: async () => ({ ...RESULT, undoes: "2026-10-02T13:00:00.000Z" }) },
    });
    const plan = await planCloudFiles(run, { moment: "2026-10-02T08:00:00Z" });
    expect(plan.lines.join("\n")).toContain("longer ago than 7 days");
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

  it("says when it did more than was approved, and when it took too long to be sure", async () => {
    const { run, deps } = await deployed("azure", {
      cloud: {
        putFilesBack: async ({ write }) =>
          write
            ? {
                ...RESULT,
                found: { change: 1, back: 4, remove: 0 },
                done: { change: 1, back: 4, remove: 0 },
                unknown: 1,
              }
            : RESULT,
      },
    });
    const plan = await planCloudFiles(run, { moment: MOMENT });
    await approveCloudFiles(run, plan, "opscrew restore --files");
    await runCloudFiles(run, plan);
    const { lines } = deps.reporter as unknown as { lines: { message: string }[] };
    const said = lines.map(({ message }) => message).join("\n");
    expect(said).toContain("4 files were brought back where the plan counted 1");
    expect(said).toContain("1 file without a version from then stayed");
    expect(JSON.stringify(deps.audit)).toContain("more than the plan counted");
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
    expect(text(azure, null, 7)).toContain("Data Lake");
    const fresh = [{ type: "azurerm_storage_account", name: "app", action: "create" }];
    expect(text(fresh, null, 7)).not.toContain("neither is replaced");
  });

  it("needs the app's name typed when old versions that are kept today may go", () => {
    const deletes = (changes: object[], before: number | null, after: number | null) =>
      deletesOldVersions({
        changes: changes as never,
        planJson: { output_changes: { files_kept_days: { before, after } } },
      });
    for (const type of ["aws_s3_bucket", "azurerm_storage_account", "google_storage_bucket"]) {
      expect(deletes([], null, 7)).toBe(true);
      expect(deletes([{ type, name: "app", action: "create" }], null, 7)).toBe(false);
      expect(deletes([{ type, name: "app", action: "update" }], null, 7)).toBe(true);
    }
    expect(deletes([], 30, 7)).toBe(true);
    expect(deletes([], 7, 30)).toBe(false);
    expect(deletes([], 7, 7)).toBe(false);
    // The rule was removed or changed by hand, and the plan sets it again.
    for (const type of [
      "aws_s3_bucket_lifecycle_configuration",
      "azurerm_storage_management_policy",
    ]) {
      expect(deletes([{ type, name: "app", action: "create" }], 7, 7)).toBe(true);
      expect(deletes([{ type, name: "app", action: "update" }], 7, 7)).toBe(true);
      expect(deletes([{ type, name: "app", action: "update" }], 7, 30)).toBe(false);
      // Made anew for longer: until now nothing deleted them.
      expect(deletes([{ type, name: "app", action: "create" }], 7, 30)).toBe(true);
      const made = text([{ type, name: "app", action: "create" }], 7, 30);
      expect(made).toContain("sets it again");
      expect(made).toContain("more than 30 days ago are deleted for good");
    }
    const google = (before: unknown[], after: unknown[], kept = 7) => ({
      changes: [{ type: "google_storage_bucket", name: "app", action: "update" }] as never,
      planJson: {
        output_changes: { files_kept_days: { before: 7, after: kept } },
        resource_changes: [
          {
            type: "google_storage_bucket",
            change: { before: { lifecycle_rule: before }, after: { lifecycle_rule: after } },
          },
        ],
      },
    });
    const rule = { action: [{ type: "Delete" }], condition: [{ days_since_noncurrent_time: 7 }] };
    expect(deletesOldVersions(google([], [rule]))).toBe(true);
    expect(deletesOldVersions(google([rule], [rule]))).toBe(false);
    const longer = {
      ...rule,
      condition: [{ days_since_noncurrent_time: 30, with_state: "ARCHIVED" }],
    };
    const archive = { action: [{ type: "SetStorageClass" }], condition: [{ age: 9 }] };
    expect(deletesOldVersions(google([rule], [longer], 30))).toBe(false);
    expect(deletesOldVersions(google([], [longer], 30))).toBe(true);
    expect(deletesOldVersions(google([archive], [longer], 30))).toBe(true);
    expect(fileVersionsText(google([], [rule]))).toContain("sets it again");
    expect(deletesOldVersions({ changes: [], planJson: {} })).toBe(false);
  });

  it("says that a rule of the user's stays, once", () => {
    const rules = (before: string | null, after: string | null) =>
      fileVersionsText({
        changes: [],
        planJson: { output_changes: { files_rules: { before, after } } },
      });
    expect(rules(null, "yours")).toContain("a lifecycle rule of yours");
    expect(rules("yours", "yours")).toBe("");
    // OpsCrew's own, which it leaves beside it, goes on.
    const beside = fileVersionsText({
      changes: [],
      planJson: {
        output_changes: {
          files_rules: { before: null, after: "yours" },
          files_kept_days: { before: 30, after: null },
        },
      },
    });
    expect(beside).toContain("OpsCrew's own rule stays beside it and still deletes old versions");
    expect(beside).toContain("30 days");
  });

  it("is the new time when only that changes, and nothing otherwise", () => {
    expect(text([], 30, 7)).toContain("for 7 days instead of 30: older ones are deleted for good");
    expect(text([], 7, 30)).toContain("for 30 days instead of 7");
    expect(text([], 7, 7)).toBe("");
    expect(text([], null, null)).toBe("");
    expect(fileVersionsText({ changes: [], planJson: {} })).toBe("");
  });
});

describe.each(MANAGED_CLOUDS)("a provision on %s that ends old versions (feature 104)", (id) => {
  const RULE = {
    aws: "aws_s3_bucket_lifecycle_configuration.uploads",
    azure: "azurerm_storage_management_policy.app",
    gcp: "terraform_data.files_since",
  }[id];
  const BUCKET = {
    aws: "aws_s3_bucket.uploads",
    azure: "azurerm_storage_account.app",
    gcp: "google_storage_bucket.app",
  }[id];

  /** `opscrew provision` again, whose plan is the first that keeps old versions. */
  async function again(
    yours: boolean,
    held: string[],
    more: Omit<ManagedCloudFileRules, "yours"> = {},
  ) {
    const looked: unknown[] = [];
    const its = await deployed(id, {
      cloud: {
        fileRules: async (input) => {
          looked.push(input);
          return { yours, ...more };
        },
      },
    });
    const { engine, deps } = its;
    // Without a database, whose address this computer would have to know.
    const { target } = its.plan;
    if (!("components" in target)) throw new Error("no cloud");
    const { database: _, ...components } = target.components;
    const plan = { ...its.plan, target: { ...target, components } } as typeof its.plan;
    engine.resources = [...engine.resources, ...held];
    // What an apply writes to the store when it isn't there yet.
    Object.assign(deps.env, {
      APP_SECRET: "synthetic",
      DATABASE_URL: "postgres://app@db.example.net/app",
    });
    const { plan: planned } = engine;
    engine.plan = async (...input) => ({
      ...(await planned(...input)),
      changes: [{ address: RULE, type: "x", name: "y", action: "create" }] as never,
      planJson: { output_changes: { files_kept_days: { before: null, after: 7 } } },
    });
    looked.length = 0;
    const provision = async (planOnly: boolean) =>
      provisionWithValues(id, deps, { plan, engine, planOnly });
    const storage = async () =>
      readFile(join(deps.paths.root, plan.infra.dir, "storage.tf"), "utf8");
    return { ...its, plan, looked, provision, storage };
  }

  it("asks for the app's name typed", async () => {
    const { provision, requests, engine } = await again(false, [BUCKET]);
    await provision(false);
    expect(requests().find(({ kind }) => kind === "iac-apply")).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop-api",
    });
    expect(engine.applied).toBe(1);
  });

  it("leaves a rule of the user's alone, and looks before it plans", async () => {
    const { provision, storage, looked } = await again(true, [BUCKET, RULE]);
    await provision(true);
    expect(looked).toEqual([expect.objectContaining({ appName: "shop-api", environment: "prod" })]);
    expect(await storage()).toContain(`from = ${RULE}`);
    expect(await storage()).not.toContain('"old-versions"');
  });

  it("is no drift of the files when a rule of the user's stays", async () => {
    const held = [...new Set([BUCKET, RULE, "terraform_data.files_since"])];
    const more = id === "gcp" ? { days: 30 } : {};
    const { provision, plan, deps, engine } = await again(true, held, more);
    await provision(true);
    engine.outputs = { ...engine.outputs, files_rule_days: 30 };
    const drift = { aws: runAwsDrift, azure: runAzureDrift, gcp: runGcpDrift }[id];
    const { files } = await drift(deps, { plan, engine, githubRepo: "acme/shop" });
    expect(files.changed.filter((file) => /(?:storage|outputs)\.tf$/.test(file))).toEqual([]);
  });

  it.skipIf(id !== "azure")("takes OpsCrew's rule back that the state doesn't hold", async () => {
    const left = "stshop1a2b";
    const { provision, storage, deps, plan, engine } = await again(false, [BUCKET], { left });
    await provision(true);
    expect(await storage()).toContain(`to = ${RULE}`);
    engine.outputs = { ...engine.outputs, storage_url: `https://${left}.blob.core.windows.net/` };
    const drift = await runAzureDrift(deps, { plan, engine, githubRepo: "acme/shop" });
    expect(drift.files.changed.filter((file) => file.endsWith("storage.tf"))).toEqual([]);
    const known = await again(false, [BUCKET, RULE], { left });
    await known.provision(true);
    expect(await known.storage()).not.toContain("import {");
  });

  it.skipIf(id !== "azure")("says when it can't know the user's rules yet", async () => {
    const { provision, deps, engine } = await again(false, [BUCKET]);
    const { storage_url: _, ...without } = engine.outputs;
    engine.outputs = without;
    await provision(true);
    const { lines } = deps.reporter as unknown as { lines: { message: string }[] };
    expect(lines.map(({ message }) => message).join("\n")).toContain("provision again");
  });

  it.skipIf(id !== "aws")("names what to type when only the plan is made", async () => {
    const { provision, plan } = await again(false, [BUCKET]);
    expect(await provision(true)).toMatchObject({ typedName: "shop-api" });
    const { target } = plan;
    if (!("components" in target) || target.components.compute === undefined) {
      throw new Error("no compute");
    }
    Object.assign(target.components.compute.config, {
      minCopies: 1,
      maxCopies: 2,
      cpuTargetPercent: 75,
      allowScaleInRemoval: true,
    });
    Object.assign(target.pins, { budgetCapUsd: 1000 });
    expect(await provision(true)).toMatchObject({ typedName: "shop-api-prod" });
  });

  it("looks at nothing before the app has a bucket", async () => {
    const { provision, looked } = await again(true, []);
    await provision(true);
    expect(looked).toEqual([]);
  });
});
