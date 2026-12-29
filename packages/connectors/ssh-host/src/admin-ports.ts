/**
 * The `admin-ports` step (feature 120, D5): the admin pages of a game that runs without Docker,
 * opened to the devices granted them. The game listens on the host itself, where the network's
 * filter (`network-filter`) doesn't reach, so each device gets one ufw rule: in on the app's
 * WireGuard interface, from the device's own address, to the server's private address and the
 * page's TCP port. ufw's default deny keeps the port closed to everyone else, so the plan is
 * blocked unless ufw is on, denies incoming traffic and has no rule that lets others in.
 *
 * The rules are OpsCrew's by their comment and interface: the step adds the missing ones and
 * removes the others of its own, never one of the user's.
 */
import { listText, upperFirst } from "@opscrew/core";
import { z } from "zod";
import { UFW_ADMIN_EDGE_COMMENT_PREFIX, UFW_ADMIN_PAGE_COMMENT } from "./constants";
import type { HostFacts } from "./facts";
import { type HostFindings, hostFindings } from "./findings";
import { NetworkInterfaceSchema } from "./network";
import { type NetworkFilterRule, sortedRules } from "./network-filter";
import { ufwRuleCovers, ufwRuleExposes } from "./parse";
import type { HostFinding } from "./types";

/** The `admin-ports` step's parameters for a removal: every rule of the interface goes. */
export const AdminPortsRemoveParams = z.strictObject({
  interface: NetworkInterfaceSchema,
  remove: z.literal(true),
});

/** Who may open the pages on one interface: `rules` as the network filter's, per page. */
export interface AdminPortsParams {
  interface: string;
  /** The server's private address. */
  address: string;
  rules: readonly NetworkFilterRule[];
}

/** The ufw rules of `params`, sorted, as ufw takes them after `allow`. */
export function adminPortRules(params: AdminPortsParams): string[] {
  return sortedRules(params.rules)
    .flatMap(({ port, sources }) =>
      sources.map(
        (source) =>
          `in on ${params.interface} from ${source} to ${params.address} port ${port} proto tcp`,
      ),
    )
    .sort();
}

/** The admin pages' rules on `iface` that inspection read, sorted, as {@link adminPortRules}. */
export function adminPortRulesOn(facts: HostFacts, iface: string): string[] {
  return facts.firewall.ufwRules
    .filter((rule) => adminPageInterface(rule) === iface)
    .map(({ rule }) => rule.slice("allow ".length))
    .sort();
}

/** The app's WireGuard interface an admin page's rule of OpsCrew's is on; undefined for another rule. */
function adminPageInterface({
  rule,
  comment,
}: HostFacts["firewall"]["ufwRules"][number]): string | undefined {
  if (comment !== UFW_ADMIN_PAGE_COMMENT) return undefined;
  return /^allow in on (wg-opscrew\d+) from /.exec(rule)?.[1];
}

/** True when `rule` is OpsCrew's own edge-bridge rule (scoped to a non-wildcard subnet, never `any`). */
function isAdminEdgeRule({ rule, comment }: HostFacts["firewall"]["ufwRules"][number]): boolean {
  if (typeof comment !== "string" || !comment.startsWith(UFW_ADMIN_EDGE_COMMENT_PREFIX)) {
    return false;
  }
  return /^allow from (?!any\b|0\.0\.0\.0\/0\b|::\/0\b)\S+ to any port \d+ proto tcp$/.test(rule);
}

/** `the admin page dashboard (TCP port 8080)`, for each page of `rules`. */
function pageNames(rules: readonly NetworkFilterRule[]): string {
  return listText(
    rules.flatMap(({ port, page }) =>
      page === undefined ? [] : [`the admin page ${page.name} (TCP port ${port})`],
    ),
  );
}

/**
 * What a plan opens, by name (FR-12003): `Open the admin page dashboard (TCP port 8080) on
 * 10.200.4.1 to the device laptop`, for each page of `rules`; "" without one.
 */
export function pagesOpened(rules: readonly NetworkFilterRule[], address: string): string {
  const opened = rules.flatMap((rule) =>
    rule.page === undefined || rule.page.devices.length === 0
      ? []
      : [
          `open ${pageNames([rule])} on ${address} to the ${rule.page.devices.length === 1 ? "device" : "devices"} ${listText(rule.page.devices)}`,
        ],
  );
  return upperFirst(opened.join("; "));
}

/**
 * `rule` for everyone: without its interface and source, so {@link ufwRuleExposes} says whether its
 * ports are known, whoever it lets in.
 */
function forEveryone(rule: string): string {
  return rule.replace(/ on \S+/, "").replace(/ from \S+/, " from any");
}

/**
 * Why the pages of `params` can't be opened to a device on this server (D6), or `undefined`: ufw
 * must be on, deny incoming traffic, and have no rule but OpsCrew's own for admin pages that covers
 * a page's port, whoever it lets in, or whose ports OpsCrew can't read. A rule on `lo` lets in only
 * the server itself. Without a page to open nothing is needed.
 *
 * On a server OpsCrew created the login can't read whether ufw is on: there only the step's script
 * checks that, before it changes anything.
 */
export function adminPortsBlocker(
  facts: HostFacts,
  params: AdminPortsParams,
  findings: HostFindings,
): HostFinding | undefined {
  const rules = params.rules.filter(({ sources }) => sources.length > 0);
  return rules.length === 0 ? undefined : pagesExposed(facts, rules, findings);
}

/**
 * Why others may still open `page` once `command` took a device's access away, or `undefined`: the
 * same conditions as {@link adminPortsBlocker}'s, for the user to read; they stop nothing.
 */
export function adminPageExposed(
  facts: HostFacts,
  page: { name: string; port: number },
  command: string,
): HostFinding | undefined {
  const rule = { port: page.port, sources: [], page: { name: page.name, devices: [] } };
  const finding = pagesExposed(facts, [rule], hostFindings(command));
  if (finding === undefined) return undefined;
  // The access is gone already, so there is nothing to run again.
  return { ...finding, hint: finding.hint.replace(`, then run ${command} again`, "") };
}

function pagesExposed(
  facts: HostFacts,
  rules: readonly NetworkFilterRule[],
  findings: HostFindings,
): HostFinding | undefined {
  const pages = pageNames(rules);
  const { ufw, ufwRules, ufwDefaults, ufwIpv6 } = facts.firewall;
  if (facts.network === null) return findings.adminPageUnread(pages);
  if (ufw === "absent" || (ufw === "inactive" && facts.privilege !== "docker")) {
    return findings.adminPageUfwOff(pages, ufw === "absent");
  }
  if (ufwDefaults?.incoming !== "deny" && ufwDefaults?.incoming !== "reject") {
    return findings.adminPageUfwAllows(pages);
  }
  const others = ufwRules
    .filter(
      (rule) =>
        adminPageInterface(rule) === undefined &&
        !isAdminEdgeRule(rule) &&
        !/ in on lo(?: |$)/.test(rule.rule),
    )
    .map(({ rule }) => rule);
  const open = others.filter((rule) =>
    rules.some(({ port }) => ufwRuleCovers(rule, port, "tcp").covers),
  );
  if (open.length > 0) return findings.adminPageOpen(pages, open);
  const unknown = others.filter((rule) =>
    rules.some(({ port }) => ufwRuleExposes(forEveryone(rule), port, "tcp") === "unknown"),
  );
  if (unknown.length > 0) return findings.adminPageRuleUnclear(pages, unknown);
  if (ufwIpv6 === false && facts.addresses.some((one) => one.family === "ipv6" && one.public)) {
    return findings.adminPageOpenOverIpv6(pages);
  }
  return undefined;
}
