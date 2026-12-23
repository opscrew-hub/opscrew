import type { IsoDateTime, Money } from "./common";
import type { CloudProviderId } from "./generated/cloud-providers";

/**
 * Every provider a connector talks to: the built-in cloud server providers (generated from their
 * declarations, ADR 0041 D5), Cloudflare, GitHub, a server the user already owns, reached over SSH
 * (`own`, no provider API), and a Portainer the user already runs (`portainer`: OpsCrew deploys
 * the app as Portainer stacks and never creates, sizes or prices a server, so it is not a
 * {@link VpsProviderId}).
 */
export type ProviderId = CloudProviderId | "cloudflare" | "github" | "own" | "portainer";

/** What credentials a connector needs and how to create them with the least privilege. */
export interface CredentialRequirement {
  /** Environment variables checked in order, for example `["HCLOUD_TOKEN"]`. */
  envVars: string[];
  /** Plain-English description of the token to create. */
  description: string;
  /** Minimal scopes/permissions, for example `["Zone:DNS:Edit", "Zone:Read"]`. */
  scopes: string[];
  /** Where the user creates the token. */
  createUrl: string;
}

export interface CredentialCheck {
  ok: boolean;
  /** Account, project or user the token belongs to, when the API reveals it. */
  identity?: string;
  /** Plain-English result, safe to show. */
  message: string;
}

/** A typed adapter for one provider. Reads are free; writes go through the approval gate. */
export interface Connector {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly credentials: CredentialRequirement;
  verifyCredentials(): Promise<CredentialCheck>;
}

/** One purchasable server size in one location. */
export interface ComputeOffer {
  provider: ProviderId;
  /** Provider's type name, for example `cpx22`. */
  id: string;
  description?: string;
  /** A sentence design shows under this size: what it can't do that other sizes can (an IONOS Cube). */
  note?: string;
  /** This size can't take an attached block volume (for example an IONOS Basic Cube). */
  blockVolumes?: false;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  architecture: "x86" | "arm";
  location: string;
  /** The price for a whole month; for an hourly offer, its monthly cap. */
  monthly: Money;
  /**
   * How the provider bills the server: `hourly`, each started hour up to `monthly` (Hetzner,
   * DigitalOcean), or `monthly`, the full `monthly` at each term's start (Contabo).
   */
  billing?: "hourly" | "monthly";
  /** The price of one hour, for an `hourly` offer. */
  hourly?: Money;
  /**
   * This offer's automated backups for a whole month, where the provider prices them per plan
   * (Linode); it wins over {@link ProviderExtras.backupPercent}. They are billed as the server is.
   */
  backupsMonthly?: Money;
  pricesIncludeVat: boolean;
  deprecated: boolean;
  available: boolean;
  /** `live` when read from the provider API now; `static` when from a dated fallback table. */
  source: "live" | "static";
  asOf: IsoDateTime;
  /** A one-time fee charged when the server is created (Contabo's smallest plan on a monthly term). */
  setupFee?: Money;
  /** Whole-server snapshots included in the price, where the provider includes them (Contabo). */
  includedSnapshots?: number;
}

/** Location-dependent extra costs used by cost estimates. */
export interface ProviderExtras {
  ipv4Monthly?: Money;
  /** The primary IPv4's price of one hour, where the provider bills it hourly (Hetzner). */
  ipv4Hourly?: Money;
  /**
   * Automated backups as a percentage of the server price, for example 20. They are billed as the
   * server is: an hourly offer's backups cost this percentage of its `hourly` price too.
   */
  backupPercent?: number;
  /** A whole-server snapshot per GB per month, where the provider publishes the rate. */
  snapshotPerGbMonth?: Money;
  /** A whole-server snapshot per GB per hour, up to {@link snapshotPerGbMonth} in a month. */
  snapshotPerGbHour?: Money;
  /** When the snapshot rate was read, where that differs from `asOf` (a dated published rate). */
  snapshotRateAsOf?: IsoDateTime;
  /** True when snapshots are included in the server's price up to its offer's `includedSnapshots`. */
  snapshotsIncluded?: boolean;
  /**
   * An attached volume's live price per GB a month, where the provider's API has one (Hetzner's
   * `GET /pricing`); design's storage server cost line reads it before the definition's static
   * `offering.volume.perGbMonth` (ADR 0029, D16).
   */
  volumePerGbMonth?: Money;
  pricesIncludeVat: boolean;
  source: "live" | "static";
  asOf: IsoDateTime;
}

/** Live (or dated static) price and availability catalogue for a compute provider. */
export interface ComputeCatalog {
  readonly provider: ProviderId;
  /** Offers for one location, or all locations when omitted. */
  listOffers(location?: string): Promise<ComputeOffer[]>;
  extras(location: string): Promise<ProviderExtras>;
}

/**
 * Targets OpsCrew deploys a single server to (`vps-compose` mode): a built-in cloud server
 * provider, or a server the user already owns (`own`, which OpsCrew never creates or deletes). An
 * existing Portainer (`portainer`) is not one: there is no server to create, size or price.
 */
export type VpsProviderId = CloudProviderId | "own";

/** A server OpsCrew created for an app, as the provider reports it. */
export interface AppServer {
  /** Provider id as a string (both providers use numbers on the wire). */
  id: string;
  name: string;
  /** Provider status, for example `running` (Hetzner) or `active` (DigitalOcean). */
  status: string;
  /**
   * When a cancelled server's contract ends (ISO 8601), at a provider that cancels at the end of
   * the term instead of deleting (Contabo). Absent while the server is not cancelled.
   */
  cancelledUntil?: string;
  /**
   * True when only the server's name matched: the provider's label or tag was never attached, as
   * after a create that stopped halfway at a provider that tags after creating (Contabo). OpsCrew
   * takes such a server over only after its own provision stopped mid-apply.
   */
  nameOnly?: boolean;
}

export interface SnapshotRequest {
  /** Snapshot name shown in the provider console (DigitalOcean); Hetzner uses `description`. */
  name: string;
  description: string;
  /** Applied where the provider supports labels on images (Hetzner); otherwise ignored. */
  labels: Record<string, string>;
  /** Give up waiting after this long (default 15 minutes). */
  timeoutMs?: number;
}

/** A whole-server snapshot, as the provider reports it. */
export interface ServerSnapshot {
  /** Provider image or snapshot id as a string. */
  id: string;
  /** ISO 8601 time the provider created it. */
  createdAt: string;
  /** Size in GB as the provider bills it; absent while the provider doesn't know it yet. */
  sizeGb?: number;
}

/** Optional non-fatal warnings returned when a whole-server rebuild completed on the restored disk. */
export interface RebuildResult {
  /** Actionable cleanup warnings (for example a retired root volume that could not be deleted). */
  warnings?: readonly string[];
}

/**
 * Server lookup, snapshots and rebuilds: a snapshot before a teardown, and whole-server snapshots
 * taken, listed, deleted and restored by command. Taking one only adds a resource.
 */
export interface ServerSnapshotApi {
  /**
   * Servers labelled or tagged as created by OpsCrew for `app`. `names` are the names at the
   * provider of the servers the caller means (the plan's, or the ones being deleted): a provider
   * whose names alone mark the app's servers keeps exactly those (and its duplicates of them), so
   * another app or environment named `<app>-<something>` is never taken for this one; a provider
   * with labels or tags may ignore them.
   */
  findAppServers(app: string, names?: readonly string[]): Promise<AppServer[]>;
  /**
   * The server's current IPv4 as the provider reports it (a guest agent's DHCP lease), or
   * `undefined` while the provider can't tell (its guest agent doesn't answer). Only for a
   * provider whose servers' addresses can change.
   */
  serverAddress?(serverId: string): Promise<string | undefined>;
  /** Snapshots the server and resolves when the provider reports it complete. */
  snapshotServer(serverId: string, request: SnapshotRequest): Promise<{ snapshotId: string }>;
  /** The server's snapshots OpsCrew took, oldest first. */
  listSnapshots(serverId: string): Promise<ServerSnapshot[]>;
  /** Deletes a snapshot and resolves when the provider reports it gone. Destroy-grade. */
  deleteSnapshot(snapshotId: string): Promise<void>;
  /**
   * Rebuilds the server in place from the snapshot, keeping its id and addresses, and resolves
   * when the provider reports it done (optionally returning non-fatal cleanup warnings).
   * Destroy-grade: the server's disk is replaced. Any password the provider answers with is
   * dropped, never returned or logged.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: existing provider connectors return Promise<void>.
  rebuild(serverId: string, snapshotId: string): Promise<RebuildResult | void>;
  /**
   * Shuts the server down gracefully (ACPI) and resolves when the provider reports it off. Fails
   * plainly when it is not off within the wait; it never forces the power off.
   */
  powerOff(serverId: string): Promise<void>;
  /** Powers the server on and resolves when the provider reports it done. */
  powerOn(serverId: string): Promise<void>;
  /**
   * Restarts the server through the provider (a reboot) and resolves once the provider has
   * accepted it, or reports it done where it reports actions. For a new server that never
   * answered at its first boot.
   */
  restart?(serverId: string): Promise<void>;
  /**
   * Installs the server again from the provider's image `image`, keeping its id and addresses,
   * with the first-boot `userData` (a provider that keeps the creation's user data, as Hetzner and
   * DigitalOcean do, may ignore it), and resolves once the provider has accepted it. Destroy-grade:
   * the disk is wiped. Only for a server OpsCrew just created that holds nothing yet. Any password
   * the provider answers with is dropped, never returned or logged.
   */
  reinstall?(serverId: string, request: { image: string; userData: string }): Promise<void>;
  /**
   * Cancels the server at the end of its term through the provider's API, for a provider whose
   * Terraform cannot (`terraform.connectorRemoval`, ADR 0029 D10), and resolves with the day its
   * contract ends (`2026-12-11`). A server already cancelled resolves with its end date and is not
   * cancelled again. Destroy-grade.
   */
  cancelServer?(serverId: string): Promise<string>;
}

/** An inbound rule the connector writes into a firewall: it accepts. */
export interface WantedFirewallRule {
  protocol: "tcp" | "udp" | "icmp";
  /** Ports or ranges (`"80"`, `"8000-8100"`); none for ICMP. */
  ports: readonly string[];
  /** Sources; a family with no network holds one that matches nobody (`::1/128`). */
  ipv4: readonly string[];
  ipv6: readonly string[];
}

/** The firewall a server module wants (its `wanted_firewall` output, ADR 0029 D8). */
export interface WantedFirewall {
  name: string;
  description: string;
  /** The servers it protects, by the provider's server id. */
  serverIds: readonly string[];
  rules: readonly WantedFirewallRule[];
}

/**
 * A provider's firewalls, applied through the connector because its Terraform provider cannot
 * manage them (ADR 0029, D8). The provider's own rules (Contabo's "Block all traffic") are never
 * compared, written or deleted.
 */
export interface FirewallApi {
  /**
   * Makes the firewall named `wanted.name` exactly `wanted`: creates it, or sets its description
   * and rules and adds and removes servers, then waits until each server is protected. Returns
   * what it changed, in plain English; none when nothing differed.
   */
  sync(wanted: WantedFirewall): Promise<string[]>;
  /** How the firewall named `wanted.name` differs from `wanted`, in plain English; none if alike. */
  differences(wanted: WantedFirewall): Promise<string[]>;
  /**
   * Notes on the firewall named `wanted.name`, in plain English: facts the user should know that
   * are not differences from `wanted` (such as the provider's own firewall being off, so the
   * server's rules do not apply). Read-only; none when there is nothing to say. Absent where a
   * provider has none.
   */
  notes?(wanted: WantedFirewall): Promise<string[]>;
  /** Deletes the firewall named `name`; false when there was none. Destroy-grade. */
  remove(name: string): Promise<boolean>;
}

/**
 * A provider's automated backups of a server, turned on through its API because its Terraform
 * cannot (Contabo's Auto Backup, 027 research R15). No call turns them off: the provider's panel
 * does that.
 */
export interface ProviderBackupsApi {
  /**
   * Turns on the automated backups of the server `serverId`, a paid add-on. Mutating: only after
   * an approved plan names it. Resolves with nothing once the provider took it, and with `refused`
   * when the provider answered with a client error (a status below 500), so nothing was turned on;
   * rejects when the outcome is unknown (no answer, a lost connection, a 5xx).
   */
  turnOn(serverId: string): Promise<{ refused: string } | undefined>;
}

/** An object storage at a provider that sells one per region and account (Contabo). */
export interface ProviderObjectStorage {
  /** The provider's id of the storage. */
  id: string;
  /** The provider's region of the storage, for example `EU`. */
  region: string;
  /** Its S3 endpoint, with `https://` and no trailing slash. */
  s3Url: string;
  /** When a cancelled storage ends (`2026-12-11`); absent while it is not cancelled. */
  cancelledUntil?: string;
}

/** A storage's S3 key pair. Never logged, printed, or written to Terraform state. */
export interface ObjectStorageKey {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Object storage ordered through a provider's API, for a provider whose Terraform cannot manage it
 * (Contabo: its object storage cannot be imported). OpsCrew never cancels one: a storage serves
 * every bucket of the account in its region. Buckets are made over S3 with the storage's key,
 * never through this API.
 */
export interface ObjectStorageApi {
  /**
   * The account's storage in `region` (one per region) whose contract has not ended, if any. It
   * fails rather than answer none when the account has a storage in a region it cannot name.
   */
  find(region: string): Promise<ProviderObjectStorage | undefined>;
  /**
   * Orders a storage of `sizeTb` TB in `region` and resolves once the provider reports it ready,
   * with its S3 endpoint; it is billed from then on. Resolves with `refused` when the provider
   * answered the order with a client error (a status below 500), so nothing was ordered; rejects
   * when the outcome is unknown (no answer, a lost connection, a 5xx) or the storage did not
   * become ready. Mutating: only after an approved plan.
   */
  order(request: {
    region: string;
    sizeTb: number;
    displayName: string;
  }): Promise<{ ordered: ProviderObjectStorage } | { refused: string }>;
  /** The S3 key the provider made with the storage `storageId`. Registered with the redactor. */
  key(storageId: string): Promise<ObjectStorageKey>;
}

/** Health of one backend target behind a managed cloud load balancer. */
export interface LoadBalancerTargetHealth {
  /** Provider server or Droplet id as a string. */
  targetId: string;
  healthy: boolean;
  /** Raw provider status (for example `healthy`, `unhealthy`, `active`). */
  status: string;
}

/** Live health snapshot of a managed cloud load balancer read from its provider's API. */
export interface LoadBalancerHealth {
  id: string;
  /** Provider load balancer status (for example `active`, `running`). */
  status: string;
  /** True when the load balancer is ready and every target is healthy (with at least one target). */
  allHealthy: boolean;
  targets: readonly LoadBalancerTargetHealth[];
}

/** An uploaded TLS certificate stored at a cloud provider for a managed load balancer. */
export interface LoadBalancerCertificate {
  /** Provider certificate id as a string. */
  id: string;
  /** Unique certificate name referenced by Terraform data sources (never holds the private key). */
  name: string;
}

/** Managed load balancer health and TLS certificate API on a cloud provider connector. */
export interface LoadBalancerApi {
  health(loadBalancerId: string): Promise<LoadBalancerHealth>;
  /**
   * Uploads (or reuses/replaces by name) the Cloudflare Origin CA certificate and private key
   * directly through the provider API so the private key never enters OpenTofu/Terraform state.
   * Mutating: called only after explicit user approval.
   */
  uploadCertificate?(input: {
    name: string;
    certificate: string;
    privateKey: string;
    labels?: Record<string, string>;
  }): Promise<LoadBalancerCertificate>;
  /** Deletes an uploaded certificate by provider id or name; returns false when already absent. */
  deleteCertificate?(idOrName: string): Promise<boolean>;
}

/** Resource kinds audited by a provider's read-only {@link VpsConnector.probeControllerToken} (ADR 0042 D5). */
export type ControllerTokenResourceKind =
  | "server"
  | "volume"
  | "network"
  | "firewall"
  | "ssh-key"
  | "snapshot"
  | "image"
  | "load-balancer"
  | "primary-ip"
  | "floating-ip"
  | "certificate"
  | "placement-group";

/** One resource visible to a candidate pool controller token that does not belong to the app's pool. */
export interface ControllerTokenForeignResource {
  kind: ControllerTokenResourceKind;
  id: string;
  name: string;
}

/** Input to {@link VpsConnector.probeControllerToken} (read-only isolation probe, ADR 0042 D5). */
export interface ControllerTokenProbeInput {
  /** Candidate pool controller token (registered with the redactor; never logged). */
  token: string;
  /** OpsCrew's own provisioning token, if known; probe refuses if identical. */
  provisioningToken?: string | undefined;
  /** App name owning the pool (`managed-by=opscrew`, `opscrew-pool=<app>`). */
  app: string;
  /** Allowed server names in this app's on-demand pool (e.g. `<app>-web-2`). */
  poolServerNames: readonly string[];
}

/** Outcome of {@link VpsConnector.probeControllerToken}. */
export interface ControllerTokenProbeResult {
  ok: boolean;
  /** Plain-English refusal reason (redacted) when `ok` is false. */
  reason?: string;
  /** Non-pool resources visible to the token (non-empty always refuses). */
  foreignResources: readonly ControllerTokenForeignResource[];
  /** True when the candidate token matches the provisioning token. */
  sameAsProvisioningToken?: boolean;
}

/** A portal-ordered server visible to the provider's connector that OpsCrew can adopt (ADR 0029, D14). */
export interface AdoptableServer {
  /** Provider's immutable server id as a string. */
  id: string;
  name: string;
  nickname?: string;
  status: string;
  disabled: boolean;
  ipv4?: string;
  ipv6?: string;
  /** App name that already owns this server (`opscrew-app:<app>`), if any. */
  claimedByApp?: string;
}

/** Input to adopt an existing portal-ordered server after hash-bound plan approval (ADR 0029, D14). */
export interface AdoptServerRequest {
  /** Approved numeric/immutable server id — never resolved from a mutable nickname. */
  serverId: string;
  app: string;
  serverLabel?: string;
  deployKeyName: string;
  deployPublicKey: string;
  /** Explicit destructive opt-in to reinstall the OS image; defaults to false (never wipes silently). */
  reinstall?: boolean;
  customScript?: string;
}

/** Result of adopting a portal-ordered server through the connector (ADR 0029, D14). */
export interface AdoptedServer {
  serverId: string;
  ipv4?: string;
  ipv6?: string;
  reinstalled: boolean;
  warnings?: readonly string[];
}

/**
 * Portal-ordered server discovery, adoption and release API for providers without an API
 * server-creation endpoint (ADR 0029, D14).
 */
export interface ServerAdoptionApi {
  /** Read-only list of servers in the account eligible for adoption inspection. */
  listAdoptable(): Promise<AdoptableServer[]>;
  /** Adopts the explicitly approved `request.serverId` for `request.app`. Mutating. */
  adopt(request: AdoptServerRequest): Promise<AdoptedServer>;
  /** Releases OpsCrew ownership of `serverId` (clears marker, powers off gracefully). Destroy-grade. */
  release(serverId: string, app: string): Promise<{ warnings: string[] }>;
}

/** A VPS provider connector: credentials, price catalogue and server API. */
export interface VpsConnector extends Connector {
  /** True when a token is set (it may still be invalid). */
  readonly configured: boolean;
  catalog(): ComputeCatalog;
  /** Undefined when no token is set. */
  readonly servers: ServerSnapshotApi | undefined;
  /**
   * Portal-ordered server adoption & release API, for providers with
   * `terraform.connectorServerAdoption` (ADR 0029, D14); undefined when no token is set and for
   * every other provider.
   */
  readonly adoption?: ServerAdoptionApi | undefined;
  /**
   * Read-only managed load balancer health API, for providers that support `scaling.loadBalancer.kind: "provider"`;
   * undefined when no token is set or the provider does not support managed load balancers.
   */
  readonly loadBalancers?: LoadBalancerApi | undefined;
  /**
   * Read-only isolation probe for on-demand autoscaling pool tokens (ADR 0042 D5). Required by
   * `@opscrew/providers` whenever `declaration.json` declares `controllerToken`.
   */
  probeControllerToken?(input: ControllerTokenProbeInput): Promise<ControllerTokenProbeResult>;
  /**
   * The firewalls, for a provider with `terraform.connectorFirewall` (ADR 0029, D8); undefined
   * when no token is set and for every other provider.
   */
  readonly firewalls?: FirewallApi | undefined;
  /**
   * The automated backups, for a provider with `terraform.connectorBackups`; undefined when no
   * token is set and for every other provider.
   */
  readonly backups?: ProviderBackupsApi | undefined;
  /**
   * Object storage through the provider's API, for a provider that sells it that way (Contabo);
   * undefined when no token is set and for every other provider.
   */
  readonly objectStorage?: ObjectStorageApi | undefined;
  /**
   * Resolves a human OS image name (for example `"Ubuntu 24.04"`) to a provider image id for an
   * existing server `serverId`, for providers whose available images are listed only once the
   * server exists (OVHcloud VPS's two-plan order, feature 080 design 6). Undefined for every other
   * provider.
   */
  resolveServerImageId?(serverId: string, image: string): Promise<string>;
}
