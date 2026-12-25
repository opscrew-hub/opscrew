import { edgeProvider } from "@opscrew/edge-providers";
import { activeEdgeProvider, type DeployPlan, type WebPortsOpenTo } from "@opscrew/plan-schema";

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

/**
 * The hostnames that the edge in front of OpsCrew Managed DNS must not ask a certificate for yet,
 * because they don't point at it (`EdgeProviderTerraformRoot.certificateNeedsDns`): those that
 * `deployment.edgeNames` doesn't list for this edge. Empty for an edge without that need.
 */
export function certificateLaterHosts(plan: Pick<DeployPlan, "dns" | "deployment">): string[] {
  const { domain, edge, www } = plan.dns;
  if (!usesDnssrvEdge(plan) || domain === undefined || edge === undefined) return [];
  if (edgeProvider(edge).terraform.root?.certificateNeedsDns !== true) return [];
  const { edgeNames } = plan.deployment;
  // A deployment that was destroyed took its edge along: a new one starts without certificates.
  const recorded = plan.deployment.destroyedAt === undefined && edgeNames?.edge === edge;
  const pointed = recorded ? edgeNames.hostnames : [];
  return [domain, ...(www ? [`www.${domain}`] : [])].filter((host) => !pointed.includes(host));
}

/**
 * True when the app's server gets its own certificate by DNS-01 through OpsCrew Managed DNS (#599):
 * its edge proves itself with a secret header and answers Let's Encrypt's HTTP challenge itself, so
 * the server's proxy could never get one. A host plan installs it and renews it on the server.
 */
export function usesDnssrvOriginCertificate(
  plan: Pick<DeployPlan, "dns" | "environment">,
): boolean {
  if (!usesDnssrvEdge(plan) || plan.environment?.previews !== undefined) return false;
  return (
    plan.dns.edge !== undefined &&
    edgeProvider(plan.dns.edge).capabilities.originAuth === "shared-header"
  );
}

/**
 * The folder of that certificate in the server's `/srv/edge/tls`, apart from the app's own, which
 * every deploy replaces.
 */
export function dnssrvOriginFolder(app: string): string {
  return `.dns01-${app}`;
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
