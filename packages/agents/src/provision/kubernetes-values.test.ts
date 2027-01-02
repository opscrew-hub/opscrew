/*
 * The app's and its database's generated values on a second computer, for a cluster (#580, feature
 * 125): provision and rotate compare them with the namespace's Secrets before any approval.
 */
import { readFile, rm } from "node:fs/promises";
import { OPSCREW_SECRET_HASH_ANNOTATION } from "@opscrew/connector-kubernetes";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { rollback } from "../rollback";
import { databaseWarning, KUBERNETES_DB_MIGRATION_WARNING } from "../rollback/kubernetes";
import { rotateKubernetesSecrets } from "../rotate/kubernetes";
import { writePendingK8sRotation } from "../rotate/kubernetes-pending";
import { changeGenerated, generatedValuesFile } from "../shared/app-secrets";
import {
  type FakeK8sCluster,
  kubernetesProject,
  rollbackGitHub,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "../testing";
import { provisionKubernetes } from "./kubernetes";
import { runProvision } from "./run";

const SESSION = { name: "SESSION_SECRET", secret: true, source: "generated" as const };
const DATABASE_URL = { name: "DATABASE_URL", secret: true, source: "derived" as const };
const withDatabase = (overrides: Parameters<typeof testKubernetesPlan>[0] = {}) =>
  testKubernetesPlan({
    database: { sizeGb: 10 },
    releaseCommand: "pnpm db:migrate",
    env: [SESSION, DATABASE_URL],
    ...overrides,
  });

const secretData = (cluster: FakeK8sCluster, name: string) =>
  cluster.get("v1", "Secret", name)?.data as Record<string, string> | undefined;
const removeSecret = (cluster: FakeK8sCluster, name: string) => {
  const found = [...cluster.objects].find(
    ([, one]) => one.metadata.name === name && one.kind === "Secret",
  );
  cluster.objects.delete(found?.[0] ?? "");
};
/** Every value in the namespace's Secrets, which no message may show. */
const everyValue = (cluster: FakeK8sCluster): string[] =>
  [...cluster.objects.values()]
    .filter(({ kind }) => kind === "Secret")
    .flatMap(({ data }) => Object.values(data as Record<string, string>))
    .map((value) => Buffer.from(value, "base64").toString());

/** An app that is set up in its namespace, and what the next commands there do. */
async function provisioned(plan: DeployPlan = withDatabase()) {
  const project = await kubernetesProject({ plan });
  const { deps, services, cluster, handler } = project;
  await runProvision(deps, { publicImage: true, services });
  await project.git(project.root, "checkout", "-q", "main");
  await project.git(project.root, "merge", "-q", "opscrew/deploy-setup");
  /** Runs `command`, which must stop before it asks for an approval or changes anything. */
  const refusal = async (command: () => Promise<unknown>) => {
    const [live, asked] = [structuredClone([...cluster.objects.values()]), handler.requests.length];
    const error = await command().then(
      () => undefined,
      (cause: unknown) => cause as Error & { hint?: string },
    );
    if (error === undefined) throw new Error("expected a refusal");
    expect([...cluster.objects.values()]).toEqual(live);
    expect(handler.requests).toHaveLength(asked);
    const text = `${error.message}\n${error.hint}`;
    for (const value of everyValue(cluster)) expect(text).not.toContain(value);
    return text;
  };
  return {
    ...project,
    provision: () => runProvision(deps, { publicImage: true, services }),
    rotate: () => rotateKubernetesSecrets(deps, plan, { services }),
    refusal,
    /** This computer without the app's values, though it knows the app. */
    forget: () => rm(generatedValuesFile(deps)),
  };
}

describe.skipIf(!findExecutable("git"))("a second computer and the cluster's Secrets", () => {
  it("goes on with the computer that set the app up", async () => {
    const { provision, cluster } = await provisioned();
    const before = secretData(cluster, "shop-db-db");
    await provision();
    expect(secretData(cluster, "shop-db-db")).toEqual(before);
  });

  it("stops provision without the database's passwords, and says how they get here", async () => {
    const { forget, provision, refusal } = await provisioned();
    await forget();
    const text = await refusal(provision);
    expect(text).toContain("the password of db");
    expect(text).toContain("so a new one would lock the app out");
    expect(text).toContain("on the computer that set the app up");
    expect(text).toContain("POSTGRES_PASSWORD, OPSCREW_OWNER_PASSWORD");
    expect(text).toContain("kubectl get secret shop-db-db -n shop-prod --template=");
    expect(text).not.toContain("/srv/apps");
  });

  it("stops provision with another database password than the live one", async () => {
    const { deps, provision, refusal } = await provisioned();
    await changeGenerated(deps, (values) => ({
      ...values,
      dbPassword: fakeSecret("generic-password", "another"),
    }));
    expect(await refusal(provision)).toContain("keeps other values of the password of db");
  });

  it("repairs a release login that matches nothing: the database's own Secret counts", async () => {
    const { cluster, provision } = await provisioned();
    const right = secretData(cluster, "shop-release-env");
    const release = cluster.get("v1", "Secret", "shop-release-env");
    const other = `postgresql://app_owner:${fakeSecret("generic-password", "release")}@db:5432/app`;
    if (release !== undefined) {
      release.data = { DATABASE_URL: Buffer.from(other).toString("base64") };
    }
    await provision();
    expect(secretData(cluster, "shop-release-env")).toEqual(right);
  });

  it.each(["shop-env", "shop-release-env"])(
    "compares the login in %s when the database's Secret is gone and its volume isn't",
    async (holder) => {
      const { cluster, deps, provision, refusal } = await provisioned();
      removeSecret(cluster, "shop-db-db");
      for (const name of ["shop-env", "shop-release-env"]) {
        const secret = cluster.get("v1", "Secret", name);
        const { DATABASE_URL: _url, ...rest } = secretData(cluster, name) ?? {};
        if (secret !== undefined && name !== holder) secret.data = rest;
      }
      const values = JSON.parse(await readFile(generatedValuesFile(deps), "utf8"));
      const another = fakeSecret("generic-password", "another");
      const services = Object.fromEntries(
        Object.entries(values.services ?? {}).map(([name, all]) => [
          name,
          Object.fromEntries(Object.keys(all as object).map((one) => [one, another])),
        ]),
      );
      await changeGenerated(deps, (kept) => ({ ...kept, dbPassword: another, services }));
      expect(await refusal(provision)).toContain("keeps other values of the password of db");
    },
  );

  it("puts a deleted database Secret back from the computer that has its passwords", async () => {
    const { cluster, provision } = await provisioned();
    const before = secretData(cluster, "shop-db-db");
    removeSecret(cluster, "shop-db-db");
    await provision();
    expect(secretData(cluster, "shop-db-db")).toEqual(before);
  });

  it("says to finish a rotation that was cut, instead of putting the old value back", async () => {
    const { cluster, deps, provision, refusal } = await provisioned();
    const value = "the value the rotation wrote";
    await writePendingK8sRotation(deps.paths, {
      app: "shop",
      environment: "prod",
      planHash: "a".repeat(64),
      generatedEnv: { SESSION_SECRET: value },
      createdAt: "2027-01-02T00:00:00Z",
    });
    const secret = cluster.get("v1", "Secret", "shop-env");
    if (secret === undefined) throw new Error("no Secret");
    secret.data = {
      ...secretData(cluster, "shop-env"),
      SESSION_SECRET: Buffer.from(value).toString("base64"),
    };
    const text = await refusal(provision);
    expect(text).toContain("A rotation of SESSION_SECRET was cut");
    expect(text).toContain("Run `opscrew rotate app` again");
  });

  it.each([
    ["other ones", { SESSION_SECRET: "changed elsewhere" }, "keeps other values of SESSION_SECRET"],
    ["none", {}, "doesn't have the values OpsCrew generated for it (SESSION_SECRET)"],
  ])(
    "stops provision with %s of the app's own values, also without a database",
    async (_what, env, says) => {
      const { deps, provision, refusal } = await provisioned(
        testKubernetesPlan({ env: [SESSION] }),
      );
      await changeGenerated(deps, (values) => ({ ...values, env }));
      const text = await refusal(provision);
      expect(text).toContain(says);
      expect(text).toContain("SESSION_SECRET in the Secret shop-env");
    },
  );

  it("never makes new passwords for a volume whose Secret is gone", async () => {
    const { cluster, forget, provision, refusal } = await provisioned();
    await forget();
    removeSecret(cluster, "shop-db-db");
    const text = await refusal(provision);
    expect(text).toContain('The volume "shop-db-db" in namespace "shop-prod" has the data');
  });

  it("stops a rotation without the database's passwords", async () => {
    const { forget, rotate, refusal } = await provisioned();
    await forget();
    const text = await refusal(rotate);
    expect(text).toContain("the password of db");
    // A rotation makes no recovery copy: provision does.
    expect(text).toContain("Run `opscrew provision` on the computer that set the app up");
  });

  it("rotates the app's own values alone, and the next provision restarts nothing", async () => {
    const project = await provisioned();
    const { cluster, deps, handler } = project;
    const databases = ["shop-db-db", "shop-release-env"].map((name) => secretData(cluster, name));
    const session = secretData(cluster, "shop-env")?.SESSION_SECRET;
    const url = secretData(cluster, "shop-env")?.DATABASE_URL;

    let fill = 1;
    const services = {
      ...project.services,
      kubernetes: {
        ...project.services.kubernetes,
        randomBytes: (size: number) => new Uint8Array(size).fill(fill++),
      },
    };
    const { secretsRotated } = await rotateKubernetesSecrets(deps, project.plan, { services });
    expect(secretsRotated).toEqual(["shop-env"]);
    expect(secretData(cluster, "shop-env")?.SESSION_SECRET).not.toBe(session);
    expect(secretData(cluster, "shop-env")?.DATABASE_URL).toBe(url);
    expect(["shop-db-db", "shop-release-env"].map((name) => secretData(cluster, name))).toEqual(
      databases,
    );
    // The running database isn't a leftover that could be deleted.
    expect(handler.requests.at(-1)?.details).not.toContain("Stays, though the plan");

    const hash = () =>
      JSON.stringify(cluster.get("apps/v1", "Deployment", "shop-web")?.spec).match(
        new RegExp(`"${OPSCREW_SECRET_HASH_ANNOTATION}":"([0-9a-f]+)"`),
      )?.[1];
    const rotated = hash();
    expect(rotated).toBeDefined();
    await provisionKubernetes(deps, project.plan, { services });
    expect(hash()).toBe(rotated);
  });

  it("leaves the plan's database out of an app's rollback", async () => {
    const plan = withDatabase({ deployed: true });
    const project = await kubernetesProject({ plan });
    const { deps, cluster, services, handler } = project;
    expect(databaseWarning(plan)).not.toContain(KUBERNETES_DB_MIGRATION_WARNING);
    const external = { ...plan, externalServices: [{}] } as unknown as DeployPlan;
    expect(databaseWarning(external)).toContain("The database db in the namespace stays");
    expect(databaseWarning(external)).toContain(KUBERNETES_DB_MIGRATION_WARNING);
    await provisionKubernetes(deps, plan, {
      services: { kubernetes: { ...services.kubernetes, image: TEST_K8S_IMAGE } },
    });
    // The plan meanwhile asks for more memory, which nobody provisioned.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      services: plan.services.map((service) => ({ ...service, memoryMb: 1024 })),
    });
    const patched = cluster.patchCalls.length;
    await rollback(deps, {
      to: TEST_K8S_IMAGE_PREV,
      services: {
        github: rollbackGitHub(project.github),
        sleep: async () => undefined,
        kubernetes: services.kubernetes,
      },
    });
    const touched = cluster.patchCalls.slice(patched).map(({ body }) => body.metadata.name);
    expect(touched).toContain("shop-web");
    expect(touched).not.toContain("shop-db-db");
    const { details } = handler.requests.at(-1) ?? {};
    expect(details).not.toContain("shop-db-db");
    expect(details).toContain("The database db in the namespace stays as it is");
    expect(details).not.toContain("External database");
  });

  it("rolls back while the plan's database isn't in the cluster, whatever its version", async () => {
    const plan = withDatabase({ deployed: true });
    const project = await kubernetesProject({ plan: testKubernetesPlan({ deployed: true }) });
    const { deps, cluster, services } = project;
    await provisionKubernetes(deps, testKubernetesPlan({ deployed: true }), {
      services: { kubernetes: { ...services.kubernetes, image: TEST_K8S_IMAGE } },
    });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      services: plan.services.map((service) => ({ ...service, version: "9" })),
    });
    await rollback(deps, {
      to: TEST_K8S_IMAGE_PREV,
      services: {
        github: rollbackGitHub(project.github),
        sleep: async () => undefined,
        kubernetes: services.kubernetes,
      },
    });
    const web = JSON.stringify(cluster.get("apps/v1", "Deployment", "shop-web")?.spec);
    expect(web).toContain(TEST_K8S_IMAGE_PREV);
    expect(web).not.toContain("wait-db");
  });
});
