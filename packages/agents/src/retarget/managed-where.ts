/** Where an app's visitors are during a move to a cloud (feature 104): by its records, or by DNS. */
import { resolveCname } from "node:dns/promises";
import { normalizeHostName } from "@opscrew/core";
import { ADDRESS_TYPES, zoneHolds } from "../shared/managed-dns";
import { cloudSides } from "./managed-rest";
import { type CloudSide, cloudOutputs, cloudZone, phasesOf, readMoveRecord } from "./managed-side";
import { withoutNewer } from "./managed-turn";
import type { MoveBase } from "./session";
import { systemResolve } from "./switch";
import type { RetargetServices } from "./types";

/** The old side's addresses, as far as OpsCrew knows them. */
export const oldAddresses = ({ servers }: Pick<MoveBase, "servers">): string[] =>
  [servers.from?.ipv4, servers.from?.ipv6].filter((ip) => ip !== undefined);

/**
 * Whether the domain's records at Cloudflare send visitors to the cloud: a write whose answer was
 * lost may have reached it. Without records there, or before a first attempt, none was written.
 */
export async function sentAlready(side: CloudSide): Promise<boolean> {
  const { held = [], before } = await readMoveRecord(side);
  const visits = held.filter(({ type }) => ADDRESS_TYPES.has(type));
  if (before === undefined || visits.length === 0) return false;
  const zone = await cloudZone(side);
  if (zone === undefined) return false;
  return (await Promise.all(visits.map((record) => zoneHolds(zone, record)))).every(Boolean);
}

/** Whether `domain`, whose addresses are `now`, leads to a cloud's `endpoint` or `staticIp`. */
export async function leadsToCloud(
  { resolve = systemResolve, resolveCname: cname = resolveCname }: RetargetServices,
  { endpoint, staticIp }: { endpoint: string; staticIp: unknown },
  domain: string,
  now: readonly string[],
): Promise<boolean> {
  const host = new URL(endpoint.includes("://") ? endpoint : `http://${endpoint}`).hostname;
  const names = (await cname(domain).catch((): string[] => [])).map(normalizeHostName);
  const theirs = [host, String(staticIp), ...(await resolve(host).catch((): string[] => []))];
  return names.includes(normalizeHostName(host)) || now.some((ip) => theirs.includes(ip));
}

/** Where `domain` leads from this computer: `hidden` when its addresses are neither side's. */
export async function whereLeads(
  side: CloudSide,
  domain: string,
): Promise<"old" | "cloud" | "hidden" | "nowhere"> {
  const { resolve = systemResolve } = side.base.services;
  const now = await resolve(domain).catch((): string[] => []);
  const old = oldAddresses(side.base);
  if (now.some((ip) => old.includes(ip))) return "old";
  if (now.length === 0) return "nowhere";
  const outputs = await cloudOutputs(side);
  const endpoint = phasesOf(side).endpoint(outputs);
  if (endpoint === undefined) return "hidden";
  const at = { endpoint, staticIp: outputs.static_ip };
  return (await leadsToCloud(side.base.services, at, domain, now)) ? "cloud" : "hidden";
}

/**
 * Where the visitors are: by the domain's records at Cloudflare, else by where the domain leads.
 * `unknown`, with the `error` if there was one, when neither says it. An app without a domain has its
 * visitors at the old side until the user says otherwise.
 */
export async function visitorsAt(
  side: CloudSide,
): Promise<{ at: "old" | "cloud" | "unknown"; error?: unknown }> {
  const { domain } = side.plan.dns;
  try {
    if ((await cloudZone(side)) !== undefined) {
      return { at: (await sentAlready(side)) ? "cloud" : "old" };
    }
    if (domain === undefined) return { at: "old" };
    const at = await whereLeads(side, domain);
    return { at: at === "old" || at === "cloud" ? at : "unknown" };
  } catch (error) {
    return { at: "unknown", error };
  }
}

/**
 * {@link visitorsAt}, noted. Only the domain's records at Cloudflare, which OpsCrew wrote or didn't,
 * prove that nobody was at the cloud, so that nothing newer is there. A lookup from this computer
 * doesn't: with the user's own DNS it may still give what visitors no longer get.
 */
export async function noteVisitors(side: CloudSide): ReturnType<typeof visitorsAt> {
  const seen = await visitorsAt(side);
  const { note, read } = cloudSides(side);
  if (seen.at === "cloud") await note({ visitors: "to", newest: "to" });
  if (seen.at === "old" && side.plan.dns.provider === "cloudflare") {
    // What the app there wrote on its own, before or after, stays newer.
    const { newest, visitors } = await read();
    const attempt = visitors !== "from";
    await note({
      visitors: "from",
      ...(attempt ? { newest: withoutNewer(newest, "to") } : {}),
    });
  }
  return seen;
}
