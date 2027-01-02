/**
 * The contract for a cloud server provider (ADR 0029): everything OpsCrew knows about one provider
 * it creates servers on, in one definition a provider package exports. Only plain data, regular
 * expressions and functions cross it, never a zod schema or a class instance, so a separately
 * installed package (029) can implement it with its own copies of its dependencies. OpsCrew
 * validates every definition it loads (`@opscrew/providers`) and everything it reads from one.
 *
 * A server the user owns (`own`), a Portainer, this computer and the server-less hosts are kinds of
 * target with flows of their own, not cloud server providers.
 */
import type { Currency } from "./common";
import type { VpsConnector } from "./connector";
import type { FetchLike } from "./io";
import type { ServerPoolApi, ServerPoolOptions } from "./server-pool";

/** The contract version this OpsCrew reads; a definition of another version is refused. */
export const CLOUD_PROVIDER_CONTRACT_VERSION = 1;

/** What OpsCrew's redactor offers a connector: register a secret, mask text and values. */
export interface ProviderRedactor {
  addLiteral(value: string, label?: string): void;
  redact(text: string): string;
  redactDeep<T>(value: T): T;
}

/** What a provider's connector gets from OpsCrew. Tests inject fakes for every side effect. */
export interface ProviderConnectorDeps {
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  /** Shared redactor; the connector registers every credential it reads with it. */
  redactor?: ProviderRedactor;
  /** OpsCrew's version, for the User-Agent. */
  version?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** A Terraform provider requirement: local name, registry source and version constraint. */
export interface ProviderRequirement {
  name: string;
  source: string;
  version: string;
}

/**
 * Prefix of a server module's root variables: none for `module "server"`, `previous_` for
 * `module "server_previous"`, `<name>_` for an extra server's `module "server_<name>"`.
 */
export type VariablePrefix = "" | `${string}_`;

/** One server module call the root module renders. */
export interface ModuleCall {
  prefix: VariablePrefix;
  /** An extra server's name: it is named `<app>-<name>` and serves no web traffic. */
  extra?: string;
  /**
   * An HCL expression for a resource the root module manages once for the app's servers on this
   * provider (DigitalOcean's app tag); absent, the server's own module manages it.
   */
  appTag?: string;
  /**
   * An HCL expression of the ids of the volumes attached to this server
   * (`[module.volume_<server>.volume_id]`, ADR 0029, D16), for a storage server on a provider that
   * declares `volume`. A provider whose server takes the attachment (Scaleway, UpCloud, OVHcloud)
   * reads it in {@link ProviderTerraform.moduleArguments}; the others ignore it.
   */
  volumeIds?: string;
}

/** A secret-scanning rule for the provider's credential format (`opscrew scan`). */
export interface ProviderTokenRule {
  /** Stable rule id, for example `hcloud-token`. */
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  /** Global regular expression; `group` selects the secret within a match. */
  pattern: RegExp;
  group?: number;
  description: string;
  /**
   * A template the pattern matches once filled (`{{hex:N}}`, `{{alnum:N}}`, `{{upper:N}}`,
   * `{{digits:N}}`, `{{base64url:N}}` around literal text), for example `HCLOUD_TOKEN={{alnum:64}}`.
   */
  sample: string;
}

/** How the provider's credentials are set. */
export interface ProviderCredentials {
  /** The environment variables, in order. */
  envVars: readonly string[];
  /**
   * What each of `envVars` holds, in plain words a person reads in a form ("Contabo API password"),
   * keyed by the variable. Tools show it; OpsCrew's own texts name the variables.
   */
  labels: Readonly<Record<string, string>>;
  /**
   * `any`: the first of `envVars` that is set is the token (Hetzner, DigitalOcean); `all`: every
   * one is needed (Contabo's client id, client secret, API user and API password).
   */
  mode: "any" | "all";
  /** Where the user creates them. */
  createUrl: string;
  /** Formats `opscrew scan` recognises; empty when the credentials have no recognisable shape. */
  tokenRules: readonly ProviderTokenRule[];
  /** Prefixes of variables that belong to the provider, for detection, for example `HCLOUD`. */
  envPrefixes: readonly string[];
  /** Engine log text naming the provider's API or resources, so a 403 is blamed on its token. */
  apiPattern: RegExp;
}

/** Where the provider has servers. Keys are OpsCrew's regions (`eu-central`, …), checked on load. */
export interface ProviderRegions {
  /** Locations per region, in order of preference (first available wins). */
  locations: Readonly<Record<string, readonly string[]>>;
  /** Display names of the locations OpsCrew offers. */
  locationNames: Readonly<Record<string, string>>;
  /** Why a region maps to a location outside it. */
  notes: Readonly<Record<string, string>>;
  /** Latitude and longitude of each location, for the delay estimates. */
  coordinates: Readonly<Record<string, readonly [number, number]>>;
}

/** How a server leaves the provider. */
export type ProviderRemoval =
  /** Deleted at once (Hetzner, DigitalOcean). */
  | { kind: "delete" }
  /**
   * Cancelled: the provider ends the contract at the end of its term and bills it until then
   * (Contabo). OpsCrew shuts the server down and shows the end date the provider answers.
   */
  | { kind: "cancel-at-term-end"; minimumTermMonths: number }
  /**
   * Termination requested through the API; Terraform confirms it from the account's emails (up to
   * 30 minutes) (OVHcloud VPS).
   */
  | { kind: "confirm-by-email" };

/**
 * How the provider bills a server (031, research R4). `setupFee`: true when creating a server can
 * charge a one-time fee, its amount the offer's `ComputeOffer.setupFee`.
 */
export type ProviderBilling =
  /**
   * At the offer's `ComputeOffer.hourly` price up to its `monthly` cap, counted by each started
   * hour (Hetzner), by the minute (Kamatera) or by the second (DigitalOcean). The automated backups and the primary IPv4 are
   * billed the same way.
   */
  | { model: "hourly"; counts: "started-hour" | "minute" | "second"; setupFee: boolean }
  /** The offer's full `monthly` price at the start of each term, prepaid (Contabo). */
  | { model: "monthly"; setupFee: boolean };

/** What the provider sells and how its servers live and leave. */
export interface ProviderOffering {
  currency: Currency;
  billing: ProviderBilling;
  /** Ubuntu 24.04's image name or id at the provider. */
  defaultImage: string;
  /** Daily automated backups as a percentage of the server price (0 without them). */
  backupPercent: number;
  /** True when OpsCrew can turn on the provider's automated backups. */
  providerBackups: boolean;
  /**
   * How the automated backups are priced: `percent`, at {@link backupPercent} (the default when
   * absent); `order-page`, by the provider's order page only, as it publishes no price per server
   * (Contabo): OpsCrew then never counts them in a monthly sum.
   */
  backupsPrice?: "percent" | "order-page";
  /** True when automated backups survive the server's deletion for a while. */
  backupsOutliveServer: boolean;
  /**
   * Whole-server snapshots: billed per GB, at the published `perGbMonth` a month and `perGbHour`
   * an hour up to it (in {@link currency}, excluding VAT; a live catalogue's `ProviderExtras` win),
   * or included in the server's price up to the count its offer names
   * (`ComputeOffer.includedSnapshots`).
   */
  snapshots: { kind: "per-gb"; perGbMonth: number; perGbHour: number } | { kind: "included" };
  /** True when a whole-server snapshot outlives the server (so one is worth taking before removal). */
  serverSnapshotsOutliveServer: boolean;
  /** True when the server can be protected against deletion (lifted before a teardown). */
  deleteProtection: boolean;
  /** True when a size change applies to the running server; false refuses it with a move instead. */
  resize: boolean;
  /** True when the provider leaves the server switched off after it refuses a smaller disk. */
  offAfterRefusedResize: boolean;
  removal: ProviderRemoval;
  /** Provider error text meaning the size is unavailable or out of stock in the location. */
  unavailable: RegExp;
  /** Provider error text meaning the account reached its server limit. */
  serverLimit: RegExp;
  /**
   * Optional managed load balancer published pricing (Feature 058 Wave A), sourced from
   * `static-prices.ts` (single copy of prices; absent when the provider has no managed LB).
   */
  loadBalancer?: ProviderLoadBalancerPricing;
  /**
   * The attached volume's published price (ADR 0029, D16), which design's cost line for a storage
   * server reads unless the connector's `ProviderExtras.volumePerGbMonth` has a live one. Present
   * exactly when `declaration.json` declares `volume` (the registry checks it).
   */
  volume?: ProviderVolumePricing;
}

/** What the root module, the vendored server module and SecOps need. */
export interface ProviderTerraform {
  provider: ProviderRequirement;
  /** Resource type of the server, for example `hcloud_server`. */
  serverResourceType: string;
  /**
   * Resource type of the cloud firewall, or `<type>.<name>` for a general type: with
   * {@link connectorFirewall}, `terraform_data.firewall`.
   */
  firewallResourceType: string;
  /**
   * Whether the module only describes the firewall it wants and the connector applies it (ADR
   * 0029, D8): a `terraform_data.firewall` whose `input` is the module's `wanted_firewall` output
   * ({@link WantedFirewallOutput}). The connector then has `firewalls`.
   */
  connectorFirewall: boolean;
  /**
   * Whether the module only describes the automated backups it wants and the connector turns them
   * on (`backups`): a `terraform_data.backup` whose `input` is the module's `wanted_backup` output
   * ({@link WantedBackupOutput}).
   */
  connectorBackups: boolean;
  /**
   * Files the provider caches its login in, relative to the user's home folder. The engine
   * removes them before and after every command (ADR 0029, D9). Empty for most providers.
   */
  homeCacheFiles: readonly string[];
  /**
   * True when the provider's Terraform cannot remove its server, so OpsCrew removes it through the
   * connector's server API (`cancelServer`), takes it out of the state and applies the rest of the
   * approved plan (ADR 0029, D10).
   */
  connectorRemoval: boolean;
  /**
   * True when servers are ordered in the provider's portal and adopted through the connector's
   * `adoption` API after hash-bound plan approval, recorded in `terraform_data.server` (ADR 0029,
   * D14). Requires `serverResourceType === "terraform_data.server"` and `connectorRemoval: true`.
   */
  connectorServerAdoption?: boolean;
  /**
   * True when the vendored server module uses only built-in OpenTofu/Terraform resources
   * (`terraform_data`) and requires no third-party provider binary (ADR 0029, D14). `iac-templates`
   * omits `required_providers` and `provider "<name>" {}` for this provider.
   */
  builtinOnly?: boolean;
  /**
   * Attributes the provider fills in from a relationship OpsCrew manages on the other resource
   * (Hetzner mirrors the server's `firewall_ids` into the firewall's `apply_to`); drift ignores
   * them.
   */
  mirroredAttributes: Readonly<Record<string, readonly string[]>>;
  /**
   * The server's attributes its module's `lifecycle.ignore_changes` lists, because changing them
   * would rebuild or reinstall the server (and attributes the provider never reads back); drift
   * doesn't report them.
   */
  lifecycleIgnored: readonly string[];
  /**
   * The vendored server module: its folder name and files (path within the folder → content),
   * without `cloud-init.yaml.tftpl`, which OpsCrew adds to every server module.
   */
  module: { name: string; files: Readonly<Record<string, string>> };
  /**
   * Optional vendored managed load balancer module (Feature 058 Wave A): its folder name, HCL
   * files, and root-module wiring hook, shipped beside the server module when `declaration.json`
   * declares `loadBalancer`.
   */
  loadBalancerModule?: ProviderLoadBalancerModuleSpec;
  /**
   * The vendored attached-volume module (ADR 0029, D16), embedded from the package's `volume/`
   * folder: iac-templates writes it beside the server module and renders one `module
   * "volume_<server>"` call per storage server from it. Present exactly when `declaration.json`
   * declares `volume` (the registry checks it).
   */
  volumeModule?: ProviderVolumeModuleSpec;
  /** The comment above the provider block, for example `Token from the HCLOUD_TOKEN …`. */
  credentialsComment: string;
  /** Whether the server module has a `delete_protection` switch. */
  deleteProtectionVariable: boolean;
  /** Root variable descriptions that name the provider. */
  descriptions: { location: string; serverType: string; backups: string };
  /**
   * Arguments of a server module call after `source`, in order (name, HCL value). The shared
   * variables (app name, deploy key, CIDRs) and the labels or tags are the same for every server.
   */
  moduleArguments(call: ModuleCall): readonly (readonly [string, string])[];
  /**
   * What the root module creates once for the app's extra servers when the app's server is not
   * there (the deploy key and, on DigitalOcean, the app's tag): HCL lines, and the expressions
   * each extra server's module gets.
   */
  extraShared: { resources: readonly string[]; sshKeyId: string; appTag?: string };
  /**
   * How the provider's servers take the shared first-boot setup (ADR 0029, D12): `cloud-init` (the
   * default, and every provider before Kamatera) as `cloud-init.yaml.tftpl` user data, or `script`
   * as a shell script the module passes where the provider takes a startup script (Kamatera, which
   * has no user data). Both kinds render the same steps, from the same context. A provider whose
   * declaration says `serverSetup: "host-plan"` has no first boot: this stays absent (the registry
   * refuses it), and no shared first-boot file is written beside its module (ADR 0029, D15).
   */
  firstBoot?: "cloud-init" | "script";
  /**
   * Root variables the provider's server module calls read (`var.<name>` in
   * {@link moduleArguments}) that are not a server's own (ADR 0029, D11): OpsCrew declares each
   * in the root module once, not `sensitive` (an `import` block's `id` may read it), and passes it
   * to every engine command only as `TF_VAR_<name>` from the credential variable `fromEnv`,
   * registered with the redactor, never in a file. Absent for most providers (OVHcloud's project
   * id).
   */
  rootVariables?: readonly { name: string; description: string; fromEnv: string }[];
  /**
   * The HCL expression of the `id` of the `import` block that takes over the server `serverId`
   * (026's takeover); absent, the quoted id. OVHcloud imports an instance as `<project>/<id>`, so
   * its expression reads the project from its root variable (ADR 0029, D11).
   */
  /**
   * The HCL expression of the `id` of the `import` block that takes over the server `serverId`
   * (026's takeover); absent, the quoted id. OVHcloud imports an instance as `<project>/<id>`, so
   * its expression reads the project from its root variable (ADR 0029, D11).
   */
  importId?(serverId: string): string;
}

/**
 * A server module's `wanted_firewall` output with {@link ProviderTerraform.connectorFirewall}, as
 * HCL writes it: the firewall the connector makes (ADR 0029, D8).
 */
export interface WantedFirewallOutput {
  name: string;
  description: string;
  /** The servers it protects, by the provider's server id. */
  server_ids: string[];
  rules: {
    protocol: "tcp" | "udp" | "icmp";
    /** Ports or ranges (`"80"`, `"8000-8100"`); none for ICMP. */
    ports: string[];
    /** Sources; a family with no network holds one that matches nobody (`::1/128`). */
    ipv4: string[];
    ipv6: string[];
  }[];
}

/** A firewall rule in the plan, in Hetzner's shape (other providers' rules are read into it). */
export interface PlannedFirewallRule {
  direction?: string;
  protocol?: string;
  port?: string | null;
  source_ips?: string[];
}

/** A resource in a Terraform plan's JSON. */
export interface PlannedResourceJson {
  address: string;
  type: string;
  name: string;
  values: Record<string, unknown>;
  /** Attributes known only after apply. */
  unknown: Record<string, unknown>;
}

/** SecOps's checks of a plan for this provider's server and firewall. */
export interface ProviderSecOps {
  /** "server" or "Droplet". */
  noun: string;
  /**
   * Where the server's firewall is (issue #13): `cloud` (the default) is the provider's firewall
   * in the plan, read with {@link rules} and {@link attached}. `server` is the server's own
   * nftables firewall, which a provider with no usable cloud firewall gets as the first step of its
   * first boot: of its startup script (`ProviderTerraform.firstBoot` `script`, Kamatera), or a
   * boothook before the cloud-config (UpCloud, whose cloud firewall is stateless, #69). SecOps
   * reads it from the planned server's first-boot user data or script, and `opscrew secure` from
   * the server.
   */
  firewallCheck?: "cloud" | "server";
  /** The firewall's inbound rules. */
  rules(firewall: PlannedResourceJson): PlannedFirewallRule[];
  /** True when one of `firewalls` is attached to `server`. */
  attached(
    server: PlannedResourceJson,
    firewalls: PlannedResourceJson[],
    planJson: unknown,
  ): boolean;
  attachedText: string;
  unattachedText: string;
  keylessText: string;
  /**
   * The server's attribute that holds its SSH key or keys, which the "uses SSH keys" check reads;
   * absent, `ssh_keys` (OVHcloud's instance takes one key by its name, `ssh_key_name`).
   */
  sshKeyAttribute?: string;
  /**
   * Optional boolean server attribute (for example `do_not_send_password` on `ovh_vps`) that
   * permits the initial creation plan of a two-plan order to run without `sshKeyAttribute` before
   * the second plan rebuilds the server with the SSH key. Existing servers still require
   * `sshKeyAttribute`.
   */
  keylessOrderAttribute?: string;
  backupsText: string;
  /**
   * True when `server` has the provider's automated backups on, read from `resources` (the plan's
   * resources). Absent: the server's own `backups` attribute is true.
   */
  backups?(server: PlannedResourceJson, resources: PlannedResourceJson[]): boolean;
}

/**
 * A server module's `wanted_backup` output with {@link ProviderTerraform.connectorBackups}, as HCL
 * writes it: whether the server's automated backups are on.
 */
export interface WantedBackupOutput {
  /** The server, by the provider's server id. */
  server_id: string;
  on: boolean;
}

/** Runbook texts (`opscrew/RUNBOOK.md`). */
export interface ProviderRunbookTexts {
  /** "Server" row, for example `Hetzner Cloud cx23 in nbg1`. */
  serverLabel(serverType: string, location: string): string;
  /** Where the user edits things by hand, for example "Hetzner Console". */
  console: string;
  backupsOnDatabaseCell: string;
  backupsOn: string;
  cloudFirewall: string;
  /** What `opscrew destroy` removes besides DNS, for the app named `app`. */
  deletes: (app: string) => string;
  /** Extra paragraph lines after "Connect to the server" (empty for none). */
  connectNote: readonly string[];
  snapshotReason: string;
  snapshotFirst: readonly string[];
  noSnapshot: readonly string[];
  deleteProtectionNote: readonly string[];
  /**
   * "What remains": `image` is the app's on GitHub Container Registry, `folder` the app's artefacts
   * folder, `backups` whether the plan has automated backups on.
   */
  whatRemains: (
    image: string,
    folder: string,
    workflowPath: string,
    backups: boolean,
  ) => readonly string[];
  hostKey: string;
}

/** Teardown texts (`opscrew destroy`). */
export interface ProviderDestroyTexts {
  /** Where the user manages servers and snapshots, for example `the Hetzner Cloud Console`. */
  console: string;
  /** How a snapshot is referred to, for example `Hetzner image 9001`. */
  snapshotRef(id: string): string;
  /** Snapshot pricing as a clause; never a fixed amount. */
  snapshotBilling: string;
  /** Snapshot pricing for the approval, for example `billed per GB per month`. */
  snapshotBilled: string;
  /** How the app's servers are found, for example `labelled managed-by=opscrew,app=shop`. */
  lookup(app: string): string;
  /** Hint when the credentials are missing; `command` is the command to run again. */
  tokenHint(command: string): string;
  /** Data lost with the server when backups are on and the provider deletes them with it. */
  deletedBackups?: string;
  /** What happens to the automatic backups when the provider keeps them after the deletion. */
  keptBackups?: string;
  /** "What remains" entry for automatic backups the provider keeps after the deletion. */
  keptBackupsRemaining?: string;
  /** The object-storage console's name, for buckets at this provider (absent without storage). */
  storageConsole?: string;
}

/** Everything the provider says to the user, by where it is said. */
export interface ProviderTexts {
  /**
   * How long the app is offline while the provider changes the server's size, as a sentence, for
   * example `The app is offline one to three minutes while …`. Present exactly when
   * `offering.resize` is true.
   */
  resizeOffline?: string;
  /** `opscrew rotate`: where the user deletes an old credential, a page or a console path. */
  rotate: { deleteToken: string };
  /** The interview's option. */
  interview: { label: string; hint: string };
  /** Design's wording. */
  design: {
    /** Noun in summaries, for example `DigitalOcean Droplet`. */
    summaryNoun: string;
    /** Appended to option titles, for example ` on DigitalOcean`. */
    titleSuffix: string;
    /** The variable that turns on live prices; absent when no credentials do. */
    livePricesVar?: string;
    /**
     * True when the provider publishes its price list, so OpsCrew reads live prices without any
     * credentials (Kamatera). Never together with `livePricesVar`.
     */
    livePricesPublic?: boolean;
  };
  /** `opscrew init`'s help when the credentials are missing or wrong. */
  init: {
    /** How to create the credentials, naming the page and the variables. */
    fix: string;
    /**
     * Plain-English steps to create the credentials for non-terminal surfaces, naming the page,
     * permissions/scopes, and what to copy, with no environment variable names or shell wording.
     * Required on every built-in provider; optional on external providers.
     */
    tokenSteps?: string;
    /**
     * For a provider whose API can't list a token's scopes: the scopes OpsCrew needs, appended to
     * `fix` as it is, so it starts with a space ("" for none).
     */
    scopeNote: string;
  };
  runbook: ProviderRunbookTexts;
  destroy: ProviderDestroyTexts;
  secops: ProviderSecOps;
}

/** A regular expression as JSON holds it: what `new RegExp(source, flags)` takes. */
export interface RegExpJson {
  source: string;
  flags: string;
}

/** Inputs passed to a provider's managed load balancer module call in the root module. */
export interface ProviderLoadBalancerCall {
  /** Every web server (`"app"` first, then each copy in `plan.app.servers`) and its Terraform module name. */
  webServerModules: readonly { name: string; module: string }[];
  policy: "round_robin" | "least_conn" | "ip_hash";
  /** Validated LB size slug from `plan.scaling.loadBalancer.size ?? defaultSize`. */
  size: string;
  /** Health check path (`plan.app.healthPath`). */
  healthPath: string;
  /** Health check interval in seconds. */
  healthIntervalSeconds: number;
  /** App hostnames served by the load balancer (`[domain]` or `[domain, "www." + domain]`). */
  domains: readonly string[];
  /**
   * Deterministic name of the pre-uploaded Cloudflare Origin CA certificate looked up via a
   * Terraform `data` source so no private key ever enters HCL or state.
   */
  certificateName: string;
  /**
   * The provider's id of that certificate once it is uploaded (never its key), for a provider
   * whose listener names the certificate by id. Absent before the upload: with `certificate:
   * "after-balancer"` the module then makes the balancer without its HTTPS listener.
   */
  certificateId?: string;
  /**
   * The HCL expressions of the certificate and its key (PEM), only with `certificate: "state"`:
   * sensitive root variables, null on a computer that doesn't have them. The module must refuse a
   * null one rather than change the balancer.
   */
  stateCertificate?: { certificate: string; key: string };
  /**
   * Stable provider-private IPv4 per web server name (Hetzner `10.10.1.10+`), preserved across
   * scale-in/copy removal so removing a middle copy never renumbers remaining servers.
   */
  serverPrivateIps?: Readonly<Record<string, string>>;
  /** Private HTTP port on each web server's `app-proxy` (18090). */
  targetPort: number;
  /**
   * True during `"prepare"` on source-filtering load balancers when `httpAllowedFrom` is `"edge"`:
   * the root module declares `var.lb_probe_cidrs` (supplied only via `TF_VAR_lb_probe_cidrs`,
   * never committed to git) so Run 2's direct HTTPS origin probe succeeds before `"active"` drops it.
   */
  includeProbeCidrs?: boolean;
}

/** Inputs of a provider's private network module call in the root module (126). */
export interface ProviderPrivateNetworkCall {
  /** The servers in the network: their name in the plan, Terraform module name and address. */
  servers: readonly { name: string; module: string; privateIp: string }[];
  /**
   * The HCL expression of the location of a server in the network. It isn't always the app's: after
   * a move to another provider only the copies left there are in it.
   */
  location: string;
}

/** The servers' private network behind a managed load balancer, a module of its own (126). */
export interface ProviderPrivateNetworkModuleSpec {
  /** Its folder name under the vendored modules. */
  name: string;
  files: Readonly<Record<string, string>>;
  /** The network the servers' addresses are in, for example `10.126.1.0/24`. */
  range: string;
  /** Renders the `module "private_network"` HCL arguments. */
  arguments(call: ProviderPrivateNetworkCall): readonly (readonly [string, string])[];
  /**
   * Arguments of a joined server's own module, for a provider whose server resource holds its
   * interfaces. Absent when the network module attaches the servers itself.
   */
  serverArguments?(call: { privateIp: string }): readonly (readonly [string, string])[];
  /**
   * The HCL expression of the MAC address of a joined server's private interface, given its server
   * module's name. Present exactly when the declaration says `join.interface: "host-plan"`.
   */
  macAddress?(module: string): string;
}

/** A private network whose addresses the provider hands out itself, one per server (126). */
export interface ProviderAssignedNetworkSpec {
  /** The network the addresses are in, for example `192.168.128.0/17`. */
  range: string;
  /** Arguments of the module of a server that gets one. */
  serverArguments: readonly (readonly [string, string])[];
  /** The HCL expression of a server's address, given its server module's name. */
  address(module: string): string;
}

/** Vendored managed load balancer module and root wiring metadata for a cloud provider. */
export interface ProviderLoadBalancerModuleSpec {
  name: string;
  files: Readonly<Record<string, string>>;
  /** True when the LB module exports `load_balancer_ipv6` for AAAA records. */
  hasIpv6Output?: boolean;
  /**
   * Deterministic provider-private IP addressing for web servers behind the LB (e.g. Hetzner's
   * `hcloud_network` `10.10.1.0/24` where the LB is `10.10.1.2` and web server `i` is
   * `10.10.1.<10 + i>`). Absent when the provider assigns VPC IPs dynamically (DigitalOcean).
   */
  privateNetwork?: {
    loadBalancerIp: string;
    serverIp(index: number): string;
    /**
     * Where the balancer's requests and checks come from, when it isn't `loadBalancerIp` alone: an
     * IPv4 network that only the balancer's own machines get addresses in. The servers' filter
     * lets in only this.
     */
    trafficFrom?: string;
  };
  /**
   * The servers' private network as a module of its own, `module "private_network"`, for a
   * provider where the servers stay in it after the balancer is turned off (126, FR-12613). Absent
   * when the balancer's module holds the network (Hetzner) or the provider has one by default
   * (DigitalOcean).
   */
  network?: ProviderPrivateNetworkModuleSpec;
  /**
   * For a provider that gives a server its private address itself once the server asks for one
   * (Linode): there is no network to make and no address to choose, so OpsCrew reads each server's
   * address from the infrastructure's outputs. Instead of `privateNetwork` and `network`.
   */
  assignedNetwork?: ProviderAssignedNetworkSpec;
  /**
   * How a server finds its own private IPv4 while a deploy runs on it. Present exactly when
   * `privateNetwork` is absent: with that one OpsCrew chose the address and knows it.
   */
  hostPrivateIp?: {
    /** A POSIX shell command that prints the address, or nothing; it never fails. */
    command: string;
    /** Where that reads it, for the message when there is none. */
    from: string;
  };
  /**
   * Optional HCL argument passed to each web server module so the server's cloud firewall admits
   * HTTP traffic on `targetPort` ONLY from the managed load balancer (e.g. DigitalOcean's `load_balancer_uids`).
   */
  serverFirewallArg?: readonly [name: string, hclExpr: string];
  /** Renders the `module "load_balancer"` HCL arguments for this provider. */
  arguments(call: ProviderLoadBalancerCall): readonly (readonly [string, string])[];
}

/** Published monthly pricing for a provider's managed load balancer, sourced once in `static-prices.ts`. */
export interface ProviderLoadBalancerPricing {
  /** ISO 8601 date the static published prices were read from official provider docs. */
  pricesAsOf: string;
  /** Official provider pricing URL. */
  pricingSource: string;
  /** Monthly net price per declared size slug, in the provider's currency. */
  monthly: Readonly<Record<string, number>>;
}

/** Optional managed cloud load balancer capability declared in `declaration.json` (Feature 058). */
export interface ProviderLoadBalancerDeclaration {
  /** Default managed load balancer size or tier (must be listed in {@link sizes}). */
  defaultSize: string;
  /** Allowed size slugs (prices live once in each provider's `static-prices.ts`). */
  sizes: readonly string[];
  /** Stable price key used by `design` and provider pricing lookups. */
  priceKey: string;
  currency: Currency;
  /** Minimum allowed health check interval in seconds. */
  minHealthIntervalSeconds: number;
  /**
   * Whether the provider's managed load balancer can filter public inbound source CIDRs (for
   * example DigitalOcean's `firewall { allow }`). When `false` (Hetzner), the load balancer's
   * public address accepts any IP around Cloudflare, so OpsCrew refuses `kind: "provider"` unless
   * `security.httpAllowedFrom: "any"` is set explicitly.
   */
  sourceFiltering: boolean;
  /**
   * The port its health check can ask (126, D2): `own`, a port of the check's own (OpsCrew's gate
   * on 18091), or only the `traffic` port that visitors' requests use.
   */
  checkPort: "own" | "traffic";
  /** What joining the provider's private network does to a running server (126, D12). */
  join: {
    /**
     * `none`; `reboot`: OpsCrew restarts the server after it has the address; `stop`: the server
     * has to be off while it gets its interface. With a restart, `opscrew provision` joins one
     * server at a time before it makes the balancer (FR-12605).
     */
    restart: "none" | "reboot" | "stop";
    /** Who configures the new interface in a running server: the provider, or a host plan. */
    interface: "automatic" | "host-plan";
    /** The server can't leave the network again; the approval says so. */
    permanent?: boolean;
  };
  /**
   * Where the key of the origin certificate goes (126, D5), which is never on a server: `api`,
   * uploaded before the balancer; `after-balancer`, uploaded once the balancer exists, since the
   * certificate belongs to it; `state`, only inside the balancer's own resource, so the state holds
   * it and the plan needs OpenTofu, which encrypts the state (FR-12612).
   */
  certificate: "api" | "after-balancer" | "state";
  /**
   * True when a failed machine of the balancer's own is replaced by a new one instead of a standby
   * that is already running, so visitors see a short gap; design says so (FR-12604).
   */
  failoverGap?: boolean;
}

/**
 * The names a provider's volume module call is rendered from (ADR 0029, D16): HCL names the
 * provider turns into its module's arguments (`name`, `location`, `size_gb`, `labels`,
 * `delete_protection`, and `server_id` where the volume takes the attachment).
 */
export interface ProviderVolumeCall {
  /** The storage server's root-variable prefix (`<server>_`), as its server module call has it. */
  prefix: VariablePrefix;
  /** The storage server's name in the plan (`servers[].name`). */
  server: string;
  /** The volume module call's name in the root module, `volume_<server>`. */
  module: string;
  /** The storage server's module call's name, `server_<server>`, whose outputs give its id. */
  serverModule: string;
}

/**
 * A provider's vendored attached-volume module (ADR 0029, D16). Its outputs are `volume_id` and
 * `device_path`, a stable path the provider documents or the `/dev/disk/by-id/` path its serial
 * gives, which the storage server's mount step reads.
 */
export interface ProviderVolumeModuleSpec {
  /** Its folder name in the user's repository, beside the server module. */
  name: string;
  /** Its files (path within the folder → content), from `src/generated/volume-module.ts`. */
  files: Readonly<Record<string, string>>;
  /** The HCL arguments of the `module "volume_<server>"` call iac-templates renders, in order. */
  arguments(call: ProviderVolumeCall): readonly (readonly [string, string])[];
}

/** A provider's published attached-volume price (ADR 0029, D16), in its offering's currency. */
export interface ProviderVolumePricing {
  /** Net price of one GB a month, which design multiplies by `servers[].storage.volumeGb`. */
  perGbMonth: number;
  /** ISO 8601 date-time the price was read from the provider's page, which design shows. */
  pricesAsOf: string;
  /** The provider's plain public pricing page (https, no query), which design cites. */
  pricingSource: string;
  /** How the provider bills the volume, which design's cost line says. */
  billing: "hourly" | "monthly";
}

/**
 * A provider's attached block storage, declared in `declaration.json` (ADR 0029, D16); absent when
 * the provider has none, so a created storage server there is refused. The volume is always
 * created at its server's location.
 */
export interface ProviderVolumeDeclaration {
  /** The smallest volume in whole GB, which plan-schema's `servers[].storage.volumeGb` check reads. */
  minGb: number;
  /** The largest volume in whole GB, which plan-schema's `servers[].storage.volumeGb` check reads. */
  maxGb: number;
  /**
   * How a volume grows, which design's grow plan and the guide read: `online` with the server
   * running, `stopped` with it powered off, `unknown` when the provider doesn't document it (the
   * grow plan then stops the server).
   */
  resize: "online" | "stopped" | "unknown";
}

/**
 * That the provider can hold a credential to one app's pool of created servers (ADR 0042 D5), so a
 * controller on the app's server may have it. The definition's `serverPool` uses it.
 */
export interface ProviderControllerTokenDeclaration {
  /** The variables that hold the credential, all of them needed. None is OpsCrew's own. */
  envVars: readonly string[];
  /**
   * What holds the pool alone, as the provider's console names it: one short lower-case noun phrase
   * that `a` or `an` fits before, such as `account` or `data centre`. Texts say `project` without
   * it.
   */
  place?: string;
  /**
   * How the user makes the place and its credential, as one or two plain sentences; without it, a new
   * one of the place with a token in it that can create and delete servers.
   */
  setup?: string;
}

/**
 * What a provider's own pages say about mail leaving its servers (feature 103), for a mail server.
 * It is only said to the user before they approve; nothing in the provider's account is changed.
 */
export interface ProviderOutgoingMailDeclaration {
  /**
   * Outgoing port 25: `open`; `on-request`, closed until the provider opens it, or for some
   * accounts; `blocked`, with no documented way to open it; `unknown`, not documented.
   */
  port25: "open" | "on-request" | "blocked" | "unknown";
  /** The provider's page on it. */
  page: string;
  /** What the provider asks for, or its limits, as one sentence. */
  requires?: string;
  /** How a server's reverse DNS is set there, as one sentence; absent when not documented. */
  reverseDns?: string;
  /** The provider's page on reverse DNS. */
  reverseDnsPage?: string;
}

/**
 * That the provider sells buckets OpsCrew uses (feature 119): only what the plan's schema needs. All
 * else is in the definition's {@link ProviderObjectStorageSpec}.
 */
export interface ProviderObjectStorageDeclaration {
  /** Whether a bucket there may hold the encrypted copies of an app's snapshots. */
  backups: boolean;
}

/** The use an object storage's price is estimated for: GB stored all month and GB sent out a month. */
export interface ObjectStorageUse {
  storageGb: number;
  egressGbPerMonth: number;
}

/** An object storage's monthly estimate, without VAT and not rounded, with where it comes from. */
export interface ObjectStoragePrice {
  amount: number;
  currency: Currency;
  /** What the user should know about the figure, such as a base price charged per account. */
  note?: string;
  source: string;
  /** The day the source was read, `YYYY-MM-DD`. */
  checkedOn: string;
}

/**
 * A provider's S3-compatible object storage, as OpsCrew uses it (feature 119). Cloudflare R2 and
 * Garage are no server provider's, so OpsCrew keeps them itself.
 */
export interface ProviderObjectStorageSpec {
  /** What it is called in a sentence, for example `Hetzner Object Storage`. */
  name: string;
  /** Its region for a server at `location`; undefined where it has none. */
  regionAt(location: string): string | undefined;
  /** Every region it has, where that is a short list the provider documents; absent: any name. */
  regions?: readonly string[];
  /**
   * What the variable that names the region of `bucket` holds, as one sentence (with no
   * {@link endpoint}: the variable that holds its S3 endpoint).
   */
  regionDescription(bucket: string): string;
  /** The S3 endpoint of `region`; absent where only the provider's answer to an order gives it. */
  endpoint?(region: string): string;
  /**
   * The region requests are signed for, where it isn't the bucket's own, with why, as the comment in
   * the infrastructure code. Without an {@link endpoint} the app is told this region too.
   */
  signing?: { region: string; note: string };
  /** rclone's name for it (`provider` of its `s3` type). */
  rclone: {
    provider: string;
    /** The name used when a move copies a bucket's files, where it is another. */
    moveProvider?: string;
  };
  /** Who makes the bucket's key: the user in the provider's console, or the provider with an order. */
  key:
    | {
        made: "console";
        /** The steps to make a key for the app `app`, a sentence or two each. */
        steps(app: string): readonly string[];
        /** Where a replaced key is revoked: `Hetzner Cloud Console → Security → S3 credentials (…)`. */
        place: string;
      }
    | {
        /**
         * OpsCrew orders the storage through the connector's `objectStorage`, which the provider's
         * connector must then have, one for each region.
         */
        made: "ordered";
        /** The size it orders, so also the most the app may be expected to store. */
        sizeGb: number;
        /** What the price says of transfer: `free transfer`. */
        transfer: string;
        /** Where the user sees and cancels it: `Contabo's Customer Control Panel`. */
        panel: string;
      };
  /** Present exactly when the declaration's `backups` is true. */
  backups?: {
    /** Whether OpsCrew's lifecycle rule expires old copies there; without it, the server deletes them. */
    expires: boolean;
    /** Which region to choose, for a command without one: `Choose a Spaces region, such as fra1`. */
    regionHelp: string;
  };
  /** The month's price for `use`, by the provider's price page. */
  monthlyPrice(use: ObjectStorageUse): ObjectStoragePrice;
  /** Where it is offered, for a question asked before the app's place is known: `on DigitalOcean`. */
  offeredWhere: string;
  /**
   * What sending a bucket's files out costs, for the plan of a move: `sent` is their size in words,
   * `gib` in started GiB. Present exactly with a key the user makes, since only such a bucket moves.
   */
  egressText?(sent: string, gib: number): string;
}

/**
 * The facts about a cloud server provider that the layers below the registry need (ADR 0041 D1,
 * D13): plain data in `declaration.json` at the package's root, which OpsCrew reads and never
 * runs. There each `pattern` is a {@link RegExpJson}; the generator (`pnpm gen:providers`) builds
 * them and copies every declaration into `@opscrew/contracts` as `CloudProviderDeclaration<RegExp>`.
 */
export interface CloudProviderDeclaration<Pattern = RegExpJson> {
  /** {@link CLOUD_PROVIDER_CONTRACT_VERSION} at the time the package was built. */
  contractVersion: 1;
  /** Its id in plans and commands, for example `hetzner`. */
  id: string;
  /** Where it comes in the providers' order: a positive integer no other provider uses. */
  order: number;
  /** The server image OpsCrew uses by default (the definition's `offering.defaultImage`). */
  defaultImage: string;
  /**
   * How a server it creates is set up (ADR 0029, D15). `first-boot` (the default when absent):
   * by OpsCrew's shared first boot, handed to the server as user data or a startup script, so a
   * plan names the provider as a cloud target. `host-plan`: as a server the user owns, by the
   * own-server host plans over SSH once it has booted, for a provider that can't hand a server
   * user data; a plan names it only in an own target's `created`, never as a cloud target.
   */
  serverSetup?: "first-boot" | "host-plan";
  credentials: {
    /** Upper-case prefixes of its variables (the definition's `credentials.envPrefixes`). */
    envPrefixes: readonly string[];
    /** Redaction rules for its credential formats, in order; `pattern` is a global expression. */
    redaction: readonly {
      id: string;
      pattern: Pattern;
      group?: number;
      /** A template the pattern matches once filled, as {@link ProviderTokenRule.sample}. */
      sample: string;
    }[];
  };
  /** What the agent policy denies: the provider's CLIs and their config folders. */
  agentPolicy: {
    commands: readonly string[];
    configDirs: readonly string[];
  };
  /** Optional managed cloud load balancer capability (Feature 058 Wave A); absent if unsupported. */
  loadBalancer?: ProviderLoadBalancerDeclaration;
  /** Its credential for servers created on demand (ADR 0042); absent if it has none. */
  controllerToken?: ProviderControllerTokenDeclaration;
  /** Optional attached block storage for a created storage server (ADR 0029, D16). */
  volume?: ProviderVolumeDeclaration;
  /** Optional facts on outgoing mail and reverse DNS (feature 103); absent means unknown. */
  outgoingMail?: ProviderOutgoingMailDeclaration;
  /** Optional S3-compatible object storage OpsCrew creates buckets in (feature 119). */
  objectStorage?: ProviderObjectStorageDeclaration;
}

/**
 * Plain data a provider knows best, which shared test fakes read (ADR 0041 D10): a size from its
 * static price list, the app's server as its API reports it, a new server and a snapshot id.
 */
export interface ProviderSamples {
  /** A location from its static price list. */
  location: string;
  /** A server type offered at `location`. */
  serverType: string;
  /** `serverType`'s monthly price at `location`. */
  monthly: number;
  /** Whether the price list's prices include VAT. */
  pricesIncludeVat: boolean;
  /** The app's server as the provider's API reports it. */
  server: {
    id: string;
    status: string;
    /** The provider finds a server by its name only. */
    nameOnly?: boolean;
  };
  /** A newly created server, with documentation-range addresses. */
  newServer: { id: string; ipv4: string; ipv6: string };
  /** The id a snapshot of the app's server gets. */
  snapshotId: string;
}

/** One cloud server provider, as its package exports it (`definition`). */
export interface CloudProviderDefinition {
  /** {@link CLOUD_PROVIDER_CONTRACT_VERSION} at the time the package was built. */
  contractVersion: 1;
  /** Its id in plans and commands, for example `hetzner`. */
  id: string;
  /** For example `Hetzner Cloud`. */
  displayName: string;
  /** Short name, used in possessives, for example "Hetzner's price list". */
  name: string;
  /** What the provider calls a server: `server` or `Droplet`. */
  serverNoun: string;
  /** What the provider calls a server's size: `server type`, `size` or `plan`. */
  sizeNoun: string;
  /** The provider's web console. */
  consoleUrl: string;
  /** Where the user fixes account problems: a locked account, an unverified email, limits. */
  accountUrl: string;
  /**
   * Where a new user creates an account: the provider's plain sign-up page, an https URL with no
   * query string, so never with a referral or affiliate id.
   */
  signupUrl?: string;
  /**
   * Where its prices are listed: the provider's plain public pricing page, an https URL with no
   * query string, so never with a referral or affiliate id.
   */
  pricingUrl?: string;
  credentials: ProviderCredentials;
  /** The provider's connector: credentials, price catalogue and server API. */
  connector(deps: ProviderConnectorDeps): VpsConnector;
  /**
   * The servers a controller may create and delete here, with the pool's own credential (ADR 0042);
   * present exactly when `declaration.json` declares `controllerToken`.
   * @throws OpsCrewError `CREDENTIALS_MISSING` when a declared variable is not in `credentials`.
   */
  serverPool?(options: ServerPoolOptions): ServerPoolApi;
  regions: ProviderRegions;
  offering: ProviderOffering;
  terraform: ProviderTerraform;
  texts: ProviderTexts;
  /** Its object storage; present exactly when `declaration.json` declares `objectStorage`. */
  objectStorage?: ProviderObjectStorageSpec;
  /** Facts the shared test fakes read. */
  samples: ProviderSamples;
}

/**
 * A built-in cloud server provider definition, which must provide plain `texts.init.tokenSteps`
 * without environment variable names (issue #426).
 */
export interface BuiltInCloudProviderDefinition extends CloudProviderDefinition {
  texts: Omit<ProviderTexts, "init"> & {
    init: ProviderTexts["init"] & { tokenSteps: string };
  };
}
