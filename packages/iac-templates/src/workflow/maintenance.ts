// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * What `opscrew maintenance on` and `off` do on each of an app's servers (feature 107), as lines of
 * POSIX sh run in the app's folder under the app's lock.
 *
 * Closing: {@link closeFrontLines} on every web server (`app`, with the proxy visitors reach, first),
 * then {@link stopLines} for the web copies and, after them, for the workers and cron. Opening is the
 * other way round: {@link startWebLines} on every web server, each copy checked directly while nobody
 * reaches it, then {@link startWorkerLines}, then {@link openLines}, `app` last. Every step can be cut
 * and run again, and until {@link openLines} ends on a server nobody reaches the app through it.
 */
import { CLOSED_FILE } from "@opscrew/core";
import { APP_SERVER, appCopyServers, type DeployPlan } from "@opscrew/plan-schema";
import {
  APP_KAMAL_PROXY_SERVICE,
  CLOSED_HEADER,
  CLOSED_HTML,
  CLOSED_SITE_NOTE,
  caddyClosedRoute,
  closedPageName,
  EDGE_PROXIES,
  edgeProxy,
} from "../edge";
import { usesManagedLoadBalancer } from "../load-balancer";
import { drainSecondsOf } from "../php/server";
import { IMAGES } from "../pins";
import { siteHosts } from "../runtime";
import { shellQuote } from "../runtime/services";
import { healthPath, processServices, scaledWorkers } from "./shared";
import {
  deployToProxy,
  idleWorkerFunctions,
  kamalProxy,
  proxyHosts,
  startProcesses,
} from "./switch";

/** One server of an app that `opscrew maintenance` closes. */
export interface MaintenanceServer {
  name: string;
  /** It runs a copy of the web process. */
  web: boolean;
  /**
   * Visitors' requests come in there: through the edge's proxy (`edge`), which shows the page from the
   * site files' folder, or straight from the provider's load balancer to the app's own kamal-proxy
   * (`balancer`), which gets a small page server beside it.
   */
  front?: "edge" | "balancer";
  /** Its workers, and cron on the app's own server. */
  workers: string[];
}

/** The app's servers `opscrew maintenance` closes one by one, `app` first; not those made on demand. */
export function maintenanceServers(plan: DeployPlan): MaintenanceServer[] {
  const balancer = usesManagedLoadBalancer(plan);
  return [APP_SERVER, ...appCopyServers(plan)].map((name) => {
    const web = name === APP_SERVER || (plan.app.servers?.includes(name) ?? false);
    const front = !web
      ? undefined
      : balancer
        ? ("balancer" as const)
        : name === APP_SERVER
          ? ("edge" as const)
          : undefined;
    return {
      name,
      web,
      ...(front === undefined ? {} : { front }),
      workers: processServices(plan, name),
    };
  });
}

/** The app's site on its server's proxy: the files' names in `sites`, and what shows it can close. */
export function maintenanceSite(plan: DeployPlan): { file: string; note: string; page: string } {
  const { name } = plan.app;
  return {
    file: `${name}.${EDGE_PROXIES[edgeProxy(plan)].site}`,
    note: CLOSED_SITE_NOTE,
    page: closedPageName(name),
  };
}

/** The page server's folder in the app's folder, only on servers behind a provider's load balancer. */
const PAGE_DIR = ".closed-page";

/** The page's file there, from the app's folder. */
export function closedPagePath(): string {
  return `${PAGE_DIR}/page.html`;
}

/** The page server's container, which is also its name on the app's network. */
export function closedPageContainer(app: string): string {
  return `${app}-closed-page`;
}

/** kamal-proxy's service that leads the site's hostnames to the page server. */
const pageService = (app: string) => `${app}-closed`;

const PAGE_PORT = 8080;

/**
 * The page server's Caddyfile: the page for everything, as 503. Only on the path the load balancer's
 * health check asks for it is a 200, or the load balancer would drop the server; the same page, since
 * that path may be the site's first one, and a visitor there can't be told from the check.
 */
export function closedPageCaddyfile(plan: DeployPlan): string {
  const name = "closed_page";
  return `${[
    "{",
    "\tadmin off",
    "\tauto_https off",
    "}",
    "",
    ...caddyClosedRoute(name, "/page.html", "/etc/caddy"),
    "",
    `http://:${PAGE_PORT} {`,
    `\thandle ${healthPath(plan)} {`,
    `\t\theader ${CLOSED_HEADER} "on"`,
    '\t\theader Cache-Control "no-store"',
    `\t\theader Content-Type "${CLOSED_HTML}"`,
    "\t\trewrite * /page.html",
    "\t\tfile_server {",
    "\t\t\troot /etc/caddy",
    "\t\t}",
    "\t}",
    "\thandle {",
    `\t\tinvoke ${name}`,
    "\t}",
    "}",
  ].join("\n")}\n`;
}

/** Lines of `then` when kamal-proxy has a route to the app; its container runs again first. */
function withProxy(plan: DeployPlan, then: readonly string[]): string[] {
  const failed = [`  echo "failed ${APP_KAMAL_PROXY_SERVICE}"`, "  exit 78"];
  return [
    `if [ -n "$(docker compose ps -aq ${APP_KAMAL_PROXY_SERVICE})" ]; then`,
    `  docker compose start ${APP_KAMAL_PROXY_SERVICE} > /dev/null 2>&1 || true`,
    "  _tries=0",
    `  until _routes="$(${kamalProxy("list")} 2> /dev/null)"; do`,
    "    _tries=$((_tries + 1))",
    '    if [ "$_tries" -ge 15 ]; then',
    ...failed.map((line) => `    ${line}`),
    "    fi",
    "    sleep 1",
    "  done",
    `  if printf '%s\\n' "$_routes" | grep -Eq ${shellQuote(`(^|[[:space:]])${plan.app.name}([[:space:]]|$)`)}; then`,
    ...then.map((line) => `    ${line}`),
    "  fi",
    "fi",
  ];
}

/** `command`, or the step fails and names `service`. */
function orFailed(command: string, service: string): string[] {
  return [`if ! ${command}; then`, `  echo "failed ${service}"`, "  exit 78", "fi"];
}

/** What {@link closeFrontLines} prints when the load balancer's page server didn't start. */
export const PLAIN_PAGE = "plain-page";

/**
 * Closes one web server to visitors: the page comes first (its bytes on standard input, checked with
 * `page`, their SHA-256), then `marker` (the lines that write `.maintenance`), then the app's own
 * kamal-proxy refuses requests once those in flight have finished. Behind a provider's load balancer
 * there is no edge proxy to show the page, so kamal-proxy refuses first, and the page server follows.
 */
export function closeFrontLines(
  plan: DeployPlan,
  server: MaintenanceServer,
  options: { page: string; marker: readonly string[] },
): string[] {
  const { name: app } = plan.app;
  const { marker } = options;
  const stop = withProxy(
    plan,
    orFailed(
      `${kamalProxy(`stop ${app} --drain-timeout ${drainSecondsOf(plan)}s`)} > /dev/null`,
      APP_KAMAL_PROXY_SERVICE,
    ),
  );
  if (server.front === undefined) return [...marker, ...(server.web ? stop : [])];
  const sites = '"$EDGE_DIR"/sites';
  const toSites = [
    `_site_page=$(mktemp ${sites}/.closed.XXXXXX)`,
    'cat "$_page" > "$_site_page"',
    'chmod 644 "$_site_page"',
    `mv -f "$_site_page" ${sites}/${closedPageName(app)}`,
  ];
  const read = [
    "_page=$(mktemp .closed-page.XXXXXX)",
    "_site_page=",
    `trap 'rm -f "$_page"; if [ -n "$_site_page" ]; then rm -f "$_site_page"; fi' EXIT`,
    'cat > "$_page"',
    `if [ "$(sha256sum < "$_page" | cut -d ' ' -f 1)" != ${options.page} ]; then`,
    '  echo "failed page"',
    "  exit 78",
    "fi",
  ];
  if (server.front === "edge") return [...read, ...toSites, ...marker, ...stop];
  const { files, start } = pageServerLines(plan);
  return [
    ...read,
    // Before the plan's traffic moved to the load balancer, or on its way back, the edge still serves.
    `if [ -d ${sites} ]; then`,
    ...toSites.map((line) => `  ${line}`),
    "fi",
    ...marker,
    ...stop,
    ...pageFrom('"$_page"'),
    ...files,
    // The app is closed by now: without the page server visitors get kamal-proxy's own short 503.
    "_shown=",
    ...withProxy(plan, start),
    `if [ -z "$_shown" ]; then echo ${PLAIN_PAGE}; fi`,
  ];
}

/** The page server's settings, its container, and its route for the site's hostnames, for `page.html` there. */
function pageServerLines(plan: DeployPlan): { files: string[]; start: string[] } {
  const { name: app } = plan.app;
  const container = closedPageContainer(app);
  const hosts = siteHosts(plan)
    .map((host) => ` --host ${host}`)
    .join("");
  // A load balancer whose check names the server by its private address (DigitalOcean's).
  const address = "$(sed -n 's/^OPSCREW_PRIVATE_IPV4=/--host /p' .env 2> /dev/null | head -n 1)";
  return {
    files: [
      `chmod 755 ${PAGE_DIR}`,
      `printf '%s' ${shellQuote(closedPageCaddyfile(plan))} > ${PAGE_DIR}/Caddyfile`,
      `chmod 644 ${PAGE_DIR}/Caddyfile`,
    ],
    start: [
      `if [ -z "$(docker ps -q --filter name=^/${container}$)" ]; then`,
      `  docker rm -f ${container} > /dev/null 2>&1 || true`,
      `  docker run -d --name ${container} --restart unless-stopped --network ${app}_internal --read-only --tmpfs /data --tmpfs /config --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges --memory 64m -v "$PWD/${PAGE_DIR}:/etc/caddy:ro" ${IMAGES.caddy.ref} caddy run --config /etc/caddy/Caddyfile --adapter caddyfile > /dev/null 2>&1 || true`,
      "fi",
      `if ${kamalProxy(`deploy ${pageService(app)} --target ${container}:${PAGE_PORT}${hosts} ${address} --health-check-path ${shellQuote(healthPath(plan))} --deploy-timeout 30s`)} > /dev/null 2>&1; then _shown=1; fi`,
    ],
  };
}

/** The lines that put the page in {@link PAGE_DIR} from the file `from`, whole or not at all. */
function pageFrom(from: string): string[] {
  return [
    `mkdir -p ${PAGE_DIR}`,
    `cat ${from} > ${PAGE_DIR}/page.html.new`,
    `chmod 644 ${PAGE_DIR}/page.html.new`,
    `mv -f ${PAGE_DIR}/page.html.new ${PAGE_DIR}/page.html`,
  ];
}

/** Removes the page server, its route and its files. */
function dropPageServer(plan: DeployPlan): string[] {
  const { name: app } = plan.app;
  return [
    `${kamalProxy(`remove ${pageService(app)}`)} > /dev/null 2>&1 || true`,
    `docker rm -f ${closedPageContainer(app)} > /dev/null 2>&1 || true`,
    `rm -rf ${PAGE_DIR}`,
  ];
}

/**
 * The lines of a deploy on a closed app's web server that have the page where this plan's visitors
 * come in: the page server behind a provider's load balancer, on a server that joined the app since
 * or when the load balancer is new, and only the edge's page once the load balancer is gone.
 */
export function closedPagePlace(plan: DeployPlan, server: string): string[] {
  const at = maintenanceServers(plan).find(({ name }) => name === server);
  if (at?.web !== true) return [];
  const edgePage = `"$EDGE_DIR"/sites/${closedPageName(plan.app.name)}`;
  const page = `${PAGE_DIR}/page.html`;
  const inner = (lines: readonly string[]) => lines.map((line) => `  ${line}`);
  if (at.front === "balancer") {
    const { files, start } = pageServerLines(plan);
    return [
      `if [ ! -s ${page} ] && [ -f ${edgePage} ]; then`,
      ...inner(pageFrom(edgePage)),
      "fi",
      `if [ -s ${page} ]; then`,
      ...inner([...files, ...start]),
      "fi",
    ];
  }
  return [
    `if [ -d ${PAGE_DIR} ]; then`,
    ...(server === APP_SERVER
      ? [
          `  if [ ! -f ${edgePage} ] && [ -s ${page} ]; then`,
          `    cat ${page} > ${edgePage}.new`,
          `    chmod 644 ${edgePage}.new`,
          `    mv -f ${edgePage}.new ${edgePage}`,
          "  fi",
        ]
      : []),
    ...inner(dropPageServer(plan)),
    "fi",
  ];
}

/** Stops `services` on one server, each with its own time to finish what it does. */
export function stopLines(services: readonly string[]): string[] {
  return services.length === 0 ? [] : [`docker compose stop ${services.join(" ")}`];
}

/**
 * Starts the server's web copy on the version and the settings its folder has, which a deploy or a
 * rotation may have changed while the app was closed, and has kamal-proxy check its health directly.
 * kamal-proxy keeps refusing visitors' requests meanwhile. A copy that fails its check stops again.
 */
export function startWebLines(plan: DeployPlan): string[] {
  return [
    `docker compose up -d --no-deps --no-recreate ${APP_KAMAL_PROXY_SERVICE}`,
    "docker compose up -d --no-deps app",
    'new="$(docker compose ps -aq app | head -n 1)"',
    'name="$(docker inspect --format \'{{.Name}}\' "$new")"',
    `if ! ${deployToProxy(plan, proxyHosts(plan, undefined))}; then`,
    "  docker compose stop app",
    '  echo "failed app"',
    "  exit 78",
    "fi",
  ];
}

/**
 * Starts the server's workers and cron and checks that they keep running. A worker the autoscaler
 * stopped stays so; `active` is the app server's list of those, for the other servers.
 */
export function startWorkerLines(
  plan: DeployPlan,
  server: string,
  active: Readonly<Record<string, readonly string[]>> = {},
): string[] {
  const services = processServices(plan, server);
  if (services.length === 0) return [];
  const scaled = scaledWorkers(plan, server).length > 0;
  const lists = Object.entries(active).map(([worker, on]) => `${worker}:${on.join(",")}`);
  return [
    ...(scaled && server !== APP_SERVER ? [`_active_workers=${shellQuote(lists.join("/"))}`] : []),
    ...idleWorkerFunctions(plan, server),
    ...startProcesses(
      services,
      ['docker compose stop "$service"', 'echo "failed $service"', "exit 78"],
      scaled,
    ),
  ];
}

/**
 * Lets visitors in again on one server, where the web copy must still run unless the autoscaler keeps
 * it stopped (`idle`). The page goes last, right after the marker: cut before that, visitors still get
 * it, and `opscrew maintenance off` runs again.
 */
export function openLines(
  plan: DeployPlan,
  server: MaintenanceServer,
  o: { idle?: boolean } = {},
): string[] {
  const { name: app } = plan.app;
  const resume = withProxy(
    plan,
    orFailed(`${kamalProxy(`resume ${app}`)} > /dev/null`, APP_KAMAL_PROXY_SERVICE),
  );
  return [
    ...(server.web && o.idle !== true
      ? orFailed('[ -n "$(docker compose ps -q app)" ]', "app")
      : []),
    ...(server.web
      ? [
          ...resume,
          `if [ -d ${PAGE_DIR} ]; then`,
          ...dropPageServer(plan).map((line) => `  ${line}`),
          "fi",
        ]
      : []),
    `rm -f ${CLOSED_FILE}${server.front === undefined ? "" : ` "$EDGE_DIR"/sites/${closedPageName(app)}`}`,
  ];
}
