import { type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type PlanService } from "@opscrew/plan-schema";
import type { NetworkHostFacts } from "../../network";
import { networked, splitPlan } from "../../network/__fixtures__/plans";
import { freshFacts, OWN_IPV4, SERVER_IPV4, SERVER_IPV6 } from "../../testing";

/** Where both servers are: two Hetzner servers OpsCrew creates, or two servers the user owns. */
export type NativeHost = "hetzner" | "own";

/** The game scripts the fixtures launch: Arma Reforger (UDP) and Minecraft (TCP). */
export type NativeGame = "armarserver" | "mcserver";

/** The extra server `data` OpsCrew created at Hetzner. */
export const DATA_IPV4 = "203.0.113.30";
export const DATA_IPV6 = "2001:db8::30";
/** The user's own server `data`, answering SSH on {@link OWN_DATA_SSH_PORT}. */
export const OWN_DATA_IPV4 = "203.0.113.40";
export const OWN_DATA_SSH_PORT = 2222;

/** Each game's one public port. */
const GAME_PORTS: Record<NativeGame, { port: number; protocol: "udp" | "tcp" }> = {
  armarserver: { port: 2001, protocol: "udp" },
  mcserver: { port: 25565, protocol: "tcp" },
};

/** Each game's service on `data`: PostgreSQL `db` for Arma Reforger, MariaDB `mysql` for Minecraft. */
export const GAME_SERVICES: Record<NativeGame, { kind: "postgres" | "mariadb"; name: string }> = {
  armarserver: { kind: "postgres", name: "db" },
  mcserver: { kind: "mariadb", name: "mysql" },
};

/** A catalog service entry as design writes it, with the catalog's defaults, on `data`. */
function dataService(game: NativeGame): PlanService {
  const { kind, name } = GAME_SERVICES[game];
  const spec = serviceSpec(kind);
  return {
    name,
    kind,
    version: spec.defaultVersion,
    memoryMb: spec.memory.defaultMb,
    enabled: true,
    options: {},
    reason: "The game uses it.",
    licence: spec.licence.id,
    server: "data",
  } as PlanService;
}

/**
 * A native game (`gameServer.runtime: linuxgsm`, no web process, `deploy.strategy: recreate`, one
 * public game port) whose supporting service runs on the extra server `data`, joined by the
 * private WireGuard network: both servers at Hetzner (`host: "hetzner"`) or both the user's own
 * (`"own"`), built from {@link splitPlan} and {@link networked}, with the network's private keys.
 */
export function nativeServersPlan(o: { host: NativeHost; game: NativeGame }): {
  plan: DeployPlan;
  privateKeys: Record<string, string>;
} {
  const own = o.host === "own";
  const split = splitPlan(own ? { app: "own", data: "own" } : {});
  // No web process: the game's health is its process.
  const { port: _port, healthPath: _path, ...app } = split.app;
  const native = {
    ...split,
    app: {
      ...app,
      healthCheck: { kind: "process" as const },
      publicPorts: [{ ...GAME_PORTS[o.game], purpose: "Game traffic" }],
      env: [],
    },
    dns: { provider: "none" as const, proxied: false, www: false },
    deploy: { ...split.deploy, strategy: "recreate" as const },
    services: [dataService(o.game)],
    gameServer: { runtime: "linuxgsm" as const, linuxgsm: { serverScript: o.game } },
    observability: { check: { enabled: false } },
  };
  const facts: Record<string, NetworkHostFacts> = own
    ? {
        app: { udpPortsInUse: [], wireguardInterfaces: [] },
        data: { udpPortsInUse: [], wireguardInterfaces: [] },
      }
    : {};
  const { plan, privateKeys } = networked(native, facts);
  return { plan: DeployPlanSchema.parse(plan), privateKeys };
}

/** The engine's outputs after an apply at Hetzner: the game host and the extra server `data`. */
export function nativeServersOutputs(): Record<string, unknown> {
  return {
    server_ipv4: SERVER_IPV4,
    server_ipv6: SERVER_IPV6,
    server_id: "4711",
    server_name: "shop",
    url: `http://${SERVER_IPV4}`,
    extra_servers: {
      data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6, id: "4712", name: "shop-data" },
    },
  };
}

/** What a server OpsCrew created reports: a fresh Ubuntu, root only through Docker. */
export function cloudServerFacts(): HostFacts {
  return HostFactsSchema.parse({ ...freshFacts({ user: "deploy", privilege: "docker" }), network: null });
}

/** The user's own game host: a fresh Ubuntu at {@link OWN_IPV4}, SSH on 22. */
export function ownGameHostFacts(): HostFacts {
  return freshFacts();
}

/** The user's own server `data`: a fresh Ubuntu at {@link OWN_DATA_IPV4}, SSH on 2222. */
export function ownDataFacts(): HostFacts {
  return HostFactsSchema.parse(
    freshFacts({
      sshPorts: [OWN_DATA_SSH_PORT],
      addresses: [{ interface: "eth0", family: "ipv4", address: OWN_DATA_IPV4, public: true }],
    }),
  );
}
