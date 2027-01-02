/**
 * The scheduled restore drills of an app in a real k3s (feature 125, T12510). A run is the three CronJobs'
 * Jobs for the same minute, as the cluster makes them when they are due. Tests only.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { type DrillRecord, drillRecordsIn, IMAGES, k8sDrillGuards } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { MINUTES, until } from "../../provision/__fixtures__/k3s";
import { resolveK8sClient } from "../../provision/kubernetes";
import { clusterDrillStatus } from "../../status/kubernetes-drill";
import { AppInK3s, NAMESPACE } from "./k3s-app";

const PARTS = ["dump", "load", "control"] as const;
type Part = (typeof PARTS)[number];
interface PodSpec {
  terminationGracePeriodSeconds?: number;
  initContainers: { name: string; command: string[] }[];
  containers: { name: string; command: string[] }[];
  volumes: Record<string, unknown>[];
}
export interface JobSpec {
  template: { spec: PodSpec };
}
export const nameOf = (part: Part, due: number) => `shop-drill-${part}-${due}`;

/** The app's cluster with the schedule in it, and its runs. */
export class Scheduled {
  private last = 0;
  readonly plan: DeployPlan;
  constructor(readonly app: AppInK3s) {
    this.plan = DeployPlanSchema.parse({
      ...app.plan,
      snapshots: { ...app.plan.snapshots, drills: { schedule: "weekly" } },
    });
  }

  static async start(options: Parameters<typeof AppInK3s.start>[0] = {}): Promise<Scheduled> {
    return Scheduled.on(await AppInK3s.start(options));
  }

  /** Puts the schedule into `app`'s cluster. */
  static async on(app: AppInK3s): Promise<Scheduled> {
    const made = new Scheduled(app);
    await writeArtifact("plan", app.deps.paths.files.plan, made.plan);
    await app.provision(made.plan);
    return made;
  }

  /** Takes it out again, and waits until nothing of it is left. */
  async remove(): Promise<void> {
    const { app } = this;
    await writeArtifact("plan", app.deps.paths.files.plan, app.plan);
    await app.provision(app.plan);
    const components = ["drill-schedule", ...PARTS.map((part) => `drill-${part}`)];
    await until(
      "the schedule to go",
      () => app.owned("cronjob,job,pod,pvc,networkpolicy", components).length === 0,
      3 * MINUTES,
    );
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
      metadata: { name: string; uid: string };
      spec: { jobTemplate: { metadata: object; spec: JobSpec } };
    }>(["get", "cronjob", `shop-drill-${part}`, "-n", NAMESPACE]);
    const { metadata, spec } = cron.spec.jobTemplate;
    changed(spec);
    this.app.cluster.kubectl(
      ["create", "-f", "-"],
      JSON.stringify({
        apiVersion: "batch/v1",
        kind: "Job",
        metadata: {
          ...metadata,
          name: nameOf(part, due),
          namespace: NAMESPACE,
          ownerReferences: [
            {
              apiVersion: "batch/v1",
              kind: "CronJob",
              name: cron.metadata.name,
              uid: cron.metadata.uid,
              controller: true,
            },
          ],
        },
        spec,
      }),
    );
  }

  async run(
    changed?: (spec: JobSpec) => void,
    load?: (spec: JobSpec) => void,
  ): Promise<DrillRecord> {
    return this.ended(await this.begin(changed, load));
  }

  /** Makes a run's three Jobs, its dump's and its load's changed, and returns its minute. */
  async begin(
    changed?: (spec: JobSpec) => void,
    load?: (spec: JobSpec) => void,
  ): Promise<number> {
    const due = await this.next();
    this.make("dump", due, changed);
    this.make("load", due, load);
    this.make("control", due);
    return due;
  }

  /** Whether the Job `name` has ended. */
  done(name: string): boolean {
    const { status } = this.app.cluster.json<K8sResource>(["get", "job", name, "-n", NAMESPACE]);
    const { conditions = [] } = (status ?? {}) as {
      conditions?: { type: string; status: string }[];
    };
    return conditions.some(
      ({ type, status }) => ["Complete", "Failed"].includes(type) && status === "True",
    );
  }

  /** What the run of the minute `due` says of the first database, as {@link records} does. */
  async ended(due: number, parts?: readonly Part[]): Promise<DrillRecord> {
    const [record] = await this.records(due, parts);
    if (record === undefined) throw new Error("The plan has no database.");
    return record;
  }

  /** What the run of the minute `due` says of each database once it is over and nothing of it runs. */
  async records(due: number, parts: readonly Part[] = PARTS): Promise<DrillRecord[]> {
    for (const part of parts) {
      await until(`the end of ${part}`, () => this.done(nameOf(part, due)), 8 * MINUTES);
    }
    return k8sDrillGuards(this.plan).guards.map(({ container }) => {
      const log = this.logOf("dump", due, container);
      const [record] = drillRecordsIn(log);
      if (record === undefined) throw new Error(`no record in: ${this.logOf("dump", due)}`);
      return record;
    });
  }

  /** The pod of `part`, and whether its work has begun after every step before it. */
  podOf(part: Part, due: number): { name: string; loading: boolean } | undefined {
    const { items } = this.app.cluster.json<{ items: K8sResource[] }>([
      ...["get", "pod", "-n", NAMESPACE, "-l", `job-name=${nameOf(part, due)}`],
    ]);
    const [pod] = items;
    if (pod === undefined) return undefined;
    const { containerStatuses = [] } = (pod.status ?? {}) as {
      containerStatuses?: { state?: { running?: object } }[];
    };
    return {
      name: pod.metadata.name,
      loading: containerStatuses.some(({ state }) => state?.running !== undefined),
    };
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

  /** What is left of the data on the scratch volume: the databases' folders, and any dump. */
  data = () =>
    this.onVolume(
      'cd /drill && find . -mindepth 2 -maxdepth 2 ! -path "./run/*" ! -path "./proof/*" 2> /dev/null; find run -type f "(" -size +8k -o -name "*.dump" ")" 2> /dev/null | head; true',
    );

  async status() {
    const { deps } = this.app;
    const { client } = await resolveK8sClient(deps, this.plan);
    return clusterDrillStatus({ deps, plan: this.plan, environment: "prod", flags: "" }, client);
  }
}
