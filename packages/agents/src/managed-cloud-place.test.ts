/**
 * Where an app at AWS, Azure or Google Cloud runs (issue #540): every command that changes something
 * there checks it before anything else, and gives the engine the plan's region and project itself. The
 * cloud is a fake; the engine is the real one in the last tests, where it is installed.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { selectEngine } from "@opscrew/iac-engine";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { runDesign } from "./design";
import { runDestroy } from "./destroy";
import { runDrift } from "./drift";
import { runProvision } from "./provision";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import { rotateEdgeOriginToken } from "./rotate/edge-origin-token";
import { placedEngine } from "./shared/managed-place";
import { takeSnapshot } from "./snapshot";
import {
  CLOUD_FACTS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  type ScriptedApprovalHandler,
  withAppSecret,
  writeManagedState,
} from "./testing";

const ACCOUNT = "111122223333";
const SUBSCRIPTION = "0000AAAA-0000-4000-8000-000000000001";
const GROUP = "rg-opscrew-shop-api-prod";

/** What the state says of the place, the same as outputs and as a resource alone. */
const PLACES = {
  aws: {
    there: "us-east-1",
    account: ACCOUNT,
    outputs: { ecr_repository_url: `${ACCOUNT}.dkr.ecr.eu-central-1.amazonaws.com/shop` },
    attributes: { arn: `arn:aws:ecs:eu-central-1:${ACCOUNT}:cluster/shop` },
    variables: { aws_region: "eu-central-1" },
  },
  gcp: {
    there: "us-central1",
    account: "shop-project",
    outputs: { artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images" },
    attributes: {
      region: "https://www.googleapis.com/compute/v1/projects/shop-project/regions/Europe-West1",
      project: "shop-project",
    },
    variables: { region: "europe-west1", project_id: "shop-project" },
  },
  azure: {
    there: "northeurope",
    account: SUBSCRIPTION,
    outputs: {
      resource_group_name: GROUP,
      app_fqdn: "shop.kind-1a2b3c4d.westeurope.azurecontainerapps.io",
    },
    attributes: {
      id: `/subscriptions/${SUBSCRIPTION}/resourceGroups/${GROUP}`,
      location: "West Europe",
    },
    variables: { location: "westeurope" },
  },
} as const;

/** The engine's provider that has each cloud's resources. */
const PROVIDERS = { aws: "aws", gcp: "google", azure: "azurerm" } as const;

/** The database the cloud runs for the app. */
const DATABASE = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
};

type Cloud = keyof typeof PLACES;
const CLOUDS = ["aws", "gcp", "azure"] as const;

/** An app deployed on `id`; `half`: its first apply stopped before there was an output. */
async function deployed(id: Cloud, options: ManagedCloudProjectOptions & { half?: true } = {}) {
  const { half, env, ...rest } = options;
  const { attributes, account } = PLACES[id];
  const outputs = { ...DATABASE, ...PLACES[id].outputs };
  let accountId: string = account;
  const made = await managedCloudProject(id, {
    ...rest,
    env: { APP_SECRET: "the-users-own-value", ...env },
    edit: withAppSecret,
    appServices: { database: { engine: "postgres" } },
    outputs: half ? { artifact_registry_repository: undefined } : outputs,
    cloud: {
      verifyCredentials: async () => ({ ok: true, accountId }),
      storedSecrets: async ({ names }) => names,
      ...rest.cloud,
    },
  });
  const { deps, plan, engine } = made;
  await writeManagedState(deps, plan, {
    ...(half ? {} : { outputs }),
    resources: [
      {
        mode: "managed",
        type: "example",
        provider: `provider["registry.opentofu.org/hashicorp/${PROVIDERS[id]}"]`,
        instances: [{ attributes }],
      },
    ],
  });
  (deps.approvalHandler as ScriptedApprovalHandler).requests.length = 0;
  const change = async (target: Record<string, unknown>) => {
    const changed = { ...plan, target: { ...plan.target, ...target } } as DeployPlan;
    await writeArtifact("plan", deps.paths.files.plan, changed);
  };
  return {
    ...made,
    change,
    readPlan: () => readArtifact("plan", deps.paths.files.plan),
    signIn: (other: string) => {
      accountId = other;
    },
    engine,
  };
}

type Project = Awaited<ReturnType<typeof deployed>>;

/** Every command that changes or deletes something at the cloud, from its own entry point. */
const COMMANDS: Record<string, (project: Project) => Promise<unknown>> = {
  provision: ({ deps, services }) => runProvision(deps, { services, push: false }),
  destroy: ({ deps, services }) => runDestroy(deps, { services }),
  "rotate app:APP_SECRET": async ({ deps, engine, readPlan }) =>
    rotateCloudAppSecrets(deps, await readPlan(), ["app:APP_SECRET"], { engine }),
  "rotate database": async ({ deps, engine, readPlan }) =>
    rotateCloudAppSecrets(deps, await readPlan(), ["database"], { engine }),
  snapshot: ({ deps, services }) => takeSnapshot(deps, { services }),
};

const stopOf = (run: Promise<unknown>): Promise<{ message: string; hint: string }> =>
  run.then(
    () => ({ message: "it didn't stop", hint: "" }),
    ({ message, hint = "" }) => ({ message, hint }),
  );

describe.each(CLOUDS)("the commands that change something on %s (#540)", (id) => {
  const { there, account } = PLACES[id];
  const { region } = CLOUD_FACTS[id];

  it.each(Object.keys(COMMANDS))("stop first for a plan with another region: %s", async (name) => {
    const project = await deployed(id);
    const { deps, cloud, engine, change } = project;
    await change({ region: there });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const { message, hint } = await stopOf(COMMANDS[name]?.(project) ?? Promise.resolve());
    expect(message).toMatch(new RegExp(`runs in .*${region}.*${there}.*Nothing was changed`, "s"));
    expect(message).not.toMatch(/all of it anew/);
    expect(hint).toContain(`opscrew design --set region=${region}`);
    expect(hint).toContain(`\`opscrew ${name}\` again`);
    expect(cloud.calls).toEqual([]);
    expect(engine.planned).toEqual([]);
    expect((deps.approvalHandler as ScriptedApprovalHandler).requests).toEqual([]);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    // Nor is a new value kept for later.
    const candidates = join(deps.paths.projectHomeDir, "cloud_rotation.json");
    await expect(readFile(candidates)).rejects.toThrow();
  });

  it.each(Object.keys(COMMANDS))("stop for another account or project: %s", async (name) => {
    const project = await deployed(id);
    const { deps, cloud, engine, change, signIn, plan } = project;
    if (id !== "gcp") signIn("444455556666");
    else {
      const { pins } = plan.target as { pins: Record<string, unknown> };
      await change({ pins: { ...pins, projectId: "other-project" } });
    }
    const { message } = await stopOf(COMMANDS[name]?.(project) ?? Promise.resolve());
    expect(message).toMatch(new RegExp(`${account}.*(?:444455556666|other-project)`, "s"));
    expect(message).toContain("Nothing was changed");
    expect(cloud.calls.map(({ method }) => method)).toEqual(
      id === "gcp" ? [] : ["verifyCredentials"],
    );
    expect(engine.planned).toEqual([]);
    expect((deps.approvalHandler as ScriptedApprovalHandler).requests).toEqual([]);
  });

  it("finish a first apply that stopped halfway, whose state has no output yet", async () => {
    const project = await deployed(id, { half: true });
    const { deps, services, change } = project;
    await runProvision(deps, { services, planOnly: true });
    const again = await runDesign(deps, {});
    expect(again.plan.target).toMatchObject({ region });
    await change({ region: there });
    const { message } = await stopOf(runProvision(deps, { services, planOnly: true }));
    expect(message).toMatch(new RegExp(`runs in .*${region}.*${there}`, "s"));
  });

  it("don't say that there is nothing to destroy while the state has the app", async () => {
    const { deps, plan, engine, services } = await deployed(id);
    engine.pending = [];
    const { message, hint } = await stopOf(runDestroy(deps, { services }));
    expect(message).toMatch(/state .*has .*resources.*Nothing was destroyed/s);
    expect(hint).toContain(`${plan.infra.dir}/terraform.tfstate`);
    expect(deps.reporter.text()).not.toMatch(/No \w+ resources to destroy/);
    // Without the state there is nothing this computer could destroy.
    await rm(join(deps.paths.root, plan.infra.dir, "terraform.tfstate"));
    await expect(runDestroy(deps, { services })).resolves.toMatchObject({ destroyed: [] });
  });

  it.each(["provision", "destroy", "drift"])(
    "give the engine the plan's own region and project: %s",
    async (name) => {
      const elsewhere = {
        TF_VAR_region: there,
        TF_VAR_aws_region: there,
        TF_VAR_location: there,
      };
      const project = await deployed(id, {
        env: { ...elsewhere, TF_VAR_project_id: "other-project", TF_VAR_environment: "x" },
      });
      const { deps, engine, services } = project;
      engine.pending = [
        { address: "example.app", type: "example", name: "app", action: "delete", destroys: true },
      ] as unknown as typeof engine.pending;
      const plans = vi.spyOn(engine, "plan");
      const applies = vi.spyOn(engine, "apply");
      if (name === "drift") await runDrift(deps, { services });
      else await COMMANDS[name]?.(project);
      const expected = { ...PLACES[id].variables, app_name: "shop-api", environment: "prod" };
      expect(plans.mock.calls.length).toBeGreaterThan(0);
      for (const [, , options] of plans.mock.calls) {
        expect(options?.vars).toEqual(expected);
      }
      expect(applies).toHaveBeenCalledTimes(name === "drift" ? 0 : 1);
      for (const [, , , options] of applies.mock.calls) {
        expect(options?.vars).toEqual(expected);
      }
      if (id !== "azure") return;
      const used = [
        ...plans.mock.calls.map(([, , o]) => o),
        ...applies.mock.calls.map((c) => c[3]),
      ];
      expect(new Set(used.map((o) => o?.env?.ARM_SUBSCRIPTION_ID))).toEqual(new Set([account]));
    },
  );
});

describe("an app on an AWS server (#540)", () => {
  it("stops before GitHub is asked anything, and before a new password is kept", async () => {
    const project = await deployed("aws", { setFlags: ["compute=ec2-compose"] });
    const { deps, change } = project;
    await change({ region: "us-east-1" });
    for (const name of ["provision", "rotate database"]) {
      const { message } = await stopOf(COMMANDS[name]?.(project) ?? Promise.resolve());
      expect(message).toMatch(/runs in .*eu-central-1.*us-east-1/s);
    }
    expect(deps.reporter.text()).not.toMatch(/GitHub/);
  });

  it("keeps CloudFront's token when the credentials are another account's", async () => {
    const { deps, plan, engine, signIn } = await deployed("aws", {
      setFlags: ["compute=ec2-compose"],
    });
    if (plan.target.provider !== "aws") throw new Error("the plan is on AWS");
    const edge = {
      service: "cloudfront-acm",
      why: "in front of the server",
      alternatives: [],
      monthlyCostUsd: 0,
      config: {},
    };
    const components = { ...plan.target.components, edge };
    const fronted: DeployPlan = { ...plan, target: { ...plan.target, components } };
    signIn("444455556666");
    const services = { engine: async () => engine };
    const { message } = await stopOf(rotateEdgeOriginToken(deps, fronted, { services }));
    expect(message).toMatch(/111122223333.*444455556666.*Nothing was changed/s);
  });
});

describe("an app at Azure (#540)", () => {
  it.each(Object.keys(COMMANDS))("stays in its resource group: %s", async (name) => {
    const project = await deployed("azure");
    const { deps, cloud, engine, plan } = project;
    const app = { ...plan.app, name: "blog" };
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, app });
    const { message, hint } = await stopOf(COMMANDS[name]?.(project) ?? Promise.resolve());
    expect(message).toMatch(
      /resource group rg-opscrew-shop-api-prod.*rg-opscrew-blog-prod.*Nothing was changed/s,
    );
    // The group has the app's name, which no `--set` changes.
    expect(hint).toMatch(/app\.name.*opscrew\/plan\.yaml/s);
    expect(cloud.calls).toEqual([]);
    expect(engine.planned).toEqual([]);
  });

  it.each([
    { resources: [] },
    // A network of the user's, and what has no region, say nothing of the app's own place.
    {
      id: `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-net/providers/x/y/z`,
      location: "global",
    },
    { id: `/SUBSCRIPTIONS/${SUBSCRIPTION.toLowerCase()}/resourcegroups/${GROUP.toUpperCase()}` },
    { id: `/subscriptions/${SUBSCRIPTION}/resourceGroups/${GROUP}`, location: "westeurope" },
  ])("isn't somewhere else by how Azure writes it: %j", async (attributes) => {
    const { deps, plan, services, signIn } = await deployed("azure");
    const provider = 'provider["registry.opentofu.org/hashicorp/azurerm"]';
    const instances = [{ attributes }];
    await writeManagedState(deps, plan, {
      resources: "resources" in attributes ? [] : [{ mode: "managed", provider, instances }],
    });
    signIn(SUBSCRIPTION.toLowerCase());
    await expect(runProvision(deps, { services, planOnly: true })).resolves.toBeDefined();
  });

  it("says which variable of the terminal names the subscription", async () => {
    const { deps, services, signIn } = await deployed("azure");
    signIn("444455556666");
    const { message, hint } = await stopOf(runProvision(deps, { services, planOnly: true }));
    expect(message).toMatch(/runs in the Azure subscription .*this terminal.* 444455556666/s);
    expect(hint).toContain(`AZURE_SUBSCRIPTION_ID to ${SUBSCRIPTION}`);
  });

  it("keeps the terminal's subscription until its first apply", async () => {
    const { deps, engine, services, plan } = await deployed("azure", {
      deployed: false,
      env: { AZURE_SUBSCRIPTION_ID: SUBSCRIPTION },
    });
    await rm(join(deps.paths.root, plan.infra.dir, "terraform.tfstate"));
    engine.outputs = {};
    const plans = vi.spyOn(engine, "plan");
    await runProvision(deps, { services, planOnly: true });
    expect(plans.mock.calls[0]?.[2]?.env).toMatchObject({ ARM_SUBSCRIPTION_ID: SUBSCRIPTION });
  });
});

describe("a Google Cloud project (#540)", () => {
  it("named by its number in the state and its id in the plan isn't another one", async () => {
    const { deps, engine, services, change, plan } = await deployed("gcp");
    const { pins } = plan.target as { pins: Record<string, unknown> };
    await change({ pins: { ...pins, projectId: "shop-project" } });
    engine.outputs = {
      ...engine.outputs,
      artifact_registry_repository: "europe-west1-docker.pkg.dev/123456789012/images",
    };
    await writeManagedState(deps, plan, { outputs: engine.outputs });
    const plans = vi.spyOn(engine, "plan");
    await runProvision(deps, { services, planOnly: true });
    // The name the app was made with: another form of it would replace what runs.
    expect(plans.mock.calls[0]?.[2]?.vars).toMatchObject({ project_id: "123456789012" });
    expect(deps.reporter.text()).toMatch(/shop-project.*123456789012.*can't tell/s);
    const setFlags = ["pins.projectId=shop-project"];
    await expect(runDesign(deps, { setFlags })).resolves.toBeDefined();
  });

  it("comes from the terminal only while neither the plan nor the state names one", async () => {
    const { deps, engine, services, plan } = await deployed("gcp", {
      deployed: false,
      env: { TF_VAR_project_id: "given-project" },
    });
    await rm(join(deps.paths.root, plan.infra.dir, "terraform.tfstate"));
    engine.outputs = {};
    const plans = vi.spyOn(engine, "plan");
    await runProvision(deps, { services, planOnly: true });
    expect(plans.mock.calls[0]?.[2]?.vars).toMatchObject({ project_id: "given-project" });
  });
});

const real: IacEngine | undefined = await selectEngine("auto").catch(() => undefined);

describe.skipIf(real === undefined).each(CLOUDS)("a real plan of %s's variables (#540)", (id) => {
  it("has the plan's region and project, whatever the terminal and a tfvars file say", async () => {
    const { there, variables } = PLACES[id];
    const { deps, plan, services } = await deployed(id, {
      env: {
        ...process.env,
        ...Object.fromEntries(Object.keys(variables).map((name) => [`TF_VAR_${name}`, there])),
        TF_VAR_environment: "x",
      },
    });
    const dir = join(deps.paths.root, plan.infra.dir);
    await runProvision(deps, { services, planOnly: true });
    const declared = await readFile(join(dir, "variables.tf"), "utf8");
    const root = join(deps.paths.root, "real");
    await mkdir(root);
    await writeFile(join(root, "variables.tf"), declared);
    const names = [...Object.keys(variables), "app_name", "environment"];
    const outputs = names.map((name) => `output "${name}" {\n  value = var.${name}\n}\n`);
    await writeFile(join(root, "main.tf"), outputs.join("\n"));
    const wrong = Object.fromEntries(names.map((name) => [name, there]));
    for (const file of ["terraform.tfvars.json", "z.auto.tfvars.json"]) {
      await writeFile(join(root, file), JSON.stringify(wrong));
    }
    if (real === undefined) throw new Error("no engine");
    const engine = placedEngine(deps, plan, real);
    const file = join(deps.paths.root, "real.tfplan");
    await engine.init(root, { env: deps.env });
    const { planHash } = await engine.plan(root, file, { env: deps.env });
    const applied = await engine.apply(
      root,
      file,
      { approvedPlanHash: planHash },
      { env: deps.env },
    );
    expect(applied.outputs).toEqual({ ...variables, app_name: "shop-api", environment: "prod" });
  });
});
