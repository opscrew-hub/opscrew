// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell, not JS templates.
/**
 * How a web server starts and ends running the canary front behind a provider's load balancer (126,
 * D7). Another container then takes the address the balancer sends to, so the server leaves the load
 * first: its own kamal-proxy answers the balancer's check with an error until the balancer stopped
 * sending, and the other servers serve meanwhile. Nothing asks the provider anything.
 */
import { goesOnAlone } from "@opscrew/core";
import {
  APP_SERVER,
  BALANCER_CHECK_PATH,
  CANARY_BALANCER_HEALTH_PATH,
  type DeployPlan,
  webServers,
} from "@opscrew/plan-schema";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { loadBalancerHealthIntervalSeconds, loadBalancerPrivateBind } from "../load-balancer";
import { drainSecondsOf } from "../php/server";
import { siteHosts } from "../runtime";
import {
  CANARY_FRONT_LABEL,
  CANARY_FRONT_SERVICE,
  mayHaveCanaryFront,
} from "../runtime/canary-front";
import {
  BALANCER_CHECK_DEPLOY,
  BALANCER_CHECK_SERVICE,
  balancerCheck,
  LB_HEALTH_CHECK_RETRIES,
} from "../runtime/health-gate";
import { shellQuote } from "../runtime/services";
import { healthPath } from "./shared";
import { kamalProxy } from "./switch";

/** kamal-proxy's service that answers the app's health path with an error while the server leaves. */
export const LEAVING_SERVICE = "opscrew-leaving";

/** What a check may take beyond its interval, in seconds. */
const CHECK_MARGIN_SECONDS = 5;

/** How long the server's start script looks whether the server answers again: every 2 seconds. */
const BACK_TRIES = 30;

/** The seconds after which a balancer has counted its checks in either direction. */
export function balancerCountSeconds(plan: DeployPlan): number {
  return loadBalancerHealthIntervalSeconds(plan) * LB_HEALTH_CHECK_RETRIES + CHECK_MARGIN_SECONDS;
}

/**
 * The words that make the balancer's check fail: nothing listens behind them. Where the balancer asks
 * OpsCrew's own path, only that path; else the app's health path, which the plan keeps off `/`.
 */
function leaveWords(plan: DeployPlan): string {
  const [service, path] =
    balancerCheck(plan) === "traffic"
      ? [BALANCER_CHECK_SERVICE, BALANCER_CHECK_PATH]
      : [LEAVING_SERVICE, healthPath(plan)];
  return [
    `deploy ${service} --target 127.0.0.1:1 --path-prefix ${path} --strip-path-prefix=false`,
    // kamal-proxy answers 200 itself on a service's own health path: never the balancer's.
    "--health-check-path /up --force --drain-timeout 1s",
  ].join(" ");
}

/**
 * True when the server can leave: its check has a path of its own. A plan with a canary always has
 * one behind a provider's balancer, one that just turned it off may not.
 */
const canLeave = (plan: DeployPlan) =>
  balancerCheck(plan) === "traffic" || CANARY_BALANCER_HEALTH_PATH.test(healthPath(plan));

/** The words that let the check pass again. */
const returnWords = (plan: DeployPlan) =>
  balancerCheck(plan) === "traffic" ? BALANCER_CHECK_DEPLOY : `remove ${LEAVING_SERVICE}`;

/** Whether another web server serves meanwhile: on `app`, whether the autoscaler left a copy on. */
function othersServe(plan: DeployPlan, server: string, activeCopies: string | undefined): string {
  if (webServers(plan).length < 2) return "false";
  if (server !== APP_SERVER || activeCopies === undefined) return "true";
  return `{ [ ! -f ${activeCopies} ] || grep -q '[a-z0-9]' ${activeCopies}; }`;
}

export interface CanaryFrontLines {
  /** Before `app-proxy` is made again. */
  before: string[];
  /** Once `app-proxy` runs, and its check route is set. */
  after: string[];
}

/**
 * The start script's lines around `app-proxy` on the web server `server`; none for a plan that never
 * had a canary behind a provider's balancer. `activeCopies` is the file with the copies the
 * autoscaler keeps on, where it does.
 */
export function canaryFrontLines(
  plan: DeployPlan,
  server: string,
  activeCopies?: string,
): CanaryFrontLines {
  if (!mayHaveCanaryFront(plan)) return { before: [], after: [] };
  const bind = canLeave(plan) ? loadBalancerPrivateBind(plan, server) : undefined;
  const address = bind?.deterministic === false ? '"$OPSCREW_PRIVATE_IPV4"' : bind?.bindAddress;
  const own = balancerCheck(plan) !== "traffic";
  const [domain] = siteHosts(plan);
  const host = own && domain !== undefined ? ` -H ${shellQuote(`Host: ${domain}`)}` : "";
  const counted = balancerCountSeconds(plan);
  const wait = counted + drainSecondsOf(plan);
  const ids = [
    "docker ps -a -q",
    `--filter label=com.docker.compose.project=${plan.app.name}`,
    `--filter label=com.docker.compose.service=${CANARY_FRONT_SERVICE}`,
    "--filter label=com.docker.compose.oneoff=False",
  ].join(" ");
  const before = [
    ...(bind === undefined
      ? []
      : [
          // What the balancer asks, the way it asks it.
          `front_serves() { curl -fsS -o /dev/null --max-time 5${host} http://${address}:${APP_COPY_PROXY_PORT}${shellQuote(own ? healthPath(plan) : BALANCER_CHECK_PATH)} 2> /dev/null; }`,
        ]),
    `_front_want="$(sed -n 's/^ *${CANARY_FRONT_LABEL.replaceAll(".", "\\.")}: *//p' compose.yaml | tr -d '"')"`,
    `_front_ids="$(${ids})"`,
    '_front_has=""',
    `for id in $_front_ids; do _front_has="$(docker inspect --format '{{index .Config.Labels "${CANARY_FRONT_LABEL}"}}' "$id")"; done`,
    "_front_left=0",
    'if [ "$_front_want" != "$_front_has" ]; then',
    // Between the old container and the new one nobody answers the balancer here: a lost connection
    // must not leave it so (#671).
    ...goesOnAlone(
      `echo ${shellQuote(`What answers the load balancer on the server ${server} changes: from here on this goes on to its end, also when the connection is lost.`)}`,
      ".start.said",
      7,
    ).map((line) => `  ${line}`),
    ...(bind === undefined
      ? []
      : [
          `  if ${othersServe(plan, server, activeCopies)} && front_serves; then`,
          `    echo ${shellQuote(`The server ${server} leaves the load balancer's load for about ${wait} seconds, because what answers its load balancer changes.`)}`,
          // A stop while it waits leaves nobody to bring the server back: its proxy does it itself.
          `    docker compose exec -d ${APP_KAMAL_PROXY_SERVICE} /bin/sh -c ${shellQuote(`sleep ${wait + 120}; kamal-proxy ${returnWords(plan)}`)} < /dev/null`,
          `    if ! ${kamalProxy(leaveWords(plan))}; then`,
          `      echo ${shellQuote(`::error::OpsCrew could not take the server ${server} out of the load balancer's load, so the deploy stopped before it changed what answers there. \`docker compose logs ${APP_KAMAL_PROXY_SERVICE}\` on that server says why; then deploy again.`)}`,
          "      exit 1",
          "    fi",
          "    _front_left=1",
          `    sleep ${wait}`,
          "  fi",
        ]),
    // The address must be free before another container takes it.
    "  for id in $_front_ids; do",
    '    docker stop "$id" > /dev/null',
    '    docker rm "$id" > /dev/null',
    "  done",
    "fi",
  ];
  // Docker starts it without its port when the private network wasn't up yet, as after a restart of
  // the server: the balancer then leaves the server out, and nothing else would say so.
  const portGone = `[ "$(docker compose port ${CANARY_FRONT_SERVICE} 80 2> /dev/null)" != ${address}:${APP_COPY_PROXY_PORT} ]`;
  const portRepair =
    bind === undefined
      ? []
      : [
          `if [ "$_front_failed" = 0 ] && ${portGone}; then`,
          `  echo ${shellQuote(`::warning::${CANARY_FRONT_SERVICE} on the server ${server} was running without its port on the private network (Docker starts it so when the network was not up yet), so the load balancer sent nothing there. OpsCrew made it again.`)}`,
          `  docker compose up -d --force-recreate --no-deps ${CANARY_FRONT_SERVICE} || _front_failed=1`,
          `  if ${portGone}; then _front_failed=1; fi`,
          '  if [ "$_front_left" = 0 ]; then _front_left=repaired; fi',
          "fi",
        ];
  const after = [
    "_front_failed=0",
    'if [ -n "$_front_want" ]; then',
    `  docker compose up -d --no-deps ${CANARY_FRONT_SERVICE} || _front_failed=1`,
    ...portRepair.map((line) => `  ${line}`),
    "fi",
    // Also where an earlier deploy stopped in between.
    ...(own && bind !== undefined
      ? [`${kamalProxy(`remove ${LEAVING_SERVICE}`)} > /dev/null 2>&1 || true`]
      : []),
    ...(bind === undefined
      ? []
      : [
          'if [ "$_front_left" != 0 ] && [ "$_front_failed" = 0 ]; then',
          "  _front_tries=0",
          "  until front_serves; do",
          "    _front_tries=$((_front_tries + 1))",
          `    if [ "$_front_tries" -ge ${BACK_TRIES} ]; then`,
          // A copy the autoscaler keeps stopped answers nothing with its port back either.
          '      if [ "$_front_left" = 1 ]; then _front_failed=1; else _front_left=0; fi',
          "      break",
          "    fi",
          "    sleep 2",
          "  done",
          // The next server leaves only once the balancer sends here again.
          `  if [ "$_front_failed" = 0 ] && [ "$_front_left" != 0 ]; then sleep ${counted}; fi`,
          "fi",
        ]),
    'if [ "$_front_failed" = 1 ]; then',
    `  echo ${shellQuote(`::error::The server ${server} does not answer its load balancer after OpsCrew changed what answers there, so the deploy stopped before the next server. The load balancer sends nothing to ${server} until it does, and the app's other servers go on. \`docker compose logs ${CANARY_FRONT_SERVICE} ${APP_KAMAL_PROXY_SERVICE}\` on that server says why; then deploy again.`)}`,
    "  exit 1",
    "fi",
  ];
  return { before, after };
}
