// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose syntax, not JavaScript templates.
/**
 * The shared edge on every server (contracts/components.md "The edge on a server"): one Compose
 * project, `opscrew-edge` in `/srv/edge`, with the server's proxy (Caddy, or nginx with certbot)
 * and kamal-proxy in front of every OpsCrew app on the server. Each app is its own Compose project
 * in `/srv/apps/<app>`, its data in `/srv/data/<app>`. On the user's own computer (the localhost
 * target) the same edge listens on 127.0.0.1 with leaf certificates from OpsCrew's local CA.
 */
import { EDGE_PUBLIC_NETWORK } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  APP_SERVER,
  activeEdgeProvider,
  type DeployPlan,
  type EdgeProviderId,
  hasCloudFront,
  hasPublicAdminPorts,
  isCloudHostTarget,
  isHostingTarget,
  isManagedCloudTarget,
  isServerlessTarget,
  type LoadBalancerPolicy,
  onOneServer,
  poolServers,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import { trustsCompactEdgeRealIp, usesCloudflare } from "../predicates";
import { notOnServer, wrongTarget } from "../providers";
import { memoryLimit } from "../runtime/components";
import { hasPublicNativeAdminPage, privateAddress } from "../runtime/network";
import { CATCH_ALL_SITES, composeLiteral, hardened, shellQuote } from "../runtime/services";
import { artefactsFolder, runtimeDir } from "../runtime-dir";
import { onSwarm } from "../swarm/own";
import {
  CONNECTOR_MEMORY_MB,
  homeIpv6Proxied,
  TUNNEL_CONNECTOR_ADDRESSES,
  TUNNEL_ORIGIN_PORT,
  tunnelMode,
  webFilterMode,
} from "../tunnel";
import type { RenderedFile } from "../types";
import {
  appProxyAlias,
  appProxyUpstream,
  EDGE_HOST_GATEWAY,
  EDGE_HOST_NETWORK,
  EDGE_HOST_SUBNET,
} from "./host-network";
import { UNLOCKED_EDGE_MOUNT } from "./locked";
import {
  ACME_WEBROOT,
  CERTBOT_LOOP,
  LETSENCRYPT,
  NGINX_HEALTHCHECK,
  NGINX_PORTS,
  NGINX_UPSTREAM,
  nginxConf,
  nginxLoop,
  RELOAD_DIR,
} from "./nginx";
import {
  OPENLITESPEED_CAPABILITIES,
  OPENLITESPEED_CATCH_ALL,
  OPENLITESPEED_ERROR_PAGE,
  OPENLITESPEED_HEALTHCHECK,
  OPENLITESPEED_INPUT,
  OPENLITESPEED_UPSTREAM,
  openlitespeedCheck,
  openlitespeedConf,
  openlitespeedLoop,
  openlitespeedReload,
} from "./openlitespeed";
import { RELAY_CONF, RELAY_SERVICE } from "./openlitespeed-relay";

export {
  BASIC_AUTH_ENTRY_ERE,
  BASIC_AUTH_FILE,
  type BasicAuthSite,
  basicAuthContainerPath,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
  basicAuthSnippet,
} from "./basic-auth";
export {
  CLOSED_HEADER,
  CLOSED_HTML,
  CLOSED_PAGE_HTML,
  CLOSED_PAGE_MESSAGE,
  CLOSED_PAGE_SOURCE,
  CLOSED_RETRY_AFTER_SECONDS,
  CLOSED_SITE_NOTE,
  caddyClosedRoute,
  canClose,
  closedPageFile,
  closedPageName,
} from "./closed";
export {
  type LocalhostSite,
  localhostHostname,
  localhostTlsUpload,
} from "./localhost";
export {
  caddyLockedDirectives,
  LOCKED_CACHE_CONTROL,
  LOCKED_MESSAGE,
  LOCKED_PAGE_HTML,
  LOCKED_RETRY_AFTER_SECONDS,
  nginxLockedLines,
  UNLOCKED_EDGE_MOUNT,
} from "./locked";
export {
  OPENLITESPEED_CHECK,
  OPENLITESPEED_COMMAND,
  OPENLITESPEED_INPUT,
  openlitespeedCachePurge,
} from "./openlitespeed";
export { RELAY_SERVICE, RELAY_TO_HOST } from "./openlitespeed-relay";
export {
  nginxHeaderVar,
  ORIGIN_TOKEN_FILE,
  originTokenContainerPath,
  originTokenServerPath,
  originTokenSnippet,
  type SharedOriginHeader,
} from "./origin-token";

export { appProxyAlias, appProxyUpstream, EDGE_HOST_GATEWAY, EDGE_HOST_NETWORK, EDGE_HOST_SUBNET };

/** The edge's Compose project, and the external network the edge and every app's web service join. */
export const EDGE_PROJECT = "opscrew-edge";

/**
 * Where the edge lives on the server: its `compose.yaml`, the apps' site files in `sites/` (with
 * each app's `sites/<app>.additions`) and the origin certificates in `tls/<app>/`.
 */
export const EDGE_DIR = "/srv/edge";

/** Where the apps' folders are on the server. */
export const APPS_DIR = "/srv/apps";

/** The app's folder on the server (its Compose project, env files and logs): `/srv/apps/<app>`. */
export function appDir(plan: DeployPlan): string {
  return `${APPS_DIR}/${plan.app.name}`;
}

/**
 * The edge's version stamp: the date OpsCrew last changed the edge (its pins or its files) as
 * YYYYMMDD, then that day's change number (01, 02 …), so a later edge always has a larger number.
 * A deploy replaces the server's edge only with a larger one, or with the other proxy. Change it
 * with every change of the edge's Compose file; a test fails until it is changed.
 */
export const EDGE_VERSION = 2026123102;

/** The key of {@link EDGE_VERSION} in the edge's Compose file (a Compose extension field). */
export const EDGE_VERSION_KEY = "x-opscrew-edge-version";

/** The key of the edge's proxy (`caddy`, `nginx` or `openlitespeed`) in its Compose file, after its version. */
export const EDGE_PROXY_KEY = "x-opscrew-edge-proxy";

/** Where the legacy shared edge's kamal-proxy listens; kept for mixed-version transitions (049). */
export const EDGE_UPSTREAM = "kamal-proxy:80";

/**
 * The per-app kamal-proxy Compose service name inside each app's Compose project (049).
 * Deliberately NOT `"kamal-proxy"`, because Docker Compose automatically registers each service's
 * name as a DNS alias on every network it joins — including `opscrew-edge` — which would collide
 * with `/srv/edge`'s legacy shared `kamal-proxy` during the `0.2.12` -> `0.2.13` transition.
 */
export const APP_KAMAL_PROXY_SERVICE = "app-proxy";

/**
 * Private WireGuard port on which a web copy server's `app-proxy` listens for requests from the
 * front server's reverse proxy (033). Bound exclusively to the server's WireGuard private IP,
 * never `0.0.0.0`, and distinct from `TUNNEL_ORIGIN_PORT` (18080) and `CADDY_METRICS_PORT` (9180).
 */
export const APP_COPY_PROXY_PORT = 18090;

/**
 * The web copies beside `app`, with their private `<ip>:<port>` upstreams: the kept ones in
 * `plan.app.servers` (033), then those the pool may create (feature 100), at the address their
 * server gets. Empty for single-copy plans.
 */
export function remoteWebCopies(
  plan: DeployPlan,
): { name: string; upstream: string; created: boolean }[] {
  const upstream = (address: string) => `${address}:${APP_COPY_PROXY_PORT}`;
  return [
    ...(plan.app.servers ?? []).map((name) => ({
      name,
      upstream: upstream(privateAddress(plan, name)),
      created: false,
    })),
    ...poolServers(plan)
      .filter((server) => server.runs === APP_SERVER)
      .map(({ name, address }) => ({ name, upstream: upstream(address), created: true })),
  ];
}

/**
 * The upstreams of {@link remoteWebCopies}. The start script takes the ones without traffic out of
 * the site it installs (`.controllers/active-copies`).
 */
export function copyProxyUpstreams(plan: DeployPlan): string[] {
  return remoteWebCopies(plan).map((copy) => copy.upstream);
}

/** Load-balancing policy for multi-copy plans (`round_robin` by default, 033). */
export function loadBalancerPolicy(plan: DeployPlan): LoadBalancerPolicy {
  return plan.scaling?.loadBalancer?.policy ?? "round_robin";
}

/**
 * The upstream name an app's proxy site and user additions target for `proxy`:
 * `<app>-kamal-proxy:80` on Caddy, `<app>-kamal-proxy` (the site's own `upstream` group) on nginx,
 * and `<app>-kamal-proxy` (the virtual host's per-app `extprocessor`, pointing at
 * `<app>-kamal-proxy:80`) on OpenLiteSpeed.
 */
export function edgeAppUpstream(proxy: EdgeProxy, app: string): string {
  if (proxy === "caddy") return appProxyUpstream(app);
  return appProxyAlias(app);
}

/**
 * The port of Caddy's metrics site on every Caddy edge: on the edge's internal network only, never
 * published, scraped by Alloy on the edge's server with monitoring on.
 */
export const CADDY_METRICS_PORT = 9180;

/** The reverse proxy in front of the apps on a server (`target.edge`). */
export type EdgeProxy = "caddy" | "nginx" | "openlitespeed";

/** What a server's edge differs in, by proxy. */
export const EDGE_PROXIES: Record<
  EdgeProxy,
  {
    /** The proxy in prose. */
    label: string;
    /** The extension of the app's site file, `sites/<app>.<site>`. */
    site: string;
    /** Where a site sends the app's traffic, as its file names it (the additions' upstream). */
    upstream: string;
  }
> = {
  caddy: { label: "Caddy", site: "caddy", upstream: EDGE_UPSTREAM },
  nginx: { label: "nginx", site: "conf", upstream: NGINX_UPSTREAM },
  openlitespeed: { label: "OpenLiteSpeed", site: "vhconf", upstream: OPENLITESPEED_UPSTREAM },
};

/**
 * The plan's proxy: `target.edge` (a Portainer stack, which has no server edge, runs Caddy). A
 * server-less target and a hosting account have none: throws.
 */
export function edgeProxy(plan: DeployPlan): EdgeProxy {
  if (isServerlessTarget(plan.target)) {
    throw notOnServer(plan.target.provider, "reverse proxy of OpsCrew's");
  }
  if (isHostingTarget(plan.target)) {
    throw wrongTarget("OpsCrew's reverse proxy isn't available for a hosting account.");
  }
  // A cloud's own server deploys as OpsCrew's servers do, behind Caddy (#87).
  if (isCloudHostTarget(plan.target)) return "caddy";
  if (isManagedCloudTarget(plan.target)) {
    throw wrongTarget(
      `OpsCrew's server reverse proxy isn't available for a ${plan.target.provider.toUpperCase()} managed target.`,
    );
  }
  if (plan.target.provider === "kubernetes") {
    throw wrongTarget("OpsCrew's server reverse proxy isn't available for a Kubernetes target.");
  }
  return plan.target.provider === "portainer" ? "caddy" : plan.target.edge;
}

/**
 * The user's own additions for `proxy` (the plan's by default) in the repository, which every
 * environment of the app shares: `proxy/additions.caddy`, `.nginx` or `.openlitespeed` in the
 * app's folder ({@link artefactsFolder} of its prod), `opscrew/proxy/…` for the repository's first
 * app and `opscrew/apps/<key>/proxy/…` for a further app. On the server `sites/<app>.additions`.
 */
export function additionsPath(plan: DeployPlan, proxy: EdgeProxy = edgeProxy(plan)): string {
  return `${artefactsFolder(plan, "prod")}/proxy/additions.${proxy}`;
}

/** The proxies of {@link EDGE_PROXIES} other than `proxy`, in its order. */
export function otherProxies(proxy: EdgeProxy): EdgeProxy[] {
  return (Object.keys(EDGE_PROXIES) as EdgeProxy[]).filter((other) => other !== proxy);
}

/** The memory limits of the edge's containers, in MB: Caddy's when the plan sets none. */
export const CADDY_MEMORY_MB = 128;
export const KAMAL_PROXY_MEMORY_MB = 32;
export const NGINX_MEMORY_MB = 64;
/** OpenLiteSpeed idles at 11 MB and buffers up to 60 MB of request bodies in memory (`inMemBufSize`). */
const OPENLITESPEED_MEMORY_MB = 128;
/** certbot used under 48 MB to obtain and renew certificates (certbot 5.8, 2026-10-21). */
const CERTBOT_MEMORY_MB = 64;

/**
 * kamal-proxy logs each request as JSON with its raw `query`, which can hold one-time tokens, and
 * has no setting to leave it out: sed (GNU, from kamal-proxy's image) replaces each request's
 * query with `<opscrew:query>` before Docker stores the line. kamal-proxy (v0.10.2 to the pinned
 * v0.10.4) writes `query` as the line's last field, so the filter masks from its key to the line's
 * end: no group, so sed's memory stays a few MB on a 1 MB query (a grouped pattern took up to
 * 37 MB, past the proxy's 32 MiB), a line cut short is masked too, and a field a later kamal-proxy
 * adds after `query` is masked rather than kept. JSON escapes every quote inside a string, so no other field can forge the
 * key. An empty query stays `""`.
 */
const KAMAL_PROXY_LOG_FILTER = String.raw`s/"query":"[^"].*$/"query":"<opscrew:query>"}/`;

/**
 * kamal-proxy's start: its log (standard output) goes through a FIFO into
 * {@link KAMAL_PROXY_LOG_FILTER} (sed, line-buffered by stdbuf), and `exec` keeps kamal-proxy as
 * PID 1, so it still drains on SIGTERM. If sed stops, kamal-proxy's next line ends it on the broken
 * pipe and Docker restarts the container: no request line reaches Docker unfiltered.
 */
const KAMAL_PROXY_SCRIPT = [
  "fifo=/tmp/opscrew-kamal-proxy.log",
  'rm -f "$fifo" && mkfifo -m 600 "$fifo" || exit 1',
  `LC_ALL=C stdbuf -oL sed -E ${shellQuote(KAMAL_PROXY_LOG_FILTER)} < "$fifo" &`,
  'exec kamal-proxy run > "$fifo"',
].join("\n");

/**
 * The start of every kamal-proxy Compose service (the edge's, an app's and a copy's): the pinned
 * image, restarted unless stopped, and the entrypoint that masks each request's query in its log.
 * A fresh object each time, so the YAML has no anchors.
 */
export function kamalProxyBase(): {
  image: string;
  restart: "unless-stopped";
  entrypoint: string[];
} {
  return {
    image: IMAGES.kamalProxy.ref,
    restart: "unless-stopped",
    entrypoint: ["/bin/sh", "-c", composeLiteral(KAMAL_PROXY_SCRIPT)],
  };
}

/**
 * The edge's memory that design counts on every server, in MB: Caddy at its default, kamal-proxy
 * and one tunnelled app's connector, 192 MB (data-model.md "Sizing figures"); 128 MB for a lone
 * small site, whose Caddy design gives 64 MB (`target.caddyMemoryMb`).
 */
export const EDGE_MEMORY_MB = CADDY_MEMORY_MB + KAMAL_PROXY_MEMORY_MB + CONNECTOR_MEMORY_MB;

/**
 * The memory of each proxy's containers, in MB: the proxy, OpenLiteSpeed's relay (an nginx), and
 * certbot beside nginx and OpenLiteSpeed.
 */
const PROXY_MEMORY_MB: Record<EdgeProxy, number> = {
  caddy: CADDY_MEMORY_MB,
  nginx: NGINX_MEMORY_MB + CERTBOT_MEMORY_MB,
  openlitespeed: OPENLITESPEED_MEMORY_MB + NGINX_MEMORY_MB + CERTBOT_MEMORY_MB,
};

/**
 * The memory limit of the plan's Caddy, in MB: `target.caddyMemoryMb`, else
 * {@link CADDY_MEMORY_MB}. On a server, its edge's Caddy gets the largest value among the apps
 * there (the deploy's `install_edge`).
 */
export function caddyMemoryMb(plan: DeployPlan): number {
  return (
    ("caddyMemoryMb" in plan.target ? plan.target.caddyMemoryMb : undefined) ?? CADDY_MEMORY_MB
  );
}

/**
 * The edge's memory design counts for `proxy`, in MB: {@link EDGE_MEMORY_MB} for Caddy (with
 * Caddy's `caddyMb`, {@link CADDY_MEMORY_MB} by default), and the same with nginx and certbot in
 * Caddy's place for nginx (192 MB), or OpenLiteSpeed, its relay and certbot (320 MB).
 */
export function edgeMemoryMb(proxy: EdgeProxy, caddyMb = CADDY_MEMORY_MB): number {
  const front = proxy === "caddy" ? caddyMb : PROXY_MEMORY_MB[proxy];
  return KAMAL_PROXY_MEMORY_MB + CONNECTOR_MEMORY_MB + front;
}

/** The folder of the apps' site files in the Caddy container (the server's `/srv/edge/sites`). */
const CADDY_SITES = "/etc/caddy/sites";

/** The app's additions in the Caddy container: `/etc/caddy/sites/<app>.additions`. */
export function caddyAdditionsFile(app: string): string {
  return `${CADDY_SITES}/${app}.additions`;
}

/**
 * The client certificate Cloudflare presents to the app's origin (public), committed with the
 * runtime files at `<runtimeDir>/edge/tls/pull.pem`; the deploy puts it in
 * `/srv/edge/tls/<app>/pull.pem`, the site's trust pool.
 */
export function originPullPem(plan: DeployPlan): string {
  return `${runtimeDir(plan)}/edge/tls/pull.pem`;
}

/**
 * Caddy's main configuration: with Cloudflare's `ranges` (behind a `tunnel` its connector's),
 * global options that take the client's address from `CF-Connecting-IP` on requests from them; on
 * this computer (`local`), global options without HTTP/3, whose UDP port the edge does not publish
 * there; on every edge, Caddy's
 * figures per hostname (`observe_catchall_hosts` stays off: hosts nobody configured would be an
 * unbounded label). Then the apps' site files, the site on {@link CADDY_METRICS_PORT} that serves
 * only the figures, and {@link CATCH_ALL_SITES}. The figures are on with or without monitoring, so
 * every app on a server renders the same edge.
 */
function caddyfile(
  ranges: readonly string[],
  local: boolean,
  edgeId: EdgeProviderId = "cloudflare",
  tunnel = false,
): string {
  const comments: string[] = [];
  const options: string[] = [];
  const option = (comment: string, name: string, lines: readonly string[]) => {
    comments.push(comment);
    options.push(`\t${name} {`, ...lines.map((line) => `\t\t${line}`), "\t}");
  };
  if (ranges.length > 0) {
    const edge = edgeProvider(edgeId);
    const header = edge.capabilities.realIpHeader;
    option(
      `# Requests from ${tunnel ? "the tunnel's connector carry the visitor's address" : `${edge.displayName}'s addresses carry the visitor's`} in ${header}.`,
      "servers",
      [`trusted_proxies static ${ranges.join(" ")}`, `client_ip_headers ${header}`],
    );
  }
  if (local) {
    option("# No HTTP/3: the edge on this computer publishes no UDP port.", "servers", [
      "protocols h1 h2",
    ]);
  }
  option(
    "# Caddy's figures per hostname: the `metrics` handler below, on the edge's network only.",
    "metrics",
    ["per_host"],
  );
  return [
    "# OpsCrew's shared edge: each OpsCrew app on this server has its site in /srv/edge/sites/<app>.caddy.",
    ...comments,
    "{",
    ...options,
    "}",
    "",
    `import ${CADDY_SITES}/*.caddy`,
    "",
    "# Caddy's figures, which Alloy reads with monitoring on: on the edge's internal network only (this port is never published).",
    `http://:${CADDY_METRICS_PORT} {`,
    "\tmetrics",
    "}",
    "",
    ...CATCH_ALL_SITES,
  ].join("\n");
}

/**
 * The proxy's published ports, to its `http` and `https` ports in the container: on this computer
 * the target's HTTP and HTTPS ports on its loopback only, loopback in tunnel mode (the tunnel
 * connector reaches it there), IPv4 only behind OpsCrew's web filter (the filter covers IPv4
 * only) unless a server at home is served over IPv6 behind the proxy (the filter covers IPv6
 * there too), otherwise HTTP, HTTPS and HTTP/3.
 */
function edgePorts(plan: DeployPlan, http: number, https: number): string[] {
  if (plan.target.provider === "localhost") {
    const { ports } = plan.target;
    return [`127.0.0.1:${ports.http}:${http}`, `127.0.0.1:${ports.https}:${https}`];
  }
  if (tunnelMode(plan)) return [`127.0.0.1:${TUNNEL_ORIGIN_PORT}:${http}`];
  const host = webFilterMode(plan) && !homeIpv6Proxied(plan) ? "0.0.0.0:" : "";
  return [`${host}80:${http}`, `${host}443:${https}`, `${host}443:${https}/udp`];
}

/**
 * Whether the front proxy takes visitors over IPv6 itself, on the network
 * {@link EDGE_PUBLIC_NETWORK}: where it publishes its ports on every address of a server. Not in
 * tunnel mode (the connector reaches it on the loopback), behind OpsCrew's web filter over IPv4
 * only, on this computer or on a managed cloud's host.
 */
export function ipv6Edge(plan: DeployPlan): boolean {
  return (
    onOwnedServer(plan) && !tunnelMode(plan) && !(webFilterMode(plan) && !homeIpv6Proxied(plan))
  );
}

/**
 * A server of the user's own or one OpsCrew creates at a provider: its deploy runs on the host.
 * A Docker Swarm publishes through its own networks, so it isn't one.
 */
export function onOwnedServer(plan: DeployPlan): boolean {
  return onOneServer(plan.target.provider) && !onSwarm(plan);
}

/**
 * The networks of the front proxy: the edge's, with a native game's public admin page the one to
 * the host, and with {@link ipv6Edge} its public one.
 */
function frontNetworks(plan: DeployPlan): string[] {
  return [
    EDGE_PROJECT,
    ...(hasPublicNativeAdminPage(plan) ? [EDGE_HOST_NETWORK] : []),
    ...(ipv6Edge(plan) ? [EDGE_PUBLIC_NETWORK] : []),
  ];
}

/**
 * How OpsCrew reloads the edge's Caddy, run in its container (`edge exec -T caddy …`): curl (in the
 * pinned image) posts the Caddyfile to Caddy's admin API, and Caddy adapts and loads it. `caddy
 * reload` started a second Caddy in the container, and with the running one near its
 * {@link CADDY_MEMORY_MB} the two did not fit: the kernel killed the running Caddy, and the reload
 * ended with it, without an error. curl exits non-zero with Caddy's error when Caddy refuses the
 * configuration, and Caddy keeps the one it runs.
 */
export const CADDY_RELOAD =
  "curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load";

/**
 * Caddy is healthy once its admin API answers (busybox `wget` in the pinned image), so the deploy's
 * `edge up -d --wait` waits for it before {@link CADDY_RELOAD}, which would otherwise find it not
 * yet listening on a first start.
 */
const CADDY_HEALTHCHECK = {
  test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2019/config/"],
  interval: "30s",
  timeout: "5s",
  retries: 3,
  start_period: "30s",
  start_interval: "1s",
};

/**
 * Caddy, reading each app's site file from `/srv/edge/sites` and its origin certificate from
 * `/srv/edge/tls/<app>`, and trusting Cloudflare's `ranges` for the visitor's address (never on
 * this computer, which Cloudflare does not reach). It serves its figures on
 * {@link CADDY_METRICS_PORT}, which only the edge's network reaches: the port is not published.
 */
/**
 * DNS-01 Caddy plugin module required when `ec2-compose` sits behind Amazon CloudFront (T3415),
 * or `undefined` when stock `IMAGES.caddy.ref` suffices.
 */
export function caddyDnsModule(
  plan: DeployPlan,
): "github.com/caddy-dns/route53" | "github.com/caddy-dns/cloudflare" | undefined {
  if (hasCloudFront(plan.target)) {
    return plan.target.components.edge?.config.keepCloudflareDns === false
      ? "github.com/caddy-dns/route53"
      : "github.com/caddy-dns/cloudflare";
  }
  return undefined;
}

/** Pinned versions of Caddy DNS-01 provider modules for reproducible `xcaddy` builds (T3415). */
export const CADDY_DNS_MODULE_VERSIONS = {
  "github.com/caddy-dns/route53": "v1.6.3",
  "github.com/caddy-dns/cloudflare": "v0.2.4",
} as const;

/**
 * Deterministic multi-stage `Dockerfile.caddy` using pinned `IMAGES.caddyBuilder.ref` and a pinned
 * DNS-01 module version to bundle the required provider module into `IMAGES.caddy.ref` (T3415).
 */
export function renderCaddyDnsDockerfile(
  module: "github.com/caddy-dns/route53" | "github.com/caddy-dns/cloudflare",
): string {
  const version = CADDY_DNS_MODULE_VERSIONS[module];
  return [
    "# Generated by OpsCrew (feature 034, T3415): reproducible Caddy build with pinned DNS-01 module.",
    `FROM ${IMAGES.caddyBuilder.ref} AS builder`,
    `RUN xcaddy build --with ${module}@${version}`,
    "",
    `FROM ${IMAGES.caddy.ref}`,
    "COPY --from=builder /usr/bin/caddy /usr/bin/caddy",
    "",
  ].join("\n");
}

function caddyEdge(plan: DeployPlan, ranges: readonly string[]) {
  const local = plan.target.provider === "localhost";
  const edgeId = trustsCompactEdgeRealIp(plan)
    ? (activeEdgeProvider(plan) ?? "cloudflare")
    : "cloudflare";
  const main = tunnelMode(plan)
    ? caddyfile(TUNNEL_CONNECTOR_ADDRESSES, local, "cloudflare", true)
    : caddyfile(local ? [] : ranges, local, edgeId);
  const dnsModule = caddyDnsModule(plan);
  return {
    services: {
      caddy: {
        ...(dnsModule !== undefined
          ? { build: { context: ".", dockerfile: "Dockerfile.caddy" } }
          : { image: IMAGES.caddy.ref }),
        restart: "unless-stopped",
        // The deploy reads and sets these two lines (`install_edge`): keep them in this form.
        ...memoryLimit(caddyMemoryMb(plan)),
        ...(dnsModule === "github.com/caddy-dns/cloudflare"
          ? { env_file: [{ path: "./tls/cloudflare-dns.env", required: false }] }
          : {}),
        ports: edgePorts(plan, 80, 443),
        configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
        volumes: [
          `./sites:${CADDY_SITES}:ro`,
          "./tls:/etc/caddy/tls:ro",
          ...(!local && plan.dataEncryption !== undefined ? [UNLOCKED_EDGE_MOUNT] : []),
          "caddy_data:/data",
          "caddy_config:/config",
        ],
        healthcheck: CADDY_HEALTHCHECK,
        // A changed main configuration changes this label, so Compose recreates Caddy with it.
        labels: { "dev.opscrew.caddyfile-sha256": sha256Hex(main) },
        depends_on: ["kamal-proxy"],
        ...hardened(),
        networks: frontNetworks(plan),
      },
    },
    configs: { caddyfile: { content: composeLiteral(main) } },
    volumes: { caddy_data: {}, caddy_config: {} },
  };
}

/** nginx and certbot run as the deploy user, from the edge's `.env`, which the deploy writes. */
const DEPLOY_USER =
  "${OPSCREW_DEPLOY_UID:?the OpsCrew deploy writes it to /srv/edge/.env}:${OPSCREW_DEPLOY_GID:?the OpsCrew deploy writes it to /srv/edge/.env}";

/**
 * nginx (unprivileged, its ports 8080 and 8443) reading the apps' site files from
 * `/srv/edge/sites`, their origin certificates from `/srv/edge/tls/<app>` and certbot's from the
 * volume `letsencrypt`, and certbot renewing them through the webroot `acme-webroot`. certbot's
 * deploy hook leaves a flag on the volume `reload`, where nginx's loop sees it and reloads. Neither
 * has the Docker socket, nor any Linux capability. On this computer the apps' leaf certificates
 * come from OpsCrew's local CA, in `tls/<app>`, so there is no certbot and none of its volumes.
 */
function nginxEdge(plan: DeployPlan) {
  const certbot = plan.target.provider !== "localhost";
  const ipv6 = ipv6Edge(plan);
  const conf = nginxConf(ipv6);
  return {
    services: {
      nginx: {
        image: IMAGES.nginx.ref,
        restart: "unless-stopped",
        user: DEPLOY_USER,
        init: true,
        ...memoryLimit(NGINX_MEMORY_MB),
        ports: edgePorts(plan, NGINX_PORTS.http, NGINX_PORTS.https),
        configs: [{ source: "nginx-conf", target: "/etc/nginx/nginx.conf" }],
        entrypoint: ["sh", "-c", composeLiteral(nginxLoop(ipv6))],
        volumes: [
          "./sites:/etc/nginx/sites:ro",
          "./tls:/etc/nginx/tls:ro",
          ...(certbot && plan.dataEncryption !== undefined ? [UNLOCKED_EDGE_MOUNT] : []),
          ...(certbot ? CERTBOT_MOUNTS : []),
        ],
        healthcheck: NGINX_HEALTHCHECK,
        // A changed main configuration changes this label, so Compose recreates nginx with it.
        labels: { "dev.opscrew.nginx-conf-sha256": sha256Hex(conf) },
        depends_on: ["kamal-proxy"],
        ...hardened({ noCapabilities: true }),
        networks: frontNetworks(plan),
      },
      ...(certbot ? { certbot: certbotService() } : {}),
    },
    configs: { "nginx-conf": { content: composeLiteral(conf) } },
    volumes: certbot ? CERTBOT_VOLUMES : {},
  };
}

/** certbot's volumes as the proxy mounts them: its certificates and webroot read-only. */
const CERTBOT_MOUNTS = [
  `letsencrypt:${LETSENCRYPT}:ro`,
  `acme-webroot:${ACME_WEBROOT}:ro`,
  `reload:${RELOAD_DIR}`,
];

const CERTBOT_VOLUMES = { letsencrypt: {}, "acme-webroot": {}, reload: {} };

/**
 * certbot as the deploy user, renewing the certificates through the webroot `acme-webroot`; its
 * deploy hook leaves a flag on the volume `reload`, where the proxy's loop sees it.
 */
function certbotService() {
  return {
    image: IMAGES.certbot.ref,
    restart: "unless-stopped",
    user: DEPLOY_USER,
    init: true,
    ...memoryLimit(CERTBOT_MEMORY_MB),
    entrypoint: ["sh", "-c", composeLiteral(CERTBOT_LOOP)],
    volumes: [`letsencrypt:${LETSENCRYPT}`, `acme-webroot:${ACME_WEBROOT}`, `reload:${RELOAD_DIR}`],
    ...hardened({ noCapabilities: true }),
    networks: [EDGE_PROJECT],
  };
}

/**
 * OpenLiteSpeed's relay: an nginx only the edge's network reaches, without a published port. With a
 * native game's public admin page it is on the network to the host too, for that page's WebSockets.
 */
export function relayService({ toHost = false }: { toHost?: boolean } = {}) {
  return {
    image: IMAGES.nginx.ref,
    restart: "unless-stopped",
    ...memoryLimit(NGINX_MEMORY_MB),
    configs: [{ source: RELAY_SERVICE, target: "/etc/nginx/nginx.conf" }],
    entrypoint: ["nginx", "-g", "daemon off;"],
    healthcheck: NGINX_HEALTHCHECK,
    labels: { "dev.opscrew.nginx-conf-sha256": sha256Hex(RELAY_CONF) },
    ...hardened({ noCapabilities: true }),
    networks: [EDGE_PROJECT, ...(toHost ? [EDGE_HOST_NETWORK] : [])],
  };
}

/**
 * OpenLiteSpeed (ADR 0031) under Docker's init with OpsCrew's loop, on 80 and 443, reading its
 * configuration, the catch-all, the error page and the scripts of its check and checked graceful
 * restart from the Compose configs, the apps' site files from `/srv/edge/sites` and their origin
 * certificates from `/srv/edge/tls/<app>` (all read-only, in `/etc/opscrew`), with certbot as on
 * nginx, and trusting Cloudflare's `ranges`, or a tunnel's connector, for the visitor's address. Its main process runs as
 * root with only {@link OPENLITESPEED_CAPABILITIES}. Its WebSockets go through the relay beside it
 * ({@link RELAY_CONF}). On this computer there is no certbot, no HTTP/3 and no Cloudflare.
 */
function openlitespeedEdge(plan: DeployPlan, ranges: readonly string[]) {
  const local = plan.target.provider === "localhost";
  const certbot = !local;
  const edgeId = trustsCompactEdgeRealIp(plan)
    ? (activeEdgeProvider(plan) ?? "cloudflare")
    : "cloudflare";
  const ipv6 = ipv6Edge(plan);
  const conf = tunnelMode(plan)
    ? openlitespeedConf(local, TUNNEL_CONNECTOR_ADDRESSES, "cloudflare", ipv6, true)
    : openlitespeedConf(local, local ? [] : ranges, edgeId, ipv6);
  const files = {
    "openlitespeed-conf": { target: OPENLITESPEED_INPUT.conf, content: conf },
    "openlitespeed-catchall": {
      target: OPENLITESPEED_INPUT.catchAll,
      content: OPENLITESPEED_CATCH_ALL,
    },
    "openlitespeed-error": {
      target: OPENLITESPEED_INPUT.errorPage,
      content: OPENLITESPEED_ERROR_PAGE,
    },
    "openlitespeed-check": { target: OPENLITESPEED_INPUT.check, content: openlitespeedCheck(ipv6) },
    "openlitespeed-reload": {
      target: OPENLITESPEED_INPUT.reload,
      content: openlitespeedReload(ipv6),
    },
  };
  const relay = relayService({ toHost: hasPublicNativeAdminPage(plan) });
  return {
    services: {
      openlitespeed: {
        image: IMAGES.openlitespeed.ref,
        restart: "unless-stopped",
        init: true,
        ...memoryLimit(OPENLITESPEED_MEMORY_MB),
        ports: edgePorts(plan, 80, 443),
        configs: Object.entries(files).map(([source, { target }]) => ({ source, target })),
        entrypoint: ["sh", "-c", composeLiteral(openlitespeedLoop(ipv6))],
        volumes: [
          `./sites:${OPENLITESPEED_INPUT.sites}:ro`,
          `./tls:${OPENLITESPEED_INPUT.tls}:ro`,
          ...(certbot ? CERTBOT_MOUNTS : []),
        ],
        healthcheck: OPENLITESPEED_HEALTHCHECK,
        // A changed configuration, catch-all, error page or script changes this label, so Compose
        // recreates OpenLiteSpeed with it. So does a changed relay, whose address OpenLiteSpeed
        // looks up only when it starts.
        labels: {
          "dev.opscrew.openlitespeed-conf-sha256": sha256Hex(
            [...Object.values(files).map((file) => file.content), relay.image, RELAY_CONF].join(
              "\n",
            ),
          ),
        },
        depends_on: ["kamal-proxy", RELAY_SERVICE],
        ...hardened({ noCapabilities: true }),
        cap_add: OPENLITESPEED_CAPABILITIES,
        networks: frontNetworks(plan),
      },
      [RELAY_SERVICE]: relay,
      ...(certbot ? { certbot: certbotService() } : {}),
    },
    configs: {
      ...Object.fromEntries(
        Object.entries(files).map(([source, { content }]) => [
          source,
          { content: composeLiteral(content) },
        ]),
      ),
      [RELAY_SERVICE]: { content: composeLiteral(RELAY_CONF) },
    },
    volumes: certbot ? CERTBOT_VOLUMES : {},
  };
}

/**
 * The edge's header. Every app and environment on the machine shares the edge, and a deploy keeps
 * the newest copy by its version stamp, so the file is the same from every plan and names none.
 */
function header(plan: DeployPlan): string {
  const proxy = edgeProxy(plan);
  const { label } = EDGE_PROXIES[proxy];
  if (plan.target.provider === "localhost") {
    return [
      "# Generated by OpsCrew and shared by every OpsCrew app on this computer; any app's `opscrew provision` regenerates it.",
      "# OpsCrew's shared edge on this computer (Compose project opscrew-edge), in front of",
      `# every OpsCrew app there: ${label} and kamal-proxy. It listens on 127.0.0.1 only.`,
    ].join("\n");
  }
  // certbot runs beside nginx and OpenLiteSpeed on a server.
  const front = `${label}${proxy === "openlitespeed" ? ", its relay (nginx)" : ""}${proxy === "caddy" ? "" : ", certbot"} and kamal-proxy`;
  return [
    "# Generated by OpsCrew and shared by every OpsCrew app on this server; any app's `opscrew provision` regenerates it.",
    "# OpsCrew's shared edge on the server (/srv/edge, Compose project opscrew-edge), in front of",
    `# every OpsCrew app there: ${front}. Each app's deploy brings this file and puts it`,
    `# in /srv/edge only when its ${EDGE_VERSION_KEY} is larger than the server's, or when its`,
    `# ${EDGE_PROXY_KEY} differs (the switch, while the server holds one OpsCrew app).`,
    ...(proxy === "caddy"
      ? [
          "# Caddy's memory limit is the app's target.caddyMemoryMb (128 MB unless set); while other",
          "# OpsCrew apps have sites here, a deploy keeps the server's limit when it is larger.",
        ]
      : []),
  ].join("\n");
}

/**
 * `<runtimeDir>/edge/compose.yaml`: the plan's proxy (Caddy, or nginx or OpenLiteSpeed with certbot) and
 * kamal-proxy on the external network `opscrew-edge`, stamped with {@link EDGE_VERSION} and the
 * proxy ({@link EDGE_PROXY_KEY}). kamal-proxy keeps the apps' routes on a named volume, so they
 * survive a recreate; the proxy publishes the ports the server's access mode needs (the same for
 * every app on the server). Caddy and OpenLiteSpeed trust Cloudflare's `cloudflareRanges` for the
 * visitor's address (nginx does it in each app's site). With {@link ipv6Edge} the proxy also joins
 * the external network `opscrew-edge-public`, on which visitors over IPv6 keep their address.
 */
export function renderEdgeCompose(
  plan: DeployPlan,
  cloudflareRanges: readonly string[] = [],
): RenderedFile {
  const proxy = edgeProxy(plan);
  // Dynamic-IP edges (such as Bunny.net) must never combine Cloudflare's CIDRs with their own
  // real-IP header; keep compact-CIDR ranges only for compact-CIDR edges and Cloudflare hosts
  // sharing a server with Cloudflare previews.
  const trustedRanges =
    trustsCompactEdgeRealIp(plan) ||
    usesCloudflare(plan) ||
    (hasPublicAdminPorts(plan) && plan.dns.provider === "cloudflare")
      ? cloudflareRanges
      : [];
  const front =
    proxy === "caddy"
      ? caddyEdge(plan, trustedRanges)
      : proxy === "nginx"
        ? nginxEdge(plan)
        : openlitespeedEdge(plan, trustedRanges);
  const document = {
    name: EDGE_PROJECT,
    [EDGE_VERSION_KEY]: EDGE_VERSION,
    [EDGE_PROXY_KEY]: proxy,
    services: {
      "kamal-proxy": {
        ...kamalProxyBase(),
        volumes: ["kamal-proxy-config:/home/kamal-proxy/.config/kamal-proxy"],
        ...memoryLimit(KAMAL_PROXY_MEMORY_MB),
        ...hardened({ noCapabilities: true }),
        networks: [EDGE_PROJECT],
      },
      ...front.services,
    },
    configs: front.configs,
    networks: Object.fromEntries(frontNetworks(plan).map((name) => [name, { external: true }])),
    volumes: { ...front.volumes, "kamal-proxy-config": {} },
  };
  return {
    path: `${runtimeDir(plan)}/edge/compose.yaml`,
    content: `${header(plan)}\n${stringify(document, { lineWidth: 0 })}`,
    kind: "runtime",
  };
}
