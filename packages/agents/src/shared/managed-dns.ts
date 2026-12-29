/**
 * The DNS records of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86) in its
 * Cloudflare zone: the records the cloud checks before it issues the app's certificate or binds its
 * domain, and the record that points the domain at the app. They exist only once the
 * infrastructure is applied (they come from its outputs), so they are a Cloudflare plan of their
 * own after that apply: read from the zone, hashed, approved as `cloudflare-apply` by its hash
 * (`--approve <hash>` in a script; `--yes` never grants it), read again after the approval, and
 * written only when nothing changed in between. Every record is DNS only (`proxied: false`): the
 * cloud serves the app's certificate itself and checks the records directly.
 */
import { isIPv4, isIPv6 } from "node:net";
import {
  type CloudflareClient,
  OPSCREW_MANAGED_COMMENT,
  quoteTxt,
} from "@opscrew/connector-cloudflare";
import type { PhaseName, PlanSummary } from "@opscrew/contracts";
import { canonicalJson, listText, normalizeHostName, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { follows } from "../provision/plan-steps";
import type { LaterPlan } from "../provision/types";
import { type AdapterPlanItem, describeAdapterPlan } from "./adapter-plan";
import { requestApproval } from "./approvals";

/** The Cloudflare calls the records plan makes. */
export type ManagedDnsClient = Pick<
  CloudflareClient,
  "listDnsRecords" | "createZoneRecords" | "updateRecord"
>;

/** The app's Cloudflare zone and the client that writes its records. */
export interface ManagedDnsZone {
  client: ManagedDnsClient;
  zoneId: string;
  zoneName: string;
}

/** One record the app needs in its zone. */
export interface ManagedDnsRecord {
  type: "A" | "AAAA" | "CNAME" | "TXT" | "CAA" | "MX";
  /** Full host name. */
  name: string;
  /** A CAA record's is the authority that it lets issue certificates (`amazon.com`). */
  content: string;
  /** MX priority (defaults to 10 for MX records). */
  priority?: number;
  /** Why the record is there, in words. */
  purpose: string;
  /** Leave the content out of the plan's text (a verification ID the cloud marks sensitive). */
  hideContent?: boolean;
  /** Behind Cloudflare's proxy, as a server's record can be; absent, the record is DNS only. */
  proxied?: boolean;
}

/**
 * One record of a {@link ManagedDnsPlan}: created, changed in place, put in the place of others
 * (deleted in the same transaction), or already there.
 */
export interface PlannedDnsRecord extends ManagedDnsRecord {
  change: "create" | "update" | "replace" | "in-place";
  /** The record OpsCrew changes (`update`), with its content now. */
  existing?: { id: string; content: string };
  /** OpsCrew's records that this one takes the place of (`replace`), with their content now. */
  replaces?: { id: string; type: string; content: string }[];
}

/** The records plan: what the hash binds, including the current content of records it changes. */
export interface ManagedDnsPlan {
  action: "managed-dns-records";
  app: string;
  zoneId: string;
  /** Sorted by name, then type. */
  records: PlannedDnsRecord[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
}

/** The record at `domain` that points it at the app's `address`: A, AAAA, or a CNAME to a host. */
export function appRecord(domain: string, address: string, purpose: string): ManagedDnsRecord {
  const trimmed = address.trim();
  if (isIPv4(trimmed)) return { type: "A", name: domain, content: trimmed, purpose };
  if (isIPv6(trimmed)) return { type: "AAAA", name: domain, content: trimmed, purpose };
  // A host name may come as a URL (Cloud Run's `https://<service>.run.app`).
  const host = trimmed.replace(/^[a-z]+:\/\//i, "").replace(/[/:].*$/, "");
  return { type: "CNAME", name: domain, content: host, purpose };
}

/** The app's record at the plan's domain, from the `address` of an apply; none without either. */
export function appRecords(plan: Pick<DeployPlan, "dns">, address: unknown): ManagedDnsRecord[] {
  const { domain } = plan.dns;
  return domain === undefined || typeof address !== "string" || address === ""
    ? []
    : [appRecord(domain, address, "Points the domain at the app.")];
}

/** The name/value pairs a validation output lists (`[{ name, value }]`); none when it is absent. */
export function validationPairs(output: unknown): { name: string; value: string }[] {
  if (!Array.isArray(output)) return [];
  return output.flatMap((item: unknown) => {
    const { name, value } = (item ?? {}) as { name?: unknown; value?: unknown };
    return typeof name === "string" && typeof value === "string" && name !== "" && value !== ""
      ? [{ name, value }]
      : [];
  });
}

/** A record's content as compared: TXT without its quotes, host names normalized. */
export function comparable(type: string, content: string): string {
  if (type === "TXT") return content.replace(/^"|"$/g, "").replace(/" "/g, "");
  if (type === "CNAME" || type === "MX") return normalizeHostName(content);
  return content.trim();
}

/** The record types that point a name at a host. */
export const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);

/**
 * True when a record of type `other` at the name stands in the way of one of `type`: a CNAME
 * stands alone; an A or AAAA beside any other address would split visitors between two hosts;
 * TXT only meets TXT; MX only meets MX (SES custom MAIL FROM allows strictly one MX record).
 */
function clashes(type: ManagedDnsRecord["type"], other: string): boolean {
  if (type === "CNAME" || other === "CNAME") return true;
  if (type === "CAA") return false;
  if (type === "TXT") return other === "TXT";
  if (type === "MX") return other === "MX";
  return ADDRESS_TYPES.has(other);
}

/** Whether a CAA record's `content` (`0 issue "amazon.com"`) lets `issuer` issue certificates. */
function allows(content: string, issuer: string): boolean {
  const [, tag, value = ""] = /^\d+\s+(\w+)\s+"?([^";\s]*)/.exec(content.trim()) ?? [];
  return tag?.toLowerCase() === "issue" && value.toLowerCase() === issuer;
}

/** A record that stands in the way, as listed. */
interface Blocking {
  type: string;
  name: string;
  comment?: string | undefined;
}

/**
 * The stop when records stand in the way, worded by owner: OpsCrew's own records from an earlier
 * target, address records OpsCrew did not create, and other records (mail, text) that a CNAME
 * can't sit beside, which are never suggested for deletion.
 */
export function blocked(app: string, command: string, records: readonly Blocking[]): OpsCrewError {
  const label = (r: Blocking) => `${r.type} ${r.name}`;
  const own = records.filter((r) => r.comment === OPSCREW_MANAGED_COMMENT);
  const theirs = records.filter((r) => r.comment !== OPSCREW_MANAGED_COMMENT);
  const addresses = theirs.filter((r) => ADDRESS_TYPES.has(r.type));
  const others = theirs.filter((r) => !ADDRESS_TYPES.has(r.type));
  const found: string[] = [];
  const hints: string[] = [];
  if (own.length > 0) {
    found.push(
      ...own.map((r) => `OpsCrew's own ${r.type} record at ${r.name} from an earlier target`),
    );
    hints.push(
      "OpsCrew's earlier record still sends visitors to the earlier deployment: remove it in the Cloudflare dashboard (DNS → Records) once that deployment no longer serves the app.",
    );
  }
  if (addresses.length > 0) {
    found.push(`records OpsCrew did not create: ${listText(addresses.map(label))}`);
    hints.push(
      "Delete the address records (A, AAAA, CNAME) OpsCrew did not create in the Cloudflare dashboard (DNS → Records) if they belong to a host you no longer use.",
    );
  }
  if (others.length > 0) {
    found.push(
      `${listText(others.map(label))}, which a CNAME can't sit beside. Keep them: they may carry your mail or your domain's verifications`,
    );
    hints.push("For a name with other records, use a hostname of its own, such as a subdomain.");
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cloudflare already has DNS records where ${app} needs its own: ${found.join("; ")}. Nothing in Cloudflare was changed.`,
    {
      hint: `${hints.join(" ")} Or pick another hostname with \`opscrew dns --domain <hostname>\`, then run \`${command}\` again.`,
    },
  );
}

/**
 * The records plan against what the zone holds now. A record already there with the same content
 * is in place; one OpsCrew wrote (its comment) with other content is changed in place; anything
 * else in the way stops before anything changes, naming the records by type and name.
 */
export async function planManagedDns(
  client: Pick<ManagedDnsClient, "listDnsRecords">,
  input: {
    app: string;
    zoneId: string;
    records: readonly ManagedDnsRecord[];
    command: string;
    /**
     * A move's switch (feature 104): a record takes the place of the ones OpsCrew wrote for the old
     * side, whatever their type. Those are deleted, never changed: the old side's infrastructure
     * holds them by their ids and deletes them with it.
     */
    takesOver?: boolean;
  },
): Promise<ManagedDnsPlan> {
  const blocking: Blocking[] = [];
  const records: PlannedDnsRecord[] = [];
  const wanted = input.records
    .map((record) => ({
      ...record,
      name: normalizeHostName(record.name),
      content:
        record.type === "CNAME" || record.type === "MX"
          ? normalizeHostName(record.content)
          : record.content,
    }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.type.localeCompare(y.type));
  for (const record of wanted) {
    const listed = await client.listDnsRecords(input.zoneId, { name: record.name });
    if (record.type === "CAA") {
      const lets = listed.some((one) => one.type === "CAA" && allows(one.content, record.content));
      // A move's switch deletes the old side's own alias in the same step.
      const alias = listed.filter(
        (one) =>
          one.type === "CNAME" &&
          !(input.takesOver === true && one.comment === OPSCREW_MANAGED_COMMENT),
      );
      if (alias.length > 0) blocking.push(...alias);
      else records.push({ ...record, change: lets ? "in-place" : "create" });
      continue;
    }
    // An A record beside the AAAA record that the same plan wants is no clash.
    const beside = (other: { type: string; content: string }) =>
      input.takesOver === true &&
      wanted.some(
        (one) =>
          one !== record &&
          one.name === record.name &&
          one.type === other.type &&
          comparable(one.type, one.content) === comparable(other.type, other.content),
      );
    const there = listed.filter((other) => clashes(record.type, other.type) && !beside(other));
    const [only] = there;
    const same =
      there.length === 1 &&
      only !== undefined &&
      only.type === record.type &&
      comparable(only.type, only.content) === comparable(record.type, record.content);
    if (only === undefined) {
      records.push({ ...record, change: "create" });
    } else if (
      input.takesOver === true &&
      !same &&
      there.every((one) => one.comment === OPSCREW_MANAGED_COMMENT)
    ) {
      records.push({
        ...record,
        change: "replace",
        replaces: there
          .map(({ id, type, content }) => ({ id, type, content }))
          .sort((x, y) => x.id.localeCompare(y.id)),
      });
    } else if (there.length === 1 && only.type === record.type) {
      if (comparable(only.type, only.content) === comparable(record.type, record.content)) {
        records.push({ ...record, change: "in-place" });
      } else if (only.comment === OPSCREW_MANAGED_COMMENT) {
        records.push({
          ...record,
          change: "update",
          existing: { id: only.id, content: only.content },
        });
      } else {
        blocking.push(only);
      }
    } else {
      blocking.push(...there);
    }
  }
  if (blocking.length > 0) throw blocked(input.app, input.command, blocking);
  const body = {
    action: "managed-dns-records" as const,
    app: input.app,
    zoneId: input.zoneId,
    records,
  };
  return { ...body, planHash: sha256Hex(canonicalJson(body)) };
}

/** The records plan in words, ending with its hash. Hidden contents are left out. */
export function describeManagedDns(plan: ManagedDnsPlan, zoneName: string): string {
  const items: AdapterPlanItem[] = plan.records.map((record) => {
    const content = record.hideContent === true ? "" : ` → ${record.content}`;
    const title = `${record.type} ${record.name}${content} (${record.proxied === true ? "behind Cloudflare's proxy" : "DNS only"})`;
    if (record.change === "in-place") return { title, state: "in-place" };
    const verb =
      record.change === "create"
        ? "Create"
        : record.change === "replace"
          ? `In the place of OpsCrew's ${listText((record.replaces ?? []).map(({ type, content: now }) => `${type} → ${now}`))}, deleted in the same step`
          : "Change OpsCrew's record";
    return { title: `${verb}: ${title}`, state: "change", reason: record.purpose };
  });
  return describeAdapterPlan({
    heading: `Cloudflare DNS records for ${plan.app} in ${zoneName}`,
    items,
    findings: [],
    note: `${plan.records.some(({ proxied }) => proxied === true) ? "" : "Every record is DNS only (not proxied): the cloud serves the app's certificate itself and checks these records directly. "}OpsCrew changes only records it created and leaves every other record in the zone as it is.`,
    hashLabel: "Cloudflare records plan hash",
    hash: plan.planHash,
  });
}

/** The type of the record at `domain` among `records` (the app's), for the user's instructions. */
function appRecordType(records: readonly ManagedDnsRecord[], domain: string): string {
  const name = normalizeHostName(domain);
  return records.find((r) => normalizeHostName(r.name) === name)?.type ?? "record";
}

/**
 * True when the zone holds `record`: a record of its type at its name with its content, whoever
 * wrote it.
 */
export async function zoneHolds(
  zone: Pick<ManagedDnsZone, "client" | "zoneId">,
  record: ManagedDnsRecord,
): Promise<boolean> {
  const name = normalizeHostName(record.name);
  const wanted = comparable(record.type, record.content);
  return (await zone.client.listDnsRecords(zone.zoneId, { name, type: record.type })).some(
    (there) => comparable(there.type, there.content) === wanted,
  );
}

/** What {@link applyManagedDns} did: the plan (absent with no records) and whether it wrote. */
export interface ManagedDnsOutcome {
  plan?: ManagedDnsPlan;
  /** The plan has changes: the hash a script approves (`--approve`). */
  pendingHash?: string;
  applied: boolean;
}

/** What {@link approveManagedDns} takes. */
export interface ManagedDnsRequest {
  app: string;
  records: readonly ManagedDnsRecord[];
  planOnly: boolean;
  command: string;
  phase: PhaseName;
  /** See {@link planManagedDns}. */
  takesOver?: boolean;
}

/**
 * The records plan shown, approved by its hash (`cloudflare-apply`), read again and written. With
 * `planOnly` it is only shown. Nothing is asked when every record is already in place.
 * @throws PlanRefusedError when the approval is refused; `PLAN_HASH_MISMATCH` when the zone changed
 * since the plan was shown. Nothing is written in either case.
 */
export async function applyManagedDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  zone: ManagedDnsZone,
  input: ManagedDnsRequest,
): Promise<ManagedDnsOutcome> {
  const { write, ...outcome } = await approveManagedDns(deps, zone, input);
  if (write === undefined) return outcome;
  await write();
  return { ...outcome, applied: true };
}

/**
 * The first half of {@link applyManagedDns}: the records plan shown and approved. `write` does the
 * second one, whenever it is time; it is absent when nothing changes, or with `planOnly`.
 */
export async function approveManagedDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  zone: ManagedDnsZone,
  input: ManagedDnsRequest,
): Promise<ManagedDnsOutcome & { write?: () => Promise<void> }> {
  if (input.records.length === 0) return { applied: false };
  const { client, zoneId } = zone;
  const request = {
    app: input.app,
    zoneId,
    records: input.records,
    command: input.command,
    ...(input.takesOver === true ? { takesOver: true } : {}),
  };
  const plan = await planManagedDns(client, request);
  const changes = plan.records.filter((record) => record.change !== "in-place");
  if (changes.length === 0) {
    deps.reporter.success(
      `The Cloudflare DNS records of ${input.app} are already in place; nothing in Cloudflare changes.`,
    );
    return { plan, applied: false };
  }
  const details = describeManagedDns(plan, zone.zoneName);
  deps.reporter.info(details);
  if (input.planOnly) {
    deps.reporter.info(
      `The Cloudflare records plan (hash ${plan.planHash}) is not applied; nothing in Cloudflare was changed.`,
    );
    return { plan, pendingHash: plan.planHash, applied: false };
  }
  await requestApproval(deps, {
    kind: "cloudflare-apply",
    title: `Write the Cloudflare DNS records of ${input.app} (${changes.length} to change)`,
    details,
    hash: plan.planHash,
    refused: {
      plan: "Cloudflare records plan",
      unchanged: "Nothing in Cloudflare was changed.",
      again: input.command,
    },
  });
  const write = async () => {
    await deps.approvals.assertApprovedCloudflarePlan(plan.planHash);
    const again = await planManagedDns(client, request);
    if (again.planHash !== plan.planHash) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The DNS records at Cloudflare changed since the records plan of ${input.app} was shown, so OpsCrew wrote none of them. Nothing in Cloudflare was changed.`,
        { hint: `Run \`${input.command}\` again to see what is there now.` },
      );
    }
    const fields = (record: PlannedDnsRecord) => ({
      content: record.type === "TXT" ? quoteTxt(record.content) : record.content,
      proxied: record.type === "MX" ? false : record.proxied === true,
      ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}),
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const creates = changes.filter(({ change }) => change === "create" || change === "replace");
    if (creates.length > 0) {
      const posts = creates.map((record) => ({
        type: record.type,
        name: record.name,
        ttl: 1,
        ...(record.type === "CAA"
          ? {
              data: { flags: 0, tag: "issue", value: record.content },
              comment: OPSCREW_MANAGED_COMMENT,
            }
          : fields(record)),
      }));
      const instead = [
        ...new Set(creates.flatMap(({ replaces = [] }) => replaces.map(({ id }) => id))),
      ];
      if (instead.length > 0) await client.createZoneRecords(zoneId, posts, instead);
      else await client.createZoneRecords(zoneId, posts);
    }
    for (const record of changes) {
      if (record.existing !== undefined) {
        await client.updateRecord(zoneId, record.existing.id, fields(record));
      }
    }
    const written = changes.map((record) => `${record.type} ${record.name}`);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "cloudflare dns records written",
      phase: input.phase,
      target: plan.planHash,
      decision: "approved",
      detail: `zone ${zoneId}: ${written.join(", ")}`,
    });
    deps.reporter.success(
      `Wrote the Cloudflare DNS records of ${input.app}: ${listText(written)}.`,
    );
  };
  return { plan, applied: false, write };
}

const PROVISION = "opscrew provision";
const MOVE = "opscrew retarget";

/**
 * True when a managed cloud's infrastructure plan has nothing to apply (no change, no state
 * rename, no changed output): a run then asks nothing and applies nothing, and goes on to the
 * domain's records.
 */
export function planChangesNothing(
  summary: Pick<PlanSummary, "changes" | "moves" | "planJson">,
): boolean {
  if (summary.changes.length > 0 || (summary.moves?.length ?? 0) > 0) return false;
  // An output the plan changes (`output_changes`) is only recorded by an apply.
  const outputs = (summary.planJson as { output_changes?: unknown } | null | undefined)
    ?.output_changes;
  return Object.values(typeof outputs === "object" && outputs !== null ? outputs : {}).every(
    (change: unknown) => {
      const actions = (change as { actions?: unknown } | null)?.actions;
      return !Array.isArray(actions) || actions.every((action) => action === "no-op");
    },
  );
}

/**
 * Stops before anything changes when the plan's domain is on Cloudflare and no zone came with the
 * run: without it OpsCrew could write none of the domain's records, and the deployment would look
 * finished while the domain never reaches the app.
 */
export function requireManagedZone(
  plan: Pick<DeployPlan, "dns">,
  zone: ManagedDnsZone | undefined,
  provider: string,
): void {
  const { domain, provider: dns } = plan.dns;
  if (dns !== "cloudflare" || domain === undefined || zone !== undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${domain} is on Cloudflare, but OpsCrew has no access to its Cloudflare zone, so it could not write the records that ${provider} needs for the domain. Nothing was changed.`,
    {
      hint: `Set CLOUDFLARE_API_TOKEN to a token that can edit DNS in the zone of ${domain}, then run \`${PROVISION}\` again.`,
    },
  );
}

/**
 * The domain still leads to the app's old side: only the records that prove the domain to the cloud
 * are written, and the ones that would send visitors there come back as `held`.
 */
export interface HeldAddress {
  /** The authority that issues the cloud's certificate, as a CAA record names it. */
  issuer: string;
}

/** {@link syncManagedDns} for a move's new side. */
async function syncHeldDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter" | "redactor">,
  input: Omit<Parameters<typeof syncManagedDns>[1], "hold"> & {
    domain: string;
    hold?: HeldAddress | undefined;
  },
): Promise<ManagedDnsOutcome & { records: ManagedDnsRecord[]; held: ManagedDnsRecord[] }> {
  const { address, domain, hold, provider, zone } = input;
  const names = [domain, `www.${domain}`].map(normalizeHostName);
  const visits = (record: ManagedDnsRecord) =>
    ADDRESS_TYPES.has(record.type) && names.includes(normalizeHostName(record.name));
  const held = input.validation.filter(visits);
  if (address !== undefined && address !== "") {
    held.push(appRecord(domain, address, `Points ${domain} at the app on ${provider}.`));
  }
  const records = input.validation.filter((record) => !visits(record));
  if (zone !== undefined) {
    // The old server's records may let its own authority alone issue the domain's certificate.
    const listed = await zone.client.listDnsRecords(zone.zoneId, { name: domain, type: "CAA" });
    const lets = hold === undefined || listed.some(({ content }) => allows(content, hold.issuer));
    if (records.length > 0 && listed.length > 0 && !lets) {
      records.push({
        type: "CAA",
        name: domain,
        content: hold.issuer,
        purpose: `Lets the authority of ${provider}'s certificates issue one for ${domain}.`,
      });
    }
  }
  if (records.length === 0) return { applied: false, records, held };
  if (zone !== undefined) {
    const outcome = await applyManagedDns(deps, zone, {
      app: input.plan.app.name,
      records,
      planOnly: input.planOnly,
      command: MOVE,
      phase: "retarget",
    });
    return { ...outcome, records, held };
  }
  if (!input.planOnly) {
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `${provider} issues the certificate of ${domain} once it finds these records. Create them at your DNS provider, each DNS only (not proxied). ${domain} itself stays as it is until the switch:`,
          ...records.map((r) => `  ${r.type} ${normalizeHostName(r.name)} → ${r.content}`),
        ].join("\n"),
      ),
    );
  }
  return { applied: false, records, held };
}

/** What {@link recordsFollow} compares: the plan shown, and what the records are read from. */
export interface RecordsAfterPlan {
  later: LaterPlan[];
  planJson: unknown;
  /** The infrastructure outputs the domain's records are read from. */
  names: readonly string[];
}

/**
 * With `--plan-only`: says that the records plan follows the infrastructure plan, when that plan
 * makes an output the records are read from, or may when it changes one.
 */
function recordsFollow(
  deps: Pick<PhaseDeps, "reporter">,
  domain: string,
  outputs: Readonly<Record<string, unknown>>,
  { later, planJson, names }: RecordsAfterPlan,
): void {
  const changes = (planJson as { output_changes?: Record<string, unknown> } | null | undefined)
    ?.output_changes;
  const empty = (value: unknown) =>
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0);
  const changed = names.filter((name) => {
    const change = changes?.[name] as
      | { actions?: unknown; after?: unknown; after_unknown?: unknown }
      | undefined;
    const { actions, after, after_unknown: unknown } = change ?? {};
    const acts =
      Array.isArray(actions) &&
      actions.some((action) => action === "create" || action === "update");
    return acts && (!empty(after) || !(empty(unknown) || unknown === false));
  });
  if (changed.length === 0) return;
  const first = changed.some((name) => empty(outputs[name]));
  follows(deps, later, {
    plan: `the plan for ${domain}'s records at Cloudflare`,
    why: first
      ? `The plan for ${domain}'s records at Cloudflare follows once this infrastructure plan is applied, because they are read from what it makes: \`${PROVISION}\` then shows it and asks for its approval separately.`
      : `This infrastructure plan may change where ${domain} has to point. If it does, the plan for the records at Cloudflare follows once it is applied, with an approval of its own.`,
    ...(first ? {} : { when: "if its address changes" }),
  });
}

/**
 * The domain's records after the infrastructure apply: the cloud's `validation` records and the
 * record pointing the domain at the app's `address`, written through the records plan
 * ({@link applyManagedDns}) in the app's Cloudflare `zone`, or, with the DNS elsewhere, listed for
 * the user to create. Without an address the user is told why (`noAddress`). Nothing without a
 * domain.
 */
export async function syncManagedDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter" | "redactor">,
  input: {
    plan: Pick<DeployPlan, "app" | "dns">;
    provider: string;
    zone: ManagedDnsZone | undefined;
    validation: readonly ManagedDnsRecord[];
    address: string | undefined;
    noAddress: string;
    planOnly: boolean;
    /**
     * The domain's record if it is the root of its zone, which OpsCrew can't tell without the
     * zone: listed beside the others when the user creates them (a Container App's A record).
     */
    rootRecord?: ManagedDnsRecord;
    /** A move's new side (feature 104): see {@link HeldAddress}. */
    hold?: HeldAddress | undefined;
    /** With `planOnly`: see {@link recordsFollow}. */
    after?: (RecordsAfterPlan & { outputs: Readonly<Record<string, unknown>> }) | undefined;
  },
): Promise<ManagedDnsOutcome & { records: ManagedDnsRecord[]; held?: ManagedDnsRecord[] }> {
  const domain = input.plan.dns.domain;
  if (domain === undefined) return { applied: false, records: [] };
  if (input.hold !== undefined) return syncHeldDns(deps, { ...input, domain });
  const { after } = input;
  if (input.planOnly && input.zone !== undefined && after !== undefined) {
    recordsFollow(deps, domain, after.outputs, after);
  }
  const records = [...input.validation];
  if (input.address !== undefined && input.address !== "") {
    records.push(
      appRecord(domain, input.address, `Points ${domain} at the app on ${input.provider}.`),
    );
  } else if (!input.planOnly) {
    deps.reporter.warn(input.noAddress);
  }
  if (input.zone !== undefined) {
    const outcome = await applyManagedDns(deps, input.zone, {
      app: input.plan.app.name,
      records,
      planOnly: input.planOnly,
      command: PROVISION,
      phase: "provision",
    });
    return { ...outcome, records };
  }
  if (records.length > 0 && !input.planOnly) {
    const lines = records.map((r) => `  ${r.type} ${normalizeHostName(r.name)} → ${r.content}`);
    deps.reporter.warn(
      deps.redactor.redact(
        [
          `${domain}'s DNS is not on Cloudflare, so create these records at your DNS provider yourself, each DNS only (not proxied):`,
          ...lines,
          ...(input.rootRecord === undefined
            ? []
            : [
                `If ${domain} is the root of its zone (example.com, not app.example.com), create this record instead of the ${appRecordType(records, domain)} at ${domain}:`,
                `  ${input.rootRecord.type} ${normalizeHostName(input.rootRecord.name)} → ${input.rootRecord.content}`,
              ]),
        ].join("\n"),
      ),
    );
  }
  return { applied: false, records };
}
