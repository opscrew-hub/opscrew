/**
 * The OpenLiteSpeed edge's relay: a small nginx between OpenLiteSpeed and the apps' kamal-proxy, on
 * the edge's network only, for the requests OpenLiteSpeed can't pass on by itself.
 * - A WebSocket: once OpenLiteSpeed's rule matched, it copies bytes both ways without waiting for
 *   the app's 101, and it can't change the request's headers. The relay is an HTTP proxy: it sends
 *   one request with the headers it sets, and closes the connection after any other answer.
 * - A request whose connection came from an address OpenLiteSpeed trusts for another site: it has
 *   that address in a variable, which it can write in a path but not in a header.
 *
 * OpenLiteSpeed writes what the relay needs before the request's own path ({@link relayPath}), where
 * no visitor can reach it: the request line is OpenLiteSpeed's own.
 */
import { CLIENT_ADDRESS_HEADERS, SITE_HEADERS } from "@opscrew/contracts";
import { escapeRegExp } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { EDGE_HOST_GATEWAY, EDGE_HOST_NETWORK, EDGE_HOST_SUBNET } from "./host-network";
import { nginxHeaderVar } from "./origin-token";

/** The relay's Compose service, its name on the edge's network. */
export const RELAY_SERVICE = "openlitespeed-relay";

/** The relay's name on the network to the host alone, as Docker resolves `<service>.<network>`. */
export const RELAY_TO_HOST = `${RELAY_SERVICE}.${EDGE_HOST_NETWORK}`;

/**
 * Where OpenLiteSpeed reaches the relay for `upstream`: for a native game's page over the network
 * to the host, whose callers alone the relay sends there.
 */
export function relayAddress(upstream: string): string {
  const toHost = upstream.startsWith(`${EDGE_HOST_GATEWAY}:`);
  return `${toHost ? RELAY_TO_HOST : RELAY_SERVICE}:8080`;
}

/** The path a site's own context sends to the relay; {@link relayPath} follows it. */
export const RELAY_CONTEXT = "/.opscrew-relay";

/** What the relay tells the app about a request. */
export interface RelayedRequest {
  scheme: "http" | "https";
  /** The provider's own client-address header the app keeps; the others are removed. */
  keep?: string | undefined;
  /** The app's `host:port` on the edge's network. */
  upstream: string;
  /** The client's address: one of OpenLiteSpeed's variables. */
  client: string;
}

/** The segments OpenLiteSpeed writes before a request's own path. */
export function relayPath({ scheme, keep = "-", upstream, client }: RelayedRequest): string {
  return `/${scheme}/${keep}/${upstream}/${client}`;
}

/** The headers {@link RelayedRequest}`.keep` can name. */
const KEPT = [
  ...new Set(EDGE_PROVIDERS.map(({ capabilities }) => capabilities.realIpHeader)),
].filter((name) => name !== "X-Forwarded-For");

/** The variable with the value of the header `name` while the site keeps it. */
const keptVar = (name: string) => nginxHeaderVar(name).replace("$http_", "$opscrew_kept_");

/** The headers the app never gets: every one that names a client or the site, and an edge's token. */
const REMOVED = [
  ...new Set([
    "X-Real-IP",
    ...CLIENT_ADDRESS_HEADERS,
    ...SITE_HEADERS,
    ...EDGE_PROVIDERS.flatMap(({ capabilities }) => capabilities.originAuthHeader ?? []),
  ]),
].filter((name) => !KEPT.includes(name));

/** The `map` of {@link keptVar}: `otherwise` where the site doesn't keep the header `name`. */
function whenKept(name: string, otherwise: string): string[] {
  return [
    `\tmap $opscrew_kept ${keptVar(name)} {`,
    `\t\t${name} ${nginxHeaderVar(name)};`,
    `\t\tdefault ${otherwise};`,
    "\t}",
  ];
}

/**
 * The relay's configuration. The path is read from the request line as it came (`$request_uri`),
 * never decoded, and what follows the segments goes on unchanged: a `map` takes it, since nginx
 * percent-encodes a capture that `set` takes from a request line with a `%` in it. `keepalive_timeout 0` closes every
 * connection after its answer; nginx copies bytes only once the app answered 101 to an `Upgrade`.
 * nginx drops a header whose name has a `_` by itself.
 *
 * Every container on the edge's network can call the relay, so it sends a request only to another
 * container there, by its name (no address, no dot), and to the host only for a caller on the network
 * to it: OpenLiteSpeed. For any other caller it connects from the address it was called at, which the
 * host's firewall doesn't let to a page's port, whatever a name resolves to. A caller on one of the
 * two networks that arrives at the relay's address on the other is refused, so that no chain of calls
 * through the relay to itself ends up as a caller on the network to the host.
 */
export const RELAY_CONF = [
  "# OpsCrew's relay between OpenLiteSpeed and the apps, on the edge's network only.",
  "worker_processes 1;",
  // The file `NGINX_HEALTHCHECK` looks for.
  "pid /tmp/nginx.pid;",
  "error_log stderr crit;",
  "",
  "events {",
  "\tworker_connections 4096;",
  "}",
  "",
  "http {",
  "\taccess_log off;",
  "\tserver_tokens off;",
  "\tclient_body_temp_path /tmp/client_temp;",
  "\tproxy_temp_path /tmp/proxy_temp;",
  "\tfastcgi_temp_path /tmp/fastcgi_temp;",
  "\tuwsgi_temp_path /tmp/uwsgi_temp;",
  "\tscgi_temp_path /tmp/scgi_temp;",
  "\tresolver 127.0.0.11 valid=10s ipv6=off;",
  "",
  "\tmap $http_upgrade $opscrew_upgrade {",
  "\t\twebsocket websocket;",
  '\t\tdefault "";',
  "\t}",
  "\tmap $opscrew_upgrade $opscrew_connection {",
  "\t\twebsocket upgrade;",
  "\t\tdefault close;",
  "\t}",
  "\t# The provider's own header stays where the site names it. A provider that adds the address to",
  "\t# X-Forwarded-For has it there, with the connection's after it, which OpenLiteSpeed added.",
  ...KEPT.flatMap((name) => whenKept(name, '""')),
  ...whenKept("X-Forwarded-For", "$opscrew_client"),
  "",
  "\t# Whether the caller, and the address it called, are on the network to the host, and what the",
  "\t# relay may be sent to: only when both are, or neither is.",
  "\tgeo $opscrew_from_front {",
  "\t\tdefault 0;",
  `\t\t${EDGE_HOST_SUBNET} 1;`,
  "\t}",
  "\tgeo $server_addr $opscrew_at_front {",
  "\t\tdefault 0;",
  `\t\t${EDGE_HOST_SUBNET} 1;`,
  "\t}",
  '\tmap "$opscrew_from_front$opscrew_at_front:$opscrew_upstream" $opscrew_allowed {',
  `\t\t"~^11:${escapeRegExp(EDGE_HOST_GATEWAY)}:[0-9]+$" 1;`,
  '\t\t"~^(?:00|11):(?:[a-z0-9]+-+)*[a-z][a-z0-9-]*:[0-9]+$" 1;',
  "\t\tdefault 0;",
  "\t}",
  "\tmap $opscrew_from_front $opscrew_source {",
  '\t\t1 "";',
  "\t\tdefault $server_addr;",
  "\t}",
  "",
  "\t# What follows the segments below, as it came.",
  "\tmap $request_uri $opscrew_asked {",
  `\t\t"~^(?:${escapeRegExp(RELAY_CONTEXT)})?/https?/[^/]+/[^/]+/[^/]+(?<opscrew_rest>/.*)$" $opscrew_rest;`,
  '\t\tdefault "";',
  "\t}",
  "",
  "\tserver {",
  "\t\tlisten 8080;",
  "",
  "\t\t# /<scheme>/<kept header>/<the app's address>/<the client's address><path and query>",
  '\t\tset $opscrew_upstream "";',
  `\t\tif ($request_uri ~ "^(?:${escapeRegExp(RELAY_CONTEXT)})?/(https?)/([^/]+)/([^/]+)/([^/]+)/") {`,
  "\t\t\tset $opscrew_scheme $1;",
  "\t\t\tset $opscrew_kept $2;",
  "\t\t\tset $opscrew_upstream $3;",
  "\t\t\tset $opscrew_client $4;",
  "\t\t}",
  "\t\tif ($opscrew_allowed = 0) {",
  "\t\t\treturn 404;",
  "\t\t}",
  "",
  "\t\t# One answer per connection.",
  "\t\tkeepalive_timeout 0;",
  "\t\tlarge_client_header_buffers 4 64k;",
  "\t\tclient_max_body_size 0;",
  "\t\tproxy_bind $opscrew_source;",
  "\t\tproxy_http_version 1.1;",
  "\t\tproxy_request_buffering off;",
  "\t\tproxy_buffering off;",
  "\t\tproxy_buffers 8 16k;",
  "\t\t# An open WebSocket may be silent; OpenLiteSpeed ends every other request after 300 seconds.",
  "\t\tproxy_read_timeout 1d;",
  "\t\tproxy_send_timeout 1d;",
  "\t\tproxy_set_header Host $http_host;",
  "\t\tproxy_set_header Upgrade $opscrew_upgrade;",
  "\t\tproxy_set_header Connection $opscrew_connection;",
  `\t\tproxy_set_header X-Forwarded-For ${keptVar("X-Forwarded-For")};`,
  "\t\tproxy_set_header X-Forwarded-Host $http_host;",
  "\t\tproxy_set_header X-Forwarded-Proto $opscrew_scheme;",
  ...KEPT.map((name) => `\t\tproxy_set_header ${name} ${keptVar(name)};`),
  ...REMOVED.map((name) => `\t\tproxy_set_header ${name} "";`),
  "\t\t# WebSockets: each open one keeps two of these.",
  "\t\tlocation / {",
  "\t\t\tproxy_buffer_size 8k;",
  "\t\t\tproxy_pass http://$opscrew_upstream$opscrew_asked;",
  "\t\t}",
  "\t\t# Every other request, whose answer may have long headers.",
  `\t\tlocation ${RELAY_CONTEXT}/ {`,
  "\t\t\tproxy_buffer_size 16k;",
  "\t\t\tproxy_pass http://$opscrew_upstream$opscrew_asked;",
  "\t\t}",
  "\t}",
  "}",
  "",
].join("\n");
