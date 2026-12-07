import type { DeployPlan, GiteaSettings } from "@opscrew/plan-schema";
import { type AddonProxyFile, renderAddonProxySite } from "../edge/addon-proxy";
import type { SiteContext } from "../runtime";
import { GITEA_EDGE_ALIAS, GITEA_UPSTREAM } from "./compose";

/** Site file name stem in `/srv/edge/sites/` for self-hosted Gitea. */
export const GITEA_SITE_NAME = GITEA_EDGE_ALIAS;

/** Maximum HTTP body size (in MB) allowed for Git pushes & LFS uploads over HTTPS. */
export const GITEA_MAX_BODY_MB = 512;

export type GiteaProxyFile = AddonProxyFile;

/**
 * Renders the reverse proxy site file(s) for self-hosted Gitea under `/srv/edge/sites/`, matching
 * the server's chosen edge proxy (`caddy`, `nginx`, or `openlitespeed`). Routes `gitea.hostname`
 * to `opscrew-gitea:3000` over `opscrew-edge` with HTTPS, HSTS, baseline security headers, and
 * WebSocket / large Git push support.
 */
export function renderGiteaProxySite(
  plan: DeployPlan,
  gitea: GiteaSettings,
  ctx: Pick<SiteContext, "acmeEmail" | "cloudflareRanges"> = {},
): GiteaProxyFile[] {
  return renderAddonProxySite({
    plan,
    name: GITEA_SITE_NAME,
    label: "self-hosted Gitea",
    hostname: gitea.hostname,
    upstream: GITEA_UPSTREAM,
    maxBodyMb: GITEA_MAX_BODY_MB,
    ctx,
  });
}
