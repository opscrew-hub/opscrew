import { edgeProvider } from "@opscrew/edge-providers";
import {
  activeEdgeProvider,
  type DeployPlan,
  type EdgeProviderId,
  type WebPortsOpenTo,
} from "@opscrew/plan-schema";

/** True when the plan's DNS is a domain on Cloudflare. */
export function usesCloudflare(plan: DeployPlan): boolean {
  return plan.dns.provider === "cloudflare" && plan.dns.domain !== undefined;
}

/**
 * The non-Cloudflare edge/DNS provider id used by `plan`'s Terraform root (`dns.edge` if set,
 * otherwise `dns.provider` when it is not `"cloudflare"` or `"none"` and a domain is set).
 */
export function thirdPartyEdgeId(plan: DeployPlan): string | undefined {
  if (plan.dns.domain === undefined) return undefined;
  if (plan.dns.edge !== undefined) return plan.dns.edge;
  if (
    plan.dns.provider !== "cloudflare" &&
    plan.dns.provider !== "dnssrv" &&
    plan.dns.provider !== "none"
  ) {
    return plan.dns.provider;
  }
  return undefined;
}

/**
 * True when an edge stands in front of a domain in OpsCrew Managed DNS (#599): the domain's records
 * are written after the infrastructure apply and point at the edge, not at the server.
 */
export function usesDnssrvEdge(plan: Pick<DeployPlan, "dns">): boolean {
  return (
    plan.dns.provider === "dnssrv" && plan.dns.edge !== undefined && plan.dns.domain !== undefined
  );
}

/** The third-party edge that proxies the plan's domain, wherever its DNS is. */
export function proxyingEdge({ dns }: Pick<DeployPlan, "dns">): EdgeProviderId | undefined {
  if (dns.domain === undefined || !dns.proxied) return undefined;
  if (dns.edge !== undefined) return dns.edge;
  const { provider } = dns;
  return provider === "cloudflare" || provider === "dnssrv" || provider === "none"
    ? undefined
    : provider;
}

/** True when the edge in front of the domain issues a certificate only for a name that points at it. */
export function edgeCertificateNeedsDns(plan: Pick<DeployPlan, "dns">): boolean {
  const edge = proxyingEdge(plan);
  return edge !== undefined && edgeProvider(edge).terraform.root?.certificateNeedsDns === true;
}

/**
 * The hostnames that the edge must not ask a certificate for yet, because they don't point at it
 * (`EdgeProviderTerraformRoot.certificateNeedsDns`): those that `deployment.edgeNames` doesn't
 * list for this edge. Empty for an edge without that need, and for an app deployed before OpsCrew
 * recorded this (#607), whose infrastructure asked for them at once.
 */
export function certificateLaterHosts(plan: Pick<DeployPlan, "dns" | "deployment">): string[] {
  const { domain, www } = plan.dns;
  const edge = proxyingEdge(plan);
  if (domain === undefined || !edgeCertificateNeedsDns(plan)) return [];
  const { edgeNames, destroyedAt, lastApplyAt } = plan.deployment;
  // A deployment that was destroyed took its edge along: a new one starts without certificates.
  const running = destroyedAt === undefined;
  if (running && lastApplyAt !== undefined && edgeNames === undefined && !usesDnssrvEdge(plan)) {
    return [];
  }
  const pointed =
    running && edgeNames !== undefined && edgeNames.edge === edge ? edgeNames.hostnames : [];
  return [domain, ...(www ? [`www.${domain}`] : [])].filter((host) => !pointed.includes(host));
}

/**
 * The edge that proves itself to the server with a secret header and answers Let's Encrypt's HTTP
 * challenge itself, so the server's proxy could never get a certificate that way.
 */
function headerEdge(plan: Pick<DeployPlan, "dns" | "environment">) {
  if (plan.environment?.previews !== undefined) return undefined;
  const id = proxyingEdge(plan);
  const edge = id === undefined ? undefined : edgeProvider(id);
  return edge?.capabilities.originAuth === "shared-header" ? edge : undefined;
}

/**
 * True when the app's server gets its own public certificate by DNS-01 (#599, #607): its edge
 * checks the certificate and answers the HTTP challenge itself, and the domain's DNS is OpsCrew
 * Managed DNS or a provider with a way to write the challenge (`EdgeProviderDefinition.acmeDns01`).
 * A host plan installs it and renews it on the server.
 */
export function usesDns01OriginCertificate(plan: Pick<DeployPlan, "dns" | "environment">): boolean {
  const edge = headerEdge(plan);
  if (edge === undefined || edge.capabilities.originCertificate === "any") return false;
  const { provider } = plan.dns;
  if (provider === "dnssrv") return true;
  return provider !== "none" && edgeProvider(provider).acmeDns01 !== undefined;
}

/**
 * True when the server makes its own certificate, signed by itself (#607): its edge encrypts the
 * connection and doesn't check the certificate, and a public one can't be got over HTTP behind it.
 */
export function usesSelfSignedOriginCertificate(
  plan: Pick<DeployPlan, "dns" | "environment">,
): boolean {
  return headerEdge(plan)?.capabilities.originCertificate === "any";
}

/**
 * True when nothing can give the server the public certificate its edge asks for (#607): the edge
 * answers the HTTP challenge, and OpsCrew can't write the domain's DNS (`dns.provider: none`).
 */
export function lacksOriginCertificate(plan: Pick<DeployPlan, "dns" | "environment">): boolean {
  return (
    headerEdge(plan) !== undefined &&
    !usesDns01OriginCertificate(plan) &&
    !usesSelfSignedOriginCertificate(plan)
  );
}

/**
 * The folder in the server's `/srv/edge/tls` of the certificate that a header edge's origin serves
 * for every hostname, apart from the app's own folder, which every deploy replaces: `.dns01-<app>`
 * for the DNS-01 one, `.self-<app>` for the server's own. Undefined for every other app.
 */
export function originCertificateFolder(
  plan: Pick<DeployPlan, "app" | "dns" | "environment">,
): string | undefined {
  if (usesDns01OriginCertificate(plan)) return `.dns01-${plan.app.name}`;
  return usesSelfSignedOriginCertificate(plan) ? `.self-${plan.app.name}` : undefined;
}

/**
 * True when the server's web ports serve other apps' websites behind Cloudflare's proxy, as this
 * app has none (`target.sharedWeb: cloudflare`, spec 108).
 */
export function sharesWebFromCloudflare(plan: Pick<DeployPlan, "target">): boolean {
  return "sharedWeb" in plan.target && plan.target.sharedWeb === "cloudflare";
}

/**
 * True when web traffic may reach the server only through Cloudflare: a proxied Cloudflare domain
 * (with no separate `dns.edge`), or a preview environment's proxied wildcard, with
 * `security.httpAllowedFrom: edge`; or the other apps' websites there are behind it
 * ({@link sharesWebFromCloudflare}).
 */
export function webOnlyFromCloudflare(plan: DeployPlan): boolean {
  if (sharesWebFromCloudflare(plan)) return true;
  return activeEdgeProvider(plan) === "cloudflare" && plan.security.httpAllowedFrom === "edge";
}

/**
 * True when the active edge provider publishes compact CIDRs that fit cloud firewalls
 * (`originIpFiltering: "compact-cidrs"` with `security.httpAllowedFrom: edge`). False for
 * `dynamic-ips` providers such as Bunny.net, where the firewall leaves ports 80/443 open and the
 * shared header is the gate.
 */
export function usesCompactEdgeCidrs(plan: DeployPlan): boolean {
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined || plan.security.httpAllowedFrom !== "edge") return false;
  return edgeProvider(edgeId).capabilities.originIpFiltering === "compact-cidrs";
}

/**
 * Whom the firewall `plan` renders lets reach ports 80 and 443 (`httpAllowedCidrs`): everyone, or
 * only the addresses of the edge provider named (spec 108).
 */
export function webPortsOpenTo(plan: DeployPlan): WebPortsOpenTo {
  if (sharesWebFromCloudflare(plan)) return "cloudflare";
  const edge = activeEdgeProvider(plan);
  return edge !== undefined && usesCompactEdgeCidrs(plan) ? edge : "any";
}

/**
 * True when the active edge provider uses compact CIDRs and proxies traffic to the server
 * (regardless of `security.httpAllowedFrom`, so proxied Cloudflare apps with `httpAllowedFrom: any`
 * still trust Cloudflare's real-IP header).
 */
export function trustsCompactEdgeRealIp(plan: DeployPlan): boolean {
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined) return false;
  return edgeProvider(edgeId).capabilities.originIpFiltering === "compact-cidrs";
}

/**
 * True when the active edge provider authenticates origin requests with a shared secret header
 * (`originAuth: "shared-header"`), verified by the server's reverse proxy before `kamal-proxy`.
 */
export function usesSharedOriginHeader(plan: DeployPlan): boolean {
  if (
    plan.target.provider === "aws" &&
    plan.target.compute === "ec2-compose" &&
    plan.target.components.edge?.service === "cloudfront-acm"
  ) {
    return true;
  }
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined || plan.security.httpAllowedFrom !== "edge") return false;
  return edgeProvider(edgeId).capabilities.originAuth === "shared-header";
}

/**
 * True when the active edge provider authenticates origin requests with a per-app mTLS client
 * certificate (`originAuth: "mtls-client-cert"`, for example Fastly), reusing `pull.pem` and
 * `OPSCREW_ORIGIN_TLS` on the server proxy.
 */
export function usesOriginMtls(plan: DeployPlan): boolean {
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined || plan.security.httpAllowedFrom !== "edge") return false;
  return edgeProvider(edgeId).capabilities.originAuth === "mtls-client-cert";
}
