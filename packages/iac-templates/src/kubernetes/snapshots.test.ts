/*
 * The snapshots of the databases in the app's namespace (feature 125, T12503): the CronJob, the Job
 * by hand and the one before a release. How they run is `snapshot/kubernetes.docker.test.ts`
 * in `@opscrew/agents`.
 */
import { type DeployPlan, DeployPlanSchema, type Snapshots } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { asKubernetesRuns, testPlan, testServices } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderKubernetesGitLabPipeline, renderKubernetesWorkflow } from "../workflow/kubernetes";
import {
  type K8sObject,
  k8sDatabaseName,
  k8sOffsiteSecretName,
  releaseTakesKubernetesSnapshot,
  renderKubernetesManifests,
  renderSnapshotCronJob,
  renderSnapshotJob,
  snapshotCron,
  snapshotJobFor,
} from "./index";

const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const R2: Snapshots["offsite"] = { provider: "r2", bucket: "shop-prod-backups", days: 30 };
const OWN: Snapshots["offsite"] = {
  provider: "s3",
  endpoint: "https://s3.example.com",
  region: "eu-central-1",
  bucket: "copies",
  days: 14,
};
const SFTP: Snapshots["offsite"] = {
  provider: "sftp",
  host: "backup.example.com",
  port: 2222,
  user: "copies",
  path: "/backups",
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc",
  days: 14,
};

function clusterPlan(
  o: {
    offsite?: Snapshots["offsite"];
    every?: string;
    release?: boolean;
    releaseCommand?: string;
    extensions?: string[];
    gitlab?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  const { snapshots: _, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...deploy, ...(o.release === undefined ? {} : { snapshots: o.release }) },
    app: {
      ...base.app,
      ...(o.releaseCommand === undefined ? {} : { releaseCommand: o.releaseCommand }),
    },
    ...(o.gitlab === true
      ? {
          cicd: {
            ...base.cicd,
            provider: "gitlab-ci",
            registry: "gitlab-registry",
            workflowPath: ".gitlab-ci.yml",
          },
        }
      : {}),
    services: testServices({ postgres: true }).map((service) => ({
      ...service,
      options: {
        logins: "separate",
        ...(o.extensions === undefined ? {} : { extensions: o.extensions }),
      },
    })),
    externalServices: [],
    ...(o.offsite === undefined && o.every === undefined
      ? {}
      : {
          snapshots: {
            ...(o.offsite === undefined ? {} : { offsite: o.offsite }),
            ...(o.every === undefined ? {} : { schedule: { every: o.every } }),
          },
        }),
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop-prod",
      clusterKind: "k3s",
      databaseVolumes: { db: { sizeGb: 20 } },
    },
  });
}

interface Container {
  name: string;
  image: string;
  command: string[];
  env?: { name: string; value?: string; valueFrom?: unknown }[];
  envFrom?: unknown[];
  securityContext: Record<string, unknown>;
  resources: { limits: Record<string, string> };
  volumeMounts?: { name: string; mountPath: string }[];
}
interface JobSpec {
  backoffLimit: number;
  activeDeadlineSeconds: number;
  ttlSecondsAfterFinished: number;
  template: {
    metadata: { labels: Record<string, string> };
    spec: Record<string, unknown> & {
      initContainers: Container[];
      containers: Container[];
      volumes: { name: string; emptyDir: { sizeLimit?: string } }[];
    };
  };
}

const jobOf = (plan: DeployPlan, kind: "manual" | "release" = "manual"): JobSpec => {
  const job = renderSnapshotJob(plan, kind);
  if (job === undefined) throw new Error("no Job");
  return job.spec as unknown as JobSpec;
};
const cronOf = (plan: DeployPlan) => {
  const cron = renderSnapshotCronJob(plan) as K8sObject | undefined;
  if (cron === undefined) throw new Error("no CronJob");
  return cron.spec as unknown as Record<string, unknown> & { jobTemplate: { spec: JobSpec } };
};
const scriptOf = (container: Container | undefined) =>
  asKubernetesRuns(container?.command[2] ?? "");

describe("the snapshots of a database in the cluster", () => {
  it("run the dump in the database's own image, then encrypt and upload it", () => {
    const plan = clusterPlan({ offsite: R2 });
    const { spec } = jobOf(plan).template;
    expect(spec.initContainers.map(({ name }) => name)).toEqual(["wait-db", "dump-db"]);
    const [, dump] = spec.initContainers;
    const [upload] = spec.containers;
    expect(dump?.image).toBe(IMAGES.postgres.ref);
    expect(upload?.image).toBe(IMAGES.rclone.ref);
    const database = k8sDatabaseName(plan, plan.services[0] as never);
    expect(scriptOf(dump)).toContain(`pg_dump -h ${database} -U app --role=app -Fc -f "$t" app`);
    expect(scriptOf(upload)).toContain("rclone rcat 'offsite:shop-prod-backups/backups/'\"$2\"");
    // The record goes last: a copy without one isn't listed.
    const puts = [...scriptOf(upload).matchAll(/put \S+ "\$id"\/(\S+)/g)].map(([, file]) => file);
    expect(puts).toEqual(["db.dump.age", "about.json.age"]);
  });

  it("use the image the cluster's database runs, in the dump and in the record", () => {
    const plan = clusterPlan({ offsite: R2 });
    const image = `postgres:17.99-alpine@sha256:${"ab".repeat(32)}`;
    const job = renderSnapshotJob(plan, "manual", { images: { db: image } }) as K8sObject;
    const { spec } = (job.spec as unknown as JobSpec).template;
    expect(spec.initContainers.at(-1)?.image).toBe(image);
    expect(scriptOf(spec.containers[0])).toContain(image);
    expect(JSON.stringify(job)).not.toContain(IMAGES.postgres.ref);
  });

  it("leave the disk of the node room, which the live database may be on", () => {
    const dump = scriptOf(jobOf(clusterPlan({ offsite: R2 })).template.spec.initContainers[1]);
    const size = dump.indexOf("SELECT pg_database_size('\\''app'\\'') / 1024");
    expect(size).toBeGreaterThan(0);
    expect(dump.indexOf("keep = $2 / 10; if (keep < 1048576) keep = 1048576")).toBeGreaterThan(
      size,
    );
    expect(dump.indexOf("pg_dump")).toBeGreaterThan(dump.indexOf("must stay free beside it"));
    // It may fill later too.
    expect(dump.indexOf("filled up during the dump of db. Free some space")).toBeGreaterThan(
      dump.indexOf("pg_dump"),
    );
  });

  it("stay a day when they end, and a schedule's until three later ones have", () => {
    const plan = clusterPlan({ offsite: R2, every: "daily", release: true });
    expect(jobOf(plan).ttlSecondsAfterFinished).toBe(86_400);
    expect(jobOf(plan, "release").ttlSecondsAfterFinished).toBe(86_400);
    const cron = cronOf(plan);
    expect(cron.jobTemplate.spec).not.toHaveProperty("ttlSecondsAfterFinished");
    expect(cron.failedJobsHistoryLimit).toBe(3);
  });

  it("have a deadline, a lifetime, a wait and the part the database lets in", () => {
    for (const spec of [
      jobOf(clusterPlan({ offsite: R2 })),
      jobOf(clusterPlan({ offsite: R2, release: true }), "release"),
      cronOf(clusterPlan({ offsite: R2, every: "daily" })).jobTemplate.spec,
    ]) {
      expect(spec.activeDeadlineSeconds).toBeGreaterThan(0);
      expect(spec.template.spec.initContainers[0]?.name).toBe("wait-db");
      expect(spec.template.metadata.labels["app.kubernetes.io/component"]).toBe("snapshot");
    }
    const { manifests } = renderKubernetesManifests(clusterPlan({ offsite: R2 }), { image: IMAGE });
    const policy = manifests.find(
      ({ kind, metadata }) => kind === "NetworkPolicy" && metadata.name.includes("db"),
    );
    expect(JSON.stringify(policy)).toContain('"snapshot"');
  });

  it("keep every password and key in a Secret, and give each step only its own", () => {
    for (const offsite of [R2, OWN, SFTP]) {
      const plan = clusterPlan({ offsite, every: "weekly", release: true });
      const { spec } = jobOf(plan).template;
      const [, dump] = spec.initContainers;
      const [upload] = spec.containers;
      const secret = k8sOffsiteSecretName(plan);
      expect(dump?.envFrom).toEqual([
        { secretRef: { name: k8sDatabaseName(plan, plan.services[0] as never) } },
      ]);
      expect(JSON.stringify(dump)).not.toContain(secret);
      expect(upload?.envFrom).toBeUndefined();
      const secrets = (upload?.env ?? []).filter(({ valueFrom }) => valueFrom !== undefined);
      expect(secrets.map(({ valueFrom }) => valueFrom)).toEqual(
        secrets.map(() => ({ secretKeyRef: { name: secret, key: expect.any(String) } })),
      );
      expect(secrets.map(({ name }) => name)).toEqual(
        offsite?.provider === "sftp"
          ? ["RCLONE_CONFIG_OFFSITE_KEY_PEM", "OPSCREW_OFFSITE_RECIPIENT"]
          : [
              "RCLONE_CONFIG_OFFSITE_ENDPOINT",
              "RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID",
              "RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY",
              "OPSCREW_OFFSITE_RECIPIENT",
            ],
      );
      const { files, secretNames } = renderKubernetesManifests(plan, { image: IMAGE });
      expect(secretNames).toContain(secret);
      expect(files.map(({ path }) => path)).toEqual(
        expect.arrayContaining([
          "opscrew/k8s/snapshot-cronjob.yaml",
          "opscrew/k8s/snapshot-job.yaml",
        ]),
      );
    }
  });

  it("check the host key of an SFTP machine as on a server", () => {
    const [upload] = jobOf(clusterPlan({ offsite: SFTP })).template.spec.containers;
    expect(upload?.env).toEqual(
      expect.arrayContaining([
        {
          name: "RCLONE_CONFIG_OFFSITE_HOST_KEYS",
          value: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc",
        },
        { name: "RCLONE_CONFIG_OFFSITE_SHELL_TYPE", value: "none" },
      ]),
    );
  });

  it("meet the restricted Pod Security profile on a read-only disk", () => {
    const { spec } = jobOf(clusterPlan({ offsite: R2 })).template;
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.securityContext).toMatchObject({
      runAsNonRoot: true,
      fsGroup: 65532,
      seccompProfile: { type: "RuntimeDefault" },
    });
    const containers = [...spec.initContainers, ...spec.containers];
    for (const { securityContext, resources } of containers) {
      expect(securityContext).toMatchObject({
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
        readOnlyRootFilesystem: true,
        runAsNonRoot: true,
      });
      expect(resources.limits.memory).toBeDefined();
    }
    // The dump as the database's user, the rest as one that owns nothing.
    expect(containers.map(({ securityContext }) => securityContext.runAsUser)).toEqual([
      65532, 70, 65532,
    ]);
  });

  it("have no more room on the node than the databases' volumes", () => {
    const { spec } = jobOf(clusterPlan({ offsite: R2 })).template;
    expect(spec.volumes).toContainEqual({ name: "snapshot", emptyDir: { sizeLimit: "21Gi" } });
    const [, dump] = spec.initContainers;
    expect(dump?.env).toContainEqual({ name: "ROOM_KB", value: String(20 * 1024 * 1024) });
    expect(scriptOf(dump)).toContain("ulimit -f");
  });

  it("run where the database's image does", () => {
    const { spec } = jobOf(clusterPlan({ offsite: R2, extensions: ["postgis"] })).template;
    expect(spec.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64" });
    expect(jobOf(clusterPlan({ offsite: R2 })).template.spec).not.toHaveProperty("nodeSelector");
  });

  it("delete old copies only where the storage doesn't", () => {
    const upload = (offsite: Snapshots["offsite"]) =>
      scriptOf(jobOf(clusterPlan({ offsite })).template.spec.containers[0]);
    expect(upload(R2)).not.toContain("--min-age");
    expect(upload(OWN)).toContain("rclone delete --min-age 14d 'offsite:copies/shop-prod/backups'");
    expect(upload(SFTP)).toContain("rclone rmdirs");
  });
});

describe("the schedule", () => {
  it("never overlaps itself, and starts late when the cluster was down", () => {
    const spec = cronOf(clusterPlan({ offsite: R2, every: "daily" }));
    expect(spec).toMatchObject({
      schedule: "0 0 * * *",
      timeZone: "Etc/UTC",
      concurrencyPolicy: "Forbid",
      startingDeadlineSeconds: 21_600,
    });
    // An hourly one must be over before the next is due.
    const hourly = cronOf(clusterPlan({ offsite: R2, every: "1h" }));
    expect(hourly.startingDeadlineSeconds).toBe(1800);
    expect(hourly.jobTemplate.spec.activeDeadlineSeconds).toBe(3600);
  });

  it("is at least as often as the plan says", () => {
    expect(
      Object.fromEntries(
        ["1h", "6h", "5h", "24h", "daily", "36h", "72h", "168h", "weekly"].map((every) => [
          every,
          snapshotCron(every),
        ]),
      ),
    ).toEqual({
      "1h": "0 * * * *",
      "6h": "0 */6 * * *",
      "5h": "0 */5 * * *",
      "24h": "0 0 * * *",
      daily: "0 0 * * *",
      "36h": "0 0 * * *",
      "72h": "0 0 */3 * *",
      "168h": "0 0 * * 4",
      weekly: "0 0 * * 4",
    });
  });

  it("is there only when the plan has one", () => {
    expect(renderSnapshotCronJob(clusterPlan({ offsite: R2 }))).toBeUndefined();
    expect(renderSnapshotJob(clusterPlan(), "manual")).toBeUndefined();
    expect(k8sOffsiteSecretName(clusterPlan())).toBeUndefined();
  });
});

describe("the snapshot before a release", () => {
  it("is only in a plan that asks for it", () => {
    expect(releaseTakesKubernetesSnapshot(clusterPlan({ offsite: R2 }))).toBe(false);
    expect(releaseTakesKubernetesSnapshot(clusterPlan({ offsite: R2, release: false }))).toBe(
      false,
    );
    expect(releaseTakesKubernetesSnapshot(clusterPlan({ offsite: R2, release: true }))).toBe(true);
    const without = renderKubernetesManifests(clusterPlan({ offsite: R2 }), { image: IMAGE });
    expect(without.files.map(({ path }) => path)).not.toContain("opscrew/k8s/snapshot-job.yaml");
    expect(without.snapshotJob).toBeUndefined();
  });

  it("comes before the release command in both pipelines, and not in a rollback", () => {
    const o = { offsite: R2, release: true, releaseCommand: "npm run migrate" };
    const github = renderKubernetesWorkflow(clusterPlan(o), {});
    const args = github.content.match(/if \[\[ "\$MODE" != "rollback" \]\]; then\n(.*)\n/)?.[1];
    expect(args).toMatch(/--snapshot-job 'opscrew\/k8s\/snapshot-job\.yaml' --release-job/);

    const gitlab = renderKubernetesGitLabPipeline(clusterPlan({ ...o, gitlab: true }), {
      opscrewVersion: "1.2.3",
    } as never);
    // The snapshot's hour comes on top of the release command's.
    const without = { ...o, release: false, gitlab: true };
    const hours = (content: string) => Number(content.match(/timeout: (\d+) hours/)?.[1]);
    expect(hours(gitlab.content)).toBe(
      hours(renderKubernetesGitLabPipeline(clusterPlan(without), {} as never).content) + 1,
    );
    const jobs = gitlab.content.split("\n").filter((line) => line.includes("k8s ci-deploy"));
    expect(jobs.filter((line) => line.includes("--mode deploy"))).toEqual([
      expect.stringContaining("--snapshot-job"),
    ]);
    expect(jobs.filter((line) => line.includes("--mode rollback"))).toEqual([
      expect.not.stringContaining("--snapshot-job"),
    ]);
  });

  it("runs without a release command too", () => {
    const github = renderKubernetesWorkflow(clusterPlan({ offsite: R2, release: true }), {});
    expect(github.content).toContain("args+=(--snapshot-job 'opscrew/k8s/snapshot-job.yaml')");
  });
});

describe("one run of a snapshot", () => {
  it("has a name of its own and says which version the data is of", () => {
    const plan = clusterPlan({ offsite: R2 });
    const job = renderSnapshotJob(plan, "manual") as K8sObject;
    const one = snapshotJobFor(job, { run: "20270102T101112Z", image: IMAGE });
    expect(one.metadata.name).toBe("shop-snapshot-20270102t101112z");
    expect(JSON.stringify(one)).toContain(
      `{"name":"OPSCREW_SNAPSHOT_VERSION","value":"sha256:${"a".repeat(64)}"}`,
    );
    expect(JSON.stringify(job)).toContain('{"name":"OPSCREW_SNAPSHOT_VERSION","value":""}');
    const unknown = snapshotJobFor(job, { run: "x", image: undefined });
    expect(JSON.stringify(unknown)).toContain('{"name":"OPSCREW_SNAPSHOT_VERSION","value":""}');
  });
});
