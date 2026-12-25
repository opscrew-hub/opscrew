/**
 * An app chosen on AWS, Azure or Google Cloud, from its design to the settings it runs with (issue
 * #540): its values, its database's password and address, a terminal closed halfway, and
 * `opscrew rotate`. Every cloud is a fake.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ManagedCloudAppServices,
  ManagedCloudConnector,
  ManagedCloudProviderId,
} from "@opscrew/contracts";
import { type GcpTarget, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAwsDestroy } from "./aws/operations";
import { runAzureDestroy } from "./azure/operations";
import { previewDesignOptions, runDesign } from "./design";
import { databaseTlsText, withDatabaseTls } from "./design/database-tls";
import { runGcpDestroy } from "./gcp/operations";
import { networkRange } from "./network/allocate";
import { buildAppEnvironment } from "./provision/secrets";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import type { AppEnvironment } from "./shared/app-env";
import type { ScriptedApprovalHandler } from "./testing/deps";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "./testing/managed-cloud";
import { readAppValues, recordStoredValues, writeAppValues } from "./values/record";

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
  let failing: "password" | "write" | "halfway" | undefined;
  // AWS's path, and Google Cloud's id with the app and environment.
  const last = (name: string) =>
    (name.split("/").at(-1) ?? name).replace(/^opscrew_shop-api_prod_/, "");
  const cloud: Partial<ManagedCloudConnector> = {
    storedSecrets: async ({ names }) => names.filter((name) => values.has(name)),
    storedValues: async () => [...values].map(([name, value]) => ({ name, value })),
    readDatabase: async ({ service }) => ({
      size: "small",
      storageGb: 20,
      keepsDays: 7,
      version: service.startsWith("cloud-sql") ? "POSTGRES_16" : "16",
    }),
    setDatabasePassword: async ({ password }) => {
      if (failing === "password") throw new Error("the database is not ready");
      passwords.push(password);
    },
    writeSecrets: async ({ secrets }) => {
      if (failing === "write") throw new Error("the store refused it");
      for (const { name, value } of secrets) {
        values.set(last(name), value);
        if (failing === "halfway" && value.startsWith("rediss:"))
          throw new Error("the line dropped");
      }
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
    expect(deps.reporter.text()).toMatch(/another region isn't possible yet/);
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

/** A state as each compute leaves it, with where it is: AWS's says so in the ARNs. */
const PLACES = {
  "ecs-fargate": {
    outputs: { ecr_repository_url: "111122223333.dkr.ecr.eu-central-1.amazonaws.com/shop" },
  },
  "ec2-compose": {
    outputs: { instance_public_ip: "203.0.113.7" },
    resources: [
      {
        // CloudFront's certificate is in us-east-1 for every app.
        mode: "managed",
        type: "aws_acm_certificate",
        provider: 'provider["registry.opentofu.org/hashicorp/aws"].us_east_1',
        instances: [{ attributes: { arn: "arn:aws:acm:us-east-1:111122223333:certificate/1" } }],
      },
      {
        mode: "managed",
        type: "aws_instance",
        provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
        instances: [{ attributes: { arn: "arn:aws:ec2:eu-central-1:111122223333:instance/i-1" } }],
      },
    ],
  },
  "cloud-run": {
    outputs: { artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images" },
  },
  "compute-engine": {
    outputs: { artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images" },
  },
  // OpsCrew 0.2.17's outputs say nothing of a web app's place.
  "app-service": {
    outputs: { app_fqdn: "opscrew-shop-api-prod.azurewebsites.net" },
    resources: [
      {
        mode: "managed",
        type: "azurerm_linux_web_app",
        provider: 'provider["registry.opentofu.org/hashicorp/azurerm"]',
        instances: [
          {
            attributes: {
              id: "/subscriptions/111122223333/resourceGroups/rg-opscrew-shop-api-prod/providers/Microsoft.Web/sites/shop",
              location: "West Europe",
            },
          },
        ],
      },
    ],
  },
} as const;

describe.each([
  ["aws", "ecs-fargate", "eu-central-1", "us-east-1"],
  ["aws", "ec2-compose", "eu-central-1", "us-east-1"],
  ["gcp", "cloud-run", "europe-west1", "us-central1"],
  ["gcp", "compute-engine", "europe-west1", "us-central1"],
  ["azure", "app-service", "westeurope", "northeurope"],
] as const)("where an app on %s (%s) runs (#540)", (id, compute, here, there) => {
  async function deployed(options: ManagedCloudProjectOptions = {}) {
    const made = await project(id, { setFlags: [`compute=${compute}`], ...options });
    const { deps, plan, engine } = made;
    await writeManagedState(deps, plan, PLACES[compute] as Parameters<typeof writeManagedState>[2]);
    engine.outputs = { ...PLACES[compute].outputs };
    engine.resources = ["example.app"];
    const change = async (target: Record<string, unknown>) =>
      writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        target: { ...plan.target, ...target },
      } as typeof plan);
    return { ...made, change };
  }

  it("stays: design refuses another region, and puts the old one back", async () => {
    const { deps, change } = await deployed();
    const { message, hint } = await stopOf(runDesign(deps, { setFlags: [`region=${there}`] }));
    expect(message).toMatch(new RegExp(`runs in .*${here}.*${there}.*Nothing was changed`, "s"));
    expect(hint).toMatch(/isn't possible yet.*opscrew destroy/s);
    // A design of 0.2.17 moved the plan, and lists the region as the user's choice.
    await change({ region: there, choices: [`region=${there}`] });
    expect((await runDesign(deps, {})).plan.target).toMatchObject({ region: here });
    await change({ region: there });
    const back = await runDesign(deps, { setFlags: [`region=${here}`] });
    expect(back.plan.target).toMatchObject({ region: here });
  });

  it.each([true, false])(
    "stops provision before anything else (plan only: %s)",
    async (planOnly) => {
      const { cloud, engine, provision, change } = await deployed();
      await change({ region: there });
      const { message, hint } = await stopOf(provision({ planOnly }));
      expect(message).toMatch(new RegExp(`runs in .*${here}.*${there}.*Nothing was changed`, "s"));
      expect(hint).toMatch(
        new RegExp(`opscrew design --set region=${here}.*isn't possible yet`, "s"),
      );
      expect(cloud.calls).toEqual([]);
      expect(engine.planned).toEqual([]);
    },
  );

  it("is in its account or project, too", async () => {
    if (id !== "gcp") {
      const { cloud, engine, provision } = await deployed();
      const { message, hint } = await stopOf(provision());
      expect(message).toMatch(
        /runs in the (?:AWS account|Azure subscription) 111122223333.*account-1.*Nothing was/s,
      );
      expect(hint).toMatch(/(?:Sign in|AZURE_SUBSCRIPTION_ID) to 111122223333/);
      expect(cloud.calls.map(({ method }) => method)).toEqual(["verifyCredentials"]);
      expect(engine.planned).toEqual([]);
      return;
    }
    const { deps, cloud, provision, change, plan } = await deployed();
    const flag = "pins.projectId=other-project";
    const refused = await stopOf(runDesign(deps, { setFlags: [flag] }));
    expect(refused.message).toMatch(/runs in .*shop-project.*other-project/s);
    await change({ pins: { ...(plan.target as GcpTarget).pins, projectId: "other-project" } });
    const { message, hint } = await stopOf(provision({ planOnly: true }));
    expect(message).toMatch(/shop-project.*other-project.*Nothing was changed/s);
    expect(hint).toContain("--set pins.projectId=shop-project");
    expect(cloud.calls).toEqual([]);
    expect((await runDesign(deps, {})).plan.target).toMatchObject({
      pins: { projectId: "shop-project" },
    });
  });
});

/** The app's variables and the drivers it reads them with. */
const appFacts = (
  reads: readonly string[],
  services: readonly (readonly [kind: string, driver: string, variable?: string])[],
): NonNullable<ManagedCloudProjectOptions["facts"]> => ({
  envVars: reads.map((name) => ({
    name,
    files: ["src/config.ts"],
    clientExposed: false,
    secretLikely: true,
  })),
  services: services.map(([kind, driver, variable]) => ({
    kind: kind as "postgres",
    evidence: [`dependency:${driver}`],
    ...(variable === undefined ? {} : { variable }),
  })),
});

/** `opscrew provision`'s approval of the infrastructure, as the user reads it. */
const approvalOf = (deps: { approvalHandler: unknown }) =>
  (deps.approvalHandler as ScriptedApprovalHandler).requests
    .filter(({ kind }) => kind === "iac-apply")
    .map(({ details = "" }) => details)
    .join("\n");

describe.each(MANAGED_CLOUDS)("TLS to the app's database on %s (#540)", (id) => {
  const optionId = `${id}-balanced`;
  const mysql: ManagedCloudAppServices = { database: { engine: "mysql" } };
  const php = appFacts(["DB_HOST", "DB_PASSWORD"], [["mysql", "ext-pdo_mysql"]]);
  const requireTls = (plan: { target: unknown }) =>
    (plan.target as { components: Record<string, { config: Record<string, unknown> }> }).components
      .database?.config.requireTls;

  it("is required when the app's driver uses it", async () => {
    const { deps, plan, provision } = await project(id);
    expect(requireTls(plan)).toBe(true);
    expect(deps.reporter.text()).not.toContain("without TLS");
    await provision();
    expect(approvalOf(deps)).toContain("The database takes only connections with TLS.");
  });

  it("isn't when OpsCrew can't make the driver use it, and the design and the approval say so", async () => {
    const { deps, plan, provision } = await project(id, {
      facts: php,
      appServices: mysql,
      env: {},
    });
    expect(requireTls(plan)).toBe(false);
    expect(deps.reporter.text()).toMatch(/database also takes connections without TLS/);
    await provision();
    expect(approvalOf(deps)).toMatch(/database also takes connections without TLS/);
  });

  it("stays as it is for a deployed app, whose user is told", async () => {
    const { deps, plan } = await project(id, { appServices: { database: { engine: "postgres" } } });
    await writeManagedState(deps, plan);
    const { architecture: file } = deps.paths.files;
    const before = await readArtifact("architecture", file);
    const { envVars = [], services = [] } = appFacts(["DB_HOST"], [["postgres", "pg"]]);
    await writeArtifact("architecture", file, {
      ...before,
      facts: { ...before.facts, envVars, services },
    });
    const again = await runDesign(deps, { optionId });
    expect(requireTls(again.plan)).toBe(true);
    expect(deps.reporter.text()).toContain("--set database.requireTls=false");
    const changed = await runDesign(deps, { optionId, setFlags: ["database.requireTls=false"] });
    expect(requireTls(changed.plan)).toBe(false);
    expect(requireTls((await runDesign(deps, { optionId })).plan)).toBe(false);
  });

  it("isn't decided for a database an earlier OpsCrew made", async () => {
    const { deps, plan } = await project(id);
    if (plan.target.provider !== id) throw new Error(`not a plan on ${id}`);
    const { database, ...others } = plan.target.components;
    if (database === undefined) throw new Error("no database");
    const { requireTls: _made, ...config } = database.config;
    const components = { ...others, database: { ...database, config } };
    const target = { ...plan.target, components };
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, target } as typeof plan);
    await writeManagedState(deps, plan);
    expect(requireTls((await runDesign(deps, { optionId })).plan)).toBeUndefined();
    const set = runDesign(deps, { optionId, setFlags: ["database.requireTls=false"] });
    if (id !== "aws") expect(requireTls((await set).plan)).toBe(false);
    // RDS reads it from a parameter group, which a running database takes only at a restart.
    else
      await expect(set).rejects.toMatchObject({ hint: expect.stringContaining("rds.force_ssl") });
  });
});

describe("the sign-in to MySQL (#540)", () => {
  it.each(MANAGED_CLOUDS)("needs another driver on MySQL 8.4: %s", async (id) => {
    const { deps, plan } = await project(id, {
      facts: appFacts(["DB_HOST"], [["mysql", "mysql"]]),
      appServices: { database: { engine: "mysql" } },
    });
    const said = deps.reporter.text();
    expect(said).toMatch(/`mysql`, can't sign in to MySQL 8\.4/);
    if (id !== "gcp") return;
    // Cloud SQL's MySQL 8.0, which OpsCrew made before, keeps the old sign-in.
    const attributes = { database_version: "MYSQL_8_0" };
    const type = "google_sql_database_instance";
    await writeManagedState(deps, plan, {
      resources: [
        { mode: "managed", type, name: "app", provider: "example", instances: [{ attributes }] },
      ],
    });
    await runDesign(deps, {});
    const again = deps.reporter.text().slice(said.length);
    expect(again).toContain("runs MySQL 8.0");
    expect(again).not.toContain("can't sign in");
  });
});

describe("TLS to a MySQL database an earlier OpsCrew made (#540)", () => {
  it.each(["azure", "gcp"] as const)(
    "is all it takes on %s, and design says how a driver without it gets in",
    async (id) => {
      const { deps, plan } = await project(id, {
        facts: appFacts(["DB_HOST"], [["mysql", "ext-pdo_mysql"]]),
        appServices: { database: { engine: "mysql" } },
      });
      if (plan.target.provider !== id) throw new Error(`not a plan on ${id}`);
      const { database, ...others } = plan.target.components;
      if (database === undefined) throw new Error("no database");
      const { requireTls: _made, ...config } = database.config;
      const target = {
        ...plan.target,
        components: { ...others, database: { ...database, config } },
      };
      await writeArtifact("plan", deps.paths.files.plan, { ...plan, target } as typeof plan);
      await writeManagedState(deps, plan);
      const before = deps.reporter.text().length;
      await runDesign(deps, { optionId: `${id}-balanced` });
      expect(deps.reporter.text().slice(before)).toMatch(
        /takes only connections with TLS.*--set database\.requireTls=false.*no restart/s,
      );
    },
  );

  it("can't be left out on Google Cloud for a database open to the internet", async () => {
    const guardrails = { privateDatabase: false };
    const components = { database: { service: "cloud-sql-mysql", config: { requireTls: false } } };
    const target = { provider: "gcp", guardrails, components } as unknown as GcpTarget;
    const input = { services: {}, facts: { services: [], languages: [], envVars: [] } };
    expect(() => withDatabaseTls(target, { ...input, deployed: undefined })).toThrow(
      /open to the internet takes only connections with TLS/,
    );
    expect(databaseTlsText(target)).toBe(" The database takes only connections with TLS.");
  });
});

describe("a cache with TLS (#540)", () => {
  const said = async (reads: string[], languages?: "php"[]) => {
    const { deps } = await project("aws", {
      facts: {
        ...appFacts(reads, [["redis", "ioredis"]]),
        ...(languages === undefined ? {} : { languages }),
      },
      appServices: { cache: { tls: true } },
    });
    return deps.reporter.text();
  };

  it("needs an app that reads only the cache's host to turn TLS on, and design says so", async () => {
    expect(await said(["REDIS_HOST", "REDIS_PORT"])).toMatch(
      /cache takes only connections with TLS[\s\S]*REDIS_URL/,
    );
    expect(await said(["REDIS_HOST", "REDIS_URL"])).not.toContain("cache takes only");
    // PHP's clients read it from the host OpsCrew gives them.
    expect(await said(["REDIS_HOST"], ["php"])).not.toContain("cache takes only");
  });
});

describe("a Redis of the user's own (#540)", () => {
  const OWN = "redis://queue.example.com:6379";

  it.each(MANAGED_CLOUDS)("stays the app's on %s, and the approval names it", async (id) => {
    const { deps, store, provision } = await project(id);
    store.values.set("REDIS_URL", OWN);
    await provision();
    expect(store.values.get("REDIS_URL")).toBe(OWN);
    // The database was never the user's.
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
    expect(approvalOf(deps)).toMatch(/REDIS_URL stays as it is.*--set cache\.connect=true/s);
    // And in the next run, with the cache made.
    await provision();
    expect(store.values.get("REDIS_URL")).toBe(OWN);
  });

  it("may be the plan's cache, on another computer than the one that connected it", async () => {
    const { deps, store, provision } = await project("aws");
    await writeManagedState(deps, await readArtifact("plan", deps.paths.files.plan));
    store.values.set("REDIS_URL", "rediss://cache.internal:6380");
    store.values.set("DATABASE_URL", "postgresql://opscrew@db.internal/app");
    await provision();
    for (const text of [approvalOf(deps), deps.reporter.text()]) {
      expect(text).toMatch(/REDIS_URL stays as it is.*can't tell/s);
      expect(text).toMatch(/DATABASE_URL stays as it is.*can't tell/s);
      expect(text).not.toMatch(/remove target\.components|nothing uses/);
    }
  });

  it("isn't the address of a cache of OpsCrew's that left the plan", async () => {
    const { cache, ...others } = APP_SERVICES;
    const appServices: {
      -readonly [K in keyof ManagedCloudAppServices]: ManagedCloudAppServices[K];
    } = { ...others, ...(cache === undefined ? {} : { cache }) };
    const { deps, engine, store, provision } = await project("aws", { appServices });
    await provision();
    delete appServices.cache;
    const { cache_host: _host, cache_port: _port, ...left } = engine.outputs;
    engine.outputs = left;
    await provision();
    expect(deps.reporter.text()).toMatch(
      /REDIS_URL still has the address of the cache OpsCrew made/,
    );
    if (cache !== undefined) appServices.cache = cache;
    engine.outputs = { ...left, cache_host: "another-cache.internal", cache_port: 6380 };
    await provision();
    expect(store.values.get("REDIS_URL")).toBe("rediss://another-cache.internal:6380");
  });

  it("may be the cache OpsCrew 0.2.17 made on Azure, which no output named", async () => {
    const { deps, engine, plan, store, provision } = await project("azure");
    store.values.set("REDIS_URL", OWN);
    await writeManagedState(deps, plan);
    const { cache_host: _host, cache_port: _port, ...others } = engine.outputs;
    engine.outputs = others;
    engine.resources = ["azurerm_managed_redis.app"];
    await provision();
    expect(store.values.get("REDIS_URL")).toBe(OWN);
    const approval = approvalOf(deps);
    expect(approval).toMatch(
      /REDIS_URL stays as it is.*can't tell whether that is the plan's cache.*--set cache\.connect=true/s,
    );
    expect(approval).not.toContain("remove target.components.cache");
  });

  it.each(["aws", "azure"] as const)(
    "goes on %s when the user chooses the plan's cache",
    async (id) => {
      const { store, provision } = await project(id, { setFlags: ["cache.connect=true"] });
      store.values.set("REDIS_URL", OWN);
      await provision();
      expect(store.values.get("REDIS_URL")).toBe("rediss://cache.internal:6380");
    },
  );

  it("isn't what an unfinished run wrote of OpsCrew's own cache", async () => {
    const { deps, engine, store, provision, plan } = await project("aws");
    store.fail("halfway");
    await expect(provision()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect(store.values.get("REDIS_URL")).toBe("rediss://cache.internal:6380");
    await writeManagedState(deps, plan);
    store.fail(undefined);
    engine.outputs = { ...engine.outputs, cache_host: "a-new-cache.internal" };
    await provision();
    expect(store.values.get("REDIS_URL")).toBe("rediss://a-new-cache.internal:6380");
  });

  it("stays on EC2 with Compose, but not the container of a server the app left", async () => {
    const onHost = async (address: string) => {
      const { deps, provision } = await project("aws", { setFlags: ["compute=ec2-compose"] });
      await writeAppValues(deps, { app: { env: [] } }, { app: { REDIS_URL: address }, build: {} });
      const result = await provision();
      const { appEnvironment } = result as { appEnvironment?: AppEnvironment };
      return { said: approvalOf(deps), url: appEnvironment?.values.app.REDIS_URL };
    };
    const own = await onHost(OWN);
    expect(own.url).toBe(OWN);
    expect(own.said).toContain("REDIS_URL stays as it is");
    const container = await onHost("redis://valkey:6379");
    expect(container.url).toBe("rediss://cache.internal:6380");
  });
});

/**
 * What OpsCrew 0.2.17 left in the state of an app with a database and a Redis, by compute: the
 * addresses its own packages render (`git show v0.2.17:packages/providers/<id>/src/hcl/index.ts`),
 * without the network's and the workflow's.
 */
const MADE_BY_0217 = {
  "compute-engine": [
    "google_artifact_registry_repository.app",
    "google_compute_instance.app",
    "google_compute_instance_iam_member.deploy_os_login",
    "google_iap_tunnel_instance_iam_member.deploy_iap",
    "google_memorystore_instance.app",
    'google_secret_manager_secret.app["opscrew_shop-api_prod_app_env"]',
    'google_secret_manager_secret_iam_member.runtime_accessor["opscrew_shop-api_prod_app_env"]',
    "google_sql_database_instance.app",
  ],
  "cloud-run": [
    "google_artifact_registry_repository.app",
    "google_cloud_run_v2_service.app",
    "google_cloud_run_v2_service_iam_member.public_invoker",
    "google_memorystore_instance.app",
    "google_project_iam_member.deploy_role",
    'google_secret_manager_secret.app["opscrew_shop-api_prod_app_env"]',
    'google_secret_manager_secret_iam_member.runtime_accessor["opscrew_shop-api_prod_app_env"]',
    "google_service_account_iam_member.deploy_act_as_runtime",
    "google_sql_database_instance.app",
  ],
  "ecs-fargate": ["aws_ecs_cluster.app", "aws_ecs_service.app", "aws_ecs_task_definition.app"],
  "ecs-ec2": ["aws_autoscaling_group.ecs", "aws_ecs_cluster.app", "aws_ecs_service.app"],
  "lightsail-containers": ["aws_lightsail_container_service.app"],
  "lambda-web": ["aws_lambda_function.app", "aws_lambda_function_url.app"],
  "container-apps": [
    "azurerm_container_app.app",
    "azurerm_container_app_environment.app",
    "azurerm_key_vault.app",
    "azurerm_managed_redis.app",
    "azurerm_postgresql_flexible_server.app",
  ],
  "app-service": [
    "azurerm_key_vault.app",
    "azurerm_linux_web_app.app",
    "azurerm_managed_redis.app",
    "azurerm_postgresql_flexible_server.app",
    "azurerm_service_plan.app",
  ],
  "vm-compose": [
    "azurerm_key_vault.app",
    "azurerm_linux_virtual_machine.app",
    "azurerm_managed_redis.app",
    "azurerm_postgresql_flexible_server.app",
  ],
} as const;

/** What the state says of the database that OpsCrew 0.2.17 made, by its type. */
const DATABASE_0217: Readonly<Record<string, Record<string, unknown>>> = {
  google_sql_database_instance: { database_version: "POSTGRES_16" },
  azurerm_postgresql_flexible_server: { version: "16" },
};

const CLOUD_OF_0217: Record<keyof typeof MADE_BY_0217, ManagedCloudProviderId> = {
  "compute-engine": "gcp",
  "cloud-run": "gcp",
  "ecs-fargate": "aws",
  "ecs-ec2": "aws",
  "lightsail-containers": "aws",
  "lambda-web": "aws",
  "container-apps": "azure",
  "app-service": "azure",
  "vm-compose": "azure",
};

/** The state's address of what runs the app on Azure, by compute. */
const AZURE_ADDRESSES: Readonly<Record<string, string>> = {
  "container-apps": "azurerm_container_app.app",
  "app-service": "azurerm_linux_web_app.app",
  "vm-compose": "azurerm_linux_virtual_machine.app",
};

/** The app's address in OpsCrew 0.2.17's outputs on Azure, by compute. */
const AZURE_ADDRESS_0217: Partial<Record<keyof typeof MADE_BY_0217, string>> = {
  "container-apps": "opscrew-shop-api-prod.kind-1a2b3c4d.westeurope.azurecontainerapps.io",
  "app-service": "opscrew-shop-api-prod.azurewebsites.net",
  "vm-compose": "203.0.113.9",
};

/**
 * The app as OpsCrew 0.2.17 deployed it on `runs`, with `set` put on that compute outside OpsCrew.
 * Its Google Cloud and Azure designs listed no variable, and none of its designs the user's choices.
 */
async function from0217(
  runs: keyof typeof MADE_BY_0217,
  set: Record<string, string>,
  options: ManagedCloudProjectOptions = {},
) {
  const id = CLOUD_OF_0217[runs];
  const made = await project(id, { setFlags: [`compute=${runs}`], ...options });
  const { deps, plan, cloud, engine, store } = made;
  const earlier = {
    ...plan,
    target: { ...plan.target, choices: undefined },
    app: { ...plan.app, env: id === "aws" ? plan.app.env : [] },
  };
  await writeArtifact("plan", deps.paths.files.plan, JSON.parse(JSON.stringify(earlier)));
  // As the connectors compare: a setting of OpsCrew's, its value of an earlier plan, the store.
  cloud.runningVariables = async ({ settings, former }) =>
    Object.entries(set).flatMap(([name, value]) => {
      if (settings[name] === value) return [];
      const stored = store.values.get(name);
      if (Object.hasOwn(settings, name)) return { name, state: "differs" as const };
      if (former[name]?.includes(value)) return { name, state: "former" as const };
      if (stored === undefined) return { name, state: "only-there" as const };
      return { name, state: stored === value ? ("stored" as const) : ("differs" as const) };
    });
  cloud.earlierSecrets = async ({ names }) =>
    Object.entries(set).flatMap(([name, value]) => (names.includes(name) ? { name, value } : []));
  const databases = MADE_BY_0217[runs].flatMap((address) => {
    const [type = "", name = ""] = address.split(".");
    const attributes = DATABASE_0217[type];
    return attributes === undefined
      ? []
      : [{ mode: "managed", type, name, provider: "example", instances: [{ attributes }] }];
  });
  await writeManagedState(deps, plan, databases.length === 0 ? {} : { resources: databases });
  engine.resources = [...MADE_BY_0217[runs]];
  const after = engine.outputs;
  const { apply } = engine;
  engine.outputs =
    id === "azure"
      ? {
          app_fqdn: AZURE_ADDRESS_0217[runs],
          key_vault_uri: "https://kv-shop-api-prod-0a1b2c.vault.azure.net/",
        }
      : { app_endpoint: after.app_endpoint };
  engine.apply = (...input) => {
    engine.outputs = after;
    return apply(...input);
  };
  /** Adds `name` to the plan by hand. */
  const list = async (name: string) => {
    const now = await readArtifact("plan", deps.paths.files.plan);
    const variable = { name, secret: true, source: "user" as const };
    const env = [...now.app.env.filter((one) => one.name !== name), variable];
    await writeArtifact("plan", deps.paths.files.plan, { ...now, app: { ...now.app, env } });
  };
  /** Everything OpsCrew said. */
  const said = () =>
    [approvalOf(deps), deps.reporter.text(), JSON.stringify(deps.audit.entries)].join("\n");
  return { ...made, list, said };
}

/** What `provision` stops with. */
const stopOf = (run: Promise<unknown>): Promise<{ message: string; hint: string }> =>
  run.then(
    () => ({ message: "it didn't stop", hint: "" }),
    ({ message, hint = "" }) => ({ message, hint }),
  );

describe("variables set outside OpsCrew on an app of 0.2.17 (#540)", () => {
  const OWN = "postgresql://me@db.example.com/shop";
  const reads = (...names: string[]) => ({ facts: appFacts(names, []), appServices: {}, env: {} });

  it.each([
    ["cloud-run", "Cloud Run service"],
    ["container-apps", "Container App"],
    ["app-service", "App Service web app"],
  ] as const)("move from %s, once the plan lists them", async (runs, title) => {
    const { deps, engine, store, provision, list, said } = await from0217(runs, {
      DATABASE_URL: OWN,
      MAIL_KEY: "set-by-hand",
      PORT: "3000",
    });
    const first = await stopOf(provision());
    expect(first.message).toMatch(
      new RegExp(
        `DATABASE_URL and MAIL_KEY are set on the app's ${title}.*doesn't list them.*Nothing was changed`,
        "s",
      ),
    );
    expect(first.hint).toMatch(/`opscrew design`.*app\.env/s);
    // Design lists what the code reads; a library's variable is the user's to add.
    await runDesign(deps, {});
    expect((await stopOf(provision())).message).toMatch(/^MAIL_KEY is set on/);
    expect(engine.planned).toEqual([]);
    await list("MAIL_KEY");
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
    expect(store.values.get("MAIL_KEY")).toBe("set-by-hand");
    expect(store.passwords).toEqual([]);
    expect(approvalOf(deps)).toMatch(/writes [^.]*MAIL_KEY.*DATABASE_URL stays as it is/s);
    for (const text of [first.message, first.hint, said()]) {
      expect(text).not.toMatch(/set-by-hand|db\.example\.com/);
    }
  });

  it("aren't looked for among what the platform and OpsCrew set themselves", async () => {
    const { deps, provision } = await from0217("cloud-run", {
      PORT: "3000",
      K_SERVICE: "shop",
      K_REVISION: "shop-1",
      K_CONFIGURATION: "shop",
      OCTANE_SERVER: "swoole",
      OPSCREW_PHP_RESERVE_MB: "64",
    });
    await runDesign(deps, {});
    await expect(provision()).resolves.toMatchObject({ applied: true });
  });

  it("can't be seen on a Compute Engine server, so what the code reads is named", async () => {
    const { deps, engine, provision, env } = await from0217("compute-engine", {});
    const held = [...engine.resources];
    const { message, hint } = await stopOf(provision());
    expect(message).toMatch(
      /can't see.*APP_SECRET, AUTH_SECRET, DATABASE_URL.*doesn't list.*Nothing was changed/s,
    );
    expect(hint).toContain("`opscrew design`");
    await runDesign(deps, {});
    expect((await stopOf(provision())).message).toMatch(/can't tell.*DATABASE_URL and REDIS_URL/s);
    expect(engine.planned).toEqual([]);
    Object.assign(env, { DATABASE_URL: OWN, REDIS_URL: "redis://queue.example.com" });
    const replaced = /next deploy replaces \/opt\/opscrew\/compose\.yml.*PAGE_SIZE/s;
    // An apply that stops halfway has already made what only this OpsCrew's servers have.
    const { apply } = engine;
    engine.resources = held;
    engine.apply = async () => {
      engine.resources = [...held, "google_project_iam_member.deploy_reads_project"];
      return { ok: false, outputs: {}, log: "the line dropped" };
    };
    await expect(provision()).rejects.toThrow();
    // One that has a default in the code may have been set there, too.
    expect(approvalOf(deps)).toMatch(replaced);
    engine.apply = apply;
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    requests.length = 0;
    await provision();
    expect(approvalOf(deps)).toMatch(replaced);
    requests.length = 0;
    Object.assign(env, { APP_SECRET: "a-new-one" });
    await provision();
    expect(approvalOf(deps)).toMatch(/writes APP_SECRET/);
    expect(approvalOf(deps)).not.toMatch(replaced);
  });

  it.each(["ecs-fargate", "ecs-ec2", "lightsail-containers"] as const)(
    "move from %s when the store has none",
    async (runs) => {
      const { engine, store, provision, list, said } = await from0217(
        runs,
        { SENTRY_DSN: "set-by-hand", MAIL_KEY: "set-by-hand" },
        reads("SENTRY_DSN"),
      );
      const { message, hint } = await stopOf(provision());
      expect(message).toMatch(/^MAIL_KEY is set on .*doesn't list it/s);
      // The committed workflow may still set it.
      expect(hint).toMatch(/console, with a new (?:revision|deployment)/);
      expect(hint).not.toContain("deploy workflow");
      expect(engine.planned).toEqual([]);
      await list("MAIL_KEY");
      await provision();
      expect([...store.values]).toEqual([
        ["SENTRY_DSN", "set-by-hand"],
        ["MAIL_KEY", "set-by-hand"],
      ]);
      expect(said()).not.toContain("set-by-hand");
    },
  );

  it.each([
    "ecs-fargate",
    "lightsail-containers",
    "cloud-run",
    "container-apps",
    "app-service",
  ] as const)(
    "never replace what the store has on %s: the approval names them, and how to keep them",
    async (runs) => {
      const set = { SENTRY_DSN: "set-by-hand" };
      const { deps, store, provision, list, env, said } = await from0217(
        runs,
        set,
        reads("SENTRY_DSN"),
      );
      await list("SENTRY_DSN");
      // Such as one rotated in the cloud's console, on a computer without a record of it.
      store.values.set("SENTRY_DSN", "the-stored-one");
      await provision();
      expect(store.values.get("SENTRY_DSN")).toBe("the-stored-one");
      expect(approvalOf(deps)).toMatch(
        /SENTRY_DSN has another value on the app's .*next deploy replaces it.*set SENTRY_DSN to it in this terminal/s,
      );
      expect(said()).not.toContain("set-by-hand");
      Object.assign(env, { SENTRY_DSN: "set-by-hand" });
      await provision();
      expect(store.values.get("SENTRY_DSN")).toBe("set-by-hand");
    },
  );

  it("don't take the place of a database the store has, and the approval says the app moves", async () => {
    const { deps, store, provision } = await from0217("ecs-fargate", { DATABASE_URL: OWN });
    const stored = "postgresql://me@old.example.com/shop";
    store.values.set("DATABASE_URL", stored);
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(stored);
    expect(approvalOf(deps)).toMatch(
      /DATABASE_URL stays as the store has it: the next deploy takes the app from the database it uses now/,
    );
    expect(approvalOf(deps)).toMatch(/DATABASE_URL has another value on the app's ECS service/);
  });

  const LARAVEL = {
    facts: {
      ...appFacts(["APP_ENV", "LOG_CHANNEL"], []),
      languages: ["php" as const],
      frameworks: [{ name: "laravel", path: "." }],
    },
    appServices: {},
    env: {},
  };

  it.each(["ecs-fargate", "cloud-run", "container-apps"] as const)(
    "are named when OpsCrew sets them itself, such as APP_ENV on %s",
    async (runs) => {
      const set = { APP_ENV: "staging-by-hand", LOG_CHANNEL: "stderr", OCTANE_WORKERS: "9" };
      const { deps, provision, list, said } = await from0217(runs, set, LARAVEL);
      await runDesign(deps, {});
      expect((await stopOf(provision())).message).toMatch(/^OCTANE_WORKERS is set on/);
      await list("OCTANE_WORKERS");
      await provision();
      const text = approvalOf(deps);
      expect(text).toMatch(/APP_ENV has another value on .*`source: user`/s);
      expect(text).not.toMatch(/LOG_CHANNEL has/);
      expect(said()).not.toContain("staging-by-hand");
      // Made the user's, it moves like any other.
      await list("APP_ENV");
      const again = await stopOf(provision());
      expect(again.message).toBe("it didn't stop");
    },
  );

  it("are no reason to stop when OpsCrew set them for an earlier plan", async () => {
    const set = { APP_ENV: "production", LOG_CHANNEL: "stderr", OCTANE_SERVER: "swoole" };
    const { deps, provision } = await from0217("ecs-fargate", set, reads());
    await expect(provision()).resolves.toMatchObject({ applied: true });
    expect(approvalOf(deps)).toMatch(/APP_ENV, LOG_CHANNEL and OCTANE_SERVER.*removes them/s);
  });

  it("can't be read when the running app isn't where the state says", async () => {
    const { cloud, engine, provision } = await from0217("ecs-fargate", {}, reads("SENTRY_DSN"));
    cloud.runningVariables = async () => undefined;
    const { message, hint } = await stopOf(provision({ planOnly: true }));
    expect(message).toMatch(/ECS service.*AWS has none in eu-central-1.*Nothing was changed/s);
    // What was set on a service that is gone is gone with it, unless the store has it.
    expect(hint).toMatch(/set there is gone.*SENTRY_DSN.*in this terminal.*state rm/s);
    // The engine OpsCrew found, which may not be on the PATH.
    expect(hint).toContain("`/usr/bin/tofu state rm aws_ecs_service.app`");
    expect(engine.planned).toEqual([]);
  });

  it.each(["ecs-fargate", "cloud-run", "container-apps", "app-service"] as const)(
    "are gone with a service that left the state on %s, and the approval says so",
    async (runs) => {
      const { deps, engine, provision, env } = await from0217(runs, {});
      await runDesign(deps, {});
      Object.assign(env, { APP_SECRET });
      const held = [...engine.resources];
      const network = { aws: "aws_vpc.main", gcp: "google_compute_network.main" };
      engine.resources = [
        ...held.filter((address) => !/(?:service|container_app|web_app)\.app$/.test(address)),
        { ...network, azure: "azurerm_virtual_network.app" }[CLOUD_OF_0217[runs]],
      ];
      const gone = /state has no service.*gone with it.*DATABASE_URL.*in this terminal/s;
      // Also when an apply that stopped left a state without outputs.
      const { outputs } = engine;
      engine.outputs = {};
      await provision({ planOnly: true });
      expect(deps.reporter.text()).toMatch(gone);
      engine.outputs = outputs;
      await provision();
      engine.resources = held;
      expect(approvalOf(deps)).toMatch(gone);
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      requests.length = 0;
      Object.assign(env, { APP_SECRET: "a-new-one" });
      await provision();
      expect(approvalOf(deps)).toMatch(/writes APP_SECRET/);
      expect(approvalOf(deps)).not.toMatch(/state has no service/);
    },
  );

  it.each(["ecs-fargate", "cloud-run", "container-apps"] as const)(
    "that the code doesn't read aren't required of an app with its own database on %s",
    async (runs) => {
      const { deps, store, provision } = await from0217(
        runs,
        { DB_HOST: "db.example.com" },
        {
          facts: appFacts(["DB_HOST"], [["postgres", "pg"]]),
          appServices: { database: { engine: "postgres" } },
          env: {},
        },
      );
      const { plan } = await runDesign(deps, {});
      expect(plan.app.env.map(({ name }) => name)).toContain("DATABASE_URL");
      await provision();
      expect([...store.values]).toEqual([["DB_HOST", "db.example.com"]]);
      expect(approvalOf(deps)).toMatch(/DB_HOST stays as it is/);
      expect(deps.reporter.text()).not.toMatch(/DATABASE_URL/);
    },
  );

  it("stop provision when the cloud refuses to show them, and nothing was changed", async () => {
    const { cloud, engine, provision } = await from0217("cloud-run", {}, reads("SENTRY_DSN"));
    cloud.runningVariables = async () => {
      throw Object.assign(new Error("Cloud Run didn't show the app's settings (HTTP 403)"), {
        code: "COMMAND_FAILED",
        hint: "Add run.services.get.",
      });
    };
    const { message, hint } = await stopOf(provision());
    expect(message).toMatch(/HTTP 403\)\. Nothing was changed\.$/);
    expect(hint).toContain("run.services.get");
    expect(engine.planned).toEqual([]);
  });

  it("aren't the address OpsCrew gave the app with a domain it no longer has", async () => {
    const set = { DEFAULT_URI: "https://old.example.com" };
    const { deps, plan, store, provision } = await from0217("ecs-fargate", set, reads());
    const env = [{ name: "DEFAULT_URI", secret: false, source: "derived" as const }];
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, app: { ...plan.app, env } });
    await provision();
    expect(store.values.get("DEFAULT_URI")).not.toContain("old.example.com");
  });

  it("aren't the ones a plan listed before, which the store still has", async () => {
    const set = { DROPPED: "x" };
    const { store, provision } = await from0217("lightsail-containers", set, reads());
    store.values.set("DROPPED", "x");
    await expect(provision()).resolves.toMatchObject({ applied: true });
  });

  it("stop provision on Lambda, whose app reads its settings from the store", async () => {
    const { deps, engine, provision } = await from0217(
      "lambda-web",
      { SENTRY_DSN: "set-by-hand" },
      { ...reads("SENTRY_DSN"), cloud: { latestImage: async () => undefined } },
    );
    const { message, hint } = await stopOf(provision());
    expect(message).toMatch(/SENTRY_DSN is set on .*Lambda function.*apply would remove it/s);
    expect(hint).toContain("/opscrew/shop-api/prod/SENTRY_DSN");
    expect(`${message}${hint}`).not.toContain("set-by-hand");
    expect(engine.planned).toEqual([]);
    expect(approvalOf(deps)).toBe("");
  });

  it("move from Lambda to a compute that gives the app its variables", async () => {
    const set = { SENTRY_DSN: "set-by-hand" };
    const { store, provision } = await from0217("lambda-web", set, {
      ...reads("SENTRY_DSN"),
      setFlags: ["compute=ecs-fargate"],
    });
    await provision();
    expect(store.values.get("SENTRY_DSN")).toBe("set-by-hand");
  });

  it.each([
    ["lightsail-containers", "ecs-fargate"],
    ["lambda-web", "ecs-fargate"],
    ["cloud-run", "compute-engine"],
    ["container-apps", "app-service"],
    ["app-service", "vm-compose"],
    // The same compute, whose name was another one: the apply makes the web app anew.
    ["app-service", "app-service"],
  ] as const)(
    "move from %s to %s, also when the apply stops after it deleted the old one",
    async (runs, compute) => {
      const set = {
        DATABASE_URL: OWN,
        SENTRY_DSN: "set-by-hand",
        // Of the kind OpsCrew would make up anew: what the app signed with the old one is lost.
        AUTH_SECRET: "signed-by-hand",
        MAIL_KEY: "mail-by-hand",
      };
      const { deps, cloud, engine, store, provision, list, said } = await from0217(runs, set, {
        facts: appFacts(["AUTH_SECRET", "SENTRY_DSN"], [["postgres", "pg"]]),
        appServices: { database: { engine: "postgres" } },
        env: {},
        setFlags: [`compute=${compute}`],
      });
      if (CLOUD_OF_0217[runs] !== "aws") await runDesign(deps, {});
      await list("MAIL_KEY");
      const { apply } = engine;
      engine.apply = async () => {
        engine.resources = engine.resources.filter(
          (address) => !(MADE_BY_0217[runs] as readonly string[]).includes(address),
        );
        cloud.earlierSecrets = async () => [];
        cloud.runningVariables = async () => undefined;
        return { ok: false, outputs: {}, log: "the line dropped" };
      };
      await expect(provision()).rejects.toThrow(/the line dropped/);
      expect([...store.values]).toEqual([]);

      engine.apply = apply;
      await provision();
      expect(Object.fromEntries(store.values)).toMatchObject(set);
      expect(store.passwords).toEqual([]);
      const planned = JSON.stringify(await readArtifact("plan", deps.paths.files.plan));
      for (const text of [said(), planned]) {
        expect(text).not.toMatch(/by-hand|db\.example\.com/);
      }
    },
  );

  it("aren't kept on this computer before the plan is approved", async () => {
    const { deps, provision } = await from0217(
      "lambda-web",
      { SENTRY_DSN: "set-by-hand" },
      { ...reads("SENTRY_DSN"), setFlags: ["compute=ecs-fargate"] },
    );
    await provision({ planOnly: true });
    expect(await readAppValues(deps)).toBeUndefined();
    (deps.approvalHandler as ScriptedApprovalHandler).request = async () => ({
      approved: false,
      approver: "test-user",
      decidedAt: "2026-10-11T12:00:00.000Z",
      reason: "no",
    });
    await expect(provision()).rejects.toThrow(/not approved/);
    expect(await readAppValues(deps)).toBeUndefined();
  });

  const ON_HOST = {
    facts: appFacts(["AUTH_SECRET"], [["postgres", "pg"]]),
    appServices: { database: { engine: "postgres" as const } },
    env: {},
    setFlags: ["compute=ec2-compose"],
  };

  it("move to EC2 with Compose, whose deploy gives the app its settings", async () => {
    const set = {
      AUTH_SECRET: "signed-by-hand",
      DATABASE_URL: OWN,
      PAGE_SIZE: "50",
      REDIS_URL: "redis://queue.example.com",
    };
    const { deps, provision, said } = await from0217("ecs-fargate", set, {
      env: { APP_SECRET, SUPPORT_EMAIL: "help@example.com" },
      setFlags: ["compute=ec2-compose"],
    });
    const { appEnvironment } = (await provision()) as { appEnvironment?: AppEnvironment };
    expect(appEnvironment?.values.app).toMatchObject(set);
    expect(appEnvironment?.names).toEqual(expect.arrayContaining(Object.keys(set)));
    for (const [name, value] of Object.entries(set)) {
      expect(appEnvironment?.appEnv).toContain(`${name}=`);
      if (name !== "PAGE_SIZE") expect(said()).not.toContain(value);
    }
    expect(approvalOf(deps)).toMatch(/DATABASE_URL stays as it is/);
  });

  it("stay what the record alone has on EC2 with Compose", async () => {
    const { deps, provision } = await project("aws", ON_HOST);
    const app = { AUTH_SECRET: "signed-by-hand" };
    await writeAppValues(deps, { app: { env: [] } }, { app, build: {} });
    const { appEnvironment } = (await provision()) as { appEnvironment?: AppEnvironment };
    expect(appEnvironment?.values.app).toMatchObject(app);
  });
});

describe("variables set outside OpsCrew on Azure (#540)", () => {
  const OWN = "postgresql://me@db.example.com/shop";
  const reads = (...names: string[]) => ({ facts: appFacts(names, []), appServices: {}, env: {} });
  const NOW = "opscrew-shop-api-prod-0a1b2c3d.azurewebsites.net";

  it("stay on a web app that keeps its name, whose settings a deploy only adds to", async () => {
    const set = { MAIL_KEY: "set-by-hand", SENTRY_DSN: "set-by-hand" };
    const { deps, engine, store, provision, list, said } = await from0217(
      "app-service",
      set,
      reads("SENTRY_DSN"),
    );
    await list("SENTRY_DSN");
    engine.outputs = { app_fqdn: NOW };
    store.values.set("SENTRY_DSN", "the-stored-one");
    await provision();
    expect(approvalOf(deps)).toMatch(
      /SENTRY_DSN has another value on the app's App Service web app/,
    );
    expect(approvalOf(deps)).not.toContain("MAIL_KEY");
    expect(said()).not.toContain("set-by-hand");
  });

  it("stop provision before that web app goes for another compute", async () => {
    const { engine, provision } = await from0217(
      "app-service",
      { MAIL_KEY: "set-by-hand" },
      { ...reads(), setFlags: ["compute=container-apps"] },
    );
    engine.outputs = { app_fqdn: NOW };
    const { message, hint } = await stopOf(provision());
    expect(message).toMatch(/^MAIL_KEY is set on the app's App Service web app.*doesn't list it/s);
    expect(hint).toMatch(/Environment variables page in the Azure portal/);
    expect(engine.planned).toEqual([]);
  });

  it("can't be seen on a server of OpsCrew 0.2.17, so what the code reads is named", async () => {
    const { deps, engine, provision, env } = await from0217("vm-compose", {});
    const { message, hint } = await stopOf(provision());
    expect(message).toMatch(
      /compose\.yml.*can't see.*APP_SECRET, AUTH_SECRET, DATABASE_URL.*doesn't list.*Nothing was changed/s,
    );
    expect(hint).toContain("`opscrew design`");
    await runDesign(deps, {});
    expect((await stopOf(provision())).message).toMatch(/can't tell.*DATABASE_URL and REDIS_URL/s);
    expect(engine.planned).toEqual([]);
    Object.assign(env, { DATABASE_URL: OWN, REDIS_URL: "redis://queue.example.com" });
    const replaced = /next deploy replaces .*compose\.yml.*PAGE_SIZE/s;
    await provision();
    expect(approvalOf(deps)).toMatch(replaced);
    // The server is a new one now, whose name at Azure is the app's address.
    engine.outputs = { ...engine.outputs, app_fqdn: "shop-1.westeurope.cloudapp.azure.com" };
    (deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
    Object.assign(env, { APP_SECRET: "a-new-one" });
    await provision();
    expect(approvalOf(deps)).toMatch(/writes APP_SECRET/);
    expect(approvalOf(deps)).not.toMatch(replaced);
  });

  it.each([
    ["container-apps", /Container App.*Azure has none in westeurope/s, "azurerm_container_app.app"],
    ["app-service", /web app.*Azure has none in westeurope/s, "azurerm_linux_web_app.app"],
  ] as const)(
    "can't be read when Azure doesn't find the app on %s",
    async (runs, says, address) => {
      const { deps, cloud, engine, provision } = await from0217(runs, {}, reads("SENTRY_DSN"));
      await runDesign(deps, {});
      cloud.runningVariables = async () => undefined;
      const { message, hint } = await stopOf(provision({ planOnly: true }));
      expect(message).toMatch(says);
      expect(hint).toMatch(/subscription.*set there is gone.*SENTRY_DSN.*in this terminal/s);
      expect(hint).toContain(`state rm ${address}`);
      expect(engine.planned).toEqual([]);
    },
  );
});

/**
 * `provision` again and again, for every kind of value a plan lists: OpsCrew's generated ones, the
 * user's secret and plain ones, addresses, a framework's own settings. `from` says where the app
 * has them before OpsCrew writes any.
 */
describe("a provision that runs again changes no value (#540)", () => {
  const variable = (name: string) => ({
    name,
    files: ["src/app.ts"],
    ...(name === "PAGE_SIZE" ? { hasDefault: true } : {}),
    clientExposed: false,
    secretLikely: !["PAGE_SIZE", "SUPPORT_EMAIL", "APP_ENV", "LOG_CHANNEL"].includes(name),
  });
  const LARAVEL_NAMES = ["APP_ENV", "APP_KEY", "APP_URL", "CACHE_STORE", "DB_CONNECTION"]
    .concat(["DB_DATABASE", "DB_HOST", "DB_PASSWORD", "DB_PORT", "DB_USERNAME", "LOG_CHANNEL"])
    .concat(["REDIS_HOST", "REDIS_PASSWORD", "REDIS_PORT", "SESSION_DRIVER", "STRIPE_SECRET"]);
  const NODE_NAMES = ["APP_SECRET", "APP_URL", "AUTH_SECRET", "DATABASE_URL", "PAGE_SIZE"].concat([
    "REDIS_URL",
    "SUPPORT_EMAIL",
  ]);
  const APPS = {
    node: { envVars: NODE_NAMES.map(variable), services: FACTS.services ?? [] },
    laravel: {
      envVars: LARAVEL_NAMES.map(variable),
      services: (FACTS.services ?? []).map(({ variable: _name, ...service }) => service),
      languages: ["php" as const],
      frameworks: [{ name: "laravel", path: "." }],
    },
  };
  const ADDRESSES: Record<string, string> = {
    DATABASE_URL: "postgresql://me@db.example.com/shop",
    REDIS_URL: "redis://queue.example.com",
    DB_HOST: "db.example.com",
    REDIS_HOST: "queue.example.com",
    DB_PORT: "5432",
    REDIS_PORT: "6379",
    DB_CONNECTION: "pgsql",
  };
  /** Plain ones, which a script's values file gives. */
  const CHOSEN = { CACHE_STORE: "redis", DB_CONNECTION: "pgsql", SESSION_DRIVER: "redis" };
  const GIVEN = { APP_SECRET, SUPPORT_EMAIL: "help@example.com", STRIPE_SECRET: "of-the-user" };

  /** The app on `runs`, whose variables have a value of their own at `from`. */
  async function app(
    runs: "ecs-fargate" | "cloud-run" | "container-apps" | "app-service",
    kind: keyof typeof APPS,
    from: "opscrew" | "the service" | "the store",
  ) {
    const set: Record<string, string> = {};
    const made = await from0217(runs, set, {
      facts: APPS[kind],
      env: from === "opscrew" ? GIVEN : {},
    });
    const { deps, store } = made;
    await runDesign(deps, {});
    if (from === "opscrew") {
      const lines = Object.entries({ SUPPORT_EMAIL: GIVEN.SUPPORT_EMAIL, ...CHOSEN });
      const text = lines.map((one) => one.join("=")).join("\n");
      await writeFile(join(deps.paths.root, "values.env"), text);
    }
    const { env } = (await readArtifact("plan", deps.paths.files.plan)).app;
    const own = Object.fromEntries(
      env.map(({ name }) => [name, ADDRESSES[name] ?? `${name.toLowerCase()}-by-hand`]),
    );
    if (from === "the service") Object.assign(set, own);
    if (from === "the store") for (const one of Object.entries(own)) store.values.set(...one);
    /** What must stay: the values that aren't OpsCrew's to fill, and the user's own services. */
    const stays =
      from === "opscrew"
        ? {}
        : Object.fromEntries(
            env
              .filter(
                ({ name, source }) =>
                  source !== "derived" ||
                  /^(DATABASE_URL|REDIS_URL|DB_HOST|REDIS_HOST)$/.test(name),
              )
              .map(({ name }) => [name, own[name]]),
          );
    return { ...made, set, stays };
  }

  const clear = (set: Record<string, string>) => {
    for (const name of Object.keys(set)) delete set[name];
  };

  it.each(
    (["ecs-fargate", "cloud-run", "container-apps", "app-service"] as const).flatMap((runs) =>
      (["node", "laravel"] as const).flatMap((kind) =>
        (["opscrew", "the service", "the store"] as const).flatMap((from) =>
          (["nothing", "a refused store write", "a failed apply"] as const).map(
            (cut) => [runs, kind, from, cut] as const,
          ),
        ),
      ),
    ),
  )("on %s: a %s app's values from %s, after %s", async (runs, kind, from, cut) => {
    const { deps, cloud, engine, store, set, stays, provision } = await app(runs, kind, from);
    const { apply } = engine;
    if (cut !== "nothing") {
      // What was set on the service goes with the apply, whatever happens next.
      engine.apply = async (...input) => {
        clear(set);
        return cut === "a failed apply"
          ? { ok: false, outputs: {}, log: "the line dropped" }
          : apply(...input);
      };
      if (cut === "a refused store write") store.fail("write");
      await expect(provision()).rejects.toThrow();
      engine.apply = apply;
      store.fail(undefined);
    }
    await provision();
    expect(Object.fromEntries(store.values)).toMatchObject(stays);
    const first = new Map(store.values);
    const record = await readAppValues(deps);
    const passwords = store.passwords.length;
    for (const run of ["second", "third", "after the next deploy"]) {
      if (run === "after the next deploy") clear(set);
      cloud.calls.length = 0;
      await provision();
      expect([run, ...store.values]).toEqual([run, ...first]);
      expect(cloud.calls.map(({ method }) => method)).not.toContain("writeSecrets");
      expect((await readAppValues(deps))?.app).toEqual(record?.app);
      expect(store.passwords).toHaveLength(passwords);
    }
  });

  it.each([
    ["ecs-fargate", "node", "AUTH_SECRET"],
    ["ecs-fargate", "laravel", "APP_KEY"],
    ["cloud-run", "node", "AUTH_SECRET"],
    ["container-apps", "node", "AUTH_SECRET"],
    ["app-service", "laravel", "APP_KEY"],
  ] as const)("on %s: a %s app's %s that was rotated stays", async (runs, kind, name) => {
    const { deps, engine, store, stays, provision } = await app(runs, kind, "the service");
    await provision();
    const plan = await readArtifact("plan", deps.paths.files.plan);
    await rotateCloudAppSecrets(deps, plan, [`app:${name}`], { engine });
    const rotated = store.values.get(name);
    expect(rotated).not.toBe(stays[name]);
    for (const _run of ["second", "third"]) {
      await provision();
      expect(store.values.get(name)).toBe(rotated);
    }
  });

  it.each(["ecs-fargate", "cloud-run", "container-apps", "app-service"] as const)(
    "on %s: what the service has wins over this computer's while the store has none",
    async (runs) => {
      const { deps, store, set, provision } = await app(runs, "node", "the service");
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const older = { APP_SECRET: "an-older-one", AUTH_SECRET: "an-older-one" };
      await mkdir(deps.paths.projectHomeDir, { recursive: true });
      await writeAppValues(deps, plan, { app: older, build: {} });
      await writeFile(
        join(deps.paths.projectHomeDir, "generated_values.json"),
        JSON.stringify({ env: { AUTH_SECRET: older.AUTH_SECRET } }),
      );
      const { APP_SECRET: users, AUTH_SECRET: generated } = { ...set };
      store.fail("write");
      await expect(provision()).rejects.toThrow();
      store.fail(undefined);
      clear(set);
      for (const _run of ["second", "third"]) {
        await provision();
        expect(store.values.get("APP_SECRET")).toBe(users);
        expect(store.values.get("AUTH_SECRET")).toBe(generated);
      }
    },
  );

  it("doesn't write a value that only a plan generated over the one another computer stored", async () => {
    const { store, provision } = await app("ecs-fargate", "node", "opscrew");
    await provision({ planOnly: true });
    store.values.set("AUTH_SECRET", "of-another-computer");
    await provision();
    await provision();
    expect(store.values.get("AUTH_SECRET")).toBe("of-another-computer");
  });

  it.each([
    ["aws", "ecs-fargate"],
    ["aws", "ec2-compose"],
    ["gcp", "cloud-run"],
    ["azure", "container-apps"],
    ["azure", "app-service"],
    ["azure", "vm-compose"],
  ] as const)(
    "names the value it makes for a variable that is new to the app: %s, %s",
    async (id, compute) => {
      const { deps, cloud, engine, provision } = await project(id, {
        setFlags: [`compute=${compute}`],
        facts: appFacts(["APP_SECRET", "AUTH_SECRET"], []),
        appServices: {},
        env: { APP_SECRET },
      });
      const made = /OpsCrew makes AUTH_SECRET.*If the app already has one.*opscrew secrets restore/;
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const { env } = plan.app;
      const listed = env.filter(({ name }) => name !== "AUTH_SECRET");
      await writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        app: { ...plan.app, env: listed },
      });
      await provision();
      if (compute === "ec2-compose") engine.resources = ["aws_instance.app"];
      if (id === "azure") {
        engine.resources = [AZURE_ADDRESSES[compute] ?? ""];
        cloud.runningVariables = async () => [];
      }
      const handler = deps.approvalHandler as ScriptedApprovalHandler;
      expect(approvalOf(deps)).not.toContain("OpsCrew makes");
      handler.requests.length = 0;
      await writeArtifact("plan", deps.paths.files.plan, plan);
      engine.pending = [
        { address: "example.app", type: "example", name: "app", action: "update", destroys: false },
      ] as unknown as typeof engine.pending;
      await provision({ planOnly: true });
      expect(deps.reporter.text()).toMatch(made);
      await provision();
      expect(approvalOf(deps)).toMatch(made);
    },
  );

  it("says after a cut what OpsCrew has kept of a service that is gone", async () => {
    const { cloud, engine, provision } = await app("ecs-fargate", "node", "the service");
    engine.apply = async () => ({ ok: false, outputs: {}, log: "the line dropped" });
    await expect(provision()).rejects.toThrow();
    cloud.runningVariables = async () => undefined;
    const { hint } = await stopOf(provision());
    expect(hint).toMatch(/OpsCrew has kept[^.]*AUTH_SECRET/);
    expect(hint).not.toMatch(/has no value for[^:]*AUTH_SECRET/);
    expect(hint).toContain("state rm aws_ecs_service.app");
  });
});

/** A database of the user's own, whose app an OpsCrew that filled in no address deployed. */
describe("a database of the user's own (#540)", () => {
  const OWN = "postgresql://me@db.example.com/shop";
  /** The outputs of an OpsCrew that connected the app to nothing. */
  const { app_endpoint } = outputsOf("aws");
  const generated = (deps: { paths: { projectHomeDir: string } }) =>
    join(deps.paths.projectHomeDir, "generated_values.json");

  it.each(MANAGED_CLOUDS)(
    "stays on %s, also with the password of a server the app left",
    async (id) => {
      const { deps, engine, store, provision } = await project(id);
      await writeManagedState(deps, await readArtifact("plan", deps.paths.files.plan));
      const made = engine.outputs;
      engine.outputs = { app_endpoint };
      await mkdir(deps.paths.projectHomeDir, { recursive: true });
      await writeFile(generated(deps), JSON.stringify({ dbPassword: "of-the-server" }));
      store.values.set("DATABASE_URL", OWN);
      await provision();
      expect(store.values.get("DATABASE_URL")).toBe(OWN);
      expect(store.passwords).toEqual([]);
      // It may be the one an earlier OpsCrew made, whose address the user gave the app.
      expect(approvalOf(deps)).toMatch(/DATABASE_URL stays as it is.*database\.connect=true/s);
      expect(approvalOf(deps)).not.toContain("remove target.components.database");
      engine.outputs = made;
      await provision();
      expect(store.values.get("DATABASE_URL")).toBe(OWN);
    },
  );

  it("goes when the user chooses the plan's", async () => {
    const { store, provision } = await project("aws", { setFlags: ["database.connect=true"] });
    store.values.set("DATABASE_URL", OWN);
    await provision();
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
    expect(store.passwords).toHaveLength(1);
  });

  it("stays when the user gave it to an app that had OpsCrew's", async () => {
    const { deps, store, provision } = await project("aws");
    await provision();
    store.values.set("DATABASE_URL", OWN);
    const record = await readAppValues(deps);
    const app = { ...record?.app, DATABASE_URL: OWN };
    await writeAppValues(deps, { app: { env: [] } }, { app, build: {} });
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
  });

  it.each([
    "postgres://me:a/b@db.example.com/shop",
    "postgresql://me@/shop?host=/cloudsql/shop:europe-west1:db",
    "postgresql://me@[2001:db8::7]/shop",
    "Host=db.example.com;Username=me",
  ])("is known by its address on a server: %s", async (address) => {
    const { deps, provision } = await project("aws", { setFlags: ["compute=ec2-compose"] });
    const app = { DATABASE_URL: address };
    await writeAppValues(deps, { app: { env: [] } }, { app, build: {} });
    const { appEnvironment } = (await provision()) as { appEnvironment?: AppEnvironment };
    expect(appEnvironment?.values.app.DATABASE_URL).toBe(address);
  });

  /** An app on a Compute Engine server, whose settings OpsCrew 0.2.17 left to the user. */
  async function onServer(env: Record<string, string> = {}, setFlags: string[] = []) {
    const made = await from0217(
      "compute-engine",
      {},
      {
        setFlags: ["compute=compute-engine", ...setFlags],
        env: { APP_SECRET, SUPPORT_EMAIL: "help@example.com", ...env },
      },
    );
    await runDesign(made.deps, {});
    return made;
  }

  it("isn't replaced on a Compute Engine server, whose settings OpsCrew can't read", async () => {
    const { deps, engine, provision } = await onServer();
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringMatching(
        /can't tell.*DATABASE_URL and REDIS_URL.*Nothing was changed/s,
      ),
      hint: expect.stringMatching(
        /in this terminal.*--set database\.connect=true --set cache\.connect=true/s,
      ),
    });
    expect(engine.planned).toEqual([]);
    expect(approvalOf(deps)).toBe("");
  });

  it("isn't replaced there either when the state has none of the old secrets", async () => {
    const { engine, provision } = await onServer();
    engine.resources = engine.resources.filter((address) => !address.includes("secret_manager"));
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringMatching(/can't tell.*DATABASE_URL and REDIS_URL/s),
    });
  });

  it("isn't expected on a new server whose first apply stopped halfway", async () => {
    const { deps, engine, store, provision, plan } = await project("gcp", {
      setFlags: ["compute=compute-engine"],
    });
    await writeManagedState(deps, plan);
    // The server comes after this one of its deploy's, which 0.2.17 didn't have.
    engine.resources = [
      "google_project_iam_member.deploy_reads_project",
      "google_compute_instance.app",
    ];
    await provision();
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
  });

  it("is what the approval says the app leaves when a chosen plan's takes its place", async () => {
    const setFlags = ["database.connect=true", "cache.connect=true"];
    const { deps, engine, store, provision, plan } = await project("aws", { setFlags });
    await provision();
    expect(approvalOf(deps)).not.toContain("leaves");
    // `opscrew rotate app:DATABASE_URL` to one of the user's own.
    const REDIS = "redis://queue.example.com:6379";
    const record = await readAppValues(deps);
    const app = { ...record?.app, DATABASE_URL: OWN, REDIS_URL: REDIS };
    await writeAppValues(deps, plan, { app, build: {} });
    store.values.set("DATABASE_URL", OWN);
    store.values.set("REDIS_URL", REDIS);
    await expect(rotateCloudAppSecrets(deps, plan, ["database"], { engine })).rejects.toMatchObject(
      { message: expect.stringContaining("of your own") },
    );
    await runDesign(deps, { setFlags: ["database.connect=false", "cache.connect=false"] });
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
    await runDesign(deps, { setFlags });
    await provision();
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
    for (const text of [approvalOf(deps), deps.reporter.text()]) {
      expect(text).toMatch(
        /DATABASE_URL leaves the database it has now.*isn't copied.*database\.connect=false/s,
      );
      expect(text).toMatch(
        /REDIS_URL leaves the Redis it has now.*aren't copied.*cache\.connect=false/s,
      );
      expect(text).not.toContain("example.com:");
    }
  });

  it.each([
    "postgresql://me@/shop?host=/cloudsql/shop:europe-west1:db",
    "postgresql://me@10.0.3.7/shop",
  ])("may be the plan's when its address doesn't tell: %s", async (address) => {
    const { deps, provision, plan } = await project("gcp");
    await writeManagedState(deps, plan);
    await writeAppValues(deps, plan, { app: { DATABASE_URL: address }, build: {} });
    await provision();
    expect(approvalOf(deps)).toMatch(/DATABASE_URL stays as it is.*can't tell/s);
    expect(approvalOf(deps)).not.toContain("remove target.components.database");
  });

  it.each(MANAGED_CLOUDS)(
    "isn't the database machine of the servers the app left for %s",
    async (id) => {
      // `opscrew destroy` keeps the app's values, and the keys of the servers' own network.
      const key = Buffer.alloc(32, 7).toString("base64");
      const with10200 = async (host: (range: string) => string) => {
        const { deps, store, provision, plan } = await project(id);
        const address = `postgresql://app@${host(networkRange(plan))}:5432/app`;
        await writeAppValues(deps, plan, { app: { DATABASE_URL: address }, build: {} });
        await mkdir(deps.paths.projectHomeDir, { recursive: true });
        await writeFile(generated(deps), JSON.stringify({ network: { app: key, db: key } }));
        await provision();
        return { address, now: store.values.get("DATABASE_URL"), said: approvalOf(deps) };
      };
      const left = await with10200((range) => range.replace(/0\/24$/, "2"));
      expect(left.now).toContain("@db.internal");
      // Another machine in 10.200.0.0/13, where the servers' networks are, is the user's.
      const own = await with10200((range) =>
        range.startsWith("10.200.9.") ? "10.201.9.2" : "10.200.9.2",
      );
      expect(own.said).toContain("DATABASE_URL stays as it is");
    },
  );

  it("moves to a server with the app, whose record never had it", async () => {
    const { deps, engine, store, provision, plan } = await project("aws", {
      setFlags: ["compute=ec2-compose"],
    });
    await writeManagedState(deps, plan);
    engine.outputs = { app_endpoint };
    // A run before the move wrote nothing down of a value only the store has.
    await writeAppValues(deps, plan, { app: { APP_SECRET }, build: {} });
    store.values.set("DATABASE_URL", OWN);
    const { appEnvironment } = (await provision()) as { appEnvironment?: AppEnvironment };
    expect(appEnvironment?.values.app.DATABASE_URL).toBe(OWN);
    expect(approvalOf(deps)).toContain("DATABASE_URL stays as it is");
  });

  it("isn't replaced by a change of the store", async () => {
    const { deps, engine, store, provision, plan } = await project("aws", {
      setFlags: ["secrets.service=secrets-manager-bundle"],
    });
    await writeManagedState(deps, plan);
    engine.outputs = { app_endpoint };
    engine.resources = ["aws_ecs_service.app"];
    store.values.set("DATABASE_URL", OWN);
    await provision();
    expect(JSON.parse(store.values.get("app-env") ?? "{}")).toMatchObject({ DATABASE_URL: OWN });
    expect(approvalOf(deps)).toContain("DATABASE_URL stays as it is");
  });

  it("stays on a Compute Engine server when the terminal names it", async () => {
    const REDIS = "redis://queue.example.com:6379";
    const { deps, engine, store, provision } = await onServer({
      DATABASE_URL: OWN,
      REDIS_URL: REDIS,
    });
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
    expect(store.values.get("REDIS_URL")).toBe(REDIS);
    expect(approvalOf(deps)).toMatch(/DATABASE_URL stays/);
    engine.resources = [];
    const { DATABASE_URL: _url, REDIS_URL: _redis, ...env } = deps.env;
    Object.assign(deps, { env });
    await provision();
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
  });

  it("gives way there when the user chooses the plan's", async () => {
    const chosen = ["database.connect=true", "cache.connect=true"];
    const { deps, store, provision } = await onServer({}, chosen);
    await runDesign(deps, { setFlags: chosen });
    await provision();
    expect(approvalOf(deps)).toMatch(/DATABASE_URL leaves the database it has now/);
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
  });

  it("gets no new password from `opscrew rotate database`", async () => {
    const { deps, engine, store, provision, plan } = await project("aws");
    store.values.set("DATABASE_URL", OWN);
    await provision();
    await writeAppValues(deps, plan, { app: { DATABASE_URL: OWN }, build: {} });
    await expect(
      rotateCloudAppSecrets(deps, await readArtifact("plan", deps.paths.files.plan), ["database"], {
        engine,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/DATABASE_URL.*of your own.*Nothing was changed/s),
    });
    expect(store.values.get("DATABASE_URL")).toBe(OWN);
  });

  it("isn't another service's address, such as Supabase's", async () => {
    const services = FACTS.services ?? [];
    const { store, provision } = await project("aws", {
      env: { APP_SECRET, SUPPORT_EMAIL: "help@example.com", SUPABASE_URL: "https://x.supabase.co" },
      facts: {
        envVars: [
          ...(FACTS.envVars ?? []),
          { name: "SUPABASE_URL", files: ["src/a.ts"], clientExposed: false, secretLikely: true },
        ].sort((a, b) => a.name.localeCompare(b.name)),
        services: [
          ...services,
          { kind: "supabase", evidence: ["dependency:supabase"], variable: "SUPABASE_URL" },
        ],
      },
    });
    await provision();
    store.values.delete("DATABASE_URL");
    await provision();
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
  });

  it("isn't expected in another environment, which gets its own", async () => {
    const { deps, store, provision } = await project("aws", {
      env: { APP_SECRET, SUPPORT_EMAIL: "help@example.com", DATABASE_URL: OWN },
    });
    await provision();
    expect(store.values.get("DATABASE_URL")).toContain("@db.internal");
    expect(approvalOf(deps)).toMatch(/writes [^.]*DATABASE_URL/);
  });
});

/** What an earlier OpsCrew ran an app on, where a new design would pick another. */
const EARLIER_COMPUTE = {
  aws: {
    optionId: "aws-lean",
    before: "lightsail-containers",
    now: "ec2-compose",
    config: { power: "micro", scale: 2 },
  },
  gcp: {
    optionId: "gcp-balanced",
    before: "compute-engine",
    now: "cloud-run",
    config: { machineType: "e2-medium" },
  },
  azure: {
    optionId: "azure-lean",
    before: "container-apps",
    now: "app-service",
    config: { minReplicas: 0, maxReplicas: 3, cpu: 0.5, memoryGb: 1 },
  },
} as const;

describe.each(MANAGED_CLOUDS)("the compute of an app deployed on %s (#540)", (id) => {
  const { optionId, before, now, config } = EARLIER_COMPUTE[id];

  /** The app as an earlier OpsCrew deployed it: no list of choices, no cache. */
  async function deployed(options: { database?: true } = {}) {
    const facts = options.database
      ? appFacts(["DATABASE_URL"], [["postgres", "pg", "DATABASE_URL"]])
      : appFacts(["REDIS_URL"], [["redis", "ioredis", "REDIS_URL"]]);
    const made = await project(id, { facts });
    const { deps, plan } = made;
    if (plan.target.provider !== id) throw new Error(`not a plan on ${id}`);
    const { cache: _cache, database, ...others } = plan.target.components;
    const compute = { service: before, why: "x", alternatives: [], monthlyCostUsd: 9, config };
    const target = {
      ...plan.target,
      preset: optionId.slice(id.length + 1),
      compute: before,
      choices: undefined,
      components: { ...others, compute, ...(options.database ? { database } : {}) },
    };
    const earlier = JSON.parse(JSON.stringify({ ...plan, target, designOption: optionId }));
    await writeArtifact("plan", deps.paths.files.plan, earlier);
    await writeManagedState(deps, plan);
    return made;
  }

  it("stays, with its size, and design says how to move it", async () => {
    const { deps } = await deployed();
    for (const choice of [{ optionId }, {}]) {
      const { target } = (await runDesign(deps, choice)).plan;
      expect(target).toMatchObject({ compute: before, components: { compute: { config } } });
    }
    const said = deps.reporter.text();
    expect(said).toContain(`The app stays on ${before}`);
    expect(said).toMatch(new RegExp(`--set compute=${now}\\S* moves it.*deletes`));
    // Lightsail doesn't reach a cache of OpsCrew's: the app keeps the Redis it has.
    if (id === "aws") expect(said).toMatch(/makes no cache/);
  });

  it("changes when the user says so", async () => {
    const { deps } = await deployed();
    const moved = await runDesign(deps, { optionId, setFlags: [`compute=${now}`] });
    expect(moved.plan.target).toMatchObject({ compute: now });
    expect(deps.reporter.text()).toMatch(
      new RegExp(
        `moves from ${before} to ${now}.*deletes the service that runs now, with its address`,
      ),
    );
  });

  it("changes with another option", async () => {
    const { deps } = await deployed();
    // Azure's own tests have it: its other options run on Container Apps too.
    if (id === "azure") return;
    const moved = await runDesign(deps, { optionId: `${id}-production-ha` });
    expect(moved.plan.target).not.toMatchObject({ compute: before });
    expect(deps.reporter.text()).toMatch(/deletes the service that runs now, with its address/);
  });

  it.runIf(id === "aws")("says what the way out of a refusal deletes", async () => {
    const { deps } = await deployed({ database: true });
    await expect(runDesign(deps, { optionId })).rejects.toMatchObject({
      message: expect.stringContaining(`An app on ${before} can't reach the database`),
      hint: expect.stringMatching(
        /--set compute\.service=ec2-compose.*deletes the service that runs now, with its address/s,
      ),
    });
  });
});

describe("a value a cloud's store doesn't take (#540)", () => {
  const facts = {
    ...FACTS,
    envVars: [
      ...(FACTS.envVars ?? []),
      { name: "SENTRY_DSN", files: ["a.ts"], clientExposed: false, secretLikely: true },
    ].sort((a, b) => a.name.localeCompare(b.name)),
  };
  const withValue = (id: ManagedCloudProviderId, value: string, options = {}) =>
    project(id, {
      facts,
      env: { APP_SECRET, SUPPORT_EMAIL: `help@example.com\nSENTRY_DSN=${value}` },
      ...options,
    });

  it.each(MANAGED_CLOUDS)("counts an empty one as missing on %s", async (id) => {
    const { engine, provision } = await withValue(id, "");
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringMatching(/SENTRY_DSN has no value.*Nothing was changed\./),
    });
    expect(engine.planned).toEqual([]);
  });

  it("leaves an empty one out where the app can do without it", async () => {
    const optional = facts.envVars.map((one) =>
      one.name === "SENTRY_DSN" ? { ...one, secretLikely: false, hasDefault: true } : one,
    );
    const { store, provision } = await withValue("aws", "", {
      facts: { ...facts, envVars: optional },
    });
    await provision();
    expect(store.values.has("SENTRY_DSN")).toBe(false);
    expect(store.values.get("SUPPORT_EMAIL")).toBe("help@example.com");
  });

  it("keeps an empty one on EC2 with Compose, where it goes with the deploy", async () => {
    const { provision } = await withValue("aws", "", { setFlags: ["compute=ec2-compose"] });
    const { appEnvironment } = (await provision()) as { appEnvironment?: AppEnvironment };
    expect(appEnvironment?.values.app.SENTRY_DSN).toBe("");
  });

  it.each([
    ["aws", "x".repeat(4097), /SENTRY_DSN is longer than the 4 KB/],
    ["aws", "a{{b}}c", /SENTRY_DSN has a text in double braces/],
    ["gcp", "x".repeat(65_537), /SENTRY_DSN is longer than the 64 KB/],
    ["azure", "x".repeat(25_601), /SENTRY_DSN is longer than the 25 KB that Azure Key Vault/],
  ] as const)("stops on %s before anything is planned, naming it", async (id, value, message) => {
    const { engine, provision } = await withValue(id, value);
    const failure = await provision().then(
      () => new Error("it went on"),
      (error: Error) => error,
    );
    expect(failure.message).toMatch(message);
    expect(failure.message).toContain("Nothing was changed.");
    expect(failure.message).not.toContain(value);
    expect(engine.planned).toEqual([]);
  });

  it("takes them in Secrets Manager, up to its own limit", async () => {
    const take = { setFlags: ["secrets.service=secrets-manager-bundle"] };
    const { store, provision } = await withValue("aws", `{{x}}${"x".repeat(5000)}`, take);
    await provision();
    expect(JSON.stringify([...store.values])).toContain("{{x}}");
    const big = await withValue("aws", "x".repeat(65_000), take);
    await big.provision();
    const over = await withValue("aws", "x".repeat(65_530), take);
    await expect(over.provision()).rejects.toThrow(/64 KB/);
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
    // The app's own health route, which the deploy asks on the server.
    expect(workflow).toContain('HEALTH_PATH: "/api/health"');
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
    const { deps, plan, cloud, engine, store, provision } = await project(id);
    await provision();
    store.values.clear();
    await provision();
    expect(store.passwords).toHaveLength(2);
    expect(store.values.get("DATABASE_URL")).toContain(`:${store.passwords[1]}@db.internal`);
    expect(store.values.get("APP_SECRET")).toBe(APP_SECRET);
    // The state still has the app: only this computer's record says what the value was.
    const { target } = plan;
    engine.resources = [
      target.provider === "azure"
        ? (AZURE_ADDRESSES[target.compute] ?? "")
        : id === "aws"
          ? "aws_ecs_service.app"
          : "google_cloud_run_v2_service.app",
    ];
    if (id === "azure") cloud.runningVariables = async () => [];
    store.values.delete("AUTH_SECRET");
    await provision();
    expect(approvalOf(deps)).toMatch(/gets AUTH_SECRET from this computer's record/);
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
    expect(deps.reporter.text()).toMatch(/AUTH_SECRET stays as/);
    expect(deps.reporter.text()).toMatch(/DATABASE_URL stays as it is/);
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

/**
 * Where a value of the app can live at a cloud: this computer's record (`app_values.json`), its
 * generated values, the values file, the terminal, SSM, the bundle in Secrets Manager, Google
 * Cloud's store, the running service, and an EC2 server with GitHub's settings for its deploy.
 * One row for each step that changes where it lives: the value the running app has stays unless
 * the user gives another one, or `provision` stops before the approval.
 */
describe("a value the running app has, wherever its values move (#540)", () => {
  type Place = "ssm" | "bundle" | "host";
  const BUNDLE = "opscrew/shop-api/prod/app-env";
  const HOST = "203.0.113.7";
  const FLAGS: Record<Place, string[]> = {
    ssm: ["compute=ecs-fargate"],
    bundle: ["compute=ecs-fargate", "secrets.service=secrets-manager-bundle"],
    host: ["compute=ec2-compose"],
  };
  const SSM = "secrets.service=ssm-parameter-store-standard";
  /** Each step, as `opscrew design` takes it. */
  const STEPS = {
    "the bundle": { to: "bundle", design: { setFlags: FLAGS.bundle } },
    "production-ha": { to: "bundle", design: { optionId: "aws-production-ha" } },
    SSM: { to: "ssm", design: { setFlags: [...FLAGS.ssm, SSM] } },
    EC2: { to: "host", design: { setFlags: FLAGS.host } },
  } as const;
  type Step = keyof typeof STEPS;
  /** What an apply does, by what the state has of it after a cut. */
  type Done =
    | "service gone"
    | "old gone"
    | "bundle gone"
    | "database made"
    | "bundle made"
    | "definition made"
    | "new made";
  /** An apply that stops with only `done`; `outputs: false` when the state has lost them. */
  interface Halfway {
    done: readonly Done[];
    outputs: boolean;
  }
  const OLDER = { APP_SECRET: "leaked-before", AUTH_SECRET: "leaked-before" };

  /**
   * The app on AWS at `at`, provisioned once (not yet with `first: false`): its stores, its server
   * and what it runs with.
   */
  async function appAt(
    at: Place,
    { database = false, first = true }: { database?: boolean; first?: boolean } = {},
  ) {
    const ssm = new Map<string, string>();
    let bundle: string | undefined;
    /** Whether the bundle exists: a deleted one answers with an error for 30 days. */
    let made: "never" | "there" | "deleted" = "never";
    let host: Record<string, string> = {};
    let place: Place = at;
    let password = "";
    let computer = "the first";
    let cut:
      | "the apply stops halfway"
      | "the terminal closes after the apply"
      | Halfway
      | undefined;
    /** The state's addresses, and whether the next apply makes the database or the server anew. */
    const state = new Set<string>();
    const anew = { database, server: false };
    let applied = false;
    let refused = false;
    const kept = (name: string | undefined) => {
      if (refused) throw new Error("AWS said AccessDeniedException (HTTP 400)");
      if (name === undefined) return Object.fromEntries(ssm);
      if (made === "deleted") throw new Error("the secret was marked for deletion");
      return JSON.parse(bundle ?? "{}") as Record<string, string>;
    };
    const cloud: ManagedCloudProjectOptions["cloud"] = {
      storedSecrets: async ({ names }) => names.filter((name) => ssm.has(name)),
      storedValues: async () =>
        Object.entries(kept(undefined)).map(([name, value]) => ({ name, value })),
      readSecret: async ({ name }) => {
        kept(name);
        return bundle;
      },
      setDatabasePassword: async (input) => {
        password = input.password;
      },
      writeSecrets: async ({ secrets }) => {
        if (applied && cut !== undefined) throw new Error("the terminal closed");
        for (const { store, name, value } of secrets) {
          if (store !== "secrets-manager") ssm.set(name.split("/").at(-1) ?? name, value);
          else if (made === "there") bundle = value;
          else throw new Error("the bundle isn't there");
        }
        return { written: secrets.map(({ name }) => name) };
      },
    };
    const {
      deps,
      engine,
      cloud: fake,
    } = await project("aws", {
      setFlags: FLAGS[at],
      facts: appFacts(
        ["APP_SECRET", "AUTH_SECRET", ...(database ? ["DATABASE_URL"] : [])],
        database ? [["postgres", "pg", "DATABASE_URL"]] : [],
      ),
      appServices: database ? { database: { engine: "postgres" } } : {},
      cloud,
      env: { APP_SECRET },
    });
    const { cache_host: _host, cache_port: _port, ...outputs } = outputsOf("aws");
    const readPlan = () => readArtifact("plan", deps.paths.files.plan);
    const placeOf = async (): Promise<Place> => {
      const { target } = await readPlan();
      if (target.provider !== "aws") throw new Error("not AWS's plan");
      if (target.compute === "ec2-compose") return "host";
      return target.components.secrets?.service === "secrets-manager-bundle" ? "bundle" : "ssm";
    };
    const change = [
      { address: "example.app", type: "example", name: "app", action: "update", destroys: false },
    ] as unknown as typeof engine.pending;
    const DATABASE = "aws_db_instance.app";
    const DEFINITION = "aws_ecs_task_definition.app";
    const BUNDLE_ADDRESS = "aws_secretsmanager_secret.app_env";
    engine.apply = async () => {
      const to = await placeOf();
      const halfway = typeof cut === "object" ? cut : undefined;
      const does = (step: Done) => halfway === undefined || halfway.done.includes(step);
      const compute = to === "host" ? "aws_instance.app" : "aws_ecs_service.app";
      state.add("aws_vpc.main");
      if (does("old gone")) {
        if (to !== "host" || anew.server) state.delete("aws_instance.app");
        if (to === "host") state.delete(DEFINITION);
        anew.server = false;
      }
      if (to === "host" && does("service gone")) state.delete("aws_ecs_service.app");
      if (to !== "bundle" && made === "there" && does("bundle gone")) {
        made = "deleted";
        bundle = undefined;
        state.delete(BUNDLE_ADDRESS);
      }
      if (anew.database && does("database made")) {
        anew.database = false;
        password = "the-cloud's-own";
        state.add(DATABASE);
      }
      if (to === "bundle" && does("bundle made")) {
        made = "there";
        state.add(BUNDLE_ADDRESS);
      }
      if (to !== "host" && does("definition made")) state.add(DEFINITION);
      if (does("new made")) state.add(compute);
      if (halfway?.outputs === false) engine.outputs = {};
      if (halfway === undefined) {
        const { app_endpoint, ...others } = outputs;
        engine.outputs = {
          ...(database ? others : {}),
          app_endpoint,
          ...(to === "host" ? { instance_public_ip: HOST } : {}),
        };
      }
      engine.resources = [...state];
      await writeManagedState(deps, await readPlan(), {
        resources: [...state].map((address) => {
          const [type, name] = address.split(".");
          return {
            mode: "managed",
            type,
            name,
            provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
            instances: [
              {
                attributes:
                  address === DATABASE ? { engine: "postgres", engine_version: "17.5" } : {},
              },
            ],
          };
        }),
      });
      applied = true;
      return cut === "the apply stops halfway" || halfway !== undefined
        ? { ok: false, outputs: {}, log: "the line dropped" }
        : { ok: true, outputs: engine.outputs, log: "" };
    };
    /** What the engine plans: the database too while the cloud has none. */
    const plans = () => {
      const one = { address: DATABASE, type: "aws_db_instance", name: "app", destroys: false };
      engine.pending = [
        ...change,
        ...(anew.database ? [{ ...one, action: "create" }] : []),
      ] as unknown as typeof engine.pending;
    };
    const provision = async (input: { planOnly?: boolean } = {}) => {
      applied = false;
      const plan = await readPlan();
      const result = await provisionWithValues("aws", deps, { plan, engine, ...input });
      if (input.planOnly === true) return;
      if (result.applied) engine.pending = [];
      place = await placeOf();
      if (place !== "host") return;
      if (cut !== undefined) throw new Error("the terminal closed");
      // As `storeEc2ComposeDeploySecrets` gives them to the deploy, and records them.
      const { appEnvironment } = result as { appEnvironment?: AppEnvironment };
      const environment = appEnvironment ?? (await buildAppEnvironment(deps, plan, {}, HOST));
      host = environment.values.app;
      await recordStoredValues(deps, plan, { appEnv: environment.appEnv });
    };
    /** What the terminal has, over what this computer keeps. */
    const terminal = (env: Record<string, string>) => {
      const { APP_SECRET: _app, AUTH_SECRET: _auth, DATABASE_URL: _url, ...rest } = deps.env;
      Object.assign(deps, { env: { ...rest, ...env } });
    };
    plans();
    if (first) {
      await provision();
      terminal({});
    }
    const running = (): Record<string, string> =>
      place === "host" ? host : place === "bundle" ? kept(BUNDLE) : Object.fromEntries(ssm);
    const app = {
      deps,
      engine,
      cloud: fake,
      provision,
      terminal,
      running,
      password: () => password,
      /** What the store the app reads has for `name` now, whoever put it there. */
      put: (name: string, value: string) => {
        if (place === "ssm") ssm.set(name, value);
        else bundle = JSON.stringify({ ...kept(BUNDLE), [name]: value });
      },
      drop: (name: string) => {
        if (place === "ssm") ssm.delete(name);
        else bundle = JSON.stringify({ ...kept(BUNDLE), [name]: undefined });
      },
      /** `opscrew design` for `step`; the next `provision` takes it. */
      design: async (step: Step) => {
        await runDesign(deps, { ...STEPS[step].design });
        plans();
        engine.planned.length = 0;
        (deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      },
      /** From here on it is a computer with the repository and the state, without the values. */
      otherComputer: async () => {
        for (const name of ["app_values.json", "generated_values.json"]) {
          await rm(join(deps.paths.projectHomeDir, name), { force: true });
        }
      },
      /** From here on it is computer `name`: each has its own values, and none to begin with. */
      computer: async (name: string) => {
        const home = deps.paths.projectHomeDir;
        await mkdir(join(home, "computers"), { recursive: true });
        for (const file of ["app_values.json", "generated_values.json"]) {
          const aside = (who: string) => join(home, "computers", `${who}-${file}`);
          const text = await readFile(join(home, file), "utf8").catch(() => undefined);
          if (text !== undefined) await writeFile(aside(computer), text);
          await rm(join(home, file), { force: true });
          const its = await readFile(aside(name), "utf8").catch(() => undefined);
          if (its !== undefined) await writeFile(join(home, file), its);
        }
        computer = name;
      },
      /** `opscrew rotate` of everything on another computer, the database's password with it. */
      rotatedElsewhere: () => {
        app.put("AUTH_SECRET", "rotated-elsewhere");
        app.put("APP_SECRET", "changed-elsewhere");
        const { DATABASE_URL: url } = running();
        if (url === undefined) return;
        app.put("DATABASE_URL", url.replace(password, "RotatedPassword"));
        password = "RotatedPassword";
      },
      cutAt: (now: typeof cut) => {
        cut = now;
        plans();
      },
      /** The next apply makes the server, or the database, anew. */
      replaces: (what: keyof typeof anew) => {
        anew[what] = true;
        if (what === "database") state.delete(DATABASE);
        plans();
      },
      /** What SSM has from before the app was where it is. */
      older: (values: Record<string, string>) => {
        for (const one of Object.entries(values)) ssm.set(...one);
      },
      refuse: () => {
        refused = true;
      },
    };
    return app;
  }

  type App = Awaited<ReturnType<typeof appAt>>;
  const CUTS = ["the apply stops halfway", "the terminal closes after the apply"] as const;
  /** The steps that take the values out of a store, by the store. */
  const FROM_STORES = [
    ["ssm", "the bundle"],
    ["ssm", "production-ha"],
    ["ssm", "EC2"],
    ["bundle", "SSM"],
    ["bundle", "EC2"],
  ] as const;
  /** Who has the app's values now, beside the store. */
  const KNOWN: Record<string, (app: App) => Promise<void> | void> = {
    "only the store has them": (app) => app.otherComputer(),
    "another computer rotated them": (app) => app.rotatedElsewhere(),
    "this computer has them": () => undefined,
  };

  const stops = async (app: App) => {
    const found = await stopOf(app.provision());
    expect(found.message).toContain("Nothing was changed");
    expect(app.engine.planned).toEqual([]);
    expect(approvalOf(app.deps)).toBe("");
    return found;
  };
  /** The next runs change nothing, the database's password with it. */
  const stays = async (app: App, before: Record<string, string>, password: string) => {
    for (const _run of ["this run", "the next"]) {
      expect(app.running()).toEqual(before);
      expect(app.password()).toBe(password);
      await app.provision();
    }
  };

  it.each(
    FROM_STORES.flatMap(([at, step]) =>
      Object.keys(KNOWN).flatMap((who) =>
        [false, true].map((database) => [at, step, who, database] as const),
      ),
    ),
  )("stays from %s to %s, when %s (with a database: %s)", async (at, step, who, database) => {
    const app = await appAt(at, { database });
    await KNOWN[who]?.(app);
    const [before, password] = [app.running(), app.password()];
    expect(Object.keys(before)).toHaveLength(database ? 3 : 2);
    await app.design(step);
    await app.provision();
    await stays(app, before, password);
  });

  it.each(
    [...FROM_STORES, ["host", "SSM"] as const, ["host", "the bundle"] as const].flatMap(
      ([at, step]) => CUTS.map((cut) => [at, step, cut] as const),
    ),
  )("stays from %s to %s when %s, in the next run", async (at, step, cut) => {
    const app = await appAt(at, { database: true });
    if (at !== "host") app.rotatedElsewhere();
    const [before, password] = [app.running(), app.password()];
    await app.design(step);
    app.cutAt(cut);
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    await app.provision();
    await stays(app, before, password);
  });

  it.each([
    ["ssm", "the bundle"],
    ["bundle", "SSM"],
    ["host", "SSM"],
  ] as const)("stays from %s to %s when another computer finishes the run", async (at, step) => {
    const app = await appAt(at);
    const [before, password] = [app.running(), app.password()];
    await app.design(step);
    app.cutAt("the apply stops halfway");
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    await app.otherComputer();
    await app.provision();
    await stays(app, before, password);
  });

  it.each([
    ["ssm", "EC2"],
    ["bundle", "EC2"],
    ["host", "the bundle"],
  ] as const)(
    "stops from %s to %s on a computer that can't finish another one's run",
    async (at, step) => {
      const app = await appAt(at);
      await app.design(step);
      app.cutAt("the apply stops halfway");
      await expect(app.provision()).rejects.toThrow();
      app.cutAt(undefined);
      await app.otherComputer();
      app.engine.planned.length = 0;
      (app.deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      app.terminal({ APP_SECRET });
      expect((await stops(app)).message).toContain("AUTH_SECRET");
    },
  );

  /** Every state that a cut leaves of an apply that does `steps`, each after what it needs. */
  const statesOf = (steps: readonly (readonly [Done, ...Done[]])[]): Done[][] =>
    steps.reduce<Done[][]>(
      (states, [step, ...needs]) => [
        ...states,
        ...states
          .filter((done) => needs.every((one) => done.includes(one)))
          .map((s) => [...s, step]),
      ],
      [[]],
    );
  /**
   * The steps from one place to another, with what OpenTofu does before each: the ECS service is
   * the same with SSM and the bundle, and an EC2 server another one after a change of its size.
   */
  const MOVES = [
    ["ssm", "EC2", [["service gone"], ["old gone", "service gone"], ["new made"]]],
    [
      "bundle",
      "EC2",
      [["service gone"], ["old gone", "service gone"], ["bundle gone", "old gone"], ["new made"]],
    ],
    ["host", "SSM", [["old gone"], ["definition made"], ["new made", "definition made"]]],
    [
      "host",
      "the bundle",
      [
        ["old gone"],
        ["bundle made"],
        ["definition made", "bundle made"],
        ["new made", "definition made"],
      ],
    ],
    ["host", "EC2", [["old gone"], ["new made", "old gone"]]],
    ["ssm", "the bundle", [["bundle made"]]],
    ["bundle", "SSM", [["bundle gone"]]],
  ] as const satisfies readonly (readonly [Place, Step, readonly (readonly [Done, ...Done[]])[]])[];
  const PARTIAL = MOVES.flatMap(([at, step, steps]) =>
    statesOf([...steps, ["database made"]]).flatMap((done) =>
      [true, false].map((outputs) => ({
        at,
        step,
        done,
        outputs,
        left: `${done.join(", ") || "nothing done"}${outputs ? "" : ", no outputs"}`,
      })),
    ),
  );
  /**
   * What the app reads after a cut: the store whose values are its own, SSM where an apply stopped
   * before the bundle had them, its server, or nothing. `undefined` for a move that went through.
   */
  const readsAfter = (at: Place, step: Step, cut: Halfway | undefined) => {
    const { to } = STEPS[step];
    if (cut === undefined) return to === "host" ? "host" : "store";
    const did = (one: Done) => cut.done.includes(one);
    if (at !== "host") {
      if (to !== "host") return to === "bundle" && did("bundle made") ? "unfinished" : "store";
      return !did("service gone") ? "store" : did("new made") ? "host" : "nowhere";
    }
    if (to === "host")
      return did("old gone") && !did("new made") && !cut.outputs ? "nowhere" : "host";
    if (did("new made")) return to === "bundle" ? "unfinished" : "store";
    if (!did("old gone") || cut.outputs) return "host";
    if (did("definition made")) return to === "bundle" ? "unfinished" : "store";
    return "nowhere";
  };
  /** The app `at` one place, whose apply towards `step` stopped with `halfway`. */
  const stoppedAt = async (
    at: Place,
    step: Step,
    { done, outputs }: Halfway,
    { database = true }: { database?: boolean } = {},
  ) => {
    const app = await appAt(at, { database });
    if (at !== "host") app.rotatedElsewhere();
    if (at !== "ssm") app.older(OLDER);
    const before = app.running();
    await app.design(step);
    // A size of the server that AWS changes only with a new one, and a database made anew.
    if (at === "host" && step === "EC2") app.replaces("server");
    if (done.includes("database made")) app.replaces("database");
    app.cutAt({ done, outputs });
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    return { app, before };
  };

  it.each(PARTIAL)(
    "stays from $at to $step after a cut: $left",
    async ({ at, step, ...halfway }) => {
      const { app, before } = await stoppedAt(at, step, halfway);
      await app.provision();
      const { DATABASE_URL: url, ...values } = app.running();
      const { DATABASE_URL: _url, ...others } = before;
      expect(values).toEqual(others);
      expect(url).toContain(`:${app.password()}@`);
      await stays(app, app.running(), app.password());
    },
  );

  it.each(
    PARTIAL.filter(({ done }) => !done.includes("database made")).flatMap((one) =>
      [true, false].map((database) => ({ ...one, database })),
    ),
  )(
    "is never another one on a second computer, from $at to $step after a cut: $left (with a database: $database)",
    async ({ at, step, database, ...halfway }) => {
      const { app, before } = await stoppedAt(at, step, halfway, { database });
      await app.otherComputer();
      app.engine.planned.length = 0;
      (app.deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      app.terminal({ APP_SECRET: before.APP_SECRET ?? "" });
      const reads = readsAfter(at, step, halfway);
      // SSM never had the address of a server's database.
      const unknown = reads === "unfinished" && at === "host" && database;
      if (reads === "host" || reads === "nowhere" || unknown) {
        const { message, hint } = await stops(app);
        expect(message).toMatch(
          database
            ? halfway.outputs
              ? /doesn't have the password OpsCrew gave the app's database/
              : /can't tell from here what the running app has in DATABASE_URL/
            : reads === "host"
              ? /The app has AUTH_SECRET on its EC2 server/
              : /neither a service nor a server.*AUTH_SECRET/,
        );
        expect(hint).toContain("opscrew secrets restore");
        return;
      }
      await app.provision();
      expect(app.running()).toEqual(before);
      const said = approvalOf(app.deps);
      expect(said).not.toContain("OpsCrew makes");
      if (reads === "unfinished") {
        expect(said).toMatch(FROM_SSM);
        expect(said).not.toContain("the app has now");
      }
    },
  );

  const FROM_SSM = /The app gets [^.]*AUTH_SECRET[^.]* from SSM Parameter Store, .*older one/;
  const MADE =
    /OpsCrew makes [^.]*AUTH_SECRET[^.]*\. If the app already has one.*opscrew secrets restore/;
  /** Without the database: a computer that lacks its password stops on a server anyway. */
  const SECOND = [
    ...PARTIAL.filter(({ done }) => !done.includes("database made")),
    ...MOVES.map(([at, step]) => ({ at, step, done: undefined, outputs: true, left: "no cut" })),
  ];

  it.each(SECOND)(
    "is never replaced without a word on a second computer that provisioned the app before, from $at to $step: $left",
    async ({ at, step, done, outputs }) => {
      const app = await appAt(at);
      if (at !== "ssm") app.older(OLDER);
      await app.computer("the second");
      if (at === "host") {
        // It gave the app only a value of the user's own, before the plan listed the other.
        const plan = await readArtifact("plan", app.deps.paths.files.plan);
        await writeAppValues(app.deps, plan, { app: { APP_SECRET }, build: {} });
      } else await app.provision();
      await app.computer("the first");
      const before = app.running();
      await app.design(step);
      if (at === "host" && step === "EC2") app.replaces("server");
      const cut = done === undefined ? undefined : { done, outputs };
      app.cutAt(cut);
      const { message } = await stopOf(app.provision());
      expect(message === "it didn't stop").toBe(cut === undefined);
      app.cutAt(undefined);

      await app.computer("the second");
      (app.deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      app.terminal({ APP_SECRET });
      await app.provision({ planOnly: true });
      const planned = app.deps.reporter.text();
      await app.provision();
      const said = approvalOf(app.deps);
      const reads = readsAfter(at, step, cut);
      const same = app.running().AUTH_SECRET === before.AUTH_SECRET;
      if (reads === "store") {
        expect(app.running()).toEqual(before);
        expect(said).not.toMatch(/OpsCrew makes|older one/);
        return;
      }
      const line = reads === "host" ? MADE : /The app gets [^.]*AUTH_SECRET[^.]* from .*older one/;
      expect([same, planned]).toEqual([reads !== "host" && same, expect.stringMatching(line)]);
      expect(said).toMatch(line);
      expect(said).not.toContain("the app has now");
      for (const value of [...Object.values(before), ...Object.values(app.running())]) {
        expect([planned, said].join()).not.toContain(value);
      }
    },
  );

  it("isn't what the app has now when SSM refused a newer one and another computer goes on", async () => {
    const app = await appAt("host", { first: false });
    app.terminal({ APP_SECRET: "a{{b}}c" });
    await app.provision();
    app.terminal({});
    app.older(OLDER);
    await app.design("the bundle");
    app.cutAt({ done: ["old gone", "bundle made", "definition made", "new made"], outputs: true });
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    await app.otherComputer();
    // Back to SSM, too, whose values are as old.
    for (const step of ["SSM", "the bundle"] as const) {
      await app.design(step);
      await app.provision({ planOnly: true });
      const said = app.deps.reporter.text();
      expect(said).toMatch(FROM_SSM);
      expect(said).not.toContain("the app has now");
    }
    await app.provision();
    expect(approvalOf(app.deps)).toMatch(FROM_SSM);
  });

  it("stays this computer's on the way to EC2 while a part of the old service stands", async () => {
    const done = ["service gone", "old gone", "bundle gone"] as const;
    const { app, before } = await stoppedAt("bundle", "EC2", { done, outputs: true });
    app.engine.resources = [...(app.engine.resources ?? []), "aws_iam_role.lambda_exec"];
    await app.provision();
    expect(app.running()).toEqual(before);
    const said = approvalOf(app.deps);
    expect(said).toMatch(/gets APP_SECRET and AUTH_SECRET from this computer's record/);
    expect(said).toMatch(/SSM Parameter Store has (another|others)/);
  });

  it("is named where a store has another one than this computer's while the app runs nowhere", async () => {
    const done = ["service gone", "old gone"] as const;
    for (const step of ["EC2", "SSM"] as const) {
      const { app, before } = await stoppedAt("ssm", "EC2", { done, outputs: true });
      app.older({ AUTH_SECRET: "rotated-since" });
      await app.design(step);
      await app.provision();
      expect(app.running()).toEqual(before);
      const said = approvalOf(app.deps);
      expect(said).toMatch(/gets AUTH_SECRET from this computer's record.*Store has another/);
      expect(said).not.toMatch(/gets [^.]*APP_SECRET/);
    }
  });

  it("is named where this computer's record has another one than the store the app leaves", async () => {
    for (const [at, step] of FROM_STORES) {
      const app = await appAt(at);
      app.put("AUTH_SECRET", "rotated-elsewhere");
      await app.design(step);
      await app.provision();
      expect(app.running()).toMatchObject({ APP_SECRET, AUTH_SECRET: "rotated-elsewhere" });
      expect(approvalOf(app.deps)).toMatch(
        /gets AUTH_SECRET from [^.]*, where the app reads it now\. This computer's record has another/,
      );
    }
  });

  it("is named where only this computer's record can say what the app's server has", async () => {
    for (const step of ["SSM", "the bundle"] as const) {
      const app = await appAt("host");
      await app.design(step);
      await app.provision();
      expect(approvalOf(app.deps)).toMatch(
        /gets APP_SECRET and AUTH_SECRET from this computer's record, .*older one/,
      );
    }
  });

  it("is named where the app's server may have it and this computer doesn't", async () => {
    for (const step of ["SSM", "the bundle"] as const) {
      const app = await appAt("host");
      await app.design(step);
      const plan = await readArtifact("plan", app.deps.paths.files.plan);
      const optional = {
        name: "SENTRY_DSN",
        source: "user",
        secret: true,
        optional: true,
      } as const;
      plan.app.env.push(optional);
      await writeArtifact("plan", app.deps.paths.files.plan, plan);
      await app.provision();
      expect(approvalOf(app.deps)).toMatch(
        /SENTRY_DSN has no value here, so the app uses the default.*bring the record first/,
      );
    }
  });

  it("isn't said to come from the record where OpsCrew works it out anew", async () => {
    const app = await appAt("host");
    await app.design("SSM");
    const plan = await readArtifact("plan", app.deps.paths.files.plan);
    plan.app.env.push({ name: "APP_URL", source: "derived", secret: true });
    await writeArtifact("plan", app.deps.paths.files.plan, plan);
    const file = join(app.deps.paths.projectHomeDir, "app_values.json");
    const record = JSON.parse(await readFile(file, "utf8"));
    record.app.APP_URL = "https://before.example.com";
    await writeFile(file, JSON.stringify(record));
    await app.provision();
    expect(app.running().APP_URL).not.toBe("https://before.example.com");
    expect(approvalOf(app.deps)).toMatch(
      /gets APP_SECRET and AUTH_SECRET from this computer's record/,
    );
  });

  it.each(
    (["ssm", "bundle", "host"] as const).flatMap((at) =>
      statesOf([
        ["database made"],
        ...(at === "bundle"
          ? ([
              ["bundle made"],
              ["definition made", "bundle made"],
              ["new made", "definition made"],
            ] as const)
          : at === "ssm"
            ? ([["definition made"], ["new made", "definition made"]] as const)
            : ([["new made"]] as const)),
      ]).map((done) => ({ at, done, left: done.join(", ") || "only the network" })),
    ),
  )("is in place at $at when the first apply stopped with: $left", async ({ at, done }) => {
    const app = await appAt(at, { database: true, first: false });
    app.cutAt({ done, outputs: false });
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    await app.provision();
    app.terminal({});
    const values = app.running();
    expect(values).toMatchObject({ APP_SECRET, AUTH_SECRET: expect.stringMatching(/.{20}/) });
    expect(values.DATABASE_URL).toContain(`:${app.password()}@`);
    await stays(app, values, app.password());
  });

  it.each(MOVES.filter(([at]) => at !== "ssm"))(
    "is never an older one from %s to %s after a cut of a run that gave another",
    async (at, step, steps) => {
      for (const done of statesOf(steps)) {
        const app = await appAt(at, { database: true });
        app.older(OLDER);
        const before = app.running();
        await app.design(step);
        if (at === "host" && step === "EC2") app.replaces("server");
        app.terminal({ APP_SECRET: "of-the-terminal" });
        app.cutAt({ done, outputs: true });
        await expect(app.provision()).rejects.toThrow();
        app.cutAt(undefined);
        app.terminal({});
        await app.provision();
        expect([done, app.running()]).toEqual([done, before]);
        await stays(app, before, app.password());
      }
    },
  );

  it("is the store's while Lambda waits for the app's first image", async () => {
    const { deps, engine, store, provision } = await project("aws", {
      setFlags: ["compute=lambda-web"],
      facts: appFacts(["APP_SECRET", "AUTH_SECRET"], []),
      appServices: {},
      env: { APP_SECRET },
    });
    await provision();
    engine.resources = ["aws_ecr_repository.app", "aws_iam_role.lambda_exec"];
    store.values.set("AUTH_SECRET", "rotated-elsewhere");
    await provision();
    expect(store.values.get("AUTH_SECRET")).toBe("rotated-elsewhere");
    for (const name of ["app_values.json", "generated_values.json"]) {
      await rm(join(deps.paths.projectHomeDir, name), { force: true });
    }
    await provision();
    expect(store.values.get("AUTH_SECRET")).toBe("rotated-elsewhere");
  });

  it("isn't looked for in SSM when an app's first EC2 server wasn't made", async () => {
    const app = await appAt("host", { first: false });
    app.cutAt({ done: [], outputs: false });
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    app.refuse();
    await app.provision();
    expect(app.running()).toMatchObject({ APP_SECRET });
  });

  it("comes from the store where the record lacks it, and the approval says so", async () => {
    const { app } = await stoppedAt("host", "EC2", { done: ["old gone"], outputs: false });
    const record = await readAppValues(app.deps);
    const { APP_SECRET: _lost, ...rest } = record?.app ?? {};
    const plan = await readArtifact("plan", app.deps.paths.files.plan);
    await rm(join(app.deps.paths.projectHomeDir, "app_values.json"), { force: true });
    await writeAppValues(app.deps, plan, { app: rest, build: {} });
    app.older({ APP_SECRET: "only-in-ssm" });
    await app.provision();
    expect(app.running()).toEqual({ ...rest, APP_SECRET: "only-in-ssm" });
    expect(approvalOf(app.deps)).toMatch(
      /gets APP_SECRET from SSM Parameter Store, .*older one: this computer's record doesn't have it/,
    );
  });

  it("stops where the record lacks it and the store can't be read", async () => {
    const { app } = await stoppedAt("host", "EC2", { done: ["old gone"], outputs: false });
    const plan = await readArtifact("plan", app.deps.paths.files.plan);
    const { APP_SECRET: _lost, ...rest } = (await readAppValues(app.deps))?.app ?? {};
    await rm(join(app.deps.paths.projectHomeDir, "app_values.json"), { force: true });
    await writeAppValues(app.deps, plan, { app: rest, build: {} });
    app.refuse();
    app.engine.planned.length = 0;
    (app.deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
    const { message } = await stops(app);
    expect(message).toContain("APP_SECRET");
    expect(message).not.toMatch(/the app has/i);
  });

  it("stays in the bundle after a cut when SSM can't take it and has an older one", async () => {
    const app = await appAt("host", { first: false });
    app.terminal({ APP_SECRET: "a{{b}}c" });
    await app.provision();
    app.terminal({});
    app.older(OLDER);
    const before = app.running();
    await app.design("the bundle");
    app.cutAt({ done: ["old gone", "bundle made", "definition made", "new made"], outputs: true });
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    await app.provision();
    await stays(app, before, app.password());
  });

  it("isn't rotated while the bundle has no value yet", async () => {
    const app = await appAt("ssm", { database: true });
    const before = app.running();
    await app.design("the bundle");
    app.cutAt("the terminal closes after the apply");
    await expect(app.provision()).rejects.toThrow();
    app.cutAt(undefined);
    const plan = await readArtifact("plan", app.deps.paths.files.plan);
    for (const name of ["database", "app:AUTH_SECRET"]) {
      const { engine } = app;
      const { message } = await stopOf(rotateCloudAppSecrets(app.deps, plan, [name], { engine }));
      expect(message).toMatch(/no value yet.*Nothing was rotated/s);
    }
    await app.provision();
    await stays(app, before, app.password());
  });

  it.each([
    ["ssm", "the bundle"],
    ["bundle", "SSM"],
  ] as const)(
    "needs a deploy right after from %s to %s, and the approval says so",
    async (at, step) => {
      const app = await appAt(at);
      await app.design(step);
      await app.provision();
      expect(approvalOf(app.deps)).toMatch(/deploy right after/i);
    },
  );

  it.each(["SSM", "the bundle"] as const)(
    "goes from EC2 to %s, not one the store has from before",
    async (step) => {
      const app = await appAt("ssm", { database: true });
      await app.design("EC2");
      app.terminal({ APP_SECRET: "newer-on-the-server", AUTH_SECRET: "newer-on-the-server" });
      await app.provision();
      app.terminal({});
      const [before, password] = [app.running(), app.password()];
      expect(before).toMatchObject({ AUTH_SECRET: "newer-on-the-server" });
      await app.design(step);
      app.cutAt("the apply stops halfway");
      await expect(app.provision()).rejects.toThrow();
      app.cutAt(undefined);
      await app.provision();
      await stays(app, before, password);
    },
  );

  it("goes back from the bundle to SSM, not the older one SSM still has", async () => {
    const app = await appAt("ssm");
    await app.design("the bundle");
    await app.provision();
    app.rotatedElsewhere();
    const before = app.running();
    await app.design("SSM");
    await app.provision();
    await stays(app, before, app.password());
  });

  it.each(["SSM", "the bundle", undefined] as const)(
    "stops an EC2 server's app that goes to %s without its record",
    async (step) => {
      const app = await appAt("host");
      const before = app.running();
      await app.otherComputer();
      if (step !== undefined) await app.design(step);
      app.engine.planned.length = 0;
      (app.deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      app.terminal({ APP_SECRET });
      const { message, hint } = await stops(app);
      expect(message).toContain("AUTH_SECRET");
      expect(hint).toMatch(/opscrew secrets restore.*in this terminal/s);
      // Whoever knows it can say it.
      app.terminal({ APP_SECRET, AUTH_SECRET: before.AUTH_SECRET ?? "" });
      await app.provision();
      expect(app.running()).toEqual(before);
    },
  );

  it.each(FROM_STORES)("stops from %s to %s when the store can't be read", async (at, step) => {
    const app = await appAt(at);
    await app.design(step);
    app.refuse();
    const { message, hint } = await stops(app);
    expect(message).toMatch(/APP_SECRET and AUTH_SECRET/);
    expect(message).toContain(at === "ssm" ? "SSM Parameter Store" : BUNDLE);
    expect(message).toContain("AccessDeniedException");
    expect(hint).toContain(at === "ssm" ? "ssm:GetParametersByPath" : "GetSecretValue");
  });

  it.each(FROM_STORES)(
    "stops from %s to %s when nothing has one the app needs",
    async (at, step) => {
      const app = await appAt(at);
      app.drop("APP_SECRET");
      await app.otherComputer();
      await app.design(step);
      expect((await stops(app)).message).toContain("APP_SECRET has no value");
    },
  );

  it.each(FROM_STORES)("is named in the approval from %s to %s", async (at, step) => {
    const app = await appAt(at);
    app.put("LEFT_BY_HAND", "nobody-lists-it");
    await app.design(step);
    await app.provision({ planOnly: true });
    // A plan alone keeps nothing on this computer.
    expect((await readAppValues(app.deps))?.app).not.toHaveProperty("LEFT_BY_HAND");
    await app.provision();
    const said = approvalOf(app.deps);
    const from = at === "ssm" ? "SSM Parameter Store" : BUNDLE;
    expect(said).toMatch(new RegExp(`APP_SECRET and AUTH_SECRET move from .*${from}`));
    expect(said).toMatch(/LEFT_BY_HAND.*opscrew\/plan\.yaml/);
    if (at === "bundle") expect(said).toMatch(new RegExp(`deletes .*${BUNDLE}`));
    const all = [said, app.deps.reporter.text(), JSON.stringify(app.deps.audit.entries)].join();
    for (const value of [...Object.values(app.running()), "nobody-lists-it"]) {
      expect(all).not.toContain(value);
    }
  });

  it("stops from the bundle to SSM when SSM doesn't take it", async () => {
    const app = await appAt("bundle");
    app.put("APP_SECRET", "a{{b}}c");
    await app.design("SSM");
    expect((await stops(app)).message).toMatch(/APP_SECRET has a text in double braces/);
  });

  it.each(FROM_STORES)("gives way from %s to %s to the one the user gives", async (at, step) => {
    const app = await appAt(at);
    await app.design(step);
    app.terminal({ APP_SECRET: "of-the-terminal", OPSCREW_APP_ENV_FILE: "values.env" });
    await writeFile(join(app.deps.paths.root, "values.env"), "AUTH_SECRET=of-the-file\n");
    await app.provision();
    expect(app.running()).toEqual({ APP_SECRET: "of-the-terminal", AUTH_SECRET: "of-the-file" });
  });

  it("stays when it is on the service itself and the store changes", async () => {
    const app = await appAt("ssm");
    app.drop("APP_SECRET");
    await app.otherComputer();
    const { cloud } = app;
    cloud.runningVariables = async () => [{ name: "APP_SECRET", state: "only-there" }];
    cloud.earlierSecrets = async ({ names }) =>
      names.includes("APP_SECRET") ? [{ name: "APP_SECRET", value: "set-by-hand" }] : [];
    const before = { ...app.running(), APP_SECRET: "set-by-hand" };
    await app.design("the bundle");
    await app.provision();
    expect(app.running()).toEqual(before);
  });

  it.each(["app:AUTH_SECRET", "database"])(
    "isn't rotated (%s) where the app doesn't read it yet",
    async (name) => {
      for (const [at, step] of FROM_STORES) {
        const app = await appAt(at, { database: true });
        const before = app.running();
        await app.design(step);
        const plan = await readArtifact("plan", app.deps.paths.files.plan);
        const { engine } = app;
        const { message } = await stopOf(rotateCloudAppSecrets(app.deps, plan, [name], { engine }));
        expect(message).not.toBe("it didn't stop");
        await app.provision();
        expect(app.running()).toEqual(before);
      }
    },
  );

  /** The app of `made` runs on `at`, whose variables are the vault's. Returns what moves it. */
  async function onAzure(made: Awaited<ReturnType<typeof project>>, at: string) {
    const { deps, plan, cloud, engine, store } = made;
    /** The state after the app went to `compute`, or lost the one it had. */
    const runsOn = async (compute?: string) => {
      const address = compute === undefined ? undefined : AZURE_ADDRESSES[compute];
      const held = ["azurerm_key_vault.app", ...(address === undefined ? [] : [address])];
      const resources = held.map((one) => {
        const [type = "", name = ""] = one.split(".");
        return { mode: "managed", type, name, instances: [{ attributes: {} }] };
      });
      await writeManagedState(deps, plan, { resources });
      engine.resources = held;
    };
    cloud.runningVariables = async () =>
      [...store.values.keys()].map((name) => ({ name, state: "stored" as const }));
    cloud.earlierSecrets = async () => [];
    await runsOn(at);
    return runsOn;
  }

  /** What the approval says of a value that may not be the app's; only PAGE_SIZE is in no store. */
  const DOUBTS = /OpsCrew makes|older one|has another|has others|gone with it: (?!PAGE_SIZE gets)/;

  const AZURE_MOVES = Object.keys(AZURE_ADDRESSES).flatMap((from) =>
    Object.keys(AZURE_ADDRESSES).flatMap((to) => (from === to ? [] : [[from, to] as const])),
  );

  it.each(
    AZURE_MOVES.flatMap(([from, to]) =>
      (["the outputs it had", "no outputs"] as const).map((left) => [from, to, left] as const),
    ),
  )(
    "stays on Azure from %s to %s when the apply deletes the old one, makes no new one and leaves %s",
    async (from, to, left) => {
      for (const who of [
        "the store",
        "another computer",
        "this computer",
        "the next computer",
        "one with a part of the record",
      ]) {
        const made = await project("azure", { setFlags: [`compute=${from}`] });
        const { deps, engine, store, provision } = made;
        await provision();
        const runsOn = await onAzure(made, from);
        const { APP_SECRET: _app, ...env } = deps.env;
        Object.assign(deps, { env });
        delete made.env.APP_SECRET;
        const forgets = async () => {
          for (const name of ["app_values.json", "generated_values.json"]) {
            await rm(join(deps.paths.projectHomeDir, name), { force: true });
          }
        };
        if (who === "another computer") {
          store.values.set("AUTH_SECRET", "rotated-elsewhere");
          store.values.set("APP_SECRET", "changed-elsewhere");
        }
        if (who === "the store") await forgets();
        const [before, passwords] = [new Map(store.values), store.passwords.length];
        await runDesign(deps, { setFlags: [`compute=${to}`] });
        engine.pending = [
          { address: "example.app", type: "example", name: "app", action: "update" },
        ] as unknown as typeof engine.pending;
        const { apply, outputs } = engine;
        engine.apply = async () => {
          await runsOn();
          if (left === "no outputs") engine.outputs = {};
          return { ok: false, outputs: {}, log: "the line dropped" };
        };
        await expect(provision()).rejects.toThrow(/the line dropped/);
        if (who === "the next computer") await forgets();
        if (who === "one with a part of the record") {
          await forgets();
          const app = { APP_SECRET: "from-before" };
          await writeAppValues(deps, made.plan, { app, build: {} });
        }
        engine.apply = async (...input) => {
          await runsOn(to);
          engine.outputs = outputs;
          return apply(...input);
        };
        await provision();
        // Every compute reads the one vault, which has them all: nothing to doubt.
        expect([who, approvalOf(deps)]).toEqual([who, expect.not.stringMatching(DOUBTS)]);
        await provision();
        expect([who, ...store.values]).toEqual([who, ...before]);
        expect(store.passwords).toHaveLength(passwords);
      }
    },
  );

  it.each(
    AZURE_MOVES.flatMap(([from, to]) =>
      (["the outputs it had", "no outputs"] as const).map((left) => [from, to, left] as const),
    ),
  )(
    "that was only on the old compute is said to be gone, from %s to %s, on another computer than the one that kept it, when the cut leaves %s",
    async (from, to, left) => {
      const made = await project("azure", { setFlags: [`compute=${from}`] });
      const { deps, cloud, engine, store, provision } = made;
      await provision();
      const runsOn = await onAzure(made, from);
      const own = {
        AUTH_SECRET: "set-by-hand",
        DATABASE_URL: "postgresql://me@db.example.com/shop",
      };
      for (const name of Object.keys(own)) store.values.delete(name);
      const { runningVariables } = cloud;
      cloud.runningVariables = async (input) => [
        ...((await runningVariables?.(input)) ?? []),
        ...Object.keys(own).map((name) => ({ name, state: "only-there" as const })),
      ];
      // OpsCrew can't read what a server has.
      cloud.earlierSecrets = async ({ computeKind, names }) =>
        computeKind === undefined
          ? []
          : Object.entries(own).flatMap(([name, value]) =>
              names.includes(name) ? [{ name, value }] : [],
            );
      await runDesign(deps, { setFlags: [`compute=${to}`] });
      engine.pending = [
        { address: "example.app", type: "example", name: "app", action: "update" },
      ] as unknown as typeof engine.pending;
      const { apply } = engine;
      engine.apply = async () => {
        await runsOn();
        if (left === "no outputs") engine.outputs = {};
        return { ok: false, outputs: {}, log: "the line dropped" };
      };
      await expect(provision()).rejects.toThrow(/the line dropped/);
      engine.apply = apply;
      for (const name of ["app_values.json", "generated_values.json"]) {
        await rm(join(deps.paths.projectHomeDir, name), { force: true });
      }
      const said = deps.reporter.text().length;
      (deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
      await provision({ planOnly: true });
      const planned = deps.reporter.text().slice(said);
      await provision();
      for (const text of [planned, approvalOf(deps)]) {
        expect(text).toMatch(/OpsCrew makes [^.]*AUTH_SECRET/);
        expect(text).toMatch(
          /state has no service.*gone with it: DATABASE_URL and PAGE_SIZE get /s,
        );
        // Each is said once, and nothing of a value that is in the vault.
        expect(text.match(/OpsCrew makes|gone with it/g)).toHaveLength(2);
        expect(text).not.toMatch(/older one|gets APP_SECRET/);
      }
    },
  );

  it.each([
    ["gcp", "cloud-run", "compute-engine"],
    ["gcp", "compute-engine", "cloud-run"],
    ["azure", "container-apps", "app-service"],
    ["azure", "container-apps", "vm-compose"],
    ["azure", "app-service", "container-apps"],
    ["azure", "app-service", "vm-compose"],
    ["azure", "vm-compose", "container-apps"],
    ["azure", "vm-compose", "app-service"],
  ] as const)("stays on %s from %s to %s: both read one store", async (id, from, to) => {
    for (const who of ["the store", "another computer", "this computer"]) {
      const made = await project(id, { setFlags: [`compute=${from}`] });
      const { deps, engine, store, provision } = made;
      await provision();
      if (id === "azure") {
        const runsOn = await onAzure(made, from);
        const { apply } = engine;
        engine.apply = async (...input) => {
          await runsOn(to);
          return apply(...input);
        };
      }
      const { APP_SECRET: _app, ...env } = deps.env;
      Object.assign(deps, { env });
      delete made.env.APP_SECRET;
      if (who === "another computer") {
        store.values.set("AUTH_SECRET", "rotated-elsewhere");
        store.values.set("APP_SECRET", "changed-elsewhere");
      }
      if (who === "the store") {
        for (const name of ["app_values.json", "generated_values.json"]) {
          await rm(join(deps.paths.projectHomeDir, name), { force: true });
        }
      }
      const before = new Map(store.values);
      await runDesign(deps, { setFlags: [`compute=${to}`] });
      engine.pending = [
        { address: "example.app", type: "example", name: "app", action: "update", destroys: false },
      ] as unknown as typeof engine.pending;
      await provision();
      await provision();
      expect([who, ...store.values]).toEqual([who, ...before]);
    }
  });
});
