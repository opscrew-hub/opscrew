/**
 * How the websites on a server OpsCrew created are served, for an app that joins it or the first
 * app itself (spec 108, FR-10802, FR-10803, FR-10809): they share its firewall and its reverse
 * proxy, so the first website there, or an app with public ports, decides for the ones after it.
 */
import { type AppRecord, takesPartInServing } from "@opscrew/connector-ssh-host";
import { allPublicPortsOf, type DeployPlan } from "@opscrew/plan-schema";
import { servesWeb } from "./first-app";

/** What decides how a website on the server is served ({@link servingThere}). */
export interface ServingThere {
  /** Behind Cloudflare's proxy, or with DNS only. */
  proxied: boolean;
  /** The app that decides it. */
  app: string;
  /**
   * `web`: that app has a website, and every website there is served as it is. `ports`: it has
   * public ports, so its players or callers use the server's own address, which Cloudflare's proxy
   * then couldn't hide.
   */
  why: "web" | "ports";
}

/** What an active app's record on the server decides, or `undefined` when it takes no part. */
export function servingOfRecord(record: AppRecord): ServingThere | undefined {
  if (record.state !== "active" || record.access === null || !takesPartInServing(record)) {
    return undefined;
  }
  return {
    proxied: record.access === "web-filter",
    app: record.app,
    why: record.web === false ? "ports" : "web",
  };
}

/**
 * How a website of the app `self` on the server of the first app (`first`) has to be served: as
 * the first app when it serves the web or has public ports, else as the other apps `records` name.
 * `undefined` when nothing there decides it, so it is served as on a server of its own.
 */
export function servingThere(
  first: DeployPlan,
  records: readonly AppRecord[],
  self?: string,
): ServingThere | undefined {
  const app = first.app.name;
  if (servesWeb(first)) return { proxied: first.dns.proxied, app, why: "web" };
  if (allPublicPortsOf(first).length > 0) return { proxied: false, app, why: "ports" };
  return servingAmong(records, self);
}

/**
 * {@link servingThere} from the records alone, a website's before an app's with public ports. A
 * record with no hostname that doesn't say whether its app has a website is an older OpsCrew's: a
 * bot's, or a site's without a domain, beside which the host plan takes no other website and says
 * what to do. So it is never named as a website here.
 */
export function servingAmong(
  records: readonly AppRecord[],
  self?: string,
): ServingThere | undefined {
  const found = records
    .filter((record) => record.app !== self)
    .flatMap((record): ServingThere[] => {
      const there = servingOfRecord(record);
      if (there === undefined) return [];
      if (there.why === "ports" || record.hostnames.length > 0) return [there];
      return (record.publicPorts?.length ?? 0) > 0 ? [{ ...there, why: "ports" }] : [];
    });
  return found.find((there) => there.why === "web") ?? found[0];
}
