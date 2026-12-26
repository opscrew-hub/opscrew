/** Where an app's visitors are during a move from a cloud (feature 104): by its records, or by DNS. */
import { managedCloudflareZone } from "../provision/managed-dns";
import { type ManagedDnsRecord, type ManagedDnsZone, zoneHolds } from "../shared/managed-dns";
import { type BackSide, newWords } from "./managed-back-side";
import { backSides, placeAtCloud } from "./managed-back-turn";
import { readMoveRecord } from "./managed-side";
import { withoutNewer } from "./managed-turn";
import { leadsToCloud } from "./managed-where";
import type { MoveServers } from "./servers";
import { newServer } from "./session";
import { sideAaaa, systemResolve } from "./switch";
import { managedDns } from "./texts";

/** The app's Cloudflare zone; `undefined` with the DNS elsewhere. */
export const serverZone = ({
  base,
  fresh,
}: Pick<BackSide, "base" | "fresh">): Promise<ManagedDnsZone | undefined> =>
  managedCloudflareZone(fresh, base.plan, base.services);

/** The records that lead the domain to the new server, as its design has them. */
export function visitorRecords(
  { base }: Pick<BackSide, "base">,
  { ipv4, ipv6 }: NonNullable<MoveServers["next"]> = newServer(base),
): ManagedDnsRecord[] {
  const { plan } = base;
  const { domain, proxied, www } = plan.dns;
  if (domain === undefined) return [];
  const at = { name: domain, proxied, purpose: `leads visitors to ${newWords({ base })}` };
  return [
    { ...at, type: "A", content: ipv4 },
    ...(ipv6 !== undefined && sideAaaa(base, "new")
      ? [{ ...at, type: "AAAA" as const, content: ipv6 }]
      : []),
    ...(www ? [{ ...at, type: "CNAME" as const, name: `www.${domain}`, content: domain }] : []),
  ];
}

/**
 * Whether the domain's records at Cloudflare send visitors to the new server: a write whose answer
 * was lost may have reached it. Before a first attempt none was written.
 */
export async function sentAlready(move: BackSide): Promise<boolean> {
  if ((await readMoveRecord(move)).before === undefined) return false;
  const zone = await serverZone(move);
  if (zone === undefined) return false;
  const held = await Promise.all(visitorRecords(move).map((record) => zoneHolds(zone, record)));
  return held.every(Boolean);
}

/** Where `domain` leads from this computer: `hidden` when its addresses are neither side's. */
export async function whereLeads(
  side: BackSide,
  domain: string,
): Promise<"cloud" | "server" | "hidden" | "nowhere"> {
  const { services, servers } = side.base;
  const now = await (services.resolve ?? systemResolve)(domain).catch((): string[] => []);
  if (now.length === 0) return "nowhere";
  const { ipv4, ipv6 } = servers.next ?? {};
  if (now.some((ip) => ip === ipv4 || ip === ipv6)) return "server";
  const at = await placeAtCloud(side);
  if (at === undefined) return "hidden";
  return (await leadsToCloud(services, at, domain, now)) ? "cloud" : "hidden";
}

/**
 * Where the visitors are: by the domain's records at Cloudflare, else by where the domain leads.
 * `unknown`, with the `error` if there was one, when neither says it. An app without a domain has its
 * visitors at the cloud until the user says otherwise.
 */
export async function visitorsAt(
  side: BackSide,
): Promise<{ at: "cloud" | "server" | "unknown"; error?: unknown }> {
  const { plan } = side.base;
  const { domain } = plan.dns;
  try {
    if (managedDns(plan)) return { at: (await sentAlready(side)) ? "server" : "cloud" };
    if (domain === undefined) return { at: "cloud" };
    const at = await whereLeads(side, domain);
    return { at: at === "cloud" || at === "server" ? at : "unknown" };
  } catch (error) {
    return { at: "unknown", error };
  }
}

/**
 * {@link visitorsAt}, noted. Only the domain's records at Cloudflare prove that nobody was at the
 * server, so that nothing newer is there. A lookup from this computer doesn't: with the user's own DNS
 * it may still give what visitors no longer get.
 */
export async function noteVisitors(side: BackSide): ReturnType<typeof visitorsAt> {
  const seen = await visitorsAt(side);
  const { note, read } = backSides(side);
  if (seen.at === "server") await note({ visitors: "to", newest: "to" });
  if (seen.at === "cloud" && managedDns(side.base.plan)) {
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
