/**
 * The records an app needs in OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187), as a plan of
 * their own after the server's address is known: the domain's A (and AAAA when the server has
 * IPv6), the same at `www.` with `dns.www`, and CAA for the certificate's issuers (none on the zone
 * apex). The plan holds the records there now beside the wanted ones, is hashed, approved as
 * `iac-apply` by its hash (`--approve <hash>` in a script; `--yes` never grants it), read again
 * after the approval and written only when nothing changed in between (Constitution I).
 */
import type { PhaseName } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { caaIssuers } from "@opscrew/iac-templates";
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
} from "./client";

/** The record types OpsCrew manages at an app's hostnames, in the plan's order. */
const TYPES: readonly DnssrvRecordType[] = ["A", "AAAA", "CAA"];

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
 * `*.<previews.domain>` (no `www.`, no apex CAA).
 */
export function wantedDnssrvRecords(
  plan: DeployPlan,
  address: ServerAddress,
  ttl: number = DNSSRV_STANDARD_TTL,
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

/** The hostnames whose records the app needs, and the types it needs there, without an address. */
function wantedTypes(plan: DeployPlan): { hostname: string; types: DnssrvRecordType[] }[] {
  const previewDomain = plan.environment?.previews?.domain;
  if (previewDomain !== undefined) {
    return [{ hostname: `*.${previewDomain}`, types: ["A", "AAAA"] }];
  }
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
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

/**
 * A record OpsCrew did not create that stands in the way at `hostname`: of a type the app needs
 * there, or a CNAME, which can't sit beside any other record.
 */
function foreignRecord(
  there: readonly DnssrvRecord[],
  types: readonly DnssrvRecordType[],
): DnssrvRecord | undefined {
  return there.find(
    (r) =>
      r.type === "CNAME" ||
      ((types as readonly string[]).includes(r.type) && r.managedBy !== "opscrew"),
  );
}

/** The stop for a record OpsCrew did not create at a name the app needs. */
function foreignStop(hostname: string, record: DnssrvRecord, after: string): OpsCrewError {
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
 * records can't be written after it (read-only): `dns.edge`, the token, the zone and a record
 * OpsCrew did not create at a name the app needs. Answers the zone.
 */
export async function preflightDnssrv(
  deps: Pick<PhaseDeps, "reporter">,
  input: { client: DnssrvClient; plan: DeployPlan },
): Promise<DnssrvZone | undefined> {
  const { client, plan } = input;
  if (dnssrvTargetDomain(plan) === undefined) return undefined;
  refuseEdge(plan);
  const zone = await findDnssrvZone(client, plan, deps.reporter);
  const zoned: DeployPlan = { ...plan, dns: { ...plan.dns, zone: zone.zone } };
  for (const { hostname, types } of wantedTypes(zoned)) {
    const foreign = foreignRecord(await client.records(zone.zone, hostname), types);
    if (foreign !== undefined) throw foreignStop(hostname, foreign, "Nothing was changed.");
  }
  return zone;
}

/** dns.edge in front of OpsCrew Managed DNS isn't supported yet: its records need a CNAME. */
function refuseEdge(plan: DeployPlan): void {
  if (plan.dns.edge === undefined) return;
  const target = dnssrvTargetDomain(plan) ?? plan.dns.domain ?? "the domain";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `dns.edge (${plan.dns.edge}) in front of OpsCrew Managed DNS isn't supported yet: OpsCrew would point ${target} at the server past the edge. Nothing was changed.`,
    {
      hint: "Remove dns.edge from opscrew/plan.yaml to serve the app directly, then run the command again.",
    },
  );
}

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
  throw new OpsCrewError(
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
    // An address of either family the app needs: a foreign A or AAAA beside it splits visitors.
    if (needed.includes("A") || needed.includes("AAAA")) {
      for (const family of ["A", "AAAA"] as const)
        if (!needed.includes(family)) needed.push(family);
    }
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
 * The app's records plan for the server's `address`, read-only: its zone found, the wanted records
 * computed and compared. Used to show the plan (with its hash) and to tell its hash apart from the
 * infrastructure plan's among `--approve` hashes.
 */
export async function dnssrvRecordsPlan(
  client: DnssrvClient,
  plan: DeployPlan,
  address: ServerAddress,
  reporter?: Pick<PhaseDeps["reporter"], "warn">,
  ttl?: number,
): Promise<{
  request: { app: string; zone: string; wanted: DnssrvHostRecords[] };
  plan: DnssrvRecordsPlan;
}> {
  refuseEdge(plan);
  const zone = await findDnssrvZone(client, plan, reporter);
  const zoned: DeployPlan = { ...plan, dns: { ...plan.dns, zone: zone.zone } };
  const request = {
    app: plan.app.name,
    zone: zone.zone,
    wanted: wantedDnssrvRecords(zoned, address, ttl),
  };
  return { request, plan: await planDnssrvRecords(client, request) };
}

/**
 * Writes the app's records in OpsCrew Managed DNS through a records plan approved by its hash:
 * nothing to change asks nothing; a plan-only run shows the plan and its hash; after the approval
 * the records are planned again and written only when the hash is the same.
 */
export async function syncDnssrvRecords(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  input: {
    client: DnssrvClient;
    plan: DeployPlan;
    address: ServerAddress;
    planOnly: boolean;
    command: string;
    phase: PhaseName;
    /**
     * What a refusal or a failure says is unchanged; after the infrastructure apply, the server is
     * set up and only its records are not written.
     */
    unchanged?: string;
    /** The addresses' TTL (default 300; 60 during a move's cutover). */
    ttl?: number;
    /** What the approval asks to do, in words (default: write the records). */
    purpose?: string;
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
  const { request, plan: planned } = await dnssrvRecordsPlan(
    client,
    plan,
    input.address,
    deps.reporter,
    input.ttl,
  );
  if (planned.changes.length === 0) {
    deps.reporter.success(
      `The OpsCrew Managed DNS records of ${plan.app.name} are already in place; nothing changes.`,
    );
    return { plan: planned, applied: false };
  }
  const details = describe(planned);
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
  const written: string[] = [];
  let failed = false;
  try {
    for (const hostname of [...new Set(planned.changes.map((c) => c.hostname))]) {
      const here = planned.changes.filter((c) => c.hostname === hostname);
      const puts = here.filter((c) => c.change === "put").map((c) => c.type);
      const deletes = here.filter((c) => c.change === "delete").map((c) => c.type);
      if (puts.length > 0) {
        const wanted = request.wanted.find((w) => w.hostname === hostname)?.records ?? [];
        await client.replace(
          planned.zone,
          hostname,
          wanted.filter((r) => puts.includes(r.type)),
        );
      }
      if (deletes.length > 0) await client.remove(planned.zone, hostname, deletes);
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
 * The removal plan scoped to this deployment: OpsCrew-managed A and AAAA records only where every
 * address is the deployment's (another OpsCrew deployment may have reused the domain since), and
 * CAA only at a name whose address records go. Answers the plan, hashed again, and what stays.
 */
function scopedRemoval(
  planned: DnssrvRecordsPlan,
  address: ServerAddress | undefined,
): { plan: DnssrvRecordsPlan; left: string[] } {
  const ours = new Set([address?.ipv4, address?.ipv6].filter((ip) => ip !== undefined));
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

/**
 * `opscrew destroy` (#187): deletes the records OpsCrew wrote for this deployment in OpsCrew Managed
 * DNS (A and AAAA at its recorded `address`, and CAA, at the domain and at `www.`), never anyone
 * else's, through a records plan of their own approved by its hash with the app's typed name,
 * planned again after the approval. Address records of another address are left and named in
 * `left`. Nothing of OpsCrew's there asks nothing.
 */
export async function removeDnssrvRecords(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  input: {
    client: DnssrvClient;
    plan: DeployPlan;
    command: string;
    phase: PhaseName;
    /** The deployment's address as recorded before the teardown; unknown: no address records go. */
    address: ServerAddress | undefined;
  },
): Promise<DnssrvRecordsOutcome & { left: string[] }> {
  const { client, plan, command } = input;
  const previewDomain = plan.environment?.previews?.domain;
  const domain = plan.dns.domain;
  if (previewDomain === undefined && domain === undefined) return { applied: false, left: [] };
  const zone = await findDnssrvZone(client, plan);
  const hostnames =
    previewDomain !== undefined
      ? [`*.${previewDomain}`]
      : [
          domain as string,
          ...((domain as string).startsWith("www.") ? [] : [`www.${domain as string}`]),
        ];
  const request = {
    app: plan.app.name,
    zone: zone.zone,
    wanted: hostnames.map((hostname) => ({
      hostname,
      records: [] as DnssrvRecordSet[],
    })),
  };
  const { plan: planned, left } = scopedRemoval(
    await planDnssrvRecords(client, request),
    input.address,
  );
  if (planned.changes.length === 0) return { plan: planned, applied: false, left };
  const details = describe(planned);
  deps.reporter.info(details);
  await requestApproval(deps, {
    kind: "iac-apply",
    title: `Delete the OpsCrew Managed DNS records of ${plan.app.name} (${planned.changes.length} to delete)`,
    details: `${details}\nType "${plan.app.name}" to confirm.`,
    hash: planned.planHash,
    guard: { allowDestroy: true, confirmPhrase: plan.app.name },
    refused: {
      plan: "OpsCrew Managed DNS records removal",
      unchanged: "The records in OpsCrew Managed DNS stay.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(planned.planHash, { allowDestroy: true });
  const again = scopedRemoval(await planDnssrvRecords(client, request), input.address);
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
