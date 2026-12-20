/**
 * The public ports of the other apps on a server OpsCrew created, which the first app's plan lists
 * as `target.sharedPorts` so the server's cloud firewall and its own open them (feature 094, plan.md
 * D5 and Q3, spec FR-9426): read from the apps' records, which only the first app's design turns
 * into the plan.
 */
import type { AppRecord } from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import {
  allPublicPortsOf,
  type DeployPlan,
  isCloudTarget,
  type SharedPort,
  SharedPortSchema,
} from "@opscrew/plan-schema";
import { type OtherAppsDeps, type OtherAppsServices, otherAppsOnServer } from "./guard";

/**
 * The public ports of every active app among `records` (native games and Docker apps alike, plan.md
 * Q8), as `target.sharedPorts` lists them: each port and protocol once, sorted by port, then
 * protocol, without the first app's own public ports (`first`, its plan).
 */
export function sharedPortsOf(
  records: readonly AppRecord[],
  first: Pick<DeployPlan, "app" | "companions">,
): SharedPort[] {
  const own = new Set(allPublicPortsOf(first).map((entry) => `${entry.port}/${entry.protocol}`));
  return sortedOnce(
    records
      .filter((record) => record.state === "active")
      .flatMap((record) =>
        (record.publicPorts ?? [])
          .filter((rule) => !own.has(rule))
          .map((rule) => {
            const [port, protocol] = rule.split("/");
            return SharedPortSchema.parse({ app: record.app, port: Number(port), protocol });
          }),
      ),
  );
}

/** `entries` sorted by port, protocol and app, each port and protocol once. */
function sortedOnce(entries: readonly SharedPort[]): SharedPort[] {
  const sorted = [...entries].sort(
    (a, b) =>
      a.port - b.port ||
      a.protocol.localeCompare(b.protocol) ||
      (a.app < b.app ? -1 : a.app > b.app ? 1 : 0),
  );
  return sorted.filter(
    (entry, index) =>
      index === 0 ||
      entry.port !== sorted[index - 1]?.port ||
      entry.protocol !== sorted[index - 1]?.protocol,
  );
}

/** `2466/udp and 2467/udp of "world2"`: the ports listed for each app. */
function portsWords(entries: readonly SharedPort[]): string {
  const apps = [...new Set(entries.map((entry) => entry.app))];
  return listText(
    apps.map((app) => {
      const ports = entries.filter((entry) => entry.app === app);
      return `${listText(ports.map((entry) => `${entry.port}/${entry.protocol}`))} of "${app}"`;
    }),
  );
}

/**
 * The first app's `target.sharedPorts` (spec FR-9426), for its design: the other apps' public
 * ports from their records on its server (`plan`, its plan as provisioned, `deps.paths` its paths),
 * read as {@link otherAppsOnServer} reads them. When the server can't be looked at, the ports
 * `plan` listed before stay, and design says so; so do the ones listed before of an app whose record
 * OpsCrew can't read. Empty for a plan never provisioned, or on another kind of target.
 */
export async function firstAppSharedPorts(
  deps: OtherAppsDeps,
  plan: DeployPlan,
  options: { services?: OtherAppsServices } = {},
): Promise<SharedPort[]> {
  const before = isCloudTarget(plan.target) ? (plan.target.sharedPorts ?? []) : [];
  const found = await otherAppsOnServer(deps, plan, options);
  if (!found.reached) {
    deps.reporter.warn(
      `OpsCrew couldn't look at the server for other apps (${found.reason}), so the plan ${before.length === 0 ? "lists no other app's public ports, as before" : `keeps the other apps' public ports it listed before: ${portsWords(before)}`}. An app added to the server or removed since then isn't counted: run \`opscrew design\` again once the server can be reached.`,
    );
    return [...before];
  }
  const unread = before.filter((entry) => found.unreadable.includes(entry.app));
  if (unread.length > 0) {
    deps.reporter.warn(
      `OpsCrew can't read the record of ${listText([...new Set(unread.map((entry) => `"${entry.app}"`))])} on the server (written by a newer OpsCrew, or damaged), so the plan keeps the public ports it listed before for it: ${portsWords(unread)}.`,
    );
  }
  return sortedOnce([...sharedPortsOf(found.apps, plan), ...unread]);
}
