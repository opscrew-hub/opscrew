import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  applyCiImageUpdate,
  OPSCREW_APP_LABEL,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
} from "@opscrew/connector-kubernetes";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderDriftReport, runDrift } from "../drift";
import { readLogs } from "../logs";
import { provisionKubernetes } from "../provision/kubernetes";
import { kubernetesRecordFile } from "../provision/kubernetes-client";
import { componentStatusReport } from "../status";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  kubernetesProject,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_CI,
  testKubernetesPlan,
} from "../testing";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x55);

describe("Kubernetes day-to-day operations: status, logs, drift (T11110)", () => {
  describe("logs", () => {
    it("leaves out the oldest line when the tail may have started inside it", async () => {
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        clusterKind: "eks",
        deployed: true,
      });
      const deps = await createTestPhaseDeps();
      await writeArtifact("plan", deps.paths.files.plan, plan);
      const pod = {
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
          name: "shop-web-1",
          namespace: "shop-prod",
          labels: {
            [OPSCREW_APP_LABEL]: "shop",
            [OPSCREW_ENV_LABEL]: "prod",
            [OPSCREW_COMPONENT_LABEL]: "web",
          },
        },
      };
      // Four entries for a tail of 2: the first is what is left of a longer line.
      const long = "x".repeat(16_385);
      const current = [
        "2026-10-11T12:00:01Z the end of a long line",
        "2026-10-11T12:00:02Z one",
        `2026-10-11T12:00:03Z ${long}`,
      ].join("\n");
      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        liveObjects: [pod],
        podLogs: { "shop-web-1": { current, previous: "" } },
      });
      const read = await readLogs(deps, plan, {
        tail: 2,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      const lines: string[] = [];
      for await (const line of read) lines.push(line.text);
      expect(lines).toEqual([long]);
    });

    it("leaves out what follows a game's password parameter", async () => {
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        clusterKind: "eks",
        deployed: true,
      });
      const deps = await createTestPhaseDeps();
      await writeArtifact("plan", deps.paths.files.plan, plan);
      const dockerfile = join(deps.paths.root, plan.app.buildContext, plan.app.dockerfile);
      await mkdir(dirname(dockerfile), { recursive: true });
      await writeFile(dockerfile, "FROM gameservermanagers/gameserver:pz\n");
      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        liveObjects: [
          {
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: "shop-web-1",
              namespace: "shop-prod",
              labels: {
                [OPSCREW_APP_LABEL]: "shop",
                [OPSCREW_ENV_LABEL]: "prod",
                [OPSCREW_COMPONENT_LABEL]: "web",
              },
            },
          },
        ],
        podLogs: {
          "shop-web-1": {
            current: "2026-10-11T12:00:01Z ./server -adminpassword hunter2 -port 1",
            previous: "",
          },
        },
      });
      const read = await readLogs(deps, plan, {
        tail: 5,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      const lines: string[] = [];
      for await (const line of read) lines.push(line.text);
      expect(lines).toEqual(["./server -adminpassword [REDACTED]"]);
    });
  });

  describe("status", () => {
    it("reports Deployments, Pod waiting/terminated reasons, HPA, CronJobs, and Warning events", async () => {
      const secretVal = fakeSecret("stripe-live-key");
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        clusterKind: "eks",
        hpa: { minReplicas: 2, maxReplicas: 8, targetCpuPercent: 70 },
        deployed: true,
      });
      const deps = await createTestPhaseDeps();
      deps.redactor.addLiteral(secretVal, "STRIPE_SECRET_KEY");
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const labels = {
        [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
        [OPSCREW_APP_LABEL]: "shop",
        [OPSCREW_ENV_LABEL]: "prod",
      };

      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        liveObjects: [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "shop-web",
              namespace: "shop-prod",
              generation: 3,
              labels: { ...labels, [OPSCREW_COMPONENT_LABEL]: "web" },
            },
            spec: {
              replicas: 3,
              template: {
                spec: {
                  containers: [{ name: "web", image: TEST_K8S_IMAGE }],
                },
              },
            },
            status: {
              observedGeneration: 3,
              replicas: 3,
              readyReplicas: 2,
              updatedReplicas: 3,
              availableReplicas: 2,
              conditions: [
                { type: "Available", status: "True", reason: "MinimumReplicasAvailable" },
              ],
            },
          },
          {
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: "shop-web-abc12",
              namespace: "shop-prod",
              labels: { ...labels, [OPSCREW_COMPONENT_LABEL]: "web" },
            },
            status: {
              phase: "Running",
              containerStatuses: [
                {
                  name: "web",
                  ready: false,
                  restartCount: 4,
                  state: { waiting: { reason: "CrashLoopBackOff" } },
                  lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
                },
              ],
            },
          },
          {
            apiVersion: "autoscaling/v2",
            kind: "HorizontalPodAutoscaler",
            metadata: {
              name: "shop-web",
              namespace: "shop-prod",
              labels: { ...labels, [OPSCREW_COMPONENT_LABEL]: "web" },
            },
            spec: { minReplicas: 2, maxReplicas: 8 },
            status: {
              currentReplicas: 3,
              desiredReplicas: 4,
              conditions: [{ type: "ScalingActive", status: "True" }],
            },
          },
          {
            apiVersion: "batch/v1",
            kind: "CronJob",
            metadata: {
              name: "shop-cron-cleanup",
              namespace: "shop-prod",
              labels: { ...labels, [OPSCREW_COMPONENT_LABEL]: "cron" },
            },
            spec: { schedule: "0 3 * * *", timeZone: "Etc/UTC", suspend: false },
            status: {
              lastScheduleTime: "2026-10-11T03:00:00Z",
              lastSuccessfulTime: "2026-10-11T03:01:12Z",
              active: [],
            },
          },
          {
            apiVersion: "v1",
            kind: "Event",
            type: "Warning",
            reason: "BackOff",
            message: `Back-off restarting failed container with token=${secretVal}`,
            count: 5,
            lastTimestamp: "2026-10-11T11:59:00Z",
            involvedObject: { kind: "Pod", name: "shop-web-abc12" },
            metadata: { name: "shop-web-abc12.1", namespace: "shop-prod" },
          },
        ],
      });

      const report = await componentStatusReport(deps, plan, {
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });

      const text = report.lines.join("\n");
      expect(text).toContain('Kubernetes namespace "shop-prod" (eks)');
      expect(text).toContain("shop-web: 2/3 ready");
      expect(text).toContain("CrashLoopBackOff");
      expect(text).toContain("OOMKilled (exit 137)");
      expect(text).toContain("3 current / 4 desired (bounds 2..8)");
      expect(text).toContain("shop-cron-cleanup [0 3 * * * (Etc/UTC)]");
      expect(text).toContain("BackOff x5");
      // Secret value MUST be redacted from event messages.
      expect(text).not.toContain(secretVal);
      expect(report.kubernetes?.deployments).toHaveLength(1);
      expect(report.kubernetes?.pods[0]?.waitingReasons).toContain("CrashLoopBackOff");
    });
  });

  describe("logs", () => {
    it("reads component pod logs with --previous, --tail, --since, and redacts secrets", async () => {
      const secretVal = fakeSecret("stripe-live-key");
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const deps = await createTestPhaseDeps();
      deps.redactor.addLiteral(secretVal, "STRIPE_SECRET_KEY");

      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        liveObjects: [
          {
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: "shop-web-1",
              namespace: "shop-prod",
              labels: {
                [OPSCREW_APP_LABEL]: "shop",
                [OPSCREW_ENV_LABEL]: "prod",
                [OPSCREW_COMPONENT_LABEL]: "web",
              },
            },
          },
        ],
        podLogs: {
          "shop-web-1": {
            current: `2026-10-11T12:00:01Z listening on 3000\n2026-10-11T12:00:02Z leaked=${secretVal}\n`,
            previous: `2026-10-11T11:55:00Z fatal crash before restart secret=${secretVal}\n`,
          },
        },
      });

      const currentRead = await readLogs(deps, plan, {
        service: "web",
        tail: 50,
        since: "15m",
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      const currentLines: string[] = [];
      for await (const line of currentRead) currentLines.push(line.text);
      expect(currentLines.join("\n")).toContain("listening on 3000");
      expect(currentLines.join("\n")).not.toContain(secretVal);
      expect(cluster.logRequests.at(-1)?.query).toMatchObject({
        tailLines: 52,
        sinceSeconds: 900,
      });

      const prevRead = await readLogs(deps, plan, {
        service: "web",
        previous: true,
        tail: 20,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      const prevLines: string[] = [];
      for await (const line of prevRead) prevLines.push(line.text);
      expect(prevLines.join("\n")).toContain("fatal crash before restart");
      expect(prevLines.join("\n")).not.toContain(secretVal);
      expect(cluster.logRequests.at(-1)?.query?.previous).toBe(true);
    });

    it("supports --follow streaming with secret redaction until abort", async () => {
      const secretVal = fakeSecret("cloudflare-token");
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const deps = await createTestPhaseDeps();
      deps.redactor.addLiteral(secretVal, "TOKEN");

      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        liveObjects: [
          {
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: "shop-worker-1",
              namespace: "shop-prod",
              labels: {
                [OPSCREW_APP_LABEL]: "shop",
                [OPSCREW_ENV_LABEL]: "prod",
                [OPSCREW_COMPONENT_LABEL]: "worker",
              },
            },
          },
        ],
        podLogs: {
          "shop-worker-1": {
            current: "2026-10-11T12:00:00Z worker started\n",
            streamChunks: [
              "2026-10-11T12:00:01Z processed job 1\n",
              `2026-10-11T12:00:02Z token=${secretVal}\n`,
            ],
          },
        },
      });

      const ac = new AbortController();
      const read = await readLogs(deps, plan, {
        service: "worker",
        follow: true,
        tail: 10,
        signal: ac.signal,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      const seen: string[] = [];
      for await (const line of read) {
        seen.push(line.text);
        if (seen.length >= 3) ac.abort();
      }
      expect(seen.join("\n")).toContain("worker started");
      expect(seen.join("\n")).toContain("processed job 1");
      expect(seen.join("\n")).not.toContain(secretVal);
    });
  });

  describe("drift", () => {
    it("ignores HPA spec.replicas, opscrew-ci image updates, and Secret.data — zero false drift after CI deploy", async () => {
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        deployed: true,
        hpa: { minReplicas: 2, maxReplicas: 6, targetCpuPercent: 70 },
      });
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      // 1. Simulate HPA scaling Deployment.spec.replicas to 5 live in the cluster.
      const liveDep = cluster.get("apps/v1", "Deployment", "shop-web");
      if (!liveDep) throw new Error("missing shop-web");
      (liveDep.spec as Record<string, unknown>).replicas = 5;
      cluster.put(liveDep);

      // 2. Simulate CI deploy updating containers[].image with fieldManager=opscrew-ci.
      cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE_CI);

      // 3. Simulate Secret.data containing opaque data in cluster.
      const liveSecret = cluster.get("v1", "Secret", "shop-env");
      if (!liveSecret) throw new Error("missing shop-env");
      liveSecret.data = { EXTRA_KEY: Buffer.from("live-secret-value").toString("base64") };
      cluster.put(liveSecret);

      const report = await runDrift(deps, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
          },
        },
      });

      expect(report.provider).toBe("kubernetes");
      expect(report.clean).toBe(true);
      expect(report.kubernetes?.diffs).toEqual([]);
      expect(report.kubernetes?.conflicts).toEqual([]);
      expect(report.kubernetes?.orphans).toEqual([]);
      expect(report.kubernetes?.preservedCiImages).toEqual([
        {
          kind: "Deployment",
          name: "shop-web",
          containerName: "web",
          liveImage: TEST_K8S_IMAGE_CI,
        },
      ]);
      const rendered = renderDriftReport(report, plan);
      expect(rendered).toContain('Kubernetes namespace "shop-prod"');
      expect(rendered).not.toContain("live-secret-value");
    });

    it("finds nothing changed after a deploy in a checkout without OpsCrew's local records", async () => {
      // As provision left it before the first image: the cron job waits, suspended.
      const plan = testKubernetesPlan({
        deployed: true,
        cron: [{ name: "report", schedule: "0 4 * * *", command: "node report.js", enabled: true }],
      });
      const { deps, cluster, services } = await kubernetesProject({ plan });
      await provisionKubernetes(deps, plan, { services });
      for (const kind of ["Deployment", "CronJob"] as const) {
        await applyCiImageUpdate(cluster.createClient(deps.redactor), {
          namespace: "shop-prod",
          owner: { app: "shop", environment: "prod" },
          target: {
            apiVersion: kind === "CronJob" ? "batch/v1" : "apps/v1",
            kind,
            name: kind === "CronJob" ? "shop-cron-report" : "shop-web",
          },
          containers: [{ name: kind === "CronJob" ? "report" : "web", image: TEST_K8S_IMAGE_CI }],
        });
      }
      await rm(kubernetesRecordFile(deps.paths));

      const report = await runDrift(deps, { services });
      expect(report.files).toEqual({ changed: [], created: [] });
      expect(report.kubernetes?.diffs).toEqual([]);
      expect(report.clean).toBe(true);
    });

    it("names the volume and the Secret of a database the plan dropped, as no difference", async () => {
      const { deps, cluster, services } = await kubernetesProject({
        plan: testKubernetesPlan({ deployed: true, database: { sizeGb: 1 } }),
      });
      const plan = testKubernetesPlan({ deployed: true });
      await provisionKubernetes(
        deps,
        testKubernetesPlan({ deployed: true, database: { sizeGb: 1 } }),
        { services },
      );
      await writeArtifact("plan", deps.paths.files.plan, plan);
      await provisionKubernetes(deps, plan, { services });
      expect(cluster.get("v1", "PersistentVolumeClaim", "shop-db-db")).toBeDefined();
      const report = await runDrift(deps, { services });
      expect(report.kubernetes?.orphans).toEqual([]);
      expect(report.clean).toBe(true);
      const text = renderDriftReport(report, plan);
      expect(text).toContain("PersistentVolumeClaim/shop-db-db and Secret/shop-db-db");
      expect(text).toContain("`opscrew destroy --delete-data`");
    });

    it("reports a resource of someone else's under a name of the app's, and goes on", async () => {
      const plan = testKubernetesPlan({ deployed: true });
      const { deps, cluster, services } = await kubernetesProject({ plan });
      await provisionKubernetes(deps, plan, { services });
      const service = cluster.get("v1", "Service", "shop-web");
      if (service === undefined) throw new Error("no Service");
      cluster.put({ ...service, metadata: { name: "shop-web", namespace: "shop-prod" } });
      const report = await runDrift(deps, { services });
      expect(report.clean).toBe(false);
      expect(report.kubernetes?.conflicts).toEqual([
        expect.objectContaining({ kind: "Service", name: "shop-web" }),
      ]);
      expect(renderDriftReport(report, plan)).toContain("OpsCrew didn't make it for this app");
    });

    it("reports manifest diffs, orphaned OpsCrew resources, and newly added GitOps markers", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      // Add an orphaned OpsCrew-labeled ConfigMap and modify Service port.
      cluster.put({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
          name: "shop-stale-cm",
          namespace: "shop-prod",
          labels: {
            [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
            [OPSCREW_APP_LABEL]: "shop",
            [OPSCREW_ENV_LABEL]: "prod",
          },
        },
      });
      const svc = cluster.get("v1", "Service", "shop-web");
      if (!svc) throw new Error("missing shop-web service");
      (svc.spec as Record<string, unknown>).type = "NodePort";
      cluster.put(svc);

      const driftWithOrphan = await runDrift(deps, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
          },
        },
      });
      expect(driftWithOrphan.clean).toBe(false);
      expect(driftWithOrphan.kubernetes?.orphans).toEqual([
        { kind: "ConfigMap", name: "shop-stale-cm" },
      ]);
      expect(driftWithOrphan.kubernetes?.diffs.some((d) => d.kind === "Service")).toBe(true);

      // Now add a Flux marker and verify drift reports the GitOps conflict cleanly.
      cluster.put({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
          name: "flux-owned",
          namespace: "shop-prod",
          labels: { "kustomize.toolkit.fluxcd.io/name": "prod-apps" },
        },
      });
      const driftWithGitOps = await runDrift(deps, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
          },
        },
      });
      expect(driftWithGitOps.clean).toBe(false);
      expect(driftWithGitOps.kubernetes?.gitOpsConflicts).toHaveLength(1);
      expect(driftWithGitOps.kubernetes?.gitOpsConflicts[0]?.controller).toBe("flux");
      expect(renderDriftReport(driftWithGitOps, plan)).toContain("GitOps conflict (flux)");
    });
  });
});
