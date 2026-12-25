/**
 * Two environments and two apps of one repository on the same cloud (issue #531, review of #539):
 * with `--env staging` or `--app worker`, `rotate`, `snapshot` and `logs` reach that environment's
 * or app's own resources, also while the terminal's variables still name the other's.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPaths } from "./apps/list";
import { runDesign } from "./design/run";
import { readLogs } from "./logs";
import { deploySetupPullRequestBody } from "./provision/publish";
import { runProvision } from "./provision/run";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import { listSnapshots, takeSnapshot } from "./snapshot";
import {
  MANAGED_CLOUDS,
  managedCloudProject,
  provisionManagedCloud,
  type ScriptedApprovalHandler,
  type TestPhaseDeps,
  withAppSecret,
} from "./testing";

/** What the terminal still holds from work on the first app's prod. */
const PROD_IN_TERMINAL = {
  AZURE_KEY_VAULT_URL: "https://kv-prod.vault.azure.net",
  AZURE_LOG_ANALYTICS_WORKSPACE_ID: "workspace-prod",
  AZURE_RESOURCE_GROUP: "rg-prod",
  GOOGLE_CLOUD_PROJECT: "project-prod",
};

const outputs = (own: string) => ({
  key_vault_uri: `https://kv-${own}.vault.azure.net/`,
  log_analytics_workspace_id: `workspace-${own}`,
  artifact_registry_repository: `europe-west1-docker.pkg.dev/project-${own}/images`,
});

const CASES = [
  {
    words: "--env staging",
    own: "staging",
    of: { environment: "staging" },
    name: "shop-api-staging",
  },
  { words: "--app worker", own: "worker", of: { app: "worker" }, name: "worker" },
] as const;

/** `plan` in the Google Cloud project `projectId`, as `--set pins.projectId` puts it there. */
function inProject(plan: DeployPlan, projectId: string): DeployPlan {
  if (plan.target.provider !== "gcp") return plan;
  const pins = { ...plan.target.pins, projectId };
  return { ...plan, target: { ...plan.target, pins } };
}

/** The names of the resources of `name` in `environment` that each command must reach. */
const RESOURCES: Record<
  ManagedCloudProviderId,
  (name: string, environment: string, own: string) => { secret: string; db: string; logs: string }
> = {
  aws: (name, environment) => ({
    secret: `/opscrew/${name}/${environment}/APP_SECRET`,
    db: `opscrew-${name}-${environment}`,
    logs: `/opscrew/${name}/${environment}/app`,
  }),
  azure: (name, environment, own) => ({
    secret: "APP_SECRET",
    db: expect.stringMatching(
      new RegExp(`^opscrew-${name}-${environment}-[0-9a-f]{8}-db$`),
    ) as unknown as string,
    logs: `workspace-${own}`,
  }),
  gcp: (name, environment) => ({
    secret: `opscrew_${name}_${environment}_APP_SECRET`,
    db: `opscrew-${name}-${environment}-db`,
    logs: `opscrew-${name}-${environment}`,
  }),
};

describe("provision on Google Cloud with another project than the terminal's", () => {
  const project = async (outputs: Record<string, unknown>) => {
    const made = await managedCloudProject("gcp", {
      env: PROD_IN_TERMINAL,
      outputs,
      edit: withAppSecret,
      deployed: false,
    });
    // `TF_VAR_project_id` reaches OpenTofu's plan alone.
    const { plan } = made.engine;
    const variables = { project_id: { value: "project-given" } };
    made.engine.plan = async (...input) => ({
      ...(await plan(...input)),
      planJson: { variables },
    });
    return made;
  };
  const secrets = [{ name: "APP_SECRET", value: fakeSecret("stripe-live-key", "gcp") }];

  it("shows the plan's project and writes where the apply says", async () => {
    const { deps, plan, engine, cloud } = await project(outputs("applied"));
    await provisionManagedCloud("gcp", deps, { plan, engine, secrets });
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    expect(requests.at(-1)?.details).toContain("Google Cloud project project-given");
    expect(cloud.envs.at(-1)?.GOOGLE_CLOUD_PROJECT).toBe("project-applied");
  });

  it("keeps the project of the design when it is designed again", async () => {
    const { deps } = await managedCloudProject("gcp", {
      edit: (plan) => inProject(plan, "project-own"),
    });
    const { plan } = await runDesign(deps, { optionId: "gcp-balanced" });
    expect(plan.target).toMatchObject({ pins: { projectId: "project-own" } });
  });

  it("writes to the plan's project when the outputs don't say", async () => {
    const { deps, plan, engine, cloud } = await project({
      artifact_registry_repository: undefined,
    });
    await provisionManagedCloud("gcp", deps, { plan, engine, secrets });
    expect(cloud.envs.at(-1)?.GOOGLE_CLOUD_PROJECT).toBe("project-given");
  });
});

/** A further app's own record, as `opscrew app add` leaves it. */
async function recordApp({ paths }: Pick<TestPhaseDeps, "paths">): Promise<void> {
  if (paths.app === undefined) return;
  const record = join(appPaths(paths, paths.app).artefactsDir, "app.yaml");
  await writeArtifact("app", record, { schemaVersion: 1, dir: paths.app });
}

/** The variables GitHub Actions signs in with, for the first app's prod. */
const VARIABLES: Record<ManagedCloudProviderId, readonly string[]> = {
  aws: ["OPSCREW_AWS_DEPLOY_ROLE_ARN"],
  azure: ["AZURE_CLIENT_ID", "AZURE_SUBSCRIPTION_ID", "AZURE_TENANT_ID"],
  gcp: ["GCP_DEPLOY_SERVICE_ACCOUNT", "GCP_PROJECT_ID", "GCP_WIF_PROVIDER"],
};

describe.each(MANAGED_CLOUDS)(
  "the GitHub variables of two environments and two apps on %s",
  (id) => {
    it("have names of their own, and the first app's prod keeps its names", async () => {
      const prod = await managedCloudProject(id, { outputs: outputs("prod"), deployed: false });
      const root = prod.deps.paths.root;
      const others = [
        { of: { environment: "staging" }, prefix: "OPSCREW_STAGING_" },
        { of: { app: "worker" }, prefix: "OPSCREW_WORKER_" },
        { of: { app: "worker", environment: "staging" }, prefix: "OPSCREW_WORKER_STAGING_" },
      ];
      const all = [{ project: prod, prefix: "" }];
      for (const { of, prefix } of others) {
        const own = outputs(prefix.toLowerCase().replaceAll("_", "-"));
        const made = await managedCloudProject(id, { ...of, root, outputs: own, deployed: false });
        await recordApp(made.deps);
        all.push({ project: made, prefix });
      }
      for (const { project, prefix } of all) {
        const { deps, plan, engine } = project;
        await provisionManagedCloud(id, deps, { plan, engine, secrets: [] });
        const expected = VARIABLES[id].map((name) =>
          prefix === "" ? name : `${prefix}${name.replace(/^OPSCREW_/, "")}`,
        );
        const workflow = await readFile(join(root, plan.cicd.workflowPath), "utf8");
        const read = [...workflow.matchAll(/vars\.([A-Z0-9_]+)/g)].map((match) => match[1]);
        expect([...new Set(read)].sort()).toEqual(expected);
        const body = deploySetupPullRequestBody(plan, "0.2.18", { secretsStored: false });
        const named = [...body.matchAll(/^- `([A-Z0-9_]+)`: from /gm)].map((match) => match[1]);
        expect(named.sort()).toEqual(expected);
        expect(body.includes("for the first app's prod")).toBe(prefix !== "");
      }
    });
  },
);

describe.each(MANAGED_CLOUDS)("an app %s runs since before its plan had a key", (id) => {
  it("gets variables of its own at its next provision", async () => {
    const prod = await managedCloudProject(id, { outputs: outputs("prod") });
    const { deps, services } = await managedCloudProject(id, {
      root: prod.deps.paths.root,
      app: "worker",
      outputs: outputs("worker"),
      deployed: false,
      edit: ({ app: { key: _key, ...app }, ...plan }) => ({ ...plan, app }),
    });
    await recordApp(deps);
    await runProvision(deps, { services, push: false });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.app.key).toBe("worker");
    const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
    const read = [...workflow.matchAll(/vars\.([A-Z0-9_]+)/g)].map((match) => match[1]);
    expect(read.every((name) => name?.startsWith("OPSCREW_WORKER_"))).toBe(true);
    expect(read.length).toBeGreaterThan(0);
  });
});

describe.each(MANAGED_CLOUDS)("a second environment or app on %s", (id) => {
  it.each(CASES)("$words reaches only its own resources", async ({ own, of, name }) => {
    const env = { ...PROD_IN_TERMINAL, APP_SECRET: fakeSecret("stripe-live-key", id) };
    const prod = await managedCloudProject(id, { env, outputs: outputs("prod") });
    const second = await managedCloudProject(id, {
      ...of,
      root: prod.deps.paths.root,
      env,
      outputs: outputs(own),
      edit: withAppSecret,
    });
    const { deps, plan, cloud, engine, services } = second;
    expect(plan.infra.dir).not.toBe(prod.plan.infra.dir);
    const environment = deps.paths.environment;
    const expected = RESOURCES[id](name, environment, own);
    const input = (method: string) => cloud.calls.find((call) => call.method === method)?.input;

    await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine });
    expect(input("writeSecrets")).toMatchObject({ secrets: [{ name: expected.secret }] });
    await listSnapshots(deps, { services });
    expect(input("listSnapshots")).toMatchObject({ identifierPrefix: expected.db });
    await takeSnapshot(deps, { services });
    expect(input("takeSnapshot")).toMatchObject({ instanceId: expected.db });
    await readLogs(deps, plan, { services });
    expect(input("readLogs")).toMatchObject({ logGroup: expected.logs });

    // The names above are the project's or the vault's own, so those must be this one's as well.
    const used = cloud.envs;
    expect(used.length).toBeGreaterThan(0);
    if (id === "azure") {
      expect(used.map((made) => made.AZURE_KEY_VAULT_URL)).toContain(
        `https://kv-${own}.vault.azure.net/`,
      );
    }
    if (id === "gcp") {
      expect(new Set(used.map((made) => made.GOOGLE_CLOUD_PROJECT))).toEqual(
        new Set([`project-${own}`]),
      );
    }
    expect(prod.cloud.calls).toEqual([]);
  });

  it.each(CASES)("provision $words writes its values to its own store", async (one) => {
    const { own, of, name } = one;
    const prod = await managedCloudProject(id, { env: PROD_IN_TERMINAL, outputs: outputs("prod") });
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      ...of,
      root: prod.deps.paths.root,
      env: PROD_IN_TERMINAL,
      outputs: outputs(own),
      edit: (made) => inProject(withAppSecret(made), `project-${own}`),
      deployed: false,
    });
    const secrets = [{ name: "APP_SECRET", value: fakeSecret("stripe-live-key", id) }];
    await provisionManagedCloud(id, deps, { plan, engine, secrets });

    const { secret } = RESOURCES[id](name, deps.paths.environment, own);
    const written = cloud.calls.filter((call) => call.method === "writeSecrets");
    expect(written).toHaveLength(1);
    expect(written[0]?.input).toMatchObject({ secrets: [{ name: secret }] });
    const wroteWith = cloud.envs.at(-1);
    if (id === "azure") {
      expect(wroteWith?.AZURE_KEY_VAULT_URL).toBe(`https://kv-${own}.vault.azure.net/`);
    }
    if (id === "gcp") {
      expect(new Set(cloud.envs.map((env) => env.GOOGLE_CLOUD_PROJECT))).toEqual(
        new Set([`project-${own}`]),
      );
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const apply = requests.find((request) => request.kind === "iac-apply");
      expect(apply?.details).toContain(`Google Cloud project project-${own}`);
    }
    expect(prod.cloud.calls).toEqual([]);
  });

  it("keeps the name its resources have, also one that was written by hand", async () => {
    const prod = await managedCloudProject(id);
    const { deps } = await managedCloudProject(id, {
      root: prod.deps.paths.root,
      environment: "staging",
      edit: (plan) => ({ ...plan, app: { ...plan.app, name: "shop-own-staging" } }),
    });
    const { plan } = await runDesign(deps, { optionId: `${id}-balanced` });
    expect(plan.app.name).toBe("shop-own-staging");
  });

  it("keeps its name and branch when it is designed again", async () => {
    const prod = await managedCloudProject(id);
    const { deps } = await managedCloudProject(id, {
      root: prod.deps.paths.root,
      environment: "staging",
      edit: (plan) => ({ ...plan, cicd: { ...plan.cicd, branch: "develop" } }),
    });
    const { plan } = await runDesign(deps, { optionId: `${id}-balanced` });
    expect(plan.environment).toMatchObject({ name: "staging", deploySource: { from: "main" } });
    expect(plan.cicd.branch).toBe("develop");
    expect(prod.plan.environment).toBeUndefined();
  });

  it("keeps the name of an app designed before its plan had a key", async () => {
    const prod = await managedCloudProject(id);
    expect(prod.plan.app.key).toBeUndefined();
    const { deps } = await managedCloudProject(id, {
      root: prod.deps.paths.root,
      app: "worker",
      edit: (plan) => {
        const { key: _key, ...app } = plan.app;
        return { ...plan, app: { ...app, name: "shop-worker" } };
      },
    });
    await recordApp(deps);
    const { plan } = await runDesign(deps, { optionId: `${id}-balanced` });
    expect(plan.app).toMatchObject({ name: "shop-worker", key: "worker" });
  });
});
