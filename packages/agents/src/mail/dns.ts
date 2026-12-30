/**
 * `opscrew mail dns`: sets the DKIM record or the DMARC policy of the mail domain of an app that is
 * a mail server but not mailcow, whose records `opscrew provision` writes itself. One record at a
 * time, on Cloudflare, through the mail DNS plan of `../domain/mail-dns`: approved by its hash, and
 * a record OpsCrew didn't make only with its name typed.
 */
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
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import type { ProvisionServices } from "../provision/types";
import { refuseMailServer } from "../shared/mail-server";
import { requireNoRetarget } from "../snapshot/run";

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
/** A DKIM record's text: its version, any other tags, and a public key. */
const DKIM_TEXT =
  /^v=DKIM1\s*;(?:\s*[a-z]+=[A-Za-z0-9:*._-]*\s*;)*\s*p=[A-Za-z0-9+/]{40,}={0,2}\s*;?$/;

/**
 * `--dkim <selector>=<public value>`.
 * @throws OpsCrewError `INVALID_INPUT` for a selector that isn't a name or a value that isn't a
 * DKIM record; the value isn't repeated, since it may be the private key.
 */
export function parseDkim(text: string): MailDkim {
  const at = text.indexOf("=");
  const selector = text.slice(0, Math.max(at, 0)).trim().toLowerCase();
  const value = text.slice(at + 1).trim();
  const hint =
    'Copy both from the mail server, for example `--dkim "mail=v=DKIM1; k=rsa; p=MIIB…"`: the selector, then the whole public record.';
  if (selector.length > 63 || !selector.split(".").every((label) => LABEL.test(label))) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--dkim starts with the key's selector, such as mail or 2026a. ${NOTHING_CHANGED}`,
      { hint },
    );
  }
  if (value.length > 2048 || !DKIM_TEXT.test(value)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--dkim ${selector} has no DKIM record's text (v=DKIM1; … p=<public key>). ${NOTHING_CHANGED}`,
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
  requireNoRetarget({ plan }, "change its mail DNS records");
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
 * @throws OpsCrewError `PHASE_PRECONDITION` for mailcow, an app without mail ports or a domain that
 * isn't on Cloudflare; `PLAN_HASH_MISMATCH` when `approved` names another plan; `APPROVAL_REFUSED`.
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
