import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudDataTaskRun, ManagedCloudProviderId } from "@opscrew/contracts";
import { DATA_TASK_MARK, dataTask } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { deployedParts, plannedChanges } from "../azure/deployed";
import type { ScriptedApprovalHandler } from "../testing/deps";
import {
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "../testing/managed-cloud";
import { requireBucketKept } from "./cloud-bucket-life";
import { databaseDiskBytes } from "./cloud-data";
import { type DataTaskJob, dataTaskResult, dataTaskText, runDataTask } from "./data-task";

/** A provision's cloud, for a look at its plan. */
const AT = {
  connector: { emptyBucket: async () => undefined },
  region: "eu-central-1",
  state: undefined,
  end: { says: () => undefined },
};

const line = (text: string) => `${DATA_TASK_MARK} ${text}`;
const result = (job: DataTaskJob["job"], ...lines: string[]) =>
  dataTaskResult(job, { lines: ["psql: a notice", ...lines.map(line)] });

/** The clouds with the task: the resource that is it, and the kind of its bucket if it has one. */
const CLOUDS: readonly { id: ManagedCloudProviderId; task: string; files?: string }[] = [
  { id: "aws", task: "aws_ecs_task_definition", files: "aws_s3_bucket" },
  { id: "gcp", task: "google_cloud_run_v2_job", files: "google_storage_bucket" },
  { id: "azure", task: "azurerm_container_app_job" },
];

describe.each(CLOUDS)(
  "the data task of an app on $id (feature 104)",
  ({ id, task, files: type }) => {
    const outputs = {
      database_host: "db.internal",
      database_port: 5432,
      database_name: "app",
      database_user: "opscrew",
      database_instance: "shop-api-prod-db",
    };

    it("comes with the next provision, whose approval names it", async () => {
      const { deps, plan, engine } = await managedCloudProject(id, {
        outputs,
        cloud: { setDatabasePassword: async () => {}, storedSecrets: async ({ names }) => names },
      });
      const change = { address: `${task}.data_task`, type: task, name: "data_task" };
      engine.pending = [{ ...change, provider: "x", action: "create" }];
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const asked = requests.length;
      await provisionWithValues(id, deps, { plan, engine });
      const approval = requests.slice(asked).find(({ kind }) => kind === "iac-apply");
      expect(approval?.details).toContain("It adds OpsCrew's data task: one container");
      const dir = join(deps.paths.root, plan.infra.dir);
      expect(await readFile(join(dir, "data-task.sh"), "utf8")).toBe(dataTask("postgres").script);
      expect(await readFile(join(dir, "data-task.tf"), "utf8")).toContain(
        dataTask("postgres").image,
      );
    });

    it("isn't there for an app without a database of the cloud's", async () => {
      const { deps, plan } = await managedCloudProject(id, { facts: { services: [] } });
      const files = await readdir(join(deps.paths.root, plan.infra.dir));
      expect(files.filter((name) => name.startsWith("data-task"))).toEqual([]);
    });

    it.skipIf(type === undefined)("isn't data that a plan loses", async () => {
      const { deps, plan } = await managedCloudProject(id, { facts: { services: [] } });
      const bucket = (name: string) => ({ type: String(type), name, action: "delete" as const });
      await requireBucketKept(deps, plan, [bucket("data_task")], AT);
      await expect(requireBucketKept(deps, plan, [bucket("uploads")], AT)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("opscrew design"),
      });
    });

    it.skipIf(type === undefined)("names what replaces the app's bucket", async () => {
      const { deps, plan } = await managedCloudProject(id, { facts: { services: [] } });
      const one = { type: String(type), name: "uploads", action: "replace" as const };
      const error = await requireBucketKept(deps, plan, [one], AT).catch((it: unknown) => it);
      expect(error).toMatchObject({ hint: expect.stringMatching(/region.*back/) });
      // It has the bucket already, so neither brings the old one back.
      expect((error as { hint: string }).hint).not.toMatch(/keeps a bucket|components\.storage/);
    });
  },
);

describe("the data task's own parts on Azure", () => {
  const environment = { type: "azurerm_container_app_environment", name: "data_task" };
  const vault = { type: "azurerm_key_vault", name: "data_task" };

  it("aren't the app's compute or its Key Vault", async () => {
    const { deps, plan } = await managedCloudProject("azure");
    const held = ({ type, name }: { type: string; name: string }) => ({
      mode: "managed",
      type,
      name,
      instances: [{ attributes: { name: "x" } }],
    });
    const app = { type: "azurerm_linux_web_app", name: "app" };
    await writeManagedState(deps, plan, { resources: [environment, vault, app].map(held) });
    const is = await deployedParts(deps, plan);
    expect(is?.compute).toBe("app-service");
    expect([...(is?.has ?? [])]).toEqual(["compute"]);

    const { target } = plan;
    if (target.provider !== "azure") throw new Error("not Azure's plan");
    const changes = [environment, vault].map((one) => ({
      ...one,
      address: `${one.type}.${one.name}`,
      provider: "x",
      action: "delete" as const,
    }));
    const { deleted, text } = plannedChanges({ changes, planJson: {} }, target);
    expect([...deleted]).toEqual([]);
    expect(text).toEqual([]);
  });
});

describe("what the approval says of the data task", () => {
  const text = (action: "create" | "update" | "replace" | "delete" | "no-op") =>
    dataTaskText([{ type: "aws_ecs_task_definition", name: "data_task", action }]);
  it("fits what the plan does with it", () => {
    expect(text("replace")).toBe(text("update"));
    expect(text("update")).toContain("The app and its data stay as they are.");
    expect(text("delete")).toContain("It deletes OpsCrew's data task");
    expect(text("create")).toMatch(/It costs only while it runs\.$/);
    const added = (...types: string[]) =>
      dataTaskText(types.map((type) => ({ type, name: "data_task", action: "create" as const })));
    expect(added("google_cloud_run_v2_job", "google_storage_bucket")).toMatch(
      /costs only while it runs\. Its own bucket keeps a dump for a week at most\.$/,
    );
    expect(added("azurerm_container_app_job", "azurerm_container_app_environment")).toMatch(
      /which Azure charges for all month, is in the price above\.$/,
    );
    expect(text("no-op")).toBe("");
    const other = { type: "aws_ecs_task_definition", name: "app", action: "create" as const };
    expect(dataTaskText([other])).toBe("");
  });
});

const outputs = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-prod",
  data_task: { cluster: "c" },
};
const run = async (
  job: DataTaskJob,
  given: Record<string, unknown> = outputs,
  lines = [line(`done job=${job.job}`)],
  ownerPassword?: string,
) => {
  const runs: ManagedCloudDataTaskRun[] = [];
  const password = `made-${Math.random().toString(36).slice(2)}`;
  const answer = await runDataTask({
    connector: {
      runDataTask: async (input) => {
        runs.push(input);
        return { lines };
      },
    },
    appName: "shop",
    environment: "prod",
    region: "eu-central-1",
    outputs: given,
    password,
    ownerPassword,
    run: "snap-1",
    job,
  });
  return { answer, input: runs[0], password };
};

describe("runDataTask", () => {
  it("gives the task the app's database, and the login only as the login", async () => {
    const { input, password, answer } = await run({
      job: "copy",
      source: { host: "copy.internal", port: "5432" },
      diskBytes: 20 * 1024 ** 3,
    });
    expect(answer).toEqual({ ok: true });
    expect(input).toEqual({
      region: "eu-central-1",
      appName: "shop",
      environment: "prod",
      task: { cluster: "c" },
      run: "snap-1",
      password,
      variables: {
        DATA_JOB: "copy",
        DATA_HOST: "db.internal",
        DATA_PORT: "5432",
        DATA_USER: "opscrew",
        DATA_NAME: "app",
        DATA_SOURCE_HOST: "copy.internal",
        DATA_SOURCE_PORT: "5432",
        DATA_DISK_BYTES: "21474836480",
      },
    });
  });

  it("checks a restored copy, and loads a file from another server", async () => {
    const check = await run({ job: "check", at: { host: "copy.internal", port: "5433" } });
    expect(check.input?.variables).toMatchObject({
      DATA_HOST: "copy.internal",
      DATA_PORT: "5433",
    });
    const load = await run({
      job: "load",
      file: "move.dump",
      sha256: "0".repeat(64),
      sourceBytes: 5,
      diskBytes: 6,
      owners: "drop",
      way: "in-place",
    });
    expect(load.input?.variables).toMatchObject({
      DATA_FILE: "move.dump",
      DATA_SHA256: "0".repeat(64),
      DATA_SOURCE_BYTES: "5",
      DATA_DISK_BYTES: "6",
      DATA_OWNERS: "drop",
      DATA_WAY: "in-place",
    });
  });

  it("loads as app_owner where the database has its own administrator", async () => {
    const separate = { ...outputs, database_admin_user: "admin" };
    const owner = `made-${Math.random().toString(36).slice(2)}`;
    const load: DataTaskJob = {
      job: "copy",
      source: { host: "copy.internal", port: "5432" },
      diskBytes: 1,
    };
    const loaded = await run(load, separate, undefined, owner);
    expect(loaded.input?.variables).toMatchObject({
      DATA_USER: "admin",
      DATA_APP_USER: "opscrew",
      DATA_OWNER_USER: "app_owner",
    });
    expect(loaded.input?.password).toBe(`${loaded.password}\n${owner}`);
    expect(JSON.stringify(loaded.input?.variables)).not.toContain(owner);

    const check = await run({ job: "check" }, separate, undefined, owner);
    expect(check.input?.password).toBe(check.password);

    await expect(run(load, separate)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("asks for a provision when the infrastructure has none yet", async () => {
    const { data_task: _, ...before } = outputs;
    await expect(run({ job: "check" }, before)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("Run `opscrew provision`"),
    });
  });
});

describe("what a run says", () => {
  it("is its counts", () => {
    expect(
      result(
        "check",
        "start job=check",
        "count of=live database=app tables=3 rows=80",
        "count of=live database=other tables=1 rows=2",
        "done job=check databases=2 tables=4 rows=82",
      ),
    ).toEqual({
      ok: true,
      tables: 4,
      rows: 82,
      databases: [
        { name: "app", tables: 3, rows: 80 },
        { name: "other", tables: 1, rows: 2 },
      ],
    });
    expect(
      result(
        "copy",
        "count of=source tables=3 rows=50 bytes=900",
        "done job=copy tables=3 rows=50",
      ),
    ).toEqual({ ok: true, tables: 3, rows: 50, source: { tables: 3, rows: 50 }, bytes: 900 });
    const sha256 = "ab".repeat(32);
    expect(
      result("dump", `file bytes=70 sha256=${sha256}`, "done job=dump tables=3 rows=80 bytes=900"),
    ).toEqual({ ok: true, tables: 3, rows: 80, bytes: 900, file: { bytes: 70, sha256 } });
  });

  it("is what went wrong, whether the app has its database, and what to do", () => {
    const space = result(
      "copy",
      "failed job=copy step=space reason=no-space app=in needs=3221225472 disk=2147483648",
    );
    expect(space).toMatchObject({ ok: false, reason: "no-space", app: "in", step: "space" });
    expect(space).toMatchObject({
      message: expect.stringContaining("3.0 GB are needed and it has 2.0 GB"),
    });
    expect(
      result("copy", "failed job=copy step=load reason=error app=out text=ERROR 1644 at a=b: x"),
    ).toEqual({
      ok: false,
      reason: "error",
      step: "load",
      app: "out",
      message: "The data task stopped on an error. It said: ERROR 1644 at a=b: x",
      hint: "Run the same command again: it goes on where this one stopped.",
    });
    const registry = (job: string) =>
      result(job as "dump", `failed job=${job} step=store reason=registry app=in answer=401`);
    expect(registry("dump")).toMatchObject({
      message: expect.stringContaining("couldn't put the database's copy into"),
      hint: expect.stringContaining("lasts about an hour"),
    });
    expect(registry("load")).toMatchObject({
      message: expect.stringContaining("couldn't get the database's copy from"),
    });
    // A dump that was made and never reached the bucket is no dump.
    expect(
      result(
        "dump",
        "done job=dump tables=1 rows=1",
        "failed job=dump step=bucket reason=bucket app=in",
      ),
    ).toMatchObject({ ok: false, reason: "bucket" });
  });

  it("is how far a restore came, and what isn't known is left out", () => {
    expect(
      result("look", "done job=look run=r-1 at=ready app=in back=yes free=no bytes=900 others=70"),
    ).toEqual({
      ok: true,
      found: {
        run: "r-1",
        at: "ready",
        app: "in",
        back: true,
        free: false,
        bytes: 900,
        others: 70,
      },
    });
    expect(
      result("look", "done job=look run=- at=- app=out back=no free=yes bytes=- others=-"),
    ).toMatchObject({ ok: true, found: { at: "none", app: "out", back: false, free: true } });
    expect(
      result(
        "look",
        "done job=look run=- at=- app=in back=yes free=yes bytes=9 others=7 replicates=yes extensions=hstore,uuid-ossp",
      ),
    ).toMatchObject({
      ok: true,
      found: { others: 7, replicates: true, extensions: ["hstore", "uuid-ossp"] },
    });
    expect(
      result("look", "done job=look run=- at=- app=in back=yes free=yes extensions=-"),
    ).toMatchObject({ found: { extensions: [] } });
    const older = result("look", "failed job=look step=start reason=bad-job app=unknown");
    expect(older).toMatchObject({ ok: false, hint: expect.stringContaining("opscrew provision") });
  });

  it.each([
    ["connection-lost", "broke off"],
    ["held-up", "FLUSH TABLES"],
  ])("says that a run that ended with %s can be repeated", (reason, what) => {
    const failed = result("copy", `failed job=copy step=load reason=${reason} app=out`);
    expect(failed).toMatchObject({
      ok: false,
      app: "out",
      message: expect.stringContaining(what),
      hint: expect.stringContaining("Run the same command again"),
    });
  });

  it("names no check as what keeps a restore waiting, since a check takes no lock", () => {
    const failed = result("copy", "failed job=copy step=alone reason=other-job app=unknown");
    expect(failed.ok ? "" : failed.message).toMatch(/^Another restore, undo or dump /);
  });

  it("says how the app gets its database back when what was loaded isn't whole", () => {
    const failed = result("copy", "failed job=copy step=compare reason=other-counts app=out");
    expect(failed).toMatchObject({ ok: false, app: "out" });
    expect(failed.ok ? "" : failed.hint).toMatch(
      /^Run this command again\. If it ends the same way, restore another snapshot.* Until then the app can't reach it\.$/,
    );
    const rules = result("copy", "failed job=copy step=password reason=password-rules app=in");
    // No earlier restore has to have stopped for this one.
    expect(JSON.stringify(rules)).not.toContain("earlier restore");
  });

  it("says when it didn't get to see the app, and when an undo had nothing to go back to", () => {
    expect(
      result("copy", "failed job=copy step=look reason=unreachable app=unknown"),
    ).toMatchObject({ ok: false, reason: "unreachable", app: "unknown" });
    expect(result("undo", "done job=undo back=yes")).toEqual({ ok: true, undone: true });
    expect(result("undo", "done job=undo back=no")).toEqual({ ok: true, undone: false });
  });

  it("is no success when a database's line is missing", () => {
    const lines = [
      "count of=live database=app tables=3 rows=80",
      "done job=check databases=2 tables=4 rows=82",
    ];
    expect(result("check", ...lines)).toMatchObject({
      ok: false,
      reason: "short-log",
      app: "in",
      message: expect.stringContaining("read 2 databases, and the cloud's log shows 1"),
    });
  });

  it("is no word about the app when it read a copy", async () => {
    const lines = [line("failed job=check step=look reason=locked app=out text=x")];
    const { answer } = await run(
      { job: "check", at: { host: "copy.internal", port: "3306" } },
      outputs,
      lines,
    );
    expect(answer).toMatchObject({
      ok: false,
      app: "in",
      message: expect.stringContaining("while a restore of the database was running"),
      hint: expect.not.stringContaining("the app can't reach it"),
    });
    const { answer: live } = await run({ job: "check" }, outputs, lines);
    expect(live).toMatchObject({ app: "out", hint: expect.stringContaining("Run that restore") });
  });

  it("is no success without its last word", () => {
    const cut = dataTaskResult("copy", { lines: [line("step load")], stopped: "OutOfMemory" });
    expect(cut).toMatchObject({ ok: false, reason: "stopped", app: "unknown" });
    expect(cut).toMatchObject({ message: expect.stringContaining("OutOfMemory") });
    expect(dataTaskResult("check", { lines: [] })).toMatchObject({ ok: false, app: "in" });
    // The cloud's word that it failed goes before what the task printed.
    const both = { lines: [line("done job=copy tables=1 rows=1")], stopped: "Exit 1" };
    expect(dataTaskResult("copy", both)).toMatchObject({ ok: false });
  });

  it("has a text of its own for every word the scripts use", () => {
    const words = new Set<string>();
    for (const engine of ["postgres", "mysql", "mongodb"] as const) {
      const { script, transferScript } = dataTask(engine);
      const all = `${script}\n${transferScript}`;
      for (const [, word = ""] of all.matchAll(
        /\b(?:fail|reason=) ?([a-z]+-[a-z]+(?:-[a-z]+)?)\b/g,
      ))
        words.add(word);
      for (const [, word = ""] of all.matchAll(/\) echo ([a-z-]+) ;;/g)) words.add(word);
    }
    expect(words.size).toBeGreaterThan(15);
    // A wrong setting is a mistake of OpsCrew's own, which no user can do anything about.
    const own = /^(bad-(?!user)|no-login|same-database|error)/;
    const mute = [...words].filter(
      (word) =>
        !own.test(word) &&
        JSON.stringify(result("copy", `failed reason=${word} app=in`)).includes(
          "stopped on an error",
        ),
    );
    expect(mute).toEqual([]);
  });
});

describe("databaseDiskBytes", () => {
  it("is the size the state has", async () => {
    const { deps, plan } = await managedCloudProject("aws", { deployed: false });
    expect(await databaseDiskBytes(deps.paths, plan)).toBeUndefined();
    await writeManagedState(deps, plan, {
      resources: [
        {
          mode: "managed",
          type: "aws_db_instance",
          name: "app",
          instances: [{ attributes: { allocated_storage: 20 } }],
        },
      ],
    });
    expect(await databaseDiskBytes(deps.paths, plan)).toBe(20 * 1024 ** 3);
  });
});
