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
import { UFW_ADMIN_PAGE_COMMENT } from "./constants";
import type { HostFacts } from "./facts";
import type { HostFindings } from "./findings";
import { NetworkInterfaceSchema, networkRange } from "./network";
import { type NetworkFilterRule, sortedRules } from "./network-filter";
import { networkHolds, ufwRuleExposes } from "./parse";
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
    .filter((rule) => isAdminPortRule(rule, iface))
    .map(({ rule }) => rule.slice("allow ".length))
    .sort();
}

function isAdminPortRule(
  { rule, comment }: HostFacts["firewall"]["ufwRules"][number],
  iface: string,
): boolean {
  return comment === UFW_ADMIN_PAGE_COMMENT && rule.startsWith(`allow in on ${iface} from `);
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
 * `rule` as it reads for the other devices of the private network: its interface and the network's
 * addresses count as everyone's, so {@link ufwRuleExposes} says whether it lets them in.
 */
function forTheNetwork(rule: string, params: AdminPortsParams): string {
  const range = networkRange(params.address);
  const [base = ""] = range.split("/");
  return rule
    .replace(` on ${params.interface}`, " on network")
    .replace(/ from (\d+\.\d+\.\d+\.\d+(?:\/\d+)?)/, (all, source: string) => {
      const [start = ""] = source.split("/");
      return networkHolds(range, start) || (source.includes("/") && networkHolds(source, base))
        ? " from any"
        : all;
    });
}

/**
 * Why the pages of `params` can't be opened to a device on this server (D6), or `undefined`: ufw
 * must be on, deny incoming traffic, and have no rule that lets others reach a page's port, or that
 * OpsCrew can't read. Without a page to open nothing is needed.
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
  if (rules.length === 0) return undefined;
  const pages = pageNames(rules);
  const { ufw, ufwRules, ufwDefaults, ufwIpv6 } = facts.firewall;
  if (facts.network === null) return findings.adminPageUnread(pages);
  if (ufw === "absent" || (ufw === "inactive" && facts.privilege !== "docker")) {
    return findings.adminPageUfwOff(pages, ufw === "absent");
  }
  if (ufwDefaults?.incoming !== "deny" && ufwDefaults?.incoming !== "reject") {
    return findings.adminPageUfwAllows(pages);
  }
  const others = ufwRules.filter((rule) => !isAdminPortRule(rule, params.interface));
  const exposed = (result: "open" | "unknown") =>
    others
      .filter(({ rule }) =>
        rules.some(
          ({ port }) =>
            ufwRuleExposes(rule, port, "tcp", facts.wireguardInterfaces) === result ||
            ufwRuleExposes(forTheNetwork(rule, params), port, "tcp") === result,
        ),
      )
      .map(({ rule }) => rule);
  const open = exposed("open");
  if (open.length > 0) return findings.adminPageOpen(pages, open);
  const unknown = exposed("unknown");
  if (unknown.length > 0) return findings.adminPageRuleUnclear(pages, unknown);
  if (ufwIpv6 === false && facts.addresses.some((one) => one.family === "ipv6" && one.public)) {
    return findings.adminPageOpenOverIpv6(pages);
  }
  return undefined;
}
