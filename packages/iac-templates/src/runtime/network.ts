/**
 * Where the app's services and dashboards are published on the private network (ADR 0022): each
 * server's private address is its WireGuard member address or its Tailscale/Headscale tailnet
 * address in `plan.network`.
 */
import {
  APP_SERVER,
  type DeployPlan,
  hasRemoteAppCopies,
  isMeshNodeFiltered,
  isMeshOnlyNetwork,
  linuxGsmOf,
  networkMemberAddress,
  type PlanService,
} from "@opscrew/plan-schema";
import type { RenderContext } from "../types";
import { placedReplica } from "./move";

/**
 * The loopback address on which a bare-metal LinuxGSM host publishes its own supporting services
 * so the game running under systemd has a stable local address (#423).
 */
export const NATIVE_GAME_LOOPBACK = "127.0.0.1";

/**
 * Loopback address for a supporting service running on `server`: `"127.0.0.1"` when `plan` runs a
 * bare-metal LinuxGSM game on `APP_SERVER`, else `undefined`. Never included in
 * `publishedOnNetwork` (which tracks private-network bindings only).
 */
export function nativeHostLoopback(plan: DeployPlan, server: string): string | undefined {
  return server === APP_SERVER && linuxGsmOf(plan) !== undefined ? NATIVE_GAME_LOOPBACK : undefined;
}

/**
 * The private address of `server` ({@link APP_SERVER} or an extra server's name) on the plan's
 * network (WireGuard member address, or Tailscale/Headscale tailnet address in mesh-only mode).
 * @throws Error when the plan's network has no such member or mesh node (a plan the schema refuses).
 */
export function privateAddress(plan: DeployPlan, server: string): string {
  const address = networkMemberAddress(plan.network, server);
  if (address === undefined) {
    throw new Error(`The plan's network has no member ${server} with a private address.`);
  }
  return address;
}

/**
 * The private address of `server` when it is safe to publish Docker ports on it: always
 * {@link privateAddress} outside mesh-only mode, and in mesh-only mode ONLY once OpsCrew's
 * host-side `network-filter` on `tailscale0` has been applied (`node.filtered === true`), unless
 * `options.includeUnfilteredMesh` is set (used only when planning the `network-filter` itself).
 */
export function publishablePrivateAddress(
  plan: DeployPlan,
  server: string,
  options: { includeUnfilteredMesh?: boolean } = {},
): string | undefined {
  if (options.includeUnfilteredMesh !== true && !isMeshNodeFiltered(plan.network, server)) {
    return undefined;
  }
  return privateAddress(plan, server);
}

/**
 * The private address `service` is published on, or undefined: on an extra server always that
 * server's (once its `tailscale0` filter is applied in mesh-only mode), so the app reaches it; on
 * the app's server with a device's grant or a standby (057), which copies from it, the app's
 * server's own.
 */
export function publishedAddress(
  plan: DeployPlan,
  service: PlanService,
  options: { includeUnfilteredMesh?: boolean } = {},
): string | undefined {
  const server = service.server ?? APP_SERVER;
  if (server !== APP_SERVER) return publishablePrivateAddress(plan, server, options);
  if (hasRemoteAppCopies(plan) || placedReplica(plan, service) !== undefined) {
    return publishablePrivateAddress(plan, APP_SERVER, options);
  }
  const granted = plan.network?.grants.some((grant) => grant.service === service.name);
  return granted ? publishablePrivateAddress(plan, APP_SERVER, options) : undefined;
}

/**
 * The app's server's private address with `ctx.dashboardsOnNetwork`, where Beszel's hub and
 * Portainer's web UI are then also published for WireGuard devices; else undefined. In mesh-only
 * mode dashboards stay off the tailnet address (loopback + SSH tunnel), so this always returns
 * undefined there.
 */
export function dashboardAddress(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "dashboardsOnNetwork">,
): string | undefined {
  if (isMeshOnlyNetwork(plan.network)) return undefined;
  return ctx.dashboardsOnNetwork ? privateAddress(plan, APP_SERVER) : undefined;
}
