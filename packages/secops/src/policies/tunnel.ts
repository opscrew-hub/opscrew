/**
 * Policy checks of a plan's Cloudflare Tunnels and of the deploy's way in through them, its SSH or
 * Portainer's webhook (issue #492), read from the plan JSON. They allow only what OpsCrew renders
 * for the deploy plan, so they cover every root that holds a tunnel: a server the user owns or one
 * OpsCrew created (Portainer's UI and Beszel's hub on subdomains), a Portainer target in either
 * redeploy mode, and a root rendered for another account during a Cloudflare move.
 *
 * - `tunnel-ingress`: each tunnel is `module.<name>.cloudflare_zero_trust_tunnel_cloudflared.this`
 *   with its routes kept in Cloudflare (`config_src = "cloudflare"`), and its config names it. Each
 *   tunnel's routes are exactly the ones its root renders for the deploy plan
 *   ({@link expectedTunnelIngress}): hostname, path, service and `origin_request` (only
 *   `no_tls_verify`), in order, then the `http_status:404` catch-all. The plan JSON OpsCrew masks
 *   holds `PORTAINER_ORIGIN_VALUE` for Portainer's address (`portainer_origin`, sensitive) and for
 *   a service equal to it, so a route to any other hidden address fails. In a plan saved before
 *   that, both read {@link SENSITIVE_VALUE}, and the route passes only while the configuration
 *   shows the service comes from `var.portainer_origin` ({@link maskedOriginRendered}). A tunnel
 *   without its config (the plan cannot show what Cloudflare does with its live routes), a tunnel
 *   config where OpsCrew renders none, settings for all of a tunnel's routes, any Zero Trust
 *   resource but a tunnel, its config and Access's application, policy and service token (a
 *   hostname or private-network route, a virtual network), and origin rules (a
 *   `cloudflare_ruleset` in phase `http_request_origin`) fail too.
 * - `tunnel-checkable`: in a tunnel, Access, DNS record or ruleset, a value may be unknown before
 *   apply only where OpsCrew's render leaves it so ({@link UNKNOWN_IDS}): the id of a resource of
 *   its module that the plan creates, or replaces on request (`-replace`, as `opscrew rotate
 *   access-token` does). So may an address record's address (a new server's) and an attribute the
 *   configuration does not set (the provider computes it). The plan may forget none of them
 *   (`removed` with `destroy = false`): it would stay in Cloudflare, unchecked.
 * - `tunnel-ssh-access`, for each hostname the deploy reaches through a planned tunnel (SSH's
 *   `ssh-<app>.<zone>`, Portainer's webhook `portainer-<app>.<zone>`): the only Access applications
 *   on it, by a wildcard too, are `module.access`'s deploy application (`ssh`). It has exactly one
 *   policy, `module.access`'s deploy policy, by known id or by reference; that policy is Service
 *   Auth (`non_identity`) and includes exactly `module.access`'s service token. Without an
 *   application it passes only while the root holds Access applications and their records back (a
 *   Cloudflare move's zone that is not active yet) and no record, a wildcard one included, sends
 *   the hostname to a tunnel. On a Portainer target the root's `portainer_hostname` must be the
 *   webhook's hostname.
 *   A plan without the hostname's tunnel may keep no other tunnel and no record of the hostname.
 * - `tunnel-ssh-dns`, for each record of such a hostname (in full or relative to the plan's zone):
 *   a proxied CNAME to the tunnel. It must have one unless the root holds the records back.
 *
 * An id unknown before apply stands for a resource only by the configuration's references to it,
 * and only while that resource's own id is unknown. DNS names compare in lower case without a
 * final dot.
 */
import type { PlannedResourceJson, PolicyResult } from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import {
  accessApplicationsHeldBack,
  configResourceExpressions,
  moduleCallExpressions,
  rootVariable,
  rootVariableIsFalse,
  SENSITIVE_VALUE,
} from "./plan-json";

const TUNNEL = "cloudflare_zero_trust_tunnel_cloudflared";
const TUNNEL_CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
/** Every tunnel resource type of the Cloudflare provider, past and present names. */
const TUNNEL_TYPE = /^cloudflare_(?:zero_trust_)?tunnel/;
const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
const SERVICE_TOKEN = "cloudflare_zero_trust_access_service_token";
const DNS_RECORD = "cloudflare_dns_record";
const RULESET = "cloudflare_ruleset";
/**
 * Cloudflare resources OpsCrew never plans that can send a hostname's traffic elsewhere past its
 * Access application: page rules (a host or resolve override), load balancers and their pools,
 * and the provider's older names for Access and DNS records.
 */
const NEVER_RENDERED = /^cloudflare_(?:page_rule|load_balancer|access_|record$)/;
/** The phase of Cloudflare's origin rules, which can send a request on to another hostname. */
const ORIGIN_PHASE = "http_request_origin";
/** The Zero Trust resources OpsCrew renders: tunnels, their configs and Access. */
const ZERO_TRUST_TYPES: ReadonlySet<string> = new Set([
  TUNNEL,
  TUNNEL_CONFIG,
  ACCESS_APPLICATION,
  ACCESS_POLICY,
  SERVICE_TOKEN,
]);
/** A tunnel where OpsCrew's tunnel module puts it. */
const TUNNEL_ADDRESS = /^module\.[\w-]+\.cloudflare_zero_trust_tunnel_cloudflared\.this$/;
/** The deploy's Access application, policy and service token, in OpsCrew's access module. */
const DEPLOY_APPLICATION = `module.access.${ACCESS_APPLICATION}.ssh`;
const DEPLOY_POLICY = `module.access.${ACCESS_POLICY}.ssh`;
const DEPLOY_TOKEN = `module.access.${SERVICE_TOKEN}.ssh`;
/**
 * The values OpsCrew's render leaves unknown before apply, by resource type and attribute: the id
 * of a resource of this type in the same module, which the plan creates. A tunnel config names its
 * tunnel and a tunnel's record points at it; an Access application names its policy and a policy
 * includes its service token.
 */
const UNKNOWN_IDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [TUNNEL_CONFIG]: { tunnel_id: TUNNEL },
  [DNS_RECORD]: { content: TUNNEL },
  [ACCESS_APPLICATION]: { policies: ACCESS_POLICY },
  [ACCESS_POLICY]: { include: SERVICE_TOKEN },
};
/** The request paths a Portainer target's tunnel serves (iac-templates' PORTAINER_WEBHOOK_PATH). */
const WEBHOOK_PATH = "^/api/stacks/webhooks/";
const RENDER_AGAIN = "Render the infrastructure again with `opscrew provision`.";

/** One route of a tunnel's ingress, as the plan JSON holds it. */
export interface TunnelRoute {
  hostname: string | null;
  path: string | null;
  /** `null` when the root's variables lack the value it comes from: no planned route matches it. */
  service: string | null;
  origin_request: { no_tls_verify: true } | null;
}

const CATCH_ALL: TunnelRoute = {
  hostname: null,
  path: null,
  service: "http_status:404",
  origin_request: null,
};

function route(
  hostname: string,
  service: string | null,
  options: { noTlsVerify?: boolean; path?: string } = {},
): TunnelRoute {
  return {
    hostname,
    path: options.path ?? null,
    service,
    origin_request: options.noTlsVerify ? { no_tls_verify: true } : null,
  };
}

function text(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** A DNS name as Cloudflare compares it: lower case, without a final dot. */
function dnsName(value: string): string {
  return value.toLowerCase().replace(/\.$/, "");
}

/** The address of the config of the tunnel `module` calls OpsCrew's tunnel module as. */
function tunnelConfigAddress(module: string): string {
  return `module.${module}.${TUNNEL_CONFIG}.this`;
}

/** The plan's zone when its DNS is a domain on Cloudflare (the deploy's hostnames sit under it). */
function cloudflareZone(plan: DeployPlan): string | undefined {
  const { dns } = plan;
  return dns.provider === "cloudflare" && dns.domain !== undefined ? dns.zone : undefined;
}

/** SSH's hostname on a server the user owns in tunnel mode: `ssh-<app>.<zone>`. */
function sshHostname(plan: DeployPlan): string | undefined {
  const { target } = plan;
  const zone = cloudflareZone(plan);
  if (target.provider !== "own" || target.access !== "tunnel") return undefined;
  return zone === undefined ? undefined : `ssh-${plan.app.name}.${zone}`;
}

/** Portainer webhook's hostname when Cloudflare redeploys: `portainer-<app>.<zone>`. */
function webhookHostname(plan: DeployPlan): string | undefined {
  const { target } = plan;
  const zone = cloudflareZone(plan);
  if (target.provider !== "portainer" || target.redeploy !== "cloudflare") return undefined;
  return zone === undefined ? undefined : `portainer-${plan.app.name}.${zone}`;
}

/**
 * The ingress OpsCrew renders for each tunnel of the deploy plan's root, by the tunnel config's
 * address. It mirrors iac-templates' renderers, whose test checks every root kind against it:
 * - a Portainer target: `module.tunnel`, the app's domain and its `www.` to Caddy in the app's
 *   stack (web mode `tunnel`), and `module.portainer_tunnel`, only the webhook's paths of
 *   `portainer-<app>.<zone>` to Portainer (redeploy mode `cloudflare`);
 * - any other target: `module.tunnel` on the server, with the app's domain, its `www.` and SSH on a
 *   server the user owns in tunnel mode, then Portainer's UI and Beszel's hub on their subdomains.
 *
 * `variable` gives the root's variable values the deploy plan does not hold: sshd's port
 * (`ssh_port`) and Portainer's address as the webhook's connector reaches it (`portainer_origin`).
 */
export function expectedTunnelIngress(
  plan: DeployPlan,
  variable: (name: string) => unknown,
): ReadonlyMap<string, readonly TunnelRoute[]> {
  const tunnels = new Map<string, readonly TunnelRoute[]>();
  const add = (module: string, routes: TunnelRoute[]) => {
    if (routes.length > 0) tunnels.set(tunnelConfigAddress(module), [...routes, CATCH_ALL]);
  };
  const { target, dns } = plan;
  const app = (service: string) =>
    dns.domain === undefined
      ? []
      : [route(dns.domain, service), ...(dns.www ? [route(`www.${dns.domain}`, service)] : [])];
  if (target.provider === "portainer") {
    const cloudflare = dns.provider === "cloudflare" && dns.domain !== undefined;
    if (cloudflare && target.web.mode === "tunnel") add("tunnel", app("http://caddy:80"));
    const webhook = webhookHostname(plan);
    if (webhook !== undefined) {
      const origin = variable("portainer_origin");
      add("portainer_tunnel", [
        route(webhook, text(origin) ? origin : null, { noTlsVerify: true, path: WEBHOOK_PATH }),
      ]);
    }
    return tunnels;
  }
  const ssh = sshHostname(plan);
  const port = variable("ssh_port");
  const sshService =
    typeof port === "number" && Number.isInteger(port) ? `ssh://localhost:${port}` : null;
  const { portainer } = plan;
  const beszel = plan.observability?.beszel;
  add("tunnel", [
    ...(ssh === undefined ? [] : [...app("http://localhost:18080"), route(ssh, sshService)]),
    ...(portainer?.enabled && portainer.access === "subdomain" && portainer.hostname !== undefined
      ? [route(portainer.hostname, "https://localhost:9443", { noTlsVerify: true })]
      : []),
    ...(beszel?.enabled && beszel.access === "subdomain" && beszel.hostname !== undefined
      ? [route(beszel.hostname, "http://localhost:8090")]
      : []),
  ]);
  return tunnels;
}

/** Resource address without `count`/`for_each` keys: `module.a[0].x.y["k"]` becomes `module.a.x.y`. */
function configAddress(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

/** A resource's module prefix, without instance keys: `module.a[0].x.y` becomes `module.a.`. */
function moduleOf(address: string): string {
  return configAddress(address)
    .split(".")
    .slice(0, -2)
    .map((part) => `${part}.`)
    .join("");
}

function high(
  policyId: string,
  title: string,
  passed: boolean,
  message: string,
  resource?: string,
): PolicyResult {
  return { policyId, title, severity: "high", passed, message, ...(resource ? { resource } : {}) };
}

/** True when `value`, from a plan's `after_unknown`, marks anything in it unknown before apply. */
function hasUnknown(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(hasUnknown);
  return isRecord(value) && Object.values(value).some(hasUnknown);
}

/** The keys of `value` that are set: plan JSON writes every attribute left unset as null. */
function setKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).filter((key) => value[key] !== null);
}

/** True when a planned route is `expected`, with nothing else set. */
function sameRoute(rule: unknown, expected: TunnelRoute): boolean {
  if (!isRecord(rule)) return false;
  const { hostname, path, service, origin_request: origin, ...rest } = rule;
  if (setKeys(rest).length > 0 || hostname !== expected.hostname || path !== expected.path) {
    return false;
  }
  if (typeof service !== "string" || service !== expected.service) return false;
  // A route's origin settings: none, or only `no_tls_verify` where OpsCrew sets it.
  const settings = origin === null ? [] : isRecord(origin) ? setKeys(origin) : undefined;
  if (settings === undefined) return false;
  return expected.origin_request === null
    ? settings.length === 0
    : settings.length === 1 && isRecord(origin) && origin.no_tls_verify === true;
}

/** How a message names a route that differs: its hostname, never its service (an address). */
function routeName(rule: unknown, expected: TunnelRoute | undefined): string {
  if (rule === undefined) {
    return expected?.hostname
      ? `no route for ${expected.hostname}`
      : "no 404 catch-all for every other hostname";
  }
  return isRecord(rule) && text(rule.hostname) ? rule.hostname : "a route without a hostname";
}

const INGRESS_TITLE = "The tunnel routes only where it should";

/** What the checks read from the plan besides its planned resources. */
interface CheckPlan {
  resources: readonly PlannedResourceJson[];
  expressions: ReadonlyMap<string, Record<string, unknown>>;
  /** The resources (without instance keys) the plan creates, every instance of them. */
  created: ReadonlySet<string>;
}

/** A managed resource's change in the plan's `resource_changes`. */
interface ResourceChange {
  address: string;
  actions: readonly unknown[];
  /** Why the plan replaces it (`action_reason`). */
  reason: unknown;
}

function resourceChanges(planJson: unknown): ResourceChange[] {
  if (!isRecord(planJson) || !Array.isArray(planJson.resource_changes)) return [];
  return planJson.resource_changes.flatMap((entry) => {
    if (!isRecord(entry) || entry.mode === "data" || typeof entry.address !== "string") return [];
    const actions = isRecord(entry.change) ? entry.change.actions : undefined;
    return [
      {
        address: entry.address,
        actions: Array.isArray(actions) ? actions : [],
        reason: entry.action_reason,
      },
    ];
  });
}

/** A resource's type, from its address. */
function typeOf(address: string): string {
  const parts = configAddress(address).split(".");
  return parts[parts.length - 2] ?? "";
}

/**
 * The resources (without instance keys) whose every instance the plan creates: new ones, and ones
 * replaced on request (`-replace`, as `opscrew rotate access-token` replaces the deploy's token).
 */
function createdResources(changes: readonly ResourceChange[]): Set<string> {
  const created = new Map<string, boolean>();
  for (const { address, actions, reason } of changes) {
    const steps = actions.join();
    const fresh =
      steps === "create" ||
      ((steps === "delete,create" || steps === "create,delete") && reason === "replace_by_request");
    const resource = configAddress(address);
    created.set(resource, (created.get(resource) ?? true) && fresh);
  }
  return new Set([...created].filter(([, fresh]) => fresh).map(([resource]) => resource));
}

/** The one planned resource at `address` (without instance keys), or `undefined`. */
function single(plan: CheckPlan, address: string): PlannedResourceJson | undefined {
  const found = plan.resources.filter((r) => configAddress(r.address) === address);
  return found.length === 1 ? found[0] : undefined;
}

/** The references a configuration expression makes. */
function referencesIn(expression: unknown): unknown[] {
  return isRecord(expression) && Array.isArray(expression.references) ? expression.references : [];
}

/** The references the configuration's expression `field` of the resource at `address` makes. */
function referencesOf(address: string, field: string, plan: CheckPlan): unknown[] {
  return referencesIn(plan.expressions.get(configAddress(address))?.[field]);
}

/**
 * The resource a configuration reference of the resource at `address` names
 * (`<module><type>.<name>`), and its type, when the reference is the whole resource, an instance
 * of it or its `id`. The engine lists every step of a reference: `<type>.<name>[0].id`,
 * `<type>.<name>[0]`, `<type>.<name>`.
 */
function referencedResource(
  address: string,
  reference: unknown,
): { type: string; address: string } | undefined {
  if (typeof reference !== "string") return undefined;
  const [type = "", name, attribute, ...rest] = configAddress(reference).split(".");
  if (name === undefined || (attribute !== undefined && attribute !== "id") || rest.length > 0) {
    return undefined;
  }
  return { type, address: `${moduleOf(address)}${type}.${name}` };
}

/**
 * True when the configuration's expression `field` of the resource at `address` references only
 * `target`, a resource of its own module. On a first plan the ids are unknown, so these references
 * are the only link between the two.
 */
function refersOnlyTo(address: string, field: string, target: string, plan: CheckPlan): boolean {
  const references = referencesOf(address, field, plan);
  return (
    references.length > 0 &&
    references.every((reference) => referencedResource(address, reference)?.address === target)
  );
}

/** True when anything in an include is unknown before apply but a service token's id. */
function unknownBesidesTokenId(unknownInclude: unknown): boolean {
  if (!Array.isArray(unknownInclude)) return hasUnknown(unknownInclude);
  return unknownInclude.some((item) =>
    !isRecord(item)
      ? hasUnknown(item)
      : Object.entries(item).some(([selector, value]) =>
          selector === "service_token" && isRecord(value)
            ? Object.entries(value).some(([key, inner]) => key !== "token_id" && hasUnknown(inner))
            : hasUnknown(value),
        ),
  );
}

/** True when an attribute's `after_unknown` marks nothing unknown but the ids OpsCrew leaves so. */
function onlyIdsUnknown(attribute: string, marks: unknown): boolean {
  switch (attribute) {
    case "policies":
      return (
        Array.isArray(marks) &&
        marks.every((entry) =>
          isRecord(entry)
            ? Object.entries(entry).every(([key, value]) => key === "id" || !hasUnknown(value))
            : !hasUnknown(entry),
        )
      );
    case "include":
      return Array.isArray(marks) && !unknownBesidesTokenId(marks);
    default:
      return marks === true;
  }
}

/** True when the resource's `attribute` may be unknown before apply (see `tunnel-checkable`). */
function unknownAllowed(
  resource: PlannedResourceJson,
  attribute: string,
  plan: CheckPlan,
): boolean {
  const expressions = plan.expressions.get(configAddress(resource.address));
  // Without its configuration, a value the provider computes looks like one the plan hides.
  if (expressions === undefined) return false;
  // The configuration does not set it: the provider computes it (an id, a timestamp).
  if (!(attribute in expressions)) return true;
  const { type, values } = resource;
  // A new server's address in its address record, which never reaches a tunnel.
  if (
    type === DNS_RECORD &&
    attribute === "content" &&
    (values.type === "A" || values.type === "AAAA")
  ) {
    return true;
  }
  const idType = UNKNOWN_IDS[type]?.[attribute];
  const references = referencesOf(resource.address, attribute, plan);
  return (
    idType !== undefined &&
    onlyIdsUnknown(attribute, resource.unknown[attribute]) &&
    references.length > 0 &&
    references.every((reference) => {
      const target = referencedResource(resource.address, reference);
      return target?.type === idType && plan.created.has(target.address);
    })
  );
}

/** True for a tunnel, Access, DNS record or ruleset: the resources these checks read. */
function checked(type: string): boolean {
  return (
    type.startsWith("cloudflare_zero_trust_") ||
    TUNNEL_TYPE.test(type) ||
    type === DNS_RECORD ||
    type === RULESET
  );
}

const CHECKABLE_TITLE = "OpsCrew can check every tunnel, Access and DNS change it approves";

/** `tunnel-checkable`: the plan forgets none of these resources and hides none of their values. */
function checkableResults(changes: readonly ResourceChange[], plan: CheckPlan): PolicyResult[] {
  const fail = (message: string, resource: string) =>
    high("tunnel-checkable", CHECKABLE_TITLE, false, `${message} ${RENDER_AGAIN}`, resource);
  const results = changes
    .filter(({ address, actions }) => checked(typeOf(address)) && actions.includes("forget"))
    .map(({ address }) =>
      fail(
        `The plan forgets ${address} (removed with destroy = false): it would stay in Cloudflare as it is, where OpsCrew no longer checks it.`,
        address,
      ),
    );
  for (const resource of plan.resources) {
    if (!checked(resource.type)) continue;
    const hidden = Object.keys(resource.unknown).filter(
      (attribute) =>
        hasUnknown(resource.unknown[attribute]) && !unknownAllowed(resource, attribute, plan),
    );
    if (hidden.length > 0) {
      results.push(
        fail(
          `The plan leaves ${hidden.join(", ")} of ${resource.address} unknown until apply, so OpsCrew cannot check what it approves; its own render leaves unknown only the id of a tunnel or Access resource the plan creates.`,
          resource.address,
        ),
      );
    }
  }
  return results;
}

/** Why a planned resource is one OpsCrew never renders (see `tunnel-ingress`), or `undefined`. */
function unrenderedProblem(resource: PlannedResourceJson): string | undefined {
  const { type, address, values } = resource;
  if (type === TUNNEL) {
    return TUNNEL_ADDRESS.test(address) && values.config_src === "cloudflare"
      ? undefined
      : `${address} is not one of OpsCrew's tunnels, module.<name>.${TUNNEL}.this with its routes kept in Cloudflare (config_src = "cloudflare"), where the plan shows them.`;
  }
  if (
    (type.startsWith("cloudflare_zero_trust_") || TUNNEL_TYPE.test(type)) &&
    !ZERO_TRUST_TYPES.has(type)
  ) {
    return `OpsCrew never plans a ${type}: only its tunnels, their routes and Access, so nothing reaches past the hostnames Access protects.`;
  }
  if (NEVER_RENDERED.test(type)) {
    return `OpsCrew never plans a ${type}: it could send a request on to a tunnel's hostname past its Access application.`;
  }
  if (type === RULESET && (typeof values.phase !== "string" || values.phase === ORIGIN_PHASE)) {
    const phase =
      typeof values.phase === "string"
        ? `in phase ${ORIGIN_PHASE}`
        : "whose phase is not known before apply";
    return `${address} is a ${RULESET} ${phase}: OpsCrew never plans origin rules, which could send a request on to a tunnel's hostname past its Access application.`;
  }
  return undefined;
}

/**
 * True when a tunnel config's `tunnel_id` is the planned tunnel's at `address`: its known id, or,
 * while both are unknown, a reference to that tunnel alone.
 */
function namesTunnel(config: PlannedResourceJson, address: string, plan: CheckPlan): boolean {
  const tunnel = single(plan, address);
  if (tunnel === undefined) return false;
  const id = config.values.tunnel_id;
  if (text(id)) return id === tunnel.values.id;
  return (
    config.unknown.tunnel_id === true &&
    tunnel.unknown.id === true &&
    refersOnlyTo(config.address, "tunnel_id", address, plan)
  );
}

/** The root variable Portainer's address reaches the webhook's tunnel in. */
const ORIGIN_VARIABLE = "var.portainer_origin";

/**
 * True when the configuration shows that the masked service of a route of the tunnel config is
 * Portainer's address, as the Portainer root renders it: the config's `config` comes from its
 * module's `routes` alone, and the root passes that module `routes` built from
 * `var.portainer_origin` and `var.portainer_hostname` only (the hostname is checked unmasked). The
 * plan JSON lists an expression's references, not its shape, so this alone would pass a function of
 * `var.portainer_origin`; only plans saved before `PORTAINER_ORIGIN_VALUE` need it.
 */
function maskedOriginRendered(
  config: PlannedResourceJson,
  planJson: unknown,
  plan: CheckPlan,
): boolean {
  const name = /^module\.([\w-]+)\./.exec(config.address)?.[1];
  if (name === undefined) return false;
  const inner = referencesOf(config.address, "config", plan);
  const routes = referencesIn(moduleCallExpressions(planJson, name)?.routes);
  return (
    inner.length === 1 &&
    inner[0] === "var.routes" &&
    routes.includes(ORIGIN_VARIABLE) &&
    routes.every(
      (reference) => reference === ORIGIN_VARIABLE || reference === "var.portainer_hostname",
    )
  );
}

/** `tunnel-ingress` for one tunnel's config, against the routes OpsCrew renders for it. */
function ingressResult(
  config: PlannedResourceJson,
  expected: readonly TunnelRoute[] | undefined,
  plan: CheckPlan,
  planJson: unknown,
): PolicyResult {
  const fail = (problem: string) =>
    high("tunnel-ingress", INGRESS_TITLE, false, `${problem} ${RENDER_AGAIN}`, config.address);
  if (expected === undefined) {
    return fail(
      "OpsCrew renders no tunnel here for this deploy plan, so nothing may route through it.",
    );
  }
  const tunnel = `${moduleOf(config.address)}${TUNNEL}.this`;
  if (!namesTunnel(config, tunnel, plan)) {
    return fail(
      `The tunnel config's tunnel_id does not name ${tunnel}, the tunnel of its module, so its routes could serve another tunnel.`,
    );
  }
  const value = config.values.config;
  const ingress = isRecord(value) ? value.ingress : undefined;
  if (!isRecord(value) || !Array.isArray(ingress) || hasUnknown(config.unknown.config)) {
    return fail(
      "The tunnel's routes are not known before apply, so OpsCrew cannot check where they go.",
    );
  }
  const tunnelWide = setKeys(value).filter((key) => key !== "ingress");
  const problems = new Set(tunnelWide.map((key) => `the tunnel-wide ${key}`));
  // In a plan saved before PORTAINER_ORIGIN_VALUE every hidden value reads the same: equal masks
  // prove nothing.
  let hidden: string | undefined;
  for (let index = 0; index < Math.max(ingress.length, expected.length); index += 1) {
    const want = expected[index];
    if (want === undefined || !sameRoute(ingress[index], want)) {
      problems.add(routeName(ingress[index], want));
    } else if (want.service === SENSITIVE_VALUE && !maskedOriginRendered(config, planJson, plan)) {
      hidden = want.hostname ?? "a route without a hostname";
    }
  }
  if (problems.size > 0) {
    return fail(
      `The tunnel's routes are not the ones OpsCrew renders for the deploy plan, at: ${[...problems].join("; ")}.`,
    );
  }
  if (hidden !== undefined) {
    return fail(
      `The plan hides the service of the route for ${hidden} (a sensitive value), and its configuration does not show that it is Portainer's address alone (var.portainer_origin), so OpsCrew cannot check where the route goes.`,
    );
  }
  return high(
    "tunnel-ingress",
    INGRESS_TITLE,
    true,
    "The tunnel routes exactly what OpsCrew renders for the deploy plan, and any other hostname or path gets a 404.",
    config.address,
  );
}

/**
 * True when `include` is exactly the service token `token`: by its known id, or (`unknownInclude`
 * marks the id unknown) while the token's own id is unknown and the configuration references only
 * that token (`referenced`).
 */
function tokenInclude(
  include: unknown,
  unknownInclude: unknown,
  token: PlannedResourceJson | undefined,
  referenced: boolean,
): boolean {
  if (!Array.isArray(include) || include.length !== 1 || token === undefined) return false;
  const [item] = include;
  if (!isRecord(item) || setKeys(item).join() !== "service_token") return false;
  if (!isRecord(item.service_token)) return false;
  const { token_id: tokenId, ...rest } = item.service_token;
  if (setKeys(rest).length > 0) return false;
  if (text(tokenId)) return tokenId === token.values.id;
  const unknownItem = Array.isArray(unknownInclude) ? unknownInclude[0] : undefined;
  return (
    referenced &&
    token.unknown.id === true &&
    isRecord(unknownItem) &&
    isRecord(unknownItem.service_token) &&
    unknownItem.service_token.token_id === true
  );
}

function policyName(policy: PlannedResourceJson): string {
  return text(policy.values.name) ? policy.values.name : policy.address;
}

/**
 * Why the deploy's Access application lets in more than the deploy's service token: it must have
 * exactly one policy entry, the deploy policy by known id or (while the policy's own id is unknown)
 * by reference, with no decision or include of its own beyond the deploy policy's; that policy is
 * Service Auth and includes exactly the deploy's service token.
 */
function applicationProblems(application: PlannedResourceJson, plan: CheckPlan): string[] {
  const { address } = application;
  const entries = application.values.policies;
  if (!Array.isArray(entries)) return [`OpsCrew cannot tell which policy ${address} uses`];
  if (entries.length !== 1) {
    return [`${address} has ${entries.length} policies, where OpsCrew gives it only the deploy's`];
  }
  const policy = single(plan, DEPLOY_POLICY);
  const token = single(plan, DEPLOY_TOKEN);
  const [entry] = entries;
  const unknownEntries = application.unknown.policies;
  const unknownEntry = Array.isArray(unknownEntries) ? unknownEntries[0] : unknownEntries;
  const id = isRecord(entry) ? entry.id : undefined;
  const problems: string[] = [];
  if (text(id)) {
    if (policy === undefined || policy.values.id !== id) {
      problems.push(`${address} uses a policy other than OpsCrew's deploy policy`);
    }
  } else if (
    policy === undefined ||
    policy.unknown.id !== true ||
    !isRecord(unknownEntry) ||
    unknownEntry.id !== true ||
    !refersOnlyTo(address, "policies", DEPLOY_POLICY, plan)
  ) {
    problems.push(`OpsCrew cannot tell which policy ${address} uses`);
  }
  // On a later plan the provider may read the policy's decision and include back into the entry.
  const inline: Record<string, unknown> = isRecord(entry) ? entry : {};
  const inlineInclude = inline.include ?? null;
  if (
    (isRecord(unknownEntry) &&
      Object.entries(unknownEntry).some(([key, value]) => key !== "id" && hasUnknown(value))) ||
    (inline.decision !== undefined &&
      inline.decision !== null &&
      inline.decision !== "non_identity") ||
    (inlineInclude !== null &&
      !(Array.isArray(inlineInclude) && inlineInclude.length === 0) &&
      !tokenInclude(inlineInclude, undefined, token, false))
  ) {
    problems.push(`a policy written into ${address} lets in more than the deploy's service token`);
  }
  if (policy !== undefined && problems.length === 0) {
    const referenced = refersOnlyTo(policy.address, "include", DEPLOY_TOKEN, plan);
    if (unknownBesidesTokenId(policy.unknown.include)) {
      problems.push(`OpsCrew cannot read the includes of the policy ${policyName(policy)}`);
    } else if (
      policy.values.decision !== "non_identity" ||
      !tokenInclude(policy.values.include, policy.unknown.include, token, referenced)
    ) {
      problems.push(
        `the policy ${policyName(policy)} lets in more than the deploy's service token`,
      );
    }
  }
  return problems;
}

/** An Access hostname as a pattern: Cloudflare's `*` stands for any characters, dots included. */
function hostPattern(name: string): RegExp {
  const parts = dnsName(name)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`);
}

/**
 * True when an application's hostname, one of its destinations or of its self-hosted domains is
 * `host` or a path on it, by a wildcard too. `exactly` takes only `host` itself, without a path.
 */
function covers(application: PlannedResourceJson, host: string, exactly = false): boolean {
  const { domain, destinations, self_hosted_domains: selfHosted } = application.values;
  const uris: unknown[] = [domain, ...(Array.isArray(selfHosted) ? selfHosted : [])];
  if (Array.isArray(destinations)) {
    for (const destination of destinations) {
      if (isRecord(destination)) uris.push(destination.uri);
    }
  }
  return uris.some((uri) => {
    if (typeof uri !== "string") return false;
    const [name = "", ...path] = uri.split("/");
    return exactly
      ? dnsName(name) === dnsName(host) && path.length === 0
      : hostPattern(name).test(dnsName(host));
  });
}

/** A hostname the deploy reaches through a tunnel, and the tunnel that routes it. */
interface DeployHost {
  name: string;
  /** SSH's hostname; Portainer webhook's otherwise. */
  ssh: boolean;
  /** The tunnel's address. */
  tunnel: string;
}

function deployHosts(plan: DeployPlan): DeployHost[] {
  const ssh = sshHostname(plan);
  const webhook = webhookHostname(plan);
  const tunnel = (module: string) => `module.${module}.${TUNNEL}.this`;
  return [
    ...(ssh === undefined ? [] : [{ name: ssh, ssh: true, tunnel: tunnel("tunnel") }]),
    ...(webhook === undefined
      ? []
      : [{ name: webhook, ssh: false, tunnel: tunnel("portainer_tunnel") }]),
  ];
}

/** What a deploy hostname serves, for the messages. */
function serviceOf(host: DeployHost): string {
  return host.ssh ? "the server's SSH" : "the deploy's webhook";
}

function accessTitle(host: DeployHost): string {
  const reach = host.ssh ? "SSH" : "its webhook";
  return `Cloudflare Access lets only the deploy's service token reach ${reach}`;
}

function recordTitle(host: DeployHost): string {
  return host.ssh
    ? "SSH's DNS record points at the tunnel"
    : "The webhook's DNS record points at the tunnel";
}

/** The names a record's name may stand for: in full, or relative to the plan's zone. */
function recordNames(record: PlannedResourceJson, zone: string | undefined): string[] {
  const name = record.values.name;
  if (typeof name !== "string") return [];
  return zone === undefined
    ? [dnsName(name)]
    : [dnsName(name), `${dnsName(name)}.${dnsName(zone)}`];
}

/**
 * True when a wildcard record other than an address record (`*` or `*.<suffix>`) covers `host`: a
 * proxied CNAME to a tunnel would send it there.
 */
function wildcardCovers(
  record: PlannedResourceJson,
  host: string,
  zone: string | undefined,
): boolean {
  if (record.values.type === "A" || record.values.type === "AAAA") return false;
  return recordNames(record, zone).some(
    (name) => name.startsWith("*.") && dnsName(host).endsWith(name.slice(1)),
  );
}

/** True for the deploy's own application on `host`: self-hosted on exactly that hostname. */
function deployApplication(application: PlannedResourceJson, host: string): boolean {
  return (
    configAddress(application.address) === DEPLOY_APPLICATION &&
    application.values.type === "self_hosted" &&
    covers(application, host, true)
  );
}

/** `tunnel-ssh-access` for one deploy hostname. */
function accessResult(
  host: DeployHost,
  plan: CheckPlan,
  records: readonly PlannedResourceJson[],
  wildcard: boolean,
  heldBack: boolean,
): PolicyResult {
  const service = serviceOf(host);
  const title = accessTitle(host);
  const applications = plan.resources.filter(
    (r) => r.type === ACCESS_APPLICATION && covers(r, host.name),
  );
  const [first] = applications;
  if (first === undefined) {
    const missing = `No self-hosted Access application covers ${host.name}`;
    const passed = heldBack && records.length === 0 && !wildcard;
    return high(
      "tunnel-ssh-access",
      title,
      passed,
      passed
        ? `${host.name} has no Access application while the plan holds them and their records back (access_applications and protected_route_records = false), and no DNS record sends it to a tunnel, so nothing reaches ${service}; its record comes once Access protects it.`
        : records.length > 0
          ? `${missing}, but the plan gives it a DNS record, so anyone could reach ${service}. ${RENDER_AGAIN}`
          : wildcard
            ? `${missing}, but a wildcard DNS record covers it, so anyone could reach ${service} through a tunnel. ${RENDER_AGAIN}`
            : `${missing}, and the plan does not hold Access applications and their records back (access_applications and protected_route_records = false), so any DNS record sending it to the tunnel would let anyone reach ${service}. ${RENDER_AGAIN}`,
    );
  }
  const own = applications.find((application) => deployApplication(application, host.name));
  const problems = [
    ...(own === undefined
      ? [`no self-hosted application ${DEPLOY_APPLICATION} covers exactly ${host.name}`]
      : []),
    ...applications.flatMap((application) =>
      configAddress(application.address) === DEPLOY_APPLICATION
        ? applicationProblems(application, plan)
        : [`${application.address} is an Access application on it too`],
    ),
  ];
  return high(
    "tunnel-ssh-access",
    title,
    problems.length === 0,
    problems.length === 0
      ? `Only the deploy's service token passes Cloudflare Access on ${host.name}.`
      : `On ${host.name}, ${problems.join("; ")}. Only OpsCrew's deploy application, with its deploy policy (Service Auth, its service token as the only include), may guard ${service}. ${RENDER_AGAIN}`,
    (own ?? first).address,
  );
}

/** `tunnel-ssh-dns` for one record of a deploy hostname, routed by `tunnel`. */
function recordResult(
  host: DeployHost,
  record: PlannedResourceJson,
  tunnel: PlannedResourceJson,
): PolicyResult {
  const content = record.values.content;
  const tunnelId = tunnel.values.id;
  const known =
    typeof content === "string" &&
    text(tunnelId) &&
    dnsName(content) === dnsName(`${tunnelId}.cfargotunnel.com`);
  // The tunnel's id, and so the record's content, is unknown until the tunnel exists.
  const target =
    known ||
    (content === undefined && record.unknown.content === true && tunnel.unknown.id === true);
  const passed = record.values.type === "CNAME" && record.values.proxied === true && target;
  return high(
    "tunnel-ssh-dns",
    recordTitle(host),
    passed,
    passed
      ? `${host.name} is a proxied CNAME to the tunnel, so the address behind it stays hidden.`
      : `${host.name} must be a proxied CNAME to its tunnel (<tunnel id>.cfargotunnel.com), never an address record or a record Cloudflare does not proxy. ${RENDER_AGAIN}`,
    record.address,
  );
}

/** The tunnel and deploy-Access checks of a plan's planned resources (see the module comment). */
export function evaluateTunnelPolicies(
  resources: readonly PlannedResourceJson[],
  planJson: unknown,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const changes = resourceChanges(planJson);
  const plan: CheckPlan = {
    resources,
    expressions: configResourceExpressions(planJson),
    created: createdResources(changes),
  };
  const expected = expectedTunnelIngress(deployPlan, (name) => rootVariable(planJson, name));
  const results = resources
    .filter((r) => r.type === TUNNEL_CONFIG)
    .map((config) => ingressResult(config, expected.get(config.address), plan, planJson));
  for (const resource of resources) {
    const problem = unrenderedProblem(resource);
    if (problem !== undefined) {
      results.push(
        high(
          "tunnel-ingress",
          INGRESS_TITLE,
          false,
          `${problem} ${RENDER_AGAIN}`,
          resource.address,
        ),
      );
    }
  }
  results.push(...checkableResults(changes, plan));
  const zone = deployPlan.dns.zone;
  const recordsHeldBack = rootVariableIsFalse(planJson, "protected_route_records");
  const heldBack = recordsHeldBack && accessApplicationsHeldBack(planJson);
  const dnsRecords = resources.filter((r) => r.type === DNS_RECORD);
  // A deploy hostname without its tunnel is safe only when the plan leaves nothing that could carry
  // it: no other tunnel, which it may have moved to, and no record of it. A destroy and a bucket's
  // root leave neither; forgetting a tunnel fails above.
  const tunnels = resources.filter((r) => r.type === TUNNEL);
  for (const resource of tunnels) {
    if (!TUNNEL_ADDRESS.test(resource.address)) continue;
    const config = `${moduleOf(resource.address)}${TUNNEL_CONFIG}.this`;
    const problem = !expected.has(config)
      ? `${resource.address} is a tunnel OpsCrew doesn't render for this deploy plan.`
      : resources.some((r) => r.address === config)
        ? undefined
        : `The plan keeps ${resource.address} without its routes (${config}), and does not show what the tunnel then serves.`;
    if (problem !== undefined) {
      results.push(
        high(
          "tunnel-ingress",
          INGRESS_TITLE,
          false,
          `${problem} ${RENDER_AGAIN}`,
          resource.address,
        ),
      );
    }
  }
  for (const host of deployHosts(deployPlan)) {
    const tunnel = resources.find((r) => r.address === host.tunnel);
    const records = dnsRecords.filter((r) => recordNames(r, zone).includes(dnsName(host.name)));
    const wildcard = dnsRecords.some((r) => wildcardCovers(r, host.name, zone));
    if (tunnel === undefined) {
      if (tunnels.length > 0 || records.length > 0 || wildcard) {
        results.push(
          high(
            "tunnel-ssh-access",
            accessTitle(host),
            false,
            `The plan keeps ${tunnels.length > 0 ? "tunnels" : `a DNS record for ${host.name}`} but not ${host.tunnel}, which carries ${host.name}: it moves or drops the tunnel in front of ${serviceOf(host)}. ${RENDER_AGAIN}`,
          ),
        );
      }
      continue;
    }
    if (!host.ssh) {
      const named = rootVariable(planJson, "portainer_hostname");
      if (typeof named !== "string" || dnsName(named) !== dnsName(host.name)) {
        results.push(
          high(
            "tunnel-ssh-access",
            accessTitle(host),
            false,
            `The root's portainer_hostname is not ${host.name}, the webhook's hostname OpsCrew derives from the deploy plan. ${RENDER_AGAIN}`,
          ),
        );
      }
    }
    results.push(accessResult(host, plan, records, wildcard, heldBack));
    for (const record of records) {
      results.push(recordResult(host, record, tunnel));
    }
    if (records.length === 0 && !recordsHeldBack) {
      results.push(
        high(
          "tunnel-ssh-dns",
          recordTitle(host),
          false,
          `${host.name} has no DNS record to its tunnel, so the deploy cannot reach ${serviceOf(host)}. ${RENDER_AGAIN}`,
        ),
      );
    }
  }
  return results;
}
