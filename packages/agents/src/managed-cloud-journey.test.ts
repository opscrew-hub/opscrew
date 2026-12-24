/**
 * An app chosen on AWS, Azure or Google Cloud, from its design to the settings it runs with (issue
 * #540): its values, its database's password and address, a terminal closed halfway, and
 * `opscrew rotate`. Every cloud is a fake.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ManagedCloudAppServices,
  ManagedCloudConnector,
  ManagedCloudProviderId,
} from "@opscrew/contracts";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAwsDestroy } from "./aws/operations";
import { runAzureDestroy } from "./azure/operations";
import { previewDesignOptions, runDesign } from "./design";
import { runGcpDestroy } from "./gcp/operations";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import type { ScriptedApprovalHandler } from "./testing/deps";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "./testing/managed-cloud";

const APP_SERVICES: ManagedCloudAppServices = {
  database: { engine: "postgres" },
  cache: { tls: true },
};
const APP_SECRET = "the-users-own-value";

const FACTS: NonNullable<ManagedCloudProjectOptions["facts"]> = {
  envVars: [
    { name: "APP_SECRET", files: ["src/auth.ts"], clientExposed: false, secretLikely: true },
    { name: "AUTH_SECRET", files: ["src/auth.ts"], clientExposed: false, secretLikely: true },
    { name: "DATABASE_URL", files: ["src/db.ts"], clientExposed: false, secretLikely: true },
    {
      name: "PAGE_SIZE",
      files: ["src/list.ts"],
      clientExposed: false,
      secretLikely: false,
      hasDefault: true,
    },
    { name: "REDIS_URL", files: ["src/cache.ts"], clientExposed: false, secretLikely: true },
    { name: "SUPPORT_EMAIL", files: ["src/mail.ts"], clientExposed: false, secretLikely: false },
  ],
  services: [
    { kind: "postgres", evidence: ["dependency:prisma"], variable: "DATABASE_URL" },
    { kind: "redis", evidence: ["dependency:ioredis"], variable: "REDIS_URL" },
  ],
};

const outputsOf = (id: ManagedCloudProviderId): Record<string, unknown> => ({
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
  cache_host: "cache.internal",
  cache_port: 6380,
  app_endpoint: "app.example.net",
  app_fqdn: "app.example.net",
  ...(id === "azure" ? { key_vault_uri: "https://shop.vault.example/" } : {}),
});

/** The cloud's secret store and database, as far as a test looks at them. */
function fakeStore() {
  const values = new Map<string, string>();
  const passwords: string[] = [];
  let failing: "password" | "write" | undefined;
  // AWS's path, and Google Cloud's id with the app and environment.
  const last = (name: string) =>
    (name.split("/").at(-1) ?? name).replace(/^opscrew_shop-api_prod_/, "");
  const cloud: Partial<ManagedCloudConnector> = {
    storedSecrets: async ({ names }) => names.filter((name) => values.has(name)),
    setDatabasePassword: async ({ password }) => {
      if (failing === "password") throw new Error("the database is not ready");
      passwords.push(password);
    },
    writeSecrets: async ({ secrets }) => {
      if (failing === "write") throw new Error("the store refused it");
      for (const { name, value } of secrets) values.set(last(name), value);
      return { written: secrets.map(({ name }) => name) };
    },
  };
  return {
    values,
    passwords,
    cloud,
    fail: (what: typeof failing) => {
      failing = what;
    },
  };
}

async function project(id: ManagedCloudProviderId, options: ManagedCloudProjectOptions = {}) {
  const store = fakeStore();
  const { SUPPORT_EMAIL, ...given } = options.env ?? {
    APP_SECRET,
    SUPPORT_EMAIL: "help@example.com",
  };
  const made = await managedCloudProject(id, {
    deployed: false,
    facts: FACTS,
    appServices: APP_SERVICES,
    outputs: outputsOf(id),
    cloud: store.cloud,
    ...options,
    env: given,
  });
  const { deps, engine } = made;
  engine.pending = [
    { address: "example.app", type: "example", name: "app", action: "create", destroys: false },
  ] as unknown as typeof engine.pending;
  const env = { ...deps.env };
  if (SUPPORT_EMAIL !== undefined) {
    // A plain variable comes from the values file: the terminal's own is the terminal's.
    env.OPSCREW_APP_ENV_FILE = "values.env";
    await writeFile(join(deps.paths.root, "values.env"), `SUPPORT_EMAIL=${SUPPORT_EMAIL}\n`);
  }
  /** `opscrew provision` with the values file a script would name. */
  const provision = async (input: { planOnly?: boolean } = {}) => {
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const result = await provisionWithValues(id, { ...deps, env }, { plan, engine, ...input });
    if (result.applied) {
      engine.pending = [];
      await writeManagedState(deps, plan);
      if (id === "gcp") {
        engine.resources = [...store.values.keys()].map(
          (name) => `google_secret_manager_secret.env["${name}"]`,
        );
      }
    }
    return result;
  };
  return { ...made, store, provision, env };
}

describe("the Google Cloud project of a first provision (#540)", () => {
  it("is the one the terminal names at the design", async () => {
    const { plan } = await project("gcp", { env: { GOOGLE_CLOUD_PROJECT: "shop-project" } });
    expect(plan.target).toMatchObject({ pins: { projectId: "shop-project" } });
  });

  it("must be named before anything is approved", async () => {
    const { deps, engine, provision } = await project("gcp");
    const { plan } = engine;
    engine.plan = async (...input) => ({
      ...(await plan(...input)),
      planJson: { variables: { project_id: { value: "replace-with-gcp-project-id" } } },
    });
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringContaining("names no Google Cloud project"),
      hint: expect.stringContaining("opscrew design --set pins.projectId=<project id>"),
    });
    expect(engine.applied).toBe(0);
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    expect(requests.map(({ kind }) => kind)).not.toContain("iac-apply");
  });
});

/** The addresses an earlier OpsCrew's infrastructure on Google Cloud held. */
const EARLIER = [
  'google_secret_manager_secret.app["APP_SECRET"]',
  'google_secret_manager_secret.app["AUTH_SECRET"]',
  'google_secret_manager_secret_iam_member.runtime_accessor["APP_SECRET"]',
  "google_memorystore_instance.app",
];

describe("an app an earlier OpsCrew deployed on Google Cloud (#540)", () => {
  async function earlierApp(env: Record<string, string> = {}) {
    const old: Record<string, string> = {
      APP_SECRET: "the-old-app-secret",
      AUTH_SECRET: "the-old-auth-secret",
      DATABASE_URL: "postgresql://me@10.0.0.9/shop",
    };
    const made = await project("gcp", {
      env: { SUPPORT_EMAIL: "help@example.com", ...env },
      appServices: { ...APP_SERVICES, cache: { tls: false } },
    });
    const { cloud } = made;
    cloud.earlierSecrets = async ({ names }) =>
      Object.entries(old).flatMap(([name, value]) => (names.includes(name) ? { name, value } : []));
    await writeManagedState(made.deps, made.plan);
    made.engine.resources = [...EARLIER];
    return made;
  }

  it("keeps its values, which move to the app's own secrets; the old ones stay", async () => {
    const { deps, store, provision, plan } = await earlierApp();
    await provision();
    expect(store.values.get("APP_SECRET")).toBe("the-old-app-secret");
    expect(store.values.get("AUTH_SECRET")).toBe("the-old-auth-secret");
    // The address the user gave it stays, with its password.
    expect(store.values.get("DATABASE_URL")).toBe("postgresql://me@10.0.0.9/shop");
    expect(store.passwords).toEqual([]);
    const infra = join(deps.paths.root, plan.infra.dir);
    expect(await readFile(join(infra, "earlier.tf"), "utf8")).toContain("destroy = false");
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const { details = "" } = requests.find(({ kind }) => kind === "iac-apply") ?? {};
    expect(details).toMatch(
      /secrets APP_SECRET and AUTH_SECRET.*old Memorystore cache.*only leave/,
    );
    expect(details).toContain("writes APP_SECRET, AUTH_SECRET");
    const said = deps.reporter.text();
    expect(said).toMatch(/until its next deploy[\s\S]*still costs/);
    for (const text of [details, said, JSON.stringify(deps.audit.entries)]) {
      expect(text).not.toContain("the-old-");
    }
    // Once done, the file goes, and nobody is told that it deletes anything.
    await provision();
    await expect(readFile(join(infra, "earlier.tf"), "utf8")).rejects.toThrow();
    expect(deps.reporter.text()).not.toContain("Removed earlier.tf");
  });

  it("finishes a run that stopped before the values moved", async () => {
    const { engine, store, provision } = await earlierApp();
    store.fail("write");
    await expect(provision()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    engine.pending = [];
    engine.resources = [];
    store.fail(undefined);
    await provision();
    expect(store.values.get("APP_SECRET")).toBe("the-old-app-secret");
  });

  it("takes the terminal's value over the old one", async () => {
    const { store, provision } = await earlierApp({ APP_SECRET });
    await provision();
    expect(store.values.get("APP_SECRET")).toBe(APP_SECRET);
  });

  it("keeps its bucket at a new design", async () => {
    const { deps, plan } = await earlierApp();
    const storage = { service: "gcs", why: "x", alternatives: [], monthlyCostUsd: 1, config: {} };
    if (plan.target.provider !== "gcp") throw new Error("not Google Cloud's plan");
    const components = { ...plan.target.components, storage };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      target: { ...plan.target, components },
    });
    const again = await runDesign(deps, { optionId: "gcp-balanced" });
    expect(again.plan.target).toMatchObject({ components: { storage } });
  });
});

/** What a design's `--set` gives each cloud, and where the plan has it. */
const CHOICES = {
  aws: {
    flags: ["pins.existingVpcId=vpc-0123456789abcdef0", "database.instanceClass=db.t4g.small"],
    other: "database.instanceClass=db.t4g.micro",
    kept: {
      pins: { existingVpcId: "vpc-0123456789abcdef0" },
      components: { database: { config: { instanceClass: "db.t4g.small" } } },
    },
    changed: { components: { database: { config: { instanceClass: "db.t4g.micro" } } } },
  },
  gcp: {
    flags: [
      "pins.existingVpcId=projects/shop-project/global/networks/shared",
      "compute.service=compute-engine",
      "compute.config.machineType=e2-medium",
    ],
    other: "compute=cloud-run",
    kept: {
      compute: "compute-engine",
      pins: { existingVpcId: "projects/shop-project/global/networks/shared" },
      components: { compute: { config: { machineType: "e2-medium" } } },
    },
    changed: { compute: "cloud-run" },
  },
} as const;

describe.each(["aws", "gcp"] as const)("a new design of an app on %s (#540)", (id) => {
  const optionId = `${id}-balanced`;
  const { flags, other, kept, changed } = CHOICES[id];

  it("keeps what --set chose, until another is given", async () => {
    const { deps } = await project(id, { setFlags: flags });
    const again = await runDesign(deps, { optionId });
    expect(again.plan.target).toMatchObject(kept);
    expect(deps.reporter.text()).toMatch(/Kept from the earlier design: .*existingVpcId=/);
    // And once more, from the plan that was itself kept.
    expect((await runDesign(deps, { optionId })).plan.target).toMatchObject(kept);
    const third = await runDesign(deps, { optionId, setFlags: [other] });
    expect(third.plan.target).toMatchObject({ ...changed, pins: kept.pins });
    expect((await runDesign(deps, { optionId })).plan.target).toMatchObject(changed);
  });

  it("takes the compute of another option, and keeps the rest", async () => {
    const compute = id === "aws" ? "ec2-compose" : "compute-engine";
    const { deps } = await project(id, { setFlags: [...flags, `compute=${compute}`] });
    const { target } = (await runDesign(deps, { optionId: `${id}-production-ha` })).plan;
    expect(target).toMatchObject({ pins: kept.pins });
    expect(target).not.toMatchObject({ compute });
  });

  it("keeps the network of a plan that doesn't list its choices", async () => {
    const { deps, plan } = await project(id, { setFlags: flags });
    if (plan.target.provider !== id) throw new Error(`not a plan on ${id}`);
    const { choices: _choices, ...target } = plan.target;
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, target } as typeof plan);
    expect((await runDesign(deps, { optionId })).plan.target).toMatchObject({ pins: kept.pins });
  });

  it("leaves a deployed app in its region, and says so", async () => {
    const { deps, plan } = await project(id);
    const { region } = CLOUD_FACTS[id];
    await writeManagedState(deps, plan);
    const { requirements: file } = deps.paths.files;
    const requirements = await readArtifact("requirements", file);
    await writeArtifact("requirements", file, { ...requirements, region: "us-east" });
    expect((await runDesign(deps, { optionId })).plan.target).toMatchObject({ region });
    expect(deps.reporter.text()).toContain(`The app stays in ${region}`);
  });

  it("names a kept choice that no longer fits", async () => {
    const { deps, plan } = await project(id);
    if (plan.target.provider !== id) throw new Error(`not a plan on ${id}`);
    const target = { ...plan.target, choices: ["database.service=oracle"] };
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, target } as typeof plan);
    await expect(runDesign(deps, { optionId })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      hint: expect.stringMatching(/database\.service=oracle.*target\.choices/),
    });
  });
});

describe("an app on a Compute Engine server (#540)", () => {
  it("gets the same values, and its deploy only their names", async () => {
    const { deps, plan, store, provision } = await project("gcp", {
      setFlags: ["compute=compute-engine"],
      outputs: { ...outputsOf("gcp"), app_endpoint: "203.0.113.10" },
    });
    await provision();
    const [password = "?"] = store.passwords;
    expect(store.values.get("DATABASE_URL")).toContain(`:${password}@db.internal`);
    const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
    expect(workflow).toContain('"DATABASE_URL":"opscrew_shop-api_prod_DATABASE_URL"');
    expect(workflow).not.toContain(password);
  });
});

describe.each(MANAGED_CLOUDS)("an app designed and provisioned on %s (#540)", (id) => {
  it("lists every variable the app reads, and which OpsCrew fills", async () => {
    const { plan } = await project(id);
    const source = Object.fromEntries(plan.app.env.map((v) => [v.name, v.source]));
    expect(source).toMatchObject({
      APP_SECRET: "user",
      AUTH_SECRET: "generated",
      DATABASE_URL: "derived",
      REDIS_URL: "derived",
      SUPPORT_EMAIL: "user",
    });
    expect(plan.app.env.find(({ name }) => name === "PAGE_SIZE")?.optional).toBe(true);
    // It has no Dockerfile, which its first deploy builds the image from.
    expect(plan.codeChanges.map(({ kind }) => kind)).toContain("dockerfile");
  });

  it("gives the running app all of them, and the database a password of OpsCrew's", async () => {
    const { deps, store, provision } = await project(id);
    const { applied } = await provision();
    const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(applied).toBe(true);
    const [password = ""] = store.passwords;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(Object.fromEntries(store.values)).toEqual({
      APP_SECRET,
      AUTH_SECRET: expect.stringMatching(/\S{32,}/),
      DATABASE_URL: `postgresql://opscrew:${password}@db.internal:5432/app?sslmode=require`,
      REDIS_URL: "rediss://cache.internal:6380",
      SUPPORT_EMAIL: "help@example.com",
    });
    const texts = JSON.stringify([asked, deps.audit.entries, deps.reporter.text()]);
    expect(texts).toContain("OpsCrew sets a password of its own for the database's user");
    expect(texts).toContain("DATABASE_URL");
    for (const value of [password, APP_SECRET, store.values.get("AUTH_SECRET") ?? "?"]) {
      expect(texts).not.toContain(value);
    }
  });

  it("puts no value in a file of the repository, only names", async () => {
    const { deps, store, provision } = await project(id);
    const { renderedFiles } = await provision();
    const [password = "?"] = store.passwords;
    expect(renderedFiles.length).toBeGreaterThan(0);
    for (const file of renderedFiles) {
      const text = await readFile(join(deps.paths.root, file), "utf8");
      for (const value of [password, APP_SECRET, store.values.get("AUTH_SECRET") ?? "?"]) {
        expect(text, file).not.toContain(value);
      }
    }
  });

  it("asks nothing and writes nothing again when nothing changed", async () => {
    const { engine, cloud, provision } = await project(id);
    await provision();
    cloud.calls.length = 0;
    const applied = engine.applied;
    expect((await provision()).applied).toBe(false);
    expect(engine.applied).toBe(applied);
    const methods = cloud.calls.map(({ method }) => method);
    expect(methods).not.toContain("writeSecrets");
    expect(methods).not.toContain("setDatabasePassword");
  });

  it("writes only a changed value", async () => {
    const { store, provision, env, cloud } = await project(id);
    await provision();
    cloud.calls.length = 0;
    env.APP_SECRET = "another-value";
    await provision();
    expect(store.values.get("APP_SECRET")).toBe("another-value");
    expect(store.passwords).toHaveLength(1);
    const writes = cloud.calls.filter(({ method }) => method === "writeSecrets");
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toContain("DATABASE_URL");
  });

  it.each(["password", "write"] as const)(
    "finishes a first run that stopped at the %s, with no change of the infrastructure",
    async (step) => {
      const { deps, engine, store, provision, plan } = await project(id);
      store.fail(step);
      await expect(provision()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
      expect(store.values.size).toBe(0);
      // The apply went through, so its state is there and the next plan finds nothing to change.
      engine.pending = [];
      await writeManagedState(deps, plan);
      const before = store.passwords[0];
      store.fail(undefined);
      await provision();
      const password = store.passwords.at(-1);
      expect(password).toBeDefined();
      if (before !== undefined) expect(password).toBe(before);
      expect(store.values.get("DATABASE_URL")).toContain(`:${password}@db.internal`);
      expect(store.values.get("APP_SECRET")).toBe(APP_SECRET);
    },
  );

  it("writes what the store lost, a new database's password with it", async () => {
    const { store, provision } = await project(id);
    await provision();
    store.values.clear();
    await provision();
    expect(store.passwords).toHaveLength(2);
    expect(store.values.get("DATABASE_URL")).toContain(`:${store.passwords[1]}@db.internal`);
    expect(store.values.get("APP_SECRET")).toBe(APP_SECRET);
  });

  it("gives a database made after a destroy its password, also when that run stops halfway", async () => {
    const { deps, engine, store, provision, plan } = await project(id);
    await provision();
    engine.pending = [
      { address: "example.app", type: "example", name: "app", action: "delete", destroys: true },
    ] as unknown as typeof engine.pending;
    const input = { plan: await readArtifact("plan", deps.paths.files.plan), engine };
    if (id === "aws") await runAwsDestroy(deps, input);
    else if (id === "azure") await runAzureDestroy(deps, input);
    else await runGcpDestroy(deps, input);
    // The cloud's store came back with its old values, as Azure's vault does.
    store.fail("password");
    await expect(provision()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    engine.pending = [];
    await writeManagedState(deps, plan);
    store.fail(undefined);
    await provision();
    expect(store.passwords).toHaveLength(2);
    expect(store.values.get("DATABASE_URL")).toContain(`:${store.passwords[1]}@db.internal`);
  });

  it("stops before anything when a value is missing, naming it", async () => {
    const { deps, engine, cloud, provision } = await project(id, { env: { APP_SECRET } });
    await expect(provision()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/SUPPORT_EMAIL has no value.*Nothing was changed\./),
      hint: expect.stringContaining("OPSCREW_APP_ENV_FILE"),
    });
    expect(engine.planned).toEqual([]);
    expect(engine.applied).toBe(0);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("writeSecrets");
    // A plan alone only says it.
    await provision({ planOnly: true });
    expect(deps.reporter.text()).toContain("SUPPORT_EMAIL has no value");
  });

  it("keeps what the store has and this computer doesn't, the database's password with it", async () => {
    const { store, provision, deps } = await project(id);
    for (const name of ["APP_SECRET", "DATABASE_URL", "AUTH_SECRET"]) {
      store.values.set(name, `kept ${name}`);
    }
    await provision();
    expect(store.passwords).toEqual([]);
    expect(store.values.get("DATABASE_URL")).toBe("kept DATABASE_URL");
    expect(store.values.get("AUTH_SECRET")).toBe("kept AUTH_SECRET");
    // One the terminal gives wins.
    expect(store.values.get("APP_SECRET")).toBe(APP_SECRET);
    expect(deps.reporter.text()).toMatch(/AUTH_SECRET and DATABASE_URL stay|stay as/);
  });

  it("gives an app without a database there only its own values", async () => {
    const { store, provision } = await project(id, {
      appServices: {},
      env: {
        APP_SECRET,
        SUPPORT_EMAIL: "help@example.com",
        DATABASE_URL: "postgresql://me@elsewhere.example.com/shop",
        REDIS_URL: "redis://elsewhere.example.com",
      },
    });
    await provision();
    expect(store.passwords).toEqual([]);
    expect(store.values.get("DATABASE_URL")).toBe("postgresql://me@elsewhere.example.com/shop");
  });

  it("rotates the database's password: the new one is set, then written", async () => {
    const { deps, engine, store, provision, cloud } = await project(id);
    await provision();
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const before = store.values.get("DATABASE_URL");
    cloud.calls.length = 0;
    const { names, next } = await rotateCloudAppSecrets(deps, plan, ["database"], { engine });
    expect(names).toEqual(["DATABASE_URL"]);
    expect(next).toContain("now");
    const [old, password] = store.passwords;
    expect(password).not.toBe(old);
    expect(store.values.get("DATABASE_URL")).toBe(before?.replace(old ?? "?", password ?? "?"));
    const order = cloud.calls.map(({ method }) => method);
    expect(order.indexOf("setDatabasePassword")).toBeLessThan(order.indexOf("writeSecrets"));
    // The next provision has nothing to write.
    cloud.calls.length = 0;
    await provision();
    expect(cloud.calls.map(({ method }) => method)).not.toContain("writeSecrets");
  });

  it("rotates a value it generated, and never writes the old one back", async () => {
    const { deps, engine, store, provision, cloud } = await project(id);
    await provision();
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const before = store.values.get("AUTH_SECRET");
    await rotateCloudAppSecrets(deps, plan, ["app:AUTH_SECRET"], { engine });
    const after = store.values.get("AUTH_SECRET");
    expect(after).not.toBe(before);
    cloud.calls.length = 0;
    await provision();
    expect(store.values.get("AUTH_SECRET")).toBe(after);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("writeSecrets");
  });

  it("previews its options without writing a plan, and a re-design keeps the user's edits", async () => {
    const { deps, plan } = await project(id);
    const file = deps.paths.files.plan;
    const own = { name: "EXTRA", secret: true, source: "user" as const };
    await writeArtifact("plan", file, {
      ...plan,
      app: { ...plan.app, env: [...plan.app.env, own] },
    });
    const before = await readFile(file, "utf8");
    const preview = await previewDesignOptions(deps);
    expect(preview.options.map((option) => option.id)).toContain(`${id}-balanced`);
    expect(preview.currentId).toBe(`${id}-balanced`);
    expect(await readFile(file, "utf8")).toBe(before);
    const again = await runDesign(deps, { optionId: `${id}-balanced` });
    expect(again.plan.app.env).toContainEqual(own);
    expect(CLOUD_FACTS[id].compute).toBe((again.plan.target as { compute?: string }).compute);
  });
});
