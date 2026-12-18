import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { noWebProcessPlan } from "../../__fixtures__/plans";
import { serviceSpec } from "../../catalog";
import { splitPlan } from "./plans";

/** The game scripts the fixtures launch: Arma Reforger (UDP) and Minecraft (TCP). */
export type NativeGame = "armarserver" | "mcserver";

/** Each game's one public port. */
const GAME_PORTS: Record<NativeGame, { port: number; protocol: "udp" | "tcp" }> = {
  armarserver: { port: 2001, protocol: "udp" },
  mcserver: { port: 25565, protocol: "tcp" },
};

/** Each game's service on `data`: PostgreSQL `db` for Arma Reforger, MariaDB `mysql` for Minecraft. */
const GAME_SERVICES: Record<NativeGame, { kind: "postgres" | "mariadb"; name: string }> = {
  armarserver: { kind: "postgres", name: "db" },
  mcserver: { kind: "mariadb", name: "mysql" },
};

/** A catalog service entry as design writes it, with the catalog's defaults. */
function service(kind: string, name: string, extra: Record<string, unknown> = {}) {
  const spec = serviceSpec(kind as never);
  return {
    name,
    kind,
    version: spec.defaultVersion,
    memoryMb: spec.memory.defaultMb,
    enabled: true,
    options: kind === "valkey" ? { mode: "cache" } : {},
    reason: "The game uses it.",
    licence: spec.licence.id,
    ...extra,
  };
}

/**
 * A native game (`gameServer.runtime: linuxgsm`, no web process, `deploy.strategy: recreate`, one
 * public game port) on the app's server, without extra servers: `provider` `own` or `hetzner`,
 * with PostgreSQL `db` on the game host when `postgres`.
 */
export function nativePlan(
  provider: "own" | "hetzner" = "own",
  o: { postgres?: boolean } = {},
): DeployPlan {
  const base = noWebProcessPlan({ provider, builder: "railpack", postgres: o.postgres });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
    },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    observability: { check: { enabled: false } },
  });
}

export interface NativeServersOptions {
  /** The game host: a Hetzner server OpsCrew creates or the user's own. */
  host: "hetzner" | "own";
  game: NativeGame;
  /** PgBouncer beside PostgreSQL `db` (armarserver only). */
  pooler?: boolean;
  /** `network.publicSsh: false`: the deploy reaches `data` on its private address. */
  publicSshClosed?: boolean;
  /** `environment.runner: server`: the deploy runs on the game host. */
  serverRunner?: boolean;
  /** Valkey `cache` on the game host too. */
  serviceOnGameHost?: boolean;
  /** A Tailscale mesh instead of WireGuard. */
  meshOnly?: boolean;
  /** `cicd.provider: forgejo-actions`. */
  forgejo?: boolean;
  /** The native game agent on. */
  agent?: boolean;
}

/**
 * A native game whose supporting service runs on the extra server `data` (Hetzner), joined by the
 * private network: built from {@link splitPlan}'s `data` server and network, with the game's own
 * launcher ({@link GAME_SERVICES}) and its variants ({@link NativeServersOptions}).
 */
export function nativeServersPlan(o: NativeServersOptions): DeployPlan {
  const split = splitPlan(o.publicSshClosed ? { publicSsh: false } : {});
  const base = noWebProcessPlan({ provider: o.host, builder: "railpack" });
  const network = split.network;
  if (network === undefined) throw new Error("The split plan has no network.");
  const data = (split.servers ?? []).filter((server) => server.name === "data");
  const own = GAME_SERVICES[o.game];
  const services = [
    service(own.kind, own.name, {
      server: "data",
      ...(o.pooler ? { options: { logins: "separate", pooler: "pgbouncer" } } : {}),
    }),
    ...(o.serviceOnGameHost ? [service("valkey", "cache")] : []),
  ];
  const wireguard = {
    ...network,
    members: network.members.filter((member) => member.name !== "box-2"),
    devices: [],
    grants: [],
  };
  const mesh = {
    members: [],
    devices: [],
    grants: [],
    ...(o.publicSshClosed ? { publicSsh: false } : {}),
    mesh: {
      provider: "tailscale",
      tags: ["tag:opscrew-bot"],
      nodes: [
        { name: "app", address: "100.64.0.10", filtered: true },
        { name: "data", address: "100.64.0.11", filtered: true },
      ],
    },
  };
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(o.game === "mcserver" ? { name: "sandbox" } : {}),
      publicPorts: [{ ...GAME_PORTS[o.game], purpose: "Game traffic" }],
    },
    services,
    servers: data,
    network: o.meshOnly ? mesh : wireguard,
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: o.game },
      ...(o.agent
        ? { agent: { enabled: true, console: "linuxgsm", allowedActions: ["status", "restart"] } }
        : {}),
    },
    observability: { check: { enabled: false } },
    ...(o.serverRunner ? { environment: { runner: "server" } } : {}),
    ...(o.forgejo
      ? {
          cicd: {
            ...base.cicd,
            provider: "forgejo-actions",
            registry: "forgejo-registry",
            workflowPath: undefined,
          },
        }
      : {}),
  });
}
