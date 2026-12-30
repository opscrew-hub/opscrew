/**
 * An app on MongoDB Atlas through OpsCrew's own phases and AWS's own connector, against an Atlas in
 * memory that holds to what Atlas documents (feature 114, T11415 and T11416): its users belong to the
 * project, names and tags have rules, and nothing opens a cluster but a login with its scope. A mock
 * of the connector hid that a drill changed the app's password and that no copy was found again.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ManagedCloudConnector, ManagedCloudDataTaskRun } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { databasePassword } from "../provision/managed-values";
import { rotateCloudDatabase, rotateHostDatabase } from "../rotate/cloud-database";
import { appEnvText } from "../shared/app-env";
import { drillSnapshot } from "../snapshot/drill";
import { listSnapshots, snapshotListLines } from "../snapshot/list";
import { restoreSnapshot, undoRestore } from "../snapshot/restore";
import type { RestoreSnapshotOptions } from "../snapshot/restore-checks";
import { takeSnapshot } from "../snapshot/take";
import {
  DATA_TASK_OUTPUTS,
  managedCloudProject,
  provisionWithValues,
  type ScriptedApprovalHandler,
  ScriptedRunner,
  writeManagedState,
} from "../testing";
import { recordStoredValues } from "../values/record";
import { runAwsDestroy, runAwsDrift, runAwsStatus } from "./operations";
import type { runAwsProvision } from "./provision";

interface Cluster {
  readonly name: string;
  readonly tier: string;
  protected: boolean;
  data: string;
  state?: string;
}
interface User {
  readonly awsIAMType: string;
  readonly password?: string;
  readonly scopes: readonly { readonly name: string }[];
}
/** The fake in AWS's package, which this one doesn't depend on: it is loaded as a plugin is. */
interface FakeAtlas {
  readonly projectId: string;
  readonly clusters: Map<string, Cluster>;
  readonly users: Map<string, User>;
  readonly snapshots: Map<string, { id: string; description?: string; expiresAt: string }[]>;
  readonly schedules: Map<string, unknown>;
  readonly made: string[];
  readonly fetch: typeof fetch;
  add(input: Record<string, unknown>): Cluster;
  addSnapshot(name: string, input?: Record<string, unknown>): { id: string };
  dataTask(run: Pick<ManagedCloudDataTaskRun, "variables" | "password" | "run">): {
    lines: string[];
  };
  hosts(cluster: { name: string }): { public: string; private: string };
  signIn(host: string, user: string, password: string): Cluster | "login" | "unreachable";
}
const provider = (file: string) =>
  import(pathToFileURL(resolve(import.meta.dirname, "../../../providers/aws/src", file)).href);
const { createFakeAtlas } = (await provider("atlas.fakes.ts")) as {
  createFakeAtlas(options: Record<string, unknown>): FakeAtlas;
};
const { createAwsConnector } = (await provider("index.ts")) as {
  createAwsConnector(options: Record<string, unknown>): ManagedCloudConnector;
};

const ORG = "65a1b2c3d4e5f60718293a00";
/** As the infrastructure files name the cluster (provider-aws `hcl/atlas.ts`). */
const CLUSTER = `shop-api-prod-${createHash("sha256").update("shop-api-prod").digest("hex").slice(0, 8)}`;
const ROLE = "arn:aws:iam::123456789012:role/opscrew-shop-api-prod-app";
const PARAMETER = "/opscrew/shop-api/prod/DATABASE_URL";

/** The app on Atlas after its first provision. */
async function deployed(
  o: {
    readonly iamAuth?: boolean;
    readonly atlas?: Record<string, unknown>;
    readonly diskGb?: number;
    readonly tier?: string;
    readonly setFlags?: readonly string[];
  } = {},
) {
  const runner = new ScriptedRunner((command, args) =>
    command === "git" && args.includes("get-url")
      ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" },
  );
  const env = {
    AWS_ACCESS_KEY_ID: fakeSecret("aws-access-key-id", "flow"),
    AWS_SECRET_ACCESS_KEY: fakeSecret("generic-password", "flow-aws"),
    MONGODB_ATLAS_CLIENT_ID: "mdb_sa_id_testclient001",
    MONGODB_ATLAS_CLIENT_SECRET: fakeSecret("mongodb-atlas-sa-secret", "flow"),
    MONGODB_ATLAS_ORG_ID: ORG,
  };
  /** The app's values in Parameter Store. */
  const stored = new Map<string, string>();
  /** What the data task did, and as whom. */
  const jobs: string[] = [];
  /** Where OpsCrew is killed: as that job begins, or once it is done. */
  const kill: { job?: string; when?: "before" | "after"; hit?: () => void } = {};
  const real: { now?: ManagedCloudConnector } = {};
  const atlasMethods = [
    ...["setDatabasePassword", "databaseDualUsers", "copyLogin", "readDatabase", "listSnapshots"],
    ...["takeSnapshot", "deleteSnapshot", "snapshotKeepsDays", "listDatabaseCopies"],
    ...["makeDatabaseCopy", "deleteDatabaseCopy", "prepareDatabaseDestroy"],
  ] as (keyof ManagedCloudConnector)[];
  const asReal = Object.fromEntries(
    atlasMethods.map((method) => [
      method,
      (input: never) => (real.now?.[method] as ((input: never) => unknown) | undefined)?.(input),
    ]),
  ) as Partial<ManagedCloudConnector>;
  const project = await managedCloudProject("aws", {
    env,
    runner,
    deployed: false,
    setFlags: [
      "database.service=mongodb-atlas-aws",
      ...(o.iamAuth === true ? ["database.iamAuth=true"] : []),
      ...(o.setFlags ?? []),
    ],
    facts: {
      services: [{ kind: "mongodb", evidence: ["mongodb"], variable: "DATABASE_URL" }],
      envVars: [
        { name: "DATABASE_URL", files: ["src/db.ts"], clientExposed: false, secretLikely: true },
      ],
    },
    cloud: {
      ...asReal,
      readSecret: async ({ name }) => stored.get(name),
      writeSecrets: async ({ secrets }) => {
        for (const { name, value } of secrets) stored.set(name, value);
        return { written: secrets.map(({ name }) => name) };
      },
      storedSecrets: async ({ names }) =>
        names.filter((name) => stored.has(PARAMETER.replace("DATABASE_URL", name))),
      runDataTask: async (run) => {
        if (run.lookOnly === true) return { lines: [] };
        const { DATA_JOB: job = "", DATA_USER: user } = run.variables;
        jobs.push(`${job} as ${user}`);
        const killed = kill.job === job;
        const said = killed && kill.when === "before" ? undefined : atlas.dataTask(run);
        if (!killed && said !== undefined) return said;
        delete kill.job;
        kill.hit?.();
        return new Promise(() => {});
      },
    },
  });
  const { deps, engine, plan } = project;
  const atlas = createFakeAtlas({ now: () => deps.clock.now(), ...o.atlas });
  real.now = createAwsConnector({
    ...{ fetch: atlas.fetch, env, redactor: deps.redactor, sleep: async () => undefined },
    now: () => deps.clock.now(),
    maxPollAttempts: 8,
  });

  const outputs = {
    ...DATA_TASK_OUTPUTS,
    app_endpoint: "https://shop.example.com",
    database_host: atlas.hosts({ name: CLUSTER }).private,
    database_port: "0",
    database_name: "app",
    database_user: o.iamAuth === true ? ROLE : "opscrew_a",
    database_instance: `atlas:${atlas.projectId}:${CLUSTER}`,
  };
  const ran = { destroy: false, applies: true };
  const needsOrg = (given: Readonly<Record<string, string | undefined>> | undefined) => {
    if (given?.TF_VAR_atlas_org_id !== ORG) {
      throw new Error('No value for required variable "atlas_org_id"');
    }
  };
  const { plan: planned, apply } = engine;
  engine.plan = async (dir, file, options) => {
    needsOrg(options?.env);
    ran.destroy = options?.destroy === true;
    const summary = await planned(dir, file, options);
    if (!ran.destroy) return summary;
    const type = "mongodbatlas_advanced_cluster";
    const change = { address: `${type}.app`, type, name: "app", action: "delete" as const };
    return {
      ...summary,
      ...{ changes: [{ ...change, provider: "mongodbatlas" }], hasDestroy: true },
      counts: { ...summary.counts, delete: 1 },
    } as typeof summary;
  };
  engine.apply = async (dir, file, approval, options) => {
    needsOrg(options?.env);
    if (ran.destroy) {
      if (!ran.applies) throw new Error("the project has a cluster that Terraform doesn't know");
      if (atlas.clusters.get(CLUSTER)?.protected === true) throw new Error("it is protected");
      atlas.clusters.delete(CLUSTER);
    } else if (!atlas.clusters.has(CLUSTER)) {
      atlas.add({
        ...{ name: CLUSTER, tier: o.tier ?? "M10", diskGb: o.diskGb ?? 10, region: "EU_CENTRAL_1" },
        ...{ data: "own", protected: true },
      });
      const every = (frequencyType: string, frequencyInterval: number) => ({
        ...{ frequencyType, frequencyInterval, retentionUnit: "days", retentionValue: 7 },
      });
      atlas.schedules.set(CLUSTER, {
        restoreWindowDays: 7,
        policies: [{ policyItems: [every("daily", 1), every("hourly", 6)] }],
      });
    }
    engine.outputs = { ...outputs };
    await writeManagedState(deps, plan);
    engine.resources = ["mongodbatlas_advanced_cluster.app"];
    return apply(dir, file, approval, options);
  };
  const provision = async (as = plan) => {
    const { appEnvironment } = (await provisionWithValues("aws", deps, {
      plan: as,
      engine,
    })) as Awaited<ReturnType<typeof runAwsProvision>>;
    if (appEnvironment === undefined) return;
    // A server's settings go to GitHub for its deploy, which records them here.
    const appEnv = appEnvText(appEnvironment.values.app);
    await recordStoredValues(deps, as, { appEnv });
  };
  await provision();
  const live = () => atlas.clusters.get(CLUSTER);
  const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
  const first = asked.length;
  const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
    NonNullable<RestoreSnapshotOptions["services"]>["github"]
  >;
  const services = { ...project.services, sleep: async () => undefined, github };
  return {
    ...{ deps, plan, engine, outputs, atlas, stored, jobs, services, provision, live, ran },
    /** Runs `command` until OpsCrew is killed at the data task's `job`: nothing it left is cleaned. */
    killed: async (job: string, when: "before" | "after", command: () => Promise<unknown>) => {
      const reached = new Promise<void>((hit) => Object.assign(kill, { job, when, hit }));
      const run = command().then(() => {
        throw new Error(`it ended without the job ${job}`);
      });
      await Promise.race([reached, run]);
    },
    /** What was asked since the first provision, each with its details. */
    asked: () => asked.slice(first).map(({ title, details }) => `${title}\n${details}`),
    /** Whether the running app reaches its data, with what Parameter Store has. */
    appReads: () => {
      const address = new URL(stored.get(PARAMETER) ?? "none:");
      if (o.iamAuth === true) return address.username === "" && atlas.users.has(ROLE);
      const found = atlas.signIn(
        address.hostname,
        address.username,
        decodeURIComponent(address.password),
      );
      return typeof found === "object" && found.name === CLUSTER;
    },
    /** The clusters and logins beside the app's own. */
    left: () => [
      ...[...atlas.clusters.values()]
        .filter((one) => one.name !== CLUSTER && !("deleting" in one && one.deleting !== undefined))
        .map((one) => one.name),
      ...[...atlas.users.keys()].filter((name) => name.startsWith("opscrew_copy_")),
    ],
    drill: (more: Parameters<typeof drillSnapshot>[2] = {}) =>
      drillSnapshot(deps, undefined, { services, ...more }),
    restore: (id: string, more: RestoreSnapshotOptions = {}) =>
      restoreSnapshot(deps, id, { services, ...more }),
    undo: () => undoRestore(deps, { services }),
    rotate: () => rotateCloudDatabase(deps, plan, { engine, flags: "" }),
    destroy: (deleteData = true) =>
      runAwsDestroy(deps, { plan, engine, deleteData, allowWorkspaceFallback: true }),
  };
}

/** What there is of the app's own logins. */
const ownLogins = ({ users }: FakeAtlas) =>
  new Map(
    [...users].filter(([name]) => !name.startsWith("opscrew_copy_")).map(([k, v]) => [k, { ...v }]),
  );

describe("an app on MongoDB Atlas, from its first provision to its end", () => {
  it.each([false, true])("goes through every phase (iamAuth %s)", async (iamAuth) => {
    const app = await deployed({ iamAuth });
    const { atlas } = app;
    expect(app.appReads()).toBe(true);
    const logins = ownLogins(atlas);
    expect([...logins.keys()]).toEqual([iamAuth ? ROLE : "opscrew_a"]);
    expect(atlas.users.get([...logins.keys()][0] ?? "")?.scopes).toMatchObject([{ name: CLUSTER }]);

    // A snapshot by hand, listed with its end.
    await takeSnapshot(app.deps, { services: app.services });
    const at = app.deps.clock.now().getTime() + 365 * 86_400_000;
    const until = new Date(at).toISOString().slice(0, 10);
    expect(app.asked().at(-1)).toContain("deleted by itself after 365 days");
    expect(app.deps.reporter.text()).toContain(`deleted by itself ${until}`);
    const [kept] = atlas.snapshots.get(CLUSTER) ?? [];
    const listed = await listSnapshots(app.deps, { services: app.services });
    expect(snapshotListLines(listed).join("\n")).toContain(until);
    const id = kept?.id ?? "";
    expect(listed.map((one) => one.id)).toContain(id);

    // A drill reads the copy, and only the copy.
    app.jobs.length = 0;
    const drill = await app.drill();
    expect(drill).toMatchObject({ outcome: "healthy", removal: "removed" });
    expect(app.jobs).toEqual([expect.stringMatching(/^check as opscrew_copy_[0-9a-f]{10}$/)]);
    expect(app.asked().at(-1)).toMatch(/M10.*\$0\.08/s);
    expect(app.asked().at(-1)).toContain("a temporary database login");
    expect(ownLogins(atlas)).toEqual(logins);
    expect(app.left()).toEqual([]);

    // A restore loads what the snapshot has, with a login of its own.
    const cluster = app.live();
    if (cluster !== undefined) cluster.data = "own and broken";
    app.jobs.length = 0;
    await app.restore(id);
    expect(app.live()?.data).toBe("own");
    expect(app.live()?.state).toBeUndefined();
    expect(app.jobs.filter((one) => one.startsWith("copy"))).toEqual([
      expect.stringMatching(/^copy as opscrew_copy_/),
    ]);
    expect(app.asked().at(-1)).toMatch(/opscrew_copy_[0-9a-f]{10}/);
    expect(ownLogins(atlas)).toEqual(logins);
    expect(app.appReads()).toBe(true);
    expect(app.left()).toEqual([]);

    // A second provision leaves all of it.
    await app.provision();
    expect(ownLogins(atlas)).toEqual(logins);
    expect(app.appReads()).toBe(true);

    await expect(app.destroy(false)).rejects.toThrow("--delete-data");
    expect(app.live()?.protected).toBe(true);
    await app.destroy();
    expect(atlas.clusters.has(CLUSTER)).toBe(false);
    // Nothing that OpsCrew said or kept has a password in it.
    const said = [...app.asked(), app.deps.reporter.text()].join("\n");
    for (const { password } of logins.values()) {
      if (password !== undefined) expect(said).not.toContain(password);
    }
  });

  it("rotates between its two logins, and a drill and a restore leave the one in use alone", async () => {
    const app = await deployed();
    const first = app.atlas.users.get("opscrew_a")?.password;
    await app.rotate();
    expect(app.stored.get(PARAMETER)).toContain("://opscrew_b:");
    expect(app.atlas.users.get("opscrew_a")?.password).toBe(first);
    const logins = ownLogins(app.atlas);
    const { id } = app.atlas.addSnapshot(CLUSTER);
    expect((await app.drill()).outcome).toBe("healthy");
    await app.restore(id);
    expect(ownLogins(app.atlas)).toEqual(logins);
    expect(app.appReads()).toBe(true);
    await app.rotate();
    expect([...app.atlas.users.keys()]).toEqual(["opscrew_b"]);
    await app.provision();
    expect(app.appReads()).toBe(true);
  });

  it("B-2: removes what a killed drill left, by --remove and by the next drill", async () => {
    for (const next of ["remove", "drill"] as const) {
      const app = await deployed();
      app.atlas.addSnapshot(CLUSTER);
      const logins = ownLogins(app.atlas);
      await app.killed("check", "after", () => app.drill());
      expect(app.left()).toHaveLength(2);
      if (next === "remove") {
        expect(await app.drill({ remove: true })).toMatchObject({ outcome: "removed" });
      } else {
        expect(await app.drill()).toMatchObject({ outcome: "healthy", removal: "removed" });
      }
      expect(app.left()).toEqual([]);
      expect(ownLogins(app.atlas)).toEqual(logins);
      expect(await app.drill({ remove: true })).toMatchObject({ outcome: "none" });
    }
  });

  it("removes a killed restore's copy and login by --undo, and goes on with one that had loaded", async () => {
    const app = await deployed();
    const { id } = app.atlas.addSnapshot(CLUSTER);
    app.atlas.addSnapshot(CLUSTER);
    const logins = ownLogins(app.atlas);
    const cluster = app.live();
    if (cluster !== undefined) cluster.data = "newer";
    await app.killed("copy", "before", () => app.restore(id));
    expect(app.left()).toHaveLength(2);
    expect(await app.undo()).toBe("removed");
    expect(app.live()?.data).toBe("newer");
    expect(app.left()).toEqual([]);
    // Killed once it has loaded: the same command ends it.
    await app.killed("copy", "after", () => app.restore(id));
    expect(app.live()).toMatchObject({ data: "own" });
    await app.restore(id);
    expect(app.live()?.state).toBeUndefined();
    expect(app.left()).toEqual([]);
    expect(ownLogins(app.atlas)).toEqual(logins);
    expect(app.appReads()).toBe(true);
  });

  it("B-6: asks for the login of a look first where the app has a role, and reads nothing without it", async () => {
    const app = await deployed({ iamAuth: true });
    const { id } = app.atlas.addSnapshot(CLUSTER);
    // What a login of before the role left on this computer signs nobody in.
    expect(await databasePassword(app.deps)).toBeDefined();
    await app.restore(id);
    const [look, restore] = app.asked().slice(-2);
    expect(look).toContain("Make a temporary login to look at the database");
    expect(restore).toMatch(/Restore/);
    app.jobs.length = 0;
    const { request } = app.deps.approvals;
    app.deps.approvals.request = async () => ({ approved: false, reason: "no" }) as never;
    await expect(app.restore(id)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(app.jobs).toEqual([]);
    expect(app.left()).toEqual([]);
    // The look allowed and the restore not: no copy was made that would take the login with it.
    app.deps.approvals.request = async (one) =>
      one.title.startsWith("Restore")
        ? ({ approved: false, reason: "no" } as never)
        : request.call(app.deps.approvals, one);
    await expect(app.restore(id)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(app.jobs).toEqual([expect.stringMatching(/^look as opscrew_copy_/)]);
    expect(app.left()).toEqual([]);
    app.deps.approvals.request = request;
  });

  it("B-5: gives an app that changes to a role that role, and leaves the logins it had", async () => {
    const app = await deployed();
    await app.rotate();
    const logins = ownLogins(app.atlas);
    const { target } = app.plan;
    if (target.provider !== "aws" || target.components.database === undefined) throw new Error();
    const database = {
      ...target.components.database,
      config: { ...target.components.database.config, iamAuth: true },
    };
    const plan = {
      ...app.plan,
      target: { ...target, components: { ...target.components, database } },
    };
    Object.assign(app.outputs, { database_user: ROLE });
    await app.provision(plan);
    expect(app.atlas.users.get(ROLE)).toMatchObject({ awsIAMType: "ROLE" });
    expect(app.stored.get(PARAMETER)).toMatch(/^mongodb\+srv:\/\/[^@]+authMechanism=MONGODB-AWS/);
    // The running app keeps its own until its next deploy, and the user is told what to remove then.
    for (const [name, login] of logins) expect(app.atlas.users.get(name)).toEqual(login);
    expect(app.deps.reporter.text()).toContain(
      "delete the logins opscrew_b and opscrew_a under Database Access",
    );
  });

  it("L-2: rotates the logins of an app on a server by turns, so that the running one keeps its own", async () => {
    const app = await deployed({ setFlags: ["compute.service=ec2-compose"] });
    const first = { ...app.atlas.users.get("opscrew_a") };
    const { next } = await rotateHostDatabase(app.deps, app.plan, { engine: app.engine });
    expect(next).toContain("opscrew_b");
    expect([...app.atlas.users.keys()]).toEqual(["opscrew_a"]);
    await app.provision();
    expect(app.atlas.users.get("opscrew_a")).toEqual(first);
    expect(app.atlas.users.get("opscrew_b")?.password).toBeDefined();
    // Nothing changes until the user removes the old one, once the deploy is through.
    const logins = ownLogins(app.atlas);
    await app.provision();
    expect(ownLogins(app.atlas)).toEqual(logins);
    await rotateHostDatabase(app.deps, app.plan, { engine: app.engine });
    expect(app.asked().at(-1)).toContain("Remove the old login opscrew_a");
    expect([...app.atlas.users.keys()]).toEqual(["opscrew_b"]);
  });

  it("B-11: drills a cluster with a large disk, and says the tier and price of the copy", async () => {
    const app = await deployed({ tier: "M30", diskGb: 300 });
    app.atlas.addSnapshot(CLUSTER);
    expect((await app.drill()).outcome).toBe("healthy");
    expect(app.asked().at(-1)).toMatch(/M30.*\$0\.54/s);
  });

  it("L-4: says that Atlas can't be read, and shows none of the plan's values instead", async () => {
    const forced = { on: false };
    const app = await deployed({
      atlas: {
        failOn: () => (forced.on ? { status: 503, body: '{"detail":"maintenance"}' } : undefined),
      },
    });
    const status = async () =>
      (
        await runAwsStatus(app.deps, {
          ...{ plan: app.plan, engine: app.engine, allowWorkspaceFallback: true },
        })
      ).lines.filter((line) => line.includes("mongodb-atlas-aws"));
    expect(await status()).toEqual([expect.stringMatching(/IDLE \(M10, 10 GB\).*kept 7d/)]);
    forced.on = true;
    const lines = await status();
    expect(lines.join("\n")).toMatch(/503/);
    expect(lines.join("\n")).not.toMatch(/IDLE|kept/);
  });

  it("L-5: turns termination protection on again when the destroy fails", async () => {
    const app = await deployed();
    app.ran.applies = false;
    await expect(app.destroy()).rejects.toThrow("Terraform doesn't know");
    expect(app.live()?.protected).toBe(true);
    app.ran.applies = true;
    await app.destroy();
    expect(app.live()).toBeUndefined();
  });

  it("B-3: gives the organization to every run of the engine, and stops before one without it", async () => {
    const app = await deployed();
    const drift = () =>
      runAwsDrift(app.deps, {
        ...{ plan: app.plan, engine: app.engine, allowWorkspaceFallback: true },
        githubRepo: "acme/shop",
      });
    await expect(drift()).resolves.toBeDefined();
    const { MONGODB_ATLAS_ORG_ID: _org, ...env } = app.deps.env;
    app.engine.planned.length = 0;
    Object.assign(app.deps, { env });
    for (const command of [drift, () => app.destroy(), () => app.provision()]) {
      await expect(command()).rejects.toThrow("MONGODB_ATLAS_ORG_ID");
    }
    expect(app.engine.planned).toEqual([]);
  });
});
