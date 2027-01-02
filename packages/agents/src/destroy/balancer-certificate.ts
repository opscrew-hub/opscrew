/**
 * `opscrew destroy` and the certificate OpsCrew uploaded to the provider for the app's load balancer
 * (feature 126): no infrastructure state knows it, and a private key shouldn't stay behind. It is
 * listed with the teardown, approved by its own hash under the app's name typed, and deleted by its
 * recorded id once the load balancer that used it is gone.
 */
import type { ApprovalRecord, LoadBalancerApi } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { planProvider, providerProfile } from "../providers";
import {
  loadBalancerCertificateDeletion,
  loadBalancerCertificateDeletionHash,
  resolveLoadBalancerApi,
} from "../provision/load-balancer";
import type { ProvisionServices } from "../provision/types";
import { requestApproval } from "../shared/approvals";

/** The certificate the teardown removes. */
export interface BalancerCertificateRemoval {
  app: string;
  /** What is deleted, in words; what it says when OpsCrew can't, for "What remains". */
  text: string;
  byHand: string;
  /** Absent when OpsCrew can't delete it: no id of it is recorded. */
  delete?: { id: string; hash: string; api: LoadBalancerApi; detail?: string };
}

/** The removal of the certificate `plan` records; undefined without one. */
export function planBalancerCertificateRemoval(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "loadBalancers" | "provider">,
): BalancerCertificateRemoval | undefined {
  const recorded = plan.deployment.loadBalancer;
  const deletion =
    recorded === undefined ? undefined : loadBalancerCertificateDeletion(plan, recorded);
  const hash =
    recorded === undefined ? undefined : loadBalancerCertificateDeletionHash(plan, recorded);
  if (recorded === undefined || deletion === undefined || hash === undefined) return undefined;
  const { displayName, consoleUrl } = providerProfile(planProvider(plan));
  const id = recorded.certificateId;
  const which = `"${deletion.name}"${id === undefined ? "" : ` (id ${id})`}`;
  // By its id only: a certificate of this name may be the user's own.
  const api = id === undefined ? undefined : resolveLoadBalancerApi(deps, plan, services);
  return {
    app: plan.app.name,
    text: `The certificate OpsCrew uploaded to ${displayName} for the load balancer goes too, with its private key: ${which}.`,
    byHand: `The load balancer's certificate ${which} at ${displayName}, with its private key: delete it by hand at ${consoleUrl}`,
    ...(id === undefined || api?.deleteCertificate === undefined
      ? {}
      : {
          delete: {
            id,
            hash,
            api,
            ...(recorded.certificateSha256 === undefined
              ? {}
              : { detail: `sha256 ${recorded.certificateSha256}` }),
          },
        }),
  };
}

/** Its approval, before anything is deleted; the deletion follows the infrastructure's. */
export async function approveBalancerCertificateRemoval(
  deps: PhaseDeps,
  removal: BalancerCertificateRemoval | undefined,
  command: string,
): Promise<ApprovalRecord | undefined> {
  if (removal?.delete === undefined) return undefined;
  const { hash } = removal.delete;
  return requestApproval(deps, {
    kind: "iac-apply",
    title: `Delete the certificate of ${removal.app}'s load balancer`,
    details: [
      removal.text,
      "OpsCrew deletes it after the load balancer.",
      `Certificate delete plan hash: ${hash}`,
    ].join("\n"),
    hash,
    guard: { allowDestroy: true, confirmPhrase: removal.app },
    refused: {
      plan: "deletion of the load balancer's certificate",
      unchanged: "Nothing was deleted.",
      again: command,
    },
  });
}

/**
 * Deletes it, approved by {@link approveBalancerCertificateRemoval}; one that is gone already is
 * done. Returns what is left for the user to delete: the rest of the teardown goes on.
 */
export async function removeBalancerCertificate(
  deps: PhaseDeps,
  removal: BalancerCertificateRemoval | undefined,
): Promise<string[]> {
  if (removal === undefined) return [];
  if (removal.delete === undefined) return [`${removal.byHand}.`];
  const { id, hash, api, detail } = removal.delete;
  await deps.approvals.assertApprovedPlan(hash, { allowDestroy: true });
  let deleted: boolean | undefined;
  try {
    deleted = await api.deleteCertificate?.(id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = error instanceof OpsCrewError && error.hint ? ` ${error.hint}` : "";
    const reason = `${message}${hint}`;
    const left = deps.redactor.redact(
      `${removal.byHand}. OpsCrew's own try failed: ${reason.replace(/\.$/, "")}.`,
    );
    deps.reporter.warn(left);
    return [left];
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "delete load balancer origin certificate",
    phase: "provision",
    target: id,
    decision: "approved",
    detail: [deleted === true ? "deleted" : "already gone", detail].filter(Boolean).join(", "),
  });
  deps.reporter.success(
    deleted === true
      ? "Deleted the load balancer's certificate."
      : "The load balancer's certificate was gone already.",
  );
  return [];
}
