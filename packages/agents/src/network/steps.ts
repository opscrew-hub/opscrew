import { isIP } from "node:net";
import {
  type NetworkFilterParams,
  type NetworkFilterRule,
  type NetworkStepParams,
  TAILSCALE_INTERFACE,
} from "@opscrew/connector-ssh-host";
import { APP_KAMAL_PROXY_SERVICE } from "@opscrew/iac-templates";
import {
  type AdminPort,
  APP_SERVER,
  adminPortsOf,
  appCopies,
  appCopyServers,
  type DeployPlan,
  isMeshOnlyNetwork,
  isNativeGamePage,
  MONITORING_GRAFANA_PORT,
  MONITORING_PUSH_PORT,
  monitoringServerName,
  networkInterface,
  type PoolServer,
  poolServers,
  postgresReplica,
} from "@opscrew/plan-schema";
import { hasPublicAddress, PREVIOUS_MEMBER } from "./endpoints";

/** The keepalive (seconds) on every server-to-server link; never toward a device. */
export const KEEPALIVE_SECONDS = 25;

/** `host:port` as WireGuard's `Endpoint` takes it (an IPv6 address in brackets). */
export function wireGuardEndpoint(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/** What {@link networkSteps} needs besides the plan. */
export interface ServerNetworkFacts {
  /**
   * The public address of each server on the network that has one, by name (`publicEndpoints`):
   * the monitoring server another environment owns too.
   */
  endpoints: Readonly<Record<string, string>>;
  /** The WireGuard interfaces on this server (its inspection facts; none on a new cloud server). */
  wireguardInterfaces: readonly string[];
  /**
   * Each port published on this server's private address (iac-templates' `publishedOnNetwork`);
   * `dashboard` marks a dashboard's (Beszel's, Portainer's), `page` names an admin page's.
   */
  published: readonly { service: string; port: number; dashboard?: boolean; page?: string }[];
  /** The port sshd listens on, from the server's facts (`networkSshPort`). */
  sshPort: number;
  /** Peer names that have a recorded 256-bit preshared key for this server (#196). */
  presharedPeers?: ReadonlySet<string>;
}

/** OpsCrew's own interfaces: `wg-opscrew<k>`. */
const OPSCREW_INTERFACE = /^wg-opscrew\d+$/;

/** What the network's steps read of a plan. */
type NetworkPlan = Pick<DeployPlan, "network" | "target" | "observability" | "retarget"> &
  Partial<
    Pick<DeployPlan, "app" | "processes" | "services" | "scaling" | "adminPorts" | "gameServer">
  >;

/** Every server beside `app` that may run a copy of the app, but `server`. */
function copiesBut(plan: NetworkPlan, server: string): string[] {
  const { app, processes, scaling } = plan;
  if (app === undefined) return [];
  return appCopies({ app, processes, scaling })
    .map((copy) => copy.server)
    .filter((name) => name !== server);
}

/**
 * The pool's servers that are on the network (100): those the install made a key for. Without one
 * no server knows it, so no filter names its address either.
 */
function installedSlots(plan: NetworkPlan): (PoolServer & { publicKey: string })[] {
  const { app, processes, scaling } = plan;
  if (app === undefined) return [];
  return poolServers({ app, processes, scaling }).filter(
    (slot): slot is PoolServer & { publicKey: string } => slot.publicKey !== undefined,
  );
}

/**
 * The plan's network and the server `server` on it, with the servers it links to: the other
 * members and, during a move to another app server (`retarget.from.member`), the old app server as
 * the peer {@link PREVIOUS_MEMBER} on every server but the new app server, until `--finish`.
 */
function onNetwork(plan: NetworkPlan, server: string) {
  const network = plan.network;
  const self = network?.members.find((m) => m.name === server);
  if (network === undefined || self === undefined) {
    throw new Error(`Server "${server}" is not on the plan's private network.`);
  }
  const previous = server === APP_SERVER ? undefined : plan.retarget?.from.member;
  const others = [
    ...network.members.filter((m) => m.name !== server),
    ...(previous === undefined ? [] : [{ ...previous, name: PREVIOUS_MEMBER }]),
  ];
  return { network, self, others, previous };
}

/**
 * Who may open an admin page of the app's server (120): the devices granted it, and nothing else.
 * Its name and theirs go into the host plan's text.
 */
function pageRule(plan: NetworkPlan, page: Pick<AdminPort, "name" | "port">): NetworkFilterRule {
  const granted = new Set(
    plan.network?.grants.filter((g) => g.service === page.name).map((g) => g.device),
  );
  const devices = hasPublicAddress(plan, APP_SERVER)
    ? (plan.network?.devices.filter((d) => granted.has(d.name)) ?? [])
    : [];
  return {
    port: page.port,
    sources: devices.map((d) => d.address),
    page: { name: page.name, devices: devices.map((d) => d.name) },
  };
}

/** True when the plan lists an admin page of a game that runs without Docker on `server` (120). */
export function hasNativePage(plan: NetworkPlan, server: string): boolean {
  return server === APP_SERVER && adminPortsOf(plan).some((page) => isNativeGamePage(plan, page));
}

/**
 * The granted admin pages of a game that runs without Docker (120), which `planNetwork` opens in
 * ufw on the app's server; undefined when no device has one.
 */
export function nativePageRules(
  plan: NetworkPlan,
  server: string,
): NetworkFilterRule[] | undefined {
  if (server !== APP_SERVER) return undefined;
  const rules = adminPortsOf(plan)
    .filter((page) => isNativeGamePage(plan, page))
    .map((page) => pageRule(plan, page))
    .filter((rule) => rule.sources.length > 0);
  return rules.length > 0 ? rules : undefined;
}

/**
 * The `network-filter` rules of the server `server`: a service's published port admits the app's
 * server and the devices granted that service; a dashboard's, every device; an admin page's, the
 * devices granted that page and nothing else, not even the app's server. On a server without a
 * public address no device is admitted: none can reach it. On the server the monitoring stack runs
 * on (`monitoringServerName`; for a plan that sends to another environment's, its interface for
 * this network), the stack's front admits the network's other servers, which push to it, and
 * Grafana every device. Nothing else admits the monitoring server: it only receives (with the
 * stack on the app's server, the app reaches its services as it always does). During a move to
 * another app server, the old app server is admitted wherever the app's server is, until
 * `--finish`. A PostgreSQL primary's port also admits its standby's server (057), which copies
 * and streams from it; the standby's own port is a service's like any other. A service's port also
 * admits every server with a copy of the app, those a pool creates (100) from the install on.
 * @throws Error when the plan has no network or the server is not on it.
 */
export function networkFilterRules(
  plan: NetworkPlan,
  server: string,
  published: ServerNetworkFacts["published"],
): NetworkFilterParams["rules"] {
  const { network, others, previous } = onNetwork(plan, server);
  const app = network.members.find((m) => m.name === APP_SERVER)?.address;
  // Devices peer only with servers that have a public address: no other server admits them.
  const admitted = hasPublicAddress(plan, server);
  const devices = () => (admitted ? network.devices.map((d) => d.address) : []);
  const deviceAddress = (name: string) =>
    admitted ? network.devices.find((d) => d.name === name)?.address : undefined;
  const slots = installedSlots(plan);
  const copyAddresses = copiesBut(plan, server).map(
    (name) => [...network.members, ...slots].find((m) => m.name === name)?.address,
  );
  /** The private address of the standby of the primary `name` on this server, if it has one. */
  const standbyAddress = (name: string) => {
    const primary = plan.services?.find((s) => s.name === name && s.enabled);
    const replica = primary === undefined ? undefined : postgresReplica(primary);
    if (replica === undefined || (primary?.server ?? APP_SERVER) !== server) return undefined;
    if (replica.server === server) return undefined;
    return network.members.find((m) => m.name === replica.server)?.address;
  };
  const grantedTo = (name: string) =>
    network.grants.filter((g) => g.service === name).map((g) => deviceAddress(g.device));
  const rules = published.map(({ service, port, dashboard, page }) => {
    if (dashboard === true) return { port, sources: devices() };
    if (page !== undefined) return pageRule(plan, { name: page, port });
    if (service === APP_KAMAL_PROXY_SERVICE) {
      // Only the front server (`app`), plus `previous` during an active retarget move while it still proxies.
      const sources = [...new Set([app, previous?.address])].filter(
        (a): a is string => a !== undefined,
      );
      return { port, sources };
    }
    const standby = standbyAddress(service);
    const sources = [
      ...new Set([app, ...copyAddresses, previous?.address, ...grantedTo(service), standby]),
    ].filter((a): a is string => a !== undefined);
    return { port, sources };
  });
  if (server !== monitoringServerName(plan)) return rules;
  // The stack's own server's Alloy pushes over a Docker network, never the private address.
  const servers = others.map((m) => m.address);
  return [
    ...rules,
    { port: MONITORING_PUSH_PORT, sources: servers },
    { port: MONITORING_GRAFANA_PORT, sources: devices() },
  ];
}

/** The host's other OpsCrew interfaces than `iface`, which Docker's drop-in waits for. */
function otherInterfaces(wireguardInterfaces: readonly string[], iface: string): string[] {
  return wireguardInterfaces.filter((name) => name !== iface && OPSCREW_INTERFACE.test(name));
}

/** Whether a server publishes a service that a copy of the app uses. */
export function servesCopies(published: ServerNetworkFacts["published"]): boolean {
  return published.some(
    (p) => p.dashboard !== true && p.page === undefined && p.service !== APP_KAMAL_PROXY_SERVICE,
  );
}

/**
 * The `network` and `network-filter` params of the server `server` (`app`, an extra server, or the
 * monitoring server another environment owns, for its interface on this plan's network), without
 * the `network` step's `localPorts`. Its peers are every other server, with an endpoint
 * when that server has a public address and a 25-second keepalive, so every link between servers
 * stays up even when idle, and, when this server has a public address, every device (whose own
 * configuration keeps its link up). Its filter has {@link networkFilterRules}, and is planned for
 * every server on the network, even with no rules: after the per-port rules it drops every other
 * new connection to the private address (the default deny). During a move to another app server
 * the old app server is a peer too ({@link PREVIOUS_MEMBER}, its endpoint by that name), except on
 * the new app server. A server the pool creates (100) is a peer, from the install on, of `app` and
 * of each server with a service its copy uses: without an endpoint or a keepalive, since the
 * created server opens the tunnel and lets no new connection in.
 * @throws Error when the plan has no network or the server is not on it.
 */
export function networkSteps(
  plan: NetworkPlan,
  server: string,
  facts: ServerNetworkFacts,
): { network: Omit<NetworkStepParams, "localPorts">; filter: NetworkFilterParams } {
  const { network, self, others } = onNetwork(plan, server);
  const iface = networkInterface(self);
  const servers = others.map((m) => {
    const host = facts.endpoints[m.name];
    return {
      name: m.name,
      publicKey: m.publicKey,
      ...(host !== undefined ? { endpoint: wireGuardEndpoint(host, m.port) } : {}),
      allowedIp: `${m.address}/32`,
      keepalive: KEEPALIVE_SECONDS,
      ...(facts.presharedPeers?.has(m.name) === true ? { presharedKey: true } : {}),
    };
  });
  const needed = server === APP_SERVER || servesCopies(facts.published);
  const created = (needed ? installedSlots(plan) : []).map((slot) => ({
    name: slot.name,
    publicKey: slot.publicKey,
    allowedIp: `${slot.address}/32`,
    ...(facts.presharedPeers?.has(slot.name) === true ? { presharedKey: true } : {}),
  }));
  const devices = hasPublicAddress(plan, server)
    ? network.devices.map((d) => ({
        name: d.name,
        publicKey: d.publicKey,
        allowedIp: `${d.address}/32`,
        ...(facts.presharedPeers?.has(d.name) === true ? { presharedKey: true } : {}),
      }))
    : [];
  return {
    network: {
      interface: iface,
      address: `${self.address}/${(network.range ?? "10.200.0.0/24").split("/")[1]}`,
      port: self.port,
      publicKey: self.publicKey,
      peers: [...servers, ...created, ...devices],
      otherInterfaces: otherInterfaces(facts.wireguardInterfaces, iface),
      sshPort: facts.sshPort,
    },
    filter: {
      interface: iface,
      address: self.address,
      rules: networkFilterRules(plan, server, facts.published),
    },
  };
}

/**
 * Host-side `network-filter` rules for a mesh-only server on `tailscale0` (feature 056):
 * admits only the app's own mesh nodes (by tailnet IPv4) to server-to-server ports and only
 * OpsCrew-recorded operator devices to operator ports/dashboards, dropping every other new
 * connection to the server's tailnet address.
 */
export function meshNetworkFilterParams(
  plan: NetworkPlan,
  server: string,
  published: ServerNetworkFacts["published"],
): NetworkFilterParams {
  const network = plan.network;
  if (network === undefined || !isMeshOnlyNetwork(network)) {
    throw new Error("meshNetworkFilterParams requires a mesh-only network.");
  }
  const nodes = network.mesh?.nodes ?? [];
  const self = nodes.find((n) => n.name === server);
  if (self === undefined) {
    throw new Error(
      `Server "${server}" has no recorded mesh tailnet address in plan.network.mesh.nodes.`,
    );
  }
  const nodeAddress = (name: string) => nodes.find((n) => n.name === name)?.address;
  const app = nodeAddress(APP_SERVER);
  const devices = () => network.devices.map((d) => d.address);
  const deviceAddress = (name: string) => network.devices.find((d) => d.name === name)?.address;
  const copyAddresses =
    plan.app === undefined
      ? []
      : appCopyServers({ app: plan.app, processes: plan.processes })
          .filter((name) => name !== server)
          .map((name) => nodeAddress(name));
  const standbyAddress = (name: string) => {
    const primary = plan.services?.find((s) => s.name === name && s.enabled);
    const replica = primary === undefined ? undefined : postgresReplica(primary);
    if (replica === undefined || (primary?.server ?? APP_SERVER) !== server) return undefined;
    if (replica.server === server) return undefined;
    return nodeAddress(replica.server);
  };
  const rules = published.map(({ service, port, dashboard }) => {
    if (dashboard === true) return { port, sources: devices() };
    if (service === APP_KAMAL_PROXY_SERVICE) {
      const sources = app === undefined ? [] : [app];
      return { port, sources };
    }
    const granted = network.grants
      .filter((g) => g.service === service)
      .map((g) => deviceAddress(g.device));
    const standby = standbyAddress(service);
    const sources = [...new Set([app, ...copyAddresses, ...granted, standby])].filter(
      (a): a is string => a !== undefined,
    );
    return { port, sources };
  });
  const finalRules =
    server !== monitoringServerName(plan)
      ? rules
      : [
          ...rules,
          {
            port: MONITORING_PUSH_PORT,
            sources: nodes.filter((n) => n.name !== server).map((n) => n.address),
          },
          ...(devices().length > 0 ? [{ port: MONITORING_GRAFANA_PORT, sources: devices() }] : []),
        ];
  return {
    interface: TAILSCALE_INTERFACE,
    address: self.address,
    rules: finalRules,
  };
}

/**
 * The `network` and `network-filter` removal params of the interface `iface` on a server, for a
 * member that left the network: the monitoring server another environment owns, once this one
 * turned monitoring off or was destroyed. The filter goes, then the interface, and Docker's
 * drop-in keeps the host's other OpsCrew interfaces (its facts).
 */
export function networkRemovalSteps(
  iface: string,
  facts: Pick<ServerNetworkFacts, "wireguardInterfaces">,
): {
  network: { interface: string; remove: true; otherInterfaces: string[] };
  filter: { interface: string; remove: true };
} {
  return {
    network: {
      interface: iface,
      remove: true,
      otherInterfaces: otherInterfaces(facts.wireguardInterfaces, iface),
    },
    filter: { interface: iface, remove: true },
  };
}
