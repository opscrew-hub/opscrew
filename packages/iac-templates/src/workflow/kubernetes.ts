// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash, GitHub Actions, and GitLab CI syntax, not JavaScript templates.
/**
 * CI/CD deploy and rollback workflow renderers for Kubernetes targets (`plan.target.mode ===
 * "kubernetes"`, ADR 0046, Feature 111, FR-11110).
 *
 * - GitHub Actions (`renderKubernetesWorkflow`) and GitLab CI (`renderKubernetesGitLabPipeline`).
 * - OIDC authentication for EKS (`aws-actions/configure-aws-credentials` + `aws eks get-token`),
 *   GKE (`google-github-actions/auth` + `gke-gcloud-auth-plugin`), and AKS (`azure/login` +
 *   `az account get-access-token`) in GitHub Actions. In GitLab CI, OpsCrew's own adapter trades the
 *   job's `id_tokens` token for the cluster's (`--login`), so the job needs no cloud CLI.
 * - Namespace-scoped ServiceAccount token authentication (`OPSCREW_K8S_TOKEN`,
 *   `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`) for DOKS, k3s, and other clusters.
 * - ZERO `kubectl` dependency and ZERO cluster-admin kubeconfig references.
 * - Invokes OpsCrew's own adapter to re-verify namespace RBAC + GitOps absence, run the release
 *   `Job` to completion (skipped on rollback), and update ONLY `containers[].image` via SSA with
 *   `fieldManager=opscrew-ci&force=true` (never pruning, never wiping `fieldManager=opscrew`
 *   fields).
 */
import {
  type DeployPlan,
  githubEnvironmentFor,
  type KubernetesClusterKind,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import {
  assertPinnedImageDigest,
  k8sManifestDir,
  k8sWorkloadName,
  kubernetesTarget,
  requireKubernetesSupport,
  sanitizeK8sName,
} from "../kubernetes";
import { ACTIONS, IMAGES } from "../pins";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import type { RenderContext, RenderedFile } from "../types";
import { buildReads } from "./build";
import { deployJobName } from "./deploy-job";
import { imageScanLines, SCAN_FROM_DOCKER } from "./image-scan";
import { afterDeployJobs, deployJob, jobsBeforeDeploy } from "./jobs";
import { inFolder, pushPaths } from "./paths";
import { dockerBuildLines, GUARD_FUNCTIONS, labelLines } from "./pipeline-shell";
import {
  CHECK_IMAGE,
  cpuCheck,
  deploySecretName,
  environmentName,
  environmentTag,
  imageOutput,
  imageSubpath,
  MODE_ENV,
  promoted,
  promotedAbout,
  ROLLBACK_INPUTS,
  run,
  secret,
  workflowStart,
} from "./shared";
import { templateOf } from "./template";

/**
 * Commit-pinned official cloud OIDC GitHub Actions (matching `packages/providers/{aws,gcp,azure}`
 * workflow pins, avoiding mutable tags).
 */
export const KUBERNETES_WORKFLOW_ACTIONS = {
  configureAwsCredentials:
    "aws-actions/configure-aws-credentials@dc15517bef6b1d2dbba9c6871a971c61ecfbc08e # v6.3.2",
  googleAuth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
  setupGcloud:
    "google-github-actions/setup-gcloud@aa5489c8933f4cc7a4f7d45035b3b1440c9c10db # v3.0.1",
  azureLogin: "azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0",
} as const;

/** Microsoft Entra ID's resource app ID of Azure Kubernetes Service. */
export const AKS_AAD_SERVER_APP_ID = "6dae42f8-4368-4678-94ff-3960e28e3630";

/** Dedicated SSA field manager used exclusively by CI workflows for `containers[].image`. */
export const K8S_CI_FIELD_MANAGER = "opscrew-ci";

/** Fallback OpsCrew CLI package version when `ctx.opscrewVersion` is not supplied (L6, S2). */
export const K8S_CLI_VERSION = "0.2.18";
export const K8S_CLI_PACKAGE_SPEC = `opscrew@${K8S_CLI_VERSION}`;

/** Returns the pinned `opscrew@<version>` npm spec derived from `opscrewVersion` (S2). */
export function opscrewCliPackageSpec(opscrewVersion?: string): string {
  const trimmed = opscrewVersion?.trim();
  return `opscrew@${trimmed !== undefined && trimmed.length > 0 ? trimmed : K8S_CLI_VERSION}`;
}

/** Namespace-scoped ServiceAccount token secrets used by DOKS, k3s, and other clusters. */
export const K8S_DEPLOY_SECRETS = {
  token: "OPSCREW_K8S_TOKEN",
  server: "OPSCREW_K8S_SERVER",
  caData: "OPSCREW_K8S_CA_DATA",
} as const;

/**
 * What the deploy workflow of an EKS, GKE or AKS cluster reads to trade its OIDC token for the
 * cluster's. None of them is a password; they are stored as the environment's secrets beside the
 * others, so one approval lists all of them.
 */
export const K8S_OIDC_VARS = {
  server: "OPSCREW_K8S_SERVER",
  caData: "OPSCREW_K8S_CA_DATA",
  awsRoleArn: "OPSCREW_AWS_DEPLOY_ROLE_ARN",
  awsRegion: "OPSCREW_AWS_REGION",
  eksClusterName: "OPSCREW_EKS_CLUSTER_NAME",
  gcpWifProvider: "OPSCREW_GCP_WIF_PROVIDER",
  gcpDeploySa: "OPSCREW_GCP_DEPLOY_SA",
  azureClientId: "OPSCREW_AZURE_CLIENT_ID",
  azureTenantId: "OPSCREW_AZURE_TENANT_ID",
  azureSubscriptionId: "OPSCREW_AZURE_SUBSCRIPTION_ID",
} as const;

/** The variable a GitLab job's OIDC token is in, which `k8s ci-deploy --login` trades. */
export const K8S_OIDC_TOKEN = "OPSCREW_OIDC_TOKEN";

/** Minimal `containers[].image`-only SSA patch for a Kubernetes Deployment or CronJob. */
export type K8sCiImagePatch =
  | {
      readonly apiVersion: "apps/v1";
      readonly kind: "Deployment";
      readonly metadata: { readonly name: string; readonly namespace: string };
      readonly spec: {
        readonly template: {
          readonly spec: {
            readonly containers: ReadonlyArray<{ readonly name: string; readonly image: string }>;
          };
        };
      };
    }
  | {
      readonly apiVersion: "batch/v1";
      readonly kind: "CronJob";
      readonly metadata: { readonly name: string; readonly namespace: string };
      readonly spec: {
        readonly jobTemplate: {
          readonly spec: {
            readonly template: {
              readonly spec: {
                readonly containers: ReadonlyArray<{
                  readonly name: string;
                  readonly image: string;
                }>;
              };
            };
          };
        };
      };
    };

/** True when `clusterKind` authenticates via short-lived cloud OIDC tokens. */
export function isOidcClusterKind(kind: KubernetesClusterKind): kind is "eks" | "gke" | "aks" {
  return kind === "eks" || kind === "gke" || kind === "aks";
}

/** What each cloud's OIDC login needs besides the cluster's address and certificate. */
const OIDC_LOGIN: Readonly<Record<"eks" | "gke" | "aks", readonly string[]>> = {
  eks: [K8S_OIDC_VARS.awsRoleArn, K8S_OIDC_VARS.awsRegion, K8S_OIDC_VARS.eksClusterName],
  gke: [K8S_OIDC_VARS.gcpWifProvider, K8S_OIDC_VARS.gcpDeploySa],
  aks: [
    K8S_OIDC_VARS.azureClientId,
    K8S_OIDC_VARS.azureTenantId,
    K8S_OIDC_VARS.azureSubscriptionId,
  ],
};

/**
 * The secrets the workflow of a Kubernetes target logs in to the cluster with: its address and
 * certificate, and either the namespace-scoped ServiceAccount's token or, on EKS, GKE and AKS, the
 * identity its OIDC token is traded for.
 */
export function kubernetesDeploySecretsFor(plan: DeployPlan): string[] {
  const { clusterKind } = kubernetesTarget(plan);
  return isOidcClusterKind(clusterKind)
    ? [K8S_DEPLOY_SECRETS.server, K8S_DEPLOY_SECRETS.caData, ...OIDC_LOGIN[clusterKind]]
    : [K8S_DEPLOY_SECRETS.token, K8S_DEPLOY_SECRETS.server, K8S_DEPLOY_SECRETS.caData];
}

/**
 * Deterministic list of workload refs (`apps/v1:Deployment:<name>:<container>` or
 * `batch/v1:CronJob:<name>:<container>`) whose `containers[].image` CI updates.
 * Excludes route-based CronJobs (pinned `curl`) and `cloudflared` (pinned tunnel image).
 */
export function kubernetesCiWorkloadTargets(plan: DeployPlan): Array<{
  readonly apiVersion: "apps/v1" | "batch/v1";
  readonly kind: "Deployment" | "CronJob";
  readonly name: string;
  readonly containerName: string;
}> {
  const targets: Array<{
    readonly apiVersion: "apps/v1" | "batch/v1";
    readonly kind: "Deployment" | "CronJob";
    readonly name: string;
    readonly containerName: string;
  }> = [
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      name: k8sWorkloadName(plan.app.name, "web"),
      containerName: "web",
    },
  ];

  for (const worker of plan.processes.workers) {
    if (!worker.enabled) continue;
    targets.push({
      apiVersion: "apps/v1",
      kind: "Deployment",
      name: k8sWorkloadName(plan.app.name, `worker-${worker.name}`),
      containerName: sanitizeK8sName(worker.name),
    });
  }

  for (const cron of plan.processes.cron) {
    if (!cron.enabled || cron.command === undefined) continue;
    targets.push({
      apiVersion: "batch/v1",
      kind: "CronJob",
      name: k8sWorkloadName(plan.app.name, `cron-${cron.name}`),
      containerName: sanitizeK8sName(cron.name),
    });
  }

  return targets;
}

/**
 * Builds the exact minimal `containers[].image`-only SSA patch payloads that CI applies under
 * `fieldManager=opscrew-ci&force=true`. Contains ONLY `containers[].image` so every
 * `fieldManager=opscrew`-owned field (probes, `resources`, `securityContext`, `envFrom`,
 * `opscrew.dev/secret-hash`, and omitted HPA `spec.replicas`) is preserved untouched.
 */
export function buildKubernetesCiImagePatches(
  plan: DeployPlan,
  image: string,
): readonly K8sCiImagePatch[] {
  const target = kubernetesTarget(plan);
  const pinned = assertPinnedImageDigest(image);

  return kubernetesCiWorkloadTargets(plan).map((entry) => {
    if (entry.kind === "Deployment") {
      return {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: entry.name, namespace: target.namespace },
        spec: {
          template: {
            spec: {
              containers: [{ name: entry.containerName, image: pinned }],
            },
          },
        },
      };
    }
    return {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: { name: entry.name, namespace: target.namespace },
      spec: {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                containers: [{ name: entry.containerName, image: pinned }],
              },
            },
          },
        },
      },
    };
  });
}

/** Formats workload targets as comma-separated `kind/name=container` flags for OpsCrew's adapter. */
function workloadFlags(plan: DeployPlan): string {
  return kubernetesCiWorkloadTargets(plan)
    .map((t) => `${t.kind}/${t.name}=${t.containerName}`)
    .join(",");
}

/**
 * `workflow_dispatch` inputs for Kubernetes: digest, tag, and rollback (no VPS `values_only` or
 * `canary` inputs).
 */
function kubernetesDispatch(promotion: boolean): string[] {
  const fills = promotion
    ? "`opscrew promote` or `opscrew rollback` fills it in."
    : "`opscrew rollback` fills it in.";
  const input = (name: string, description: string) => [
    `      ${name}:`,
    `        description: ${description} ${fills}`,
    `        required: ${promotion}`,
    "        type: string",
    ...(promotion ? [] : ['        default: ""']),
  ];
  return [
    "  workflow_dispatch:",
    "    inputs:",
    ...input(
      ROLLBACK_INPUTS.digest,
      promotion
        ? "The image to deploy, by its digest (sha256:…);"
        : "For a rollback, the image to deploy without a build, by its digest (sha256:…);",
    ),
    ...input(
      ROLLBACK_INPUTS.tag,
      promotion
        ? "The image's commit tag (<commit>, or <commit>-<env> when another environment than prod built it);"
        : "For a rollback, the image's commit tag (<commit>, or <commit>-<env> outside prod; without it, its build's);",
    ),
    `      ${ROLLBACK_INPUTS.rollback}:`,
    "        description: Deploy the image without running the release Job, for a rollback; `opscrew rollback` sets it.",
    "        required: false",
    "        type: boolean",
    "        default: false",
  ];
}

/** Auth steps for GitHub Actions by `target.clusterKind`. Zero admin kubeconfig, zero `kubectl`. */
export function githubAuthSteps(plan: DeployPlan, clusterKind: KubernetesClusterKind): string[] {
  if (clusterKind === "eks") {
    return [
      "- name: Authenticate to AWS via OIDC",
      `  uses: ${KUBERNETES_WORKFLOW_ACTIONS.configureAwsCredentials}`,
      "  with:",
      `    role-to-assume: ${secret(plan, K8S_OIDC_VARS.awsRoleArn)}`,
      `    aws-region: ${secret(plan, K8S_OIDC_VARS.awsRegion)}`,
      "- name: Mint short-lived EKS bearer token",
      "  env:",
      `    EKS_CLUSTER_NAME: ${secret(plan, K8S_OIDC_VARS.eksClusterName)}`,
      ...run([
        "set -euo pipefail",
        'token="$(aws eks get-token --cluster-name "$EKS_CLUSTER_NAME" --output json | jq -er \'.status.token\')"',
        'echo "::add-mask::$token"',
        'printf \'OPSCREW_K8S_TOKEN=%s\\n\' "$token" >> "$GITHUB_ENV"',
      ]),
    ];
  }
  if (clusterKind === "gke") {
    return [
      "- name: Authenticate to Google Cloud via Workload Identity Federation (OIDC)",
      `  uses: ${KUBERNETES_WORKFLOW_ACTIONS.googleAuth}`,
      "  with:",
      `    workload_identity_provider: ${secret(plan, K8S_OIDC_VARS.gcpWifProvider)}`,
      `    service_account: ${secret(plan, K8S_OIDC_VARS.gcpDeploySa)}`,
      "- name: Install gke-gcloud-auth-plugin",
      `  uses: ${KUBERNETES_WORKFLOW_ACTIONS.setupGcloud}`,
      "  with:",
      "    install_components: gke-gcloud-auth-plugin",
      "- name: Mint short-lived GKE bearer token",
      ...run([
        "set -euo pipefail",
        "token=\"$(gke-gcloud-auth-plugin | jq -er '.status.token')\"",
        'echo "::add-mask::$token"',
        'printf \'OPSCREW_K8S_TOKEN=%s\\n\' "$token" >> "$GITHUB_ENV"',
      ]),
    ];
  }
  if (clusterKind === "aks") {
    return [
      "- name: Authenticate to Microsoft Entra ID via OIDC",
      `  uses: ${KUBERNETES_WORKFLOW_ACTIONS.azureLogin}`,
      "  with:",
      `    client-id: ${secret(plan, K8S_OIDC_VARS.azureClientId)}`,
      `    tenant-id: ${secret(plan, K8S_OIDC_VARS.azureTenantId)}`,
      `    subscription-id: ${secret(plan, K8S_OIDC_VARS.azureSubscriptionId)}`,
      "- name: Mint short-lived AKS bearer token",
      ...run([
        "set -euo pipefail",
        `token="$(az account get-access-token --resource ${AKS_AAD_SERVER_APP_ID} --query accessToken --output tsv)"`,
        'echo "::add-mask::$token"',
        'printf \'OPSCREW_K8S_TOKEN=%s\\n\' "$token" >> "$GITHUB_ENV"',
      ]),
    ];
  }
  return [];
}

/**
 * Cluster connection env lines for the GitHub Actions deploy step; with OIDC, the step before it
 * puts the token in the job's environment.
 */
export function githubClusterEnv(plan: DeployPlan, clusterKind: KubernetesClusterKind): string[] {
  const { token, server, caData } = K8S_DEPLOY_SECRETS;
  return [...(isOidcClusterKind(clusterKind) ? [] : [token]), server, caData].map(
    (name) => `    ${name}: ${secret(plan, name)}`,
  );
}

/**
 * Renders the GitHub Actions deploy & rollback workflow for a Kubernetes target
 * (`plan.target.mode === "kubernetes"`, `FR-11110`).
 */
export function renderKubernetesWorkflow(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "builderBranch" | "otherAppDirs" | "buildIgnore" | "railpackConfig"> & {
    readonly opscrewVersion?: string;
  },
): RenderedFile {
  requireKubernetesSupport(plan);
  const target = kubernetesTarget(plan);
  const oidc = isOidcClusterKind(target.clusterKind);
  const dir = k8sManifestDir(plan);
  const hasRelease = plan.app.releaseCommand !== undefined;
  const releaseManifest = `${dir}/release-job.yaml`;
  const workloads = workloadFlags(plan);
  const cliSpec = opscrewCliPackageSpec(ctx.opscrewVersion);

  const permissions = oidc
    ? ["contents: read", "packages: read", "id-token: write"]
    : ["contents: read", "packages: read"];

  const deployArgs = [
    `--namespace ${shellQuote(target.namespace)}`,
    `--app ${shellQuote(plan.app.name)}`,
    `--env ${shellQuote(environmentName(plan))}`,
    '--image "$IMAGE"',
    '--mode "$MODE"',
    `--field-manager ${K8S_CI_FIELD_MANAGER}`,
    "--force-image-only",
    `--workloads ${shellQuote(workloads)}`,
  ];

  const deployScript = [
    "set -euo pipefail",
    ...CHECK_IMAGE,
    "# Re-verify namespace RBAC and GitOps absence, run release Job (deploy mode only),",
    "# and patch ONLY containers[].image via Server-Side Apply (fieldManager=opscrew-ci&force=true).",
    "# Never prunes resources and never modifies fieldManager=opscrew-owned fields.",
    "args=(",
    ...deployArgs.map((arg) => `  ${arg}`),
    ")",
    ...(hasRelease
      ? [
          'if [[ "$MODE" != "rollback" ]]; then',
          `  args+=(--release-job ${shellQuote(releaseManifest)})`,
          "fi",
        ]
      : []),
    `out="$(npx --yes ${cliSpec} k8s ci-deploy "\${args[@]}")"`,
    "printf '%s\\n' \"$out\"",
    "previous=\"$(printf '%s\\n' \"$out\" | sed -n 's/^previous_image=//p' | tail -n 1)\"",
    'echo "previous=$previous" >> "$GITHUB_OUTPUT"',
  ];

  const steps: string[] = [
    `- uses: ${ACTIONS.checkout}`,
    "- name: Set up Node.js for OpsCrew Kubernetes adapter",
    `  uses: ${ACTIONS.setupNode}`,
    "  with:",
    '    node-version: "22"',
    ...githubAuthSteps(plan, target.clusterKind),
    "- id: deploy",
    `  name: Update Kubernetes workloads in namespace ${target.namespace}`,
    "  env:",
    `    IMAGE: ${imageOutput(plan, "image")}`,
    MODE_ENV,
    ...githubClusterEnv(plan, target.clusterKind),
    ...run(deployScript),
  ];

  const reads = [...buildReads(plan, ctx), inFolder(dir)];
  const authSummary = oidc
    ? `authenticates to ${target.clusterKind.toUpperCase()} via short-lived OIDC`
    : `authenticates to ${target.clusterKind} via a namespace-scoped ServiceAccount token`;

  const lines = [
    ...workflowStart(
      plan,
      promoted(plan)
        ? [
            ...promotedAbout(plan, ctx),
            `# ${authSummary} and updates only containers[].image in namespace ${target.namespace} via`,
            `# OpsCrew's Kubernetes adapter (fieldManager=${K8S_CI_FIELD_MANAGER}, force=true, no pruning).`,
          ]
        : [
            `# Builds the app image, pushes it to GitHub Container Registry, ${authSummary}`,
            `# and updates only containers[].image in namespace ${target.namespace} via OpsCrew's`,
            `# Kubernetes adapter (fieldManager=${K8S_CI_FIELD_MANAGER}, force=true, no pruning).`,
          ],
      pushPaths(plan, reads, ctx),
      kubernetesDispatch(promoted(plan)),
    ),
    ...jobsBeforeDeploy(plan, ctx, reads),
    "",
    ...deployJob(
      plan,
      deployJobName(plan),
      permissions,
      "${{ steps.deploy.outputs.previous }}",
      steps,
    ),
    ...afterDeployJobs(plan),
    "",
  ];

  return {
    path: plan.cicd.workflowPath,
    content: lines.join("\n"),
    kind: "workflow",
    template: templateOf("gha-kubernetes"),
  };
}

// --- GitLab CI renderer --------------------------------------------------------------------------

const GITLAB_PIPELINE_INPUTS = {
  mode: {
    variable: "OPSCREW_MODE",
    spec: {
      description: "deploy (the default), or rollback: deploy the image rollback_to names again.",
      options: ["deploy", "rollback"],
      default: "deploy",
    },
  },
  target: {
    variable: "OPSCREW_TARGET",
    spec: {
      description:
        "The GitLab environment to act on (production, staging, <app>-production, …). Empty deploys every environment that follows the branch; a rollback needs one.",
      default: "",
    },
  },
  rollback_to: {
    variable: "OPSCREW_ROLLBACK_TO",
    spec: {
      description: "In a rollback, the digest (sha256:…) of the app's image to deploy again.",
      default: "",
      regex: "^(sha256:[0-9a-f]{64})?$",
    },
  },
  cloud_job: {
    variable: "OPSCREW_CLOUD_JOB",
    spec: {
      description:
        "Set by OpsCrew's dashboard for its own jobs (.gitlab/opscrew-cloud.yml): OpsCrew's deploy jobs then skip.",
      default: "",
    },
  },
  cloud_args: {
    variable: "OPSCREW_CLOUD_ARGS",
    spec: {
      description:
        "Set by OpsCrew's dashboard beside cloud_job: that job's parameters, which only its own file reads.",
      default: "",
    },
  },
  cloud_runner: {
    variable: "OPSCREW_CLOUD_RUNNER",
    spec: {
      description:
        "Set by OpsCrew's dashboard beside cloud_job: the tag of your own runner for that job.",
      default: "",
      regex: "^([A-Za-z0-9._-]{1,64})?$",
    },
  },
} as const;

const GITLAB_DEPLOY_FILES = ".gitlab/opscrew-deploy-*.yml";
const GITLAB_CLOUD_FILE = ".gitlab/opscrew-cloud.yml";
const GITLAB_CLOUD_SKIP = { if: "$OPSCREW_CLOUD_JOB", when: "never" };

function gitlabNameParts(plan: DeployPlan): string[] {
  const env = plan.environment?.name;
  return [plan.app.key, env === "prod" ? undefined : env].filter((part) => part !== undefined);
}

function gitlabRegistrySetup(plan: DeployPlan): string[] {
  const customHost = plan.cicd.registryHost?.trim();
  const subpath = imageSubpath(plan);
  if (customHost && customHost.length > 0) {
    return [
      `REGISTRY_HOST=${shellQuote(customHost)}`,
      `PROJECT_PATH_LOWER="$(printf '%s' "$CI_PROJECT_PATH" | tr '[:upper:]' '[:lower:]')"`,
      `APP_IMAGE_BASE="\${REGISTRY_HOST}/\${PROJECT_PATH_LOWER}${subpath}"`,
    ];
  }
  return ['REGISTRY_HOST="$CI_REGISTRY"', `APP_IMAGE_BASE="$CI_REGISTRY_IMAGE${subpath}"`];
}

/**
 * How a GitLab job logs in to the cluster: its `id_tokens` with the audience each cloud expects,
 * traded for the cluster's token by `k8s ci-deploy --login`, or the ServiceAccount's token. The
 * script takes the environment's own names (`OPSCREW_STAGING_K8S_TOKEN`) for the plain ones.
 */
function gitlabAuthConfig(plan: DeployPlan): {
  readonly idTokens?: Record<string, { readonly aud: string }>;
  readonly authScript: readonly string[];
  readonly loginFlag: string;
} {
  const { clusterKind } = kubernetesTarget(plan);
  const names = kubernetesDeploySecretsFor(plan);
  const authScript = [
    ...names.flatMap((name) => {
      const stored = deploySecretName(plan, name);
      return stored === name ? [] : [`export ${name}="\${${stored}:-}"`];
    }),
    `for name in ${names.join(" ")}; do if [ -z "$(printenv "$name")" ]; then echo "$name is empty: store the deploy secrets with opscrew provision, and check that this branch may read them." >&2; exit 1; fi; done`,
  ];
  if (!isOidcClusterKind(clusterKind)) return { authScript, loginFlag: "" };
  const audience = {
    eks: "$CI_SERVER_URL",
    gke: `https://iam.googleapis.com/$${deploySecretName(plan, K8S_OIDC_VARS.gcpWifProvider)}`,
    aks: "api://AzureADTokenExchange",
  }[clusterKind];
  return {
    idTokens: { [K8S_OIDC_TOKEN]: { aud: audience } },
    authScript,
    loginFlag: ` --login ${clusterKind}`,
  };
}

/**
 * Renders the GitLab CI deploy & rollback pipeline for a Kubernetes target
 * (`plan.target.mode === "kubernetes"`, `plan.cicd.provider === "gitlab-ci"`, `FR-11110`).
 */
export function renderKubernetesGitLabPipeline(
  plan: DeployPlan,
  ctx: RuntimeContext,
): RenderedFile {
  requireKubernetesSupport(plan);
  const target = kubernetesTarget(plan);
  const app = plan.app.name;
  const branch = plan.cicd.branch;
  const envName = githubEnvironmentFor(plan.app.key, plan.environment?.name);
  const parts = gitlabNameParts(plan);
  const root = parts.length === 0;
  const jobId = (id: string) => [id, ...parts].join("-");
  const label = `opscrew-${environmentName(plan)}`;
  const dir = k8sManifestDir(plan);
  const hasRelease = plan.app.releaseCommand !== undefined;
  const releaseManifest = `${dir}/release-job.yaml`;
  const workloads = workloadFlags(plan);
  const auth = gitlabAuthConfig(plan);

  const deployRules = [
    GITLAB_CLOUD_SKIP,
    { if: '$OPSCREW_MODE == "rollback"', when: "never" },
    { if: `$OPSCREW_TARGET && $OPSCREW_TARGET != "${envName}"`, when: "never" },
    { if: `$CI_COMMIT_BRANCH == "${branch}"` },
  ];
  const rollbackIf = `$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "${envName}" && $CI_COMMIT_BRANCH == "${branch}"`;

  const dockerMachine = {
    image: IMAGES.dockerCli.ref,
    services: [IMAGES.dockerDind.ref],
    variables: { DOCKER_TLS_CERTDIR: "/certs" },
  };
  const registryLogin =
    'printf "%s\\n" "$CI_JOB_TOKEN" | docker login "$REGISTRY_HOST" -u "$CI_REGISTRY_USER" --password-stdin';
  const scans = plan.security.imageScan;
  const buildLogin = scans
    ? [
        'DOCKER_CONFIG="$(mktemp -d)"',
        "export DOCKER_CONFIG",
        'agent_logout() { docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"; }',
        "trap agent_logout EXIT",
        registryLogin,
      ]
    : [registryLogin];
  const buildExit = scans ? "agent_logout" : undefined;
  const scan = (image: string) =>
    scans ? ["agent_logout", ...imageScanLines(image, SCAN_FROM_DOCKER)] : [];
  const checkCpu = cpuCheck(
    plan,
    (cpu) => `Give this project an ${cpu} runner. Then retry the job.`,
  );
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$CI_COMMIT_SHA", environmentName(plan))}`;

  const buildJob: Record<string, unknown> = {
    stage: "build",
    ...dockerMachine,
    rules: deployRules,
    script: [
      "set -eu",
      checkCpu,
      ...gitlabRegistrySetup(plan),
      ...buildLogin,
      ...dockerBuildLines(plan, commitTag, buildExit, "$CI_COMMIT_SHA"),
      `docker push "${commitTag}"`,
      `DIGEST="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'echo "APP_IMAGE=$DIGEST" > build.env',
      ...scan('"$DIGEST"'),
    ],
    artifacts: {
      reports: { dotenv: "build.env" },
    },
  };

  const cliSpec = opscrewCliPackageSpec(ctx.opscrewVersion);
  const k8sAdapterCmd = (mode: "deploy" | "rollback", imageVar: string) => {
    const releaseFlag =
      mode === "deploy" && hasRelease ? ` --release-job ${shellQuote(releaseManifest)}` : "";
    return `npx --yes ${cliSpec} k8s ci-deploy --namespace ${shellQuote(target.namespace)} --app ${shellQuote(app)} --env ${shellQuote(environmentName(plan))} --image "${imageVar}" --mode ${mode} --field-manager ${K8S_CI_FIELD_MANAGER} --force-image-only --workloads ${shellQuote(workloads)}${releaseFlag}${auth.loginFlag}`;
  };

  const k8sDeployJob: Record<string, unknown> = {
    stage: "deploy",
    image: IMAGES.nodeAlpine.ref,
    ...(auth.idTokens !== undefined ? { id_tokens: auth.idTokens } : {}),
    needs: [{ job: jobId("build"), artifacts: true }],
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: deployRules,
    script: [
      "set -eu",
      ...auth.authScript,
      `OUT="$(${k8sAdapterCmd("deploy", "$APP_IMAGE")})"`,
      "printf '%s\\n' \"$OUT\"",
      "PREVIOUS=\"$(printf '%s\\n' \"$OUT\" | sed -n 's/^previous_image=//p' | tail -n 1)\"",
      'printf \'SWITCHED=true\\nDEPLOYED_IMAGE=%s\\nPREVIOUS_IMAGE=%s\\n\' "$APP_IMAGE" "$PREVIOUS" > deploy.env',
    ],
    artifacts: { reports: { dotenv: "deploy.env" } },
  };

  const rollbackJob: Record<string, unknown> = {
    stage: "deploy",
    image: IMAGES.nodeAlpine.ref,
    ...(auth.idTokens !== undefined ? { id_tokens: auth.idTokens } : {}),
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: [GITLAB_CLOUD_SKIP, { if: rollbackIf }],
    script: [
      "set -eu",
      ...gitlabRegistrySetup(plan),
      GUARD_FUNCTIONS,
      'safe_word CI_REGISTRY_IMAGE "$APP_IMAGE_BASE"',
      'if [ -z "${OPSCREW_ROLLBACK_TO:-}" ]; then echo "Set rollback_to to the image digest (sha256:...) to roll back to." >&2; exit 1; fi',
      'TARGET_IMAGE="${APP_IMAGE_BASE}@${OPSCREW_ROLLBACK_TO}"',
      'image_digest TARGET_IMAGE "$TARGET_IMAGE" "$APP_IMAGE_BASE"',
      ...auth.authScript,
      `OUT="$(${k8sAdapterCmd("rollback", "$TARGET_IMAGE")})"`,
      "printf '%s\\n' \"$OUT\"",
      "PREVIOUS=\"$(printf '%s\\n' \"$OUT\" | sed -n 's/^previous_image=//p' | tail -n 1)\"",
      'printf \'SWITCHED=true\\nDEPLOYED_IMAGE=%s\\nPREVIOUS_IMAGE=%s\\n\' "$TARGET_IMAGE" "$PREVIOUS" > rollback.env',
    ],
    artifacts: { reports: { dotenv: "rollback.env" } },
  };

  const labels = labelLines(label);
  const labelJob: Record<string, unknown> = {
    stage: "verify",
    ...dockerMachine,
    needs: ["build", "deploy", "rollback"].map((id) => ({
      job: jobId(id),
      artifacts: true,
      optional: true,
    })),
    rules: [GITLAB_CLOUD_SKIP, { if: rollbackIf }, ...deployRules.slice(1)],
    script: [
      "set -eu",
      labels.switched,
      ...gitlabRegistrySetup(plan),
      labels.image,
      registryLogin,
      ...labels.tags,
    ],
  };

  const pipeline: Record<string, unknown> = {
    ...(root
      ? {
          include: [GITLAB_DEPLOY_FILES, GITLAB_CLOUD_FILE].map((local) => ({
            local,
            rules: [{ exists: [local] }],
          })),
          variables: Object.fromEntries(
            Object.entries(GITLAB_PIPELINE_INPUTS).map(([id, input]) => [
              input.variable,
              { value: `$[[ inputs.${id} ]]`, expand: false },
            ]),
          ),
          workflow: {
            rules: [{ if: "$CI_COMMIT_BRANCH" }],
          },
          stages: ["build", "deploy", "verify"],
        }
      : {}),
    [jobId("build")]: buildJob,
    [jobId("deploy")]: k8sDeployJob,
    [jobId("rollback")]: rollbackJob,
    [jobId("label")]: labelJob,
  };

  const header = root
    ? `${stringify(
        {
          spec: {
            inputs: Object.fromEntries(
              Object.entries(GITLAB_PIPELINE_INPUTS).map(([id, input]) => [id, input.spec]),
            ),
          },
        },
        { lineWidth: 0 },
      )}---\n`
    : "";

  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    template: templateOf("gitlab-kubernetes"),
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${header}${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}
