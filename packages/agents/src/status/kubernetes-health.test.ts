import type { NamespaceStatusSnapshot } from "@opscrew/connector-kubernetes";
import { firstDeployImage } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { FakeK8sCluster } from "../testing";
import { kubernetesHealth, readKubernetesHealth } from "./kubernetes-health";

const IMAGE = `ghcr.io/acme/jobs@sha256:${"a".repeat(64)}`;

function snapshot(
  over: {
    ready?: number;
    desired?: number;
    image?: string;
    pods?: NamespaceStatusSnapshot["pods"];
    cron?: Partial<NamespaceStatusSnapshot["cronJobs"][number]>;
  } = {},
): NamespaceStatusSnapshot {
  const desired = over.desired ?? 1;
  const ready = over.ready ?? desired;
  return {
    namespace: "jobs-prod",
    app: "jobs",
    environment: "prod",
    deployments: [
      {
        name: "jobs-web",
        generation: 1,
        observedGeneration: 1,
        desiredReplicas: desired,
        readyReplicas: ready,
        updatedReplicas: ready,
        availableReplicas: ready,
        conditions: [],
        containerImages: { web: over.image ?? IMAGE },
      },
    ],
    pods: over.pods ?? [],
    hpas: [],
    cronJobs:
      over.cron === undefined
        ? []
        : [
            {
              name: "jobs-cron-digest",
              schedule: "0 6 * * *",
              suspend: false,
              activeCount: 0,
              ...over.cron,
            },
          ],
    warningEvents: [],
  };
}

describe("the health of an app in a cluster", () => {
  it("is good with every pod ready and the last scheduled run succeeded", () => {
    const health = kubernetesHealth(
      snapshot({
        cron: {
          lastScheduleTime: "2026-12-30T06:00:00Z",
          lastSuccessfulTime: "2026-12-30T06:00:09Z",
        },
      }),
    );
    expect(health.problems).toEqual([]);
    expect(health.facts).toEqual([
      "jobs-web: 1 of 1 pod ready",
      "jobs-cron-digest: last run succeeded at 2026-12-30T06:00:09Z",
    ]);
  });

  it("says why pods aren't ready", () => {
    const { problems } = kubernetesHealth(
      snapshot({
        ready: 0,
        pods: [
          {
            name: "jobs-web-5d9-x",
            phase: "Running",
            ready: false,
            restarts: 4,
            waitingReasons: ["CrashLoopBackOff"],
            terminatedReasons: [{ container: "web", reason: "OOMKilled", exitCode: 137 }],
          },
        ],
      }),
    );
    expect(problems).toEqual(["jobs-web: 0 of 1 pod ready (CrashLoopBackOff, OOMKilled)."]);
  });

  it("reports a failed last run, not one that still runs, never ran or is suspended", () => {
    const failed = { lastScheduleTime: "2026-12-30T06:00:00Z" };
    const earlier = { ...failed, lastSuccessfulTime: "2026-12-29T06:00:09Z" };
    expect(kubernetesHealth(snapshot({ cron: failed })).problems).toHaveLength(1);
    expect(kubernetesHealth(snapshot({ cron: earlier })).problems[0]).toContain("2026-12-29");
    for (const cron of [{ ...earlier, activeCount: 1 }, {}, { ...earlier, suspend: true }]) {
      expect(kubernetesHealth(snapshot({ cron })).problems).toEqual([]);
    }
  });

  it("reports an app with no Deployment, or none of its pods wanted", () => {
    expect(kubernetesHealth({ ...snapshot(), deployments: [] }).problems).toHaveLength(1);
    expect(kubernetesHealth(snapshot({ desired: 0 })).problems).toEqual([
      "jobs-web is scaled to no pods.",
    ]);
  });

  it("finds nothing wrong while the first image is awaited", () => {
    const health = kubernetesHealth(
      snapshot({ ready: 0, image: firstDeployImage("ghcr.io/acme/jobs") }),
    );
    expect(health).toMatchObject({ awaitingFirstDeploy: true, problems: [] });
  });
});

describe("the health of a database in the cluster", () => {
  const database = {
    database: "db",
    name: "jobs-db-db",
    state: "problem" as const,
    node: "node-1",
    problem: { text: "its node doesn't answer", detail: "node node-1", hint: "Look at it." },
  };

  it("is a problem of the app's, without the cluster's own words", () => {
    const { problems } = kubernetesHealth({ ...snapshot(), databases: [database] });
    expect(problems).toEqual(["The database db needs a look: its node doesn't answer."]);
  });

  it("is judged before the app's first deploy too", () => {
    const image = firstDeployImage("ghcr.io/acme/jobs");
    const waiting = { ...snapshot({ ready: 0, image }), databases: [database] };
    expect(kubernetesHealth(waiting)).toMatchObject({
      awaitingFirstDeploy: true,
      problems: [expect.stringContaining("The database db")],
    });
  });

  it("is good when it is ready, and a kept volume is no problem", () => {
    const { facts, problems } = kubernetesHealth({
      ...snapshot(),
      databases: [
        { database: "db", name: "jobs-db-db", state: "ready" },
        { database: "old", name: "jobs-old-db", state: "kept" },
      ],
    });
    expect(problems).toEqual([]);
    expect(facts).toEqual(["The database db is ready", "jobs-web: 1 of 1 pod ready"]);
  });
});

describe("what the scheduled check reads", () => {
  const app = { namespace: "jobs-prod", app: "jobs", environment: "prod", databases: [] };
  const deployment = (readyReplicas: number) => ({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: "jobs-web",
      namespace: "jobs-prod",
      generation: 1,
      labels: { "opscrew.dev/app": "jobs", "opscrew.dev/env": "prod" },
    },
    spec: {
      replicas: 1,
      template: { spec: { containers: [{ name: "web", image: IMAGE }] } },
    },
    status: { observedGeneration: 1, updatedReplicas: 1, readyReplicas },
  });

  it("looks again while a rollout is under way", async () => {
    const cluster = new FakeK8sCluster({ namespace: "jobs-prod", liveObjects: [deployment(0)] });
    const waits: number[] = [];
    const health = await readKubernetesHealth(cluster.createClient(), app, {
      sleep: async (ms) => {
        waits.push(ms);
        if (waits.length === 2) cluster.put(deployment(1));
      },
    });
    expect(health.problems).toEqual([]);
    expect(waits).toEqual([30_000, 30_000]);
  });

  it("misses a database of the plan that is gone, or that the login may not see", async () => {
    const problems = async (denied: boolean) => {
      const cluster = new FakeK8sCluster({
        namespace: "jobs-prod",
        liveObjects: [deployment(1)],
      });
      cluster.answer = ({ path }) =>
        denied && path.endsWith("/statefulsets")
          ? { status: 403, headers: {}, body: JSON.stringify({ message: "forbidden" }) }
          : undefined;
      const wait = { sleep: async () => undefined };
      const asked = { ...app, databases: ["db"] };
      return (await readKubernetesHealth(cluster.createClient(), asked, wait)).problems;
    };
    expect(await problems(false)).toEqual([
      'The database db isn\'t in the namespace "jobs-prod". `opscrew provision` starts it.',
    ]);
    expect(await problems(true)).toEqual([
      expect.stringContaining("OpsCrew's login may not see the database db"),
    ]);
  });

  it("says what is wrong after two minutes, and passes on a cluster that never answers", async () => {
    const cluster = new FakeK8sCluster({ namespace: "jobs-prod", liveObjects: [deployment(0)] });
    let waited = 0;
    const wait = {
      sleep: async (ms: number) => {
        waited += ms;
      },
    };
    const { problems } = await readKubernetesHealth(cluster.createClient(), app, wait);
    expect(problems).toEqual([expect.stringMatching(/^jobs-web: 0 of 1 pod ready/)]);
    expect(waited).toBe(120_000);
    const client = {
      ...cluster.createClient(),
      listResources: async () => {
        throw new Error("no answer");
      },
    };
    await expect(readKubernetesHealth(client, app, wait)).rejects.toThrow("no answer");
  });

  it("repeats only Kubernetes' own reason words", () => {
    const { problems } = kubernetesHealth(
      snapshot({
        ready: 0,
        pods: [
          {
            name: "jobs-web-5d9-x",
            phase: "Pending",
            ready: false,
            restarts: 0,
            waitingReasons: ["ImagePullBackOff", "a text of the app's"],
            terminatedReasons: [],
          },
        ],
      }),
    );
    expect(problems).toEqual(["jobs-web: 0 of 1 pod ready (ImagePullBackOff)."]);
  });
});
