/**
 * The names an edit of the plan leaves at an edge (#599), or at the server itself (#607): the domain changed or went, or its DNS
 * moved out of OpsCrew Managed DNS. The records plan of the new domain never looks at them. So their
 * records go before the infrastructure plan that takes them off the edge, through a removal plan of
 * their own. This computer's record of the last apply says which names those are; without it, the
 * infrastructure state's outputs do ({@link edgeInState}).
 */
import type { PhaseName } from "@opscrew/contracts";
import { listText, normalizeHostName, OpsCrewError, orText } from "@opscrew/core";
import { thirdPartyEdgeId } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServerAddresses, type ServerAddress } from "../shared/server-record";
import type { DnssrvClient } from "./client";
import {
  type DnssrvEdge,
  dnssrvEdgeOf,
  edgeHostnames,
  edgeRecordFile,
  readRecordedEdge,
  readServedNames,
  recordDnssrvEdge,
  recordServedNames,
  validationNames,
} from "./edge";
import {
  type DnssrvRecordsOutcome,
  dnssrvRemovalPlan,
  dnssrvTargetDomain,
  findDnssrvZone,
  NoDnssrvZoneError,
  removeDnssrvRecords,
} from "./records";

/** What {@link leftAtEdge} found. */
export interface LeftAtEdge {
  /** The app's names there, without the ones that prove a certificate. */
  names: string[];
  /** The edge they point at, or "the server". */
  displayName: string;
  /** True when OpsCrew can't read their zone here: it can't tell, and removes nothing. */
  unseen?: true;
  /** The hash of the removal plan as it is now; none while `unseen`. */
  planHash?: string;
  /** True when the domain the edge was recorded with goes, so that the record goes too. */
  whole: boolean;
  /** The removal's scope: the domain they belong to, every hostname, and the edge or the server. */
  domain: string;
  hostnames: string[];
  edge?: DnssrvEdge;
  address?: ServerAddress;
}

type RecordedEdge = NonNullable<Awaited<ReturnType<typeof readRecordedEdge>>>;

/** The infrastructure as the last apply left it, for a computer without a record of the edge. */
export interface EdgeState {
  /** The edge in it, by its provider id; undefined without one. */
  id: string | undefined;
  /** The state's outputs. */
  outputs: () => Promise<Readonly<Record<string, unknown>> | undefined>;
}

/**
 * The edge and the domain it serves, from the state's outputs, which name the edge's address only
 * in front of OpsCrew Managed DNS. Undefined without one.
 */
export async function edgeInState(
  plan: DeployPlan,
  { id, outputs }: EdgeState,
): Promise<RecordedEdge | undefined> {
  if (id === undefined) return undefined;
  const found = await outputs();
  if (found === undefined) return undefined;
  const domain = servedDomain(plan, found.url ?? undefined);
  if (domain === undefined) return undefined;
  const edge = dnssrvEdgeOf(
    { dns: { ...plan.dns, domain, edge: id as DeployPlan["dns"]["edge"] } },
    found,
  );
  if (edge === undefined) return undefined;
  const { displayName, cname, ipv4, ipv6, validation } = edge;
  return {
    ...{ id, domain, displayName, cname },
    ...{ ipv4: [...ipv4], ipv6: [...ipv6], validation: [...validation] },
  };
}

/** The names that the records plan of `plan` settles, or that its edge still serves. */
function settledNames(id: string, plan: DeployPlan, teardown: boolean): Set<string> {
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
  return settled;
}

/**
 * The app's names in the zone of `domain` that point at the edge's hostname besides the ones that
 * are known: only where that hostname is this app's alone (OpsCrew named it), never at one that all
 * apps of an account share. A record OpsCrew didn't create is not looked at.
 */
async function otherNamesAt(
  client: DnssrvClient,
  domain: string,
  cname: string,
): Promise<string[]> {
  if (!cname.startsWith("opscrew-")) return [];
  const { zone } = await findDnssrvZone(client, { dns: { domain } as DeployPlan["dns"] });
  return (await client.records(zone))
    .filter(
      ({ type, content, managedBy }) =>
        managedBy === "opscrew" &&
        (type === "CNAME" || type === "ALIAS") &&
        content.trim().replace(/\.+$/, "").toLowerCase() === cname,
    )
    .map(({ fqdn }) => fqdn);
}

const removalOf = (
  plan: DeployPlan,
  left: Pick<LeftAtEdge, "domain" | "hostnames" | "edge" | "address">,
) => {
  const { edge: _edge, zone: _zone, ...dns } = plan.dns;
  const { environment: _environment, ...rest } = plan;
  return {
    // Its own zone is found again: the plan names the new domain's.
    plan: {
      ...rest,
      dns: { ...dns, provider: "dnssrv", domain: left.domain, proxied: false },
    } as DeployPlan,
    hostnames: left.hostnames,
    address: left.address,
    ...(left.edge === undefined ? {} : { edge: left.edge }),
  };
};

/** The domain the infrastructure served at the last apply, as the plan records it. */
export function servedDomain(
  plan: Pick<DeployPlan, "deployment">,
  url: unknown = plan.deployment.url,
): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { hostname } = new URL(url);
  // An address is no name: the app had no domain.
  return /[a-z]$/i.test(hostname) ? normalizeHostName(hostname) : undefined;
}

/** The names of an earlier domain at the server, without this computer's record of them. */
async function servedBefore(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  input: { address?: ServerAddress | undefined; state?: Pick<EdgeState, "outputs"> },
): Promise<{ domain: string; hostnames: string[]; address: ServerAddress } | undefined> {
  if (plan.dns.provider !== "dnssrv" || plan.environment?.previews !== undefined) return undefined;
  const domain = servedDomain(plan);
  if (domain === undefined || domain === plan.dns.domain) return undefined;
  let address = input.address ?? (await readServerAddresses(deps.paths)).deployment;
  if (address === undefined) {
    const { server_ipv4: ipv4, server_ipv6: ipv6 } = (await input.state?.outputs()) ?? {};
    if (typeof ipv4 !== "string") return undefined;
    address = { ipv4, ...(typeof ipv6 === "string" ? { ipv6 } : {}) };
  }
  const www = domain.startsWith("www.") ? [] : [`www.${domain}`];
  return { domain, hostnames: [domain, ...www], address };
}

/**
 * The names that `plan` leaves in OpsCrew Managed DNS at the server's own address (#607), read-only:
 * its domain changed, or with `teardown` its DNS moved elsewhere before. This computer's record says
 * which; without it the domain of the last apply does. Undefined with none there.
 */
export async function leftAtServer(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    client: () => DnssrvClient;
    teardown?: true;
    /** The server's address, when the caller knows it. */
    address?: ServerAddress | undefined;
    state?: Pick<EdgeState, "outputs">;
  },
): Promise<LeftAtEdge | undefined> {
  const { plan } = input;
  const record = await readServedNames(deps.paths);
  const known =
    record === undefined
      ? await servedBefore(deps, plan, input)
      : {
          ...{ domain: record.domain, hostnames: record.hostnames },
          address: {
            ipv4: record.ipv4,
            ...(record.ipv6 === undefined ? {} : { ipv6: record.ipv6 }),
          },
        };
  if (known === undefined) return undefined;
  const now = dnssrvTargetDomain(plan);
  // The records plan settles the domain and its `www.`; with DNS elsewhere the server still serves
  // the same names until it goes.
  const settled =
    now === undefined || (input.teardown === true && plan.dns.provider !== "dnssrv")
      ? []
      : [now, `www.${now}`, `*.${now}`];
  const hostnames = known.hostnames.filter((name) => !settled.includes(name));
  if (hostnames.length === 0) return undefined;
  const found = { ...known, hostnames, displayName: "the server", whole: true };
  try {
    const { plan: planned } = await dnssrvRemovalPlan(input.client(), removalOf(plan, found));
    if (planned.changes.length === 0) return undefined;
    const names = [...new Set(planned.changes.map(({ hostname }) => hostname))];
    return { ...found, names, planHash: planned.planHash };
  } catch (error) {
    // Tokens are per zone, so the old domain's may be out of sight; elsewhere there may be none.
    const blind = plan.dns.provider !== "dnssrv" && error instanceof OpsCrewError;
    if (!blind && !(error instanceof NoDnssrvZoneError)) throw error;
    return { ...found, names: hostnames, unseen: true };
  }
}

/**
 * The names that `plan` leaves at the edge as the last apply here recorded it, read-only; undefined
 * with none there. Without a record they are looked up by the edge's address in `state`. With
 * `teardown` the edge itself goes, whatever the plan says of it.
 */
export async function leftAtEdge(
  deps: Pick<PhaseDeps, "paths">,
  input: { plan: DeployPlan; client: () => DnssrvClient; teardown?: true; state?: EdgeState },
): Promise<LeftAtEdge | undefined> {
  const { plan } = input;
  const record = await readRecordedEdge(deps.paths);
  const known =
    record ?? (input.state === undefined ? undefined : await edgeInState(plan, input.state));
  if (known === undefined) return undefined;
  const { id, domain, www, ...edge } = known;
  const settled = settledNames(id, plan, input.teardown === true);
  const hostnames = [
    domain,
    ...(www === false || domain.startsWith("www.") ? [] : [`www.${domain}`]),
    ...edge.validation.map(({ name }) => name),
  ].filter((name) => !settled.has(name));
  if (hostnames.length === 0 && record !== undefined) return undefined;
  const found = {
    displayName: edge.displayName,
    whole: hostnames.includes(domain),
    ...{ domain, hostnames, edge },
  };
  try {
    if (record === undefined) {
      const others = await otherNamesAt(input.client(), domain, edge.cname);
      hostnames.push(...others.filter((name) => !settled.has(name) && !hostnames.includes(name)));
      if (hostnames.length === 0) return undefined;
    }
    const { plan: planned } = await dnssrvRemovalPlan(input.client(), removalOf(plan, found));
    if (planned.changes.length === 0) return undefined;
    const there = [...new Set(planned.changes.map(({ hostname }) => hostname))];
    const names = there.filter((name) => !name.startsWith("_acme-challenge."));
    return { ...found, names: names.length > 0 ? names : there, planHash: planned.planHash };
  } catch (error) {
    const blind = record === undefined && plan.dns.provider !== "dnssrv";
    if (error instanceof NoDnssrvZoneError || (blind && error instanceof OpsCrewError)) {
      return hostnames.length === 0 ? undefined : { ...found, names: [domain], unseen: true };
    }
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
export function leftNote({ names, displayName, unseen, edge, address }: LeftAtEdge): string {
  const which = listText(names);
  const at = orText(
    edge === undefined
      ? [address?.ipv4, address?.ipv6].filter((ip) => ip !== undefined)
      : [edge.cname, ...edge.ipv4, ...edge.ipv6],
  );
  return unseen === true
    ? `${which} pointed at ${displayName} in OpsCrew Managed DNS, and OpsCrew can't read that zone here. If the zone is still there, delete the records in it that point at ${at} in the OpsCrew dashboard before you approve this.`
    : `${which} ${names.length === 1 ? "leaves" : "leave"} ${displayName} (${at}). Before this plan is applied, OpsCrew deletes the records of ${which} in OpsCrew Managed DNS, through a plan of its own that it shows next, and nobody reaches the app there from then on. If you refuse that one, nothing changes.`;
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
  if (!planOnly && left.edge === undefined) {
    await recordServedNames(deps.paths, input.plan, undefined);
  } else if (!planOnly && left.whole) {
    await recordDnssrvEdge(deps.paths, input.plan, undefined);
  }
  return outcome;
}
