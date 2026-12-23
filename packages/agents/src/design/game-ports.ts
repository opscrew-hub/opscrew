/**
 * A native game's port offset (feature 094, plan.md D3): the ports already taken on its server,
 * and the smallest offset that moves every one of the game's ports onto free ones.
 */
import {
  ALLOY_HTTP_PORT,
  type AppRecord,
  BESZEL_AGENT_PORT,
  type HostFacts,
  publishesHostPort,
} from "@opscrew/connector-ssh-host";
import { listText } from "@opscrew/core";
import { BESZEL_PORT, PORTAINER_PORT, TUNNEL_ORIGIN_PORT } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  allPublicPortsOf,
  type DeployPlan,
  LINUXGSM_PORT_LIMITS,
  type LinuxGsmPort,
  linuxGsmOf,
  networkInterface,
  WIREGUARD_FIRST_PORT,
} from "@opscrew/plan-schema";

/** Who holds each taken port, by `<port>/<protocol>`, such as `the app "inventory"`. */
export type TakenPorts = Pick<ReadonlyMap<string, string>, "get" | "has">;

/** The offsets design tries, in steps of 10 (plan.md Q2). */
const OFFSET_STEP = 10;

/** OpsCrew's web edge's ports, taken on every server. */
const WEB_PORTS = ["80/tcp", "443/tcp", "443/udp"];

/** The ports of the first app's plan {@link takenPorts} reads. */
export type FirstAppPorts = Pick<
  DeployPlan,
  "app" | "companions" | "gameServer" | "network" | "observability"
>;

/** What of the game's own plan runs on its server beside the game: its add-ons and its network. */
export type OwnPlanPorts = Pick<DeployPlan, "network" | "observability">;

/**
 * What of a game's server {@link takenPorts} reads: its topology only (ports, listeners, apps,
 * add-ons and networks), never a credential, so design can hold it for a server the user owns.
 */
export type GamePortFacts = Pick<
  HostFacts,
  | "sshd"
  | "listeners"
  | "wireguardInterfaces"
  | "record"
  | "portainer"
  | "addons"
  | "tunnels"
  | "containers"
>;

/** OpsCrew's WireGuard interfaces' names: `wg-opscrew<port - WIREGUARD_FIRST_PORT>`. */
const INTERFACE_RE = /^wg-opscrew(\d{1,5})$/;

/** `<port>/<protocol>` of each entry, moved by `offset`. */
function movedPorts(entries: readonly LinuxGsmPort[], offset: number): string[] {
  return entries.map((entry) => `${entry.default + offset}/${entry.protocol}`);
}

/**
 * The ports taken on a game's server (spec FR-9410), each with its holder: SSH, OpsCrew's web edge,
 * WireGuard (the network of the first app's plan and of the game's own, `own`, on this server, and
 * OpsCrew's interfaces there or in the host record, up or not), the add-ons (Beszel's agent and
 * Alloy whenever a plan turns them on, running or not), the other active records' ports (public,
 * and a game's own, which it keeps while it is stopped),
 * the first app's public and LinuxGSM ports from its plan (`first`), Docker's publications, and
 * the listeners on every address, the loopback one included. The game `self`'s own record and
 * listeners are left out.
 */
export function takenPorts(
  facts: GamePortFacts,
  first: FirstAppPorts | undefined,
  records: readonly AppRecord[],
  self: string,
  own?: OwnPlanPorts,
): TakenPorts {
  const taken = new Map<string, string>();
  const add = (port: string, holder: string) => {
    if (!taken.has(port)) taken.set(port, holder);
  };
  const plans = [first, own].filter((plan): plan is OwnPlanPorts => plan !== undefined);

  const ssh = new Set(facts.sshd?.ports ?? []);
  for (const listener of facts.listeners) {
    if (listener.proto === "tcp" && listener.process === "sshd") ssh.add(listener.port);
  }
  if (ssh.size === 0) ssh.add(22);
  for (const port of ssh) add(`${port}/tcp`, "SSH");
  for (const port of WEB_PORTS) add(port, "OpsCrew's web edge");

  const wireguard = "an OpsCrew WireGuard private network";
  for (const plan of plans) {
    const member = plan.network?.members.find((entry) => entry.name === APP_SERVER);
    if (member !== undefined) add(`${member.port}/udp`, wireguard);
  }
  for (const iface of [
    ...facts.wireguardInterfaces,
    ...Object.keys(facts.record?.networks ?? {}),
  ]) {
    const index = INTERFACE_RE.exec(iface)?.[1];
    if (index !== undefined) add(`${WIREGUARD_FIRST_PORT + Number(index)}/udp`, wireguard);
  }

  const on = (addon: { installed: boolean; running: boolean }) => addon.installed || addon.running;
  if (on(facts.portainer)) add(`${PORTAINER_PORT}/tcp`, "Portainer");
  if (on(facts.addons.beszel)) add(`${BESZEL_PORT}/tcp`, "Beszel's monitoring hub");
  if (on(facts.addons.beszel) || plans.some((plan) => plan.observability?.beszel?.enabled)) {
    add(`${BESZEL_AGENT_PORT}/tcp`, "Beszel's monitoring agent");
  }
  const alloy = (plan: OwnPlanPorts) =>
    plan.observability?.grafanaCloud?.enabled === true ||
    plan.observability?.monitoring?.enabled === true;
  if (on(facts.addons.alloy) || plans.some(alloy)) {
    add(`${ALLOY_HTTP_PORT}/tcp`, "Grafana Alloy's monitoring agent");
  }
  if (facts.tunnels.some(on)) {
    add(`${TUNNEL_ORIGIN_PORT}/tcp`, "OpsCrew's Cloudflare Tunnel connector");
  }

  for (const record of records) {
    if (record.app === self || record.state !== "active") continue;
    for (const port of [...(record.publicPorts ?? []), ...(record.loopbackPorts ?? [])]) {
      add(port, `the app "${record.app}"`);
    }
  }

  if (first !== undefined) {
    const holder = `the app "${first.app.name}"`;
    for (const port of allPublicPortsOf(first)) add(`${port.port}/${port.protocol}`, holder);
    const linuxgsm = linuxGsmOf(first);
    for (const port of movedPorts(linuxgsm?.ports ?? [], linuxgsm?.portOffset ?? 0)) {
      add(port, holder);
    }
  }

  const listening = new Map<string, string>();
  for (const listener of facts.listeners) {
    if (listener.linuxGsmApp === self) continue;
    const spec = `${listener.port}/${listener.proto}`;
    if (listening.has(spec)) continue;
    listening.set(
      spec,
      listener.proto === "udp" &&
        facts.wireguardInterfaces.includes(networkInterface({ port: listener.port }))
        ? wireguard
        : listener.linuxGsmApp !== undefined
          ? `the game "${listener.linuxGsmApp}"`
          : listener.process === "docker-proxy"
            ? "a Docker container"
            : listener.process === ""
              ? "another program"
              : `the program ${listener.process}`,
    );
  }

  // Docker's publications come after the plans and records, and before the listeners.
  const holderOf = (spec: string): string | undefined => {
    const known = taken.get(spec);
    if (known !== undefined) return known;
    const [port, protocol] = spec.split("/");
    if (protocol === "tcp" || protocol === "udp") {
      const container = facts.containers.find((item) =>
        publishesHostPort(item.ports, Number(port), protocol),
      );
      if (container !== undefined) return `the container ${container.name}`;
    }
    return listening.get(spec);
  };
  return { get: holderOf, has: (spec) => holderOf(spec) !== undefined };
}

/**
 * The `portOffset` an installed game `self` runs with when its plan doesn't say (its `ports` were
 * taken out of the plan and put back, or the game is from before they were listed): the one offset
 * where it listens on every port OpsCrew writes (a `derived` one may be missing: the game may open
 * it later), else the one whose public ports its record on the server lists.
 * `unknown` when neither fits an offset, with the ports the game does listen on (none while it is
 * stopped).
 */
export function installedPortOffset(
  entries: readonly LinuxGsmPort[],
  facts: Pick<GamePortFacts, "listeners">,
  records: readonly AppRecord[],
  self: string,
): { offset: number } | { unknown: string[] } {
  const listening = new Set(
    facts.listeners
      .filter((listener) => listener.linuxGsmApp === self)
      .map((listener) => `${listener.port}/${listener.proto}`),
  );
  const offsets: number[] = [];
  for (let offset = 0; offset <= LINUXGSM_PORT_LIMITS.offset; offset += OFFSET_STEP) {
    offsets.push(offset);
  }
  // Part of them is no proof: a game its owner moved by 1 listens on another entry's default.
  const written = entries.filter((entry) => typeof entry.set !== "string");
  const fits = offsets.filter((offset) =>
    movedPorts(written, offset).every((port) => listening.has(port)),
  );
  if (fits.length === 1 && fits[0] !== undefined) return { offset: fits[0] };
  const heard = offsets.some((offset) =>
    movedPorts(entries, offset).some((port) => listening.has(port)),
  );
  if (listening.size === 0 || heard) {
    const listed = new Set(records.find((record) => record.app === self)?.publicPorts ?? []);
    const open = entries.filter((entry) => entry.public !== false);
    const recorded = offsets.find(
      (offset) => open.length > 0 && movedPorts(open, offset).every((port) => listed.has(port)),
    );
    if (recorded !== undefined) return { offset: recorded };
  }
  return { unknown: [...listening].sort() };
}

/**
 * The game's `portOffset` (spec FR-9411 and FR-9412) for its `entries`, given the `taken` ports
 * ({@link takenPorts}). Pure, and design's only: the offset goes into the plan as
 * `gameServer.linuxgsm.portOffset`, whose hash the approvals bind, and nothing picks it again at
 * provision or apply time (Constitution I).
 * - **Installed** (`current` given): `current`, when every moved port is free; else a refusal
 *   naming each held port and its holder.
 * - **Not yet installed:** the smallest multiple of 10 from 0 to 1000 that moves every entry, the
 *   ones the game uses only on the loopback address included, onto a free port from 1024 to
 *   65535; else a refusal naming every holder.
 */
export function pickGamePortOffset(
  entries: readonly LinuxGsmPort[],
  taken: TakenPorts,
  current?: number,
): { offset: number } | { refused: string } {
  if (current !== undefined) {
    const ports = movedPorts(entries, current);
    const held = ports.flatMap((port) => {
      const holder = taken.get(port);
      return holder === undefined ? [] : [`${port} is held by ${holder}`];
    });
    if (held.length === 0) return { offset: current };
    return {
      refused: `This game is installed with portOffset ${current}, so it keeps its ports ${listText(ports)}, which its players and server lists know. Now ${listText(held)}. Stop or move what holds ${held.length === 1 ? "it" : "them"}, then run \`opscrew design\` again.`,
    };
  }
  const holders = new Set<string>();
  for (let offset = 0; offset <= LINUXGSM_PORT_LIMITS.offset; offset += OFFSET_STEP) {
    const outside = entries.some(
      (entry) =>
        entry.default + offset < LINUXGSM_PORT_LIMITS.lowestPort || entry.default + offset > 65535,
    );
    if (outside) continue;
    const held = movedPorts(entries, offset).flatMap((port) => taken.get(port) ?? []);
    if (held.length === 0) return { offset };
    for (const holder of held) holders.add(holder);
  }
  return {
    refused: `No portOffset from 0 to ${LINUXGSM_PORT_LIMITS.offset}, in steps of ${OFFSET_STEP}, moves every port of this game (${listText(movedPorts(entries, 0))}) onto free ones: they are held by ${listText([...holders])}. Free some of those ports, or give this game a server of its own.`,
  };
}
