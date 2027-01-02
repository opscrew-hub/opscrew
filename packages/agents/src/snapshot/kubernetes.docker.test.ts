/**
 * The snapshots of a database in a real k3s (feature 125, T12503), in a namespace that enforces the
 * restricted Pod Security profile. The bucket is rclone's own S3 server in another namespace, whose
 * address only the Secret has. Both of its copies' forms are read by the code a server's restore uses.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { ageDecryptStream, generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES, partRestore, renderSnapshotJob, snapshotParts } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import { type K3s, MINUTES, startK3s, until } from "../provision/__fixtures__/k3s";
import { provisionKubernetes, resolveK8sClient } from "../provision/kubernetes";
import { kubernetesStatusReport } from "../status/kubernetes";
import {
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  testKubernetesPlan,
} from "../testing";
import { fakeRuns, gitRemote } from "./__fixtures__/world";
import { snapshotBeforeClusterRelease } from "./kubernetes";
import { aboutOf } from "./store";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the snapshots in a Kubernetes cluster: ${SKIP}.`);

const NAMESPACE = "shop-prod";
const PLACES = "places";
const POD = "shop-db-db-0";
const APP = IMAGES.postgres.ref;
const ROOT = "/data/theirs/shop-prod/backups";
const KEY = {
  id: fakeSecret("aws-access-key-id", "k3s place"),
  secret: fakeSecret("aws-secret-access-key", "k3s place"),
};
const AGE = generateAgeIdentity();
const SECRET = {
  OPSCREW_OFFSITE_ENDPOINT: `http://place.${PLACES}.svc.cluster.local:8333`,
  OPSCREW_OFFSITE_ACCESS_KEY_ID: KEY.id,
  OPSCREW_OFFSITE_SECRET_ACCESS_KEY: KEY.secret,
  OPSCREW_OFFSITE_RECIPIENT: AGE.recipient,
};

/** The app's plan: no web process, a release command that makes a table, and the copies. */
function appPlan(): DeployPlan {
  const base = testKubernetesPlan({
    namespace: NAMESPACE,
    env: [
      { name: "POSTGRES_HOST_AUTH_METHOD", secret: false, source: "user" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
    ],
    database: { sizeGb: 1 },
    releaseCommand:
      'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "create table if not exists orders(id int primary key, note text)"',
  });
  const { port: _port, healthPath: _path, ...app } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate", snapshots: true },
    snapshots: {
      schedule: { every: "daily" },
      offsite: { provider: "s3", endpoint: "https://s3.example.com", bucket: "theirs", days: 7 },
    },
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
}

/** The S3 server the copies go to. */
const PLACE = [
  { apiVersion: "v1", kind: "Namespace", metadata: { name: PLACES } },
  {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "place", namespace: PLACES, labels: { app: "place" } },
    spec: {
      initContainers: [
        {
          name: "bucket",
          image: IMAGES.rclone.ref,
          command: ["mkdir", "-p", "/data/theirs"],
          volumeMounts: [{ name: "data", mountPath: "/data" }],
        },
      ],
      containers: [
        {
          name: "main",
          image: IMAGES.rclone.ref,
          args: [
            "serve",
            "s3",
            "/data",
            "--addr",
            ":8333",
            "--auth-key",
            `${KEY.id},${KEY.secret}`,
          ],
          volumeMounts: [{ name: "data", mountPath: "/data" }],
        },
      ],
      volumes: [{ name: "data", emptyDir: {} }],
    },
  },
  {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: "place", namespace: PLACES },
    spec: { selector: { app: "place" }, ports: [{ port: 8333 }] },
  },
];

describe.skipIf(SKIP !== undefined)("the snapshots of a database in a real cluster", () => {
  let cluster: K3s;
  let deps: TestPhaseDeps;
  const plan = appPlan();

  const inPlace = (script: string) =>
    cluster.kubectl(["exec", "-n", PLACES, "place", "--", "sh", "-c", script]);
  const objects = () => inPlace(`cd ${ROOT} 2> /dev/null && find . -type f | sort || true`);
  /** The object `path` opened with the age key, as a server's restore opens it. */
  const opened = (path: string) => {
    const sealed = Buffer.from(inPlace(`base64 -w0 ${ROOT}/${path}`), "base64");
    return buffer(Readable.from([sealed]).pipe(ageDecryptStream(AGE.identity)));
  };
  /** One statement as the app runs it. */
  const asApp = (sql: string) =>
    cluster.kubectl([
      ...["exec", "-n", NAMESPACE, "deployment/shop-web", "--", "sh", "-c"],
      'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "$1"',
      "sh",
      sql,
    ]);
  const take = () => takeSnapshot(deps, { services: { github: fakeRuns() } });
  const jobs = () =>
    cluster.json<{ items: K8sResource[] }>([
      ...["get", "jobs", "-n", NAMESPACE, "-l", "app.kubernetes.io/component=snapshot"],
    ]).items;
  const failure = async (run: Promise<unknown>): Promise<string> => {
    const error = await run.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    if (!(error instanceof OpsCrewError)) throw new Error(`expected a refusal, got ${error}`);
    return `${error.message} ${error.hint}`;
  };
  const offsiteSecret = (values: Record<string, string>) =>
    cluster.kubectl([
      ...["patch", "secret", "shop-offsite", "-n", NAMESPACE, "--type=merge", "-p"],
      JSON.stringify({ stringData: values }),
    ]);

  beforeAll(async () => {
    cluster = await startK3s();
    // The Pod is refused until its new namespace has its service account.
    await until("the bucket's server", () => {
      cluster.kubectl(
        ["apply", "-f", "-"],
        JSON.stringify({ apiVersion: "v1", kind: "List", items: PLACE }),
      );
      return true;
    });
    deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitRemote(),
    });
    await writeFile(join(deps.paths.root, "Dockerfile"), `FROM ${APP}\nUSER 70\n`);
    const values = join(deps.paths.root, ".env.values");
    await writeFile(values, "POSTGRES_HOST_AUTH_METHOD=trust\n");
    deps.env.OPSCREW_APP_ENV_FILE = values;
    cluster.kubectl(["apply", "-f", "-"], renderKubernetesBootstrapFile(plan).content);
    cluster.kubectl([
      ...["label", "namespace", NAMESPACE],
      "pod-security.kubernetes.io/enforce=restricted",
    ]);
    Object.assign(deps.env, cluster.environment(NAMESPACE, "opscrew-deployer"));
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await provisionKubernetes(deps, plan, { image: APP }, { offsite: async () => SECRET });
    asApp(
      "insert into orders select g, md5(g::text) || md5((g * 7)::text) from generate_series(1, 20000) g",
    );
    await until("the bucket", () => objects() === "");
  }, 15 * MINUTES);
  afterAll(() => cluster?.remove());

  it(
    "takes one that the restore of a server puts back",
    async () => {
      const taken = await take();
      expect(taken.services).toMatchObject([{ name: "db", state: "copied" }]);
      expect(objects().split("\n")).toEqual([
        `./${taken.id}/about.json.age`,
        `./${taken.id}/db.dump.age`,
      ]);
      const about = aboutOf((await opened(`${taken.id}/about.json.age`)).toString());
      const dump = await opened(`${taken.id}/db.dump.age`);
      expect(about).toMatchObject({
        id: taken.id,
        kind: "manual",
        version: APP.split("@")[1],
        services: [{ name: "db", file: "db.dump", size: dump.length, image: APP }],
      });

      asApp("delete from orders");
      const [part] = snapshotParts(plan);
      if (part === undefined) throw new Error("the plan has nothing to copy");
      // The database's own container lets in no connection to its Service's name.
      const { load } = partRestore({ ...part, name: "127.0.0.1" });
      cluster.kubectl(
        [
          ...["exec", "-i", "-n", NAMESPACE, POD, "-c", "setup", "--", "sh", "-c"],
          `base64 -d > /tmp/db.dump && { ${load?.("/tmp/db.dump")}; }; code=$?; rm -f /tmp/db.dump; exit $code`,
        ],
        dump.toString("base64"),
      );
      await until("the rows", () => asApp("select count(*) from orders") === "20000");
      // The app's own login still works on them, and is no owner.
      expect(asApp("select tableowner from pg_tables where tablename = 'orders'")).toBe(
        "app_owner",
      );
    },
    15 * MINUTES,
  );

  it(
    "leaves no password or key in the Job or its log",
    () => {
      const [job] = jobs();
      const log = cluster.kubectl([
        ...["logs", `job/${job?.metadata.name}`, "-n", NAMESPACE, "--all-containers"],
      ]);
      const { data } = cluster.json<{ data: Record<string, string> }>([
        ...["get", "secret", "shop-db-db", "-n", NAMESPACE],
      ]);
      const passwords = Object.entries(data)
        .filter(([name]) => name.includes("PASSWORD"))
        .map(([, value]) => Buffer.from(value, "base64").toString());
      expect(passwords.length).toBeGreaterThan(0);
      for (const value of [...passwords, KEY.id, KEY.secret]) {
        expect(`${JSON.stringify(job)}\n${log}`).not.toContain(value);
      }
    },
    MINUTES,
  );

  it(
    "says so when the bucket's key is wrong, and leaves nothing half there",
    async () => {
      const before = objects();
      offsiteSecret({
        OPSCREW_OFFSITE_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key", "another"),
      });
      const said = await failure(take()).finally(() =>
        offsiteSecret({ OPSCREW_OFFSITE_SECRET_ACCESS_KEY: KEY.secret }),
      );
      expect(said).toContain("the copy of db could not be written to your bucket theirs");
      expect(said).toContain("opscrew provision --rotate-storage-key");
      expect(objects()).toBe(before);
    },
    10 * MINUTES,
  );

  it(
    "starts none beside another one",
    async () => {
      const job = structuredClone(renderSnapshotJob(plan, "manual")) as unknown as {
        metadata: { name: string };
        spec: { template: { spec: { initContainers?: unknown; containers: object[] } } };
      };
      job.metadata.name = "shop-snapshot-earlier";
      const pod = job.spec.template.spec;
      delete pod.initContainers;
      Object.assign(pod.containers[0] ?? {}, { command: ["sleep", "600"] });
      cluster.kubectl(["apply", "-f", "-"], JSON.stringify(job));
      const count = jobs().length;
      expect(await failure(take())).toContain(
        'is being taken in namespace "shop-prod" (Job "shop-snapshot-earlier")',
      );
      expect(jobs()).toHaveLength(count);
      cluster.kubectl(["delete", "job", "shop-snapshot-earlier", "-n", NAMESPACE, "--now"]);
    },
    10 * MINUTES,
  );

  it.each([
    ["the dump is bigger than its limit", "8", undefined, "the dump of db doesn't fit"],
    [
      "it would leave the node's disk too little room",
      undefined,
      { medium: "Memory", sizeLimit: "512Mi" },
      "1 GiB and 10% of the disk must stay free",
    ],
  ])(
    "stops a release before it when %s, with the reason",
    async (_when, room, emptyDir, reason) => {
      const before = objects();
      const job = structuredClone(renderSnapshotJob(plan, "release")) as unknown as K8sResource & {
        spec: {
          template: {
            spec: {
              initContainers: { env?: { name: string; value?: string }[] }[];
              volumes: { name: string; emptyDir?: object }[];
            };
          };
        };
      };
      const { initContainers, volumes } = job.spec.template.spec;
      for (const limit of initContainers.flatMap(({ env = [] }) => env)) {
        if (limit.name === "ROOM_KB" && room !== undefined) limit.value = room;
      }
      for (const volume of volumes) {
        if (volume.name === "snapshot" && emptyDir !== undefined) volume.emptyDir = emptyDir;
      }
      const { client } = await resolveK8sClient(deps, plan);
      const release = snapshotBeforeClusterRelease(client, {
        namespace: NAMESPACE,
        job,
        image: APP.replace(/[0-9a-f]{64}$/, (room ?? "9").repeat(64)),
        previous: APP,
        again: "deploy again",
        say: () => undefined,
      });
      const said = await failure(release);
      expect(said).toContain(reason);
      expect(said).toContain("set deploy.snapshots to false");
      expect(objects()).toBe(before);
    },
    10 * MINUTES,
  );

  it(
    "takes the schedule's too, and status says the newest and the one that failed before it",
    async () => {
      const report = async () => (await kubernetesStatusReport(deps, plan)).lines.join("\n");
      expect(await report()).toContain("Warning: a snapshot failed at");
      cluster.kubectl([
        ...["create", "job", "by-schedule", "-n", NAMESPACE, "--from=cronjob/shop-snapshot"],
      ]);
      cluster.kubectl([
        ...["wait", "job/by-schedule", "-n", NAMESPACE],
        ...["--for=condition=Complete", "--timeout=300s"],
      ]);
      const now = await report();
      expect(now).toMatch(/Last snapshot: \d{8}T\d{6}Z: scheduled/);
      expect(now).not.toContain("Warning: a snapshot failed at");
    },
    10 * MINUTES,
  );
});
