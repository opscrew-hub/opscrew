/*
 * A database in the app's namespace through provision (feature 125, T12502): where its passwords
 * go, what the approval says, and what stays when the plan drops it. How it runs in a real cluster
 * is `kubernetes-databases.docker.test.ts`.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "../testing";
import { provisionKubernetes, readKubernetesRecord, writeKubernetesRecord } from "./kubernetes";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x33);
const DATABASE_URL = [{ name: "DATABASE_URL", secret: true, source: "derived" as const }];

const withDatabase = (
  database: { sizeGb: number; storageClassName?: string },
  overrides: Parameters<typeof testKubernetesPlan>[0] = {},
) =>
  testKubernetesPlan({
    releaseCommand: "pnpm db:migrate",
    env: DATABASE_URL,
    database,
    ...overrides,
  });

/** One app in one fake cluster, provisioned again and again. */
async function setup() {
  const approvals = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({ approvalHandler: approvals });
  const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
  const provision = async (plan: DeployPlan) => {
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await provisionKubernetes(deps, plan, {
      services: {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });
    const request = approvals.requests.at(-1);
    if (request === undefined) throw new Error("nothing asked for an approval");
    return request;
  };
  return { deps, cluster, provision };
}

const valuesOf = (cluster: FakeK8sCluster, name: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries((cluster.get("v1", "Secret", name)?.data ?? {}) as Record<string, string>).map(
      ([key, value]) => [key, Buffer.from(value, "base64").toString()],
    ),
  );

describe("provision with a database in the namespace", () => {
  it("gives the database, the app and the release each their own login, and shows no password", async () => {
    const { deps, cluster, provision } = await setup();
    const request = await provision(withDatabase({ sizeGb: 10 }));

    const database = valuesOf(cluster, "shop-db-db");
    const owner = database.OPSCREW_OWNER_PASSWORD;
    const runtime = database.OPSCREW_RUNTIME_PASSWORD;
    expect(Object.keys(database).sort()).toEqual([
      "OPSCREW_OWNER_PASSWORD",
      "OPSCREW_RUNTIME_PASSWORD",
      "POSTGRES_PASSWORD",
    ]);
    expect(new Set(Object.values(database)).size).toBe(3);
    expect(valuesOf(cluster, "shop-env").DATABASE_URL).toBe(
      `postgresql://app_runtime:${runtime}@shop-db-db:5432/app`,
    );
    expect(valuesOf(cluster, "shop-release-env")).toEqual({
      DATABASE_URL: `postgresql://app_owner:${owner}@shop-db-db:5432/app`,
    });

    const manifests = join(deps.paths.root, "opscrew", "k8s");
    const shown = [
      request.details,
      JSON.stringify([...cluster.objects.values()].filter(({ kind }) => kind !== "Secret")),
      JSON.stringify(deps.audit.entries),
      ...(await Promise.all(
        (await readdir(manifests)).map((file) => readFile(join(manifests, file), "utf8")),
      )),
      ...(await Promise.all(
        (
          await readdir(deps.paths.files.plansDir)
        ).map((file) => readFile(join(deps.paths.files.plansDir, file), "utf8")),
      )),
    ].join("\n");
    for (const password of Object.values(database)) expect(shown).not.toContain(password);
  });

  it("starts the database before the release command and the app", async () => {
    const { cluster, provision } = await setup();
    await provision(withDatabase({ sizeGb: 10 }));
    const order = cluster.patchCalls
      .filter(({ query }) => query?.dryRun !== "All")
      .map(({ body }) => `${body.kind}/${body.metadata.name}`);
    const app = order.indexOf("Deployment/shop-web");
    for (const kind of ["PersistentVolumeClaim", "StatefulSet", "NetworkPolicy"]) {
      expect(order.indexOf(`${kind}/shop-db-db`)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(`${kind}/shop-db-db`)).toBeLessThan(app);
    }
  });

  it("says in the approval what the volume is and who can delete it", async () => {
    const { provision } = await setup();
    const { details } = await provision(withDatabase({ sizeGb: 10 }));
    expect(details).toContain("Its volume has 10 GiB");
    expect(details).toContain("on one node's own disk");
    expect(details).toContain("kubectl get storageclass");
    expect(details).toContain("Whoever takes the pipeline over can delete the data");
    expect(details).not.toContain("versioning");
    expect(details).not.toContain("This restarts the database");
  });

  it("says that a new volume starts empty, and that another namespace's stays there", async () => {
    const { deps, cluster, provision } = await setup();
    const first = await provision(withDatabase({ sizeGb: 10 }));
    expect(first.details).toContain("The volume of db is new: the database starts empty.");
    expect(first.details).not.toContain("This computer last put the app");
    expect((await provision(withDatabase({ sizeGb: 10 }))).details).not.toContain("starts empty");

    const record = await readKubernetesRecord(deps.paths);
    if (record === undefined) throw new Error("no record");
    await writeKubernetesRecord(deps.paths, { ...record, namespace: "shop-old" });
    for (const [key, { kind }] of cluster.objects) {
      if (kind !== "Secret") cluster.objects.delete(key);
    }
    expect((await provision(withDatabase({ sizeGb: 10 }))).details).toContain(
      'This computer last put the app in namespace "shop-old"',
    );
  });

  it("says when the database restarts, and when its volume grows", async () => {
    const { provision } = await setup();
    const plan = withDatabase({ sizeGb: 10 });
    await provision(plan);
    const again = await provision(plan);
    expect(again.details).not.toContain("This restarts the database");

    const grown = await provision(withDatabase({ sizeGb: 20 }));
    expect(grown.details).toContain("The volume of db grows from 10Gi to 20Gi");
    expect(grown.details).not.toContain("This restarts the database");

    const bigger = withDatabase({ sizeGb: 20 });
    const { details } = await provision({
      ...bigger,
      services: bigger.services.map((service) => ({ ...service, memoryMb: 1024 })),
    });
    expect(details).toContain("This restarts the database db");
  });

  it("keeps the volume and its passwords when the plan drops the database, and takes them back", async () => {
    const { cluster, provision } = await setup();
    await provision(withDatabase({ sizeGb: 10 }));
    const passwords = valuesOf(cluster, "shop-db-db");

    const dropped = await provision(testKubernetesPlan());
    expect(dropped.allowDestroy).toBe(true);
    expect(dropped.details).toContain(
      "Stays, though the plan has no place for it: PersistentVolumeClaim/shop-db-db and Secret/shop-db-db",
    );
    expect(cluster.get("apps/v1", "StatefulSet", "shop-db-db")).toBeUndefined();
    expect(cluster.get("v1", "PersistentVolumeClaim", "shop-db-db")).toBeDefined();
    expect(valuesOf(cluster, "shop-db-db")).toEqual(passwords);

    await provision(withDatabase({ sizeGb: 10 }));
    expect(valuesOf(cluster, "shop-db-db")).toEqual(passwords);
  });
});

describe("the snapshot before provision releases another image", () => {
  const offsite = {
    OPSCREW_OFFSITE_ENDPOINT: "https://s3.example.com",
    OPSCREW_OFFSITE_ACCESS_KEY_ID: fakeSecret("aws-access-key-id", "release"),
    OPSCREW_OFFSITE_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key", "release"),
    OPSCREW_OFFSITE_RECIPIENT: "age1test",
  };
  const about = {
    id: "20261106T190000Z",
    kind: "release",
    taken: "2026-11-06T19:00:00Z",
    version: TEST_K8S_IMAGE_PREV.split("@")[1],
    services: [{ name: "db", kind: "postgres", file: "db.dump", size: 7 }],
  };

  async function released(outcome: "Complete" | "Failed", values: () => object = () => offsite) {
    const base = withDatabase({ sizeGb: 1 }, { releaseCommand: undefined });
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, snapshots: true },
      snapshots: {
        offsite: { provider: "s3", endpoint: "https://s3.example.com", bucket: "theirs" },
      },
    });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      approvalHandler: approvals,
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      releaseJobOutcome: outcome,
      releaseJobLogs:
        outcome === "Complete"
          ? `opscrew-snapshot ${JSON.stringify(about)}\n`
          : "OpsCrew: the dump of db failed; the reason is above.\n",
    });
    const provision = (image: string, given: object) =>
      provisionKubernetes(
        deps,
        plan,
        {
          services: {
            kubernetes: {
              client: cluster.createClient(deps.redactor),
              image,
              randomBytes: () => TEST_VALUE_KEY,
              wait: { intervalMs: 1, timeoutMs: 5_000 },
            },
          },
        },
        { offsite: async () => given as Record<string, string> },
      );
    await provision(TEST_K8S_IMAGE_PREV, offsite);
    // The first image has no data before it.
    const jobs = () => [...cluster.objects.values()].filter(({ kind }) => kind === "Job");
    expect(jobs()).toEqual([]);
    return { deps, cluster, jobs, approvals, next: () => provision(TEST_K8S_IMAGE, values()) };
  }
  const web = (cluster: FakeK8sCluster) =>
    JSON.stringify(cluster.get("apps/v1", "Deployment", "shop-web")?.spec);

  it("is taken of the running version", async () => {
    const { deps, cluster, jobs, next, approvals } = await released("Complete");
    await next();
    const { details } = approvals.requests.at(-1) ?? {};
    expect(details).toContain("OpsCrew takes a snapshot of the databases before this release");
    expect(details).toContain("the key of their place is in the namespace: turn on versioning");
    expect(jobs()).toHaveLength(1);
    expect(deps.reporter.text()).toContain(`Took the snapshot ${about.id} before the release`);
    expect(web(cluster)).toContain(TEST_K8S_IMAGE);
  });

  it("stops the run when it fails, with nothing applied", async () => {
    const { cluster, next } = await released("Failed");
    await expect(next()).rejects.toMatchObject({
      hint: expect.stringContaining("the dump of db failed"),
    });
    expect(web(cluster)).toContain(TEST_K8S_IMAGE_PREV);
  });

  it("is left out, and the approval says so, when this run brings what it needs", async () => {
    const { approvals, jobs, next } = await released("Complete", () => ({
      ...offsite,
      OPSCREW_OFFSITE_RECIPIENT: "age1other",
    }));
    await next();
    expect(jobs()).toEqual([]);
    expect(approvals.requests.at(-1)?.details).toContain(
      "No snapshot is taken before this release",
    );
  });
});
