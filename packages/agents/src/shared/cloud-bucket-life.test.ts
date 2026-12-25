/**
 * What becomes of an app's file bucket at a destroy, in a design without it, at a new provision and
 * in a status, on every managed cloud (feature 109, plan.md decisions 10 and 11).
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ManagedCloudBucket,
  ManagedCloudConnector,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAwsDrift, runAwsStatus } from "../aws";
import { runAzureDrift, runAzureStatus } from "../azure";
import { runDestroy } from "../destroy";
import { runGcpDrift, runGcpStatus } from "../gcp";
import { readRestoreRecord, writeRestoreRecord } from "../snapshot/cloud-restore-record";
import { ScriptedApprovalHandler, type TestPhaseDeps } from "../testing/deps";
import { fakeFileKeys } from "../testing/file-keys";
import {
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "../testing/managed-cloud";

const NAME = "the-apps-files";
type Cloud = (typeof MANAGED_CLOUDS)[number];

const variable = (name: string) => ({
  name,
  files: ["src/files.ts"],
  clientExposed: false,
  secretLikely: false,
});
const S3: Partial<ProjectFacts> = {
  services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
  objectStorage: {
    client: "@aws-sdk/client-s3",
    presignedUploads: false,
    variables: ["S3_BUCKET"],
  },
  envVars: [variable("S3_BUCKET")],
};
const GOOGLE: Partial<ProjectFacts> = {
  services: [],
  googleStorage: {
    client: "@google-cloud/storage",
    presignedUploads: false,
    signsLinks: false,
    variables: ["GCS_BUCKET"],
  },
  envVars: [variable("GCS_BUCKET")],
};
const FACTS = { aws: S3, azure: S3, gcp: GOOGLE } as const;
const BUCKET = {
  aws: { type: "aws_s3_bucket", name: "uploads" },
  azure: { type: "azurerm_storage_account", name: "app" },
  gcp: { type: "google_storage_bucket", name: "app" },
} as const;
const addressOf = (id: Cloud) => `${BUCKET[id].type}.${BUCKET[id].name}`;
const RIGHTS = {
  aws: { type: "aws_iam_role_policy", name: "app_files", role: "app-role" },
  azure: {
    type: "azurerm_role_assignment",
    name: "runtime_storage_blob",
    principal_id: "principal-1",
  },
  gcp: {
    type: "google_storage_bucket_iam_member",
    name: "files_object_user",
    role: "roles/storage.objectUser",
    member: "serviceAccount:app@shop",
  },
} as const;

const held = (type: string, name: string, attributes: Record<string, unknown> = {}) => ({
  mode: "managed",
  type,
  name,
  provider: "",
  instances: [{ schema_version: 0, attributes }],
});

const version = (name: string, more: Partial<ManagedCloudFileVersion> = {}) => ({
  name,
  id: `${name}-1`,
  at: "2026-12-01T00:00:00.000Z",
  current: true,
  bytes: 1024 ** 2,
  ...more,
});

/** What the app's cloud has of its bucket, and what was done with it. */
function bucketAt(start: Partial<ManagedCloudBucket> | "none" = {}) {
  const fake = {
    is:
      start === "none"
        ? undefined
        : ({ name: NAME, whose: "app", ...start } as ManagedCloudBucket | undefined),
    versions: [
      version("a.png"),
      version("b.png"),
      version("b.png", { id: "b-0", current: false }),
    ] as ManagedCloudFileVersion[],
    unfinished: 0,
    /** The deletion fails after some files. */
    fails: false,
    done: [] as string[],
    cloud: {} as Partial<ManagedCloudConnector>,
  };
  fake.cloud = {
    bucket: async () => fake.is,
    emptyBucket: async ({ name, remove }) => {
      fake.done.push(`${remove ? "deletes" : "empties"} ${name}`);
      if (fake.fails) throw new Error("the cloud was too busy");
      if (remove) fake.is = undefined;
    },
    fileStore: () => ({
      time: async () => "2026-12-25T00:00:00.000Z",
      versions: async function* () {
        yield* fake.versions;
      },
      putBack: async () => "done",
      remove: async () => "done",
      unfinished: async () => fake.unfinished,
    }),
  };
  return fake;
}

/** The app on `id` whose state has its bucket, and an engine whose steps are kept in `done`. */
async function app(
  id: Cloud,
  options: ManagedCloudProjectOptions & {
    bucket?: ReturnType<typeof bucketAt>;
    /** Where the state holds the bucket. */
    inState?: boolean;
    approve?: ScriptedApprovalHandler;
  } = {},
) {
  const { bucket = bucketAt(), inState = true, approve, cloud, ...rest } = options;
  const asked = approve ?? new ScriptedApprovalHandler();
  const made = await managedCloudProject(id, {
    deployed: false,
    facts: FACTS[id],
    approvalHandler: asked,
    cloud: { ...bucket.cloud, ...cloud },
    ...rest,
  });
  const { deps, plan, engine } = made;
  const infra = join(deps.paths.root, plan.infra.dir);
  const { type, name: called } = BUCKET[id];
  const { type: rightType, name: rightName, ...right } = RIGHTS[id];
  const service = { aws: "aws_ecs_service", azure: "azurerm_container_app", gcp: "example" }[id];
  await writeManagedState(deps, plan, {
    resources: inState
      ? [
          held(service, "app"),
          held(type, called, { bucket: NAME, name: NAME }),
          held(rightType, rightName, { ...right, name: "files" }),
        ]
      : [],
  });
  const group = id === "azure" ? ["azurerm_resource_group.app"] : [];
  engine.resources = inState ? [`${service}.app`, addressOf(id), ...group] : [];
  const { done } = bucket;
  const { plan: planned, apply } = engine;
  engine.plan = async (dir, file, how) => {
    if (how?.destroy === true) {
      done.push(`plans ${dir === infra ? "in place" : "on a copy"}`);
      expect(await readdir(dir)).toContain("terraform.tfstate");
    }
    return planned(dir, file, how);
  };
  engine.apply = async (...args) => {
    done.push("applies");
    return apply(...args);
  };
  engine.stateRemove = async (dir, addresses) => {
    done.push(`lets go ${dir === infra ? "in place" : "on a copy"}`);
    expect(addresses).toEqual(expect.arrayContaining([addressOf(id), ...group]));
    if (dir !== infra) return;
    engine.resources = engine.resources.filter((one) => !addresses.includes(one));
    await writeManagedState(deps, plan, { resources: [held(service, "app")] });
  };
  const destroy = (deleteData = false) =>
    runDestroy(deps, {
      services: { engine: async () => engine },
      ...(deleteData ? { deleteData } : {}),
    });
  const gone = { address: "example.app", type: "example", name: "app", provider: "example" };
  engine.pending = [{ ...gone, action: "delete" }];
  /** As after a destroy's apply. */
  const empty = async () => {
    engine.pending = [];
    engine.resources = [];
    await writeManagedState(deps, plan, { resources: [] });
  };
  const files = async () => {
    const names = (await readdir(infra)).filter((one) => one.endsWith(".tf"));
    return (await Promise.all(names.map((one) => readFile(join(infra, one), "utf8")))).join("\n");
  };
  return { ...made, bucket, infra, asked, destroy, empty, files };
}

/** A restore of the app's files that began on this computer and hasn't ended. */
const restoring = async (deps: TestPhaseDeps) =>
  writeRestoreRecord(deps, {
    ...(await readRestoreRecord(deps)),
    files: { of: "backup-1", withDatabase: false, began: "2026-12-24T10:00:00.000Z" },
  });

const lastDetails = (asked: ScriptedApprovalHandler) =>
  asked.requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "";

describe.each(MANAGED_CLOUDS)("109 opscrew destroy of an app with files on %s", (id) => {
  it("keeps the bucket, and says where it is, what it costs and how to delete it", async () => {
    const bucket = bucketAt({ bytes: 3 * 1024 ** 3, files: 12, monthlyUsd: 0.07 });
    const { destroy, asked, deps } = await app(id, { bucket });
    const { remaining } = await destroy();
    expect(bucket.done).toEqual([
      "lets go on a copy",
      "plans on a copy",
      "lets go in place",
      "applies",
    ]);
    for (const text of [asked.requests[0]?.details ?? "", remaining.join("\n")]) {
      expect(text).toContain(NAME);
      expect(text).toMatch(/stays with its files \(12 files and 3\.0 GB/);
      expect(text).toContain("about $0.07 a month");
      expect(text).toContain("opscrew destroy --delete-data");
    }
    expect(asked.requests).toHaveLength(1);
    // The copy of the state is gone too.
    expect((await readdir(deps.paths.stateDir)).filter((one) => /^destroy-/.test(one))).toEqual([]);
  });

  it("changes neither the state nor the bucket when it isn't approved", async () => {
    for (const answers of [[false], [true, false]]) {
      const { destroy, bucket } = await app(id, { approve: new ScriptedApprovalHandler(answers) });
      await expect(destroy(true)).rejects.toThrow(/not approved/);
      expect(bucket.done).toEqual(["lets go on a copy", "plans on a copy"]);
    }
  });

  it("deletes it last when the user asks, by an approval of its own with the name typed", async () => {
    const bucket = bucketAt();
    bucket.unfinished = 1;
    const { destroy, asked, deps } = await app(id, { bucket });
    const { remaining } = await destroy(true);
    expect(bucket.done.slice(2)).toEqual(["lets go in place", "applies", `deletes ${NAME}`]);
    const [app_, files] = asked.requests;
    expect(asked.requests).toHaveLength(2);
    for (const one of [app_, files]) {
      expect(one).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-api" });
    }
    expect(files?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(files?.planHash).not.toBe(app_?.planHash);
    expect(files?.details).toContain(NAME);
    expect(files?.details).toMatch(/gone.*afterwards/);
    if (id !== "azure") {
      expect(files?.details).toContain(
        "2 files and 1 old version of files (3.0 MB), and 1 upload that never finished",
      );
    }
    expect(remaining.join("\n")).not.toContain(NAME);
    expect(JSON.stringify(deps.audit.entries)).toContain(`${id}-bucket-delete`);
  });

  it("deletes the one that an earlier destroy kept", async () => {
    const { destroy, empty, asked, bucket, deps } = await app(id);
    await destroy();
    await empty();
    // Again without the flag, it says that it is still there.
    expect((await destroy()).remaining.join("\n")).toContain(NAME);
    expect(asked.requests).toHaveLength(1);
    await destroy(true);
    expect(bucket.done.at(-1)).toBe(`deletes ${NAME}`);
    expect(asked.requests).toHaveLength(2);
    const said = deps.reporter.text().length;
    await destroy(true);
    expect(deps.reporter.text().slice(said)).toMatch(/No .* resources to destroy/);
  });

  it("never deletes one that it can't tell is the app's", async () => {
    for (const whose of ["unmarked", "closed"] as const) {
      const { destroy, empty, asked, bucket } = await app(id, { bucket: bucketAt({ whose }) });
      await empty();
      await expect(destroy(true)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/can't tell.*Nothing was changed/),
      });
      expect([asked.requests, bucket.done]).toEqual([[], []]);
    }
  });

  it("stops while a restore of the app's files hasn't ended", async () => {
    for (const deleteData of [false, true]) {
      const { destroy, asked, bucket, deps } = await app(id);
      await restoring(deps);
      await expect(destroy(deleteData)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /restore of the app's files .* to backup-1 .*hasn't ended, so OpsCrew doesn't destroy the app now\. Nothing was changed\./,
        ),
        hint: expect.stringContaining("`opscrew restore backup-1 --only files`"),
      });
      expect([asked.requests, bucket.done]).toEqual([[], []]);
    }
  });

  it("says how to go on when the cloud stops halfway through the files", async () => {
    const bucket = bucketAt();
    bucket.fails = true;
    const { destroy, empty } = await app(id, { bucket });
    const error = await destroy(true).catch((it: unknown) => it);
    expect(error).toMatchObject({
      message: expect.stringMatching(/too busy\. Everything else.*is gone\..*still there/),
      hint: expect.stringMatching(/^`opscrew destroy --delete-data` goes on/),
    });
    bucket.fails = false;
    await empty();
    await destroy(true);
    expect(bucket.is).toBeUndefined();
  });

  it("is as before for an app without a bucket", async () => {
    const { destroy, deps, plan, cloud, bucket } = await app(id, { inState: false });
    await writeManagedState(deps, plan, { resources: [held("example", "app")] });
    cloud.calls.length = 0;
    expect((await destroy()).remaining).toEqual([]);
    expect(bucket.done).toEqual(["plans in place", "applies"]);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("bucket");
  });
});

describe("109 what is gone for good", () => {
  it("is said as each cloud does it", async () => {
    const said = async (id: Cloud) => {
      const { destroy, asked } = await app(id);
      await destroy(true);
      return asked.requests.at(-1)?.details ?? "";
    };
    expect(await said("aws")).toContain("neither OpsCrew nor AWS can bring them back");
    // Google keeps what is deleted for a week, unless the user turned that off.
    expect(await said("gcp")).toMatch(/OpsCrew can't bring them back.*soft delete/);
    expect(await said("gcp")).not.toContain("neither");
    expect(await said("azure")).toContain("OpsCrew can't bring them back");
  });
});

const withoutBucket = (plan: DeployPlan): DeployPlan => {
  const { target } = plan;
  if (!("components" in target)) throw new Error("a cloud's plan");
  const { storage: _, ...components } = target.components;
  return { ...plan, target: { ...target, components } } as DeployPlan;
};

describe.each(["aws", "gcp"] as const)("109 a design without the bucket on %s", (id) => {
  const dropping = async (options: Parameters<typeof app>[1] = {}, action = "delete") => {
    const made = await app(id, { edit: withoutBucket, ...options });
    const { deps, plan, engine } = made;
    const { type, name } = BUCKET[id];
    engine.pending = [
      { address: addressOf(id), type, name, provider: "x", action: action as "delete" },
    ];
    const { plan: planned } = engine;
    engine.plan = async (...args) => ({ ...(await planned(...args)), hasDestroy: true });
    const provision = (planOnly = false) =>
      provisionWithValues(id, deps, { plan, engine, ...(planOnly ? { planOnly } : {}) });
    return { ...made, provision };
  };

  it("deletes it with its files once the bucket's own name is typed", async () => {
    const { provision, asked, bucket } = await dropping();
    await provision();
    const request = asked.requests.find(({ kind }) => kind === "iac-apply");
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: NAME });
    expect(request?.details).toContain("2 files and 1 old version of files (3.0 MB)");
    expect(request?.details).toMatch(/They are gone/);
    expect(bucket.done).toEqual([`empties ${NAME}`, "applies"]);
  });

  it("deletes no file without that approval", async () => {
    const approve = new ScriptedApprovalHandler(({ kind }) => kind !== "iac-apply");
    const { provision, bucket } = await dropping({ approve });
    await expect(provision()).rejects.toThrow(/not approved/);
    expect(bucket.done).toEqual([]);
  });

  it("deletes nothing while a restore of the app's files hasn't ended", async () => {
    const { provision, asked, bucket, deps } = await dropping();
    await restoring(deps);
    await expect(provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /hasn't ended, so OpsCrew doesn't delete the app's bucket now/,
      ),
    });
    expect(asked.requests.filter(({ kind }) => kind === "iac-apply")).toEqual([]);
    expect(bucket.done).toEqual([]);
  });

  it("names it in a plan alone, for the script that approves it later", async () => {
    const { provision, bucket, deps } = await dropping();
    expect(await provision(true)).toMatchObject({ typedName: NAME });
    expect(deps.reporter.text()).toMatch(/2 files.*opscrew design/s);
    expect(bucket.done).toEqual([]);
  });

  it("counts an old version and an upload that never finished as content", async () => {
    const bucket = bucketAt();
    bucket.versions = [];
    bucket.unfinished = 2;
    const { provision, asked } = await dropping({ bucket });
    await provision();
    expect(lastDetails(asked)).toContain("no file, but 2 uploads that never finished");
    expect(lastDetails(asked)).not.toContain("empty");
    const none = await dropping({ bucket: Object.assign(bucketAt(), { versions: [] }) });
    await none.provision();
    expect(lastDetails(none.asked)).toContain("no file, as it is empty");
  });

  it("never for a design that has the bucket, or to make it anew", async () => {
    for (const [edit, action] of [
      [(plan: DeployPlan) => plan, "delete"],
      [withoutBucket, "replace"],
    ] as const) {
      const { provision, asked, bucket } = await dropping({ edit }, action);
      await expect(provision()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(NAME),
      });
      expect(asked.requests.filter(({ kind }) => kind === "iac-apply")).toEqual([]);
      expect(bucket.done).toEqual([]);
    }
  });
});

const drift = (id: Cloud, made: Awaited<ReturnType<typeof app>>) => {
  const input = { plan: made.plan, engine: made.engine, githubRepo: "acme/shop" };
  return id === "aws"
    ? runAwsDrift(made.deps, input)
    : id === "azure"
      ? runAzureDrift(made.deps, input)
      : runGcpDrift(made.deps, input);
};

describe.each(MANAGED_CLOUDS)("109 a new provision on %s beside a kept bucket", (id) => {
  const again = async (bucket: ReturnType<typeof bucketAt>) => {
    const stored = new Set<string>();
    const cloud: Partial<ManagedCloudConnector> = {
      writeSecrets: async ({ secrets }) => {
        for (const { name } of secrets) stored.add(name.replace(/^.*\//, ""));
        return { written: secrets.map(({ name }) => name) };
      },
      storedSecrets: async ({ names }) => names.filter((name) => stored.has(name)),
    };
    const made = await app(id, { bucket, inState: false, ...(id === "aws" ? { cloud } : {}) });
    const { deps, plan, engine } = made;
    const { type, name } = BUCKET[id];
    engine.pending = [{ address: addressOf(id), type, name, provider: "x", action: "update" }];
    const { apply } = engine;
    engine.apply = async (...args) => {
      const result = await apply(...args);
      if (id === "aws") engine.outputs.files = { bucket: NAME, since: "2026-12-25T00:00:00Z" };
      return result;
    };
    return { ...made, provision: () => provisionWithValues(id, deps, { plan, engine }) };
  };

  it("connects the app to it, says what is in it and empties nothing", async () => {
    const bucket = bucketAt({ files: 3, bytes: 3 * 1024 ** 2 });
    bucket.unfinished = 1;
    const made = await again(bucket);
    await made.provision();
    const files = await made.files();
    expect(files).toMatch(new RegExp(`import \\{\\s+to = ${addressOf(id)}\\s+id = .*${NAME}"`));
    const text = lastDetails(made.asked);
    expect(text).toContain(NAME);
    expect(text).toMatch(/connects the app to it again/);
    expect(text).toContain(
      id === "azure"
        ? "3 files and 3.0 MB"
        : "2 files and 1 old version of files (3.0 MB), and 1 upload that never finished",
    );
    expect(bucket.done).toEqual(["applies"]);

    // What it rendered is no drift afterwards, nor after a provision that no longer needs it.
    const { type, name } = BUCKET[id];
    await writeManagedState(made.deps, made.plan, {
      resources: [held(type, name, { bucket: NAME, name: NAME })],
    });
    made.engine.resources = [addressOf(id)];
    expect((await drift(id, made)).files.changed).toEqual([]);
    await made.provision();
    expect(await made.files()).not.toContain("import {");
    expect((await drift(id, made)).files.changed).toEqual([]);
  });

  it("goes by the cloud's own count where it can't look into it", async () => {
    const bucket = bucketAt({ files: 3, bytes: 3 * 1024 ** 2 });
    bucket.cloud.fileStore = () => {
      throw new Error("no right to list");
    };
    const made = await again(bucket);
    await made.provision();
    expect(lastDetails(made.asked)).toContain("3 files and 3.0 MB");
  });

  it("stops at one that isn't surely the app's, and says what it found", async () => {
    for (const [whose, says] of [
      ["unmarked", /without the marks/],
      ["closed", /another account/],
    ] as const) {
      const made = await again(bucketAt({ whose }));
      await expect(made.provision()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(says),
      });
      expect(made.asked.requests.filter(({ kind }) => kind === "iac-apply")).toEqual([]);
      expect(made.bucket.done).toEqual([]);
    }
  });

  it("makes a new one where there is none", async () => {
    const made = await again(bucketAt("none"));
    await made.provision();
    expect(await made.files()).not.toContain("import {");
    expect(lastDetails(made.asked)).not.toMatch(/connects the app to it again/);
  });
});

describe.each(MANAGED_CLOUDS)("109 opscrew status on %s", (id) => {
  const lines = async (made: Awaited<ReturnType<typeof app>>) => {
    const input = { plan: made.plan, engine: made.engine };
    const { lines } = await (id === "aws"
      ? runAwsStatus(made.deps, input)
      : id === "azure"
        ? runAzureStatus(made.deps, input)
        : runGcpStatus(made.deps, input));
    return lines.join("\n");
  };

  it("shows whether the app reaches its bucket, that it is private and its size", async () => {
    const made = await app(id, {
      bucket: bucketAt({ private: true, reachable: true, files: 12, bytes: 3 * 1024 ** 3 }),
    });
    const said = await lines(made);
    expect(said).toMatch(new RegExp(`${NAME}: private; the app can reach it; 12 files and 3.0 GB`));
    const look = made.cloud.calls.find(({ method }) => method === "bucket")?.input;
    expect(look).toMatchObject({ name: NAME, access: { identity: expect.any(String) } });
    expect(made.bucket.done).toEqual([]);
  });

  it("says what is wrong with it, and goes on when it can't tell", async () => {
    const open = bucketAt({ private: false, reachable: false });
    expect(await lines(await app(id, { bucket: open }))).toMatch(
      /NOT protected.*the app can't reach it.*opscrew provision/,
    );
    expect(await lines(await app(id, { bucket: bucketAt("none") }))).toMatch(/missing at/);
    const broken = bucketAt();
    broken.cloud.bucket = async () => {
      throw new Error("no answer");
    };
    expect(await lines(await app(id, { bucket: broken }))).toMatch(/couldn't read it\. no answer/);
  });

  it("says nothing for an app without one", async () => {
    const made = await app(id, { inState: false });
    expect(await lines(made)).not.toMatch(/bucket|storage account/i);
    expect(made.cloud.calls.map(({ method }) => method)).not.toContain("bucket");
  });
});

describe("109 the keys of the bucket in a status on Google Cloud", () => {
  const status = async (keys: ReturnType<typeof fakeFileKeys>) => {
    const made = await app("gcp", {
      facts: S3,
      cloud: keys.cloud,
      outputs: { files_key_account: "files@shop.iam.gserviceaccount.com" },
    });
    return (await runGcpStatus(made.deps, { plan: made.plan, engine: made.engine })).lines.join(
      "\n",
    );
  };

  it("names those that a stopped run left, and no other", async () => {
    const stored = { AWS_ACCESS_KEY_ID: "GOOG1B", AWS_SECRET_ACCESS_KEY: "x" };
    expect(await status(fakeFileKeys({ keys: ["GOOG1A", "GOOG1B", "GOOG1C"], stored }))).toMatch(
      /doesn't use: GOOG1A and GOOG1C.*opscrew rotate storage/,
    );
    expect(await status(fakeFileKeys({ keys: ["GOOG1B"], stored }))).not.toMatch(/doesn't use/);
  });
});

describe("109 a destroy on Google Cloud beside a run that changes the bucket's key", () => {
  const start = async (keys: ReturnType<typeof fakeFileKeys>, approve?: ScriptedApprovalHandler) =>
    app("gcp", {
      facts: S3,
      cloud: keys.cloud,
      outputs: { files_key_account: "files@shop.iam.gserviceaccount.com" },
      ...(approve === undefined ? {} : { approve }),
    });
  const stored = { AWS_ACCESS_KEY_ID: "GOOG1A", AWS_SECRET_ACCESS_KEY: "x" };
  const stops = {
    message: expect.stringMatching(/another run.*key of the app's bucket.*01:10/i),
    hint: expect.stringMatching(/opscrew destroy/),
  };

  it("stops before anything is asked", async () => {
    const keys = fakeFileKeys({ keys: ["GOOG1A"], stored });
    keys.locked = true;
    const { destroy, asked, bucket } = await start(keys);
    await expect(destroy()).rejects.toMatchObject(stops);
    expect(asked.requests).toEqual([]);
    expect(bucket.done).not.toContain("applies");
    expect(keys.locked).toBe(true);
  });

  it("stops before anything goes when the run began while the approval waited", async () => {
    const keys = fakeFileKeys({ keys: ["GOOG1A"], stored });
    const { destroy, bucket } = await start(
      keys,
      new ScriptedApprovalHandler(() => {
        keys.locked = true;
        return true;
      }),
    );
    await expect(destroy()).rejects.toMatchObject(stops);
    expect(bucket.done).not.toContain("applies");
    expect(bucket.done).not.toContain("lets go in place");
  });

  it.each(["works", "stops halfway"])("lets no other run change them while it %s", async (how) => {
    const keys = fakeFileKeys({ keys: ["GOOG1A"], stored });
    const { destroy, engine } = await start(keys);
    const { apply } = engine;
    const held: boolean[] = [];
    engine.apply = async (...args) => {
      held.push(keys.locked);
      if (how !== "works") throw new Error("the connection broke");
      return apply(...args);
    };
    await destroy().catch(() => undefined);
    expect(held).toEqual([true]);
    expect(keys.locked).toBe(false);
  });

  it("goes on for an app whose store is gone already", async () => {
    const keys = fakeFileKeys();
    keys.destroyed = true;
    const { destroy, bucket } = await start(keys);
    await destroy();
    expect(bucket.done).toContain("applies");
  });
});

describe("109 on a computer with other files beside the infrastructure's", () => {
  it("copies only what the plan needs", async () => {
    const made = await app("aws");
    await writeFile(join(made.infra, "notes.txt"), "mine");
    await mkdir(join(made.infra, "folder"));
    const { plan } = made.engine;
    let copied: string[] = [];
    made.engine.plan = async (dir, ...rest) => {
      copied = await readdir(dir);
      return plan(dir, ...rest);
    };
    await made.destroy();
    expect(copied).toContain("terraform.tfstate");
    expect(copied).not.toContain("notes.txt");
    expect(copied).not.toContain("folder");
  });
});
