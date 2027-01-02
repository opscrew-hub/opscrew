/**
 * Day to day with a database in the app's namespace on a real k3s (feature 125, T12506): new
 * passwords, a rotation stopped on the way, its logs and status, and the teardown that keeps its
 * volume or deletes it. The login is the one OpsCrew's own bootstrap file creates, in a namespace
 * that enforces the restricted Pod Security profile. The app is PostgreSQL's image too, which has
 * `psql` and a server that keeps it running.
 *
 * Each test goes on where the one before stopped.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { K8sApiError, type K8sClient } from "@opscrew/connector-kubernetes";
import { IMAGES } from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import { destroyKubernetes } from "../destroy/kubernetes";
import { kubernetesLogs } from "../logs/kubernetes";
import { type K3s, MINUTES, startK3s, until } from "../provision/__fixtures__/k3s";
import { provisionKubernetes, resolveK8sClient } from "../provision/kubernetes";
import { kubernetesStatusReport } from "../status/kubernetes";
import {
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  testKubernetesPlan,
} from "../testing";
import { rotateKubernetesDatabases } from "./kubernetes-databases";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping a rotation in a Kubernetes cluster: ${SKIP}.`);

const NAMESPACE = "shop-prod";
const DATABASE = "shop-db-db";
const APP = IMAGES.postgres.ref;

const plan = (() => {
  const base = testKubernetesPlan({
    namespace: NAMESPACE,
    env: [
      { name: "POSTGRES_HOST_AUTH_METHOD", secret: false, source: "user" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
    ],
    database: { sizeGb: 1 },
    releaseCommand:
      'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "create table if not exists orders(id int primary key)"',
  });
  const { port: _port, healthPath: _path, ...app } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    app: {
      ...app,
      memoryMb: 256,
      healthCheck: {
        kind: "command",
        command: "pg_isready -q -h 127.0.0.1",
        startPeriodSeconds: 5,
      },
    },
    services: base.services.map((service) => ({ ...service, memoryMb: 256 })),
  });
})();

describe.skipIf(SKIP !== undefined)("day to day with a database in a real cluster", () => {
  let cluster: K3s;
  let deps: TestPhaseDeps;

  /** One statement in the app's pod with the login `url`: its own `DATABASE_URL` by default. */
  const query = (sql: string, url = "$DATABASE_URL") =>
    cluster.try([
      "exec",
      "-n",
      NAMESPACE,
      "deployment/shop-web",
      "--",
      "sh",
      "-c",
      `psql "${url}" -w -v ON_ERROR_STOP=1 -Atqc "$1"`,
      "sh",
      sql,
    ]);
  const ROWS = "select string_agg(id::text, ',' order by id) from orders";
  const appReads = (rows: string) =>
    until("the app to read its rows", () => query(ROWS).out.trim() === rows);
  const urlIn = (secret: string) =>
    Buffer.from(
      cluster.kubectl([
        "get",
        "secret",
        secret,
        "-n",
        NAMESPACE,
        "-o",
        "jsonpath={.data.DATABASE_URL}",
      ]),
      "base64",
    ).toString();
  const has = (kind: string, name: string) =>
    cluster.try(["get", kind, name, "-n", NAMESPACE]).code === 0;
  const rotate = (options: Parameters<typeof rotateKubernetesDatabases>[3] = {}) =>
    rotateKubernetesDatabases(deps, plan, ["db"], options);
  /** A rotation cut off after its Job, before the first Secret that the database's pods read. */
  const cutRotation = async () => {
    const { client } = await resolveK8sClient(deps, plan);
    const cut: K8sClient = {
      ...client,
      applyManifest: async (namespace, manifest, options) => {
        if (manifest.metadata.name === DATABASE && options.dryRun !== true) {
          throw new K8sApiError(403, "cut off", {});
        }
        return client.applyManifest(namespace, manifest, options);
      },
    };
    return rotate({ services: { kubernetes: { client: cut } } });
  };
  const provision = async () => {
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await provisionKubernetes(deps, plan, { image: APP });
  };

  beforeAll(async () => {
    cluster = await startK3s();
    deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeFile(join(deps.paths.root, "Dockerfile"), `FROM ${APP}\nUSER 70\n`);
    const values = join(deps.paths.root, ".env.values");
    await writeFile(values, "POSTGRES_HOST_AUTH_METHOD=trust\n");
    deps.env.OPSCREW_APP_ENV_FILE = values;
    cluster.kubectl(["apply", "-f", "-"], renderKubernetesBootstrapFile(plan).content);
    cluster.kubectl([
      "label",
      "namespace",
      NAMESPACE,
      "pod-security.kubernetes.io/enforce=restricted",
    ]);
    Object.assign(deps.env, cluster.environment(NAMESPACE, "opscrew-deployer"));
    await provision();
    await until("the first row", () => query("insert into orders(id) values (1)").code === 0);
  }, 20 * MINUTES);
  afterAll(() => cluster?.remove());

  it(
    "gives every login a new password, and the old ones stop working",
    async () => {
      const before = [urlIn("shop-env"), urlIn("shop-release-env")];
      await rotate();
      await appReads("1");
      for (const secret of ["shop-env", "shop-release-env"]) {
        expect(before).not.toContain(urlIn(secret));
        expect(query("select 1", urlIn(secret)).code).toBe(0);
      }
      for (const url of before) {
        expect(query("select 1", url).err).toContain("password authentication failed");
      }
      expect(has("secret", "shop-passwords")).toBe(false);
    },
    15 * MINUTES,
  );

  it(
    "puts the old passwords back after a rotation that was cut off",
    async () => {
      const before = urlIn("shop-env");
      await expect(cutRotation()).rejects.toThrow(/only partly in place/);
      // The database has the new ones already; its Job's Secret stays, and belongs to the Job.
      expect(query("select 1", before).code).not.toBe(0);
      const owner = ["get", "secret", "shop-passwords", "-n", NAMESPACE, "-o"];
      expect(cluster.kubectl([...owner, "jsonpath={.metadata.ownerReferences[*].kind}"])).toBe(
        "Job",
      );
      await rotate({ undo: true });
      expect(has("secret", "shop-passwords")).toBe(false);
      expect(urlIn("shop-env")).toBe(before);
      await appReads("1");
    },
    15 * MINUTES,
  );

  it(
    "goes on with a rotation that was cut off, and provision then changes nothing of it",
    async () => {
      const before = urlIn("shop-env");
      await expect(cutRotation()).rejects.toThrow(/only partly in place/);
      await rotate();
      const after = urlIn("shop-env");
      expect(after).not.toBe(before);
      await appReads("1");
      await provision();
      expect(urlIn("shop-env")).toBe(after);
      await appReads("1");
    },
    20 * MINUTES,
  );

  it(
    "shows the database in its status and its own log",
    async () => {
      const { lines } = await kubernetesStatusReport(deps, plan);
      expect(lines.join("\n")).toMatch(/db: ready; volume shop-db-db of 1Gi/);
      const log: string[] = [];
      for await (const { text } of await kubernetesLogs(deps, plan, { tail: 200, service: "db" })) {
        log.push(text);
      }
      expect(log.join("\n")).toContain("database system is ready to accept connections");
    },
    5 * MINUTES,
  );

  it(
    "keeps the volume and its passwords on a teardown, and finds the rows again",
    async () => {
      const { remaining } = await destroyKubernetes(deps, plan, { services: { github: null } });
      expect(remaining.join("\n")).toContain(`PersistentVolumeClaim/${DATABASE}`);
      await until("the database to go", () => !has("pod", `${DATABASE}-0`));
      expect([has("pvc", DATABASE), has("secret", DATABASE)]).toEqual([true, true]);
      await provision();
      await appReads("1");
    },
    20 * MINUTES,
  );

  it(
    "deletes the volume with --delete-data",
    async () => {
      await destroyKubernetes(deps, plan, { services: { github: null }, deleteData: true });
      await until("the volume to go", () => !has("pvc", DATABASE));
      expect(has("secret", DATABASE)).toBe(false);
    },
    10 * MINUTES,
  );
});
