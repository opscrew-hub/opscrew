/**
 * Policy checks of a plan's Cloudflare Tunnels and of the deploy's way in through them, its SSH or
 * Portainer's webhook (issue #492), read from the plan JSON alone, so they cover every root that
 * holds a tunnel: a server the user owns, one OpsCrew created and serves through the tunnel, and a
 * Portainer target.
 *
 * - `tunnel-ingress`, for each tunnel's routes: the last one, and only that one, has no hostname
 *   and is the `http_status:404` catch-all; SSH goes only to one exact hostname (no wildcard); and
 *   every route goes to the server itself, where the connector runs. A Portainer target's
 *   connectors run in its stacks and reach Caddy on the stack's network or the user's Portainer, so
 *   there only SSH routes (never OpsCrew's) must stay on the connector's host, and every route's
 *   hostname is one OpsCrew renders from the deploy plan: the app's domain, its `www.` alias, or
 *   the webhook's hostname.
 * - `tunnel-ssh-access`, for each hostname behind the deploy's Access: one a route sends to
 *   `ssh://`, one a route with a path serves (Portainer's webhook), or one whose exact self-hosted
 *   application has a Service Auth policy. On a Portainer target redeployed through Cloudflare, the
 *   webhook's hostname is the root's `portainer_hostname` (written from the deploy plan), checked
 *   whatever its route and policies say; the check fails when the plan names no such hostname or no
 *   route serves it. A self-hosted Access application covers each hostname, and every policy of
 *   every application on it, referenced or written into the application, is the deploy's Service
 *   Auth policy (`non_identity`, one of the plan's service tokens as its only include). The app's
 *   own Access and its health route's bypass sit on the app's hostname, so they are never read
 *   here. Without an application it passes only while the root holds Access applications back
 *   (`access_applications = false`, a Cloudflare move's zone that is not active yet) and no record
 *   names the hostname.
 * - `tunnel-ssh-dns`, for each record of such a hostname (in full or relative to the plan's zone):
 *   a proxied CNAME to the tunnel. The webhook's hostname must have one unless the root holds the
 *   protected records back (`protected_route_records = false`).
 *
 * Values known only after apply: an application's policy ids on a first plan (the policies it
 * references in the configuration are checked instead, one for each entry without an id), a
 * service token include's token id (the include must then reference only the plan's service tokens
 * in the configuration) and a record's content (the tunnel's id; the module always sets it to
 * `<tunnel id>.cfargotunnel.com`, so an unknown content passes when the record is a proxied CNAME).
 * Unknown routes or policies, and references to anything else (a variable, a data source, another
 * module), fail: what can't be read can't be approved.
 */
import type { PlannedResourceJson, PolicyResult } from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { accessApplicationsHeldBack, configResourceExpressions, rootVariable } from "./plan-json";

const TUNNEL_CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
const SERVICE_TOKEN = "cloudflare_zero_trust_access_service_token";
const DNS_RECORD = "cloudflare_dns_record";
const CATCH_ALL = "http_status:404";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Resource address without `count`/`for_each` keys: `module.a[0].x.y["k"]` becomes `module.a.x.y`. */
function configAddress(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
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

/** A tunnel config's routes, or `undefined` when they are not known before apply. */
function ingressOf(config: PlannedResourceJson): Record<string, unknown>[] | undefined {
  const value = config.values.config;
  if (!isRecord(value) || !Array.isArray(value.ingress)) return undefined;
  return value.ingress.map((rule): Record<string, unknown> => (isRecord(rule) ? rule : {}));
}

function isSsh(rule: Record<string, unknown>): boolean {
  return typeof rule.service === "string" && rule.service.startsWith("ssh://");
}

/** True when a route's service is a status answer or a service on the connector's own host. */
function isLocal(service: unknown): boolean {
  if (typeof service !== "string") return false;
  if (service.startsWith("http_status:")) return true;
  try {
    return LOCAL_HOSTS.has(new URL(service).hostname);
  } catch {
    return false;
  }
}

function text(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * `tunnel-ingress` for one tunnel's config. Its connector runs on the server, so every route stays
 * there, unless `portainer` gives the hostnames a Portainer target's tunnels may route. Never names
 * a route's service (an address).
 */
function ingressResult(
  config: PlannedResourceJson,
  portainer: ReadonlySet<string> | undefined,
): PolicyResult {
  const onServer = portainer === undefined;
  const title = "The tunnel routes only where it should";
  const ingress = ingressOf(config);
  if (ingress === undefined) {
    return high(
      "tunnel-ingress",
      title,
      false,
      "The tunnel's routes are not known before apply, so OpsCrew cannot check where they go. Render the infrastructure again with `opscrew provision`.",
      config.address,
    );
  }
  const problems: string[] = [];
  const last = ingress.at(-1);
  if (last === undefined || last.service !== CATCH_ALL || text(last.hostname) || text(last.path)) {
    problems.push(`its last route is not the ${CATCH_ALL} catch-all for every other hostname`);
  }
  for (const [index, rule] of ingress.entries()) {
    const where = text(rule.hostname) ? rule.hostname : "a route without a hostname";
    // cloudflared takes the first route that matches; one without a hostname matches every one.
    if (!text(rule.hostname) && index < ingress.length - 1) {
      problems.push(
        "a route without a hostname comes before the last route, so it takes every hostname",
      );
    }
    if (isSsh(rule) && (!text(rule.hostname) || rule.hostname.includes("*"))) {
      problems.push(`${where} carries SSH, which OpsCrew routes only for its one exact hostname`);
    }
    if ((onServer || isSsh(rule)) && !isLocal(rule.service)) {
      problems.push(`${where} goes somewhere other than the server itself`);
    }
    if (portainer !== undefined && text(rule.hostname) && !portainer.has(rule.hostname)) {
      problems.push(
        `${rule.hostname} is not a hostname OpsCrew routes on a Portainer target (the app's domain, its www. alias or the webhook's)`,
      );
    }
  }
  return high(
    "tunnel-ingress",
    title,
    problems.length === 0,
    problems.length > 0
      ? `The tunnel's routes are not OpsCrew's: ${problems.join("; ")}. Render the infrastructure again with \`opscrew provision\`.`
      : onServer
        ? "Every route of the tunnel goes to the server itself, and any other hostname gets a 404."
        : "The tunnel routes only the hostnames OpsCrew renders for the app, and any other hostname or path gets a 404.",
    config.address,
  );
}

/** A resource's module prefix, without instance keys: `module.a[0].x.y` becomes `module.a.`. */
function moduleOf(address: string): string {
  return configAddress(address)
    .split(".")
    .slice(0, -2)
    .map((part) => `${part}.`)
    .join("");
}

/** What the Access checks read from the plan: Access resources, service tokens, configuration. */
interface AccessPlan {
  applications: readonly PlannedResourceJson[];
  policies: readonly PlannedResourceJson[];
  tokens: readonly PlannedResourceJson[];
  expressions: ReadonlyMap<string, Record<string, unknown>>;
}

/** An application's `policies` entries: each a policy's id, or a policy written into it. */
function policyEntries(application: PlannedResourceJson): unknown[] {
  return Array.isArray(application.values.policies) ? application.values.policies : [];
}

/**
 * The resources of `type` in the module of `address` (addresses without instance keys) that its
 * configuration's expression `field` references, or `undefined` when that expression references
 * anything else: a variable, a local value, a data source, another module or another attribute.
 * On a first plan the ids are unknown, so these references are the only link between the two.
 */
function localReferences(
  address: string,
  field: string,
  type: string,
  expressions: ReadonlyMap<string, Record<string, unknown>>,
): Set<string> | undefined {
  const expression = expressions.get(configAddress(address))?.[field];
  const references =
    isRecord(expression) && Array.isArray(expression.references) ? expression.references : [];
  const targets = new Set<string>();
  for (const reference of references) {
    if (typeof reference !== "string") return undefined;
    // The engine lists every step of a reference: `<type>.<name>[0].id`, `<type>.<name>[0]`, ….
    const [kind, name, attribute, ...rest] = configAddress(reference).split(".");
    if (kind !== type || name === undefined || rest.length > 0) return undefined;
    if (attribute !== undefined && attribute !== "id") return undefined;
    targets.add(`${moduleOf(address)}${kind}.${name}`);
  }
  return targets;
}

/**
 * The planned policies of an application: by id where the id is known, by the configuration's
 * references where it is not. `unresolved` when one of them can't be found in the plan: an id no
 * planned policy has, fewer referenced policies than entries without a known id, or a reference to
 * anything but a policy of the application's module.
 */
function applicationPolicies(
  application: PlannedResourceJson,
  plan: AccessPlan,
): { found: PlannedResourceJson[]; unresolved: boolean } {
  const entries = policyEntries(application);
  const referenced = localReferences(
    application.address,
    "policies",
    ACCESS_POLICY,
    plan.expressions,
  );
  const found = new Set<PlannedResourceJson>();
  let unresolved = entries.length === 0 || referenced === undefined;
  let unknownIds = 0;
  for (const entry of entries) {
    const id = isRecord(entry) ? entry.id : undefined;
    if (!text(id)) {
      unknownIds += 1;
      continue;
    }
    const policy = plan.policies.find((p) => p.values.id === id);
    if (policy === undefined) unresolved = true;
    else found.add(policy);
  }
  if (unknownIds > 0) {
    const matching = plan.policies.filter((p) => referenced?.has(configAddress(p.address)));
    if (matching.length < unknownIds) unresolved = true;
    for (const policy of matching) found.add(policy);
  }
  return { found: [...found], unresolved };
}

/**
 * True when every include is one of the plan's service tokens: by its token id when known, else
 * (`unknownInclude` marks it unknown) when the configuration's include references only the plan's
 * service tokens (`referenced`).
 */
function serviceTokenIncludes(
  include: unknown,
  unknownInclude: unknown,
  plan: AccessPlan,
  referenced: boolean,
): boolean {
  if (!Array.isArray(include) || include.length === 0) return false;
  const tokenIds = plan.tokens.map((token) => token.values.id).filter(text);
  return include.every((item, index) => {
    if (!isRecord(item)) return false;
    // Plan JSON writes every selector the include does not use as null.
    const selectors = Object.keys(item).filter((key) => item[key] !== null);
    if (selectors.length !== 1 || selectors[0] !== "service_token") return false;
    if (!isRecord(item.service_token)) return false;
    const tokenId = item.service_token.token_id;
    if (text(tokenId)) return tokenIds.includes(tokenId);
    const unknownItem = Array.isArray(unknownInclude) ? unknownInclude[index] : undefined;
    return (
      referenced &&
      isRecord(unknownItem) &&
      isRecord(unknownItem.service_token) &&
      unknownItem.service_token.token_id === true
    );
  });
}

/** True for the deploy's policy: Service Auth, the plan's service tokens as its only includes. */
function isDeployPolicy(policy: PlannedResourceJson, plan: AccessPlan): boolean {
  const tokens = localReferences(policy.address, "include", SERVICE_TOKEN, plan.expressions);
  const referenced =
    tokens !== undefined &&
    tokens.size > 0 &&
    [...tokens].every((target) => plan.tokens.some((t) => configAddress(t.address) === target));
  return (
    policy.values.decision === "non_identity" &&
    serviceTokenIncludes(policy.values.include, policy.unknown.include, plan, referenced)
  );
}

/**
 * True when an application's policy entry carries a decision or includes of its own (an inline
 * policy) that let in more than the plan's service tokens. An unknown token id can't be traced from
 * an entry, so it fails here.
 */
function inlineLetsMoreIn(entry: unknown, plan: AccessPlan): boolean {
  if (!isRecord(entry)) return false;
  const { decision, include } = entry;
  if (decision !== undefined && decision !== null && decision !== "non_identity") return true;
  if (include === undefined || include === null) return false;
  if (!Array.isArray(include)) return true;
  return include.length > 0 && !serviceTokenIncludes(include, undefined, plan, false);
}

/** True when an application's hostname, or one of its destinations, is `host` or a path on it. */
function covers(application: PlannedResourceJson, host: string, exactly = false): boolean {
  const uris: unknown[] = [application.values.domain];
  if (Array.isArray(application.values.destinations)) {
    for (const destination of application.values.destinations) {
      if (isRecord(destination)) uris.push(destination.uri);
    }
  }
  return uris.some(
    (uri) => uri === host || (!exactly && typeof uri === "string" && uri.startsWith(`${host}/`)),
  );
}

function policyName(policy: PlannedResourceJson): string {
  return text(policy.values.name) ? policy.values.name : policy.address;
}

/**
 * True when an exact self-hosted application of `host` has a Service Auth (`non_identity`) policy,
 * referenced or written into it: the hostname is the deploy's way in (Portainer's webhook).
 */
function servesDeploy(host: string, plan: AccessPlan): boolean {
  return plan.applications.some(
    (application) =>
      application.values.type === "self_hosted" &&
      covers(application, host, true) &&
      (applicationPolicies(application, plan).found.some(
        (policy) => policy.values.decision === "non_identity",
      ) ||
        policyEntries(application).some((e) => isRecord(e) && e.decision === "non_identity")),
  );
}

/** What a hostname behind the deploy's Access serves, for the messages. */
function serviceOf(ssh: boolean): string {
  return ssh ? "the server's SSH" : "the deploy's webhook";
}

function accessTitle(ssh: boolean): string {
  const reach = ssh ? "SSH" : "its webhook";
  return `Cloudflare Access lets only the deploy's service token reach ${reach}`;
}

function recordTitle(ssh: boolean): string {
  return ssh
    ? "SSH's DNS record points at the tunnel"
    : "The webhook's DNS record points at the tunnel";
}

/** `tunnel-ssh-access` for one hostname behind the deploy's Access (`ssh` when it carries SSH). */
function accessResult(
  host: string,
  ssh: boolean,
  plan: AccessPlan,
  records: readonly PlannedResourceJson[],
  heldBack: boolean,
): PolicyResult {
  const service = serviceOf(ssh);
  const title = accessTitle(ssh);
  const applications = plan.applications.filter((a) => covers(a, host));
  const own = applications.find((a) => a.values.type === "self_hosted" && covers(a, host, true));
  if (own === undefined) {
    // During a Cloudflare move the zone is not active yet: no application, and no record either.
    const passed = heldBack && records.length === 0;
    return high(
      "tunnel-ssh-access",
      title,
      passed,
      passed
        ? `${host} has no Access application while the plan holds them back (access_applications = false), and no DNS record sends it to the tunnel, so nothing reaches ${service}; its record comes once Access protects it.`
        : records.length === 0
          ? `No self-hosted Access application covers ${host}, and the plan does not hold Access applications back, so any DNS record sending it to the tunnel would let anyone reach ${service}. Render the infrastructure again with \`opscrew provision\`.`
          : `No self-hosted Access application covers ${host}, but the plan gives it a DNS record, so anyone could reach ${service}. Render the infrastructure again with \`opscrew provision\`.`,
    );
  }
  const problems: string[] = [];
  for (const application of applications) {
    const { found, unresolved } = applicationPolicies(application, plan);
    if (unresolved) {
      problems.push(`OpsCrew cannot tell which policies ${application.address} has`);
    }
    if (policyEntries(application).some((entry) => inlineLetsMoreIn(entry, plan))) {
      problems.push(
        `a policy written into ${application.address} lets in more than the deploy's service token`,
      );
    }
    for (const policy of found.filter((p) => !isDeployPolicy(p, plan))) {
      problems.push(
        `the policy ${policyName(policy)} lets in more than the deploy's service token`,
      );
    }
  }
  return high(
    "tunnel-ssh-access",
    title,
    problems.length === 0,
    problems.length === 0
      ? `Only the deploy's service token passes Cloudflare Access on ${host}.`
      : `On ${host}, ${problems.join("; ")}. Only OpsCrew's deploy policy (Service Auth, its service token as the only include) may guard ${service}. Render the infrastructure again with \`opscrew provision\`.`,
    own.address,
  );
}

/**
 * True when a record's name is `host`: written in full, or relative to the plan's zone
 * (`ssh-shop` in `example.com`). DNS names ignore case and a final dot.
 */
function namesHost(name: unknown, host: string, zone: string | undefined): boolean {
  if (typeof name !== "string") return false;
  const key = (value: string) => value.toLowerCase().replace(/\.$/, "");
  return key(name) === key(host) || (zone !== undefined && `${key(name)}.${zone}` === key(host));
}

/** `tunnel-ssh-dns` for one record of a hostname behind the deploy's Access. */
function recordResult(
  host: string,
  ssh: boolean,
  record: PlannedResourceJson,
  tunnelIds: readonly unknown[],
): PolicyResult {
  const content = record.values.content;
  const targets = tunnelIds.filter(text).map((id) => `${id}.cfargotunnel.com`);
  const known = typeof content === "string" && targets.includes(content);
  // The tunnel's id, and so the record's content, is unknown until the tunnel exists.
  const target = known || (content === undefined && record.unknown.content === true);
  const passed = record.values.type === "CNAME" && record.values.proxied === true && target;
  return high(
    "tunnel-ssh-dns",
    recordTitle(ssh),
    passed,
    passed
      ? `${host} is a proxied CNAME to the tunnel, so the address behind it stays hidden.`
      : `${host} must be a proxied CNAME to its tunnel (<tunnel id>.cfargotunnel.com), never an address record or a record Cloudflare does not proxy. Render the infrastructure again with \`opscrew provision\`.`,
    record.address,
  );
}

/**
 * The hostnames OpsCrew routes on a Portainer target's root, from the deploy plan: the app's
 * domain, its `www.` alias when the plan has one, and the webhook's hostname when there is one. It
 * renders no other (Portainer's UI, Beszel and the add-ons run only on servers).
 */
function portainerHostnames(deployPlan: DeployPlan, webhook: string | undefined): Set<string> {
  const { domain, www } = deployPlan.dns;
  const app = domain === undefined ? [] : www ? [domain, `www.${domain}`] : [domain];
  return new Set(webhook === undefined ? app : [...app, webhook]);
}

/** The tunnel and deploy-Access checks of a plan's planned resources (see the module comment). */
export function evaluateTunnelPolicies(
  resources: readonly PlannedResourceJson[],
  planJson: unknown,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const configs = resources.filter((r) => r.type === TUNNEL_CONFIG);
  // A Portainer target redeployed through Cloudflare: its webhook's hostname is the root's
  // `portainer_hostname`, which OpsCrew writes from the deploy plan, so it is checked whatever the
  // routes and policies of the HCL say about it.
  const target = deployPlan.target;
  const webhookRoot =
    target.provider === "portainer" && target.redeploy === "cloudflare" && configs.length > 0;
  const named = webhookRoot ? rootVariable(planJson, "portainer_hostname") : undefined;
  const webhook = text(named) ? named : undefined;
  const portainer =
    target.provider === "portainer" ? portainerHostnames(deployPlan, webhook) : undefined;
  const results = configs.map((config) => ingressResult(config, portainer));
  const plan: AccessPlan = {
    applications: resources.filter((r) => r.type === ACCESS_APPLICATION),
    policies: resources.filter((r) => r.type === ACCESS_POLICY),
    tokens: resources.filter((r) => r.type === SERVICE_TOKEN),
    expressions: configResourceExpressions(planJson),
  };
  if (webhookRoot && webhook === undefined) {
    results.push(
      high(
        "tunnel-ssh-access",
        accessTitle(false),
        false,
        "The plan does not name Portainer's webhook hostname (the root's portainer_hostname variable), so OpsCrew cannot check what protects the deploy's webhook. Render the infrastructure again with `opscrew provision`.",
      ),
    );
  }
  // Each hostname behind the deploy's Access (SSH, or Portainer's webhook: that hostname, a route
  // with a path, or a hostname whose own application is Service Auth), whether it carries SSH, and
  // its tunnels' ids.
  const entries = new Map<string, { ssh: boolean; tunnelIds: unknown[] }>();
  for (const config of configs) {
    for (const rule of ingressOf(config) ?? []) {
      if (!text(rule.hostname)) continue;
      const host = rule.hostname;
      const deployEntry = isSsh(rule) || text(rule.path) || host === webhook;
      if (!deployEntry && !servesDeploy(host, plan)) continue;
      const entry = entries.get(host) ?? { ssh: false, tunnelIds: [] };
      entries.set(host, {
        ssh: entry.ssh || isSsh(rule),
        tunnelIds: [...entry.tunnelIds, config.values.tunnel_id],
      });
    }
  }
  if (webhook !== undefined && !entries.has(webhook)) {
    results.push(
      high(
        "tunnel-ssh-access",
        accessTitle(false),
        false,
        `No tunnel route serves ${webhook}, the deploy's webhook hostname. Render the infrastructure again with \`opscrew provision\`.`,
      ),
    );
    entries.set(webhook, { ssh: false, tunnelIds: [] });
  }
  const heldBack = accessApplicationsHeldBack(planJson);
  for (const [host, { ssh, tunnelIds }] of entries) {
    const records = resources.filter(
      (r) => r.type === DNS_RECORD && namesHost(r.values.name, host, deployPlan.dns.zone),
    );
    results.push(accessResult(host, ssh, plan, records, heldBack));
    for (const record of records) results.push(recordResult(host, ssh, record, tunnelIds));
    // The webhook's record is held back only with the other protected records, during a move.
    if (
      host === webhook &&
      records.length === 0 &&
      rootVariable(planJson, "protected_route_records") !== false
    ) {
      results.push(
        high(
          "tunnel-ssh-dns",
          recordTitle(false),
          false,
          `${host} has no DNS record to its tunnel, so the deploy cannot reach Portainer's webhook. Render the infrastructure again with \`opscrew provision\`.`,
        ),
      );
    }
  }
  return results;
}
