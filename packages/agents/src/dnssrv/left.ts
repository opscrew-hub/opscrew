/**
 * The names an edit of the plan leaves at an edge (#599): the domain changed or went, or its DNS
 * moved out of OpsCrew Managed DNS. The records plan of the new domain never looks at them, and a
 * name that points at an edge which doesn't serve it any more might be claimed by somebody else
 * there. So their records go before the infrastructure plan that takes them off the edge, through a
 * removal plan of their own.
 */
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { thirdPartyEdgeId } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { DnssrvClient } from "./client";
import {
  type DnssrvEdge,
  edgeHostnames,
  edgeRecordFile,
  readRecordedEdge,
  recordDnssrvEdge,
  validationNames,
} from "./edge";
import {
  type DnssrvRecordsOutcome,
  dnssrvRemovalPlan,
  NoDnssrvZoneError,
  removeDnssrvRecords,
} from "./records";

/** What {@link leftAtEdge} found. */
export interface LeftAtEdge {
  /** The app's names there, without the ones that prove a certificate. */
  names: string[];
  /** The edge they point at. */
  displayName: string;
  /** True when their zone can't be read with this token: OpsCrew can't tell, and removes nothing. */
  unseen?: true;
  /** The hash of the removal plan as it is now; none while `unseen`. */
  planHash?: string;
  /** True when the domain the edge was recorded with goes, so that the record goes too. */
  whole: boolean;
  /** The removal's scope: the domain they belong to, every hostname, and the edge. */
  domain: string;
  hostnames: string[];
  edge: DnssrvEdge;
}

/** The recorded names that neither the records plan of `plan` settles nor its edge still serves. */
function namesLeft(
  { id, domain, www, validation }: NonNullable<Awaited<ReturnType<typeof readRecordedEdge>>>,
  plan: DeployPlan,
  teardown: boolean,
): string[] {
  const now = plan.dns.domain;
  const sameEdge = thirdPartyEdgeId(plan) === id;
  const settled = new Set<string>();
  if (now !== undefined && plan.dns.provider === "dnssrv") {
    const proofs = validationNames(now);
    for (const name of [now, ...(now.startsWith("www.") ? [] : [`www.${now}`]), ...proofs]) {
      settled.add(name);
    }
    // The edge loses `www.` in the infrastructure plan, which comes before the records plan.
    if (sameEdge && !plan.dns.www) settled.delete(`www.${now}`);
  } else if (now !== undefined && sameEdge && !teardown) {
    for (const name of [...edgeHostnames(plan), ...validationNames(now)]) settled.add(name);
  }
  return [
    domain,
    ...(www === false || domain.startsWith("www.") ? [] : [`www.${domain}`]),
    ...validation.map(({ name }) => name),
  ].filter((name) => !settled.has(name));
}

const removalOf = (plan: DeployPlan, left: Pick<LeftAtEdge, "domain" | "hostnames" | "edge">) => {
  const { edge: _edge, zone: _zone, ...dns } = plan.dns;
  const { environment: _environment, ...rest } = plan;
  return {
    // Its own zone is found again: the plan names the new domain's.
    plan: {
      ...rest,
      dns: { ...dns, provider: "dnssrv", domain: left.domain, proxied: false },
    } as DeployPlan,
    hostnames: left.hostnames,
    address: undefined,
    edge: left.edge,
  };
};

/**
 * The names that `plan` leaves at the edge as the last apply here recorded it, read-only; undefined
 * with none there. With `teardown` the edge itself goes, whatever the plan says of it.
 */
export async function leftAtEdge(
  deps: Pick<PhaseDeps, "paths">,
  input: { plan: DeployPlan; client: () => DnssrvClient; teardown?: true },
): Promise<LeftAtEdge | undefined> {
  const { plan } = input;
  const recorded = await readRecordedEdge(deps.paths);
  if (recorded === undefined) return undefined;
  const hostnames = namesLeft(recorded, plan, input.teardown === true);
  if (hostnames.length === 0) return undefined;
  const { id: _id, domain, www: _www, ...edge } = recorded;
  const found = {
    displayName: edge.displayName,
    whole: hostnames.includes(domain),
    ...{ domain, hostnames, edge },
  };
  try {
    const { plan: planned } = await dnssrvRemovalPlan(input.client(), removalOf(plan, found));
    if (planned.changes.length === 0) return undefined;
    const there = [...new Set(planned.changes.map(({ hostname }) => hostname))];
    const names = there.filter((name) => !name.startsWith("_acme-challenge."));
    return { ...found, names: names.length > 0 ? names : there, planHash: planned.planHash };
  } catch (error) {
    if (error instanceof NoDnssrvZoneError) return { ...found, names: [domain], unseen: true };
    if (!(error instanceof OpsCrewError) || plan.dns.provider === "dnssrv") throw error;
    throw new OpsCrewError(
      error.code,
      `${domain} pointed at ${edge.displayName} in OpsCrew Managed DNS when this computer last set the app up, and OpsCrew has to look there before anything is taken off ${edge.displayName}. ${error.message}`,
      {
        hint: `${error.hint === undefined ? "" : `${error.hint} `}If the zone is no longer in OpsCrew Managed DNS, delete the file ${edgeRecordFile(deps.paths)} and run the command again.`,
        cause: error,
      },
    );
  }
}

/** Why the names go, for each approval that has to do with it. */
export function leftNote({ names, displayName, unseen }: LeftAtEdge): string {
  const which = listText(names);
  const why = `a name that still points at ${displayName} without being served there might be claimed by somebody else`;
  return unseen === true
    ? `${which} pointed at ${displayName} in OpsCrew Managed DNS, and OpsCrew can't see that zone with this token: ${why}. If the zone is still there, delete the records of ${which} in the OpsCrew dashboard before you approve this.`
    : `${which} ${names.length === 1 ? "leaves" : "leave"} ${displayName}: ${why}. Before this plan is applied, OpsCrew deletes the records of ${which} in OpsCrew Managed DNS, through a plan of its own that it shows next, and nobody reaches the app there from then on. If you refuse that one, nothing changes.`;
}

/**
 * Deletes the records of {@link leftAtEdge}, once their plan is approved with the app's name typed.
 * `planOnly` shows it. Without anything it can see it only forgets the record.
 */
export async function removeLeftAtEdge(
  deps: PhaseDeps,
  left: LeftAtEdge,
  input: {
    plan: DeployPlan;
    client: DnssrvClient;
    command: string;
    phase: PhaseName;
    planOnly?: boolean;
    /** What a refusal says stays as it was. */
    unchanged: string;
  },
): Promise<DnssrvRecordsOutcome> {
  const { client, command, phase, unchanged } = input;
  const planOnly = input.planOnly === true;
  const outcome: DnssrvRecordsOutcome =
    left.unseen === true
      ? { applied: false }
      : await removeDnssrvRecords(deps, {
          client,
          ...removalOf(input.plan, left),
          ...{ command, phase, unchanged, planOnly },
        });
  if (!planOnly && left.whole) await recordDnssrvEdge(deps.paths, input.plan, undefined);
  return outcome;
}
