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
  targetsOf,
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

/** The app's names at a server's own address. */
interface ServerClaim {
  domain: string;
  hostnames: string[];
  address: ServerAddress;
}

/** What {@link leftAtServer} and {@link doubtfulAtServer} look at. */
interface ServerInput {
  plan: DeployPlan;
  client: () => DnssrvClient;
  teardown?: true;
  /** The server's address, when the caller knows it. */
  address?: ServerAddress | undefined;
  state?: Pick<EdgeState, "outputs">;
}

/** The names of an earlier domain at the server, without this computer's record of them. */
async function servedBefore(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  { plan, state, ...input }: ServerInput,
): Promise<ServerClaim | undefined> {
  if (plan.dns.provider !== "dnssrv" || plan.environment?.previews !== undefined) return undefined;
  const domain = servedDomain(plan);
  if (domain === undefined || domain === plan.dns.domain) return undefined;
  let address = input.address ?? (await readServerAddresses(deps.paths)).deployment;
  if (address === undefined) {
    const { server_ipv4: ipv4, server_ipv6: ipv6 } = (await state?.outputs()) ?? {};
    if (typeof ipv4 !== "string") return undefined;
    address = { ipv4, ...(typeof ipv6 === "string" ? { ipv6 } : {}) };
  }
  const www = (await committedWww(deps, plan, domain)) === true ? [`www.${domain}`] : [];
  return { domain, hostnames: [domain, ...www], address };
}

/**
 * The names this computer notes at the server: `sure` with the domain deployed last, or of a
 * preview environment, whose URL is an address; `doubtful` may be another app's on that server.
 */
async function serverClaims(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: ServerInput,
): Promise<{ sure: ServerClaim | undefined; doubtful: ServerClaim[] }> {
  const { plan } = input;
  const found = await readServedNames(deps.paths);
  const record =
    found === undefined
      ? undefined
      : {
          ...{ domain: found.domain, hostnames: found.hostnames },
          address: {
            ipv4: found.ipv4,
            ...(found.ipv6 === undefined ? {} : { ipv6: found.ipv6 }),
          },
        };
  if (record !== undefined && plan.environment?.previews !== undefined) {
    return { sure: record, doubtful: [] };
  }
  if (record !== undefined && record.domain === servedDomain(plan)) {
    // Another computer may have turned `www.` off since.
    const off = (await committedWww(deps, plan, record.domain)) === false;
    const hostnames = record.hostnames.filter((name) => !off || name === record.domain);
    return { sure: { ...record, hostnames }, doubtful: [record] };
  }
  const sure = await servedBefore(deps, input);
  const outdated = record === undefined ? [] : [record];
  if (sure === undefined || sure.domain.startsWith("www.")) return { sure, doubtful: outdated };
  // Nothing may say whether the app had `www.` there.
  return { sure, doubtful: [{ ...sure, hostnames: [`www.${sure.domain}`] }, ...outdated] };
}

/**
 * The names the records plan settles: the domain and its `www.`. In a teardown it settles none with
 * DNS elsewhere, where the server served the names until now, or for a domain that was never
 * deployed.
 */
function settledAtServer({ plan, teardown }: ServerInput): string[] {
  const now = dnssrvTargetDomain(plan);
  const served = servedDomain(plan);
  const undeployed =
    plan.environment?.previews === undefined && served !== undefined && served !== now;
  if (now === undefined) return [];
  if (teardown === true && (plan.dns.provider !== "dnssrv" || undeployed)) return [];
  return [now, `www.${now}`, `*.${now}`];
}

/**
 * The names that `plan` leaves in OpsCrew Managed DNS at the server's own address (#607), read-only:
 * its domain changed, or with `teardown` its DNS moved elsewhere before. This computer's record says
 * which while it has the domain deployed last; otherwise that domain does. Undefined with none.
 */
export async function leftAtServer(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: ServerInput,
): Promise<LeftAtEdge | undefined> {
  const { plan } = input;
  const { sure } = await serverClaims(deps, input);
  if (sure === undefined) return undefined;
  const settled = settledAtServer(input);
  const hostnames = sure.hostnames.filter((name) => !settled.includes(name));
  if (hostnames.length === 0) return undefined;
  const found = { ...sure, hostnames, displayName: "the server", whole: true };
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

/** {@link doubtfulAtEdge} for names at the server's own address, which its other apps share. */
export async function doubtfulAtServer(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  input: ServerInput & { left?: LeftAtEdge | undefined },
): Promise<DoubtfulNames | undefined> {
  const { doubtful } = await serverClaims(deps, input);
  const settled = [...settledAtServer(input), ...(input.left?.hostnames ?? [])];
  const [first] = doubtful;
  if (first === undefined) return undefined;
  const still = await stillPointing(
    input.client,
    doubtful.flatMap(({ domain, hostnames, address }) =>
      hostnames
        .filter((name) => !settled.includes(name))
        .map((name) => ({ domain, name, targets: [address.ipv4, address.ipv6 ?? ""] })),
    ),
  );
  return still && { ...still, displayName: "the server", at: first.address.ipv4 };
}

/** Which of `candidates` still point at their `targets`, or can't be looked at; undefined for none. */
async function stillPointing(
  client: () => DnssrvClient,
  candidates: readonly { domain: string; name: string; targets: readonly string[] }[],
): Promise<Pick<DoubtfulNames, "names" | "unseen"> | undefined> {
  const names = new Set<string>();
  let unseen = false;
  for (const { domain, name, targets } of candidates) {
    try {
      const { zone } = await findDnssrvZone(client(), { dns: { domain } as DeployPlan["dns"] });
      const there = (await client().records(zone, name)).some(
        ({ managedBy, content }) =>
          managedBy === "opscrew" &&
          targets.includes(content.trim().replace(/\.+$/, "").toLowerCase()),
      );
      if (there) names.add(name);
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      // Another project's name is not this app's.
      if (error instanceof DnssrvApiError && error.apiCode === "hostname_not_allowed") continue;
      names.add(name);
      unseen = true;
    }
  }
  return names.size === 0 ? undefined : { names: [...names], ...(unseen ? { unseen } : {}) };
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

/** Names at an edge or a server that were this app's once, by an outdated note on this computer. */
export interface DoubtfulNames {
  names: string[];
  displayName: string;
  /** The edge's hostname, or the server's address. */
  at: string;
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
  // A teardown doesn't delete the plan's name where another domain was deployed last.
  const undeployed = teardown && served !== undefined && served !== plan.dns.domain;
  const claims = [...(sure === undefined ? [] : [sure]), ...others];
  const [first] = claims;
  if (first === undefined) return undefined;
  const still = await stillPointing(
    input.client,
    claims.flatMap(({ id, domain, www, cname, ipv4, ipv6 }) => {
      const settled = undeployed ? new Set<string>() : settledNames(id, plan, teardown);
      return [domain, ...(www === true ? [`www.${domain}`] : [])]
        .filter((name) => !settled.has(name) && left?.hostnames.includes(name) !== true)
        .map((name) => ({ domain, name, targets: [cname, ...ipv4, ...ipv6] }));
    }),
  );
  return still && { ...still, displayName: first.displayName, at: first.cname };
}

/** Where this computer notes that the plan's names pointed at the last apply. */
export async function notedTargets(paths: PhaseDeps["paths"], plan: DeployPlan): Promise<string[]> {
  const [edge, server] = [await readRecordedEdge(paths), await readServedNames(paths)];
  const at = (found: { domain: string } | undefined) => found?.domain === plan.dns.domain;
  return targetsOf(at(server) ? server : undefined, at(edge) ? edge : undefined);
}

/** What a run says of {@link doubtfulAtEdge}. */
export function doubtfulNote(
  { names, displayName, at, unseen }: DoubtfulNames,
  app: string,
): string {
  const one = names.length === 1;
  const now =
    unseen === true
      ? "OpsCrew can't look now whether"
      : `${one ? "It still does" : "They still do"}, and OpsCrew can't tell whether`;
  return `${listText(names)} pointed at ${displayName} (${at}) in OpsCrew Managed DNS when this computer last set ${app} up, and ${app} may have moved to another name since. ${now} ${unseen === true ? `${one ? "it still does, or" : "they still do, or"} ` : ""}another app uses ${one ? "it" : "them"} by now, so it deleted nothing there. If no app does, delete ${one ? "its record" : "their records"} in the OpsCrew dashboard.`;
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
