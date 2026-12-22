/**
 * Policy checks of a plan's Cloudflare Tunnels and of the deploy's way in through them, its SSH or
 * Portainer's webhook (issue #492), read from the plan JSON. They allow only what OpsCrew renders
 * for the deploy plan, so they cover every root that holds a tunnel: a server the user owns or one
 * OpsCrew created (Portainer's UI and Beszel's hub on subdomains), a Portainer target in either
 * redeploy mode, and a root rendered for another account during a Cloudflare move.
 *
 * - `tunnel-ingress`: each tunnel's routes are exactly the ones its root renders for the deploy plan
 *   ({@link expectedTunnelIngress}): hostname, path, service and `origin_request` (only
 *   `no_tls_verify`), in order, then the `http_status:404` catch-all. A tunnel config where OpsCrew
 *   renders none, settings for all of a tunnel's routes, and any other tunnel resource (a
 *   private-network route, a virtual network) fail too.
 * - `tunnel-ssh-access`, for each hostname the deploy reaches through a planned tunnel (SSH's
 *   `ssh-<app>.<zone>`, Portainer's webhook `portainer-<app>.<zone>`): every Access application on
 *   it has exactly one policy, its module's deploy policy (`ssh`), by known id or by reference. That
 *   policy is Service Auth (`non_identity`) and includes exactly its module's service token (`ssh`).
 *   Without an application it passes only while the root holds Access applications and their
 *   records back (a Cloudflare move's zone that is not active yet) and no record, a wildcard one
 *   included, sends the hostname to a tunnel. On a Portainer target the root's
 *   `portainer_hostname` must be the webhook's hostname.
 * - `tunnel-ssh-dns`, for each record of such a hostname (in full or relative to the plan's zone):
 *   a proxied CNAME to the tunnel. It must have one unless the root holds the records back.
 *
 * Values known only after apply: the deploy policy's and the service token's ids on a first plan
 * (the configuration's references are checked instead) and a record's content (the tunnel's id;
 * the module always sets it to `<tunnel id>.cfargotunnel.com`). Anything else unknown, or a
 * reference to anything else, fails: what can't be read can't be approved. DNS names compare in
 * lower case without a final dot.
 */
import type { PlannedResourceJson, PolicyResult } from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { configResourceExpressions, rootVariable } from "./plan-json";

const TUNNEL = "cloudflare_zero_trust_tunnel_cloudflared";
const TUNNEL_CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
/** Every tunnel resource type of the Cloudflare provider, past and present names. */
const TUNNEL_TYPE = /^cloudflare_(?:zero_trust_)?tunnel/;
const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
const SERVICE_TOKEN = "cloudflare_zero_trust_access_service_token";
const DNS_RECORD = "cloudflare_dns_record";
/** The name of the deploy's Access policy and service token in OpsCrew's access module. */
const DEPLOY = "ssh";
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

/** `tunnel-ingress` for one tunnel's config, against the routes OpsCrew renders for it. */
function ingressResult(
  config: PlannedResourceJson,
  expected: readonly TunnelRoute[] | undefined,
): PolicyResult {
  const fail = (problem: string) =>
    high("tunnel-ingress", INGRESS_TITLE, false, `${problem} ${RENDER_AGAIN}`, config.address);
  if (expected === undefined) {
    return fail(
      "OpsCrew renders no tunnel here for this deploy plan, so nothing may route through it.",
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
  for (let index = 0; index < Math.max(ingress.length, expected.length); index += 1) {
    const want = expected[index];
    if (want === undefined || !sameRoute(ingress[index], want)) {
      problems.add(routeName(ingress[index], want));
    }
  }
  if (problems.size > 0) {
    return fail(
      `The tunnel's routes are not the ones OpsCrew renders for the deploy plan, at: ${[...problems].join("; ")}.`,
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

/** What the Access checks read from the plan: its resources and their configuration. */
interface AccessPlan {
  resources: readonly PlannedResourceJson[];
  expressions: ReadonlyMap<string, Record<string, unknown>>;
}

/** The one planned resource at `address` (without instance keys), or `undefined`. */
function single(plan: AccessPlan, address: string): PlannedResourceJson | undefined {
  const found = plan.resources.filter((r) => configAddress(r.address) === address);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * True when the configuration's expression `field` of the resource at `address` references only
 * `target`, a resource of its own module (`<type>.<name>`, its instance or its `id`). On a first
 * plan the ids are unknown, so these references are the only link between the two.
 */
function refersOnlyTo(address: string, field: string, target: string, plan: AccessPlan): boolean {
  const expression = plan.expressions.get(configAddress(address))?.[field];
  const references =
    isRecord(expression) && Array.isArray(expression.references) ? expression.references : [];
  return (
    references.length > 0 &&
    references.every((reference) => {
      if (typeof reference !== "string") return false;
      // The engine lists every step of a reference: `<type>.<name>[0].id`, `<type>.<name>[0]`, ….
      const [type, name, attribute, ...rest] = configAddress(reference).split(".");
      return (
        `${moduleOf(address)}${type}.${name}` === target &&
        (attribute === undefined || attribute === "id") &&
        rest.length === 0
      );
    })
  );
}

/**
 * True when `include` is exactly the service token `token`: by its known id, or (`unknownInclude`
 * marks the id unknown) when the configuration references only that token (`referenced`).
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
    isRecord(unknownItem) &&
    isRecord(unknownItem.service_token) &&
    unknownItem.service_token.token_id === true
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

function policyName(policy: PlannedResourceJson): string {
  return text(policy.values.name) ? policy.values.name : policy.address;
}

/**
 * Why an Access application on a deploy hostname lets in more than the deploy's service token: it
 * must have exactly one policy entry, its module's deploy policy by known id or by reference, with
 * no decision or include of its own beyond the deploy policy's; that policy is Service Auth and
 * includes exactly its module's service token.
 */
function applicationProblems(application: PlannedResourceJson, plan: AccessPlan): string[] {
  const { address } = application;
  const entries = application.values.policies;
  if (!Array.isArray(entries)) return [`OpsCrew cannot tell which policy ${address} uses`];
  if (entries.length !== 1) {
    return [`${address} has ${entries.length} policies, where OpsCrew gives it only the deploy's`];
  }
  const module = moduleOf(address);
  const policy = single(plan, `${module}${ACCESS_POLICY}.${DEPLOY}`);
  const tokenAddress = `${module}${SERVICE_TOKEN}.${DEPLOY}`;
  const token = single(plan, tokenAddress);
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
    !isRecord(unknownEntry) ||
    unknownEntry.id !== true ||
    !refersOnlyTo(address, "policies", `${module}${ACCESS_POLICY}.${DEPLOY}`, plan)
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
    const referenced = refersOnlyTo(policy.address, "include", tokenAddress, plan);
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

/** True when an application's hostname, or one of its destinations, is `host` or a path on it. */
function covers(application: PlannedResourceJson, host: string, exactly = false): boolean {
  const uris: unknown[] = [application.values.domain];
  if (Array.isArray(application.values.destinations)) {
    for (const destination of application.values.destinations) {
      if (isRecord(destination)) uris.push(destination.uri);
    }
  }
  return uris.some((uri) => {
    if (typeof uri !== "string") return false;
    const [name = "", ...path] = uri.split("/");
    return dnsName(name) === dnsName(host) && (!exactly || path.length === 0);
  });
}

/** A hostname the deploy reaches through a tunnel, and the tunnel config that routes it. */
interface DeployHost {
  name: string;
  /** SSH's hostname; Portainer webhook's otherwise. */
  ssh: boolean;
  config: string;
}

function deployHosts(plan: DeployPlan): DeployHost[] {
  const ssh = sshHostname(plan);
  const webhook = webhookHostname(plan);
  return [
    ...(ssh === undefined ? [] : [{ name: ssh, ssh: true, config: tunnelConfigAddress("tunnel") }]),
    ...(webhook === undefined
      ? []
      : [{ name: webhook, ssh: false, config: tunnelConfigAddress("portainer_tunnel") }]),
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

/** `tunnel-ssh-access` for one deploy hostname. */
function accessResult(
  host: DeployHost,
  plan: AccessPlan,
  records: readonly PlannedResourceJson[],
  wildcard: boolean,
  heldBack: boolean,
): PolicyResult {
  const service = serviceOf(host);
  const title = accessTitle(host);
  const applications = plan.resources.filter(
    (r) => r.type === ACCESS_APPLICATION && covers(r, host.name),
  );
  const own = applications.find(
    (a) => a.values.type === "self_hosted" && covers(a, host.name, true),
  );
  if (own === undefined) {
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
  const problems = applications.flatMap((application) => applicationProblems(application, plan));
  return high(
    "tunnel-ssh-access",
    title,
    problems.length === 0,
    problems.length === 0
      ? `Only the deploy's service token passes Cloudflare Access on ${host.name}.`
      : `On ${host.name}, ${problems.join("; ")}. Only OpsCrew's deploy policy (Service Auth, its service token as the only include) may guard ${service}. ${RENDER_AGAIN}`,
    own.address,
  );
}

/** `tunnel-ssh-dns` for one record of a deploy hostname, routed by the tunnel `tunnelId`. */
function recordResult(
  host: DeployHost,
  record: PlannedResourceJson,
  tunnelId: unknown,
): PolicyResult {
  const content = record.values.content;
  const known =
    typeof content === "string" &&
    text(tunnelId) &&
    dnsName(content) === dnsName(`${tunnelId}.cfargotunnel.com`);
  // The tunnel's id, and so the record's content, is unknown until the tunnel exists.
  const target = known || (content === undefined && record.unknown.content === true);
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
  const configs = resources.filter((r) => r.type === TUNNEL_CONFIG);
  const expected = expectedTunnelIngress(deployPlan, (name) => rootVariable(planJson, name));
  const results = configs.map((config) => ingressResult(config, expected.get(config.address)));
  for (const resource of resources) {
    if (!TUNNEL_TYPE.test(resource.type) || resource.type === TUNNEL) continue;
    if (resource.type === TUNNEL_CONFIG) continue;
    results.push(
      high(
        "tunnel-ingress",
        INGRESS_TITLE,
        false,
        `OpsCrew never plans a ${resource.type}: it reaches past the hostnames Access protects. ${RENDER_AGAIN}`,
        resource.address,
      ),
    );
  }
  const plan: AccessPlan = { resources, expressions: configResourceExpressions(planJson) };
  const zone = deployPlan.dns.zone;
  const heldBack =
    rootVariable(planJson, "access_applications") === false &&
    rootVariable(planJson, "protected_route_records") === false;
  const recordsHeldBack = rootVariable(planJson, "protected_route_records") === false;
  const dnsRecords = resources.filter((r) => r.type === DNS_RECORD);
  // Only a hostname whose tunnel the plan holds: the routes check keeps it off every other tunnel.
  for (const host of deployHosts(deployPlan)) {
    const config = configs.find((c) => c.address === host.config);
    if (config === undefined) continue;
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
    const records = dnsRecords.filter((r) => recordNames(r, zone).includes(dnsName(host.name)));
    const wildcard = dnsRecords.some((r) => wildcardCovers(r, host.name, zone));
    results.push(accessResult(host, plan, records, wildcard, heldBack));
    for (const record of records) {
      results.push(recordResult(host, record, config.values.tunnel_id));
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
