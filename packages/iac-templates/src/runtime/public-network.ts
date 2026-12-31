import { appPublicNetwork } from "@opscrew/contracts";
import {
  companionsOf,
  type DeployPlan,
  linuxGsmOf,
  onOneServer,
  publicAdminPortsOf,
  publicPortsOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import { ipv6Edge } from "../edge";

/**
 * With `app.publicPortsIpv6`, the app's own network for the containers that publish
 * `app.publicPorts` and the companions' ports on its server, on which visitors over IPv6 keep their
 * address; `undefined` with no such port, on this computer and on a managed cloud's host. A game
 * under systemd has no container.
 */
export function publicPortNetwork(plan: DeployPlan): string | undefined {
  if (plan.app.publicPortsIpv6 !== true || !onOneServer(plan.target.provider)) return undefined;
  const published =
    (publicPortsOf(plan).length > 0 && linuxGsmOf(plan) === undefined) ||
    companionsOf(plan).some((companion) => (companion.publicPorts ?? []).length > 0);
  return published ? appPublicNetwork(plan.app.name) : undefined;
}

/** The app's deploy makes a Docker network with IPv6 where it can: the edge's, or the app's own. */
export function makesIpv6Network(plan: DeployPlan): boolean {
  // The shared edge serves the app's web site and its public admin pages.
  const usesEdge =
    (linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined) ||
    publicAdminPortsOf(plan).length > 0;
  return (usesEdge && ipv6Edge(plan)) || publicPortNetwork(plan) !== undefined;
}
