// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Caddy placeholders and nginx variables, not JavaScript templates.
/**
 * What the edge tells the app about the client's address: every proxy sends the address it worked
 * out in `X-Forwarded-For` and `X-Real-IP`, and removes the other request headers that name one.
 */
import { CLIENT_ADDRESS_HEADERS, SITE_HEADERS } from "@opscrew/contracts";
import { edgeProvider } from "@opscrew/edge-providers";
import { TUNNEL_CONNECTOR_ADDRESSES } from "../tunnel";
import type { SharedOriginHeader } from "./origin-token";

/**
 * The edge provider's own client-address header, which the app keeps getting on requests from the
 * provider: from its `ranges`, or every request where only the provider reaches the site.
 */
export interface EdgeAddressHeader {
  name: string;
  ranges?: readonly string[] | undefined;
}

/** Behind a Cloudflare Tunnel, on requests from its connector on the server's host network. */
export const TUNNEL_ADDRESS_HEADER = {
  name: edgeProvider("cloudflare").capabilities.realIpHeader,
  ranges: TUNNEL_CONNECTOR_ADDRESSES,
} as const satisfies EdgeAddressHeader;

/**
 * Behind a Cloudflare Tunnel in a stack, where the connector is a container without an address of
 * its own. Caddy publishes no port there, and what shares its network reaches the app without it.
 */
export const STACK_TUNNEL_ADDRESS_HEADER = {
  ...TUNNEL_ADDRESS_HEADER,
  ranges: ["private_ranges"],
} as const satisfies EdgeAddressHeader;

/** The headers of {@link CLIENT_ADDRESS_HEADERS} no request keeps when `edge`'s own may stay. */
export function removedAddressHeaders(edge: EdgeAddressHeader | undefined): string[] {
  return CLIENT_ADDRESS_HEADERS.filter((name) => name !== edge?.name);
}

/**
 * The regular expression (its first group) that reads the client's address from a shared-header
 * edge's `realIpHeader`: the last entry of a list, which the edge itself added, or the address
 * before the port in CloudFront's `<address>:<port>`.
 */
export function sharedAddressPattern({ realIpHeader }: SharedOriginHeader): string {
  return realIpHeader === "CloudFront-Viewer-Address" ? "^(.+):[0-9]+$" : "([^, ]+) *$";
}

/** Caddy's name for the address {@link sharedAddressPattern} reads. */
const CADDY_SHARED = "{opscrew_client}";

/**
 * Caddy's name for the client's address: the one a provider's header gives when the request comes
 * from an address of that provider, or, on a site with no provider in front (`noEdge`), the
 * connection's. Anyone can send such a request through the provider, a Cloudflare Worker for
 * example, and write that header.
 */
export function caddyClient({ noEdge }: { noEdge?: boolean | undefined }): string {
  return noEdge === true ? "{remote_host}" : "{client_ip}";
}

/**
 * Caddy's lines at the site's level. They come before every handler that reaches the app, so
 * they hold for the user's additions too. Caddy passes on the `X-Forwarded-*` headers of a proxy it
 * trusts, with what the visitor wrote in them, so its own take their place and the other headers
 * about the site are removed, except behind the user's own proxy (`proxy`). Behind a
 * `tunnel`, which ends HTTPS, the scheme is always HTTPS. Caddy passes on no header whose name has
 * a `_`.
 */
export function caddyClientAddress(site: {
  edge: EdgeAddressHeader | undefined;
  shared: SharedOriginHeader | undefined;
  mode: "tunnel" | "direct" | "proxy";
  noEdge?: boolean | undefined;
}): string[] {
  const { edge, shared, mode } = site;
  const client = caddyClient(site);
  return [
    "\t# The app gets the client's address in X-Forwarded-For and X-Real-IP only.",
    ...(shared === undefined
      ? []
      : [
          `\tmap {http.request.header.${shared.realIpHeader}} ${CADDY_SHARED} {`,
          `\t\t"~${sharedAddressPattern(shared)}" "\${1}"`,
          '\t\tdefault ""',
          "\t}",
        ]),
    `\trequest_header X-Real-IP ${shared === undefined ? client : CADDY_SHARED}`,
    ...(mode === "proxy"
      ? []
      : [
          ...(shared === undefined ? [`\trequest_header X-Forwarded-For ${client}`] : []),
          "\trequest_header -X-Forwarded-Host",
          `\trequest_header ${mode === "tunnel" ? "X-Forwarded-Proto https" : "-X-Forwarded-Proto"}`,
          ...SITE_HEADERS.map((name) => `\trequest_header -${name}`),
        ]),
    ...removedAddressHeaders(edge).map((name) => `\trequest_header -${name}`),
    ...(edge?.ranges === undefined
      ? []
      : [
          `\t@opscrew_not_from_edge not remote_ip ${edge.ranges.join(" ")}`,
          `\trequest_header @opscrew_not_from_edge -${edge.name}`,
        ]),
  ];
}

/**
 * `reverse_proxy`'s line that sends the site's `X-Real-IP` again, since Caddy drops the headers a
 * request names in `Connection` before it.
 */
export const CADDY_REAL_IP_UP = "header_up X-Real-IP {http.request.header.X-Real-IP}";
