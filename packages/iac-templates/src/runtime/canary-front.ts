// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose literals, not JS templates.
/**
 * A canary rollout behind a provider's load balancer (126, D6). kamal-proxy splits the visitors by
 * the `kamal-rollout` cookie, which the front server's proxy sets; behind a provider's balancer no
 * request passes that proxy. So each web server then runs a small Caddy between the address the
 * balancer sends to and the app's own kamal-proxy, which sets the same cookie. The split is a hash of
 * the cookie, so a visitor keeps one release whichever server the balancer picks.
 *
 * It changes nothing else of a request: kamal-proxy gets the addresses and the protocol the balancer
 * sent, with one private address at the end as before.
 */
import { canonicalJson, sha256Hex } from "@opscrew/core";
import { canaryEnabled, type DeployPlan } from "@opscrew/plan-schema";
import { APP_KAMAL_PROXY_SERVICE } from "../edge";
import type { LoadBalancerPrivateBind } from "../load-balancer";
import { IMAGES } from "../pins";
import { memoryLimit } from "./components";
import { composeLiteral, hardened, rolloutCookieLines } from "./services";

/** The Compose service on each web server; a name OpsCrew keeps (`ComponentNameSchema`). */
export const CANARY_FRONT_SERVICE = "canary-front";

/** Its memory limit, in MB. */
export const CANARY_FRONT_MEMORY_MB = 64;

/**
 * Its label: a hash of this container and of `app-proxy` beside it. The deploy takes the server out
 * of the balancer's load before it changes either (D7), and knows by this label whether it will.
 */
export const CANARY_FRONT_LABEL = "dev.opscrew.canary-front";

/** True when `plan`'s web servers run {@link canaryFrontService}. */
export function usesCanaryFront(plan: Pick<DeployPlan, "scaling">): boolean {
  return plan.scaling?.loadBalancer?.kind === "provider" && canaryEnabled(plan);
}

/**
 * True when a web server of `plan` may run it: also after canary rollouts were turned off, since the
 * deploy then takes it away. A plan that never had both renders what it always did.
 */
export function mayHaveCanaryFront(plan: Pick<DeployPlan, "scaling" | "deployment">): boolean {
  return usesCanaryFront(plan) || plan.deployment.loadBalancer?.canaryFront === true;
}

/** The front's Caddyfile. */
export function canaryFrontCaddyfile(): string {
  const proxy = (addresses: string) => [
    `\t\treverse_proxy ${APP_KAMAL_PROXY_SERVICE}:80 {`,
    "\t\t\tflush_interval -1",
    // Only the balancer's network reaches this port, so what it says of the visitor counts.
    "\t\t\ttrusted_proxies 0.0.0.0/0 ::/0",
    `\t\t\theader_up ${addresses}`,
    "\t\t\theader_up -Via",
    "\t\t\theader_down -Via",
    "\t\t\tlb_try_duration 5s",
    "\t\t\tlb_try_interval 250ms",
    "\t\t}",
  ];
  return [
    "{",
    "\tadmin off",
    "\tauto_https off",
    "\tpersist_config off",
    // An error's line, or that of a visitor who left before the answer's end, would hold the address
    // asked for, with its query.
    "\tlog {",
    "\t\texclude http.log http.handlers.reverse_proxy",
    "\t}",
    "}",
    "",
    ":80 {",
    ...rolloutCookieLines(true),
    "\theader -Server",
    // kamal-proxy adds the sender's address to the balancer's list. Caddy must not add one as well:
    // an app that trusts one proxy would take the balancer for the visitor. Without a list (the
    // balancer's own checks) there is none to keep.
    "\t@through header X-Forwarded-For *",
    "\thandle @through {",
    ...proxy("X-Forwarded-For {http.request.header.X-Forwarded-For}"),
    "\t}",
    "\thandle {",
    ...proxy("-X-Forwarded-For"),
    "\t}",
    "}",
    "",
  ].join("\n");
}

/**
 * The front's Compose service, published where `app-proxy` (`proxy`) would be for the balancer. Its
 * Caddyfile is part of the command, so a changed one makes a new container.
 */
export function canaryFrontService(
  bind: Pick<LoadBalancerPrivateBind, "bindAddress" | "port">,
  proxy: object,
): Record<string, unknown> {
  const service = {
    image: IMAGES.caddy.ref,
    restart: "unless-stopped",
    command: [
      "/bin/sh",
      "-c",
      composeLiteral(
        `exec caddy run --adapter caddyfile --config - <<'CADDYFILE'\n${canaryFrontCaddyfile()}CADDYFILE`,
      ),
    ],
    ports: [`${bind.bindAddress}:${bind.port}:80`],
    read_only: true,
    tmpfs: ["/data", "/config"],
    cap_add: ["NET_BIND_SERVICE"],
    ...memoryLimit(CANARY_FRONT_MEMORY_MB),
    ...hardened({ noCapabilities: true, internal: true }),
  };
  return {
    ...service,
    labels: { [CANARY_FRONT_LABEL]: sha256Hex(canonicalJson({ service, proxy })) },
  };
}
