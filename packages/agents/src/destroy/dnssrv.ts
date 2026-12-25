/**
 * `opscrew destroy` with the domain in OpsCrew Managed DNS (#187), on a server OpsCrew created and
 * on the user's own: after the teardown, the records OpsCrew wrote for this deployment go through
 * their own removal plan. A refusal or failure leaves the teardown standing; what stays is answered
 * for the "What remains" list.
 */
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { createDnssrvClient, type DnssrvClient } from "../dnssrv/client";
import { readDnssrvEdge, recordDnssrvEdge } from "../dnssrv/edge";
import { dnssrvTargetDomain, removeDnssrvRecords } from "../dnssrv/records";
import type { ServerAddress } from "../shared";

export async function removeDeploymentRecords(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: DnssrvClient | undefined,
  /** The deployment's address, read before the teardown forgot it. */
  address: ServerAddress | undefined,
): Promise<string[]> {
  const domain = dnssrvTargetDomain(plan);
  if (plan.dns.provider !== "dnssrv" || domain === undefined) return [];
  const label = plan.environment?.previews !== undefined ? `*.${domain}` : domain;
  const edge = await readDnssrvEdge(deps.paths, plan);
  try {
    const { left } = await removeDnssrvRecords(deps, {
      client: client ?? createDnssrvClient(deps),
      plan,
      command: "opscrew destroy",
      phase: "provision",
      address,
      ...(edge === undefined ? {} : { edge }),
    });
    await recordDnssrvEdge(deps.paths, plan, undefined);
    if (left.length === 0) return [];
    if (plan.dns.edge !== undefined && edge === undefined) {
      return [
        `records at ${label} in OpsCrew Managed DNS (${left.join("; ")}): OpsCrew has no record of this deployment's edge on this computer, so it left them; delete them in the OpsCrew dashboard if they were this app's`,
      ];
    }
    return [
      address === undefined
        ? `records at ${label} in OpsCrew Managed DNS (${left.join("; ")}): OpsCrew has no record of this deployment's address on this computer, so it left them; delete them in the OpsCrew dashboard if they were this app's`
        : `records at ${label} in OpsCrew Managed DNS that point at another address (${left.join("; ")}): OpsCrew left them, since this deployment did not use that address`,
    ];
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    deps.reporter.warn(error.message);
    return [
      `the records OpsCrew wrote for ${label} in OpsCrew Managed DNS: delete them in the OpsCrew dashboard`,
    ];
  }
}
