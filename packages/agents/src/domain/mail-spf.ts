/**
 * What an SPF record says of a mail server (feature 103, FR-10308): whether it lets the server
 * send, and the record with the server's addresses added. `ip4:` and `ip6:` cost none of SPF's ten
 * lookups, and hold wherever the domain's MX record leads.
 */
import { BlockList } from "node:net";
import { normalizeHostName } from "@opscrew/core";

/** The mail server as an SPF record can name it. */
export interface SpfServer {
  hostname: string;
  domain: string;
  /** Its public addresses; none when this computer doesn't know them. */
  address?: { ipv4: string; ipv6?: string } | undefined;
}

/** `unknown`: the record leads elsewhere (`include:`, `a`, …), where the server may be named. */
export type SpfAnswer = "yes" | "no" | "unknown";

/** True for a TXT record's text that is an SPF record. */
export const isSpf = (text: string) => /^v=spf1(\s|$)/i.test(text);

const termsOf = (text: string) => text.trim().split(/\s+/).slice(1);

/** True when the network `range` (`203.0.113.0/24`) holds `ip`. */
function holds(range: string, ip: string): boolean {
  const [network = "", prefix] = range.split("/");
  const family = ip.includes(":") ? "ipv6" : "ipv4";
  try {
    const list = new BlockList();
    list.addSubnet(
      network,
      prefix === undefined ? (family === "ipv6" ? 128 : 32) : Number(prefix),
      family,
    );
    return list.check(ip, family);
  } catch {
    return false;
  }
}

/** What the record says of the one address `ip`; `undefined` for one that isn't known. */
function answerFor(
  terms: readonly string[],
  server: SpfServer,
  ip: string | undefined,
  mx: boolean,
): SpfAnswer {
  let elsewhere = false;
  for (const term of terms) {
    const [, sign = "", rest = ""] = /^([-+~?]?)(.*)$/.exec(term) ?? [];
    const allowed = sign === "" || sign === "+";
    const [, name = "", value] = /^([a-z0-9]+)(?:[:/=](.*))?$/i.exec(rest) ?? [];
    const host = normalizeHostName((value ?? "").split("/")[0] ?? "");
    let names = false;
    switch (name.toLowerCase()) {
      case "all":
        return allowed ? "yes" : elsewhere ? "unknown" : "no";
      case "ip4":
      case "ip6":
        if (ip === undefined) elsewhere = true;
        else names = (name.toLowerCase() === "ip6") === ip.includes(":") && holds(value ?? "", ip);
        break;
      case "mx":
        if (/^mx:/i.test(rest) && host !== normalizeHostName(server.domain)) elsewhere = true;
        else names = mx;
        break;
      case "a":
        if (/^a:/i.test(rest) && host === normalizeHostName(server.hostname)) names = true;
        else elsewhere = true;
        break;
      case "include":
      case "exists":
      case "ptr":
      case "redirect":
        elsewhere = true;
        break;
    }
    if (names) return allowed ? "yes" : "no";
  }
  return elsewhere ? "unknown" : "no";
}

const addressesOf = (server: SpfServer): (string | undefined)[] =>
  server.address === undefined
    ? [undefined]
    : [server.address.ipv4, ...(server.address.ipv6 === undefined ? [] : [server.address.ipv6])];

/**
 * Whether the SPF record `text` lets `server` send, from each of its addresses. `mx`: the domain's
 * MX record names the server, so the record's `mx` does too.
 */
export function spfAnswer(text: string, server: SpfServer, mx: boolean): SpfAnswer {
  const answers = addressesOf(server).map((ip) => answerFor(termsOf(text), server, ip, mx));
  return answers.includes("no") ? "no" : answers.includes("unknown") ? "unknown" : "yes";
}

/** The parts of the SPF record `text` that name `server`, as the record has them. */
export function spfPartsNaming(text: string, server: SpfServer): string[] {
  return termsOf(text).filter(
    (term) =>
      !/^[-+~?]?all$/i.test(term) &&
      addressesOf(server).some((ip) => answerFor([term], server, ip, true) === "yes"),
  );
}

/** What names `server` in an SPF record: its addresses, or its name while they aren't known. */
export function spfPartsOf(server: SpfServer): string[] {
  return addressesOf(server).map((ip) =>
    ip === undefined ? `a:${server.hostname}` : `${ip.includes(":") ? "ip6" : "ip4"}:${ip}`,
  );
}

/** `text` without the parts `parts`. */
export function withoutSpfParts(text: string, parts: readonly string[]): string {
  const terms = termsOf(text);
  const kept = terms.filter((term) => !parts.includes(term));
  return kept.length === terms.length ? text : ["v=spf1", ...kept].join(" ");
}

/**
 * `text` with what names `server` where the record doesn't already, and without the parts OpsCrew
 * added earlier (`own`) that name it no more: its address changed.
 */
export function spfWithServer(text: string, server: SpfServer, own: readonly string[]): string {
  const parts = spfPartsOf(server);
  const current = withoutSpfParts(
    text,
    own.filter((part) => !parts.includes(part)),
  );
  const missing = parts.filter(
    (_part, at) => answerFor(termsOf(current), server, addressesOf(server)[at], true) !== "yes",
  );
  return missing.length === 0
    ? current
    : current.replace(/^v=spf1/i, ["v=spf1", ...missing].join(" "));
}
