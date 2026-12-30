// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Nginx, OpenLiteSpeed, and POSIX shell syntax, not JS templates.
/**
 * Non-Caddy web servers (`target.edge`: `nginx` and `openlitespeed`) on Docker Swarm (Feature 113,
 * T11314, FR-11319, Plan D9, ADR 0031).
 *
 * Security & Swarm invariants:
 * - Nginx (`nginxinc/nginx-unprivileged`): `resolver 127.0.0.11 valid=10s ipv6=off;` with dynamic
 *   variable-based `proxy_pass` to `http://app:<port>` so recreated Swarm service VIPs never stay
 *   cached; tmpfs HTTP Basic Auth (`/run/opscrew-auth`) when `security.basicAuth` is set; serves
 *   `/.well-known/opscrew-version` from `${VERSION_VOLUME}:ro` without Basic Auth.
 * - OpenLiteSpeed (`litespeedtech/openlitespeed`): ADR 0031 PID-1 wrapper loop with `init: true`,
 *   page cache off (`enableCache 0`, `enablePrivateCache 0`), admin console off, tmpfs Basic Auth,
 *   and `/.well-known/opscrew-version` served from `${VERSION_VOLUME}:ro` without Basic Auth.
 * - Both support Cloudflare Tunnel (`web.mode: "tunnel"`), tmpfs Origin Certificates
 *   (`OPSCREW_ORIGIN_TLS` decoded into `/run/opscrew-tls` tmpfs, never in Swarm `configs:`), and
 *   a `dataNodeId`-pinned `certbot` webroot TLS renewal sidecar (`replicas: 1`, `stop-first`).
 */
import { escapeRegExp } from "@opscrew/core";
import type { DeployPlan, PortainerWeb } from "@opscrew/plan-schema";
import { caddyMemoryMb, type EdgeProxy } from "../edge";
import {
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
} from "../edge/basic-auth";
import {
  ACME_WEBROOT,
  CERTBOT_LOOP,
  certbotCertonly,
  certbotLive,
  certbotRenewBefore,
  LETSENCRYPT,
  MOZILLA_CIPHERS,
  NGINX_HEALTHCHECK,
  NGINX_LOOP,
  NGINX_PORTS,
  RELOAD_DIR,
} from "../edge/nginx";
import {
  OPENLITESPEED_CAPABILITIES,
  OPENLITESPEED_ERROR_PAGE,
  OPENLITESPEED_HEALTHCHECK,
  QUIC_SHM_DIR,
} from "../edge/openlitespeed";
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
 * Renders the `dataNodeId`-pinned `certbot` webroot renewal sidecar service (FR-11319) shared by
 * both Nginx and OpenLiteSpeed on Docker Swarm when direct HTTPS uses ACME instead of Origin TLS.
 */
export function renderSwarmCertbotService(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail">,
): Record<string, unknown> {
  const hosts = siteHosts(plan);
  const certonly = certbotCertonly(plan.app.name, hosts, ctx.acmeEmail);
  const renewBefore = certbotRenewBefore(plan.app.name);
  const liveCert = `${certbotLive(plan.app.name)}/fullchain.pem`;
  const script = [
    "set -eu",
    `mkdir -p ${ACME_WEBROOT} ${RELOAD_DIR} /tmp/certbot/work /tmp/certbot/logs`,
    `if [ ! -s ${liveCert} ]; then`,
    `  certbot ${certonly} || true`,
    `  if [ -f ${LETSENCRYPT}/renewal/${plan.app.name}.conf ]; then ${renewBefore}; fi`,
    "fi",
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

function nginxProxyLocationLines(appPort: number): string[] {
  return [
    `\t\t\tset $upstream http://app:${appPort};`,
    "\t\t\tproxy_pass $upstream;",
    "\t\t\tproxy_http_version 1.1;",
    "\t\t\tproxy_set_header Host $host;",
    "\t\t\tproxy_set_header X-Real-IP $remote_addr;",
    "\t\t\tproxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "\t\t\tproxy_set_header X-Forwarded-Proto $scheme;",
    "\t\t\tproxy_set_header Upgrade $http_upgrade;",
    "\t\t\tproxy_set_header Connection $connection_upgrade;",
  ];
}

/**
 * Renders the Swarm Nginx edge service (`target.edge: "nginx"`, FR-11319):
 * - Dedicated `nginx` service on the `edge` overlay network
 * - `resolver 127.0.0.11 valid=10s ipv6=off;` + dynamic `$upstream` proxy to `app:<port>`
 * - Tmpfs HTTP Basic Auth (`/run/opscrew-auth/basic-auth.htpasswd`) when `security.basicAuth` is set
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
          ...nginxProxyLocationLines(appPort),
          "\t\t}",
        ];

  const appLocation = [
    "\t\tlocation / {",
    ...(basicAuth === undefined
      ? []
      : [
          `\t\t\tauth_basic "${basicAuth.realm}";`,
          `\t\t\tauth_basic_user_file ${SWARM_EDGE_AUTH_DIR}/${BASIC_AUTH_FILE.nginx};`,
        ]),
    ...nginxProxyLocationLines(appPort),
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
    const certPath = usesOriginTls
      ? `${SWARM_EDGE_TLS_DIR}/origin.pem`
      : `${certbotLive(plan.app.name)}/fullchain.pem`;
    const keyPath = usesOriginTls
      ? `${SWARM_EDGE_TLS_DIR}/origin.key`
      : `${certbotLive(plan.app.name)}/privkey.pem`;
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
            `\t\tssl_client_certificate ${SWARM_EDGE_TLS_DIR}/pull.pem;`,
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
    initLines.push(...originTlsDecodeLines(SWARM_EDGE_TLS_DIR));
  }
  if (basicAuth !== undefined) {
    env[PORTAINER_STACK_VARIABLES.basicAuth] = `\${${PORTAINER_STACK_VARIABLES.basicAuth}}`;
    initLines.push(...htpasswdWriteLines(SWARM_EDGE_AUTH_DIR, basicAuth));
  }
  const runCmd = usesCertbot ? NGINX_LOOP : "exec nginx -g 'daemon off;'";
  const entrypointScript = [...initLines, runCmd].join("\n");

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
      "/tmp",
      ...(usesOriginTls ? [SWARM_EDGE_TLS_DIR] : []),
      ...(basicAuth === undefined ? [] : [SWARM_EDGE_AUTH_DIR]),
    ),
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
            service: renderSwarmCertbotService(plan, ctx),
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
    "RequestHeader unset X-Forwarded-For",
    "RequestHeader unset X-Forwarded-Host",
    "RequestHeader unset X-Forwarded-Proto",
  ];

  const certPath = usesOriginTls
    ? `${SWARM_EDGE_TLS_DIR}/origin.pem`
    : `${certbotLive(plan.app.name)}/fullchain.pem`;
  const keyPath = usesOriginTls
    ? `${SWARM_EDGE_TLS_DIR}/origin.key`
    : `${certbotLive(plan.app.name)}/privkey.pem`;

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
    `  location                ${SWARM_EDGE_VERSION_DIR}/version`,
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
    "websocket / {",
    `  address                 app:${appPort}`,
    "}",
    "",
    ...(rewriteRules.length === 0
      ? []
      : [
          "rewrite {",
          "  enable                  1",
          "  autoLoadHtaccess        0",
          "  rules                   <<<END_rules",
          ...rewriteRules,
          "  END_rules",
          "}",
          "",
        ]),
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
    "running() { pgrep -f '^openlitespeed \\(lshttpd - main\\)' > /dev/null; }",
    'check() { out="$(/usr/local/lsws/bin/openlitespeed -t 2>&1)"; st=$?; [ "$st" -le 1 ] || { printf \'%s\\n\' "$out" >&2; return "$st"; }; }',
    `install -d -m 0755 -o nobody -g nogroup ${QUIC_SHM_DIR}`,
    "check || exit 1",
    "rm -f /tmp/lshttpd/lshttpd.pid",
    "/usr/local/lsws/bin/openlitespeed",
    "for i in $(seq 1 30); do if running; then break; fi; sleep 1; done",
    'stop() { kill -TERM "$(cat /tmp/lshttpd/lshttpd.pid 2>/dev/null)" 2>/dev/null || true; while running; do sleep 1; done; exit 0; }',
    "trap stop TERM INT QUIT",
    "while running; do",
    "  sleep 5 &",
    "  wait $!",
    ...(usesCertbot
      ? [
          `  if [ -e ${RELOAD_DIR}/flag ]; then`,
          `    rm -f ${RELOAD_DIR}/flag`,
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
  ]);
  const namedVolumes = [versionVolume, ...(usesCertbot ? SWARM_CERTBOT_VOLUMES : [])];
  return {
    serviceName: "openlitespeed",
    service,
    memoryMb: Math.max(caddyMemoryMb(plan), OPENLITESPEED_MIN_MEMORY_MB),
    stopFirst: web.mode === "caddy",
    ...(usesCertbot
      ? {
          certbot: {
            service: renderSwarmCertbotService(plan, ctx),
            memoryMb: CERTBOT_MEMORY_MB,
          },
        }
      : {}),
    configs,
    volumes: namedVolumes,
  };
}
