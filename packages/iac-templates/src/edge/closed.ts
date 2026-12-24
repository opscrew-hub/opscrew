/**
 * The page of an app that `opscrew maintenance on` closed (feature 107): while
 * `/srv/edge/sites/<app>.closed` is there, Caddy, nginx and OpenLiteSpeed answer every host and path
 * of the app with it, as 503 with `Retry-After` and `Cache-Control: no-store`, and send nothing to
 * the app.
 *
 * The file is the switch and the page in one: the user's own (`opscrew/maintenance.html`) or OpsCrew's
 * ({@link CLOSED_PAGE_HTML}), sent as it is, without any template. So a server never has the one
 * without the other. It is in the folder of the site files, which every edge proxy mounts read-only and
 * the app's login writes: it outlives a restart of the proxy, of Docker and of the server, and needs
 * neither a mount nor a right that a server doesn't have already. Each request looks for it, so the
 * page comes and goes without a reload, and only for this app. When the proxy can't read it, it
 * answers with OpsCrew's page.
 */
import { escapeRegExp } from "@opscrew/core";
import { type DeployPlan, isCloudTarget, linuxGsmOf, webProcessOf } from "@opscrew/plan-schema";

/**
 * Whether `opscrew maintenance` can close the plan's app: it has a web part behind OpsCrew's own edge
 * on a server, one OpsCrew created or the user's own. Not a game server, whose players use no page,
 * nor this computer, a Portainer, a Swarm, a hosting account or a cloud without a server of the app's own.
 */
export function canClose(plan: DeployPlan): boolean {
  return (
    (isCloudTarget(plan.target) ||
      (plan.target.provider === "own" && plan.target.swarm !== true)) &&
    plan.gameServer === undefined &&
    linuxGsmOf(plan) === undefined &&
    webProcessOf(plan) !== undefined
  );
}

/** `Retry-After` in seconds on the closed page: nobody knows when the maintenance ends. */
export const CLOSED_RETRY_AFTER_SECONDS = 300;

/** What visitors read on OpsCrew's page. The reason of the maintenance is never on it. */
export const CLOSED_PAGE_MESSAGE =
  "This site is closed for planned maintenance. It will be back soon. Please try again later.";

/** OpsCrew's page, without any file from outside. A proxy's settings hold it on one line. */
export const CLOSED_PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Closed for maintenance</title></head><body><h1>Closed for maintenance</h1><p>${CLOSED_PAGE_MESSAGE}</p></body></html>`;

/** The same page as `opscrew maintenance page` writes it, for a person to change. */
export const CLOSED_PAGE_SOURCE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Closed for maintenance</title>
  </head>
  <body>
    <h1>Closed for maintenance</h1>
    <p>${CLOSED_PAGE_MESSAGE}</p>
  </body>
</html>
`;

/**
 * The header by which the scheduled check, the uptime Worker and `opscrew verify` know this page from
 * an app that is down (`check.mjs` and `worker.mjs` name it too).
 */
export const CLOSED_HEADER = "X-OpsCrew-Maintenance";

/** The headers of the page, besides its content type. */
const HEADERS = [
  ["Retry-After", String(CLOSED_RETRY_AFTER_SECONDS)],
  ["Cache-Control", "no-store"],
  [CLOSED_HEADER, "on"],
] as const;
/** The page's content type. */
export const CLOSED_HTML = "text/html; charset=utf-8";

/** The page's file name in the folder of the site files. */
export function closedPageName(app: string): string {
  return `${app}.closed`;
}

/** The file on a server that closes the app and holds its page. */
export function closedPageFile(app: string): string {
  return `/srv/edge/sites/${closedPageName(app)}`;
}

/** The line above the check in each proxy's site: a site on a server without it can't close. */
export const CLOSED_SITE_NOTE = "# While this app is closed (opscrew maintenance on): its page.";

/** Caddy's folder of the site files, in a matcher's or a file server's words. */
const CADDY_SITES = "/etc/caddy/sites";

/**
 * Caddy's lines: `route` goes above the site and `check` inside it. In Caddy's order `invoke` comes
 * before everything that may answer with the app or for it (`handle`, `route`, `respond`, `error`,
 * `abort`, `reverse_proxy`), in the user's additions too. Only their `redir` and `basic_auth` come
 * before it: they send a visitor on, or ask for a password first, and never reach the app. OpsCrew's
 * own password isn't asked for, by {@link caddyNotClosed} in its matcher.
 */
export function caddyClosedLines(app: string): { route: string[]; check: string[] } {
  const name = `opscrew_closed_${app}`;
  return {
    route: [...caddyClosedRoute(name, `/${closedPageName(app)}`, CADDY_SITES), ""],
    check: [
      `\t${CLOSED_SITE_NOTE}`,
      ...caddyFileMatcher("\t", "@opscrew_closed file", app),
      `\tinvoke @opscrew_closed ${name}`,
    ],
  };
}

/** A named route that answers with `file` below `root`, or with OpsCrew's page when it can't be read. */
export function caddyClosedRoute(name: string, file: string, root: string): string[] {
  return [
    `&(${name}) {`,
    "\troute {",
    `\t\theader Content-Type "${CLOSED_HTML}"`,
    ...HEADERS.map(([header, value]) => `\t\theader ${header} "${value}"`),
    // A file server answers only GET and HEAD, and a cached copy's check with 304.
    "\t\tmethod GET",
    "\t\trequest_header -If-*",
    "\t\trequest_header -Range",
    `\t\trewrite * ${file}`,
    "\t\tfile_server {",
    `\t\t\troot ${root}`,
    "\t\t\tstatus 503",
    "\t\t\tpass_thru",
    "\t\t}",
    `\t\trespond \`${CLOSED_PAGE_HTML}\` 503`,
    "\t}",
    "}",
  ];
}

function caddyFileMatcher(indent: string, head: string, app: string): string[] {
  return [
    `${indent}${head} {`,
    `${indent}\troot ${CADDY_SITES}`,
    `${indent}\ttry_files /${closedPageName(app)}`,
    `${indent}}`,
  ];
}

/** The condition in a Caddy matcher that the app isn't closed, one tab in. */
export function caddyNotClosed(app: string): string[] {
  return caddyFileMatcher("\t", "not file", app);
}

/** Escapes a string for a double-quoted nginx directive value. */
function nginxQuoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Where nginx's own redirect finds the page: a request from outside gets nothing else there. */
const NGINX_CLOSED = "/opscrew-closed-page";

/**
 * nginx's lines at the server's level, before anything else answers: the inner status 554 leads only
 * to the page. By a path, since nginx then reads the page as for a GET, whatever was asked. With
 * `acme`, certbot's challenges still pass, for a certificate first asked for while the app is closed.
 */
export function nginxClosedLines(app: string, acme = false): string[] {
  const root = "/etc/nginx/sites";
  const name = closedPageName(app);
  const headers = [
    "\t\tauth_basic off;",
    ...HEADERS.map(([header, value]) => `\t\tadd_header ${header} "${value}" always;`),
    `\t\tdefault_type "${CLOSED_HTML}";`,
  ];
  return [
    `\t${CLOSED_SITE_NOTE}`,
    `\terror_page 554 =503 ${NGINX_CLOSED};`,
    "\tset $opscrew_closed 0;",
    `\tif (-f ${root}/${name}) {`,
    "\t\tset $opscrew_closed 1;",
    "\t}",
    `\tif ($uri ${acme ? `~ ^(${NGINX_CLOSED}$|/\\.well-known/acme-challenge/)` : `= ${NGINX_CLOSED}`}) {`,
    "\t\tset $opscrew_closed 0;",
    "\t}",
    "\tif ($opscrew_closed) {",
    "\t\treturn 554;",
    "\t}",
    `\tlocation = ${NGINX_CLOSED} {`,
    "\t\tinternal;",
    ...headers,
    "\t\ttypes { }",
    "\t\tif_modified_since off;",
    "\t\tmax_ranges 0;",
    `\t\troot ${root};`,
    `\t\ttry_files /${name} @opscrew_closed;`,
    "\t}",
    "\tlocation @opscrew_closed {",
    ...headers,
    `\t\treturn 503 ${nginxQuoted(CLOSED_PAGE_HTML)};`,
    "\t}",
  ];
}

/**
 * OpenLiteSpeed's lines. Its virtual hosts answer a refusal with an error page they fetch through
 * their own rules, so `url` is the 503's page: `context` serves the file there, by a pattern, since
 * OpenLiteSpeed loads no context whose file isn't there yet; `rules` come first and refuse every request
 * while the file is there, and lead any other 503 to `errorPage`.
 */
export function openlitespeedClosed(
  app: string,
  errorPage: string,
  sites: string,
  acme: boolean,
): {
  url: string;
  context: { head: string; location: string; headers: string[] };
  rules: string[];
} {
  const name = closedPageName(app);
  const url = `/opscrew-page/${name}`;
  const here = `RewriteRule ^${escapeRegExp(url)}$`;
  return {
    url,
    context: {
      head: `context exp:^/opscrew-page/(${escapeRegExp(name)})$`,
      location: `${sites}/$1`,
      headers: [
        ...HEADERS.map(([header, value]) => `Header set ${header} "${value}"`),
        `Header set Content-Type "${CLOSED_HTML}"`,
      ],
    },
    rules: [
      CLOSED_SITE_NOTE,
      `RewriteCond ${sites}/${name} !-f`,
      `${here} ${errorPage} [L]`,
      `${here} - [L]`,
      `RewriteCond ${sites}/${name} -f`,
      ...(acme ? ["RewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/"] : []),
      "RewriteRule ^ - [R=503,L]",
    ],
  };
}
