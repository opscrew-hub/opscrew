import type { DeployPlan } from "@opscrew/plan-schema";
import { releaseLimitMinutes } from "../release-task/limit";
import { hasReleaseDbEnv } from "../workflow/shared";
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
  k8sReleaseDbSecretName,
  k8sWorkloadName,
  kubernetesTarget,
  podSecurityContext,
  sanitizeK8sName,
  selectorLabels,
  type WorkloadRenderOptions,
  workloadImage,
} from "./workloads";

/** Options for rendering the `batch/v1` release `Job`. */
export interface ReleaseJobRenderOptions extends WorkloadRenderOptions {
  /**
   * Mounts the separate DB-owner `Secret` (`<app>-release-db-env`) after the runtime env `Secret`
   * so migrations run with owner privileges while runtime Pods stay least-privilege (ADR 0037).
   */
  readonly separateReleaseDbLogin?: boolean;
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
 * Renders a `batch/v1` release `Job` gated before workload rollout (`FR-11105`) when
 * `plan.app.releaseCommand` is set.
 *
 * - `backoffLimit: 0`, `restartPolicy: "Never"` (never blindly retries a half-applied migration).
 * - `activeDeadlineSeconds` derived from `deploy.releaseTimeoutMinutes`.
 * - `ttlSecondsAfterFinished: 86400` (keeps failed Job logs inspectable for 24h without leaking).
 * - Mounts the separate DB-owner `Secret` when ADR 0037 `logins: "separate"` is active.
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
  const separateDb = opts.separateReleaseDbLogin === true || hasReleaseDbEnv(plan);

  const envFrom: Array<{ secretRef: { name: string } }> = [
    { secretRef: { name: k8sAppSecretName(plan) } },
    ...(separateDb ? [{ secretRef: { name: k8sReleaseDbSecretName(plan) } }] : []),
  ];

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
          containers: [
            {
              name: "release",
              image,
              ...containerStart(plan, command),
              ...containerEnv(plan),
              envFrom,
              resources: containerResources(plan.app.memoryMb ?? DEFAULT_K8S_MEMORY_MB),
              securityContext: containerSecurityContext(),
            },
          ],
        },
      },
    },
  };
}
