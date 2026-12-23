/**
 * `opscrew verify` for a mail server (feature 103, FR-10309 and FR-10310), read-only: its DNS
 * records and reverse DNS, the certificate on the web and mail ports, mailcow's containers, that
 * the published admin password is refused, and whether the server reaches other mail servers.
 */
import { resolveCname, resolveMx, resolveTxt, reverse } from "node:dns/promises";
import type { MailcowFacts } from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import {
  certificateCoversHost,
  errorText,
  isUserFacingError,
  listText,
  normalizeHostName,
  OpsCrewError,
} from "@opscrew/core";
import type { DeployPlan, MailServer } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { outgoingMailText } from "../design/mail-server";
import { type MailDkim, mailDnsRecords, mailRecordText } from "../domain/mail-dns";
import { isSpf, spfAnswer, spfPartsOf } from "../domain/mail-spf";
import { type ServerAddress, serverAddress, writePlanIfChanged } from "../shared";
import { checkResult, summarizeChecks } from "../shared/check-results";
import {
  deployMailShell,
  readMailcow,
  savedPasswordChanged,
  savedPasswordText,
  unfinishedRestoreText,
  unwellContainers,
} from "../status/mailcow";
import { reportChecks } from "./checks";
import { type DnsResolver, defaultDnsResolver, defaultTlsConnect, type TlsConnect } from "./net";
import type { RunVerifyOptions, VerifyResult } from "./run";

/** The lookups mail needs beside an address: a name without that record gives an empty list. */
export interface MailDnsResolver {
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  reverse(address: string): Promise<string[]>;
}

const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND"]);

const orNone =
  <T>(lookup: (name: string) => Promise<T[]>) =>
  async (name: string): Promise<T[]> => {
    try {
      return await lookup(name);
    } catch (error) {
      if (NO_RECORDS.has(String((error as NodeJS.ErrnoException).code))) return [];
      throw error;
    }
  };

/** `node:dns/promises`, with empty lists for names without the record. */
export const defaultMailDnsResolver: MailDnsResolver = {
  resolveMx: orNone(resolveMx),
  resolveTxt: orNone(resolveTxt),
  resolveCname: orNone(resolveCname),
  reverse: orNone(reverse),
};

/** The ports that speak TLS from the start: the web page, and sending and reading mail. */
const TLS_PORTS = [
  { port: 443, what: "the web page" },
  { port: 465, what: "sending mail" },
  { port: 993, what: "reading mail (IMAP)" },
  { port: 995, what: "reading mail (POP3)" },
] as const;

/** Certificates that expire sooner fail: mailcow renews them 30 days ahead. */
const MIN_DAYS = 14;
const DAY_MS = 86_400_000;

const same = (a: string, b: string) => normalizeHostName(a) === normalizeHostName(b);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One DNS check: `find` says what is wrong with a record, or that it can't tell, or nothing. */
async function dnsCheck(
  id: string,
  title: string,
  severity: CheckResult["severity"],
  remediation: string,
  find: () => Promise<{ ok: string } | { wrong: string } | { unsure: string }>,
): Promise<CheckResult> {
  try {
    const found = await find();
    return "ok" in found
      ? checkResult(id, title, severity, "pass", found.ok)
      : "unsure" in found
        ? checkResult(id, title, severity, "warn", found.unsure, { remediation })
        : checkResult(id, title, severity, "fail", found.wrong, { remediation });
  } catch (error) {
    return checkResult(id, title, severity, "warn", `The lookup failed: ${reason(error)}.`, {
      remediation: "Check this computer's DNS, then run the command again.",
    });
  }
}

/** The records of FR-10308 as the public DNS gives them. */
async function recordChecks(input: {
  mail: MailServer;
  server: ServerAddress | undefined;
  dkim: MailDkim | undefined;
  managed: boolean;
  again: string;
  resolver: DnsResolver;
  mailResolver: MailDnsResolver;
}): Promise<CheckResult[]> {
  const { mail, server, dkim, resolver, mailResolver } = input;
  const { hostname, domain } = mail;
  const wanted = mailDnsRecords(mail, dkim);
  const text = (role: string) => {
    const record = wanted.find((r) => r.role === role);
    return record === undefined ? "" : mailRecordText(record);
  };
  const fix = (role: string) =>
    input.managed
      ? `Run \`opscrew provision${input.again}\`, which writes it: ${text(role)}. New records can take a few minutes to show.`
      : `Set it where the DNS of ${domain} is: ${text(role)}. New records can take a few minutes to show.`;
  const dmarcFix = `${
    input.managed
      ? `Run \`opscrew provision${input.again}\`, which writes one: p=none when something else may send mail for the domain, otherwise p=quarantine.`
      : `Set a TXT record \`v=DMARC1; p=none\` at _dmarc.${domain}, or p=quarantine if only this server sends mail for the domain.`
  } New records can take a few minutes to show.`;
  const parts = listText(spfPartsOf({ ...mail, address: server }).map((part) => `\`${part}\``));
  const spfFix = `${
    input.managed
      ? `Run \`opscrew provision${input.again}\`, which writes the record, or adds ${parts} to the one you have.`
      : `Add ${parts} to the SPF record of ${domain}, before its last part. Without a record, set a TXT record \`v=spf1 mx ~all\` at ${domain}, or \`v=spf1 mx -all\` if only this server sends mail for it.`
  } New records can take a few minutes to show.`;
  const txt = async (name: string) =>
    (await mailResolver.resolveTxt(name)).map((chunks) => chunks.join(""));
  const clientNames = [`autodiscover.${domain}`, `autoconfig.${domain}`];
  return [
    await dnsCheck(
      "mail-dns-address",
      `${hostname} leads to the server`,
      "high",
      input.managed
        ? `Run \`opscrew provision${input.again}\`, which writes the record. New records can take a few minutes to show.`
        : `Set an A record for ${hostname} with the server's address, without a proxy.`,
      async () => {
        const found = await resolver.resolve4(hostname);
        if (found.length === 0) return { wrong: `${hostname} has no A record.` };
        if (server !== undefined && !found.includes(server.ipv4)) {
          return { wrong: `${hostname} leads to another address than the server's.` };
        }
        if (server?.ipv6 !== undefined) {
          const six = await resolver.resolve6(hostname);
          if (six.length > 0 && !six.includes(server.ipv6)) {
            return { wrong: `${hostname} has an AAAA record with another address.` };
          }
        }
        return { ok: "Its address record leads straight to the server." };
      },
    ),
    await dnsCheck(
      "mail-dns-mx",
      `Mail for ${domain} goes to the server`,
      "high",
      fix("MX"),
      async () => {
        const found = [...(await mailResolver.resolveMx(domain))].sort(
          (a, b) => a.priority - b.priority,
        );
        const [first] = found;
        if (first === undefined) return { wrong: `${domain} has no MX record.` };
        if (!same(first.exchange, hostname)) {
          return { wrong: `Mail for ${domain} goes to ${first.exchange} first.` };
        }
        return { ok: `The MX record of ${domain} names ${hostname}.` };
      },
    ),
    await dnsCheck("mail-dns-spf", "SPF allows the server to send", "medium", spfFix, async () => {
      const found = (await txt(domain)).filter(isSpf);
      if (found.length === 0) return { wrong: `${domain} has no SPF record.` };
      if (found.length > 1) {
        return {
          wrong: `${domain} has ${found.length} SPF records, and other mail servers accept only one.`,
        };
      }
      const [spf = ""] = found;
      const hosts = await mailResolver.resolveMx(domain);
      const answer = spfAnswer(
        spf,
        { hostname, domain, address: server },
        hosts.some(({ exchange }) => same(exchange, hostname)),
      );
      return answer === "yes"
        ? { ok: `The SPF record of ${domain} names the server: ${spf}` }
        : answer === "no"
          ? { wrong: `The SPF record of ${domain} doesn't name the server: ${spf}` }
          : {
              unsure: `OpsCrew can't tell whether the SPF record of ${domain} names the server, because it leads to other records: ${spf}`,
            };
    }),
    await dnsCheck("mail-dns-dmarc", "DMARC is set", "medium", dmarcFix, async () => {
      const found = (await txt(`_dmarc.${domain}`)).filter((value) => /^v=DMARC1/i.test(value));
      return found.length === 0
        ? { wrong: `_dmarc.${domain} has no DMARC record.` }
        : { ok: `_dmarc.${domain} says ${found[0]}` };
    }),
    dkim === undefined
      ? checkResult(
          "mail-dns-dkim",
          "DKIM matches the server's key",
          "medium",
          "skip",
          "OpsCrew could not read mailcow's DKIM key, so it did not compare the record.",
        )
      : await dnsCheck(
          "mail-dns-dkim",
          "DKIM matches the server's key",
          "medium",
          fix("DKIM"),
          async () => {
            const name = `${dkim.selector}._domainkey.${domain}`;
            const key = (value: string) =>
              /(?:^|;)\s*p=([^;]*)/i.exec(value)?.[1]?.replace(/\s/g, "");
            const found = await txt(name);
            if (found.length === 0) return { wrong: `${name} has no DKIM record.` };
            return found.some((value) => key(value) === key(dkim.value))
              ? { ok: `${name} holds mailcow's key.` }
              : { wrong: `${name} holds another key than mailcow signs with.` };
          },
        ),
    await dnsCheck(
      "mail-dns-clients",
      "Mail programs find the server by themselves",
      "low",
      fix("autodiscover"),
      async () => {
        const missing: string[] = [];
        for (const name of clientNames) {
          const aliases = await mailResolver.resolveCname(name);
          if (aliases.some((alias) => same(alias, hostname))) continue;
          const found = await resolver.resolve4(name);
          if (server === undefined || !found.includes(server.ipv4)) missing.push(name);
        }
        return missing.length === 0
          ? { ok: `${listText(clientNames)} lead to ${hostname}.` }
          : {
              wrong: `${listText(missing)} ${missing.length > 1 ? "don't" : "doesn't"} lead to ${hostname}.`,
            };
      },
    ),
  ];
}

/** Reverse DNS: every known address leads back to the mail server's name. */
async function reverseDnsCheck(
  mail: MailServer,
  server: ServerAddress | undefined,
  resolver: MailDnsResolver,
  remediation: string,
): Promise<CheckResult> {
  const id = "mail-reverse-dns";
  const title = "Reverse DNS names the mail server";
  if (server === undefined) {
    return checkResult(
      id,
      title,
      "high",
      "skip",
      "OpsCrew doesn't know the server's address on this computer.",
    );
  }
  return dnsCheck(id, title, "high", remediation, async () => {
    for (const [kind, address] of [
      ["IPv4", server.ipv4],
      ["IPv6", server.ipv6],
    ] as const) {
      if (address === undefined) continue;
      const names = await resolver.reverse(address);
      if (names.some((name) => same(name, mail.hostname))) continue;
      return {
        wrong: `The server's ${kind} address leads back to ${names.length === 0 ? "no name" : listText(names)}, not ${mail.hostname}, so other mail servers may refuse its mail.`,
      };
    }
    return { ok: `The server's address leads back to ${mail.hostname}.` };
  });
}

/** The certificate on the web page and on the mail ports. */
async function certificateChecks(
  mail: MailServer,
  connect: TlsConnect,
  now: Date,
  timeoutMs: number,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const wait =
    "A new server's certificate can take a few minutes: mailcow asks for it once the address record is live and port 80 is open. If it stays away, read `docker compose logs acme-mailcow` in mailcow's folder on the server.";
  for (const { port, what } of TLS_PORTS) {
    const id = `mail-certificate-${port}`;
    const title = `The certificate on port ${port} (${what}) is valid`;
    try {
      const cert = await connect(mail.hostname, { port, timeoutMs });
      const names = [cert.subjectCommonName, ...cert.subjectAltNames].filter(
        (name) => name !== undefined && name !== "",
      ) as string[];
      const days = Math.floor((Date.parse(cert.validTo) - now.getTime()) / DAY_MS);
      const wrong = !certificateCoversHost(mail.hostname, names)
        ? `It is for ${names.length === 0 ? "no name" : listText(names)}, not ${mail.hostname}.`
        : same(cert.issuer, mail.hostname) || /mailcow/i.test(cert.issuer)
          ? "It is the one mailcow makes for itself until it has a real one, so browsers and mail programs warn about it."
          : Number.isNaN(days) || Date.parse(cert.validFrom) > now.getTime()
            ? "Its dates are not valid now."
            : days < MIN_DAYS
              ? `It expires in ${Math.max(days, 0)} days and was not renewed.`
              : undefined;
      checks.push(
        wrong === undefined
          ? checkResult(
              id,
              title,
              "high",
              "pass",
              `From ${cert.issuer}, valid for ${days} more days.`,
            )
          : checkResult(id, title, "high", "fail", wrong, { remediation: wait }),
      );
    } catch (error) {
      checks.push(
        checkResult(id, title, "high", "fail", `Port ${port} did not answer: ${reason(error)}.`, {
          remediation: `Check that the server's and the provider's firewall let port ${port} in, and that this computer's network lets it out. ${wait}`,
        }),
      );
    }
  }
  return checks;
}

/** What mailcow says of itself: its containers, its ports and the published password. */
function mailcowChecks(facts: MailcowFacts, again: string): CheckResult[] {
  const provision = `opscrew provision${again}`;
  if (!facts.installed) {
    return [
      checkResult(
        "mailcow-containers",
        "mailcow runs",
        "critical",
        "fail",
        "mailcow is not installed.",
        {
          remediation: `Run \`${provision}\`.`,
        },
      ),
    ];
  }
  if (facts.restoring !== undefined) {
    return [
      checkResult(
        "mailcow-restore",
        "No restore of mailcow is unfinished",
        "critical",
        "fail",
        unfinishedRestoreText(facts.restoring, again),
      ),
    ];
  }
  const { down, starting } = unwellContainers(facts);
  const total = facts.containers.length;
  const containers =
    total === 0 || down.length > 0
      ? checkResult(
          "mailcow-containers",
          "mailcow's containers are healthy",
          "critical",
          "fail",
          total === 0 ? "None of its containers is there." : `Not well: ${listText(down)}.`,
          {
            remediation: `Read their logs in mailcow's folder on the server (\`docker compose logs --tail 100 <name>\`). \`${provision}\` starts mailcow again when it is stopped.`,
          },
        )
      : checkResult(
          "mailcow-containers",
          "mailcow's containers are healthy",
          "critical",
          starting.length > 0 ? "warn" : "pass",
          starting.length > 0
            ? `${total} run; still starting: ${listText(starting)}.`
            : `All ${total} run.`,
          starting.length > 0 ? { remediation: "Run the command again in a few minutes." } : {},
        );
  const id = "mailcow-published-password";
  const title = "mailcow refuses its published admin password";
  const password =
    facts.published === "refused"
      ? checkResult(id, title, "critical", "pass", "The password mailcow starts with is refused.")
      : checkResult(
          id,
          title,
          "critical",
          "fail",
          facts.published === "accepted"
            ? `It still works${facts.ports === "open" || facts.ports === "mixed" ? ", and the web page is open to everyone" : "; the ports are closed"}.`
            : "mailcow's answer was not clear, so OpsCrew can't say that it is refused.",
          { remediation: `Run \`${provision}\`, which replaces the password and checks it.` },
        );
  const ports = checkResult(
    "mailcow-ports",
    "mailcow's ports are open to the internet",
    "high",
    facts.ports === "open" ? "pass" : "fail",
    facts.ports === "open"
      ? "Docker publishes them on every address of the server."
      : facts.ports === "mixed"
        ? "Only some of them are."
        : "They answer only on the server itself.",
    facts.ports === "open" ? {} : { remediation: `Run \`${provision}\` to finish the setup.` },
  );
  return [containers, password, ports];
}

/** Mail servers of large providers, asked only for a connection. */
const OTHER_MAIL_SERVERS = ["gmail-smtp-in.l.google.com", "mx.zoho.com"];

/** Whether the server reaches other mail servers on port 25: a warning, since receiving works. */
async function outgoingCheck(remote: RemoteExec, remediation: string): Promise<CheckResult> {
  const id = "mail-outgoing-port-25";
  const title = "The server reaches other mail servers (outgoing port 25)";
  const script = OTHER_MAIL_SERVERS.map(
    (host) => `timeout 8 bash -c 'exec 3<>/dev/tcp/${host}/25 && head -c 3 <&3' 2>/dev/null`,
  ).join(" | grep 220 || ");
  const result = await remote
    .run(`${script} | grep 220`, { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (result?.exitCode === 0 && result.stdout.includes("220")) {
    return checkResult(id, title, "medium", "pass", "Another mail server answered on port 25.");
  }
  return checkResult(
    id,
    title,
    "medium",
    "warn",
    result === undefined
      ? "OpsCrew could not test it on the server."
      : "No other mail server answered on port 25. The server receives mail, but can't send any to other mail servers.",
    { remediation },
  );
}

/** Verifies a mail server; a pass records nothing but its web address in the plan. */
export async function verifyMailServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  mail: MailServer,
  options: RunVerifyOptions & {
    /** ` --env <name>` for the commands it names. */
    flag: string;
  },
): Promise<VerifyResult> {
  const { flag } = options;
  if (plan.deployment.lastApplyAt === undefined || plan.deployment.destroyedAt !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The mail server isn't set up yet, so there is nothing to verify.",
      { hint: `Run \`opscrew provision${flag}\` first.` },
    );
  }
  const server = await serverAddress(deps, plan);
  for (const address of [server?.ipv4, server?.ipv6]) {
    if (plan.target.provider === "own" && address !== undefined) {
      deps.redactor.addName(address, "server-address");
    }
  }
  const outgoing = outgoingMailText(plan.target, mail.hostname);
  const onServer: CheckResult[] = [];
  let facts: MailcowFacts | undefined;
  let sending: CheckResult | undefined;
  try {
    const shell = await deployMailShell(
      deps,
      plan,
      options.remote === undefined ? {} : { remote: options.remote },
    );
    if (shell === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "OpsCrew has no login to the server on this computer.",
        {
          hint: "Run the command on the computer that ran `opscrew provision`, or bring its secrets here with `opscrew secrets restore`.",
        },
      );
    }
    facts = await readMailcow(deps, shell, plan, mail);
    onServer.push(...mailcowChecks(facts, flag));
    if (await savedPasswordChanged(deps, shell, plan, mail, facts)) {
      onServer.push(
        checkResult(
          "mailcow-saved-password",
          "OpsCrew's copy of the admin password is current",
          "low",
          "warn",
          savedPasswordText(deps.paths),
        ),
      );
    }
    sending = await outgoingCheck(shell.remote, outgoing.port25.text);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    onServer.push(
      checkResult(
        "mailcow-containers",
        "mailcow's containers are healthy",
        "critical",
        "fail",
        `OpsCrew could not read mailcow on the server. ${errorText(error)}`,
      ),
    );
  }
  const mailResolver = options.mailResolver ?? defaultMailDnsResolver;
  const checks = [
    ...onServer,
    ...(await recordChecks({
      mail,
      server,
      dkim: facts?.dkim,
      managed: plan.dns.provider === "cloudflare",
      again: flag,
      resolver: options.resolver ?? defaultDnsResolver,
      mailResolver,
    })),
    await reverseDnsCheck(mail, server, mailResolver, outgoing.reverseDns),
    ...(await certificateChecks(
      mail,
      options.tlsConnect ?? defaultTlsConnect,
      deps.clock.now(),
      options.timeoutMs ?? 10_000,
    )),
    ...(sending === undefined ? [] : [sending]),
  ];
  const say = (text: string) => deps.redactor.redact(text);
  reportChecks(deps.reporter, checks, say);
  const passed = checks.every((check) => check.status !== "fail");
  const summary = summarizeChecks(checks);
  const url = `https://${mail.hostname}`;
  let current = plan;
  if (passed) {
    current = { ...plan, deployment: { ...plan.deployment, url } };
    await writePlanIfChanged(deps, current);
    deps.reporter.success(`The mail server at ${url} is live (${summary}).`);
  } else {
    deps.reporter.error(
      `Verification found problems (${summary}). Fix them and run \`opscrew verify${flag}\` again.`,
    );
  }
  await deps.state.markPhase("verify", passed ? "ok" : "failed", say(summary));
  return { checks, passed, url, plan: current };
}
