import { createHash } from "node:crypto";
import { OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  monitoringOf,
  type Network,
  type NetworkMember,
  networkInterface,
  type PoolSlot,
  SERVER_ADDRESS_RANGE,
} from "@opscrew/plan-schema";
import {
  type KeyMaker,
  type PskMaker,
  presharedPairKey,
  wireGuardPresharedKey,
  x25519KeyPair,
} from "./keys";

/** WireGuard's own port: the first OpsCrew network on a server listens there. */
const FIRST_PORT = 51820;
/** How many `/24` networks fit in 10.200.0.0/13. */
const RANGES = 2048;
/** The first address of 10.200.0.0/13, as a number. */
const RANGES_START = ipv4Number("10.200.0.0");
/** Extra servers take `.2` to `.99`; devices `.100` to `.254`. */
const FIRST_SERVER: number = SERVER_ADDRESS_RANGE.first;
const FIRST_DEVICE: number = SERVER_ADDRESS_RANGE.last + 1;
const LAST_HOST = 254;

/** An IPv4 address as a number. */
function ipv4Number(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

/** A number as an IPv4 address. */
function ipv4Text(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
}

/** The address `.host` of a `/24` range such as `10.200.4.0/24`. */
function hostAddress(range: string, host: number): string {
  return ipv4Text(ipv4Number(range.split("/")[0] ?? "") + host);
}

/** The last number of an IPv4 address. */
function hostOf(address: string): number {
  return Number(address.split(".")[3]);
}

/**
 * The network's `/24` for an app and environment: a stable hash of the app's name, key and
 * environment picks one of the 2048 inside 10.200.0.0/13, so two apps (or environments) of a
 * repository, or two repositories' apps on one server, differ.
 */
export function networkRange(plan: Pick<DeployPlan, "app" | "environment">): string {
  const identity = [plan.app.name, plan.app.key ?? "", plan.environment?.name ?? "prod"].join("\n");
  const index = createHash("sha256").update(identity).digest().readUInt32BE(0) % RANGES;
  return `${ipv4Text(RANGES_START + index * 256)}/24`;
}

/** Whether `address` is of the app's own servers' in their {@link networkRange}, never a device's. */
export function isServersAddress(
  plan: Pick<DeployPlan, "app" | "environment">,
  address: string,
): boolean {
  const range = networkRange(plan);
  const servers = Array.from({ length: SERVER_ADDRESS_RANGE.last }, (_, at) => at + 1);
  return servers.some((host) => hostAddress(range, host) === address);
}

/** What {@link allocateNetwork} reads of a server the user owns (ssh-host's inspection facts). */
export interface NetworkHostFacts {
  /** The UDP ports something listens on. */
  udpPortsInUse: readonly number[];
  /** The WireGuard interfaces configured on the host, up or down. */
  wireguardInterfaces: readonly string[];
}

/** A WireGuard network allocated by {@link allocateNetwork}, always carrying its `/24` `range`. */
export type WireGuardNetwork = Network & { range: string };

/** {@link allocateNetwork}'s result: the plan's network, the private keys and pair PSKs it made. */
export interface AllocatedNetwork {
  network: WireGuardNetwork;
  /** The new members' private keys by member name, for the generated values' `network`. */
  privateKeys: Record<string, string>;
  /**
   * Per-peer-pair 256-bit preshared keys (`presharedPairKey(a, b)`) for pairs involving at least
   * one newly allocated server member, for the generated values' `networkPresharedKeys`.
   */
  presharedKeys: Record<string, string>;
}

/**
 * The first server address of `range` from `.from` that `taken` leaves free, for server `name`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when servers' addresses (up to `.99`) are all taken.
 */
function freeServerHost(
  range: string,
  taken: ReadonlySet<number>,
  from: number,
  name: string,
): number {
  let host = from;
  while (taken.has(host)) host += 1;
  if (host >= FIRST_DEVICE) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The private network ${range} has no free address for server ${name}: servers use .2 to .99.`,
      { hint: "Remove servers the app no longer uses from servers in the plan." },
    );
  }
  return host;
}

/** A server the user owns takes its port from its facts; one OpsCrew creates listens on 51820. */
function ownServer(target: { provider: string }): { needsFacts?: string } {
  return target.provider === "own" ? { needsFacts: "the user's own" } : {};
}

/** The first port from 51820 that the host neither listens on nor has an interface for. */
function freePort(facts: NetworkHostFacts): number {
  const interfaces = new Set(facts.wireguardInterfaces);
  const used = new Set(facts.udpPortsInUse);
  let port = FIRST_PORT;
  while (used.has(port) || interfaces.has(networkInterface({ port }))) port += 1;
  return port;
}

/**
 * The plan's private network: one member per server in plan order (`app` first), with the app's
 * server at `.1` and new extra servers at the first free address from `.2`. Each new member listens
 * on 51820, or on a server the user owns on the first port its `facts` (by server name) show free,
 * and gets a key pair from `keys` (default Node's x25519). A plan that sends to another
 * environment's monitoring server (`where.kind` "shared") has that server last, as the outside
 * member: a server address like an extra server's, and the first port free on it (its `facts`,
 * whose other interfaces are the networks of the environments it already serves). An existing
 * network keeps its range, devices, grants, public SSH and every kept member's address, port and
 * public key; a server no longer in the plan, or a monitoring server it no longer sends to, leaves
 * it. A new member never takes the address of a slot of the plan's pool (100).
 * @throws Error when a new member is on a server the user owns, or is the outside member, and its
 * facts are missing.
 */
export function allocateNetwork(
  plan: Pick<
    DeployPlan,
    "app" | "environment" | "target" | "servers" | "network" | "observability"
  > & {
    readonly scaling?:
      | { readonly pool?: { readonly slots?: readonly PoolSlot[] | undefined } | undefined }
      | undefined;
  },
  facts: Readonly<Record<string, NetworkHostFacts>>,
  keys: KeyMaker = x25519KeyPair,
  psk: PskMaker = wireGuardPresharedKey,
): AllocatedNetwork {
  const current = plan.network;
  const range = current?.range ?? networkRange(plan);
  /** Each server, and what it is when a new member's port comes from its facts. */
  const servers: { name: string; needsFacts?: string }[] = [
    { name: APP_SERVER, ...ownServer(plan.target) },
    ...(plan.servers ?? []).map((s) => ({ name: s.name, ...ownServer(s.target) })),
  ];
  const where = monitoringOf(plan)?.where;
  if (where?.kind === "shared" && !servers.some((s) => s.name === where.owner.server)) {
    servers.push({
      name: where.owner.server,
      needsFacts: `the monitoring server of ${where.owner.plan}`,
    });
  }
  const kept = new Map(
    (current?.members ?? [])
      .filter((m) => servers.some((s) => s.name === m.name))
      .map((m) => [m.name, m]),
  );
  const slots = (plan.scaling?.pool?.slots ?? []).filter((s) => inRange(range, s.address));
  const taken = new Set([...kept.values(), ...slots].map((m) => hostOf(m.address)));
  const privateKeys: Record<string, string> = {};
  const members = servers.map(({ name, needsFacts }) => {
    const member = kept.get(name);
    if (member !== undefined) return member;
    const host = freeServerHost(range, taken, name === APP_SERVER ? 1 : FIRST_SERVER, name);
    taken.add(host);
    let port = FIRST_PORT;
    if (needsFacts !== undefined) {
      const found = facts[name];
      if (found === undefined) {
        throw new Error(`Server ${name} is ${needsFacts}, and its facts are needed for its port.`);
      }
      port = freePort(found);
    }
    const pair = keys();
    privateKeys[name] = pair.privateKey;
    return { name, address: hostAddress(range, host), port, publicKey: pair.publicKey };
  });
  const newMembers = new Set(Object.keys(privateKeys));
  const presharedKeys: Record<string, string> = {};
  if (newMembers.size > 0 && members.length > 1) {
    const names = members.map((m) => m.name);
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        const a = names[i] as string;
        const b = names[j] as string;
        if (newMembers.has(a) || newMembers.has(b)) {
          presharedKeys[presharedPairKey(a, b)] = psk();
        }
      }
    }
  }
  return {
    network: {
      range,
      members,
      devices: current?.devices ?? [],
      grants: current?.grants ?? [],
      publicSsh: current?.publicSsh ?? true,
      ...(current?.publicSshAllowedCidrs !== undefined
        ? { publicSshAllowedCidrs: current.publicSshAllowedCidrs }
        : {}),
      ...(current?.mesh !== undefined ? { mesh: current.mesh } : {}),
    },
    privateKeys,
    presharedKeys,
  };
}

/** True for an address of the `/24` `range`. */
function inRange(range: string, address: string): boolean {
  return hostAddress(range, hostOf(address)) === address;
}

/**
 * The places on `network` of the servers a pool creates (100): each of `names` keeps its slot of
 * `current`, with its public key, while no member has that address, and a new one gets the first
 * address for servers that is free. A slot of another name leaves, but no new name gets its
 * address, nor one a member or device had in `before`, the network before this design: until
 * `provision` ran, that server may still be there, and the controller would take one for the other.
 * @throws OpsCrewError `PHASE_PRECONDITION` when servers' addresses are all taken.
 */
export function allocatePoolSlots(
  network: Pick<Network, "range" | "members">,
  names: readonly string[],
  current: readonly PoolSlot[],
  before?: Pick<Network, "members" | "devices">,
): PoolSlot[] {
  const { range } = network;
  if (range === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Copies on demand need OpsCrew's WireGuard network: their servers can't join Tailscale or Headscale.",
      {
        hint: 'Remove network.mesh from the plan, or use poolMode: "kept", then run `opscrew design` again.',
      },
    );
  }
  const taken = new Set(network.members.map((m) => hostOf(m.address)));
  const kept = new Map<string, PoolSlot>();
  for (const slot of current) {
    const host = hostOf(slot.address);
    if (!names.includes(slot.name) || kept.has(slot.name) || taken.has(host)) continue;
    if (!inRange(range, slot.address) || host < FIRST_SERVER || host >= FIRST_DEVICE) continue;
    kept.set(slot.name, slot);
    taken.add(host);
  }
  const fresh = names.filter((name) => !kept.has(name)).length;
  const fits = (used: ReadonlySet<number>) => {
    const inUse = [...used].filter((host) => host >= FIRST_SERVER && host < FIRST_DEVICE).length;
    return FIRST_DEVICE - FIRST_SERVER - inUse >= fresh;
  };
  const fitsLater = fits(taken);
  for (const { address } of [...current, ...(before?.members ?? []), ...(before?.devices ?? [])]) {
    if (inRange(range, address)) taken.add(hostOf(address));
  }
  if (fitsLater && !fits(taken)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The private network ${range} has too few free addresses for the new copies on demand: the others are still addresses of servers that leave, until those are gone. plan.yaml was not changed.`,
      {
        hint: "Take the new copies out of the plan, run `opscrew design` and `opscrew provision`, which removes those servers, then add the copies and run `opscrew design` again.",
      },
    );
  }
  return names.map((name) => {
    const slot = kept.get(name);
    if (slot !== undefined) return slot;
    const host = freeServerHost(range, taken, FIRST_SERVER, name);
    taken.add(host);
    return { name, address: hostAddress(range, host) };
  });
}

/**
 * The new `app` member of a move to another app server (feature 023): the first free server
 * address from `.2` (the old app server keeps its own until `--finish`), listening on 51820, or on
 * a server the user owns on the first port its `facts` show free, with a key pair from `keys`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when every server address is taken.
 */
export function moveAppMember(
  network: Pick<Network, "range" | "members">,
  facts: NetworkHostFacts | undefined,
  keys: KeyMaker = x25519KeyPair,
): { member: NetworkMember; privateKey: string } {
  const range = network.range;
  if (range === undefined) {
    throw new Error("A WireGuard network range is required to allocate a WireGuard member.");
  }
  const taken = new Set(network.members.map((m) => hostOf(m.address)));
  const host = freeServerHost(range, taken, FIRST_SERVER, APP_SERVER);
  const pair = keys();
  return {
    member: {
      name: APP_SERVER,
      address: hostAddress(range, host),
      port: facts === undefined ? FIRST_PORT : freePort(facts),
      publicKey: pair.publicKey,
    },
    privateKey: pair.privateKey,
  };
}

/**
 * The address for a new device: the first free one from `.100` to `.254` of the network's range.
 * @throws OpsCrewError `PHASE_PRECONDITION` when all of them are taken.
 */
export function nextDeviceAddress(network: Pick<Network, "range" | "devices">): string {
  const range = network.range;
  if (range === undefined) {
    throw new Error("A WireGuard network range is required to allocate a device address.");
  }
  const taken = new Set(network.devices.map((d) => hostOf(d.address)));
  for (let host = FIRST_DEVICE; host <= LAST_HOST; host += 1) {
    if (!taken.has(host)) return hostAddress(range, host);
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The private network ${range} has no free address for another device: devices use .100 to .254.`,
    { hint: "Remove a device you no longer use with `opscrew vpn remove <name>`, then try again." },
  );
}
