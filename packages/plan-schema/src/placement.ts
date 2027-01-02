/**
 * Split placement and the private network in `opscrew/plan.yaml` (ADR 0022): the network that links
 * the app's servers and the user's devices (`network`), a service's move between servers (`move`),
 * where services run, and the plan's rules across them.
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { MeshControlUrlSchema, MeshTagSchema, orText, TAILSCALE_INTERFACE } from "@opscrew/core";
import { z } from "zod";
import type { AdminPort } from "./admin-ports";
import { APP_SERVER, ComponentNameSchema, type PlanService } from "./components";
import {
  CLOUD_TARGET_PROVIDER_IDS,
  IsoDateTimeSchema,
  onOneServer,
  type SelfHostedServiceKind,
} from "./enums";
import { isOutsideMember, monitoringOf } from "./monitoring";
import type { MonitoringSettings } from "./plan";
import { checkStorageServer, type StorageServerFields } from "./storage-server";
import { type StorageVolume, storageVolumesOf } from "./storage-volumes";

/**
 * True when `plan` targets Docker Swarm and `scaling` contains ONLY `swarmAutoscale`
 * (no Compose/multi-VPS `autoscale`, `workerAutoscale`, `pool`, `crashLoopRollback`, or `canary`).
 */
export function isSwarmAutoscaleOnly(plan: {
  readonly target: { readonly provider?: string; readonly swarm?: unknown };
  readonly scaling?: unknown;
}): boolean {
  if (plan.target.swarm !== true) return false;
  if (typeof plan.scaling !== "object" || plan.scaling === null) return false;
  const obj = plan.scaling as Record<string, unknown>;
  if (obj.swarmAutoscale === undefined) return false;
  return Object.entries(obj).every(([k, v]) => k === "swarmAutoscale" || v === undefined);
}

/**
 * The path a provider's load balancer asks on the port its visitors use, where it can't check another
 * one (126, D2). It is OpsCrew's own: kamal-proxy answers it, and an app behind such a balancer never
 * gets a request for it.
 */
export const BALANCER_CHECK_PATH = "/.opscrew/balancer-check";

/**
 * The health paths by which OpsCrew can take a server out of a provider's balancer that asks the app
 * itself (126, D7): not `/`, which is every visitor's, and nothing a path can't match whole.
 */
export const CANARY_BALANCER_HEALTH_PATH = /^\/[.~/-]*[A-Za-z0-9_][A-Za-z0-9._~/-]*$/;

/** A device's name on an app's network (`network.devices[].name`). */
export const DeviceNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, {
    message: "must be 1-32 lower-case letters, digits or hyphens and start with a letter",
  })
  // A device's login on Valkey, Redis or Dragonfly is named after it, and `default` is theirs.
  .refine((name) => name !== "default", {
    message:
      'must not be "default": that is the app\'s own login on Valkey, Redis and Dragonfly; choose another name, such as "laptop"',
  });

/**
 * A WireGuard public key: the base64 of exactly 32 bytes, as `wg pubkey` prints it. The 43rd
 * character's last two bits are zero, so only 16 characters can stand there.
 */
export const WireGuardKeySchema = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/, {
  message:
    "must be a WireGuard public key: the base64 of 32 bytes (44 characters ending in =), as `wg pubkey` prints it",
});

/** The first UDP port of an app's network on a server: `wg-opscrew0`'s. */
const FIRST_PORT = 51820;

export { FIRST_PORT as WIREGUARD_FIRST_PORT };

/**
 * The last part of the addresses servers get on a network's `/24`: `.1` is `app`'s, and the user's
 * devices start at `.100`.
 */
export const SERVER_ADDRESS_RANGE = { first: 2, last: 99 } as const;

/** The private ranges OpsCrew picks a network's `/24` from: 10.200.0.0/13. */
const NETWORKS_START = ipv4Number("10.200.0.0");
const NETWORKS_END = ipv4Number("10.207.255.255");

/** An IPv4 address as a number. */
function ipv4Number(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

/**
 * True for an IPv4 address inside 10.200.0.0/13, where OpsCrew's private networks live (ADR 0022).
 */
export function inPrivateNetworks(address: string): boolean {
  const value = ipv4Number(address);
  return value >= NETWORKS_START && value <= NETWORKS_END;
}

/** True for a `/24` network address inside 10.200.0.0/13 (an input `z.cidrv4()` accepted). */
function isNetworkRange(range: string): boolean {
  const [base = "", size] = range.split("/");
  return size === "24" && ipv4Number(base) % 256 === 0 && inPrivateNetworks(base);
}

/** True for a private or CGNAT IPv4 address (100.64.0.0/10, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16). */
function isPrivateOrTailnetIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  const [a = -1, b = -1] = parts;
  return (
    (a === 100 && b >= 64 && b <= 127) ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** A server's non-secret tailnet identity recorded once it joins a Tailscale/Headscale mesh. */
export const MeshNodeSchema = z.strictObject({
  /** `app`, an extra server's name, or an outside monitoring server's name. */
  name: z.string(),
  /** Private tailnet IPv4 address (e.g. inside `100.64.0.0/10`); never a public IP. */
  address: z.ipv4().refine(isPrivateOrTailnetIpv4, {
    message: "must be a private or tailnet IPv4 address (such as 100.64.0.0/10), never a public IP",
  }),
  /** Optional MagicDNS host name (e.g. `shop-app.tailnet.ts.net`). */
  dnsName: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i, {
      message: "must be a valid MagicDNS hostname",
    })
    .max(253)
    .optional(),
  /**
   * True once OpsCrew's host-side `network-filter` on `tailscale0` has been applied for this
   * node's tailnet address. Services are published on the tailnet address only while true.
   */
  filtered: z.boolean().optional(),
});
export type MeshNode = z.output<typeof MeshNodeSchema>;

/** Non-secret record of the exact ACL rules, tag owners, and groups OpsCrew last wrote to the tailnet policy. */
export const MeshAppliedPolicySchema = z.strictObject({
  groups: z.record(z.string(), z.array(z.string())).optional(),
  tagOwners: z.record(z.string(), z.array(z.string())),
  acls: z.array(
    z.strictObject({
      action: z.literal("accept"),
      src: z.array(z.string()),
      dst: z.array(z.string()),
    }),
  ),
});
export type MeshAppliedPolicy = z.output<typeof MeshAppliedPolicySchema>;

export { MeshControlUrlSchema, MeshTagSchema, TAILSCALE_INTERFACE };

/**
 * Optional Tailscale or self-hosted Headscale mesh backend (`network.mesh`, Feature 056 / #82).
 * Can run as a standalone mesh (no WireGuard `range`/`members`) or alongside an existing WireGuard
 * network. Never holds auth keys, OAuth secrets, or pre-auth keys.
 */
export const MeshConfigSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("tailscale"),
    /** ACL tags advertised by servers joining the tailnet (e.g. `tag:opscrew-shop`). */
    tags: z.array(MeshTagSchema).min(1).max(16),
    /** Optional operator device tag allowed to reach servers over SSH and dashboards. */
    operatorTag: MeshTagSchema.optional(),
    /** Whether servers accept Tailscale MagicDNS (default false to keep host DNS untouched). */
    acceptDns: z.boolean().default(false),
    /** Joined servers and their private tailnet addresses (populated on join). */
    nodes: z.array(MeshNodeSchema).default(() => []),
    /** Exact ACL section OpsCrew last wrote, so future updates/removals replace only OpsCrew's own entries. */
    appliedPolicy: MeshAppliedPolicySchema.optional(),
  }),
  z.strictObject({
    provider: z.literal("headscale"),
    /** HTTPS URL of the user's self-hosted Headscale coordination server (no embedded login). */
    controlUrl: MeshControlUrlSchema,
    /** ACL tags advertised by servers joining the Headscale tailnet. */
    tags: z.array(MeshTagSchema).min(1).max(16),
    /** Optional operator device tag allowed to reach servers over SSH and dashboards. */
    operatorTag: MeshTagSchema.optional(),
    /** Whether servers accept Headscale MagicDNS (default false). */
    acceptDns: z.boolean().default(false),
    /** Joined servers and their private tailnet addresses (populated on join). */
    nodes: z.array(MeshNodeSchema).default(() => []),
    /** Exact ACL section OpsCrew last wrote, so future updates/removals replace only OpsCrew's own entries. */
    appliedPolicy: MeshAppliedPolicySchema.optional(),
  }),
]);
export type MeshConfig = z.output<typeof MeshConfigSchema>;

/**
 * `plan.network`: either OpsCrew's WireGuard network (a `/24` `range` and `members` with public
 * keys), a standalone Tailscale or self-hosted Headscale mesh (`mesh` with no WireGuard `range` or
 * `members`), or both together (when a mesh is added to an existing WireGuard network). Every
 * private key and auth key stays out of git, plans, logs, and Terraform state.
 */
export const NetworkSchema = z.strictObject({
  /** A `/24` inside 10.200.0.0/13, such as `10.200.4.0/24`. Required for WireGuard; omitted in mesh-only mode. */
  range: z
    .cidrv4()
    .refine(isNetworkRange, {
      message:
        "must be a /24 network inside 10.200.0.0/13 with its last number 0, such as 10.200.4.0/24",
    })
    .optional(),
  /**
   * WireGuard server members: `app` and each extra server (and an outside monitoring server).
   * Empty in mesh-only mode (`mesh` without WireGuard).
   */
  members: z
    .array(
      z.strictObject({
        /** `app`, an extra server's name, or the outside member's (`owner.server`). */
        name: z.string(),
        address: z.ipv4(),
        /** The UDP port it listens on; it names the interface ({@link networkInterface}). */
        port: z.int().min(FIRST_PORT).max(65535),
        publicKey: WireGuardKeySchema,
      }),
    )
    .default(() => []),
  /** The user's WireGuard devices on the network. */
  devices: z
    .array(
      z.strictObject({
        name: DeviceNameSchema,
        address: z.ipv4(),
        publicKey: WireGuardKeySchema,
        addedAt: IsoDateTimeSchema,
      }),
    )
    .default(() => []),
  /**
   * What a device may open: a database or cache, with a login of its own, or an admin page
   * (`adminPorts`, whose name `service` is, `access: admin`), without one.
   */
  grants: z
    .array(
      z.strictObject({
        device: DeviceNameSchema,
        service: ComponentNameSchema,
        access: z.enum(["read-only", "full", "admin"]),
      }),
    )
    .default(() => []),
  /** `false` once `opscrew secure --close-public-ssh` closed SSH everywhere but the network. */
  publicSsh: z.boolean().default(true),
  /**
   * While public SSH is closed: the allow-list `security.sshAllowedCidrs` held before it closed,
   * which `opscrew secure --open-public-ssh` restores.
   */
  publicSshAllowedCidrs: z.array(z.union([z.cidrv4(), z.cidrv6()])).optional(),
  /** Optional Tailscale or self-hosted Headscale mesh backend beside or instead of WireGuard (056). */
  mesh: MeshConfigSchema.optional(),
});

/**
 * `plan.move`: a service moving between the app's servers, resumable. `copy`: `dump` copies
 * Postgres's data, `empty` starts Valkey, Redis or Dragonfly empty.
 */
export const MoveSchema = z.strictObject({
  service: ComponentNameSchema,
  /** `app` or an extra server's name. */
  from: z.string(),
  /** `app` or an extra server's name. */
  to: z.string(),
  /** The last completed step. */
  step: z.enum(["started", "deployed", "switched"]),
  copy: z.enum(["dump", "empty"]),
  /** The data's size, measured at the start of the window. */
  sizeBytes: z.int().nonnegative().optional(),
});

/**
 * `deployment.replicas.<db>` (057): a standby that streams, recorded by provision. `major` is the
 * PostgreSQL major it was built on; `fencedAt` is set once a promotion stopped it as the old
 * primary, until a rebuild makes it a standby again.
 */
export const ReplicaRecordSchema = z.strictObject({
  /** `app` or an extra server's name. */
  server: z.string(),
  major: z.int().positive(),
  fencedAt: IsoDateTimeSchema.optional(),
});
export type ReplicaRecord = z.output<typeof ReplicaRecordSchema>;

/** The private network, with its defaults filled in. */
export type Network = z.output<typeof NetworkSchema>;
/** A server on the private network, with its address, port and public key. */
export type NetworkMember = Network["members"][number];
/** A service's move between the app's servers. */
export type Move = z.output<typeof MoveSchema>;

/** The service kinds a device can be granted its own login to. */
export const GRANTABLE_KINDS = [
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "valkey",
  "redis",
  "dragonfly",
] as const satisfies readonly SelfHostedServiceKind[];

const GRANTABLE: ReadonlySet<string> = new Set(GRANTABLE_KINDS);

/**
 * The server a service of the plan runs on: {@link APP_SERVER} or an extra server's name.
 * @throws Error when the plan has no service of that name.
 */
export function serverOfService(
  plan: { readonly services: readonly PlanService[] },
  serviceName: string,
): string {
  const service = plan.services.find((s) => s.name === serviceName);
  if (service === undefined) throw new Error(`The plan has no service named "${serviceName}".`);
  return service.server ?? APP_SERVER;
}

/** The enabled services placed on a server ({@link APP_SERVER} or an extra server's name). */
export function servicesOn(
  plan: { readonly services: readonly PlanService[] },
  server: string,
): PlanService[] {
  return plan.services.filter((s) => s.enabled && (s.server ?? APP_SERVER) === server);
}

/**
 * The enabled PostgreSQL services whose standby (`replica`, 057) runs on a server
 * ({@link APP_SERVER} or an extra server's name).
 */
export function replicasOn(
  plan: { readonly services: readonly PlanService[] },
  server: string,
): PlanService[] {
  return plan.services.filter(
    (s) => s.enabled && s.kind === "postgres" && s.replica?.server === server,
  );
}

/**
 * Every server running a copy of the web process: always {@link APP_SERVER}, followed by any extra
 * copy servers in `plan.app.servers` (033).
 */
export function webServers(plan: {
  readonly app: { readonly servers?: readonly string[] | undefined };
}): string[] {
  return [APP_SERVER, ...(plan.app.servers ?? [])];
}

/**
 * Every server running a copy of `worker`: always {@link APP_SERVER}, followed by any extra copy
 * servers in `worker.servers` (033).
 */
export function workerServers(worker: {
  readonly servers?: readonly string[] | undefined;
}): string[] {
  return [APP_SERVER, ...(worker.servers ?? [])];
}

/** What {@link appCopies} reads of a plan. */
export interface AppCopyFields {
  readonly app: { readonly servers?: readonly string[] | undefined };
  readonly processes?:
    | {
        readonly workers?:
          | readonly {
              readonly name: string;
              readonly enabled?: boolean | undefined;
              readonly servers?: readonly string[] | undefined;
            }[]
          | undefined;
      }
    | undefined;
  readonly scaling?:
    | {
        readonly autoscale?:
          | {
              readonly poolMode?: string | undefined;
              readonly statelessCopies: readonly string[];
            }
          | undefined;
        readonly workerAutoscale?:
          | {
              readonly poolMode?: string | undefined;
              readonly workers: readonly {
                readonly worker: string;
                readonly copies: readonly string[];
              }[];
            }
          | undefined;
      }
    | undefined;
}

/** A server beside `app` that runs copies of the app (033, 100). */
export interface AppCopy {
  server: string;
  /** What it runs, as Compose names it: `app` for a web copy, or a worker's name. */
  services: string[];
  /**
   * True for a server the pool creates and deletes (`poolMode: "on-demand"`), which is not in
   * `servers`; false for one that is always there.
   */
  created: boolean;
}

/**
 * Every server beside {@link APP_SERVER} that may run a copy of the app: the kept ones
 * (`app.servers` and each worker's `servers`), then the ones the pool creates. Web copies come
 * first, then worker copies, as the plan lists them. A command that stops, starts, moves or
 * restores the app reads its copies here (ADR 0042, amendment of 2026-12-23, point 12).
 */
export function appCopies(plan: AppCopyFields): AppCopy[] {
  const copies = new Map<string, AppCopy>();
  const add = (server: string, service: string, created: boolean) => {
    if (server === APP_SERVER) return;
    const known = copies.get(server);
    if (known === undefined) copies.set(server, { server, services: [service], created });
    else if (!known.services.includes(service)) known.services.push(service);
  };
  for (const server of plan.app.servers ?? []) add(server, APP_SERVER, false);
  for (const worker of plan.processes?.workers ?? []) {
    if (worker.enabled === false) continue;
    for (const server of worker.servers ?? []) add(server, worker.name, false);
  }
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  if (autoscale?.poolMode === "on-demand") {
    for (const server of autoscale.statelessCopies) add(server, APP_SERVER, true);
  }
  if (workerAutoscale?.poolMode === "on-demand") {
    for (const { worker, copies: servers } of workerAutoscale.workers) {
      for (const server of servers) add(server, worker, true);
    }
  }
  return [...copies.values()];
}

/** The copies on servers the pool creates and deletes ({@link appCopies}). */
export function createdCopies(plan: AppCopyFields): AppCopy[] {
  return appCopies(plan).filter((copy) => copy.created);
}

/** The servers that may run `service` (`app`, or a worker's name): `app`, then its other copies'. */
export function serversRunning(plan: AppCopyFields, service: string): string[] {
  return [
    APP_SERVER,
    ...appCopies(plan)
      .filter((copy) => copy.services.includes(service))
      .map((copy) => copy.server),
  ];
}

/**
 * The servers of `servers[]` that run a copy of the web process or an enabled worker, web copies
 * first (033): those the deploy workflow reaches. The pool's are not among them; whoever stops,
 * moves or restores the app reads {@link appCopies}.
 */
export function appCopyServers(plan: AppCopyFields): string[] {
  return appCopies(plan)
    .filter((copy) => !copy.created)
    .map((copy) => copy.server);
}

/** True when at least one server beside `app` may run a copy of the app, kept or created. */
export function hasRemoteAppCopies(plan: AppCopyFields): boolean {
  return appCopies(plan).length > 0;
}

/** A network member's WireGuard interface on its server: `wg-opscrew<port - 51820>`. */
export function networkInterface(member: { port: number }): string {
  return `wg-opscrew${member.port - FIRST_PORT}`;
}

/** True when `network` uses Tailscale/Headscale only (no WireGuard members). */
export function isMeshOnlyNetwork(network: Pick<Network, "members" | "mesh"> | undefined): boolean {
  return network?.mesh !== undefined && network.members.length === 0;
}

/**
 * True when `server`'s private address is safe to publish Docker ports on: always true outside
 * mesh-only mode (WireGuard installs its own `network-filter`), and in mesh-only mode ONLY once
 * OpsCrew's `network-filter` host plan on `tailscale0` has been applied (`node.filtered === true`).
 */
export function isMeshNodeFiltered(
  network: Pick<Network, "members" | "mesh"> | undefined,
  server: string,
): boolean {
  if (!isMeshOnlyNetwork(network)) return true;
  return network?.mesh?.nodes.find((n) => n.name === server)?.filtered === true;
}

/**
 * The private IPv4 address of `server` (`app`, an extra server, or an outside monitoring server)
 * on `network`: its WireGuard member address when present, else its Tailscale/Headscale tailnet
 * address (`network.mesh.nodes`), or `undefined` when absent.
 */
export function networkMemberAddress(
  network: Pick<Network, "members" | "mesh"> | undefined,
  server: string,
): string | undefined {
  return (
    network?.members.find((m) => m.name === server)?.address ??
    network?.mesh?.nodes.find((n) => n.name === server)?.address
  );
}

/**
 * The private network interface SSH stays open on when public SSH is closed: `tailscale0` when
 * `network.mesh` (Tailscale or Headscale) is configured, else the member's WireGuard interface.
 */
export function networkSshInterface(
  network: Pick<Network, "mesh"> | undefined,
  member?: { port: number },
): string {
  if (network?.mesh !== undefined) return TAILSCALE_INTERFACE;
  if (member === undefined) {
    throw new Error("A WireGuard member is required when network.mesh is not configured.");
  }
  return networkInterface(member);
}

/** What {@link checkPlacement} reads of a plan. */
interface PlacementFields extends StorageServerFields {
  app: {
    name?: string | undefined;
    healthPath?: string | undefined;
    servers?: readonly string[] | undefined;
  };
  target: { provider: string; shares?: unknown; home?: unknown };
  dns?:
    | {
        provider: string;
        domain?: string | undefined;
        zone?: string | undefined;
        proxied?: boolean | undefined;
      }
    | undefined;
  security?: { httpAllowedFrom?: "edge" | "any" | undefined; basicAuth?: unknown } | undefined;
  services: readonly PlanService[];
  processes?:
    | {
        workers?: readonly {
          name: string;
          enabled?: boolean;
          servers?: readonly string[] | undefined;
        }[];
      }
    | undefined;
  storage?:
    | {
        sqlite?: unknown;
        files?: unknown;
        volumes?: readonly StorageVolume[] | undefined;
        objectStorage?: { provider: string } | undefined;
      }
    | undefined;
  scaling?:
    | {
        loadBalancer?:
          | {
              kind: "edge" | "provider";
              size?: string | undefined;
              healthCheckIntervalSeconds?: number | undefined;
            }
          | undefined;
        canary?: { enabled?: boolean | undefined } | undefined;
        crashLoopRollback?: { app: string; environment: string } | undefined;
        autoscale?:
          | {
              app: string;
              environment: string;
              poolMode?: string;
              billing?: string;
              statelessCopies: readonly string[];
              maxCopies?: number;
              triggers: readonly { metric: string }[];
            }
          | undefined;
      }
    | undefined;
  environment?: { name?: string | undefined; previews?: unknown } | undefined;
  infra?: { engine?: string | undefined; stateEncryption?: boolean | undefined } | undefined;
  network?: Network;
  move?: Move;
  retarget?: unknown;
  deployment?: { replicas?: Readonly<Record<string, ReplicaRecord>> | undefined };
  observability?: { monitoring?: MonitoringSettings | undefined } | undefined;
  adminPorts?: readonly AdminPort[] | undefined;
}

/** How a refusal names a target that cannot run extra servers or a non-web app. */
const TARGET_NAMES: Record<string, string> = {
  portainer: "a Portainer target",
  localhost: "the localhost target",
  "cloudflare-workers": "Cloudflare hosting",
  "github-pages": "GitHub Pages",
  hosting: "a hosting account",
  kubernetes: "a Kubernetes target",
};

/** Human-readable name for a non-single-server target provider, used in schema refusal messages. */
export function targetName(provider: string): string {
  return TARGET_NAMES[provider] ?? provider;
}

/**
 * The plan's rules across `servers`, `services[].server`, `network` and `move`: extra servers and
 * the network only on a cloud or own target, every server named once and running a service (but the
 * monitoring server), the network holding every server (and a shared monitoring server, the outside
 * member) with its address, devices and grants that fit, and a move between two servers of the
 * plan.
 */
export function checkPlacement(plan: PlacementFields, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const { services, network, move } = plan;
  const servers = plan.servers ?? [];
  if (!onOneServer(plan.target.provider)) {
    const target = TARGET_NAMES[plan.target.provider] ?? plan.target.provider;
    const choose = `a cloud server or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])})`;
    if (servers.length > 0) {
      issue(
        ["servers"],
        `is refused with ${target}: extra servers run on ${choose}; remove servers, or choose such a target`,
      );
    }
    if (network !== undefined) {
      issue(
        ["network"],
        `is refused with ${target}: the private network links ${choose}; remove network, or choose such a target`,
      );
    }
  }
  const names = servers.map((server) => server.name);
  const named = new Set<string>();
  for (const [i, { name }] of servers.entries()) {
    if (named.has(name)) {
      issue(
        ["servers", i, "name"],
        `"${name}" is already the name of another server; give each its own`,
      );
    }
    named.add(name);
  }
  for (const [i, service] of services.entries()) {
    if (service.server === undefined || named.has(service.server)) continue;
    const instead =
      names.length > 0 ? `use one of ${names.join(", ")}, or` : "the plan has none, so";
    issue(
      ["services", i, "server"],
      `names no server of the plan: "${service.server}"; ${instead} leave server out to run the service on the app's server`,
    );
  }
  const monitoring = monitoringOf(plan)?.where;
  const monitoringServer = monitoring?.kind === "server" ? monitoring.server : undefined;
  const webCopies = plan.app.servers ?? [];
  const workers = plan.processes?.workers ?? [];
  const isPreview = plan.environment?.previews !== undefined;
  const nonVps = !onOneServer(plan.target.provider);
  const nonVpsTarget = TARGET_NAMES[plan.target.provider] ?? plan.target.provider;
  const vpsChoice = `a cloud server or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])})`;

  if (webCopies.length > 0) {
    if (nonVps) {
      issue(
        ["app", "servers"],
        `is refused with ${nonVpsTarget}: web copies across servers run on ${vpsChoice}; remove app.servers, or choose such a target`,
      );
    }
    if (isPreview) {
      issue(
        ["app", "servers"],
        "is refused in a preview environment: previews run one copy on one server; remove app.servers",
      );
    }
    if (plan.storage?.sqlite !== undefined) {
      issue(
        ["app", "servers"],
        "is refused with storage.sqlite: SQLite lives on one server's disk, so copies would diverge; move to PostgreSQL or MySQL before adding web copies",
      );
    }
    if (plan.storage?.files !== undefined) {
      issue(
        ["app", "servers"],
        "is refused with storage.files: local uploads live on one server's disk; move uploads to S3-compatible object storage before adding web copies",
      );
    }
    if (storageVolumesOf(plan).length > 0) {
      issue(
        ["app", "servers"],
        "is refused with storage.volumes: persistent volumes live on one server's disk; move shared data to S3-compatible object storage or a networked database before adding web copies",
      );
    }
    const seenWeb = new Set<string>();
    for (const [i, server] of webCopies.entries()) {
      if (seenWeb.has(server)) {
        issue(
          ["app", "servers", i],
          `"${server}" is listed more than once; name each web copy server once`,
        );
      }
      seenWeb.add(server);
      if (!named.has(server)) {
        const instead =
          names.length > 0 ? `use one of ${names.join(", ")}, or` : "the plan has none, so";
        issue(
          ["app", "servers", i],
          `names no server of the plan: "${server}"; ${instead} add it to servers[] first`,
        );
      } else if (monitoringServer === server) {
        issue(
          ["app", "servers", i],
          `cannot run on monitoring server "${server}": the monitoring server holds only the monitoring stack; give the web copy its own server`,
        );
      }
    }
  }

  for (const [wi, worker] of workers.entries()) {
    const wServers = worker.servers ?? [];
    if (wServers.length === 0) continue;
    if (nonVps) {
      issue(
        ["processes", "workers", wi, "servers"],
        `is refused with ${nonVpsTarget}: worker copies across servers run on ${vpsChoice}; remove servers, or choose such a target`,
      );
    }
    if (isPreview) {
      issue(
        ["processes", "workers", wi, "servers"],
        "is refused in a preview environment: previews run on one server; remove servers",
      );
    }
    if (plan.storage?.sqlite !== undefined) {
      issue(
        ["processes", "workers", wi, "servers"],
        "is refused with storage.sqlite: SQLite lives on one server's disk, so worker copies on another server cannot reach it; move to PostgreSQL or MySQL before adding worker copies",
      );
    }
    if (plan.storage?.files !== undefined) {
      issue(
        ["processes", "workers", wi, "servers"],
        "is refused with storage.files: local uploads live on one server's disk, so worker copies on another server cannot reach them; move uploads to S3-compatible object storage before adding worker copies",
      );
    }
    if (storageVolumesOf(plan).length > 0) {
      issue(
        ["processes", "workers", wi, "servers"],
        "is refused with storage.volumes: persistent volumes live on one server's disk, so worker copies on another server cannot reach them; move shared data to S3-compatible object storage or a networked database before adding worker copies",
      );
    }
    for (const [si, server] of wServers.entries()) {
      if (!named.has(server)) {
        const instead =
          names.length > 0 ? `use one of ${names.join(", ")}, or` : "the plan has none, so";
        issue(
          ["processes", "workers", wi, "servers", si],
          `names no server of the plan: "${server}"; ${instead} add it to servers[] first`,
        );
      } else if (monitoringServer === server) {
        issue(
          ["processes", "workers", wi, "servers", si],
          `cannot run on monitoring server "${server}": the monitoring server holds only the monitoring stack; give the worker copy its own server`,
        );
      }
    }
  }

  if (plan.scaling !== undefined) {
    if (nonVps && !isSwarmAutoscaleOnly(plan)) {
      issue(
        ["scaling"],
        `is refused with ${nonVpsTarget}: scaling across servers runs on ${vpsChoice}; remove scaling, or choose such a target`,
      );
    }
    if (isPreview) {
      issue(
        ["scaling"],
        "is refused in a preview environment: previews run on one server; remove scaling",
      );
    }
    const crashLoop = plan.scaling.crashLoopRollback;
    if (crashLoop !== undefined) {
      if (plan.target.provider === "own" && plan.target.shares !== undefined) {
        issue(
          ["scaling", "crashLoopRollback"],
          "is refused on a shared server (target.shares): Docker access reaches every container on the host; remove scaling.crashLoopRollback or use a dedicated server",
        );
      }
      if (plan.app.name !== undefined && crashLoop.app !== plan.app.name) {
        issue(
          ["scaling", "crashLoopRollback", "app"],
          `must match plan.app.name ("${plan.app.name}")`,
        );
      }
      const planEnv = plan.environment?.name ?? "prod";
      if (crashLoop.environment !== planEnv) {
        issue(
          ["scaling", "crashLoopRollback", "environment"],
          `must match the plan's environment ("${planEnv}")`,
        );
      }
    }
    const autoscale = plan.scaling.autoscale;
    if (autoscale !== undefined) {
      if (plan.target.provider === "own" && plan.target.shares !== undefined) {
        issue(
          ["scaling", "autoscale"],
          "is refused on a shared server (target.shares): Docker access reaches every container on the host; remove scaling.autoscale or use a dedicated server",
        );
      }
      if (plan.target.provider === "own" && plan.target.home !== undefined) {
        issue(
          ["scaling", "autoscale"],
          "is refused on a home server (target.home): home hosting supports one server only; remove scaling.autoscale",
        );
      }
      if (plan.app.name !== undefined && autoscale.app !== plan.app.name) {
        issue(["scaling", "autoscale", "app"], `must match plan.app.name ("${plan.app.name}")`);
      }
      const planEnv = plan.environment?.name ?? "prod";
      if (autoscale.environment !== planEnv) {
        issue(
          ["scaling", "autoscale", "environment"],
          `must match the plan's environment ("${planEnv}")`,
        );
      }
      if (plan.storage?.sqlite !== undefined) {
        issue(
          ["scaling", "autoscale", "statelessCopies"],
          "cannot autoscale an app with local SQLite storage",
        );
      }
      if (plan.storage?.files !== undefined) {
        issue(
          ["scaling", "autoscale", "statelessCopies"],
          "cannot autoscale an app with a local kept folder (storage.files)",
        );
      }
      if (storageVolumesOf(plan).length > 0) {
        issue(
          ["scaling", "autoscale", "statelessCopies"],
          "cannot autoscale an app with local persistent volumes (storage.volumes)",
        );
      }
      const autoscaleLbKind = plan.scaling.loadBalancer?.kind;
      if (autoscaleLbKind !== undefined && autoscaleLbKind !== "edge") {
        if (autoscaleLbKind === "provider") {
          if (autoscale.poolMode === "on-demand") {
            issue(
              ["scaling", "autoscale"],
              'servers on demand (poolMode: "on-demand") are refused with scaling.loadBalancer.kind "provider": created servers live in a project of their own that the provider\'s balancer can\'t reach; use poolMode: "kept" or scaling.loadBalancer.kind "edge"',
            );
          } else {
            if (
              autoscale.maxCopies !== undefined &&
              autoscale.maxCopies !== 1 + autoscale.statelessCopies.length
            ) {
              issue(
                ["scaling", "autoscale", "maxCopies"],
                `behind a provider load balancer, maxCopies (${autoscale.maxCopies}) must equal 1 + statelessCopies.length (${1 + autoscale.statelessCopies.length}): each kept copy's 10-minute fail-open self-start timer acts independently when server "app" is unreachable, so a lower maxCopies could be exceeded`,
              );
            }
            const hp = plan.app.healthPath;
            if (hp !== undefined && !/^\/[A-Za-z0-9._~/-]*$/.test(hp)) {
              issue(
                ["app", "healthPath"],
                `behind a provider load balancer with autoscaling, app.healthPath ("${hp}") may contain only a leading "/" and [A-Za-z0-9._~/-] (no "?", "%", quotes, or spaces), because it is written into the health-check gate and each kept copy's systemd self-start unit`,
              );
            }
          }
        } else {
          issue(
            ["scaling", "autoscale"],
            `autoscaling only supports scaling.loadBalancer.kind "edge" or "provider" (not "${autoscaleLbKind}")`,
          );
        }
      }
      const webCopies = new Set(plan.app.servers ?? []);
      const persistentServers = new Set((plan.servers ?? []).map((s) => s.name));
      if (autoscale.poolMode === "on-demand") {
        if (autoscale.billing !== "per-copy") {
          issue(
            ["scaling", "autoscale", "billing"],
            'on-demand pools must use billing: "per-copy" (hourly cloud billing)',
          );
        }
        for (const server of autoscale.statelessCopies) {
          if (persistentServers.has(server)) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" is already in servers: the pool creates and deletes its own servers; give this copy a name servers doesn't have`,
            );
          }
          const hostedServices = servicesOn(plan, server);
          if (hostedServices.length > 0) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" hosts stateful service(s) (${hostedServices.map((s) => s.name).join(", ")}) and cannot be managed as a stateless copy`,
            );
          }
          const hostedReplicas = replicasOn(plan, server);
          if (hostedReplicas.length > 0) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" hosts database replica(s) (${hostedReplicas.map((r) => r.name).join(", ")}) and cannot be managed as a stateless copy`,
            );
          }
        }
      } else {
        for (const server of autoscale.statelessCopies) {
          if (!webCopies.has(server)) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" is not declared in app.servers (${[...webCopies].join(", ") || "none"})`,
            );
            continue;
          }
          const hostedServices = servicesOn(plan, server);
          if (hostedServices.length > 0) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" hosts stateful service(s) (${hostedServices.map((s) => s.name).join(", ")}) and cannot be managed as a stateless copy`,
            );
          }
          const hostedReplicas = replicasOn(plan, server);
          if (hostedReplicas.length > 0) {
            issue(
              ["scaling", "autoscale", "statelessCopies"],
              `"${server}" hosts database replica(s) (${hostedReplicas.map((r) => r.name).join(", ")}) and cannot be managed as a stateless copy`,
            );
          }
        }
      }
    }
    const lb = plan.scaling.loadBalancer;
    const lbKind = lb?.kind;
    if (!nonVps && !isPreview && lbKind === "edge") {
      if (lb?.size !== undefined) {
        issue(
          ["scaling", "loadBalancer", "size"],
          'is refused with kind "edge": the front-server edge balancer has no managed size; remove size or choose kind "provider"',
        );
      }
    } else if (!nonVps && !isPreview && lbKind === "provider") {
      const supported = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined).map(
        (d) => d.id,
      );
      const currentDecl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
      if (currentDecl?.loadBalancer === undefined) {
        const list = supported.length > 0 ? orText(supported) : "none";
        issue(
          ["scaling", "loadBalancer", "kind"],
          `is "provider", but "${plan.target.provider}" has no managed cloud load balancer in OpsCrew; providers that support one are ${list}, or use kind "edge" (zero extra cost)`,
        );
      } else {
        const cap = currentDecl.loadBalancer;
        if (!plan.dns?.domain) {
          issue(
            ["scaling", "loadBalancer", "kind"],
            'is "provider", which terminates TLS with a Cloudflare Origin CA certificate behind Cloudflare\'s proxy and requires dns.domain; set a domain on Cloudflare or use kind "edge"',
          );
        } else if (plan.dns.provider !== "cloudflare" || plan.dns.proxied !== true) {
          issue(
            ["scaling", "loadBalancer", "kind"],
            'is "provider", which requires dns.provider "cloudflare" with dns.proxied: true so the load balancer terminates TLS with Cloudflare\'s origin certificate behind Cloudflare\'s proxy; enable Cloudflare proxy or use kind "edge"',
          );
        }
        if (
          plan.scaling.canary?.enabled === true &&
          cap.checkPort === "own" &&
          !CANARY_BALANCER_HEALTH_PATH.test(plan.app.healthPath ?? "/health")
        ) {
          issue(
            ["app", "healthPath"],
            `must be a path of its own, such as /health, with scaling.canary.enabled and a managed load balancer on "${plan.target.provider}": OpsCrew takes a server out of the load by that path before it changes what answers there; give the app a health route without a query, or use scaling.loadBalancer.kind "edge"`,
          );
        }
        if (plan.security?.basicAuth !== undefined) {
          issue(
            ["security", "basicAuth"],
            'is refused with scaling.loadBalancer.kind "provider": a managed cloud load balancer forwards directly to each server\'s app-proxy:18090 and skips the front server\'s reverse proxy that enforces HTTP Basic Auth, so basicAuth would be silently bypassed; remove security.basicAuth, use security.cloudflareAccess instead, or use scaling.loadBalancer.kind "edge"',
          );
        }
        if (cap.sourceFiltering === false && plan.security?.httpAllowedFrom !== "any") {
          const filtering = CLOUD_PROVIDER_DECLARATIONS.filter(
            (d) => d.loadBalancer?.sourceFiltering === true,
          ).map((d) => d.id);
          const filteringHint =
            filtering.length > 0
              ? `use a provider whose managed load balancer supports source filtering (${orText(filtering)}), `
              : "";
          issue(
            ["security", "httpAllowedFrom"],
            `must be "any" with a managed load balancer on "${plan.target.provider}": ${plan.target.provider}'s load balancer cannot filter public source IP addresses, so its public address can be reached directly around Cloudflare (bypassing Cloudflare's proxy and WAF); set security.httpAllowedFrom to "any" explicitly to accept this, ${filteringHint}or use scaling.loadBalancer.kind "edge"`,
          );
        }
        if (cap.certificate === "state") {
          const why = `with a managed load balancer on "${plan.target.provider}": the key of its certificate is kept in the infrastructure state there, and only OpenTofu encrypts that`;
          if (plan.infra?.engine === "terraform") {
            issue(
              ["infra", "engine"],
              `must be "tofu" ${why}; set infra.engine to "tofu", or use scaling.loadBalancer.kind "edge"`,
            );
          }
          if (plan.infra?.stateEncryption === false) {
            issue(
              ["infra", "stateEncryption"],
              `must be true ${why}; remove it, or use scaling.loadBalancer.kind "edge"`,
            );
          }
        }
        const healthPath = plan.app.healthPath;
        if (cap.checkPort === "traffic" && healthPath !== undefined) {
          if (`${healthPath}/`.startsWith(`${BALANCER_CHECK_PATH}/`)) {
            issue(
              ["app", "healthPath"],
              `is a path OpsCrew keeps for the load balancer's own check on "${plan.target.provider}", so the app never gets a request for it; give the app's health check another path`,
            );
          } else if (
            plan.scaling.autoscale === undefined &&
            !/^\/[A-Za-z0-9._~/-]*$/.test(healthPath)
          ) {
            issue(
              ["app", "healthPath"],
              `can hold only letters, digits and . _ ~ / - with a managed load balancer on "${plan.target.provider}", whose check OpsCrew answers for the app; use a path without a query`,
            );
          }
        }
        if (lb?.size !== undefined && !cap.sizes.includes(lb.size)) {
          const valid = cap.sizes.join(", ");
          issue(
            ["scaling", "loadBalancer", "size"],
            `is "${lb.size}", which "${plan.target.provider}" does not offer; valid sizes are ${valid} (default "${cap.defaultSize}")`,
          );
        }
        if (
          lb?.healthCheckIntervalSeconds !== undefined &&
          lb.healthCheckIntervalSeconds < cap.minHealthIntervalSeconds
        ) {
          issue(
            ["scaling", "loadBalancer", "healthCheckIntervalSeconds"],
            `is ${lb.healthCheckIntervalSeconds}, below "${plan.target.provider}"'s minimum of ${cap.minHealthIntervalSeconds} seconds`,
          );
        }
        for (const webCopy of plan.app.servers ?? []) {
          const entry = servers.find((s) => s.name === webCopy);
          const copyProvider = entry?.target?.provider;
          if (copyProvider !== undefined && copyProvider !== plan.target.provider) {
            issue(
              ["scaling", "loadBalancer", "kind"],
              `is "provider", which only balances servers on "${plan.target.provider}", but web copy "${webCopy}" is on "${copyProvider}"; keep all web copies on "${plan.target.provider}" or use kind "edge" for cross-provider load balancing`,
            );
          }
        }
      }
    }
  }

  const copyServers = new Set(appCopyServers(plan));
  for (const [i, { name, storage }] of servers.entries()) {
    if (
      storage !== undefined ||
      servicesOn(plan, name).length > 0 ||
      replicasOn(plan, name).length > 0 ||
      copyServers.has(name) ||
      move?.from === name
    ) {
      continue;
    }
    // The monitoring server holds only the monitoring stack.
    if (monitoringServer === name) continue;
    issue(
      ["servers", i],
      `runs no enabled service: place a service on ${name} (services[].server), add it to app.servers or a worker's servers, or remove the server (it is deleted at the next provision, after your approval)`,
    );
  }
  checkReplicas(plan, names, issue);
  checkStorageServer(plan, ctx);
  if (network !== undefined) checkNetwork(network, plan, names, issue);
  else if (servers.length > 0) {
    issue(
      ["network"],
      "is required with extra servers: the private network links them to the app's server; run opscrew design to add it",
    );
  }
  if (move !== undefined) {
    const serviceNames = services.map((service) => service.name);
    if (!serviceNames.includes(move.service)) {
      issue(
        ["move", "service"],
        `names no service of the plan: "${move.service}"; use one of ${serviceNames.join(", ")}`,
      );
    }
    for (const field of ["from", "to"] as const) {
      const server = move[field];
      if (server !== APP_SERVER && !named.has(server)) {
        const others = names.length > 0 ? ` or one of ${names.join(", ")}` : "";
        issue(
          ["move", field],
          `names no server of the plan: "${server}"; use ${APP_SERVER}${others}`,
        );
      }
    }
    if (move.from === move.to) {
      issue(
        ["move", "to"],
        `must differ from move.from ("${move.from}"): a move takes a service to another server`,
      );
    }
  }
}

/**
 * Each service's standby (057): on a target with extra servers, on a server of the plan that is
 * on the network and is not the primary's (the app's server only after a promotion), never during
 * a move of that service or a retarget (but for a fenced old primary), and matching what
 * `deployment.replicas` recorded.
 */
function checkReplicas(
  plan: PlacementFields,
  names: readonly string[],
  issue: (path: (string | number)[], message: string) => void,
): void {
  for (const [i, service] of plan.services.entries()) {
    const replica = service.replica;
    if (replica === undefined || service.kind !== "postgres") continue;
    const at = ["services", i, "replica"];
    if (!onOneServer(plan.target.provider)) {
      const target = TARGET_NAMES[plan.target.provider] ?? plan.target.provider;
      issue(
        at,
        `is refused with ${target}: a standby runs on a second server, which only a cloud server or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])}) can have; remove replica, or choose such a target`,
      );
      continue;
    }
    const primary = service.server ?? APP_SERVER;
    const record = plan.deployment?.replicas?.[service.name];
    if (replica.server === primary) {
      issue(
        [...at, "server"],
        `is the primary's own server ("${primary}"): a standby on it fails with the primary; choose another server of servers[]`,
      );
    } else if (replica.server !== APP_SERVER && !names.includes(replica.server)) {
      const instead = names.length > 0 ? `use one of ${names.join(", ")}, or ` : "";
      issue(
        [...at, "server"],
        `names no server of the plan: "${replica.server}"; ${instead}add it to servers[] first`,
      );
    } else if (
      !plan.network?.members.some((member) => member.name === replica.server) &&
      !plan.network?.mesh?.nodes.some((node) => node.name === replica.server)
    ) {
      issue(
        [...at, "server"],
        `is not on the private network: network has no member "${replica.server}"; run opscrew design to add it`,
      );
    } else if (
      record !== undefined &&
      record.fencedAt === undefined &&
      record.server !== replica.server
    ) {
      issue(
        [...at, "server"],
        `is "${replica.server}", but the standby recorded in deployment.replicas.${service.name} runs on "${record.server}": remove the replica first (remove replica and run opscrew provision), then add the new one`,
      );
    } else if (replica.server === APP_SERVER && !promotedOffApp(record)) {
      // The app's server holds the standby only once a promotion moved the primary off it.
      issue(
        [...at, "server"],
        `is the app's server, which holds ${service.name}'s standby only after opscrew db promote moved the primary off it (deployment.replicas.${service.name} then names the app's server): add a server to servers[] for the standby and name it here`,
      );
    }
    if (plan.move?.service === service.name) {
      issue(
        at,
        `is refused while ${service.name} moves to another server (move): remove replica and run opscrew provision before moving ${service.name}, then add a new replica once the move finished`,
      );
    }
    // A retarget may take the app's server away from the old primary a promotion stopped there.
    if (plan.retarget !== undefined && record?.fencedAt === undefined) {
      issue(
        at,
        `is refused while the app moves to another target (retarget): remove replica and run opscrew provision before opscrew retarget, then add a new replica once the move finished. Only the old primary a promotion stopped (fencedAt in deployment.replicas.${service.name}) may stay during a retarget`,
      );
    }
  }
  for (const [name, record] of Object.entries(plan.deployment?.replicas ?? {})) {
    const i = plan.services.findIndex((s) => s.name === name);
    const service = plan.services[i];
    if (service === undefined || String(record.major) === service.version.split(".")[0]) continue;
    issue(
      ["services", i, "version"],
      `is "${service.version}", but the standby (deployment.replicas.${name}) was built on PostgreSQL ${record.major}, and a standby needs its primary's major version: remove replica, run opscrew provision, upgrade, then add a new replica`,
    );
  }
}

/**
 * True when `record` shows a promotion moved the primary off the app's server: the old primary
 * there, fenced, or copied again as the standby on the app's server.
 */
function promotedOffApp(record: ReplicaRecord | undefined): boolean {
  return record !== undefined && (record.fencedAt !== undefined || record.server === APP_SERVER);
}

/** The network's members, addresses, devices and grants. */
function checkNetwork(
  network: Network,
  plan: PlacementFields,
  servers: readonly string[],
  issue: (path: (string | number)[], message: string) => void,
): void {
  const expected = [APP_SERVER, ...servers];
  const everyServer = servers.length > 0 ? `${APP_SERVER} and ${servers.join(", ")}` : APP_SERVER;

  // Validate mesh nodes when a Tailscale/Headscale mesh is configured.
  if (network.mesh !== undefined) {
    const seenNodes = new Set<string>();
    const seenAddrs = new Map<string, string>();
    for (const [i, node] of network.mesh.nodes.entries()) {
      const outside = monitoringOf(plan)?.where;
      const isOutside =
        outside?.kind === "shared" &&
        node.name === outside.owner.server &&
        node.name !== APP_SERVER &&
        !servers.includes(node.name);
      if (!expected.includes(node.name) && !isOutside) {
        const which =
          servers.length > 0
            ? `"${APP_SERVER}" or the name of one of servers (${servers.join(", ")})`
            : `"${APP_SERVER}": the plan has no extra servers`;
        issue(
          ["network", "mesh", "nodes", i, "name"],
          `names no server of the plan: "${node.name}"; a mesh node is ${which}`,
        );
      } else if (seenNodes.has(node.name)) {
        issue(
          ["network", "mesh", "nodes", i, "name"],
          `"${node.name}" is already listed in network.mesh.nodes; each server appears once`,
        );
      }
      seenNodes.add(node.name);
      const other = seenAddrs.get(node.address);
      if (other !== undefined) {
        issue(
          ["network", "mesh", "nodes", i, "address"],
          `${node.address} is already the tailnet address of ${other}; give each server its own`,
        );
      }
      seenAddrs.set(node.address, node.name);
    }
  }

  // Standalone Tailscale/Headscale mesh mode: no WireGuard range, members, or WireGuard devices.
  if (isMeshOnlyNetwork(network) && network.range === undefined) {
    if (network.devices.length > 0) {
      issue(
        ["network", "devices"],
        "requires a WireGuard network (range and members); in mesh-only mode, join devices through Tailscale or Headscale",
      );
    }
    if (network.grants.length > 0) {
      for (const [i, grant] of network.grants.entries()) {
        issue(
          ["network", "grants", i, "device"],
          `names no WireGuard device of the network: "${grant.device}"; add it with WireGuard (opscrew vpn add ${grant.device})`,
        );
      }
    }
    return;
  }

  if (network.range === undefined) {
    issue(
      ["network", "range"],
      "is required for a WireGuard network: must be a /24 inside 10.200.0.0/13, such as 10.200.4.0/24",
    );
    return;
  }

  const members = new Set<string>();
  for (const [i, member] of network.members.entries()) {
    const { name } = member;
    if (!expected.includes(name) && !isOutsideMember(plan, member)) {
      const which =
        servers.length > 0
          ? `"${APP_SERVER}" or the name of one of servers (${servers.join(", ")})`
          : `"${APP_SERVER}": the plan has no extra servers`;
      issue(
        ["network", "members", i, "name"],
        `names no server of the plan: "${name}"; a member is ${which}`,
      );
    } else if (members.has(name)) {
      issue(
        ["network", "members", i, "name"],
        `"${name}" is already a member; each server is a member once`,
      );
    }
    members.add(name);
  }
  for (const name of expected) {
    if (members.has(name)) continue;
    issue(
      ["network", "members"],
      `has no member "${name}": every server of the app needs one (${everyServer}), with its address and port`,
    );
  }

  const [base = ""] = network.range.split("/");
  const start = ipv4Number(base);
  const prefix = base.slice(0, base.lastIndexOf("."));
  const owners = new Map<string, string>();
  const address = (path: (string | number)[], owner: string, value: string) => {
    const host = ipv4Number(value) - start;
    if (host < 1 || host > 254) {
      issue(
        path,
        `must be inside the network's range ${network.range}, from ${prefix}.1 to ${prefix}.254`,
      );
      return;
    }
    const other = owners.get(value);
    if (other !== undefined) {
      issue(path, `${value} is already the address of ${other}; give each its own`);
    }
    owners.set(value, owner);
  };
  for (const [i, member] of network.members.entries()) {
    address(["network", "members", i, "address"], member.name, member.address);
  }
  const devices = new Set<string>();
  for (const [i, device] of network.devices.entries()) {
    if (devices.has(device.name)) {
      issue(
        ["network", "devices", i, "name"],
        `"${device.name}" is already the name of another device; give each its own`,
      );
    }
    if (expected.includes(device.name) || members.has(device.name)) {
      issue(
        ["network", "devices", i, "name"],
        `"${device.name}" is the name of a server of the app; give the device another name, such as "laptop"`,
      );
    }
    devices.add(device.name);
    address(["network", "devices", i, "address"], device.name, device.address);
  }

  const grantable = plan.services.filter((s) => s.enabled && GRANTABLE.has(s.kind));
  for (const [i, grant] of network.grants.entries()) {
    if (!devices.has(grant.device)) {
      issue(
        ["network", "grants", i, "device"],
        `names no device of the network: "${grant.device}"; add it first (opscrew vpn add ${grant.device})`,
      );
    }
    const service = plan.services.find((s) => s.enabled && s.name === grant.service);
    const page = plan.adminPorts?.some(({ name }) => name === grant.service) === true;
    if (page && grant.access !== "admin") {
      issue(
        ["network", "grants", i, "access"],
        `must be admin: "${grant.service}" is an admin page (adminPorts), which has no login to limit`,
      );
    } else if (!page && grant.access === "admin") {
      issue(
        ["network", "grants", i, "access"],
        `can't be admin: "${grant.service}" is no page in adminPorts; use read-only or full for a database or cache, or for a page you took out, list it again and close it first (opscrew vpn revoke ${grant.device} ${grant.service})`,
      );
      continue;
    }
    if (page) continue;
    if (service === undefined) {
      const instead =
        grantable.length > 0
          ? `grant one of ${grantable.map((s) => s.name).join(", ")}`
          : `the plan has no enabled service of a kind a device can be granted (${orText(GRANTABLE_KINDS)})`;
      issue(
        ["network", "grants", i, "service"],
        `names no enabled service of the plan: "${grant.service}"; ${instead}`,
      );
    } else if (!GRANTABLE.has(service.kind)) {
      issue(
        ["network", "grants", i, "service"],
        `is ${service.name}, a ${service.kind} service, which has no logins to grant: a device can be granted ${orText(GRANTABLE_KINDS)}`,
      );
    }
  }
}
