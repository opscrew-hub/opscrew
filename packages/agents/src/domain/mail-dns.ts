/**
 * A mail server's DNS records (feature 103, FR-10308), beside the address record the
 * infrastructure plan makes: MX, `autodiscover` and `autoconfig`, SPF, DMARC, and DKIM with the key
 * mailcow made. They are written on Cloudflare through a plan of their own, bound to its hash. A
 * record that is there already and isn't OpsCrew's is never part of it: each has a plan of its own
 * that shows what would replace it, approved by typing that record's name.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type CloudflareClient,
  type CloudflareDnsRecord,
  OPSCREW_MANAGED_COMMENT,
  quoteTxt,
} from "@opscrew/connector-cloudflare";
import type { ApprovalRecord, PhaseName } from "@opscrew/contracts";
import {
  canonicalJson,
  listText,
  normalizeHostName,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import type { MailServer } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { PlanRefusedError, requestApproval } from "../shared/approvals";
import { comparable } from "../shared/managed-dns";
import type { ServerAddress } from "../shared/server-record";
import {
  isSpf,
  type SpfServer,
  spfAnswer,
  spfPartsOf,
  spfWithServer,
  withoutSpfParts,
} from "./mail-spf";

/** The Cloudflare calls the mail records need. */
export type MailDnsClient = Pick<
  CloudflareClient,
  "listDnsRecords" | "createZoneRecords" | "updateRecord" | "deleteRecord"
>;

/** mailcow's DKIM key as its own records name it. */
export interface MailDkim {
  selector: string;
  value: string;
}

/** What a mail record is for, in the order they are shown. */
type MailRecordRole = "MX" | "autodiscover" | "autoconfig" | "SPF" | "DMARC" | "DKIM";

/** One record a mail server needs. */
export interface MailDnsRecord {
  role: MailRecordRole;
  type: "MX" | "CNAME" | "TXT";
  name: string;
  content: string;
  priority?: number;
}

const MX_PRIORITY = 10;

/**
 * What a new DMARC record asks other servers to do with mail that fails its checks: `none` while
 * something else may send for the domain, whose mail `quarantine` could send to spam.
 */
export type NewDmarc = "none" | "quarantine";

/** What a DMARC record can ask other servers to do with mail that fails its checks. */
export const DMARC_POLICIES = ["none", "quarantine", "reject"] as const;
export type DmarcPolicy = (typeof DMARC_POLICIES)[number];

/** The one record `opscrew mail dns` sets for a mail server that isn't mailcow. */
export type MailDnsSetting = { dkim: MailDkim } | { dmarc: DmarcPolicy };

/**
 * The comment of the records `opscrew mail dns` sets. No provision makes them again, so they don't
 * carry `OPSCREW_MANAGED_COMMENT`: a move of the zone to another account copies them.
 */
export const MAIL_SETTING_COMMENT = "Set with opscrew mail dns";

/**
 * A new SPF record: `-all` for a domain only its mail server sends for. While something else may
 * send for it (as with {@link NewDmarc} `none`), `~all`, with which its mail is still accepted.
 */
const NEW_SPF: Record<NewDmarc, string> = {
  quarantine: "v=spf1 mx -all",
  none: "v=spf1 mx ~all",
};

/** True for an SPF text OpsCrew writes itself, so no sign of another sender. */
export const isNewSpf = (text: string) => Object.values(NEW_SPF).includes(text);

/**
 * The records mail for `mail.domain` needs; DKIM's only with the key mailcow made (`dkim`).
 * {@link planMailDns} decides DMARC's policy, and SPF's end with it, from what the domain has.
 */
export function mailDnsRecords(
  mail: Pick<MailServer, "hostname" | "domain">,
  dkim: MailDkim | undefined,
  dmarc: NewDmarc = "quarantine",
): MailDnsRecord[] {
  const { hostname, domain } = mail;
  return [
    { role: "MX", type: "MX", name: domain, content: hostname, priority: MX_PRIORITY },
    { role: "autodiscover", type: "CNAME", name: `autodiscover.${domain}`, content: hostname },
    { role: "autoconfig", type: "CNAME", name: `autoconfig.${domain}`, content: hostname },
    { role: "SPF", type: "TXT", name: domain, content: NEW_SPF[dmarc] },
    {
      role: "DMARC",
      type: "TXT",
      name: `_dmarc.${domain}`,
      content: `v=DMARC1; p=${dmarc}`,
    },
    ...(dkim === undefined ? [] : [dkimRecord(dkim, domain)]),
  ];
}

const dkimRecord = ({ selector, value }: MailDkim, domain: string): MailDnsRecord => ({
  role: "DKIM",
  type: "TXT",
  name: `${selector}._domainkey.${domain}`,
  content: value,
});

/** The record `setting` asks for at `domain`, as a new one has it. */
export function mailSettingRecord(setting: MailDnsSetting, domain: string): MailDnsRecord {
  if ("dkim" in setting) return dkimRecord(setting.dkim, domain);
  return {
    role: "DMARC",
    type: "TXT",
    name: `_dmarc.${domain}`,
    content: `v=DMARC1; p=${setting.dmarc}`,
  };
}

/** The DMARC record `text` with the policy `policy`; everything else it says stays. */
function dmarcWithPolicy(text: string, policy: DmarcPolicy): string {
  const parts = text
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const at = parts.findIndex((part) => /^p\s*=/i.test(part));
  if (at < 0) parts.splice(1, 0, `p=${policy}`);
  else if (parts[at]?.replace(/^p\s*=\s*/i, "").toLowerCase() === policy) return text;
  else parts[at] = `p=${policy}`;
  return parts.join("; ");
}

/** What a new DMARC record with `policy` means, and how to tighten it. */
export function dmarcText(policy: NewDmarc, domain: string): string {
  return policy === "none"
    ? `The new DMARC record says p=none, because ${domain} already had an SPF or MX record, so something else may send mail for it: other servers only watch, and nothing goes to spam because of it. Once everything that sends for ${domain} is in its SPF record or signs with DKIM, change p=none to p=quarantine, and later to p=reject. OpsCrew leaves the record as you set it.`
    : `The new DMARC record says p=quarantine: mail that claims to be from ${domain} and fails its checks goes to spam. To have it refused instead, change it to p=reject once your mail arrives well. If another service will send for ${domain}, add it to the SPF record first. OpsCrew leaves the DMARC record as you set it.`;
}

/** What a new SPF record of a domain something else may send for means, and how to tighten it. */
export function softSpfText(domain: string): string {
  return `The new SPF record ends in ~all, because something else may send mail for ${domain}: other servers may mark mail that comes from elsewhere, but don't refuse it for that. Add everything that sends for ${domain} to the record, then change ~all to -all. OpsCrew leaves the record as you set it.`;
}

/** `MX example.com → mail.example.com (priority 10)`. */
export function mailRecordText(record: Omit<MailDnsRecord, "role">): string {
  const priority = record.priority === undefined ? "" : ` (priority ${record.priority})`;
  return `${record.type} ${record.name} → ${record.content}${priority}`;
}

/** A record at Cloudflare now, as a plan binds it. */
interface RecordThere {
  id: string;
  type: string;
  content: string;
  priority?: number;
}

/** One change: `create` new records, or put `wanted` in place of `current`. */
export interface MailDnsChange {
  role: MailRecordRole;
  name: string;
  current: RecordThere[];
  /** The record afterwards; `edits` a record in place, which keeps the rest of its settings. */
  wanted: Omit<MailDnsRecord, "role">;
  /** The wanted record is there already, beside others that go. */
  kept?: true;
  edits?: true;
}

/** A mail DNS plan, which its hash binds with the records there now. */
export interface MailDnsPlan {
  action: "mail-dns-records";
  app: string;
  zoneId: string;
  changes: MailDnsChange[];
  /** SHA-256 of the canonical JSON of the fields above. */
  planHash: string;
}

/** What the records there now call for. */
export interface MailDnsPlans {
  /** New records, and OpsCrew's own that changed; none without any. */
  main?: MailDnsPlan;
  /** The policy of the DMARC record `main` adds; none when it adds none. */
  dmarc?: NewDmarc;
  /** `main` adds an SPF record that ends in `~all`, since something else may send. */
  softSpf?: true;
  /** One plan for each record of someone else's that would be replaced, approved by its name. */
  existing: MailDnsPlan[];
  /** What the user should know of a record OpsCrew leaves as it is. */
  notes: string[];
}

function planOf(app: string, zoneId: string, changes: MailDnsChange[]): MailDnsPlan {
  const body = { action: "mail-dns-records" as const, app, zoneId, changes };
  return { ...body, planHash: sha256Hex(canonicalJson(body)) };
}

const there = (record: CloudflareDnsRecord): RecordThere => ({
  id: record.id,
  type: record.type,
  content: comparable(record.type, record.content),
  ...(record.type === "MX" && record.priority !== undefined ? { priority: record.priority } : {}),
});

const sameHost = (a: string, b: string) => normalizeHostName(a) === normalizeHostName(b);

const isManaged = (record: CloudflareDnsRecord) => record.comment === OPSCREW_MANAGED_COMMENT;

/**
 * What an SPF record's plan needs to know: the server, and the parts OpsCrew added for it to a
 * record of the user's before.
 */
interface SpfContext {
  server: SpfServer;
  own: readonly string[];
}

/**
 * The change `record` calls for with `found` at its name, or what to say when there is none. At
 * the zone's `apex` Cloudflare flattens an alias (CNAME) and takes MX and TXT records beside it.
 * With `setting`, the record is the one the user asked for: a DMARC record that is there changes
 * only to its policy, and the records `opscrew mail dns` set before are OpsCrew's own. A DKIM key
 * that OpsCrew set for another app is not: that app still signs with it.
 */
function changeFor(
  record: MailDnsRecord,
  found: readonly CloudflareDnsRecord[],
  apex: boolean,
  spfContext: SpfContext,
  setting?: MailDnsSetting,
): { change?: MailDnsChange; managed: boolean; note?: string } {
  const { role, ...wanted } = record;
  const { type, name, content } = wanted;
  const ours = (r: CloudflareDnsRecord) =>
    (setting !== undefined && r.comment === MAIL_SETTING_COMMENT) ||
    (isManaged(r) && !(setting !== undefined && "dkim" in setting));
  const cname = found.filter((r) => r.type === "CNAME");
  const relevant =
    role === "MX"
      ? found.filter((r) => r.type === "MX")
      : role === "SPF"
        ? found.filter((r) => r.type === "TXT" && isSpf(comparable("TXT", r.content)))
        : role === "DMARC"
          ? found.filter(
              (r) => r.type === "TXT" && /^v=DMARC1\s*(;|$)/i.test(comparable("TXT", r.content)),
            )
          : role === "DKIM"
            ? found.filter((r) => r.type === "TXT")
            : found.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
  if (type !== "CNAME" && cname.length > 0 && !apex) {
    return {
      managed: false,
      note: `${name} is an alias (CNAME) of ${cname[0]?.content}, so it can't have the ${role} record the mail server needs. ${
        role === "DKIM" || role === "DMARC"
          ? `Set the ${role} record where the alias leads, or delete the alias.`
          : `To keep what runs there, put A and AAAA records with its addresses in the alias's place, or set the ${role} record where the alias leads.`
      }`,
    };
  }
  if (relevant.length === 0) return { change: { role, name, current: [], wanted }, managed: true };
  if (role === "DMARC" && setting !== undefined && "dmarc" in setting) {
    const [only] = relevant;
    if (relevant.length > 1 || only === undefined) {
      return {
        managed: false,
        note: `${name} has ${relevant.length} DMARC records, and other servers then follow none of them: delete all but one, then set its policy.`,
      };
    }
    const text = comparable("TXT", only.content);
    const merged = dmarcWithPolicy(text, setting.dmarc);
    const managed = ours(only);
    if (merged === text) return { managed };
    return {
      change: {
        role,
        name,
        current: [there(only)],
        wanted: { ...wanted, content: merged },
        edits: true,
      },
      managed,
    };
  }
  if (role === "DMARC") {
    const text = comparable("TXT", relevant[0]?.content ?? "");
    return {
      managed: true,
      ...(text === content || relevant.every(isManaged)
        ? {}
        : { note: `The DMARC record at ${name} stays as it is: ${text}` }),
    };
  }
  const managed = relevant.every(ours);
  if (role === "SPF") {
    const [spf] = relevant;
    if (relevant.length > 1 || spf === undefined) {
      return {
        managed: false,
        note: `${name} has ${relevant.length} SPF records, and mail servers accept only one: merge them into one that names this server, or other servers may refuse its mail.`,
      };
    }
    const text = comparable("TXT", spf.content);
    // What else may send for the domain stays allowed.
    const merged = spfWithServer(text, spfContext.server, spfContext.own);
    if (merged === text) return { managed };
    return {
      change: {
        role,
        name,
        current: [there(spf)],
        wanted: { ...wanted, content: merged },
        edits: true,
      },
      managed,
    };
  }
  const right = (r: CloudflareDnsRecord) =>
    r.type === type &&
    (type === "TXT"
      ? comparable("TXT", r.content).replaceAll(" ", "") === content.replaceAll(" ", "")
      : sameHost(r.content, content));
  const others = relevant.filter((r) => !right(r));
  if (others.length === 0) {
    const proxied = relevant.some((r) => r.proxied === true);
    return {
      managed,
      ...(proxied
        ? {
            note: `${name} goes through Cloudflare's proxy, where mail programs can't find the server: set it to "DNS only" in the Cloudflare dashboard.`,
          }
        : {}),
    };
  }
  return {
    change: {
      role,
      name,
      current: others.map(there),
      wanted,
      ...(others.length < relevant.length ? { kept: true as const } : {}),
    },
    managed: others.every(ours),
  };
}

/** True when `found` has an MX or SPF record of someone else's, which this mail server didn't bring. */
function mailBefore(record: MailDnsRecord, found: readonly CloudflareDnsRecord[]): boolean {
  if (record.role !== "MX" && record.role !== "SPF") return false;
  return found.some((r) => {
    if (isManaged(r)) return false;
    if (record.role === "MX") return r.type === "MX" && !sameHost(r.content, record.content);
    const text = comparable("TXT", r.content);
    return r.type === "TXT" && isSpf(text) && !isNewSpf(text);
  });
}

/** What {@link planMailDns} compares, and with what. */
export interface MailDnsRequest {
  app: string;
  zoneId: string;
  zoneName: string;
  mail: Pick<MailServer, "hostname" | "domain">;
  /** The server's public addresses, which an SPF record of the user's gets. */
  address: ServerAddress | undefined;
  records: readonly MailDnsRecord[];
  /** The records OpsCrew replaced or edited for the mail server before. */
  replaced: readonly ReplacedRecord[];
  /** The one record the user asked for (`opscrew mail dns`), which `records` then is. */
  setting?: MailDnsSetting;
}

/** The parts of SPF records that OpsCrew added for the mail server, by what it kept of them. */
export function ownSpfParts(replaced: readonly ReplacedRecord[], name: string): string[] {
  const parts = (text: string) => text.split(/\s+/).filter((part) => /^(?:ip4|ip6|a):/.test(part));
  return replaced
    .filter((record) => record.role === "SPF" && record.name === name)
    .flatMap(({ was, now }) => {
      const before = new Set(was.flatMap(({ content }) => parts(content)));
      return parts(now).filter((part) => !before.has(part));
    });
}

/**
 * Compares `records` with the zone's now, read-only. A new DMARC record is `p=none` when the domain
 * has an SPF or MX record of someone else's, or had one before (`replaced`), as FR-10308 says; a new
 * SPF record then ends in `~all`.
 */
export async function planMailDns(
  client: Pick<MailDnsClient, "listDnsRecords">,
  input: MailDnsRequest,
): Promise<MailDnsPlans> {
  const { app, zoneId, mail, replaced } = input;
  const server: SpfServer = { ...mail, address: input.address };
  const fresh: MailDnsChange[] = [];
  const existing: MailDnsPlan[] = [];
  const notes: string[] = [];
  let before = replaced.some(({ role }) => role === "MX" || role === "SPF");
  let elsewhere: string | undefined;
  let dmarc: NewDmarc | undefined;
  let softSpf = false;
  for (const wanted of input.records) {
    const found = await client.listDnsRecords(zoneId, { name: wanted.name });
    before ||= mailBefore(wanted, found);
    const policy: NewDmarc = before ? "none" : "quarantine";
    const record =
      wanted.role === "DMARC" && input.setting === undefined
        ? { ...wanted, content: `v=DMARC1; p=${policy}` }
        : wanted.role === "SPF"
          ? { ...wanted, content: NEW_SPF[policy] }
          : wanted;
    const { change, managed, note } = changeFor(
      record,
      found,
      sameHost(record.name, input.zoneName),
      { server, own: ownSpfParts(replaced, record.name) },
      input.setting,
    );
    if (note !== undefined) notes.push(note);
    if (record.role === "MX") {
      elsewhere = found.find(
        (r) => r.type === "MX" && !sameHost(r.content, mail.hostname),
      )?.content;
    }
    if (record.role === "SPF" && note === undefined && elsewhere !== undefined) {
      const spf = found.map((r) => comparable(r.type, r.content)).find(isSpf);
      const text = change?.wanted.content ?? spf ?? "";
      if (spfAnswer(text, server, true) === "yes" && spfAnswer(text, server, false) !== "yes") {
        notes.push(
          `The SPF record of ${record.name} names the host of its MX record (\`mx\`), which is ${elsewhere} now, so it covers this mail server only once the MX record names ${mail.hostname}. To send from this server before that, add ${spfPartsOf(
            server,
          )
            .map((part) => `\`${part}\``)
            .join(" and ")} to the record.`,
        );
      }
    }
    if (change === undefined) continue;
    if (record.role === "DMARC" && input.setting === undefined) dmarc = policy;
    if (record.role === "SPF" && change.current.length === 0) softSpf = before;
    if (managed) fresh.push(change);
    else existing.push(planOf(app, zoneId, [change]));
  }
  return {
    ...(fresh.length > 0 ? { main: planOf(app, zoneId, fresh) } : {}),
    ...(dmarc === undefined ? {} : { dmarc }),
    ...(softSpf ? { softSpf } : {}),
    existing,
    notes,
  };
}

/** Where a mail DNS plan is kept, which tells its hash apart from other plans'. */
export function mailDnsPlanFile(paths: Pick<ProjectPaths, "files">, hash: string): string {
  return join(paths.files.plansDir, `mail-dns-${hash}.json`);
}

/** One record of the user's a mail server's record took the place of, as it was. */
const ReplacedRecordSchema = z.strictObject({
  role: z.enum(["MX", "autodiscover", "autoconfig", "SPF", "DMARC", "DKIM"]),
  name: z.string(),
  was: z.array(
    z.strictObject({ type: z.string(), content: z.string(), priority: z.number().optional() }),
  ),
  now: z.string(),
  at: z.string(),
});
export type ReplacedRecord = z.infer<typeof ReplacedRecordSchema>;

/** `~/.opscrew/projects/<id>/mail_dns_replaced.json`: the records a mail server's took the place of. */
export function replacedRecordsFile(paths: Pick<ProjectPaths, "projectHomeDir">): string {
  return join(paths.projectHomeDir, "mail_dns_replaced.json");
}

/**
 * The records of the user's that OpsCrew replaced for the mail server, oldest first; none without
 * the file.
 * @throws OpsCrewError `ARTIFACT_INVALID` for a damaged file: writing over it would lose them.
 */
export async function readReplacedRecords(
  paths: Pick<ProjectPaths, "projectHomeDir">,
): Promise<ReplacedRecord[]> {
  const file = replacedRecordsFile(paths);
  const text = await readTextIfExists(file);
  if (text === undefined) return [];
  try {
    return z.array(ReplacedRecordSchema).parse(JSON.parse(text));
  } catch {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The file with the DNS records the mail server's took the place of (${file}) is damaged, so OpsCrew does not write over it.`,
      { hint: "Move that file away once you have noted what it says, then run the command again." },
    );
  }
}

/** Keeps what `change` replaces, before it does: a run that stops half-way has not lost it. */
async function keepReplaced(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  change: MailDnsChange,
): Promise<void> {
  if (change.current.length === 0) return;
  const kept = await readReplacedRecords(deps.paths);
  const { role, name } = change;
  // An SPF record OpsCrew edited before is kept as the user has it, without OpsCrew's parts.
  const edits = change.edits === true && role === "SPF";
  const own = edits ? ownSpfParts(kept, name) : [];
  const was = change.current.map(({ type, content, priority }) => ({
    type,
    content: withoutSpfParts(content, own),
    ...(priority === undefined ? {} : { priority }),
  }));
  const same = (r: ReplacedRecord) =>
    canonicalJson([r.role, r.name, r.was]) === canonicalJson([role, name, was]);
  const now = mailRecordText(change.wanted);
  const at = (edits ? kept.find(same)?.at : undefined) ?? deps.clock.now().toISOString();
  const next = [
    ...kept.filter((r) => !same(r) && !(edits && r.role === role && r.name === name)),
    { role, name, was, now, at },
  ];
  const file = replacedRecordsFile(deps.paths);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

/** `MX example.com → mx.example.net (priority 5)` for each record that was there. */
export function replacedText(record: ReplacedRecord): string {
  return record.was
    .map(({ type, content, priority }) =>
      mailRecordText({
        type: type as MailDnsRecord["type"],
        name: record.name,
        content,
        ...(priority === undefined ? {} : { priority }),
      }),
    )
    .join(", ");
}

const currentText = (change: MailDnsChange) =>
  change.current
    .map((r) => `${r.content}${r.priority === undefined ? "" : ` (priority ${r.priority})`}`)
    .join(", ");

/** The plan in words, one line for each change. */
export function describeMailDns(plan: MailDnsPlan, domain: string): string {
  return [
    `Mail DNS plan for ${domain} on Cloudflare (none of these records is proxied):`,
    ...plan.changes.map((change) =>
      change.current.length === 0
        ? `  + ${change.role}: ${mailRecordText(change.wanted)}`
        : `  ~ ${change.role}: ${mailRecordText(change.wanted)}, instead of ${currentText(change)}`,
    ),
    `Mail DNS plan hash: ${plan.planHash}`,
  ].join("\n");
}

/** What a user types to let OpsCrew replace a record that isn't its own. */
export function mailRecordPhrase(change: Pick<MailDnsChange, "role" | "name">): string {
  return `${change.role} ${change.name}`;
}

/** ` --confirm MX --confirm example.com`: a {@link mailRecordPhrase} as a script gives it. */
export function confirmFlags(phrase: string): string {
  return phrase
    .split(" ")
    .map((word) => ` --confirm ${word}`)
    .join("");
}

/** Every word of the {@link mailRecordPhrase}s of `mail`'s records: a script's `--confirm` values. */
export function mailRecordWords(mail: Pick<MailServer, "hostname" | "domain">): Set<string> {
  const records = mailDnsRecords(mail, { selector: "dkim", value: "" });
  return new Set(records.flatMap((record) => mailRecordPhrase(record).split(" ")));
}

const REPLACED: Record<MailRecordRole, string> = {
  MX: "Mail for this domain goes to the server above now. Once this is applied, new mail arrives at the mail server OpsCrew set up instead, where the mailboxes must exist first; mail already delivered stays where it is.",
  SPF: "Everything the record allows to send stays allowed; the mail server is added by its addresses.",
  autodiscover: "Mail programs that look this name up find the new mail server instead.",
  autoconfig: "Mail programs that look this name up find the new mail server instead.",
  DMARC: "Only its policy (`p=`) changes; everything else it says stays.",
  DKIM: "Mail signed with the old key no longer passes DKIM.",
};

const DMARC_SET: Record<DmarcPolicy, string> = {
  none: "p=none: other servers take mail that claims to be from the domain and fails its checks as any other.",
  quarantine:
    "p=quarantine: mail that claims to be from the domain and fails its checks goes to spam. Everything that sends for the domain must be in its SPF record or sign with DKIM first.",
  reject:
    "p=reject: other servers refuse mail that claims to be from the domain and fails its checks. Everything that sends for the domain must be in its SPF record or sign with DKIM first.",
};

/** Whose record is there, when replacing it takes its name typed. */
function foreignText(setting: MailDnsSetting | undefined): string {
  return setting !== undefined && "dkim" in setting
    ? "`opscrew mail dns` didn't set the record that is there now: another app OpsCrew deployed may still sign with that key."
    : "OpsCrew didn't make the record that is there now.";
}

/** What the record `setting` asks for means. */
function settingText(setting: MailDnsSetting): string {
  const what =
    "dkim" in setting
      ? `Other servers check the mail's signature with this public key: the mail server must sign with its private key under the selector ${setting.dkim.selector}.`
      : DMARC_SET[setting.dmarc];
  return `${what} \`opscrew destroy\` leaves this record.`;
}

/**
 * Writes `change`; a new record gets `comment`, and so does one of OpsCrew's own changed in place
 * (`own`) when the comment is `opscrew mail dns`'s. A record of the user's keeps its comment.
 */
async function writeChange(
  client: MailDnsClient,
  zoneId: string,
  change: MailDnsChange,
  own: boolean,
  comment: string,
) {
  const { wanted } = change;
  const content = wanted.type === "TXT" ? quoteTxt(wanted.content) : wanted.content;
  const [first] = change.current;
  if (change.edits === true && first !== undefined) {
    await client.updateRecord(zoneId, first.id, {
      content,
      ...(own && comment === MAIL_SETTING_COMMENT ? { comment } : {}),
    });
    return;
  }
  const create = () =>
    client.createZoneRecords(zoneId, [
      {
        type: wanted.type,
        name: wanted.name,
        content,
        ...(wanted.priority === undefined ? {} : { priority: wanted.priority }),
        ttl: 1,
        proxied: false,
        comment,
      },
    ]);
  // MX and TXT may stand beside the old ones, so mail never meets a gap; an alias stands alone.
  if (wanted.type !== "CNAME" && change.kept !== true) await create();
  for (const old of change.current) await client.deleteRecord(zoneId, old.id);
  if (wanted.type === "CNAME" && change.kept !== true) await create();
}

/** Outcome of {@link syncMailDns}: the new records' plan, and the records left as they were. */
export interface MailDnsOutcome {
  /** The hash of the plan for the new records; none without any. */
  planHash?: string;
  approvals: ApprovalRecord[];
  applied: boolean;
  /**
   * Someone else's records that stay (`MX example.com`) with the hash of each one's plan: every one
   * with `planOnly`, else those the user didn't let OpsCrew replace.
   */
  left: { record: string; hash: string }[];
}

/**
 * Writes a mail server's records: the new ones after one approval, then each record of someone
 * else's after its own, by its name. Refusing one of those leaves it, and goes on. Before each
 * write the records are read again, and a difference from the plan stops the run.
 */
export async function syncMailDns(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "clock" | "reporter" | "paths">,
  input: {
    client: MailDnsClient;
    app: string;
    mail: Pick<MailServer, "hostname" | "domain">;
    zoneId: string;
    zoneName: string;
    /** The server's public addresses, when this computer knows them. */
    address: ServerAddress | undefined;
    dkim: MailDkim | undefined;
    command: string;
    phase: PhaseName;
    planOnly: boolean;
    /** Only this record, for a mail server that isn't mailcow; refusing it stops. */
    setting?: MailDnsSetting;
    /** The hashes `--approve` names: a plan with another one stops before anything is asked. */
    approved?: readonly string[];
  },
): Promise<MailDnsOutcome> {
  const { client, app, mail, zoneId, zoneName, command, setting, approved = [] } = input;
  const request: MailDnsRequest = {
    app,
    zoneId,
    zoneName,
    mail,
    address: input.address,
    records:
      setting === undefined
        ? mailDnsRecords(mail, input.dkim)
        : [mailSettingRecord(setting, mail.domain)],
    replaced: await readReplacedRecords(deps.paths),
    ...(setting === undefined ? {} : { setting }),
  };
  const comment = setting === undefined ? OPSCREW_MANAGED_COMMENT : MAIL_SETTING_COMMENT;
  const plans = await planMailDns(client, request);
  // Of one record, a note says why it can't be set.
  if (setting !== undefined && plans.notes.length > 0) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${plans.notes.join(" ")} Nothing was changed.`, {
      hint: `Then run \`${command}\` again.`,
    });
  }
  for (const note of plans.notes) deps.reporter.warn(note);
  const all = [...(plans.main === undefined ? [] : [plans.main]), ...plans.existing];
  const outcome: MailDnsOutcome = { approvals: [], applied: false, left: [] };
  if (all.length === 0) {
    deps.reporter.success(
      setting === undefined
        ? `The DNS records for mail at ${mail.domain} are in place.`
        : `The record at ${request.records[0]?.name} says that already.`,
    );
    return outcome;
  }
  const wrong = setting === undefined || approved.length === 0 ? undefined : all[0];
  if (wrong !== undefined && !approved.some((one) => one.toLowerCase() === wrong.planHash)) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The mail DNS plan's hash isn't the one --approve names: what is asked or what is there changed since it was shown. Nothing was changed.`,
      { hint: `Run \`${command} --plan-only\` to see the plan as it is now.` },
    );
  }
  for (const plan of all) {
    const own = plan === plans.main;
    if (own) outcome.planHash = plan.planHash;
    const [change] = plan.changes;
    const phrase = own || change === undefined ? undefined : mailRecordPhrase(change);
    const details = [
      describeMailDns(plan, mail.domain),
      ...(phrase === undefined || change === undefined
        ? []
        : [
            `${foreignText(setting)} ${REPLACED[change.role]}`,
            setting !== undefined
              ? `OpsCrew keeps the old value on this computer. In a script, add --approve ${plan.planHash}${confirmFlags(phrase)} to the command.`
              : change.role === "SPF"
                ? "OpsCrew keeps the old value on this computer. When you destroy the mail server, it names what to take out of the record again."
                : "OpsCrew keeps the old value on this computer and shows it again when you destroy the mail server.",
          ]),
      ...(setting === undefined ? [] : [settingText(setting)]),
      ...(own && plans.softSpf === true ? [softSpfText(mail.domain)] : []),
      ...(own && plans.dmarc !== undefined ? [dmarcText(plans.dmarc, mail.domain)] : []),
    ].join("\n");
    await writeFileAtomic(
      mailDnsPlanFile(deps.paths, plan.planHash),
      `${JSON.stringify(plan, null, 2)}\n`,
    );
    // The approval shows one record's plan itself.
    if (setting === undefined) deps.reporter.info(details);
    if (input.planOnly) {
      if (phrase !== undefined) {
        outcome.left.push({ record: phrase, hash: plan.planHash });
        deps.reporter.info(
          `To replace the ${phrase} record without prompts, add this to the command: --approve ${plan.planHash}${confirmFlags(phrase)}. Without it, that record stays.`,
        );
      }
      continue;
    }
    let approval: ApprovalRecord;
    try {
      approval = await requestApproval(deps, {
        kind: "iac-apply",
        title:
          phrase === undefined
            ? `Write the mail DNS records of ${mail.domain} (${plan.changes.length})`
            : `Replace the ${phrase} record`,
        details,
        hash: plan.planHash,
        ...(phrase === undefined
          ? {}
          : { guard: { allowDestroy: true as const, confirmPhrase: phrase } }),
        refused: {
          plan: "mail DNS plan",
          unchanged:
            setting === undefined
              ? "None of its records was written; the mail server itself is set up and its passwords are kept."
              : "Nothing was changed.",
          again: command,
        },
      });
    } catch (error) {
      if (setting !== undefined || phrase === undefined || !(error instanceof PlanRefusedError))
        throw error;
      outcome.left.push({ record: phrase, hash: plan.planHash });
      deps.reporter.warn(
        `The ${phrase} record stays as it is${change?.role === "MX" ? ", so mail for the domain keeps going there and not to the new mail server" : ""}. Run \`${command}\` again to replace it.`,
      );
      continue;
    }
    await deps.approvals.assertApprovedPlan(plan.planHash, { allowDestroy: phrase !== undefined });
    const now = await planMailDns(client, request);
    const same = [...(now.main === undefined ? [] : [now.main]), ...now.existing].some(
      (again) => again.planHash === plan.planHash,
    );
    if (!same) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The DNS records of ${mail.domain} changed since the mail DNS plan was shown, so OpsCrew didn't write it.`,
        { hint: `Run \`${command}\` again to see what is there now.` },
      );
    }
    outcome.approvals.push(approval);
    const written: string[] = [];
    try {
      for (const item of plan.changes) {
        if (!own || (item.edits === true && item.role === "SPF")) await keepReplaced(deps, item);
        await writeChange(client, zoneId, item, own, comment);
        written.push(mailRecordPhrase(item));
      }
    } catch (error) {
      if (written.length === 0 || !(error instanceof OpsCrewError)) throw error;
      throw new OpsCrewError(
        error.code,
        `${error.message} OpsCrew had already written ${listText(written)}.`,
        { hint: `Run \`${command}\` again to write the rest.` },
      );
    } finally {
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action:
          written.length === plan.changes.length
            ? "mail dns records written"
            : "mail dns records partly written",
        phase: input.phase,
        target: plan.planHash,
        decision: "approved",
        detail: written.length > 0 ? written.join(", ") : "none",
      });
    }
    outcome.applied = true;
    deps.reporter.success(`Wrote ${listText(written)}.`);
  }
  return outcome;
}
