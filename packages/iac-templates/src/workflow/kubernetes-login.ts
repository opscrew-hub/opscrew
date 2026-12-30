// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
/**
 * How a GitHub Actions job logs in to the user's Kubernetes cluster: the deploy workflow's and the
 * scheduled check's. Apart from `./kubernetes`, which renders whole workflows, so that the check can
 * import it.
 */
import type { DeployPlan, KubernetesClusterKind } from "@opscrew/plan-schema";
import { run, secret } from "./shared";

/**
 * Commit-pinned official cloud OIDC GitHub Actions (matching `packages/providers/{aws,gcp,azure}`
 * workflow pins, avoiding mutable tags).
 */
export const KUBERNETES_WORKFLOW_ACTIONS = {
  configureAwsCredentials:
    "aws-actions/configure-aws-credentials@789683517d297d8e6dae7a179e3ab5483a61a739 # v6.3.3",
  googleAuth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
  setupGcloud:
    "google-github-actions/setup-gcloud@aa5489c8933f4cc7a4f7d45035b3b1440c9c10db # v3.0.1",
  azureLogin: "azure/login@dd104cccd42cbd608de2c6d3d0c5822097a29b4e # v3.1.1",
} as const;

/** Microsoft Entra ID's resource app ID of Azure Kubernetes Service. */
export const AKS_AAD_SERVER_APP_ID = "6dae42f8-4368-4678-94ff-3960e28e3630";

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

/** True when `clusterKind` authenticates via short-lived cloud OIDC tokens. */
export function isOidcClusterKind(kind: KubernetesClusterKind): kind is "eks" | "gke" | "aks" {
  return kind === "eks" || kind === "gke" || kind === "aks";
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
