// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions and GitLab CI expressions, not JavaScript templates.
import {
  type DeployPlan,
  DeployPlanSchema,
  type KubernetesClusterKind,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import {
  K8S_SECRET_HASH_ANNOTATION,
  type K8sObject,
  renderKubernetesManifests,
} from "../kubernetes";
import {
  buildKubernetesCiImagePatches,
  deploySecretNamesFor,
  K8S_CI_FIELD_MANAGER,
  K8S_DEPLOY_SECRETS,
  renderGitLabPipeline,
  renderWorkflow,
  renderWorkflowFiles,
} from "./index";
import { opscrewCliPackageSpec } from "./kubernetes";
import { templateOf } from "./template";

type GhaStep = {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  run?: string;
};
type GhaJob = {
  name: string;
  needs?: string | string[];
  if?: string;
  environment?: unknown;
  permissions: Record<string, string>;
  steps: GhaStep[];
};
type GhaWorkflow = {
  on: Record<string, unknown>;
  jobs: Record<string, GhaJob>;
};

const OLD_IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const NEW_IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

function k8sPlan(
  clusterKind: KubernetesClusterKind,
  overrides: {
    cicd?: Record<string, unknown>;
    app?: Record<string, unknown>;
    processes?: Record<string, unknown>;
    target?: Record<string, unknown>;
  } = {},
): DeployPlan {
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  const { snapshots: _dropSnapshots, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    services: [],
    externalServices: ["postgres"],
    app: {
      ...base.app,
      memoryMb: 512,
      releaseCommand: "npx prisma migrate deploy",
      ...overrides.app,
    },
    processes: {
      workers: [
        {
          name: "mail",
          command: "node dist/mail.js",
          source: "user",
          count: 2,
          stopGraceSeconds: 30,
          memoryMb: 256,
          enabled: true,
        },
      ],
      cron: [
        { name: "cleanup", schedule: "0 3 * * *", command: "node dist/cleanup.js", enabled: true },
        { name: "ping", schedule: "*/5 * * * *", route: "/internal/tick", enabled: true },
      ],
      ...overrides.processes,
    },
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop-prod",
      clusterKind,
      ...overrides.target,
    },
    cicd: {
      ...base.cicd,
      ...overrides.cicd,
    },
  });
}

function k8sGitLabPlan(clusterKind: KubernetesClusterKind): DeployPlan {
  const base = k8sPlan(clusterKind);
  return {
    ...base,
    cicd: {
      ...base.cicd,
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: ".gitlab-ci.yml",
    },
  };
}

/** Faithful SSA field-level merge applying a minimal `containers[].image` patch by container name. */
function applySsaImagePatch(
  live: K8sObject,
  patch: ReturnType<typeof buildKubernetesCiImagePatches>[number],
): K8sObject {
  const merged = structuredClone(live);
  const livePodSpec =
    merged.kind === "CronJob"
      ? (
          (
            ((merged.spec as Record<string, unknown>).jobTemplate as Record<string, unknown>)
              .spec as Record<string, unknown>
          ).template as Record<string, unknown>
        ).spec
      : ((merged.spec as Record<string, unknown>).template as Record<string, unknown>).spec;
  const patchContainers =
    patch.kind === "CronJob"
      ? patch.spec.jobTemplate.spec.template.spec.containers
      : patch.spec.template.spec.containers;
  const liveContainers = (livePodSpec as Record<string, unknown>).containers as Array<
    Record<string, unknown>
  >;

  for (const incoming of patchContainers) {
    const existing = liveContainers.find((c) => c.name === incoming.name);
    if (existing !== undefined) {
      existing.image = incoming.image;
    }
  }
  return merged;
}

describe("Kubernetes CI/CD workflows (T11108)", () => {
  const ALL_FIVE_CLUSTERS: readonly KubernetesClusterKind[] = ["eks", "gke", "aks", "doks", "k3s"];

  it.each(ALL_FIVE_CLUSTERS)(
    "renders valid GitHub Actions workflow for %s with ZERO kubectl and ZERO admin kubeconfig",
    (clusterKind) => {
      const plan = k8sPlan(clusterKind);
      const files = renderWorkflowFiles(plan, testContext());
      expect(files).toHaveLength(1);
      const file = files[0];
      expect(file.path).toBe(".github/workflows/opscrew-deploy.yml");
      expect(file.template).toEqual(templateOf("gha-kubernetes"));

      // Never uses kubectl or any admin kubeconfig.
      expect(file.content).not.toMatch(/\bkubectl\b/i);
      expect(file.content).not.toMatch(/kubeconfig|k3s\.yaml|cluster-admin|system:masters/i);

      const doc = parse(file.content) as GhaWorkflow;
      expect(Object.keys(doc.jobs)).toEqual([
        "branch",
        "changes",
        "paused",
        "build",
        "verify",
        "deploy",
        "prune",
        "label",
      ]);

      const deploy = doc.jobs.deploy;
      expect(deploy).toBeDefined();
      const expectedSpec = opscrewCliPackageSpec(testContext().opscrewVersion);
      const deployStep = deploy?.steps.find((s) => s.id === "deploy");
      expect(deployStep?.run).toContain(`npx --yes '${expectedSpec}' k8s ci-deploy`);
      expect(deployStep?.run).not.toContain("npx --yes opscrew k8s");
      expect(deployStep?.run).toContain(`--field-manager ${K8S_CI_FIELD_MANAGER}`);
      expect(deployStep?.run).toContain("--force-image-only");
      expect(deployStep?.run).toContain("--namespace 'shop-prod'");
      expect(deployStep?.run).toContain("--release-job 'opscrew/k8s/release-job.yaml'");
      // Skips release Job on rollback.
      expect(deployStep?.run).toContain('if [[ "$MODE" != "rollback" ]]; then');

      // Every login value comes from the environment's secrets, which one approval lists.
      expect(file.content).not.toMatch(/vars\.OPSCREW_(K8S|AWS|EKS|GCP|AZURE)/);
      for (const name of deploySecretNamesFor(plan)) {
        expect(file.content).toContain(`secrets.${name}`);
      }

      // OpsCrew's own CLI trades GitHub's token: no cloud's action or program in the job.
      const audience = {
        eks: "sts.amazonaws.com",
        gke: "https://iam.googleapis.com/${{ secrets.OPSCREW_GCP_WIF_PROVIDER }}",
        aks: "api://AzureADTokenExchange",
      }[clusterKind as string];
      expect(file.content).not.toMatch(/aws-actions\/|google-github-actions\/|azure\/login/);
      expect(deployStep?.run).not.toMatch(/\b(aws|gcloud|az|kubelogin|gke-gcloud-auth-plugin) /);
      expect(deployStep?.env?.OPSCREW_OIDC_AUDIENCE).toBe(audience);
      if (audience === undefined) {
        expect(file.content).not.toContain("--login");
      } else {
        expect(deploy?.permissions).toMatchObject({ "id-token": "write" });
        expect(deployStep?.run).toContain(`--login ${clusterKind}`);
      }

      // The identity's names per cluster kind.
      if (clusterKind === "eks") {
        expect(deploySecretNamesFor(plan)).toEqual([
          "OPSCREW_BUILD_ENV",
          "OPSCREW_BUILD_SECRETS",
          "OPSCREW_K8S_SERVER",
          "OPSCREW_K8S_CA_DATA",
          "OPSCREW_AWS_DEPLOY_ROLE_ARN",
          "OPSCREW_AWS_REGION",
          "OPSCREW_EKS_CLUSTER_NAME",
        ]);
      } else if (clusterKind === "gke") {
        expect(deploySecretNamesFor(plan).slice(2)).toEqual([
          "OPSCREW_K8S_SERVER",
          "OPSCREW_K8S_CA_DATA",
          "OPSCREW_GCP_WIF_PROVIDER",
          "OPSCREW_GCP_DEPLOY_SA",
        ]);
      } else if (clusterKind === "aks") {
        expect(deploySecretNamesFor(plan).slice(2)).toEqual([
          "OPSCREW_K8S_SERVER",
          "OPSCREW_K8S_CA_DATA",
          "OPSCREW_AZURE_CLIENT_ID",
          "OPSCREW_AZURE_TENANT_ID",
        ]);
      } else {
        // DOKS / k3s: namespace-scoped SA token auth, no id-token: write needed.
        expect(deploy?.permissions).not.toHaveProperty("id-token");
        expect(deployStep?.env).toMatchObject({
          [K8S_DEPLOY_SECRETS.token]: "${{ secrets.OPSCREW_K8S_TOKEN }}",
          [K8S_DEPLOY_SECRETS.server]: "${{ secrets.OPSCREW_K8S_SERVER }}",
          [K8S_DEPLOY_SECRETS.caData]: "${{ secrets.OPSCREW_K8S_CA_DATA }}",
        });
        expect(deploySecretNamesFor(plan)).toEqual([
          "OPSCREW_BUILD_ENV",
          "OPSCREW_BUILD_SECRETS",
          "OPSCREW_K8S_TOKEN",
          "OPSCREW_K8S_SERVER",
          "OPSCREW_K8S_CA_DATA",
        ]);
      }
    },
  );

  it.each(ALL_FIVE_CLUSTERS)(
    "renders valid GitLab CI deploy + rollback pipeline for %s with ZERO kubectl and ZERO admin kubeconfig",
    (clusterKind) => {
      const plan = k8sGitLabPlan(clusterKind);
      const file = renderGitLabPipeline(plan, testContext());
      expect(file.path).toBe(".gitlab-ci.yml");
      expect(file.template).toEqual({ id: "gitlab-kubernetes", revision: 2 });
      // Also reachable via renderWorkflow(plan, ctx) through PIPELINES["gitlab-ci"].
      expect(renderWorkflow(plan, testContext())).toEqual(file);

      // Zero kubectl, zero admin kubeconfig.
      expect(file.content).not.toMatch(/\bkubectl\b/i);
      expect(file.content).not.toMatch(/kubeconfig|k3s\.yaml|cluster-admin|system:masters/i);

      // Multi-document YAML (spec:inputs header + pipeline body) parses cleanly.
      const docs = parseAllDocuments(file.content).map((d) => d.toJS() as Record<string, unknown>);
      expect(docs).toHaveLength(2);
      const pipeline = docs[1] as Record<string, Record<string, unknown>>;

      const deploy = pipeline.deploy as Record<string, unknown>;
      const rollback = pipeline.rollback as Record<string, unknown>;
      expect(deploy).toBeDefined();
      expect(rollback).toBeDefined();

      const expectedSpec = opscrewCliPackageSpec(testContext().opscrewVersion);
      const deployScript = (deploy.script as string[]).join("\n");
      const rollbackScript = (rollback.script as string[]).join("\n");
      expect(deployScript).toContain(`npx --yes '${expectedSpec}' k8s ci-deploy`);
      expect(deployScript).not.toContain("npx --yes opscrew k8s");
      expect(deployScript).toContain(`--field-manager ${K8S_CI_FIELD_MANAGER}`);
      expect(deployScript).toContain("--force-image-only");
      expect(deployScript).toContain("--mode deploy");
      expect(deployScript).toContain("--release-job 'opscrew/k8s/release-job.yaml'");

      // Rollback job uses --mode rollback and omits --release-job.
      expect(rollbackScript).toContain(`npx --yes '${expectedSpec}' k8s ci-deploy`);
      expect(rollbackScript).not.toContain("npx --yes opscrew k8s");
      expect(rollbackScript).toContain(`--field-manager ${K8S_CI_FIELD_MANAGER}`);
      expect(rollbackScript).toContain("--mode rollback");
      expect(rollbackScript).not.toContain("--release-job");

      // The adapter trades the job's token itself: node's image has no cloud CLI.
      expect(deployScript).not.toMatch(/\b(aws|gcloud|az|kubelogin|gke-gcloud-auth-plugin) /);
      const audience = {
        eks: "$CI_SERVER_URL",
        gke: "https://iam.googleapis.com/$OPSCREW_GCP_WIF_PROVIDER",
        aks: "api://AzureADTokenExchange",
      }[clusterKind as string];
      if (audience === undefined) {
        expect(deploy?.id_tokens).toBeUndefined();
        expect(deployScript).not.toContain("--login");
      } else {
        expect(deploy?.id_tokens).toEqual({ OPSCREW_OIDC_TOKEN: { aud: audience } });
        expect(deployScript).toContain(` --login ${clusterKind}`);
        expect(rollbackScript).toContain(` --login ${clusterKind}`);
      }
      // GitLab ends a job after an hour unless it says otherwise.
      expect(deploy.timeout).toBe("2 hours");
      for (const name of deploySecretNamesFor(plan).slice(2)) expect(deployScript).toContain(name);
    },
  );

  it("reads another environment's own GitLab variables under the adapter's names", () => {
    const base = k8sGitLabPlan("gke");
    const plan: DeployPlan = {
      ...base,
      environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
      cicd: { ...base.cicd, workflowPath: ".gitlab/opscrew-deploy-staging.yml" },
    };
    const pipeline = parse(renderGitLabPipeline(plan, testContext()).content) as Record<
      string,
      { script: string[]; id_tokens: unknown }
    >;
    const deploy = pipeline["deploy-staging"];
    expect(deploy?.script).toContain('export OPSCREW_K8S_SERVER="${OPSCREW_STAGING_K8S_SERVER:-}"');
    expect(deploy?.id_tokens).toEqual({
      OPSCREW_OIDC_TOKEN: {
        aud: "https://iam.googleapis.com/$OPSCREW_STAGING_GCP_WIF_PROVIDER",
      },
    });
  });

  it("preserves probes, resources, securityContext, envFrom, HPA omitted replicas, and opscrew.dev/secret-hash across a CI image update", () => {
    const secretHash = "c".repeat(64);
    const plan = k8sPlan("eks", {
      target: {
        hpa: {
          minReplicas: 2,
          maxReplicas: 6,
          targetCpuPercent: 75,
        },
      },
    });

    // Render initial opscrew-owned manifests with in-memory secret-hash annotation.
    const initial = renderKubernetesManifests(plan, {
      image: OLD_IMAGE,
      secretHash,
    });

    // Build minimal CI patches (fieldManager=opscrew-ci&force=true).
    const patches = buildKubernetesCiImagePatches(plan, NEW_IMAGE);
    // Covers web Deployment, mail worker Deployment, and command CronJob (NOT route CronJob).
    expect(patches.map((p) => `${p.kind}/${p.metadata.name}`)).toEqual([
      "Deployment/shop-web",
      "Deployment/shop-worker-mail",
      "CronJob/shop-cron-cleanup",
    ]);

    // Every CI patch touches ONLY containers[].image — never probes/resources/securityContext/envFrom/annotations/replicas.
    for (const patch of patches) {
      const json = JSON.stringify(patch);
      expect(json).not.toContain("readinessProbe");
      expect(json).not.toContain("livenessProbe");
      expect(json).not.toContain("resources");
      expect(json).not.toContain("securityContext");
      expect(json).not.toContain("envFrom");
      expect(json).not.toContain(K8S_SECRET_HASH_ANNOTATION);
      expect(json).not.toContain("replicas");
    }

    // Apply CI image patches over the opscrew-owned live manifests and assert all opscrew fields remain intact.
    const webBefore = initial.manifests.find(
      (m) => m.kind === "Deployment" && m.metadata.name === "shop-web",
    ) as K8sObject;
    const webPatch = patches.find(
      (p) => p.kind === "Deployment" && p.metadata.name === "shop-web",
    ) as (typeof patches)[0];
    expect(webBefore).toBeDefined();
    expect(webPatch).toBeDefined();

    const webAfter = applySsaImagePatch(webBefore, webPatch);
    const templateBefore = (webBefore.spec as Record<string, unknown>).template as Record<
      string,
      unknown
    >;
    const templateAfter = (webAfter.spec as Record<string, unknown>).template as Record<
      string,
      unknown
    >;
    const containerBefore = (
      (templateBefore.spec as Record<string, unknown>).containers as Array<Record<string, unknown>>
    )[0];
    const containerAfter = (
      (templateAfter.spec as Record<string, unknown>).containers as Array<Record<string, unknown>>
    )[0];

    // Image updated to NEW_IMAGE.
    expect(containerAfter?.image).toBe(NEW_IMAGE);
    // HPA-managed spec.replicas remains omitted.
    expect(webAfter.spec).not.toHaveProperty("replicas");
    // Every opscrew-owned field is preserved byte-for-byte.
    expect(containerAfter?.readinessProbe).toEqual(containerBefore?.readinessProbe);
    expect(containerAfter?.livenessProbe).toEqual(containerBefore?.livenessProbe);
    expect(containerAfter?.resources).toEqual(containerBefore?.resources);
    expect(containerAfter?.securityContext).toEqual(containerBefore?.securityContext);
    expect(containerAfter?.envFrom).toEqual(containerBefore?.envFrom);
    expect((templateAfter.metadata as Record<string, unknown>).annotations).toEqual({
      [K8S_SECRET_HASH_ANNOTATION]: secretHash,
    });

    // Worker Deployment also preserves resources, securityContext, envFrom, and secret-hash.
    const workerBefore = initial.manifests.find(
      (m) => m.kind === "Deployment" && m.metadata.name === "shop-worker-mail",
    ) as K8sObject;
    const workerPatch = patches.find(
      (p) => p.kind === "Deployment" && p.metadata.name === "shop-worker-mail",
    ) as (typeof patches)[0];
    const workerAfter = applySsaImagePatch(workerBefore, workerPatch);
    const workerTmplBefore = (workerBefore.spec as Record<string, unknown>).template as Record<
      string,
      unknown
    >;
    const workerTmplAfter = (workerAfter.spec as Record<string, unknown>).template as Record<
      string,
      unknown
    >;
    const workerContainerBefore = (
      (workerTmplBefore.spec as Record<string, unknown>).containers as Array<
        Record<string, unknown>
      >
    )[0];
    const workerContainerAfter = (
      (workerTmplAfter.spec as Record<string, unknown>).containers as Array<Record<string, unknown>>
    )[0];
    expect(workerContainerAfter?.image).toBe(NEW_IMAGE);
    expect(workerContainerAfter?.resources).toEqual(workerContainerBefore?.resources);
    expect(workerContainerAfter?.securityContext).toEqual(workerContainerBefore?.securityContext);
    expect(workerContainerAfter?.envFrom).toEqual(workerContainerBefore?.envFrom);
    expect((workerTmplAfter.metadata as Record<string, unknown>).annotations).toEqual({
      [K8S_SECRET_HASH_ANNOTATION]: secretHash,
    });

    // Command CronJob updates image while preserving schedule, timeZone, resources, securityContext, envFrom.
    const cronBefore = initial.manifests.find(
      (m) => m.kind === "CronJob" && m.metadata.name === "shop-cron-cleanup",
    ) as K8sObject;
    const cronPatch = patches.find(
      (p) => p.kind === "CronJob" && p.metadata.name === "shop-cron-cleanup",
    ) as (typeof patches)[0];
    const cronAfter = applySsaImagePatch(cronBefore, cronPatch);
    const cronContainerBefore = (
      (
        (
          (
            ((cronBefore.spec as Record<string, unknown>).jobTemplate as Record<string, unknown>)
              .spec as Record<string, unknown>
          ).template as Record<string, unknown>
        ).spec as Record<string, unknown>
      ).containers as Array<Record<string, unknown>>
    )[0];
    const cronContainerAfter = (
      (
        (
          (
            ((cronAfter.spec as Record<string, unknown>).jobTemplate as Record<string, unknown>)
              .spec as Record<string, unknown>
          ).template as Record<string, unknown>
        ).spec as Record<string, unknown>
      ).containers as Array<Record<string, unknown>>
    )[0];
    expect(cronContainerAfter?.image).toBe(NEW_IMAGE);
    expect(cronContainerAfter?.resources).toEqual(cronContainerBefore?.resources);
    expect(cronContainerAfter?.securityContext).toEqual(cronContainerBefore?.securityContext);
    expect(cronContainerAfter?.envFrom).toEqual(cronContainerBefore?.envFrom);
    expect(cronAfter.spec?.timeZone).toBe("Etc/UTC");
    expect(cronAfter.spec?.concurrencyPolicy).toBe("Forbid");
  });

  it("signs the image and tags the deploy on GitHub when the plan says so", () => {
    const plan = k8sPlan("k3s", { cicd: { deployTags: { enabled: true, release: false } } });
    const jobs = (each: DeployPlan) =>
      Object.values((parse(renderWorkflow(each, testContext()).content) as GhaWorkflow).jobs)
        .flatMap(({ steps }) => steps)
        .map(({ run }) => run ?? "")
        .join("\n");
    const signed = jobs({ ...plan, supplyChain: { ...plan.supplyChain, sign: true } });
    expect(signed).toContain('cosign sign --yes "$IMAGE"');
    expect(signed).toContain("deploy-");
    expect(jobs(k8sPlan("k3s"))).not.toContain("cosign sign");
  });

  it("pins rendered CI workflows to ctx.opscrewVersion when supplied (S2)", () => {
    const customCtx = { ...testContext(), opscrewVersion: "0.2.19" };
    const gha = renderWorkflow(k8sPlan("k3s"), customCtx);
    expect(gha.content).toContain("npx --yes 'opscrew@0.2.19' k8s ci-deploy");
    const gl = renderGitLabPipeline(k8sGitLabPlan("k3s"), customCtx);
    expect(gl.content).toContain("npx --yes 'opscrew@0.2.19' k8s ci-deploy");
  });
});
