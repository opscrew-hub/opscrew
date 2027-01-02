import {
  BACKUP_STORAGE_PROVIDERS,
  type BackupStorageProviderId,
  CLOUD_PROVIDER_DECLARATIONS,
} from "@opscrew/contracts";
import { listText, orText } from "@opscrew/core";
import { z } from "zod";
import {
  AdminPortsSchema,
  checkAdminPorts,
  hasPublicAdminPorts,
  ProvisionedPublicAdminPageSchema,
} from "./admin-ports";
import { AppKeySchema, infraDirFor, workflowPathFor } from "./apps";
import { AwsTargetSchema, isAwsGravitonInstanceType } from "./aws";
import { AzureTargetSchema } from "./azure";
import {
  CICD_HOSTS,
  CICD_PROVIDERS,
  CICD_REGISTRIES,
  DEFAULT_CICD_PROVIDER,
  onGitHub,
} from "./cicd-hosts";
import { AppDependsOnSchema, CapAddSchema, CompanionsSchema, checkCompanions } from "./companions";
import { COMPILED_BUILD_FIELDS, compiledBuildIssues } from "./compiled-runtime";
import {
  APP_SERVER,
  ComponentNameSchema,
  PlanServiceSchema,
  ProcessesSchema,
  poolerName,
  postgresImageVariant,
  postgresPooler,
  ServerNameSchema,
  StorageSchema,
  serviceOf,
} from "./components";
import {
  AutoscalePolicySchema,
  CrashLoopRollbackPolicySchema,
  SwarmAutoscalePolicySchema,
  swarmAutoscaleIssues,
  WorkerAutoscalePolicySchema,
  workerAutoscaleIssues,
} from "./controller-policies";
import {
  checkDataEncryption,
  DATA_ENCRYPTION_RESERVED_ENV_VARS,
  DataEncryptionSchema,
} from "./data-encryption";
import { CostEstimateSchema, CostItemSchema } from "./design";
import { EDGES, type EdgeProviderId, SEPARATE_EDGE_PROVIDER_IDS } from "./edges";
import { ELIXIR_BUILD_FIELDS, elixirBuildIssues } from "./elixir-runtime";
import { checkEncryptedEnvFile, EncryptedEnvFileSchema } from "./encrypted-env";
import { checkEncryptedFiles, EncryptedFilesSchema } from "./encrypted-files";
import {
  CLOUD_TARGET_PROVIDER_IDS,
  type CloudProvider,
  CloudProviderSchema,
  CodeChangeKindSchema,
  CodeChangeStatusSchema,
  CommandLineSchema,
  cleanRepoPath,
  cleanStorageDir,
  EnvVarNameSchema,
  FqdnSchema,
  hostPlanProviderIds,
  ImageBuilderSchema,
  IsoDateTimeSchema,
  isClientExposedEnvName,
  isCloudProvider,
  isHostingProvider,
  isKubernetesProvider,
  isManagedCloudProvider,
  isServerlessProvider,
  type ManagedCloudProvider,
  MemoryMbSchema,
  MoneySchema,
  onOneServer,
  PlanHashSchema,
  PortSchema,
  REDIS_PROTOCOL_KINDS,
  RegistrarSchema,
  RepoPathSchema,
  RuntimeLanguageSchema,
  runsAddons,
  type ServerlessProvider,
  ServiceKindSchema,
  UrlPathSchema,
} from "./enums";
import { AbsolutePathSchema } from "./facts";
import {
  checkLinuxGsmPublicPorts,
  checkLinuxGsmRconPort,
  GameServerRuntimeSchema,
  GameServerSchema,
  gameServerAgentOf,
  linuxGsmOf,
} from "./game-server";
import { GcpTargetSchema } from "./gcp";
import { GiteaSchema, giteaOf } from "./gitea";
import { HeadscaleSchema, headscaleOf } from "./headscale";
import {
  checkHealthCheck,
  HealthCheckSchema,
  HealthTimeoutSecondsSchema,
  webProcessOf,
} from "./health-check";
import { checkHome } from "./home";
import { JS_BUILD_FIELDS, jsBuildIssues } from "./js-runtime";
import { checkKubernetesTarget, KubernetesTargetSchema } from "./kubernetes";
import { checkMailServer, MailServerSchema } from "./mail-server";
import { MigrationsSchema } from "./migrations";
import { isOutsideMember, monitoringOf } from "./monitoring";
import { AppNameSchema, EnvironmentNameSchema } from "./names";
import { noRunnerRefusals, releasedByUser } from "./no-runner";
import { PHP_BUILD_FIELDS, phpBuildIssues } from "./php-runtime";
import {
  checkPlacement,
  MoveSchema,
  NetworkSchema,
  ReplicaRecordSchema,
  targetName,
} from "./placement";
import { PoolSchema, poolIssues } from "./pool";
import {
  checkPublicPorts,
  checkSharedPorts,
  checkSharedWeb,
  PublicPortsIpv6Schema,
  PublicPortsSchema,
  SharedPortsSchema,
  SharedWebSchema,
  WebPortsOpenToSchema,
} from "./public-ports";
import { PYTHON_BUILD_FIELDS, pythonBuildIssues } from "./python-runtime";
import { checkReleaseTimeout, ReleaseTimeoutMinutesSchema } from "./release-timeout";
import { RUBY_BUILD_FIELDS, rubyBuildIssues } from "./ruby-runtime";
import { RunnerLabelsSchema } from "./runner-labels";
import { secretsOnServer, serverSecretsRefusals } from "./server-secrets";
import { checkServiceVariablesUnique, serviceVariableEntries } from "./service-variables";
import { checkSingleWeb, SingleWebSchema } from "./single-web";
import { StorageServerSchema } from "./storage-server";
import {
  storageDirsOverlap,
  storageFilesSnapshotOf,
  storageVolumeSnapshotOf,
  storageVolumesOf,
} from "./storage-volumes";
import { checkSwarmCopies } from "./swarm-copies";
import { TuningSchema, tuningIssues } from "./tuning";

/** Services that conflict with a self-hosted Postgres container. */
const POSTGRES_PROVIDERS = new Set(["postgres", "supabase"]);

/**
 * Load-balancer kind for multi-copy web servers (`scaling.loadBalancer.kind`, 033 & 058):
 * - `"edge"`: $0 front-server reverse proxy over the private network (works across any mix of providers/own servers).
 * - `"provider"`: the servers' own cloud provider's managed load balancer (capability declared per provider in `declaration.json`).
 */
export const LoadBalancerKindSchema = z.enum(["edge", "provider"]);
export type LoadBalancerKind = z.output<typeof LoadBalancerKindSchema>;

/**
 * Load-balancing policy for multi-copy web servers (`scaling.loadBalancer.policy`, 033).
 */
export const LoadBalancerPolicySchema = z.enum(["round_robin", "least_conn", "ip_hash"]);
export type LoadBalancerPolicy = z.output<typeof LoadBalancerPolicySchema>;

/**
 * Multi-server scaling and progressive delivery settings (`plan.scaling`, 033 & 058).
 * - `loadBalancer.kind: "edge"` balances requests across `app` and `app.servers` from the front
 *   server's reverse proxy over the WireGuard private network; `"provider"` uses the cloud server
 *   provider's managed load balancer.
 * - `canary.enabled: true` opts the app into canary percentage rollouts (`opscrew canary`): edge
 *   proxies assign a `kamal-rollout` cookie only when enabled, Compose adds the `canary` profile
 *   service, and the deploy workflow supports `mode: canary` and guards active rollouts.
 */
export const ScalingSchema = z.strictObject({
  loadBalancer: z
    .strictObject({
      kind: LoadBalancerKindSchema,
      policy: LoadBalancerPolicySchema.default("round_robin"),
      /** Optional provider-specific load balancer size/tier (for example `lb11` on Hetzner or `2` on DigitalOcean). */
      size: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,31}$/, {
          message: "must be a size or tier name such as lb11, 2 or LB-S",
        })
        .optional(),
      /** Optional health-check probe interval in seconds (5–300). */
      healthCheckIntervalSeconds: z.number().int().min(5).max(300).optional(),
    })
    .optional(),
  canary: z
    .strictObject({
      enabled: z.boolean().default(false),
    })
    .optional(),
  /**
   * One-time automatic crash-loop rollback controller policy on server targets (ADR 0042 D7, D12).
   * Rolls back once to the recorded previous digest when a release passes its initial health check
   * and then crosses `restartThreshold` within `observationWindowSeconds`.
   */
  crashLoopRollback: CrashLoopRollbackPolicySchema.optional(),
  /**
   * Bounded autoscaling controller policy on server targets (ADR 0042 D3, D8, D12).
   * Version 1 scales stateless web copies (`statelessCopies`, a subset of `app.servers`) on an
   * edge load balancer within `minCopies..maxCopies`, cooldown, and `monthlyBudgetCap`.
   */
  autoscale: AutoscalePolicySchema.optional(),
  /**
   * Workers whose copies the same controller starts and stops on their backlog (feature 100): each
   * within its own counts, cooldown and `monthlyShare`, and all within the environment's cap.
   */
  workerAutoscale: WorkerAutoscalePolicySchema.optional(),
  /**
   * Bounded autoscaling controller policy on Docker Swarm targets (Feature 113, ADR 0042 Swarm
   * amendment). Scales `deploy.replicas` on `app` and/or named `processes.workers` services within
   * `minCopies..maxCopies` on an existing Swarm (`billing: "kept"`).
   */
  swarmAutoscale: SwarmAutoscalePolicySchema.optional(),
  /**
   * Where the copies of a policy with `poolMode: "on-demand"` get their servers (feature 100):
   * provider, location, server types with their approved prices, and places on the network.
   */
  pool: PoolSchema.optional(),
});
export type Scaling = z.output<typeof ScalingSchema>;

/** Safe HTTP Basic Auth username: 1–64 letters, digits, `.`, `_` or `-` (no colon/whitespace). */
export const BASIC_AUTH_USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Safe HTTP Basic Auth realm text: printable ASCII without quotes, backslashes or newlines. */
export const BASIC_AUTH_REALM_PATTERN = /^[A-Za-z0-9 ._()-]{1,64}$/;

/**
 * Opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): rendered across Caddy, nginx and
 * OpenLiteSpeed with the app's health check route left open so deploy and uptime probes pass.
 * Only `username` and `realm` are stored in `plan.yaml`; the bcrypt password hash lives solely
 * in OpsCrew's deploy secret (`OPSCREW_BASIC_AUTH`) / Portainer stack env var and is never
 * committed to git (Constitution IV).
 */
export const BasicAuthSchema = z.strictObject({
  /** Login username (1–64 letters, digits, `.`, `_` or `-`). */
  username: z.string().regex(BASIC_AUTH_USERNAME_PATTERN, {
    message: 'must be 1–64 letters, digits, ".", "_" or "-"',
  }),
  /** Realm prompt shown by browsers (default `"Restricted"`). */
  realm: z
    .string()
    .regex(BASIC_AUTH_REALM_PATTERN, {
      message: 'must be 1–64 letters, digits, spaces, ".", "_", "(", ")" or "-"',
    })
    .default("Restricted"),
});
export type BasicAuthSettings = z.output<typeof BasicAuthSchema>;

/**
 * Opt-in Cloudflare Access (`security.cloudflareAccess`, feature 055): protects a Cloudflare-hosted
 * site (Workers) or a Cloudflare-proxied environment behind Cloudflare Zero Trust one-time PIN
 * login for the listed email addresses.
 */
export const CloudflareAccessSchema = z.strictObject({
  /** Email addresses Cloudflare Access lets through after a one-time PIN login. */
  allowedEmails: z
    .array(z.email())
    .min(1, { message: "must list at least one email address for Cloudflare Access" }),
});
export type CloudflareAccessSettings = z.output<typeof CloudflareAccessSchema>;

/** True when `plan` opts into canary percentage rollouts (`scaling.canary.enabled: true`, 058). */
export function canaryEnabled(plan: { readonly scaling?: Scaling | undefined }): boolean {
  return plan.scaling?.canary?.enabled === true;
}

/**
 * The reverse proxy in front of every OpsCrew app on a server: Caddy (the default), nginx with
 * certbot, or OpenLiteSpeed with certbot. Every OpsCrew app on one server uses the same one.
 */
const EdgeNameSchema = z.enum(["caddy", "nginx", "openlitespeed"]);
const EdgeSchema = EdgeNameSchema.default("caddy");

/** The smallest and largest memory limit of Caddy that `target.caddyMemoryMb` accepts, in MB. */
export const CADDY_MEMORY_MB_RANGE = { min: 64, max: 4096 } as const;

const CADDY_MEMORY_MB_MESSAGE = `must be a whole number of MB from ${CADDY_MEMORY_MB_RANGE.min} to ${CADDY_MEMORY_MB_RANGE.max} (128 when absent), such as 256`;

/**
 * The memory limit of Caddy in front of the app (`target.caddyMemoryMb`), in MB; absent: 128 MB.
 * Caddy needs more with more traffic and connections. The apps on one server share its Caddy,
 * which gets the largest value among them.
 */
const CaddyMemoryMbSchema = z
  .int({ error: CADDY_MEMORY_MB_MESSAGE })
  .min(CADDY_MEMORY_MB_RANGE.min, { error: CADDY_MEMORY_MB_MESSAGE })
  .max(CADDY_MEMORY_MB_RANGE.max, { error: CADDY_MEMORY_MB_MESSAGE });

/**
 * A server OpsCrew creates on Hetzner Cloud or DigitalOcean: provider, location, server size, image,
 * backups and the reverse proxy.
 */
export const CloudTargetSchema = z.strictObject({
  provider: CloudProviderSchema,
  mode: z.literal("vps-compose"),
  /** Provider location or region, for example `nbg1` (Hetzner) or `fra1` (DigitalOcean). */
  location: z.string().min(1),
  /** Provider server type or size, for example `cpx22` or `s-2vcpu-4gb`. */
  serverType: z.string().min(1),
  /**
   * Provider image name; the provider's Ubuntu 24.04 image when omitted (`DEFAULT_IMAGES`). A later
   * design on the same provider keeps it.
   */
  image: z.string().min(1).optional(),
  /** The provider's automated daily backups. */
  backups: z.boolean(),
  edge: EdgeSchema,
  caddyMemoryMb: CaddyMemoryMbSchema.optional(),
  /**
   * The public ports of the other apps on this server (spec FR-9406), which its cloud firewall and
   * own firewall open beside this app's. Written by design from the second apps' records; never
   * declared.
   */
  sharedPorts: SharedPortsSchema.optional(),
  /**
   * With no website of this app's own: which addresses may reach the web ports for the other apps'
   * websites on this server (spec 108 FR-10804). Written by design from their records; never
   * declared.
   */
  sharedWeb: SharedWebSchema.optional(),
});

export { AppNameSchema, EnvironmentNameSchema };

/** Existing generations use the raw rehearsal hash. New generations name a private workspace. */
export const PostgresDataGenerationSchema = z.union([
  PlanHashSchema,
  z.string().regex(/^private-[0-9a-f]{64}$/),
]);

/**
 * The server OpsCrew creates for an own target (ADR 0029, D15), at a provider whose servers are set
 * up as servers the user owns: created by a plan approved by its hash, then set up by host plans.
 */
const CreatedServerSchema = z.strictObject({
  /**
   * A provider whose declaration sets its servers up by host plans (`checkServerSetup`); the
   * JSON schema's enum lists every cloud provider, as only the plan's refinement narrows it.
   */
  provider: CloudProviderSchema,
  /** The provider's server size. */
  serverType: z.string().min(1),
  /** Provider image name; the provider's default (`DEFAULT_IMAGES`) when omitted. */
  image: z.string().min(1).optional(),
  /**
   * The provider's location, for a server ordered in its portal and adopted (ADR 0029, D14):
   * where the user ordered it, which its price depends on. Absent for a server on the user's own
   * hardware.
   */
  location: z.string().min(1).optional(),
});

/**
 * A server the user already owns. OpsCrew neither creates nor deletes it and has no say over its
 * location, size, operating system or backups, unless it creates it (`created`). Its address and
 * SSH login are never committed: they live in OpsCrew's local state (`.opscrew/server.json`).
 */
export const OwnTargetSchema = z
  .strictObject({
    provider: z.literal("own"),
    mode: z.literal("vps-compose"),
    /** The server's CPU architecture, from inspection; the app image is built for it. */
    arch: z.enum(["amd64", "arm64"]),
    /**
     * `public`: the internet reaches the server directly. `tunnel`: the server has no public address
     * and is served through a Cloudflare Tunnel (which needs a domain on Cloudflare).
     */
    access: z.enum(["public", "tunnel"]),
    /**
     * The server is at the user's home and serves at the home's own address (behind Cloudflare's
     * proxy when `dns.proxied`, DNS only otherwise). `ipv4: false`: served over IPv6 only; with DNS
     * only, the user's acceptance that visitors without IPv6 can't reach the site. Absent: not at
     * home, or served through the tunnel. No address or LAN fact is ever here.
     */
    home: z.strictObject({ ipv4: z.boolean() }).optional(),
    /** The server is one OpsCrew created for another app, which this app shares (030). */
    shares: z
      .strictObject({
        /** The first app's name on the server (its plan's `app.name`). */
        app: AppNameSchema,
        /** Where OpsCrew created that server. */
        provider: CloudProviderSchema,
      })
      .optional(),
    /**
     * The server OpsCrew creates for this app and then sets up as one the user owns (ADR 0029,
     * D15). No address or LAN fact is ever here.
     */
    created: CreatedServerSchema.optional(),
    /**
     * True when the server is an active Docker Swarm manager node OpsCrew deploys to with a Swarm
     * host plan (ADR 0045, feature 075). Absent means standalone Docker Compose (`false` is
     * refused).
     */
    swarm: z.literal(true).optional(),
    /**
     * Encrypts the traffic between the Swarm's nodes (IPsec on the stack's overlay networks,
     * feature 113). Only with `swarm`. Every node's firewall must let IP protocol 50 (ESP) through,
     * and a running stack must be removed first to change it. Absent means off (`false` is refused).
     */
    overlayEncrypted: z.literal(true).optional(),
    edge: EdgeSchema,
    caddyMemoryMb: CaddyMemoryMbSchema.optional(),
  })
  .superRefine((target, ctx) => {
    if (target.swarm === true) {
      if (target.shares !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["shares"],
          message:
            "can't go with target.swarm: an own Docker Swarm manager deploys Swarm stacks directly; remove target.shares or target.swarm",
        });
      }
      if (target.home !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["home"],
          message:
            "can't go with target.swarm: home-server firewall and router forwarding apply to standalone Compose servers only; remove target.home or target.swarm",
        });
      }
      if (target.created !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["created"],
          message:
            "can't go with target.swarm: OpsCrew never initializes a Docker Swarm on a server it creates; remove target.created or target.swarm",
        });
      }
    }
    if (target.shares !== undefined && (target.access === "tunnel" || target.home !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["shares"],
        message:
          'can go only with target.access "public" and no target.home: a server OpsCrew created is reached at its public address',
      });
    }
    if (target.created === undefined) return;
    if (target.shares !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["created"],
        message:
          "can't go with target.shares: OpsCrew creates this server for this app alone; remove target.created to share the other app's server, or target.shares",
      });
    }
    if (target.arch !== "amd64") {
      ctx.addIssue({
        code: "custom",
        path: ["arch"],
        message:
          'must be "amd64" with target.created: OpsCrew creates amd64 servers only; set target.arch to "amd64"',
      });
    }
  });

/**
 * An extra server OpsCrew creates: {@link CloudTargetSchema} without `edge` and `caddyMemoryMb`,
 * as it serves no web traffic, and without `sharedPorts` and `sharedWeb`, as no other app runs on
 * it.
 */
const ExtraCloudTargetSchema = CloudTargetSchema.omit({
  edge: true,
  caddyMemoryMb: true,
  sharedPorts: true,
  sharedWeb: true,
});

/**
 * An extra server of the app (`servers[]`), for services placed on it (`services[].server`): one
 * OpsCrew creates on Hetzner Cloud or DigitalOcean, or one the user owns, reached at its public
 * address (its address and login stay in `.opscrew/server.json`, as the app server's do).
 */
export const ExtraServerSchema = z.strictObject({
  name: ServerNameSchema,
  target: z.discriminatedUnion("provider", [
    ExtraCloudTargetSchema,
    z.strictObject({
      provider: z.literal("own"),
      mode: z.literal("vps-compose"),
      /** The server's CPU architecture, from inspection. */
      arch: z.enum(["amd64", "arm64"]),
    }),
  ]),
  /** Present when the server is the app's storage server and runs only that (feature 076). */
  storage: StorageServerSchema.optional(),
});

/**
 * How visitors reach an app on a Portainer target. `tunnel`: a Cloudflare Tunnel connector in the
 * app's stack (needs a domain on Cloudflare). `proxy`: the app is published on a host port the
 * user routes to (no TLS from OpsCrew). `caddy`: Caddy publishes ports 80 and 443 with automatic
 * certificates (needs a domain).
 */
export const PortainerWebSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("tunnel") }),
  z.strictObject({
    mode: z.literal("proxy"),
    /** The host port the app is published on. */
    port: PortSchema,
  }),
  z.strictObject({
    mode: z.literal("caddy"),
    /**
     * True once OpsCrew manages the app's DNS records (a move adopted them); absent: they are
     * the user's.
     */
    records: z.boolean().optional(),
    /**
     * Caddy's network in the stack has IPv6, so visitors over IPv6 keep their own address (Docker
     * 27 or newer). The user's to turn on: OpsCrew can't read through Portainer whether the host
     * would keep its own IPv6 route.
     */
    ipv6: z.literal(true).optional(),
  }),
]);

/**
 * A Portainer the user already runs: OpsCrew deploys the app as Portainer stacks in one Docker
 * environment and never changes the host. Portainer's address and certificate are never committed:
 * they live in OpsCrew's local state (`.opscrew/server.json`), the access token only in the
 * environment (`PORTAINER_API_KEY`).
 */
export const PortainerTargetSchema = z.strictObject({
  provider: z.literal("portainer"),
  mode: z.literal("portainer-stack"),
  /** Portainer's id of the environment (a Docker host or a Swarm) the stacks run in. */
  environmentId: z.int().positive(),
  /** The environment's CPU architecture, from its Docker info; the app image is built for it. */
  arch: z.enum(["amd64", "arm64"]),
  /**
   * How a new image reaches Portainer. `updater`: a small stack calls the app stack's webhook
   * inside the host. `cloudflare`: the deploy workflow calls the webhook through Cloudflare Access
   * (needs a domain on Cloudflare).
   */
  redeploy: z.enum(["updater", "cloudflare"]),
  web: PortainerWebSchema,
  /** The memory limit of the Caddy in the app's stack, in MB; absent: 128 MB. */
  caddyMemoryMb: CaddyMemoryMbSchema.optional(),
  /**
   * `true` when the environment is a Docker Swarm: design sets it when the environment's Docker
   * info reports an active Swarm, and the app deploys as a Swarm stack. Absent means a standalone
   * Docker environment.
   */
  swarm: z.literal(true).optional(),
  /** As on a server of the user's own: encrypts the traffic between the Swarm's nodes. */
  overlayEncrypted: z.literal(true).optional(),
  /**
   * The reverse proxy in front of the app on a Docker Swarm in Portainer (`caddy`, `nginx`, or
   * `openlitespeed`); absent defaults to `caddy`. Refused on a standalone Portainer environment.
   */
  edge: EdgeNameSchema.optional(),
});

/**
 * The user's own computer: the app's production stack runs in its Docker, served at
 * `https://<app>.localhost` on 127.0.0.1 only. It has no location, server type, price or DNS
 * record (`dns.provider` is `none`).
 */
export const LocalhostTargetSchema = z.strictObject({
  provider: z.literal("localhost"),
  mode: z.literal("local-compose"),
  /** The computer's CPU architecture, read at design. */
  arch: z.enum(["amd64", "arm64"]),
  /** The ports the edge listens on: 443 and 80 when free, else 8443 and 8080. */
  ports: z.strictObject({ https: z.literal([443, 8443]), http: z.literal([80, 8080]) }),
  /** `registry`: the production image. `local-build`: built on the computer for its architecture. */
  image: z.enum(["registry", "local-build"]),
  edge: EdgeSchema,
  caddyMemoryMb: CaddyMemoryMbSchema.optional(),
});

/**
 * How the deploy job builds a server-less site (`target.site`), in `app.buildContext`: the tool,
 * the build command and the folder of files it uploads, and for server rendering on Cloudflare the
 * Worker module the adapter builds and its compatibility flags (`entry` and `compatibilityFlags`,
 * checked by each target).
 */
export const SiteSchema = z
  .strictObject({
    /** `node` or `hugo` builds the site; `none`: the files are in the repository as they are. */
    tool: z.enum(["node", "hugo", "none"]),
    /** The package manager that installs and builds a `node` site. */
    packageManager: z.enum(["npm", "pnpm", "yarn", "bun"]).optional(),
    /**
     * Node.js for a `node` site: as the app declares it, else OpsCrew's default. Design sets it
     * from what analyze detects. A later design keeps yours unless the app declares an exact
     * version, or a range yours is outside of, and then says which version it uses.
     */
    nodeVersion: z
      .string()
      .regex(/^\d+(?:\.\d+){0,2}$/, { message: "must be a version such as `24` or `22.12`" })
      .optional(),
    /**
     * The build command. Design sets it from what analyze detects; a later design keeps yours
     * and names what analyze found, unless analyze finds another kind of site or folder.
     */
    command: CommandLineSchema.optional(),
    /**
     * The folder of static files that is uploaded. Design sets it from what analyze detects; a
     * later design keeps yours and names what analyze found, unless analyze finds another kind of
     * site or folder.
     */
    outputDir: RepoPathSchema,
    /** The Worker module the adapter builds, for server rendering on Cloudflare only. */
    entry: RepoPathSchema.optional(),
    /**
     * The Cloudflare compatibility flags the adapter's Worker needs, such as `nodejs_compat`, for
     * server rendering on Cloudflare only. Design sets them from the framework's adapter. Absent
     * (or empty) means none.
     */
    compatibilityFlags: z
      .array(
        z.string().regex(/^[a-z0-9_]+$/, {
          message:
            "must be a Cloudflare compatibility flag such as `nodejs_compat`: lower-case letters, digits and underscores",
        }),
      )
      .optional(),
  })
  .superRefine((site, ctx) => {
    const node = site.tool === "node";
    if (node !== (site.packageManager !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["packageManager"],
        message: node
          ? 'is required with tool "node": it installs the site\'s dependencies and runs its build (required with node, refused otherwise)'
          : `is refused with tool "${site.tool}": a package manager is required with node and refused otherwise`,
      });
    }
    if (!node && site.nodeVersion !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["nodeVersion"],
        message: `is refused with tool "${site.tool}": the Node.js version is for a node site only`,
      });
    }
    const builds = site.tool !== "none";
    if (builds !== (site.command !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: builds
          ? `is required with tool "${site.tool}": the command that builds the site (required with node and hugo, refused with none)`
          : 'is refused with tool "none": the files are in the repository as they are, with nothing to build (required with node and hugo, refused with none)',
      });
    }
  });

/** A Worker's name at Cloudflare: lower-case letters, digits and hyphens, up to 63. */
const WorkerNameSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, {
  message:
    "must be a Worker name: 1-63 lower-case letters, digits or hyphens, starting and ending with a letter or digit",
});

/**
 * Cloudflare's hosting, on Workers with static assets: Cloudflare serves the built site from its
 * edge, and runs the app's server code as the Worker for a server-rendered app (`render: ssr`).
 * There is no server: no location, server type, image or reverse proxy.
 */
export const CloudflareWorkersTargetSchema = z
  .strictObject({
    provider: z.literal("cloudflare-workers"),
    mode: z.literal("workers-assets"),
    /**
     * The Worker's name, unique in the account: the app's name, `<app>-<env>` for another
     * environment. A later design keeps it.
     */
    worker: WorkerNameSchema,
    /** `static`: files only. `ssr`: the adapter's Worker renders pages per request. */
    render: z.enum(["static", "ssr"]),
    /**
     * What a path that is no file gets: the app itself (a single-page app), `404.html`, or a
     * plain 404. Design sets it from what analyze detects; a later design keeps yours and names
     * what analyze found, unless the site's rendering changed.
     */
    notFound: z.enum(["single-page-application", "404-page", "none"]),
    /** The Worker's `workers.dev` address. Off unless set here; a later design keeps it. */
    workersDev: z.boolean().default(false),
    /** Cloudflare's URL for each version. Off unless set here; a later design keeps it. */
    previewUrls: z.boolean().default(false),
    site: SiteSchema,
  })
  .superRefine((target, ctx) => {
    const ssr = target.render === "ssr";
    if (ssr !== (target.site.entry !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["site", "entry"],
        message: ssr
          ? 'is required with render "ssr": the Worker module the adapter builds (Cloudflare with render "ssr" only, and required there)'
          : 'is refused with render "static": a static site runs no server code (Cloudflare with render "ssr" only, and required there)',
      });
    }
    if (!ssr && (target.site.compatibilityFlags ?? []).length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["site", "compatibilityFlags"],
        message:
          'is refused with render "static": compatibility flags are for server-rendered apps on Cloudflare',
      });
    }
  });

/**
 * GitHub Pages: the repository's own workflow builds the site and GitHub publishes it, static files
 * only. There is no server, and no server code.
 */
export const GithubPagesTargetSchema = z
  .strictObject({
    provider: z.literal("github-pages"),
    mode: z.literal("pages-workflow"),
    site: SiteSchema,
  })
  .superRefine((target, ctx) => {
    if (target.site.entry !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["site", "entry"],
        message:
          'is refused with GitHub Pages: it serves static files only and runs no server code (Cloudflare with render "ssr" only)',
      });
    }
    if ((target.site.compatibilityFlags ?? []).length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["site", "compatibilityFlags"],
        message:
          "is refused with GitHub Pages: compatibility flags are for server-rendered apps on Cloudflare",
      });
    }
  });

/** How OpsCrew reaches a hosting account: its control panel's API, or SFTP on a host with none. */
export const HostingPanelSchema = z.enum(["cpanel", "plesk", "directadmin", "sftp"]);

/** A Node.js or Python version, such as `22` or `3.12`. */
const RuntimeVersionSchema = z.string().regex(/^\d+(?:\.\d+){0,2}$/, {
  message: "must be a version such as `22` or `3.12`",
});

/** The interpreter a Node.js or Python app on a hosting account needs. */
const HOSTING_INTERPRETERS = { node: "nodejs", python: "python" } as const;

/**
 * A shared hosting account the user already pays for (ADR 0030): OpsCrew sets it up through the
 * panel's API, or over SFTP on a host with no panel, and serves the app on `dns.domain`. Nothing is
 * created, priced or hardened as a server. The panel's address and the account's user are never
 * committed: they live in OpsCrew's local state (`.opscrew/hosting.json`), the token only in the
 * environment (`OPSCREW_HOSTING_TOKEN`).
 */
export const HostingTargetSchema = z
  .strictObject({
    provider: z.literal("hosting"),
    panel: HostingPanelSchema,
    /** What the account runs: files only, PHP, or a Node.js or Python app through the panel. */
    app: z.enum(["static", "php", "node", "python"]),
    /**
     * The folder inside a release the hostname serves: `public` for Laravel and a PHP app with
     * `public/index.php`, `.` for a static site (its release is the build's output) and a PHP app
     * without `public/`.
     */
    webRoot: RepoPathSchema,
    /** A static site's build. */
    site: SiteSchema.optional(),
    /**
     * The hostname's PHP version and how it gets it: the account's own (`account`), cPanel's
     * MultiPHP (`multiphp`) or CloudLinux's handler line (`handler`). Set by the second hosting
     * plan from the agent's report.
     */
    php: z
      .strictObject({
        version: z.string().regex(/^\d+\.\d+$/, { message: "must be a PHP version such as `8.3`" }),
        via: z.enum(["account", "multiphp", "handler"]),
      })
      .optional(),
    /**
     * The app's database, its name without the account's prefix (the panel adds it). PostgreSQL
     * only on a cPanel account whose host installed it.
     */
    database: z
      .strictObject({
        engine: z.enum(["mariadb", "mysql", "postgres"]),
        name: z.string().regex(/^[a-z0-9_]+$/, {
          message:
            "must be lower-case letters, digits and underscores, without the account's prefix (the panel adds it)",
        }),
      })
      .optional(),
    /** The app's scheduled commands, as cron lines on the account. */
    cron: z
      .array(
        z.strictObject({
          /** Five fields, as the panel takes them. */
          schedule: z.string().regex(/^\S+(?: +\S+){4}$/, {
            message: "must be a cron schedule of five fields such as `*/15 * * * *`, on one line",
          }),
          command: CommandLineSchema,
        }),
      )
      .default(() => []),
    /** A Node.js or Python app's interpreter, its version and its startup file. */
    runtime: z
      .strictObject({
        interpreter: z.enum(["nodejs", "python"]),
        version: RuntimeVersionSchema,
        startup: RepoPathSchema,
      })
      .optional(),
    /**
     * The hostname's document root. `direct` (the default): the release folder itself,
     * `~/opscrew/<app>-<env>/current/<webRoot>`. `link`: where the panel requires it (inside
     * `public_html` on a restricted cPanel, DirectAdmin's own `domains/<name>/public_html`), a
     * link to the release.
     */
    docroot: z.enum(["direct", "link"]).default("direct"),
  })
  .superRefine((target, ctx) => {
    const issue = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const interpreter =
      target.app === "node" || target.app === "python"
        ? HOSTING_INTERPRETERS[target.app]
        : undefined;
    const sftp = target.panel === "sftp";
    if (sftp) {
      const why = "an SFTP host has no panel for OpsCrew to set it up through";
      if (interpreter !== undefined) {
        issue(
          ["app"],
          `can be "static" or "php" with panel "sftp": a Node.js or Python app runs through a panel's app support, and ${why}; choose a hosting account with a panel, or a server target`,
        );
      }
      if (target.database !== undefined) {
        issue(
          ["database"],
          `is refused with panel "sftp": ${why}; make the database in your host's control panel, give the app its values as settings, and remove target.database`,
        );
      }
      if (target.cron.length > 0) {
        issue(
          ["cron"],
          `must be empty with panel "sftp": ${why}; add the app's scheduled commands in your host's control panel, and remove target.cron`,
        );
      }
      if (target.runtime !== undefined) {
        issue(
          ["runtime"],
          `is refused with panel "sftp": a Node.js or Python app runs through a panel's app support, and ${why}; remove target.runtime`,
        );
      }
      if (target.php !== undefined && target.php.via !== "account") {
        issue(
          ["php", "via"],
          `must be "account" with panel "sftp": ${why}, so the hostname runs the account's own PHP version; set target.php.via to "account"`,
        );
      }
    }
    if (target.database?.engine === "postgres" && !sftp && target.panel !== "cpanel") {
      issue(
        ["database", "engine"],
        `can be "postgres" only with panel "cpanel": OpsCrew makes PostgreSQL databases only on cPanel accounts so far; use a MySQL or MariaDB database, or a server target`,
      );
    }
    if (target.app === "static") {
      const refused = [
        ["php", "runs no PHP"],
        ["database", "uses no database"],
        ["runtime", "runs no Node.js or Python app"],
      ] as const;
      for (const [field, what] of refused) {
        if (target[field] === undefined) continue;
        issue(
          [field],
          `is refused with app "static": a static site ${what}; remove target.${field}`,
        );
      }
    }
    if (interpreter !== undefined && !sftp) {
      if (target.runtime === undefined) {
        issue(
          ["runtime"],
          `is required with app "${target.app}": the interpreter (${interpreter}), its version and the startup file the panel runs the app with`,
        );
      } else if (target.runtime.interpreter !== interpreter) {
        issue(
          ["runtime", "interpreter"],
          `must be "${interpreter}" with app "${target.app}"; set target.runtime.interpreter to "${interpreter}"`,
        );
      }
    }
  });

/**
 * Where the app runs: a server OpsCrew creates (Hetzner, DigitalOcean), the user's own server, the
 * user's existing Portainer, the user's own computer, Cloudflare's hosting, GitHub Pages or a
 * shared hosting account.
 */
export const DeployTargetSchema = z.discriminatedUnion("provider", [
  CloudTargetSchema,
  OwnTargetSchema,
  PortainerTargetSchema,
  LocalhostTargetSchema,
  CloudflareWorkersTargetSchema,
  GithubPagesTargetSchema,
  HostingTargetSchema,
  AwsTargetSchema,
  AzureTargetSchema,
  GcpTargetSchema,
  KubernetesTargetSchema,
]);

/** True for a Kubernetes cluster target, narrowing it to one. */
export function isKubernetesTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: "kubernetes" }> {
  return isKubernetesProvider(target.provider);
}

/** True for a managed-cloud target (AWS, Azure, GCP), narrowing it to one. */
export function isManagedCloudTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: ManagedCloudProvider }> {
  return isManagedCloudProvider(target.provider);
}

/** True for a shared hosting account's target, narrowing it to one. */
export function isHostingTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: "hosting" }> {
  return isHostingProvider(target.provider);
}

/** True for a server-less target (Cloudflare's hosting, GitHub Pages), narrowing it to them. */
export function isServerlessTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: ServerlessProvider }> {
  return isServerlessProvider(target.provider);
}

/** True for a target whose server OpsCrew creates at a cloud provider, narrowing it to one. */
export function isCloudTarget<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: CloudProvider }> {
  return isCloudProvider(target.provider);
}

/**
 * The CPU architecture the app runs on, and its image is built for: the target's `arch`; on AWS,
 * its compute's (below); else `amd64` (design offers x86 server types only).
 *
 * An AWS compute's architecture mirrors `awsComputeArchitecture` in `@opscrew/provider-aws`,
 * which runs the compute and builds its image for it (#87, #409); a test there compares the two,
 * since this package can't import a provider's:
 * - Lightsail Containers: `amd64`, all it runs.
 * - EC2 (`ec2-compose`, `ecs-ec2`): `compute.architecture`, or else the instance type's (Graviton
 *   types and the default t4g are arm64).
 * - Fargate and Lambda: `compute.architecture`, or else `arm64`, the default the design prices.
 *
 * It refuses nothing: a `compute.architecture` the compute doesn't run is the provider's to
 * refuse, before anything is built.
 */
export function targetArch(target: z.output<typeof DeployTargetSchema>): "amd64" | "arm64" {
  if (target.provider !== "aws") return "arch" in target ? target.arch : "amd64";
  if (target.compute === "lightsail-containers") return "amd64";
  const config = target.components.compute?.config ?? {};
  if (config.architecture === "x86_64") return "amd64";
  if (config.architecture === "arm64") return "arm64";
  const onEc2 = target.compute === "ec2-compose" || target.compute === "ecs-ec2";
  return onEc2 &&
    typeof config.instanceType === "string" &&
    !isAwsGravitonInstanceType(config.instanceType)
    ? "amd64"
    : "arm64";
}

/** A runner machine's name, unique in the project (`environment.runnerHost.name`). */
export const RUNNER_HOST_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Why a name does not match {@link RUNNER_HOST_NAME_PATTERN}, starting with "must be". */
export const RUNNER_HOST_NAME_MESSAGE =
  "must be 1-32 lower-case letters, digits or hyphens and start with a letter: the name of a runner machine of the project, never its address";

/** A whole number from `min` to `max`, refused with `message` (naming what the number is for). */
function boundedInt(min: number, max: number, message: string) {
  return z.int({ error: message }).min(min, { error: message }).max(max, { error: message });
}

/**
 * `plan.environment.previews`: a preview environment, which runs one app per pull request,
 * `<app.name>-pr-<number>` at `pr-<number>-<random>.<domain>`, on its own server or, opted into,
 * another environment's (ADR 0026). Absent for every other environment.
 */
export const PreviewsSchema = z.strictObject({
  /** How many previews run at once. */
  cap: boundedInt(
    1,
    20,
    "must be a whole number from 1 to 20: how many previews run at once",
  ).default(3),
  /** A preview not updated this many days is removed. */
  lifetimeDays: boundedInt(
    1,
    30,
    "must be a whole number of days from 1 to 30: a preview not updated this long is removed",
  ).default(7),
  /**
   * Where previews are `pr-<number>-<random>.<domain>`: `dns.zone` itself (a Cloudflare zone of
   * their own) or, opted into, a name below it.
   */
  domain: FqdnSchema,
  /**
   * Opted into: previews run on the app server of this other environment (never prod's) instead of
   * a server of their own.
   */
  server: z
    .strictObject({
      environment: EnvironmentNameSchema.refine((name) => name !== "prod", {
        message:
          "must not be \"prod\": previews never run on prod's server, as anyone who can push a branch would run code beside prod's data; name another environment, such as dev",
      }),
    })
    .optional(),
  /**
   * The command that seeds a new preview's database once, or `null` for none. Absent until design
   * sets the detected one.
   */
  seed: CommandLineSchema.nullable().optional(),
  /**
   * Opted into, on a Docker Swarm in Portainer only: the app's image is private, so the preview gate
   * keeps a read-only GitHub package token of the user's to pull it (ADR 0026). Absent: the image is
   * public there; everywhere else GitHub sends a token of its own with each preview.
   */
  privateImage: z.literal(true).optional(),
});
export type Previews = z.output<typeof PreviewsSchema>;

/**
 * `plan.environment`: which of the app's environments this plan deploys, and how. Absent, or
 * without a `name`, the plan is the app's `prod` environment (`opscrew/plan.yaml`); every other
 * environment's plan names it (`opscrew/environments/<name>/plan.yaml`).
 */
export const EnvironmentSchema = z.strictObject({
  /** Absent for prod, which is never written by name. */
  name: EnvironmentNameSchema.refine((name) => name !== "prod", {
    message:
      'must not be "prod": the prod environment is the plan without a name (opscrew/plan.yaml)',
  }).optional(),
  /**
   * `main`: built and deployed on each push to `cicd.branch`. `promote`: deployed only by
   * `opscrew promote`, with the image the `source` environment runs (optionally gated on
   * `requiredChecks`, GitHub Actions check-run names that must succeed on the promoted commit).
   */
  deploySource: z
    .discriminatedUnion("from", [
      z.strictObject({ from: z.literal("main") }),
      z.strictObject({
        from: z.literal("promote"),
        source: EnvironmentNameSchema,
        /** GitHub check-run names that must succeed on the promoted commit before deploy. */
        requiredChecks: z
          .array(
            z
              .string()
              .trim()
              .min(1, { message: "must be a non-empty check-run name" })
              .max(200, { message: "must be at most 200 characters" }),
          )
          .min(1, { message: "must list at least one check-run name, or leave requiredChecks out" })
          .max(20, { message: "supports at most 20 required checks" })
          .optional(),
      }),
    ])
    .default(() => ({ from: "main" as const })),
  /**
   * Where the deploy job runs: `github` (GitHub's machines), `server` (a runner OpsCrew installs on
   * the server), `local` (a runner on the user's computer, for the localhost target), `host` (a
   * runner on a runner machine of the project, `runnerHost`, which deploys over SSH) or `none` (no
   * pipeline deploys: the user releases from their own computer, feature 123).
   */
  runner: z.enum(["github", "server", "local", "host", "none"]).default("github"),
  /**
   * The runner machine of `runner: host`, by name (its address and SSH login stay in the project's
   * home folder), and its CPU architecture from inspection.
   */
  runnerHost: z
    .strictObject({
      name: z.string().regex(RUNNER_HOST_NAME_PATTERN, { message: RUNNER_HOST_NAME_MESSAGE }),
      arch: z.enum(["amd64", "arm64"]),
    })
    .optional(),
  /**
   * Where the image is built: on GitHub's machines (`github`, also when absent) or on the
   * environment's own runner (`runner`, a local runner or a runner machine).
   */
  build: z.enum(["github", "runner"]).optional(),
  /**
   * Where the deploy secrets live. Written by provision after it checked what the repository's
   * GitHub plan supports: a GitHub environment of this name (`environment`), or repository secrets
   * prefixed with it (`prefixed`). Chosen by the user (`opscrew env set --secrets server`, feature
   * 122): the app's own server, in the app's folder (`server`), where {@link
   * serverSecretsRefusals} allows it.
   */
  secrets: z.enum(["environment", "prefixed", "server"]).optional(),
  /** Set for a preview environment only: its previews' bounds, base name and seed. */
  previews: PreviewsSchema.optional(),
  /**
   * Repo-relative path to a dotenv file encrypted with one of `ENCRYPTION_TOOLS`, decrypted on the
   * environment's own runner (`server` or `host`) during deploy (features 116 and 127, FR-11607).
   * Never used on hosted runners.
   */
  encryptedEnvFile: EncryptedEnvFileSchema.optional(),
  /**
   * Encrypted files the app reads as files: each one's path in the repository and in the app's
   * container (feature 127, FR-12707). Decrypted by the same runner, under the same rules.
   */
  encryptedFiles: EncryptedFilesSchema.optional(),
});

/**
 * A pinned release version such as `2.33.1` (optionally with a suffix such as `2.33.1-alpine`);
 * floating tags (`latest`, `lts`, `sts`) are refused so every server runs the version in the plan.
 */
const PinnedVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/, {
  message: "must be a pinned version such as `2.33.1`, not a floating tag such as `latest`",
});

/**
 * Portainer CE, an optional web interface for the server's containers. Off by default; when on, it
 * listens only on the server itself unless the user opts in to a subdomain behind Cloudflare Access.
 */
export const PortainerSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** Pinned Portainer CE image version. */
    version: PinnedVersionSchema,
    /** `local`: reachable only through an SSH tunnel. `subdomain`: behind Cloudflare Access. */
    access: z.enum(["local", "subdomain"]).default("local"),
    /**
     * Subdomain of the app's Cloudflare zone (not the app's own domain); only and always with
     * `subdomain`.
     */
    hostname: FqdnSchema.optional(),
    /** Email addresses Cloudflare Access lets in; only with `subdomain`, at least one there. */
    allowedEmails: z.array(z.email()).optional(),
  })
  .superRefine((portainer, ctx) => {
    if (portainer.access !== "subdomain") {
      for (const field of ["hostname", "allowedEmails"] as const) {
        if (portainer[field] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: 'is only allowed when access is "subdomain"',
          });
        }
      }
      return;
    }
    if (portainer.hostname === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["hostname"],
        message: 'is required when access is "subdomain"',
      });
    }
    if ((portainer.allowedEmails ?? []).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedEmails"],
        message: 'must list at least one email address when access is "subdomain"',
      });
    }
  });

/** An `https://` URL. */
const HttpsUrlSchema = z.url({
  protocol: /^https$/,
  error: "must be an https:// URL",
});

/** The scheduled check's run interval in minutes (`observability.check.intervalMinutes`). */
const CHECK_INTERVALS = [5, 10, 15, 20, 30, 60] as const;

/**
 * The scheduled check in GitHub Actions (`observability.check`). Design turns it on for prod and
 * off for the other environments. The interval and the webhook are repository-wide: only the
 * first app's prod plan sets them (agents refuse them in any other plan).
 */
export const ObservabilityCheckSchema = z.strictObject({
  /** Refused on localhost: GitHub can't reach the user's computer. */
  enabled: z.boolean().optional(),
  /** Absent: 15 in a public repository, 60 in a private one. */
  intervalMinutes: z
    .literal(CHECK_INTERVALS, { error: "must be 5, 10, 15, 20, 30 or 60 (minutes)" })
    .optional(),
  /** Where alerts are also posted. Its address is a GitHub secret, never in the plan. */
  webhook: z
    .enum(["slack", "discord", "ntfy"], { error: 'must be "slack", "discord" or "ntfy"' })
    .optional(),
  /** Flags credentials older than `credentials.maxAgeDays`. Absent: off. */
  credentials: z.boolean().optional(),
  /**
   * Where the check runs: GitHub Actions, or a Worker in the Cloudflare account of the app's zone
   * (only with `dns.provider: cloudflare`). Absent: actions.
   */
  runner: z
    .enum(["actions", "cloudflare"], { error: 'must be "actions" or "cloudflare"' })
    .optional(),
});

/** The add-ons' default container memory limits in MB. */
export const ADDON_MEMORY_DEFAULTS = {
  beszel: { hub: 128, agent: 64, proxy: 32 },
  grafanaCloud: { alloy: 256, proxy: 32 },
  // The spike's hour with three servers sending (020 research.md R7, S2): about 1.5 times each peak;
  // Prometheus doubled, since the hour ended before its first block compaction.
  monitoring: { prometheus: 192, loki: 384, grafana: 416, front: 96, alloy: 256, proxy: 32 },
} as const;

/** Beszel's hub public key, as the hub shows it: `ssh-ed25519 AAAA…` (public, not a secret). */
const ED25519_PUBLIC_KEY = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48}$/;

/**
 * Beszel (`observability.beszel`), on a cloud server or the user's own: the hub and its agent on
 * this server (`hub`), or only the agent, connected out to the user's hub (`agent`).
 */
export const BeszelSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** The hub's and the agent's pinned version. */
    version: PinnedVersionSchema,
    mode: z.enum(["hub", "agent"]).default("hub"),
    /**
     * `hub` mode only. `local`: through an SSH tunnel. `subdomain`: behind Cloudflare Access, as
     * Portainer's.
     */
    access: z.enum(["local", "subdomain"]).default("local"),
    /** A subdomain of the app's Cloudflare zone; with `subdomain` only, and required there. */
    hostname: FqdnSchema.optional(),
    /** Email addresses Cloudflare Access lets in; with `subdomain` only, at least one there. */
    allowedEmails: z.array(z.email()).optional(),
    /** The user's hub; `agent` mode only, and required there. */
    hubUrl: HttpsUrlSchema.optional(),
    /** The hub's public key; `agent` mode only, and required there. */
    hubKey: z
      .string()
      .regex(ED25519_PUBLIC_KEY, {
        message: "must be the hub's public key as Beszel shows it: ssh-ed25519 AAAA…",
      })
      .optional(),
    /** The containers' memory limits in MB. */
    memoryMb: z
      .strictObject({
        hub: z.int().positive().default(ADDON_MEMORY_DEFAULTS.beszel.hub),
        agent: z.int().positive().default(ADDON_MEMORY_DEFAULTS.beszel.agent),
        proxy: z.int().positive().default(ADDON_MEMORY_DEFAULTS.beszel.proxy),
      })
      .prefault({}),
  })
  .superRefine((beszel, ctx) => {
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [field], message });
    const agent = beszel.mode === "agent";
    if (agent && beszel.access === "subdomain") {
      issue(
        "access",
        'is for "hub" mode only: in "agent" mode the dashboard is your own hub; leave access out, or use mode "hub"',
      );
    }
    for (const field of ["hubUrl", "hubKey"] as const) {
      if (agent && beszel[field] === undefined) {
        issue(field, `is required in "agent" mode: the agent connects out to your hub`);
      }
      if (!agent && beszel[field] !== undefined) {
        issue(field, 'is "agent" mode only: in "hub" mode the hub runs on this server');
      }
    }
    if (beszel.access !== "subdomain") {
      for (const field of ["hostname", "allowedEmails"] as const) {
        if (beszel[field] !== undefined) {
          issue(field, 'is only allowed when access is "subdomain"');
        }
      }
      return;
    }
    if (beszel.hostname === undefined) issue("hostname", 'is required when access is "subdomain"');
    if ((beszel.allowedEmails ?? []).length === 0) {
      issue("allowedEmails", 'must list at least one email address when access is "subdomain"');
    }
  });

/** A Grafana Cloud stack's endpoint: its URL and the numeric user id that goes with it. */
const GrafanaEndpointSchema = z.strictObject({
  url: HttpsUrlSchema,
  user: z.string().regex(/^\d+$/, { message: "must be the stack's numeric user id" }),
});

/**
 * Grafana Cloud through Grafana Alloy (`observability.grafanaCloud`), on a cloud server or the
 * user's own: masked logs and the server's metrics sent to the user's stack.
 */
export const GrafanaCloudSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** Alloy's pinned version. */
    version: PinnedVersionSchema,
    /** The stack's Prometheus `remote_write` URL (`https://…/api/prom/push`) and its user id. */
    metrics: GrafanaEndpointSchema.optional(),
    /** The stack's Loki push URL (`https://…/loki/api/v1/push`) and its user id. */
    logs: GrafanaEndpointSchema.optional(),
    /** The percentage of log lines sent. */
    logSampling: z.int().min(1).max(100).default(100),
    /** The containers' memory limits in MB. */
    memoryMb: z
      .strictObject({
        alloy: z.int().positive().default(ADDON_MEMORY_DEFAULTS.grafanaCloud.alloy),
        proxy: z.int().positive().default(ADDON_MEMORY_DEFAULTS.grafanaCloud.proxy),
      })
      .prefault({}),
  })
  .superRefine((grafana, ctx) => {
    if (!grafana.enabled) return;
    for (const field of ["metrics", "logs"] as const) {
      if (grafana[field] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `is required when enabled: the stack's ${field === "metrics" ? "Prometheus" : "Loki"} URL and user id`,
        });
      }
    }
  });

/** The monitoring stack's front, where Alloy pushes, on each of the server's private addresses. */
export const MONITORING_PUSH_PORT = 9091;
/** Grafana's port, on 127.0.0.1 and each of the monitoring server's private addresses. */
export const MONITORING_GRAFANA_PORT = 3000;
/** The default name of the extra server that holds the monitoring stack. */
export const MONITORING_SERVER = "monitoring";

/**
 * Where the monitoring stack runs (`observability.monitoring.where`): on an extra server of this
 * plan (`server`), on the app's server (`app`), or on another plan's monitoring server this
 * environment sends to (`shared`: the owner's plan file and its server's name).
 */
export const MonitoringWhereSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("server"), server: ServerNameSchema }),
  z.strictObject({ kind: z.literal("app") }),
  z.strictObject({
    kind: z.literal("shared"),
    owner: z.strictObject({ plan: RepoPathSchema, server: ServerNameSchema }),
  }),
]);

/**
 * Self-hosted monitoring (`observability.monitoring`): Prometheus, Loki and Grafana on a server of
 * the user's own, which every monitored server pushes to through Alloy. With `where.kind` "shared",
 * `versions` and `retention` are the owner's, copied into this plan; design keeps them in step.
 */
export const MonitoringSchema = z.strictObject({
  enabled: z.boolean().default(false),
  where: MonitoringWhereSchema,
  /** The pinned versions; with Grafana Cloud on, `alloy` equals `grafanaCloud.version`. */
  versions: z.strictObject({
    prometheus: PinnedVersionSchema,
    loki: PinnedVersionSchema,
    grafana: PinnedVersionSchema,
    alloy: PinnedVersionSchema,
  }),
  retention: z.strictObject({
    metricsDays: z.int().min(1).max(90).default(15),
    logsDays: z.int().min(1).max(30).default(7),
    /** Prometheus's size cap, set by design: 80% of the disk left after the logs' estimate. */
    metricsMaxGb: z.int().min(1),
  }),
  /** The containers' memory limits in MB. */
  memoryMb: z
    .strictObject({
      prometheus: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.prometheus),
      loki: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.loki),
      grafana: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.grafana),
      front: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.front),
      alloy: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.alloy),
      proxy: z.int().positive().default(ADDON_MEMORY_DEFAULTS.monitoring.proxy),
    })
    .prefault({}),
});

/**
 * `plan.observability`: the scheduled check, and the Beszel, Grafana Cloud and monitoring add-ons.
 * Every part is optional and off unless design or the user turns it on.
 */
export const ObservabilitySchema = z.strictObject({
  check: ObservabilityCheckSchema.optional(),
  beszel: BeszelSchema.optional(),
  grafanaCloud: GrafanaCloudSchema.optional(),
  monitoring: MonitoringSchema.optional(),
});

/**
 * Shared cross-field validation for server-wide add-ons (self-hosted Gitea and self-hosted
 * Headscale): only on a server OpsCrew deploys to or a Swarm in the user's Portainer, never in a
 * preview environment, with a hostname distinct from the app's domain and other add-on subdomains, and inside the Cloudflare
 * zone when Cloudflare DNS is used.
 */
function checkServerAddon(
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
  addon: {
    field: "gitea" | "headscale";
    label: string;
    hostname: string;
    allowProxied: boolean;
  },
): boolean {
  const { field, label, hostname, allowProxied } = addon;
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path: [field, ...path], message });
  if (!runsAddons(plan.target)) {
    issue(
      ["enabled"],
      `can be true only on a server or a Docker Swarm: ${label} runs on a cloud server, your own server or Swarm, or a Swarm in your Portainer; set ${field}.enabled to false or choose a server target`,
    );
    return false;
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["enabled"],
      `must be false with previews: ${label} runs on a persistent server, not a preview environment; set ${field}.enabled to false`,
    );
    return false;
  }
  const { dns } = plan;
  if (dns.domain !== undefined && (hostname === dns.domain || hostname === `www.${dns.domain}`)) {
    issue(["hostname"], `must differ from the app's domain (${dns.domain}) and its www. alias`);
  }
  for (const { field: otherField, hostname: otherHost } of subdomains(plan)) {
    if (otherHost !== undefined && hostname === otherHost) {
      issue(["hostname"], `must differ from ${otherField}.hostname (${otherHost})`);
    }
  }
  if (dns.provider === "cloudflare" && dns.zone !== undefined) {
    if (hostname !== dns.zone && !hostname.endsWith(`.${dns.zone}`)) {
      issue(["hostname"], `must be inside ${dns.zone}, the app's Cloudflare zone`);
    } else if (allowProxied && dns.proxied) {
      const deep = cloudflareEdgeCoverage(hostname, dns.zone);
      if (deep !== undefined) {
        issue(
          ["hostname"],
          `must be one level below ${dns.zone}: ${deep.reason}; use a name such as ${deep.suggestion}`,
        );
      }
    }
  }
  return true;
}

/**
 * Self-hosted Gitea's cross-field rules: only on a server OpsCrew deploys to or a Swarm in the
 * user's Portainer (not serverless, hosting, a Portainer without a Swarm, or localhost), never in a preview environment, with a hostname distinct from
 * the app's domain and other add-on subdomains, and covered by Cloudflare's edge certificate when
 * served behind Cloudflare's proxy.
 */
function checkGitea(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const gitea = giteaOf(plan);
  if (gitea === undefined) return;
  checkServerAddon(plan, ctx, {
    field: "gitea",
    label: "self-hosted Gitea",
    hostname: gitea.hostname,
    allowProxied: true,
  });
}

/**
 * Self-hosted Headscale coordinator's cross-field rules (feature 056 PR 2 / T5609): only on a
 * server OpsCrew deploys to or a Swarm in the user's Portainer, never in a preview environment, never
 * behind Cloudflare's proxy or Cloudflare Tunnel on a server (both break Tailscale's `/ts2021` Noise
 * upgrade, and a proxied cloud firewall blocks direct 80/443 access), with `baseDomain` distinct from `hostname` and its parent domains,
 * and with a hostname distinct from the app's domain, Gitea, and other add-on subdomains.
 */
function checkHeadscale(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const headscale = headscaleOf(plan);
  if (headscale === undefined) return;
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path: ["headscale", ...path], message });
  if (
    !checkServerAddon(plan, ctx, {
      field: "headscale",
      label: "self-hosted Headscale",
      hostname: headscale.hostname,
      allowProxied: false,
    })
  ) {
    return;
  }
  // In the user's Portainer the app's own way in doesn't carry Headscale: it listens on the data
  // node alone, behind a proxy the user puts there.
  if (plan.dns.proxied && plan.target.provider !== "portainer") {
    issue(
      ["enabled"],
      "cannot run behind an edge proxy (dns.proxied: true): Headscale requires direct TLS termination for Tailscale's /ts2021 Noise upgrade, and a proxied server's firewall only lets the edge reach ports 80/443; set dns.proxied to false or disable Headscale",
    );
  }
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    issue(
      ["enabled"],
      'cannot run in Cloudflare Tunnel mode (target.access: "tunnel"): Headscale requires direct TLS termination for Tailscale\'s /ts2021 Noise upgrade; use direct public access (target.access: "public") or disable Headscale',
    );
  }
  const gitea = giteaOf(plan);
  if (gitea !== undefined && headscale.hostname === gitea.hostname) {
    issue(["hostname"], `must differ from gitea.hostname (${gitea.hostname})`);
  }
  if (
    headscale.hostname === headscale.baseDomain ||
    headscale.hostname.endsWith(`.${headscale.baseDomain}`)
  ) {
    issue(
      ["baseDomain"],
      `must not equal headscale.hostname (${headscale.hostname}) or any of its parent domains: Headscale refuses to start when server_url contains dns.base_domain; use an internal domain such as mesh.internal`,
    );
  }
}

/**
 * `app.capAdd` only where the app runs as a Compose service: never with a serverless target, a
 * hosting account or a managed cloud, where OpsCrew runs no container of its own for the app.
 */
function checkAppCapAdd(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  if (plan.app.capAdd === undefined) return;
  const { provider } = plan.target;
  const why = isServerlessProvider(provider)
    ? `is refused with ${targetName(provider)}: it adds Linux capabilities to the app's container, and ${targetName(provider)} runs no container of the app`
    : isHostingProvider(provider)
      ? "is refused with a hosting account: it adds Linux capabilities to the app's container, and a hosting account runs no container"
      : isManagedCloudProvider(provider)
        ? "is refused with a managed cloud target: it adds Linux capabilities to the app's container, and the cloud's managed service runs the app without them"
        : undefined;
  if (why === undefined) return;
  ctx.addIssue({
    code: "custom",
    path: ["app", "capAdd"],
    message: `${why}; remove app.capAdd, or choose a server target`,
  });
}

/**
 * The build secret OpsCrew's own Dockerfile mounts: Composer's credentials for private packages,
 * which a PHP app's build stage gives its `composer install` step and nothing else.
 */
const COMPOSER_AUTH_BUILD_SECRET = "COMPOSER_AUTH";
/**
 * The same for a Ruby runtime's front end and a JavaScript runtime's app: the npm registry's token,
 * for the install steps only.
 */
const NPM_TOKEN_BUILD_SECRET = "NPM_TOKEN";

/** True when OpsCrew's own Dockerfile for `build` mounts the build secret `name`. */
const mountsBuildSecret = (build: AppBuild, name: string): boolean =>
  build.runtime.language === "php"
    ? name === COMPOSER_AUTH_BUILD_SECRET
    : (build.rubyRuntime !== undefined || build.jsRuntime !== undefined) &&
      name === NPM_TOKEN_BUILD_SECRET;

/**
 * A variable marked `buildSecret: true` only where the image's build can mount it: never with a
 * serverless target or a hosting account (no image is built), nor a managed cloud (its workflow
 * builds the image without build secrets); never with Buildpacks (no secret mounts); and with
 * OpsCrew's own Dockerfile only as a secret it mounts for the mark: a PHP app's
 * {@link COMPOSER_AUTH_BUILD_SECRET}, a Ruby or
 * JavaScript runtime's {@link NPM_TOKEN_BUILD_SECRET} (a client-exposed secret is mounted there by its name, without it). The
 * user's own Dockerfile and Railpack get every build secret.
 *
 * With an encrypted values file (`environment.encryptedEnvFile`), which a marked variable may come
 * from, a name whose value ends up in the browser's files is refused: it is no secret (FR-12712).
 *
 * Not checked here: a mark on a variable a planned service fills (`DATABASE_URL`). The catalog
 * that names those variables is not this package's, and the app keeps getting such a value from
 * its service, so that mark does nothing.
 */
function checkBuildSecrets(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { provider } = plan.target;
  const build = plan.app.build;
  plan.app.env.forEach((variable, index) => {
    if (variable.buildSecret !== true) return;
    const { name } = variable;
    const remove = `remove buildSecret from ${name}`;
    const message =
      isServerlessProvider(provider) || isHostingProvider(provider)
        ? `is refused with ${targetName(provider)}: a build secret goes to the build of the app's image, and ${targetName(provider)} builds no image; ${remove}`
        : isManagedCloudProvider(provider)
          ? `is refused with a managed cloud target: its workflow builds the image without build secrets, so ${name} would never reach the build; ${remove}, or choose a server target`
          : build?.builder === "buildpacks"
            ? `is refused with Buildpacks: Buildpacks has no secret mounts, so ${name} would never reach the build; set app.build.builder to "railpack" or "own-dockerfile", or ${remove}`
            : build?.builder === "generated-dockerfile" && !mountsBuildSecret(build, name)
              ? `is refused with OpsCrew's Dockerfile: it takes the mark only for a PHP app's ${COMPOSER_AUTH_BUILD_SECRET} and a Ruby or JavaScript runtime's ${NPM_TOKEN_BUILD_SECRET}, which its install steps mount; build the image with your own Dockerfile, which can mount ${name}, or ${remove}`
              : plan.environment?.encryptedEnvFile !== undefined && isClientExposedEnvName(name)
                ? `is refused beside environment.encryptedEnvFile: ${name}'s prefix puts its value into the files every visitor downloads, so encrypting it keeps nothing secret; ${remove} and set secret: false on it`
                : undefined;
    if (message === undefined) return;
    ctx.addIssue({ code: "custom", path: ["app", "env", index, "buildSecret"], message });
  });
}

/**
 * Rules for the bounded game-server action agent (`plan.gameServer.agent`, ADR 0043, issue #162):
 * runs only on a cloud server OpsCrew creates or a Linux server the user already owns (never on
 * serverless, shared hosting, managed clouds, Portainer, localhost, or preview environments).
 */
function checkGameServer(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const agent = gameServerAgentOf(plan);
  const linuxgsm = linuxGsmOf(plan);
  if (agent === undefined && linuxgsm === undefined) return;
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path: ["gameServer", ...path], message });
  const onSwarm = "swarm" in plan.target && plan.target.swarm === true;
  if (linuxgsm !== undefined) {
    if (onSwarm) {
      issue(
        ["runtime"],
        'is not supported on a Docker Swarm (target.swarm): bare-metal LinuxGSM installs host packages and systemd units on a standalone Linux server; use runtime: "docker" for a containerized game server on Swarm, or choose a cloud VPS or standalone own-server target',
      );
      return;
    }
    if (!onOneServer(plan.target.provider)) {
      issue(
        ["runtime"],
        `is supported only on a cloud server OpsCrew creates or your own Linux server (not "${plan.target.provider}"): bare-metal LinuxGSM runs directly on a Linux server; use runtime: "docker" or choose a cloud VPS or own-server target`,
      );
      return;
    }
    // Spec FR-9405: design counts a shared server's games and moves their ports.
    if (plan.target.provider === "own" && plan.target.shares !== undefined) {
      const missing = (["memoryMb", "diskGb", "ports"] as const).flatMap((field) =>
        linuxgsm[field] === undefined ? [`linuxgsm.${field}`] : [],
      );
      if (missing.length > 0) {
        issue(
          ["linuxgsm"],
          `needs ${listText(missing)} on a shared server (target.shares): OpsCrew counts every game's memory and disk on the server and moves its ports apart from the other apps'; set ${missing.length === 1 ? "it" : "them"}, or give the game a server of its own`,
        );
      }
    }
    checkLinuxGsmPublicPorts(plan, ctx);
    checkLinuxGsmRconPort(plan, ctx);
    if (plan.environment?.previews !== undefined) {
      issue(
        ["runtime"],
        "cannot be used in a preview environment: bare-metal LinuxGSM runs on a persistent Linux server",
      );
    }
    if (plan.deploy.strategy !== "recreate") {
      ctx.addIssue({
        code: "custom",
        path: ["deploy", "strategy"],
        message: 'must be "recreate" when gameServer.runtime is "linuxgsm"',
      });
    }
    if (plan.scaling !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["scaling"],
        message:
          'cannot be used when gameServer.runtime is "linuxgsm": a bare-metal game server runs on a single server',
      });
    }
    if ((plan.app.servers?.length ?? 0) > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["app", "servers"],
        message: 'cannot run extra copies of app when gameServer.runtime is "linuxgsm"',
      });
    }
  }
  if (agent === undefined) return;
  if (onSwarm) {
    issue(
      ["agent"],
      "is not supported on a Docker Swarm (target.swarm) yet: the game-server action agent runs beside the game container in Docker Compose; set gameServer.agent.enabled to false, remove gameServer.agent, or choose a cloud VPS or standalone own-server target",
    );
    return;
  }
  if (!onOneServer(plan.target.provider)) {
    issue(
      ["agent"],
      `is supported only on a cloud server OpsCrew creates or your own Linux server (not "${plan.target.provider}"): the game-server action agent runs beside the game container in Docker Compose; set gameServer.agent.enabled to false, remove gameServer.agent, or choose a cloud VPS or own-server target`,
    );
    return;
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["agent"],
      "cannot be enabled in a preview environment: the game-server action agent runs on a persistent server; set gameServer.agent.enabled to false or remove gameServer.agent",
    );
  }
  // N2: dedicated game servers are single stateful containers; rolling deploys create <project>-app-2
  // and overlap writes to the live world folder. Mirror the SQLite recreate rule.
  if (plan.deploy.strategy !== "recreate") {
    ctx.addIssue({
      code: "custom",
      path: ["deploy", "strategy"],
      message:
        'must be "recreate" when gameServer.agent.enabled is true: rolling deploys start a second copy (<project>-app-2) that overlaps writes to the world folder and breaks single-container targeting',
    });
  }
  if (plan.scaling !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["scaling"],
      message:
        "cannot be used when gameServer.agent.enabled is true: a dedicated game server runs a single stateful container; remove scaling or disable gameServer.agent",
    });
  }
  if ((plan.app.servers?.length ?? 0) > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["app", "servers"],
      message:
        "cannot run extra copies of app when gameServer.agent.enabled is true: a dedicated game server runs a single stateful container; remove app.servers or disable gameServer.agent",
    });
  }
  // The shared game-data folder is mounted at appDataPath in app: no storage folder of the app
  // may sit there, inside it or around it (relative ones resolved against the image's workdir).
  const workdir = plan.app.build?.workdir;
  // Nor over the image's own folder, which the mount would hide (as for storage dirs).
  if (workdir !== undefined) {
    const root = cleanStorageDir(workdir);
    const path = cleanStorageDir(agent.appDataPath);
    if (path === root || root.startsWith(`${path}/`)) {
      issue(
        ["agent", "appDataPath"],
        path === root
          ? `must not be the app's own folder (${root}): the shared game-data folder mounted there would hide the app's code from its image; set appDataPath to another folder, such as /data`
          : `must not contain the app's own folder (${root}): the shared game-data folder mounted at ${path} would hide the app's code from its image; set appDataPath to another folder, such as /data`,
      );
    }
  }
  const storage = [
    ["storage.sqlite.dir", plan.storage?.sqlite?.dir],
    ["storage.files.dir", plan.storage?.files?.dir],
    ...storageVolumesOf(plan).map((volume, i) => [`storage.volumes[${i}].dir`, volume.dir]),
  ] as const;
  for (const [field, dir] of storage) {
    if (dir === undefined || !storageDirsOverlap(dir, agent.appDataPath, workdir)) continue;
    issue(
      ["agent", "appDataPath"],
      `must be apart from ${field} (${dir}): the shared game-data folder is mounted at ${agent.appDataPath} in the game's container and keeps the game's data there; remove that storage folder, or set appDataPath to another folder`,
    );
  }
}

/**
 * The add-ons and the check where the target allows them: Beszel and Grafana Cloud run on a cloud
 * server, the user's own server or Swarm, or a Swarm in the user's Portainer, and the check can't reach the localhost target.
 */
function checkObservability(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { observability, target } = plan;
  const addons = [
    ["beszel", "Beszel"],
    ["grafanaCloud", "Grafana Cloud"],
  ] as const;
  for (const [field, name] of addons) {
    if (observability?.[field]?.enabled !== true || runsAddons(target)) continue;
    ctx.addIssue({
      code: "custom",
      path: ["observability", field, "enabled"],
      message: `can be true only on a server or a Docker Swarm: Beszel and Grafana Cloud run on a cloud server, your own server or Swarm, or a Swarm in your Portainer; set observability.${field}.enabled to false, or choose a server target for ${name}`,
    });
  }
  if (observability?.check?.enabled === true && target.provider === "localhost") {
    ctx.addIssue({
      code: "custom",
      path: ["observability", "check", "enabled"],
      message:
        "must be false with the localhost target: GitHub can't reach your computer, so the scheduled check could never see the app; set observability.check.enabled to false",
    });
  }
  if (observability?.check?.runner === "cloudflare" && plan.dns.provider !== "cloudflare") {
    ctx.addIssue({
      code: "custom",
      path: ["observability", "check", "runner"],
      message:
        'can be "cloudflare" only when dns.provider is "cloudflare": the Worker runs in the Cloudflare account of the app\'s zone; set observability.check.runner to "actions", or put the app\'s DNS on Cloudflare',
    });
  }
  checkMonitoring(plan, ctx);
}

/**
 * Monitoring's rules, when it is on: only on a server or a Swarm, its extra server one that runs no service
 * (018's rules put it on the network), a shared one's outside member on the network, and one
 * Alloy version.
 */
function checkMonitoring(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const monitoring = monitoringOf(plan);
  if (monitoring === undefined) return;
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path: ["observability", "monitoring", ...path], message });
  if (!runsAddons(plan.target)) {
    issue(
      ["enabled"],
      "can be true only on a server or a Docker Swarm: Prometheus, Loki and Grafana run on a cloud server, your own server or Swarm, or a Swarm in your Portainer, which a Portainer without a Swarm, localhost, Cloudflare or GitHub Pages target is not; set observability.monitoring.enabled to false, or choose a server target",
    );
    return;
  }
  const { where } = monitoring;
  const servers = (plan.servers ?? []).map((server) => server.name);
  const members = plan.network?.members ?? [];
  if (where.kind === "server") {
    if (!servers.includes(where.server)) {
      issue(
        ["where", "server"],
        `names no server of the plan: "${where.server}"; add it to servers (opscrew addon enable monitoring does), or name one of servers`,
      );
    } else if (plan.services.some((service) => service.server === where.server)) {
      issue(
        ["where", "server"],
        `is "${where.server}", which runs services: the monitoring server holds only the monitoring stack; move those services (services[].server) to another server, or name a server of its own`,
      );
    }
  }
  if (where.kind === "shared" && !members.some((member) => isOutsideMember(plan, member))) {
    issue(
      ["where", "owner", "server"],
      `is "${where.owner.server}", which is not on this plan's network as the monitoring server of ${where.owner.plan}: add it to network.members under that name, which must not be app or one of servers (opscrew addon enable monitoring does)`,
    );
  }
  const grafanaCloud = plan.observability?.grafanaCloud;
  if (grafanaCloud?.enabled === true && monitoring.versions.alloy !== grafanaCloud.version) {
    issue(
      ["versions", "alloy"],
      `must equal observability.grafanaCloud.version (${grafanaCloud.version}): one Alloy on each server sends to both; set both to the same version`,
    );
  }
}

/**
 * The web interfaces at a subdomain, Portainer's and Beszel's, each at its `hostname` behind
 * Cloudflare Access.
 */
function subdomains(plan: DeployPlanFields): { field: string; hostname: string | undefined }[] {
  const all = [
    { field: "portainer", settings: plan.portainer },
    { field: "observability.beszel", settings: plan.observability?.beszel },
  ];
  return all.flatMap(({ field, settings }) =>
    settings?.access === "subdomain" ? [{ field, hostname: settings.hostname }] : [],
  );
}

/**
 * A subdomain (Portainer's, Beszel's) is served through Cloudflare (tunnel and Access), so it needs
 * the app's Cloudflare DNS: a hostname inside the zone, but not the app's own domain or its `www.`
 * alias.
 */
function checkSubdomains(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { dns } = plan;
  const at = (field: string, ...rest: string[]) => [...field.split("."), ...rest];
  for (const { field, hostname } of subdomains(plan)) {
    if (dns.provider !== "cloudflare") {
      ctx.addIssue({
        code: "custom",
        path: at(field, "access"),
        message:
          'can be "subdomain" only when dns.provider is "cloudflare": the subdomain is served through Cloudflare',
      });
      continue;
    }
    if (dns.zone === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["dns", "zone"],
        message: `is required when ${field}.access is "subdomain"`,
      });
      continue;
    }
    // A missing or malformed hostname already has its own issue.
    if (hostname === undefined || !FqdnSchema.safeParse(hostname).success) continue;
    if (!hostname.endsWith(`.${dns.zone}`)) {
      ctx.addIssue({
        code: "custom",
        path: at(field, "hostname"),
        message: `must be a subdomain of ${dns.zone}, the app's Cloudflare zone`,
      });
    }
    if (dns.domain !== undefined && (hostname === dns.domain || hostname === `www.${dns.domain}`)) {
      ctx.addIssue({
        code: "custom",
        path: at(field, "hostname"),
        message: `must differ from the app's domain (${dns.domain}) and its www. alias`,
      });
    }
  }
}

/**
 * Why a name Cloudflare's proxy serves would fail HTTPS at Cloudflare's edge, with a name that
 * would work. Cloudflare's free (Universal SSL) certificate covers only the zone and its
 * first-level subdomains (`<zone>` and `*.<zone>`), not deeper names such as
 * `portainer.shop.example.com`:
 * https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/
 * Returns `undefined` for the zone itself, a name exactly one label below it, or a name outside
 * the zone (checked elsewhere).
 */
export function cloudflareEdgeCoverage(
  name: string,
  zone: string,
): { reason: string; suggestion: string } | undefined {
  if (!name.endsWith(`.${zone}`)) return undefined;
  const labels = name.slice(0, -(zone.length + 1)).split(".");
  if (labels.length < 2) return undefined;
  return {
    reason: `Cloudflare's free certificate covers only ${zone} and *.${zone}, so ${name} would fail HTTPS at Cloudflare's edge`,
    suggestion: `${labels.join("-")}.${zone}`,
  };
}

/** Second-level labels under a country code that are registries, not names (`co.uk`, `com.au`). */
const COUNTRY_SECOND_LEVELS = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "gob",
  "gov",
  "ltd",
  "ne",
  "net",
  "nom",
  "or",
  "org",
  "plc",
]);

/**
 * The Cloudflare zone a domain most likely belongs to, for checks made before Cloudflare is asked
 * (the interview, design): the registrable domain, `example.com` for `api.shop.example.com` and
 * `example.co.uk` for `shop.example.co.uk`. A guess without the public suffix list; once
 * provision learns the real zone (`dns.zone`) the plan schema checks against that.
 */
export function likelyCloudflareZone(domain: string): string {
  const labels = domain.split(".");
  const tld = labels.at(-1) ?? "";
  const second = labels.at(-2) ?? "";
  const size = tld.length === 2 && COUNTRY_SECOND_LEVELS.has(second) ? 3 : 2;
  return labels.slice(-size).join(".");
}

/**
 * Every name Cloudflare's proxy serves for the app must be the zone or one label below it (see
 * {@link cloudflareEdgeCoverage}): the domain when proxied or behind the tunnel, its `www.` alias
 * then, and a Portainer or Beszel subdomain. DNS-only names get Caddy's own certificates and are unaffected,
 * and so are the server-less targets: a Worker's custom domain gets a certificate of its own, and
 * GitHub issues GitHub Pages' certificates.
 */
function checkCloudflareEdgeNames(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { dns, target } = plan;
  const zone = dns.zone;
  if (dns.provider !== "cloudflare" || zone === undefined) return;
  if (isServerlessTarget(target)) return;
  const ownTunnel = target.provider === "own" && target.access === "tunnel";
  const portainerTunnel = target.provider === "portainer" && target.web?.mode === "tunnel";
  const served = (dns.proxied && dns.edge === undefined) || ownTunnel || portainerTunnel;
  const instead = ownTunnel
    ? 'if the internet can reach your server, serve it directly with DNS only instead of the tunnel (target.access "public", dns.proxied false)'
    : portainerTunnel
      ? 'if the internet can reach your Portainer host, serve it with Caddy and DNS only instead of the tunnel (target.web.mode "caddy", dns.proxied false)'
      : undefined;
  const domain = dns.domain;
  if (served && domain !== undefined) {
    const deep = cloudflareEdgeCoverage(domain, zone);
    if (deep !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["dns", "domain"],
        message: `must be ${zone} or one level below it: ${deep.reason}; use a name one level below ${zone}, such as ${deep.suggestion}, or ${
          instead ?? "serve it without Cloudflare's proxy (dns.proxied false)"
        }`,
      });
    } else if (dns.www) {
      const www = cloudflareEdgeCoverage(`www.${domain}`, zone);
      if (www !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["dns", "www"],
          message: `can be true only when the domain is ${zone} itself while Cloudflare serves it: ${www.reason}; turn off the www. alias (dns.www false), or ${
            instead ?? "serve the domain without Cloudflare's proxy (dns.proxied false)"
          }`,
        });
      }
    }
  }
  for (const { field, hostname } of subdomains(plan)) {
    // The app's own names as a subdomain's hostname already have their own issue.
    if (hostname === undefined || hostname === domain || hostname === `www.${domain}`) continue;
    const deep = cloudflareEdgeCoverage(hostname, zone);
    if (deep !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [...field.split("."), "hostname"],
        message: `must be one level below ${zone}: ${deep.reason}; use a name one level below ${zone}, such as ${deep.suggestion}`,
      });
    }
  }
}

/**
 * The rules of a Portainer target: what Cloudflare serves (the tunnel, the webhook behind Access)
 * needs a domain on Cloudflare, Caddy's certificates need a domain, and OpsCrew never installs
 * Portainer CE next to an existing Portainer.
 */
function checkPortainerTarget(
  target: z.output<typeof PortainerTargetSchema>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const { dns } = plan;
  // The zone is learned from Cloudflare at provision, before rendering (as for an own tunnel).
  // Previews have a zone and no domain: `checkPreviewGate` has their rules.
  const previews = plan.environment?.previews !== undefined;
  const onCloudflare = dns.provider === "cloudflare" && dns.domain !== undefined;
  if (target.web.mode === "tunnel" && !onCloudflare && !previews) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "web", "mode"],
      message:
        'can be "tunnel" only with a domain on Cloudflare (dns.provider "cloudflare" with dns.domain): the tunnel serves the app on that domain; without one, use "proxy" (a port you route to) or "caddy" (with a domain)',
    });
  }
  if (target.redeploy === "cloudflare" && !onCloudflare && !previews) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "redeploy"],
      message:
        'can be "cloudflare" only with a domain on Cloudflare (dns.provider "cloudflare" with dns.domain): the deploy workflow reaches Portainer through Cloudflare Access in that zone; without one, use "updater"',
    });
  }
  if (target.web.mode === "caddy" && dns.domain === undefined && !previews) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "web", "mode"],
      message:
        'can be "caddy" only with a domain (dns.domain): Caddy gets the certificates for that name; without one, use "proxy"',
    });
  }
  if (plan.portainer !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["portainer"],
      message:
        "is not available with a Portainer target: OpsCrew deploys into your existing Portainer and does not install another one",
    });
  }
  if (target.edge !== undefined && target.swarm !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "edge"],
      message:
        "is only for a Docker Swarm in Portainer (target.swarm): standalone Portainer always uses Caddy; remove target.edge",
    });
  }
}

/**
 * The rules of the localhost target: the app is served at `<app>.localhost` on the computer itself,
 * with no DNS record, and it never moves to or from a server.
 */
function checkLocalhostTarget(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  if (plan.dns.provider !== "none") {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "provider"],
      message:
        'must be "none" with the localhost target: the app is served at <app>.localhost on this computer, with no DNS record',
    });
  }
  if (plan.retarget !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["retarget"],
      message: "moving an app to or from the localhost target is not available",
    });
  }
}

/**
 * The rules of a hosting account's target: the app's hostname is `dns.domain`, and any kept
 * folder must be relative to the release (a hosting account has no container image or volumes).
 */
function checkHostingTarget(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  if (plan.dns.domain === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "domain"],
      message:
        "is required with a hosting account: it is the hostname the account serves the app on; set dns.domain to it",
    });
  }
  for (const kind of ["sqlite", "files"] as const) {
    const dir = plan.storage?.[kind]?.dir;
    if (dir?.startsWith("/")) {
      ctx.addIssue({
        code: "custom",
        path: ["storage", kind, "dir"],
        message:
          "is refused with a hosting account: a hosting account has no container image or volumes, so a kept folder must be relative to the app's release",
      });
    }
  }
  if ((plan.storage?.files?.snapshot ?? "live") !== "live") {
    ctx.addIssue({
      code: "custom",
      path: ["storage", "files", "snapshot"],
      message:
        "is refused with a hosting account: a snapshot there always copies the kept folder while the app runs; remove storage.files.snapshot, or choose a server target",
    });
  }
  if (storageVolumesOf(plan).length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["storage", "volumes"],
      message:
        "is refused with a hosting account: a hosting account has no container volumes; use storage.files for one relative folder, or choose a server or Portainer target",
    });
  }
}

/**
 * The rules of the server-less targets, Cloudflare's hosting and GitHub Pages: the site answers on
 * a domain on Cloudflare (behind Cloudflare's proxy on Cloudflare, DNS-only on GitHub Pages, with
 * `www` only at the zone's apex), nothing in the plan needs a server or an image, the uploaded
 * folder is never the app's folder itself, and a server-rendered app handles its own not-found
 * pages.
 */
function checkServerlessTarget(
  target: z.output<typeof CloudflareWorkersTargetSchema> | z.output<typeof GithubPagesTargetSchema>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const pages = target.provider === "github-pages";
  const name = pages ? "GitHub Pages" : "Cloudflare hosting";
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const { dns } = plan;
  const workersDevOnly = !pages && dns.provider === "none";
  if (plan.app.streaming !== undefined) {
    issue(
      ["app", "streaming"],
      `is refused with ${name}: an app whose answers never end needs a server that visitors reach directly; choose a server, or remove app.streaming`,
    );
  }
  if (pages) {
    if (dns.provider !== "cloudflare") {
      issue(
        ["dns", "provider"],
        "must be \"cloudflare\" with GitHub Pages: OpsCrew creates the site's DNS records, and GitHub's verification record, in the domain's Cloudflare zone; move your domain's DNS to Cloudflare (opscrew domain connect), then set dns.provider to \"cloudflare\" with dns.domain",
      );
    }
  } else if (dns.provider !== "cloudflare" && !(dns.provider === "none" && target.workersDev)) {
    issue(
      ["dns", "provider"],
      'must be "cloudflare" with Cloudflare hosting: the site answers on your domain as a custom domain of its Worker, which needs the domain on Cloudflare; move your domain\'s DNS to Cloudflare (opscrew domain connect), then set dns.provider to "cloudflare" with dns.domain, or set target.workersDev to true to serve on *.workers.dev with dns.provider "none"',
    );
  }
  if (!pages && dns.provider === "cloudflare" && !dns.proxied) {
    issue(
      ["dns", "proxied"],
      "must be true with Cloudflare hosting: a custom domain of a Worker is always behind Cloudflare's proxy; set dns.proxied to true",
    );
  }
  if (workersDevOnly) {
    if (dns.domain !== undefined) {
      issue(
        ["dns", "domain"],
        'is refused with Cloudflare hosting when dns.provider is "none": a workers.dev-only site has no custom domain; remove dns.domain, or set dns.provider to "cloudflare"',
      );
    }
    if (dns.zone !== undefined) {
      issue(
        ["dns", "zone"],
        'is refused with Cloudflare hosting when dns.provider is "none": a workers.dev-only site has no Cloudflare zone; remove dns.zone, or set dns.provider to "cloudflare"',
      );
    }
    if (dns.proxied) {
      issue(
        ["dns", "proxied"],
        'must be false with Cloudflare hosting when dns.provider is "none": there is no custom domain behind Cloudflare\'s proxy; set dns.proxied to false',
      );
    }
    if (dns.www) {
      issue(
        ["dns", "www"],
        'must be false with Cloudflare hosting when dns.provider is "none": a workers.dev-only site has no custom domain for www; set dns.www to false',
      );
    }
    if (dns.registration !== undefined) {
      issue(
        ["dns", "registration"],
        'is refused with Cloudflare hosting when dns.provider is "none": a workers.dev-only site has no registered custom domain; remove dns.registration',
      );
    }
    if (plan.security.wafCustomRules) {
      issue(
        ["security", "wafCustomRules"],
        'must be false with Cloudflare hosting when dns.provider is "none": there is no Cloudflare zone for WAF custom rules; set security.wafCustomRules to false',
      );
    }
    if (plan.security.wordpressXmlrpc !== undefined) {
      issue(
        ["security", "wordpressXmlrpc"],
        'is refused with Cloudflare hosting when dns.provider is "none": there is no Cloudflare zone or WAF probe rule; remove security.wordpressXmlrpc',
      );
    }
    if (plan.cloudflareMove !== undefined) {
      issue(
        ["cloudflareMove"],
        'is refused with Cloudflare hosting when dns.provider is "none": a workers.dev-only site has no Cloudflare zone to move; remove cloudflareMove',
      );
    }
  }
  if (pages && dns.proxied) {
    issue(
      ["dns", "proxied"],
      "must be false with GitHub Pages: Cloudflare's proxy stops GitHub from issuing and renewing the site's certificate; set dns.proxied to false (DNS only)",
    );
  }
  if (pages && plan.security.wafCustomRules) {
    issue(
      ["security", "wafCustomRules"],
      "must be false with GitHub Pages: the site's hostnames are DNS-only, so Cloudflare's WAF never sees their traffic; set security.wafCustomRules to false",
    );
  }
  const { domain } = dns;
  // Before provision learns the zone from Cloudflare, the zone the domain most likely belongs to.
  const zone = domain === undefined ? undefined : (dns.zone ?? likelyCloudflareZone(domain));
  if (pages && dns.www && domain !== undefined && domain !== zone) {
    issue(
      ["dns", "www"],
      `can be true with GitHub Pages only when dns.domain is the zone's apex (${zone}): GitHub redirects between www and the domain only for an apex domain, so the record for www.${domain} would point at GitHub with no Pages site claiming it, which another GitHub user could take over; set dns.www to false, or use ${zone} as dns.domain`,
    );
  }
  if (!pages && target.render === "ssr" && target.notFound !== "none") {
    const instead =
      target.notFound === "single-page-application"
        ? "index.html for every page load, before the Worker runs, so the server-rendered pages would never render"
        : "the site's 404.html";
    issue(
      ["target", "notFound"],
      `must be "none" with render "ssr": the app's server renders every page, its own not-found page included, and with "${target.notFound}" Cloudflare would answer paths that are no file itself, with ${instead}; set target.notFound to "none"`,
    );
  }
  if (cleanRepoPath(target.site.outputDir) === ".") {
    const folder = cleanRepoPath(plan.app.buildContext);
    const what =
      folder === "."
        ? "the whole repository (opscrew/, .github/, .git and the app's sources)"
        : `everything in ${folder}, the app's sources included`;
    issue(
      ["target", "site", "outputDir"],
      `must be a folder inside the app's folder (app.buildContext ${folder}), not that folder itself: ${name} would publish ${what}; put the site's files in a folder of their own, for example public/, and set target.site.outputDir to it`,
    );
  }
  for (const [i, service] of plan.services.entries()) {
    issue(
      ["services", i],
      `is refused with ${name}: the service ${service.name} (${service.kind}) runs on a server, and ${name} has none; keep the app's own hosted service instead, or choose a server target`,
    );
  }
  for (const [i, worker] of plan.processes.workers.entries()) {
    issue(
      ["processes", "workers", i],
      `is refused with ${name}: the worker ${worker.name} runs as a process on a server, and ${name} has none; choose a server target`,
    );
  }
  for (const [i, job] of plan.processes.cron.entries()) {
    issue(
      ["processes", "cron", i],
      `is refused with ${name}: the cron job ${job.name} runs on a server, and ${name} has none; choose a server target`,
    );
  }
  if (plan.storage?.sqlite !== undefined) {
    issue(
      ["storage", "sqlite"],
      `is refused with ${name}: an SQLite database keeps its file on a server's disk, and ${name} has none; use a hosted database, or choose a server target`,
    );
  }
  if (plan.storage?.files !== undefined) {
    issue(
      ["storage", "files"],
      `is refused with ${name}: a kept folder lives on a server's disk, and ${name} has none; keep the app's files in object storage, or choose a server target`,
    );
  }
  if (storageVolumesOf(plan).length > 0) {
    issue(
      ["storage", "volumes"],
      `is refused with ${name}: persistent volumes live on a server's disk, and ${name} has none; keep the app's files in object storage, or choose a server target`,
    );
  }
  if (plan.storage?.objectStorage !== undefined) {
    issue(
      ["storage", "objectStorage"],
      `is refused with ${name}: OpsCrew's bucket (${plan.storage.objectStorage.bucket}) gives its keys to the app on a server, and ${name} has none; keep the app's own storage, or choose a server target`,
    );
  }
  if (plan.app.releaseCommand !== undefined) {
    issue(
      ["app", "releaseCommand"],
      `is refused with ${name}: it runs in a container of the app's image on the server before each deploy, and ${name} has no server or image; remove it, or choose a server target`,
    );
  }
  if (plan.portainer !== undefined) {
    issue(
      ["portainer"],
      `is refused with ${name}: Portainer CE runs on a server, and ${name} has none; remove it`,
    );
  }
  if (plan.supplyChain.sign) {
    issue(
      ["supplyChain", "sign"],
      `must be false with ${name}: cosign signs the app's image, and ${name} builds no image`,
    );
  }
}

/**
 * The rules of `plan.environment`: an environment is never promoted from itself, its runner fits
 * its target, and a named environment's app name ends with `-<name>`.
 */
function checkEnvironment(
  environment: NonNullable<DeployPlanFields["environment"]>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const name = environment.name ?? "prod";
  const { deploySource, runner } = environment;
  if (deploySource.from === "promote" && deploySource.source === name) {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "deploySource", "source"],
      message: `must name another environment: "${name}" cannot be promoted from itself`,
    });
  }
  const { provider } = plan.target;
  // A positive list, so a new target is never taken for a server.
  const onServer = onOneServer(provider);
  if (runner === "server" && !onServer) {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "runner"],
      message: `can be "server" only on a server OpsCrew creates or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])}); use "github" here`,
    });
  }
  if (runner === "host" && !onServer) {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "runner"],
      message: `can be "host" only on a server OpsCrew creates or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])}): a runner machine deploys to the server over SSH; use "github" here`,
    });
  }
  if (runner === "host" && environment.runnerHost === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "runnerHost"],
      message:
        'is required when runner is "host": the runner machine the deploy job runs on, by its name (opscrew runner host list)',
    });
  }
  if (runner !== "host" && environment.runnerHost !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "runnerHost"],
      message: 'is only allowed when runner is "host"',
    });
  }
  if (environment.build === "runner") checkRunnerBuild(environment, plan, ctx);
  if (releasedByUser(plan)) {
    for (const message of noRunnerRefusals(plan)) {
      ctx.addIssue({ code: "custom", path: ["environment", "runner"], message });
    }
  } else if (secretsOnServer(plan)) {
    for (const message of serverSecretsRefusals(plan)) {
      ctx.addIssue({ code: "custom", path: ["environment", "secrets"], message });
    }
  }
  if (runner === "local" && provider !== "localhost") {
    ctx.addIssue({
      code: "custom",
      path: ["environment", "runner"],
      message: `can be "local" only with the localhost target (the runner deploys to this computer's Docker); use ${onServer ? '"github" or "server"' : '"github"'} here`,
    });
  }
  if (environment.name !== undefined && !plan.app.name.endsWith(`-${environment.name}`)) {
    ctx.addIssue({
      code: "custom",
      path: ["app", "name"],
      message: `must end with "-${environment.name}" in the ${environment.name} environment's plan: the app's name, then the environment's`,
    });
  }
}

/**
 * The rules of `build: runner`: only a local runner or a runner machine builds (never GitHub's
 * runner choice or the server's runner), only for an environment that follows main, and only for
 * the target's architecture.
 */
function checkRunnerBuild(
  environment: NonNullable<DeployPlanFields["environment"]>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const { runner, runnerHost } = environment;
  const path = ["environment", "build"];
  if (releasedByUser(plan)) return; // refused with every other build place in checkReleasedByUser
  if (runner === "github" || runner === "server") {
    ctx.addIssue({
      code: "custom",
      path,
      message: `can be "runner" only when runner is "local" or "host": ${
        runner === "github"
          ? 'with runner "github" the deploy job already runs on GitHub\'s machines, so build there too (build "github")'
          : 'the server\'s runner never builds, since the app\'s build scripts would then run on the server the app serves from; build on GitHub\'s machines (build "github") or on a runner machine (runner "host")'
      }`,
    });
    return;
  }
  if (environment.deploySource.from !== "main") {
    ctx.addIssue({
      code: "custom",
      path,
      message:
        'can be "runner" only for an environment that follows main (deploySource.from "main"): a promoted environment deploys the image its source built and builds none; leave build out',
    });
  }
  // A local runner builds on the localhost target's own computer, so only a runner machine can
  // differ.
  const target = targetArch(plan.target);
  if (runnerHost !== undefined && runnerHost.arch !== target) {
    ctx.addIssue({
      code: "custom",
      path,
      message: `can be "runner" only when the runner machine's architecture (${runnerHost.arch}) is the server's (${target}): an image built there would not run on the server; use a runner machine with ${target}, or build on GitHub's machines (build "github")`,
    });
  }
}

/** The longest app name of a preview environment: `<app.name>-pr-999999` fits in 41 characters. */
export const PREVIEW_APP_NAME_MAX = 31;

/**
 * The rules of a preview environment (`environment.previews`, ADR 0026): a named environment
 * following main on a server OpsCrew deploys to over SSH, or on a Docker Swarm in the user's
 * Portainer through the preview gate ({@link checkPreviewGate}), built and deployed from GitHub's
 * machines; one server, nothing else on it (no add-ons, check, monitoring, signing or deploy
 * tags); a Cloudflare zone of its own behind the proxy, with no hostname of its own; and
 * an app name short enough for each preview's.
 */
function checkPreviews(
  environment: NonNullable<DeployPlanFields["environment"]>,
  previews: Previews,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  if (environment.name === undefined) {
    issue(
      ["environment", "previews"],
      "is only for a named environment: prod's plan can't hold previews; add a preview environment with opscrew env add preview --previews",
    );
  }
  if ("edge" in plan.target && (plan.target.edge ?? "caddy") !== "caddy") {
    issue(
      ["target", "edge"],
      `must be "caddy" with previews: each preview's site is a Caddy site; set target.edge to "caddy"`,
    );
  }
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    issue(
      ["target", "access"],
      `must be "public" with previews: previews need a server with a public address, as GitHub's runners connect to it over SSH; set target.access to "public" for a server the internet reaches, or choose a cloud server`,
    );
  }
  const { provider } = plan.target;
  if (previews.privateImage === true && plan.target.provider !== "portainer") {
    issue(
      ["environment", "previews", "privateImage"],
      "is only for previews on a Docker Swarm in Portainer: everywhere else GitHub sends a token of its own with each preview, so a private image needs no setting; remove it",
    );
  }
  if (plan.target.provider === "portainer") {
    checkPreviewGate(plan.target, plan, issue);
  } else if (previews.server !== undefined && provider !== "own") {
    issue(
      ["target", "provider"],
      `must be "own" with environment.previews.server: previews run on the app server of ${previews.server.environment} and OpsCrew creates no server for them; set target.provider to "own" with access "public", or remove environment.previews.server to give previews a server of their own`,
    );
  } else if (!onOneServer(provider)) {
    issue(
      ["target", "provider"],
      `can be ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"].map((id) => `"${id}"`))} with previews: previews run on a server OpsCrew deploys to over SSH, which a ${provider} target is not; choose a cloud server or a server you own for the preview environment`,
    );
  }
  if (environment.runner !== "github") {
    issue(
      ["environment", "runner"],
      'must be "github" with previews: each pull request is built and deployed from GitHub\'s machines; set environment.runner to "github"',
    );
  }
  if (environment.build !== undefined && environment.build !== "github") {
    issue(
      ["environment", "build"],
      "must be \"github\" or absent with previews: pull requests' code is built only on GitHub's machines, never on a machine of yours; remove environment.build",
    );
  }
  if (environment.deploySource.from !== "main") {
    issue(
      ["environment", "deploySource", "from"],
      'must be "main" with previews: a preview environment deploys pull requests, never an image promoted from another environment; set environment.deploySource.from to "main"',
    );
  }
  if ((plan.servers ?? []).length > 0) {
    issue(
      ["servers"],
      "must be absent with previews: every preview runs on the preview environment's one server; remove servers, and every services[].server with them",
    );
  }
  const observability = plan.observability;
  const off = [
    ["beszel", "Beszel runs on prod's servers, not on previews"],
    ["grafanaCloud", "Grafana Cloud watches prod's servers, not previews"],
    ["monitoring", "monitoring watches prod's servers, not previews"],
    ["check", "the scheduled check watches a deployed app, and previews come and go"],
  ] as const;
  for (const [field, why] of off) {
    if (observability?.[field]?.enabled !== true) continue;
    issue(
      ["observability", field, "enabled"],
      `must be false with previews: ${why}; set observability.${field}.enabled to false`,
    );
  }
  if (plan.supplyChain.sign) {
    issue(
      ["supplyChain", "sign"],
      "must be false with previews: pull requests' images are short-lived and never signed; set supplyChain.sign to false",
    );
  }
  if (plan.cicd.deployTags.enabled) {
    issue(
      ["cicd", "deployTags", "enabled"],
      "must be false with previews: a preview is no deploy of main to tag; set cicd.deployTags.enabled to false",
    );
  }
  if (
    "swarm" in plan.target &&
    plan.target.swarm === true &&
    plan.security.basicAuth !== undefined
  ) {
    issue(
      ["security", "basicAuth"],
      `must be absent with previews on a Docker Swarm: no preview there asks for that password, so each would be open to whoever has its address; ${plan.target.provider === "portainer" ? "use security.cloudflareAccess instead, or remove it" : "remove it"}`,
    );
  }
  if (
    plan.target.provider === "own" &&
    plan.target.swarm === true &&
    plan.security.cloudflareAccess !== undefined
  ) {
    issue(
      ["security", "cloudflareAccess"],
      "must be absent with previews on your own Docker Swarm: OpsCrew can't put Cloudflare Access in front of them there yet, so each would be open to whoever has its address; remove it, or run the previews on a Docker Swarm in Portainer, which can have it",
    );
  }
  checkPreviewDns(previews, plan, issue);
  if (plan.app.name.length > PREVIEW_APP_NAME_MAX) {
    issue(
      ["app", "name"],
      `must be at most ${PREVIEW_APP_NAME_MAX} characters with previews: each preview's app is named <app.name>-pr-<number>, which must fit in 41; shorten the app's or the environment's name`,
    );
  }
}

/**
 * Previews in a Portainer the user runs: only on a Docker Swarm, where the preview gate takes the
 * place of the SSH login (ADR 0026, the amendment of 2026-12-30). GitHub reaches the gate only
 * through the Cloudflare Tunnel, and nothing calls Portainer's webhook.
 */
function checkPreviewGate(
  target: z.output<typeof PortainerTargetSchema>,
  plan: DeployPlanFields,
  issue: (path: (string | number)[], message: string) => void,
): void {
  if (target.swarm !== true) {
    issue(
      ["target", "swarm"],
      "must be true with previews: in Portainer, previews run only on a Docker Swarm, through OpsCrew's preview gate; for a standalone Docker environment choose a cloud server or a server you own for the preview environment",
    );
    return;
  }
  if (target.web.mode !== "tunnel") {
    issue(
      ["target", "web", "mode"],
      `must be "tunnel" with previews: GitHub reaches the preview gate only through a Cloudflare Tunnel, so your Swarm opens no port for it; set target.web to { mode: "tunnel" }`,
    );
  }
  if (target.redeploy !== "updater") {
    issue(
      ["target", "redeploy"],
      'must be "updater" with previews: GitHub asks the preview gate for each preview and never calls Portainer; set target.redeploy to "updater"',
    );
  }
  if (plan.dns.provider === "dnssrv") {
    issue(
      ["dns", "provider"],
      'must be "cloudflare" with previews in Portainer: they are reached only through a Cloudflare Tunnel; set dns.provider to "cloudflare" with dns.zone',
    );
  }
}

/**
 * A preview environment's DNS:
 * - On Cloudflare (`dns.provider: "cloudflare"`): a Cloudflare zone (`previews.domain` is
 *   `dns.zone` or below it) behind the proxy, open to Cloudflare only, without a domain or `www.`
 *   alias; its one record is the proxied wildcard `*.<domain>`.
 * - On OpsCrew Managed DNS (`dns.provider: "dnssrv"`, ADR 0026 2026-12-06 amendment, #203): a
 *   zone in OpsCrew Managed DNS (`previews.domain` is `dns.zone` or below it), DNS-only
 *   (`proxied: false`, `httpAllowedFrom: "any"`, no `dns.edge`), without a domain or `www.` alias;
 *   its one record is the DNS-only wildcard `*.<domain>` with a wildcard Let's Encrypt certificate
 *   issued via ACME DNS-01.
 */
function checkPreviewDns(
  previews: Previews,
  plan: DeployPlanFields,
  issue: (path: (string | number)[], message: string) => void,
): void {
  const { dns } = plan;
  if (dns.provider !== "cloudflare" && dns.provider !== "dnssrv") {
    issue(
      ["dns", "provider"],
      `must be "cloudflare" or "dnssrv" with previews: OpsCrew creates the wildcard record *.${previews.domain} in your Cloudflare zone or OpsCrew Managed DNS zone; set dns.provider to "cloudflare" or "dnssrv" with dns.zone`,
    );
    return;
  }
  const zoneLabel = dns.provider === "dnssrv" ? "OpsCrew Managed DNS zone" : "Cloudflare zone";
  if (dns.zone === undefined) {
    issue(
      ["dns", "zone"],
      `is required with previews: the ${zoneLabel} the wildcard record *.${previews.domain} goes in; set dns.zone to it`,
    );
  } else if (previews.domain !== dns.zone && !previews.domain.endsWith(`.${dns.zone}`)) {
    issue(
      ["environment", "previews", "domain"],
      `must be the zone (${dns.zone}) or a name below it, such as previews.${dns.zone}: the wildcard record goes in that ${zoneLabel}; set environment.previews.domain to one of them, or dns.zone to the zone it is in`,
    );
  }
  if (dns.domain !== undefined) {
    issue(
      ["dns", "domain"],
      `must be absent with previews: a preview environment serves no hostname of its own, only pr-<number>-<random>.${previews.domain}; remove dns.domain`,
    );
  }
  if (dns.provider === "cloudflare") {
    if (!dns.proxied) {
      issue(
        ["dns", "proxied"],
        "must be true with previews: behind Cloudflare's proxy a preview's name is in no public certificate, so nobody finds it without the link; set dns.proxied to true",
      );
    }
    if (plan.security.httpAllowedFrom === "any") {
      issue(
        ["security", "httpAllowedFrom"],
        `must be "edge" with previews: the preview server's web ports accept only Cloudflare, so nobody reaches a preview around the proxy; set security.httpAllowedFrom to "edge"`,
      );
    }
  } else {
    if (dns.proxied) {
      issue(
        ["dns", "proxied"],
        "must be false with OpsCrew Managed DNS (dnssrv) previews: OpsCrew Managed DNS is DNS-only; set dns.proxied to false",
      );
    }
    if (dns.edge !== undefined) {
      issue(
        ["dns", "edge"],
        "must be absent with OpsCrew Managed DNS (dnssrv) previews: DNS-only previews are served directly with a wildcard ACME DNS-01 certificate; remove dns.edge",
      );
    }
    if (plan.security.httpAllowedFrom !== "any") {
      issue(
        ["security", "httpAllowedFrom"],
        'must be "any" with OpsCrew Managed DNS (dnssrv) previews: OpsCrew Managed DNS is DNS-only, so visitors reach the preview server directly on ports 80/443; set security.httpAllowedFrom to "any"',
      );
    }
  }
  if (dns.www) {
    issue(
      ["dns", "www"],
      "must be false with previews: previews have no www. alias; set dns.www to false",
    );
  }
}

/** True when `host` (a URL's hostname) is an IPv4 or bracketed IPv6 address, not a name. */
function isIpHost(host: string): boolean {
  return (
    z.ipv4().safeParse(host).success || z.ipv6().safeParse(host.replace(/^\[|\]$/g, "")).success
  );
}

/**
 * The app's public URL as committed in `opscrew/plan.yaml`: it must name a domain. A URL on the
 * server's IP address would publish the address, which OpsCrew keeps in its local state
 * (`.opscrew/server.json`) instead.
 */
const DomainUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine((url) => !isIpHost(new URL(url).hostname), {
    message:
      "must name the app's domain, not the server's IP address (OpsCrew keeps the address in .opscrew/server.json, outside the repository)",
  });

/**
 * How the app's image is built. Design sets it; with `chosen: user` later designs keep the user's
 * builder unless the baseline or the architecture rules it out.
 */
export const AppBuildSchema = z
  .strictObject({
    builder: ImageBuilderSchema,
    /** `auto`: design chose the builder. `user`: the user set it. */
    chosen: z.enum(["auto", "user"]),
    /** One plain sentence naming the fact that decided the builder. */
    reason: z.string().min(1),
    /**
     * What the builder is given: the version as the app declares it, else OpsCrew's default for the
     * language. Only `other` may leave the version out.
     */
    runtime: z
      .strictObject({
        language: RuntimeLanguageSchema,
        version: z
          .string()
          .regex(/^\d+(?:\.\d+){0,2}$/, {
            message: "must be a version such as `24`, `3.13` or `4.0.7`",
          })
          .optional(),
      })
      .superRefine((runtime, ctx) => {
        if (runtime.language !== "other" && runtime.version === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["version"],
            message: 'is required for every language except "other"',
          });
        }
      }),
    /**
     * How the app service's Compose health check probes the health route, for a tool the image
     * has: the app's runtime (`node`, `bun`, `deno`, `python`, `ruby`, `php`), busybox `wget`
     * (static sites on Caddy), bash's `/dev/tcp` (images with bash but no interpreter, such as Go, Java, .NET and
     * Rust), or `none` (the user's own Dockerfile keeps its own `HEALTHCHECK`). Set by design.
     */
    probe: z.enum(["node", "bun", "deno", "python", "ruby", "php", "wget", "bash", "none"]),
    /**
     * The builder an automatic choice would pick, recorded by design so a failed deploy can name it
     * when the user chose another one.
     */
    automatic: ImageBuilderSchema.optional(),
    /**
     * For the user's own Dockerfile only: the working directory of its last stage, where the app
     * runs in the image, as detection read it (`facts.build.workdir`). Set by design.
     */
    workdir: AbsolutePathSchema.optional(),
    /**
     * For a plain PHP app built by Railpack only: the folder it serves, relative to the app
     * (`public`), so the rest of the app is never served. Set by design from `facts.webRoot`.
     */
    webRoot: RepoPathSchema.optional(),
    /**
     * For the user's own Dockerfile only: true gives its build the workflow's GitHub token as the
     * BuildKit secret `GITHUB_TOKEN`, for a build that calls GitHub's API. Set by hand; later
     * designs keep it. Absent means false.
     */
    githubToken: z.boolean().optional(),
    /**
     * For a PHP app built by Railpack only: the extensions its Composer packages require (`ext-*`
     * in `composer.json` and in every package of `composer.lock`, the development ones included,
     * since Railpack installs them), lower-case, without the prefix and those every PHP 8 build
     * has. Railpack installs them beside the ones the build always adds. Set by design. The names
     * go into a shell line of the deploy workflow, so only letters, digits and `_` are allowed.
     * An extension Composer finds in another package's `provide` (a polyfill) is listed as well,
     * and `install-php-extensions` may not be able to install it.
     */
    phpExtensions: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).optional(),
    /** Feature 083's PHP runtime and its tuning: see {@link PHP_BUILD_FIELDS}. */
    ...PHP_BUILD_FIELDS,
    /** Feature 084's Python runtime and its tuning: see {@link PYTHON_BUILD_FIELDS}. */
    ...PYTHON_BUILD_FIELDS,
    /** Feature 085's Ruby runtime and its tuning: see {@link RUBY_BUILD_FIELDS}. */
    ...RUBY_BUILD_FIELDS,
    /** Feature 088's compiled & JVM/CLR runtime build options: see {@link COMPILED_BUILD_FIELDS}. */
    ...COMPILED_BUILD_FIELDS,
    /** Feature 087's Elixir runtime version pins: see {@link ELIXIR_BUILD_FIELDS}. */
    ...ELIXIR_BUILD_FIELDS,
    /** Feature 086's JavaScript runtime and Deno's permissions: see {@link JS_BUILD_FIELDS}. */
    ...JS_BUILD_FIELDS,
  })
  .superRefine((build, ctx) => {
    for (const field of ["webRoot", "phpExtensions"] as const) {
      if (
        build[field] !== undefined &&
        (build.builder !== "railpack" || build.runtime.language !== "php")
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message:
            'is only for a PHP app built by Railpack (builder "railpack", runtime.language "php"); remove it',
        });
      }
    }
    if (build.githubToken === true && build.builder !== "own-dockerfile") {
      ctx.addIssue({
        code: "custom",
        path: ["githubToken"],
        message:
          'is only for a build from your own Dockerfile (builder "own-dockerfile"); remove it',
      });
    }
    for (const { path, message } of phpBuildIssues(build, build.phpRuntime ?? "frankenphp")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of pythonBuildIssues(build, "plan")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of rubyBuildIssues(build, "plan")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of compiledBuildIssues(build)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of elixirBuildIssues(build)) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
    for (const { path, message } of jsBuildIssues(build, "plan")) {
      ctx.addIssue({ code: "custom", path: [path], message });
    }
  });
export type AppBuild = z.output<typeof AppBuildSchema>;

/** How a new version replaces the running one (`plan.deploy`). */
export const DeploySettingsSchema = z.strictObject({
  /** `rolling`: the new copy takes traffic once healthy. `recreate`: stop, then start. */
  strategy: z.enum(["rolling", "recreate"]).default("rolling"),
  /** Seconds the old copy keeps for open requests. */
  drainSeconds: z.int().min(5).max(300).default(30),
  /** Why the strategy is not `rolling`, for example "the server has 512 MB of memory". */
  reason: z.string().min(1).optional(),
  /**
   * A snapshot of the databases on the app's server before each release, which a rollback can
   * restore. Absent: on in every environment, prod included, and off in a preview environment (read
   * it with `snapshotsOn`).
   */
  snapshots: z.boolean().optional(),
  /** How many versions' snapshots stay on the server. Absent: 3 (read it with `keepSnapshotsOf`). */
  keepSnapshots: z.int().min(1).max(10).optional(),
  /**
   * Services of the stop-only kinds (every kind but {@link ONLINE_SNAPSHOT_KINDS}) the pre-release
   * snapshot also copies, each stopped while it is copied. Absent: the enabled ClickHouse and Neo4j
   * services, outside Portainer (read it with `snapshotStopOf`).
   */
  snapshotStop: z.array(ComponentNameSchema).optional(),
  /**
   * The longest a new copy may take to answer its health check, in seconds, wherever one is waited
   * for: a deploy, a rollback, a canary, a copy the autoscaler adds, a restore drill (#617). Absent:
   * 60, or 120 for a PHP app. With `app.healthCheck` of kind `linuxgsm`, the longest the game may be
   * down while LinuxGSM installs and updates nothing (#650), 120 when absent.
   */
  healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
  /**
   * The longest `app.releaseCommand` may take, in minutes (#664), on a server, this computer, a
   * hosting account and in a Portainer. Absent: 60, or 20 in a Portainer. The most is what the
   * target and the Git host's jobs can hold ({@link checkReleaseTimeout}).
   */
  releaseTimeoutMinutes: ReleaseTimeoutMinutesSchema.optional(),
});

/** How many versions' snapshots stay on the server: `deploy.keepSnapshots`, or 3. */
export function keepSnapshotsOf(plan: { deploy: { keepSnapshots?: number | undefined } }): number {
  return plan.deploy.keepSnapshots ?? 3;
}

/** The age in days after which a credential is due for rotation: `credentials.maxAgeDays`, or 365. */
export function credentialMaxAgeDaysOf(plan: {
  credentials?: { maxAgeDays?: number | undefined } | undefined;
}): number {
  return plan.credentials?.maxAgeDays ?? 365;
}

/** The database kinds a snapshot dumps and a rollback restores. */
export const DATABASE_KINDS = ["postgres", "mysql", "mariadb", "mongodb"] as const;

/**
 * The kinds a snapshot copies while they run. Every other kind is stop-only: a snapshot includes
 * it only when the release's list ({@link snapshotStopOf}) or `snapshots.schedule.stop` names it,
 * and stops it meanwhile.
 */
export const ONLINE_SNAPSHOT_KINDS = [...DATABASE_KINDS, ...REDIS_PROTOCOL_KINDS] as const;

/** The stop-only kinds the pre-release snapshot copies when `deploy.snapshotStop` is absent. */
const STOPPED_DATABASE_KINDS = ["clickhouse", "neo4j"] as const;

/**
 * The services the snapshot before each release stops and copies: `deploy.snapshotStop` when set
 * (even empty), else the enabled ClickHouse and Neo4j services, which count as databases (ADR 0028,
 * 2026-11-12), in the plan's order; none in the user's Portainer, which stops no service.
 */
export function snapshotStopOf(plan: Pick<DeployPlan, "target" | "services" | "deploy">): string[] {
  if (plan.deploy.snapshotStop !== undefined) return plan.deploy.snapshotStop;
  if (plan.target.provider === "portainer") return [];
  return plan.services
    .filter(
      (service) => service.enabled && STOPPED_DATABASE_KINDS.some((kind) => kind === service.kind),
    )
    .map((service) => service.name);
}

/** What `snapshots.offsite.path` must be, for an SFTP machine. */
const SFTP_PATH_MESSAGE =
  "must be an absolute folder such as /backups, of letters, digits, dots, hyphens and underscores, without a trailing slash or . and .. parts";

/**
 * `plan.snapshots`: snapshots on a schedule and an encrypted copy of each off the server. Absent
 * fields take their defaults through `snapshotScheduleOf` and `snapshotOffsiteOf`, so a plan file
 * keeps its shape.
 */
export const SnapshotsSchema = z.strictObject({
  schedule: z
    .strictObject({
      /** `daily`, `weekly` or every `<n>h` (1 to 168 hours). Absent: weekly. */
      every: z
        .union([
          z.enum(["daily", "weekly"]),
          z.string().regex(/^(?:[1-9]|[1-9][0-9]|1[0-5][0-9]|16[0-8])h$/, {
            message: 'must be "daily", "weekly" or a number of hours from 1 to 168, such as "12h"',
          }),
        ])
        .optional(),
      /** How many scheduled snapshots stay. Absent: 4. */
      keep: z.int().min(1).max(30).optional(),
      /** Services of the stop-only kinds the scheduled snapshot also copies. Absent: none. */
      stop: z.array(ComponentNameSchema).optional(),
    })
    .optional(),
  /**
   * Where the encrypted copies go, by `provider`: a bucket OpsCrew plans in the `backups` root
   * (R2, Hetzner, DigitalOcean), the user's own S3-compatible bucket (`s3`), or a folder on the
   * user's own machine over SFTP (`sftp`). OpsCrew never creates, empties or deletes the last two.
   */
  offsite: z
    .discriminatedUnion("provider", [
      z
        .strictObject({
          provider: z.enum(["r2", ...BACKUP_STORAGE_PROVIDERS]),
          bucket: StorageSchema.shape.objectStorage.unwrap().shape.bucket,
          /**
           * The bucket's region or location, for example `fsn1` (Hetzner) or `fra1`
           * (DigitalOcean). Absent for R2, whose region is `auto`.
           */
          region: StorageSchema.shape.objectStorage.unwrap().shape.region.optional(),
          /** Days a copy is kept. Absent: 90. */
          days: z.int().min(1).max(3650).optional(),
        })
        .refine((offsite) => offsite.provider === "r2" || offsite.region !== undefined, {
          message:
            "needs the bucket's region for Hetzner and DigitalOcean, for example fsn1 or fra1; run `opscrew snapshot offsite on --to <provider> --region <region>` again",
          path: ["region"],
        }),
      z.strictObject({
        provider: z.literal("s3"),
        /** The S3 API's address: `https://`, a host and maybe a port, no path. */
        endpoint: z
          .string()
          .regex(/^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?\/?$/, {
            message:
              "must be an https:// address with no path, such as https://s3.eu-central-1.wasabisys.com",
          }),
        /** The user's bucket, which exists: OpsCrew never creates, empties or deletes it. */
        bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, {
          message:
            "must be the bucket's name: 3–63 lower-case letters, digits, dots or hyphens, starting and ending with a letter or digit",
        }),
        /** The bucket's region, as its provider names it. Absent: `us-east-1`. */
        region: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/, {
            message: "must be the bucket's region as its provider names it, such as eu-central-1",
          })
          .optional(),
        /** Days a copy is kept. Absent: 90. */
        days: z.int().min(1).max(3650).optional(),
      }),
      z.strictObject({
        provider: z.literal("sftp"),
        /** The machine's host name or IP address. */
        host: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$/, {
          message: "must be a host name or an IP address, such as backup.example.com",
        }),
        /** Its SSH port. Absent: 22. */
        port: z.int().min(1).max(65535).optional(),
        /** The account the server logs in as, with only the server's key. */
        user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/, {
          message:
            "must be the account's user name: letters, digits, dots, hyphens or underscores, not starting with a hyphen or dot",
        }),
        /** The account's folder the copies go in, absolute: `<path>/<app>-<env>/backups/…`. */
        path: z
          .string()
          .regex(/^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/, { message: SFTP_PATH_MESSAGE })
          .refine((path) => path.split("/").every((part) => part !== "." && part !== ".."), {
            message: SFTP_PATH_MESSAGE,
          }),
        /**
         * The machine's SSH host key (`<type> <base64>`), confirmed by its SHA-256 fingerprint
         * when the copy was turned on; the copies connect only to a machine that presents it.
         */
        hostKey: z
          .string()
          .regex(/^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,3}$/, {
            message:
              "must be the machine's SSH host key, such as ssh-ed25519 AAAA…; `opscrew snapshot offsite on --to sftp` reads it and asks you to confirm its fingerprint",
          }),
        /** Days a copy is kept. Absent: 90. */
        days: z.int().min(1).max(3650).optional(),
      }),
    ])
    .optional(),
  /**
   * Restore drills (029 plan.md 19.): present, drills are on for the environment; `schedule` runs
   * one weekly or daily, three hours after the scheduled snapshot's slot, which it needs. Absent:
   * no drill setting.
   */
  drills: z
    .strictObject({
      /** How often a scheduled drill proves the latest snapshot. Absent: drills by hand only. */
      schedule: z.enum(["weekly", "daily"]).optional(),
    })
    .optional(),
});
export type Snapshots = z.output<typeof SnapshotsSchema>;

/** `snapshots.schedule` with its defaults (weekly, keep 4, stop none), or undefined when off. */
export function snapshotScheduleOf(plan: {
  snapshots?: Snapshots | undefined;
}): { every: string; keep: number; stop: string[] } | undefined {
  const schedule = plan.snapshots?.schedule;
  if (schedule === undefined) return undefined;
  return {
    every: schedule.every ?? "weekly",
    keep: schedule.keep ?? 4,
    stop: schedule.stop ?? [],
  };
}

/** The providers of the bucket OpsCrew plans for the copies, in the `backups` root. */
export type BackupsBucketProvider = "r2" | BackupStorageProviderId;

/** A bucket OpsCrew plans for the copies ({@link backupsBucketOf}), with its defaults. */
export interface BackupsBucket {
  provider: BackupsBucketProvider;
  bucket: string;
  /** R2's is `auto`. */
  region: string;
  days: number;
}

/**
 * `snapshots.offsite` with its defaults, which every caller switches on by `provider`: a bucket
 * OpsCrew plans, the user's own S3-compatible bucket, or a folder on the user's machine over SFTP.
 */
export type SnapshotOffsite =
  | BackupsBucket
  | { provider: "s3"; endpoint: string; bucket: string; region: string; days: number }
  | {
      provider: "sftp";
      host: string;
      port: number;
      user: string;
      path: string;
      hostKey: string;
      days: number;
    };

/**
 * `snapshots.offsite` with its defaults (90 days; R2's region `auto`, an own bucket's `us-east-1`,
 * SFTP's port 22), or undefined when off.
 */
export function snapshotOffsiteOf(plan: {
  snapshots?: Snapshots | undefined;
}): SnapshotOffsite | undefined {
  const offsite = plan.snapshots?.offsite;
  if (offsite === undefined) return undefined;
  const days = offsite.days ?? 90;
  switch (offsite.provider) {
    case "sftp":
      return { ...offsite, port: offsite.port ?? 22, days };
    case "s3":
      return { ...offsite, region: offsite.region ?? "us-east-1", days };
    default:
      return { ...offsite, region: offsite.region ?? "auto", days };
  }
}

/**
 * The copies' bucket OpsCrew plans and approves in the `backups` root (R2, Hetzner, DigitalOcean),
 * with its defaults; undefined without the copy, or when it goes to the user's own bucket or
 * machine, which OpsCrew never plans.
 */
export function backupsBucketOf(plan: {
  snapshots?: Snapshots | undefined;
}): BackupsBucket | undefined {
  const offsite = snapshotOffsiteOf(plan);
  return offsite === undefined || offsite.provider === "s3" || offsite.provider === "sftp"
    ? undefined
    : offsite;
}

/**
 * Whether a release snapshots the app's data when `deploy.snapshots` is absent: in every
 * environment, prod included whatever the provider's backups, but never in a preview environment.
 */
export function snapshotsByDefault(plan: Pick<DeployPlan, "environment">): boolean {
  return plan.environment?.previews === undefined;
}

/**
 * True when each release snapshots the app's data: on a cloud server, the user's own server, this
 * computer or the user's Portainer, outside a preview environment, with `deploy.snapshots` true or
 * absent ({@link snapshotsByDefault}), and something a release snapshot copies, on the
 * app's server or an extra one: the `sqlite` volume, the kept folder or a `storage.volumes` folder not
 * set to `none`, an enabled service of the
 * {@link ONLINE_SNAPSHOT_KINDS}, or one of a stop-only kind {@link snapshotStopOf} names.
 */
export function snapshotsOn(
  plan: Pick<DeployPlan, "target" | "environment" | "services" | "deploy" | "storage">,
): boolean {
  const { provider } = plan.target;
  if (!onOneServer(provider) && provider !== "localhost" && provider !== "portainer") return false;
  if (plan.environment?.previews !== undefined) return false;
  const stop = snapshotStopOf(plan);
  const copied = plan.services.some(
    (service) =>
      service.enabled &&
      (ONLINE_SNAPSHOT_KINDS.some((kind) => kind === service.kind) || stop.includes(service.name)),
  );
  const folders =
    plan.storage?.sqlite !== undefined ||
    (plan.storage?.files !== undefined && storageFilesSnapshotOf(plan) !== "none") ||
    storageVolumesOf(plan).some((volume) => storageVolumeSnapshotOf(volume) !== "none");
  if (!copied && !folders) {
    return false;
  }
  return plan.deploy.snapshots ?? snapshotsByDefault(plan);
}

/**
 * A move to another target in progress (`opscrew retarget`): between two server targets (a cloud
 * server, the user's own server, the user's Portainer) or two site targets (Cloudflare's hosting,
 * GitHub Pages). `plan.target` is already the new target; `plan.deployment` describes the
 * deployment that receives traffic (the old side until the DNS switch). The servers' addresses
 * are never committed: OpsCrew keeps them in its local state (`.opscrew/server.json`). This
 * computer never moves.
 */
export const RetargetSchema = z.strictObject({
  /**
   * The deployment being replaced: its target, deploy settings and image build, which an abort
   * restores (the move may change the strategy and the builder for the new server).
   */
  from: z.strictObject({
    target: z.discriminatedUnion("provider", [
      CloudTargetSchema,
      OwnTargetSchema,
      PortainerTargetSchema,
      CloudflareWorkersTargetSchema,
      GithubPagesTargetSchema,
      // A move back to a server (feature 104).
      AwsTargetSchema,
      AzureTargetSchema,
      GcpTargetSchema,
    ]),
    deploy: DeploySettingsSchema.prefault({}),
    build: AppBuildSchema.optional(),
    /**
     * The bucket being left. Present only when the bucket moves: `plan.storage.objectStorage` is
     * then the new one, and this one is deleted at `--finish`.
     */
    objectStorage: StorageSchema.shape.objectStorage.unwrap().optional(),
    /** The old app server's member of the private network, which leaves it at `--finish`. */
    member: NetworkSchema.shape.members.unwrap().element.optional(),
    /**
     * The old app server's running cost items when the move started (their `since`; the extra
     * servers' lines stay out, as those servers do not move): `--finish` ends them, `--abort`
     * gives them their start back (031 US4).
     */
    running: z.array(CostItemSchema).optional(),
    /** `tuning` before the move, which `--abort` gives back: what the old server needed stays there. */
    tuning: TuningSchema.optional(),
    /**
     * `snapshots.schedule.stop` before the move, empty for none, which `--abort` gives back to a
     * schedule that is still on: a Portainer stops no service for a copy, so a move there takes the
     * schedule along without it (#785). Absent in a move an earlier version started, and in one to or
     * from AWS, Azure or Google Cloud, whose `plan` has it.
     */
    scheduleStop: z.array(ComponentNameSchema).optional(),
    /**
     * In a move to or from AWS, Azure or Google Cloud, which changes more of the plan than its
     * target: the whole plan of the old side. `--abort` gives it back, and `--finish` removes the old side by
     * it. Whatever reads it parses it as a plan (`planOfOldSide`).
     */
    plan: z.record(z.string(), z.unknown()).optional(),
  }),
  /** Last completed step. */
  step: z.enum(["started", "renamed", "created", "deployed", "migrated", "switched"]),
  /**
   * What starts empty on the new side instead of being copied: services on the app's server by
   * name, `app` for the app's own volumes, and `monitoring` for self-hosted monitoring on the
   * app's server.
   */
  empty: z.array(z.string()).default(() => []),
  /** Set while OpsCrew keeps the old server's app stopped (maintenance window, after the switch). */
  oldAppStoppedAt: IsoDateTimeSchema.optional(),
  /**
   * When the move lowered the TTL of the domain's records in OpsCrew Managed DNS to 60 seconds
   * (#187): the switch waits until resolvers dropped the old 300-second TTL.
   */
  dnsTtlLoweredAt: IsoDateTimeSchema.optional(),
  /** Present once `opscrew retarget --abort` began: its last completed step. */
  abort: z
    .strictObject({ step: z.enum(["started", "new-removed", "secrets-restored"]) })
    .optional(),
  /**
   * The old app server is gone for good (`opscrew retarget --server-lost app`, feature 105): the
   * move reads and stops nothing there. The user approved it at `confirmedAt`.
   */
  lost: z
    .strictObject({
      confirmedAt: IsoDateTimeSchema,
      /**
       * What showed it: `deleted` when its provider or Portainer no longer has it, `silent` when
       * nothing answered at its address, or another machine did.
       */
      proof: z.enum(["deleted", "silent"]),
      /** The snapshot of the app's off-server copy the new server starts from. */
      restore: z.string().min(1).max(200).optional(),
    })
    .optional(),
  startedAt: IsoDateTimeSchema,
});

/** A Cloudflare account or zone id: 32 lower-case hex characters. */
export const CloudflareIdSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/, { message: "must be a Cloudflare id (32 lower-case hex characters)" });

/**
 * A move of the app's Cloudflare zone to another Cloudflare account in progress (`opscrew
 * cloudflare move`), in the plan of every environment the move covers. Ids, flags and times only.
 */
export const CloudflareMoveSchema = z.strictObject({
  /** The zone that moves. */
  zone: FqdnSchema,
  /** The account that holds the zone when the move starts, and the zone there. */
  from: z.strictObject({ accountId: CloudflareIdSchema, zoneId: CloudflareIdSchema }),
  /** The account the zone moves to, and the zone there once it exists. */
  to: z.strictObject({ accountId: CloudflareIdSchema, zoneId: CloudflareIdSchema.optional() }),
  /** The registry published a DS record when the move started. */
  dsAtStart: z.boolean(),
  /** Last completed step. */
  step: z.enum(["started", "prepared", "adopted"]),
  /** Present once the abort began: its last completed step. */
  abort: z.strictObject({ step: z.enum(["started", "removed"]) }).optional(),
  startedAt: IsoDateTimeSchema,
  preparedAt: IsoDateTimeSchema.optional(),
  adoptedAt: IsoDateTimeSchema.optional(),
});

/**
 * A charge that recurs on its own (031 US4, research R4): the yearly renewal of a domain OpsCrew
 * bought, which the registrar charges up to 30 days before `next` while `autoRenew` is on.
 */
export const RenewalSchema = z.strictObject({
  /** The domain, for example `example.com`. */
  item: z.string().min(1),
  /** The registrar that charges it. */
  provider: RegistrarSchema,
  /** The renewal price per year, as the registrar quoted it at the purchase. */
  price: MoneySchema,
  /** The domain's expiry. */
  next: IsoDateTimeSchema,
  /** Off: nothing renews the domain, and it expires at `next`. */
  autoRenew: z.boolean(),
});
export type Renewal = z.infer<typeof RenewalSchema>;

/** The plan's cost: the design's estimate, and the renewals of the domains OpsCrew bought. */
const PlanCostSchema = CostEstimateSchema.safeExtend({
  renewals: z.array(RenewalSchema).optional(),
});

/** The largest request body nginx accepts, in MB (`app.maxBodyMb`). */
export const MaxBodyMbSchema = z.int().min(1).max(2048);

/** One of the app's variables in the plan (`app.env[]`): its name, never its value. */
export const AppVariableSchema = z
  .strictObject({
    name: EnvVarNameSchema,
    secret: z.boolean(),
    /**
     * `user`: the user provides it; `generated`: a random secret OpsCrew creates;
     * `derived`: OpsCrew fills it from the deployment (container URLs, the domain).
     */
    source: z.enum(["user", "generated", "derived"]),
    /**
     * True when the code has a default for it: `provision` may leave it unset and the app
     * keeps that default. Absent means false (a value is required).
     */
    optional: z.boolean().optional(),
    /**
     * True when the image's build reads it: it reaches the build as a build argument, as the
     * variables named with a browser prefix (`VITE_`, `NEXT_PUBLIC_`) do, and the image's
     * provenance lists it. Never with `secret: true` or `source: generated`. Absent means
     * false.
     */
    buildArg: z.boolean().optional(),
    /**
     * True when the image's build reads it as a BuildKit secret of its name, as a PHP app's
     * Composer credentials (`COMPOSER_AUTH`) or a Ruby or JavaScript app's npm registry token (`NPM_TOKEN`): it reaches the build only as that secret mount,
     * never as a build argument, an image layer or a log, and the running app does not get it.
     * With `environment.encryptedEnvFile` it may come from that file, when the image is built on
     * the environment's own runner machine (feature 127, FR-12710).
     * Only with `secret: true`, and only where a build can mount it ({@link checkBuildSecrets}).
     * Absent means false.
     */
    buildSecret: z.boolean().optional(),
  })
  .superRefine((variable, ctx) => {
    if (DATA_ENCRYPTION_RESERVED_ENV_VARS.has(variable.name)) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: `"${variable.name}" is OpsCrew's own encryption key name and cannot be declared as an app variable; choose another variable name`,
      });
    }
    if (variable.buildSecret === true && !variable.secret) {
      ctx.addIssue({
        code: "custom",
        path: ["buildSecret"],
        message: `${variable.name} is not secret, so it cannot be a build secret: a build secret is for a value that must stay out of the image. Set secret: true on it, or use buildArg for a value anyone may read.`,
      });
    }
    if (variable.buildArg !== true) return;
    const why = variable.secret
      ? "is secret"
      : variable.source === "generated"
        ? "is a random value OpsCrew generates"
        : undefined;
    if (why === undefined) return;
    ctx.addIssue({
      code: "custom",
      path: ["buildArg"],
      message: `${variable.name} ${why}, so it cannot be a build argument: a build argument is recorded in the image's provenance. Remove buildArg from it.`,
    });
  });

/**
 * `security.probeRule`: `root` has the edge's probe rule (`security.wafCustomRules`) block its paths
 * only at the start of the request's path. For an app whose own paths hold a probe's name below the
 * root, such as a file server's or a Git host's (#629); a WordPress site doesn't take it. Absent:
 * each edge's rule as it is for every other app.
 */
export const ProbeRuleSchema = z.enum(["root"]);

/** `app.streaming`: only ever `true`; an app whose answers end leaves it out. */
export const StreamingSchema = z
  .literal(true)
  .describe(
    "The app's answers never end, such as a radio stream: the policy checks refuse a proxy, CDN or tunnel in front of it.",
  );

const DeployPlanFieldsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  /** The environment this plan deploys; absent for prod. */
  environment: EnvironmentSchema.optional(),
  app: z.strictObject({
    /**
     * DNS-label safe; used for resource names. Unique in the repository: a further app's is its
     * key unless the user names it, and another environment's is `<name>-<env>`. A later design
     * keeps it.
     */
    name: AppNameSchema,
    /**
     * A further app's key (`opscrew/apps/<key>/`), in every environment's plan of the app; absent
     * for the repository's first app. Every per-repository name derives from it (`workflowPathFor`,
     * `deploySecretPrefix`, `githubEnvironmentFor`, `ghcrImageFor`, `appBranch`).
     */
    key: AppKeySchema.optional(),
    /**
     * Container port. Design sets it from what analyze detects; a later design keeps yours and
     * names what analyze found. Omitted for an app without a web process (`app.healthCheck`).
     */
    port: PortSchema.optional(),
    /**
     * The health route (defaults to `/health` when `port` is set). Design sets it from what
     * analyze detects; a later design keeps yours and names what analyze found.
     */
    healthPath: UrlPathSchema.describe(
      'HTTP health check path for an app with a web process (defaults to "/health" when app.port is set).',
    ).optional(),
    /**
     * Health check for an app without a web process (`process` or `command`, 068); mutually
     * exclusive with `port` and `healthPath`.
     */
    healthCheck: HealthCheckSchema.optional(),
    /**
     * The web process must never run twice (#623). Requires `deploy.strategy: "recreate"`, and no
     * `app.servers`, autoscaling or canary. Absent: it may.
     */
    single: SingleWebSchema.optional(),
    /** The app's answers never end, such as a radio stream: no edge may be in front of it. */
    streaming: StreamingSchema.optional(),
    /**
     * Extra public TCP/UDP ports exposed on the server outside the web edge (067), such as mail
     * ports (25/465/587/993) or game server ports. Requires `deploy.strategy: "recreate"`.
     */
    publicPorts: PublicPortsSchema.optional(),
    publicPortsIpv6: PublicPortsIpv6Schema.optional(),
    /**
     * Linux capabilities added back to the app's container after `cap_drop: [ALL]`, from the
     * companions' allowlist (for example a LinuxGSM game image's CHOWN, SETUID, SETGID,
     * DAC_OVERRIDE and FOWNER, which it needs to hand its data folder to its own user). Only where
     * the app runs as a Compose service: a server, Portainer or this computer. Absent means none.
     */
    capAdd: CapAddSchema.optional().describe(
      "Allowlisted Linux capabilities added back to the app's container after cap_drop: [ALL] (never SYS_ADMIN, NET_ADMIN, or ALL).",
    ),
    buildContext: RepoPathSchema.default("."),
    dockerfile: RepoPathSchema.default("Dockerfile"),
    /**
     * The folders outside the app's folder that its build uses; its deploy runs when they change.
     * A file works too, and `.` is the whole repository. Design sets them from detection (the
     * local workspace packages the build uses). Add your own: a later design keeps every entry
     * here and adds back any folder detection finds, so a detected one you remove returns.
     * Absent means none.
     */
    sharedPaths: z.array(RepoPathSchema).optional(),
    /**
     * Runs before each new version takes traffic (database migrations), in a one-off container
     * of the new image with the app's environment, from the image's working folder. A failure
     * stops the deploy and the previous version keeps serving. Design sets it from what analyze
     * detects; a later design keeps yours and names what analyze found. A removed one comes back
     * while analyze finds a command (a later design says so).
     */
    releaseCommand: CommandLineSchema.optional(),
    /**
     * The companions the release command needs (#617): these, and what they depend on, are up and
     * healthy before it runs, started when they are missing or stopped. A changed one is still
     * replaced after the release command. Absent: the companions start after it, as before.
     */
    dependsOn: AppDependsOnSchema.optional().describe(
      "Companions that are up and healthy before the release command runs.",
    ),
    /**
     * How a rollback undoes the newer version's migrations: the tool, and its commands that print
     * the applied migrations and undo them. Requires `releaseCommand`.
     */
    migrations: MigrationsSchema.optional(),
    /** The web process's memory limit. */
    memoryMb: MemoryMbSchema.default(512),
    /** The largest request body nginx accepts, in MB (`client_max_body_size`); Caddy sets none. */
    maxBodyMb: MaxBodyMbSchema.default(100),
    /** Names only, never values. */
    env: z.array(AppVariableSchema),
    /** Absent until design sets it. */
    build: AppBuildSchema.optional(),
    /**
     * Extra servers (`servers[].name`) that run additional copies of the web process beside `app`
     * (033). Absent: runs on `app` only.
     */
    servers: z.array(ServerNameSchema).min(1).optional(),
    /**
     * How many copies of the web process a Docker Swarm runs, spread over its nodes (113). Only on
     * a Swarm, and more than one only for an app that keeps nothing on its own disk. Absent: one.
     */
    replicas: z.int().min(1).max(50).optional(),
  }),
  target: DeployTargetSchema,
  /**
   * The id of the design option last chosen for this environment (`opscrew design`). A record only:
   * nothing but design reads it, and an older plan has none.
   */
  designOption: z.string().min(1).optional(),
  /**
   * The app's extra servers, for services or app/worker copies placed on them; the app's own
   * server is `target`. Absent: none (a plan without them keeps its bytes).
   */
  servers: z.array(ExtraServerSchema).optional(),
  /** Multi-server scaling and load-balancing settings (033). Absent when single-copy. */
  scaling: ScalingSchema.optional(),
  /** How a new version replaces the running one. */
  deploy: DeploySettingsSchema.prefault({}),
  /** Scheduled snapshots and their off-server copy; absent: neither. */
  snapshots: SnapshotsSchema.optional(),
  /** Workers and cron jobs, from the app's image. */
  processes: ProcessesSchema,
  /** The backing services OpsCrew runs next to the app (read them with `serviceOf`). */
  services: z.array(PlanServiceSchema).default(() => []),
  /** Services the app keeps using where they are hosted now. */
  externalServices: z.array(ServiceKindSchema),
  /** Persistent storage; absent when the app keeps no files. */
  storage: StorageSchema.optional(),
  companions: CompanionsSchema.optional(),
  cost: PlanCostSchema,
  codeChanges: z.array(
    z.strictObject({
      id: z.string().min(1),
      kind: CodeChangeKindSchema,
      path: RepoPathSchema,
      reason: z.string().min(1),
      status: CodeChangeStatusSchema,
    }),
  ),
  infra: z
    .strictObject({
      engine: z.enum(["auto", "tofu", "terraform"]).default("auto"),
      /** Defaults to the app's environment's own, `infraDirFor(app.key, environment.name)`. */
      dir: RepoPathSchema.optional(),
      /** Effective only with OpenTofu. */
      stateEncryption: z.boolean().default(true),
    })
    .prefault({}),
  dns: z.strictObject({
    provider: z.enum(["cloudflare", "bunny", "gcore", "dnssrv", "none"]),
    /**
     * Separate edge proxy in front of `dns.provider` (`"bunny" | "gcore" | "fastly"`; no
     * `"cloudflare"` value: absent with `proxied: true` means `dns.provider`'s own proxy). Refused
     * without `proxied: true`; `"fastly"` is also refused with `dns.provider: "none"`.
     */
    edge: z
      .enum(SEPARATE_EDGE_PROVIDER_IDS, {
        error: (issue) =>
          issue.input === "cloudflare"
            ? 'must not be "cloudflare": leave dns.edge unset when using Cloudflare as both DNS and edge (dns.provider: "cloudflare" with dns.proxied: true)'
            : undefined,
      })
      .optional(),
    /**
     * Required when `provider` is not `none` or when `edge` is set, except in a preview
     * environment's plan, which has none (its base is `environment.previews.domain`).
     */
    domain: FqdnSchema.optional(),
    /** Registrable zone, for example `example.com`. */
    zone: FqdnSchema.optional(),
    /**
     * Behind the active edge proxy. Design sets it from the target and the interview; on a server
     * OpsCrew creates, a later design keeps it.
     */
    proxied: z.boolean().default(true),
    /** Also serve `www.<domain>`. A later design keeps it while the domain stays the same. */
    www: z.boolean().default(false),
    /**
     * Set when OpsCrew bought the domain (`opscrew domain buy`). A later design keeps it, with
     * `zone`, while the domain stays inside the zone.
     */
    registration: z
      .strictObject({
        registrar: RegistrarSchema,
        registeredAt: IsoDateTimeSchema.optional(),
        expiresAt: IsoDateTimeSchema.optional(),
        autoRenew: z.boolean(),
        privacy: z.boolean(),
        dnssec: z.boolean(),
      })
      .optional(),
  }),
  cicd: z.strictObject({
    provider: z.enum(CICD_PROVIDERS).default(DEFAULT_CICD_PROVIDER),
    /**
     * Defaults to the app's environment's own, `workflowPathFor(app.key, environment.name, provider)`.
     * A later design keeps it.
     */
    workflowPath: RepoPathSchema.optional(),
    /**
     * Defaults to the provider's own registry (`ghcr` for GitHub Actions, `gitlab-registry` for
     * GitLab CI, `forgejo-registry` for Forgejo Actions, `gitea-registry` for Gitea Actions).
     * Azure DevOps has none, so Azure Pipelines pushes to the user's: `acr` (Azure Container
     * Registry, the default), `ghcr` or `docker-hub`.
     */
    registry: z.enum(CICD_REGISTRIES).optional(),
    /** Self-managed git platform host (e.g. `gitlab.company.internal`, `forgejo.example.com`); absent uses the platform default. */
    host: z.string().min(1).optional(),
    /**
     * Custom container registry host; absent uses the platform default (`ghcr.io`,
     * `registry.gitlab.com`, `codeberg.org`, or `gitea.com`). Required with Azure Pipelines, in
     * its registry's shape: `<name>.azurecr.io[/<namespace>]`, `ghcr.io/<owner>` or
     * `docker.io/<namespace>`.
     */
    registryHost: z.string().min(1).optional(),
    /**
     * Azure Pipelines only: an agent pool the user already runs, for Azure DevOps Server (which has
     * no Microsoft-hosted agents); absent runs on `ubuntu-latest`. OpsCrew registers no agent.
     */
    pool: z.string().min(1).optional(),
    /**
     * Bitbucket Pipelines only, in a private repository: the labels the user gave their own Linux
     * Docker runner, which then runs every step; absent runs on Bitbucket's own machines. OpsCrew
     * registers no runner.
     */
    runnerLabels: RunnerLabelsSchema.optional(),
    /** Deploys run on pushes to this branch. */
    branch: z.string().min(1).default("main"),
    /** A `deploy-<UTC time>` tag on the commit after each healthy deploy. */
    deployTags: z
      .strictObject({
        enabled: z.boolean().default(false),
        /** Also a GitHub Release naming the image digest. */
        release: z.boolean().default(false),
      })
      .prefault({}),
    /**
     * After a healthy deploy, keep the newest `keep` deployed images (with their SBOM and
     * provenance); never the running or the previous one.
     */
    imageRetention: z
      .strictObject({
        enabled: z.boolean().default(true),
        keep: z.int().min(2).max(100).default(10),
      })
      .prefault({}),
    /**
     * Paths whose pushes don't start a deploy: GitHub `on.push.paths` patterns from the
     * repository root, also for an app in a sub-folder (`docs/**`, `*.md`). Each is written as
     * `!<pattern>` before the deploy's own paths, so those still deploy. Kept as written.
     */
    skipPaths: z
      .array(
        z.string().superRefine((path, ctx) => {
          const refuse = (message: string) => ctx.addIssue({ code: "custom", message });
          if (path === "") {
            refuse(
              "must not be empty: write a path pattern such as `docs/**`, or remove the entry",
            );
          } else if (path.startsWith("!")) {
            refuse("leave out the `!`: OpsCrew adds it");
          } else if (path.startsWith("/")) {
            refuse("write it from the repository root without the leading `/`, such as `docs/**`");
          } else if (path.startsWith("./")) {
            refuse("write it from the repository root without the leading `./`, such as `docs/**`");
          } else if (/(^|\/)\.\.(\/|$)/.test(path)) {
            refuse(
              "a path inside the repository can't contain `..`: write it from the repository root",
            );
          }
        }),
      )
      .max(100, {
        message:
          "list at most 100 paths; a folder pattern such as `docs/**` covers everything in it",
      })
      .optional(),
  }),
  security: z
    .strictObject({
      sshAllowedCidrs: z
        .array(z.union([z.cidrv4(), z.cidrv6()]))
        .default(() => ["0.0.0.0/0", "::/0"]),
      /** Defaults to `edge` when `dns.proxied`, else `any`. */
      httpAllowedFrom: z
        .enum(["any", "edge"], {
          error: (issue) =>
            issue.input === "cloudflare"
              ? 'was renamed from "cloudflare" to "edge": set security.httpAllowedFrom to "edge"'
              : undefined,
        })
        .optional(),
      wafCustomRules: z.boolean().default(true),
      /**
       * Leaves a WordPress site's `/xmlrpc.php` open in the probe rule the edge in front of it has
       * (`wafCustomRules`), which blocks it otherwise: Jetpack and the WordPress mobile apps call
       * it (083, T8315). Read only for a WordPress site; the rule's other paths stay blocked.
       * Absent: blocked.
       */
      wordpressXmlrpc: z.boolean().optional(),
      /** Where in the path the edge's probe rule looks; {@link ProbeRuleSchema}. */
      probeRule: ProbeRuleSchema.optional(),
      imageScan: z.boolean().default(true),
      /** Opt-in HTTP Basic Auth rendered on OpsCrew's reverse proxy (055). */
      basicAuth: BasicAuthSchema.optional(),
      /** Opt-in Cloudflare Access (one-time PIN) in front of the environment (055). */
      cloudflareAccess: CloudflareAccessSchema.optional(),
    })
    .prefault({}),
  /** The private network of the app's servers and the user's devices; absent until one is added. */
  network: NetworkSchema.optional(),
  supplyChain: z
    .strictObject({
      /**
       * Keyless cosign signature of the image, on GitHub. For a private repository, its name and
       * workflow path become public in the transparency log.
       */
      sign: z.boolean().default(false),
    })
    .prefault({}),
  /** Portainer CE on the server; absent means off. */
  portainer: PortainerSchema.optional(),
  /** Self-hosted Gitea on the server; absent means off (feature 043 follow-up, issue #70). */
  gitea: GiteaSchema.optional(),
  /** Self-hosted Headscale mesh coordinator on the server; absent means off (feature 056 PR 2). */
  headscale: HeadscaleSchema.optional(),
  /** Bounded game-server action agent settings; absent means off (ADR 0043, issue #162). */
  gameServer: GameServerSchema.optional(),
  /** The app is a mail server, on a server of its own; absent means it isn't (feature 103). */
  mailServer: MailServerSchema.optional(),
  /** The scheduled check and the Beszel and Grafana Cloud add-ons; absent (or a part absent) is off. */
  observability: ObservabilitySchema.optional(),
  /**
   * Credential ages: older than `maxAgeDays` is due for rotation. Absent: 365 (read it with
   * `credentialMaxAgeDaysOf`).
   */
  credentials: z.strictObject({ maxAgeDays: z.int().min(30).max(3650).optional() }).optional(),
  /** Informational copy of approvals; the approval store is authoritative. */
  approvals: z
    .array(
      z.strictObject({
        planHash: PlanHashSchema,
        approver: z.string().min(1),
        at: IsoDateTimeSchema,
        kind: z.string().min(1),
      }),
    )
    .default(() => []),
  /**
   * What was deployed and when. The server's IP addresses are never committed (in a public
   * repository they would let anyone go around Cloudflare's proxy): OpsCrew keeps them in its
   * local state, `.opscrew/server.json`.
   */
  deployment: z
    .strictObject({
      /** The app's public URL on its domain; absent without a domain. */
      url: DomainUrlSchema.optional(),
      lastPlanHash: PlanHashSchema.optional(),
      /**
       * The SHA-256 of this plan as the last successful `opscrew provision` applied it, with that
       * OpsCrew's version, and without its records, `deployment.url`, `approvals`, `cost`,
       * `cicd.skipPaths` and `app.sharedPaths`. `opscrew workflows update` compares the plan with
       * it.
       */
      provisionedPlanSha256: PlanHashSchema.optional(),
      /** The OpsCrew version of that provision, which `provisionedPlanSha256` includes. */
      provisionedBy: z.string().min(1).optional(),
      /**
       * Which game runtime currently runs on the server (`"docker"` or `"linuxgsm"`, issue #632).
       * Written only for a game (`plan.gameServer !== undefined`) by `opscrew provision`,
       * `opscrew game migrate` when the runtime changes, `--finish`, and `--abort`, and cleared by
       * `opscrew destroy`. Excluded from `provisionedPlanSha256`; absent on plans from 0.2.17 or
       * older.
       */
      gameRuntime: GameServerRuntimeSchema.optional(),
      /**
       * Public admin pages as the last successful `opscrew provision` applied them (feature 120
       * wave 2): name, hostname and gate kind. Used to refuse changing a page's gate or hostname in
       * one step before the server's edge site updates. Excluded from `provisionedPlanSha256`.
       */
      publicAdminPages: z.array(ProvisionedPublicAdminPageSchema).optional(),
      lastApplyAt: IsoDateTimeSchema.optional(),
      /**
       * Whom the last successful apply opened ports 80 and 443 of the server OpsCrew created to:
       * everyone (`any`), or only the addresses of the edge provider named (spec 108). What the
       * plan asks is only what the next `opscrew provision` makes of it. Absent: not recorded (an
       * older OpsCrew's apply), so another app on the server can't tell from here.
       */
      webPortsOpenTo: WebPortsOpenToSchema.optional(),
      /**
       * An edge that gets a hostname's certificate only once the hostname points at it (#599,
       * #607): the edge, the hostnames whose certificate the infrastructure plan asks for, and
       * when that was applied. Without `at` it is asked and not applied yet. A hostname not listed
       * doesn't point at the edge yet, as far as OpsCrew knows. Without OpsCrew Managed DNS an app
       * deployed before this was recorded has none, and its certificates were asked for at once.
       */
      edgeNames: z
        .strictObject({
          edge: z.enum(SEPARATE_EDGE_PROVIDER_IDS),
          hostnames: z.array(z.string().min(1)),
          at: IsoDateTimeSchema.optional(),
        })
        .optional(),
      /** When the first deploy `opscrew verify` saw succeed started; set once, never updated. */
      firstDeployAt: IsoDateTimeSchema.optional(),
      /** When `opscrew destroy` removed the infrastructure. */
      destroyedAt: IsoDateTimeSchema.optional(),
      /**
       * Managed cloud load balancer cutover state (058 Wave A), recorded by `opscrew provision`:
       * - `"prepare"`: load balancer created alongside while DNS stays on the front server.
       * - `"active"`: every target passed provider health checks and DNS points at the load balancer.
       * - `"rollback"`: DNS moved back to the front server while the load balancer stays alive before removal.
       */
      loadBalancer: z
        .strictObject({
          /** Provider load balancer id once created in OpenTofu (absent while only the origin certificate has been uploaded). */
          id: z.string().min(1).optional(),
          stage: z.enum(["prepare", "active", "rollback"]),
          size: z.string().min(1).optional(),
          policy: LoadBalancerPolicySchema.optional(),
          healthCheckIntervalSeconds: z.number().int().min(5).max(300).optional(),
          /** Provider certificate id for the uploaded Cloudflare Origin CA certificate (never the key). */
          certificateId: z.string().min(1).optional(),
          /** Provider certificate name referenced by Terraform data sources. */
          certificateName: z.string().min(1).optional(),
          /** Non-secret SHA-256 hex fingerprint of the uploaded Cloudflare Origin CA certificate. */
          certificateSha256: z.string().min(1).optional(),
          /** Stable provider-private IPv4 assigned to each web server (e.g. Hetzner `10.10.1.10+`). */
          serverPrivateIps: z.record(z.string(), z.ipv4()).optional(),
          /** ISO 8601 time when `rollback` moved DNS back to the front server (step 2 waits >= 1 DNS TTL). */
          rollbackAt: IsoDateTimeSchema.optional(),
          /**
           * Health-check gate cutover state when adding kept-server autoscaling to an already-active
           * provider load balancer (Feature 112): `"prepare"` keeps the balancer checking `:18090`
           * while firewalls and Compose publish `:18091`; `"active"` switches the balancer check to
           * `:18091` once every web server is listening there.
           */
          healthGate: z.enum(["prepare", "active"]).optional(),
          /**
           * The web servers have run the container that shares a canary's visitors out behind this
           * balancer (126), so a deploy after canary rollouts are turned off takes it away.
           */
          canaryFront: z.literal(true).optional(),
          /**
           * The run of this stage hasn't finished (126): it stopped after its infrastructure, before
           * the servers' own plans or its files, so the next run does the same stage again. Only
           * ever on this computer: a finished run takes it out before it commits the plan, and a
           * record without it is of a run that finished.
           */
          unfinished: z.literal(true).optional(),
        })
        .optional(),
      /**
       * The servers in the provider's private network behind a managed load balancer, a network of
       * its own there (126): each server's address, recorded once it has joined. They stay in it
       * after the balancer is turned off, so none restarts (FR-12613). Absent for a provider whose
       * balancer brings its network, or none needed to join one.
       */
      privateNetwork: z
        .strictObject({
          provider: CloudProviderSchema,
          servers: z.record(z.string(), z.ipv4()),
          /**
           * The running server a run was restarting to join it, where the app was healthy before or
           * the autoscaler keeps its copy stopped. A run that stopped then leaves it here, so the
           * next one brings this server back before another restarts, also when the load balancer
           * was turned off meanwhile. Only ever on this computer.
           */
          joining: z.string().optional(),
        })
        .optional(),
      /**
       * Where each service ran after the last successful deploy: service name → `app` or an extra
       * server's name. Design compares it with `services[].server` to find a move.
       */
      placement: z.record(ComponentNameSchema, z.string()).optional(),
      /** Each PostgreSQL standby that streams: service name → its server and major (057). */
      replicas: z.record(ComponentNameSchema, ReplicaRecordSchema).optional(),
      /** Hash of the verified restore rehearsal for each migrated PostgreSQL data directory (045). */
      postgresDataGenerations: z
        .record(ComponentNameSchema, PostgresDataGenerationSchema)
        .optional(),
      /**
       * The OpsCrew version that last wrote the generated files (`0.2.12`, or `0.2.12-dev.<commit>`
       * for a build between releases). Information only: no comparison reads it.
       */
      generatedBy: z.string().min(1).optional(),
      /**
       * The servers that had settings of `tuning` at the last provision, by name: provision and
       * drift then look there also when the plan no longer asks for any.
       */
      tuned: z.array(z.string().min(1)).optional(),
    })
    .prefault({}),
  retarget: RetargetSchema.optional(),
  /** A move of the app's zone to another Cloudflare account in progress; absent when none. */
  cloudflareMove: CloudflareMoveSchema.optional(),
  /** A service's move between the app's servers in progress; absent when none. */
  move: MoveSchema.optional(),
  /**
   * Opt-in LUKS2 encryption at rest for the environment's databases, persistent volumes,
   * snapshots and drill copies on a server target (feature 081, FR-8103). Absent by default.
   * Read by design, provision, `iac-templates`, `connector-ssh-host`, unlock, status, drift,
   * rotate, and SecOps.
   */
  dataEncryption: DataEncryptionSchema.optional(),
  /**
   * The kernel settings and limits the user accepted for a server or one of its containers
   * (feature 106, FR-10613). Provision's host plan applies a server's; the next deploy a
   * container's. Taking one out puts back what was there before.
   */
  tuning: TuningSchema.optional(),
  /**
   * Pages for admins on a port of their own (feature 120), closed until `opscrew vpn grant` lets a
   * device in.
   */
  adminPorts: AdminPortsSchema.optional(),
});

/** A parsed plan before its cross-field rules and its defaults that depend on other fields. */
type DeployPlanFields = z.output<typeof DeployPlanFieldsSchema>;

const DeployPlanObjectSchema = DeployPlanFieldsSchema.superRefine((plan, ctx) => {
  const { environment } = plan;
  const { target } = plan;
  // A site no Cloudflare WAF sees must have the rule off: the setting waits there, unused.
  const ruleForcedOff =
    target.provider === "github-pages" ||
    (target.provider === "cloudflare-workers" && plan.dns.provider === "none");
  if (plan.security.probeRule !== undefined && !plan.security.wafCustomRules && !ruleForcedOff) {
    ctx.addIssue({
      code: "custom",
      path: ["security", "probeRule"],
      message:
        "can't go with security.wafCustomRules: false, which turns the probe rule off; remove one of the two",
    });
  }
  if (
    "edge" in target &&
    "caddyMemoryMb" in target &&
    target.caddyMemoryMb !== undefined &&
    (target.edge ?? "caddy") !== "caddy"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "caddyMemoryMb"],
      message: `is for Caddy only, and this server's proxy is ${target.edge} (target.edge): remove target.caddyMemoryMb, or set target.edge to "caddy"`,
    });
  }
  for (const name of Object.keys(plan.deployment.postgresDataGenerations ?? {})) {
    const service = plan.services.find((entry) => entry.name === name);
    if (
      !(isCloudTarget(plan.target) || plan.target.provider === "own") ||
      !service ||
      plan.move !== undefined ||
      plan.retarget !== undefined ||
      (plan.servers?.length ?? 0) > 0 ||
      service.server !== undefined ||
      (plan.deployment.placement?.[name] !== undefined &&
        plan.deployment.placement[name] !== APP_SERVER) ||
      service.kind !== "postgres" ||
      service.version !== "17" ||
      postgresImageVariant(service) !== "pgvector"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["deployment", "postgresDataGenerations", name],
        message:
          "a migrated PostgreSQL 17 pgvector data directory must stay on its original Docker server; moving or redistributing it is not supported",
      });
    }
  }
  if (
    plan.dns.provider !== "none" &&
    plan.dns.domain === undefined &&
    environment?.previews === undefined &&
    // A non-web app with a public admin page uses dns.zone without dns.domain (feature 120 wave 2).
    !(webProcessOf(plan) === undefined && hasPublicAdminPorts(plan)) &&
    // A hosting account has its own refusal (checkHostingTarget).
    !isHostingTarget(plan.target)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "domain"],
      message: `is required when dns.provider is "${plan.dns.provider}"`,
    });
  }
  if (plan.dns.edge !== undefined && plan.dns.edge === plan.dns.provider) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "edge"],
      message: `repeats dns.provider ("${plan.dns.provider}"): omit dns.edge when the same provider handles both DNS and the edge`,
    });
  }
  if (plan.dns.edge !== undefined && plan.dns.provider === "cloudflare") {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "edge"],
      message:
        plan.dns.edge === "fastly"
          ? 'cannot be combined with dns.provider: "cloudflare" yet: set dns.provider to "bunny", "gcore" or "dnssrv"'
          : `cannot be combined with dns.provider: "cloudflare" yet: use dns.provider: "${plan.dns.edge}" or dns.provider: "none" with dns.edge: "${plan.dns.edge}"`,
    });
  }
  if (plan.dns.edge !== undefined && !plan.dns.proxied) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "edge"],
      message:
        "is refused without dns.proxied: true: dns.edge names an edge proxy, so set dns.proxied to true or remove dns.edge",
    });
  }
  if (plan.dns.edge !== undefined && plan.dns.domain === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "domain"],
      message: `is required when dns.edge is "${plan.dns.edge}"`,
    });
  }
  if (plan.dns.provider === "dnssrv" && plan.dns.proxied && plan.dns.edge === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "proxied"],
      message:
        'must be false when dns.provider is "dnssrv" without dns.edge: OpsCrew Managed DNS is authoritative DNS only (no built-in HTTP proxy); set dns.proxied to false, or add dns.edge ("bunny", "gcore", or "fastly")',
    });
  }
  if (
    plan.dns.provider === "dnssrv" &&
    !isCloudProvider(plan.target.provider) &&
    plan.target.provider !== "own" &&
    plan.target.provider !== "portainer"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "provider"],
      message: `"dnssrv" is supported on cloud VPS, own server, and Portainer targets, not "${plan.target.provider}"`,
    });
  }
  const thirdPartyEdgeOrDns =
    plan.dns.edge ??
    (plan.dns.provider !== "none" &&
    plan.dns.provider !== "cloudflare" &&
    plan.dns.provider !== "dnssrv"
      ? plan.dns.provider
      : undefined);
  if (thirdPartyEdgeOrDns !== undefined && !isCloudProvider(plan.target.provider)) {
    ctx.addIssue({
      code: "custom",
      path: plan.dns.edge !== undefined ? ["dns", "edge"] : ["dns", "provider"],
      message: `"${thirdPartyEdgeOrDns}" is currently supported only on cloud VPS targets, not "${plan.target.provider}"`,
    });
  }
  if (plan.dns.edge === "fastly" && plan.dns.provider === "none") {
    ctx.addIssue({
      code: "custom",
      path: ["dns", "provider"],
      message:
        'cannot be "none" when dns.edge is "fastly": Fastly does not host DNS, so set dns.provider to "bunny", "gcore" or "dnssrv"',
    });
  }
  if (
    plan.target.provider === "own" &&
    plan.target.access === "tunnel" &&
    // A preview environment has its own refusal, as it has no domain.
    environment?.previews === undefined &&
    // A public admin page on a native game or no-web app has its own tunnel-mode refusal in checkAdminPorts.
    !(
      hasPublicAdminPorts(plan) &&
      (linuxGsmOf(plan) !== undefined || plan.dns.domain === undefined)
    ) &&
    // The zone is learned from Cloudflare at provision, before rendering (the renderer requires it).
    (plan.dns.provider !== "cloudflare" || plan.dns.domain === undefined)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["target", "access"],
      message:
        'can be "tunnel" only with a domain on Cloudflare (dns.provider "cloudflare" with dns.domain): the tunnel serves the app on that domain',
    });
  }
  if (
    plan.target.provider === "own" &&
    plan.target.access === "public" &&
    plan.dns.provider === "cloudflare" &&
    plan.dns.proxied &&
    plan.security.httpAllowedFrom === "any" &&
    // A preview environment has its own refusal.
    environment?.previews === undefined
  ) {
    // Docker-published ports bypass the server's firewall: behind the proxy only OpsCrew's
    // filter for Cloudflare's addresses keeps visitors from going around Cloudflare.
    ctx.addIssue({
      code: "custom",
      path: ["security", "httpAllowedFrom"],
      message:
        'must be "edge" when your own server serves the site directly behind Cloudflare\'s proxy (only OpsCrew\'s filter then keeps visitors from reaching the server around Cloudflare); to let everyone reach the server, set dns.proxied to false (DNS only), or use a Cloudflare Tunnel (target.access "tunnel")',
    });
  }
  checkServerSetup(plan, ctx);
  if (plan.retarget !== undefined) checkRetarget(plan.retarget, plan, ctx);
  if (plan.cloudflareMove !== undefined) checkCloudflareMove(plan.cloudflareMove, plan, ctx);
  if (plan.gameServer?.migration !== undefined) checkGameMigration(plan, ctx);
  if (plan.target.provider === "portainer") checkPortainerTarget(plan.target, plan, ctx);
  if (plan.target.provider === "localhost") checkLocalhostTarget(plan, ctx);
  if (isServerlessTarget(plan.target)) checkServerlessTarget(plan.target, plan, ctx);
  if (isHostingTarget(plan.target)) checkHostingTarget(plan, ctx);
  if (plan.target.provider === "kubernetes") checkKubernetesTarget(plan.target, plan, ctx);
  checkHome(plan, ctx);
  checkHealthCheck(plan, ctx);
  checkPublicPorts(plan, ctx);
  checkSingleWeb(plan, ctx);
  if (plan.target.provider !== "kubernetes") checkSwarmCopies(plan, ctx);
  checkSharedPorts(plan, ctx);
  checkSharedWeb(plan, ctx);
  checkCompanions(plan, ctx);
  checkAdminPorts(plan, ctx);
  if (environment !== undefined) checkEnvironment(environment, plan, ctx);
  checkEncryptedEnvFile(plan, ctx);
  checkEncryptedFiles({ ...plan, native: linuxGsmOf(plan) !== undefined }, ctx);
  if (environment?.previews !== undefined) {
    checkPreviews(environment, environment.previews, plan, ctx);
  }
  checkSubdomains(plan, ctx);
  checkGitea(plan, ctx);
  checkHeadscale(plan, ctx);
  checkGameServer(plan, ctx);
  checkMailServer(plan, ctx);
  checkAppCapAdd(plan, ctx);
  checkBuildSecrets(plan, ctx);
  checkObservability(plan, ctx);
  checkCloudflareEdgeNames(plan, ctx);
  checkComponents(plan, ctx);
  checkPlacement(plan, ctx);
  const onSwarmTarget = "swarm" in plan.target && plan.target.swarm === true;
  if (onSwarmTarget) {
    if (plan.scaling?.autoscale !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["scaling", "autoscale"],
        message:
          "is for Compose server targets, not a Docker Swarm; use scaling.swarmAutoscale instead",
      });
    }
    if (plan.scaling?.workerAutoscale !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["scaling", "workerAutoscale"],
        message:
          "is for Compose server targets, not a Docker Swarm; use scaling.swarmAutoscale.workers instead",
      });
    }
  } else if (plan.scaling?.workerAutoscale !== undefined) {
    for (const { path, message } of workerAutoscaleIssues(plan.scaling.workerAutoscale, plan)) {
      ctx.addIssue({
        code: "custom",
        path: ["scaling", "workerAutoscale", ...path],
        message,
      });
    }
  }
  if (plan.scaling?.swarmAutoscale !== undefined) {
    for (const { path, message } of swarmAutoscaleIssues(plan.scaling.swarmAutoscale, plan)) {
      ctx.addIssue({
        code: "custom",
        path: ["scaling", "swarmAutoscale", ...path],
        message,
      });
    }
  }
  for (const { path, message } of poolIssues(plan)) {
    ctx.addIssue({ code: "custom", path, message });
  }
  checkCicd(plan, ctx);
  checkDatabaseRollback(plan, ctx);
  checkSnapshots(plan, ctx);
  checkHealthTimeout(plan, ctx);
  checkReleaseTimeout(plan, ctx);
  checkEnvironmentProtection(plan, ctx);
  checkDataEncryption(plan, ctx);
  for (const { path, message } of tuningIssues(plan)) {
    ctx.addIssue({ code: "custom", path, message });
  }
});

const SAFE_PROTECTION_HEALTH_PATH = /^\/[A-Za-z0-9._~/-]*$/;

/**
 * Environment protection rules (`security.basicAuth` and `security.cloudflareAccess`, feature 055):
 * - HTTP Basic Auth runs on OpsCrew's reverse proxy (Caddy, nginx or OpenLiteSpeed), so it is
 *   refused on targets without one (Cloudflare hosting, GitHub Pages, shared hosting, managed clouds,
 *   the user's Kubernetes cluster).
 * - Cloudflare Access sits at Cloudflare's edge, so it requires a Cloudflare-hosted site (Workers)
 *   or a domain served through Cloudflare's proxy or tunnel; on proxied servers it refuses
 *   `security.httpAllowedFrom: "any"` (direct origin bypass), and on Workers it refuses
 *   `workersDev: true` or `previewUrls: true` (unprotected workers.dev bypass). Refused where OpsCrew
 *   sets no Access up: GitHub Pages, a Portainer without a Swarm, shared hosting, managed clouds and a
 *   Kubernetes cluster, whose Ingress would also answer whoever goes around Cloudflare.
 * - When either protection is enabled, `app.healthPath` must match `^/[A-Za-z0-9._~/-]*$` so no
 *   wildcard, query string, or config metacharacter can widen the health-route exemption.
 */
function checkEnvironmentProtection(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { target, dns, security } = plan;
  const hasOpscrewEdge =
    isCloudTarget(target) ||
    target.provider === "own" ||
    target.provider === "localhost" ||
    target.provider === "portainer";
  if (
    (security.basicAuth !== undefined || security.cloudflareAccess !== undefined) &&
    plan.app.healthPath !== undefined &&
    !SAFE_PROTECTION_HEALTH_PATH.test(plan.app.healthPath)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["app", "healthPath"],
      message:
        "must match ^/[A-Za-z0-9._~/-]*$ when HTTP Basic Auth or Cloudflare Access is enabled (no wildcards, query strings, semicolons, or braces that could widen or inject into the health-route exemption)",
    });
  }
  if (security.basicAuth !== undefined && !hasOpscrewEdge) {
    const instead =
      target.provider === "cloudflare-workers"
        ? "use security.cloudflareAccess instead to protect a Cloudflare-hosted site"
        : "remove security.basicAuth or deploy on a server target";
    ctx.addIssue({
      code: "custom",
      path: ["security", "basicAuth"],
      message: `is supported only on targets behind OpsCrew's reverse proxy (Caddy, nginx or OpenLiteSpeed), not "${target.provider}"; ${instead}`,
    });
  }
  if (security.cloudflareAccess !== undefined) {
    if (target.provider === "github-pages") {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message:
          'is refused with GitHub Pages: GitHub Pages is DNS-only, so Cloudflare\'s proxy never sees its traffic; use Cloudflare hosting ("cloudflare-workers") for Cloudflare Access, or remove security.cloudflareAccess',
      });
      return;
    }
    if (target.provider === "portainer" && target.swarm !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message:
          "is not supported on Portainer targets (OpsCrew does not provision Cloudflare Access for Portainer app hostnames); use security.basicAuth instead or remove security.cloudflareAccess",
      });
      return;
    }
    if (isHostingTarget(target)) {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message:
          "is not supported on shared hosting targets (OpsCrew does not provision Cloudflare Access for shared hosting app hostnames); remove security.cloudflareAccess",
      });
      return;
    }
    if (target.provider === "kubernetes") {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message:
          "is not supported on Kubernetes targets (OpsCrew does not provision Cloudflare Access for an app in your cluster); remove security.cloudflareAccess and use a login in the app or in your Ingress controller, or deploy the app on a server target",
      });
      return;
    }
    if (isManagedCloudTarget(target)) {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message: `is not supported on "${target.provider}" managed cloud targets (OpsCrew does not provision Cloudflare Access for managed cloud app hostnames); remove security.cloudflareAccess`,
      });
      return;
    }
    if (target.provider === "cloudflare-workers") {
      if (target.workersDev) {
        ctx.addIssue({
          code: "custom",
          path: ["target", "workersDev"],
          message:
            "must be false when security.cloudflareAccess is enabled: the workers.dev URL bypasses Cloudflare Access on your custom domain",
        });
      }
      if (target.previewUrls) {
        ctx.addIssue({
          code: "custom",
          path: ["target", "previewUrls"],
          message:
            "must be false when security.cloudflareAccess is enabled: version preview URLs bypass Cloudflare Access on your custom domain",
        });
      }
      return;
    }
    const usesServerTunnel =
      (target.provider === "own" && target.access === "tunnel") ||
      (target.provider === "portainer" && target.web.mode === "tunnel");
    const proxiedOnCloudflare =
      dns.provider === "cloudflare" &&
      dns.edge === undefined &&
      (dns.proxied || usesServerTunnel || plan.environment?.previews !== undefined);
    if (!proxiedOnCloudflare) {
      ctx.addIssue({
        code: "custom",
        path: ["security", "cloudflareAccess"],
        message:
          'requires a Cloudflare-hosted site ("cloudflare-workers") or a domain served through Cloudflare\'s proxy or tunnel (dns.provider "cloudflare" with dns.proxied true); enable Cloudflare proxying or use security.basicAuth instead',
      });
      return;
    }
    if (!usesServerTunnel && hasOpscrewEdge && security.httpAllowedFrom === "any") {
      ctx.addIssue({
        code: "custom",
        path: ["security", "httpAllowedFrom"],
        message:
          'must be "edge" (or use a Cloudflare Tunnel) when security.cloudflareAccess is enabled on a server target: "any" allows direct requests to the server IP that bypass Cloudflare Access',
      });
    }
  }
}

/**
 * One OCI repository path component: lower-case letters and digits, joined by `.`, `_` or `-`
 * (a regular expression's source, without anchors).
 */
export const OCI_PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";

/**
 * The registries Azure Pipelines pushes to (Azure DevOps has none of its own), and the shape of
 * `cicd.registryHost` for each.
 */
const AZURE_PIPELINES_REGISTRY_HOSTS = {
  // A registry's name is 5-50 letters and digits.
  acr: {
    pattern: new RegExp(`^[a-z0-9]{5,50}\\.azurecr\\.io(?:/${OCI_PATH_COMPONENT})?$`),
    shape: "<name>.azurecr.io or <name>.azurecr.io/<namespace>",
  },
  // A GitHub account's name: letters, digits and single hyphens, at most 39.
  ghcr: { pattern: /^ghcr\.io\/[a-z0-9](?:-?[a-z0-9]){0,38}$/, shape: "ghcr.io/<owner>" },
  "docker-hub": {
    pattern: new RegExp(`^docker\\.io/${OCI_PATH_COMPONENT}$`),
    shape: "docker.io/<namespace>",
  },
} as const;

/**
 * CI/CD provider rules, driven by {@link CICD_HOSTS}: `cicd.registry` matches `cicd.provider`
 * (external-registry hosts push to the user's registry), `cicd.pool` and `cicd.runnerLabels` stay
 * on the host whose `ownMachine` names them, and non-GitHub CI/CD providers target only cloud VPS
 * and own-server deployments until other targets have matching pipelines. `cicd.skipPaths` needs a
 * push path filter (`filtersPaths`), and is refused on managed cloud targets (one rule for every
 * managed cloud, an ec2-compose host included). GitHub-only features (`refuses`) are refused with
 * the host's platform name.
 */
function checkCicd(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { provider, registry } = plan.cicd;
  const host = CICD_HOSTS[provider];
  const skips = (plan.cicd.skipPaths?.length ?? 0) > 0;
  if (plan.cicd.runnerLabels !== undefined && host.ownMachine !== "runnerLabels") {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "runnerLabels"],
      message:
        'is only for cicd.provider "bitbucket-pipelines": the labels of your own Bitbucket runner; remove cicd.runnerLabels',
    });
  }
  if (plan.cicd.pool !== undefined && host.ownMachine !== "pool") {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "pool"],
      message:
        'is only for cicd.provider "azure-pipelines": the agent pool its pipeline runs on; remove cicd.pool',
    });
  }
  if (host.registryMode === "external") {
    checkAzurePipelines(plan, ctx);
  } else if (host.registryMode === "own-or-external") {
    checkBitbucketPipelines(plan, ctx);
  } else if (registry !== undefined && registry !== host.registry) {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "registry"],
      message: `must be "${host.registry}" when cicd.provider is "${provider}"`,
    });
  }
  if (plan.target.provider === "kubernetes") {
    if (!host.kubernetes) {
      const supported = CICD_PROVIDERS.filter((id) => CICD_HOSTS[id].kubernetes)
        .map((id) => `"${id}"`)
        .join(" or ");
      ctx.addIssue({
        code: "custom",
        path: ["cicd", "provider"],
        message: `is supported on Kubernetes targets only with ${supported}`,
      });
    }
  } else if (
    !onGitHub(plan.cicd) &&
    !isCloudTarget(plan.target) &&
    plan.target.provider !== "own"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "provider"],
      message: `is supported only for cloud server and own-server targets (not "${plan.target.provider}")`,
    });
  }
  if (releasedByUser(plan)) {
    checkReleasedByUser(plan, ctx);
  } else if (host.sshOnly && plan.target.provider !== "kubernetes") {
    checkSshPipeline(plan, ctx);
  }
  if (skips && !host.filtersPaths) {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "skipPaths"],
      message: `can't be used with cicd.provider "${provider}": OpsCrew's ${host.pipeline} pipeline doesn't filter pushes by path, so it can't skip these paths there. cicd.skipPaths works only on GitHub Actions and Forgejo or Gitea Actions; remove it`,
    });
  }
  if (host.refuses.length > 0) {
    const issue = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (host.refuses.includes("deployTags") && plan.cicd.deployTags.enabled) {
      issue(
        ["cicd", "deployTags", "enabled"],
        `must be false with cicd.provider "${provider}": the job that tags deploys works only on GitHub, not on ${host.platform}; set cicd.deployTags.enabled to false`,
      );
    }
    if (host.refuses.includes("sign") && plan.supplyChain.sign) {
      issue(
        ["supplyChain", "sign"],
        `must be false with cicd.provider "${provider}": images are signed with the identity GitHub gives a workflow, which ${host.platform} has no equivalent of here; set supplyChain.sign to false`,
      );
    }
    if (host.refuses.includes("previews") && plan.environment?.previews !== undefined) {
      issue(
        ["environment", "previews"],
        `can't be used with cicd.provider "${provider}" yet: the preview workflow works only on GitHub and GitLab, not on ${host.platform}; remove environment.previews`,
      );
    }
    if (host.refuses.includes("dataEncryption") && plan.dataEncryption !== undefined) {
      issue(
        ["dataEncryption"],
        `can't be used with cicd.provider "${provider}": the deploy and the scheduled unlock use GitHub environment secrets, and this repository is on ${host.platform}; keep the repository on GitHub, or remove dataEncryption`,
      );
    }
  }
  if (isManagedCloudTarget(plan.target) && skips) {
    ctx.addIssue({
      code: "custom",
      path: ["cicd", "skipPaths"],
      message:
        "can't be used on a managed cloud target (AWS, Azure or Google Cloud): its services' deploy workflows have no path filter, and OpsCrew keeps one rule for every managed cloud, an ec2-compose host's server workflow included. cicd.skipPaths works on the other targets' GitHub, Forgejo or Gitea Actions workflows; remove it",
    });
  }
}

/**
 * Rules for SSH-only pipelines (`host.sshOnly`): their pipelines deploy over SSH to the app's
 * server alone (`pipeline-shell.ts`), so a tunnel (unless OpsCrew installs a runner on the server
 * and the plan uses it), extra servers, servers a pool creates (100) and an edge's origin header,
 * which they don't deploy, are refused.
 */
function checkSshPipeline(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const { provider } = plan.cicd;
  const host = CICD_HOSTS[provider];
  const onServer = plan.environment?.runner === "server";
  if (plan.target.provider === "own" && plan.target.access === "tunnel" && !onServer) {
    const reach = "its pipeline reaches the server over SSH, which the tunnel doesn't open to it";
    ctx.addIssue({
      code: "custom",
      path: ["target", "access"],
      message: host.serverRunner
        ? `can't be "tunnel" with cicd.provider "${provider}" unless the deploy runs on the server: ${reach}; set environment.runner to "server", or target.access to "public"`
        : `can't be "tunnel" with cicd.provider "${provider}" yet: ${reach}; set target.access to "public"`,
    });
  }
  if (plan.servers !== undefined && plan.servers.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["servers"],
      message: `can't be used with cicd.provider "${provider}" yet: its pipeline deploys to the app's server only; move the services to the app's server (remove their server) and remove servers`,
    });
  }
  if (plan.scaling?.pool !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["scaling", "pool"],
      message: `can't be used with cicd.provider "${provider}" yet: its pipeline deploys to the app's server only, so the copies on created servers would keep an old release; deploy with GitHub, Forgejo or Gitea Actions, or remove scaling.pool and poolMode: "on-demand"`,
    });
  }
  const edge = activeEdgeProvider(plan);
  if (edge !== undefined && EDGES[edge].sharedHeader && plan.security.httpAllowedFrom === "edge") {
    ctx.addIssue({
      code: "custom",
      path: ["security", "httpAllowedFrom"],
      message: `can't be "edge" with ${edge} and cicd.provider "${provider}" yet: ${edge} reaches the server with OpsCrew's origin header, which this pipeline doesn't put on the server; use Cloudflare's proxy (dns.provider "cloudflare"), or set security.httpAllowedFrom to "any" (the server then also answers requests that don't come through ${edge})`,
    });
  }
}

/**
 * What a plan whose user releases it (`environment.runner: none`, feature 123) can't ask for because
 * only a pipeline does it: a build place, a tag per deploy, signed images, and the origin header of
 * an edge that isn't Cloudflare.
 */
function checkReleasedByUser(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const { refuses } = CICD_HOSTS[plan.cicd.provider];
  if (plan.environment?.build !== undefined) {
    issue(
      ["environment", "build"],
      'is where a pipeline builds the image, and with environment.runner "none" `opscrew release` builds it, on the server or on your computer; remove environment.build',
    );
  }
  if (plan.cicd.deployTags.enabled && !refuses.includes("deployTags")) {
    issue(
      ["cicd", "deployTags", "enabled"],
      'must be false with environment.runner "none": a pipeline\'s job tags each deploy, and no pipeline deploys here; set cicd.deployTags.enabled to false',
    );
  }
  if (plan.supplyChain.sign && !refuses.includes("sign")) {
    issue(
      ["supplyChain", "sign"],
      'must be false with environment.runner "none": images are signed with the identity GitHub gives a workflow, and no workflow builds them here; set supplyChain.sign to false',
    );
  }
  const edge = activeEdgeProvider(plan);
  if (edge !== undefined && EDGES[edge].sharedHeader && plan.security.httpAllowedFrom === "edge") {
    issue(
      ["security", "httpAllowedFrom"],
      `can't be "edge" with ${edge} and environment.runner "none" yet: ${edge} reaches the server with OpsCrew's origin header, which a release doesn't put on the server; use Cloudflare's proxy (dns.provider "cloudflare"), or set security.httpAllowedFrom to "any" (the server then also answers requests that don't come through ${edge})`,
    );
  }
}

/**
 * Bitbucket Pipelines rules (spec 062): supports native Bitbucket Packages (`crg.apkg.io`, GA on
 * Standard/Premium org-linked workspaces) or external registries (`ghcr`, `docker-hub`, `acr`) with
 * `cicd.registryHost` in that registry's shape.
 */
function checkBitbucketPipelines(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const { registry } = plan.cicd;
  if (registry === undefined) {
    issue(
      ["cicd", "registry"],
      'is required when cicd.provider is "bitbucket-pipelines" (Bitbucket has no universal default registry): choose "bitbucket-packages" (Standard/Premium monthly plans; create and link the package first), "ghcr" (GitHub Container Registry with cicd.registryHost "ghcr.io/<owner>"), or "docker-hub" (Docker Hub with cicd.registryHost "docker.io/<user>"); set cicd.registry',
    );
  } else if (registry === "bitbucket-packages") {
    if (plan.cicd.registryHost !== undefined) {
      issue(
        ["cicd", "registryHost"],
        'is refused when cicd.registry is "bitbucket-packages": Bitbucket Packages always pushes to crg.apkg.io/<workspace>/<repo> using BITBUCKET_PACKAGES_TOKEN; remove cicd.registryHost, or choose an external registry ("ghcr", "docker-hub", or "acr")',
      );
    }
  } else {
    if (!Object.hasOwn(AZURE_PIPELINES_REGISTRY_HOSTS, registry)) {
      const allowed = [
        '"bitbucket-packages"',
        ...Object.keys(AZURE_PIPELINES_REGISTRY_HOSTS).map((id) => `"${id}"`),
      ];
      issue(
        ["cicd", "registry"],
        `must be ${orText(allowed)} when cicd.provider is "bitbucket-pipelines"`,
      );
    } else if (plan.cicd.registryHost === undefined) {
      issue(
        ["cicd", "registryHost"],
        `is required when cicd.provider is "bitbucket-pipelines" with cicd.registry "${registry}": set cicd.registryHost to your registry's address`,
      );
    } else {
      const host =
        AZURE_PIPELINES_REGISTRY_HOSTS[registry as keyof typeof AZURE_PIPELINES_REGISTRY_HOSTS];
      if (!host.pattern.test(plan.cicd.registryHost)) {
        issue(
          ["cicd", "registryHost"],
          `must be ${host.shape}, in lower case, with cicd.registry "${registry}"; set cicd.registryHost to your registry's address`,
        );
      }
    }
  }
  if (plan.app.key !== undefined) {
    issue(
      ["app", "key"],
      'can\'t be used with cicd.provider "bitbucket-pipelines" in v1: Bitbucket Pipelines reads a single bitbucket-pipelines.yml file at the repository root, so multiple apps in one repository would overwrite each other; deploy one app per repository or remove app.key',
    );
  }
  if (plan.environment?.name !== undefined) {
    issue(
      ["environment", "name"],
      "can't be used with cicd.provider \"bitbucket-pipelines\" in v1: Bitbucket Pipelines reads a single bitbucket-pipelines.yml file at the repository root, so a second environment would replace production's file; deploy production only in v1",
    );
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["environment", "previews"],
      'can\'t be used with cicd.provider "bitbucket-pipelines" yet: pull-request previews are not built for Bitbucket Pipelines in v1; remove environment.previews',
    );
  }
  if (
    plan.environment !== undefined &&
    plan.environment.runner !== "github" &&
    !releasedByUser(plan)
  ) {
    issue(
      ["environment", "runner"],
      'must be "github" (the pipeline\'s own machines) with cicd.provider "bitbucket-pipelines": OpsCrew installs no Bitbucket runner; set environment.runner to "github", or remove it. To deploy from a runner you already have, name its labels in cicd.runnerLabels',
    );
  }
}

/**
 * Azure Pipelines' rules (spec 059 FR-5917, US4): the user's registry with its host in that
 * registry's shape, no previews, and only the hosted runner.
 */
function checkAzurePipelines(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const registry = plan.cicd.registry ?? CICD_HOSTS[plan.cicd.provider].registry;
  const { registryHost } = plan.cicd;
  if (!Object.hasOwn(AZURE_PIPELINES_REGISTRY_HOSTS, registry)) {
    const allowed = Object.keys(AZURE_PIPELINES_REGISTRY_HOSTS).map((id) => `"${id}"`);
    issue(
      ["cicd", "registry"],
      `must be ${orText(allowed)} when cicd.provider is "azure-pipelines": Azure DevOps has no container registry of its own, so the pipeline pushes to yours`,
    );
  } else if (registryHost === undefined) {
    issue(
      ["cicd", "registryHost"],
      'is required when cicd.provider is "azure-pipelines": the registry the pipeline pushes the image to, such as acmeshop.azurecr.io; set cicd.registryHost to it',
    );
  } else {
    const host =
      AZURE_PIPELINES_REGISTRY_HOSTS[registry as keyof typeof AZURE_PIPELINES_REGISTRY_HOSTS];
    if (!host.pattern.test(registryHost)) {
      issue(
        ["cicd", "registryHost"],
        `must be ${host.shape}, in lower case, with cicd.registry "${registry}"; set cicd.registryHost to your registry's address`,
      );
    }
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["environment", "previews"],
      `can't be used with cicd.provider "azure-pipelines" yet: Azure Repos pipelines can't start on a pull request from the pipeline file (a branch policy would be needed), so previews come in a later release; remove environment.previews`,
    );
  }
  if (
    plan.environment !== undefined &&
    plan.environment.runner !== "github" &&
    !releasedByUser(plan)
  ) {
    issue(
      ["environment", "runner"],
      `must be "github" (the platform's hosted machines) with cicd.provider "azure-pipelines": Azure DevOps has no short-lived agent registration token, so OpsCrew would have to put a PAT on the server; v1 deploys from Microsoft-hosted agents over SSH; set environment.runner to "github", or remove it`,
    );
  }
}

/**
 * Snapshots only where a release can take them (a cloud server, the user's own server, this
 * computer, the user's Portainer, outside a preview environment), and down migrations only beside a release command.
 */
function checkDatabaseRollback(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  if (plan.deploy.snapshots === true) {
    const where =
      plan.environment?.previews !== undefined
        ? "a preview environment"
        : isServerlessTarget(plan.target)
          ? "a site target"
          : undefined;
    if (where !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["deploy", "snapshots"],
        message: `can't be true on ${where}: snapshots there come in a later release; set deploy.snapshots to false, or remove it`,
      });
    }
  }
  if (plan.app.migrations !== undefined && plan.app.releaseCommand === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["app", "migrations"],
      message:
        "needs app.releaseCommand: the down commands undo what the release command migrates; add the release command, or remove app.migrations",
    });
  }
}

/** `deploy.healthTimeoutSeconds` only where OpsCrew waits for a new copy's health check. */
function checkHealthTimeout(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  if (plan.deploy.healthTimeoutSeconds === undefined) return;
  const { provider } = plan.target;
  const where =
    plan.mailServer !== undefined
      ? "a mail server, which OpsCrew starts with mailcow's own files"
      : plan.gameServer?.runtime === "linuxgsm"
        ? "a game server on bare metal, which has no container to wait for"
        : onOneServer(provider) || provider === "localhost" || provider === "portainer"
          ? undefined
          : `${targetName(provider)}, which has its own time for a new version to start`;
  if (where === undefined) return;
  ctx.addIssue({
    code: "custom",
    path: ["deploy", "healthTimeoutSeconds"],
    message: `has no effect on ${where}; remove deploy.healthTimeoutSeconds`,
  });
}

/**
 * The services a snapshot stops are the plan's, turned on, of the stop-only kinds. Scheduled
 * snapshots run on a server or a Portainer (which stops none: the stack has no Docker socket), not
 * on this computer; neither they nor the off-server copy exist on a site target or in a preview
 * environment.
 */
function checkSnapshots(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const checkStop = (names: readonly string[] | undefined, path: string[]) => {
    for (const [index, name] of (names ?? []).entries()) {
      const service = plan.services.find((candidate) => candidate.name === name);
      const field = path.join(".");
      if (service === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [...path, index],
          message: `names no service of the plan ("${name}"); use a name from services, or remove it from ${field}`,
        });
      } else if (!service.enabled) {
        ctx.addIssue({
          code: "custom",
          path: [...path, index],
          message: `can't name "${name}": that service is turned off, so there is nothing to snapshot; remove it from ${field}`,
        });
      } else if (ONLINE_SNAPSHOT_KINDS.some((kind) => kind === service.kind)) {
        ctx.addIssue({
          code: "custom",
          path: [...path, index],
          message: `can't name "${name}": a snapshot copies ${service.kind} while it runs, so it is never stopped; remove it from ${field}`,
        });
      }
    }
  };
  const stops: [readonly string[] | undefined, string[]][] = [
    [plan.deploy.snapshotStop, ["deploy", "snapshotStop"]],
    [plan.snapshots?.schedule?.stop, ["snapshots", "schedule", "stop"]],
  ];
  for (const [names, path] of stops) {
    checkStop(names, path);
    // Neither standalone Portainer nor Portainer Swarm supports stopping services from the stack
    // or schedule (no Docker socket on the host/schedule stack, and manual stop-only snapshots
    // are refused on Portainer Swarm).
    if (plan.target.provider === "portainer" && (names ?? []).length > 0) {
      const isSwarm = plan.target.swarm === true;
      ctx.addIssue({
        code: "custom",
        path,
        message: isSwarm
          ? `must be empty on a Portainer Swarm target: neither the scheduled snapshot stack nor manual commands stop services on Portainer Swarm; use your own Docker Swarm over SSH or a standalone Portainer for stop-only snapshots, and remove ${path.join(".")}`
          : `must be empty on a Portainer target: stopping a service needs Docker on the host, which the stack has no access to; snapshot those services by hand with opscrew snapshot, and remove ${path.join(".")}`,
      });
    }
  }
  const folders: [path: (string | number)[], snapshot: string | undefined][] = [
    [["storage", "files", "snapshot"], plan.storage?.files?.snapshot],
    ...storageVolumesOf(plan).map((volume, index): [(string | number)[], string | undefined] => [
      ["storage", "volumes", index, "snapshot"],
      volume.snapshot,
    ]),
  ];
  const instead =
    plan.target.provider === "portainer" && plan.target.swarm === true
      ? '"none" and back the folder up yourself, as no snapshot holds it on a Docker Swarm there'
      : '"live" (a copy while the app runs, from which a database in the folder may not open again), or "none" and back the folder up yourself';
  for (const [path, snapshot] of folders) {
    if (snapshot !== "stopped") continue;
    if (plan.target.provider === "portainer") {
      ctx.addIssue({
        code: "custom",
        path,
        message: `can't be "stopped" on a Portainer target: stopping the app for a copy needs Docker on the host, which the stack has no access to; use ${instead}, or choose a server target`,
      });
    }
  }
  const { snapshots } = plan;
  if (snapshots === undefined) return;
  const where =
    plan.environment?.previews !== undefined
      ? "a preview environment, whose previews come and go"
      : isServerlessTarget(plan.target)
        ? "a site target, which keeps no data"
        : undefined;
  checkDrills(plan, where, ctx);
  for (const field of ["schedule", "offsite"] as const) {
    if (snapshots[field] === undefined) continue;
    if (where !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["snapshots", field],
        message: `is refused on ${where}; remove snapshots.${field}`,
      });
    } else if (plan.target.provider === "localhost") {
      ctx.addIssue({
        code: "custom",
        path: ["snapshots", field],
        message:
          field === "schedule"
            ? "is refused with the localhost target: this computer isn't always on to take them; take one when you need it with opscrew snapshot, and remove snapshots.schedule"
            : "is refused with the localhost target: its snapshots stay on this computer, beside the data; copy the snapshots folder yourself if you need a copy elsewhere, and remove snapshots.offsite",
      });
    }
  }
}

/**
 * Restore drills (`snapshots.drills`) only where there are snapshots: not on a site target, in a
 * preview environment (`where` names either) or on an SFTP host; a drill schedule never runs on
 * this computer, which isn't always on, and needs the snapshot schedule, except on a hosting
 * account, where the agent drills the newest snapshot taken by hand (it takes none on a schedule).
 */
function checkDrills(
  plan: DeployPlanFields,
  where: string | undefined,
  ctx: z.RefinementCtx,
): void {
  const drills = plan.snapshots?.drills;
  if (drills === undefined) return;
  const nowhere =
    where ??
    (isHostingTarget(plan.target) && plan.target.panel === "sftp"
      ? "an SFTP host, which keeps no snapshots: no agent of OpsCrew's runs there to take them"
      : undefined);
  if (nowhere !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["snapshots", "drills"],
      message: `is refused on ${nowhere}; remove snapshots.drills`,
    });
    return;
  }
  if (drills.schedule === undefined) return;
  const path = ["snapshots", "drills", "schedule"];
  if (plan.target.provider === "localhost") {
    ctx.addIssue({
      code: "custom",
      path,
      message:
        "is refused with the localhost target: this computer isn't always on to run them; run a drill when you need one with opscrew restore --drill, and remove snapshots.drills.schedule",
    });
  } else if (plan.snapshots?.schedule === undefined && !isHostingTarget(plan.target)) {
    ctx.addIssue({
      code: "custom",
      path,
      message:
        "needs snapshots.schedule: a scheduled drill proves the latest scheduled snapshot, three hours after it is taken; turn the snapshot schedule on with opscrew snapshot schedule on, or remove snapshots.drills.schedule",
    });
  }
}

/**
 * Worker and service names are unique within the app (each is a Compose service), and none is a
 * running PostgreSQL's pooler's (`<db>-pooler`, 050), a self-hosted
 * Postgres excludes an external one, an app on SQLite stops its old copy before starting the
 * new one, and the kept folder is neither the app's folder nor SQLite's, inside it or around it.
 */
function checkComponents(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const names = new Set<string>();
  const poolers = new Map(
    plan.services
      .filter((service) => service.enabled && postgresPooler(service))
      .map((service) => [poolerName(service), service.name]),
  );
  const unique = (name: string, path: (string | number)[]) => {
    const database = poolers.get(name);
    if (database !== undefined) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `"${name}" is the name of the pooler beside the service ${database} (pooler: pgbouncer); give this worker or service another name`,
      });
    }
    if (names.has(name)) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `"${name}" is already the name of another worker or service; give each its own`,
      });
    }
    names.add(name);
  };
  for (const [i, worker] of plan.processes.workers.entries()) {
    unique(worker.name, ["processes", "workers", i, "name"]);
  }
  for (const [i, service] of plan.services.entries()) unique(service.name, ["services", i, "name"]);
  // One variable holds one value: two running services cannot both fill it (neither via `variable` nor `variables`),
  // and a mapped service variable cannot collide with a non-derived (`user` or `generated`) `app.env` entry.
  checkServiceVariablesUnique(plan.services, ctx);
  const ownEnv = new Map(
    plan.app.env
      .filter((variable) => variable.source !== "derived")
      .map((variable) => [variable.name, variable.source]),
  );
  for (const [i, service] of plan.services.entries()) {
    if (!service.enabled) continue;
    for (const [field, envName] of serviceVariableEntries(service)) {
      const source = ownEnv.get(envName);
      if (source !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["services", i, "variables", field],
          message: `"${envName}" on service "${service.name}" collides with app.env entry "${envName}" (source: "${source}"); remove or rename one of them`,
        });
      }
    }
  }
  if (serviceOf(plan, "postgres")) {
    plan.externalServices.forEach((service, i) => {
      if (POSTGRES_PROVIDERS.has(service)) {
        ctx.addIssue({
          code: "custom",
          path: ["externalServices", i],
          message: `"${service}" conflicts with the Postgres service: use either the self-hosted Postgres container or the external database, not both`,
        });
      }
    });
  }
  if (plan.storage?.sqlite !== undefined && plan.deploy.strategy !== "recreate") {
    ctx.addIssue({
      code: "custom",
      path: ["deploy", "strategy"],
      message:
        'must be "recreate" when storage.sqlite is set: one SQLite database cannot serve the old and the new copy of the app at once',
    });
  }
  const workdir =
    plan.app.build?.workdir === undefined ? undefined : cleanStorageDir(plan.app.build.workdir);
  const checkAbsolute = (path: (string | number)[], raw: string) => {
    if (!raw.startsWith("/")) return;
    if (
      !isHostingTarget(plan.target) &&
      !isServerlessTarget(plan.target) &&
      plan.app.build?.builder !== "own-dockerfile"
    ) {
      ctx.addIssue({
        code: "custom",
        path,
        message:
          'an absolute folder in the image is allowed only with your own Dockerfile (app.build.builder "own-dockerfile"); use a folder inside the app such as data',
      });
      return;
    }
    const clean = cleanStorageDir(raw);
    if (workdir !== undefined && (clean === workdir || workdir.startsWith(`${clean}/`))) {
      ctx.addIssue({
        code: "custom",
        path,
        message:
          clean === workdir
            ? `must not be the app's own folder (${workdir}): a persistent volume there would hide the app's code from its image`
            : `must not contain the app's own folder (${workdir}): a persistent volume on ${clean} would hide the app's code from its image`,
      });
    }
  };
  if (plan.storage?.sqlite !== undefined) {
    checkAbsolute(["storage", "sqlite", "dir"], plan.storage.sqlite.dir);
  }
  const sqlite = plan.storage?.sqlite && cleanStorageDir(plan.storage.sqlite.dir);
  const files = plan.storage?.files;
  if (files !== undefined) {
    checkAbsolute(["storage", "files", "dir"], files.dir);
    const dir = cleanStorageDir(files.dir);
    const overlaps = sqlite !== undefined && storageDirsOverlap(dir, sqlite, workdir);
    const message =
      dir === "."
        ? "must be a folder inside the app, not the app's folder itself: a deploy replaces the app's files; name the folder the app writes to, for example storage"
        : overlaps
          ? `must be apart from SQLite's folder (storage.sqlite.dir ${sqlite}): each is its own volume; keep the database in a folder of its own`
          : undefined;
    if (message !== undefined) {
      ctx.addIssue({ code: "custom", path: ["storage", "files", "dir"], message });
    }
  }
  const filesDir = files === undefined ? undefined : cleanStorageDir(files.dir);
  const volumes = storageVolumesOf(plan);
  for (let i = 0; i < volumes.length; i += 1) {
    const entry = volumes[i]!;
    const path = ["storage", "volumes", i, "dir"];
    checkAbsolute(path, entry.dir);
    const dir = cleanStorageDir(entry.dir);
    if (dir === ".") continue;
    if (sqlite !== undefined && storageDirsOverlap(dir, sqlite, workdir)) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `must be apart from SQLite's folder (storage.sqlite.dir ${sqlite}): each is its own volume; keep the database in a folder of its own`,
      });
      continue;
    }
    if (filesDir !== undefined && storageDirsOverlap(dir, filesDir, workdir)) {
      ctx.addIssue({
        code: "custom",
        path,
        message: `must be apart from the kept folder (storage.files.dir ${filesDir}): each is its own volume; give each volume a separate folder`,
      });
      continue;
    }
    // Same-kind overlaps between entries of `storage.volumes` are already reported by
    // `StorageVolumesSchema`; when `workdir` is known, also check cross-kind (relative vs absolute).
    if (workdir !== undefined) {
      for (let j = 0; j < i; j += 1) {
        const prev = volumes[j]!;
        const prevDir = cleanStorageDir(prev.dir);
        if (prevDir === "." || dir.startsWith("/") === prevDir.startsWith("/")) continue;
        if (storageDirsOverlap(dir, prevDir, workdir)) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `overlaps with volume "${prev.name}" (${prevDir}) under workdir ${workdir}: persistent volumes cannot be nested inside each other; give each volume a separate folder`,
          });
          break;
        }
      }
    }
  }
}

/**
 * Mutual-exclusion rules for `gameServer.migration` (feature 092, spec FR-9202): never beside
 * `retarget`, `cloudflareMove` or `dataEncryption`. Read by the migration
 * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
 */
function checkGameMigration(plan: DeployPlanFields, ctx: z.RefinementCtx): void {
  const issue = (message: string) =>
    ctx.addIssue({ code: "custom", path: ["gameServer", "migration"], message });
  if (plan.retarget !== undefined) {
    issue(
      "gameServer.migration can't be present beside retarget: finish or abort the target move first (opscrew retarget --finish or --abort), or finish or abort the runtime migration (opscrew game migrate --finish or --abort)",
    );
  }
  if (plan.cloudflareMove !== undefined) {
    issue(
      "gameServer.migration can't be present beside cloudflareMove: finish or abort the Cloudflare zone move first (opscrew cloudflare move --finish or --abort), or finish or abort the runtime migration (opscrew game migrate --finish or --abort)",
    );
  }
  if (plan.dataEncryption !== undefined) {
    issue(
      "gameServer.migration can't be present beside dataEncryption: game runtime migration is not supported with encrypted data yet; finish or abort the migration with `opscrew game migrate` or remove dataEncryption",
    );
  }
}

/**
 * The rules of a zone's move to another Cloudflare account: never beside a retarget or in a
 * preview environment, to another account, aborted only before the new account took the app over,
 * and of the plan's own zone.
 */
function checkCloudflareMove(
  move: NonNullable<DeployPlanFields["cloudflareMove"]>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path: ["cloudflareMove", ...path], message });
  if (plan.retarget !== undefined) {
    issue(
      [],
      "can't be present beside retarget: finish or abort the move to another target first (opscrew retarget --finish or --abort), then move the app's zone",
    );
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      [],
      "can't be present in a preview environment's plan: previews don't move with the zone; turn previews off before the move, and on again after it",
    );
  }
  if (move.to.accountId === move.from.accountId) {
    issue(
      ["to", "accountId"],
      "must differ from cloudflareMove.from.accountId: the zone moves to another Cloudflare account",
    );
  }
  if (move.abort !== undefined && move.step === "adopted") {
    issue(
      ["abort"],
      'can be present only while cloudflareMove.step is "started" or "prepared": once the new account has taken the app over, the move can only be finished',
    );
  }
  if (plan.dns.zone !== undefined && move.zone !== plan.dns.zone) {
    issue(
      ["zone"],
      `must be ${plan.dns.zone}, the plan's dns.zone: only the app's own Cloudflare zone moves`,
    );
  }
}

/**
 * The rules of a move: what starts empty is an enabled service on the app's server, `app` (the
 * app's own volumes) or `monitoring` while it runs on the app's server, as only the app's server
 * moves.
 */
function checkRetarget(
  retarget: NonNullable<DeployPlanFields["retarget"]>,
  plan: DeployPlanFields,
  ctx: z.RefinementCtx,
): void {
  for (const [i, name] of retarget.empty.entries()) {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", path: ["retarget", "empty", i], message });
    const remove = `remove "${name}" from retarget.empty`;
    const service = plan.services.find((s) => s.name === name);
    if (service !== undefined) {
      if (!service.enabled) {
        issue(
          `names the service "${name}", which is turned off and has nothing to copy; ${remove}`,
        );
      } else if (service.server !== undefined) {
        issue(
          `names the service "${name}", which runs on the extra server ${service.server} and stays there: only the app's server moves; ${remove}`,
        );
      }
    } else if (name === "monitoring") {
      if (monitoringOf(plan)?.where.kind !== "app") {
        issue(
          `can be "monitoring" only while self-hosted monitoring runs on the app's server (observability.monitoring.where.kind "app"): on its own server it stays where it is; ${remove}`,
        );
      }
    } else if (name !== "app") {
      const names = plan.services
        .filter((s) => s.enabled && s.server === undefined)
        .map((s) => s.name);
      const services =
        names.length > 0 ? `a service on the app's server (${names.join(", ")}), ` : "";
      issue(
        `names no service of the plan: "${name}"; name ${services}app for the app's own volumes, or monitoring while it runs on the app's server`,
      );
    }
  }
}

/**
 * A target as {@link checkServerSetup} reads it: its provider, and an own target's `created` and
 * `shares`.
 */
interface ServerSetupTarget {
  provider: string;
  created?: { provider: string } | undefined;
  shares?: { provider: string } | undefined;
}

/** The declarations a refinement reads: the generated list's, or a test's own. */
type ServerSetupDeclarations = Parameters<typeof hostPlanProviderIds>[0];

/** The parts of a plan that name a cloud server provider for a server. */
interface ServerSetupFields {
  target: ServerSetupTarget;
  servers?: readonly { name: string; target: { provider: string } }[] | undefined;
  retarget?: { from: { target: ServerSetupTarget } } | undefined;
}

/**
 * Where a plan names a cloud server provider whose servers are set up by host plans (ADR 0029,
 * D15): only in an own target's `created`, which names no other provider. Never as a cloud
 * target, an extra server's target or a shared server's provider, and not yet on either side of a
 * move. `declarations` are the generated list's; a test passes its own.
 */
export function checkServerSetup(
  plan: ServerSetupFields,
  ctx: z.RefinementCtx,
  declarations: ServerSetupDeclarations = CLOUD_PROVIDER_DECLARATIONS,
): void {
  const hostPlan = hostPlanProviderIds(declarations);
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const { provider, created, shares } = plan.target;
  if (hostPlan.has(provider)) {
    issue(
      ["target", "provider"],
      `can't be "${provider}" here: a server OpsCrew creates there is set up as your own server; use target.provider "own" with target.created.provider "${provider}"`,
    );
  }
  if (shares !== undefined && hostPlan.has(shares.provider)) {
    issue(
      ["target", "shares", "provider"],
      `can't be "${shares.provider}" yet: a second app on a server OpsCrew created on "${shares.provider}" isn't supported; give this app a server of its own and remove target.shares`,
    );
  }
  if (created !== undefined && !hostPlan.has(created.provider)) {
    issue(
      ["target", "created", "provider"],
      `is "${created.provider}", whose servers OpsCrew sets up as a cloud target: set target.provider to "${created.provider}" with its location and size, and remove target.created`,
    );
  }
  if (plan.retarget !== undefined) {
    if (created !== undefined) {
      issue(
        ["target", "created"],
        `can't go with a move in progress: moving an app to a server OpsCrew creates on "${created.provider}" isn't supported, and OpsCrew never starts such a move, so this plan was edited by hand; remove retarget or target.created from opscrew/plan.yaml (or restore the file with git) and run the command again`,
      );
    }
    const from = plan.retarget.from.target;
    const oldSide = (path: string[], on: string) =>
      issue(
        ["retarget", "from", "target", ...path],
        `a move from a server OpsCrew created on "${on}" isn't supported, and OpsCrew never starts such a move, so this plan was edited by hand; remove retarget from opscrew/plan.yaml (or restore the file with git) and run the command again`,
      );
    if (hostPlan.has(from.provider)) oldSide(["provider"], from.provider);
    if (from.shares !== undefined && hostPlan.has(from.shares.provider)) {
      oldSide(["shares", "provider"], from.shares.provider);
    }
    if (from.created !== undefined) oldSide(["created"], from.created.provider);
  }
  for (const [index, { name, target }] of (plan.servers ?? []).entries()) {
    if (hostPlan.has(target.provider)) {
      issue(
        ["servers", index, "target", "provider"],
        `can't be "${target.provider}": a server OpsCrew creates there is set up as your own server, which only the app's server can be (target.created); choose another provider for server ${name}, or keep its services on the app's server`,
      );
    }
  }
}

/**
 * Ubuntu 24.04 LTS image name per cloud provider, used when `target.image` is omitted: each
 * provider package's declared `defaultImage` (ADR 0041). A server the user owns has no image:
 * OpsCrew never installs its operating system.
 */
export const DEFAULT_IMAGES: Readonly<Record<CloudProvider, string>> = Object.fromEntries(
  CLOUD_PROVIDER_DECLARATIONS.map((declaration) => [declaration.id, declaration.defaultImage]),
) as Record<CloudProvider, string>;

/**
 * A cloud target (the app's or an extra server's) with its image filled in from `DEFAULT_IMAGES`
 * when omitted.
 */
function withImage<T extends { provider: CloudProvider; image?: string | undefined }>(target: T) {
  return { ...target, image: target.image ?? DEFAULT_IMAGES[target.provider] };
}

/** The target with a cloud target's image filled in; any other target as it is. */
function withTargetDefaults(target: z.output<typeof DeployTargetSchema>) {
  return isCloudTarget(target) ? withImage(target) : target;
}

/**
 * `opscrew/plan.yaml`: the chosen deployment. Parsing fills every documented default, including
 * `security.httpAllowedFrom` (`edge` when `dns.proxied`, else `any`), and `infra.dir` and
 * `cicd.workflowPath` from the app's key and the environment's name. The filled objects keep
 * their fields' order, so a plan's file keeps its bytes.
 */
export const DeployPlanSchema = DeployPlanObjectSchema.transform((plan) => {
  const { engine, dir, ...infra } = plan.infra;
  const { provider, workflowPath, registry, ...cicd } = plan.cicd;
  const key = plan.app.key;
  const environment = plan.environment?.name;
  const app = (() => {
    if (plan.app.port === undefined || plan.app.healthPath !== undefined) return plan.app;
    const { name, key: appKey, port, healthPath: _hp, ...rest } = plan.app;
    return {
      name,
      ...(appKey === undefined ? {} : { key: appKey }),
      port,
      healthPath: "/health",
      ...rest,
    };
  })();
  return {
    ...plan,
    app,
    target: withTargetDefaults(plan.target),
    ...(plan.servers === undefined
      ? {}
      : {
          servers: plan.servers.map((server) =>
            server.target.provider === "own"
              ? server
              : { ...server, target: withImage(server.target) },
          ),
        }),
    infra: { engine, dir: dir ?? infraDirFor(key, environment), ...infra },
    cicd: {
      provider,
      workflowPath: workflowPath ?? workflowPathFor(key, environment, provider),
      registry: registry ?? CICD_HOSTS[provider].registry,
      ...cicd,
    },
    ...(plan.retarget === undefined
      ? {}
      : {
          retarget: {
            ...plan.retarget,
            from: {
              ...plan.retarget.from,
              target: withTargetDefaults(plan.retarget.from.target),
            },
          },
        }),
    security: {
      sshAllowedCidrs: plan.security.sshAllowedCidrs,
      httpAllowedFrom:
        plan.security.httpAllowedFrom ?? (plan.dns.proxied ? ("edge" as const) : ("any" as const)),
      wafCustomRules: plan.security.wafCustomRules,
      ...(plan.security.wordpressXmlrpc === undefined
        ? {}
        : { wordpressXmlrpc: plan.security.wordpressXmlrpc }),
      ...(plan.security.probeRule === undefined ? {} : { probeRule: plan.security.probeRule }),
      imageScan: plan.security.imageScan,
      ...(plan.security.basicAuth === undefined ? {} : { basicAuth: plan.security.basicAuth }),
      ...(plan.security.cloudflareAccess === undefined
        ? {}
        : { cloudflareAccess: plan.security.cloudflareAccess }),
    },
  };
});
export type DeployPlan = z.output<typeof DeployPlanSchema>;

/** The immutable directory installed by the selected PostgreSQL rehearsal (045). */
export function postgresGenerationFolder(app: string, service: string, generation: string): string {
  AppNameSchema.parse(app);
  ComponentNameSchema.parse(service);
  PostgresDataGenerationSchema.parse(generation);
  if (generation.startsWith("private-")) {
    return `/srv/data/.opscrew-rebuild.${app}.${service}/live-${generation.slice("private-".length)}`;
  }
  return `/srv/data/${app}/${service}.pgvector-17-${generation}`;
}

/** Where the app runs, with a cloud target's image filled in. */
export type DeployTarget = DeployPlan["target"];
/** A server OpsCrew creates on Hetzner Cloud or DigitalOcean, with its image filled in. */
export type CloudDeployTarget = Extract<DeployTarget, { provider: CloudProvider }>;
/** A server the user already owns. */
export type OwnDeployTarget = Extract<DeployTarget, { provider: "own" }>;
/** A Portainer the user already runs. */
export type PortainerDeployTarget = Extract<DeployTarget, { provider: "portainer" }>;
/** The user's own computer. */
export type LocalhostDeployTarget = Extract<DeployTarget, { provider: "localhost" }>;
/** Cloudflare's hosting, on Workers with static assets. */
export type CloudflareWorkersDeployTarget = Extract<
  DeployTarget,
  { provider: "cloudflare-workers" }
>;
/** GitHub Pages. */
export type GithubPagesDeployTarget = Extract<DeployTarget, { provider: "github-pages" }>;
/** A shared hosting account, with its defaults filled in. */
export type HostingDeployTarget = Extract<DeployTarget, { provider: "hosting" }>;
/** An existing Kubernetes cluster target, with its defaults filled in. */
export type KubernetesDeployTarget = Extract<DeployTarget, { provider: "kubernetes" }>;
/** How the deploy job builds a server-less site. */
export type Site = z.output<typeof SiteSchema>;
/**
 * The plain refusal (code `PHASE_PRECONDITION`) of `opscrew retarget` for a Portainer target,
 * which never moves to or from another target. Callers throw it as an `OpsCrewError`.
 */
export const PORTAINER_TARGET_NO_MOVE = {
  message:
    "Moving an app to or from a Portainer target is not supported; destroy it and provision again.",
  hint: "Run `opscrew destroy`, then `opscrew interview`, `opscrew design` and `opscrew provision` for the new target.",
} as const;
/** How visitors reach an app on a Portainer target. */
export type PortainerWeb = PortainerDeployTarget["web"];
/** A move to another provider in progress. */
export type Retarget = NonNullable<DeployPlan["retarget"]>;
/** A move of the app's zone to another Cloudflare account in progress. */
export type CloudflareMove = NonNullable<DeployPlan["cloudflareMove"]>;
/** An extra server of the app, with an extra cloud server's image filled in. */
export type ExtraServer = NonNullable<DeployPlan["servers"]>[number];
/** Portainer CE settings with their defaults filled in. */
export type PortainerSettings = NonNullable<DeployPlan["portainer"]>;
/** The scheduled check and the add-ons, with their defaults filled in. */
export type Observability = NonNullable<DeployPlan["observability"]>;
/** Beszel's settings with their defaults filled in. */
export type BeszelSettings = NonNullable<Observability["beszel"]>;
/** Grafana Cloud's settings with their defaults filled in. */
export type GrafanaCloudSettings = NonNullable<Observability["grafanaCloud"]>;
/** Self-hosted monitoring's settings with their defaults filled in. */
export type MonitoringSettings = z.output<typeof MonitoringSchema>;

/**
 * The edge proxy provider serving the app for `plan`, or `undefined` when traffic is not proxied
 * through an edge:
 * - Cloudflare preview environments always use `"cloudflare"`; OpsCrew Managed DNS (`dnssrv`)
 *   previews are DNS-only (`undefined`);
 * - an explicit `dns.edge` overrides the DNS host's own proxy;
 * - otherwise, when `dns.proxied` is true and `dns.provider` is not `"none"`, the DNS host's own
 *   proxy (`"cloudflare"` or `"bunny"`).
 */
export function activeEdgeProvider(
  plan: Pick<DeployPlan, "dns" | "environment">,
): EdgeProviderId | undefined {
  if (plan.environment?.previews !== undefined) {
    return plan.dns.provider === "cloudflare" ? "cloudflare" : undefined;
  }
  if (plan.dns.edge !== undefined) return plan.dns.edge;
  if (plan.dns.proxied && plan.dns.provider !== "none" && plan.dns.provider !== "dnssrv") {
    return plan.dns.provider;
  }
  return undefined;
}
