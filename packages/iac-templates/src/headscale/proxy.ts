import type { DeployPlan, HeadscaleSettings } from "@opscrew/plan-schema";
import { type AddonProxyFile, renderAddonProxySite } from "../edge/addon-proxy";
import type { SiteContext } from "../runtime";
import { HEADSCALE_EDGE_ALIAS, HEADSCALE_UPSTREAM } from "./compose";

/** Site file name stem in `/srv/edge/sites/` for self-hosted Headscale. */
export const HEADSCALE_SITE_NAME = HEADSCALE_EDGE_ALIAS;

/** Maximum HTTP body size (in MB) allowed for Headscale control plane API requests. */
export const HEADSCALE_MAX_BODY_MB = 16;

export type HeadscaleProxyFile = AddonProxyFile;

/**
 * Renders the reverse proxy site file(s) for self-hosted Headscale under `/srv/edge/sites/`,
 * matching the server's chosen edge proxy (`caddy`, `nginx`, or `openlitespeed`). Routes
 * `headscale.hostname` to `opscrew-headscale:8080` over `opscrew-edge` with HTTPS, HSTS,
 * baseline security headers, and HTTP Upgrade / WebSocket support for Tailscale's control plane.
 */
export function renderHeadscaleProxySite(
  plan: DeployPlan,
  headscale: HeadscaleSettings,
  ctx: Pick<SiteContext, "acmeEmail" | "cloudflareRanges"> = {},
): HeadscaleProxyFile[] {
  return renderAddonProxySite({
    plan,
    name: HEADSCALE_SITE_NAME,
    label: "self-hosted Headscale",
    hostname: headscale.hostname,
    upstream: HEADSCALE_UPSTREAM,
    maxBodyMb: HEADSCALE_MAX_BODY_MB,
    ctx,
  });
}
