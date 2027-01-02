import type {
  ManagedCloudProviderId,
  PlannedFirewallRule,
  PlannedResourceJson,
  PolicyResult,
  ProviderSecOps,
  Severity,
} from "@opscrew/contracts";
import { isRecord, listText } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  activeEdgeProvider,
  allPublicPortsOf,
  type DeployPlan,
  isManagedCloudTarget,
  requireWebProcess,
  serverPublicPortsOf,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { z } from "zod";
import { evaluateAwsPlanPolicies } from "./aws";
import { evaluateAzurePlanPolicies } from "./azure";
import { evaluateCompanionPolicies } from "./companions";
import { evaluateGameServerPolicies } from "./game-server";
import { evaluateGcpPlanPolicies } from "./gcp";
import { evaluateMailServerPolicies } from "./mail-server";
import { accessApplicationsHeldBack } from "./plan-json";
import { evaluateStreamingPolicies } from "./streaming";
import { evaluateAdminPageAccessPolicies, evaluateTunnelPolicies } from "./tunnel";

const OPEN_TO_ALL = new Set(["0.0.0.0/0", "::/0"]);
const PUBLIC_TCP_PORTS = new Set(["22", "80", "443"]);
const PUBLIC_UDP_PORTS = new Set(["443"]);

/**
 * True when the plan asks for the provider's automated backups of the server it creates; never
 * for a server the user owns (or a Portainer target, which has no server).
 */
function planWantsBackups(target: { provider: string; backups?: boolean }): boolean {
  return CLOUD_PROVIDERS.some((p) => p.id === target.provider) && target.backups === true;
}

/**
 * True when the plan asks for backups of the server at `address`: an extra server's module
 * (`module.server_<name>`) follows its own entry in `servers` (the monitoring server keeps none),
 * a move's old app server (`module.server_previous`) the old side's target as the move recorded
 * it, and the app's server the plan's target.
 */
function serverWantsBackups(deployPlan: DeployPlan, address: string): boolean {
  const name = /^module.server_([^.]+)./.exec(address)?.[1];
  // The new side's target says nothing of the old server (found live: a move from a server whose
  // backups the user had turned off was refused for them).
  if (name === "previous" && deployPlan.retarget !== undefined) {
    return planWantsBackups(deployPlan.retarget.from.target);
  }
  const extra = deployPlan.servers?.find((server) => server.name === name);
  return planWantsBackups(extra?.target ?? deployPlan.target);
}

/** Flattens `planned_values` (root and child modules) and merges `after_unknown` from changes. */
export function plannedResources(planJson: unknown): PlannedResourceJson[] {
  if (!isRecord(planJson)) return [];
  const unknownByAddress = new Map<string, Record<string, unknown>>();
  const changes = Array.isArray(planJson.resource_changes) ? planJson.resource_changes : [];
  for (const change of changes) {
    if (!isRecord(change) || typeof change.address !== "string" || !isRecord(change.change))
      continue;
    const afterUnknown = change.change.after_unknown;
    if (isRecord(afterUnknown)) unknownByAddress.set(change.address, afterUnknown);
  }
  const out: PlannedResourceJson[] = [];
  const walk = (module: unknown) => {
    if (!isRecord(module)) return;
    for (const resource of Array.isArray(module.resources) ? module.resources : []) {
      if (!isRecord(resource) || resource.mode === "data") continue;
      if (typeof resource.address !== "string" || typeof resource.type !== "string") continue;
      out.push({
        address: resource.address,
        type: resource.type,
        name: typeof resource.name === "string" ? resource.name : resource.address,
        values: isRecord(resource.values) ? resource.values : {},
        unknown: unknownByAddress.get(resource.address) ?? {},
      });
    }
    for (const child of Array.isArray(module.child_modules) ? module.child_modules : [])
      walk(child);
  };
  const planned = planJson.planned_values;
  if (isRecord(planned)) walk(planned.root_module);
  return out;
}

/**
 * Reads a possibly dotted attribute path (e.g. `ssh_keys`, `input.ssh_keys` or a nested block's
 * `initialization.user_account.keys`) from a nested record.
 */
function readAttr(root: Record<string, unknown>, attribute: string): unknown {
  if (!attribute.includes(".")) return root[attribute];
  let current: unknown = root;
  for (const segment of attribute.split(".")) {
    // A nested block is a list of one in the plan's JSON (`initialization[0].user_account[0]`).
    if (Array.isArray(current)) current = current[0];
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

/** True when an attribute (or dotted path) has a non-empty known value or will be set during apply. */
function isSet(resource: PlannedResourceJson, attribute: string): boolean {
  const value = readAttr(resource.values, attribute);
  const unknown = readAttr(resource.unknown, attribute);
  if (Array.isArray(value)) return value.length > 0 || unknown !== undefined;
  if (value !== undefined && value !== null && value !== "") return true;
  return unknown === true || (Array.isArray(unknown) && unknown.length > 0);
}

function result(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
  resource?: string,
): PolicyResult {
  return { policyId, title, severity, passed, message, ...(resource ? { resource } : {}) };
}

/**
 * Ports open to the whole internet: ones that must never be public, web ports, SSH, the private
 * network's WireGuard ports (`wireguard`, the UDP ports the plan's network members listen on), and
 * plan-declared extra public app ports (`declaredPublicPorts`, as `"<protocol>/<port>"`).
 */
function openPorts(
  rules: PlannedFirewallRule[],
  wireguard: ReadonlySet<string> = new Set(),
  declaredPublicPorts: ReadonlySet<string> = new Set(),
): { admin: string[]; web: string[]; ssh: boolean; wireguard: string[]; declared: string[] } {
  const admin: string[] = [];
  const web: string[] = [];
  const network: string[] = [];
  const declared: string[] = [];
  let ssh = false;
  for (const rule of rules) {
    if ((rule.direction ?? "in") !== "in") continue;
    const open = (rule.source_ips ?? []).some((ip) => OPEN_TO_ALL.has(ip));
    if (!open) continue;
    const protocol = (rule.protocol ?? "").toLowerCase();
    const port = rule.port ?? "";
    if (protocol === "icmp") continue;
    const allowed =
      protocol === "tcp"
        ? PUBLIC_TCP_PORTS
        : protocol === "udp"
          ? PUBLIC_UDP_PORTS
          : new Set<string>();
    const spec = `${protocol}/${port || "any"}`;
    if (protocol === "udp" && wireguard.has(port)) network.push(port);
    else if (declaredPublicPorts.has(spec)) declared.push(spec);
    else if (!allowed.has(port)) admin.push(spec);
    else if (port === "80" || port === "443") web.push(`${protocol}/${port}`);
    else ssh = true;
  }
  return { admin, web, ssh, wireguard: network, declared };
}

/** SSH (port 22) may be open to the whole internet only when the plan allows it. */
function sshPolicyResult(
  firewall: PlannedResourceJson,
  rules: PlannedFirewallRule[],
  deployPlan: DeployPlan,
): PolicyResult {
  const planned = deployPlan.security.sshAllowedCidrs.some((cidr) => OPEN_TO_ALL.has(cidr));
  const open = openPorts(rules).ssh;
  return result(
    "ssh-not-public",
    "SSH is open only as planned",
    "high",
    !open || planned,
    !open
      ? "SSH (port 22) accepts only the planned address ranges."
      : planned
        ? "SSH (port 22) is open to the internet as the plan allows; only key logins are accepted."
        : "SSH (port 22) is open to the whole internet, but the plan limits it to specific address ranges. Restrict the firewall rule to those ranges.",
    firewall.address,
  );
}

/** `target.sharedWeb`: the edge in front of the other apps' websites, as this app has none (108). */
function sharedWebOf({ target }: DeployPlan) {
  return "sharedWeb" in target ? target.sharedWeb : undefined;
}

/** The edge whose addresses alone may reach the web ports: the other websites', else the app's. */
function webEdge(deployPlan: DeployPlan) {
  return sharedWebOf(deployPlan) ?? activeEdgeProvider(deployPlan);
}

/** `no-open-admin-ports` and, behind Cloudflare, `origin-cloudflare-only` for one firewall. */
function openPortResults(
  firewall: PlannedResourceJson,
  rules: PlannedFirewallRule[],
  proxiedBehindCloudflare: boolean,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const networkPorts = new Set((deployPlan.network?.members ?? []).map((m) => String(m.port)));
  const prefix = modulePrefix(firewall.address);
  // Plan-declared public ports apply only to the app server (never extra database/worker servers).
  const isAppServer =
    prefix === "" || prefix === "module.server." || prefix === "module.server_previous.";
  const declaredSet = isAppServer
    ? new Set(
        // The app's own ports, and the other apps' (`target.sharedPorts`) on a first app's server.
        [...allPublicPortsOf(deployPlan), ...serverPublicPortsOf(deployPlan)].map(
          (p) => `${p.protocol}/${p.port}`,
        ),
      )
    : new Set<string>();
  const open = openPorts(rules, networkPorts, declaredSet);
  const { admin: openAdminPorts, web: openWebPorts } = open;
  const wireguard = [...new Set(open.wireguard)];
  const declared = [...new Set(open.declared)];
  const tunnel =
    wireguard.length === 0
      ? ""
      : `, and the private network's WireGuard ${wireguard.length === 1 ? "port" : "ports"} (UDP ${wireguard.join(", ")}),`;
  const declaredText =
    declared.length === 0
      ? ""
      : `, plus declared public ${declared.length === 1 ? "port" : "ports"} (${declared.join(", ")})`;
  // The title names every open port, as it is all the printed policy line says.
  const beside = [
    ...(wireguard.length === 0
      ? []
      : [
          `the private network's WireGuard ${wireguard.length === 1 ? "port" : "ports"} (UDP ${wireguard.join(", ")})`,
        ]),
    ...(declared.length === 0
      ? []
      : [
          `the declared public ${declared.length === 1 ? "port" : "ports"} (${declared.join(", ")})`,
        ]),
  ];
  const out = [
    result(
      "no-open-admin-ports",
      `Only ${listText(beside.length === 0 ? ["SSH", "web ports"] : ["SSH", "the web ports", ...beside])} are open to the internet`,
      "critical",
      openAdminPorts.length === 0,
      openAdminPorts.length === 0
        ? `Only ports 22, 80 and 443${tunnel}${declaredText} accept traffic from anywhere.`
        : `These ports are open to the whole internet: ${openAdminPorts.join(", ")}. Databases, caches and admin panels must never be public; remove those rules.`,
      firewall.address,
    ),
  ];
  if (proxiedBehindCloudflare) {
    const activeEdge = webEdge(deployPlan);
    const edgeName = activeEdge === undefined ? "Cloudflare" : edgeProvider(activeEdge).displayName;
    out.push(
      result(
        "origin-cloudflare-only",
        `Web ports accept only ${edgeName}`,
        "medium",
        openWebPorts.length === 0,
        openWebPorts.length === 0
          ? `Ports 80 and 443 accept only ${edgeName}'s IP ranges, so attackers cannot bypass the proxy.`
          : `Ports ${openWebPorts.join(", ")} are open to everyone even though traffic should come through ${edgeName}. Restrict them to ${edgeName}'s IP ranges.`,
        firewall.address,
      ),
    );
  }
  return out;
}

/** What differs between the providers whose servers the policies check. */
interface ProviderChecks extends ProviderSecOps {
  /** Cloud provider id (used to disambiguate shared `<type>.<name>` server resources such as `terraform_data.server`). */
  id: string;
  /** Resource type of the server (or `<type>.<name>`), and of its cloud firewall (or `<type>.<name>`). */
  server: string;
  firewall: string;
  /** Whether the server has delete and rebuild protection to check. */
  deleteProtection: boolean;
}

/** The registry's providers, in its order: the order the results are reported in. */
const PROVIDERS: readonly ProviderChecks[] = CLOUD_PROVIDERS.map((provider) => ({
  ...provider.texts.secops,
  id: provider.id,
  server: provider.terraform.serverResourceType,
  firewall: provider.terraform.firewallResourceType,
  deleteProtection: provider.offering.deleteProtection,
}));

/**
 * The server firewall's step in a server's first-boot script, as iac-templates renders
 * `server-firewall.sh.tftpl` (`firewallCheck` `server`): its first line, and the input chain's
 * default drop it writes.
 */
const SERVER_FIREWALL_MARKER = "# opscrew-server-firewall:";
const SERVER_FIREWALL_DROP = "type filter hook input priority filter; policy drop;";

/** A server's first-boot script with the server firewall's step (whichever attribute). */
function serverFirewallScript(values: Record<string, unknown>): string | undefined {
  return Object.values(values).find(
    (value): value is string => typeof value === "string" && value.includes(SERVER_FIREWALL_MARKER),
  );
}

/** The networks a server's own firewall lets in: SSH's, the web ports', WireGuard's port, mesh SSH, and declared public ports. */
export interface ServerFirewallNetworks {
  ssh: string[];
  web: string[];
  /** The UDP port, or `""` for none. */
  wireguard: string;
  /** The TCP SSH port admitted on `tailscale0` (with forward accept), or `""`/undefined for none. */
  meshSsh?: string | undefined;
  /** Plan-declared public ports as `<port>/<tcp|udp>` (e.g. `["25565/tcp", "19132/udp"]`); omitted when empty. */
  publicPorts?: string[] | undefined;
  /** The network a provider's load balancer asks the app's copies from (126); omitted without one. */
  balancerSource?: string | undefined;
}

/**
 * What a plan is of, which its JSON doesn't say:
 * - `app-root`: the app's main root (`infra.dir`), kept or created;
 * - `removal`: a destroy plan (`plan -destroy`) of any root;
 * - `separate-root`: a root beside the main one, such as a bucket's.
 */
export type PlanKind = "app-root" | "removal" | "separate-root";

/**
 * Extra context for {@link evaluatePlanPolicies}: what the plan is of, and, on providers whose
 * firewall is the server's own (`firewallCheck: "server"`, issue #62), what the servers run.
 */
export interface EvaluatePlanPoliciesOptions {
  /**
   * What the plan is of (default `app-root`, the strictest). Only the app's main root holds its own
   * Access application, so only there does `cloudflare-access-applied` run.
   */
  planKind?: PlanKind;
  /**
   * sshd's port as OpsCrew wrote it into the root's `terraform.tfvars.json`, from its inspection of
   * the server. The tunnel's SSH route must use it, whatever another variables file gives the plan;
   * without it the plan's own `ssh_port` counts.
   */
  sshPort?: number;
  /**
   * Applied networks read from `/etc/opscrew/firewall-networks.json` over SSH for existing servers,
   * keyed by Terraform resource address (e.g. `module.server.kamatera_server.this`). When present
   * for a server, `server-firewall-as-planned` compares the plan against this record instead of
   * the first-boot script in Terraform state (falling back to the first-boot script only when SSH
   * succeeded and confirmed no record exists yet for that server).
   */
  serverFirewallNetworks?: Readonly<Record<string, ServerFirewallNetworks | undefined>>;
  /**
   * Read failures from trying to inspect `/etc/opscrew/firewall-networks.json` over SSH, keyed by
   * Terraform resource address. Whenever an entry is present for a server,
   * `server-firewall-as-planned` fails closed (critical) instead of falling back to the first-boot
   * script in Terraform state, which may be stale after an earlier in-place firewall update.
   */
  serverFirewallReadErrors?: Readonly<Record<string, string | undefined>>;
  /**
   * Terraform resource addresses of existing servers that are reachable for an in-place
   * `server-firewall` host plan update: when networks differ on one of these addresses,
   * `server-firewall-as-planned` passes (noting the SHA-256 hash-approved host plan update) while
   * still enforcing port and SSH policies on the planned networks.
   */
  inPlaceServerFirewallAddresses?: ReadonlySet<string>;
}

/** One existing server on a `firewallCheck: "server"` provider found in a Terraform plan JSON. */
export interface ExistingOwnFirewallServer {
  address: string;
  moduleCall: string;
  /** OpsCrew server name: `app`, an extra server's name, or `previous` during a retarget. */
  server: string;
  planned: ServerFirewallNetworks | undefined;
}

/** One existing server on a `firewallCheck: "server"` provider whose own firewall needs updating. */
export interface PlannedServerFirewallUpdate {
  address: string;
  moduleCall: string;
  server: string;
  current: ServerFirewallNetworks;
  planned: ServerFirewallNetworks;
  differences: string[];
}

/** The words of `text` (a script's space-separated networks). */
const words = (text: string) => text.split(" ").filter((word) => word !== "");

/**
 * The networks of the step in a first-boot script: its `ssh_sources`, `web_sources` and
 * `wireguard_port` lines. Undefined when no script holds the step or its networks can't be read.
 */
function scriptNetworks(script: string | undefined): ServerFirewallNetworks | undefined {
  if (script === undefined || !script.includes(SERVER_FIREWALL_DROP)) return undefined;
  const value = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1];
  const [ssh, web, wireguard] = ["ssh_sources", "web_sources", "wireguard_port"].map(value);
  if (ssh === undefined || web === undefined || wireguard === undefined) return undefined;
  const meshSsh = value("mesh_ssh_port");
  const balancerSource = value("balancer_cidr");
  const publicPortsRaw = value("public_ports");
  const publicPorts = publicPortsRaw === undefined ? [] : words(publicPortsRaw);
  return {
    ssh: words(ssh),
    web: words(web),
    wireguard,
    ...(meshSsh !== undefined && meshSsh !== "" ? { meshSsh } : {}),
    ...(publicPorts.length > 0 ? { publicPorts } : {}),
    ...(balancerSource !== undefined && balancerSource !== "" ? { balancerSource } : {}),
  };
}

/** Converts {@link ServerFirewallNetworks} into {@link PlannedFirewallRule}s for port/SSH checks. */
function serverFirewallRulesFromNetworks(networks: ServerFirewallNetworks): PlannedFirewallRule[] {
  const { ssh, web, wireguard, publicPorts = [], balancerSource } = networks;
  const rule = (protocol: string, port: string, sources: string[]) =>
    sources.length === 0 ? [] : [{ direction: "in", protocol, port, source_ips: sources }];
  const publicRules = publicPorts.flatMap((spec) => {
    const slash = spec.indexOf("/");
    if (slash <= 0) return [];
    const port = spec.slice(0, slash);
    const protocol = spec.slice(slash + 1);
    return rule(protocol, port, [...OPEN_TO_ALL]);
  });
  return [
    ...rule("tcp", "22", ssh),
    ...rule("tcp", "80", web),
    ...rule("tcp", "443", web),
    ...rule("udp", "443", web),
    ...(wireguard === "" ? [] : rule("udp", wireguard, [...OPEN_TO_ALL])),
    ...publicRules,
    ...(balancerSource === undefined
      ? []
      : ["18090", "18091"].flatMap((port) => rule("tcp", port, [balancerSource]))),
  ];
}

/**
 * The inbound rules of the server's own firewall, read from the step in the planned server's
 * first-boot script: SSH from `ssh_sources`, the web ports from `web_sources`, the WireGuard port
 * from everywhere. Undefined when no script holds the step or its networks can't be read.
 */
function serverFirewallRules(server: PlannedResourceJson): PlannedFirewallRule[] | undefined {
  const networks = scriptNetworks(serverFirewallScript(server.values));
  if (networks === undefined) return undefined;
  return serverFirewallRulesFromNetworks(networks);
}

/** The `change` of the resource at `address` in the plan's `resource_changes`. */
function resourceChange(planJson: unknown, address: string): Record<string, unknown> | undefined {
  if (!isRecord(planJson) || !Array.isArray(planJson.resource_changes)) return undefined;
  const entry = planJson.resource_changes.find((e) => isRecord(e) && e.address === address);
  return isRecord(entry) && isRecord(entry.change) ? entry.change : undefined;
}

/**
 * True when the plan keeps the server at `address` (`no-op` or `update`): its startup script is the
 * one it was created with, since the module ignores changes to it, so the plan's networks aren't
 * in it. False when the plan creates or replaces it, or says nothing of it.
 */
function serverExists(planJson: unknown, address: string): boolean {
  const actions = resourceChange(planJson, address)?.actions;
  return Array.isArray(actions) && actions.length > 0 && !actions.includes("create");
}

/**
 * True when the plan imports the server at `address` (its change's `importing`, a takeover): its
 * provider never gives back the script it was created with, so there is none to read.
 */
function serverImported(planJson: unknown, address: string): boolean {
  const importing = resourceChange(planJson, address)?.importing;
  return importing !== undefined && importing !== null;
}

/**
 * The first-boot script a server that exists was created with: in its change's `before`, which the
 * masked plan keeps (it drops `prior_state`).
 */
function storedServerScript(planJson: unknown, address: string): string | undefined {
  const before = resourceChange(planJson, address)?.before;
  return isRecord(before) ? serverFirewallScript(before) : undefined;
}

const Networks = z.array(z.string());
/**
 * What the plan JSON says of the networks a server module gets: the root's variables, and the
 * module calls, each read on its own ({@link ModuleCallSchema}) so that another module's call
 * never decides whether this one's can be read.
 */
const PlannedPublicPort = z.object({ port: z.number(), protocol: z.string() });
const PlannedNetworksSchema = z.object({
  variables: z.object({
    ssh_allowed_cidrs: z.object({ value: Networks }),
    http_allowed_cidrs: z.object({ value: Networks }).optional(),
    public_ports: z.object({ value: z.array(PlannedPublicPort) }).optional(),
  }),
  configuration: z.object({
    root_module: z.object({ module_calls: z.record(z.string(), z.unknown()) }),
  }),
});
/** What a server module's call says of its web ports, WireGuard port, mesh SSH, and public ports. */
const ModuleCallSchema = z.object({
  expressions: z
    .object({
      web: z.object({ constant_value: z.boolean() }).optional(),
      wireguard_port: z.object({ constant_value: z.union([z.number(), z.string()]) }).optional(),
      mesh_ssh_port: z.object({ constant_value: z.union([z.number(), z.string()]) }).optional(),
      public_ports: z.unknown().optional(),
      load_balancer_cidr: z.object({ constant_value: z.string() }).optional(),
    })
    .optional(),
});

/**
 * The networks the plan gives the server at `address` (`module.<call>.<type>.<name>`): the root's
 * `ssh_allowed_cidrs`, its `http_allowed_cidrs` unless the module call closes the web ports
 * (`web = false`, an extra server), the module call's `wireguard_port`, `mesh_ssh_port` and
 * `load_balancer_cidr`, and the root's `public_ports` when the module call passes them. Undefined when the plan JSON doesn't
 * say them.
 */
function plannedNetworks(planJson: unknown, address: string): ServerFirewallNetworks | undefined {
  const call = /^module\.([^.]+)\./.exec(address)?.[1];
  const parsed = PlannedNetworksSchema.safeParse(planJson);
  if (call === undefined || !parsed.success) return undefined;
  const { variables, configuration } = parsed.data;
  const parsedCall = ModuleCallSchema.safeParse(configuration.root_module.module_calls[call]);
  if (!parsedCall.success) return undefined;
  const module = parsedCall.data;
  const closed = module.expressions?.web?.constant_value === false;
  const web = closed ? [] : variables.http_allowed_cidrs?.value;
  if (web === undefined) return undefined;
  const port = module.expressions?.wireguard_port?.constant_value;
  const meshPort = module.expressions?.mesh_ssh_port?.constant_value;
  const balancerSource = module.expressions?.load_balancer_cidr?.constant_value;
  const publicPorts =
    module.expressions?.public_ports !== undefined && variables.public_ports !== undefined
      ? variables.public_ports.value.map((p) => `${p.port}/${p.protocol}`)
      : [];
  return {
    ssh: variables.ssh_allowed_cidrs.value,
    web,
    wireguard: port === undefined ? "" : String(port),
    ...(meshPort === undefined ? {} : { meshSsh: String(meshPort) }),
    ...(publicPorts.length > 0 ? { publicPorts } : {}),
    ...(balancerSource === undefined ? {} : { balancerSource }),
  };
}

/** Up to six of `items` in a sentence, the rest counted. */
function some(items: readonly string[]): string {
  return items.length <= 6
    ? listText(items)
    : `${items.slice(0, 5).join(", ")} and ${items.length - 5} more`;
}

/** How the networks of `kind` on the server (`live`) differ from the plan's; none when equal. */
function networkDifference(
  kind: string,
  noun: string,
  live: readonly string[],
  planned: readonly string[],
): string[] {
  const stray = live.filter((network) => !planned.includes(network));
  const lacking = planned.filter((network) => !live.includes(network));
  const said = [
    ...(stray.length === 0 ? [] : [`the ${noun} accepts ${some(stray)}, which the plan doesn't`]),
    ...(lacking.length === 0 ? [] : [`the plan adds ${some(lacking)}`]),
  ];
  return said.length === 0 ? [] : [`${kind}: ${said.join(", and ")}`];
}

/** How the WireGuard port on the server (`live`, `""` for none) differs from the plan's. */
function portDifference(noun: string, live: string, planned: string): string[] {
  if (live === planned) return [];
  const said =
    live === ""
      ? `the plan opens UDP port ${planned}, which the ${noun} doesn't`
      : planned === ""
        ? `the ${noun} opens UDP port ${live}, which the plan doesn't`
        : `the ${noun} opens UDP port ${live} and the plan ${planned}`;
  return [`WireGuard: ${said}`];
}

/** How the mesh interface (`tailscale0`) SSH rule on the server differs from the plan's. */
function meshSshDifference(
  noun: string,
  live: string | undefined,
  planned: string | undefined,
): string[] {
  const a = live ?? "";
  const b = planned ?? "";
  if (a === b) return [];
  const said =
    a === ""
      ? `the plan admits tailscale0 (SSH port ${b} and forwarded mesh traffic), which the ${noun} doesn't`
      : b === ""
        ? `the ${noun} admits tailscale0 (SSH port ${a}), which the plan doesn't`
        : `the ${noun} admits SSH port ${a} on tailscale0 and the plan ${b}`;
  return [`tailscale0 mesh: ${said}`];
}

/**
 * The UDP port the server module `module` opens for WireGuard in a plan's JSON, `""` when it opens
 * none; undefined when the JSON doesn't say (no such module, or not a plan's JSON).
 */
export function plannedWireGuardPort(planJson: unknown, module: string): string | undefined {
  const parsed = z
    .object({ configuration: PlannedNetworksSchema.shape.configuration })
    .safeParse(planJson);
  if (!parsed.success) return undefined;
  const call = ModuleCallSchema.safeParse(
    parsed.data.configuration.root_module.module_calls[module],
  );
  if (!call.success) return undefined;
  return String(call.data.expressions?.wireguard_port?.constant_value ?? "");
}

/** Maps a server module call name (`server`, `server_db`, `server_previous`) to its OpsCrew server name. */
function serverNameOfModule(moduleCall: string): string {
  if (moduleCall === "server") return "app";
  if (moduleCall.startsWith("server_")) return moduleCall.slice("server_".length);
  return moduleCall;
}

/** True when `options` allows updating the server at `address` in place via a host plan. */
function allowsInPlaceUpdate(address: string, options?: EvaluatePlanPoliciesOptions): boolean {
  return options?.inPlaceServerFirewallAddresses?.has(address) === true;
}

/**
 * Lists every existing server in `planJson` on a `firewallCheck: "server"` provider (excluding
 * servers being imported in this plan): its address, module call, OpsCrew server name (`app`,
 * `<extra>`, or `previous`), and the networks the plan gives it. Callers use this to read
 * `/etc/opscrew/firewall-networks.json` over SSH before calling {@link evaluatePlanPolicies}.
 */
export function existingOwnFirewallServers(planJson: unknown): ExistingOwnFirewallServer[] {
  const resources = plannedResources(planJson);
  const out: ExistingOwnFirewallServer[] = [];
  for (const provider of PROVIDERS) {
    if (provider.firewallCheck !== "server") continue;
    for (const server of resources.filter((r) => r.type === provider.server)) {
      if (!serverExists(planJson, server.address) || serverImported(planJson, server.address)) {
        continue;
      }
      const moduleCall = /^module\.([^.]+)\./.exec(server.address)?.[1];
      if (moduleCall === undefined) continue;
      out.push({
        address: server.address,
        moduleCall,
        server: serverNameOfModule(moduleCall),
        planned: plannedNetworks(planJson, server.address),
      });
    }
  }
  return out;
}

/**
 * Lists every existing server in `planJson` on a `firewallCheck: "server"` provider whose current
 * networks (from `options.serverFirewallNetworks[address]`, falling back to the first-boot script
 * in Terraform state when no record exists yet) differ from the plan's networks and therefore need
 * an in-place `server-firewall` host plan.
 */
export function serverFirewallUpdates(
  planJson: unknown,
  options?: Pick<EvaluatePlanPoliciesOptions, "serverFirewallNetworks">,
): PlannedServerFirewallUpdate[] {
  const resources = plannedResources(planJson);
  const out: PlannedServerFirewallUpdate[] = [];
  for (const provider of PROVIDERS) {
    if (provider.firewallCheck !== "server") continue;
    for (const server of resources.filter((r) => r.type === provider.server)) {
      if (!serverExists(planJson, server.address) || serverImported(planJson, server.address)) {
        continue;
      }
      const moduleCall = /^module\.([^.]+)\./.exec(server.address)?.[1];
      if (moduleCall === undefined) continue;
      const current =
        options?.serverFirewallNetworks?.[server.address] ??
        scriptNetworks(storedServerScript(planJson, server.address));
      const planned = plannedNetworks(planJson, server.address);
      if (current === undefined || planned === undefined) continue;
      const differences = [
        ...networkDifference("SSH", provider.noun, current.ssh, planned.ssh),
        ...networkDifference("the web ports", provider.noun, current.web, planned.web),
        ...portDifference(provider.noun, current.wireguard, planned.wireguard),
        ...meshSshDifference(provider.noun, current.meshSsh, planned.meshSsh),
        ...networkDifference(
          "public ports",
          provider.noun,
          current.publicPorts ?? [],
          planned.publicPorts ?? [],
        ),
        ...networkDifference(
          "the load balancer",
          provider.noun,
          words(current.balancerSource ?? ""),
          words(planned.balancerSource ?? ""),
        ),
      ];
      if (differences.length === 0) continue;
      out.push({
        address: server.address,
        moduleCall,
        server: serverNameOfModule(moduleCall),
        current,
        planned,
        differences,
      });
    }
  }
  return out;
}

/**
 * `server-firewall-as-planned` for a server that already exists on a provider whose firewall is
 * the server's own: compares the plan's networks against `/etc/opscrew/firewall-networks.json`
 * (read over SSH and supplied in `options.serverFirewallNetworks`), falling back to the first-boot
 * script in Terraform state only when no record exists yet. When networks differ and an in-place
 * host plan is available (`allowsInPlaceUpdate`), passes and records that OpsCrew updates the
 * firewall through a hash-approved host plan; otherwise fails critical.
 */
function storedFirewallResult(
  noun: string,
  planJson: unknown,
  server: PlannedResourceJson,
  options?: EvaluatePlanPoliciesOptions,
): { policy: PolicyResult; inPlacePlanned?: ServerFirewallNetworks } {
  const recorded = options?.serverFirewallNetworks?.[server.address];
  const stored = recorded ?? scriptNetworks(storedServerScript(planJson, server.address));
  const planned = plannedNetworks(planJson, server.address);
  const check = (passed: boolean, message: string) =>
    result(
      "server-firewall-as-planned",
      "The server's own firewall has the plan's networks",
      "critical",
      passed,
      message,
      server.address,
    );
  const live = `\`opscrew secure\` reads the rules live on the ${noun}`;
  if (serverImported(planJson, server.address)) {
    return {
      policy: check(
        true,
        `The plan imports the ${noun}, which OpsCrew didn't create: its provider doesn't give back the script it started with, so this plan can't hold its firewall to the plan's networks. After the apply, ${live} and fails on any rule that differs from the plan's, or on no firewall of OpsCrew's at all.`,
      ),
    };
  }
  const readError = options?.serverFirewallReadErrors?.[server.address];
  if (readError !== undefined) {
    return {
      policy: check(
        false,
        `OpsCrew could not read /etc/opscrew/firewall-networks.json on the ${noun} over SSH (${readError}), so it will not fall back to the first-boot script in Terraform state (which may be stale after an earlier in-place firewall update). Nothing was changed: check that the ${noun} is reachable over SSH and try again; ${live}.`,
      ),
    };
  }
  if (stored === undefined) {
    return {
      policy: check(
        false,
        `The ${noun} already exists, and OpsCrew can't read the networks its own firewall was set at its first boot with (neither /etc/opscrew/firewall-networks.json nor a readable firewall step in its startup script was found), so it can't tell whether this plan changes them. Nothing was changed: ${live}.`,
      ),
    };
  }
  if (planned === undefined) {
    return {
      policy: check(
        false,
        `OpsCrew can't read the networks this plan gives the ${noun} (the root's \`ssh_allowed_cidrs\` and \`http_allowed_cidrs\`, or its module's \`wireguard_port\`), so it can't hold them to the ones on the ${noun}. Run \`opscrew provision\` again, which writes them; ${live}.`,
      ),
    };
  }
  const differences = [
    ...networkDifference("SSH", noun, stored.ssh, planned.ssh),
    ...networkDifference("the web ports", noun, stored.web, planned.web),
    ...portDifference(noun, stored.wireguard, planned.wireguard),
    ...meshSshDifference(noun, stored.meshSsh, planned.meshSsh),
    ...networkDifference("public ports", noun, stored.publicPorts ?? [], planned.publicPorts ?? []),
    ...networkDifference(
      "the load balancer",
      noun,
      words(stored.balancerSource ?? ""),
      words(planned.balancerSource ?? ""),
    ),
  ];
  if (differences.length === 0) {
    return {
      policy: check(
        true,
        recorded !== undefined
          ? `The ${noun}'s own firewall (recorded in /etc/opscrew/firewall-networks.json) has this plan's networks.`
          : `The ${noun}'s own firewall, set at its first boot, has this plan's networks.`,
      ),
    };
  }
  if (allowsInPlaceUpdate(server.address, options)) {
    return {
      policy: check(
        true,
        `The ${noun}'s own firewall differs from this plan's networks (${differences.join("; ")}), and OpsCrew updates /etc/opscrew/firewall.nft and /etc/opscrew/firewall-networks.json in place through a SHA-256 hash-approved host plan under the automatic undo.`,
      ),
      inPlacePlanned: planned,
    };
  }
  const source =
    recorded !== undefined
      ? "recorded in /etc/opscrew/firewall-networks.json"
      : "set at its first boot";
  return {
    policy: check(
      false,
      `The ${noun} already exists, and its own firewall was ${source} with networks this plan changes (${differences.join("; ")}). Applying this infrastructure plan alone would leave the old rules on the ${noun}: run \`opscrew provision\` while the ${noun} is reachable over SSH to update /etc/opscrew/firewall.nft and /etc/opscrew/firewall-networks.json in place with a hash-approved host plan, or change opscrew/plan.yaml back; ${live}.`,
    ),
  };
}

/**
 * The app's public ports the plan closes in the cloud firewall of its server at `providerId`, as
 * `<port>/<protocol>`, sorted: open to the whole internet before (the change's `before`, the
 * engine's state) and in no rule after. SSH and the web ports aren't among them. Empty for a server
 * whose firewall is its own (`firewallCheck` `server`: {@link serverFirewallUpdates} lists its
 * changes), and when the plan's rules can't be read.
 */
export function closedPublicPorts(planJson: unknown, providerId: string): string[] {
  const provider = PROVIDERS.find((item) => item.id === providerId);
  if (provider === undefined || provider.firewallCheck === "server") return [];
  // A provider may keep every rule in one resource or one resource per rule: all of them together.
  const appFirewall = (resource: PlannedResourceJson) => {
    const prefix = modulePrefix(resource.address);
    return (
      (prefix === "" || prefix === "module.server.") &&
      isFirewall(resource, provider.firewall, new Set([prefix]))
    );
  };
  const inbound = (resources: PlannedResourceJson[]) =>
    resources
      .filter(appFirewall)
      .flatMap((resource) => provider.rules(resource))
      .filter((rule) => (rule.direction ?? "in") === "in")
      .map((rule) => ({
        port: `${rule.port ?? ""}/${(rule.protocol ?? "").toLowerCase()}`,
        open: (rule.source_ips ?? []).some((ip) => OPEN_TO_ALL.has(ip)),
      }));
  const after = new Set(inbound(plannedResources(planJson)).map((rule) => rule.port));
  // A firewall always lets something in (SSH or the web ports): none is one the plan can't tell yet.
  if (after.size === 0) return [];
  const web = new Set(["22/tcp", "80/tcp", "443/tcp", "443/udp"]);
  const closed = inbound(priorResources(planJson))
    .filter(({ port, open }) => open && /^\d+\/(?:tcp|udp)$/.test(port))
    .map(({ port }) => port)
    .filter((port) => !web.has(port) && !after.has(port));
  return [...new Set(closed)].sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
}

/** The resources of `resource_changes` as they are before the plan: each change's `before`. */
function priorResources(planJson: unknown): PlannedResourceJson[] {
  const changes = isRecord(planJson) ? planJson.resource_changes : undefined;
  return (Array.isArray(changes) ? changes : []).flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.address !== "string" || !isRecord(entry.change)) return [];
    const { type, name, address } = entry;
    const { before } = entry.change;
    if (typeof type !== "string" || !isRecord(before)) return [];
    return [
      {
        address,
        type,
        name: typeof name === "string" ? name : address,
        values: before,
        unknown: {},
      },
    ];
  });
}

/** Module prefix of a resource address (e.g. `"module.server."`), or `""` at root. */
function modulePrefix(address: string): string {
  return /^(module\.[^.]+\.)/.exec(address)?.[1] ?? "";
}

/**
 * Whether `resource` is a provider's firewall: of its `firewallResourceType`, or for `<type>.<name>`
 * (a general type shared by every `connectorFirewall` provider, such as `terraform_data.firewall`)
 * of that type and that name in a module that also holds one of this provider's servers.
 */
function isFirewall(
  resource: PlannedResourceJson,
  firewallType: string,
  serverModules: ReadonlySet<string>,
): boolean {
  const [type, name] = firewallType.split(".");
  if (resource.type !== type) return false;
  if (name === undefined) return true;
  return resource.name === name && serverModules.has(modulePrefix(resource.address));
}

/**
 * Whether `resource` is a provider's server: of its `serverResourceType`, or for `<type>.<name>`
 * (such as `terraform_data.server` with `connectorServerAdoption`, ADR 0029 D14) of that type and
 * name, scoped to `input.provider` when present.
 */
function isServer(resource: PlannedResourceJson, providerId: string, serverType: string): boolean {
  const [type, name] = serverType.split(".");
  if (resource.type !== type) return false;
  if (name === undefined) return true;
  if (resource.name !== name) return false;
  const input = resource.values.input;
  if (isRecord(input) && typeof input.provider === "string") {
    return input.provider === providerId;
  }
  return true;
}

/**
 * The server and firewall policies of one provider (spec 004 plan "Security checks"). A provider
 * whose firewall is the server's own (`firewallCheck` `server`) has no firewall resource: the rules
 * of each server the plan creates are read from its first-boot script and checked as a cloud
 * firewall's are. A server that already exists keeps the script it was created with (the module
 * ignores changes to it), so the plan may not change the networks that script set
 * (`server-firewall-as-planned`), and `opscrew secure` checks the live rules.
 */
function providerPolicies(
  provider: ProviderChecks,
  planJson: unknown,
  resources: PlannedResourceJson[],
  deployPlan: DeployPlan,
  proxiedBehindCloudflare: boolean,
  options?: EvaluatePlanPoliciesOptions,
): PolicyResult[] {
  const results: PolicyResult[] = [];
  const servers = resources.filter((r) => isServer(r, provider.id, provider.server));
  const serverModules = new Set(servers.map((server) => modulePrefix(server.address)));
  const onServer = provider.firewallCheck === "server";
  const firewalls = onServer
    ? []
    : resources.filter((r) => isFirewall(r, provider.firewall, serverModules));
  const { noun } = provider;

  for (const server of servers) {
    const existing = onServer && serverExists(planJson, server.address);
    const serverRules = onServer && !existing ? serverFirewallRules(server) : undefined;
    const imported = existing && serverImported(planJson, server.address);
    const hasFirewall = !onServer
      ? provider.attached(server, firewalls, planJson)
      : imported ||
        (existing
          ? options?.serverFirewallNetworks?.[server.address] !== undefined ||
            storedServerScript(planJson, server.address) !== undefined
          : serverRules !== undefined);
    const twoPlanOrder =
      provider.keylessOrderAttribute !== undefined &&
      !serverExists(planJson, server.address) &&
      server.values[provider.keylessOrderAttribute] === true;
    const hasKeys = isSet(server, provider.sshKeyAttribute ?? "ssh_keys") || twoPlanOrder;
    const attachedText = imported
      ? `The plan imports the ${noun}, which OpsCrew didn't create, so the firewall its first boot set can't be read from the plan: after the apply, \`opscrew secure\` checks the rules live on the ${noun}, and fails when there are none of OpsCrew's.`
      : existing
        ? `${provider.attachedText} The ${noun} already exists, so its first boot ran when it was created and this plan doesn't change its firewall: \`opscrew secure\` checks the rules live on the ${noun}.`
        : provider.attachedText;
    results.push(
      result(
        "firewall-attached",
        "Server has a firewall",
        "high",
        hasFirewall,
        hasFirewall ? attachedText : provider.unattachedText,
        server.address,
      ),
      result(
        "ssh-keys-set",
        "Server uses SSH keys",
        "high",
        hasKeys,
        hasKeys
          ? twoPlanOrder && !isSet(server, provider.sshKeyAttribute ?? "ssh_keys")
            ? `The ${noun} order suppresses password emails; the second plan rebuilds it with the SSH key.`
            : `The ${noun} is created with an SSH key, so no root password is emailed or used.`
          : provider.keylessText,
        server.address,
      ),
    );
    let inPlaceRules: PlannedFirewallRule[] | undefined;
    if (existing) {
      const checked = storedFirewallResult(noun, planJson, server, options);
      results.push(checked.policy);
      if (checked.inPlacePlanned !== undefined) {
        inPlaceRules = serverFirewallRulesFromNetworks(checked.inPlacePlanned);
      }
    }
    const checkedRules = serverRules ?? inPlaceRules;
    if (checkedRules !== undefined) {
      results.push(
        ...openPortResults(server, checkedRules, proxiedBehindCloudflare, deployPlan),
        sshPolicyResult(server, checkedRules, deployPlan),
      );
    }
    if (provider.deleteProtection) {
      const protectedServer = server.values.delete_protection === true;
      results.push(
        result(
          "delete-protection",
          "Server is protected against accidental deletion",
          "medium",
          protectedServer,
          protectedServer
            ? "Delete and rebuild protection are on."
            : "Delete protection is off, so one wrong command could delete the server and its data. Turn it on.",
          server.address,
        ),
      );
    }
    if (serverWantsBackups(deployPlan, server.address)) {
      // A provider whose connector turns them on reads them from the module (Contabo).
      const backups = provider.backups?.(server, resources) ?? server.values.backups === true;
      results.push(
        result(
          "backups-for-critical-data",
          "Automated backups are on",
          "high",
          backups,
          backups
            ? provider.backupsText
            : `The plan requires automated backups but the ${noun} has them turned off.`,
          server.address,
        ),
      );
    }
  }

  for (const firewall of firewalls) {
    const rules = provider.rules(firewall);
    results.push(...openPortResults(firewall, rules, proxiedBehindCloudflare, deployPlan));
    results.push(sshPolicyResult(firewall, rules, deployPlan));
  }

  if (!onServer && servers.length > 0 && firewalls.length === 0) {
    results.push(
      result(
        "firewall-attached",
        "Server has a firewall",
        "high",
        false,
        `The plan creates a ${noun} but no firewall. Every port would be reachable from the internet.`,
      ),
    );
  }
  return results;
}

/**
 * Each managed cloud's own policies. Every cloud has an entry, so that none is ever checked with a
 * server's policies, which find nothing in a cloud's plan (feature 119).
 */
export const CLOUD_POLICIES: Readonly<
  Record<
    ManagedCloudProviderId,
    (
      planJson: unknown,
      deployPlan: DeployPlan,
      options?: Pick<EvaluatePlanPoliciesOptions, "planKind">,
    ) => PolicyResult[]
  >
> = {
  aws: evaluateAwsPlanPolicies,
  azure: evaluateAzurePlanPolicies,
  gcp: evaluateGcpPlanPolicies,
};

/**
 * Policy checks on an engine plan (`show -json`) before the user is asked to approve it. Returns
 * passing and failing results; callers stop on any failed `critical` or `high` result. A root
 * with only Cloudflare resources (a server the user owns or a Portainer target, reached through
 * Cloudflare Tunnels with Access in front) is evaluated like any other: the server and firewall
 * policies find nothing to check there, and the tunnel policies check its routes and the deploy's
 * SSH (`./tunnel`).
 */
export function evaluatePlanPolicies(
  planJson: unknown,
  deployPlan: DeployPlan,
  options?: EvaluatePlanPoliciesOptions,
): PolicyResult[] {
  // Taking the app away stays possible, whatever is in front of it.
  const streaming = options?.planKind === "removal" ? [] : evaluateStreamingPolicies(deployPlan);
  if (isManagedCloudTarget(deployPlan.target)) {
    return [
      ...CLOUD_POLICIES[deployPlan.target.provider](planJson, deployPlan, options),
      ...evaluateGameServerPolicies(deployPlan),
      ...evaluateCompanionPolicies(deployPlan),
      ...streaming,
    ];
  }
  const resources = plannedResources(planJson);
  const activeEdge = activeEdgeProvider(deployPlan);
  const proxiedBehindCompactEdge =
    sharedWebOf(deployPlan) !== undefined ||
    (activeEdge !== undefined &&
      edgeProvider(activeEdge).capabilities.originIpFiltering === "compact-cidrs" &&
      deployPlan.security.httpAllowedFrom === "edge");
  const results = PROVIDERS.flatMap((provider) =>
    providerPolicies(provider, planJson, resources, deployPlan, proxiedBehindCompactEdge, options),
  );

  if (
    activeEdge === "cloudflare" &&
    deployPlan.dns.provider === "cloudflare" &&
    deployPlan.dns.proxied &&
    deployPlan.dns.domain
  ) {
    const domain = deployPlan.dns.domain;
    const recordType = edgeProvider(deployPlan.dns.provider).terraform.dnsRecordResourceType;
    const appRecords = resources.filter(
      (r) =>
        r.type === recordType &&
        (r.values.type === "A" || r.values.type === "AAAA") &&
        r.values.name === domain,
    );
    for (const record of appRecords) {
      results.push(
        result(
          "dns-proxied",
          "DNS record goes through Cloudflare",
          "low",
          record.values.proxied === true,
          record.values.proxied === true
            ? `${domain} is proxied through Cloudflare (hides the server IP, adds the WAF).`
            : `${domain} points straight at the server; turn on Cloudflare proxying.`,
          record.address,
        ),
      );
    }
  }

  if (activeEdge !== undefined) {
    const providerChecks = edgeProvider(activeEdge).secops?.checkPlan(resources);
    if (providerChecks !== undefined) {
      for (const check of providerChecks) {
        results.push(
          result(check.id, check.title, check.severity, check.passed, check.detail, check.resource),
        );
      }
    }
  }
  results.push(...evaluateTunnelPolicies(resources, planJson, deployPlan, options?.sshPort));
  results.push(...evaluateGameServerPolicies(deployPlan));
  results.push(...evaluateMailServerPolicies(deployPlan));
  results.push(...evaluateCompanionPolicies(deployPlan));
  results.push(...streaming);
  results.push(
    ...environmentProtectionPolicies(
      resources,
      deployPlan,
      planJson,
      options?.planKind ?? "app-root",
    ),
  );
  return results;
}

/**
 * Policy checks for opt-in environment password protection (`security.basicAuth` and
 * `security.cloudflareAccess`, feature 055):
 * - warns when HTTP Basic Auth is paired with `app.healthPath: "/"` (which leaves the root open);
 * - warns that Basic Auth / Cloudflare Access blocks webhooks, OAuth callbacks and unauthenticated
 *   API or mobile clients unless exempted or disabled;
 * - verifies Cloudflare Access plans include an allow policy and self-hosted application covering
 *   the environment's hostnames (accepting held-back Access applications while a Cloudflare
 *   account move sets `access_applications = false` on a pending zone). Only on a plan that keeps
 *   or creates the app's main root (`planKind`): a removal and a bucket's root hold no Access by
 *   design, and a plan of the main root without it fails, deleted or never there.
 */
function environmentProtectionPolicies(
  resources: readonly PlannedResourceJson[],
  deployPlan: DeployPlan,
  planJson: unknown,
  planKind: PlanKind,
): PolicyResult[] {
  const results: PolicyResult[] = [];
  const { basicAuth, cloudflareAccess } = deployPlan.security;

  if (basicAuth !== undefined) {
    const healthPath = requireWebProcess(deployPlan, "HTTP Basic Auth policy check").healthPath;
    const rootHealth = healthPath === "/";
    results.push(
      result(
        "basic-auth-root-health-path",
        "HTTP Basic Auth health-route exemption does not expose /",
        "medium",
        !rootHealth,
        rootHealth
          ? 'app.healthPath is "/", so leaving the health route open exposes the root path without HTTP Basic Auth. Point app.healthPath to a dedicated route such as /health or /healthz.'
          : `Only ${healthPath} is left open for deploy and uptime health probes; all other routes require HTTP Basic Auth.`,
      ),
    );
  }

  if (cloudflareAccess !== undefined && planKind === "app-root") {
    const expectedHosts =
      deployPlan.environment?.previews !== undefined
        ? [`*.${deployPlan.environment.previews.domain}`]
        : deployPlan.dns.domain === undefined
          ? []
          : deployPlan.dns.www
            ? [deployPlan.dns.domain, `www.${deployPlan.dns.domain}`]
            : [deployPlan.dns.domain];
    const allowPolicies = resources.filter(
      (r) => r.type === "cloudflare_zero_trust_access_policy" && r.values.decision === "allow",
    );
    const apps = resources.filter(
      (r) =>
        r.type === "cloudflare_zero_trust_access_application" && r.values.type === "self_hosted",
    );
    const coveredHosts = new Set<string>();
    for (const app of apps) {
      if (typeof app.values.domain === "string") coveredHosts.add(app.values.domain);
      if (Array.isArray(app.values.destinations)) {
        for (const dest of app.values.destinations) {
          if (isRecord(dest) && typeof dest.uri === "string") coveredHosts.add(dest.uri);
        }
      }
    }
    const missing = expectedHosts.filter((host) => !coveredHosts.has(host));
    const heldBack = accessApplicationsHeldBack(planJson);
    const ok = heldBack
      ? allowPolicies.length > 0
      : allowPolicies.length > 0 && apps.length > 0 && missing.length === 0;
    results.push(
      result(
        "cloudflare-access-applied",
        "Cloudflare Access protects the environment's hostnames",
        "high",
        ok,
        ok
          ? heldBack
            ? `Cloudflare Access allow policy is planned for ${cloudflareAccess.allowedEmails.length} allowed email(s); Access applications are held back (access_applications = false) until the new zone is active.`
            : `Cloudflare Access policy and self-hosted application protect ${listText(expectedHosts)} for ${cloudflareAccess.allowedEmails.length} allowed email(s).`
          : `security.cloudflareAccess is enabled, but the infrastructure plan is missing a Cloudflare Access allow policy or application covering ${listText(missing.length > 0 ? missing : expectedHosts)}. Run \`opscrew provision\` again to render module.access.`,
      ),
    );
  }

  if (planKind === "app-root") {
    results.push(...evaluateAdminPageAccessPolicies(resources, planJson, deployPlan));
  }

  if (basicAuth !== undefined || cloudflareAccess !== undefined) {
    const kinds = [
      ...(basicAuth !== undefined ? ["HTTP Basic Auth"] : []),
      ...(cloudflareAccess !== undefined ? ["Cloudflare Access"] : []),
    ];
    results.push(
      result(
        "environment-protection-callbacks",
        "Environment protection warning for webhooks and OAuth callbacks",
        "low",
        false,
        `${listText(kinds)} blocks unauthenticated automated callers (payment/GitHub webhooks, OAuth callbacks, API and mobile clients). Use it for preview, staging or private environments, or turn it off when external callbacks must reach this environment.`,
      ),
    );
  }

  return results;
}
/** Failed results at or above `high`; provisioning stops before approval when any exist. */
export function blockingPolicyFailures(results: PolicyResult[]): PolicyResult[] {
  return results.filter((r) => !r.passed && (r.severity === "critical" || r.severity === "high"));
}
