// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Nginx, OpenLiteSpeed, and POSIX shell syntax, not JS templates.
/**
 * Non-Caddy web servers (`target.edge`: `nginx` and `openlitespeed`) on Docker Swarm (Feature 113,
 * T11314, FR-11319, Plan D9, ADR 0031).
 *
 * Security & Swarm invariants:
 * - Nginx (`nginxinc/nginx-unprivileged`): `resolver 127.0.0.11 valid=10s ipv6=off;` with dynamic
 *   variable-based `proxy_pass` to `http://app:<port>` so recreated Swarm service VIPs never stay
 *   cached; HTTP Basic Auth in memory (`/tmp/opscrew-auth`) when `security.basicAuth` is set; serves
 *   `/.well-known/opscrew-version` from `${VERSION_VOLUME}:ro` without Basic Auth.
 * - OpenLiteSpeed (`litespeedtech/openlitespeed`): ADR 0031 PID-1 wrapper loop with `init: true`,
 *   page cache off (`enableCache 0`, `enablePrivateCache 0`), admin console off, tmpfs Basic Auth,
 *   and `/.well-known/opscrew-version` served from `${VERSION_VOLUME}:ro` without Basic Auth.
 * - Both support Cloudflare Tunnel (`web.mode: "tunnel"`), tmpfs Origin Certificates
 *   (`OPSCREW_ORIGIN_TLS` decoded into a folder in memory, never in Swarm `configs:`), and
 *   a `dataNodeId`-pinned `certbot` webroot TLS renewal sidecar (`replicas: 1`, `stop-first`).
 */
import {
  SITE_HEADERS,
  UNDERSCORED_ADDRESS_HEADERS,
  UNDERSCORED_SITE_HEADERS,
} from "@opscrew/contracts";
import { escapeRegExp } from "@opscrew/core";
import type { DeployPlan, PortainerWeb } from "@opscrew/plan-schema";
import { caddyMemoryMb, type EdgeProxy, NGINX_MEMORY_MB, relayService } from "../edge";
import {
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
} from "../edge/basic-auth";
import {
  type EdgeAddressHeader,
  removedAddressHeaders,
  TUNNEL_ADDRESS_HEADER,
} from "../edge/client-address";
import {
  ACME_WEBROOT,
  CERTBOT_LOOP,
  certbotCertonly,
  certbotLive,
  certbotRenewBefore,
  LETSENCRYPT,
  MOZILLA_CIPHERS,
  NGINX_HEALTHCHECK,
  NGINX_PORTS,
  RELOAD_DIR,
} from "../edge/nginx";
import {
  ACME_CHALLENGES,
  OPENLITESPEED_CAPABILITIES,
  OPENLITESPEED_ERROR_PAGE,
  OPENLITESPEED_HEALTHCHECK,
  QUIC_SHM_DIR,
  webSocketRules,
} from "../edge/openlitespeed";
import { RELAY_CONF, RELAY_SERVICE } from "../edge/openlitespeed-relay";
import { IMAGES } from "../pins";
import { PORTAINER_STACK_VARIABLES } from "../portainer-target/stack";
import { type RuntimeContext, siteHosts } from "../runtime";
import {
  BASELINE_HEADERS,
  composeLiteral,
  HSTS,
  PORTAINER_VERSION_PATH,
  serviceLogging,
} from "../runtime/services";

/** Container mount path for the read-only `${VERSION_VOLUME}` version stamp. */
export const SWARM_EDGE_VERSION_DIR = "/srv/opscrew-version";

/** Tmpfs mount path for runtime-rendered HTTP Basic Auth files (never in Swarm `configs:`). */
export const SWARM_EDGE_AUTH_DIR = "/run/opscrew-auth";

/** Tmpfs mount path for runtime-decoded Cloudflare Origin TLS certificates (never in Swarm `configs:`). */
export const SWARM_EDGE_TLS_DIR = "/run/opscrew-tls";

/**
 * The same two for Nginx, inside its `/tmp` in memory. A folder in memory of its own would be root's,
 * and Nginx runs as an ordinary user that couldn't write there ({@link nginxPrivateFolders}).
 */
export const SWARM_NGINX_AUTH_DIR = "/tmp/opscrew-auth";
export const SWARM_NGINX_TLS_DIR = "/tmp/opscrew-tls";

/** The version file OpenLiteSpeed serves: its own copy ({@link openLiteSpeedVersionCopy}). */
const OPENLITESPEED_VERSION_FILE = "/usr/local/lsws/opscrew-version";

/**
 * The certificate certbot got and its key in one file only Nginx's own user can read: certbot's are
 * root's ({@link certbotForNginx}). Nginx reads it at each handshake, so it starts before there is
 * one, and a renewed one needs no reload.
 */
const NGINX_CERTIFICATE = `${LETSENCRYPT}/opscrew-edge.pem`;
/** The user of the Nginx image (nginx-unprivileged). */
const NGINX_USER = "101:101";

/** What OpenLiteSpeed's site is served with: certbot's, or until then one no browser trusts. */
const OPENLITESPEED_CERTIFICATE = {
  certificate: "/usr/local/lsws/conf/site.pem",
  key: "/usr/local/lsws/conf/site.key",
};

/** Named volumes shared between the Swarm edge proxy and the `dataNodeId`-pinned certbot sidecar. */
export const SWARM_CERTBOT_VOLUMES = ["letsencrypt", "acme_webroot", "edge_reload"] as const;

/** Memory limit for the `dataNodeId`-pinned certbot TLS renewal sidecar. */
const CERTBOT_MEMORY_MB = 128;

/** Minimum memory limit for OpenLiteSpeed in Swarm (matching ADR 0031 / EDGE_PROXIES). */
const OPENLITESPEED_MIN_MEMORY_MB = 256;

/** Resolves the configured edge proxy for a Swarm plan (`caddy` default when omitted). */
export function swarmEdgeProxy(plan: Pick<DeployPlan, "target">): EdgeProxy {
  if ("edge" in plan.target && plan.target.edge !== undefined) {
    return plan.target.edge;
  }
  return "caddy";
}

function tmpfsMounts(...targets: string[]): { type: "tmpfs"; target: string }[] {
  return targets.map((target) => ({ type: "tmpfs" as const, target }));
}

/** Shell lines that make folders in `/tmp` only Nginx's own user can open. */
function nginxPrivateFolders(...folders: string[]): string[] {
  return folders.map((folder) => `mkdir -p -m 0700 ${folder}`);
}

/**
 * Shell function `version`: copies the version `stamp` wrote to where OpenLiteSpeed serves it, when
 * it changed. OpenLiteSpeed refuses a configuration that names a missing file, and on a first deploy
 * there is no version until the app runs, so until then the copy is empty.
 */
function openLiteSpeedVersionCopy(): string[] {
  const copy = OPENLITESPEED_VERSION_FILE;
  return [
    "version() {",
    `  now="$(cat ${SWARM_EDGE_VERSION_DIR}/version 2>/dev/null || true)"`,
    `  if [ -e ${copy} ] && [ "$now" = "$(cat ${copy})" ]; then return 0; fi`,
    `  printf '%s\\n' "$now" > ${copy}.new && chmod 0644 ${copy}.new && mv -f ${copy}.new ${copy}`,
    "}",
  ];
}

/**
 * Shell lines that check OpenLiteSpeed's configuration before it starts, again for up to a minute: it
 * refuses one whose `app` has no address yet, and Swarm starts a stack's services in no order.
 */
function openLiteSpeedFirstCheck(): string[] {
  return [
    "tries=0",
    "until check; do",
    '  tries=$((tries + 1)); if [ "$tries" -ge 30 ]; then exit 1; fi',
    "  sleep 2",
    "done",
  ];
}

/**
 * Shell snippet (after Compose turns `$$` into `$`) that decodes base64 `OPSCREW_ORIGIN_TLS`
 * into `${SWARM_EDGE_TLS_DIR}/{origin.pem,origin.key,pull.pem}` with `umask 077` and unsets it.
 */
function originTlsDecodeLines(dir: string): string[] {
  const variable = PORTAINER_STACK_VARIABLES.originTls;
  const awkProg = [
    'BEGIN { f = "origin.pem" }',
    '/-BEGIN [A-Z ]*PRIVATE KEY-/ { f = "origin.key" }',
    '/-BEGIN CERTIFICATE-/ && f == "origin.key" { f = "pull.pem" }',
    `{ print > ("${dir}/" f) }`,
  ].join(" ");
  return [
    `if [ -z "$${variable}" ]; then echo "${variable} is missing" >&2; exit 1; fi`,
    `printf '%s' "$${variable}" | base64 -d | awk '${awkProg}'`,
    `unset ${variable}`,
  ];
}

/**
 * Shell snippet validating `OPSCREW_BASIC_AUTH` (`<user>:<bcrypt>`) and writing the htpasswd file
 * into `${SWARM_EDGE_AUTH_DIR}/${BASIC_AUTH_FILE.nginx}` with `umask 077`, then unsetting it.
 */
function htpasswdWriteLines(
  dir: string,
  site: { realm: string; healthPath: string },
  options: { chmodGroupReadable?: boolean } = {},
): string[] {
  const variable = PORTAINER_STACK_VARIABLES.basicAuth;
  const target = `${dir}/${BASIC_AUTH_FILE.nginx}`;
  return [
    `IFS=: read -r _ba_user _ba_hash <<EOF\n$${variable}\nEOF`,
    basicAuthShellCheck(`echo "${variable} is missing or invalid" >&2; exit 1`),
    `${basicAuthShellRender("nginx", site)} > "${target}"`,
    ...(options.chmodGroupReadable === true
      ? [`chgrp nogroup "${target}" && chmod 0640 "${target}"`]
      : []),
    `unset _ba_user _ba_hash ${variable}`,
  ];
}

/**
 * Shell function `certificate`: puts certbot's certificate where OpenLiteSpeed's configuration names
 * it, or until there is one the placeholder, since OpenLiteSpeed refuses a missing file and certbot
 * needs the running web server for the first.
 */
function openLiteSpeedCertificate(app: string): string[] {
  const { certificate, key } = OPENLITESPEED_CERTIFICATE;
  const live = certbotLive(app);
  const copy = (from: string, to: string) => `cp ${from} ${to}.new && mv -f ${to}.new ${to}`;
  const placeholder = "/usr/local/lsws/conf/default.invalid";
  return [
    "certificate() (",
    "  umask 077",
    `  if [ -s ${live}/fullchain.pem ] && [ -s ${live}/privkey.pem ]; then`,
    `    ${copy(`${live}/fullchain.pem`, certificate)}`,
    `    ${copy(`${live}/privkey.pem`, key)}`,
    "  else",
    `    ${copy(`${placeholder}.pem`, certificate)}`,
    `    ${copy(`${placeholder}.key`, key)}`,
    "  fi",
    ")",
    "certificate",
  ];
}

/**
 * Shell lines that hand certbot's certificate on to Nginx ({@link NGINX_CERTIFICATE}) within seconds
 * of each new one, in the background.
 */
function certbotForNginx(app: string): string[] {
  const live = certbotLive(app);
  return [
    "hand_on() {",
    "  last=",
    "  while :; do",
    `    now="$(cat ${live}/fullchain.pem ${live}/privkey.pem 2>/dev/null | sha256sum)"`,
    `    if [ -s ${live}/privkey.pem ] && [ "$now" != "$last" ]; then`,
    `      rm -f ${NGINX_CERTIFICATE}.new`,
    `      (umask 077; cat ${live}/fullchain.pem ${live}/privkey.pem > ${NGINX_CERTIFICATE}.new)`,
    `      chown ${NGINX_USER} ${NGINX_CERTIFICATE}.new && mv -f ${NGINX_CERTIFICATE}.new ${NGINX_CERTIFICATE} && last="$now"`,
    "    fi",
    "    sleep 5",
    "  done",
    "}",
    "hand_on &",
  ];
}

/**
 * Renders the `dataNodeId`-pinned `certbot` webroot sidecar service (FR-11319) shared by both Nginx
 * and OpenLiteSpeed on Docker Swarm when direct HTTPS uses ACME instead of Origin TLS. Swarm starts
 * it beside the web server, so it waits until that serves the challenges' folder; a certificate it
 * can't get it asks for again every 15 minutes, below Let's Encrypt's five failures an hour.
 */
export function renderSwarmCertbotService(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail">,
  edge: "nginx" | "openlitespeed",
): Record<string, unknown> {
  const hosts = siteHosts(plan);
  const challenges = `${ACME_WEBROOT}/.well-known/acme-challenge`;
  const address = edge === "nginx" ? `nginx:${NGINX_PORTS.http}` : "openlitespeed:80";
  const script = [
    "set -eu",
    "trap 'exit 0' TERM INT",
    `mkdir -p ${challenges} ${RELOAD_DIR} /tmp/certbot/work /tmp/certbot/logs`,
    ...(edge === "nginx" ? certbotForNginx(plan.app.name) : []),
    `echo ready > ${challenges}/opscrew-ready`,
    `until wget -q -T 5 -O /dev/null --header 'Host: ${hosts[0]}' http://${address}/.well-known/acme-challenge/opscrew-ready 2>/dev/null; do sleep 2 & wait $!; done`,
    `until certbot ${certbotCertonly(plan.app.name, hosts, ctx.acmeEmail)}; do sleep 900 & wait $!; done`,
    certbotRenewBefore(plan.app.name),
    CERTBOT_LOOP,
  ].join("\n");
  return {
    image: IMAGES.certbot.ref,
    entrypoint: ["/bin/sh", "-c", composeLiteral(script)],
    volumes: [
      `letsencrypt:${LETSENCRYPT}`,
      `acme_webroot:${ACME_WEBROOT}`,
      `edge_reload:${RELOAD_DIR}`,
      ...tmpfsMounts("/tmp"),
    ],
    cap_drop: ["ALL"],
    ...(edge === "nginx" ? { cap_add: ["CHOWN"] } : {}),
    logging: serviceLogging(),
  };
}

/** Rendered Swarm edge proxy artifact (service definition, optional certbot, config files, volumes). */
export interface RenderedSwarmEdge {
  /** Primary edge service key in `services:` (`"nginx"` or `"openlitespeed"`). */
  serviceName: "nginx" | "openlitespeed";
  /** Raw Swarm service spec (passed through `toSwarmService` by `renderSwarmStack`). */
  service: Record<string, unknown>;
  /** Memory limit (MB) for the edge service. */
  memoryMb: number;
  /** Whether the edge service must update `stop-first` (true when binding host ports 80/443). */
  stopFirst: boolean;
  /** Optional `dataNodeId`-pinned certbot sidecar service when direct HTTPS uses ACME webroot. */
  certbot?: {
    service: Record<string, unknown>;
    memoryMb: number;
  };
  /** OpenLiteSpeed's relay, which its WebSockets go through. */
  relay?: {
    name: string;
    service: Record<string, unknown>;
    memoryMb: number;
  };
  /** Config files bound into the Swarm stack (`configs:` map entries). */
  configs: Map<string, string>;
  /** Named volumes to declare at top level (`version` plus optional certbot volumes). */
  volumes: string[];
}

function nginxSecurityHeaders(httpsOrTunnel: boolean): string[] {
  return [
    ...(httpsOrTunnel ? [`\t\tadd_header Strict-Transport-Security "${HSTS}" always;`] : []),
    ...BASELINE_HEADERS.map(([name, value]) => `\t\tadd_header ${name} "${value}" always;`),
  ];
}

/** The addresses a connector or the user's own proxy reaches the Swarm edge from. */
const PRIVATE_RANGES = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7",
] as const;

/**
 * The Cloudflare header the app keeps getting: behind a tunnel from its connector in the stack, and
 * with Cloudflare's client certificate, which every request served then shows. None otherwise.
 */
function swarmEdgeAddressHeader(web: PortainerWeb, originTls: boolean) {
  if (web.mode === "tunnel") return { ...TUNNEL_ADDRESS_HEADER, ranges: PRIVATE_RANGES };
  return originTls ? { ...TUNNEL_ADDRESS_HEADER, ranges: ["0.0.0.0/0", "::/0"] } : undefined;
}

/**
 * How nginx works out the visitor's address (`$remote_addr`): from Cloudflare's header where
 * `edge` names one, and behind the user's own proxy from the end of `X-Forwarded-For`, which
 * `$opscrew_forwarded` then extends as that proxy sent it.
 */
function nginxClientAddressLines(edge: EdgeAddressHeader | undefined, ownProxy: boolean): string[] {
  if (edge?.ranges !== undefined) {
    return [
      ...edge.ranges.map((range) => `\tset_real_ip_from ${range};`),
      `\treal_ip_header ${edge.name};`,
      "",
    ];
  }
  if (!ownProxy) return [];
  return [
    ...PRIVATE_RANGES.map((range) => `\tset_real_ip_from ${range};`),
    "\treal_ip_header X-Forwarded-For;",
    "\treal_ip_recursive on;",
    "\tgeo $realip_remote_addr $opscrew_from_proxy {",
    "\t\tdefault 0;",
    ...PRIVATE_RANGES.map((range) => `\t\t${range} 1;`),
    "\t}",
    '\tmap "$opscrew_from_proxy:$http_x_forwarded_for" $opscrew_forwarded {',
    '\t\t"~^1:(.+)$" "$1, $realip_remote_addr";',
    "\t\tdefault $realip_remote_addr;",
    "\t}",
    "",
  ];
}

/**
 * The headers about the visitor and the site that nginx sends the app, as the shared edge's do
 * (`edge/client-address.ts`). Behind the user's own proxy the site's headers are that proxy's.
 */
function nginxForwardedLines(web: PortainerWeb, edge: EdgeAddressHeader | undefined): string[] {
  const ownProxy = web.mode === "proxy";
  return [
    "\t\t\tproxy_set_header X-Real-IP $remote_addr;",
    `\t\t\tproxy_set_header X-Forwarded-For ${ownProxy ? "$opscrew_forwarded" : "$remote_addr"};`,
    ...removedAddressHeaders(edge).map((name) => `\t\t\tproxy_set_header ${name} "";`),
    `\t\t\tproxy_set_header X-Forwarded-Proto ${web.mode === "tunnel" ? "https" : "$scheme"};`,
    ...(ownProxy
      ? []
      : [
          "\t\t\tproxy_set_header X-Forwarded-Host $host;",
          ...SITE_HEADERS.map((name) => `\t\t\tproxy_set_header ${name} "";`),
        ]),
  ];
}

function nginxProxyLocationLines(appPort: number, forwarded: readonly string[]): string[] {
  return [
    `\t\t\tset $upstream http://app:${appPort};`,
    "\t\t\tproxy_pass $upstream;",
    "\t\t\tproxy_http_version 1.1;",
    // As they come: Nginx's temporary files are in the service's memory, which a large one fills.
    "\t\t\tproxy_request_buffering off;",
    "\t\t\tproxy_buffering off;",
    "\t\t\tproxy_set_header Host $host;",
    ...forwarded,
    "\t\t\tproxy_set_header Upgrade $http_upgrade;",
    "\t\t\tproxy_set_header Connection $connection_upgrade;",
  ];
}

/**
 * Renders the Swarm Nginx edge service (`target.edge: "nginx"`, FR-11319):
 * - Dedicated `nginx` service on the `edge` overlay network
 * - `resolver 127.0.0.11 valid=10s ipv6=off;` + dynamic `$upstream` proxy to `app:<port>`
 * - Request bodies and answers go on as they come, never to a file in memory
 * - HTTP Basic Auth in memory (`/tmp/opscrew-auth/basic-auth.htpasswd`) when `security.basicAuth` is set
 * - `/.well-known/opscrew-version` served from `${VERSION_VOLUME}:ro` without Basic Auth
 * - Supports Cloudflare Tunnel, proxy port, tmpfs Origin Cert (`OPSCREW_ORIGIN_TLS`), and
 *   `dataNodeId`-pinned `certbot` TLS renewal sidecar.
 */
export function renderSwarmNginxEdge(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  input: { web: PortainerWeb; appPort: number; versionVolume: string },
): RenderedSwarmEdge {
  const { web, appPort, versionVolume } = input;
  const hosts = siteHosts(plan);
  const serverName = hosts.length > 0 ? hosts.join(" ") : "_";
  const basicAuth = basicAuthSiteFor(plan, "nginx");
  const usesOriginTls = web.mode === "caddy" && ctx.originTls !== undefined;
  const usesCertbot = web.mode === "caddy" && ctx.originTls === undefined && hosts.length > 0;
  const usesHttps = usesOriginTls || usesCertbot;
  const httpsOrTunnel = usesHttps || web.mode === "tunnel";
  const maxBodyMb = plan.app.maxBodyMb ?? 10;
  const edgeAddress = swarmEdgeAddressHeader(web, usesOriginTls);
  const forwarded = nginxForwardedLines(web, edgeAddress);

  const versionLocation = [
    `\t\tlocation = ${PORTAINER_VERSION_PATH} {`,
    "\t\t\tauth_basic off;",
    "\t\t\tdefault_type text/plain;",
    `\t\t\talias ${SWARM_EDGE_VERSION_DIR}/version;`,
    "\t\t}",
  ];

  const healthLocation =
    basicAuth === undefined
      ? []
      : [
          `\t\tlocation = ${basicAuth.healthPath} {`,
          "\t\t\tauth_basic off;",
          ...nginxProxyLocationLines(appPort, forwarded),
          "\t\t}",
        ];

  const appLocation = [
    "\t\tlocation / {",
    ...(basicAuth === undefined
      ? []
      : [
          `\t\t\tauth_basic "${basicAuth.realm}";`,
          `\t\t\tauth_basic_user_file ${SWARM_NGINX_AUTH_DIR}/${BASIC_AUTH_FILE.nginx};`,
        ]),
    ...nginxProxyLocationLines(appPort, forwarded),
    "\t\t}",
  ];

  const acmeLocation = [
    "\t\tlocation ^~ /.well-known/acme-challenge/ {",
    "\t\t\tauth_basic off;",
    `\t\t\troot ${ACME_WEBROOT};`,
    "\t\t}",
  ];

  const servers: string[] = [];
  if (usesHttps) {
    const certPath = usesOriginTls ? `${SWARM_NGINX_TLS_DIR}/origin.pem` : "$opscrew_certificate";
    const keyPath = usesOriginTls ? `${SWARM_NGINX_TLS_DIR}/origin.key` : "$opscrew_certificate";
    servers.push(
      "\tserver {",
      `\t\tlisten ${NGINX_PORTS.http};`,
      `\t\tserver_name ${serverName};`,
      ...versionLocation,
      ...(usesCertbot ? acmeLocation : []),
      "\t\tlocation / {",
      "\t\t\treturn 308 https://$host$request_uri;",
      "\t\t}",
      "\t}",
      "",
      "\tserver {",
      `\t\tlisten ${NGINX_PORTS.https} ssl;`,
      `\t\tlisten ${NGINX_PORTS.https} quic;`,
      `\t\tserver_name ${serverName};`,
      `\t\tssl_certificate ${certPath};`,
      `\t\tssl_certificate_key ${keyPath};`,
      ...(usesOriginTls
        ? [
            `\t\tssl_client_certificate ${SWARM_NGINX_TLS_DIR}/pull.pem;`,
            "\t\tssl_verify_client on;",
          ]
        : []),
      ...nginxSecurityHeaders(true),
      ...versionLocation,
      ...healthLocation,
      ...appLocation,
      "\t}",
    );
  } else {
    servers.push(
      "\tserver {",
      `\t\tlisten ${NGINX_PORTS.http};`,
      `\t\tserver_name ${serverName};`,
      ...nginxSecurityHeaders(httpsOrTunnel),
      ...versionLocation,
      ...healthLocation,
      ...appLocation,
      "\t}",
    );
  }

  const nginxConf = [
    "# Generated by OpsCrew for Docker Swarm (target.edge: nginx, FR-11319).",
    "worker_processes auto;",
    "pid /tmp/nginx.pid;",
    "error_log stderr crit;",
    "",
    "events {",
    "\tworker_connections 1024;",
    "}",
    "",
    "http {",
    "\tinclude /etc/nginx/mime.types;",
    "\tdefault_type application/octet-stream;",
    "\taccess_log off;",
    "\tserver_tokens off;",
    "\thttp2 on;",
    `\tclient_max_body_size ${maxBodyMb}m;`,
    "\tclient_body_temp_path /tmp/client_temp;",
    "\tproxy_temp_path /tmp/proxy_temp;",
    "\tfastcgi_temp_path /tmp/fastcgi_temp;",
    "\tuwsgi_temp_path /tmp/uwsgi_temp;",
    "\tscgi_temp_path /tmp/scgi_temp;",
    "",
    "\tssl_protocols TLSv1.2 TLSv1.3;",
    "\tssl_ecdh_curve X25519MLKEM768:X25519:prime256v1:secp384r1;",
    `\tssl_ciphers ${MOZILLA_CIPHERS};`,
    "\tssl_prefer_server_ciphers off;",
    "\tssl_session_timeout 1d;",
    "\tssl_session_cache shared:opscrew_tls:10m;",
    "\tssl_session_tickets off;",
    "",
    "\tmap $http_upgrade $connection_upgrade {",
    "\t\tdefault upgrade;",
    '\t\t"" close;',
    "\t}",
    "",
    ...(usesCertbot
      ? [
          "\t# In a variable, so it is read at each handshake: certbot gets the first one once Nginx runs.",
          "\tmap $https $opscrew_certificate {",
          `\t\tdefault ${NGINX_CERTIFICATE};`,
          "\t}",
          "",
        ]
      : []),
    ...nginxClientAddressLines(edgeAddress, web.mode === "proxy"),
    "\t# Docker Swarm embedded DNS for dynamic upstream re-resolution across rolling updates.",
    "\tresolver 127.0.0.11 valid=10s ipv6=off;",
    "",
    ...servers,
    "}",
    "",
  ].join("\n");

  const ports =
    web.mode === "tunnel"
      ? undefined
      : web.mode === "proxy"
        ? [`${web.port}:${NGINX_PORTS.http}`]
        : [`80:${NGINX_PORTS.http}`, `443:${NGINX_PORTS.https}`, `443:${NGINX_PORTS.https}/udp`];

  const env: Record<string, string> = {};
  const initLines: string[] = [];
  if (usesOriginTls || basicAuth !== undefined) {
    initLines.push("set -e", "umask 077");
  }
  if (usesOriginTls) {
    env[PORTAINER_STACK_VARIABLES.originTls] = `\${${PORTAINER_STACK_VARIABLES.originTls}}`;
    initLines.push(
      ...nginxPrivateFolders(SWARM_NGINX_TLS_DIR),
      ...originTlsDecodeLines(SWARM_NGINX_TLS_DIR),
    );
  }
  if (basicAuth !== undefined) {
    env[PORTAINER_STACK_VARIABLES.basicAuth] = `\${${PORTAINER_STACK_VARIABLES.basicAuth}}`;
    initLines.push(
      ...nginxPrivateFolders(SWARM_NGINX_AUTH_DIR),
      ...htpasswdWriteLines(SWARM_NGINX_AUTH_DIR, basicAuth),
    );
  }
  const entrypointScript = [...initLines, "exec nginx -g 'daemon off;'"].join("\n");

  const volumes: unknown[] = [
    `${versionVolume}:${SWARM_EDGE_VERSION_DIR}:ro`,
    ...(usesCertbot ? [`letsencrypt:${LETSENCRYPT}:ro`, `acme_webroot:${ACME_WEBROOT}:ro`] : []),
    ...tmpfsMounts("/tmp"),
  ];

  const service: Record<string, unknown> = {
    image: IMAGES.nginx.ref,
    ...(ports === undefined ? {} : { ports }),
    ...(Object.keys(env).length === 0 ? {} : { environment: env }),
    entrypoint: ["/bin/sh", "-c", composeLiteral(entrypointScript)],
    configs: [{ source: "nginx_conf", target: "/etc/nginx/nginx.conf" }],
    volumes,
    read_only: true,
    cap_drop: ["ALL"],
    healthcheck: NGINX_HEALTHCHECK,
    logging: serviceLogging(),
  };

  const configs = new Map<string, string>([["nginx_conf", nginxConf]]);
  const namedVolumes = [versionVolume, ...(usesCertbot ? SWARM_CERTBOT_VOLUMES : [])];
  return {
    serviceName: "nginx",
    service,
    memoryMb: caddyMemoryMb(plan),
    stopFirst: web.mode === "caddy",
    ...(usesCertbot
      ? {
          certbot: {
            service: renderSwarmCertbotService(plan, ctx, "nginx"),
            memoryMb: CERTBOT_MEMORY_MB,
          },
        }
      : {}),
    configs,
    volumes: namedVolumes,
  };
}

/**
 * Renders the Swarm OpenLiteSpeed edge service (`target.edge: "openlitespeed"`, FR-11319, ADR 0031):
 * - Dedicated `openlitespeed` service on the `edge` overlay network
 * - `init: true` + ADR 0031 PID-1 wrapper loop (watches `openlitespeed (lshttpd - main)`, checks
 *   config with `openlitespeed -t`, reloads gracefully via `SIGUSR1`)
 * - Page cache off (`enableCache 0`, `enablePrivateCache 0`), admin console off
 * - Tmpfs HTTP Basic Auth (`/run/opscrew-auth/basic-auth.htpasswd`) when `security.basicAuth` is set
 * - `/.well-known/opscrew-version` served from `${VERSION_VOLUME}:ro` without Basic Auth
 * - Supports Cloudflare Tunnel, proxy port, tmpfs Origin Cert (`OPSCREW_ORIGIN_TLS`), and
 *   `dataNodeId`-pinned `certbot` TLS renewal sidecar.
 */
export function renderSwarmOpenLiteSpeedEdge(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  input: { web: PortainerWeb; appPort: number; versionVolume: string },
): RenderedSwarmEdge {
  const { web, appPort, versionVolume } = input;
  const hosts = siteHosts(plan);
  const hostMap = hosts.length > 0 ? hosts.join(", ") : "*";
  const basicAuth = basicAuthSiteFor(plan, "openlitespeed");
  const usesOriginTls = web.mode === "caddy" && ctx.originTls !== undefined;
  const usesCertbot = web.mode === "caddy" && ctx.originTls === undefined && hosts.length > 0;
  const usesHttps = usesOriginTls || usesCertbot;
  const httpsOrTunnel = usesHttps || web.mode === "tunnel";

  const headers = [
    ...(httpsOrTunnel ? [`Header set Strict-Transport-Security "${HSTS}"`] : []),
    ...BASELINE_HEADERS.map(([name, value]) => `Header set ${name} "${value}"`),
    // As the shared edge's: OpenLiteSpeed sends `X-Forwarded-For` itself and no `X-Real-IP`.
    ...[
      "X-Real-IP",
      ...removedAddressHeaders(swarmEdgeAddressHeader(web, usesOriginTls)),
      ...UNDERSCORED_ADDRESS_HEADERS,
      "X-Forwarded-For",
      "X-Forwarded-Host",
      "X-Forwarded-Proto",
      ...(web.mode === "proxy" ? [] : SITE_HEADERS),
      ...UNDERSCORED_SITE_HEADERS,
    ].map((name) => `RequestHeader unset ${name}`),
  ];

  const certPath = usesOriginTls
    ? `${SWARM_EDGE_TLS_DIR}/origin.pem`
    : OPENLITESPEED_CERTIFICATE.certificate;
  const keyPath = usesOriginTls
    ? `${SWARM_EDGE_TLS_DIR}/origin.key`
    : OPENLITESPEED_CERTIFICATE.key;

  const tlsLines = [
    "  certChain               1",
    "  sslProtocol             24",
    "  enableECDHE             1",
    `  ciphers                 ${MOZILLA_CIPHERS}`,
  ];

  const httpdConf = [
    "# Generated by OpsCrew for Docker Swarm (target.edge: openlitespeed, ADR 0031, FR-11319).",
    "serverName                opscrew",
    "user                      nobody",
    "group                     nogroup",
    "autoRestart               1",
    "inMemBufSize              60M",
    "swappingDir               /tmp/lshttpd/swap",
    "gracefulRestartTimeout    300",
    "mime                      conf/mime.properties",
    "showVersionNumber         2",
    "disableWebAdmin           1",
    "",
    "errorlog /usr/local/lsws/logs/error.log {",
    "  logLevel                NOTICE",
    "  debugLevel              0",
    "  rollingSize             10M",
    "  keepDays                7",
    "}",
    "",
    "accessLog /dev/null {",
    "  rollingSize             0",
    "}",
    "",
    "tuning {",
    "  connTimeout             300",
    "  maxReqBodySize          2047M",
    "  quicEnable              1",
    `  quicShmDir              ${QUIC_SHM_DIR}`,
    "}",
    "",
    "accessControl {",
    "  allow                   ALL",
    "}",
    "",
    "# Page cache OFF by default (ADR 0031 D4).",
    "module cache {",
    "  ls_enabled              1",
    "  enableCache             0",
    "  enablePrivateCache      0",
    "  storagePath             /usr/local/lsws/cachedata",
    "}",
    "",
    `virtualHost ${plan.app.name} {`,
    "  vhRoot                  /var/www/",
    "  configFile              /usr/local/lsws/conf/app.vhconf",
    "}",
    "",
    "listener HTTP {",
    "  address                 *:80",
    "  secure                  0",
    `  map                     ${plan.app.name} ${hostMap}`,
    "}",
    ...(usesHttps
      ? [
          "",
          "listener HTTPS {",
          "  address                 *:443",
          "  secure                  1",
          "  keyFile                 /usr/local/lsws/conf/default.invalid.key",
          "  certFile                /usr/local/lsws/conf/default.invalid.pem",
          ...tlsLines,
          `  map                     ${plan.app.name} ${hostMap}`,
          "}",
        ]
      : []),
    "",
  ].join("\n");

  const rewriteRules: string[] = [];
  if (usesHttps) {
    rewriteRules.push(
      "RewriteCond %{HTTPS} !on",
      `RewriteCond %{REQUEST_URI} !^${escapeRegExp(PORTAINER_VERSION_PATH)}$`,
      ...(usesCertbot ? ["RewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/"] : []),
      "RewriteRule ^(.*)$ https://%{HTTP_HOST}$1 [R=308,L]",
    );
  } else if (web.mode === "tunnel") {
    rewriteRules.push(
      "RewriteCond %{HTTP:Cf-Visitor} :.http[^s]",
      `RewriteCond %{REQUEST_URI} !^${escapeRegExp(PORTAINER_VERSION_PATH)}$`,
      "RewriteRule ^(.*)$ https://%{HTTP_HOST}$1 [R=308,L]",
    );
  }

  const vhconf = [
    "docRoot                   /var/www/opscrew/",
    "enableGzip                0",
    "",
    "extprocessor app_backend {",
    "  type                    proxy",
    `  address                 app:${appPort}`,
    "  maxConns                1000",
    "  pcKeepAliveTimeout      60",
    "  initTimeout             60",
    "  retryTimeout            0",
    "  respBuffer              0",
    "}",
    "",
    ...(basicAuth === undefined
      ? []
      : [
          "realm opscrew_basic_auth {",
          "  userDB {",
          `    location              ${SWARM_EDGE_AUTH_DIR}/${BASIC_AUTH_FILE.openlitespeed}`,
          "    maxCacheSize          200",
          "    cacheTimeout          60",
          "  }",
          "}",
          "",
        ]),
    "# Version endpoint served from VERSION_VOLUME:ro without Basic Auth (FR-11319).",
    `context ${PORTAINER_VERSION_PATH} {`,
    `  location                ${OPENLITESPEED_VERSION_FILE}`,
    "  allowBrowse             1",
    "}",
    "",
    ...(basicAuth === undefined
      ? []
      : [
          "# Health check route left open without Basic Auth.",
          `context exp:^${escapeRegExp(basicAuth.healthPath)}$ {`,
          "  type                    proxy",
          "  handler                 app_backend",
          "  addDefaultCharset       off",
          "  extraHeaders            <<<END_extraHeaders",
          ...headers,
          "  END_extraHeaders",
          "}",
          "",
        ]),
    ...(usesCertbot
      ? [
          "context exp:^/(\\.well-known/acme-challenge/[^/]+)$ {",
          `  location                ${ACME_WEBROOT}/$1`,
          "  allowBrowse             1",
          "}",
          "",
        ]
      : []),
    "context / {",
    "  type                    proxy",
    "  handler                 app_backend",
    "  addDefaultCharset       off",
    ...(basicAuth === undefined
      ? []
      : [
          "  realm                   opscrew_basic_auth",
          `  authName                ${basicAuth.realm}`,
          "  required                valid-user",
        ]),
    "  extraHeaders            <<<END_extraHeaders",
    ...headers,
    "  END_extraHeaders",
    "}",
    "",
    "rewrite {",
    "  enable                  1",
    "  autoLoadHtaccess        0",
    "  rules                   <<<END_rules",
    ...rewriteRules,
    "# WebSockets: an Upgrade request reaches the app as one.",
    ...webSocketRules(
      {
        scheme: httpsOrTunnel || web.mode === "proxy" ? "https" : "http",
        // Behind your own proxy its `X-Forwarded-For` goes on, the connection's address after it.
        keep:
          swarmEdgeAddressHeader(web, usesOriginTls)?.name ??
          (web.mode === "proxy" ? "X-Forwarded-For" : undefined),
        upstream: `app:${appPort}`,
        client: "%{REMOTE_ADDR}",
      },
      [`^${escapeRegExp(PORTAINER_VERSION_PATH)}$`, ...(usesCertbot ? [ACME_CHALLENGES] : [])],
    ),
    "  END_rules",
    "}",
    "",
    ...(usesHttps
      ? [
          "vhssl {",
          `  certFile                ${certPath}`,
          `  keyFile                 ${keyPath}`,
          ...(usesOriginTls
            ? [
                "  clientVerify            2",
                "  verifyDepth             1",
                `  CACertFile              ${SWARM_EDGE_TLS_DIR}/pull.pem`,
              ]
            : []),
          ...tlsLines,
          "}",
          "",
        ]
      : []),
    "# Page cache OFF by default (ADR 0031 D4).",
    "module cache {",
    "  ls_enabled              1",
    "  param                   <<<END_param",
    "enableCache             0",
    "enablePrivateCache      0",
    `storagePath             /usr/local/lsws/cachedata/${plan.app.name}`,
    "  END_param",
    "}",
    "",
  ].join("\n");

  const env: Record<string, string> = {};
  const initLines: string[] = [
    "set -eu",
    "mkdir -p /tmp/lshttpd /var/www/opscrew /usr/local/lsws/conf",
    "cp /etc/opscrew/httpd_config.conf /usr/local/lsws/conf/httpd_config.conf",
    "cp /etc/opscrew/app.vhconf /usr/local/lsws/conf/app.vhconf",
    "cp /etc/opscrew/error.html /var/www/opscrew/opscrew-error.html",
  ];
  if (usesOriginTls) {
    env[PORTAINER_STACK_VARIABLES.originTls] = `\${${PORTAINER_STACK_VARIABLES.originTls}}`;
    initLines.push("(umask 077", ...originTlsDecodeLines(SWARM_EDGE_TLS_DIR), ")");
  }
  if (basicAuth !== undefined) {
    env[PORTAINER_STACK_VARIABLES.basicAuth] = `\${${PORTAINER_STACK_VARIABLES.basicAuth}}`;
    initLines.push(
      "(umask 077",
      ...htpasswdWriteLines(SWARM_EDGE_AUTH_DIR, basicAuth, { chmodGroupReadable: true }),
      ")",
    );
  }

  // ADR 0031 D1/D2 PID-1 wrapper loop: generate placeholder cert if HTTPS, run `openlitespeed -t`,
  // launch daemon, watch by process title, and handle certbot reload flag + graceful shutdown.
  const pid1Wrapper = [
    ...initLines,
    ...(usesHttps
      ? [
          "if [ ! -s /usr/local/lsws/conf/default.invalid.key ]; then",
          "  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj /CN=default.invalid -keyout /usr/local/lsws/conf/default.invalid.key -out /usr/local/lsws/conf/default.invalid.pem 2>/dev/null",
          "fi",
        ]
      : []),
    ...(usesCertbot ? openLiteSpeedCertificate(plan.app.name) : []),
    "running() { pgrep -f '^openlitespeed \\(lshttpd - main\\)' > /dev/null; }",
    'check() { out="$(/usr/local/lsws/bin/openlitespeed -t 2>&1)"; st=$?; [ "$st" -le 1 ] || { printf \'%s\\n\' "$out" >&2; return "$st"; }; }',
    `install -d -m 0755 -o nobody -g nogroup ${QUIC_SHM_DIR}`,
    ...openLiteSpeedVersionCopy(),
    "version",
    ...openLiteSpeedFirstCheck(),
    "rm -f /tmp/lshttpd/lshttpd.pid",
    "/usr/local/lsws/bin/openlitespeed",
    "for i in $(seq 1 30); do if running; then break; fi; sleep 1; done",
    'stop() { kill -TERM "$(cat /tmp/lshttpd/lshttpd.pid 2>/dev/null)" 2>/dev/null || true; while running; do sleep 1; done; exit 0; }',
    "trap stop TERM INT QUIT",
    "while running; do",
    "  sleep 5 &",
    "  wait $!",
    "  version",
    ...(usesCertbot
      ? [
          `  if [ -e ${RELOAD_DIR}/flag ]; then`,
          `    rm -f ${RELOAD_DIR}/flag`,
          "    certificate",
          '    if check; then kill -USR1 "$(cat /tmp/lshttpd/lshttpd.pid 2>/dev/null)" 2>/dev/null || true; fi',
          "  fi",
        ]
      : []),
    "done",
    "exit 1",
  ].join("\n");

  const ports =
    web.mode === "tunnel"
      ? undefined
      : web.mode === "proxy"
        ? [`${web.port}:80`]
        : ["80:80", "443:443", "443:443/udp"];

  const volumes: unknown[] = [
    `${versionVolume}:${SWARM_EDGE_VERSION_DIR}:ro`,
    ...(usesCertbot
      ? [
          `letsencrypt:${LETSENCRYPT}:ro`,
          `acme_webroot:${ACME_WEBROOT}:ro`,
          `edge_reload:${RELOAD_DIR}`,
        ]
      : []),
    ...tmpfsMounts(
      ...(usesOriginTls ? [SWARM_EDGE_TLS_DIR] : []),
      ...(basicAuth === undefined ? [] : [SWARM_EDGE_AUTH_DIR]),
    ),
  ];

  const service: Record<string, unknown> = {
    image: IMAGES.openlitespeed.ref,
    init: true,
    ...(ports === undefined ? {} : { ports }),
    ...(Object.keys(env).length === 0 ? {} : { environment: env }),
    entrypoint: ["/bin/sh", "-c", composeLiteral(pid1Wrapper)],
    configs: [
      { source: "ols_httpd", target: "/etc/opscrew/httpd_config.conf" },
      { source: "ols_vhconf", target: "/etc/opscrew/app.vhconf" },
      { source: "ols_error", target: "/etc/opscrew/error.html" },
    ],
    volumes,
    cap_drop: ["ALL"],
    cap_add: OPENLITESPEED_CAPABILITIES,
    healthcheck: OPENLITESPEED_HEALTHCHECK,
    logging: serviceLogging(),
  };

  const configs = new Map<string, string>([
    ["ols_httpd", httpdConf],
    ["ols_vhconf", vhconf],
    ["ols_error", OPENLITESPEED_ERROR_PAGE],
    [RELAY_SERVICE, RELAY_CONF],
  ]);
  const namedVolumes = [versionVolume, ...(usesCertbot ? SWARM_CERTBOT_VOLUMES : [])];
  return {
    serviceName: "openlitespeed",
    service,
    memoryMb: Math.max(caddyMemoryMb(plan), OPENLITESPEED_MIN_MEMORY_MB),
    relay: { name: RELAY_SERVICE, service: { ...relayService() }, memoryMb: NGINX_MEMORY_MB },
    stopFirst: web.mode === "caddy",
    ...(usesCertbot
      ? {
          certbot: {
            service: renderSwarmCertbotService(plan, ctx, "openlitespeed"),
            memoryMb: CERTBOT_MEMORY_MB,
          },
        }
      : {}),
    configs,
    volumes: namedVolumes,
  };
}
