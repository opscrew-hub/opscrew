/**
 * The first app's design beside the other apps on the server OpsCrew created for it: their public
 * ports (`target.sharedPorts`, feature 094), whether the web ports accept only Cloudflare's
 * addresses for their websites (`target.sharedWeb`, spec 108 FR-10804), and a website of its own
 * held to how theirs are served (FR-10809). One look at the server answers all three.
 */
import { listText } from "@opscrew/core";
import { EDGE_PROXIES, edgeProxy, sharesWebFromCloudflare } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  isCloudTarget,
  type Requirements,
  releasedByUser,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServerEdge } from "../provision/origin-tls";
import { servesWeb } from "../shares/first-app";
import { type OtherApps, type OtherAppsServices, otherAppsOnServer } from "../shares/guard";
import { firstAppSharedPorts } from "../shares/ports";
import { servingAmong } from "../shares/serving";
import { firstAppSharedWeb, proxiedWebsites } from "../shares/web";
import { requireAloneOnServer } from "./no-runner";
import { besidePortsText, requireSharedServing } from "./own";

/** What {@link besideOtherApps} needs of the design around it. */
export interface BesideOtherAppsInput {
  /** The plan as it was before this design. */
  previous: DeployPlan | undefined;
  requirements: Pick<Requirements, "dnsProvider" | "domain">;
  /** This design's environment flags, for the commands it names. */
  flags: string;
  services?: OtherAppsServices;
}

/**
 * `plan`, the first app's on a server OpsCrew created for it, as the other apps' records there ask
 * for it, and the lines that say so: their public ports in `target.sharedPorts`, `target.sharedWeb`
 * while their websites are behind Cloudflare's proxy and this app has none, and for an app that
 * gets a website now, their way of serving and their reverse proxy. When the server can't be looked
 * at, what `previous` listed stays and design says so. On any other target, `plan` itself.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the app and the port when one is also `plan`'s
 * own, when its website can't be served as theirs are, or when `plan` has no runner and must be alone
 * there; before anything is written.
 */
export async function besideOtherApps(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: BesideOtherAppsInput,
): Promise<{ plan: DeployPlan; lines: string[] }> {
  const { previous } = input;
  if (previous === undefined || !isCloudTarget(plan.target)) return { plan, lines: [] };
  const services = input.services ?? {};
  const found = await otherAppsOnServer(deps, previous, { services });
  if (found.reached) {
    requireAloneOnServer(plan, [...found.apps.map((app) => app.app), ...found.unreadable]);
  } else if (releasedByUser(plan)) {
    deps.reporter.warn(
      `OpsCrew couldn't look at the server for other apps (${found.reason}), and with environment.runner "none" this app must be alone there. Run \`opscrew design${input.flags}\` again once the server can be reached.`,
    );
  }
  const served =
    servesWeb(plan) && !servesWeb(previous)
      ? await firstOwnWebsite(deps, plan, { ...input, previous }, found)
      : { plan, lines: [] };
  const sharedPorts = await firstAppSharedPorts(deps, previous, {
    found,
    designed: served.plan,
    again: `opscrew design${input.flags}`,
  });
  const sharedWeb = servesWeb(plan) ? undefined : firstAppSharedWeb(deps, previous, found);
  if (sharedPorts.length === 0 && sharedWeb === undefined) return served;
  const target = {
    ...served.plan.target,
    ...(sharedPorts.length === 0 ? {} : { sharedPorts }),
    ...(sharedWeb === undefined ? {} : { sharedWeb }),
  } as DeployPlan["target"];
  const sites = found.reached ? proxiedWebsites(found.apps) : [];
  return {
    plan: { ...served.plan, target },
    lines: [
      ...served.lines,
      ...(sharedWeb === undefined || sites.length === 0
        ? []
        : [
            `Ports 80 and 443 accept only Cloudflare's addresses (target.sharedWeb): ${listText(sites.map((app) => `"${app}"`))} on this server ${sites.length === 1 ? "is" : "are"} served behind Cloudflare's proxy.`,
          ]),
    ],
  };
}

/**
 * The first website of an app that had none (spec FR-10809): the other apps there may have
 * websites already, or public ports, and it is held to their way of serving and to the reverse proxy that runs.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `INVALID_INPUT` when they are behind Cloudflare's
 * proxy and this app's domain can't be.
 */
async function firstOwnWebsite(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: BesideOtherAppsInput & { previous: DeployPlan },
  found: OtherApps,
): Promise<{ plan: DeployPlan; lines: string[] }> {
  const { previous, requirements, flags } = input;
  if (!found.reached) {
    const there = sharesWebFromCloudflare(previous)
      ? " Its last plan says the other apps' websites there are behind Cloudflare's proxy (target.sharedWeb)."
      : "";
    deps.reporter.warn(
      `OpsCrew couldn't look at the server for other apps (${found.reason}), so it couldn't check how the websites there are served, which this app's website has to match.${there} Run \`opscrew design${flags}\` again once the server can be reached, before \`opscrew provision\`.`,
    );
    return { plan, lines: [] };
  }
  const there = servingAmong(found.apps);
  if (there === undefined) return { plan, lines: [] };
  const app = `"${there.app}"`;
  const lines: string[] = [];
  let designed = plan;
  if (there.proxied) {
    const only = sharesWebFromCloudflare(previous) ? { onlyFrom: "Cloudflare" } : {};
    requireSharedServing({ first: plan, there: { ...there, ...only } }, requirements, flags);
  }
  if (plan.dns.proxied !== there.proxied) {
    // Without a value of its own, the web ports' sources follow the proxy setting.
    const { httpAllowedFrom: _follows, ...security } = plan.security;
    designed = DeployPlanSchema.parse({
      ...plan,
      dns: { ...plan.dns, proxied: there.proxied },
      security,
    });
    lines.push(
      there.proxied
        ? `This site is served behind Cloudflare's proxy, as ${app} on this server is.`
        : `This site is served with DNS only: ${there.why === "ports" ? besidePortsText(there.app) : `${app} on this server is too, and a server's websites are all served the same way`}.`,
    );
  }
  if (there.why !== "web") return { plan: designed, lines };
  const remote = input.services?.remote;
  const running = (await readServerEdge(deps, previous, remote === undefined ? {} : { remote }))
    ?.proxy;
  if (running === undefined) {
    deps.reporter.warn(
      `OpsCrew couldn't read which reverse proxy the server runs for ${app}, which this app's website shares: check that target.edge in opscrew/plan.yaml names it before \`opscrew provision\`.`,
    );
  } else if ("edge" in designed.target && running !== edgeProxy(designed)) {
    // Caddy's memory limit goes with Caddy.
    const { caddyMemoryMb, ...target } = designed.target;
    const caddy = running === "caddy" && caddyMemoryMb !== undefined ? { caddyMemoryMb } : {};
    const shared = { ...target, ...caddy, edge: running } as DeployPlan["target"];
    designed = { ...designed, target: shared };
    lines.push(
      `Its reverse proxy is ${EDGE_PROXIES[running].label} (target.edge), which the server runs for ${app} already.`,
    );
  }
  return { plan: designed, lines };
}
