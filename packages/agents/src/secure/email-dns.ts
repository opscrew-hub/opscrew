/**
 * Read-only email authentication DNS checks (SPF and DMARC) for `opscrew secure` and `opscrew advise`
 * (#201). Runs only when the app's recorded values (`app_values.json`) configure a sending email
 * address on the app's own DNS zone. Never logs or prints the local-part of an email address or
 * any DMARC reporting (`rua=`) address.
 */
import { resolveTxt as nodeResolveTxt } from "node:dns/promises";
import type { CheckResult } from "@opscrew/contracts";
import { errorMessage, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { checkResult } from "../shared";
import { type RecordedValues, readAppValues } from "../values/record";

/** DNS TXT lookup function (`node:dns/promises`'s `resolveTxt`, or a fake in tests). */
export type TxtResolver = (hostname: string) => Promise<string[][]>;

/** Environment variable names commonly holding an app's transactional "From" email address. */
const SENDER_ENV_NAMES = [
  "MAIL_FROM_ADDRESS",
  "EMAIL_FROM",
  "FROM_EMAIL",
  "DEFAULT_FROM_EMAIL",
  "MAIL_FROM",
  "SMTP_FROM",
  "RESEND_FROM",
  "POSTMARK_FROM",
  "SES_FROM",
  "SENDGRID_FROM",
] as const;

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const DNS_ABSENT_CODES = new Set(["ENOTFOUND", "ENODATA"]);

/** Validated sending domain extracted from an app's email env var, scoped to its DNS zone. */
export interface SenderDomain {
  /** Sending domain in lowercase (e.g. `example.com` or `send.example.com`). */
  domain: string;
  /** The app's DNS zone or apex domain in lowercase. */
  zone: string;
  /** The env variable name that provided the sending address (never its raw value). */
  variable: string;
}

/** Parsed SPF evaluation for one hostname. */
export type SpfAssessment =
  | { status: "ok"; qualifier?: string }
  | { status: "missing" }
  | { status: "multiple"; count: number }
  | { status: "permissive" }
  | { status: "neutral" };

export type DmarcPolicy = "none" | "quarantine" | "reject";

/** Parsed DMARC evaluation for one `_dmarc.<name>` lookup. */
export type DmarcAssessment =
  | {
      status: "enforced";
      policy: DmarcPolicy;
      effectivePolicy: DmarcPolicy;
      pct: number;
      hasRua: boolean;
    }
  | {
      status: "monitoring-only";
      policy: DmarcPolicy;
      effectivePolicy: "none";
      pct: number;
      hasRua: boolean;
    }
  | { status: "missing" }
  | { status: "multiple"; count: number }
  | { status: "invalid" };

/** Combined read-only SPF + DMARC reading for a configured sending domain. */
export interface EmailDnsReading {
  /** Sending domain extracted from the app's email env var (never includes local-part). */
  domain: string;
  /** The app's DNS zone/apex. */
  zone: string;
  /** The variable name where the sender address was configured. */
  variable: string;
  spf: SpfAssessment & {
    /** Hostname where the SPF record was found, when present. */
    checkedHost?: string;
    /** Hostnames inspected when SPF was missing. */
    lookedUp: string[];
  };
  dmarc: DmarcAssessment & {
    /** `_dmarc.<host>` name where the DMARC record was found or expected. */
    recordName: string;
    /** True when the record was inherited from `_dmarc.<zone>` for a subdomain sender. */
    inheritedFromZone: boolean;
  };
}

function normalizeHost(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const host = value.trim().replace(/\.+$/, "").toLowerCase();
  return HOSTNAME_RE.test(host) ? host : undefined;
}

function extractEmailDomain(raw: string): string | undefined {
  if (raw.includes("\r") || raw.includes("\n")) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  // Support RFC 5322 display-name syntax: `"Acme" <no-reply@example.com>` or bare `no-reply@example.com`.
  const bracketed = trimmed.match(/<([^<>]+)>/);
  const address = (bracketed?.[1] ?? trimmed).trim();
  if (/\s/.test(address)) return undefined;
  const at = address.indexOf("@");
  if (at <= 0 || at !== address.lastIndexOf("@")) return undefined;
  const domainPart = address.slice(at + 1);
  if (domainPart.startsWith("[") || domainPart.endsWith("]")) return undefined;
  return normalizeHost(domainPart);
}

function isInZone(host: string, zone: string): boolean {
  return host === zone || host.endsWith(`.${zone}`);
}

function organizationalZone(plan: Pick<DeployPlan, "dns">): string | undefined {
  const explicitZone = normalizeHost(plan.dns.zone);
  if (explicitZone !== undefined) return explicitZone;
  const domain = normalizeHost(plan.dns.domain);
  if (domain === undefined) return undefined;
  const labels = domain.split(".");
  return labels.length > 2 ? labels.slice(-2).join(".") : domain;
}

/**
 * Extracts the sending email domain from `recorded` when it belongs to `plan`'s DNS zone/domain.
 * Returns `undefined` when no email sender is configured, when the plan has no DNS zone/domain,
 * or when the sender uses a third-party domain outside the app's zone.
 */
export function senderDomainOf(
  plan: Pick<DeployPlan, "dns">,
  recorded: RecordedValues | undefined,
): SenderDomain | undefined {
  if (recorded === undefined) return undefined;
  const zone = organizationalZone(plan);
  if (zone === undefined) return undefined;
  for (const variable of SENDER_ENV_NAMES) {
    const raw = recorded.app[variable];
    if (raw === undefined) continue;
    const domain = extractEmailDomain(raw);
    if (domain !== undefined && isInZone(domain, zone)) {
      return { domain, zone, variable };
    }
  }
  return undefined;
}

/** Evaluates joined TXT strings at one hostname for RFC 7208 SPF compliance. */
export function parseSpfRecords(txtRecords: readonly string[]): SpfAssessment {
  const spf = txtRecords.map((r) => r.trim()).filter((r) => /^v=spf1(?:\s|$)/i.test(r));
  if (spf.length === 0) return { status: "missing" };
  if (spf.length > 1) return { status: "multiple", count: spf.length };
  const tokens = (spf[0] as string).split(/\s+/).slice(1);
  let qualifier: string | undefined;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "all" || lower === "+all") {
      return { status: "permissive" };
    }
    if (lower === "?all") {
      return { status: "neutral" };
    }
    if (lower === "-all" || lower === "~all") {
      qualifier = lower;
    } else if (lower.startsWith("redirect=")) {
      qualifier = "redirect";
    }
  }
  return qualifier === undefined ? { status: "ok" } : { status: "ok", qualifier };
}

function asDmarcPolicy(value: string | undefined): DmarcPolicy | undefined {
  const lower = value?.trim().toLowerCase();
  return lower === "none" || lower === "quarantine" || lower === "reject" ? lower : undefined;
}

/** Evaluates joined TXT strings at `_dmarc.<host>` for RFC 7489 DMARC compliance. */
export function parseDmarcRecords(
  txtRecords: readonly string[],
  options: { isSubdomainFallback?: boolean } = {},
): DmarcAssessment {
  const dmarc = txtRecords.map((r) => r.trim()).filter((r) => /^v\s*=\s*DMARC1(?:\s*;|$)/.test(r));
  if (dmarc.length === 0) return { status: "missing" };
  if (dmarc.length > 1) return { status: "multiple", count: dmarc.length };

  const tags = new Map<string, string>();
  for (const part of (dmarc[0] as string).split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!tags.has(key)) tags.set(key, val);
  }

  const rootPolicy = asDmarcPolicy(tags.get("p"));
  if (rootPolicy === undefined) return { status: "invalid" };

  let policy: DmarcPolicy = rootPolicy;
  if (options.isSubdomainFallback && tags.has("sp")) {
    const subPolicy = asDmarcPolicy(tags.get("sp"));
    if (subPolicy === undefined) return { status: "invalid" };
    policy = subPolicy;
  }

  const pctRaw = tags.get("pct");
  const pct = pctRaw !== undefined && /^\d+$/.test(pctRaw) ? Math.min(100, Number(pctRaw)) : 100;
  const hasRua = Boolean(tags.get("rua")?.trim());

  // RFC 7489 §6.6.4:
  // - p=quarantine with pct=0 applies quarantine to 0% of messages (effectively none).
  // - p=reject with pct<100 falls back to quarantine for the messages excluded by pct.
  const effectivePolicy: DmarcPolicy =
    policy === "none" || (policy === "quarantine" && pct === 0)
      ? "none"
      : policy === "reject" && pct < 100
        ? "quarantine"
        : policy;

  if (effectivePolicy === "none") {
    return { status: "monitoring-only", policy, effectivePolicy: "none", pct, hasRua };
  }
  return { status: "enforced", policy, effectivePolicy, pct, hasRua };
}

async function queryTxt(resolver: TxtResolver, hostname: string): Promise<string[]> {
  try {
    const chunks = await resolver(hostname);
    return chunks.map((parts) => parts.join(""));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && DNS_ABSENT_CODES.has(code)) return [];
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not query DNS TXT records for ${hostname}: ${errorMessage(error)}`,
      { hint: "Check network/DNS access and run the command again." },
    );
  }
}

/**
 * Inspects public SPF and DMARC TXT records for the app's configured sending domain (read-only).
 * Returns `undefined` when no sending email address on the app's DNS zone is recorded.
 */
export async function inspectEmailDns(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "dns">,
  options: { resolveTxt?: TxtResolver; sender?: SenderDomain } = {},
): Promise<EmailDnsReading | undefined> {
  const sender = options.sender ?? senderDomainOf(plan, await readAppValues(deps));
  if (sender === undefined) return undefined;

  const resolver = options.resolveTxt ?? nodeResolveTxt;

  // SPF: inspect sender domain first; fall back to `send.<zone>` (common provider return-path)
  // when sending from apex, or to `<zone>` when sending from a subdomain.
  const spfFallback = sender.domain === sender.zone ? `send.${sender.zone}` : sender.zone;
  const spfPrimaryTxt = await queryTxt(resolver, sender.domain);
  const spfPrimary = parseSpfRecords(spfPrimaryTxt);
  let spf: EmailDnsReading["spf"];
  if (spfPrimary.status !== "missing") {
    spf = { ...spfPrimary, checkedHost: sender.domain, lookedUp: [sender.domain] };
  } else {
    const spfFallbackTxt = await queryTxt(resolver, spfFallback);
    const spfSecondary = parseSpfRecords(spfFallbackTxt);
    spf =
      spfSecondary.status !== "missing"
        ? {
            ...spfSecondary,
            checkedHost: spfFallback,
            lookedUp: [sender.domain, spfFallback],
          }
        : { status: "missing", lookedUp: [sender.domain, spfFallback] };
  }

  // DMARC: inspect `_dmarc.<sender.domain>` first; fall back to `_dmarc.<zone>` per RFC 7489 §6.6.3.
  const primaryDmarcName = `_dmarc.${sender.domain}`;
  const dmarcPrimary = parseDmarcRecords(await queryTxt(resolver, primaryDmarcName));
  let dmarc: EmailDnsReading["dmarc"];
  if (dmarcPrimary.status !== "missing" || sender.domain === sender.zone) {
    dmarc = { ...dmarcPrimary, recordName: primaryDmarcName, inheritedFromZone: false };
  } else {
    const zoneDmarcName = `_dmarc.${sender.zone}`;
    const dmarcZone = parseDmarcRecords(await queryTxt(resolver, zoneDmarcName), {
      isSubdomainFallback: true,
    });
    dmarc =
      dmarcZone.status !== "missing"
        ? { ...dmarcZone, recordName: zoneDmarcName, inheritedFromZone: true }
        : { status: "missing", recordName: primaryDmarcName, inheritedFromZone: false };
  }

  return {
    domain: sender.domain,
    zone: sender.zone,
    variable: sender.variable,
    spf,
    dmarc,
  };
}

/** Where the user edits DNS records for this plan, in plain words. */
export function emailDnsLocation(plan: Pick<DeployPlan, "dns">): string {
  return plan.dns.provider === "cloudflare"
    ? "the Cloudflare dashboard (DNS → Records)"
    : "your DNS provider";
}

/** Builds the read-only `opscrew secure` checks for SPF and DMARC. */
export async function emailDnsChecks(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  plan: Pick<DeployPlan, "dns">,
  options: { resolveTxt?: TxtResolver; offline?: boolean } = {},
): Promise<CheckResult[]> {
  const recorded = await readAppValues(deps);
  const sender = senderDomainOf(plan, recorded);
  if (sender === undefined) return [];

  if (options.offline) {
    return [
      checkResult(
        "email-dns",
        "Email authentication DNS records (SPF and DMARC) are checked",
        "low",
        "skip",
        `Skipped: offline mode is on, so OpsCrew did not query DNS TXT records for ${sender.domain}.`,
        {
          remediation: "Run `opscrew secure` without `--offline` to check SPF and DMARC records.",
        },
      ),
    ];
  }

  deps.reporter.step(`Checking SPF and DMARC DNS records for ${sender.domain} (read-only)`);
  let reading: EmailDnsReading | undefined;
  try {
    reading = await inspectEmailDns(deps, plan, { ...options, sender });
  } catch (error) {
    return [
      checkResult(
        "email-dns",
        "Email authentication DNS records (SPF and DMARC) are checked",
        "low",
        "skip",
        deps.redactor.redact(`Skipped: ${errorMessage(error)}`),
      ),
    ];
  }
  if (reading === undefined) return [];

  return [spfCheckResult(plan, reading), dmarcCheckResult(plan, reading)];
}

function spfCheckResult(plan: Pick<DeployPlan, "dns">, reading: EmailDnsReading): CheckResult {
  const id = "email-spf";
  const title = "Sending domain has a valid SPF record";
  const where = emailDnsLocation(plan);
  const { spf, domain } = reading;

  switch (spf.status) {
    case "ok": {
      const host = spf.checkedHost ?? domain;
      const note = host !== domain ? ` on ${host} (sending subdomain/zone)` : ` on ${host}`;
      return checkResult(
        id,
        title,
        "low",
        "pass",
        `SPF TXT record found${note}${spf.qualifier ? ` (${spf.qualifier})` : ""}.`,
        { target: host },
      );
    }
    case "missing":
      return checkResult(
        id,
        title,
        "low",
        "warn",
        `No SPF TXT record (\`v=spf1 ...\`) was found on ${spf.lookedUp.join(" or ")} for sending domain ${domain} (from ${reading.variable}).`,
        {
          target: domain,
          remediation: `Add a single TXT record in ${where} authorising your email provider (for example \`v=spf1 include:<provider-spf> ~all\` on ${domain} or your provider's return-path subdomain).`,
        },
      );
    case "multiple":
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `${spf.checkedHost ?? domain} has ${spf.count} separate \`v=spf1\` TXT records; RFC 7208 treats multiple SPF records as a permanent error (PermError).`,
        {
          target: spf.checkedHost ?? domain,
          remediation: `Merge all \`include:\` mechanisms into a single \`v=spf1\` TXT record in ${where} and remove the duplicates.`,
        },
      );
    case "permissive":
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `The SPF record on ${spf.checkedHost ?? domain} ends with \`+all\` (or bare \`all\`), which authorises any host on the internet to send email as ${domain}.`,
        {
          target: spf.checkedHost ?? domain,
          remediation: `Update the SPF TXT record in ${where} to end with \`~all\` (softfail) or \`-all\` (hardfail).`,
        },
      );
    case "neutral":
      return checkResult(
        id,
        title,
        "low",
        "warn",
        `The SPF record on ${spf.checkedHost ?? domain} ends with \`?all\` (neutral), which gives receiving mail servers no pass or fail instruction for unauthorised senders.`,
        {
          target: spf.checkedHost ?? domain,
          remediation: `Update the SPF TXT record in ${where} to end with \`~all\` (softfail) or \`-all\` (hardfail).`,
        },
      );
  }
}

function dmarcCheckResult(plan: Pick<DeployPlan, "dns">, reading: EmailDnsReading): CheckResult {
  const id = "email-dmarc";
  const title = "Sending domain has an enforcing DMARC policy";
  const where = emailDnsLocation(plan);
  const { dmarc, domain, zone } = reading;
  const ruaHint = `v=DMARC1; p=quarantine; rua=mailto:dmarc@${zone}`;
  const rejectHint = `v=DMARC1; p=reject; rua=mailto:dmarc@${zone}`;

  switch (dmarc.status) {
    case "enforced": {
      const inherited = dmarc.inheritedFromZone ? ` (inherited from ${dmarc.recordName})` : "";
      const partial =
        dmarc.pct < 100
          ? ` (partial rollout: \`p=${dmarc.policy}; pct=${dmarc.pct}\`, remaining mail receives \`${dmarc.policy === "reject" ? "quarantine" : "none"}\`)`
          : "";
      return checkResult(
        id,
        title,
        "low",
        "pass",
        `${dmarc.recordName} enforces \`p=${dmarc.effectivePolicy}\`${partial}${inherited}.`,
        { target: dmarc.recordName },
      );
    }
    case "monitoring-only": {
      const ruaNote = dmarc.hasRua
        ? "Review your existing `rua=` aggregate reports to confirm legitimate mail passes SPF/DKIM alignment, then"
        : `Add an aggregate reporting address (\`rua=mailto:dmarc@${zone}\`) if you want delivery reports, confirm legitimate mail passes SPF/DKIM alignment, then`;
      return checkResult(
        id,
        title,
        "low",
        "warn",
        `${dmarc.recordName} is set to monitoring only (\`p=${dmarc.policy}\`${dmarc.policy !== "none" ? " with pct=0" : ""}), so receivers still deliver spoofed emails claiming to be @${domain}.`,
        {
          target: dmarc.recordName,
          remediation: `${ruaNote} tighten the TXT record at ${dmarc.recordName} in ${where} from \`p=none\` to \`p=quarantine\` (for example \`${ruaHint}\`) and once clean to \`p=reject\` (\`${rejectHint}\`).`,
        },
      );
    }
    case "missing":
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `No DMARC TXT record was found at ${dmarc.recordName} for sending domain ${domain} (from ${reading.variable}), so receiving mail servers have no policy against spoofed @${domain} emails.`,
        {
          target: dmarc.recordName,
          remediation: `Add a TXT record at ${dmarc.recordName} in ${where}. Start with monitoring (\`v=DMARC1; p=none; rua=mailto:dmarc@${zone}\`) to verify DKIM/SPF alignment, then tighten to \`p=quarantine\` and \`p=reject\`.`,
        },
      );
    case "multiple":
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `${dmarc.recordName} has ${dmarc.count} separate \`v=DMARC1\` TXT records; receivers ignore DMARC when multiple records exist.`,
        {
          target: dmarc.recordName,
          remediation: `Keep only one \`v=DMARC1\` TXT record at ${dmarc.recordName} in ${where}.`,
        },
      );
    case "invalid":
      return checkResult(
        id,
        title,
        "medium",
        "warn",
        `The DMARC TXT record at ${dmarc.recordName} is missing a valid \`p=\` policy tag (\`none\`, \`quarantine\`, or \`reject\`).`,
        {
          target: dmarc.recordName,
          remediation: `Fix the TXT record at ${dmarc.recordName} in ${where} to set a valid policy (for example \`${ruaHint}\`).`,
        },
      );
  }
}
