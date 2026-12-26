/**
 * The contract for a DNS and edge proxy provider (ADR 0038): everything OpsCrew knows about one
 * provider that proxies web traffic at the edge (and optionally hosts DNS), in one definition a
 * provider package exports. Only plain data, regular expressions, and functions cross it — never
 * a zod schema or a class instance (matching ADR 0029 D2). OpsCrew validates every definition it
 * loads (`@opscrew/edge-providers`) and everything it reads from one.
 */
import type { CredentialCheck } from "./connector";
import type { FetchLike } from "./io";
import type { ProviderRequirement } from "./provider";

/** The contract version this OpsCrew reads; a definition of another version is refused. */
export const EDGE_PROVIDER_CONTRACT_VERSION = 1;

/**
 * How the edge authenticates itself to the app's origin server (ADR 0038, D6):
 * - `cloudflare-aop`: Cloudflare Origin CA + per-hostname mTLS Authenticated Origin Pulls (`pull.pem`).
 * - `mtls-client-cert`: Per-app P-256 client certificate (`pull.pem`) presented by the edge backend (Fastly).
 * - `shared-header`: Per-app 32-byte hex secret header set via a connector call (never in Terraform
 *   state), verified by the server's reverse proxy before `kamal-proxy` and before trusting the
 *   visitor-IP header (Bunny.net, Gcore).
 */
export type EdgeOriginAuth = "cloudflare-aop" | "mtls-client-cert" | "shared-header";

/**
 * How the server's firewall handles the edge's published IP addresses (ADR 0038, D6):
 * - `compact-cidrs`: The provider publishes a compact CIDR list (~20 ranges) that fits cloud
 *   firewalls and the server's own web filter (Cloudflare, Fastly).
 * - `dynamic-ips`: The provider publishes a large or frequently changing list of edge IPs that
 *   exceeds cloud firewall CIDR limits; the firewall leaves ports 80/443 open and `originAuth`
 *   (`shared-header`) is the gate (Bunny.net, Gcore).
 */
export type EdgeOriginIpFiltering = "compact-cidrs" | "dynamic-ips";

/** Capabilities of an edge proxy provider. */
export interface EdgeProviderCapabilities {
  /** How the edge authenticates upstream requests to the origin server. */
  originAuth: EdgeOriginAuth;
  /**
   * HTTP header name carrying the shared origin-verification token when `originAuth` is
   * `"shared-header"` (for example `X-OpsCrew-Origin-Token`). Defined once here; omitted otherwise.
   */
  originAuthHeader?: string;
  /** Whether the edge's published IP list fits cloud firewalls (`compact-cidrs`) or not (`dynamic-ips`). */
  originIpFiltering: EdgeOriginIpFiltering;
  /**
   * HTTP request header carrying the real visitor's IP address on requests from this edge
   * (for example `CF-Connecting-IP`, `X-Real-IP`, `X-Forwarded-For`, `Fastly-Client-IP`).
   */
  realIpHeader: string;
  /**
   * What the edge asks of the certificate the server shows it: `public` (the default when absent)
   * for one a public certificate authority issued, or OpsCrew's own where the edge was given its
   * authority; `any` when it encrypts the connection but does not check the certificate, so one
   * the server makes itself does (#607).
   */
  originCertificate?: "public" | "any";
}

/**
 * How a server proves a name of a zone at this DNS provider to a certificate authority (ACME
 * DNS-01), for the server's own certificate behind an edge that answers the HTTP check itself
 * (#607). It takes a token of its own, never the key OpsCrew provisions with: the token stays on
 * the server.
 */
export interface EdgeProviderAcmeDns01 {
  /** The environment variable the token is given in. */
  envVar: string;
  /** The whole token: letters, digits, `_`, `.`, `-` and `$` only. */
  tokenPattern: RegExp;
  /** Where the user creates it. */
  createUrl: string;
  /** What to create, in plain English, as a sentence after "Create" (`{zone}` is the zone). */
  create: string;
  /** What the token can do in the wrong hands, in plain English, as a sentence. */
  reach: string;
  /**
   * What the provider calls the token's optional limit to source addresses (`Allowed IPs`), when it
   * has one: a further server then needs a token that allows its address too.
   */
  addressLimit?: string;
  /** The API's address, without a trailing slash (`https://...`). */
  apiUrl: string;
  /** What precedes the token in the request's authentication header (`AccessKey: `). */
  authHeader: string;
  /**
   * POSIX `sh` lines, run under `set -eu`, that write (`$action` is `set`) or delete (`clear`) the
   * TXT record `$name` with `$value` in the zone `$zone` (its id: `$zone_id`). They call the API
   * with `call METHOD PATH [JSON]`, which leaves the answer in `$answer` and its HTTP status in
   * `$status`, and end with `refused` when the API said no. What `set` prints on standard output,
   * `clear` gets as `$CERTBOT_AUTH_OUTPUT`; nothing else may be printed.
   */
  script: string;
}

/** How an edge/DNS provider's API credentials are supplied. */
export interface EdgeProviderCredentials {
  /** The environment variables, in order (for example `["BUNNYNET_API_KEY"]`). */
  envVars: readonly string[];
  /** Where the user creates API tokens or keys. */
  createUrl: string;
}

/** Vendored Terraform module shipped by an edge provider package. */
export interface EdgeProviderTerraformModule {
  /** Folder name placed under `opscrew/infra/modules/<name>`. */
  name: string;
  /** Relative file path -> file content (`main.tf`, `variables.tf`, `outputs.tf`, `versions.tf`). */
  files: Readonly<Record<string, string>>;
}

/** Variable declaration contributed by an edge provider to the root Terraform module. */
export interface EdgeVariableSpec {
  name: string;
  type: string;
  description: string;
  default?: string;
}

/** Inputs passed from the root Terraform renderer to an edge provider's root contribution. */
export interface EdgeRootInput {
  /** Module name in `main.tf` (defaults to `"edge"`; `"dns"` when paired under a separate edge). */
  moduleName?: "dns" | "edge";
  appName: string;
  environmentName?: string;
  domain: string;
  zone?: string;
  www: boolean;
  proxied: boolean;
  manageDns: boolean;
  wafCustomRules: boolean;
  /**
   * True when the app is a WordPress site (detection's `wordpress` framework): the probe rule
   * leaves `/wp-admin` and `/wp-login.php` open, so its owner can sign in, and still blocks every
   * other probe path, `/xmlrpc.php` included. Absent or false: the rule blocks them all, and the
   * root contribution is what it was before this field existed.
   */
  wordpress?: boolean;
  /**
   * True when a WordPress site's `/xmlrpc.php` stays open behind the probe rule as well (the
   * plan's `security.wordpressXmlrpc`, for Jetpack and the WordPress mobile apps). Read only with
   * `wordpress`. Absent or false: the rule blocks it, and the root contribution is what it was
   * before this field existed.
   */
  wordpressXmlrpc?: boolean;
  /**
   * `root` when the probe rule blocks its paths only at the start of the request's path (the plan's
   * `security.probeRule`), for an app whose own paths hold a probe's name below the root. Never set
   * with `wordpress`. An edge whose rule matches only there already ignores it. Absent: the rule
   * matches as it did before this field existed, and the root contribution is the same.
   */
  probeRule?: "root";
  ipv4Expr: string;
  ipv6Expr: string;
  hasDomainVar: boolean;
  /** Provider-specific DNS zone id looked up by the connector before rendering. */
  dnsZoneId?: number;
  /**
   * When `moduleName` is `"dns"` and a separate edge provider sits in front (`dns.edge`),
   * Terraform expressions referencing `module.edge` for DNS routing and ACME TLS validation
   * records so DNS points at the edge instead of the origin server's IP.
   */
  edgeDns?: {
    cnameTargetExpr: string;
    ipv4TargetsExpr?: string;
    ipv6TargetsExpr?: string;
    tlsValidationRecordsExpr?: string;
  };
  /**
   * True when a separate `module "dns"` creates ACME DNS validation records that this edge
   * provider's TLS subscription validation resource must wait for (`depends_on = [module.dns]`).
   */
  dependsOnDnsModule?: boolean;
  /**
   * The hostnames the edge must not ask a certificate for yet, because they don't point at it.
   * Given when the domain's DNS records are written outside this root (OpsCrew Managed DNS, #599),
   * empty with none: the root then has no DNS module, so the edge leaves out what waits for one.
   * With the records in this root, given only to an edge with `certificateNeedsDns` and with such
   * hostnames (#607). Absent, the root contribution is what it was before this field existed.
   */
  certificateLater?: readonly string[];
}

/** Root Terraform module fragments contributed by an edge provider. */
export interface EdgeRootContribution {
  /** Module block lines for `main.tf`. */
  mainLines: string[];
  /** Root variable declarations for `variables.tf`. */
  variables: EdgeVariableSpec[];
  /** Output block lines for `outputs.tf`. */
  outputLines: string[];
  /** Non-secret entries for `terraform.tfvars.json`. */
  tfvars: Record<string, unknown>;
}

/** Root Terraform integration implemented by a non-Cloudflare edge/DNS provider. */
export interface EdgeProviderTerraformRoot {
  /** Terraform output name carrying the edge resource id for connector post-apply sync. */
  resourceIdOutput: string;
  /** Terraform output name carrying the backend name for `mtls-client-cert` post-apply sync. */
  backendNameOutput?: string;
  /**
   * Terraform module outputs exposed by an edge provider when paired with a separate DNS host
   * (`dns.provider !== dns.edge`), so `module "dns"` routes traffic to the edge and provisions
   * any ACME DNS validation records instead of pointing at the origin IP.
   */
  edgeDnsOutputs?: {
    cnameTarget: string;
    ipv4Targets?: string;
    ipv6Targets?: string;
    tlsValidationRecords?: string;
  };
  /**
   * True when the edge's apply asks for a hostname's certificate and fails while the hostname
   * doesn't point at the edge yet: the apply that creates it names it in
   * `EdgeRootInput.certificateLater`, and one after the DNS change turns the certificate on.
   */
  certificateNeedsDns?: boolean;
  render(input: EdgeRootInput): EdgeRootContribution;
}

/** Terraform / OpenTofu facts for an edge/DNS provider. */
export interface EdgeProviderTerraform {
  provider: ProviderRequirement;
  /** Comment placed above the provider block (for example `Token from the CLOUDFLARE_API_TOKEN environment variable.`). */
  credentialsComment: string;
  /** Terraform resource type of a DNS record when the provider hosts DNS. */
  dnsRecordResourceType?: string;
  /** Vendored edge/DNS Terraform module shipped by this provider package. */
  module?: EdgeProviderTerraformModule;
  /** Root Terraform contribution (`main.tf`, `variables.tf`, `outputs.tf`, `tfvars`). */
  root?: EdgeProviderTerraformRoot;
}

/** Planned Terraform resource shape inspected by an edge provider's SecOps plan policy. */
export interface EdgePlanResource {
  type: string;
  address: string;
  values: Readonly<Record<string, unknown>>;
}

/** SecOps plan policy result emitted by an edge provider. */
export interface EdgePlanPolicyResult {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  passed: boolean;
  detail: string;
  resource?: string;
}

/** Plan-hash-bound origin-header change planned by a `shared-header` edge provider connector. */
export interface EdgeOriginHeaderPlan {
  action: "create" | "update" | "noop";
  resourceId: string;
  headerName: string;
  existingId?: string;
  /** Short SHA-256 fingerprint of the desired token (never the plaintext secret). */
  tokenFingerprint: string;
  /** Plain-English summary shown before approval (contains no secret). */
  summary: string;
  /** SHA-256 hash binding approval to this exact resource, header, action, and token fingerprint. */
  hash: string;
}

/** Plan-hash-bound origin mTLS change planned by an `mtls-client-cert` edge provider connector. */
export interface EdgeOriginMtlsPlan {
  action: "configure" | "update" | "noop";
  serviceId: string;
  activeVersion: number;
  backendName: string;
  /** Short SHA-256 fingerprint of the public client certificate PEM (never the private key). */
  certFingerprint: string;
  /** Short SHA-256 fingerprint of the pinned origin CA certificate PEM, when configured. */
  caCertFingerprint?: string;
  /** Desired origin server address when reconciling backend address alongside mTLS. */
  originAddress?: string;
  /** Plain-English summary shown before approval (contains no private key). */
  summary: string;
  /** SHA-256 hash binding approval to this exact service, version, backend, and cert fingerprints. */
  hash: string;
}

/** Redactor hook passed to edge provider connectors so secrets never leak into errors or logs. */
export interface EdgeRedactorLike {
  addLiteral(value: string, label: string): void;
  redact(text: string): string;
}

/** Typed API connector hooks for an edge/DNS provider (never called from Terraform). */
export interface EdgeProviderConnector {
  verifyCredentials(input: {
    apiKey: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<CredentialCheck>;
  getIpRanges?(input: {
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<{ ipv4: string[]; ipv6: string[] }>;
  lookupDnsZone?(input: {
    apiKey: string;
    domain: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<{ id: number; domain: string } | undefined>;
  planOriginHeader?(input: {
    apiKey: string;
    resourceId: string;
    headerName: string;
    token: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<EdgeOriginHeaderPlan>;
  applyOriginHeader?(input: {
    apiKey: string;
    plan: EdgeOriginHeaderPlan;
    token: string;
    approvedHash: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<{ applied: boolean }>;
  planOriginMtls?(input: {
    apiKey: string;
    serviceId: string;
    backendName: string;
    clientCertPem: string;
    clientKeyPem: string;
    /** Optional PEM CA certificate pinned as `ssl_ca_cert` so the edge trusts OpsCrew's origin cert. */
    originCaCertPem?: string;
    /** Optional origin server address reconciled alongside mTLS (because Terraform ignores backend drift). */
    originAddress?: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<EdgeOriginMtlsPlan>;
  applyOriginMtls?(input: {
    apiKey: string;
    plan: EdgeOriginMtlsPlan;
    clientCertPem: string;
    clientKeyPem: string;
    /** Optional PEM CA certificate pinned as `ssl_ca_cert` so the edge trusts OpsCrew's origin cert. */
    originCaCertPem?: string;
    /** Optional origin server address reconciled alongside mTLS. */
    originAddress?: string;
    approvedHash: string;
    fetch?: FetchLike;
    redactor?: EdgeRedactorLike;
  }): Promise<{ applied: boolean; activatedVersion?: number }>;
}

/** Plain-English wording per OpsCrew surface. */
export interface EdgeProviderTexts {
  secops: {
    /** Label used in TLS/edge scan reports (for example `Cloudflare's edge`). */
    edgeLabel: string;
    /** Remediation hint for edge TLS findings. */
    edgeTlsHint: string;
  };
}

/** Everything OpsCrew reads about a single DNS and/or edge proxy provider (ADR 0038). */
export interface EdgeProviderDefinition {
  contractVersion: typeof EDGE_PROVIDER_CONTRACT_VERSION;
  id: string;
  displayName: string;
  capabilities: EdgeProviderCapabilities;
  credentials: EdgeProviderCredentials;
  terraform: EdgeProviderTerraform;
  secops?: {
    checkPlan(resources: readonly EdgePlanResource[]): EdgePlanPolicyResult[];
  };
  connector?: EdgeProviderConnector;
  /** ACME DNS-01 in a zone this provider hosts; absent when it hosts none or offers no way. */
  acmeDns01?: EdgeProviderAcmeDns01;
  texts: EdgeProviderTexts;
}
