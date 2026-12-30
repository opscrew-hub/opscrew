import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { applyK8s } from "./apply";
import { K8S_PLAN_SCHEMA_VERSION, type K8sPlan, k8sPlanHash } from "./hash";
import { K8sReleaseJobError, runReleaseJob } from "./release-job";
import { createK8sClient } from "./transport";
import type { K8sResource, K8sTransport } from "./types";

function makeReleaseJob(name = "shop-release-1"): K8sResource {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, namespace: "shop-prod" },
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
    const client = createK8sClient(transport);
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
        // Empty lists for GitOps inspection
        if (req.method === "GET") {
          return { status: 200, headers: {}, body: JSON.stringify({ items: [] }) };
        }
        return { status: 404, headers: {}, body: "{}" };
      },
    };

    const client = createK8sClient(transport);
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

  it("throws K8sReleaseJobError on timeout", async () => {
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
    const client = createK8sClient(transport);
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
    ).rejects.toThrow(/timed out/i);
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
            metadata: { name: "shop-release-1", namespace: "shop-prod" },
            status: { conditions: [{ type: "Complete", status: "True" }] },
          }),
        };
      },
    };
    const client = createK8sClient(transport);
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
            metadata: { name: "shop-release-1", namespace: "shop-prod" },
            status: { active: 1 },
          }),
        };
      },
    };
    const client = createK8sClient(transport);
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
    return { client: createK8sClient(transport), deletes, job: () => job };
  }

  const owned = (app: string): K8sResource => {
    const job = makeReleaseJob();
    return {
      ...job,
      metadata: {
        ...job.metadata,
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": app,
          "opscrew.dev/env": "prod",
        },
      },
    };
  };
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
    for (const other of [makeReleaseJob(), owned("blog")]) {
      const cluster = clusterWithJob({ ...other, status: finished });
      await expect(
        runReleaseJob(cluster.client, "shop-prod", owned("shop"), timing()),
      ).rejects.toThrow(/did not make for this app/);
      expect(cluster.deletes).toEqual([]);
    }
  });
});
