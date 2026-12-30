/**
 * The login the deploy workflow reaches the user's cluster with (feature 111, T11116): the
 * namespace's `opscrew-deployer` token, or on EKS, GKE and AKS the cloud identity its OIDC token is
 * traded for. An admin's kubeconfig is never stored: a credential that reaches beyond the namespace
 * is refused.
 */
import {
  assertNamespaceRbac,
  createK8sClient,
  createK8sTransport,
  inspectTokenExpiry,
  type K8sConnectionConfig,
} from "@opscrew/connector-kubernetes";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  isOidcClusterKind,
  K8S_DEPLOY_SECRETS,
  K8S_OIDC_VARS,
  kubernetesDeploySecretsFor,
  kubernetesTarget,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { kubernetesBootstrapRbacPath } from "../design/kubernetes";
import type { KubernetesServices } from "./kubernetes-client";

/** A token for the workflow alone, when the user's own login to the cluster isn't one. */
export const CI_TOKEN_VAR = "OPSCREW_K8S_CI_TOKEN";

/** The workflow's cluster login, by the names it reads ({@link kubernetesDeploySecretsFor}). */
export interface WorkflowLogin {
  readonly secrets: Readonly<Record<string, string>>;
  /** Which of them are only addresses and names, which a job's log may show. */
  readonly plain: readonly string[];
  /** What the approval says of them. */
  readonly about: string;
}

const CLUSTER_NAMES = { eks: "EKS", gke: "GKE", aks: "AKS" } as const;

/** Where each value of a cloud's login is found. */
const OIDC_SOURCES: Readonly<Record<string, string>> = {
  [K8S_OIDC_VARS.awsRoleArn]:
    "the ARN of the IAM role that trusts this repository's OIDC tokens and has an EKS access entry for the namespace alone",
  [K8S_OIDC_VARS.awsRegion]: "the cluster's AWS region",
  [K8S_OIDC_VARS.eksClusterName]: "the cluster's name in EKS",
  [K8S_OIDC_VARS.gcpWifProvider]:
    "the workload identity provider's full name (projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>)",
  [K8S_OIDC_VARS.gcpDeploySa]: "the e-mail of the service account the namespace's Role is bound to",
  [K8S_OIDC_VARS.azureClientId]:
    "the client ID of the app registration that has a federated credential for this repository",
  [K8S_OIDC_VARS.azureTenantId]: "your Microsoft Entra tenant's ID",
  [K8S_OIDC_VARS.azureSubscriptionId]: "the subscription's ID",
};

/**
 * The login the workflow gets, checked before any change. A token is tried against the cluster:
 * one that may do anything outside the namespace, or too little in it, is refused as in every
 * other command. The cloud's identity can't be tried from here; the workflow makes the same check
 * before it changes anything.
 * @throws OpsCrewError `CREDENTIALS_MISSING` naming every value that isn't set.
 */
export async function workflowLogin(
  deps: Pick<PhaseDeps, "clock" | "env" | "redactor" | "reporter">,
  plan: DeployPlan,
  input: { connection: K8sConnectionConfig; services?: KubernetesServices | undefined },
): Promise<WorkflowLogin> {
  const { connection, services } = input;
  const { clusterKind, namespace } = kubernetesTarget(plan);
  const names = kubernetesDeploySecretsFor(plan);
  const cluster: Readonly<Record<string, string>> = {
    [K8S_DEPLOY_SECRETS.server]: connection.clusterServer,
    [K8S_DEPLOY_SECRETS.caData]: Buffer.from(connection.caPem, "utf8").toString("base64"),
  };
  if (isOidcClusterKind(clusterKind)) {
    const wanted = names.filter((name) => cluster[name] === undefined);
    const missing = wanted.filter((name) => !deps.env[name]?.trim());
    const kind = CLUSTER_NAMES[clusterKind];
    if (missing.length > 0) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        [
          `The deploy workflow logs in to ${kind} with a short-lived OIDC token, and OpsCrew doesn't know the identity yet. Nothing was changed. Set:`,
          ...missing.map((name) => `  ${name}: ${OIDC_SOURCES[name]}`),
        ].join("\n"),
        {
          hint: "The Kubernetes page of OpsCrew's guide shows how to make the identity and bind it to the namespace's opscrew-deployer Role. None of these values is a password. Then run the command again.",
        },
      );
    }
    return {
      secrets: {
        ...cluster,
        ...Object.fromEntries(wanted.map((name) => [name, deps.env[name]?.trim() as string])),
      },
      plain: names,
      about: `The workflow logs in to ${kind} with the OIDC token of its own run: these are the cluster's address and certificate and the identity's name, and none is a password. Before it changes anything it checks that the identity reaches the namespace ${namespace} alone.`,
    };
  }
  const own = deps.env[CI_TOKEN_VAR]?.trim();
  const token = own || (connection.auth.kind === "bearer" ? connection.auth.token : undefined);
  const mint = `kubectl create token opscrew-deployer -n ${namespace} --duration=2160h`;
  if (token === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      "The deploy workflow needs a token of the namespace's opscrew-deployer account, and your own login to the cluster is a certificate or a program on this computer. Nothing was changed.",
      {
        hint: `Apply ${kubernetesBootstrapRbacPath(plan)} with your admin login if you haven't, run \`${mint}\`, set ${CI_TOKEN_VAR} to its answer and run the command again.`,
      },
    );
  }
  deps.redactor.addLiteral(token, own ? CI_TOKEN_VAR : K8S_DEPLOY_SECRETS.token);
  if (own) {
    const auth = { kind: "bearer" as const, token };
    const transport = services?.transport ?? createK8sTransport({ ...connection, auth });
    await assertNamespaceRbac(createK8sClient(transport, { redactor: deps.redactor }), namespace);
  }
  const expiry = inspectTokenExpiry(token, { now: deps.clock.now(), namespace });
  if (expiry.expired === true) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `The token for the deploy workflow expired at ${expiry.expiresAt}. Nothing was changed.`,
      { hint: `Run \`${mint}\`, set ${CI_TOKEN_VAR} to its answer and run the command again.` },
    );
  }
  const until =
    expiry.expiresAt === undefined
      ? "It has no end date OpsCrew can read."
      : `It works until ${expiry.expiresAt}: before that, run \`${mint}\`, set ${CI_TOKEN_VAR} and run \`opscrew provision\` again, or deploys fail.`;
  if (expiry.expiringSoon === true) {
    deps.reporter.warn(`The deploy workflow's token to the cluster ends soon. ${until}`);
  }
  return {
    secrets: { ...cluster, [K8S_DEPLOY_SECRETS.token]: token },
    plain: Object.keys(cluster),
    about: `${listText(Object.keys(cluster))} are the cluster's address and certificate. ${K8S_DEPLOY_SECRETS.token} is a token that works in the namespace ${namespace} alone, never an admin's kubeconfig. ${until}`,
  };
}
