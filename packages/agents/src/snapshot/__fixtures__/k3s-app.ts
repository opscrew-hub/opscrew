/**
 * An app with a database in a real k3s, in a namespace that enforces the restricted Pod Security
 * profile, and the bucket its snapshots go to: rclone's own S3 server in another namespace, whose
 * address only the cluster's Secret has. Tests only.
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { K8sClient, K8sResource } from "@opscrew/connector-kubernetes";
import { ageDecryptStream, generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { renderKubernetesBootstrapFile } from "../../design/kubernetes";
import { type K3s, startK3s, until } from "../../provision/__fixtures__/k3s";
import { provisionKubernetes, resolveK8sClient } from "../../provision/kubernetes";
import {
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  testKubernetesPlan,
} from "../../testing";
import { FakeBucket, OFFSITE_ENV } from "./bucket";
import { gitRemote } from "./world";

export const NAMESPACE = "shop-prod";
const PLACES = "places";
export const POD = "shop-db-db-0";
export const APP = IMAGES.postgres.ref;
const ROOT = "/data/theirs/shop-prod/backups";
export const KEY = {
  id: fakeSecret("aws-access-key-id", "k3s place"),
  secret: fakeSecret("aws-secret-access-key", "k3s place"),
};
export const AGE = generateAgeIdentity();
const SECRET = {
  OPSCREW_OFFSITE_ENDPOINT: `http://place.${PLACES}.svc.cluster.local:8333`,
  OPSCREW_OFFSITE_ACCESS_KEY_ID: KEY.id,
  OPSCREW_OFFSITE_SECRET_ACCESS_KEY: KEY.secret,
  OPSCREW_OFFSITE_RECIPIENT: AGE.recipient,
};

/** What of an app differs from one test file to the next. */
export interface InK3s {
  plan: DeployPlan;
  image: string;
  /** The user of its Dockerfile. */
  user: number;
  /** The user's own values. */
  values: string;
  /** Gives it its first data. */
  fill: (app: AppInK3s) => void | Promise<void>;
}

/** An app of which only the copies are the same: no web process, and a command as its health. */
export function copiedPlan(base: DeployPlan, health: string): DeployPlan {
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
      healthCheck: { kind: "command", command: health, startPeriodSeconds: 5 },
    },
  });
}

/** The PostgreSQL app's plan: a release command that makes a table, and the copies. */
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
  return copiedPlan(
    { ...base, services: base.services.map((service) => ({ ...service, memoryMb: 256 })) },
    "pg_isready -q -h 127.0.0.1",
  );
}

const withPostgres = (): InK3s => ({
  plan: appPlan(),
  image: APP,
  user: 70,
  values: "POSTGRES_HOST_AUTH_METHOD=trust\n",
  fill: (app) =>
    void app.asApp(
      "insert into orders select g, md5(g::text) || md5((g * 7)::text) from generate_series(1, 20000) g",
    ),
});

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
            // It sees at once what a test puts into its folder.
            "--dir-cache-time",
            "1s",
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

/** The cluster with the app in it, its data (20000 orders by default), and what the tests do there. */
export class AppInK3s {
  /** What this computer's rclone sees of the bucket, as {@link lookInBucket} last found it. */
  private readonly seen = new FakeBucket("theirs/shop-prod");

  private constructor(
    readonly cluster: K3s,
    readonly deps: TestPhaseDeps,
    private readonly app: InK3s,
  ) {
    deps.runner = this.seen.runner(gitRemote());
    deps.streams = this.seen.streams();
  }

  get plan(): DeployPlan {
    return this.app.plan;
  }

  static async start(
    options: Parameters<typeof startK3s>[0] = {},
    of = withPostgres(),
  ): Promise<AppInK3s> {
    const cluster = await startK3s(options);
    try {
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const app = new AppInK3s(cluster, deps, of);
      await app.install();
      return app;
    } catch (error) {
      cluster.remove();
      throw error;
    }
  }

  private async install(): Promise<void> {
    const { cluster, deps, plan, app } = this;
    // The Pod is refused until its new namespace has its service account.
    await until("the bucket's server", () => {
      cluster.kubectl(
        ["apply", "-f", "-"],
        JSON.stringify({ apiVersion: "v1", kind: "List", items: PLACE }),
      );
      return true;
    });
    await writeFile(join(deps.paths.root, "Dockerfile"), `FROM ${app.image}\nUSER ${app.user}\n`);
    const values = join(deps.paths.root, ".env.values");
    await writeFile(values, app.values);
    deps.env.OPSCREW_APP_ENV_FILE = values;
    cluster.kubectl(["apply", "-f", "-"], renderKubernetesBootstrapFile(plan).content);
    cluster.kubectl([
      ...["label", "namespace", NAMESPACE],
      "pod-security.kubernetes.io/enforce=restricted",
    ]);
    Object.assign(deps.env, cluster.environment(NAMESPACE, "opscrew-deployer"));
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await this.provision();
    await app.fill(this);
    await until("the bucket", () => this.objects() === "");
  }

  provision(plan: DeployPlan = this.plan) {
    const { image } = this.app;
    return provisionKubernetes(this.deps, plan, { image }, { offsite: async () => SECRET });
  }

  inPlace(script: string): string {
    return this.cluster.kubectl(["exec", "-n", PLACES, "place", "--", "sh", "-c", script]);
  }

  objects(): string {
    return this.inPlace(`cd ${ROOT} 2> /dev/null && find . -type f | sort || true`);
  }

  /** The object `path` as it is in the bucket. */
  sealed(path: string): Buffer {
    return Buffer.from(this.inPlace(`base64 -w0 ${ROOT}/${path}`), "base64");
  }

  /** Puts `bytes` as the object `path`, in pieces that fit a command line. */
  putObject(path: string, bytes: Buffer): void {
    const file = `${ROOT}/${path}`;
    this.inPlace(`mkdir -p "$(dirname ${file})" && : > ${file}`);
    for (let at = 0; at < bytes.length; at += 60_000) {
      const piece = bytes.subarray(at, at + 60_000).toString("base64");
      this.inPlace(`echo ${piece} | base64 -d >> ${file}`);
    }
    const there = this.inPlace(`sha256sum < ${file}`).split(" ")[0];
    if (there !== createHash("sha256").update(bytes).digest("hex")) {
      throw new Error(`${path} didn't reach the bucket whole.`);
    }
  }

  /** The object `path` opened with the age key, as a server's restore opens it. */
  opened(path: string): Promise<Buffer> {
    return buffer(Readable.from([this.sealed(path)]).pipe(ageDecryptStream(AGE.identity)));
  }

  /** Lets this computer see the bucket as it is now, with its key. */
  lookInBucket(): void {
    Object.assign(this.deps.env, OFFSITE_ENV);
    this.seen.objects.clear();
    for (const path of this.objects().split("\n").filter(Boolean)) {
      this.seen.objects.set(path.replace(/^\.\//, ""), this.sealed(path));
    }
  }

  /** The names of the namespace's objects of `kinds` that belong to one of `components`. */
  owned(kinds: string, components: readonly string[]): string[] {
    return this.cluster
      .json<{ items: K8sResource[] }>([
        ...["get", kinds, "-n", NAMESPACE],
        ...["-l", `app.kubernetes.io/component in (${components.join(",")})`],
      ])
      .items.map(({ kind, metadata }) => `${kind} ${metadata.name}`);
  }

  /** The cluster's API until the call that `last` picks, which and after which nothing answers. */
  async cutAt(last: RegExp): Promise<K8sClient> {
    const { client } = await resolveK8sClient(this.deps, this.plan);
    let gone = false;
    return new Proxy(client, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function" || key === "redact") return value;
        return (...args: unknown[]) => {
          gone ||= last.test(JSON.stringify(args));
          if (gone) return Promise.reject(new Error("this computer is gone"));
          return Reflect.apply(value, target, args) as unknown;
        };
      },
    });
  }

  /** One statement in the database's own pod, also while the app is stopped. */
  inDatabase(sql: string): string {
    return this.cluster.kubectl([
      ...["exec", "-n", NAMESPACE, POD, "-c", "database", "--"],
      ...["psql", "-U", "app", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-Atqc", sql],
    ]);
  }

  /** One statement as the app runs it. */
  asApp(sql: string): string {
    return this.cluster.kubectl([
      ...["exec", "-n", NAMESPACE, "deployment/shop-web", "--", "sh", "-c"],
      'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "$1"',
      "sh",
      sql,
    ]);
  }
}

/** What the refusal that `run` ends with says. */
export async function refusal(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected a refusal, got ${error}`);
  return `${error.message} ${error.hint}`;
}
