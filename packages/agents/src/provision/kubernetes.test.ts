import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OPSCREW_APP_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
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
  FakeEngine,
  FakeK8sCluster,
  makeRequirements,
  nextPostgresFacts,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  testKubernetesPlan,
} from "../testing";
import {
  k8sPlanFile,
  kubernetesRecordFile,
  provisionKubernetes,
  readKubernetesRecord,
} from "./kubernetes";
import { runProvision } from "./run";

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
    const result = await runProvision(deps, {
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
    const result = await runProvision(deps, {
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

  it("orchestrates external Cloudflare Tunnel infra (iac-apply) alongside k8s-apply", async () => {
    const tunnelToken = fakeSecret("cloudflare-token");
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      domain: "shop.example.com",
      dnsProvider: "cloudflare",
      tunnel: "cloudflare",
    });
    const approvals = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: approvals });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await mkdir(join(deps.paths.root, plan.infra.dir), { recursive: true });
    await writeFile(join(deps.paths.root, plan.infra.dir, "main.tf"), "# test\n");

    const engine = new FakeEngine({
      changes: [
        {
          address: "cloudflare_zero_trust_tunnel_cloudflared.app",
          type: "cloudflare_zero_trust_tunnel_cloudflared",
          name: "app",
          provider: "registry.opentofu.org/cloudflare/cloudflare",
          action: "create",
        },
      ],
      outputs: { tunnel_token: tunnelToken },
    });
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });

    const result = await provisionKubernetes(deps, plan, {
      services: {
        engine: async () => engine,
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      },
    });

    expect(result.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.k8sApplied).toBe(true);
    // Two distinct approvals: external iac-apply + k8s-apply.
    expect(approvals.requests.map((r) => r.kind)).toContain("iac-apply");
    expect(approvals.requests.map((r) => r.kind)).toContain("k8s-apply");
    // Tunnel Secret was created in cluster memory without leaking token to disk.
    expect(cluster.get("v1", "Secret", "shop-cloudflared-token")).toBeDefined();
    const cloudflaredYaml = await readFile(
      join(deps.paths.root, "opscrew/k8s/cloudflared.yaml"),
      "utf8",
    );
    expect(cloudflaredYaml).not.toContain(tunnelToken);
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

    const result = await provisionKubernetes(deps, plan, {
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

  it("refuses provision when no pinned image digest is supplied or when an all-zero digest is passed (B1)", async () => {
    const plan = testKubernetesPlan({ namespace: "shop-prod" });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });

    await expect(
      provisionKubernetes(deps, plan, {
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    await expect(
      provisionKubernetes(deps, plan, {
        image: `ghcr.io/acme/shop@sha256:${"0".repeat(64)}`,
        services: { kubernetes: { client: cluster.createClient(deps.redactor) } },
      }),
    ).rejects.toThrow(/placeholder/i);
  });

  it("never plans the infrastructure of the server the app had before", async () => {
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      domain: "shop.example.com",
      dnsProvider: "cloudflare",
    });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await mkdir(join(deps.paths.root, plan.infra.dir), { recursive: true });
    await writeFile(
      join(deps.paths.root, plan.infra.dir, "main.tf"),
      '# Generated by OpsCrew from opscrew/plan.yaml. You own this code\nmodule "server" {}\n',
    );
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const result = await provisionKubernetes(deps, plan, {
      planOnly: true,
      services: {
        engine: async () => {
          throw new Error("the earlier server's infrastructure was planned");
        },
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: TEST_K8S_IMAGE,
          randomBytes: () => TEST_VALUE_KEY,
        },
      },
    });
    expect(result.planHash).toBeUndefined();
    expect(result.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.reporter.text()).toContain("describes the server this app had before");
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

    const planOnly = await provisionKubernetes(deps, plan, {
      planOnly: true,
      services: { kubernetes: k8sSvc },
    });
    expect(planOnly.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cluster.get("v1", "Secret", "shop-cloudflared-token")).toBeUndefined();

    const applied = await provisionKubernetes(deps, plan, {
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

    // S1: On a fresh first `--plan-only` with an external Cloudflare IaC engine (before the
    // tunnel exists), return the external `planHash` + `later` cleanly instead of throwing.
    const freshDeps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", freshDeps.paths.files.plan, plan);
    await mkdir(join(freshDeps.paths.root, plan.infra.dir), { recursive: true });
    await writeFile(join(freshDeps.paths.root, plan.infra.dir, "main.tf"), "# test\n");
    const freshEngine = new FakeEngine({
      changes: [
        {
          address: "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.main",
          type: "cloudflare_zero_trust_tunnel_cloudflared",
          name: "main",
          provider: "registry.opentofu.org/cloudflare/cloudflare",
          action: "create",
        },
      ],
      outputs: {},
    });
    const deferred = await provisionKubernetes(freshDeps, plan, {
      planOnly: true,
      services: {
        engine: async () => freshEngine,
        kubernetes: k8sSvc,
      },
    });
    expect(deferred.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(deferred.k8sPlanHash).toBeUndefined();
    expect(deferred.k8sApplied).toBe(false);
    expect(deferred.later).toHaveLength(1);
    expect(deferred.later?.[0]?.why).toMatch(/tunnel token/i);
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

    const res = await provisionKubernetes(deps, plan, {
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
