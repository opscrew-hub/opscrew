/*
 * What `opscrew status` and `secure` say of the scheduled restore drills in the app's namespace
 * (feature 125, T12510). How they run is `snapshot/drill-schedule-kubernetes.docker.test.ts`.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { k8sDrillGuards, renderDrillSchedule } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runSecure } from "../secure/run";
import { createTestPhaseDeps, FakeK8sCluster, testKubernetesPlan } from "../testing";
import { formatKubernetesStatusLines } from "./kubernetes";
import { clusterDrillStatus } from "./kubernetes-drill";
import { kubernetesHealth } from "./kubernetes-health";

const base = testKubernetesPlan({ database: { sizeGb: 10 }, deployed: true });
const PLAN: DeployPlan = DeployPlanSchema.parse({
  ...base,
  snapshots: {
    schedule: { every: "daily" },
    offsite: { provider: "r2", bucket: "shop-backups", days: 30 },
    drills: { schedule: "weekly" },
  },
});
const DAY = 24 * 3_600_000;
const container = k8sDrillGuards(PLAN).guards[0]?.container ?? "";
const installed = (createdAt: number) =>
  renderDrillSchedule(PLAN).map((object) => ({
    ...object,
    metadata: { ...object.metadata, creationTimestamp: new Date(createdAt).toISOString() },
  })) as unknown as K8sResource[];

/** A namespace with the schedule and its runs, `days` ago each, with its log, or how it ended without. */
async function world(
  runs: { days: number; log?: string; ended?: string }[],
  { plan = PLAN, objects }: { plan?: DeployPlan; objects?: K8sResource[] } = {},
) {
  const deps = await createTestPhaseDeps();
  const now = deps.clock.now().getTime();
  const logs: Record<string, string> = {};
  const cluster = new FakeK8sCluster({
    namespace: "shop-prod",
    containerLogs: logs,
    liveObjects: objects ?? installed(now - 60 * DAY),
  });
  const labels = installed(now)[0]?.metadata.labels ?? {};
  for (const { days, log, ended = "Complete" } of runs) {
    const at = now - days * DAY;
    const name = `shop-drill-dump-${Math.floor(at / 60_000)}`;
    cluster.put({
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name, labels },
      status:
        ended === "runs"
          ? { active: 1 }
          : {
              conditions: [
                { type: ended, status: "True", lastTransitionTime: new Date(at).toISOString() },
              ],
            },
    } as unknown as K8sResource);
    if (log === undefined) continue;
    cluster.put({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: `${name}-x`, labels: { "job-name": name } },
      status: { phase: "Succeeded" },
    });
    const end = new Date(at + 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const start = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
    logs[`${name}-x/${container}`] = log.replace("END", end).replace("START", start);
  }
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const client = cluster.createClient();
  const read = () =>
    clusterDrillStatus({ deps, plan, environment: "prod", flags: " --env prod" }, client);
  return { deps, client, read };
}
const record = (result: string, more: string) =>
  `drill-record END scheduled ${result} id=20270102T033000Z start=START ${more}`;
const HEALTHY = record(
  "healthy",
  "parts=db:1000:12 tables=db:42 removal=removed cleaned=no reason=-",
);

describe("the scheduled drills of a cluster in `opscrew status`", () => {
  it("has the last one with its age, and what it doesn't prove", async () => {
    const { lines, warnings } = await (
      await world([
        {
          days: 8,
          log: record("failed", "parts=- tables=- removal=removed cleaned=no reason=disk"),
        },
        { days: 1, log: HEALTHY },
      ])
    ).read();
    expect(warnings).toEqual([]);
    expect(lines[0]).toMatch(
      /^Last scheduled dump drill of db: 20270102T033000Z, .+, took 1 min 0 s, the dump restored with 42 tables/,
    );
    expect(lines[1]).toContain("doesn't open the encrypted copy it uploaded");
    expect(lines).toHaveLength(2);
  });

  it.each([
    ["not-restored", "db:1:2", "db:0", "db", "the dump did not restore: it held no table"],
    ["not-restored", "-", "-", "db", "the dump did not restore: it did not load"],
    ["failed", "-", "-", "network", "the copy's network was not cut off"],
    ["failed", "-", "-", "unproved", "nothing could prove that its pod reaches nothing"],
    ["failed", "-", "-", "alone", "its other pods never started beside it"],
    ["failed", "-", "-", "timeout", "it ran past its 30-minute limit"],
    ["failed", "-", "-", "upload", "its snapshot could not be uploaded"],
    ["failed", "-", "-", "killed", "the cluster stopped its container"],
  ])("warns of one that ended as %s %s %s %s", async (result, parts, tables, reason, text) => {
    const log = record(
      result,
      `parts=${parts} tables=${tables} removal=removed cleaned=no reason=${reason}`,
    );
    const { warnings } = await (await world([{ days: 1, log, ended: "Failed" }])).read();
    expect(warnings).toEqual([expect.stringContaining(text)]);
  });

  it("warns of a pod that never started or went away with its node", async () => {
    const { warnings } = await (await world([{ days: 1, ended: "Failed" }])).read();
    expect(warnings).toEqual([
      expect.stringContaining("failed: its pod never started, or went away with its node."),
    ]);
    // One that still runs has nothing to say yet.
    const { lines } = await (
      await world([{ days: 0, ended: "runs" }], { objects: fresh() })
    ).read();
    expect(lines).toEqual([
      "Restore drills: none yet; they run weekly, on Thursdays at 03:30 UTC.",
    ]);
  });

  it("says so when the data of one could not be removed", async () => {
    const log = HEALTHY.replace("removal=removed", "removal=failed");
    const { warnings } = await (await world([{ days: 1, log }])).read();
    expect(warnings[0]).toContain(
      "its data could not be removed, and the next drill removes it first",
    );
  });

  it("warns once none ran for twice the schedule, and doesn't count the skipped ones", async () => {
    const skipped = record("skipped", "parts=- tables=- removal=removed cleaned=no reason=locked");
    const late = await world([
      { days: 16, log: HEALTHY },
      { days: 9, log: skipped },
      { days: 2, log: skipped },
    ]);
    const { lines, warnings } = await late.read();
    expect(lines[0]).toContain("skipped: a deploy, a snapshot or a restore was running");
    expect(warnings).toEqual([
      expect.stringMatching(
        /^no restore drill within two weeks, though they are scheduled weekly: the last one of db ended .+--key-file <path> --env prod/,
      ),
    ]);
    const never = await world([]);
    expect((await never.read()).warnings).toEqual([
      expect.stringContaining("none of db ran since"),
    ]);
  });

  it("says that the schedule isn't in the cluster yet, and nothing without one", async () => {
    const before = await world([], { objects: [] });
    expect((await before.read()).lines).toEqual([
      expect.stringContaining("`opscrew provision --env prod` puts them there"),
    ]);
    const without = await world([], { plan: base });
    expect(await without.read()).toEqual({ lines: [], warnings: [] });
  });

  it("isn't taken for the app's health, and its ended pods aren't listed", () => {
    const snapshot = {
      namespace: "shop-prod",
      app: "shop",
      environment: "prod",
      deployments: [
        {
          name: "shop-web",
          generation: 1,
          observedGeneration: 1,
          desiredReplicas: 1,
          readyReplicas: 1,
          updatedReplicas: 1,
          availableReplicas: 1,
          conditions: [],
          containerImages: { web: "x" },
        },
      ],
      pods: ["Succeeded", "Running"].map((phase) => ({
        name: `shop-drill-dump-1-${phase}`,
        component: "drill-dump",
        phase,
        ready: false,
        restarts: 0,
        waitingReasons: [],
        terminatedReasons: [],
      })),
      hpas: [],
      cronJobs: [
        {
          name: "shop-drill-dump",
          component: "drill-schedule",
          schedule: "30 3 * * 4",
          suspend: false,
          activeCount: 0,
          lastScheduleTime: "2027-01-01T03:30:00Z",
        },
      ],
      warningEvents: [],
    };
    expect(kubernetesHealth(snapshot).problems).toEqual([]);
    const text = formatKubernetesStatusLines(base, snapshot).join("\n");
    expect(text).toContain("shop-drill-dump-1-Running");
    expect(text).not.toContain("shop-drill-dump-1-Succeeded");
  });
});

/** The schedule as an apply of just now left it. */
const fresh = () => installed(Date.now() + 365 * DAY);

describe("`opscrew secure` on a cluster", () => {
  it("warns of a drill that failed before it says that it checks no cluster", async () => {
    const log = record("failed", "parts=- tables=- removal=removed cleaned=no reason=network");
    const { deps, client } = await world([{ days: 1, log, ended: "Failed" }]);
    await expect(runSecure(deps, { kubernetes: { client } })).rejects.toMatchObject({
      message: expect.stringContaining("does not audit or modify Kubernetes cluster nodes"),
    });
    expect(deps.reporter.text()).toContain("the copy's network was not cut off");
  });
});
