import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { findExecutable, tfstateFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DATA_TASK_MARK } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import type { OwnServerAnswers } from "../interview/own-server";
import { keepDatabasePassword } from "../provision/managed-values";
import { noteManagedDomain } from "../shared/managed-dns-left";
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  ED25519_FINGERPRINT,
  euCatalog,
  FakeHostServer,
  fakeDatabaseServers,
  freshFacts,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  OWN_IPV4,
  ownRunner,
  ScriptedRunner,
} from "../testing";
import { fakeFileKeys } from "../testing/file-keys";
import { writeManagedState } from "../testing/managed-cloud";
import { planBack } from "./managed-back";
import { keptBucket } from "./managed-back-bucket";
import { movingDeps } from "./managed-side";
import { runRetarget } from "./run";
import type { RetargetOptions, RetargetSummary } from "./types";

const OWN: OwnServerAnswers = {
  host: OWN_IPV4,
  port: 22,
  user: "root",
  agent: true,
  reachable: true,
  serve: "dns-only",
};

type Cloud = (typeof MANAGED_CLOUDS)[number];

const VERSIONS = { aws: "17.5", azure: "17", gcp: "POSTGRES_17" } as const;

/** The app at `id` with 8 MB in its PostgreSQL, and what a move to a server needs. */
async function deployed(id: Cloud, options: ManagedCloudProjectOptions & { look?: string } = {}) {
  const {
    look = "app=in back=no free=yes bytes=8000000 others=8000000 extensions=-",
    cloud,
    ...rest
  } = options;
  const lines = [`${DATA_TASK_MARK} done job=look run=- at=- ${look}`];
  const servers = fakeDatabaseServers().cloud;
  const project = await managedCloudProject(id, {
    cloud: {
      ...servers,
      listDatabaseCopies: async () => [],
      readDatabase: async () => ({
        size: "small",
        storageGb: 20,
        keepsDays: 7,
        version: VERSIONS[id],
      }),
      runDataTask: async () => ({ lines }),
      startDumpUpload: async () => {
        throw new Error("nothing is copied yet");
      },
      deleteDump: async () => undefined,
      openDump: async () => {
        throw new Error("nothing is copied yet");
      },
      stopApp: async () => undefined,
      startApp: async () => undefined,
      ...cloud,
    } as Partial<ManagedCloudConnector>,
    outputs: DATA_TASK_OUTPUTS,
    ...rest,
  });
  const { deps, services } = project;
  const { runner } = deps;
  await writeFile(join(deps.paths.root, "Dockerfile"), "FROM scratch\n");
  const keys = ownRunner();
  deps.runner = new ScriptedRunner(async (command, args, more) =>
    (command === "ssh-keyscan" ? keys : runner).run(command, args, more),
  );
  await keepDatabasePassword(deps, "postgres", fakeSecret("aws-secret-access-key"));
  deps.env.APP_SECRET = fakeSecret("aws-secret-access-key");
  const all = { ...services, catalogs: { hetzner: euCatalog() } };
  const own = { host: new FakeHostServer(freshFacts({ memoryGb: 16 })), homeDir: deps.paths.root };
  let shown: RetargetSummary | undefined;
  const back = (to: string, more: RetargetOptions = {}) =>
    planBack(deps, project.plan, to, {
      services: to === "own" ? { ...all, own } : all,
      ...(to === "own" ? { ownServer: OWN, hostKey: ED25519_FINGERPRINT } : {}),
      confirmStart: async (summary) => {
        shown = summary;
        return true;
      },
      ...more,
    });
  return { ...project, back, shown: () => shown };
}

/** What a refusal leaves as it was: the plan, and nothing of a new side. */
async function left(deps: PhaseDeps) {
  const folders = await Promise.all(
    [deps.paths.stateDir, deps.paths.projectHomeDir].map((dir) =>
      readdir(dir).catch((): string[] => []),
    ),
  );
  return {
    plan: await readFile(deps.paths.files.plan, "utf8"),
    state: JSON.stringify(await deps.state.read()),
    moving: folders.flat().filter((name) => name.includes("moving")),
  };
}

const WRITES = ["startDumpUpload", "takeSnapshot", "setDatabasePassword", "writeSecrets"];

describe.skipIf(!findExecutable("git"))("the start of a move from a cloud to a server", () => {
  describe.each(MANAGED_CLOUDS)("from %s", (id) => {
    const { name } = CLOUD_FACTS[id];

    it("designs the server, says what the move does, and changes nothing", async () => {
      const { deps, plan, engine, cloud, back, shown } = await deployed(id);
      const before = await left(deps);
      const start = await back("hetzner");

      expect(DeployPlanSchema.parse(start.plan)).toEqual(start.plan);
      expect(start.plan.target).toMatchObject({ provider: "hetzner", mode: "vps-compose" });
      expect(start.plan.app).toMatchObject({ name: plan.app.name, port: plan.app.port });
      expect(start.plan.infra.dir).toBe(`${plan.infra.dir}-moving`);
      expect(start.plan.cicd.workflowPath).toBe(plan.cicd.workflowPath);
      expect(start.plan.services.map(({ kind }) => kind)).toEqual(["postgres"]);

      const summary = shown();
      expect(summary).toEqual(start.summary);
      expect(summary?.data).toEqual([
        { owner: start.plan.services[0]?.name, key: "database", bytes: 8_000_000, copy: true },
      ]);
      expect(summary?.extraMonthly.amount).toBeGreaterThan(0);
      expect(summary?.expectedDowntimeMinutes).toBeGreaterThan(0);
      expect(summary?.steps.join("\n")).toContain(`stop the app on ${name}`);

      const after = await left(deps);
      expect(after.plan).toBe(before.plan);
      expect(after.state).toBe(before.state);
      expect(engine.applied).toBe(0);
      expect(cloud.calls.filter(({ method }) => WRITES.includes(method))).toEqual([]);
    });

    it("leaves nothing behind when it isn't started", async () => {
      const { deps, back } = await deployed(id);
      const before = await left(deps);
      await expect(back("hetzner", { confirmStart: async () => false })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
        message: expect.stringContaining("Nothing was changed."),
      });
      expect(await left(deps)).toEqual(before);
    });

    it("refuses a newer database than the server's", async () => {
      const readDatabase = async () => ({
        size: "small",
        storageGb: 20,
        keepsDays: 7,
        version: "18.1",
      });
      const { deps, back } = await deployed(id, { cloud: { readDatabase } });
      const before = await left(deps);
      await expect(back("hetzner")).rejects.toThrow("doesn't load into an older one");
      expect(await left(deps)).toEqual(before);
    });
  });

  it("goes to a server the user has, whose size and key it reads", async () => {
    const { deps, back, shown } = await deployed("aws");
    const before = await left(deps);
    const start = await back("own");
    expect(start.plan.target).toMatchObject({ provider: "own", access: "public" });
    expect(shown()?.extraMonthly.amount).toBe(0);
    expect((await left(deps)).plan).toBe(before.plan);
  });

  it("refuses the user's server without room for the copy", async () => {
    const { back } = await deployed("aws", {
      look: "app=in back=no free=yes bytes=90000000000 others=0 extensions=-",
    });
    await expect(back("own")).rejects.toThrow("40 GB of free disk");
  });

  it("refuses before anything is made where a dump would have no place", async () => {
    const asked: Record<string, string>[] = [];
    const { deps, back } = await deployed("azure", {
      cloud: {
        runDataTask: async ({ variables, lookOnly }) => {
          asked.push({ ...variables, look: String(lookOnly) });
          throw new Error("no container registry of its own");
        },
      },
    });
    const before = await left(deps);
    await expect(back("hetzner")).rejects.toThrow("no container registry of its own");
    expect(asked).toEqual([{ DATA_JOB: "dump", DATA_FILE: "move-trial.dump", look: "true" }]);
    expect(await left(deps)).toEqual(before);
  });

  it("refuses a database that a cut restore keeps the app out of", async () => {
    const { deps, back } = await deployed("aws", { look: "app=out back=yes free=yes" });
    const before = await left(deps);
    await expect(back("hetzner")).rejects.toThrow("in the middle of something of OpsCrew's");
    expect(await left(deps)).toEqual(before);
  });

  it("refuses an extension the server wouldn't have, and a task that doesn't tell", async () => {
    const look = "app=in back=no free=yes bytes=8000000 others=8000000";
    const lacking = await deployed("aws", { look: `${look} extensions=citext,vector` });
    const before = await left(lacking.deps);
    await expect(lacking.back("hetzner")).rejects.toThrow("the extension vector, which");
    expect(await left(lacking.deps)).toEqual(before);
    const older = await deployed("aws", { look });
    await expect(older.back("hetzner")).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew provision"),
    });
  });

  it("refuses a computer without the app's values, by their names alone", async () => {
    const { deps, back } = await deployed("aws");
    delete deps.env.APP_SECRET;
    await expect(back("hetzner")).rejects.toMatchObject({
      message: expect.stringContaining("no value for APP_SECRET"),
      hint: expect.stringContaining("opscrew secrets restore"),
    });
  });

  it("refuses while an earlier move's server may still be there", async () => {
    const { deps, back } = await deployed("aws");
    const { paths } = movingDeps(deps);
    await mkdir(paths.files.tfstateDir, { recursive: true });
    const state = tfstateFile(paths);
    await writeFile(state, JSON.stringify({ version: 4, resources: [{}] }));
    await expect(back("hetzner")).rejects.toMatchObject({
      message: expect.stringContaining("still has the new server of an earlier move"),
      hint: expect.stringContaining("opscrew retarget --abort"),
    });
    expect(await readFile(state, "utf8")).toContain("resources");
  });

  it("refuses while the plan's domain isn't the one the app was last deployed at", async () => {
    const app_endpoint = "shop.eu-central-1.elb.amazonaws.com";
    const { deps, back } = await deployed("aws", {
      outputs: { ...DATA_TASK_OUTPUTS, app_endpoint },
    });
    await noteManagedDomain(deps.paths, { dns: { domain: "old.example.com" } } as DeployPlan);
    const before = await left(deps);
    await expect(back("hetzner")).rejects.toMatchObject({
      message: expect.stringContaining("was last deployed at old.example.com"),
      hint: expect.stringContaining("Run `opscrew provision` first"),
    });
    expect(await left(deps)).toEqual(before);
  });

  it("refuses an app whose web process must never run twice, before anything is made", async () => {
    const { cloud, deps, plan, services } = await deployed("aws", {
      setFlags: ["compute.service=ec2-compose"],
    });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, single: true },
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
    const before = await left(deps);
    await expect(runRetarget(deps, { to: "hetzner", services })).rejects.toThrow("app.single");
    expect(await left(deps)).toEqual({ ...before, state: expect.any(String) });
    expect(cloud.calls.filter(({ method }) => WRITES.includes(method))).toEqual([]);
  });

  it("refuses an app that was never provisioned", async () => {
    const { back } = await deployed("gcp", { deployed: false });
    await expect(back("hetzner")).rejects.toThrow("no live deployment on this computer");
  });

  it("takes a bucket on Google Cloud along that the app has a key of", async () => {
    const secret = fakeSecret("aws-secret-access-key", "files");
    const stored = { AWS_ACCESS_KEY_ID: "GOOG1A", AWS_SECRET_ACCESS_KEY: secret };
    const keys = fakeFileKeys({ keys: ["GOOG1A"], stored });
    const outputs = {
      ...DATA_TASK_OUTPUTS,
      files: { bucket: "files" },
      files_key_account: "files@shop.iam.gserviceaccount.com",
    };
    const { deps, plan, cloud, engine, back, shown, services } = await deployed("gcp", {
      facts: {
        services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
        objectStorage: {
          client: "@aws-sdk/client-s3",
          presignedUploads: false,
          variables: ["S3_BUCKET"],
        },
        envVars: [
          { name: "S3_BUCKET", files: ["files.ts"], clientExposed: false, secretLikely: false },
        ],
      },
      outputs,
      cloud: keys.cloud,
    });
    const instances = [{ schema_version: 0, attributes: { name: "files" } }];
    const bucket = { mode: "managed", type: "google_storage_bucket", name: "app", instances };
    await writeManagedState(deps, plan, { resources: [bucket] });
    const start = await back("hetzner");
    expect(start.files).toBeUndefined();
    expect(start.plan.storage?.objectStorage).toBeUndefined();
    const said = shown()?.changes.join("\n") ?? "";
    expect(said).toContain("The app keeps its bucket files on Google Cloud, with the same key");
    // Every setting that led the app there is its own now, with the value it had.
    const kept = await keptBucket(
      deps,
      plan,
      { connector: keys.cloud as never, region: "x" },
      outputs,
    );
    const values = (await kept?.values()) ?? {};
    expect(values).toMatchObject({
      S3_BUCKET: "files",
      AWS_ACCESS_KEY_ID: "GOOG1A",
      AWS_SECRET_ACCESS_KEY: secret,
      AWS_ENDPOINT_URL_S3: "https://storage.googleapis.com",
    });
    expect(JSON.stringify(values)).not.toContain("opscrew.invalid");
    for (const name of Object.keys(values)) {
      expect(start.plan.app.env.find((one) => one.name === name)).toMatchObject({ source: "user" });
    }
    // Reading them changes no key, and the secret is in nothing it said.
    expect(keys.keys.map(({ id }) => id)).toEqual(["GOOG1A"]);
    expect([engine.applied, cloud.calls.filter(({ method }) => WRITES.includes(method))]).toEqual([
      0,
      [],
    ]);
    expect(`${deps.reporter.text()}${JSON.stringify(shown())}`).not.toContain(secret);
    // Nor is it read, or on this computer, before the user says yes.
    const reads = () => cloud.calls.filter(({ method }) => method === "readSecret").length;
    let asked = false;
    const refused = runRetarget(deps, {
      to: "hetzner",
      services: { ...services, catalogs: { hetzner: euCatalog() } },
      confirmStart: async () => {
        asked = true;
        expect(reads()).toBe(0);
        const { projectHomeDir } = movingDeps(deps).paths;
        for (const name of await readdir(projectHomeDir)) {
          const text = await readFile(join(projectHomeDir, name), "utf8").catch(() => "");
          expect(text, name).not.toContain(secret);
        }
        return false;
      },
    });
    await expect(refused).rejects.toThrow("The move was not started");
    expect([asked, reads()]).toEqual([true, 0]);
    // Half a key can't go along.
    keys.store.delete("AWS_SECRET_ACCESS_KEY");
    await expect(back("hetzner")).rejects.toThrow("has no whole key yet");
  });

  it("counts the bucket's current files, and refuses them without a bucket there", async () => {
    const version = (name: string, more = {}) => ({
      name,
      id: name,
      at: "2026-10-01T00:00:00.000Z",
      current: true,
      bytes: 1_000_000,
      checksum: "1",
      ...more,
    });
    const store = {
      async *versions() {
        yield version("a.png");
        yield version("a.png", { current: false });
        yield version("b.png");
        yield version("c.png", { deletion: true, bytes: 0 });
      },
    };
    const storage = {
      service: "s3-cloudfront-oac",
      why: "fixture",
      monthlyCostUsd: 0.5,
      config: {},
      alternatives: [],
    };
    const { deps, back } = await deployed("aws", {
      edit: (plan) =>
        ({
          ...plan,
          target: {
            ...plan.target,
            components: { ...("components" in plan.target && plan.target.components), storage },
          },
        }) as typeof plan,
      outputs: { ...DATA_TASK_OUTPUTS, files: { bucket: "files" } },
      cloud: { fileStore: () => store as never },
    });
    const before = await left(deps);
    await expect(back("hetzner")).rejects.toThrow(
      /has 2 files \(1\.9 MB\)[\s\S]*no bucket for them/,
    );
    expect(await left(deps)).toEqual(before);
  });
});
