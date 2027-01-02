/**
 * A database in the app's namespace on a real k3s (feature 125, T12502), provisioned with the login
 * OpsCrew's own bootstrap file creates, in a namespace that enforces the restricted Pod Security
 * profile. The app is PostgreSQL's image too, which has `psql` and a server that keeps it running.
 *
 * Each test goes on where the one before stopped: the rows must outlive all of them.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  applyK8s,
  type K8sResource,
  type K8sWaitOptions,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { IMAGES, injectSecretHashAnnotation } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import {
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  testKubernetesPlan,
} from "../testing";
import { type K3s, MINUTES, startK3s, until } from "./__fixtures__/k3s";
import {
  buildK8sSecrets,
  ensureK8sValueKey,
  provisionKubernetes,
  resolveK8sClient,
} from "./kubernetes";
import { renderAppManifests } from "./kubernetes-manifests";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping a database in a Kubernetes cluster: ${SKIP}.`);

const NAMESPACE = "shop-prod";
const DATABASE = "shop-db-db";
const POD = `${DATABASE}-0`;
const APP = IMAGES.postgres.ref;
const ASK = ["pg_isready", "-h", DATABASE, "-t", "5"];

/** The app's plan: no web process, a release command that makes a table, and the database. */
function appPlan(
  database: { sizeGb?: number; extensions?: string[] } | "none" = {},
  namespace = NAMESPACE,
): DeployPlan {
  const own = { name: "POSTGRES_HOST_AUTH_METHOD", secret: false, source: "user" as const };
  const base = testKubernetesPlan({
    namespace,
    env: [
      own,
      ...(database === "none"
        ? []
        : [{ name: "DATABASE_URL", secret: true, source: "derived" as const }]),
    ],
    ...(database !== "none" && {
      database: { sizeGb: database.sizeGb ?? 1 },
      releaseCommand:
        'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "create table if not exists orders(id int primary key, made_by text default current_user)"',
    }),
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
    services: base.services.map((service) => ({
      ...service,
      memoryMb: 256,
      options: {
        ...(service.options as object),
        ...(database !== "none" &&
          database.extensions !== undefined && { extensions: database.extensions }),
      },
    })),
  });
}

describe.skipIf(SKIP !== undefined)("a database in a real cluster", () => {
  let cluster: K3s;
  let deps: TestPhaseDeps;

  const inPod = (
    pod: string,
    command: readonly string[],
    container?: string,
    namespace = NAMESPACE,
  ) =>
    cluster.try([
      "exec",
      "-n",
      namespace,
      pod,
      ...(container === undefined ? [] : ["-c", container]),
      "--",
      ...command,
    ]);
  /** One statement as the app runs it: in its pod, with its own `DATABASE_URL`. */
  const asApp = (sql: string) => {
    const { code, out, err } = inPod("deployment/shop-web", [
      "sh",
      "-c",
      'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "$1"',
      "sh",
      sql,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  };
  const addRow = (id: number) => asApp(`insert into orders(id) values (${id})`);
  const rows = () => asApp("select string_agg(id::text, ',' order by id) from orders");
  const ready = () =>
    until("the database", () =>
      /^\S+\s+2\/2\s+Running/.test(
        cluster.kubectl(["get", "pod", POD, "-n", NAMESPACE, "--no-headers"]),
      ),
    );
  const claim = () =>
    cluster.json<{ metadata: { uid: string } }>(["get", "pvc", DATABASE, "-n", NAMESPACE]);
  const databaseLog = () =>
    cluster.kubectl(["logs", POD, "-n", NAMESPACE, "-c", "database", "--tail=200"]);

  const provision = async (plan: DeployPlan, by = deps) => {
    await writeArtifact("plan", by.paths.files.plan, plan);
    await provisionKubernetes(by, plan, { image: APP });
  };
  /** A computer with the app's repository, and a login for `namespace`, which enforces the profile. */
  const computer = async (namespace: string): Promise<TestPhaseDeps> => {
    const made = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeFile(join(made.paths.root, "Dockerfile"), `FROM ${APP}\nUSER 70\n`);
    const values = join(made.paths.root, ".env.values");
    await writeFile(values, "POSTGRES_HOST_AUTH_METHOD=trust\n");
    made.env.OPSCREW_APP_ENV_FILE = values;
    const { content } = renderKubernetesBootstrapFile(appPlan({}, namespace));
    cluster.kubectl(["apply", "-f", "-"], content);
    cluster.kubectl([
      "label",
      "namespace",
      namespace,
      "pod-security.kubernetes.io/enforce=restricted",
    ]);
    Object.assign(made.env, cluster.environment(namespace, "opscrew-deployer"));
    return made;
  };
  /** Applies the plan with its database's container changed, as a bad change to the plan would. */
  const applyBroken = async (change: Record<string, unknown>, wait: K8sWaitOptions) => {
    const plan = appPlan();
    const { client } = await resolveK8sClient(deps, plan);
    const { bundle } = await renderAppManifests(deps, plan, {
      client,
      image: APP,
      user: "dockerfile",
    });
    const valueKey = await ensureK8sValueKey(deps);
    const secrets = await buildK8sSecrets(deps, plan, valueKey, {});
    const manifests = injectSecretHashAnnotation(bundle.manifests, secrets.aggregateHash);
    const set = manifests.find(({ kind }) => kind === "StatefulSet");
    const pod = set?.spec as { template: { spec: { containers: Record<string, unknown>[] } } };
    Object.assign(pod.template.spec.containers[0] ?? {}, change);
    const planned = await planK8s(client, {
      action: "apply",
      app: plan.app.name,
      environment: "prod",
      namespace: NAMESPACE,
      manifests: manifests as unknown as K8sResource[],
      secrets: secrets.planSecrets,
      valueKey,
    });
    await applyK8s(client, planned.plan, {
      approvedHash: planned.hash,
      secrets: secrets.secretValues,
      valueKey,
      wait,
    });
  };

  beforeAll(async () => {
    cluster = await startK3s();
    deps = await computer(NAMESPACE);
  }, 10 * MINUTES);
  afterAll(() => cluster?.remove());

  it(
    "starts under the restricted profile, and the release command and the app reach it",
    async () => {
      await provision(appPlan());
      addRow(1);
      // The release made the table as its owner; the app can only use it.
      expect(asApp("select tableowner from pg_tables where tablename = 'orders'")).toBe(
        "app_owner",
      );
      expect(asApp("select made_by from orders")).toBe("app_runtime");
      expect(() => asApp("drop table orders")).toThrow(/must be owner/);
    },
    15 * MINUTES,
  );

  it(
    "changes nothing when it is provisioned again",
    async () => {
      const uid = () =>
        cluster.json<{ metadata: { uid: string } }>(["get", "pod", POD, "-n", NAMESPACE]).metadata
          .uid;
      const before = uid();
      await provision(appPlan());
      expect(uid()).toBe(before);
    },
    10 * MINUTES,
  );

  it(
    "lets no other Pod in",
    async () => {
      const stranger = {
        apiVersion: "v1",
        kind: "Pod",
        metadata: { name: "stranger", namespace: NAMESPACE },
        spec: {
          terminationGracePeriodSeconds: 0,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 70,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "main",
              image: APP,
              command: ["sleep", "3600"],
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
              },
            },
          ],
        },
      };
      cluster.kubectl(["apply", "-f", "-"], JSON.stringify(stranger));
      cluster.kubectl([
        "wait",
        "pod/stranger",
        "-n",
        NAMESPACE,
        "--for=condition=Ready",
        "--timeout=120s",
      ]);
      // `no response`: the packets go nowhere, while the app's get through.
      await until("the policy", () => inPod("stranger", ASK).code === 2, MINUTES);
      expect(inPod("deployment/shop-web", ASK).code).toBe(0);
      // The same Pod gets in with the app's labels, so it was the policy that kept it out.
      cluster.kubectl([
        "label",
        "pod",
        "stranger",
        "-n",
        NAMESPACE,
        "opscrew.dev/app=shop",
        "opscrew.dev/env=prod",
        "app.kubernetes.io/component=web",
      ]);
      await until("the policy to let it in", () => inPod("stranger", ASK).code === 0, MINUTES);
      cluster.kubectl(["delete", "pod", "stranger", "-n", NAMESPACE]);
    },
    10 * MINUTES,
  );

  it(
    "stops cleanly inside its grace period with a session open, and keeps its rows",
    async () => {
      addRow(2);
      cluster.detached([
        "exec",
        "-n",
        NAMESPACE,
        "deployment/shop-web",
        "--",
        "sh",
        "-c",
        'psql "$DATABASE_URL" -c "select pg_sleep(900)"',
      ]);
      await until(
        "the open session",
        () =>
          asApp("select count(*) from pg_stat_activity where query like 'select pg_sleep%'") ===
          "1",
      );
      const asked = Date.now();
      cluster.kubectl(["delete", "pod", POD, "-n", NAMESPACE]);
      const seconds = Math.round((Date.now() - asked) / 1_000);
      console.info(`[agents] the database stopped within ${seconds} s with a session open`);
      // The image's own stop signal (a fast shutdown) doesn't wait for the session; SIGTERM would.
      expect(seconds).toBeLessThan(60);
      await ready();
      expect(databaseLog()).toMatch(/database system was shut down at/);
      expect(databaseLog()).not.toMatch(/not properly shut down/);
      await until("the rows", () => rows() === "1,2");
    },
    10 * MINUTES,
  );

  it(
    "leaves a drained node, and comes back with its rows",
    async () => {
      addRow(3);
      const node = cluster.kubectl(["get", "nodes", "-o", "jsonpath={.items[0].metadata.name}"]);
      cluster.kubectl([
        "drain",
        node,
        "--ignore-daemonsets",
        "--delete-emptydir-data",
        `--pod-selector=opscrew.dev/database=db`,
        "--timeout=180s",
      ]);
      // Its volume is on this node's disk, so it waits for it.
      await until("the Pod to wait", () =>
        cluster.kubectl(["get", "pod", POD, "-n", NAMESPACE]).includes("Pending"),
      );
      cluster.kubectl(["uncordon", node]);
      await ready();
      await until("the rows", () => rows() === "1,2,3");
      expect(databaseLog()).not.toMatch(/not properly shut down/);
    },
    10 * MINUTES,
  );

  it(
    "names an image that can't be pulled, and a reverted plan replaces the Pod by itself",
    async () => {
      addRow(4);
      const volume = claim().metadata.uid;
      const image = `${APP.slice(0, APP.indexOf("@"))}@sha256:${"1".repeat(64)}`;
      await expect(applyBroken({ image }, { intervalMs: 2_000 })).rejects.toThrow(
        /didn't start within .*can't be pulled/,
      );
      await provision(appPlan());
      await ready();
      await until("the rows", () => rows() === "1,2,3,4");
      expect(claim().metadata.uid).toBe(volume);
    },
    15 * MINUTES,
  );

  it(
    "goes back the same way from a database that runs but never becomes ready",
    async () => {
      const volume = claim().metadata.uid;
      const command = ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 1; done"];
      await expect(applyBroken({ command }, { timeoutMs: 90_000 })).rejects.toThrow(
        /didn't start within .*runs but isn't ready/,
      );
      await provision(appPlan());
      await ready();
      await until("the rows", () => rows() === "1,2,3,4");
      expect(claim().metadata.uid).toBe(volume);
    },
    15 * MINUTES,
  );

  it(
    "keeps its data when an extension changes the image",
    async () => {
      await provision(appPlan({ extensions: ["vector"] }));
      expect(rows()).toBe("1,2,3,4");
      expect(asApp("select count(*) from pg_extension where extname = 'vector'")).toBe("1");
      expect(asApp("select version()")).toContain("Debian");
    },
    15 * MINUTES,
  );

  it(
    "says so when the class can't grow the volume, before it changes anything",
    async () => {
      await expect(provision(appPlan({ extensions: ["vector"], sizeGb: 2 }))).rejects.toThrow(
        /won't grow the volume "shop-db-db" from 1Gi to 2Gi/,
      );
      expect(rows()).toBe("1,2,3,4");
    },
    10 * MINUTES,
  );

  it(
    "keeps the volume when the plan drops the database, and finds its rows when it is back",
    async () => {
      const volume = claim().metadata.uid;
      await provision(appPlan("none"));
      await until(
        "the database to stop",
        () => cluster.try(["get", "pod", POD, "-n", NAMESPACE]).code !== 0,
      );
      expect(claim().metadata.uid).toBe(volume);
      await provision(appPlan({ extensions: ["vector"] }));
      expect(rows()).toBe("1,2,3,4");
      expect(claim().metadata.uid).toBe(volume);
    },
    15 * MINUTES,
  );

  it(
    "starts a new one with pgvector as user 70 too, though that image has another by itself",
    async () => {
      const namespace = "shop-vector";
      await provision(appPlan({ extensions: ["vector"] }, namespace), await computer(namespace));
      const inDatabase = (script: string) =>
        inPod(POD, ["sh", "-c", script], "database", namespace).out.trim();
      expect(inDatabase('id -u; stat -c %u "$PGDATA"')).toBe("70\n70");
      expect(
        inPod(
          "deployment/shop-web",
          [
            "sh",
            "-c",
            `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "select '[1,2]'::vector <-> '[1,3]'"`,
          ],
          undefined,
          namespace,
        ).out.trim(),
      ).toBe("1");
    },
    15 * MINUTES,
  );
});
