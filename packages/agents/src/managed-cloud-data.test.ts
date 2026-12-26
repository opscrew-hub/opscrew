/**
 * What a plan on a managed cloud deletes with an app's data (issue #540): the approval and the
 * design say it, and a database that takes the place of another gets its password. The clouds are
 * fakes.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudConnector, ResourceChange } from "@opscrew/contracts";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "./design";
import type { ScriptedApprovalHandler } from "./testing/deps";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "./testing/managed-cloud";

type Cloud = "aws" | "azure" | "gcp";
type Action = ResourceChange["action"];

const DATABASE = {
  aws: "aws_db_instance.app",
  azure: "azurerm_postgresql_flexible_server.app",
  gcp: "google_sql_database_instance.app",
} as const;
const CACHE = {
  aws: "aws_elasticache_replication_group.app",
  gcp: "google_memorystore_instance.cache",
} as const;
const BUCKET = { aws: "aws_s3_bucket.uploads", gcp: "google_storage_bucket.app" } as const;
const SERVER = { aws: "aws_instance.app", gcp: "google_compute_instance.app" } as const;
const SERVICE = {
  aws: "aws_ecs_service.app",
  azure: "azurerm_container_app.app",
  gcp: "google_cloud_run_v2_service.app",
} as const;

const change = (address: string, action: Action): ResourceChange => {
  const [type = "", name = ""] = address.split(".");
  return { address, type, name, provider: "example", action };
};

/** A resource as the state on this computer has it. */
const held = (address: string, attributes: Record<string, unknown> = {}) => {
  const { type, name } = change(address, "create");
  return { mode: "managed", type, name, provider: "example", instances: [{ attributes }] };
};

/** What the state has of a PostgreSQL database that OpsCrew made. */
const POSTGRES = {
  aws: held(DATABASE.aws, { engine: "postgres", storage_encrypted: true }),
  azure: held(DATABASE.azure, { name: "opscrew-shop-api-prod-0a1b2c3d-db", version: "16" }),
  gcp: held(DATABASE.gcp, { database_version: "POSTGRES_16" }),
};

const OUTPUTS = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
  app_endpoint: "app.example.net",
  app_fqdn: "app.example.net",
  key_vault_uri: "https://shop.vault.example/",
};

/** An app that `opscrew provision` deployed, with its cloud's store and database. */
async function deployed(id: Cloud, options: ManagedCloudProjectOptions = {}) {
  const store = new Map<string, string>();
  const passwords: string[] = [];
  const failing = { password: false };
  const last = (name: string) =>
    (name.split("/").at(-1) ?? name).replace(/^opscrew_shop-api_prod_/, "");
  const cloud: Partial<ManagedCloudConnector> = {
    storedSecrets: async ({ names }) => names.filter((name) => store.has(name)),
    setDatabasePassword: async ({ password }) => {
      if (failing.password) throw new Error("the database is not ready");
      passwords.push(password);
    },
    writeSecrets: async ({ secrets }) => {
      for (const { name, value } of secrets) store.set(last(name), value);
      return { written: secrets.map(({ name }) => name) };
    },
  };
  const made = await managedCloudProject(id, {
    deployed: false,
    appServices: { database: { engine: "postgres" } },
    outputs: OUTPUTS,
    cloud,
    env: { APP_SECRET: "the-users-own-value" },
    ...options,
  });
  const { deps, engine } = made;
  const provision = async (input: { planOnly?: boolean } = {}) => {
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const result = await provisionWithValues(id, deps, { plan, engine, ...input });
    if (result.applied) engine.pending = [];
    return result;
  };
  engine.pending = [change(DATABASE[id], "create")];
  await provision();
  await writeManagedState(deps, made.plan, { resources: [POSTGRES[id], held(SERVICE[id])] });
  if (id === "azure") {
    engine.resources = [DATABASE.azure, SERVICE.azure];
    made.cloud.runningVariables = async () => [];
  }
  const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
  /** The last approval's text for the infrastructure. */
  const approval = () => requests.filter(({ kind }) => kind === "iac-apply").at(-1)?.details ?? "";
  return { ...made, store, passwords, failing, provision, approval };
}

describe.each(["aws", "azure", "gcp"] as const)("a database made anew on %s (#540)", (id) => {
  it.each(["replace", "create"] as const)("gets its password (%s)", async (action) => {
    const { engine, store, passwords, provision, approval } = await deployed(id);
    expect(passwords).toHaveLength(1);
    // Its name and address are the ones the app has already.
    engine.pending = [change(DATABASE[id], action)];
    await provision();
    expect(passwords).toHaveLength(2);
    expect(approval()).toContain("sets a password of its own for the database's user opscrew");
    expect(store.get("DATABASE_URL")).toContain(`:${passwords[1]}@db.internal`);
    // Once it is set, nothing is left to do.
    engine.applied = 0;
    await provision();
    expect(passwords).toHaveLength(2);
    expect(engine.applied).toBe(0);
  });

  it.each(["the apply stops after it", "the database refuses the password"])(
    "gets its password in the next run when %s",
    async (cut) => {
      const { engine, store, passwords, failing, provision } = await deployed(id);
      engine.pending = [change(DATABASE[id], "replace")];
      const { apply } = engine;
      if (cut.startsWith("the apply")) {
        engine.apply = async () => ({ ok: false, outputs: {}, log: "the line dropped" });
      } else {
        failing.password = true;
      }
      await expect(provision()).rejects.toMatchObject({
        message: expect.stringMatching(/Applying the approved|could not set the password/),
      });
      expect(passwords).toHaveLength(1);
      // The new one is there: the next plan has nothing to change.
      engine.apply = apply;
      engine.pending = [];
      failing.password = false;
      await provision();
      expect(passwords).toHaveLength(2);
      expect(store.get("DATABASE_URL")).toContain(`:${passwords[1]}@db.internal`);
    },
  );

  it("keeps its password when the plan only changes it", async () => {
    const { engine, passwords, provision } = await deployed(id);
    engine.pending = [change(DATABASE[id], "update")];
    await provision();
    expect(passwords).toHaveLength(1);
  });

  it("isn't made by a computer that doesn't have the app's password", async () => {
    const { deps, engine, store, provision } = await deployed(id);
    await rm(deps.paths.projectHomeDir, { recursive: true, force: true });
    engine.applied = 0;
    engine.pending = [change(DATABASE[id], "replace")];
    const before = store.get("DATABASE_URL");
    await provision({ planOnly: true });
    expect(deps.reporter.text()).toMatch(
      /makes the app's database anew.*Nothing was changed.*opscrew secrets restore/s,
    );
    await expect(provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/makes the app's database anew.*Nothing was changed/s),
      hint: expect.stringContaining("opscrew secrets restore"),
    });
    expect(engine.applied).toBe(0);
    expect(store.get("DATABASE_URL")).toBe(before);
    // The first one of the cloud's, beside the user's own in the store, takes nothing from the app.
    engine.pending = [change(DATABASE[id], "create")];
    await provision();
    expect(store.get("DATABASE_URL")).toBe(before);
  });
});

it("a database made anew for an app on an AWS server gets its password (#540)", async () => {
  const { deps, plan, engine, passwords, provision } = await deployed("aws", {
    setFlags: ["compute=ec2-compose"],
    outputs: { ...OUTPUTS, instance_public_ip: "203.0.113.7" },
  });
  await writeManagedState(deps, plan, { resources: [POSTGRES.aws, held(SERVER.aws)] });
  const before = passwords.length;
  engine.pending = [change(DATABASE.aws, "replace")];
  await provision();
  expect(passwords).toHaveLength(before + 1);
});

it("a MySQL database made anew on Azure gets its password (#540)", async () => {
  const { deps, plan, engine, store, passwords, provision } = await deployed("azure", {
    setFlags: ["database.service=flexible-mysql"],
    appServices: { database: { engine: "mysql" } },
  });
  const server = "azurerm_mysql_flexible_server.app";
  engine.resources = [server, SERVICE.azure];
  await writeManagedState(deps, plan, { resources: [held(server, { version: "8.4" })] });
  const before = passwords.length;
  engine.pending = [change(server, "replace")];
  await provision();
  expect(passwords).toHaveLength(before + 1);
  expect(store.get("DATABASE_URL")).toContain(`:${passwords.at(-1)}@db.internal`);
});

describe.each(["aws", "gcp"] as const)("what a plan on %s deletes (#540)", (id) => {
  /** What the approval says of `changes`, and what a plan alone does. */
  async function said(changes: readonly ResourceChange[]) {
    const { deps, engine, provision, approval } = await deployed(id);
    engine.pending = [...changes];
    const before = deps.reporter.text().length;
    await provision({ planOnly: true });
    const alone = deps.reporter.text().slice(before);
    await provision();
    return { alone, approval: approval() };
  }

  it.each([
    [DATABASE[id], "the app's database with all its data"],
    [CACHE[id], "the app's cache with everything in it"],
    [SERVER[id], "the app's server with everything on its disk"],
  ])("names %s, with its data", async (address, what) => {
    const gone = await said([change(address, "delete")]);
    for (const text of [gone.approval, gone.alone]) {
      expect(text).toContain(what);
      expect(text).not.toMatch(/makes (an empty|a new) one/);
    }
    const anew = await said([change(address, "replace")]);
    for (const text of [anew.approval, anew.alone]) {
      expect(text).toContain(what);
      expect(text).toMatch(/makes (an empty|a new) one in its place/);
    }
  });

  it.each(["delete", "replace"] as const)(
    "never plans to %s the bucket of a design that has it: it stops, and names it",
    async (action) => {
      const { deps, engine, plan, provision } = await deployed(id);
      const [type = "", name = ""] = BUCKET[id].split(".");
      const instances = [
        { schema_version: 0, attributes: { bucket: "the-apps-files", name: "the-apps-files" } },
      ];
      await writeManagedState(deps, plan, {
        resources: [{ mode: "managed", type, name, provider: "", instances }],
      });
      engine.pending = [change(BUCKET[id], action)];
      engine.applied = 0;
      const asked = () => (deps.approvalHandler as ScriptedApprovalHandler).requests.length;
      const before = asked();
      await expect(provision()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/the-apps-files.*Nothing was changed/s),
        hint: expect.stringMatching(action === "delete" ? /components\.storage/ : /region/),
      });
      expect([asked(), engine.applied]).toEqual([before, 0]);
      await provision({ planOnly: true });
      expect(deps.reporter.text()).toContain("the-apps-files");
    },
  );

  it("names each once, and one made under another name in the same plan", async () => {
    const { approval } = await said([
      change(DATABASE[id], "delete"),
      change(`${DATABASE[id]}_new`, "create"),
      change(CACHE[id], "delete"),
    ]);
    expect(approval.match(/all its data/g)).toHaveLength(1);
    expect(approval).toMatch(/all its data, and makes an empty one in its place/);
    expect(approval).toMatch(/everything in it, such as queued jobs and sessions\./);
  });

  it("says nothing while no data goes", async () => {
    const { approval, alone } = await said([
      change(DATABASE[id], "update"),
      change("example_policy.app", "delete"),
    ]);
    for (const text of [approval, alone]) expect(text).not.toMatch(/deletes the app's/);
  });
});

describe("a plan that changes the size of an app's server (#575)", () => {
  const RESIZES = {
    aws: ["aws_instance.app", "instance_type", "t4g.small", "t4g.medium"],
    azure: ["azurerm_linux_virtual_machine.app", "size", "Standard_B2s", "Standard_B2ms"],
    gcp: ["google_compute_instance.app", "machine_type", "e2-small", "e2-medium"],
  } as const;

  it.each(["aws", "azure", "gcp"] as const)("says that %s stops and starts it", async (id) => {
    const { deps, engine, provision, approval } = await deployed(id);
    const [address, field, small, large] = RESIZES[id];
    const said = async (action: Action, before: string, after: string) => {
      engine.pending = [change(address, action)];
      const type = address.split(".")[0] ?? "";
      const values = { before: { [field]: before }, after: { [field]: after } };
      engine.pendingJson = [{ address, type, change: values }];
      const start = deps.reporter.text().length;
      await provision({ planOnly: true });
      const alone = deps.reporter.text().slice(start);
      await provision();
      return [alone, approval()];
    };
    for (const text of await said("update", small, large)) {
      expect(text).toContain(`the size of the app's server from ${small} to ${large}`);
      expect(text).toContain("stops and starts it, and the app is down for that time");
      expect(text).not.toContain("another address");
    }
    // Another change of the server leaves it running, and one made anew is another text.
    for (const text of await said("update", small, small)) expect(text).not.toContain("stops and");
    for (const text of await said("replace", small, large)) expect(text).not.toContain("stops and");
  });

  it("says it of the other changes that Google Cloud stops a server for", async () => {
    const { deps, engine, provision, approval } = await deployed("gcp");
    const [address, , small, large] = RESIZES.gcp;
    const server = (email: string, subnetwork: string, nat: string, size: string = small) => ({
      machine_type: size,
      service_account: [{ email, scopes: ["cloud-platform"] }],
      network_interface: [{ subnetwork, access_config: [{ nat_ip: nat }] }],
    });
    const before = server("a@x", "net-1", "203.0.113.7");
    const said = async (after: object) => {
      engine.pending = [change(address, "update")];
      engine.pendingJson = [
        { address, type: "google_compute_instance", change: { before, after } },
      ];
      const start = deps.reporter.text().length;
      await provision({ planOnly: true });
      const alone = deps.reporter.text().slice(start);
      await provision();
      expect(/This plan changes the .*?down for that time\./.exec(approval())?.[0]).toBe(
        /This plan changes the .*?down for that time\./.exec(alone)?.[0],
      );
      return alone;
    };
    const stops = "which stops and starts it, and the app is down for that time.";
    expect(await said(server("b@x", "net-1", "203.0.113.7"))).toContain(
      `This plan changes the service account of the app's server, ${stops}`,
    );
    expect(await said(server("a@x", "net-2", "203.0.113.7"))).toContain(
      `This plan changes the network interface of the app's server, ${stops}`,
    );
    expect(await said(server("b@x", "net-1", "203.0.113.7", large))).toContain(
      `the size of the app's server from ${small} to ${large} and its service account, ${stops}`,
    );
    // An address or a label changes while it runs.
    expect(await said(server("a@x", "net-1", "203.0.113.8"))).not.toContain("stops and starts");
  });
});

describe("what a plan on azure deletes (#540)", () => {
  const PARTS = [
    [DATABASE.azure, "Its database is deleted"],
    ["azapi_resource.cache", "Its cache is deleted"],
    ["azurerm_storage_account.app", "Its storage account is deleted"],
    [SERVICE.azure, "Its Container App is deleted"],
  ] as const;

  it.each(["delete", "replace"] as const)(
    "names each part once, in the approval and in a plan alone (%s)",
    async (action) => {
      const { deps, engine, provision, approval } = await deployed("azure");
      engine.pending = PARTS.map(([address]) => change(address, action));
      const before = deps.reporter.text().length;
      await provision({ planOnly: true });
      const alone = deps.reporter.text().slice(before);
      await provision();
      for (const text of [alone, approval()]) {
        for (const [, says] of PARTS) expect(text.split(says)).toHaveLength(2);
        // The other clouds' words for the same.
        expect(text).not.toMatch(/deletes the app's/);
        expect(text.match(/with all its data|without its data/g)).toHaveLength(1);
      }
    },
  );

  it("says nothing while no data goes", async () => {
    const { engine, provision, approval } = await deployed("azure");
    engine.pending = [change(DATABASE.azure, "update"), change("example_policy.app", "delete")];
    await provision();
    expect(approval()).not.toMatch(/ is deleted|deletes the app's/);
  });
});

describe("a design that changes what is deployed (#540)", () => {
  /** What `opscrew design` says of the data, run twice before any provision. */
  async function twice(id: Cloud, setFlags: readonly string[], resources?: unknown[]) {
    const { deps, plan } = await deployed(id);
    if (resources !== undefined) await writeManagedState(deps, plan, { resources });
    const run = async (flags?: readonly string[]) => {
      const before = deps.reporter.text().length;
      await runDesign(deps, flags === undefined ? {} : { setFlags: flags });
      return { shown: deps.reporter.text().slice(before) };
    };
    return { first: await run(setFlags), second: await run(), run };
  }

  it("says each time that AWS deletes the database for one of another kind", async () => {
    const { first, second, run } = await twice("aws", ["database.service=rds-mysql"]);
    for (const { shown } of [first, second]) {
      expect(shown).toMatch(
        /PostgreSQL.*MySQL.*deletes the app's database with all its data, and makes an empty one/s,
      );
    }
    // Back to what it has: nothing is lost any more.
    const back = await run(["database.service=rds-postgres"]);
    expect(back.shown).not.toContain("deletes the app's database");
  });

  it("says each time that Azure deletes the database for one of another kind", async () => {
    const { first, second, run } = await twice("azure", ["database.service=flexible-mysql"]);
    for (const { shown } of [first, second]) {
      expect(shown.split("Its database is deleted and made anew without its data")).toHaveLength(2);
    }
    const back = await run(["database.service=flexible-postgres"]);
    expect(back.shown).not.toContain("Its database is deleted");
  });

  it("says each time that AWS deletes one without encryption for one with it", async () => {
    // Turned off in `opscrew/plan.yaml` by hand, which a design doesn't keep.
    const plain = held(DATABASE.aws, { engine: "postgres", storage_encrypted: false });
    const { first, second } = await twice("aws", [], [plain, held(SERVICE.aws)]);
    for (const { shown } of [first, second]) {
      expect(shown).toMatch(/only for a new one.*deletes the app's database with all its data/s);
    }
  });

  it("says each time that Google Cloud can't make a database one of another kind", async () => {
    const { first, second } = await twice("gcp", ["database.service=cloud-sql-mysql"]);
    for (const { shown } of [first, second]) {
      expect(shown).toMatch(/Google Cloud can't turn.*PostgreSQL.*MySQL/s);
      expect(shown).not.toContain("deletes the app's database");
    }
  });

  it.each(["aws", "gcp"] as const)(
    "says each time what %s has that it no longer makes",
    async (id) => {
      const { first, second } = await twice(
        id,
        [],
        [POSTGRES[id], held(CACHE[id]), held(BUCKET[id]), held(SERVICE[id])],
      );
      for (const { shown } of [first, second]) {
        expect(shown).toContain("deletes the app's cache with everything in it");
        // The design keeps the bucket.
        expect(shown).not.toMatch(/no bucket/);
        expect(shown).not.toContain("the app's database with all its data");
      }
    },
  );

  it.each([
    ["aws", "ecs-fargate", "ec2-compose"],
    ["azure", "container-apps", "app-service"],
    ["azure", "container-apps", "vm-compose"],
    ["gcp", "cloud-run", "compute-engine"],
  ] as const)("says each time that an app on %s moves from %s to %s", async (id, from, to) => {
    const { first, second, run } = await twice(id, [`compute=${to}`]);
    for (const { shown } of [first, second]) {
      expect(shown).toContain(`The app moves from ${from} to ${to}`);
    }
    expect((await run([`compute=${from}`])).shown).not.toContain("The app moves from");
  });

  it.each([
    ["container-apps", "app-service", "azurerm_container_app.app", "azurerm_linux_web_app.app"],
    ["app-service", "container-apps", "azurerm_linux_web_app.app", "azurerm_container_app.app"],
    ["vm-compose", "app-service", "azurerm_linux_virtual_machine.app", "azurerm_linux_web_app.app"],
  ] as const)(
    "says that an app on Azure leaves %s for %s when a move the other way stopped halfway",
    async (from, to, leaves, stays) => {
      const { deps, plan } = await deployed("azure", { setFlags: [`compute=${to}`] });
      await writeManagedState(deps, plan, { resources: [POSTGRES.azure, held(stays)] });
      await runDesign(deps, { setFlags: [`compute=${from}`] });
      const resources = [POSTGRES.azure, held(stays), held(leaves)];
      await writeManagedState(deps, plan, { resources });
      const before = deps.reporter.text().length;
      await runDesign(deps, { setFlags: [`compute=${to}`] });
      const shown = deps.reporter.text().slice(before);
      expect(shown).toContain(`The app moves from ${from} to ${to}`);
      expect(shown.includes("everything on its disk")).toBe(from === "vm-compose");
    },
  );

  it("gives a new database on AWS the disk asked for, and refuses another for one that is there", async () => {
    const flag = "database.storageGb=64";
    const { deps, plan } = await deployed("aws", { setFlags: [flag] });
    const file = join(deps.paths.root, plan.infra.dir, "database.tf");
    expect(await readFile(file, "utf8")).toMatch(/allocated_storage\s+= 64\n/);
    const holds = (gb: number) =>
      writeManagedState(deps, plan, {
        resources: [
          held(DATABASE.aws, {
            engine: "postgres",
            storage_encrypted: true,
            allocated_storage: gb,
          }),
          held(SERVICE.aws),
        ],
      });
    await holds(64);
    await expect(runDesign(deps, { setFlags: ["database.storageGb=100"] })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /database.*had 64 GB at the last apply; if you enlarged it since, leave out the `--set`/,
      ),
      hint: expect.stringMatching(/RDS console.*later plans leave/s),
    });
    // The one it was made with stays a choice, whatever its user made of the disk since.
    await holds(200);
    expect((await runDesign(deps, {})).plan.target).toMatchObject({ choices: [flag] });
    await runDesign(deps, { setFlags: ["database.storageGb=200"] });
    // One of another kind is made anew, with the disk asked for.
    await runDesign(deps, { setFlags: ["database.service=rds-mysql", "database.storageGb=30"] });
  });

  it("gives a new database on Google Cloud the disk asked for, and refuses another for one that is there", async () => {
    const flag = "database.diskGb=64";
    const { deps, plan } = await deployed("gcp", { setFlags: [flag] });
    const file = join(deps.paths.root, plan.infra.dir, "database.tf");
    expect(await readFile(file, "utf8")).toMatch(/disk_size\s+= 64\n/);
    const holds = (gb: number) =>
      writeManagedState(deps, plan, {
        resources: [
          held(DATABASE.gcp, { database_version: "POSTGRES_16", settings: [{ disk_size: gb }] }),
          held(SERVICE.gcp),
        ],
      });
    await holds(64);
    await expect(runDesign(deps, { setFlags: ["database.diskGb=100"] })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/had 64 GB at the last apply.*--set database\.diskGb/),
      hint: expect.stringMatching(/Google Cloud console.*later plans leave/s),
    });
    await holds(200);
    expect((await runDesign(deps, {})).plan.target).toMatchObject({ choices: [flag] });
    await runDesign(deps, { setFlags: ["database.diskGb=200"] });
  });

  it.each([
    ["flexible-postgres", "flexible-mysql", 45],
    ["flexible-mysql", "flexible-postgres", 32],
  ] as const)(
    "gives a new %s on Azure the disk asked for, and refuses another for one that is there",
    async (service, other, others) => {
      const flags = [`database.service=${service}`, "database.storageGb=64"];
      const { deps, plan } = await deployed("azure", { setFlags: flags });
      const file = join(deps.paths.root, plan.infra.dir, "database.tf");
      const mysql = service === "flexible-mysql";
      expect(await readFile(file, "utf8")).toMatch(
        mysql ? /size_gb\s+= 64\n/ : /storage_mb\s+= 65536\n/,
      );
      const holds = (gb: number) => {
        const disk = mysql ? { storage: [{ size_gb: gb }] } : { storage_mb: gb * 1024 };
        const type = mysql ? "azurerm_mysql_flexible_server" : "azurerm_postgresql_flexible_server";
        const attributes = {
          name: "opscrew-shop-api-prod-0a1b2c3d-db",
          geo_redundant_backup_enabled: false,
          ...disk,
        };
        return writeManagedState(deps, plan, {
          resources: [held(`${type}.app`, attributes), held(SERVICE.azure)],
        });
      };
      await holds(64);
      const larger = "database.storageGb=128";
      const before = await readFile(deps.paths.files.plan, "utf8");
      await expect(runDesign(deps, { setFlags: [larger] })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /at Azure had 64 GB at the last apply; if you enlarged it since, leave out the `--set`/,
        ),
        hint: expect.stringMatching(/Azure portal \(Compute \+ storage\).*can't make it smaller/s),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
      const config = async (...setFlags: string[]) => {
        const { target } = (await runDesign(deps, { setFlags })).plan;
        return target.provider === "azure" ? target.components.database?.config : undefined;
      };
      // Its user, or Azure, made it larger since: OpsCrew takes that size.
      await holds(256);
      expect(await config()).toMatchObject({ storageGb: 256 });
      expect(await config("database.storageGb=256")).toMatchObject({ storageGb: 256 });
      // One that is made anew has the disk asked for, for whatever reason it is.
      expect(await config("database.geoRedundantBackup=true", larger)).toMatchObject({
        storageGb: 128,
      });
      await config("database.geoRedundantBackup=false");
      const kind = [`database.service=${other}`, `database.storageGb=${others}`];
      expect(await config(...kind)).toMatchObject({ storageGb: others });
    },
  );

  it.each(["aws", "azure", "gcp"] as const)(
    "leaves open on %s what the user opened with a reason, until the user closes it",
    async (id) => {
      const { deps, plan } = await deployed(id);
      const { plan: file } = deps.paths.files;
      const { guardrails } = plan.target as { guardrails: Record<string, boolean> };
      const opened = {
        guardrails: { ...guardrails, privateDatabase: false },
        exceptions: [{ guardrail: "privateDatabase", reason: "A reporting tool reads it." }],
      };
      const target = { ...plan.target, ...opened };
      await writeArtifact("plan", file, { ...plan, target } as unknown as typeof plan);
      const first = await runDesign(deps, {});
      expect(first.plan.target).toMatchObject(opened);
      expect((await runDesign(deps, {})).plan.target).toEqual(first.plan.target);
      const other = await runDesign(deps, { optionId: `${id}-production-ha` });
      expect(other.plan.target).toMatchObject(opened);
      const flag = "guardrails.privateDatabase=true";
      const closed = await runDesign(deps, { setFlags: [flag] });
      expect(closed.plan.target).toMatchObject({ guardrails: { privateDatabase: true } });
    },
  );

  it.each([
    ["aws", "ec2-compose", "ecs-fargate", SERVER.aws],
    ["azure", "vm-compose", "container-apps", "azurerm_linux_virtual_machine.app"],
  ] as const)("says on %s that a server goes with its disk", async (id, from, to, server) => {
    const { deps, plan } = await deployed(id, { setFlags: [`compute=${from}`] });
    await writeManagedState(deps, plan, { resources: [POSTGRES[id], held(server)] });
    await runDesign(deps, { setFlags: [`compute=${to}`] });
    expect(deps.reporter.text()).toMatch(
      new RegExp(`moves from ${from} to ${to}.*everything on its disk`),
    );
  });
});
