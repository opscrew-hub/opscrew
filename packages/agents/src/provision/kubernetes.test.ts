import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OPSCREW_APP_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError, PlantedRepositoryError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  buildKubernetesOption,
  KUBERNETES_ETCD_ENCRYPTION_NOTE,
  KUBERNETES_HPA_METRICS_NOTE,
  kubernetesBootstrapRbacPath,
  kubernetesDisclosureLines,
  writeKubernetesBootstrapRbac,
} from "../design/kubernetes";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  makeRequirements,
  nextPostgresFacts,
  ScriptedApprovalHandler,
  ScriptedRunner,
  TEST_K8S_IMAGE,
  testKubernetesPlan,
} from "../testing";
import {
  k8sPlanFile,
  kubernetesRecordFile,
  provisionKubernetes,
  readKubernetesRecord,
} from "./kubernetes";
import { resolveKubernetesImage } from "./kubernetes-client";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x33);

describe("design/kubernetes", () => {
  it("produces disclosure lines and a valid DesignOption for Kubernetes targets", () => {
    const plan = testKubernetesPlan({
      clusterKind: "k3s",
      namespace: "shop-prod",
      hpa: { minReplicas: 2, maxReplicas: 6, targetCpuPercent: 75 },
    });
    if (plan.target.provider !== "kubernetes") throw new Error("expected kubernetes target");

    const disclosures = kubernetesDisclosureLines(plan.target);
    expect(disclosures).toContain(KUBERNETES_ETCD_ENCRYPTION_NOTE);
    expect(disclosures).toContain(KUBERNETES_HPA_METRICS_NOTE);
    expect(disclosures.some((l) => l.includes("opscrew-deployer"))).toBe(true);
    expect(disclosures.some((l) => l.includes("kubectl create token"))).toBe(true);
    expect(disclosures.some((l) => l.includes("Ingress NGINX is retired"))).toBe(true);
    expect(disclosures.some((l) => l.includes("NetworkPolicy"))).toBe(true);

    const facts = nextPostgresFacts();
    const requirements = makeRequirements({
      provider: "kubernetes",
      region: undefined,
      dnsProvider: "none",
    });

    const option = buildKubernetesOption({
      facts,
      requirements,
      target: plan.target,
      now: new Date("2026-10-11T12:00:00.000Z"),
    });
    expect(option.target.provider).toBe("kubernetes");
    expect(option.cost.monthly.amount).toBe(0);
    expect(option.tradeoffs).toContain(KUBERNETES_ETCD_ENCRYPTION_NOTE);
  });

  it("writes deterministic opscrew/k8s/bootstrap-rbac.yaml with namespace-scoped Role only", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      hpa: { minReplicas: 1, maxReplicas: 4 },
    });

    const { file, disclosures } = await writeKubernetesBootstrapRbac(deps, plan);
    expect(file.path).toBe(kubernetesBootstrapRbacPath(plan));
    expect(disclosures.length).toBeGreaterThan(0);

    const onDisk = await readFile(join(deps.paths.root, file.path), "utf8");
    expect(onDisk).toContain("kind: ServiceAccount");
    expect(onDisk).toContain("kind: Role");
    expect(onDisk).toContain("kind: RoleBinding");
    expect(onDisk).toContain("namespace: shop-prod");
    expect(onDisk).not.toContain("kind: ClusterRole");
    expect(onDisk).not.toMatch(/^\s*-\s+serviceaccounts\/token\b/m);
  });
});

describe("provision/kubernetes", () => {
  it("supports --plan-only, writes secret-free manifests, and returns k8sPlanHash without mutating the cluster", async () => {
    const apiSecret = fakeSecret("stripe-live-key");
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      env: [{ name: "API_SECRET", secret: true, source: "user" }],
    });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      approvalHandler: approvals,
    });
    const envFile = join(deps.paths.root, ".env.prod.test");
    await writeFile(envFile, `API_SECRET=${apiSecret}\n`);
    deps.env.OPSCREW_APP_ENV_FILE = envFile;
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const { result } = await provisionKubernetes(deps, plan, {
      planOnly: true,
      services: {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
        },
      },
    });

    expect(result.applied).toBe(false);
    expect(result.k8sApplied).toBe(false);
    expect(result.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    // Cluster was only dry-run, never mutated.
    expect(cluster.objects.size).toBe(0);
    // Committed manifests omit secret-hash annotation and never contain plaintext secrets.
    const webYaml = await readFile(
      join(deps.paths.root, "opscrew/k8s/web-deployment.yaml"),
      "utf8",
    );
    expect(webYaml).not.toContain(OPSCREW_SECRET_HASH_ANNOTATION);
    expect(webYaml).not.toContain(apiSecret);
    const rbacYaml = await readFile(
      join(deps.paths.root, "opscrew/k8s/bootstrap-rbac.yaml"),
      "utf8",
    );
    expect(rbacYaml).toContain("kind: Role");
    // Saved K8sPlan contains keyed fingerprints only, zero plaintext secrets.
    const savedPlan = await readFile(k8sPlanFile(deps.paths, result.k8sPlanHash as string), "utf8");
    expect(savedPlan).not.toContain(apiSecret);
    // No k8s-apply approval requested during --plan-only.
    expect(approvals.requests.some((r) => r.kind === "k8s-apply")).toBe(false);
  });

  it("applies approved k8s-apply plan, runs release Job, and writes non-secret .opscrew/kubernetes.<env>.json", async () => {
    const apiSecret = fakeSecret("stripe-live-key");
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      releaseCommand: "pnpm db:migrate",
      env: [{ name: "API_SECRET", secret: true, source: "user" }],
    });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      approvalHandler: approvals,
    });
    const envFile = join(deps.paths.root, ".env.prod.test");
    await writeFile(envFile, `API_SECRET=${apiSecret}\n`);
    deps.env.OPSCREW_APP_ENV_FILE = envFile;
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const { result } = await provisionKubernetes(deps, plan, {
      services: {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });

    expect(result.k8sApplied).toBe(true);
    expect(result.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    const k8sApproval = approvals.requests.find((r) => r.kind === "k8s-apply");
    expect(k8sApproval).toBeDefined();
    expect(k8sApproval?.planHash).toBe(result.k8sPlanHash);
    expect(k8sApproval?.details).not.toContain(apiSecret);

    // Workload and Secret applied in cluster with in-memory secret-hash annotation.
    const webDep = cluster.get("apps/v1", "Deployment", "shop-web");
    expect(webDep).toBeDefined();
    const annotations = (
      (webDep?.spec as Record<string, unknown>)?.template as Record<string, unknown>
    )?.metadata as Record<string, unknown>;
    const podAnnotations = (annotations?.annotations ?? {}) as Record<string, string>;
    expect(podAnnotations[OPSCREW_SECRET_HASH_ANNOTATION]).toMatch(/^[0-9a-f]{64}$/);
    expect(cluster.get("v1", "Secret", "shop-env")).toBeDefined();

    // Machine-local record stores non-secret metadata only.
    const recordRaw = await readFile(kubernetesRecordFile(deps.paths), "utf8");
    expect(recordRaw).not.toContain(apiSecret);
    expect(recordRaw).not.toContain("token");
    const record = await readKubernetesRecord(deps.paths);
    expect(record).toMatchObject({
      clusterServer: cluster.clusterServer,
      clusterCaSha256: cluster.clusterCaSha256,
      namespace: "shop-prod",
      lastDeployedDigest: TEST_K8S_IMAGE,
      lastPlanHash: result.k8sPlanHash,
    });
  });

  it("refuses GitOps-managed namespaces before mutating the cluster", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: approvals });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      liveObjects: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: {
            name: "existing-app",
            namespace: "shop-prod",
            annotations: {
              "argocd.argoproj.io/tracking-id": "my-app:apps/Deployment:shop-prod/existing-app",
            },
          },
        },
      ],
    });

    await expect(
      provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
          },
        },
      }),
    ).rejects.toThrow(/Argo CD/);
    expect(approvals.requests.some((r) => r.kind === "k8s-apply")).toBe(false);
    expect(cluster.patchCalls).toHaveLength(0);
  });

  it("refuses cluster-wide over-privileged credentials in every mode", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      overPrivileged: true,
    });

    await expect(
      provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
          },
        },
      }),
    ).rejects.toThrow(/cluster-wide|over-privileged/i);
    expect(cluster.patchCalls).toHaveLength(0);
  });

  it("stops with nothing changed when k8s-apply approval is refused", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const approvals = new ScriptedApprovalHandler((req) => req.kind !== "k8s-apply");
    const deps = await createTestPhaseDeps({ approvalHandler: approvals });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    await expect(
      provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(cluster.objects.size).toBe(0);
  });

  it("requires allowDestroy + typed confirmation when pruning orphaned OpsCrew resources", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: approvals });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      liveObjects: [
        {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: {
            name: "shop-orphan",
            namespace: "shop-prod",
            labels: {
              [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
              [OPSCREW_APP_LABEL]: "shop",
              [OPSCREW_ENV_LABEL]: "prod",
            },
          },
        },
      ],
    });

    const { result } = await provisionKubernetes(deps, plan, {
      services: {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });

    expect(result.k8sApplied).toBe(true);
    const k8sReq = approvals.requests.find((r) => r.kind === "k8s-apply");
    expect(k8sReq?.allowDestroy).toBe(true);
    expect(k8sReq?.confirmPhrase).toBe("shop");
    expect(cluster.get("v1", "ConfigMap", "shop-orphan")).toBeUndefined();
  });

  it("refuses opscrew dns on Kubernetes targets", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const { runPhaseFlow } = await import("./run");
    await expect(runPhaseFlow(deps, "dns", {})).rejects.toBeInstanceOf(OpsCrewError);
  });

  it("passes on why Git didn't name the repository, for the app's first image", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const asked = async (exitCode: number, stdout: string, stderr = "") => {
      const deps = await createTestPhaseDeps({
        runner: new ScriptedRunner(() => ({ exitCode, stdout, stderr })),
      });
      return resolveKubernetesImage(deps, plan).catch((error: unknown) => error);
    };
    expect(await asked(0, "git@github.com:acme/shop.git\n")).toContain("acme/shop");
    const planted = await asked(
      128,
      "",
      "fatal: cannot use bare repository '/repo/apps/web' (safe.bareRepository is 'explicit')\n",
    );
    expect(planted).toBeInstanceOf(PlantedRepositoryError);
    expect((planted as Error).message).toContain("/repo/apps/web");
    for (const none of [
      await asked(2, "", "error: No such remote 'origin'\n"),
      await asked(0, "\n"),
    ]) {
      expect(none).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(none).not.toBeInstanceOf(PlantedRepositoryError);
      expect((none as Error).message).toContain("Could not determine the repository's owner");
    }
  });

  it("refuses the all-zero digest as the user's own image (B1)", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });

    await expect(
      provisionKubernetes(deps, plan, {
        image: `ghcr.io/acme/shop@sha256:${"0".repeat(64)}`,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      }),
    ).rejects.toThrow(/placeholder/i);
  });

  it("produces deterministic k8sPlanHash across --plan-only and --approve with Cloudflare tunnel, refuses missing tunnel token, and never prunes tunnel Secret (B4)", async () => {
    const tunnelToken = fakeSecret("cloudflare-token", "b4-tunnel");
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      dnsProvider: "cloudflare",
      domain: "shop.example.com",
      tunnel: "cloudflare",
    });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      approvalHandler: approvals,
      env: { OPSCREW_TUNNEL_TOKEN: tunnelToken },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const k8sSvc = {
      client: cluster.createClient(deps.redactor),
      image: TEST_K8S_IMAGE,
      randomBytes: () => TEST_VALUE_KEY,
      wait: { intervalMs: 1, timeoutMs: 5_000 },
    };

    const { result: planOnly } = await provisionKubernetes(deps, plan, {
      planOnly: true,
      services: { kubernetes: k8sSvc },
    });
    expect(planOnly.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cluster.get("v1", "Secret", "shop-cloudflared-token")).toBeUndefined();

    const { result: applied } = await provisionKubernetes(deps, plan, {
      services: { kubernetes: k8sSvc },
    });
    expect(applied.k8sApplied).toBe(true);
    expect(applied.k8sPlanHash).toBe(planOnly.k8sPlanHash);
    expect(cluster.get("v1", "Secret", "shop-cloudflared-token")).toBeDefined();

    // Missing tunnel token must refuse cleanly before planning.
    const noTokenDeps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", noTokenDeps.paths.files.plan, plan);
    await expect(
      provisionKubernetes(noTokenDeps, plan, {
        planOnly: true,
        services: { kubernetes: k8sSvc },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("binds deterministic releaseRunId into the release Job name on provision (B3)", async () => {
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      releaseCommand: "npx prisma migrate deploy",
    });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });

    const { result: res } = await provisionKubernetes(deps, plan, {
      services: {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });
    expect(res.k8sApplied).toBe(true);
    const expectedJobName = `shop-release-${"1".repeat(12)}`;
    expect(cluster.get("batch/v1", "Job", expectedJobName)).toBeDefined();
  });

  it("refuses when connected clusterServer or clusterCaSha256 mismatches .opscrew/kubernetes.<env>.json (L4)", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const clusterA = new FakeK8sCluster({
      namespace: "shop-prod",
      clusterServer: "https://cluster-a.example.com:6443",
      clusterCaSha256: "a".repeat(64),
    });
    await provisionKubernetes(deps, plan, {
      services: {
        kubernetes: {
          client: clusterA.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });

    const clusterB = new FakeK8sCluster({
      namespace: "shop-prod",
      clusterServer: "https://cluster-b.example.com:6443",
      clusterCaSha256: "b".repeat(64),
    });
    await expect(
      provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: clusterB.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      }),
    ).rejects.toThrow(/does not match the recorded cluster/i);
  });
});
