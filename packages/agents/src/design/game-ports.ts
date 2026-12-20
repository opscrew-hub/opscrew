/**
 * A native game's port offset (feature 094, plan.md D3): the ports already taken on its server,
 * and the smallest offset that moves every one of the game's ports onto free ones.
 */
import type { AppRecord, HostFacts } from "@opscrew/connector-ssh-host";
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
} from "@opscrew/plan-schema";

/** Who holds each taken port, by `<port>/<protocol>`, such as `the app "inventory"`. */
export type TakenPorts = ReadonlyMap<string, string>;

/** The offsets design tries, in steps of 10 (plan.md Q2). */
const OFFSET_STEP = 10;

/** OpsCrew's web edge's ports, taken on every server. */
const WEB_PORTS = ["80/tcp", "443/tcp", "443/udp"];

/** The ports of the first app's plan {@link takenPorts} reads. */
export type FirstAppPorts = Pick<DeployPlan, "app" | "companions" | "gameServer" | "network">;

/** `<port>/<protocol>` of each entry, moved by `offset`. */
function movedPorts(entries: readonly LinuxGsmPort[], offset: number): string[] {
  return entries.map((entry) => `${entry.default + offset}/${entry.protocol}`);
}

/**
 * The ports taken on a game's server (spec FR-9410), each with its holder: SSH, OpsCrew's web edge,
 * WireGuard (the first app's network on this server, and the sockets of OpsCrew's interfaces),
 * the add-ons, the other active records' public ports, the first app's public and LinuxGSM ports
 * from its plan (`first`), Docker's publications, and the listeners on every address, the loopback
 * one included. The game `self`'s own record and listeners are left out.
 */
export function takenPorts(
  facts: HostFacts,
  first: FirstAppPorts | undefined,
  records: readonly AppRecord[],
  self: string,
): TakenPorts {
  const taken = new Map<string, string>();
  const add = (port: string, holder: string) => {
    if (!taken.has(port)) taken.set(port, holder);
  };

  const ssh = new Set(facts.sshd?.ports ?? []);
  for (const listener of facts.listeners) {
    if (listener.proto === "tcp" && listener.process === "sshd") ssh.add(listener.port);
  }
  if (ssh.size === 0) ssh.add(22);
  for (const port of ssh) add(`${port}/tcp`, "SSH");
  for (const port of WEB_PORTS) add(port, "OpsCrew's web edge");

  const wireguard = "an OpsCrew WireGuard private network";
  const member = first?.network?.members.find((entry) => entry.name === APP_SERVER);
  if (member !== undefined) add(`${member.port}/udp`, wireguard);

  if (facts.portainer.installed || facts.portainer.running)
    add(`${PORTAINER_PORT}/tcp`, "Portainer");
  if (facts.addons.beszel.installed || facts.addons.beszel.running) {
    add(`${BESZEL_PORT}/tcp`, "Beszel's monitoring hub");
  }
  if (facts.tunnels.some((tunnel) => tunnel.installed || tunnel.running)) {
    add(`${TUNNEL_ORIGIN_PORT}/tcp`, "OpsCrew's Cloudflare Tunnel connector");
  }

  for (const record of records) {
    if (record.app === self || record.state !== "active") continue;
    for (const port of record.publicPorts ?? []) add(port, `the app "${record.app}"`);
  }

  if (first !== undefined) {
    const holder = `the app "${first.app.name}"`;
    for (const port of allPublicPortsOf(first)) add(`${port.port}/${port.protocol}`, holder);
    const linuxgsm = linuxGsmOf(first);
    for (const port of movedPorts(linuxgsm?.ports ?? [], linuxgsm?.portOffset ?? 0)) {
      add(port, holder);
    }
  }

  for (const container of facts.containers) {
    for (const mapping of container.ports.split(",")) {
      const match = /:(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)\s*$/.exec(mapping);
      if (match === null) continue;
      const low = Number(match[1]);
      const high = match[2] === undefined ? low : Number(match[2]);
      for (let port = low; port <= high; port += 1) {
        add(`${port}/${match[3]}`, `the container ${container.name}`);
      }
    }
  }

  for (const listener of facts.listeners) {
    if (listener.linuxGsmApp === self) continue;
    const holder =
      listener.proto === "udp" &&
      facts.wireguardInterfaces.includes(networkInterface({ port: listener.port }))
        ? wireguard
        : listener.linuxGsmApp !== undefined
          ? `the game "${listener.linuxGsmApp}"`
          : listener.process === "docker-proxy"
            ? "a Docker container"
            : listener.process === ""
              ? "another program"
              : `the program ${listener.process}`;
    add(`${listener.port}/${listener.proto}`, holder);
  }
  return taken;
}

/**
 * The game's `portOffset` (spec FR-9411 and FR-9412) for its `entries`, given the `taken` ports
 * ({@link takenPorts}). Pure.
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
