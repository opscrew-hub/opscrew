import { rename, rm } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { canonicalSshSource, isPublicAddress, MAX_SSH_SOURCES } from "@opscrew/connector-ssh-host";
import {
  currentProjectFile,
  ensureStateDir,
  looksLikePrivateKey,
  OpsCrewError,
  orText,
  type ProjectHomePaths,
  type ProjectPaths,
  readTextIfExists,
  recordedProjectFile,
  stripBom,
  writeFileAtomic,
} from "@opscrew/core";
import {
  APP_SERVER,
  AppKeySchema,
  CloudProviderSchema,
  type DeployTarget,
  DeviceNameSchema,
  EnvironmentNameSchema,
  PortainerWebSchema,
  ServerNameSchema,
} from "@opscrew/plan-schema";
import {
  CLOUD_PROVIDERS,
  CLOUD_TARGET_PROVIDERS,
  ordersInLocation,
  setsUpByHostPlan,
} from "@opscrew/providers";
import { z } from "zod";
import { SharedServerFactsSchema } from "../shares/facts-schema";

/** A server's public addresses. */
export interface ServerAddress {
  ipv4: string;
  ipv6?: string;
}

const AddressSchema = z.strictObject({ ipv4: z.ipv4(), ipv6: z.ipv6().optional() });

/** A DNS name or a single host label; never starts with `-`, so `ssh` cannot read it as an option. */
const HostNameSchema = z
  .string()
  .regex(
    /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/,
  );

/**
 * Absolute path to a private key file: `/…`, `~/…`, `C:\…` or `C:/…` (spaces allowed). Never the
 * key itself ({@link looksLikePrivateKey}), and never something `ssh` could read as an option: a
 * leading `-` is refused.
 */
const KeyPathSchema = z
  .string()
  .refine((path) => !path.startsWith("-"), { message: "must not start with -" })
  .refine((path) => !looksLikePrivateKey(path), {
    message: "must be the path to the key file, never the key itself",
  })
  .regex(/^(?:\/|~\/|[A-Za-z]:[\\/])[^\0\r\n]*$/, {
    message: "must be an absolute path such as ~/.ssh/id_ed25519",
  });

/** The fields of an SSH login with the user's own key (a server they own, a runner machine). */
const SSH_LOGIN = {
  /** IP address or host name the CLI connects to. */
  host: z.union([z.ipv4(), z.ipv6(), HostNameSchema]),
  /** SSH port. */
  port: z.int().min(1).max(65535).default(22),
  /** The admin login: root or a user with passwordless sudo. */
  user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/),
  /** Path to the private key; absent when the SSH agent holds the key. */
  keyPath: KeyPathSchema.optional(),
  /** Use the SSH agent. */
  agent: z.boolean(),
  /**
   * The pinned host key fingerprint the user confirmed, for example `SHA256:` and 43 characters.
   * Absent until the first connection: the interview records the login, provision pins the key.
   */
  hostKey: z
    .string()
    .regex(/^SHA256:[A-Za-z0-9+/]{43}$/)
    .optional(),
};

const KEY_OR_AGENT = {
  path: ["keyPath"],
  message: "is required unless the SSH agent is used",
};

/**
 * An SSH login with the user's own key to a machine of theirs: its address, port, admin user, key
 * file (or the SSH agent) and pinned host key. Never a password or passphrase. Local only.
 */
export const SshLoginSchema = z
  .strictObject(SSH_LOGIN)
  .refine((login) => login.agent || login.keyPath !== undefined, KEY_OR_AGENT);

/** An SSH source as nft prints it (ssh-host's `canonicalSshSource`). */
const SshSourceSchema = z.string().refine((source) => canonicalSshSource(source) === source, {
  message: "must be an IPv4 or IPv6 address or network such as 192.168.1.0/24",
});

/** An address on the home network: never one the internet reaches. */
const LanAddressSchema = z
  .union([z.ipv4(), z.ipv6()])
  .refine((address) => !isPublicAddress(address), { message: "must be a home network address" });

/**
 * What design last found about the home's network (`detectHomeNetwork`, classified): the LAN facts
 * and the classification, never a public address or a hop. Without NAT the server's own address
 * is public, so `lan` is left out.
 */
const HomeNetworkRecordSchema = z.strictObject({
  /** When the network was read. */
  detectedAt: z.iso.datetime(),
  /** The server's address and network on the home network, its interface and the router. */
  lan: z
    .strictObject({
      address: LanAddressSchema,
      network: SshSourceSchema.refine(
        (network) => network.includes("/") && !isPublicAddress(network.split("/")[0] ?? ""),
        { message: "must be the home network, such as 192.168.1.0/24" },
      ),
      interface: z.string().regex(/^[A-Za-z0-9_.@-]{1,15}$/, { message: "must be an interface" }),
      gateway: LanAddressSchema.optional(),
    })
    .optional(),
  /** Whether the server sees a public IPv4 address from outside. */
  ipv4: z.enum(["seen", "none", "unknown"]),
  /** The public IPv4 address is on the server's own interface. */
  noNat: z.boolean(),
  /** A sign the connection may have no public IPv4 address of its own. */
  warning: z.enum(["cgnat-hop", "private-hop", "cgnat-interface"]).optional(),
  ipv6: z.enum(["present", "absent", "unknown"]),
});

const CHECK_RESULT = z.enum(["ok", "failed", "unfinished", "skipped"]);

/** The last check of the site from outside the home (GitHub's machines), by verify. */
const OutsideCheckRecordSchema = z.strictObject({
  /** When the check was started. */
  at: z.iso.datetime(),
  /** The hostname checked. */
  host: HostNameSchema,
  /** Behind Cloudflare's proxy, or straight to the home's address. */
  mode: z.enum(["proxied", "direct"]),
  http: CHECK_RESULT,
  https: CHECK_RESULT,
  /** The GitHub Actions run that checked it. */
  runUrl: z.url({ protocol: /^https$/ }),
});

/**
 * A server at home (the interview's `server.home yes`): SSH's sources, what design found about the
 * network and the last check from outside. No public address: it is detected again on every run.
 */
const OwnHomeSchema = z.strictObject({
  /** The networks that may reach SSH: the answer, or design's default, written once. */
  sshFrom: z.array(SshSourceSchema).min(1).max(MAX_SSH_SOURCES).optional(),
  network: HomeNetworkRecordSchema.optional(),
  outsideCheck: OutsideCheckRecordSchema.optional(),
});

/** A server at home as recorded in `.opscrew/server.json` → `own.home`. */
export type OwnHome = z.output<typeof OwnHomeSchema>;

/**
 * A second app's reference to the first app, whose server OpsCrew created and this app shares
 * (`own.shares`): where that app's repository is on this computer. Local only, never committed.
 */
const SharesFolderSchema = z.strictObject({
  /**
   * The first app's repository folder on the computer that recorded it: absolute there, on Windows
   * or not. The recovery copy brings it to other systems (#783), so a reader asks `isFolderHere`.
   */
  root: z
    .string()
    .min(1)
    .refine((root) => posix.isAbsolute(root) || win32.isAbsolute(root), {
      message: "must be an absolute folder",
    }),
  /** Its app key (absent: the repository's first app) and its environment. */
  app: AppKeySchema.optional(),
  environment: EnvironmentNameSchema.default("prod"),
});

/**
 * A second app's reference to the first app by the server's facts the first app's project exported
 * (feature 095), when the first app's folder is not on this computer. Local only, never committed:
 * the facts hold the server's address.
 */
const SharesFactsSchema = z.strictObject({ facts: SharedServerFactsSchema });

/**
 * `own.shares`: the first app's folder on this computer, read first so a folder reference parses
 * to the same value as before, or the server's facts.
 */
const OwnSharesSchema = z.union([SharesFolderSchema, SharesFactsSchema]);

/** A second app's reference to the first app's folder (`.opscrew/server.json` → `own.shares`). */
export type SharesReference = z.output<typeof SharesFolderSchema>;
/** {@link SharesReference} as written by callers (`environment` defaults to prod). */
export type SharesReferenceInput = z.input<typeof SharesFolderSchema>;
/** A second app's reference to the first app by the server's facts (`own.shares.facts`). */
export type FactsReference = z.output<typeof SharesFactsSchema>;
/** `own.shares`: a {@link SharesReference} or a {@link FactsReference}. */
export type OwnShares = z.output<typeof OwnSharesSchema>;

/**
 * How OpsCrew reaches a server the user owns over SSH. Local only: the address and the login never
 * reach `opscrew/plan.yaml`, pull requests or commit messages. No passwords or passphrases: the key
 * is referenced by path (or the SSH agent holds it).
 */
const OwnServerSchema = z
  .strictObject({
    ...SSH_LOGIN,
    /**
     * True when the internet reaches the server directly; false means a Cloudflare Tunnel (the
     * interview's answer, which design turns into the plan's `target.access`).
     */
    reachable: z.boolean().optional(),
    /**
     * How the site is served when the internet reaches the server and its domain is on
     * Cloudflare (the interview's answer): through a Cloudflare Tunnel (the default when absent),
     * directly behind Cloudflare's proxy with OpsCrew's web filter (`proxy`, the user's explicit
     * choice), or directly with DNS only. Design turns it into the plan's `target.access` and
     * `dns.proxied`.
     */
    serve: z.enum(["tunnel", "proxy", "dns-only"]).optional(),
    /** The addresses DNS points to in public mode (never for a server at home). */
    publicIpv4: z.ipv4().optional(),
    publicIpv6: z.ipv6().optional(),
    /** Present for a server at home (the interview's `server.home yes`). */
    home: OwnHomeSchema.optional(),
    /**
     * A second app on a server OpsCrew created for another app (the first app): where that app's
     * repository is on this computer, or the server's facts that app's project exported (then
     * always `joined`). `user` is then `deploy` and `keyPath` this app's own deploy key; the first
     * app's addresses are `publicIpv4`/`publicIpv6`.
     */
    shares: OwnSharesSchema.optional(),
    /** True once a host plan installed this app's own deploy key on the shared server. */
    joined: z.literal(true).optional(),
    /**
     * True when the server is a Docker Swarm manager (`docker info` → `Swarm.LocalNodeState === "active"`
     * and `ControlAvailable === true`, ADR 0045). Absent: standalone Docker Compose.
     */
    swarm: z.literal(true).optional(),
  })
  .refine((own) => own.agent || own.keyPath !== undefined, KEY_OR_AGENT)
  .superRefine((own, ctx) => {
    if (own.shares !== undefined) {
      // A server OpsCrew created is reached at its public address, as the deploy login.
      for (const key of ["reachable", "serve", "home"] as const) {
        if (own[key] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "is never kept for a server OpsCrew created for another app",
          });
        }
      }
      if (own.user !== "deploy") {
        ctx.addIssue({
          code: "custom",
          path: ["user"],
          message: "must be deploy on a server OpsCrew created for another app",
        });
      }
    }
    // Joined logins check the host key pinned when the app's own key was installed.
    if (own.joined === true && (own.shares === undefined || own.hostKey === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["joined"],
        message: "needs shares and the pinned hostKey",
      });
    }
    // With the facts the first app's deploy key is never on this computer: only this app's own.
    if (own.shares !== undefined && "facts" in own.shares && own.joined !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["joined"],
        message: "is required with the server's facts",
      });
    }
    if (own.swarm === true) {
      if (own.shares !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["swarm"],
          message: "is never kept for a server OpsCrew created for another app",
        });
      }
      if (own.home !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["swarm"],
          message: "is never kept for a server at home",
        });
      }
    }
    if (own.home === undefined) return;
    // The home's public address is never kept, and the router's forwards make it reachable.
    for (const key of ["reachable", "publicIpv4", "publicIpv6"] as const) {
      if (own[key] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "is never kept for a server at home",
        });
      }
    }
  });

/** An SSH login with the user's own key ({@link SshLoginSchema}); `port` is 22 by default. */
export type SshLogin = z.output<typeof SshLoginSchema>;

/** How OpsCrew connects to a server the user owns (`.opscrew/server.json` → `own`). */
export type OwnServerConnection = z.output<typeof OwnServerSchema>;
/** {@link OwnServerConnection} as written by callers (`port` defaults to 22). */
export type OwnServerConnectionInput = z.input<typeof OwnServerSchema>;

/** The number of an IPv4 address (`192.168.1.1`), from 0 to 2³² − 1. */
function ipv4Number(address: string): number {
  return address.split(".").reduce((number, part) => number * 256 + Number(part), 0);
}

/**
 * True when `gateway` is another address in the network of `address`, an IPv4 address with its
 * prefix (`192.168.1.50/24`): the gateway a new server's static address needs.
 */
export function gatewayInNetwork(address: string, gateway: string): boolean {
  const [ip = "", prefix = "32"] = address.split("/");
  const size = 2 ** (32 - Number(prefix));
  const network = (number: number) => Math.floor(number / size);
  return (
    ipv4Number(gateway) !== ipv4Number(ip) &&
    network(ipv4Number(gateway)) === network(ipv4Number(ip))
  );
}

/**
 * A new server OpsCrew creates on the user's own hardware, through a provider whose servers are set
 * up by host plans (ADR 0029, D15; the plan's `target.created`), as the interview answered it: its
 * address and gateway, the key OpsCrew logs in with and how the internet reaches it. Local only:
 * none of it reaches `opscrew/plan.yaml`, pull requests or commit messages. Provision writes the
 * login of `own` from it once the new server answers (its address, the pinned host key).
 */
export const CreatedServerSchema = z
  .strictObject({
    /**
     * Creator provider id for a server ordered in a declared location (for example `ovhcloudvps`);
     * absent for servers on the user's own hardware (Proxmox VE), where `address` is required.
     */
    provider: CloudProviderSchema.optional(),
    /**
     * Provider image UUID resolved once after the initial order plan (OVHcloud VPS two-plan order)
     * and kept locally so later engine runs (rebuild, drift, destroy) do not query the API again.
     */
    imageId: z.string().min(1).optional(),
    /**
     * The provider server id (`server_id` output, e.g. `vps-00000001.vps.ovh.net`) that
     * {@link imageId} and {@link adminKeyFingerprint} belong to, so a replacement VPS resolves its
     * own image id instead of reusing an earlier VPS's cache.
     */
    imageServerId: z.string().min(1).optional(),
    /**
     * SHA-256 hex digest of the OpenSSH admin public key installed during Plan 2 (rebuild), so a
     * later run with a different SSH key refuses before Terraform would silently rebuild (wipe)
     * the VPS as an in-place update.
     */
    adminKeyFingerprint: z.string().min(1).optional(),
    /**
     * The IPv4 address with its network's prefix (`192.168.1.50/24`), or `dhcp`, for a server on
     * the user's own hardware. Absent only when `provider` orders servers in a declared location
     * (`ordersInLocation(provider)`).
     */
    address: z.union([z.literal("dhcp"), z.cidrv4()]).optional(),
    /** The gateway of a static address, in its network; absent with `dhcp` or provider-assigned address. */
    gateway: z.ipv4().optional(),
    /** Path to the private key OpsCrew logs in with; absent when the SSH agent holds it. */
    keyPath: KeyPathSchema.optional(),
    /** Use the SSH agent. */
    agent: z.boolean(),
    /** True when the internet reaches the server directly; false means a Cloudflare Tunnel. */
    reachable: z.boolean().optional(),
    /** How the site is served (as for a server the user owns). */
    serve: z.enum(["tunnel", "proxy", "dns-only"]),
    /** Present when the server's network is the user's home connection. */
    home: OwnHomeSchema.optional(),
  })
  .refine((created) => created.agent || created.keyPath !== undefined, KEY_OR_AGENT)
  .superRefine((created, ctx) => {
    if (created.address === undefined) {
      if (created.provider === undefined || !ordersInLocation(created.provider)) {
        ctx.addIssue({
          code: "custom",
          path: ["address"],
          message: "is required unless the provider orders servers in a location",
        });
      }
      if (created.gateway !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["gateway"],
          message: "is only for a static address on your own network",
        });
      }
      if (created.home !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["home"],
          message: "is only for a server on your own hardware",
        });
      }
    } else if (created.address === "dhcp") {
      if (created.gateway !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["gateway"],
          message: "is only for a static address: with dhcp the network gives the gateway",
        });
      }
    } else if (created.gateway === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway"],
        message: "is required with a static address",
      });
    } else if (!gatewayInNetwork(created.address, created.gateway)) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway"],
        message: "must be another address in the server's network",
      });
    }
    // At home the router's forwards reach the server; elsewhere the answer says whether it is reached.
    if ((created.home === undefined) === (created.reachable === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["reachable"],
        message: "is required for a server away from home, and never kept for one at home",
      });
    }
  });

/** A new server OpsCrew creates on the user's own hardware (`.opscrew/server.json` → `created`). */
export type CreatedServer = z.output<typeof CreatedServerSchema>;
/** {@link CreatedServer} as written by callers. */
export type CreatedServerInput = z.input<typeof CreatedServerSchema>;

/**
 * The interview's answers about the server OpsCrew creates as `.opscrew/server.json` → `own` keeps
 * them beside its login: the key OpsCrew logs in with, how the internet reaches it, how it serves
 * the site and, at home, `home` over what design and provision read there (`recorded`).
 */
export function createdAnswers(
  created: CreatedServer,
  recorded?: OwnHome,
): Pick<OwnServerConnectionInput, "agent" | "keyPath" | "reachable" | "serve" | "home"> {
  return {
    agent: created.agent,
    ...(created.keyPath !== undefined ? { keyPath: created.keyPath } : {}),
    ...(created.reachable !== undefined ? { reachable: created.reachable } : {}),
    serve: created.serve,
    ...(created.home !== undefined ? { home: { ...recorded, ...created.home } } : {}),
  };
}

/**
 * A server the user ordered in its provider's portal, which OpsCrew adopts once the plan is
 * approved and then sets up by host plans (ADR 0029, D14 and D15; the plan's `target.created` at a
 * provider with `connectorServerAdoption`): its id in the provider's panel and the key OpsCrew logs
 * in as root with, as the interview answered them, and its public addresses as the provider listed
 * them before the plan. Local only, as `created` is: none of it reaches `opscrew/plan.yaml`.
 */
export const AdoptedServerSchema = z
  .strictObject({
    /** The server's id in the provider's panel (netcup's SCP id), a positive whole number. */
    serverId: z.string().regex(/^[1-9][0-9]*$/, { message: "must be the server's numeric id" }),
    /** Its public IPv4 address as the provider listed it; provision reads it before the plan. */
    ipv4: z.ipv4().optional(),
    /** Its public IPv6 address or network as the provider listed it. */
    ipv6: z.string().min(1).optional(),
    /** Path to the private key of its root login; absent when the SSH agent holds it. */
    keyPath: KeyPathSchema.optional(),
    /** Use the SSH agent. */
    agent: z.boolean(),
    /** How the site is served (as for a server the user owns the internet reaches). */
    serve: z.enum(["tunnel", "proxy", "dns-only"]),
  })
  .refine((adopted) => adopted.agent || adopted.keyPath !== undefined, KEY_OR_AGENT);

/** A server OpsCrew adopts (`.opscrew/server.json` → `adopted`). */
export type AdoptedServer = z.output<typeof AdoptedServerSchema>;
/** {@link AdoptedServer} as written by callers. */
export type AdoptedServerInput = z.input<typeof AdoptedServerSchema>;

/**
 * True when the servers of the provider `id` are ordered in its portal and adopted
 * (`terraform.connectorServerAdoption`, ADR 0029 D14), so the interview records `adopted` for it
 * instead of `created`; false for any other id.
 */
export function adoptsServers(id: string): boolean {
  return CLOUD_PROVIDERS.some(
    (provider) => provider.id === id && provider.terraform.connectorServerAdoption === true,
  );
}

/**
 * The interview's answers about the server OpsCrew adopts as `.opscrew/server.json` → `own` keeps
 * them beside its login: the key, that the internet reaches it, and how it serves the site.
 */
export function adoptedAnswers(
  adopted: AdoptedServer,
): Pick<OwnServerConnectionInput, "agent" | "keyPath" | "reachable" | "serve"> {
  return {
    agent: adopted.agent,
    ...(adopted.keyPath !== undefined ? { keyPath: adopted.keyPath } : {}),
    reachable: true,
    serve: adopted.serve,
  };
}

/** Host names Portainer may be reached on over plain HTTP: this computer only. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Portainer's address as the user gave it: `https://…` (for example `https://nas.lan:9443`), or
 * `http://` only to this computer (`localhost`, `127.0.0.1`, `[::1]`). Never a login or a query
 * string, so no secret can ride along.
 */
const PortainerUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine(
    (url) => {
      const parsed = new URL(url);
      return parsed.username === "" && parsed.password === "" && parsed.search === "";
    },
    { message: "must be Portainer's address without a login or query string" },
  )
  .refine(
    (url) => {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || LOOPBACK_HOSTS.has(parsed.hostname);
    },
    { message: "must use https:// unless Portainer runs on this computer (http://localhost)" },
  );

/**
 * The SHA-256 fingerprint of Portainer's certificate the user confirmed: `SHA256:` and 64 hex
 * characters (optionally in colon-separated pairs, as `openssl x509 -fingerprint -sha256` prints
 * them) or 43 unpadded base64 characters.
 */
const CertFingerprintSchema = z
  .string()
  .regex(/^SHA256:(?:[0-9A-Fa-f]{64}|[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31}|[A-Za-z0-9+/]{43})$/, {
    message: "must be a SHA-256 certificate fingerprint such as SHA256:AB:CD:…",
  });

/**
 * A stack OpsCrew created in Portainer: always named `opscrew-…`, never one of the user's own. The
 * same rules as the Portainer adapter's record (`CreatedRecordSchema`): an app name may end with a
 * dash, as plan-schema allows, so `opscrew-shop-` and `opscrew-shop--updater` are OpsCrew's names.
 */
const CreatedStackSchema = z.strictObject({
  /** Portainer's stack id. */
  id: z.int().positive(),
  name: z.string().regex(/^opscrew-[a-z0-9][a-z0-9-]{0,60}$/, {
    message: "must be a stack OpsCrew names opscrew-<app>…",
  }),
  role: z.enum(["app", "updater", "tunnel-connector"]),
});

/**
 * How OpsCrew reaches the Portainer the user runs, and what it created there. Local only: the
 * address never reaches `opscrew/plan.yaml`, pull requests or commit messages. The access token is
 * never stored (it comes from `PORTAINER_API_KEY`), nor the stack webhook (a secret kept in the
 * user's OpsCrew folder).
 */
const PortainerConnectionSchema = z
  .strictObject({
    url: PortainerUrlSchema,
    /** Absent for plain HTTP to this computer, and until the user confirms the certificate. */
    certFingerprint: CertFingerprintSchema.optional(),
    /** The environment (a single Docker host, or a Docker Swarm) the user picked. */
    environmentId: z.int().positive(),
    environmentName: z.string().regex(/^[^\0\r\n]*\S[^\0\r\n]*$/, {
      message: "must be the environment's name on one line",
    }),
    /** The environment's CPU architecture, read when the user picked it (design: target.arch). */
    arch: z.enum(["amd64", "arm64"]).optional(),
    /**
     * The environment is a Docker Swarm, as its Docker info said when the user picked it (design:
     * target.swarm); `arch` is then its manager's. Absent for a single Docker host.
     */
    swarm: z.literal(true).optional(),
    /** How a new image reaches Portainer, as answered (design: target.redeploy). */
    redeploy: z.enum(["updater", "cloudflare"]).optional(),
    /** How visitors reach the app, as answered: tunnel, proxy with its port, or caddy (design: target.web). */
    web: PortainerWebSchema.optional(),
    /**
     * The app's image is public on GitHub Container Registry, as the user said (`--public-image`),
     * so Portainer pulls it without a registry entry; recorded after a successful stack step and
     * used until the user says otherwise.
     */
    publicImage: z.boolean().optional(),
    /**
     * How visitors reached the app (web mode, and the port for `proxy`) when OpsCrew last set up
     * its stacks, recorded after a successful stack step; the next run compares it with the plan's
     * to say when the route changes.
     */
    appliedWeb: PortainerWebSchema.optional(),
    /** Everything OpsCrew created in Portainer, so destroy removes exactly that. */
    created: z
      .strictObject({
        /** At most one stack per role: the app, the updater and the Cloudflare connector. */
        stacks: z
          .array(CreatedStackSchema)
          .max(3)
          .default(() => []),
        /** The registry entry OpsCrew added (admin token only). */
        registryId: z.int().positive().optional(),
        /** The app stack's named volumes, recorded at apply (deleted only with `--delete-data`). */
        volumes: z
          .array(
            z
              .string()
              .max(255)
              .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, { message: "must be a volume name" }),
          )
          .max(64)
          .default(() => []),
      })
      .prefault({}),
  })
  .superRefine((portainer, ctx) => {
    if (portainer.certFingerprint !== undefined && new URL(portainer.url).protocol === "http:") {
      ctx.addIssue({
        code: "custom",
        path: ["certFingerprint"],
        message: "is only for https:// (plain HTTP has no certificate)",
      });
    }
    const ids = new Set<number>();
    const names = new Set<string>();
    const roles = new Set<string>();
    portainer.created.stacks.forEach((stack, i) => {
      if (ids.has(stack.id) || names.has(stack.name) || roles.has(stack.role)) {
        ctx.addIssue({
          code: "custom",
          path: ["created", "stacks", i],
          message: "lists a stack twice",
        });
      }
      ids.add(stack.id);
      names.add(stack.name);
      roles.add(stack.role);
    });
  });

/** How OpsCrew reaches the user's Portainer and what it created there (`server.json` → `portainer`). */
export type PortainerConnection = z.output<typeof PortainerConnectionSchema>;
/** {@link PortainerConnection} as written by callers (`created` defaults to empty lists). */
export type PortainerConnectionInput = z.input<typeof PortainerConnectionSchema>;

const ServerAddressesSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The server that receives the app's traffic (the one `plan.deployment` describes). */
  deployment: AddressSchema.optional(),
  /**
   * During `opscrew retarget`: the addresses of the side being replaced and of the new one (once
   * created), and the old side's connection while the usual slot (`own`, `portainer`) holds the
   * new side's.
   */
  retarget: z
    .strictObject({
      from: AddressSchema.optional(),
      next: AddressSchema.optional(),
      /** A lost server's id at its provider (feature 105), which tells it from a new one there. */
      fromId: z.string().min(1).optional(),
      /**
       * OpsCrew's infrastructure state no longer has the lost server (feature 105): the SHA-256 of
       * the state file right after that, or `none` without one. A server in it is the new one.
       */
      forgotten: z.string().min(1).optional(),
      /**
       * The user gave the old side of a move that began with it up (`--server-lost app`, feature
       * 105), for this way on: a later run of it doesn't ask the user again.
       */
      gaveUp: z
        .strictObject({
          mode: z.enum(["run", "finish", "abort"]),
          confirmedAt: z.iso.datetime(),
          /** The new side as well, which had the whole copy: only with `abort`. */
          both: z.literal(true).optional(),
        })
        .optional(),
      /**
       * The `oldAppStoppedAt` of the maintenance window whose copy on the new side was complete
       * (feature 105), until the old app runs again.
       */
      copied: z.iso.datetime().optional(),
      /**
       * The `oldAppStoppedAt` of the maintenance window this computer ran (feature 105), until the
       * old app runs again: without it, `copied` missing here says nothing about the copy.
       */
      window: z.iso.datetime().optional(),
      /**
       * The server a third-party edge sends visitors to (#607): `switching` from right before its
       * origin is changed until that is known to have worked. `proven`: when a check showed that
       * the edge serves from the new one. `checking`: since when the old side's app is stopped to
       * show that, until it is shown or the app runs again. Absent while nothing has touched it.
       */
      edgeOrigin: z
        .strictObject({
          at: z.enum(["old", "switching", "new"]),
          proven: z.iso.datetime().optional(),
          checking: z.iso.datetime().optional(),
        })
        .optional(),
      /**
       * The new server's runner has, or gets now, a key of its own that the app's encrypted files
       * must be opened to (feature 127), until a run has told the user so: the run that made the key
       * can end before that.
       */
      runnerKeyUntold: z.literal(true).optional(),
      /** The old side's login when it is a server the user owns (its `own`, set aside). */
      fromOwn: OwnServerSchema.optional(),
      /** The old side's connection when it is the user's Portainer (its `portainer`, set aside). */
      fromPortainer: PortainerConnectionSchema.optional(),
    })
    .optional(),
  /** A server the user owns (`target.provider: own`): how OpsCrew connects to it. */
  own: OwnServerSchema.optional(),
  /** A Portainer the user runs (`target.provider: portainer`): how OpsCrew reaches it. */
  portainer: PortainerConnectionSchema.optional(),
  /** A new server OpsCrew creates on the user's own hardware (`target.created`), as answered. */
  created: CreatedServerSchema.optional(),
  /** A server the user ordered that OpsCrew adopts (`target.created`, ADR 0029 D14), as answered. */
  adopted: AdoptedServerSchema.optional(),
  /**
   * The app's extra servers' public addresses by server name: from the root module's
   * `extra_servers` output after apply, or entered at design for a server the user owns.
   */
  servers: z.record(ServerNameSchema, AddressSchema).optional(),
  /** How OpsCrew logs in to each extra server the user owns, by server name. */
  ownServers: z.record(ServerNameSchema, SshLoginSchema).optional(),
  /**
   * The extra servers OpsCrew created that the user gave up (`provision --server-lost <name>`,
   * feature 105), until an apply took what they left out of the state: nothing asks them any more.
   */
  lostServers: z.array(ServerNameSchema).min(1).optional(),
  /** The device name this computer has on the app's private network (`vpn add --this-computer`). */
  thisDevice: DeviceNameSchema.optional(),
});

/**
 * `.opscrew/server.json`: the servers' IP addresses and, for a server the user owns, how OpsCrew
 * connects to it. They are kept in OpsCrew's local state (gitignored), never in
 * `opscrew/plan.yaml` or another committed file, so a public repository does not reveal the origin
 * behind Cloudflare's proxy.
 */
export type ServerAddresses = z.infer<typeof ServerAddressesSchema>;

const EMPTY: ServerAddresses = { schemaVersion: 1 };

/** Path of `.opscrew/server.json`. */
export function serverAddressesFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "server.json");
}

/**
 * Where to run `command` when the server's address is not on this computer (a fresh clone): it is
 * kept in the `.opscrew/` folder of the computer that provisioned the server, never in the
 * repository. Starts in lower case, to continue a sentence.
 */
export function provisionedElsewhereHint(command: string): string {
  return `run \`${command}\` on the computer that provisioned the server (its \`.opscrew/\` folder holds the address)`;
}

/** Where {@link setAsideServerAddresses} keeps a damaged `.opscrew/server.json`. */
export function damagedServerAddressesFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "server.json.damaged");
}

/** The display names of the providers whose servers are set up by host plans (ADR 0029, D15). */
const HOST_PLAN_NAMES = CLOUD_PROVIDERS.filter(({ id }) => setsUpByHostPlan(id)).map(
  ({ displayName }) => displayName,
);

/**
 * `.opscrew/server.json` exists but cannot be used: OpsCrew never guesses past it. A damaged file
 * cannot tell which target it held, so the hint covers them all: a server the user owns (whose
 * connection and pinned host key must not simply be deleted), one OpsCrew created on the user's own
 * hardware (whose address and login are only there), the user's Portainer (whose record of the
 * stacks OpsCrew created must not be deleted either) and a cloud server (whose addresses come back
 * from the infrastructure state, the only case offered to start over).
 */
function damaged(reason: string): OpsCrewError {
  const created =
    HOST_PLAN_NAMES.length === 0
      ? ""
      : ` If this project deploys to a new server OpsCrew created on ${orText(HOST_PLAN_NAMES)}, do not delete the file either: it holds the server's address and the login OpsCrew uses, so run \`opscrew interview\` again instead.`;
  return new OpsCrewError(
    "ARTIFACT_INVALID",
    `OpsCrew's record of the servers on this computer (.opscrew/server.json) is damaged (${reason}), so OpsCrew stopped instead of guessing the servers' addresses.`,
    {
      hint: `Fix the JSON in .opscrew/server.json and run the command again. If this project deploys to your own server, do not delete the file: run \`opscrew interview\` again instead, which keeps the damaged file as .opscrew/server.json.damaged, and confirm the server's host key again when OpsCrew next connects.${created} If this project deploys to your Portainer, do not delete the file: it lists the stacks OpsCrew created there, which only OpsCrew's record lets it update or remove. For ${orText(CLOUD_TARGET_PROVIDERS.map((p) => p.displayName))} you can also start over. Delete .opscrew/server.json and run the command again: OpsCrew then reads the addresses from the infrastructure state in .opscrew/tfstate. If that state is not on this computer, run OpsCrew on the computer that provisioned the server.`,
    },
  );
}

/**
 * Moves a damaged `.opscrew/server.json` to `.opscrew/server.json.damaged` (replacing an older
 * copy) so a fresh record can be written, and returns the copy's path; `undefined` when the file
 * is missing or valid (nothing is moved then). Only `opscrew interview` uses it, after the user
 * gave the connection again: the addresses of a cloud deployment come back from the
 * infrastructure state, and the server's host key is confirmed again at the next connection.
 */
export async function setAsideServerAddresses(paths: ProjectPaths): Promise<string | undefined> {
  try {
    await readServerAddresses(paths);
    return undefined;
  } catch (error) {
    if (!(error instanceof OpsCrewError && error.code === "ARTIFACT_INVALID")) throw error;
  }
  const copy = damagedServerAddressesFile(paths);
  await rm(copy, { force: true });
  await rename(serverAddressesFile(paths), copy);
  return copy;
}

/** What reading `.opscrew/server.json` needs of the paths: the file, and the project's own folder. */
export type ServerRecordPaths = Pick<ProjectPaths, "stateDir"> &
  ProjectHomePaths &
  UnmadeServers &
  PrivatelyReached;

/**
 * The servers OpsCrew created that a plan waiting for its approval makes anew (`app` or an extra
 * server's name): to whoever holds these paths, they don't exist yet ({@link withUnmadeServers}).
 */
export interface UnmadeServers {
  unmade?: ReadonlySet<string>;
}

/**
 * `deps` as they are once the plan shown now is applied and before its servers answer: each of
 * `unmade` has no address, though the record still has the one before it. Every step of a
 * `--plan-only` run then says for itself what it plans on a server that doesn't exist yet, as it
 * does before a first setup, so there is no list of such steps to keep.
 */
export function withUnmadeServers<T extends { paths: ProjectPaths }>(
  deps: T,
  unmade: ReadonlySet<string>,
): T {
  return unmade.size === 0 ? deps : { ...deps, paths: { ...deps.paths, unmade } };
}

/**
 * The servers (`app` or an extra server's name) that whoever holds these paths connects to over the
 * private network, whatever the plan says of public SSH ({@link withPrivateReach}).
 */
export interface PrivatelyReached {
  privately?: ReadonlySet<string>;
}

/**
 * `deps` whose every connection to one of `servers` goes over the private network, as with public
 * SSH closed (`connectionReach`). For a `--plan-only` run that opens public SSH: its plan says
 * open, but nothing it shows is applied, so the public addresses stay closed. What the run writes
 * or shows still follows the plan.
 */
export function withPrivateReach<T extends { paths: ProjectPaths }>(
  deps: T,
  servers: ReadonlySet<string>,
): T {
  return servers.size === 0 ? deps : { ...deps, paths: { ...deps.paths, privately: servers } };
}

/** True for a server that {@link withPrivateReach} says is reached over the private network. */
export function reachedPrivately(paths: ServerRecordPaths, name: string): boolean {
  return paths.privately?.has(name) === true;
}

/** True for a server that {@link withUnmadeServers} says is not made yet. */
export function isUnmade(paths: ServerRecordPaths, name: string): boolean {
  return paths.unmade?.has(name) === true;
}

/** `record` without the addresses of the servers `paths` say are not made yet. */
function withoutUnmade(record: ServerAddresses, { unmade }: UnmadeServers): ServerAddresses {
  if (unmade === undefined) return record;
  const { deployment, servers, ...rest } = record;
  return {
    ...rest,
    ...(deployment === undefined || unmade.has(APP_SERVER) ? {} : { deployment }),
    ...(servers === undefined
      ? {}
      : {
          servers: Object.fromEntries(
            Object.entries(servers).filter(([name]) => !unmade.has(name)),
          ),
        }),
  };
}

/** `login` with its key file's path through `change`; its other fields and their order stay. */
export function withKeyPath<T extends { keyPath?: string | undefined }>(
  login: T,
  change: (path: string) => string,
): T {
  return login.keyPath === undefined ? login : { ...login, keyPath: change(login.keyPath) };
}

/** `record` with every login's key file through `change`. */
function withKeyPaths(record: ServerAddresses, change: (path: string) => string): ServerAddresses {
  const next = { ...record };
  if (next.own !== undefined) next.own = withKeyPath(next.own, change);
  if (next.created !== undefined) next.created = withKeyPath(next.created, change);
  if (next.adopted !== undefined) next.adopted = withKeyPath(next.adopted, change);
  if (next.retarget?.fromOwn !== undefined) {
    next.retarget = { ...next.retarget, fromOwn: withKeyPath(next.retarget.fromOwn, change) };
  }
  if (next.ownServers !== undefined) {
    next.ownServers = Object.fromEntries(
      Object.entries(next.ownServers).map(([name, login]) => [name, withKeyPath(login, change)]),
    );
  }
  return next;
}

/**
 * Reads `.opscrew/server.json`. A key file in the project's own folder of OpsCrew's home is the one
 * in today's folder, also when it was recorded before OpsCrew moved that folder
 * (`currentProjectFile`, #641). A missing file reads as empty (a local record that
 * {@link serverAddress} rebuilds from the infrastructure state); a file that cannot be read or is
 * not a valid record stops with `ARTIFACT_INVALID`, never read as empty.
 */
export async function readServerAddresses(paths: ServerRecordPaths): Promise<ServerAddresses> {
  return withoutUnmade(await readRecord(paths), paths);
}

/** The record as the file has it. */
async function readRecord(paths: ServerRecordPaths): Promise<ServerAddresses> {
  let text: string | undefined;
  try {
    text = await readTextIfExists(serverAddressesFile(paths));
  } catch {
    throw damaged("it cannot be read");
  }
  if (text === undefined) return { ...EMPTY };
  let json: unknown;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    throw damaged("it is not valid JSON");
  }
  const parsed = ServerAddressesSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.map(String).join(".") ?? "";
    throw damaged(where === "" ? "it is not a server record" : `${where} is not valid`);
  }
  return withKeyPaths(parsed.data, (path) => currentProjectFile(paths, path));
}

/**
 * Rewrites `.opscrew/server.json` (atomically, inside the gitignored `.opscrew/`). A key file in the
 * project's own folder is recorded from that folder, not by its full path (`recordedProjectFile`).
 */
export async function updateServerAddresses(
  paths: ProjectPaths,
  update: (current: ServerAddresses) => z.input<typeof ServerAddressesSchema>,
): Promise<ServerAddresses> {
  const next = ServerAddressesSchema.parse(update(await readRecord(paths)));
  await ensureStateDir(paths);
  const kept = withKeyPaths(next, (path) => recordedProjectFile(paths, path));
  await writeFileAtomic(serverAddressesFile(paths), `${JSON.stringify(kept, null, 2)}\n`);
  return next;
}

/** Records the address of the server that receives the traffic; `undefined` forgets it. */
export async function recordServerAddress(
  paths: ProjectPaths,
  address: ServerAddress | undefined,
): Promise<void> {
  await updateServerAddresses(paths, ({ deployment: _old, ...rest }) =>
    address === undefined ? rest : { ...rest, deployment: address },
  );
}

/**
 * How OpsCrew connects to the server the user owns, from `.opscrew/server.json`; `undefined` when
 * none is recorded. A damaged file stops with `ARTIFACT_INVALID` (see {@link readServerAddresses}).
 */
export async function readOwnServer(
  paths: ServerRecordPaths,
): Promise<OwnServerConnection | undefined> {
  return (await readServerAddresses(paths)).own;
}

/** Records how OpsCrew connects to the server the user owns; `undefined` forgets it. */
export async function recordOwnServer(
  paths: ProjectPaths,
  own: OwnServerConnectionInput | undefined,
): Promise<void> {
  await updateServerAddresses(paths, ({ own: _old, ...rest }) =>
    own === undefined ? rest : { ...rest, own },
  );
}

/**
 * The new server OpsCrew creates on the user's own hardware, as the interview answered it, from
 * `.opscrew/server.json`; `undefined` when none is recorded. A damaged file stops with
 * `ARTIFACT_INVALID` (see {@link readServerAddresses}).
 */
export async function readCreatedServer(
  paths: ServerRecordPaths,
): Promise<CreatedServer | undefined> {
  return (await readServerAddresses(paths)).created;
}

/** Records the new server OpsCrew creates on the user's own hardware; `undefined` forgets it. */
export async function recordCreatedServer(
  paths: ProjectPaths,
  created: CreatedServerInput | undefined,
): Promise<void> {
  await updateServerAddresses(paths, ({ created: _old, ...rest }) =>
    created === undefined ? rest : { ...rest, created },
  );
}

/**
 * The server OpsCrew adopts, from `.opscrew/server.json`; `undefined` when none is recorded. A
 * damaged file stops with `ARTIFACT_INVALID` (see {@link readServerAddresses}).
 */
export async function readAdoptedServer(
  paths: ServerRecordPaths,
): Promise<AdoptedServer | undefined> {
  return (await readServerAddresses(paths)).adopted;
}

/** Records the server OpsCrew adopts; `undefined` forgets it. */
export async function recordAdoptedServer(
  paths: ProjectPaths,
  adopted: AdoptedServerInput | undefined,
): Promise<void> {
  await updateServerAddresses(paths, ({ adopted: _old, ...rest }) =>
    adopted === undefined ? rest : { ...rest, adopted },
  );
}

/**
 * How OpsCrew reaches the user's Portainer and what it created there, from `.opscrew/server.json`;
 * `undefined` when none is recorded. A damaged file stops with `ARTIFACT_INVALID` (see
 * {@link readServerAddresses}).
 */
export async function readPortainerConnection(
  paths: ServerRecordPaths,
): Promise<PortainerConnection | undefined> {
  return (await readServerAddresses(paths)).portainer;
}

/** Records how OpsCrew reaches the user's Portainer and what it created; `undefined` forgets it. */
export async function recordPortainerConnection(
  paths: ProjectPaths,
  portainer: PortainerConnectionInput | undefined,
): Promise<void> {
  await updateServerAddresses(paths, ({ portainer: _old, ...rest }) =>
    portainer === undefined ? rest : { ...rest, portainer },
  );
}

/**
 * At the start of a move away from a server the user owns or from their Portainer (`from`, the old
 * target's provider): its connection moves from `own` or `portainer` to `retarget.fromOwn` or
 * `retarget.fromPortainer`, so that the usual slot can take the new side's and the helpers that
 * read it reach the new side. Once set aside it stays: calling it again changes nothing. A cloud
 * server has nothing to set aside. Stops with {@link oldConnectionNotRecorded}, changing nothing,
 * when this computer has the old side's connection in neither place.
 */
export async function setAsideOldConnection(
  paths: ProjectPaths,
  from: DeployTarget["provider"],
): Promise<void> {
  if (from !== "own" && from !== "portainer") return;
  await updateServerAddresses(paths, (current) => {
    const { own, portainer, ...rest } = current;
    const move = current.retarget ?? {};
    if (from === "own") {
      if (move.fromOwn !== undefined) return current;
      if (own === undefined) throw oldConnectionNotRecorded("own");
      return { ...rest, ...(portainer ? { portainer } : {}), retarget: { ...move, fromOwn: own } };
    }
    if (move.fromPortainer !== undefined) return current;
    if (portainer === undefined) throw oldConnectionNotRecorded("portainer");
    return { ...rest, ...(own ? { own } : {}), retarget: { ...move, fromPortainer: portainer } };
  });
}

/**
 * The stop when the connection of a move's old side (a server the user owns, or their Portainer)
 * is not in `.opscrew/server.json` on this computer.
 */
export function oldConnectionNotRecorded(kind: "own" | "portainer"): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    kind === "own"
      ? "OpsCrew does not know how to reach the server your app is moving from on this computer: its login is not in .opscrew/server.json. Nothing was changed."
      : "OpsCrew does not know how to reach the Portainer your app is moving from on this computer: its address and the stacks OpsCrew created there are not in .opscrew/server.json. Nothing was changed.",
    {
      hint: "Run the command on the computer that provisioned the app or started the move, or copy its .opscrew/server.json here, then try again.",
    },
  );
}

/**
 * On `--abort`: the old side's connection set aside at the start goes back to its usual slot, and
 * the new side's (when `sides.to` is a server the user owns or their Portainer) is forgotten in its
 * place. Calling it again changes nothing.
 */
export async function restoreOldConnection(
  paths: ProjectPaths,
  sides: { from: DeployTarget["provider"]; to: DeployTarget["provider"] },
): Promise<void> {
  await updateServerAddresses(paths, ({ own, portainer, retarget, ...rest }) => {
    const { fromOwn, fromPortainer, ...move } = retarget ?? {};
    /** The slot of `kind` after the abort: the old side's, else empty in place of the new side's. */
    const slot = <T>(kind: "own" | "portainer", current: T | undefined, setAside: T | undefined) =>
      sides.from === kind ? (setAside ?? current) : sides.to === kind ? undefined : current;
    const restoredOwn = slot("own", own, fromOwn);
    const restoredPortainer = slot("portainer", portainer, fromPortainer);
    return {
      ...rest,
      ...(restoredOwn !== undefined ? { own: restoredOwn } : {}),
      ...(restoredPortainer !== undefined ? { portainer: restoredPortainer } : {}),
      ...(retarget !== undefined ? { retarget: move } : {}),
    };
  });
}

/**
 * The old side's login during a move away from a server the user owns (`retarget.fromOwn`);
 * `undefined` when none is set aside. A damaged file stops with `ARTIFACT_INVALID`.
 */
export async function readOldOwnServer(
  paths: ServerRecordPaths,
): Promise<OwnServerConnection | undefined> {
  return (await readServerAddresses(paths)).retarget?.fromOwn;
}

/** Records the old side's login during a move (`retarget.fromOwn`), such as its pinned host key. */
export async function recordOldOwnServer(
  paths: ProjectPaths,
  own: OwnServerConnectionInput,
): Promise<void> {
  await updateServerAddresses(paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, fromOwn: own },
  }));
}
