import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { applyK8s } from "./apply";
import { K8S_PLAN_SCHEMA_VERSION, type K8sPlan, k8sPlanHash } from "./hash";
import {
  assertNoDatabaseJob,
  assertNoOtherRelease,
  fetchJobPodLogs,
  K8sReleaseJobError,
  runReleaseJob,
  runSnapshotJob,
  snapshotJobWords,
} from "./release-job";
import { createK8sClient } from "./transport";
import type { K8sResource, K8sTransport } from "./types";

function makeReleaseJob(name = "shop-release-1", app = "shop"): K8sResource {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name,
      namespace: "shop-prod",
      labels: {
        "app.kubernetes.io/managed-by": "opscrew",
        "opscrew.dev/app": app,
        "opscrew.dev/env": "prod",
        "opscrew.dev/component": "release",
      },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 300,
      ttlSecondsAfterFinished: 86400,
      template: {
        spec: {
          restartPolicy: "Never",
          containers: [{ name: "release", image: "ghcr.io/org/app@sha256:v2" }],
        },
      },
    },
  };
}

/** `transport`'s cluster, whose Jobs are `jobs` when they are listed. */
function listing(transport: K8sTransport, jobs: readonly K8sResource[] = []): K8sTransport {
  return {
    ...transport,
    async request(req) {
      if (req.method !== "GET" || !req.path.endsWith("/jobs")) return transport.request(req);
      const wanted = String(req.query?.labelSelector ?? "")
        .split(",")
        .map((pair) => pair.split("="));
      const items = jobs.filter(({ metadata }) =>
        wanted.every(([label = "", value]) => metadata.labels?.[label] === value),
      );
      return { status: 200, headers: {}, body: JSON.stringify({ items }) };
    },
  };
}

describe("runReleaseJob & applyK8s release Job gating (SC-11104)", () => {
  it("completes cleanly when Job reaches Complete=True", async () => {
    let polls = 0;
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST" && req.path === "/apis/batch/v1/namespaces/shop-prod/jobs") {
          return { status: 201, headers: {}, body: req.body ?? "{}" };
        }
        if (
          req.method === "GET" &&
          req.path === "/apis/batch/v1/namespaces/shop-prod/jobs/shop-release-1"
        ) {
          polls++;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              apiVersion: "batch/v1",
              kind: "Job",
              metadata: { name: "shop-release-1", namespace: "shop-prod" },
              status:
                polls < 2 ? { active: 1 } : { conditions: [{ type: "Complete", status: "True" }] },
            }),
          };
        }
        return { status: 404, headers: {}, body: "{}" };
      },
    };
    const client = createK8sClient(listing(transport));
    let clock = 1_000;
    const res = await runReleaseJob(client, "shop-prod", makeReleaseJob(), {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      intervalMs: 500,
    });
    expect(res).toEqual({ jobName: "shop-release-1", status: "complete", durationMs: 500 });
  });

  it("halts applyK8s on Failed=True BEFORE patching any Deployment or CronJob and returns redacted pod logs", async () => {
    const dbSecret = fakeSecret("generic-password", "release-job-fail-db");
    const patchedResources: string[] = [];

    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
          const parsed = JSON.parse(req.body ?? "{}") as {
            spec?: { resourceAttributes?: { namespace?: string } };
          };
          return {
            status: 201,
            headers: {},
            body: JSON.stringify({
              status: { allowed: parsed.spec?.resourceAttributes?.namespace === "shop-prod" },
            }),
          };
        }
        if (req.path === "/api/v1/namespaces/shop-prod") {
          return { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) };
        }
        if (req.method === "POST" && req.path === "/apis/batch/v1/namespaces/shop-prod/jobs") {
          return { status: 201, headers: {}, body: req.body ?? "{}" };
        }
        if (
          req.method === "GET" &&
          req.path === "/apis/batch/v1/namespaces/shop-prod/jobs/shop-release-fail"
        ) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              apiVersion: "batch/v1",
              kind: "Job",
              metadata: { name: "shop-release-fail", namespace: "shop-prod" },
              status: {
                conditions: [
                  {
                    type: "Failed",
                    status: "True",
                    reason: "BackoffLimitExceeded",
                    message: "Job has reached the specified backoff limit",
                  },
                ],
              },
            }),
          };
        }
        if (req.method === "GET" && req.path === "/api/v1/namespaces/shop-prod/pods") {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              items: [
                { apiVersion: "v1", kind: "Pod", metadata: { name: "shop-release-fail-pod" } },
              ],
            }),
          };
        }
        if (
          req.method === "GET" &&
          req.path === "/api/v1/namespaces/shop-prod/pods/shop-release-fail-pod/log"
        ) {
          return {
            status: 200,
            headers: {},
            body: `Running migration...\nERROR: connection failed with password=${dbSecret}\n`,
          };
        }
        if (req.method === "PATCH") {
          patchedResources.push(req.path);
          return { status: 200, headers: {}, body: req.body ?? "{}" };
        }
        // The workloads aren't there yet.
        if (/\/(deployments|cronjobs)\/[^/]+$/.test(req.path)) {
          return { status: 404, headers: {}, body: "{}" };
        }
        // Empty lists for GitOps inspection
        if (req.method === "GET") {
          return { status: 200, headers: {}, body: JSON.stringify({ items: [] }) };
        }
        return { status: 404, headers: {}, body: "{}" };
      },
    };

    const client = createK8sClient(listing(transport));
    client.registerSecret(dbSecret, "DB_OWNER_PASSWORD");

    const plan: K8sPlan = {
      schemaVersion: K8S_PLAN_SCHEMA_VERSION,
      action: "apply",
      app: "shop",
      environment: "prod",
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      namespace: "shop-prod",
      releaseJob: makeReleaseJob("shop-release-fail"),
      manifests: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: { name: "web", namespace: "shop-prod" },
          spec: {
            template: {
              spec: { containers: [{ name: "web", image: "ghcr.io/org/app@sha256:v2" }] },
            },
          },
        },
        {
          apiVersion: "batch/v1",
          kind: "CronJob",
          metadata: { name: "nightly", namespace: "shop-prod" },
          spec: { schedule: "0 2 * * *" },
        },
      ],
      secrets: [],
      prune: [],
    };
    const hash = k8sPlanHash(plan);

    await expect(
      applyK8s(client, plan, {
        approvedHash: hash,
        wait: { intervalMs: 1, timeoutMs: 5_000, sleep: async () => {} },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof K8sReleaseJobError)) return false;
      expect(err.jobName).toBe("shop-release-fail");
      expect(err.reason).toContain("BackoffLimitExceeded");
      expect(err.redactedLogs).toContain("Running migration");
      // Every command prints the hint, so the user reads why it failed.
      expect(err.hint).toContain(err.redactedLogs);
      expect(err.redactedLogs).not.toContain(dbSecret);
      return true;
    });

    // CRITICAL (SC-11104): Zero Deployments or CronJobs were patched!
    expect(patchedResources).toEqual([]);
  });

  it("gives up on a Job that says nothing two minutes after its own deadline", async () => {
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST") return { status: 201, headers: {}, body: req.body ?? "{}" };
        if (req.path.endsWith("/pods"))
          return { status: 200, headers: {}, body: JSON.stringify({ items: [] }) };
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            apiVersion: "batch/v1",
            kind: "Job",
            metadata: { name: "shop-release-1", namespace: "shop-prod" },
            status: { active: 1 },
          }),
        };
      },
    };
    const client = createK8sClient(listing(transport));
    let now = 0;
    await expect(
      runReleaseJob(client, "shop-prod", makeReleaseJob(), {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        intervalMs: 1_000,
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/timed out after 7 minutes/);
  });

  it("handles 409 AlreadyExists by deleting a finished Job with propagationPolicy=Background and recreating it (B3)", async () => {
    let posts = 0;
    const deletedQueries: Array<Record<string, unknown> | undefined> = [];
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST") {
          posts += 1;
          if (posts === 1) {
            return {
              status: 409,
              headers: {},
              body: JSON.stringify({
                reason: "AlreadyExists",
                message: 'jobs.batch "shop-release-1" already exists',
              }),
            };
          }
          return { status: 201, headers: {}, body: req.body ?? "{}" };
        }
        if (req.method === "DELETE") {
          deletedQueries.push(req.query);
          return { status: 200, headers: {}, body: "{}" };
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            apiVersion: "batch/v1",
            kind: "Job",
            metadata: { ...makeReleaseJob().metadata, namespace: "shop-prod" },
            status: { conditions: [{ type: "Complete", status: "True" }] },
          }),
        };
      },
    };
    const client = createK8sClient(listing(transport));
    const res = await runReleaseJob(client, "shop-prod", makeReleaseJob(), {
      intervalMs: 1,
      timeoutMs: 5_000,
      sleep: async () => {},
    });
    expect(res.status).toBe("complete");
    expect(posts).toBe(2);
    expect(deletedQueries).toEqual([{ propagationPolicy: "Background" }]);
  });

  it("refuses 409 AlreadyExists when an active release Job is still running (B3)", async () => {
    let deleted = false;
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST") {
          return {
            status: 409,
            headers: {},
            body: JSON.stringify({ reason: "AlreadyExists", message: "already exists" }),
          };
        }
        if (req.method === "DELETE") {
          deleted = true;
          return { status: 200, headers: {}, body: "{}" };
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            apiVersion: "batch/v1",
            kind: "Job",
            metadata: { ...makeReleaseJob().metadata, namespace: "shop-prod" },
            status: { active: 1 },
          }),
        };
      },
    };
    const client = createK8sClient(listing(transport));
    await expect(
      runReleaseJob(client, "shop-prod", makeReleaseJob(), {
        intervalMs: 1,
        timeoutMs: 5_000,
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(deleted).toBe(false);
  });

  /** A cluster whose release Job already exists as `existing`; it goes `lingers` reads after a delete. */
  function clusterWithJob(existing: K8sResource, lingers = 0) {
    let job: K8sResource | undefined = existing;
    let left = lingers;
    let going = false;
    const deletes: string[] = [];
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST") {
          if (going && left-- <= 0) {
            job = undefined;
            going = false;
          }
          if (job !== undefined) {
            return {
              status: 409,
              headers: {},
              body: JSON.stringify({ reason: "AlreadyExists", message: "already exists" }),
            };
          }
          job = {
            ...(JSON.parse(req.body ?? "{}") as K8sResource),
            status: { conditions: [{ type: "Complete", status: "True" }] },
          };
          return { status: 201, headers: {}, body: JSON.stringify(job) };
        }
        if (req.method === "DELETE") {
          deletes.push(req.path);
          going = true;
          if (job !== undefined) {
            job = {
              ...job,
              metadata: { ...job.metadata, deletionTimestamp: "2026-12-30T00:00:00Z" },
            };
          }
          return { status: 200, headers: {}, body: "{}" };
        }
        return job === undefined
          ? { status: 404, headers: {}, body: "{}" }
          : { status: 200, headers: {}, body: JSON.stringify(job) };
      },
    };
    return { client: createK8sClient(listing(transport)), deletes, job: () => job };
  }

  const owned = (app: string): K8sResource => makeReleaseJob("shop-release-1", app);
  const finished = { conditions: [{ type: "Complete", status: "True" }] };
  const timing = () => {
    let now = 0;
    return {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      intervalMs: 1_000,
      timeoutMs: 600_000,
    };
  };

  it("waits while Kubernetes still lists the finished Job it is removing", async () => {
    const cluster = clusterWithJob({ ...owned("shop"), status: finished }, 3);
    const done = await runReleaseJob(cluster.client, "shop-prod", owned("shop"), timing());
    expect(done.status).toBe("complete");
    expect(cluster.deletes).toHaveLength(1);
    expect(cluster.job()?.metadata.deletionTimestamp).toBeUndefined();
  });

  it("stops after a minute when the finished Job does not go", async () => {
    const cluster = clusterWithJob({ ...owned("shop"), status: finished }, 1_000);
    await expect(
      runReleaseJob(cluster.client, "shop-prod", owned("shop"), timing()),
    ).rejects.toThrow(/still being removed/);
  });

  it("never deletes a Job of the same name that is not this app's", async () => {
    const bare = makeReleaseJob();
    const someones = { ...bare, metadata: { ...bare.metadata, labels: {} } };
    for (const other of [someones, owned("blog")]) {
      const cluster = clusterWithJob({ ...other, status: finished });
      await expect(
        runReleaseJob(cluster.client, "shop-prod", owned("shop"), timing()),
      ).rejects.toThrow(/did not make for this app/);
      expect(cluster.deletes).toEqual([]);
    }
  });

  /** A cluster whose release Job runs until `minutes` on `clock`; `away` answers for its API. */
  function longRelease(minutes: number, away: (now: number) => boolean = () => false) {
    const clock = timing();
    const writes: string[] = [];
    let job: K8sResource | undefined;
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method !== "GET") writes.push(`${req.method} ${req.path}`);
        if (req.method === "POST") {
          job = JSON.parse(req.body ?? "{}") as K8sResource;
          return { status: 201, headers: {}, body: JSON.stringify(job) };
        }
        if (away(clock.now())) return { status: 503, headers: {}, body: "{}" };
        const status = clock.now() >= minutes * 60_000 ? finished : { active: 1 };
        return { status: 200, headers: {}, body: JSON.stringify({ ...job, status }) };
      },
    };
    return { transport, clock, writes };
  }

  /** A release Job that may run for an hour, as a plan without a limit of its own gives it. */
  const hourLong = (name: string): K8sResource => {
    const job = makeReleaseJob(name);
    return { ...job, spec: { ...(job.spec as object), activeDeadlineSeconds: 3600 } };
  };

  it("waits as long as the Job may run: one that completes after 11 minutes has succeeded", async () => {
    const { transport, clock } = longRelease(11);
    const done = await runReleaseJob(
      createK8sClient(listing(transport)),
      "shop-prod",
      hourLong("shop-release-2"),
      clock,
    );
    expect(done).toEqual({
      jobName: "shop-release-2",
      status: "complete",
      durationMs: 11 * 60_000,
    });
  });

  it("goes on waiting while the cluster's API doesn't answer for a minute, not for longer than two", async () => {
    const minute = 60_000;
    const short = longRelease(5, (now) => now >= 2 * minute && now < 3 * minute);
    const client = createK8sClient(listing(short.transport));
    const done = await runReleaseJob(client, "shop-prod", hourLong("shop-release-2"), short.clock);
    expect(done.status).toBe("complete");

    const long = longRelease(5, (now) => now >= 2 * minute);
    await expect(
      runReleaseJob(
        createK8sClient(listing(long.transport)),
        "shop-prod",
        hourLong("shop-release-2"),
        long.clock,
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(long.clock.now()).toBe(4 * minute);
  });

  it("starts no second image's command while the first image's still runs, in either way to deploy", async () => {
    const running = { ...hourLong("shop-release-1"), status: { active: 1 } };
    const { transport, clock, writes } = longRelease(1);
    const client = createK8sClient(listing(transport, [running]));
    const refusal = {
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining('(Job "shop-release-1")'),
      hint: expect.stringContaining("It ends after 60 minutes at the latest."),
    };
    await expect(
      runReleaseJob(client, "shop-prod", hourLong("shop-release-2"), clock),
    ).rejects.toMatchObject(refusal);
    expect(writes).toEqual([]);

    // Once it has ended, and beside another app's, the new one starts.
    for (const other of [
      { ...running, status: finished },
      { ...makeReleaseJob("blog-release-1", "blog"), status: { active: 1 } },
    ]) {
      const next = createK8sClient(listing(longRelease(0).transport, [other]));
      const done = await runReleaseJob(next, "shop-prod", hourLong("shop-release-2"), clock);
      expect(done.status).toBe("complete");
    }
  });

  it("runs no release command whose Job doesn't say whose it is", async () => {
    const { transport, clock, writes } = longRelease(1);
    const job = hourLong("shop-release-2");
    await expect(
      runReleaseJob(
        createK8sClient(listing(transport)),
        "shop-prod",
        { ...job, metadata: { ...job.metadata, labels: {} } },
        clock,
      ),
    ).rejects.toThrow(/lacks OpsCrew's labels/);
    expect(writes).toEqual([]);
  });

  /**
   * A cluster whose release Job has the pods that `pods` gives for the time on the clock. A delete is
   * refused while `changes` says that the Job changed since it was read.
   */
  function clusterWithPods(
    pods: (now: number) => Record<string, unknown>[],
    { completes = 60, changes = () => false, goneAt = Number.POSITIVE_INFINITY } = {} as {
      completes?: number;
      changes?: (now: number) => boolean;
      goneAt?: number;
    },
  ) {
    const clock = timing();
    const deletes: { path: string; body: unknown }[] = [];
    let job: K8sResource | undefined;
    const json = (status: number, body: unknown) => ({
      status,
      headers: {},
      body: JSON.stringify(body),
    });
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        const now = clock.now();
        if (req.method === "POST") {
          const made = JSON.parse(req.body ?? "{}") as K8sResource;
          job = { ...made, metadata: { ...made.metadata, uid: "job-1", resourceVersion: "7" } };
          return json(201, job);
        }
        if (req.method === "DELETE") {
          if (changes(now)) return json(409, { reason: "Conflict", message: "it changed" });
          deletes.push({ path: req.path, body: JSON.parse(req.body ?? "null") });
          return json(200, {});
        }
        if (req.path.endsWith("/log")) return { status: 200, headers: {}, body: "half of it\n" };
        if (req.path.endsWith("/pods")) {
          return json(200, {
            items: pods(now).map(({ owner = "job-1", ...status }) => ({
              apiVersion: "v1",
              kind: "Pod",
              metadata: { name: "shop-release-2-x", ownerReferences: [{ uid: owner }] },
              status,
            })),
          });
        }
        if (now >= goneAt) return json(404, {});
        const status = now >= completes * 60_000 ? finished : { active: 1 };
        return json(200, { ...job, status });
      },
    };
    const run = () =>
      runReleaseJob(
        createK8sClient(listing(transport)),
        "shop-prod",
        hourLong("shop-release-2"),
        clock,
      );
    return { run, clock, deletes };
  }

  const waiting = (reason: string, message = "") => ({
    phase: "Pending",
    containerStatuses: [{ restartCount: 0, state: { waiting: { reason, message } } }],
  });
  const minute = 60_000;

  it.each([
    ["ErrImagePull", "opscrew provision"],
    ["ImagePullBackOff", "opscrew provision"],
    ["InvalidImageName", "Check the image's name"],
    ["CreateContainerConfigError", "opscrew provision"],
  ])("removes a Job whose pod can't start for five minutes: %s", async (reason, next) => {
    // Kubernetes tries again in between.
    const { run, clock, deletes } = clusterWithPods((now) => [
      now === 3 * minute ? waiting("ContainerCreating") : waiting(reason, "what the node said"),
    ]);
    await expect(run()).rejects.toMatchObject({
      name: "K8sReleaseJobError",
      reason: `its command never started: ${reason}: what the node said`,
      message: expect.stringContaining("were NOT changed"),
      hint: expect.stringContaining(next),
    });
    expect(clock.now()).toBe(5 * minute);
    // Only this Job, and only while it is as it was read.
    expect(deletes).toEqual([
      {
        path: "/apis/batch/v1/namespaces/shop-prod/jobs/shop-release-2",
        body: {
          apiVersion: "v1",
          kind: "DeleteOptions",
          propagationPolicy: "Background",
          preconditions: { uid: "job-1", resourceVersion: "7" },
        },
      },
    ]);
  });

  it("doesn't take the wait for a database before the command for its start", async () => {
    const { run, clock } = clusterWithPods(() => [
      {
        ...waiting("ImagePullBackOff"),
        initContainerStatuses: [{ restartCount: 0, state: { terminated: { exitCode: 0 } } }],
      },
    ]);
    await expect(run()).rejects.toMatchObject({
      reason: "its command never started: ImagePullBackOff",
    });
    expect(clock.now()).toBe(5 * minute);
  });

  it("never removes a Job whose command started, or may have just now", async () => {
    const running = { phase: "Running", containerStatuses: [{ state: { running: {} } }] };
    const restarted = {
      phase: "Pending",
      containerStatuses: [{ restartCount: 1, state: { waiting: { reason: "ImagePullBackOff" } } }],
    };
    for (const pods of [
      // It ran once, and a pod after it can't start.
      (now: number) => [now < minute ? running : waiting("ImagePullBackOff")],
      () => [restarted],
      () => [running, waiting("ImagePullBackOff")],
      // The pull took four minutes.
      (now: number) => [now < 4 * minute ? waiting("ErrImagePull") : running],
      // A pod of an earlier Job of the same name.
      () => [{ ...waiting("ImagePullBackOff"), owner: "job-0" }],
      () => [],
    ]) {
      const { run, deletes } = clusterWithPods(pods, { completes: 20 });
      expect((await run()).status).toBe("complete");
      expect(deletes).toEqual([]);
    }

    // The container starts between the last look and the delete.
    const late = clusterWithPods(
      (now) => [now <= 5 * minute ? waiting("ImagePullBackOff") : running],
      { completes: 20, changes: () => true },
    );
    expect((await late.run()).status).toBe("complete");
    expect(late.deletes).toEqual([]);
  });

  it("fails at once when someone deletes the Job while its command runs", async () => {
    const { run, clock } = clusterWithPods(
      () => [{ phase: "Running", containerStatuses: [{ state: { running: {} } }] }],
      { goneAt: 2 * minute },
    );
    await expect(run()).rejects.toMatchObject({
      reason: "someone deleted it before it ended",
      hint: expect.stringMatching(/check the database[\s\S]*half of it/),
    });
    expect(clock.now()).toBe(2 * minute);
  });
});

describe("runSnapshotJob (feature 125)", () => {
  const words = snapshotJobWords("run `opscrew snapshot` again");
  /** A cluster whose Job ends as `condition` says, with `pod` and the logs of its containers. */
  function cluster(
    condition: string,
    pod: Record<string, unknown>,
    logs: Record<string, string>,
    jobs: readonly K8sResource[] = [],
  ) {
    const made: K8sResource[] = [];
    const answer = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });
    const transport: K8sTransport = {
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      async request(req) {
        if (req.method === "POST") {
          made.push(JSON.parse(req.body ?? "{}") as K8sResource);
          return answer(made[0]);
        }
        if (req.path.endsWith("/log")) {
          const body = logs[String(req.query?.container ?? "main")];
          return body === undefined
            ? { status: 400, headers: {}, body: "{}" }
            : { status: 200, headers: {}, body };
        }
        if (req.path.endsWith("/pods")) {
          return answer({
            items: [{ apiVersion: "v1", kind: "Pod", metadata: { name: "p" }, status: pod }],
          });
        }
        return answer({
          ...made[0],
          status: { conditions: [{ type: condition, status: "True", reason: condition }] },
        });
      },
    };
    const job = makeReleaseJob("shop-snapshot-1");
    job.metadata.labels = { ...job.metadata.labels, "opscrew.dev/component": "snapshot" };
    const run = () =>
      runSnapshotJob(createK8sClient(listing(transport, jobs)), "shop-prod", job, words, {
        intervalMs: 1,
      });
    return { run, made, job, transport };
  }

  it("returns what the Job's log says it took", async () => {
    const { run } = cluster("Complete", {}, { main: "opscrew-snapshot {}\n" });
    expect((await run()).log).toBe("opscrew-snapshot {}");
  });

  it("shows the log of the dump that failed, and Kubernetes' own reason for a Pod it stopped", async () => {
    const dump = { name: "dump-db", state: { terminated: { exitCode: 1 } } };
    const failed = cluster(
      "Failed",
      { initContainerStatuses: [{ name: "wait", state: { terminated: { exitCode: 0 } } }, dump] },
      { "dump-db": "the dump doesn't fit\n" },
    );
    await expect(failed.run()).rejects.toMatchObject({
      message: expect.stringMatching(
        /^Snapshot Job .* The app and its databases were NOT changed\.$/,
      ),
      hint: expect.stringContaining("the dump doesn't fit"),
    });
    const evicted = cluster("Failed", { reason: "Evicted", message: "low on disk" }, {});
    await expect(evicted.run()).rejects.toMatchObject({
      hint: expect.stringContaining("Evicted: low on disk"),
    });
  });

  it("waits for a schedule's before a release, within its own minutes, when asked to", async () => {
    const first = cluster("Complete", {}, {});
    const other = {
      ...structuredClone(first.job),
      status: { active: 1 } as Record<string, unknown>,
    };
    other.metadata.name = "shop-snapshot-29012345";
    const attempt = async (endsAt: number, intervalMs = 60_000) => {
      const { made, job, transport } = cluster("Complete", {}, {});
      job.spec = { ...(job.spec as object), activeDeadlineSeconds: 3600 };
      let now = 0;
      const told: string[] = [];
      const jobs = [{ ...other }];
      const run = runSnapshotJob(
        createK8sClient(listing(transport, jobs)),
        "shop-prod",
        job,
        words,
        {
          intervalMs,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
            if (now >= endsAt && jobs[0] !== undefined) {
              jobs[0].status = { conditions: [{ type: "Complete", status: "True" }] };
            }
          },
          waitForOther: (name) => told.push(name),
        },
      );
      const error = await run.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(told).toEqual(["shop-snapshot-29012345"]);
      return { error, made, now };
    };
    const waited = await attempt(20 * 60_000);
    expect(waited.error).toBeUndefined();
    // Twenty of its sixty minutes are gone.
    expect(waited.made[0]?.spec).toMatchObject({ activeDeadlineSeconds: 2400 });
    // With less than half of them left it starts none that would be cut off.
    const late = await attempt(2 * 3_600_000);
    expect(late.error).toMatchObject({
      message: expect.stringMatching(
        /did not start: it waited 30 minutes for the Job "shop-snapshot-29012345", and less than half of its own (60 minutes|1 hour) were left\. The app and its databases were NOT changed\.$/,
      ),
      hint: expect.stringContaining("Wait until it has ended, then run `opscrew snapshot` again"),
    });
    expect(late.now).toBe(30 * 60_000);
    expect(late.made).toEqual([]);
    const tooLate = await attempt(35 * 60_000, 40 * 60_000);
    expect(tooLate.error).toMatchObject({
      message: expect.stringContaining("it waited 40 minutes"),
      hint: expect.stringContaining("run `opscrew snapshot` again"),
    });
    expect(tooLate.made).toEqual([]);
  });

  it("doesn't start beside another snapshot of the app, a schedule's too", async () => {
    const first = cluster("Complete", {}, {});
    const other = { ...structuredClone(first.job), status: { active: 1 } };
    other.metadata.name = "shop-snapshot-29012345";
    const { run, made } = cluster("Complete", {}, {}, [other]);
    await expect(run()).rejects.toMatchObject({
      message: expect.stringContaining('(Job "shop-snapshot-29012345"), so this one did not start'),
      hint: expect.stringContaining("then run `opscrew snapshot` again"),
    });
    expect(made).toEqual([]);
  });
});

describe("a scheduled restore drill (feature 125, D9)", () => {
  const of = (component: string, name = "shop-job-1") => {
    const job = makeReleaseJob(name);
    job.metadata.labels = { ...job.metadata.labels, "opscrew.dev/component": component };
    return job;
  };
  const drill = { ...of("drill-schedule", "shop-drill-dump-29012345"), status: { active: 1 } };
  const client = createK8sClient(
    listing(
      {
        clusterServer: "https://k8s.example.com:6443",
        clusterCaSha256: "a".repeat(64),
        request: async () => ({ status: 404, headers: {}, body: "{}" }),
      },
      [drill],
    ),
  );

  it.each(["snapshot", "restore", "passwords", "drill", "drill-check"])(
    "keeps a Job of %s from starting",
    async (component) => {
      const words = snapshotJobWords("run it again");
      await expect(
        assertNoOtherRelease(client, "shop-prod", of(component), words),
      ).rejects.toMatchObject({
        message:
          'A scheduled restore drill runs in namespace "shop-prod" (Job "shop-drill-dump-29012345"), so the snapshot did not start. Nothing was changed.',
        hint: expect.stringContaining("Wait until it has ended, then run it again"),
      });
    },
  );

  it("keeps the databases' passwords as they are, and no release command", async () => {
    await expect(assertNoDatabaseJob(client, "shop-prod", of("passwords"))).rejects.toMatchObject({
      message: expect.stringContaining("the change of the database's passwords did not start"),
    });
    await expect(assertNoOtherRelease(client, "shop-prod", of("release"))).resolves.toBeUndefined();
  });
});

describe("fetchJobPodLogs", () => {
  it("leaves out a line the tail may start inside", async () => {
    const long = "x".repeat(16_385);
    const client = createK8sClient({
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      request: async (req) => ({
        status: 200,
        headers: {},
        body: req.path.endsWith("/log")
          ? `end of a line\n${long}\nlast\n`
          : JSON.stringify({ items: [{ apiVersion: "v1", kind: "Pod", metadata: { name: "p" } }] }),
      }),
    });
    expect(await fetchJobPodLogs(client, "shop-prod", "release", 2)).toBe("last");
  });

  it("leaves out what follows a game's password parameter", async () => {
    const client = createK8sClient({
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      request: async (req) => ({
        status: 200,
        headers: {},
        body: req.path.endsWith("/log")
          ? "./server -adminpassword hunter2 -port 1\n"
          : JSON.stringify({ items: [{ apiVersion: "v1", kind: "Pod", metadata: { name: "p" } }] }),
      }),
    });
    expect(await fetchJobPodLogs(client, "shop-prod", "release")).toBe(
      "./server -adminpassword [REDACTED]",
    );
  });
});
