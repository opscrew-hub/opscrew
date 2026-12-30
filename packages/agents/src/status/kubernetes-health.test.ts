import type { NamespaceStatusSnapshot } from "@opscrew/connector-kubernetes";
import { firstDeployImage } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { kubernetesHealth } from "./kubernetes-health";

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
