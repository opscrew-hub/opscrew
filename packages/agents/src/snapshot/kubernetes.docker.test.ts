/**
 * The snapshots of a database in a real k3s (feature 125, T12503), in a namespace that enforces the
 * restricted Pod Security profile. The bucket is rclone's own S3 server in another namespace, whose
 * address only the Secret has. Both of its copies' forms are read by the code a server's restore uses.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { fakeSecret } from "@opscrew/core/testing";
import { partRestore, renderSnapshotJob, snapshotParts } from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { resolveK8sClient } from "../provision/kubernetes";
import { kubernetesStatusReport } from "../status/kubernetes";
import { APP, AppInK3s, KEY, NAMESPACE, POD, refusal } from "./__fixtures__/k3s-app";
import { fakeRuns } from "./__fixtures__/world";
import { snapshotBeforeClusterRelease } from "./kubernetes";
import { aboutOf } from "./store";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the snapshots in a Kubernetes cluster: ${SKIP}.`);

describe.skipIf(SKIP !== undefined)("the snapshots of a database in a real cluster", () => {
  let app: AppInK3s;
  const take = () => takeSnapshot(app.deps, { services: { github: fakeRuns() } });
  const jobs = () =>
    app.cluster.json<{ items: K8sResource[] }>([
      ...["get", "jobs", "-n", NAMESPACE, "-l", "app.kubernetes.io/component=snapshot"],
    ]).items;
  const offsiteSecret = (values: Record<string, string>) =>
    app.cluster.kubectl([
      ...["patch", "secret", "shop-offsite", "-n", NAMESPACE, "--type=merge", "-p"],
      JSON.stringify({ stringData: values }),
    ]);

  beforeAll(async () => {
    app = await AppInK3s.start();
  }, 15 * MINUTES);
  afterAll(() => app?.cluster.remove());

  it(
    "takes one that the restore of a server puts back",
    async () => {
      const taken = await take();
      expect(taken.services).toMatchObject([{ name: "db", state: "copied" }]);
      expect(app.objects().split("\n")).toEqual([
        `./${taken.id}/about.json.age`,
        `./${taken.id}/db.dump.age`,
      ]);
      const about = aboutOf((await app.opened(`${taken.id}/about.json.age`)).toString());
      const dump = await app.opened(`${taken.id}/db.dump.age`);
      expect(about).toMatchObject({
        id: taken.id,
        kind: "manual",
        version: APP.split("@")[1],
        services: [{ name: "db", file: "db.dump", size: dump.length, image: APP }],
      });

      app.asApp("delete from orders");
      const [part] = snapshotParts(app.plan);
      if (part === undefined) throw new Error("the plan has nothing to copy");
      // The database's own container lets in no connection to its Service's name.
      const { load } = partRestore({ ...part, name: "127.0.0.1" });
      app.cluster.kubectl(
        [
          ...["exec", "-i", "-n", NAMESPACE, POD, "-c", "setup", "--", "sh", "-c"],
          `base64 -d > /tmp/db.dump && { ${load?.("/tmp/db.dump")}; }; code=$?; rm -f /tmp/db.dump; exit $code`,
        ],
        dump.toString("base64"),
      );
      await until("the rows", () => app.asApp("select count(*) from orders") === "20000");
      // The app's own login still works on them, and is no owner.
      expect(app.asApp("select tableowner from pg_tables where tablename = 'orders'")).toBe(
        "app_owner",
      );
    },
    15 * MINUTES,
  );

  it(
    "leaves no password or key in the Job or its log",
    () => {
      const [job] = jobs();
      const log = app.cluster.kubectl([
        ...["logs", `job/${job?.metadata.name}`, "-n", NAMESPACE, "--all-containers"],
      ]);
      const { data } = app.cluster.json<{ data: Record<string, string> }>([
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
      const before = app.objects();
      offsiteSecret({
        OPSCREW_OFFSITE_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key", "another"),
      });
      const said = await refusal(take()).finally(() =>
        offsiteSecret({ OPSCREW_OFFSITE_SECRET_ACCESS_KEY: KEY.secret }),
      );
      expect(said).toContain("the copy of db could not be written to your bucket theirs");
      expect(said).toContain("opscrew provision --rotate-storage-key");
      expect(app.objects()).toBe(before);
    },
    10 * MINUTES,
  );

  it(
    "starts none beside another one",
    async () => {
      const job = structuredClone(renderSnapshotJob(app.plan, "manual")) as unknown as {
        metadata: { name: string };
        spec: { template: { spec: { initContainers?: unknown; containers: object[] } } };
      };
      job.metadata.name = "shop-snapshot-earlier";
      const pod = job.spec.template.spec;
      delete pod.initContainers;
      Object.assign(pod.containers[0] ?? {}, { command: ["sleep", "600"] });
      app.cluster.kubectl(["apply", "-f", "-"], JSON.stringify(job));
      const count = jobs().length;
      expect(await refusal(take())).toContain(
        'is being taken in namespace "shop-prod" (Job "shop-snapshot-earlier")',
      );
      expect(jobs()).toHaveLength(count);
      app.cluster.kubectl(["delete", "job", "shop-snapshot-earlier", "-n", NAMESPACE, "--now"]);
    },
    10 * MINUTES,
  );

  it.each([
    ["the dump is bigger than its limit", "8", undefined, "", "the dump of db doesn't fit"],
    [
      "it would leave the node's disk too little room",
      undefined,
      { medium: "Memory", sizeLimit: "512Mi" },
      "",
      "1 GiB and 10% of the disk must stay free",
    ],
    [
      "the disk fills halfway",
      undefined,
      { medium: "Memory", sizeLimit: "256Ki" },
      // Plenty free when it is asked first, and none once the dump is there.
      `df() { if [ -f /snapshot/db.dump ]; then command df "$@"; else echo "disk 99999999 0 99999999 0% /"; fi; }\n`,
      "filled up during the dump of db. Free some space there",
    ],
  ])(
    "stops a release before it when %s, with the reason",
    async (when, room, emptyDir, first, reason) => {
      const before = app.objects();
      const job = structuredClone(
        renderSnapshotJob(app.plan, "release"),
      ) as unknown as K8sResource & {
        spec: {
          template: {
            spec: {
              initContainers: {
                name: string;
                command: string[];
                env?: { name: string; value?: string }[];
              }[];
              volumes: { name: string; emptyDir?: object }[];
            };
          };
        };
      };
      const { initContainers, volumes } = job.spec.template.spec;
      for (const limit of initContainers.flatMap(({ env = [] }) => env)) {
        if (limit.name === "ROOM_KB" && room !== undefined) limit.value = room;
      }
      for (const { name, command } of initContainers) {
        if (name === "dump-db") command[2] = `${first}${command[2]}`;
      }
      for (const volume of volumes) {
        if (volume.name === "snapshot" && emptyDir !== undefined) volume.emptyDir = emptyDir;
      }
      const { client } = await resolveK8sClient(app.deps, app.plan);
      const release = snapshotBeforeClusterRelease(client, {
        namespace: NAMESPACE,
        job,
        image: APP.replace(/[0-9a-f]{64}$/, String(when.length % 10).repeat(64)),
        previous: APP,
        again: "deploy again",
        say: () => undefined,
      });
      const said = await refusal(release);
      expect(said).toContain(reason);
      expect(said).toContain("set deploy.snapshots to false");
      expect(app.objects()).toBe(before);
    },
    10 * MINUTES,
  );

  it(
    "takes the schedule's too, and status says the newest and the one that failed before it",
    async () => {
      const report = async () =>
        (await kubernetesStatusReport(app.deps, app.plan)).lines.join("\n");
      expect(await report()).toContain("Warning: a snapshot failed at");
      app.cluster.kubectl([
        ...["create", "job", "by-schedule", "-n", NAMESPACE, "--from=cronjob/shop-snapshot"],
      ]);
      app.cluster.kubectl([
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
