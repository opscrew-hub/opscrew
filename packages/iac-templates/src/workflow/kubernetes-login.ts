// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
/**
 * How a pipeline logs in to the user's Kubernetes cluster: the deploy jobs on GitHub Actions and
 * GitLab CI, and the scheduled check's. On EKS, GKE and AKS OpsCrew's own CLI trades the job's OIDC
 * token for the cluster's (`--login`), so no job needs a cloud's CLI or action. Apart from
 * `./kubernetes`, which renders whole workflows, so that the check can import it.
 */
import {
  type DeployPlan,
  isCloudLoginCluster,
  type KubernetesClusterKind,
} from "@opscrew/plan-schema";
import { secret } from "./shared";

/** The variable a GitLab job's OIDC token is in, which `--login` trades. */
export const K8S_OIDC_TOKEN = "OPSCREW_OIDC_TOKEN";

/** The audience a GitHub Actions job asks its OIDC token for, which `--login` then trades. */
export const K8S_OIDC_AUDIENCE = "OPSCREW_OIDC_AUDIENCE";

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
} as const;

/** True when `clusterKind` authenticates via short-lived cloud OIDC tokens. */
export const isOidcClusterKind = isCloudLoginCluster;

/**
 * The audience of the OIDC token each cloud trades: Google's names the provider (`gcpProvider`, as
 * the pipeline writes the variable's value). AWS's is the issuer's own choice: GitHub's action and
 * AWS's guide use its STS, GitLab's guide the instance's address (`aws`).
 */
export function oidcAudience(
  kind: "eks" | "gke" | "aks",
  { aws, gcpProvider }: { aws: string; gcpProvider: string },
): string {
  return {
    eks: aws,
    gke: `https://iam.googleapis.com/${gcpProvider}`,
    aks: "api://AzureADTokenExchange",
  }[kind];
}

/** The option of OpsCrew's cluster commands that logs in to `kind`; empty with a stored token. */
export const loginFlag = (kind: KubernetesClusterKind): string =>
  isOidcClusterKind(kind) ? ` --login ${kind}` : "";

/** What each cloud's OIDC login needs besides the cluster's address and certificate. */
export const OIDC_LOGIN: Readonly<Record<"eks" | "gke" | "aks", readonly string[]>> = {
  eks: [K8S_OIDC_VARS.awsRoleArn, K8S_OIDC_VARS.awsRegion, K8S_OIDC_VARS.eksClusterName],
  gke: [K8S_OIDC_VARS.gcpWifProvider, K8S_OIDC_VARS.gcpDeploySa],
  aks: [K8S_OIDC_VARS.azureClientId, K8S_OIDC_VARS.azureTenantId],
};

/**
 * What a GitHub Actions step of OpsCrew's cluster commands reads: the cluster's address and
 * certificate, and the namespace's token or, on EKS, GKE and AKS, the identity's names and the
 * audience of the token GitHub gives the job.
 */
export function githubClusterEnv(plan: DeployPlan, clusterKind: KubernetesClusterKind): string[] {
  const { token, server, caData } = K8S_DEPLOY_SECRETS;
  const lines = (names: readonly string[]) =>
    names.map((name) => `    ${name}: ${secret(plan, name)}`);
  if (!isOidcClusterKind(clusterKind)) return lines([token, server, caData]);
  const audience = oidcAudience(clusterKind, {
    aws: "sts.amazonaws.com",
    gcpProvider: secret(plan, K8S_OIDC_VARS.gcpWifProvider),
  });
  return [
    ...lines([server, caData, ...OIDC_LOGIN[clusterKind]]),
    `    ${K8S_OIDC_AUDIENCE}: ${audience}`,
  ];
}
