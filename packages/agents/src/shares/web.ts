/**
 * Which addresses reach the web ports of a server OpsCrew created whose first app has no website
 * (spec 108): `target.sharedWeb: cloudflare` in the first app's plan while the other apps'
 * websites there are behind Cloudflare's proxy, read from their records as `target.sharedPorts` is.
 */
import type { AppRecord } from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import { sharesWebFromCloudflare, webPortsOpenTo } from "@opscrew/iac-templates";
import { type DeployPlan, isCloudTarget, type SharedWeb } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { servesWeb } from "./first-app";
import type { OtherApps } from "./guard";
import { servingOfRecord } from "./serving";

/** The websites among `records`, by whether they are behind Cloudflare's proxy. */
function websitesOf(records: readonly AppRecord[]): { proxied: string[]; direct: string[] } {
  const proxied: string[] = [];
  const direct: string[] = [];
  for (const record of records) {
    const serving = servingOfRecord(record);
    if (serving?.why === "web") (serving.proxied ? proxied : direct).push(record.app);
  }
  return { proxied, direct };
}

/** The apps among `records` whose website is behind Cloudflare's proxy, by name. */
export function proxiedWebsites(records: readonly AppRecord[]): string[] {
  return websitesOf(records).proxied;
}

/**
 * What the first app's `target.sharedWeb` should be beside `records`, for a first app without a
 * website: `cloudflare` while every website there is behind Cloudflare's proxy, else nothing.
 */
export function sharedWebOf(records: readonly AppRecord[]): SharedWeb | undefined {
  const { proxied, direct } = websitesOf(records);
  return proxied.length > 0 && direct.length === 0 ? "cloudflare" : undefined;
}

/** How a first app's plan disagrees with the websites there ({@link sharedWebProblem}). */
export interface SharedWebProblem {
  /** `missing`: the plan opens the web ports to all; `stale`: it holds them to Cloudflare. */
  kind: "missing" | "stale";
  /** The websites it disagrees with. */
  apps: string[];
}

/**
 * How `target.sharedWeb` of the first app's `plan` disagrees with the websites `records` name
 * (spec FR-10806); `undefined` when it doesn't, when no website is there, and for a first app with
 * a website, whose own serving decides.
 */
export function sharedWebProblem(
  plan: Pick<DeployPlan, "target" | "app" | "gameServer">,
  records: readonly AppRecord[],
): SharedWebProblem | undefined {
  if (servesWeb(plan)) return undefined;
  const { proxied, direct } = websitesOf(records);
  if (sharesWebFromCloudflare(plan)) {
    return direct.length > 0 ? { kind: "stale", apps: direct } : undefined;
  }
  return proxied.length > 0 && direct.length === 0 ? { kind: "missing", apps: proxied } : undefined;
}

/**
 * The websites among `records`, by name, that the web ports' sources in the first app's `plan`
 * don't fit: they shut its visitors out, or let everyone past Cloudflare's proxy to it. A change to
 * those sources breaks no app there while it names none.
 */
export function webSourcesMisfit(plan: DeployPlan, records: readonly AppRecord[]): string[] {
  const { proxied, direct } = websitesOf(records);
  const openTo = webPortsOpenTo(plan);
  if (openTo === "any") return proxied;
  return openTo === "cloudflare" ? direct : [...proxied, ...direct];
}

/**
 * The first app's `target.sharedWeb` for its design (spec FR-10804), from what its look at the
 * server `found`. When the server can't be looked at the value `before` had stays, or none is
 * written, and design says which; it stays too while a record there can't be read and no readable
 * one decides.
 */
export function firstAppSharedWeb(
  deps: Pick<PhaseDeps, "reporter">,
  before: DeployPlan,
  found: OtherApps,
): SharedWeb | undefined {
  const last = isCloudTarget(before.target) ? before.target.sharedWeb : undefined;
  const keeps = `the plan keeps target.sharedWeb: ${last}, as before: ports 80 and 443 stay open to Cloudflare's addresses only`;
  if (!found.reached) {
    const written =
      last === undefined
        ? "the plan has no target.sharedWeb: its firewall lets everyone reach ports 80 and 443, also past Cloudflare's proxy if a website there is behind it"
        : keeps;
    deps.reporter.warn(
      `OpsCrew couldn't look at the server for the other apps' websites (${found.reason}), so ${written}. Run \`opscrew design\` again once the server can be reached.`,
    );
    return last;
  }
  const { proxied, direct } = websitesOf(found.apps);
  if (proxied.length + direct.length > 0) return sharedWebOf(found.apps);
  if (last === undefined || found.unreadable.length === 0) return undefined;
  deps.reporter.warn(
    `OpsCrew can't read the record of ${listText(found.unreadable.map((app) => `"${app}"`))} on the server (written by a newer OpsCrew, or damaged), so ${keeps}.`,
  );
  return last;
}
