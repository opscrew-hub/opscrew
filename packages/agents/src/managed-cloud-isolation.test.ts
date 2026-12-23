/**
 * Two environments and two apps of one repository on the same cloud (issue #531, review of #539):
 * with `--env staging` or `--app worker`, `rotate`, `snapshot` and `logs` reach that environment's
 * or app's own resources, also while the terminal's variables still name the other's.
 */
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "./design/run";
import { readLogs } from "./logs";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import { listSnapshots, takeSnapshot } from "./snapshot";
import { MANAGED_CLOUDS, managedCloudProject, withAppSecret } from "./testing";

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
    db: `opscrew-${name}-${environment}-db`,
    logs: `workspace-${own}`,
  }),
  gcp: (name, environment) => ({
    secret: "APP_SECRET",
    db: `opscrew-${name}-${environment}-db`,
    logs: `opscrew-${name}-${environment}`,
  }),
};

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
    const record = join(deps.paths.artefactsDir, "app.yaml");
    await writeArtifact("app", record, { schemaVersion: 1, dir: "worker" });
    const { plan } = await runDesign(deps, { optionId: `${id}-balanced` });
    expect(plan.app).toMatchObject({ name: "shop-worker", key: "worker" });
  });
});
