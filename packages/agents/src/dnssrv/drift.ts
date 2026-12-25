/**
 * `opscrew drift` for OpsCrew Managed DNS (#187): the domain's records there against what
 * provision writes for the server's recorded address, or for the edge in front of it (#599),
 * read-only. Each record set that differs is a drifted resource (`delete` when it is gone, `update`
 * when it changed or one is extra); what can't be compared is a note, so the rest of the report
 * still comes.
 */
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { DriftedResource } from "../drift/types";
import { readServerAddresses } from "../shared/server-record";
import { createDnssrvClient, type DnssrvClient } from "./client";
import { readDnssrvEdge } from "./edge";
import { notedTargets } from "./left";
import { dnssrvRecordsPlan, dnssrvTargetDomain } from "./records";

export async function dnssrvDrift(
  deps: Pick<PhaseDeps, "paths" | "fetch" | "env" | "redactor">,
  plan: DeployPlan,
  client: DnssrvClient | undefined,
  notes: string[],
): Promise<DriftedResource[]> {
  if (plan.dns.provider !== "dnssrv" || dnssrvTargetDomain(plan) === undefined) return [];
  const address = (await readServerAddresses(deps.paths)).deployment;
  if (address === undefined) {
    notes.push(
      "OpsCrew has no record of the server's address on this computer, so it did not compare the domain's records in OpsCrew Managed DNS. Run `opscrew provision` here first.",
    );
    return [];
  }
  // Behind an edge the records point there; provision records where on this computer (#599).
  const edge = await readDnssrvEdge(deps.paths, plan);
  if (plan.dns.edge !== undefined && edge === undefined) {
    notes.push(
      "OpsCrew has no record of the edge's hostname on this computer, so it did not compare the domain's records in OpsCrew Managed DNS. Run `opscrew provision` here first.",
    );
    return [];
  }
  const api = client ?? createDnssrvClient(deps);
  try {
    const { plan: planned } = await dnssrvRecordsPlan(
      api,
      plan,
      address,
      undefined,
      undefined,
      edge,
      await notedTargets(deps.paths, plan),
    );
    return planned.changes.map((change) => ({
      address: `dnssrv_record.${change.type}.${change.hostname}`,
      type: "dnssrv_record",
      name: `${change.type} ${change.hostname}`,
      provider: "dnssrv",
      action: change.current.length === 0 ? "delete" : "update",
      attributes: change.current.length === 0 ? [] : ["content"],
    }));
  } catch (error) {
    // A missing or refused token, a limit or a network failure: the rest of the report still comes.
    if (!(error instanceof OpsCrewError)) throw error;
    notes.push(
      `OpsCrew did not compare the domain's records in OpsCrew Managed DNS: ${deps.redactor.redact(error.message)}`,
    );
    return [];
  }
}
