import { rm } from "node:fs/promises";
import { applyK8s, planK8s } from "@opscrew/connector-kubernetes";
import { OpsCrewError, plural } from "@opscrew/core";
import { kubernetesTarget } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  describeK8sPlan,
  kubernetesRecordFile,
  resolveK8sClient,
  saveK8sPlan,
} from "../provision/kubernetes-client";
import { refusalReason } from "../shared/approvals";
import { recordTeardown, typeNameHint } from "./common";
import type { DestroyOptions, DestroyPreview, DestroyResult } from "./types";

/**
 * `opscrew destroy` for Kubernetes targets (`FR-11109`, ADR 0046, T11111):
 * - Builds a `K8sPlan` (`action: "destroy"`) listing ONLY resources in `target.namespace`
 *   carrying OpsCrew's ownership labels (`app.kubernetes.io/managed-by=opscrew,
 *   opscrew.dev/app=<app>,opscrew.dev/env=<env>`).
 * - Requires `allowDestroy: true` + typed confirmation (`plan.app.name`).
 * - NEVER deletes the `Namespace` itself or any user-owned resources in the namespace.
 * - Reports post-destroy cleanup instructions for the one-time `bootstrap-rbac.yaml` resources.
 */
export async function destroyKubernetes(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  const target = kubernetesTarget(plan);
  const k8sServices = options.services?.kubernetes;
  const appName = plan.app.name;

  deps.reporter.step(
    `Planning Kubernetes teardown in namespace "${target.namespace}" (OpsCrew-labeled resources only)`,
  );
  const { client } = await resolveK8sClient(deps, plan, k8sServices);
  const planResult = await planK8s(client, {
    action: "destroy",
    app: appName,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: [],
    secrets: [],
  });

  const bootstrapCleanup = `The Namespace "${target.namespace}", its bootstrap RBAC (ServiceAccount/Role/RoleBinding "opscrew-deployer"), and any non-OpsCrew resources stay untouched. To remove the bootstrap RBAC afterwards with your admin context: \`kubectl delete -f opscrew/k8s/bootstrap-rbac.yaml\`.`;

  if (planResult.plan.prune.length === 0) {
    await rm(kubernetesRecordFile(deps.paths), { force: true });
    deps.reporter.info(
      `No OpsCrew-managed resources were found in namespace "${target.namespace}".`,
    );
    return {
      destroyed: [],
      secretsRemoved: [],
      remaining: [bootstrapCleanup],
      k8sPlan: planResult.hash,
    };
  }

  // Defense-in-depth: guarantee Namespace is never in the prune list.
  if (planResult.plan.prune.some((ref) => ref.kind === "Namespace")) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refusing to delete Namespace "${target.namespace}": OpsCrew destroy never deletes a Kubernetes Namespace.`,
    );
  }

  await saveK8sPlan(deps.paths, planResult.plan, planResult.hash);

  const resourceChanges = planResult.plan.prune.map((ref) => ({
    address: `${ref.kind}/${ref.name}`,
    type: ref.kind,
    name: ref.name,
    provider: "kubernetes",
    action: "delete" as const,
  }));

  const preview: DestroyPreview = {
    name: appName,
    provider: "kubernetes",
    deleteProtection: false,
    resources: resourceChanges,
    snapshot: false,
    confirmPrompt: `Type "${appName}" to delete ${plural(resourceChanges.length, "OpsCrew-managed resource")} in namespace "${target.namespace}" (the Namespace itself and user-owned resources will NOT be deleted):`,
  };

  if (options.confirm !== undefined) {
    const confirmed = await options.confirm(preview);
    if (!confirmed) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The Kubernetes teardown was not confirmed. Nothing in namespace "${target.namespace}" was deleted.`,
        { hint: typeNameHint(appName) },
      );
    }
  }

  const details = deps.redactor.redact(
    [
      describeK8sPlan(planResult, plan),
      `Namespace "${target.namespace}" and any user-owned resources without OpsCrew labels will NOT be deleted.`,
    ].join("\n"),
  );

  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Delete ${plural(resourceChanges.length, "OpsCrew-managed resource")} of ${appName} in namespace "${target.namespace}"`,
    details,
    planHash: planResult.hash,
    allowDestroy: true,
    confirmPhrase: appName,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The Kubernetes teardown was not approved${refusalReason(approval)}. Nothing in namespace "${target.namespace}" was deleted.`,
      { hint: typeNameHint(appName) },
    );
  }
  await deps.approvals.assertApprovedK8sPlan(planResult.hash, { allowDestroy: true });

  deps.reporter.step(
    `Deleting ${plural(resourceChanges.length, "OpsCrew-managed resource")} in namespace "${target.namespace}"`,
  );
  const applyResult = await applyK8s(client, planResult.plan, {
    approvedHash: planResult.hash,
    allowDestroy: true,
    confirmPhrase: appName,
    expectedConfirmPhrase: appName,
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "destroy Kubernetes workloads",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} deleted=${applyResult.pruned.length} hash=${applyResult.planHash.slice(0, 12)}`,
  });

  await recordTeardown(deps, plan, [approval], {
    summary: `Deleted ${plural(applyResult.pruned.length, "OpsCrew-managed resource")} in namespace "${target.namespace}".`,
    forgetAddress: false,
  });
  // Nothing runs there any more: the app may now go to another namespace or cluster.
  await rm(kubernetesRecordFile(deps.paths), { force: true });

  deps.reporter.success(
    `Deleted ${plural(applyResult.pruned.length, "OpsCrew-managed resource")} in namespace "${target.namespace}".`,
  );

  return {
    destroyed: applyResult.pruned.map((ref) => ({
      address: `${ref.kind}/${ref.name}`,
      type: ref.kind,
      name: ref.name,
      provider: "kubernetes",
      action: "delete" as const,
    })),
    secretsRemoved: applyResult.pruned
      .filter((ref) => ref.kind === "Secret")
      .map((ref) => ref.name),
    remaining: [
      bootstrapCleanup,
      "External databases and container registry images are untouched.",
      "The committed manifests under opscrew/k8s/ remain in the repository so `opscrew provision` can redeploy them.",
    ],
    k8sPlan: planResult.hash,
  };
}
