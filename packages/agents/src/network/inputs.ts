import { publishedOnNetwork, publishedPages, standbysPublished } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";

/** A port published on a server's private address: a service's, a dashboard's or an admin page's. */
export interface NetworkPort {
  /** The Compose service, or the dashboard's add-on. */
  service: string;
  port: number;
  address: string;
  /** Beszel's or Portainer's: every device may reach it. */
  dashboard?: true;
  /** The admin page's name (feature 120): only the devices granted it may reach it. */
  page?: string;
}

/**
 * What a server's `network` and `network-filter` steps are planned from besides the plan, as
 * provision and drift both plan them:
 * - `dashboardsOnNetwork`: Beszel's and Portainer's dashboards are published on the app server's
 *   private address for the devices, only when the network has devices and that server hosts this
 *   app alone (`alone`: always on a server OpsCrew created);
 * - `published`: each port published on the server's private address (`publishedOnNetwork`), then
 *   each PostgreSQL standby's there and its pooler's (`standbysPublished`, 057), then on the app's
 *   server each admin page's a device is granted (`publishedPages`, 120);
 * - `localPorts`: the services' TCP ports among them (not the dashboards' or pages'), which the server's own
 *   Docker networks may reach.
 */
export function serverNetworkInputs(
  plan: DeployPlan,
  server: string,
  alone: boolean,
  options: { includeUnfilteredMesh?: boolean } = {},
): {
  dashboardsOnNetwork: boolean;
  published: NetworkPort[];
  localPorts: number[];
} {
  // In mesh-only mode dashboards stay on loopback (reached through the SSH tunnel), never on
  // tailscale0; dashboards go on the private network only when WireGuard devices exist.
  const dashboardsOnNetwork =
    server === APP_SERVER && (plan.network?.devices.length ?? 0) > 0 && alone;
  const published: NetworkPort[] = [
    ...publishedOnNetwork(plan, server, {
      dashboardsOnNetwork,
      ...(options.includeUnfilteredMesh === true ? { includeUnfilteredMesh: true } : {}),
    }),
    ...standbysPublished(
      plan,
      server,
      options.includeUnfilteredMesh === true ? { includeUnfilteredMesh: true } : {},
    ),
    ...(server === APP_SERVER ? publishedPages(plan) : []),
  ];
  const localPorts = [
    ...new Set(
      published
        .filter((entry) => entry.dashboard !== true && entry.page === undefined)
        .map((entry) => entry.port),
    ),
  ];
  return { dashboardsOnNetwork, published, localPorts };
}
