/**
 * The zone plan of a move (data model 5): B's zone added when it is missing, A's records that are
 * no OpsCrew app's copied to it create-only (records that differ, and those only in B, are listed
 * and never changed), and an app's mark written or deleted. The address updater's records of a
 * server at home, which no shadow root makes, are copied too and kept as A's updater keeps them,
 * planned by id and never by their content. Planned here, shown with the app's servers' addresses
 * masked, approved by its hash (`cloudflare-apply`) and applied through the Cloudflare client.
 * A's zone is only read.
 */
import {
  CLOUDFLARE_TOKEN_PAGE,
  type CloudflareRecordInput,
  type CloudflareZoneRecord,
  type CloudflareZoneRecordInput,
  OPSCREW_MANAGED_COMMENT,
  SHARED_RULES,
  type SharedRuleRef,
  type ZonePermissionNeed,
} from "@opscrew/connector-cloudflare";
import {
  canonicalJson,
  escapeRegExp,
  listText,
  OpsCrewError,
  plural,
  sha256Hex,
} from "@opscrew/core";
import { recordsMissingFromZone, sameRecordContent } from "../domain";
import { recordText } from "../domain/connect-plan";
import { hosts, sameHosts } from "../domain/switch";
import { UPDATER_RECORD_COMMENT } from "../home/records";
import { originTlsHostnames } from "../provision/origin-tls";
import { sharedDesired } from "../provision/shared-cloudflare";
import { appliesNow } from "../retarget/steps";
import { readServerAddresses, requestApproval } from "../shared";
import { clearPending, type MovePlanKey, writePending } from "./progress";
import { pendingStop } from "./shared";
import {
  ABORT_COMMAND,
  accountName,
  accountWords,
  B_TOKEN_VAR,
  bug,
  MOVE_COMMAND,
  moveAudit,
  refusal,
} from "./texts";
import type { MoveSession, MoveZone, StepStop } from "./types";

/** The comment of a mark's TXT records: no copy or foreign-record check takes it for an app's. */
export const MARK_COMMENT = "OpsCrew move mark";
/** The first label of every mark's name: `_opscrew-move.<label>.<zone>`. */
export const MARK_PREFIX = "_opscrew-move.";

/** A's and B's zone records read just before a plan or a check, so it doesn't list them again. */
export interface ListedRecords {
  a?: readonly CloudflareZoneRecord[];
  b?: readonly CloudflareZoneRecord[];
}

/** A DNS record of a zone plan: every field a copy keeps, without its id and Cloudflare's `meta`. */
export type ZoneRecord = CloudflareZoneRecordInput;

/** The TXT records of one app's mark a zone plan writes (contents) and deletes (record ids). */
export interface ZoneMarks {
  name: string;
  create: string[];
  delete: string[];
}

/**
 * A's records of a type and name against B's, listed and never changed: B has other values of
 * them (or one proxied differently, or a CNAME there that Cloudflare won't put another record
 * beside). After the switch B's are served.
 */
export interface ZoneDifference {
  /** A's records' type and name. */
  type: string;
  name: string;
  a: ZoneRecord[];
  b: ZoneRecord[];
}

/** The zone plan (data model 5); `planHash` is the SHA-256 of the canonical JSON of the rest. */
export interface ZoneCopy {
  zone: string;
  from: { accountId: string; zoneId: string };
  /** No `zoneId`: the plan adds the zone to B. */
  to: { accountId: string; zoneId?: string };
  createZone: boolean;
  /** In A, missing from B: created in B. */
  create: ZoneRecord[];
  /** The same type and name in both, other content: listed only (B's is served after the switch). */
  differ: ZoneDifference[];
  /** Listed only, never deleted. */
  onlyInB: ZoneRecord[];
  /** A's records not copied, and why. */
  skipped: { record: ZoneRecord; reason: string }[];
  /**
   * The address updater's records of a server at home, which no shadow root makes: B's copies kept
   * as A's updater keeps A's records (it writes there until the move's finish). By ids, types and
   * names only, never by content (the home's address), so the hash can't reveal it; the apply
   * writes A's records as the plan made after the approval reads them (`values`).
   */
  updater: {
    /** A's records (`from`) B has no copy of: created in B. */
    create: { from: string; type: string; name: string }[];
    /** B's copies (`id`) whose value isn't A's record `from` any more: updated in place. */
    update: { id: string; from: string; type: string; name: string }[];
    /**
     * B's copies of records A's updater no longer keeps (an address family gone): deleted by the
     * switch's plan only, approved with the zone's name typed; a prepare's plan keeps them.
     */
    delete: { id: string; type: string; name: string }[];
  };
  marks?: ZoneMarks;
  planHash: string;
}

/**
 * A zone plan with what isn't hashed: its text as shown before the approval (addresses masked),
 * and A's records of the address updater by id, with their values as read for this plan.
 */
export interface ZonePlan extends ZoneCopy {
  details: string;
  values: ReadonlyMap<string, ZoneRecord>;
}

/** Shown in place of an app's server's address. */
const MASKED_ADDRESS = "<server address>";

/**
 * True for a record Cloudflare made, by its `meta` (research R10): `read_only`, as a Workers custom
 * domain's record is; `origin_worker_id`, the Worker such a record serves, is a second sign. The
 * one place that reads them.
 */
function cloudflareManaged(record: Pick<CloudflareZoneRecord, "meta">): boolean {
  const meta = record.meta ?? {};
  return meta.read_only === true || meta.origin_worker_id !== undefined;
}

/** True for a mark's record: its comment, or its name under {@link MARK_PREFIX}. */
function isMarkRecord(record: Pick<CloudflareZoneRecord, "name" | "comment">): boolean {
  return record.comment?.trim() === MARK_COMMENT || record.name.startsWith(MARK_PREFIX);
}

/** True for an A or AAAA record the address updater of a server at home keeps (its comment). */
function isUpdaterRecord(record: Pick<CloudflareZoneRecord, "type" | "comment">): boolean {
  const type = record.type.toUpperCase();
  return record.comment?.trim() === UPDATER_RECORD_COMMENT && (type === "A" || type === "AAAA");
}

/** True for a set (a type and a name) of the address updater's records only. */
const updaterSet = (records: readonly CloudflareZoneRecord[]) =>
  records.length > 0 && records.every(isUpdaterRecord);

/** Why `record` is never copied nor compared, or `undefined` for a record a copy keeps. */
function skipReason(record: CloudflareZoneRecord, zone: string): string | undefined {
  if (record.comment?.trim() === OPSCREW_MANAGED_COMMENT) {
    return "OpsCrew's record: each app's own prepare makes it in the new account";
  }
  if (isMarkRecord(record)) return "a mark of the move";
  if (record.meta?.email_routing === true) {
    return "Email Routing's record: turn Email Routing on in the new account once its zone is active";
  }
  if (record.meta?.origin_worker_id !== undefined) {
    return "a Workers custom domain's record: Cloudflare makes it when the domain is attached to its Worker in the new account";
  }
  if (cloudflareManaged(record)) return "made by Cloudflare";
  if (record.type.toUpperCase() === "NS" && record.name.toLowerCase() === zone) {
    return "the zone's own nameservers: the new account's zone has its own";
  }
  return undefined;
}

/** `record` without its id and `meta`, as a plan holds it. */
function zoneRecord(record: CloudflareZoneRecord): ZoneRecord {
  const { id: _id, meta: _meta, ...rest } = record;
  return rest;
}

/** {@link zoneRecord}, an address updater's record without its content (the home's address). */
function hashed(record: CloudflareZoneRecord): ZoneRecord {
  return isUpdaterRecord(record)
    ? { ...zoneRecord(record), content: MASKED_ADDRESS }
    : zoneRecord(record);
}

/** A record's id, type and name, as a plan names an address updater's. */
const named = ({ id, type, name }: CloudflareZoneRecord) => ({ id, type, name });

const byId = <T extends { id: string }>(items: T[]): T[] =>
  items.sort((x, y) => x.id.localeCompare(y.id));

/** `record` as the client creates it: a record with `data` (SRV, CAA) without its `content`. */
export function recordInput(record: ZoneRecord): ZoneRecord {
  if (record.data === undefined) return record;
  const { content: _content, ...rest } = record;
  return rest;
}

/** A record's type and name, the set it belongs to. */
const keyOf = (record: Pick<ZoneRecord, "type" | "name">) =>
  `${record.type.toUpperCase()} ${record.name.toLowerCase()}`;

/**
 * A CNAME beside another type of record of the name, which Cloudflare refuses to create; not at
 * the zone's apex, where Cloudflare flattens a CNAME and takes other records beside it.
 */
function cnameClash(a: CloudflareZoneRecord, b: CloudflareZoneRecord, zone: string): boolean {
  const name = a.name.toLowerCase();
  if (name !== b.name.toLowerCase() || name === zone) return false;
  const types = [a.type.toUpperCase(), b.type.toUpperCase()];
  return types[0] !== types[1] && types.includes("CNAME");
}

/** True when `a` and `b` are the same value but one is proxied and the other not. */
function proxiedApart(a: Omit<ZoneRecord, "ttl">, b: Omit<ZoneRecord, "ttl">): boolean {
  return sameRecordContent(a, b) && Boolean(a.proxied) !== Boolean(b.proxied);
}

/** `records` by their type and name. */
function sets(records: readonly CloudflareZoneRecord[]): Map<string, CloudflareZoneRecord[]> {
  const found = new Map<string, CloudflareZoneRecord[]>();
  for (const record of records)
    found.set(keyOf(record), [...(found.get(keyOf(record)) ?? []), record]);
  return found;
}

const byJson = <T>(items: readonly T[]): T[] =>
  [...items].sort((x, y) => canonicalJson(x).localeCompare(canonicalJson(y)));

/** The plan's changes to the address updater's copies in B. */
export function updaterChanges(plan: Pick<ZoneCopy, "updater">): number {
  const { create, update, delete: gone } = plan.updater;
  return create.length + update.length + gone.length;
}

/**
 * The plan's changes: the zone added, the records created, the address updater's copies created,
 * updated or deleted, the mark's records written or deleted.
 */
function changeCount(plan: ZoneCopy): number {
  const marks = (plan.marks?.create.length ?? 0) + (plan.marks?.delete.length ?? 0);
  return (plan.createZone ? 1 : 0) + plan.create.length + updaterChanges(plan) + marks;
}

/** True for a plan that only deletes a mark (the finish's, the abort's): it copies nothing. */
function deletesOnly(marks: ZoneMarks | undefined): boolean {
  return marks !== undefined && marks.create.length === 0 && marks.delete.length > 0;
}

/** Stops unless `marks` names a mark and deletes only TXT records of that name in `inB`. */
function requireMarks(marks: ZoneMarks, inB: readonly CloudflareZoneRecord[]): void {
  if (!marks.name.startsWith(MARK_PREFIX)) {
    throw bug(`The zone plan's mark ${marks.name} is not named as a mark of the move.`);
  }
  const own = new Set(
    inB
      .filter((record) => record.type.toUpperCase() === "TXT" && record.name === marks.name)
      .map((record) => record.id),
  );
  const other = marks.delete.find((id) => !own.has(id));
  if (other !== undefined) {
    throw bug(
      `The zone plan deletes the record ${other}, which is not a TXT record of ${marks.name}.`,
    );
  }
}

/**
 * The zone plan, read-only: A's records that are no OpsCrew app's (not OpsCrew's comment, not
 * Cloudflare's own, not the apex NS, not a mark) compared with B's by type, name and normalised
 * content (`recordsMissingFromZone`), set by set (a type and a name). A's values missing from B are
 * created when B has no other value of the set and none proxied differently; otherwise, or when
 * B has a CNAME clash Cloudflare would refuse, the set is listed and never changed. B's sets that
 * A doesn't have are listed; B's zone is added when it has none; and the mark's records
 * (`marks`, a mark's name, deleting only its TXT records). The address updater's records follow
 * A's ({@link ZoneCopy.updater}): created, updated in place, and deleted only by the switch's plan
 * (`switching`); any other set holding one of them is listed, its content masked. A's records are
 * read only while A's zone is active (it is authoritative) and never for a plan that only deletes
 * a mark. `listed`: either zone's records read just before, which are not listed again.
 */
export async function planZone(
  session: MoveSession,
  options: { marks?: ZoneMarks; listed?: ListedRecords; switching?: boolean } = {},
): Promise<ZonePlan> {
  const { zone } = session;
  const { a, b } = session.accounts;
  const { marks } = options;
  const copies = !deletesOnly(marks) && a.zone?.status === "active";
  const reads = copies || (marks?.delete.length ?? 0) > 0;
  const inA = copies ? (options.listed?.a ?? (await a.client.listZoneRecords(a.zoneId))) : [];
  const inB =
    reads && b.zone !== undefined
      ? (options.listed?.b ?? (await b.client.listZoneRecords(b.zone.id)))
      : [];
  if (marks !== undefined) requireMarks(marks, inB);
  const skipped: ZoneCopy["skipped"] = [];
  const fromA: CloudflareZoneRecord[] = [];
  for (const record of inA) {
    const reason = skipReason(record, zone);
    if (reason === undefined) fromA.push(record);
    else skipped.push({ record: zoneRecord(record), reason });
  }
  const fromB = copies ? inB.filter((record) => skipReason(record, zone) === undefined) : [];
  const inSetsA = sets(fromA);
  const inSetsB = sets(fromB);
  const create: ZoneRecord[] = [];
  const differ: ZoneDifference[] = [];
  /** B's records a difference lists. */
  const listed = new Set<CloudflareZoneRecord>();
  const differs = (
    first: CloudflareZoneRecord,
    setA: readonly CloudflareZoneRecord[],
    setB: readonly CloudflareZoneRecord[],
  ) => {
    differ.push({
      type: first.type,
      name: first.name,
      a: byJson(setA.map(hashed)),
      b: byJson(setB.map(hashed)),
    });
    for (const record of setB) listed.add(record);
  };
  const updater: ZoneCopy["updater"] = { create: [], update: [], delete: [] };
  /** B's copies of records A's updater no longer keeps, which a prepare keeps for the switch. */
  const kept: CloudflareZoneRecord[] = [];
  const gone = (copies: readonly CloudflareZoneRecord[]) => {
    if (options.switching === true) updater.delete.push(...copies.map(named));
    else kept.push(...copies);
    for (const record of copies) listed.add(record);
  };
  /**
   * B's copies follow A's records of the set: each value B lacks takes one of B's copies that A
   * no longer has (in id order, an update in place) or is created; copies left over are gone.
   */
  const follow = (setA: readonly CloudflareZoneRecord[], setB: readonly CloudflareZoneRecord[]) => {
    const newer = byId(recordsMissingFromZone(setA, setB));
    const older = byId(recordsMissingFromZone(setB, setA));
    newer.forEach(({ id: from, type, name }, at) => {
      const copy = older[at];
      if (copy === undefined) updater.create.push({ from, type, name });
      else updater.update.push({ id: copy.id, from, type, name });
    });
    gone(older.slice(newer.length));
    for (const record of setB) listed.add(record);
  };
  for (const [key, setA] of inSetsA) {
    const first = setA[0] as CloudflareZoneRecord;
    const setB = inSetsB.get(key) ?? [];
    if (updaterSet(setA) && setB.every(isUpdaterRecord)) {
      const clash = setB.length === 0 ? fromB.filter((r) => cnameClash(first, r, zone)) : [];
      if (clash.length > 0) differs(first, setA, clash);
      else follow(setA, setB);
      continue;
    }
    // A set the updater shares with other records is listed, and never copied.
    if ([...setA, ...setB].some(isUpdaterRecord)) {
      differs(first, setA, setB);
      continue;
    }
    if (setB.length === 0) {
      const clash = fromB.filter((record) => cnameClash(first, record, zone));
      if (clash.length > 0) differs(first, setA, clash);
      else create.push(...setA.map(zoneRecord));
      continue;
    }
    // A value is added only where B has no other value of the set; otherwise the set is listed.
    const apart = setA.some((one) => setB.some((other) => proxiedApart(one, other)));
    if (recordsMissingFromZone(setB, setA).length > 0 || apart) differs(first, setA, setB);
    else create.push(...recordsMissingFromZone(setA, setB).map(zoneRecord));
  }
  for (const [key, setB] of inSetsB) {
    if (!inSetsA.has(key) && updaterSet(setB)) gone(setB);
  }
  const body: Omit<ZoneCopy, "planHash"> = {
    zone,
    from: { accountId: a.accountId, zoneId: a.zoneId },
    to: { accountId: b.accountId, ...(b.zone === undefined ? {} : { zoneId: b.zone.id }) },
    createZone: b.zone === undefined,
    create: byJson(create),
    differ: byJson(differ),
    onlyInB: byJson(
      fromB.filter((record) => !inSetsA.has(keyOf(record)) && !listed.has(record)).map(hashed),
    ),
    skipped: byJson(skipped),
    updater: {
      create: updater.create.sort((x, y) => x.from.localeCompare(y.from)),
      update: byId(updater.update),
      delete: byId(updater.delete),
    },
    ...(marks === undefined ? {} : { marks }),
  };
  const plan: ZoneCopy = { ...body, planHash: sha256Hex(canonicalJson(body)) };
  const values = new Map(fromA.filter(isUpdaterRecord).map((r) => [r.id, zoneRecord(r)]));
  const addresses = await serverAddresses(session, [...inA, ...inB]);
  const text = describeZone(session, plan, { addresses, values, kept: kept.map(named) });
  return { ...plan, values, details: session.deps.redactor.redact(text) };
}

/**
 * The addresses of the apps' servers: those OpsCrew's A and AAAA records in either zone (`listed`)
 * point at, its address updater's at a home's included, and the covered environments' servers
 * this computer knows.
 */
async function serverAddresses(
  session: MoveSession,
  listed: readonly CloudflareZoneRecord[],
): Promise<string[]> {
  const found = listed
    .filter(
      (record) => isUpdaterRecord(record) || record.comment?.trim() === OPSCREW_MANAGED_COMMENT,
    )
    .filter((record) => ["A", "AAAA"].includes(record.type.toUpperCase()))
    .map((record) => record.content);
  for (const env of session.environments) {
    const known = await readServerAddresses(env.paths);
    for (const address of [known.deployment, ...Object.values(known.servers ?? {})]) {
      if (address === undefined) continue;
      found.push(address.ipv4, ...(address.ipv6 === undefined ? [] : [address.ipv6]));
    }
  }
  return [...new Set(found.filter((one) => one.length > 0))];
}

/** `MX example.com 10 mail.example.com`, ` (proxied)` when it is: the addresses masked. */
function shownRecord(record: ZoneRecord, addresses: readonly string[]): string {
  let text = recordText({ ...record, proxied: false } as CloudflareRecordInput);
  for (const address of addresses) text = text.replace(addressPattern(address), MASKED_ADDRESS);
  return `${text}${record.proxied ? " (proxied)" : ""}`;
}

/**
 * Where `address` stands as a whole address: `203.0.113.1` is not found inside `203.0.113.10`, while
 * an SPF policy's `ip4:203.0.113.1` and `ip6:2001:db8::1` are.
 */
function addressPattern(address: string): RegExp {
  const escaped = escapeRegExp(address);
  const pattern = address.includes(":")
    ? `(?:(?<=ip6:)|(?<![0-9a-fA-F:]))${escaped}(?![0-9a-fA-F]|:[0-9a-fA-F])`
    : `(?<![\\d.])${escaped}(?!\\d|\\.\\d)`;
  return new RegExp(pattern, "g");
}

/** The difference in words: `Old has x', y'; New has x, y`, and a value proxied in one only. */
function differenceText(
  difference: ZoneDifference,
  names: { a: string; b: string },
  text: (record: ZoneRecord) => string,
): string {
  const line = `${names.a} has ${difference.a.map(text).join(", ")}; ${names.b} has ${difference.b.map(text).join(", ")}`;
  const apart = difference.a.find((one) => difference.b.some((other) => proxiedApart(one, other)));
  if (apart === undefined) return line;
  const [on, off] = apart.proxied ? [names.a, names.b] : [names.b, names.a];
  return `${line} (proxied in ${on}, not in ${off})`;
}

/** The plan in words, as its approval shows it. */
function describeZone(
  session: MoveSession,
  plan: ZoneCopy,
  read: {
    addresses: readonly string[];
    /** A's records of the address updater, by id, as read for the plan. */
    values: ReadonlyMap<string, ZoneRecord>;
    /** B's copies of records A's updater no longer keeps, which a prepare leaves to the switch. */
    kept: readonly { type: string; name: string }[];
  },
): string {
  const { zone, marks, updater } = plan;
  const { a, b } = session.accounts;
  const bName = accountName(b);
  const aName = accountName(a);
  const text = (record: ZoneRecord) => shownRecord(record, read.addresses);
  const names = (records: readonly { type: string; name: string }[]) =>
    records.map((record) => `${record.type} ${record.name}`).join(", ");
  const lines = [
    `The zone plan for ${zone} in the Cloudflare account ${bName} (hash ${plan.planHash}):`,
  ];
  if (plan.createZone) {
    lines.push(
      `- Add ${zone} to the account ${bName}. It stays pending, and serves nothing, until the switch.`,
    );
  }
  if (plan.create.length > 0) {
    lines.push(
      `- Copy ${plural(plan.create.length, "record")} from the account ${aName}, each with its proxied state, TTL and comment:`,
      ...plan.create.map((record) => `  - ${text(record)}`),
    );
  }
  if (updater.create.length > 0) {
    lines.push(
      `- Copy ${plural(updater.create.length, "record")} of the address updater's from the account ${aName}, each with its proxied state, TTL and comment, its content (your home's address) as the account holds it when the plan is applied:`,
      ...updater.create.map(({ from, type, name }) => {
        const proxied = read.values.get(from)?.proxied === true;
        return `  - ${type} ${name} ${MASKED_ADDRESS}${proxied ? " (proxied)" : ""}`;
      }),
    );
  }
  const writes = `(it writes there until the move's finish)`;
  if (updater.update.length > 0) {
    lines.push(
      `- Update the new account's copies of the address updater's records in place to what it keeps in the account ${aName} now ${writes}: ${names(updater.update)}.`,
    );
  }
  if (updater.delete.length > 0) {
    lines.push(
      `- Delete the new account's copies of the address updater's records that it no longer keeps in the account ${aName}: ${names(updater.delete)}.`,
    );
  }
  if (read.kept.length > 0) {
    lines.push(
      `- Kept until the switch, which deletes them with the zone's name typed: the new account's copies of the address updater's records that it no longer keeps in the account ${aName}: ${names(read.kept)}.`,
    );
  }
  if (a.zone?.status !== "active" && !deletesOnly(marks)) {
    lines.push(
      `- ${aName}'s records were not read, since ${zone} is ${a.zone?.status ?? "gone"} there: nothing is copied.`,
    );
  }
  if (plan.differ.length > 0) {
    lines.push(
      `- Different in the new account's zone, never changed there. A value is copied only where the new account's zone has no other value of its type and name; otherwise the whole set is listed. After the switch the new account's records are served:`,
      ...plan.differ.map(
        (difference) => `  - ${differenceText(difference, { a: aName, b: bName }, text)}`,
      ),
    );
  }
  if (plan.onlyInB.length > 0) {
    lines.push(
      "- Only in the new account's zone, kept as they are:",
      ...plan.onlyInB.map((record) => `  - ${text(record)}`),
    );
  }
  if (plan.skipped.length > 0) {
    lines.push(
      "- Not copied:",
      ...plan.skipped.map(({ record, reason }) => `  - ${text(record)}: ${reason}`),
    );
  }
  if (marks !== undefined && marks.create.length > 0) {
    lines.push(
      `- Write the app's mark of the move, ${marks.name} (${plural(marks.create.length, "TXT record")}): its name, its environments' names and its hostnames, no secret.`,
    );
  }
  if (marks !== undefined && marks.delete.length > 0) {
    lines.push(
      `- Delete ${marks.create.length > 0 ? "the mark's earlier records" : "the app's mark of the move"}, ${marks.name} (${plural(marks.delete.length, "TXT record")}).`,
    );
  }
  if (changeCount(plan) === 0) lines.push("- Nothing to change.");
  lines.push(`Nothing in the account ${aName} changes.`);
  return lines.join("\n");
}

/** The zone permissions B's token needs for the app's pieces: DNS, their rules' phases, SSL. */
export function zoneNeeds(session: MoveSession): ZonePermissionNeed[] {
  const needs = new Set<ZonePermissionNeed>(["dns"]);
  for (const env of session.environments) {
    const { hostnames } = sharedDesired(env.plan, session.zone);
    for (const [ref, hosts] of Object.entries(hostnames)) {
      if ((hosts ?? []).length > 0) needs.add(SHARED_RULES[ref as SharedRuleRef].phase);
    }
    // Origin TLS (the client certificate, AOP, the Origin CA certificate) goes with strict TLS.
    if (
      (hostnames["opscrew-strict-tls"] ?? []).length > 0 ||
      originTlsHostnames(env.plan).length > 0
    ) {
      needs.add("ssl");
    }
  }
  return [...needs];
}

/**
 * The refusal's message and hint when Cloudflare gave B's zone the nameservers A's zone has:
 * pointing the domain at B would change nothing.
 */
export function aNameserversClash(
  session: MoveSession,
  zone: Pick<MoveZone, "nameServers">,
): [message: string, hint: string] | undefined {
  const { a, b } = session.accounts;
  const aServers = hosts(a.zone?.nameServers ?? []);
  if (aServers.length === 0 || !sameHosts(aServers, hosts(zone.nameServers))) return undefined;
  return [
    `Cloudflare gave ${session.zone} in the account ${accountName(b)} the nameservers it has in the account ${accountName(a)} (${listText(zone.nameServers)}), so pointing the domain at the new account would change nothing.`,
    `Run \`${ABORT_COMMAND}\` to remove the zone from the new account, then start the move again (\`${MOVE_COMMAND} --to <account>\`): Cloudflare gives the zone another pair when it is added again.`,
  ];
}

/**
 * Stops unless B's zone has nameservers of its own and B's token has every zone permission the
 * app's pieces need there, each missing one named. `added`: this run added the zone just now. A
 * zone that passed already this run is not checked again.
 */
async function requireUsableZone(
  session: MoveSession,
  zone: MoveZone,
  added: boolean,
): Promise<void> {
  const { b } = session.accounts;
  if (b.usableZoneId === zone.id) return;
  const unchanged = added ? "The zone was added to the new account; nothing else was changed." : "";
  const stop = (
    message: string,
    hint: string,
    code: "PHASE_PRECONDITION" | "CREDENTIALS_INVALID",
  ) =>
    added
      ? new OpsCrewError(code, `${message} ${unchanged}`, { hint })
      : refusal(message, hint, code);
  const clash = aNameserversClash(session, zone);
  if (clash !== undefined) throw stop(...clash, "PHASE_PRECONDITION");
  const { missing } = await b.client.zonePermissions(zone.id, zoneNeeds(session));
  if (missing.length === 0) {
    b.usableZoneId = zone.id;
    return;
  }
  throw stop(
    `${B_TOKEN_VAR} lacks ${listText(missing)} for ${session.zone} in the account ${accountName(b)}, which the app's pieces need there.`,
    `Add ${missing.length === 1 ? "it" : "them"} to the token at ${CLOUDFLARE_TOKEN_PAGE} (for this zone, or all zones of the account), then run \`${session.command}\` again.`,
    "CREDENTIALS_INVALID",
  );
}

/** A's record `id` of the address updater, as `plan` read it. */
function readValue(plan: Pick<ZonePlan, "values">, id: string): ZoneRecord {
  const value = plan.values.get(id);
  if (value === undefined) {
    throw bug(`The zone plan names the address updater's record ${id}, which it did not read.`);
  }
  return value;
}

/** The address updater's records `plan` creates in B, with A's values as `plan` read them. */
export function updaterCreates(plan: Pick<ZonePlan, "updater" | "values">): ZoneRecord[] {
  return plan.updater.create.map(({ from }) => readValue(plan, from));
}

/**
 * B's copies of the address updater's records in `zoneId` brought to `plan`'s (a plan made after
 * the approval, whose hash the approval names, `approved`): each copy to update takes A's values
 * in place (`updateRecord`: content, TTL, proxied state and comment), and each copy A no longer
 * has goes (only in the switch's plan). Audited by ids and types, never their content.
 */
export async function writeUpdaterCopies(
  session: MoveSession,
  zoneId: string,
  plan: Pick<ZonePlan, "updater" | "values">,
  approved: string,
): Promise<void> {
  const { update, delete: gone } = plan.updater;
  if (update.length + gone.length === 0) return;
  const { client } = session.accounts.b;
  for (const copy of update) {
    const { content, ttl, proxied, comment } = readValue(plan, copy.from);
    await client.updateRecord(zoneId, copy.id, {
      ttl,
      ...(content === undefined ? {} : { content }),
      ...(proxied === undefined ? {} : { proxied }),
      ...(comment === undefined ? {} : { comment }),
    });
  }
  for (const copy of gone) await client.deleteRecord(zoneId, copy.id);
  const list = (copies: readonly { id: string; type: string }[]) =>
    copies.map((copy) => `${copy.type} ${copy.id}`).join(", ") || "none";
  await moveAudit(session.deps, {
    kind: "provider-call",
    action: "updater record copies refreshed",
    target: approved,
    decision: "approved",
    detail: `${session.zone}: updated ${list(update)}; deleted ${list(gone)}`,
  });
}

/** Which of the move's waiting plans this is: the zone's, a mark's, or a mark's deletion. */
function planKey(marks: ZoneMarks | undefined): MovePlanKey {
  if (marks === undefined) return { action: "zone" };
  return { action: marks.create.length > 0 ? "mark" : "mark-delete" };
}

/**
 * Applies the zone plan: with B's zone there (and the plan not only deleting a mark), its
 * nameservers and B's zone permissions are checked first; a plan without changes stops there.
 * A run that doesn't apply it now (not interactive, and no `--approve` with its hash) shows it,
 * records it as waiting and stops with the command that applies it. Otherwise it is approved by
 * its hash (`cloudflare-apply`), made again and refused when the hash differs (nothing changed),
 * then B's zone is added when the plan says so (and checked as above before any record), the
 * records and the mark's created in batches of 200 (the address updater's with A's values as the
 * plan made after the approval read them), B's copies of the updater's records updated in place
 * ({@link writeUpdaterCopies}), and the mark's records to delete deleted.
 * `session` holds B's zone from then on.
 * @throws PlanRefusedError when the plan is not approved; `PLAN_HASH_MISMATCH` when the zones
 * changed since it was made.
 */
export async function applyZone(
  session: MoveSession,
  plan: ZonePlan,
): Promise<StepStop | undefined> {
  const { deps, zone } = session;
  const { b } = session.accounts;
  const checks = !deletesOnly(plan.marks);
  if (checks && b.zone !== undefined) await requireUsableZone(session, b.zone, false);
  const changes = changeCount(plan);
  if (changes === 0) {
    // What is listed and never changed is still shown.
    if (plan.differ.length + plan.onlyInB.length + plan.skipped.length > 0) {
      deps.reporter.info(plan.details);
    }
    return undefined;
  }
  const key = planKey(plan.marks);
  if (!appliesNow(session, plan.planHash)) {
    deps.reporter.info(plan.details);
    await writePending(deps, key, plan.planHash);
    return pendingStop(session, plan.planHash);
  }
  await requestApproval(deps, {
    kind: "cloudflare-apply",
    title: `Apply the zone plan to ${zone} in ${accountWords(b)} (${plural(changes, "change")})`,
    details: plan.details,
    hash: plan.planHash,
    refused: {
      plan: "zone plan",
      unchanged: "Nothing in Cloudflare was changed.",
      again: session.command,
    },
  });
  await deps.approvals.assertApprovedCloudflarePlan(plan.planHash);
  const again = await planZone(session, plan.marks === undefined ? {} : { marks: plan.marks });
  if (again.planHash !== plan.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The zones changed since the zone plan ${plan.planHash} was made, so it was not applied. Nothing was changed.`,
      { hint: `Run \`${session.command}\` again to see the new plan.` },
    );
  }
  const audit = (action: string, detail: string) =>
    moveAudit(deps, {
      kind: "provider-call",
      action,
      target: plan.planHash,
      decision: "approved",
      detail,
    });
  deps.reporter.step(`Changing ${zone} in ${accountWords(b)}`);
  let target = b.zone;
  if (plan.createZone) {
    target = { ...(await b.client.createZone(b.accountId, zone)), accountId: b.accountId };
    b.zone = target;
    await audit("cloudflare zone created", `${zone} in the account ${b.accountId}`);
    if (checks) await requireUsableZone(session, target, true);
  }
  if (target === undefined) throw bug(`The zone plan has no zone for ${zone} in the new account.`);
  const { marks } = plan;
  const markRecords = (marks?.create ?? []).map((content) => ({
    type: "TXT",
    name: (marks as ZoneMarks).name,
    content,
    ttl: 1,
    proxied: false,
    comment: MARK_COMMENT,
  }));
  // The address updater's records with A's values as read after the approval (`again`).
  const copied = [...plan.create, ...updaterCreates(again)];
  // A zone added again soon after it was deleted (an abort, then a new prepare) comes back with
  // the records it held; the copy creates only what isn't there yet, record for record.
  const create = plan.createZone
    ? recordsMissingFromZone(copied, await b.client.listZoneRecords(target.id))
    : copied;
  const records: ZoneRecord[] = [...create.map(recordInput), ...markRecords];
  if (records.length > 0) {
    await b.client.createZoneRecords(target.id, records);
    await audit("cloudflare records created", `${plural(records.length, "record")} in ${zone}`);
  }
  await writeUpdaterCopies(session, target.id, again, plan.planHash);
  if (marks !== undefined && marks.delete.length > 0) {
    for (const id of marks.delete) await b.client.deleteRecord(target.id, id);
    await audit(
      "cloudflare mark records deleted",
      `${marks.name}: ${plural(marks.delete.length, "record")}`,
    );
  }
  await clearPending(deps, key);
  deps.reporter.success(
    `Changed ${zone} in the account ${accountName(b)} (${plural(changes, "change")}).`,
  );
  return undefined;
}
