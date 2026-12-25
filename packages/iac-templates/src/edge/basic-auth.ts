/**
 * Shared HTTP Basic Auth metadata and server-side snippet helpers for OpsCrew's reverse proxies
 * (Caddy, nginx, OpenLiteSpeed; feature 055).
 *
 * Security invariants (Constitution IV):
 * - Password hashes NEVER appear in `plan.yaml`, committed site configs, or Portainer stack YAML.
 * - On servers, the bcrypt htpasswd entry (`<username>:<bcrypt-hash>`) lives in deploy secret
 *   `OPSCREW_BASIC_AUTH` (and encrypted `secrets.sops.json`). At deploy, the workflow writes a
 *   `0600` file under `/srv/edge/tls/<app>/` (`basic-auth.caddy` for Caddy, `basic-auth.htpasswd`
 *   for nginx and OpenLiteSpeed), swapped in under the edge lock and restored on reload failure.
 * - On Portainer, `OPSCREW_BASIC_AUTH` lives in the stack's environment variables in Portainer
 *   and is written to Caddy's tmpfs before Caddy starts.
 * - Only the app's exact `healthPath` (validated against `^/[A-Za-z0-9._~/-]*$`) is left open so
 *   deploy and uptime probes pass without credentials.
 */
import { isBcryptHash, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, requireWebProcess } from "@opscrew/plan-schema";
import { caddyNotClosed } from "./closed";
import type { EdgeProxy } from "./index";

/** File name inside `/srv/edge/tls/<app>/` for each reverse proxy. */
export const BASIC_AUTH_FILE: Record<EdgeProxy, string> = {
  caddy: "basic-auth.caddy",
  nginx: "basic-auth.htpasswd",
  openlitespeed: "basic-auth.htpasswd",
};

/** HTTP Basic Auth metadata passed to a site renderer (never carries a password hash). */
export interface BasicAuthSite {
  realm: string;
  /** App health check route left unauthenticated (leading `/`). */
  healthPath: string;
  /** Container path to the `0600` file imported or referenced by the site config. */
  file: string;
}

const BASIC_AUTH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * POSIX ERE matching `<username>:<bcrypt-hash>` with strict username characters and exact 60-char
 * `$2[aby]$NN$<53 base64-bcrypt chars>` shape (no spaces, braces, or extra tokens).
 */
export const BASIC_AUTH_ENTRY_ERE =
  "^[A-Za-z0-9._-]{1,64}:\\$2[aby]\\$[0-9]{2}\\$[./A-Za-z0-9]{53}$";

/** Path to the Basic Auth file inside the proxy container. */
export function basicAuthContainerPath(proxy: EdgeProxy, app: string): string {
  if (proxy === "openlitespeed") {
    return `/usr/local/lsws/conf/auth/${app}.htpasswd`;
  }
  const dir = proxy === "caddy" ? `/etc/caddy/tls/${app}` : `/etc/nginx/tls/${app}`;
  return `${dir}/${BASIC_AUTH_FILE[proxy]}`;
}

/** Extracts {@link BasicAuthSite} for `proxy` from `plan`, or `undefined` when Basic Auth is off. */
export function basicAuthSiteFor(
  plan: Pick<DeployPlan, "app" | "security">,
  proxy: EdgeProxy = "caddy",
  appName = plan.app.name,
): BasicAuthSite | undefined {
  const auth = plan.security.basicAuth;
  if (auth === undefined) return undefined;
  const rawHealth = requireWebProcess(plan, "HTTP Basic Auth").healthPath;
  return {
    realm: auth.realm,
    healthPath: rawHealth.startsWith("/") ? rawHealth : `/${rawHealth}`,
    file: basicAuthContainerPath(proxy, appName),
  };
}

/** Single source of truth for the Caddy `basic_auth` snippet format string (with `%s %s` or concrete values). */
function renderCaddyBasicAuth(
  site: Pick<BasicAuthSite, "realm" | "healthPath">,
  userToken: string,
  hashToken: string,
  extraExemptPaths: readonly string[] = [],
  closedApp?: string,
): string {
  const exempt = [site.healthPath, ...extraExemptPaths].join(" ");
  return [
    "@opscrew_basic_auth {",
    `\tnot path ${exempt}`,
    ...(closedApp === undefined ? [] : caddyNotClosed(closedApp)),
    "}",
    `basic_auth @opscrew_basic_auth bcrypt "${site.realm}" {`,
    `\t${userToken} ${hashToken}`,
    "}",
    "",
  ].join("\n");
}

/**
 * POSIX shell check verifying `$_ba_user:$_ba_hash` matches {@link BASIC_AUTH_ENTRY_ERE} (valid
 * username + full 60-character `$2[aby]$NN$<53 chars>` bcrypt hash, no spaces or braces).
 */
export function basicAuthShellCheck(failCmd: string): string {
  return `printf '%s\\n' "$_ba_user:$_ba_hash" | grep -Eq '${BASIC_AUTH_ENTRY_ERE}' || { ${failCmd}; }`;
}

/**
 * POSIX shell `printf` command rendering the server-side Basic Auth file for `proxy` from
 * `$_ba_user` and `$_ba_hash` (shared by GitHub Actions, GitLab/pipeline-shell, and Portainer). With
 * `closedApp`, Caddy asks for no password while that app is closed: its page comes instead (107).
 */
export function basicAuthShellRender(
  proxy: EdgeProxy,
  site: Pick<BasicAuthSite, "realm" | "healthPath">,
  extraExemptPaths: readonly string[] = [],
  closedApp?: string,
): string {
  if (proxy === "caddy") {
    const escaped = renderCaddyBasicAuth(site, "%s", "%s", extraExemptPaths, closedApp)
      .replaceAll("\t", "\\t")
      .replaceAll("\n", "\\n");
    return `printf '${escaped}' "$_ba_user" "$_ba_hash"`;
  }
  return `printf '%s:%s\\n' "$_ba_user" "$_ba_hash"`;
}

/**
 * Validates `<username>:<bcrypt-hash>` (`OPSCREW_BASIC_AUTH` secret value) and renders the `0600`
 * server-side file content for `proxy` (a Caddy `basic_auth` snippet or an htpasswd line).
 */
export function basicAuthSnippet(
  proxy: EdgeProxy,
  site: Pick<BasicAuthSite, "realm" | "healthPath">,
  htpasswdLine: string,
  extraExemptPaths: readonly string[] = [],
): string {
  const trimmed = htpasswdLine.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_BASIC_AUTH must be formatted as <username>:<bcrypt-hash>.",
    );
  }
  const user = trimmed.slice(0, colon);
  const hash = trimmed.slice(colon + 1);
  if (!BASIC_AUTH_USER_RE.test(user)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid HTTP Basic Auth username "${user}".`);
  }
  if (!isBcryptHash(hash)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_BASIC_AUTH must contain a bcrypt password hash ($2a$, $2b$, or $2y$, cost >= 10).",
    );
  }
  if (proxy === "caddy") {
    return renderCaddyBasicAuth(site, user, hash, extraExemptPaths);
  }
  return `${user}:${hash}\n`;
}
