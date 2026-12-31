/**
 * Leaf constants and helpers shared by both `edge/` and `runtime/network.ts` with zero imports,
 * avoiding any module cycle between the edge renderer and runtime network helpers.
 */

/**
 * Dedicated fixed-subnet Docker bridge network joined ONLY by the front edge proxy (Caddy, nginx,
 * or OpenLiteSpeed) when a native LinuxGSM game serves a public admin page (feature 120 wave 2,
 * B2). Neither `kamal-proxy`, `certbot`, nor any app container joins this network, so ufw rules
 * scoped to {@link EDGE_HOST_SUBNET} admit only the front edge proxy to the host admin port.
 * OpenLiteSpeed's relay, which takes its WebSockets, counts as part of it.
 */
export const EDGE_HOST_NETWORK = "opscrew-edge-host";

/** Fixed private IPv4 subnet of {@link EDGE_HOST_NETWORK} (`14` container addresses + gateway). */
export const EDGE_HOST_SUBNET = "172.30.254.0/28";

/** Host bridge gateway IPv4 of {@link EDGE_HOST_NETWORK}, targeted by the edge proxy for native game admin pages. */
export const EDGE_HOST_GATEWAY = "172.30.254.1";

/**
 * The per-app kamal-proxy's DNS alias on `opscrew-edge`: `<app>-kamal-proxy`. Only this container
 * bridges the app's private `internal` network and `opscrew-edge` (049).
 */
export function appProxyAlias(app: string): string {
  return `${app}-kamal-proxy`;
}

/** The per-app kamal-proxy upstream address on `opscrew-edge`: `<app>-kamal-proxy:80` (049). */
export function appProxyUpstream(app: string): string {
  return `${appProxyAlias(app)}:80`;
}
