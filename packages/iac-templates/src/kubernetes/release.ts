import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import { releaseLimitMinutes } from "../release-task/limit";
import {
  commonLabels,
  containerEnv,
  containerResources,
  containerSecurityContext,
  containerStart,
  DEFAULT_K8S_MEMORY_MB,
  imagePullSecretsBlock,
  imageUser,
  type K8sObject,
  k8sAppSecretName,
  k8sWorkloadName,
  kubernetesTarget,
  podSecurityContext,
  sanitizeK8sName,
  selectorLabels,
  type WorkloadRenderOptions,
  waitForDatabases,
  workloadImage,
} from "./workloads";

/** Options for rendering the `batch/v1` release `Job`. */
export interface ReleaseJobRenderOptions extends WorkloadRenderOptions {
  /**
   * Optional deterministic run suffix (e.g., short commit or plan hash) appended to the `Job`
   * name so each release creates a fresh immutable `batch/v1` `Job`.
   */
  readonly releaseRunId?: string;
}

/** Deterministic `batch/v1` release `Job` name (`<= 63` chars, DNS-1123 compliant). */
export function k8sReleaseJobName(plan: DeployPlan, releaseRunId?: string): string {
  if (releaseRunId === undefined || releaseRunId.trim() === "") {
    return k8sWorkloadName(plan.app.name, "release");
  }
  const suffix = sanitizeK8sName(releaseRunId, 12);
  return k8sWorkloadName(plan.app.name, `release-${suffix}`);
}

/**
 * Name of the `Secret` with the release command's own login to the databases in the namespace, which
 * owns their tables (ADR 0037). Undefined without such a database.
 */
export function k8sReleaseSecretName(plan: DeployPlan): string | undefined {
  return plan.app.releaseCommand === undefined || kubernetesDatabases(plan).length === 0
    ? undefined
    : k8sWorkloadName(plan.app.name, "release-env");
}

/**
 * Renders a `batch/v1` release `Job` gated before workload rollout (`FR-11105`) when
 * `plan.app.releaseCommand` is set.
 *
 * - `backoffLimit: 0`, `restartPolicy: "Never"` (never blindly retries a half-applied migration).
 * - `activeDeadlineSeconds` derived from `deploy.releaseTimeoutMinutes`.
 * - `ttlSecondsAfterFinished: 86400` (keeps failed Job logs inspectable for 24h without leaking).
 */
export function renderReleaseJob(
  plan: DeployPlan,
  opts: ReleaseJobRenderOptions,
): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  const command = plan.app.releaseCommand;
  if (command === undefined) return undefined;

  const image = workloadImage(opts);
  const labels = commonLabels(plan, "release");
  const matchLabels = selectorLabels(plan, "release");
  const ownLogin = k8sReleaseSecretName(plan);

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: k8sReleaseJobName(plan, opts.releaseRunId),
      namespace: target.namespace,
      labels,
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: releaseLimitMinutes(plan) * 60,
      ttlSecondsAfterFinished: 86400,
      template: {
        metadata: { labels: { ...labels, ...matchLabels } },
        spec: {
          restartPolicy: "Never",
          securityContext: podSecurityContext(imageUser(plan, opts)),
          ...imagePullSecretsBlock(opts.imagePullSecrets),
          ...waitForDatabases(plan),
          containers: [
            {
              name: "release",
              image,
              ...containerStart(plan, command),
              ...containerEnv(plan),
              envFrom: [
                { secretRef: { name: k8sAppSecretName(plan) } },
                // The later one wins where both name a variable.
                ...(ownLogin === undefined ? [] : [{ secretRef: { name: ownLogin } }]),
              ],
              resources: containerResources(plan.app.memoryMb ?? DEFAULT_K8S_MEMORY_MB),
              securityContext: containerSecurityContext(),
            },
          ],
        },
      },
    },
  };
}
