/**
 * `opscrew mail dns`: sets the DKIM record or the DMARC policy of the mail domain of an app that is
 * a mail server but not mailcow, whose records `opscrew provision` writes itself. One record at a
 * time, on Cloudflare, through the mail DNS plan of `../domain/mail-dns`: approved by its hash, and
 * a record OpsCrew didn't make, or another app's DKIM key, only with its name typed.
 */
import { createPublicKey } from "node:crypto";
import { listText, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, hasMailPublicPorts, readArtifact } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  DMARC_POLICIES,
  type MailDkim,
  type MailDnsSetting,
  mailRecordText,
  mailSettingRecord,
  syncMailDns,
} from "../domain/mail-dns";
import { commandFlags } from "../environments/choice";
import { requireNoMoveInProgress } from "../provision/guard";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import type { ProvisionServices } from "../provision/types";
import { refuseMailServer } from "../shared/mail-server";

export type MailRecordServices = Pick<ProvisionServices, "sharedCloudflare">;

export interface MailRecordOptions {
  setting: MailDnsSetting;
  /** The hashes `--approve` names, in a script. */
  approved?: readonly string[];
  services?: MailRecordServices;
}

export interface MailRecordResult {
  /** The mail domain. */
  domain: string;
  /** The record's name. */
  record: string;
  /** False when it said that already. */
  applied: boolean;
}

const NOTHING_CHANGED = "Nothing was changed.";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** `text` without the quotes and gaps of the parts mail servers print a long record in. */
function joinParts(text: string): string | undefined {
  if (!text.includes('"')) return text;
  if (!/^(?:"[^"]*"\s*)+$/.test(text)) return undefined;
  return [...text.matchAll(/"([^"]*)"/g)].map((part) => part[1]).join("");
}

/** True when `p` is a whole public key of the kind `k`; never for a private key. */
function isPublicKey(k: string, p: string): boolean {
  const bytes = Buffer.from(p, "base64");
  if (p === "" || bytes.toString("base64") !== p) return false;
  if (k === "ed25519") return bytes.length === 32;
  if (k !== "rsa") return false;
  try {
    const key = createPublicKey({ key: bytes, format: "der", type: "spki" });
    // Written out again it is the same: nothing came after the key.
    return (
      key.asymmetricKeyType === "rsa" && key.export({ format: "der", type: "spki" }).equals(bytes)
    );
  } catch {
    return false;
  }
}

/** The DKIM record `text` says (RFC 6376, 3.6.1), or none when it isn't one with a public key. */
function dkimValue(text: string): string | undefined {
  const joined = joinParts(text)?.trim();
  if (joined === undefined || joined.length > 2048 || /[^\x20-\x7e]|\\/.test(joined))
    return undefined;
  const tags: [string, string][] = [];
  for (const part of joined.replace(/;\s*$/, "").split(";")) {
    const tag = /^\s*([a-z][a-z0-9_]*)\s*=\s*(.*?)\s*$/i.exec(part);
    if (tag === null) return undefined;
    const [, name = "", value = ""] = tag;
    tags.push([name, name === "p" ? value.replaceAll(" ", "") : value]);
  }
  const values = new Map(tags);
  if (values.size !== tags.length) return undefined;
  if (tags[0]?.[0] !== "v" || tags[0][1] !== "DKIM1") return undefined;
  if (!isPublicKey(values.get("k") ?? "rsa", values.get("p") ?? "")) return undefined;
  return tags.map(([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * `--dkim <selector>=<public record>`: the record on one line, also when it comes in quoted parts.
 * @throws OpsCrewError `INVALID_INPUT` for a selector that isn't a name, or a value that isn't a
 * DKIM record with a whole public key; the value isn't repeated, since it may be the private key.
 */
export function parseDkim(text: string): MailDkim {
  const at = text.indexOf("=");
  const selector = text.slice(0, Math.max(at, 0)).trim().toLowerCase();
  const hint =
    'Copy both from the mail server, for example `--dkim "mail=v=DKIM1; k=rsa; p=MIIB…"`: the selector, then the whole public record.';
  if (selector.length > 63 || !selector.split(".").every((label) => LABEL.test(label))) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--dkim starts with the key's selector, such as mail or 2026a. ${NOTHING_CHANGED}`,
      { hint },
    );
  }
  const value = dkimValue(text.slice(at + 1));
  if (value === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--dkim ${selector} has no DKIM record with a whole public key (v=DKIM1; … p=<public key>). ${NOTHING_CHANGED}`,
      { hint: `${hint} Never give the private key.` },
    );
  }
  return { selector, value };
}

/**
 * The mail domain of an app at `host` in the zone `zone`: the name above the app's own, so
 * example.com for mail.example.com, or the zone itself for an app at it.
 */
export function mailDomainOf(host: string, zone: string): string {
  return host === zone ? zone : host.slice(host.indexOf(".") + 1);
}

/** The app's own host name, for an app that receives or sends mail on its server's ports. */
function mailHost(plan: DeployPlan): string {
  refuseMailServer(
    plan,
    "opscrew mail dns",
    "`opscrew provision` writes its DNS records with the server",
    "Run `opscrew provision`. OpsCrew leaves the DMARC record as you set it on Cloudflare.",
  );
  requireNoMoveInProgress(plan);
  const { name } = plan.app;
  if (!hasMailPublicPorts(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} is not a mail server: its plan opens no mail port, so OpsCrew doesn't touch the mail records of its domain. ${NOTHING_CHANGED}`,
      { hint: "Set the record where the DNS of the mail domain is." },
    );
  }
  const { domain } = plan.dns;
  if (domain === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} has no domain in its plan, so OpsCrew can't tell its mail domain. ${NOTHING_CHANGED}`,
      { hint: "Give the app its domain first, such as mail.example.com, with `opscrew dns`." },
    );
  }
  return domain;
}

/** The stop for a domain OpsCrew can't write to, with the record to add by hand. */
function byHand(
  host: string,
  zone: string | undefined,
  setting: MailDnsSetting,
  why: string,
): OpsCrewError {
  const domain = zone === undefined ? "<your mail domain>" : mailDomainOf(host, zone);
  const record = mailRecordText(mailSettingRecord(setting, domain));
  return new OpsCrewError("PHASE_PRECONDITION", `${why} ${NOTHING_CHANGED}`, {
    hint: `Add this record where the domain's DNS is${"dmarc" in setting ? ", or change `p=` in the DMARC record that is there" : ""}: ${record}`,
  });
}

/**
 * Sets the one record `setting` asks for after its approval; nothing when it says that already.
 * @throws OpsCrewError `PHASE_PRECONDITION` for mailcow, an app without mail ports, a move in
 * progress or a domain that isn't on Cloudflare; `PLAN_HASH_MISMATCH` when `approved` names another plan; `APPROVAL_REFUSED`.
 */
export async function setMailRecord(
  deps: PhaseDeps,
  options: MailRecordOptions,
): Promise<MailRecordResult> {
  const { setting, approved, services = {} } = options;
  if ("dmarc" in setting && !DMARC_POLICIES.includes(setting.dmarc)) {
    throw new OpsCrewError("INVALID_INPUT", `--dmarc takes ${listText([...DMARC_POLICIES])}.`);
  }
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const host = mailHost(plan);
  if (plan.dns.provider !== "cloudflare") {
    throw byHand(host, plan.dns.zone, setting, `The DNS of ${host} is not on Cloudflare.`);
  }
  const client = sharedCloudflareClient(deps, services);
  const zone = await client.findZone(host);
  if (zone === undefined) {
    throw byHand(
      host,
      plan.dns.zone,
      setting,
      `The Cloudflare token reaches no zone that holds ${host}.`,
    );
  }
  if (zone.status === "moved") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${zone.name} moved to another Cloudflare account, so a record here would count for nothing. ${NOTHING_CHANGED}`,
      {
        hint: "Set CLOUDFLARE_API_TOKEN to that account's token, then run the command again.",
      },
    );
  }
  if (zone.status !== "active") {
    deps.reporter.warn(
      `${zone.name} is not active on Cloudflare yet (${zone.status}): the record counts only once the domain's nameservers point to Cloudflare. Until then, other servers read the domain's DNS where it is now.`,
    );
  }
  const domain = mailDomainOf(host, zone.name);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const asked =
    "dkim" in setting ? `--dkim ${setting.dkim.selector}=…` : `--dmarc ${setting.dmarc}`;
  const outcome = await syncMailDns(deps, {
    client,
    app: plan.app.name,
    mail: { hostname: host, domain },
    zoneId: zone.id,
    zoneName: zone.name,
    address: undefined,
    dkim: undefined,
    command: `opscrew mail dns ${asked}${flags}`,
    phase: "provision",
    planOnly: false,
    setting,
    ...(approved === undefined ? {} : { approved }),
  });
  return { domain, record: mailSettingRecord(setting, domain).name, applied: outcome.applied };
}
