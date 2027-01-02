// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose syntax, not JavaScript templates.
import type { LoadBalancerPolicy } from "@opscrew/plan-schema";
import type { BasicAuthSite } from "../edge/basic-auth";
import {
  CADDY_REAL_IP_UP,
  caddyClient,
  caddyClientAddress,
  type EdgeAddressHeader,
  STACK_TUNNEL_ADDRESS_HEADER,
  TUNNEL_ADDRESS_HEADER,
} from "../edge/client-address";
import { caddyClosedLines } from "../edge/closed";
import { httpsPortSuffix, LOCALHOST_TLS } from "../edge/localhost";
import { caddyLockedDirectives } from "../edge/locked";
import type { SharedOriginHeader } from "../edge/origin-token";
import { IMAGES } from "../pins";
import type { AppEnvironment } from "../runtime-dir";
import { CLOUDFLARED_METRICS } from "../tunnel";
import { planFilePath } from "../workflow/shared";

/** The header line of a Compose file with a `release` service, naming the plan's file. */
export function releaseNote(plan: AppEnvironment): string {
  return `# \`release\` runs app.releaseCommand from ${planFilePath(plan)} before each new version starts.`;
}

/** `$` doubled, so Compose leaves it for the container (Compose interpolates `configs.content` too). */
export function composeLiteral(text: string): string {
  return text.replaceAll("$", () => "$$");
}

/** A single-quoted POSIX shell word (embedded quotes become `'\''`). */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** A string literal in single quotes, read the same by JavaScript, Python, Ruby and PHP. */
export function scriptLiteral(text: string): string {
  return `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * Log rotation for one of OpsCrew's Compose services: the values of the Docker daemon settings on
 * servers OpsCrew creates (json-file, 10m, 3 files), set per service so that on a server the user
 * already runs containers on, Docker's daemon settings (and those containers) stay as they are.
 * A fresh object each time, so the YAML has no anchors.
 */
export function serviceLogging(): {
  driver: "json-file";
  options: { "max-size": string; "max-file": string };
} {
  return { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } };
}

/**
 * One array for every service: the server's compose file has always listed it once and aliased
 * it (`&a1`/`*a1`) in its other services. The Portainer stacks are written without aliases.
 */
const NO_NEW_PRIVILEGES = ["no-new-privileges:true"];

/**
 * What every OpsCrew service ends with: `no-new-privileges` and rotated logs, then, as asked, no
 * Linux capabilities and the `internal` network.
 */
export function hardened(o: { noCapabilities?: boolean; internal?: boolean } = {}): object {
  return {
    security_opt: NO_NEW_PRIVILEGES,
    logging: serviceLogging(),
    ...(o.noCapabilities ? { cap_drop: ["ALL"] } : {}),
    ...(o.internal ? { networks: ["internal"] } : {}),
  };
}

/**
 * A Cloudflare Tunnel connector with `fields` (its token and how it reaches the origin). Metrics,
 * diagnostics and pprof listen on loopback only: on the host network the image default would
 * listen on every interface.
 */
export function cloudflaredService(fields: object, internal = false): object {
  return {
    image: IMAGES.cloudflared.ref,
    restart: "unless-stopped",
    command: ["tunnel", "--no-autoupdate", "--metrics", CLOUDFLARED_METRICS, "run"],
    ...fields,
    read_only: true,
    ...hardened({ noCapabilities: true, internal }),
  };
}

/**
 * The Caddyfile lines that give a visitor without one the random `kamal-rollout` cookie (058), by
 * whose hash kamal-proxy picks the canary or the release. `secure`: visitors use HTTPS.
 */
export function rolloutCookieLines(secure: boolean): string[] {
  return [
    "\t@no_rollout_cookie not header Cookie *kamal-rollout=*",
    `\theader @no_rollout_cookie +Set-Cookie "kamal-rollout={http.request.uuid}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}"`,
  ];
}

const TUNNEL_NOTE =
  "# Served through a Cloudflare Tunnel: Cloudflare terminates TLS, Caddy serves plain HTTP.";

/**
 * Where Caddy reads the app's Cloudflare origin certificate (`origin.pem`), its key (`origin.key`)
 * and the client certificate Cloudflare presents for the app (`pull.pem`): the server's
 * `/srv/edge/tls/<app>`, or the stack Caddy's tmpfs. On this computer, the app's leaf certificate
 * and key from OpsCrew's local CA.
 */
export function originTlsDir(app: string): string {
  return `/etc/caddy/tls/${app}`;
}

/** How visitors reach Caddy, for {@link caddyfile}. */
export interface CaddySite {
  /**
   * `tunnel`: plain HTTP behind a Cloudflare Tunnel (Cloudflare terminates TLS); `proxy`: plain
   * HTTP behind the user's own reverse proxy; `direct`: Caddy gets certificates for `hosts`.
   */
  mode: "tunnel" | "proxy" | "direct";
  hosts: readonly string[];
  /** What Caddy proxies to: the shared edge's kamal-proxy on a server, `app:<port>` in a stack. */
  upstream: string;
  acmeEmail?: string | undefined;
  /**
   * A Portainer stack, where the app restarts in place: the folder whose file `version` Caddy
   * serves at {@link PORTAINER_VERSION_PATH} (the version of the image the stack runs, which its
   * deploy workflow waits for). Caddy also holds each request up to 30 seconds, trying the
   * upstream every 250 ms, so visitors wait while the app restarts instead of getting an error.
   */
  versionDir?: string | undefined;
  /**
   * `direct` mode only: the `hostnames` among `hosts` served with the app's Cloudflare origin
   * certificate from `dir` ({@link originTlsDir}), which accept only TLS connections that present
   * the client certificate Cloudflare sends for the app; with `clientAuth: false` (a preview's
   * site, whose server's web ports accept only Cloudflare) without that requirement.
   */
  origin?: { hostnames: readonly string[]; dir: string; clientAuth?: false } | undefined;
  /**
   * `direct` mode on this computer (the localhost target): every hostname is served with the leaf
   * certificate of OpsCrew's local CA from `dir` ({@link originTlsDir}), so Caddy obtains none,
   * HTTP redirects to HTTPS on `httpsPort`, and the headers leave out HSTS.
   */
  local?: { dir: string; httpsPort: number } | undefined;
  /**
   * The user's own additions: the `file` the site imports inside its block, from `source` in the
   * repository (`additionsPath`).
   */
  additions?: { file: string; source: string } | undefined;
  /**
   * The hostnames among `hosts` that only redirect to `https://<the first other host>` with the
   * path and query (308): a server's `www.<domain>`. They keep their certificate, and with origin
   * TLS the client-certificate requirement.
   */
  redirects?: readonly string[] | undefined;
  /**
   * Cloudflare's proxy serves the site and the edge trusts Cloudflare's addresses, so Caddy's
   * `{client_ip}` is the visitor's address, from `CF-Connecting-IP`.
   */
  realIp?: boolean | undefined;
  /**
   * No edge provider or tunnel is in front of the site, on an edge that may trust one for its other
   * sites: the client's address is the connection's ({@link caddyClient}).
   */
  noEdge?: boolean | undefined;
  /** The edge provider in front of the site, whose own client-address header the app keeps. */
  edgeAddress?: EdgeAddressHeader | undefined;
  /** A preview's site: every response also carries `X-Robots-Tag: noindex`. */
  noindex?: boolean | undefined;
  /**
   * Shared-header edge protection (ADR 0038 D6, Bunny.net / Gcore): imports the 0600 token check
   * file before `reverse_proxy`, strips the secret header upstream, and forwards `realIpHeader`
   * as `X-Forwarded-For` only after the token check passes.
   */
  sharedOriginHeader?: SharedOriginHeader | undefined;
  /**
   * Additional web copy upstreams (`<wg_ip>:18090`) balanced beside `upstream` over WireGuard
   * (033). Absent for single-copy apps.
   */
  loadBalance?:
    | {
        upstreams: readonly string[];
        policy: LoadBalancerPolicy;
        healthPath: string;
      }
    | undefined;
  /**
   * Opt-in HTTP Basic Auth (055): bcrypt hash checked on every path except `healthPath`
   * (and `PORTAINER_VERSION_PATH` when `versionDir` is set).
   */
  basicAuth?: BasicAuthSite | undefined;
  /**
   * Assign a random `kamal-rollout` cookie when the visitor has none, so `kamal-proxy` canary
   * percentage splits apply to real traffic with per-visitor stickiness (058).
   */
  rolloutCookie?: boolean | undefined;
  /**
   * Encrypted environment app name (feature 081, FR-8114): while `/run/opscrew/unlocked/<app>` is
   * absent, every request answers 503 with `Retry-After: 300`, `Cache-Control: no-store` and the
   * plain locked page before proxying.
   */
  lockedApp?: string | undefined;
  /** The app whose page this site shows while `opscrew maintenance on` keeps it closed (107). */
  closedApp?: string | undefined;
  /**
   * ACME DNS-01 challenge provider for origins behind CloudFront (`ec2-compose`, feature 034 T3415),
   * because HTTP-01 and TLS-ALPN-01 probes reach CloudFront instead of the EC2 host (R8.2).
   */
  dnsChallenge?: "route53" | "cloudflare" | undefined;
  /**
   * Public admin page IP allowlist (feature 120 wave 2, FR-12008): refuses every client IP outside
   * these CIDRs with 403 before proxying. Uses Caddy's `client_ip` matcher (resolved from
   * `trusted_proxies` / `CF-Connecting-IP` behind Cloudflare, direct peer IP otherwise).
   */
  allowedCidrs?: readonly string[] | undefined;
}

/**
 * Where the Portainer stack's Caddy serves the version of the image the stack runs (from
 * {@link CaddySite}'s `versionDir`): the deploy workflow knows the new version runs when the site
 * answers with it.
 */
export const PORTAINER_VERSION_PATH = "/.well-known/opscrew-version";

/** Strict-Transport-Security, one year with subdomains, on both proxies (FR-1442). */
export const HSTS = "max-age=31536000; includeSubDomains";

/** The security headers both proxies send on every response, besides HSTS (FR-1442). */
export const BASELINE_HEADERS: readonly (readonly [name: string, value: string])[] = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "SAMEORIGIN"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/**
 * `hosts` split into those the origin certificate covers (`origin`) and the others, which get a
 * certificate from a public authority: Caddy's ACME, or certbot on nginx.
 */
export function splitByOrigin(
  hosts: readonly string[],
  origin: readonly string[] | undefined,
): { origin: string[]; others: string[] } {
  const covered = hosts.filter((host) => origin?.includes(host));
  return { origin: covered, others: hosts.filter((host) => !covered.includes(host)) };
}

/**
 * The `tls` directive for the hostnames with the origin certificate: Caddy serves the certificate
 * from `dir` (so it obtains none for them) and, unless `clientAuth` is false, refuses a client
 * without the app's client certificate.
 */
function originTlsLines({ dir, clientAuth }: NonNullable<CaddySite["origin"]>): string[] {
  if (clientAuth === false) return [`\ttls ${dir}/origin.pem ${dir}/origin.key`];
  return [
    `\ttls ${dir}/origin.pem ${dir}/origin.key {`,
    "\t\tclient_auth {",
    "\t\t\tmode require_and_verify",
    `\t\t\ttrust_pool file ${dir}/pull.pem`,
    "\t\t}",
    "\t}",
  ];
}

/**
 * The sites that refuse every hostname no app serves, after the apps' sites: requests on HTTP and
 * HTTPS are aborted, and a TLS connection for a name no site has a certificate for already fails
 * its handshake. They come after the apps' sites because Caddy runs the first of two sites without
 * a hostname, and an app without a domain yet is served on `:80` for every hostname.
 */
export const CATCH_ALL_SITES: readonly string[] = [
  "# Requests for any other hostname are refused.",
  "http:// {",
  "\tabort",
  "}",
  "https:// {",
  "\tabort",
  "}",
  "",
];

/**
 * Caddy's configuration: compression, security headers and a proxy to the app. Behind a tunnel the
 * sites are `http://` (no certificates) and still send HSTS; visitors who used plain HTTP are
 * redirected to HTTPS by the `Cf-Visitor` request header Cloudflare adds to proxied requests
 * (`{"scheme":"http"}` or `{"scheme":"https"}`, see
 * https://developers.cloudflare.com/fundamentals/reference/http-headers/), which can be trusted
 * because only Cloudflare reaches Caddy there. Behind the user's proxy Caddy serves `:80` and keeps
 * the `X-Forwarded-*` headers of a proxy on a private address; the client's address is then the last
 * one in `X-Forwarded-For` that isn't private. In `direct` mode the configuration
 * ends with {@link CATCH_ALL_SITES}.
 */
export function caddyfile(site: CaddySite): string[] {
  const lines: string[] = [];
  if (site.mode === "tunnel") {
    const { name, ranges } = STACK_TUNNEL_ADDRESS_HEADER;
    lines.push(
      TUNNEL_NOTE,
      `# Requests from the tunnel's connector carry the visitor's address in ${name}.`,
      "{",
      "\tservers {",
      `\t\ttrusted_proxies static ${ranges.join(" ")}`,
      `\t\tclient_ip_headers ${name}`,
      "\t}",
      "}",
      "",
    );
  } else if (site.mode === "proxy") {
    lines.push(
      "# Behind your own reverse proxy: it terminates TLS and forwards to Caddy over plain HTTP.",
      "{",
      "\tservers {",
      "\t\ttrusted_proxies static private_ranges",
      "\t\ttrusted_proxies_strict",
      "\t}",
      "}",
      "",
    );
  } else if (site.acmeEmail && site.hosts.length > 0) {
    lines.push("{", `\temail ${site.acmeEmail}`, "}", "");
  }
  return [
    ...lines,
    ...siteBlocks(
      site.mode === "tunnel" ? { ...site, edgeAddress: STACK_TUNNEL_ADDRESS_HEADER } : site,
      [],
    ),
    // Caddy is the origin visitors reach directly: it refuses every other hostname (FR-1404).
    ...(site.mode === "direct" ? CATCH_ALL_SITES : []),
  ];
}

/**
 * One app's site file for the shared edge's Caddy on a server, served as {@link caddyfile} serves
 * it but without global options, which an imported file cannot have: the certificates' contact
 * email is the site's `tls` line.
 */
export function caddySite(site: CaddySite & { mode: "tunnel" | "direct" }): string[] {
  const tls: string[] = [];
  if (site.mode === "direct" && site.hosts.length > 0) {
    if (site.dnsChallenge !== undefined) {
      const head = site.acmeEmail ? `\ttls ${site.acmeEmail} {` : "\ttls {";
      const dnsLine =
        site.dnsChallenge === "route53"
          ? "\t\tdns route53"
          : "\t\tdns cloudflare {env.CLOUDFLARE_API_TOKEN}";
      tls.push(head, dnsLine, "\t}");
    } else if (site.acmeEmail) {
      tls.push(`\ttls ${site.acmeEmail}`);
    }
  }
  return [
    ...(site.mode === "tunnel" ? [TUNNEL_NOTE] : []),
    ...(site.closedApp === undefined ? [] : caddyClosedLines(site.closedApp).route),
    ...siteBlocks(site, tls),
  ];
}

/**
 * An HTTP block for `hosts` that redirects to HTTPS on `httpsPort` with the path and query (308).
 * Caddy's automatic redirect does not answer for hostnames with a certificate of their own.
 */
function httpsRedirect(hosts: readonly string[], httpsPort = 443): string[] {
  return [
    `${hosts.map((host) => `http://${host}`).join(", ")} {`,
    `\tredir https://{host}${httpsPortSuffix(httpsPort)}{uri} 308`,
    "}",
    "",
  ];
}

/**
 * The site's blocks: in `direct` mode the hostnames with the origin certificate get an HTTP block
 * that redirects to HTTPS and a block of their own ({@link originTlsLines}), and any others a
 * second one with `tls`; on this computer (`local`) every hostname gets that redirect and the
 * leaf certificate; otherwise one block with `tls` for every hostname.
 */
function siteBlocks(site: CaddySite, tls: readonly string[]): string[] {
  const redirects = site.redirects ?? [];
  const [to] = site.hosts.filter((host) => !redirects.includes(host));
  /** The site block of `hosts` served, then the one of those that redirect, each with `first`. */
  const blocks = (hosts: readonly string[], first: readonly string[]) => {
    const served = hosts.filter((host) => !redirects.includes(host));
    const moved = hosts.filter((host) => redirects.includes(host));
    return [
      ...(served.length > 0 || moved.length === 0 ? siteBlock(site, served, first) : []),
      ...(to === undefined ? [] : redirectBlock(site, moved, first, to)),
    ];
  };
  const local = site.mode === "direct" ? site.local : undefined;
  if (local !== undefined) {
    const { dir, httpsPort } = local;
    return [
      ...httpsRedirect(site.hosts, httpsPort),
      ...blocks(site.hosts, [
        `\ttls ${dir}/${LOCALHOST_TLS.certificate} ${dir}/${LOCALHOST_TLS.key}`,
      ]),
    ];
  }
  const origin = site.mode === "direct" ? site.origin : undefined;
  const hosts = splitByOrigin(site.hosts, origin?.hostnames);
  if (origin === undefined || hosts.origin.length === 0) return blocks(site.hosts, tls);
  return [
    // Cloudflare forwards a visitor's plain HTTP to port 80, where the catch-all would abort it.
    ...httpsRedirect(hosts.origin),
    ...blocks(hosts.origin, originTlsLines(origin)),
    ...(hosts.others.length === 0 ? [] : blocks(hosts.others, tls)),
  ];
}

/** A site block for `hosts` that redirects every request to `https://<to>` with its path (308). */
function redirectBlock(
  site: CaddySite,
  hosts: readonly string[],
  first: readonly string[],
  to: string,
): string[] {
  if (hosts.length === 0) return [];
  const sites = site.mode === "tunnel" ? hosts.map((host) => `http://${host}`) : hosts;
  if (site.lockedApp !== undefined || site.closedApp !== undefined) {
    const locked = site.lockedApp === undefined ? undefined : caddyLockedDirectives(site.lockedApp);
    return [
      `${sites.join(", ")} {`,
      ...first,
      ...(site.closedApp === undefined ? [] : caddyClosedLines(site.closedApp).check),
      ...(locked === undefined ? [] : [...locked.matcher, ...locked.handle]),
      "\thandle {",
      `\t\tredir https://${to}{uri} 308`,
      "\t}",
      "}",
      "",
    ];
  }
  return [`${sites.join(", ")} {`, ...first, `\tredir https://${to}{uri} 308`, "}", ""];
}

/**
 * A site block for `hosts`: its addresses, then `first`, the redirect, the version file,
 * compression, the proxy, the headers and the user's additions.
 */
function siteBlock(site: CaddySite, hosts: readonly string[], first: readonly string[]): string[] {
  const { mode } = site;
  const sites = mode === "tunnel" ? hosts.map((host) => `http://${host}`) : hosts;
  const lines = [
    `${mode === "proxy" || sites.length === 0 ? ":80" : sites.join(", ")} {`,
    ...first,
  ];
  if (mode === "tunnel") {
    // Caddy orders `redir` before `reverse_proxy`, so plain-HTTP visitors are redirected first.
    lines.push(
      '\t@http_visitor header Cf-Visitor `*"http"*`',
      "\tredir @http_visitor https://{host}{uri} 308",
    );
  }
  // No HSTS on this computer: it would hold the hostname to HTTPS on every port for a year.
  const hsts = hosts.length > 0 && site.local === undefined;
  // HSTS is always OpsCrew's; the server's name and the app's framework (`X-Powered-By`) are
  // removed. Each other default only when the app sent none (`?`), so an app's own value wins: one
  // directive each, since Caddy skips a whole directive once any of its `?` headers is set.
  const header = [
    "\theader {",
    ...(hsts ? [`\t\tStrict-Transport-Security "${HSTS}"`] : []),
    ...(site.noindex ? ['\t\tX-Robots-Tag "noindex"'] : []),
    "\t\t-Server",
    "\t\t-X-Powered-By",
    "\t}",
    ...BASELINE_HEADERS.map(([name, value]) => `\theader ?${name} "${value}"`),
  ];
  const sharedHeader = site.sharedOriginHeader;
  const lb = site.loadBalance;
  const targets =
    lb !== undefined && lb.upstreams.length > 0
      ? [site.upstream, ...lb.upstreams].join(" ")
      : site.upstream;
  const primaryHost = hosts[0];
  const caddyLbPolicy =
    lb?.policy === "ip_hash" && (site.realIp || mode === "tunnel") ? "client_ip_hash" : lb?.policy;
  const lbLines =
    lb !== undefined && lb.upstreams.length > 0
      ? [
          `\t\tlb_policy ${caddyLbPolicy}`,
          ...(site.versionDir === undefined
            ? ["\t\tlb_try_duration 5s", "\t\tlb_try_interval 250ms"]
            : []),
          `\t\thealth_uri ${lb.healthPath}`,
          "\t\thealth_interval 5s",
          "\t\thealth_timeout 2s",
          ...(primaryHost === undefined
            ? []
            : ["\t\thealth_headers {", `\t\t\tHost ${primaryHost}`, "\t\t}"]),
          "\t\tfail_duration 30s",
          "\t\tmax_fails 2",
        ]
      : [];
  const proxy = [
    "\t\tflush_interval -1",
    ...lbLines,
    ...(sharedHeader !== undefined
      ? [
          `\t\theader_up -${sharedHeader.headerName}`,
          `\t\theader_up X-Forwarded-For {http.request.header.${sharedHeader.realIpHeader}}`,
        ]
      : mode === "proxy"
        ? []
        : [`\t\theader_up X-Forwarded-For ${caddyClient(site)}`]),
    ...(mode === "tunnel" ? ["\t\theader_up X-Forwarded-Proto https"] : []),
    `\t\t${CADDY_REAL_IP_UP}`,
    ...(site.versionDir === undefined
      ? []
      : ["\t\tlb_try_duration 30s", "\t\tlb_try_interval 250ms"]),
  ];
  const basicAuthLines = site.basicAuth === undefined ? [] : [`\timport ${site.basicAuth.file}`];
  const allowedCidrsLines =
    site.allowedCidrs !== undefined && site.allowedCidrs.length > 0
      ? [
          // The connection's address where `client_ip` could be one a visitor wrote (`noEdge`).
          `\t@opscrew_admin_denied not ${site.noEdge === true ? "remote_ip" : "client_ip"} ${site.allowedCidrs.join(" ")}`,
          '\trespond @opscrew_admin_denied "403 Forbidden" 403',
        ]
      : [];
  const rolloutCookie =
    site.rolloutCookie === true ? rolloutCookieLines(hsts || site.local !== undefined) : [];
  const unlockedBody = [
    ...allowedCidrsLines,
    ...basicAuthLines,
    ...(site.versionDir === undefined
      ? []
      : [
          `\thandle ${PORTAINER_VERSION_PATH} {`,
          `\t\troot * ${site.versionDir}`,
          "\t\trewrite * /version",
          "\t\tfile_server",
          "\t}",
        ]),
    "\tencode zstd gzip",
    ...(proxy.length === 0
      ? [`\treverse_proxy ${targets}`]
      : [`\treverse_proxy ${targets} {`, ...proxy, "\t}"]),
    ...rolloutCookie,
    ...caddyClientAddress({
      edge: site.edgeAddress ?? (mode === "tunnel" ? TUNNEL_ADDRESS_HEADER : undefined),
      shared: sharedHeader,
      mode,
      noEdge: site.noEdge,
    }),
  ];
  const lockedDirectives =
    site.lockedApp === undefined ? undefined : caddyLockedDirectives(site.lockedApp);
  lines.push(
    ...(site.closedApp === undefined ? [] : caddyClosedLines(site.closedApp).check),
    ...(sharedHeader === undefined ? [] : [`\timport ${sharedHeader.file}`]),
    ...(lockedDirectives === undefined
      ? [
          ...unlockedBody,
          ...header,
          // The same headers on the responses Caddy writes itself, such as a 502 while the app is down
          // or a 401 challenge from `basic_auth` (Caddy keeps `WWW-Authenticate` on the error response).
          "\thandle_errors {",
          ...header.map((line) => `\t${line}`),
          '\t\trespond "{err.status_code} {err.status_text}" {err.status_code}',
          "\t}",
          ...(site.additions === undefined
            ? []
            : [
                `\t# Your own additions (${site.additions.source}).`,
                `\timport ${site.additions.file}`,
              ]),
        ]
      : [
          ...lockedDirectives.matcher,
          ...lockedDirectives.handle,
          "\thandle {",
          ...unlockedBody.map((line) => `\t${line}`),
          ...(site.additions === undefined
            ? []
            : [
                `\t\t# Your own additions (${site.additions.source}).`,
                `\t\timport ${site.additions.file}`,
              ]),
          "\t}",
          ...header,
          // The same headers on the responses Caddy writes itself, such as a 502 while the app is down
          // or a 401 challenge from `basic_auth` (Caddy keeps `WWW-Authenticate` on the error response).
          "\thandle_errors {",
          ...header.map((line) => `\t${line}`),
          '\t\trespond "{err.status_code} {err.status_text}" {err.status_code}',
          "\t}",
        ]),
    "}",
    "",
  );
  return lines;
}
