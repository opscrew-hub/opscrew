/**
 * The records an app needs in OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187), as a plan of
 * their own after the server's address is known: the domain's A (and AAAA when the server has
 * IPv6), the same at `www.` with `dns.www`, and CAA for the certificate's issuers (none on the zone
 * apex). Behind an edge proxy (`dns.edge`, #599) the names point at the edge instead: a CNAME, at
 * the zone's apex the edge's anycast addresses or an ALIAS, with no CAA. The plan holds the records there now beside the wanted ones, is hashed, approved as
 * `iac-apply` by its hash (`--approve <hash>` in a script; `--yes` never grants it), read again
 * after the approval and written only when nothing changed in between (Constitution I).
 */
import type { PhaseName } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  caaIssuers,
  edgeCertificateNeedsDns,
  usesDns01OriginCertificate,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requestApproval } from "../shared/approvals";
import type { ServerAddress } from "../shared/server-record";
import {
  DNSSRV_STANDARD_TTL,
  DnssrvApiError,
  type DnssrvClient,
  type DnssrvRecord,
  type DnssrvRecordSet,
  type DnssrvRecordType,
  type DnssrvZone,
  replacedTypes,
} from "./client";
import { type DnssrvEdge, edgeProvesByDns, recordServedNames, validationNames } from "./edge";

/** The record types OpsCrew manages at an app's hostnames, in the plan's order. */
const TYPES: readonly DnssrvRecordType[] = ["A", "AAAA", "CNAME", "ALIAS", "CAA"];

/** The types that carry an address: two of them at one name would split the visitors. */
const ADDRESS_TYPES: readonly string[] = ["A", "AAAA", "ALIAS"];

/** One hostname's wanted records. */
export interface DnssrvHostRecords {
  hostname: string;
  records: DnssrvRecordSet[];
}

/** One change of a {@link DnssrvRecordsPlan}: a record set put in place, or deleted. */
export interface DnssrvRecordChange {
  hostname: string;
  type: DnssrvRecordType;
  change: "put" | "delete";
  /** The OpsCrew-managed records of that type there now, sorted (`content ttl`). */
  current: string[];
  /** The records after the change, sorted (`content ttl`); none for a delete. */
  wanted: string[];
}

/** The records plan: what its hash binds, including the records there now. */
export interface DnssrvRecordsPlan {
  action: "dnssrv-records";
  app: string;
  zone: string;
  changes: DnssrvRecordChange[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
}

/** What a records run did: its plan, whether it wrote it, and the hash a plan-only run shows. */
export interface DnssrvRecordsOutcome {
  plan?: DnssrvRecordsPlan;
  applied: boolean;
  pendingHash?: string;
}

/**
 * The domain this `dnssrv` plan writes records for: `dns.domain` for a normal environment, or
 * `environment.previews.domain` for a preview environment (`*.<previews.domain>`, #203).
 */
export function dnssrvTargetDomain(
  plan: Pick<DeployPlan, "dns"> & Partial<Pick<DeployPlan, "environment">>,
): string | undefined {
  return plan.dns.domain ?? plan.environment?.previews?.domain;
}

/**
 * The records the app's domain needs, pointing at the server's `address`. `plan.dns.zone` must be
 * the zone's apex (the CAA records need it: none on the apex, where CAA would bind every name).
 * For a preview environment (#203), writes one DNS-only wildcard A/AAAA record set at
 * `*.<previews.domain>` (no `www.`, no apex CAA). With an `edge` the names point at it, and its
 * validation records are wanted too.
 */
export function wantedDnssrvRecords(
  plan: DeployPlan,
  address: ServerAddress,
  ttl: number = DNSSRV_STANDARD_TTL,
  edge?: DnssrvEdge,
): DnssrvHostRecords[] {
  // `ttl` is the addresses' (60 during a move's cutover); CAA keeps the standard TTL.
  const addresses = (): DnssrvRecordSet[] => [
    { type: "A", content: address.ipv4, ttl },
    ...(address.ipv6 === undefined ? [] : [{ type: "AAAA" as const, content: address.ipv6, ttl }]),
  ];
  const previewDomain = plan.environment?.previews?.domain;
  if (previewDomain !== undefined) {
    return [{ hostname: `*.${previewDomain}`, records: addresses() }];
  }
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
  if (edge !== undefined) return edgeRecords(plan, domain, edge);
  const caa = caaIssuers(plan).map(
    (issuer): DnssrvRecordSet => ({
      type: "CAA",
      content: `0 issue "${issuer}"`,
      ttl: DNSSRV_STANDARD_TTL,
    }),
  );
  // `www.` is always looked at: without dns.www nothing is wanted there, so OpsCrew's own records
  // from when it was on are deleted instead of left pointing at an address the app may give up.
  const www = domain.startsWith("www.") ? [] : [`www.${domain}`];
  return [
    { hostname: domain, records: [...addresses(), ...caa] },
    ...www.map((hostname) => ({ hostname, records: plan.dns.www ? addresses() : [] })),
  ];
}

/** The records of an app behind an edge (#599). */
function edgeRecords(plan: DeployPlan, domain: string, edge: DnssrvEdge): DnssrvHostRecords[] {
  const set = (type: DnssrvRecordType, contents: readonly string[]): DnssrvRecordSet[] =>
    contents.map((content) => ({ type, content, ttl: DNSSRV_STANDARD_TTL }));
  const at = (hostname: string): DnssrvRecordSet[] => {
    if (hostname !== plan.dns.zone) return set("CNAME", [edge.cname]);
    // Anycast addresses take each visitor to the nearest of the edge's locations; an ALIAS is
    // resolved where OpsCrew's name servers are.
    return edge.ipv4.length > 0
      ? [...set("A", edge.ipv4), ...set("AAAA", edge.ipv6)]
      : set("ALIAS", [edge.cname]);
  };
  const www = domain.startsWith("www.") ? [] : [`www.${domain}`];
  return [
    { hostname: domain, records: at(domain) },
    ...www.map((hostname) => ({ hostname, records: plan.dns.www ? at(hostname) : [] })),
    ...edge.validation.map(({ name, target }) => ({
      hostname: name,
      records: set("CNAME", [target]),
    })),
  ];
}

/**
 * The names of validation records OpsCrew may have written for an edge that is gone or needs none
 * now (#599): looked at so its own are deleted. An older service holds none.
 */
function leftoverValidation(
  zone: DnssrvZone,
  domain: string | undefined,
  wanted: readonly DnssrvHostRecords[],
): DnssrvHostRecords[] {
  if (domain === undefined || zone.recordTypes?.includes("CNAME") !== true) return [];
  return validationNames(domain)
    .filter((name) => !wanted.some(({ hostname }) => hostname === name))
    .map((hostname) => ({ hostname, records: [] }));
}

/** The hostnames whose records the app needs, and the types it needs there, without an address. */
function wantedTypes(plan: DeployPlan): { hostname: string; types: DnssrvRecordType[] }[] {
  const previewDomain = plan.environment?.previews?.domain;
  if (previewDomain !== undefined) {
    return [{ hostname: `*.${previewDomain}`, types: ["A", "AAAA"] }];
  }
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
  if (plan.dns.edge !== undefined) {
    const hosts = [domain, ...(plan.dns.www ? [`www.${domain}`] : [])];
    return [
      ...hosts.map((hostname) => ({
        hostname,
        types: [hostname === plan.dns.zone ? "ALIAS" : "CNAME"] as DnssrvRecordType[],
      })),
      ...(edgeProvesByDns(plan)
        ? hosts.map((host) => ({
            hostname: `_acme-challenge.${host}`,
            types: ["CNAME"] as DnssrvRecordType[],
          }))
        : []),
    ];
  }
  return [
    {
      hostname: domain,
      types: ["A", "AAAA", ...(caaIssuers(plan).length > 0 ? (["CAA"] as const) : [])],
    },
    ...(plan.dns.www
      ? [{ hostname: `www.${domain}`, types: ["A", "AAAA"] as DnssrvRecordType[] }]
      : []),
  ];
}

/** True for a record a write may replace: OpsCrew's own, of a type it manages. */
const replaceable = (record: DnssrvRecord) =>
  record.managedBy === "opscrew" && (TYPES as readonly string[]).includes(record.type);

/**
 * A record that stands in the way: one OpsCrew did not create, of a type the app needs there, that
 * carries an address beside the app's or is a CNAME; and where the app needs a CNAME, which can't
 * sit beside any other record, each one a write doesn't replace, the user's own TXT or MX included.
 */
function foreignRecord(
  there: readonly DnssrvRecord[],
  types: readonly DnssrvRecordType[],
): DnssrvRecord | undefined {
  const needed: readonly string[] = types;
  const addressed = needed.some((type) => ADDRESS_TYPES.includes(type));
  if (needed.includes("CNAME")) return there.find((r) => !replaceable(r));
  return there.find(
    (r) =>
      r.managedBy !== "opscrew" &&
      (r.type === "CNAME" ||
        needed.includes(r.type) ||
        (addressed && ADDRESS_TYPES.includes(r.type))),
  );
}

/** The stop for a record in the way ({@link foreignRecord}) at a name the app needs. */
function foreignStop(hostname: string, record: DnssrvRecord, after: string): OpsCrewError {
  if (record.managedBy === "opscrew") {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${record.type} record at ${hostname} (${record.type} ${record.content}) is in the way: the app needs a CNAME there, which allows no other record at its name, so OpsCrew wrote none of its records. ${after}`,
      {
        hint: `Delete that record in the OpsCrew dashboard if ${hostname} can do without it, or serve the app at another subdomain (dns.domain), then run the command again.`,
      },
    );
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `A record at ${hostname} that OpsCrew did not create (${record.type} ${record.content}) holds the name the app needs, so OpsCrew wrote none of its records. ${after}`,
    {
      hint: `Delete that record in the OpsCrew dashboard if ${hostname} should point at this app, then run the command again.`,
    },
  );
}

/**
 * What can be checked before the server exists, so nothing is created and paid for when the
 * records can't be written after it (read-only): the token, the zone, what an edge in front of the
 * domain needs, and a record OpsCrew did not create at a name the app needs. Answers the zone.
 */
export async function preflightDnssrv(
  deps: Pick<PhaseDeps, "reporter">,
  input: { client: DnssrvClient; plan: DeployPlan },
): Promise<DnssrvZone | undefined> {
  const { client, plan } = input;
  if (dnssrvTargetDomain(plan) === undefined) return undefined;
  refuseOpenFastly(plan);
  const zone = await findDnssrvZone(client, plan, deps.reporter);
  refuseZoneForEdge(plan, zone);
  const zoned: DeployPlan = { ...plan, dns: { ...plan.dns, zone: zone.zone } };
  for (const { hostname, types } of wantedTypes(zoned)) {
    const foreign = foreignRecord(await client.records(zone.zone, hostname), types);
    if (foreign !== undefined) throw foreignStop(hostname, foreign, "Nothing was changed.");
  }
  await requireRoomForChallenge(client, zone.zone, plan);
  return zone;
}

/**
 * The server's certificate is proved by a TXT record at `_acme-challenge.<domain>`, which can't
 * stand beside a CNAME there. OpsCrew's own CNAME, for an edge before this one, goes with the
 * records plan, which is written before the certificate is asked for.
 */
async function requireRoomForChallenge(
  client: Pick<DnssrvClient, "records">,
  zone: string,
  plan: DeployPlan,
): Promise<void> {
  if (!usesDns01OriginCertificate(plan) || plan.dns.domain === undefined) return;
  const hostname = `${CHALLENGE}${plan.dns.domain}`;
  const cname = (await client.records(zone, hostname)).find(
    (record) => record.type === "CNAME" && record.managedBy !== "opscrew",
  );
  if (cname === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The CNAME record at ${hostname} (${cname.content}), which OpsCrew did not create, is in the way: behind ${edgeName(plan)} the server proves its certificate by a TXT record at that name, and a CNAME allows no other record there. Nothing was changed.`,
    {
      hint: `Delete that record in the OpsCrew dashboard if nothing else needs it, then run the command again.`,
    },
  );
}

const CHALLENGE = "_acme-challenge.";

/** The order of the writes: a certificate's checks, then the app's names, then what is left over. */
function writeOrder(changes: readonly DnssrvRecordChange[]): string[] {
  const rank = ({ hostname, change }: DnssrvRecordChange) =>
    !hostname.startsWith(CHALLENGE) ? 1 : change === "put" ? 0 : 2;
  return [
    ...new Set([...changes].sort((a, b) => rank(a) - rank(b)).map(({ hostname }) => hostname)),
  ];
}

/**
 * The service's refusal of an edge's certificate check at `hostname`, in plain words (#599). It
 * can't be told before the edge exists: another project holds a name below the app's, which the
 * check would certify too. Written first, so none of the app's names moved. Another error stays.
 */
function challengeRefused(plan: DeployPlan, hostname: string, error: unknown): unknown {
  if (
    !(error instanceof DnssrvApiError) ||
    error.apiCode !== "hostname_not_allowed" ||
    !hostname.startsWith(CHALLENGE)
  ) {
    return error;
  }
  const host = hostname.slice(CHALLENGE.length);
  const edge = edgeName(plan);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew Managed DNS refused the record at ${hostname} that proves ${host} to ${edge}${error.said === undefined ? "" : ` (${error.said})`}. That record would also certify every name below ${host}, so none of them may belong to another project. OpsCrew did not point the app's names at ${edge}: they stay as they were.`,
    {
      hint: `In the OpsCrew dashboard, move the hostname below ${host} from the other project to this one or detach it there, then run \`opscrew provision\` again: it goes on with the records. Or remove dns.edge from opscrew/plan.yaml, set dns.proxied to false and security.httpAllowedFrom to any, and run it to serve the app without ${edge}; until one of the two, the server takes web traffic from ${edge} only.`,
    },
  );
}

/** The edge's name as users know it. */
const edgeName = (plan: DeployPlan): string =>
  plan.dns.edge === undefined ? "the edge" : edgeProvider(plan.dns.edge).displayName;

/** The stop when the edge's hostname isn't known: never the server's address instead. */
function unknownEdge(plan: DeployPlan): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew doesn't know ${edgeName(plan)}'s hostname for ${dnssrvTargetDomain(plan) ?? "the domain"} yet, so it wrote none of the domain's records in OpsCrew Managed DNS.`,
    {
      hint: "Run `opscrew provision`: its infrastructure plan creates the edge, and the records follow it.",
    },
  );
}

/** An OpsCrew Managed DNS without CNAME and ALIAS can't point a name at an edge. */
function refuseOldService(plan: DeployPlan, zone: DnssrvZone): void {
  if (["CNAME", "ALIAS"].every((type) => zone.recordTypes?.includes(type))) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Pointing a domain at ${edgeName(plan)} is not available in this Managed DNS service yet: it takes no CNAME and ALIAS records from OpsCrew. Nothing was changed.`,
    {
      hint: "Update the Managed DNS service if you run it yourself, or remove dns.edge from opscrew/plan.yaml to serve the app directly, then run the command again.",
    },
  );
}

/**
 * What a zone must have before an edge in front of it is created (#599). An edge that proves its
 * names only once they point at it, and a server that gets its certificate through the zone's DNS,
 * need the zone delegated.
 */
function refuseZoneForEdge(plan: DeployPlan, zone: DnssrvZone): void {
  if (plan.dns.edge === undefined) return;
  refuseOldService(plan, zone);
  if (zone.status === "active" || edgeProvesByDns(plan)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${zone.zone} is not delegated to OpsCrew Managed DNS yet (${zone.status.replace(/_/g, " ")}), and ${edgeName(plan)} and the server get their certificates only once it is. Nothing was changed.`,
    {
      hint: `Set ${listText(zone.nameservers)} as the domain's name servers at your registrar, wait until the OpsCrew dashboard shows the zone as active, then run the command again.`,
    },
  );
}

/**
 * An edge that connects with a client certificate brings the server's own certificate with it, only
 * while the server is closed to everyone else; open to everyone, the server would ask Let's Encrypt
 * for one, whose check ends at the edge.
 */
function refuseOpenFastly(plan: DeployPlan): void {
  if (plan.dns.edge === undefined || plan.security.httpAllowedFrom === "edge") return;
  if (edgeProvider(plan.dns.edge).capabilities.originAuth !== "mtls-client-cert") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `With ${edgeName(plan)} in front of OpsCrew Managed DNS the server must take web traffic from ${edgeName(plan)} only (security.httpAllowedFrom: edge): open to everyone, it could get no certificate of its own. Nothing was changed.`,
    {
      hint: "Set security.httpAllowedFrom to edge in opscrew/plan.yaml, then run the command again.",
    },
  );
}

/**
 * What the approval of records that point at an edge says besides the changes (#599): how long
 * HTTPS can fail, before it happens, and what an ALIAS costs. Not part of the plan's hash. An edge
 * that proves its names by DNS gets the certificate some minutes after the same write; waiting for
 * it before the names move would shorten nothing, since the server is closed to everyone else by
 * then.
 */
function edgeNotes(
  plan: DeployPlan,
  planned: DnssrvRecordsPlan,
  edge: DnssrvEdge | undefined,
): string[] {
  if (edge === undefined) return [];
  const puts = planned.changes.filter(
    ({ change, hostname }) => change === "put" && !hostname.startsWith("_acme-challenge."),
  );
  const notes: string[] = [];
  const hosts = listText([...new Set(puts.map(({ hostname }) => hostname))]);
  const proof = planned.changes.some(
    ({ change, hostname }) => change === "put" && hostname.startsWith("_acme-challenge."),
  );
  if (puts.length > 0 && edgeProvesByDns(plan) && proof) {
    notes.push(
      `HTTPS at ${hosts}: ${edge.displayName} issues the certificate only once it sees the record at _acme-challenge that this plan writes, usually some minutes later and sometimes up to an hour. Until then HTTPS fails there.`,
    );
  }
  if (puts.length > 0 && !edgeProvesByDns(plan)) {
    const live = planned.changes.some(
      ({ hostname, type, current }) =>
        current.length > 0 &&
        (type === "A" || type === "AAAA") &&
        puts.some((put) => put.hostname === hostname),
    );
    notes.push(
      `HTTPS at ${hosts}: ${edge.displayName} gets the certificate only once the name points at it. ${live ? "The app is served there directly now, so from this change until then HTTPS fails for its visitors" : "Until then HTTPS fails there"}: usually some minutes, up to about half an hour (resolvers keep the old records for up to 5 minutes, then the certificate is issued).${edgeCertificateNeedsDns(plan) ? ` ${edge.displayName} is asked for it by a second infrastructure plan that comes later in this run: stay to approve it.` : ""}${live ? " Pick a quiet time." : ""}`,
    );
  }
  const alias = puts.find(({ type }) => type === "ALIAS");
  if (alias !== undefined) {
    notes.push(
      `ALIAS at ${alias.hostname}: the edge's hostname is resolved near OpsCrew's name servers, so ${edge.displayName} may serve every visitor from a location near them, not near the visitor. A name with a CNAME (www.${planned.zone} or another subdomain as dns.domain) avoids that.`,
    );
  }
  return notes;
}

/** The domain is in no zone that this token sees. */
export class NoDnssrvZoneError extends OpsCrewError {}

/**
 * The app's zone in OpsCrew Managed DNS: `dns.zone`, or else the domain's closest parent (down to
 * two labels) that the API knows. A suspended zone stops; one not yet delegated is used with a
 * warning that its records don't resolve until the registrar points at OpsCrew's name servers.
 */
export async function findDnssrvZone(
  client: Pick<DnssrvClient, "zone">,
  plan: Pick<DeployPlan, "dns"> & Partial<Pick<DeployPlan, "environment">>,
  reporter?: Pick<PhaseDeps["reporter"], "warn">,
): Promise<DnssrvZone> {
  const domain = dnssrvTargetDomain(plan) ?? "";
  const labels = domain.split(".");
  const explicit = plan.dns.zone;
  if (explicit !== undefined && domain !== explicit && !domain.endsWith(`.${explicit}`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `dns.zone (${explicit}) does not contain dns.domain (${domain}), so OpsCrew can't write its records there. Nothing was changed.`,
      {
        hint: "Set dns.zone in opscrew/plan.yaml to the apex of the zone that holds the domain, or remove it, then run the command again.",
      },
    );
  }
  const candidates =
    explicit !== undefined
      ? [explicit]
      : labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
  for (const candidate of candidates) {
    let zone: DnssrvZone;
    try {
      zone = await client.zone(candidate);
    } catch (error) {
      // Not this zone (unknown, or outside a token scoped to another): the next parent may be.
      if (
        explicit === undefined &&
        error instanceof DnssrvApiError &&
        (error.status === 404 || (error.status === 403 && error.apiCode !== "project_read_only"))
      ) {
        continue;
      }
      throw error;
    }
    if (zone.status === "suspended") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${zone.zone} is suspended in OpsCrew Managed DNS, so OpsCrew can't write ${domain}'s records there. Nothing was changed.`,
        { hint: "Reactivate the zone in the OpsCrew dashboard, then run the command again." },
      );
    }
    if (zone.status !== "active") {
      reporter?.warn(
        `${zone.zone} is not delegated to OpsCrew Managed DNS yet (${zone.status.replace(/_/g, " ")}): its records are written but don't resolve until your registrar lists ${listText(zone.nameservers)} as its name servers.`,
      );
    }
    return zone;
  }
  throw new NoDnssrvZoneError(
    "PHASE_PRECONDITION",
    `${domain} is in no zone of OpsCrew Managed DNS for this token, so OpsCrew can't write its records. Nothing was changed.`,
    {
      hint: `Add the domain's zone in the OpsCrew dashboard (Managed DNS), or set dns.zone in opscrew/plan.yaml to its apex, then run the command again.`,
    },
  );
}

/**
 * A record's content as compared: a CAA value as `<flags> <tag> "<value>"` with the tag and value
 * in lower case and single spaces, however the API spells it; others trimmed.
 */
function comparableContent(type: string, content: string): string {
  if (type !== "CAA") return content.trim();
  const match = /^\s*(\d+)\s+([a-z0-9]+)\s+"?([^"]*?)"?\s*$/i.exec(content);
  if (match === null) return content.trim();
  const [, flags, tag, value] = match;
  return `${Number(flags)} ${tag?.toLowerCase()} "${value?.trim().toLowerCase()}"`;
}

/** A record set's records as the plan compares and shows them: `content ttl`, sorted. */
function asLines(records: readonly { type: string; content: string; ttl: number }[]): string[] {
  return records.map((r) => `${comparableContent(r.type, r.content)} ${r.ttl}`).sort();
}

/**
 * The records plan for `wanted` in `zone`: for each hostname and type, a put where the
 * OpsCrew-managed records differ, a delete where there are some and none are wanted. Stops,
 * before anything is asked, when a record OpsCrew did not create holds a wanted type at a name.
 */
export async function planDnssrvRecords(
  client: Pick<DnssrvClient, "records">,
  input: { app: string; zone: string; wanted: readonly DnssrvHostRecords[] },
): Promise<DnssrvRecordsPlan> {
  const changes: DnssrvRecordChange[] = [];
  for (const { hostname, records } of [...input.wanted].sort((a, b) =>
    a.hostname.localeCompare(b.hostname),
  )) {
    const there = await client.records(input.zone, hostname);
    const needed = TYPES.filter((type) => records.some((r) => r.type === type));
    const foreign = needed.length === 0 ? undefined : foreignRecord(there, needed);
    if (foreign !== undefined) throw foreignStop(hostname, foreign, "Nothing was changed.");
    for (const type of TYPES) {
      const want = records.filter((r) => r.type === type);
      const current = asLines(there.filter((r) => r.type === type && r.managedBy === "opscrew"));
      const wanted = asLines(want);
      if (canonicalJson(current) === canonicalJson(wanted)) continue;
      changes.push({
        hostname,
        type,
        change: wanted.length === 0 ? "delete" : "put",
        current,
        wanted,
      });
    }
  }
  const body = { action: "dnssrv-records" as const, app: input.app, zone: input.zone, changes };
  return { ...body, planHash: sha256Hex(canonicalJson(body)) };
}

/**
 * How long resolvers may answer with what `outcome` replaced: the longest TTL, in milliseconds, of
 * the records it took from the app's names; 0 when it replaced none.
 */
export function replacedForMs(outcome: DnssrvRecordsOutcome): number {
  if (!outcome.applied) return 0;
  const ttls = (outcome.plan?.changes ?? [])
    .filter(({ hostname, type }) => !hostname.startsWith(CHALLENGE) && type !== "CAA")
    .flatMap(({ current }) => current.map((line) => Number(line.slice(line.lastIndexOf(" ") + 1))));
  return Math.max(0, ...ttls) * 1000;
}

/** The plan in words, one line per change. */
function describe(plan: DnssrvRecordsPlan): string {
  return [
    `OpsCrew Managed DNS records plan for ${plan.app} in ${plan.zone} (hash ${plan.planHash}):`,
    ...plan.changes.map((c) =>
      c.change === "delete"
        ? `  - delete ${c.type} ${c.hostname} (${c.current.join(", ")})`
        : `  ${c.current.length === 0 ? "+" : "~"} ${c.type} ${c.hostname} → ${c.wanted.join(", ")}${c.current.length === 0 ? "" : ` (now ${c.current.join(", ")})`}`,
    ),
  ].join("\n");
}

/**
 * The app's records plan for the server's `address`, or for the `edge` in front of it (needed with
 * `dns.edge`: never the server's address instead), read-only: its zone found, the wanted records
 * computed and compared. Used to show the plan (with its hash) and to tell its hash apart from the
 * infrastructure plan's among `--approve` hashes. `ours`: what else of this app a `www.` may point at
 * without `dns.www`, besides `address` and `edge`.
 */
export async function dnssrvRecordsPlan(
  client: DnssrvClient,
  plan: DeployPlan,
  address: ServerAddress,
  reporter?: Pick<PhaseDeps["reporter"], "warn">,
  ttl?: number,
  edge?: DnssrvEdge,
  ours: OwnTargets = [],
): Promise<{
  request: { app: string; zone: string; wanted: DnssrvHostRecords[] };
  plan: DnssrvRecordsPlan;
  /** The `www.` records left alone, since they don't point at this app. */
  kept: DnssrvRecord[];
}> {
  if (plan.dns.edge !== undefined && edge === undefined) throw unknownEdge(plan);
  const zone = await findDnssrvZone(client, plan, reporter);
  if (plan.dns.edge !== undefined) refuseOldService(plan, zone);
  const zoned: DeployPlan = { ...plan, dns: { ...plan.dns, zone: zone.zone } };
  const wanted = wantedDnssrvRecords(zoned, address, ttl, edge);
  const own =
    ours === "any" || "only" in ours ? ours : { only: [...targetsOf(address, edge), ...ours] };
  const kept = own === "any" ? [] : await foreignWww(client, zoned, own.only);
  const others = kept.flatMap(({ fqdn }) => [fqdn, `${CHALLENGE}${fqdn}`]);
  const request = {
    app: plan.app.name,
    zone: zone.zone,
    wanted: [...wanted, ...leftoverValidation(zone, plan.dns.domain, wanted)].filter(
      ({ hostname }) => !others.includes(hostname),
    ),
  };
  return { request, plan: await planDnssrvRecords(client, request), kept };
}

/**
 * What of this app a `www.` may point at without `dns.www`: addresses besides the ones the records
 * get, those `only`, or anything.
 */
export type OwnTargets = readonly string[] | { only: readonly string[] } | "any";

/** What the records of an app at `address`, or behind `edge`, point at. */
export const targetsOf = (
  address: { ipv4: string; ipv6?: string | undefined } | undefined,
  edge: Pick<DnssrvEdge, "cname" | "ipv4" | "ipv6"> | undefined,
): string[] =>
  [address?.ipv4, address?.ipv6, edge?.cname, ...(edge?.ipv4 ?? []), ...(edge?.ipv6 ?? [])].filter(
    (target) => target !== undefined,
  );

/**
 * Without `dns.www`, the records OpsCrew manages at `www.` unless they all point at this app
 * (`targets`): another app of the project may serve that name, so they stay.
 */
async function foreignWww(
  client: Pick<DnssrvClient, "records">,
  plan: DeployPlan,
  targets: readonly string[],
): Promise<DnssrvRecord[]> {
  const { domain, zone, www } = plan.dns;
  if (domain === undefined || zone === undefined || www || domain.startsWith("www.")) return [];
  if (plan.environment?.previews !== undefined) return [];
  const there = (await client.records(zone, `www.${domain}`)).filter(replaceable);
  const addressed = there.filter(({ type }) => type !== "CAA");
  const normal = (content: string) => content.trim().replace(/\.+$/, "").toLowerCase();
  const own = addressed.length > 0 && addressed.every((r) => targets.includes(normal(r.content)));
  return own ? [] : there;
}

/**
 * Writes the app's records in OpsCrew Managed DNS through a records plan approved by its hash:
 * nothing to change asks nothing; a plan-only run shows the plan and its hash; after the approval
 * the records are planned again and written only when the hash is the same.
 */
export async function syncDnssrvRecords(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter" | "paths">,
  input: {
    client: DnssrvClient;
    plan: DeployPlan;
    address: ServerAddress;
    /** The edge the names point at, from the infrastructure's outputs; needed with `dns.edge`. */
    edge?: DnssrvEdge;
    planOnly: boolean;
    command: string;
    phase: PhaseName;
    /**
     * What a refusal or a failure says is unchanged; after the infrastructure apply, the server is
     * set up and only its records are not written.
     */
    unchanged?: string;
    /** Where the app's names pointed before, besides `address` and `edge`: a `www.` there is its own. */
    ours?: OwnTargets;
    /** The addresses' TTL (default 300; 60 during a move's cutover). */
    ttl?: number;
    /** What the approval asks to do, in words (default: write the records). */
    purpose?: string;
    /** What the approval says besides the changes. Not part of the plan's hash. */
    notes?: readonly string[];
    /**
     * Runs once the plan is approved and found unchanged, right before the first write: never for
     * nothing to change, a plan-only run or a refusal.
     */
    beforeWrite?: () => Promise<void>;
  },
): Promise<DnssrvRecordsOutcome> {
  const { client, plan, command } = input;
  const unchanged = input.unchanged ?? "Nothing in OpsCrew Managed DNS was changed.";
  if (dnssrvTargetDomain(plan) === undefined) return { applied: false };
  const {
    request,
    plan: planned,
    kept,
  } = await dnssrvRecordsPlan(
    client,
    plan,
    input.address,
    deps.reporter,
    input.ttl,
    input.edge,
    input.ours,
  );
  if (kept.length > 0) {
    deps.reporter.warn(
      `www.${plan.dns.domain} has records in OpsCrew Managed DNS (${kept.map(({ type, content }) => `${type} ${content}`).join(", ")}) that don't point at ${plan.app.name}, which doesn't use that name, so OpsCrew left them. If no other app uses them, delete them in the OpsCrew dashboard.`,
    );
  }
  // Which names are at the server, for the day one of them leaves the plan (#607).
  const served = () =>
    recordServedNames(deps.paths, plan, input.edge === undefined ? input.address : undefined);
  if (planned.changes.length === 0) {
    if (!input.planOnly) await served();
    deps.reporter.success(
      `The OpsCrew Managed DNS records of ${plan.app.name} are already in place; nothing changes.`,
    );
    return { plan: planned, applied: false };
  }
  const details = [
    describe(planned),
    ...(input.notes ?? []),
    ...edgeNotes(plan, planned, input.edge),
  ].join("\n");
  deps.reporter.info(details);
  if (input.planOnly) {
    deps.reporter.info(
      `The OpsCrew Managed DNS records plan (hash ${planned.planHash}) is not applied; nothing in OpsCrew Managed DNS was changed.`,
    );
    return { plan: planned, pendingHash: planned.planHash, applied: false };
  }
  await requestApproval(deps, {
    kind: "iac-apply",
    title: `${input.purpose ?? `Write the OpsCrew Managed DNS records of ${plan.app.name}`} (${planned.changes.length} to change)`,
    details,
    hash: planned.planHash,
    refused: {
      plan: "OpsCrew Managed DNS records plan",
      unchanged,
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(planned.planHash);
  const again = await planDnssrvRecords(client, request);
  if (again.planHash !== planned.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The records in OpsCrew Managed DNS changed since the records plan of ${plan.app.name} was shown, so OpsCrew wrote none of them. ${unchanged}`,
      { hint: `Run \`${command}\` again to see what is there now.` },
    );
  }
  await input.beforeWrite?.();
  await served();
  const written: string[] = [];
  let failed = false;
  try {
    for (const hostname of writeOrder(planned.changes)) {
      const here = planned.changes.filter((c) => c.hostname === hostname);
      const puts = here.filter((c) => c.change === "put").map((c) => c.type);
      const deletes = here.filter((c) => c.change === "delete").map((c) => c.type);
      if (puts.length > 0) {
        const wanted = request.wanted.find((w) => w.hostname === hostname)?.records ?? [];
        try {
          await client.replace(
            planned.zone,
            hostname,
            wanted.filter((r) => puts.includes(r.type)),
          );
        } catch (error) {
          throw challengeRefused(plan, hostname, error);
        }
      }
      // The put above took the place of the types that can't stand beside its own.
      const gone = replacedTypes(puts);
      const rest = deletes.filter((type) => !gone.includes(type));
      if (rest.length > 0) await client.remove(planned.zone, hostname, rest);
      written.push(...here.map((c) => `${c.type} ${hostname}`));
    }
  } catch (error) {
    failed = true;
    if (written.length === 0) throw error;
    // Some names were written before the failure: never "nothing was changed".
    const said = (error instanceof OpsCrewError ? error.message : String(error)).replace(
      /\s*Nothing(?: in OpsCrew Managed DNS)? was changed\./g,
      "",
    );
    throw new OpsCrewError(
      error instanceof OpsCrewError ? error.code : "PROVIDER_ERROR",
      `${said} OpsCrew had already written ${listText(written)} in OpsCrew Managed DNS.`,
      {
        hint:
          (error instanceof OpsCrewError ? error.hint : undefined) ??
          `Run \`${command}\` again to write the rest.`,
      },
    );
  } finally {
    // What was written is audited, also when a later hostname failed half-way.
    if (written.length > 0 || failed) {
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: failed ? "dnssrv records partly written" : "dnssrv records written",
        phase: input.phase,
        target: planned.planHash,
        decision: "approved",
        detail: `zone ${planned.zone}: ${written.length > 0 ? written.join(", ") : "none"}`,
      });
    }
  }
  deps.reporter.success(
    `Wrote the OpsCrew Managed DNS records of ${plan.app.name}: ${listText(written)}.`,
  );
  return { plan: planned, applied: true };
}

/**
 * The removal plan scoped to this deployment: OpsCrew-managed address records only where every
 * one points at the deployment's server or edge (another OpsCrew deployment may have reused the
 * domain since), and CAA only at a name whose address records go. Answers the plan, hashed again, and what stays.
 */
function scopedRemoval(
  planned: DnssrvRecordsPlan,
  address: ServerAddress | undefined,
  edge: DnssrvEdge | undefined,
): { plan: DnssrvRecordsPlan; left: string[] } {
  const ours = new Set(
    [
      address?.ipv4,
      address?.ipv6,
      edge?.cname,
      ...(edge?.ipv4 ?? []),
      ...(edge?.ipv6 ?? []),
      ...(edge?.validation ?? []).map(({ target }) => target),
    ].filter((content) => content !== undefined),
  );
  const addressOf = (line: string) => line.slice(0, line.lastIndexOf(" "));
  const left: string[] = [];
  const keep = (change: DnssrvRecordChange) =>
    change.type === "CAA" ||
    (change.current.length > 0 && change.current.every((line) => ours.has(addressOf(line))));
  for (const change of planned.changes) {
    if (!keep(change))
      left.push(`${change.type} ${change.hostname} (${change.current.join(", ")})`);
  }
  const leftHosts = new Set(
    planned.changes.filter((change) => !keep(change)).map((change) => change.hostname),
  );
  const changes = planned.changes.filter(
    (change) => keep(change) && !(change.type === "CAA" && leftHosts.has(change.hostname)),
  );
  const body = { action: planned.action, app: planned.app, zone: planned.zone, changes };
  return { plan: { ...body, planHash: sha256Hex(canonicalJson(body)) }, left };
}

/** What {@link removeDnssrvRecords} may delete. */
interface RemovalScope {
  plan: DeployPlan;
  /** The deployment's address as recorded before the teardown; unknown: no address records go. */
  address: ServerAddress | undefined;
  /** The edge's names, read before the teardown; unknown: records that point at an edge stay. */
  edge?: DnssrvEdge;
  /** The names looked at (default: the domain, its `www.` and what proved them to an edge). */
  hostnames?: readonly string[];
}

/** The removal plan of the deployment's records there now, read-only, and what it leaves. */
export async function dnssrvRemovalPlan(
  client: DnssrvClient,
  { plan, address, edge, hostnames }: RemovalScope,
): Promise<{ plan: DnssrvRecordsPlan; left: string[] }> {
  const previewDomain = plan.environment?.previews?.domain;
  const domain = plan.dns.domain;
  const zone = await findDnssrvZone(client, plan);
  const names =
    hostnames ??
    (previewDomain !== undefined
      ? [`*.${previewDomain}`]
      : domain === undefined
        ? []
        : [domain, ...(domain.startsWith("www.") ? [] : [`www.${domain}`])]);
  const request = {
    app: plan.app.name,
    zone: zone.zone,
    wanted: [
      ...names.map((hostname) => ({ hostname, records: [] as DnssrvRecordSet[] })),
      ...(hostnames === undefined ? leftoverValidation(zone, domain, []) : []),
    ],
  };
  return scopedRemoval(await planDnssrvRecords(client, request), address, edge);
}

/**
 * `opscrew destroy` (#187): deletes the records OpsCrew wrote for this deployment in OpsCrew Managed
 * DNS (at its recorded `address` or its `edge`, and CAA, at the domain and at `www.`), never anyone
 * else's, through a records plan of their own approved by its hash with the app's typed name,
 * planned again after the approval. Address records of another address are left and named in
 * `left`. Nothing of OpsCrew's there asks nothing.
 */
export async function removeDnssrvRecords(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  input: RemovalScope & {
    client: DnssrvClient;
    command: string;
    phase: PhaseName;
    /** What a refusal says stays as it was (default: the records). */
    unchanged?: string;
    /** Shows the plan and its hash, and deletes nothing. */
    planOnly?: boolean;
  },
): Promise<DnssrvRecordsOutcome & { left: string[] }> {
  const { client, plan, command } = input;
  if (dnssrvTargetDomain(plan) === undefined) return { applied: false, left: [] };
  const { plan: planned, left } = await dnssrvRemovalPlan(client, input);
  if (planned.changes.length === 0) return { plan: planned, applied: false, left };
  const details = describe(planned);
  deps.reporter.info(details);
  if (input.planOnly === true) {
    return { plan: planned, pendingHash: planned.planHash, applied: false, left };
  }
  await requestApproval(deps, {
    kind: "iac-apply",
    title: `Delete the OpsCrew Managed DNS records of ${plan.app.name} (${planned.changes.length} to delete)`,
    details: `${details}\nType "${plan.app.name}" to confirm.`,
    hash: planned.planHash,
    guard: { allowDestroy: true, confirmPhrase: plan.app.name },
    refused: {
      plan: "OpsCrew Managed DNS records removal",
      unchanged: input.unchanged ?? "The records in OpsCrew Managed DNS stay.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(planned.planHash, { allowDestroy: true });
  const again = await dnssrvRemovalPlan(client, input);
  if (again.plan.planHash !== planned.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The records in OpsCrew Managed DNS changed since their removal plan was shown, so OpsCrew deleted none of them. The records stay.`,
      { hint: `Run \`${command}\` again to see what is there now.` },
    );
  }
  const deleted: string[] = [];
  let failed = false;
  try {
    for (const hostname of [...new Set(planned.changes.map((c) => c.hostname))]) {
      const types = planned.changes.filter((c) => c.hostname === hostname).map((c) => c.type);
      await client.remove(planned.zone, hostname, types);
      deleted.push(...types.map((type) => `${type} ${hostname}`));
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: failed ? "dnssrv records partly deleted" : "dnssrv records deleted",
      phase: input.phase,
      target: planned.planHash,
      decision: "approved",
      detail: `zone ${planned.zone}: ${deleted.length > 0 ? deleted.join(", ") : "none"}`,
    });
  }
  deps.reporter.success(
    `Deleted the OpsCrew Managed DNS records of ${plan.app.name}: ${listText(deleted)}.`,
  );
  return { plan: planned, applied: true, left };
}
