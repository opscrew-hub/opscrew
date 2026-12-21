/**
 * Policy checks of a plan's Cloudflare Tunnels and of the deploy's SSH they carry (issue #492),
 * read from the plan JSON alone, so they cover every root that holds a tunnel: a server the user
 * owns, one OpsCrew created and serves through the tunnel, and a Portainer target.
 *
 * - `tunnel-ingress`, for each tunnel's routes: the last one is the `http_status:404` catch-all,
 *   and a tunnel that carries SSH (its connector runs on the server) routes only to the server
 *   itself. A tunnel without SSH runs in a Portainer stack and reaches Caddy on the stack's network
 *   or the user's Portainer, so only its catch-all is checked.
 * - `tunnel-ssh-access`, for each hostname a route sends to `ssh://`: a self-hosted Access
 *   application covers it, and every policy of every application on it is the deploy's Service
 *   Auth policy (`non_identity`, the service token as its only include). The app's own Access and
 *   its health route's bypass sit on the app's hostname, so they are never read here.
 * - `tunnel-ssh-dns`, for each record of such a hostname: a proxied CNAME to the tunnel.
 *
 * Values known only after apply: an application's policy ids on a first plan (the policies it
 * references in the configuration are checked instead), a service token include's token id (the
 * include still names `service_token`) and a record's content (the tunnel's id; the module always
 * sets it to `<tunnel id>.cfargotunnel.com`, so an unknown content passes when the record is a
 * proxied CNAME). Unknown routes or policies fail: what can't be read can't be approved.
 */
import type { PlannedResourceJson, PolicyResult } from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";

const TUNNEL_CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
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

/** `tunnel-ingress` for one tunnel's config. Never names a route's service (an address). */
function ingressResult(config: PlannedResourceJson): PolicyResult {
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
  const onServer = ingress.some(isSsh);
  for (const rule of ingress) {
    if ((onServer || isSsh(rule)) && !isLocal(rule.service)) {
      const where = text(rule.hostname) ? rule.hostname : "a route without a hostname";
      problems.push(`${where} goes somewhere other than the server itself`);
    }
  }
  return high(
    "tunnel-ingress",
    title,
    problems.length === 0,
    problems.length > 0
      ? `The tunnel's routes are not OpsCrew's: ${problems.join("; ")}. Render the infrastructure again with \`opscrew provision\`.`
      : onServer
        ? "Every route of the tunnel goes to the server itself (SSH to its own port), and any other hostname gets a 404."
        : "Any hostname or path the tunnel does not route gets a 404.",
    config.address,
  );
}

/**
 * The access policies each application references in its `policies` expression, by application
 * address without instance keys, read from the plan's `configuration` section: on a first plan the
 * policies' ids are unknown, so these references are the only link between the two.
 */
function applicationPolicyReferences(planJson: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const walk = (module: unknown, prefix: string) => {
    if (!isRecord(module)) return;
    for (const resource of Array.isArray(module.resources) ? module.resources : []) {
      if (!isRecord(resource) || resource.type !== ACCESS_APPLICATION) continue;
      if (typeof resource.address !== "string") continue;
      const expressions = isRecord(resource.expressions) ? resource.expressions : {};
      const policies = isRecord(expressions.policies) ? expressions.policies : {};
      const references = Array.isArray(policies.references) ? policies.references : [];
      const targets = new Set<string>();
      for (const reference of references) {
        if (typeof reference !== "string") continue;
        const target = configAddress(reference).replace(/\.id$/, "");
        if (target.startsWith(`${ACCESS_POLICY}.`) && target.split(".").length === 2) {
          targets.add(`${prefix}${target}`);
        }
      }
      out.set(`${prefix}${resource.address}`, targets);
    }
    const calls = isRecord(module.module_calls) ? module.module_calls : {};
    for (const [name, call] of Object.entries(calls)) {
      if (isRecord(call)) walk(call.module, `${prefix}module.${name}.`);
    }
  };
  if (isRecord(planJson) && isRecord(planJson.configuration)) {
    walk(planJson.configuration.root_module, "");
  }
  return out;
}

/**
 * The planned policies of an application: by id where the id is known, by the configuration's
 * references where it is not. `unresolved` when one of them can't be found in the plan.
 */
function applicationPolicies(
  application: PlannedResourceJson,
  policies: readonly PlannedResourceJson[],
  references: Map<string, Set<string>>,
): { found: PlannedResourceJson[]; unresolved: boolean } {
  const entries = Array.isArray(application.values.policies) ? application.values.policies : [];
  const found = new Set<PlannedResourceJson>();
  let unresolved = entries.length === 0;
  let unknownIds = false;
  for (const entry of entries) {
    const id = isRecord(entry) ? entry.id : undefined;
    if (!text(id)) {
      unknownIds = true;
      continue;
    }
    const policy = policies.find((p) => p.values.id === id);
    if (policy === undefined) unresolved = true;
    else found.add(policy);
  }
  if (unknownIds) {
    const referenced = references.get(configAddress(application.address)) ?? new Set<string>();
    const matching = policies.filter((p) => referenced.has(configAddress(p.address)));
    if (matching.length === 0) unresolved = true;
    for (const policy of matching) found.add(policy);
  }
  return { found: [...found], unresolved };
}

/** True for the deploy's policy: Service Auth, with service tokens as its only includes. */
function isDeployPolicy(policy: PlannedResourceJson): boolean {
  const includes = Array.isArray(policy.values.include) ? policy.values.include : [];
  return (
    policy.values.decision === "non_identity" &&
    includes.length > 0 &&
    includes.every((item) => {
      if (!isRecord(item)) return false;
      // Plan JSON writes every selector the include does not use as null.
      const selectors = Object.keys(item).filter((key) => item[key] !== null);
      return selectors.length === 1 && selectors[0] === "service_token";
    })
  );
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

/** `tunnel-ssh-access` for one SSH hostname. */
function sshAccessResult(
  host: string,
  resources: readonly PlannedResourceJson[],
  references: Map<string, Set<string>>,
  records: readonly PlannedResourceJson[],
): PolicyResult {
  const title = "Cloudflare Access lets only the deploy's service token reach SSH";
  const applications = resources.filter((r) => r.type === ACCESS_APPLICATION && covers(r, host));
  const own = applications.find((a) => a.values.type === "self_hosted" && covers(a, host, true));
  if (own === undefined) {
    return high(
      "tunnel-ssh-access",
      title,
      records.length === 0,
      records.length === 0
        ? `${host} has no Access application yet, and no DNS record sends it to the tunnel, so nothing reaches SSH; its record comes once Access protects it.`
        : `No self-hosted Access application covers ${host}, but its DNS record sends it to the tunnel, so anyone could reach the server's SSH. Render the infrastructure again with \`opscrew provision\`.`,
    );
  }
  const policies = resources.filter((r) => r.type === ACCESS_POLICY);
  const problems: string[] = [];
  for (const application of applications) {
    const { found, unresolved } = applicationPolicies(application, policies, references);
    if (unresolved) {
      problems.push(`OpsCrew cannot tell which policies ${application.address} has`);
    }
    for (const policy of found.filter((p) => !isDeployPolicy(p))) {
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
      : `On ${host}, ${problems.join("; ")}. Only OpsCrew's deploy policy (Service Auth, its service token as the only include) may guard SSH.`,
    own.address,
  );
}

/** `tunnel-ssh-dns` for one record of an SSH hostname. */
function sshRecordResult(
  host: string,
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
    "SSH's DNS record points at the tunnel",
    passed,
    passed
      ? `${host} is a proxied CNAME to the tunnel, so the server's address stays hidden.`
      : `${host} must be a proxied CNAME to its tunnel (<tunnel id>.cfargotunnel.com), never an address record or a record Cloudflare does not proxy. Render the infrastructure again with \`opscrew provision\`.`,
    record.address,
  );
}

/** The tunnel and deploy-SSH checks of a plan's planned resources (see the module comment). */
export function evaluateTunnelPolicies(
  resources: readonly PlannedResourceJson[],
  planJson: unknown,
): PolicyResult[] {
  const configs = resources.filter((r) => r.type === TUNNEL_CONFIG);
  const results = configs.map(ingressResult);
  // Each SSH hostname and the ids of the tunnels routing it.
  const sshHosts = new Map<string, unknown[]>();
  for (const config of configs) {
    for (const rule of ingressOf(config) ?? []) {
      if (!isSsh(rule) || !text(rule.hostname)) continue;
      const tunnelIds = sshHosts.get(rule.hostname) ?? [];
      sshHosts.set(rule.hostname, [...tunnelIds, config.values.tunnel_id]);
    }
  }
  if (sshHosts.size === 0) return results;
  const references = applicationPolicyReferences(planJson);
  for (const [host, tunnelIds] of sshHosts) {
    const records = resources.filter((r) => r.type === DNS_RECORD && r.values.name === host);
    results.push(sshAccessResult(host, resources, references, records));
    for (const record of records) results.push(sshRecordResult(host, record, tunnelIds));
  }
  return results;
}
