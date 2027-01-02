/**
 * Restore drills on a schedule in a real k3s (feature 125, T12510), in a namespace that enforces the
 * restricted Pod Security profile: once in a cluster that enforces network policies, and once in one
 * that takes them and does nothing with them. A run is the three CronJobs' Jobs for the same minute, as
 * the cluster makes them when they are due.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import {
  type DrillRecord,
  drillRecordsIn,
  IMAGES,
  k8sDrillGuards,
  k8sHoldName,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { resolveK8sClient } from "../provision/kubernetes";
import { clusterDrillStatus } from "../status/kubernetes-drill";
import { AppInK3s, KEY, NAMESPACE, refusal } from "./__fixtures__/k3s-app";
import { fakeRuns } from "./__fixtures__/world";
import { aboutOf } from "./store";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the scheduled drills in a cluster: ${SKIP}.`);

const PARTS = ["dump", "load", "control"] as const;
type Part = (typeof PARTS)[number];
interface PodSpec {
  initContainers: { name: string; command: string[] }[];
  containers: { name: string; command: string[] }[];
  volumes: Record<string, unknown>[];
}
interface JobSpec {
  template: { spec: PodSpec };
}
const nameOf = (part: Part, due: number) => `shop-drill-${part}-${due}`;

/** The app's cluster with the schedule in it, and its runs. */
class Scheduled {
  private last = 0;
  readonly plan: DeployPlan;
  constructor(readonly app: AppInK3s) {
    this.plan = DeployPlanSchema.parse({
      ...app.plan,
      snapshots: { ...app.plan.snapshots, drills: { schedule: "weekly" } },
    });
  }

  static async start(options: Parameters<typeof AppInK3s.start>[0] = {}): Promise<Scheduled> {
    const made = new Scheduled(await AppInK3s.start(options));
    await writeArtifact("plan", made.app.deps.paths.files.plan, made.plan);
    await made.app.provision(made.plan);
    return made;
  }

  /** The minute of the next run: none has an earlier one's. */
  async next(): Promise<number> {
    await until("the next minute", () => Math.floor(Date.now() / 60_000) > this.last);
    this.last = Math.floor(Date.now() / 60_000);
    return this.last;
  }

  /** Makes the Job of `part` for the minute `due`, `changed` from what its CronJob says. */
  make(part: Part, due: number, changed: (spec: JobSpec) => void = () => undefined): void {
    const cron = this.app.cluster.json<{
      spec: { jobTemplate: { metadata: object; spec: JobSpec } };
    }>(["get", "cronjob", `shop-drill-${part}`, "-n", NAMESPACE]);
    const { metadata, spec } = cron.spec.jobTemplate;
    changed(spec);
    this.app.cluster.kubectl(
      ["create", "-f", "-"],
      JSON.stringify({
        apiVersion: "batch/v1",
        kind: "Job",
        metadata: { ...metadata, name: nameOf(part, due), namespace: NAMESPACE },
        spec,
      }),
    );
  }

  async run(changed?: (spec: JobSpec) => void): Promise<DrillRecord> {
    const due = await this.next();
    this.make("dump", due, changed);
    this.make("load", due);
    this.make("control", due);
    return this.ended(due);
  }

  private done(name: string): boolean {
    const { status } = this.app.cluster.json<K8sResource>(["get", "job", name, "-n", NAMESPACE]);
    const { conditions = [] } = (status ?? {}) as {
      conditions?: { type: string; status: string }[];
    };
    return conditions.some(
      ({ type, status }) => ["Complete", "Failed"].includes(type) && status === "True",
    );
  }

  /** What the run of the minute `due` says once it is over, when nothing of it runs any more. */
  async ended(due: number, parts: readonly Part[] = PARTS): Promise<DrillRecord> {
    for (const part of parts) {
      await until(`the end of ${part}`, () => this.done(nameOf(part, due)), 8 * MINUTES);
    }
    const [guard] = k8sDrillGuards(this.plan).guards;
    const log = this.logOf("dump", due, guard?.container);
    const [record] = drillRecordsIn(log);
    if (record === undefined) {
      const before = ["begin", "dump-db", "upload"].map((name) => this.logOf("dump", due, name));
      throw new Error(`no record in: ${[...before, log].join("\n")}`);
    }
    return record;
  }

  logOf(part: Part, due: number, container = "--all-containers"): string {
    return this.app.cluster.kubectl([
      ...["logs", `job/${nameOf(part, due)}`, "-n", NAMESPACE],
      ...(container.startsWith("--") ? [container] : ["-c", container]),
    ]);
  }

  exec(part: Part, due: number, container: string, script: string): string {
    return this.app.cluster.kubectl([
      ...["exec", "-n", NAMESPACE, `job/${nameOf(part, due)}`, "-c", container, "--"],
      ...["sh", "-c", script],
    ]);
  }

  /** What `script` says of the scratch volume, in a pod of its own. */
  async onVolume(script: string): Promise<string> {
    const { cluster } = this.app;
    const [claim] = this.app.owned("pvc", ["drill-schedule"]).map((name) => name.split(" ")[1]);
    const pod = {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: "look", namespace: NAMESPACE },
      spec: {
        restartPolicy: "Never",
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 70,
          runAsGroup: 65532,
          fsGroup: 65532,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "look",
            image: IMAGES.postgres.ref,
            command: ["sh", "-c", script],
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            volumeMounts: [{ name: "drill", mountPath: "/drill" }],
          },
        ],
        volumes: [{ name: "drill", persistentVolumeClaim: { claimName: claim } }],
      },
    };
    cluster.kubectl(["create", "-f", "-"], JSON.stringify(pod));
    await until("the look", () =>
      ["Succeeded", "Failed"].includes(
        cluster.kubectl([
          ...["get", "pod", "look", "-n", NAMESPACE, "-o", "jsonpath={.status.phase}"],
        ]),
      ),
    );
    const said = cluster.kubectl(["logs", "look", "-n", NAMESPACE]);
    cluster.kubectl(["delete", "pod", "look", "-n", NAMESPACE, "--now"]);
    return said.trim();
  }

  /** The dumps and the databases' folders on the scratch volume. */
  data = () =>
    this.onVolume(
      'cd /drill && find . -name "*.dump" -o -name PG_VERSION | head; ls | grep -vx -e run -e proof -e lost+found || true',
    );

  async status() {
    const { deps } = this.app;
    const { client } = await resolveK8sClient(deps, this.plan);
    return clusterDrillStatus({ deps, plan: this.plan, environment: "prod", flags: "" }, client);
  }
}

/** Changes the script of the container `name`. */
const script = (spec: JobSpec, name: string, change: (script: string) => string) => {
  const { initContainers, containers } = spec.template.spec;
  const command = [...initContainers, ...containers].find((one) => one.name === name)?.command;
  const before = command?.[2];
  if (command === undefined || before === undefined) throw new Error(`no ${name}`);
  command[2] = change(before);
  if (command[2] === before) throw new Error(`${name} is as it was`);
};

describe.skipIf(SKIP !== undefined)("scheduled drills where network policies are enforced", () => {
  let cluster: Scheduled;
  beforeAll(async () => {
    cluster = await Scheduled.start();
  }, 15 * MINUTES);
  afterAll(() => cluster?.app.cluster.remove());

  it(
    "load a snapshot of their own into a server that reaches nothing, and delete it",
    async () => {
      const { app } = cluster;
      const before = app.objects();
      const record = await cluster.run();
      expect(record).toMatchObject({
        kind: "scheduled",
        result: "healthy",
        parts: [{ name: "db" }],
        tables: [{ service: "db", count: 1 }],
        removal: "removed",
        cleaned: false,
      });
      expect(await cluster.data()).toBe("");
      // The snapshot it loaded is a whole one in the bucket, which only the age key opens.
      const added = app
        .objects()
        .split("\n")
        .filter((line) => !before.split("\n").includes(line));
      expect(added).toEqual([`./${record.id}/about.json.age`, `./${record.id}/db.dump.age`]);
      const about = aboutOf((await app.opened(`${record.id}/about.json.age`)).toString());
      expect(about).toMatchObject({ id: record.id, kind: "scheduled" });
      expect((await app.opened(`${record.id}/db.dump.age`)).length).toBe(record.parts[0]?.size);
      const { lines, warnings } = await cluster.status();
      expect(warnings).toEqual([]);
      expect(lines[0]).toContain("the dump restored with 1 table");
      expect(app.asApp("select count(*) from orders")).toBe("20000");
    },
    15 * MINUTES,
  );

  it(
    "show the pod with the network no data, and follow no link it leaves",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due);
      cluster.make("control", due);
      const there = () =>
        cluster.exec("control", due, "control", `ls /proof/${due}`).split("\n").includes("copies");
      await until("the dump", there, 5 * MINUTES);
      // The dump is on the volume by now, and the pod beside it sees one folder with one address.
      const look = (shell: string) => cluster.exec("control", due, "control", shell);
      expect(look("ls /proof")).toBe(String(due));
      expect(look(`cat /proof/${due}/copies`)).toMatch(/^[0-9a-f.:]+ 8333$/);
      expect(look("ls -d /drill 2> /dev/null; find / -name '*.dump' 2> /dev/null || true")).toBe(
        "",
      );
      expect(look("ls /var/run/secrets 2> /dev/null || true")).toBe("");
      expect(look("env")).not.toMatch(/PASSWORD|ACCESS_KEY|RECIPIENT/);
      // It may leave a link there: nothing opens the file it names.
      look(`cd /proof/${due} && ln -s /drill/run/db.dump ask-1 && ln -s /drill/run/db.dump said`);
      cluster.make("load", due);
      const record = await cluster.ended(due);
      expect(record).toMatchObject({ result: "failed", tables: [], removal: "removed" });
      expect(cluster.logOf("load", due, "cut-off")).not.toContain("PGDMP");
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "say that a dump doesn't load, and delete it",
    async () => {
      const record = await cluster.run((spec) =>
        script(spec, "upload", (text) =>
          [
            'f=/drill/run/db.dump; s=$(wc -c < "$f"); head -c $((s / 2)) "$f" > /tmp/half && cat /tmp/half > "$f"',
            text,
          ].join("\n"),
        ),
      );
      expect(record).toMatchObject({ result: "not-restored", reason: "db", removal: "removed" });
      expect(await cluster.data()).toBe("");
      const { warnings } = await cluster.status();
      expect(warnings).toEqual([expect.stringContaining("the dump did not restore")]);
    },
    15 * MINUTES,
  );

  it(
    "say that the scratch volume is full",
    async () => {
      const record = await cluster.run((spec) => {
        const { volumes } = spec.template.spec;
        const at = volumes.findIndex(({ name }) => name === "drill");
        volumes[at] = { name: "drill", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } };
      });
      expect(record).toMatchObject({ result: "failed", reason: "disk", removal: "removed" });
    },
    15 * MINUTES,
  );

  it(
    "end by themselves when the pod that loads never starts, and say so",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due, (spec) =>
        // Half an hour is long for a test.
        script(spec, "drill-db", (text) => text.replace("* 60 + 1800))", "* 60 + 150))")),
      );
      const record = await cluster.ended(due, ["dump"]);
      expect(record).toMatchObject({ result: "failed", reason: "alone", removal: "removed" });
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "first clear what one left whose node went away",
    async () => {
      await cluster.onVolume(
        "cd /drill && mkdir -p run && echo left > run/db.dump && ls run/db.dump",
      );
      const record = await cluster.run();
      expect(record).toMatchObject({ result: "healthy", cleaned: true, removal: "removed" });
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "delete the data when the cluster stops them",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due);
      await until(
        "the dump",
        () =>
          cluster.app.cluster
            .kubectl([
              ...["get", "pod", "-n", NAMESPACE, "-l", `job-name=${nameOf("dump", due)}`],
              ...["-o", "jsonpath={.items[*].status.phase}"],
            ])
            .includes("Running"),
        5 * MINUTES,
      );
      expect(cluster.exec("dump", due, "drill-db", "ls /drill/run")).toContain("db.dump");
      cluster.app.cluster.kubectl([
        ...["delete", "job", nameOf("dump", due), "-n", NAMESPACE, "--cascade=foreground"],
      ]);
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "run beside no snapshot and not while a restore holds the app",
    async () => {
      const { app } = cluster;
      const due = await cluster.next();
      cluster.make("dump", due);
      const beside = await refusal(takeSnapshot(app.deps, { services: { github: fakeRuns() } }));
      expect(beside).toContain("A scheduled restore drill runs in namespace");
      cluster.make("load", due);
      cluster.make("control", due);
      expect(await cluster.ended(due)).toMatchObject({ result: "healthy" });

      const hold = k8sHoldName(cluster.plan);
      app.cluster.kubectl([
        ...["create", "configmap", hold, "-n", NAMESPACE, "--from-literal=held=a restore"],
      ]);
      const before = app.objects();
      expect(await cluster.run()).toMatchObject({
        result: "skipped",
        reason: "locked",
        removal: "removed",
      });
      expect(app.objects()).toBe(before);
      app.cluster.kubectl(["delete", "configmap", hold, "-n", NAMESPACE]);

      // A snapshot of the schedule that runs keeps the drill's pod waiting.
      const other = structuredClone(
        app.cluster.json<{ items: K8sResource[] }>([
          ...["get", "cronjob", "-n", NAMESPACE, "-l", "opscrew.dev/component=snapshot"],
        ]).items[0],
      ) as unknown as { spec: { jobTemplate: { metadata: object; spec: JobSpec } } };
      const { metadata, spec } = other.spec.jobTemplate;
      for (const one of spec.template.spec.initContainers) one.command = ["true"];
      for (const one of spec.template.spec.containers) one.command = ["sleep", "20"];
      app.cluster.kubectl(
        ["create", "-f", "-"],
        JSON.stringify({
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { ...metadata, name: "shop-snapshot-other", namespace: NAMESPACE },
          spec,
        }),
      );
      const waits = await cluster.next();
      cluster.make("dump", waits);
      const phaseOf = (job: string) =>
        app.cluster.kubectl([
          ...["get", "pod", "-n", NAMESPACE, "-l", `job-name=${job}`],
          ...["-o", "jsonpath={.items[*].status.phase}"],
        ]);
      if (!["Succeeded", ""].includes(phaseOf("shop-snapshot-other"))) {
        expect(phaseOf(nameOf("dump", waits))).toMatch(/^(Pending)?$/);
      }
      await until("the other to end", () => phaseOf("shop-snapshot-other") === "Succeeded");
      cluster.make("load", waits);
      cluster.make("control", waits);
      expect(await cluster.ended(waits)).toMatchObject({ result: "healthy" });
    },
    20 * MINUTES,
  );

  it(
    "leave no password or key in what they say, and go with the plan's schedule",
    async () => {
      const { app } = cluster;
      const logs = app.cluster.kubectl([
        ...["logs", "-n", NAMESPACE, "--all-containers", "--tail=-1", "--prefix"],
        ...["-l", "app.kubernetes.io/component in (drill-dump,drill-load,drill-control)"],
      ]);
      const { data } = app.cluster.json<{ data: Record<string, string> }>([
        ...["get", "secret", "shop-db-db", "-n", NAMESPACE],
      ]);
      const passwords = Object.values(data).map((value) => Buffer.from(value, "base64").toString());
      for (const value of [...passwords, KEY.id, KEY.secret]) expect(logs).not.toContain(value);

      await writeArtifact("plan", app.deps.paths.files.plan, app.plan);
      await app.provision(app.plan);
      await until(
        "the schedule to go",
        () =>
          app.owned("cronjob,job,pod,pvc,networkpolicy", [
            ...["drill-schedule", "drill-dump", "drill-load", "drill-control"],
          ]).length === 0,
        3 * MINUTES,
      );
      expect(app.asApp("select count(*) from orders")).toBe("20000");
    },
    15 * MINUTES,
  );
});

describe.skipIf(SKIP !== undefined)("scheduled drills where no network policy is enforced", () => {
  let cluster: Scheduled;
  beforeAll(async () => {
    cluster = await Scheduled.start({ enforcesPolicies: false });
  }, 15 * MINUTES);
  afterAll(() => cluster?.app.cluster.remove());

  it(
    "end before they open the data, delete it, and say why",
    async () => {
      const record = await cluster.run();
      expect(record).toMatchObject({
        result: "failed",
        reason: "network",
        tables: [],
        removal: "removed",
      });
      expect(await cluster.data()).toBe("");
      expect(await cluster.onVolume("ls /drill/run")).not.toContain("db.began");
      const { warnings } = await cluster.status();
      expect(warnings).toEqual([
        expect.stringContaining("failed: the copy's network was not cut off"),
      ]);
    },
    15 * MINUTES,
  );
});
