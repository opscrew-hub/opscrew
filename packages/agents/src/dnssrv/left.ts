/**
 * The names an edit of the plan leaves at an edge (#599), or at the server itself (#607): the domain changed or went, or its DNS
 * moved out of OpsCrew Managed DNS. The records plan of the new domain never looks at them. So their
 * records go before the infrastructure plan that takes them off the edge, through a removal plan of
 * their own. This computer's record of the last apply says which names those are; without it, the
 * infrastructure state's outputs do ({@link edgeInState}). Both are this computer's, so they may be
 * out of date: at an address that the apps of an account share, only the domain the plan was last
 * deployed at counts, and another name there is said and left ({@link doubtfulAtEdge}).
 */
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError, orText } from "@opscrew/core";
import { thirdPartyEdgeId } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServerAddresses, type ServerAddress } from "../shared/server-record";
import { DnssrvApiError, type DnssrvClient } from "./client";
import {
  committedWww,
  type DnssrvEdge,
  dnssrvEdgeOf,
  edgeHostnames,
  edgeRecordFile,
  isOwnEdgeAddress,
  readRecordedEdge,
  readServedNames,
  recordDnssrvEdge,
  recordServedNames,
  servedDomain,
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
  if (!isOwnEdgeAddress(cname)) return [];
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

/** What {@link leftAtEdge} and {@link doubtfulAtEdge} look at. */
interface LeftInput {
  plan: DeployPlan;
  client: () => DnssrvClient;
  /** True when the edge itself goes, whatever the plan says of it. */
  teardown?: true;
  state?: EdgeState;
}

/** What this computer knows of names at an edge. */
interface EdgeClaims {
  record: RecordedEdge | undefined;
  /** The edge with the domain deployed last; undefined when nothing here says it. */
  sure: RecordedEdge | undefined;
  /** The others, which may be out of date. */
  others: RecordedEdge[];
}

async function edgeClaims(
  deps: Pick<PhaseDeps, "paths">,
  { plan, state }: Pick<LeftInput, "plan" | "state">,
): Promise<EdgeClaims> {
  const record = await readRecordedEdge(deps.paths);
  const served = servedDomain(plan);
  if (record !== undefined && record.domain === served) return { record, sure: record, others: [] };
  const inState = state === undefined ? undefined : await edgeInState(plan, state);
  const outdated = record === undefined ? [] : [record];
  if (inState !== undefined && (served === undefined || inState.domain === served)) {
    return { record, sure: inState, others: outdated };
  }
  const others = [...(inState === undefined ? [] : [inState]), ...outdated];
  const [edge] = others;
  if (served === undefined || edge === undefined) return { record, sure: undefined, others };
  // The apps' address outlives a change of domain, so it tells whether the name points there.
  const { www: _www, ...at } = edge;
  return { record, sure: { ...at, domain: served, validation: [] }, others };
}

/** Whether the app served `www.` of the domain of `known`: the committed infrastructure says so. */
export async function servedWww(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  known: Pick<RecordedEdge, "domain" | "www" | "cname">,
): Promise<boolean> {
  if (known.domain.startsWith("www.")) return false;
  const committed = await committedWww(deps, plan, known.domain);
  // At the app's own address every name is the app's, also one an earlier run left.
  const recorded = committed === undefined || isOwnEdgeAddress(known.cname);
  return committed === true || (recorded && known.www === true);
}

/**
 * The names that `plan` leaves at the edge as the last apply here recorded it, read-only; undefined
 * with none there. Without a record they are looked up by the edge's address in `state`. A record
 * or state that names another domain than the one deployed last counts only at an address that is
 * this app's alone.
 */
export async function leftAtEdge(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: LeftInput,
): Promise<LeftAtEdge | undefined> {
  const { record, sure, others } = await edgeClaims(deps, input);
  if (sure !== undefined) {
    const found = await leftOf(deps, input, sure, sure === record);
    if (found !== undefined) return found;
  }
  for (const known of others.filter(({ cname }) => isOwnEdgeAddress(cname))) {
    try {
      const found = await leftOf(deps, input, known, known === record);
      if (found?.planHash !== undefined) return found;
    } catch (error) {
      // An outdated note stops nothing: {@link doubtfulAtEdge} says what couldn't be read.
      if (!(error instanceof OpsCrewError)) throw error;
    }
  }
  return undefined;
}

async function leftOf(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: LeftInput,
  known: RecordedEdge,
  recorded: boolean,
): Promise<LeftAtEdge | undefined> {
  const { plan } = input;
  const { id, domain, www: _www, ...edge } = known;
  const settled = settledNames(id, plan, input.teardown === true);
  const hostnames = [
    domain,
    ...((await servedWww(deps, plan, known)) ? [`www.${domain}`] : []),
    ...edge.validation.map(({ name }) => name),
  ].filter((name) => !settled.has(name));
  if (hostnames.length === 0 && recorded) return undefined;
  const found = {
    displayName: edge.displayName,
    whole: hostnames.includes(domain),
    ...{ domain, hostnames, edge },
  };
  try {
    if (!recorded) {
      const more = await otherNamesAt(input.client(), domain, edge.cname);
      hostnames.push(...more.filter((name) => !settled.has(name) && !hostnames.includes(name)));
      if (hostnames.length === 0) return undefined;
    }
    const { plan: planned } = await dnssrvRemovalPlan(input.client(), removalOf(plan, found));
    if (planned.changes.length === 0) return undefined;
    const there = [...new Set(planned.changes.map(({ hostname }) => hostname))];
    const names = there.filter((name) => !name.startsWith("_acme-challenge."));
    return { ...found, names: names.length > 0 ? names : there, planHash: planned.planHash };
  } catch (error) {
    const blind = !recorded && plan.dns.provider !== "dnssrv";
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

/** Names at an edge that were this app's once, by an outdated note on this computer. */
export interface DoubtfulNames {
  names: string[];
  displayName: string;
  cname: string;
  /** True when OpsCrew couldn't look whether they still point there. */
  unseen?: true;
}

/**
 * The names that this computer notes for the app, that still point at the edge's address, and that
 * may be another app's by now: neither `plan` nor `left` settles them. Nothing deletes them;
 * {@link doubtfulNote} says so. Read-only; undefined with none.
 */
export async function doubtfulAtEdge(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: LeftInput & { left?: LeftAtEdge | undefined },
): Promise<DoubtfulNames | undefined> {
  const { plan, left } = input;
  const { sure, others } = await edgeClaims(deps, input);
  const teardown = input.teardown === true;
  const served = servedDomain(plan);
  const names = new Set<string>();
  let unseen = false;
  for (const claim of [...(sure === undefined ? [] : [sure]), ...others]) {
    // A teardown doesn't delete the plan's name where another domain was deployed last.
    const undeployed = teardown && served !== undefined && served !== plan.dns.domain;
    const settled = undeployed ? new Set<string>() : settledNames(claim.id, plan, teardown);
    const { domain, www, cname, ipv4, ipv6 } = claim;
    const targets = new Set([cname, ...ipv4, ...ipv6]);
    for (const name of [domain, ...(www === true ? [`www.${domain}`] : [])]) {
      if (settled.has(name) || left?.hostnames.includes(name) === true) continue;
      try {
        const { zone } = await findDnssrvZone(input.client(), {
          dns: { domain } as DeployPlan["dns"],
        });
        const there = await input.client().records(zone, name);
        const ours = there.some(
          ({ managedBy, content }) =>
            managedBy === "opscrew" &&
            targets.has(content.trim().replace(/\.+$/, "").toLowerCase()),
        );
        if (ours) names.add(name);
      } catch (error) {
        if (!(error instanceof OpsCrewError)) throw error;
        // Another project's name is not this app's.
        if (error instanceof DnssrvApiError && error.apiCode === "hostname_not_allowed") continue;
        names.add(name);
        unseen = true;
      }
    }
  }
  const at = sure ?? others[0];
  if (names.size === 0 || at === undefined) return undefined;
  const { displayName, cname } = at;
  return { names: [...names], displayName, cname, ...(unseen ? { unseen } : {}) };
}

/** What a run says of {@link doubtfulAtEdge}. */
export function doubtfulNote(
  { names, displayName, cname, unseen }: DoubtfulNames,
  app: string,
): string {
  const one = names.length === 1;
  const now =
    unseen === true
      ? "OpsCrew can't look now whether"
      : `${one ? "It still does" : "They still do"}, and OpsCrew can't tell whether`;
  return `${listText(names)} pointed at ${displayName} (${cname}) in OpsCrew Managed DNS when this computer last set ${app} up, and ${app} was deployed at another name since. ${now} ${unseen === true ? `${one ? "it still does, or" : "they still do, or"} ` : ""}another app uses ${one ? "it" : "them"} by now, so it deleted nothing there. If no app does, delete ${one ? "its record" : "their records"} in the OpsCrew dashboard.`;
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
