import { PoolIdSchema } from "@opscrew/controllers";
import { z } from "zod";
import {
  ALLOY_DESTINATIONS,
  appDirs,
  GAME_DATA_ENTRIES,
  PLATFORM_RUNNER_IDS,
  RUNTIME_FILE_NAMES,
} from "./constants";
import { TUNING_VALUE } from "./tuning-settings";
import {
  AccessModeSchema,
  AddonFileNameSchema,
  AppNameSchema,
  HomeModeSchema,
  HostStepIdSchema,
  RecipePathSchema,
  RunnerKeyIdSchema,
  SharedKeyToolSchema,
  StackPathSchema,
} from "./types";

/** Version written to the host record (`opscrewVersion`). */
export const HOST_ADAPTER_VERSION = "0.1.0";

/**
 * `/etc/opscrew/apps/<app>.json`: one OpsCrew app on the server. No secrets (the deploy key is a
 * public key).
 */
export const AppRecordSchema = z.object({
  schemaVersion: z.literal(1),
  app: z.string(),
  /** The project folder the app belongs to: another project may not use the same name. */
  projectId: z.string(),
  /**
   * `active`: the app is set up here. `data-kept`: it was removed with its data kept (its data
   * folder and Compose volumes), so its name stays its project's; it holds no hostname, service,
   * memory or deploy key any more.
   */
  state: z.enum(["active", "data-kept"]),
  /** How the app is served (see {@link AccessModeSchema}); null when data-kept. */
  access: AccessModeSchema.nullable(),
  hostnames: z.array(z.string()),
  folders: z.object({ app: z.string(), data: z.string() }),
  composeProject: z.string(),
  services: z.array(z.string()),
  /** The sum of the memory limits of its containers, in MB. */
  memoryMb: z.number().int().nonnegative(),
  /** Its deploy key (a public key) in the deploy user's authorized_keys, "" when data-kept. */
  deployKey: z.string(),
  /**
   * A second app's old deploy key during a rotation (030): still in authorized_keys beside
   * `deployKey` until the new one proved itself; the next plan without it removes its line.
   */
  previousDeployKey: z.string().optional(),
  /** How it is served from home; absent for an app that is not at home. */
  home: HomeModeSchema.optional(),
  /**
   * A second app on a server OpsCrew created (030): the first app, whose server it is. Absent on a
   * server the user owns.
   */
  shares: z.object({ app: z.string() }).optional(),
  /** A second app's project repository (`https://github.com/<owner>/<repo>`), with `shares`. */
  repository: z.string().optional(),
  /** Plan-declared extra public ports (`<port>/<tcp|udp>`, feature 067); absent when none. */
  publicPorts: z.array(z.string()).optional(),
  /** The app is a mail server, which needs the server to itself (feature 103). */
  mailServer: z.literal(true).optional(),
  /**
   * The app's user releases it and no pipeline deploys it (feature 123), so it needs the server to
   * itself: another app's pipeline has the same login there and could change what it runs.
   */
  releasedByUser: z.literal(true).optional(),
  /**
   * A native game's LinuxGSM ports that aren't public (`<port>/<tcp|udp>`, such as its RCON port on
   * the loopback address), so no other game takes one while this game is stopped (feature 094);
   * absent when none.
   */
  loopbackPorts: z.array(z.string()).optional(),
  /**
   * `false`: the app serves no web (a native game, a server with no web), so it holds no port 80
   * and needs no domain to share the server (feature 094). Absent: it serves the web, as every
   * record written before 094 reads.
   */
  web: z.literal(false).optional(),
});
export type AppRecord = z.infer<typeof AppRecordSchema>;

const PreviousSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

/** A game-server agent's data folder or log in an app's folder: `/srv/apps/<app>/<name>`. */
export const GameDataEntrySchema = z.object({
  app: AppNameSchema,
  name: z.enum(GAME_DATA_ENTRIES),
});

export const HostRecordEntrySchema = z.object({
  step: HostStepIdSchema,
  /** `setup` entries hold the value OpsCrew replaced; teardown/undo/canary entries are a trail. */
  purpose: z.enum(["setup", "teardown", "undo", "canary"]),
  at: z.string(),
  previous: PreviousSchema,
});
export type HostRecordEntry = z.infer<typeof HostRecordEntrySchema>;

/**
 * `/etc/opscrew/host.json`: the apps set up on the server (sorted), what OpsCrew changed on it
 * and the values it replaced. No secrets.
 */
export const HostRecordSchema = z.object({
  schemaVersion: z.literal(1),
  apps: z.array(z.string()),
  opscrewVersion: z.string(),
  changes: z.array(HostRecordEntrySchema),
  /**
   * The app that turned each add-on on (one of each per server); absent while it is off. The
   * host plan's app names the environment too (`<app>-<env>` outside prod), so `monitoring` says
   * which app and environment own the stack.
   */
  addons: z
    .object({
      beszel: z.string().optional(),
      /** Single app (legacy or 1 owner) or sorted array of participating apps (feature 072). */
      alloy: z.union([z.string(), z.array(z.string())]).optional(),
      monitoring: z.string().optional(),
    })
    .optional(),
  /**
   * The app whose private network each of OpsCrew's WireGuard interfaces is, by interface, so a
   * second app's network never touches the first one's.
   */
  networks: z.record(z.string(), z.string()).optional(),
});
export type HostRecord = z.infer<typeof HostRecordSchema>;

/** Normalizes `addons.alloy` (legacy single string or multi-app array) into a list of app names. */
export function alloyOwners(addons: HostRecord["addons"] | undefined): string[] {
  const value = addons?.alloy;
  if (value === undefined) return [];
  return Array.isArray(value) ? [...value] : [value];
}

const ListenerSchema = z.object({
  proto: z.enum(["tcp", "udp"]),
  address: z.string(),
  port: z.number().int(),
  process: z.string(),
  /** Present only when every socket owner belongs to the same managed game service. */
  linuxGsmApp: AppNameSchema.optional(),
});
export type Listener = z.infer<typeof ListenerSchema>;

const DirSchema = z.object({
  path: z.string(),
  kind: z.enum(["absent", "dir", "link", "other"]),
  owner: z.string().optional(),
  group: z.string().optional(),
  mode: z.string().optional(),
  entries: z.number().int().optional(),
});
export type DirFact = z.infer<typeof DirSchema>;

/** A service's env file in the app's folder: `<service>.env`, by the plan's service name. */
export const ServiceEnvFileSchema = z.templateLiteral([
  z.string().regex(/^[a-z][a-z0-9-]*$/),
  ".env",
]);

const RuntimeFileSchema = z.object({
  /** The app the file belongs to (where it is: `runtimeFilePath`). */
  app: z.string(),
  name: z.union([z.enum(RUNTIME_FILE_NAMES), ServiceEnvFileSchema]),
  /** `link` is a symbolic link (never followed), `other` neither a regular file nor a link. */
  kind: z.enum(["absent", "file", "link", "other"]),
  owner: z.string().optional(),
  group: z.string().optional(),
  /** Octal permission bits as `stat -c %a` prints them (`600`, `644`). */
  mode: z.string().optional(),
  /** SHA-256 of the file; only for {@link HASHED_RUNTIME_FILES}, otherwise null. */
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
export type RuntimeFileFact = z.infer<typeof RuntimeFileSchema>;

const AddonSchema = z.object({
  /** OpsCrew's compose file for the add-on exists. */
  installed: z.boolean(),
  /** SHA-256 of that compose file, null when absent. */
  composeSha256: z.string().nullable(),
  /** A container of the add-on's Compose project is running. */
  running: z.boolean(),
  /**
   * cloudflared: the token env file; Portainer: the one-time admin password file; Beszel and
   * Alloy: their `data/` folder (Beszel's history, kept after it was turned off with keepData).
   */
  secretFile: z.boolean(),
  /** A volume of the add-on's Compose project exists (Portainer: an admin may already exist). */
  dataVolume: z.boolean(),
  /** Tunnel connector: the tunnel id recorded next to it (`tunnel.id`), null when absent. */
  tunnelId: z.string().nullable(),
});
export type AddonFact = z.infer<typeof AddonSchema>;

/** An add-on that is not on the server. */
const NO_ADDON: AddonFact = {
  installed: false,
  composeSha256: null,
  running: false,
  secretFile: false,
  dataVolume: false,
  tunnelId: null,
};

/** An app's Cloudflare Tunnel connector (`/srv/opscrew/cloudflared/<app>`, project `<app>-tunnel`). */
const TunnelSchema = AddonSchema.extend({ app: z.string() });

/** Inspected state of `/srv/runners/<app>/.sops` (feature 116, FR-11608; never reads `age.key`). */
export const RunnerSopsFactSchema = z.object({
  keyPresent: z.boolean(),
  keyMode: z.string().nullable(),
  recipient: z.string().nullable(),
  sopsSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** The runner's GnuPG home (feature 127), when it has one; `whole`: with a key deploy can use. */
  gpg: z
    .object({
      whole: z.boolean(),
      fingerprint: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
  /** The copies of shared keys it was given (feature 127), by what names them; absent for none. */
  given: z
    .array(z.object({ tool: SharedKeyToolSchema, id: RunnerKeyIdSchema, whole: z.boolean() }))
    .optional(),
});
export type RunnerSopsFact = z.infer<typeof RunnerSopsFactSchema>;

/** An app's runner in `/srv/runners/<app>`: GitHub's, or another Git platform's (`platform`). */
const RunnerSchema = z.object({
  app: z.string(),
  /** It registered with GitHub (`config.sh` wrote `.runner`). */
  registered: z.boolean(),
  /** deploy's systemd user service `opscrew-runner-<app>.service` is active. */
  active: z.boolean(),
  /** That service's unit is the one OpsCrew writes now (`runnerUnitText`); false without one. */
  unitCurrent: z.boolean(),
  /** `bin/Runner.Listener --version`, null when it could not be read. */
  version: z.string().nullable(),
  /** The label and repository it was registered with (OpsCrew's `.opscrew-runner`), or null. */
  label: z.string().nullable(),
  repositoryUrl: z.string().nullable(),
  /** The Git platform whose runner it is (OpsCrew's `.opscrew-platform-runner`); absent: GitHub. */
  platform: z.enum(PLATFORM_RUNNER_IDS).optional(),
  /** The runner's id on that platform, once it registered. */
  id: z.number().int().positive().optional(),
  /** Runner's local age key and pinned `sops` binary in `.sops/`, when present. */
  sops: RunnerSopsFactSchema.optional(),
});
export type RunnerFact = z.infer<typeof RunnerSchema>;

const WebFilterRulesSchema = z.object({
  /** OpsCrew's chain `OPSCREW-WEB`, null when it does not exist. */
  chain: z
    .object({ sources: z.array(z.string()), dropsRest: z.boolean(), other: z.number().int() })
    .nullable(),
  /** Docker's `DOCKER-USER` chain and OpsCrew's jumps from it. */
  dockerUser: z.object({
    exists: z.boolean(),
    leading: z.array(z.string()),
    jumps: z.number().int(),
  }),
});
export type WebFilterRules = z.infer<typeof WebFilterRulesSchema>;

/** What the server says about Docker's firewall and OpsCrew's web filter (the `web-filter` step). */
export const WebFilterFactsSchema = z.object({
  /**
   * How Docker filters its published ports: with iptables (the default; `DOCKER-USER` exists), its
   * nftables backend (`firewall-backend: nftables`, no `DOCKER-USER`), or not at all (`iptables:
   * false`).
   */
  backend: z.enum(["iptables", "nftables", "off"]),
  /**
   * SHA-256 of OpsCrew's script, unit and Docker drop-in; null when the file is absent. The unit's
   * nftables drop-in too, absent when there is none (a filter set up before it).
   */
  files: z.object({
    script: z.string().nullable(),
    unit: z.string().nullable(),
    dropIn: z.string().nullable(),
    nftDropIn: z.string().optional(),
  }),
  /** `systemctl is-enabled` / `is-active` of `opscrew-web-filter.service`. */
  enabled: z.boolean(),
  active: z.boolean(),
  /** OpsCrew's IPv4 rules. */
  rules4: WebFilterRulesSchema,
  /**
   * SHA-256 of OpsCrew's IPv6 table `inet opscrew-web` as nft lists it (`table6_hash`, never an
   * address); absent when there is no such table.
   */
  table6: z.string().optional(),
});
export type WebFilterFacts = z.infer<typeof WebFilterFactsSchema>;

/**
 * OpsCrew's private networks on the server (the `network` and `network-filter` steps), read as
 * root: Docker's drop-in, each OpsCrew interface with a configuration in /etc/wireguard, and each
 * interface's filter with a script. Their ufw rules are in `firewall.ufwRules`.
 */
export const NetworkFactsSchema = z.object({
  /** SHA-256 of Docker's drop-in for OpsCrew's interfaces, null when absent. */
  dropIn: z.string().nullable(),
  interfaces: z.array(
    z.object({
      name: z.string(),
      /** SHA-256 of its configuration. */
      config: z.string(),
      /** The public key of its key file (`wg pubkey`), null without one. */
      publicKey: z.string().nullable(),
      /** `wg-quick@<if>` is enabled, and active. */
      enabled: z.boolean(),
      active: z.boolean(),
      /** Its IPv4 addresses, such as `10.200.4.1/24`. */
      addresses: z.array(z.string()),
      /** Its peers' public keys (`wg show <if> peers`). */
      peers: z.array(z.string()),
      /** Public keys of peers that currently have a non-empty preshared key loaded (never the PSK). */
      presharedPeers: z.array(z.string()).optional(),
    }),
  ),
  /** SHA-256 of the network filter's templated unit, null when absent. */
  filterUnit: z.string().nullable().default(null),
  filters: z
    .array(
      z.object({
        /** The interface the filter is for. */
        name: z.string(),
        /** SHA-256 of its script and of Docker's drop-in for it, null when absent. */
        script: z.string().nullable(),
        dropIn: z.string().nullable(),
        /** Its unit instance is enabled, and active. */
        enabled: z.boolean(),
        active: z.boolean(),
        /** `DOCKER-USER` jumps to its chain. */
        jump: z.boolean(),
        /** Its chain's rules: each filtered port with the sources it accepts. */
        rules: z.array(z.object({ port: z.number(), sources: z.array(z.string()) })),
      }),
    )
    .default([]),
});
export type NetworkFacts = z.infer<typeof NetworkFactsSchema>;

/**
 * The block device a folder lives on (`findmnt -n -o SOURCE -T <folder>`): the mounted source
 * without a subvolume, its disk, and what the disk is. An `mmcblk` disk is an SD card (`sd`) or
 * eMMC (`mmc`) by `/sys/block/<disk>/device/type`, or `mmc-unknown` when that file says neither.
 */
export const StorageDeviceSchema = z.object({
  source: z.string().min(1),
  disk: z.string().min(1),
  kind: z.enum(["sd", "mmc", "mmc-unknown", "other"]),
});
export type StorageDevice = z.infer<typeof StorageDeviceSchema>;

/**
 * `/etc/opscrew/dns-updater/<app>.json`, the address updater's config (feature 029): no secret and
 * no address.
 */
export const DnsUpdaterConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  app: AppNameSchema,
  zoneId: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1).max(253),
  proxied: z.boolean(),
  ipv4: z.boolean(),
  ipv6: z.boolean(),
});
export type DnsUpdaterConfig = z.infer<typeof DnsUpdaterConfigSchema>;

/** A file's permission bits as `stat -c %a` prints them (`600`), and its owner. */
const FileModeSchema = z.object({ mode: z.string(), owner: z.string() });

/** A file's mode, owner and SHA-256. */
const HashedFileSchema = FileModeSchema.extend({ sha256: z.string().regex(/^[0-9a-f]{64}$/) });

/**
 * One instance of the address updater on the server, as inspection reads it: its config when it
 * parses as the updater's own (null otherwise), the config file's mode and owner, its token file's
 * mode, owner and SHA-256 (never its content), its timer, and its state file's JSON (at most 4 KiB,
 * not yet validated: its reader checks it with `DnsUpdaterStateSchema`), null when absent or
 * unreadable.
 */
export const DnsUpdaterFactSchema = z.object({
  app: AppNameSchema,
  config: DnsUpdaterConfigSchema.nullable(),
  configFile: FileModeSchema,
  token: z.object({
    present: z.boolean(),
    /** Octal permission bits as `stat -c %a` prints them, "" without the file. */
    mode: z.string(),
    owner: z.string(),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
  }),
  timer: z.object({ enabled: z.boolean(), active: z.boolean() }),
  state: z.unknown().nullable(),
});
export type DnsUpdaterFact = z.infer<typeof DnsUpdaterFactSchema>;

/**
 * The updater's shared files, as inspection reads them: the script's version (its line 2, null
 * without it), the script's and the two template units' mode, owner and SHA-256, and the config
 * folder's mode and owner; each null when absent.
 */
export const DnsUpdaterFilesSchema = z.object({
  version: z.number().int().positive().nullable(),
  script: HashedFileSchema.nullable(),
  service: HashedFileSchema.nullable(),
  timer: HashedFileSchema.nullable(),
  dir: FileModeSchema.nullable(),
});
export type DnsUpdaterFiles = z.infer<typeof DnsUpdaterFilesSchema>;

/**
 * The uptime report on the server (feature 046), as inspection reads it as root: the script's
 * version (its line 2, null without it), the script's and the two template units' mode, owner and
 * SHA-256, the config folder's mode and owner (each null when absent), whether `curl` and
 * `openssl` are there, and each instance (`<hex16>`, one per environment) by its config: the
 * config's app line, the config's and the key file's mode, owner and SHA-256 (never the key) and
 * its timer.
 */
export const UptimeReportFactsSchema = z.object({
  version: z.number().int().positive().nullable(),
  script: HashedFileSchema.nullable(),
  service: HashedFileSchema.nullable(),
  timer: HashedFileSchema.nullable(),
  dir: FileModeSchema.nullable(),
  tools: z.object({ curl: z.boolean(), openssl: z.boolean() }),
  instances: z.array(
    z.object({
      instance: z.string().regex(/^[0-9a-f]{16}$/),
      /** The config's `app=` line, null without a valid one. */
      app: AppNameSchema.nullable(),
      config: HashedFileSchema,
      key: HashedFileSchema.nullable(),
      timer: z.object({ enabled: z.boolean(), active: z.boolean() }),
    }),
  ),
});
export type UptimeReportFacts = z.infer<typeof UptimeReportFactsSchema>;

/**
 * The crash-loop rollback controller on the server (ADR 0042 Follow-up PR 3), as read-only
 * inspection reads it: shared script/bundle/units mode, owner and SHA-256, script version, and
 * each app's drop-ins, recipe file, timer state, pause marker, and disarmed flag.
 */
export const CrashLoopFactsSchema = z.object({
  version: z.number().int().positive().nullable(),
  script: HashedFileSchema.nullable(),
  bundle: HashedFileSchema.nullable(),
  service: HashedFileSchema.nullable(),
  timer: HashedFileSchema.nullable(),
  instances: z.array(
    z.object({
      app: AppNameSchema,
      dropIn: HashedFileSchema.nullable(),
      timerDropIn: HashedFileSchema.nullable(),
      recipe: HashedFileSchema.nullable(),
      timer: z.object({ enabled: z.boolean(), active: z.boolean() }),
      paused: z.boolean(),
      disarmed: z.boolean(),
    }),
  ),
});
export type CrashLoopFacts = z.infer<typeof CrashLoopFactsSchema>;

/**
 * The bounded autoscaling controller on the server (ADR 0042 Follow-up PR 6), as read-only
 * inspection reads it: shared script/bundle/units mode, owner and SHA-256, script version, and
 * each app's drop-ins, recipe file, and timer state.
 */
export const AutoscaleFactsSchema = z.object({
  version: z.number().int().positive().nullable(),
  script: HashedFileSchema.nullable(),
  bundle: HashedFileSchema.nullable(),
  service: HashedFileSchema.nullable(),
  timer: HashedFileSchema.nullable(),
  instances: z.array(
    z.object({
      app: AppNameSchema,
      dropIn: HashedFileSchema.nullable(),
      timerDropIn: HashedFileSchema.nullable(),
      recipe: HashedFileSchema.nullable(),
      timer: z.object({ enabled: z.boolean(), active: z.boolean() }),
    }),
  ),
  /**
   * The program for servers on demand: every file of it that is there, the apps whose timer is on, and
   * by app and server the public key of each server that `app` made a key and a first-boot file for.
   */
  pool: z
    .object({
      files: z.record(z.string(), HashedFileSchema),
      timers: z.record(z.string(), z.boolean()),
      /** The apps whose credential is there, with or without the program. */
      tokens: z.array(AppNameSchema).optional(),
      /** The apps with settings for the copies on such servers, with or without the program. */
      sets: z.array(AppNameSchema).optional(),
      /** The apps with a release for those copies: none before the first deploy with a pool. */
      releases: z.array(AppNameSchema).optional(),
      /** By app, the provider and the location where an install made, tried and deleted a server. */
      rehearsed: z.record(z.string(), z.string()).optional(),
      /** The apps whose pool a removal began to take away. */
      going: z.array(AppNameSchema).optional(),
      /** By app, what the program's last list had of the pool; no id where only an address or a disk is there. */
      listed: z
        .record(z.string(), z.array(z.object({ name: z.string(), id: z.string().optional() })))
        .optional(),
      keys: z.record(z.string(), z.record(z.string(), z.string())).optional(),
      /** Each app's installed recipe: the pool's own id, where its servers are, and their names. */
      recipes: z
        .record(
          z.string(),
          z.object({
            poolId: PoolIdSchema,
            provider: z.string(),
            location: z.string(),
            slots: z.array(z.string()),
          }),
        )
        .optional(),
    })
    .optional(),
});
export type AutoscaleFacts = z.infer<typeof AutoscaleFactsSchema>;

/** What is on the server now (`inspectTuning`). */
export const TuningFactsSchema = z.object({
  /** The value the kernel uses; none for a setting this server doesn't have. */
  live: z.record(z.string(), z.string()),
  /** What each app asks for. */
  apps: z.array(z.object({ app: AppNameSchema, settings: z.record(z.string(), z.string()) })),
  /** The settings OpsCrew changed: the value from before, and the ones it set, newest first. */
  state: z.array(
    z.object({
      key: z.string(),
      before: z.string().regex(TUNING_VALUE),
      set: z.array(z.string().regex(TUNING_VALUE)).min(1),
    }),
  ),
  /** The SHA-256 of each file, `null` when it isn't there. */
  files: z.object({
    sysctl: z.string().nullable(),
    modules: z.string().nullable(),
    unit: z.string().nullable(),
  }),
  /** The unit runs at every start. */
  enabled: z.boolean(),
  /** Settings in OpsCrew's own files there that this version doesn't know: a newer one's. */
  unknown: z.array(z.string()).optional(),
  /**
   * What the server's other sysctl files set at every start, before or after OpsCrew's file: the
   * last one of each kind that names the setting, which is the one that counts.
   */
  others: z
    .array(
      z.object({
        key: z.string(),
        value: z.string(),
        file: z.string(),
        when: z.enum(["earlier", "later"]),
      }),
    )
    .optional(),
});
export type TuningFacts = z.infer<typeof TuningFactsSchema>;

/** Facts about the server found by `inspectHost`; read-only, zod-validated. */
export const HostFactsSchema = z.object({
  /** The admin login OpsCrew connected as. */
  user: z.string(),
  /**
   * How the login becomes root (`docker`: only through Docker, see `HostPrivilege`). Without root
   * or sudo, inspection runs as the login and the facts that need root are missing.
   */
  privilege: z.enum(["root", "sudo", "docker", "sudo-password", "none"]),
  os: z.object({
    id: z.string(),
    versionId: z.string(),
    prettyName: z.string(),
  }),
  /** `dpkg --print-architecture` (amd64, arm64, ...), empty when unknown. */
  arch: z.string(),
  /** `uname -m`. */
  machine: z.string(),
  cpus: z.number().int().nonnegative(),
  /** The CPU flags in /proc/cpuinfo include `avx` (x86 only; MongoDB 5 and later need it). */
  avx: z.boolean(),
  /**
   * The running Linux kernel, which MongoDB refuses for some versions: `uname -r`, and on Ubuntu's
   * 7.0 kernels the kernel project's version it comes from (/proc/version_signature). Absent when
   * it could not be read, and in an inspection from before OpsCrew read it.
   */
  kernel: z.object({ release: z.string(), upstream: z.string().optional() }).optional(),
  memoryBytes: z.number().nonnegative(),
  diskFreeBytes: z.number().nonnegative(),
  systemd: z.boolean(),
  /** `flock` (util-linux) is there: the automatic undo and its cancel take turns with it. */
  flock: z.boolean(),
  /** False when the server has no `gpg`, which opens a git-secret file; absent when it has. */
  gpg: z.literal(false).optional(),
  /**
   * Global addresses of the server's real interfaces (not container bridges or VPNs), and whether
   * the internet could reach each one. Local state only: never write them to committed files.
   */
  addresses: z.array(
    z.object({
      interface: z.string(),
      family: z.enum(["ipv4", "ipv6"]),
      address: z.string(),
      public: z.boolean(),
    }),
  ),
  /** Effective sshd settings (`sshd -T`); null when they could not be read. */
  sshd: z
    .object({
      ports: z.array(z.number().int()),
      /** The ports of its `ListenAddress` lines (sshd listens only there when it has any). */
      listenPorts: z.array(z.number().int()).default([]),
      passwordAuthentication: z.boolean(),
      kbdInteractiveAuthentication: z.boolean(),
      /** Normalised: `without-password` is reported as `prohibit-password`. */
      permitRootLogin: z.string(),
      authenticationMethods: z.string(),
      allowUsers: z.array(z.string()),
      allowGroups: z.array(z.string()),
      denyUsers: z.array(z.string()),
      denyGroups: z.array(z.string()),
      authorizedKeysCommand: z.boolean(),
      /** Global `AllowTcpForwarding` (the Portainer tunnel command needs local forwarding). */
      allowTcpForwarding: z.string(),
      /** `/etc/ssh/sshd_config` includes `/etc/ssh/sshd_config.d/*.conf`. */
      dropInIncluded: z.boolean(),
      /** Content of OpsCrew's drop-in, null when absent. */
      dropIn: z.string().nullable(),
      /** OpenSSH's version from `ssh -V`, such as `9.6`; null when it could not be read. */
      version: z.string().nullable(),
    })
    .nullable(),
  listeners: z.array(ListenerSchema),
  /** The server's WireGuard interfaces (OpsCrew's and any other), read without root. */
  wireguardInterfaces: z.array(z.string()).default([]),
  /** The UDP ports something listens on (`listeners`), sorted, so a network picks a free one. */
  udpPortsInUse: z.array(z.number().int()).default([]),
  /**
   * The server's IPv4 routes (main table, without the default route), read without root, each as
   * `<network>` or `<network> dev <interface>` (a single address without `/32`).
   */
  ipv4Routes: z.array(z.string()).default([]),
  /**
   * OpsCrew's private networks, read as root the way the apply becomes root (through Docker only
   * when `inspectHost` was given the image; ufw's rules are then read that way too); null when
   * inspection could not become root.
   */
  network: NetworkFactsSchema.nullable().default(null),
  firewall: z.object({
    ufw: z.enum(["absent", "inactive", "active"]),
    /** `ufw show added` rules without the `ufw ` prefix, e.g. `allow 22/tcp`. */
    ufwRules: z.array(z.object({ rule: z.string(), comment: z.string().nullable() })),
    /** Default policies from `/etc/default/ufw` (`allow`, `deny`, `reject`), null when unknown. */
    ufwDefaults: z
      .object({ incoming: z.string(), outgoing: z.string(), routed: z.string() })
      .nullable(),
    /** Whether ufw filters IPv6 too (`IPV6=` in `/etc/default/ufw`), null when unknown. */
    ufwIpv6: z.boolean().nullable().optional(),
    /** Plain descriptions of other firewalls found (firewalld, nftables, iptables rules). */
    foreign: z.array(z.string()),
  }),
  docker: z.object({
    kind: z.enum(["absent", "docker-repo", "snap", "podman", "distro", "other"]),
    /** Docker Engine version (`28.5.1`), null when unknown. */
    version: z.string().nullable(),
    running: z.boolean(),
    composePlugin: z.boolean(),
    buildxPlugin: z.boolean(),
    /** Installed packages Docker lists as conflicting with Docker Engine. */
    conflicting: z.array(z.string()),
    /** apt source files that point at download.docker.com. */
    sources: z.array(z.string()),
    /** dockerd flags in its unit (`--log-driver`, ...) that daemon.json would duplicate. */
    daemonFlags: z.array(z.string()),
    /** The node is part of an active Swarm (live-restore cannot be used). */
    swarm: z.boolean(),
    /** Swarm stack names on this host (manager only; omitted when none or not a Swarm manager). */
    swarmStacks: z.array(z.string()).optional(),
    /** True when the host is an active Swarm manager and `docker stack ls` failed. */
    swarmStacksCheckFailed: z.literal(true).optional(),
  }),
  /** All containers (running or not) with their Compose project label and Docker networks. */
  containers: z.array(
    z.object({
      name: z.string(),
      project: z.string(),
      ports: z.string(),
      running: z.boolean(),
      networks: z.array(z.string()).optional(),
    }),
  ),
  /** Compose projects that own at least one volume. */
  volumeProjects: z.array(z.string()),
  /**
   * Ways users log in that OpsCrew cannot see keys or passwords for (directory services in
   * nsswitch or PAM, sshd's AuthorizedKeysCommand). Turning passwords off needs an explicit choice.
   */
  directoryLogins: z.array(z.string()),
  /** dpkg was interrupted (`/var/lib/dpkg/updates` is not empty). */
  dpkgInterrupted: z.boolean(),
  /** Login users (root and uid >= 1000 with a login shell). */
  loginUsers: z.array(
    z.object({
      name: z.string(),
      uid: z.number().int(),
      password: z.boolean(),
      keys: z.boolean(),
    }),
  ),
  /**
   * The deploy user: its groups, and the lines of its authorized_keys other than the
   * scheduled checks' keys in OpsCrew's form (`CHECK_KEY_LINE_RE`), whose repositories
   * (`owner/repo`) are `checkKeys`, and the preview keys in OpsCrew's form
   * (`PREVIEW_KEY_LINE_RE`), whose whole lines are `previewKeys`.
   */
  deployUser: z
    .object({
      groups: z.array(z.string()),
      keys: z.array(z.string()),
      checkKeys: z.array(z.string()).optional(),
      /** Those of `checkKeys` whose command also reads a standby and the controllers' runs; absent for none. */
      standbyCheckKeys: z.array(z.string()).optional(),
      previewKeys: z.array(z.string()).optional(),
      copyControlKeys: z.array(z.string()).optional(),
    })
    .nullable(),
  packages: z.object({
    ufw: z.boolean(),
    unattendedUpgrades: z.boolean(),
    curl: z.boolean(),
    fail2ban: z.boolean(),
    /** The address updater's script needs jq. */
    jq: z.boolean().optional(),
  }),
  /** Effective `APT::Periodic::Update-Package-Lists` and `Unattended-Upgrade` are both "1". */
  autoUpgrades: z.boolean(),
  /** `systemctl is-enabled unattended-upgrades` says enabled (what `opscrew secure` checks). */
  autoUpgradesService: z.boolean(),
  /** `/etc/docker/daemon.json`: absent, OpsCrew's settings, or the user's own. */
  dockerDaemonJson: z.enum(["absent", "opscrew", "other"]),
  fail2ban: z.object({
    active: z.boolean(),
    /** Content of OpsCrew's jail file, null when absent. */
    jail: z.string().nullable(),
    /** An `sshd` jail is running (OpsCrew's or the user's own). */
    sshdJail: z.boolean(),
  }),
  /** `/var/lib/opscrew-ready` exists (the setup finished). */
  ready: z.boolean(),
  /**
   * The kernel settings a host plan may raise ({@link HOST_SYSCTL_KEYS}): the values the kernel
   * uses now (`live`), and those OpsCrew's file in `/etc/sysctl.d` sets (`file`), by key.
   */
  sysctl: z
    .object({
      live: z.record(z.string(), z.number().int()),
      file: z.record(z.string(), z.number().int()),
    })
    .default({ live: {}, file: {} }),
  /**
   * The server has an IPv6 route to the internet, IPv6 forwarding is on, and the user approved it
   * for OpsCrew's Docker networks (`IPV6_APPROVED_FILE`).
   */
  ipv6: z
    .object({ route: z.boolean(), forwarding: z.boolean(), approved: z.boolean() })
    .default({ route: false, forwarding: false, approved: false }),
  /**
   * The shared folders (`/srv/edge`, `/srv/apps`, `/srv/data`) and the runners' parent
   * (`/srv/runners`), always listed, then every app's folder found in `/srv/apps` and `/srv/data`
   * (only those that exist).
   */
  dirs: z.array(DirSchema),
  /**
   * OpsCrew's runtime files of each app with a folder (see {@link RUNTIME_FILE_NAMES}): checksums
   * of the rendered ones, only presence, owner and mode of the ones that hold secrets.
   */
  runtimeFiles: z.array(RuntimeFileSchema),
  /** Every OpsCrew app on the server, by name; `record` is null when its file is damaged. */
  apps: z.array(z.object({ name: z.string(), record: AppRecordSchema.nullable() })),
  record: HostRecordSchema.nullable(),
  recordDamaged: z.boolean(),
  /** Dead-man switches still waiting on the server (from an interrupted apply). */
  pendingUndo: z.object({
    sshd: z.boolean(),
    ufw: z.boolean(),
    sshFirewall: z.boolean().default(false),
  }),
  /** Each app's tunnel connector whose folder exists, by app (see {@link tunnelOf}). */
  tunnels: z.array(TunnelSchema),
  portainer: AddonSchema,
  /** The monitoring add-ons in their folders of /srv/opscrew/addons (which app has each: `record`). */
  addons: z
    .object({ beszel: AddonSchema, alloy: AddonSchema, monitoring: AddonSchema })
    .default({ beszel: NO_ADDON, alloy: NO_ADDON, monitoring: NO_ADDON }),
  /**
   * The monitoring stack (project `opscrew-monitoring`), in its folder on a server the user owns
   * or one OpsCrew created: its containers, and the SHA-256 of each of its files by path in the
   * folder (never its password file). Absent when neither its folder nor a container is there.
   */
  monitoring: z
    .object({
      containers: z.array(z.object({ name: z.string(), running: z.boolean() })),
      files: z.record(StackPathSchema, z.string().regex(/^[0-9a-f]{64}$/)),
      /** Grafana's password file is there and not empty (never read). */
      credential: z.boolean().default(false),
    })
    .optional(),
  /**
   * This server's Grafana Alloy (feature 017's add-on, or one with destinations): where it sends,
   * the SHA-256 of each file in its folder but its secret files and dot-files, and the Postgres
   * host its monitoring login's data source names (never the rest of it). An Alloy whose step
   * named no destinations sends to Grafana Cloud only. Absent without Alloy.
   */
  alloy: z
    .object({
      destinations: z.array(z.enum(ALLOY_DESTINATIONS)),
      files: z.record(AddonFileNameSchema, z.string().regex(/^[0-9a-f]{64}$/)).default({}),
      postgresHost: z.string().optional(),
      /** True when Alloy runs in the multi-app shared folder layout (`conf.d/`, feature 072). */
      shared: z.boolean().optional(),
      /** Version stamp of the shared server files (`00-server.alloy`, `Caddyfile`, `compose.yaml.tmpl`). */
      sharedVersion: z.number().int().nonnegative().optional(),
      /** Per-app state in shared mode, keyed by app name. */
      apps: z
        .record(
          AppNameSchema,
          z.object({
            destinations: z.array(z.enum(ALLOY_DESTINATIONS)),
            files: z.record(AddonFileNameSchema, z.string().regex(/^[0-9a-f]{64}$/)).default({}),
            postgresHost: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  /** Each app's GitHub Actions runner whose folder exists (see {@link runnerOf}). */
  runners: z.array(RunnerSchema).default([]),
  /**
   * Each preview environment's recipe (feature 022): an app folder in /srv/apps with the preview
   * command (`bin/opscrew-preview`), by app, with the SHA-256 of each recipe file by path (never
   * its values, log or dot-files), whether its values file is there (never read), the deploy
   * user's cron lines that run its cleanup, and its previews' pull request numbers (the folders
   * `/srv/apps/<app>-pr-<n>`), in order; `tls`: the previews' certificate and key
   * (`/srv/edge/tls/<app>/origin.pem` and `origin.key`) are both there (never read).
   */
  previews: z
    .array(
      z.object({
        app: z.string(),
        files: z.record(RecipePathSchema, z.string().regex(/^[0-9a-f]{64}$/)),
        values: z.boolean(),
        tls: z.boolean(),
        cron: z.array(z.string()),
        numbers: z.array(z.number().int().positive()),
      }),
    )
    .default([]),
  /**
   * The apps whose scheduled snapshots (feature 024) have their line in the deploy user's crontab
   * (one ending in `snapshotScheduleTag(app)`), in order.
   */
  snapshotSchedules: z.array(z.string()).default([]),
  /** The apps whose folder holds a snapshots folder (`snapshotsDir(app)`, not a link), in order. */
  snapshotDirs: z.array(z.string()).default([]),
  /**
   * The game-server agent's data folders and log (`GAME_DATA_ENTRIES`) in the apps' folders, each
   * a folder or a file, not a link: `/srv/apps/<app>/<name>`, by app, in order.
   */
  gameData: z.array(GameDataEntrySchema).default([]),
  /** Root-owned game-server bounds manifest SHA-256 digests already on the server, keyed by app name. */
  gameAgentBounds: z.record(z.string(), z.string()).optional(),
  /** Managed native game agent units, including inactive ones needing teardown. */
  nativeGameAgents: z.array(AppNameSchema).optional(),
  /**
   * The apps' bare-metal LinuxGSM game servers (feature 082), by app: whether OpsCrew's unit
   * (`opscrew-gamesrv-<app>.service`), the game home (`/srv/gamesrv/<app>`), the empty
   * environment file older versions created (`/etc/opscrew/gamesrv/<app>.env`) and the read-only
   * journal helper or its sudoers rule (`opscrew-linuxgsm-journal-<app>`) are there, and whether
   * a Steam login OpsCrew wrote is in the game's files (#636).
   */
  linuxGsm: z
    .array(
      z.object({
        app: AppNameSchema,
        unit: z.boolean(),
        home: z.boolean(),
        env: z.literal(true).optional(),
        journal: z.literal(true).optional(),
        steam: z.literal(true).optional(),
      }),
    )
    .optional(),
  /** The game users (`gamesrv-…`) the server has, which a teardown with the data deletes. */
  linuxGsmUsers: z.array(z.string().regex(/^gamesrv-[a-z0-9][a-z0-9-]{0,23}$/)).optional(),
  /** Copy-control forced command script on a copy server (`/usr/local/sbin/opscrew-copy-control`, ADR 0042). */
  copyControl: z
    .object({
      version: z.number().int().positive().nullable(),
      script: HashedFileSchema.nullable(),
    })
    .optional(),
  /**
   * Each app's scheduled restore drills (the `drills` step), by app, in order: `recipe`, its folder
   * has `.drill-recipe/` (not a link), with the SHA-256 of each file there by path (never
   * `values.env` or dot-files); `values`, the mode and SHA-256 of its `values.env` (never its
   * content), null without one; `cron`, the deploy user's lines that end in `drillScheduleTag(app)`;
   * and `left`, a drill's copy is there (`.drill/` in the folder, or `/srv/data/<app>-drill`).
   */
  drills: z
    .array(
      z.object({
        app: z.string(),
        recipe: z.boolean(),
        files: z.record(RecipePathSchema, z.string().regex(/^[0-9a-f]{64}$/)),
        values: z
          .object({ mode: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
          .nullable(),
        cron: z.array(z.string()),
        left: z.boolean(),
      }),
    )
    .default([]),
  /** Docker's firewall and OpsCrew's web filter. */
  webFilter: WebFilterFactsSchema,
  /**
   * OpsCrew's SSH connection (`$SSH_CONNECTION`): the address it comes from and the server's port
   * it reaches; null when it could not be read. Local state only: never write it to committed
   * files.
   */
  sshClient: z.object({ address: z.string(), port: z.number().int() }).nullable().default(null),
  /** OpsCrew's SSH firewall on a runner machine (the `ssh-firewall` step). */
  sshFirewall: z
    .object({
      /** The `nft` command is there. */
      nft: z.boolean(),
      /** OpsCrew's table `inet opscrew` as `nft_table` prints it, null when there is none. */
      table: z.string().nullable(),
      /** SHA-256 of OpsCrew's rules file and unit; null when the file is absent. */
      files: z.object({ rules: z.string().nullable(), unit: z.string().nullable() }),
      /** `systemctl is-enabled opscrew-ssh-firewall.service` says enabled. */
      enabled: z.boolean(),
    })
    .default({ nft: false, table: null, files: { rules: null, unit: null }, enabled: false }),
  /** `/proc/device-tree/model` ("Raspberry Pi 5 Model B Rev 1.0"), null without one. */
  board: z.string().nullable().optional(),
  /** The devices of `/srv` (or `/` without it) and of Docker's data root, null when unknown. */
  storage: z
    .object({ srv: StorageDeviceSchema.nullable(), docker: StorageDeviceSchema.nullable() })
    .optional(),
  /**
   * Under-voltage on a Raspberry Pi, from `vcgencmd get_throttled` (bit 0 now, bit 16 since boot),
   * else this boot's kernel log; null when neither could be read.
   */
  power: z
    .object({
      underVoltageNow: z.boolean(),
      underVoltageSinceBoot: z.boolean(),
      source: z.enum(["vcgencmd", "kernel-log"]),
    })
    .nullable()
    .optional(),
  /** The address updater's instances (one per app config in `/etc/opscrew/dns-updater`), by app. */
  dnsUpdaters: z.array(DnsUpdaterFactSchema).optional(),
  /** The address updater's shared script, units and config folder. */
  dnsUpdaterFiles: DnsUpdaterFilesSchema.optional(),
  /** The uptime report's script, units and instances (read as root: partial without it). */
  uptimeReport: UptimeReportFactsSchema.optional(),
  /** The crash-loop rollback controller's shared files and per-app instances (ADR 0042 PR 3). */
  crashLoop: CrashLoopFactsSchema.optional(),
  /** The kernel settings OpsCrew tunes, and what it changed of them (feature 106). */
  tuning: TuningFactsSchema.optional(),
  /** The bounded autoscaling controller's shared files and per-app instances (ADR 0042 PR 6). */
  autoscale: AutoscaleFactsSchema.optional(),
  /** Tailscale/Headscale daemon and self-node state, read without root (feature 056). */
  tailscale: z
    .object({
      installed: z.boolean(),
      running: z.boolean(),
      backendState: z.string().nullable(),
      hostname: z.string().nullable(),
      ips: z.array(z.string()),
      dnsName: z.string().nullable(),
      tags: z.array(z.string()),
      headscaleInstalled: z.boolean().default(false),
      controlUrl: z.string().nullable().optional(),
      netfilterMode: z.string().nullable().optional(),
      dockerDropInPresent: z.boolean().optional(),
    })
    .optional(),
});

export type HostFacts = z.infer<typeof HostFactsSchema>;

/**
 * What `inspectRunners` reads as the deploy user on a server OpsCrew created: the server's
 * architecture, each app's runner, and whether its first boot prepared what a runner needs from
 * root (`prepared`: `/srv/runners` is deploy's to write, and deploy lingers), and each app's
 * scheduled restore drills as `HostFacts` has them (read as deploy, its own crontab).
 */
export const RunnerFactsSchema = HostFactsSchema.pick({
  arch: true,
  runners: true,
  drills: true,
  gpg: true,
}).extend({
  prepared: z.boolean(),
});
export type RunnerFacts = z.infer<typeof RunnerFactsSchema>;

/**
 * `app`'s tunnel connector as inspection found it in its folder; none without the folder (a
 * container of a project named `<app>-tunnel` alone may be another app's, so it never counts).
 */
export function tunnelOf(facts: Pick<HostFacts, "tunnels">, app: string): AddonFact {
  return facts.tunnels.find((tunnel) => tunnel.app === app) ?? NO_ADDON;
}

/** What each of the game agent's data entries holds. */
const GAME_DATA_WHAT: Record<(typeof GAME_DATA_ENTRIES)[number], string> = {
  "game-data": "the game's world and server files",
  "game-backups": "the game's backups",
  "game-config-recovery": "the game's config recovery copies",
  "game-agent.audit.jsonl": "the game agent's action log",
};

/**
 * `app`'s game-server agent data entries that inspection found in its folder, each said as "the
 * game's world and server files in /srv/apps/<app>/game-data" and the like, in order.
 */
export function gameDataOf(facts: Pick<HostFacts, "gameData">, app: string): string[] {
  return facts.gameData
    .filter((item) => item.app === app)
    .map((item) => `${GAME_DATA_WHAT[item.name]} in ${appDirs(app).app}/${item.name}`);
}

/** `app`'s runner as inspection found it in its folder, undefined without one. */
export function runnerOf(facts: Pick<HostFacts, "runners">, app: string): RunnerFact | undefined {
  return facts.runners.find((runner) => runner.app === app);
}

/** The records of the apps on the server that could be read (`HostFacts["apps"]`). */
export function readableRecords(apps: HostFacts["apps"]): AppRecord[] {
  return apps.flatMap((app) => (app.record === null ? [] : [app.record]));
}

/** The apps set up on the server (not those removed with their data kept), other than `app`. */
export function otherActiveApps(apps: HostFacts["apps"], app: string): AppRecord[] {
  return readableRecords(apps).filter((record) => record.app !== app && record.state === "active");
}

/**
 * Whether an app takes part in the way the apps on its server are served (spec 108, D4): it serves
 * the web, or has public ports, so callers use the server's own address. An app with neither, such
 * as a bot or a worker, fits every way of serving. `web` is `false` only for an app that serves no
 * web, in its record (`AppRecord.web`), its host plan and the first app's description alike.
 */
export function takesPartInServing(app: {
  web?: boolean | undefined;
  publicPorts?: readonly string[] | undefined;
}): boolean {
  return app.web !== false || (app.publicPorts?.length ?? 0) > 0;
}

/**
 * Whether an app's visitors reach the server's own web ports (spec 108, FR-10808): it serves the
 * web, and not through a tunnel. While one is set up on a server the user owns, its web rules in ufw
 * and its web filter are not another app's to remove. A record from before `web` was written counts
 * as one that serves the web.
 */
export function usesWebPorts(app: Pick<AppRecord, "web" | "access">): boolean {
  return app.web !== false && app.access !== "tunnel";
}

/** What a plan assumes about the other apps (`HostPlan.otherApps`): by name, sorted. */
export function assumedApps(others: readonly AppRecord[]): { app: string; deployKey: string }[] {
  return others
    .map((record) => ({ app: record.app, deployKey: record.deployKey }))
    .sort((a, b) => a.app.localeCompare(b.app));
}
