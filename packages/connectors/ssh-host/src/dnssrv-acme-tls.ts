// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell and systemd unit templates, not JavaScript templates.
/**
 * Root-owned wildcard Let's Encrypt TLS issuance and renewal via OpsCrew Managed DNS ACME DNS-01
 * (`dns.provider: "dnssrv"` preview environments, ADR 0026 2026-12-06 amendment, #203).
 *
 * Security invariants (Constitution I & IV):
 * - The host-scoped `OPSCREW_DNSSRV_ACME_TOKEN` (`dnssrv_acme_*`, bound strictly to
 *   `_acme-challenge.<previews.domain>`) arrives ONLY on stdin at apply time, is verified against
 *   its SHA-256 hash in the approved plan, and is stored strictly in root-owned `0600`
 *   `/etc/opscrew/dnssrv-acme.env` inside `0750` `/etc/opscrew`.
 * - Neither `deploy`, `opscrew-preview`, GitHub Actions, nor any preview container can read the
 *   token or modify the root-owned `/usr/local/lib/opscrew/opscrew-acme-dns01` hook script.
 * - Renewal runs as root via `opscrew-dnssrv-tls@<app>.timer` and publishes only the resulting
 *   wildcard certificate (`origin.pem`, `0644`) and key (`origin.key`, `0600`, `deploy:deploy`)
 *   into `/srv/edge/tls/<app>/`.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { EDGE_DIR } from "./constants";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  HostnameSchema,
  type HostPlan,
  type HostStep,
} from "./types";

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const EmailSchema = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
const DnssrvUrlSchema = z.string().regex(/^https:\/\/[A-Za-z0-9.:/_~%-]+$/, {
  message: "must be an https:// URL with safe characters",
});

export const DNSSRV_TLS_SCRIPT_VERSION = 1;
export const DNSSRV_ACME_ENV_DIR = "/etc/opscrew";
export const DNSSRV_ACME_ENV_FILE = "/etc/opscrew/dnssrv-acme.env";
export const DNSSRV_ACME_HOOK_SCRIPT = "/usr/local/lib/opscrew/opscrew-acme-dns01";
export const DNSSRV_TLS_SCRIPT = "/usr/local/lib/opscrew/opscrew-dnssrv-tls.sh";
export const DNSSRV_TLS_SERVICE_UNIT = "/etc/systemd/system/opscrew-dnssrv-tls@.service";
export const DNSSRV_TLS_TIMER_UNIT = "/etc/systemd/system/opscrew-dnssrv-tls@.timer";

export function dnssrvTlsService(app: string): string {
  return `opscrew-dnssrv-tls@${app}.service`;
}

export function dnssrvTlsTimer(app: string): string {
  return `opscrew-dnssrv-tls@${app}.timer`;
}

export function dnssrvTlsDropInDir(app: string): string {
  return `/etc/systemd/system/${dnssrvTlsService(app)}.d`;
}

export function dnssrvTlsDropInPath(app: string): string {
  return `${dnssrvTlsDropInDir(app)}/config.conf`;
}

export const DNSSRV_TLS_SERVICE_TEXT = `# ${DNSSRV_TLS_SERVICE_UNIT}
# Managed by OpsCrew: wildcard Let's Encrypt TLS via OpsCrew Managed DNS ACME DNS-01 (#203).
[Unit]
Description=OpsCrew Managed DNS wildcard TLS renewal for %i
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=root
Group=root
Environment=OPSCREW_APP=%i
ExecStart=${DNSSRV_TLS_SCRIPT}
`;

export const DNSSRV_TLS_TIMER_TEXT = `# ${DNSSRV_TLS_TIMER_UNIT}
# Managed by OpsCrew: daily wildcard TLS renewal check for %i (#203).
[Unit]
Description=Daily OpsCrew Managed DNS wildcard TLS renewal for %i

[Timer]
OnCalendar=daily
RandomizedDelaySec=1800
Persistent=true
Unit=opscrew-dnssrv-tls@%i.service

[Install]
WantedBy=timers.target
`;

export function dnssrvTlsDropInText(options: {
  app: string;
  domain: string;
  acmeEmail?: string | undefined;
}): string {
  return [
    `# ${dnssrvTlsDropInPath(options.app)}`,
    `# Managed by OpsCrew: wildcard domain configuration for ${options.app} (#203).`,
    "[Service]",
    `Environment=OPSCREW_WILDCARD_DOMAIN=${options.domain}`,
    ...(options.acmeEmail !== undefined
      ? [`Environment=OPSCREW_ACME_EMAIL=${options.acmeEmail}`]
      : []),
    "",
  ].join("\n");
}

/**
 * Readable POSIX `sh` script run as root (`# opscrew-dnssrv-tls version 1`) to obtain or renew
 * the wildcard Let's Encrypt certificate `*.<domain>` via `opscrew-acme-dns01` and publish
 * `origin.pem` (`0644`) + `origin.key` (`0600`, `deploy:deploy`) to `/srv/edge/tls/<app>/`.
 */
export function renderDnssrvTlsScript(): string {
  return `#!/bin/sh
# opscrew-dnssrv-tls version ${DNSSRV_TLS_SCRIPT_VERSION}
# Managed by OpsCrew: obtains and renews a wildcard Let's Encrypt certificate via OpsCrew Managed
# DNS ACME DNS-01 and installs origin.pem / origin.key for the shared edge (ADR 0026, #203).
# Runs as root only; OPSCREW_DNSSRV_ACME_TOKEN stays in ${DNSSRV_ACME_ENV_FILE} (root:root, 0600).
set -eu
LC_ALL=C
export LC_ALL

APP="\${OPSCREW_APP:-}"
DOMAIN="\${OPSCREW_WILDCARD_DOMAIN:-}"
ACME_EMAIL="\${OPSCREW_ACME_EMAIL:-}"
ENV_FILE="\${OPSCREW_DNSSRV_ACME_ENV:-${DNSSRV_ACME_ENV_FILE}}"
HOOK="\${OPSCREW_ACME_HOOK:-${DNSSRV_ACME_HOOK_SCRIPT}}"
EDGE_DIR="\${OPSCREW_EDGE_DIR:-${EDGE_DIR}}"
LE_LIVE="\${OPSCREW_LE_LIVE_DIR:-/etc/letsencrypt/live}"

fail() {
  echo "opscrew-dnssrv-tls: $*" >&2
  exit 1
}

case "$APP" in ''|-*|*[!a-z0-9-]*) fail "invalid OPSCREW_APP" ;; esac
case "$DOMAIN" in ''|.*|*.|-*|*-|*..*|*[!a-z0-9.-]*) fail "invalid OPSCREW_WILDCARD_DOMAIN" ;; esac

[ ! -L "$ENV_FILE" ] && [ -f "$ENV_FILE" ] || fail "$ENV_FILE is missing or a symbolic link."
[ ! -L "$HOOK" ] && [ -x "$HOOK" ] || fail "$HOOK is missing or not executable."
command -v certbot >/dev/null 2>&1 || fail "certbot is required on the preview server."

CERT_NAME="\${APP}-wildcard"
export OPSCREW_DNSSRV_ACME_ENV="$ENV_FILE"

if [ -n "$ACME_EMAIL" ]; then
  certbot certonly --non-interactive --agree-tos --keep-until-expiring \\
    --email "$ACME_EMAIL" \\
    --manual --preferred-challenges dns \\
    --manual-auth-hook "$HOOK" \\
    --manual-cleanup-hook "$HOOK" \\
    --cert-name "$CERT_NAME" \\
    -d "*.$DOMAIN"
else
  certbot certonly --non-interactive --agree-tos --keep-until-expiring \\
    --register-unsafely-without-email \\
    --manual --preferred-challenges dns \\
    --manual-auth-hook "$HOOK" \\
    --manual-cleanup-hook "$HOOK" \\
    --cert-name "$CERT_NAME" \\
    -d "*.$DOMAIN"
fi

FULLCHAIN="$LE_LIVE/$CERT_NAME/fullchain.pem"
PRIVKEY="$LE_LIVE/$CERT_NAME/privkey.pem"
[ -s "$FULLCHAIN" ] || fail "Wildcard certificate $FULLCHAIN was not written by certbot."
[ -s "$PRIVKEY" ] || fail "Wildcard private key $PRIVKEY was not written by certbot."

TLS_DIR="$EDGE_DIR/tls/$APP"
[ ! -L "$EDGE_DIR" ] || fail "$EDGE_DIR is a symbolic link."
[ ! -L "$EDGE_DIR/tls" ] || fail "$EDGE_DIR/tls is a symbolic link."
[ ! -L "$TLS_DIR" ] || fail "$TLS_DIR is a symbolic link."

mkdir -p "$EDGE_DIR/tls" "$TLS_DIR"
chmod 0755 "$EDGE_DIR" "$EDGE_DIR/tls"
chmod 0700 "$TLS_DIR"

TMP_CERT=$(mktemp "$TLS_DIR/.origin.pem.XXXXXX")
TMP_KEY=$(mktemp "$TLS_DIR/.origin.key.XXXXXX")
trap 'rm -f "$TMP_CERT" "$TMP_KEY"' EXIT

cp -L "$FULLCHAIN" "$TMP_CERT"
cp -L "$PRIVKEY" "$TMP_KEY"
chmod 0644 "$TMP_CERT"
chmod 0600 "$TMP_KEY"
if id deploy >/dev/null 2>&1; then
  chown deploy:deploy "$TLS_DIR" "$TMP_CERT" "$TMP_KEY"
fi
mv -f "$TMP_CERT" "$TLS_DIR/origin.pem"
mv -f "$TMP_KEY" "$TLS_DIR/origin.key"

# Reload the shared edge proxy if Caddy is running (best-effort; first provision starts edge on first preview).
if command -v docker >/dev/null 2>&1; then
  CADDY_CID=$(docker ps --filter "label=com.docker.compose.project=opscrew-edge" --filter "label=com.docker.compose.service=caddy" -q 2>/dev/null | head -n 1 || true)
  if [ -n "$CADDY_CID" ]; then
    docker exec "$CADDY_CID" caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
  fi
fi
`;
}

export function dnssrvTlsFileHashes() {
  return {
    tlsScript: sha256Hex(renderDnssrvTlsScript()),
    service: sha256Hex(DNSSRV_TLS_SERVICE_TEXT),
    timer: sha256Hex(DNSSRV_TLS_TIMER_TEXT),
  };
}

export const DnssrvAcmeTlsInstallParamsSchema = z.strictObject({
  app: AppNameSchema,
  domain: HostnameSchema,
  dnssrvUrl: DnssrvUrlSchema,
  acmeEmail: EmailSchema.optional(),
  tokenSha256: Sha256Schema,
  hookSha256: Sha256Schema,
  hookB64: z.string().min(1),
  tlsScriptVersion: z.number().int().positive(),
  tlsScriptSha256: Sha256Schema,
  serviceSha256: Sha256Schema,
  timerSha256: Sha256Schema,
  dropInSha256: Sha256Schema,
});

export const DnssrvAcmeTlsRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  app: AppNameSchema,
  shared: z.boolean(),
});

export type PlanDnssrvAcmeTlsOptions =
  | {
      app: string;
      domain: string;
      dnssrvUrl: string;
      acmeEmail?: string | undefined;
      tokenSha256: string;
      hookScript: string;
      remove?: false | undefined;
    }
  | {
      app: string;
      remove: true;
      shared?: boolean | undefined;
    };

/**
 * Builds a standalone hash-bindable {@link HostPlan} installing or removing the root-owned
 * OpsCrew Managed DNS ACME DNS-01 wildcard TLS setup on a preview server (#203).
 */
export function planDnssrvAcmeTls(options: PlanDnssrvAcmeTlsOptions): HostPlan {
  AppNameSchema.parse(options.app);
  if (options.remove === true) {
    const step: HostStep = {
      id: "dnssrv-acme-tls",
      title: `Remove OpsCrew Managed DNS wildcard TLS renewal and ACME token for "${options.app}"`,
      scope: "app",
      state: "change",
      reason:
        "Removes the wildcard TLS renewal timer, root-only ACME token file (/etc/opscrew/dnssrv-acme.env), and wildcard certificate.",
      params: {
        remove: true,
        app: options.app,
        shared: options.shared !== false,
      },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
    };
  }

  HostnameSchema.parse(options.domain);
  DnssrvUrlSchema.parse(options.dnssrvUrl);
  Sha256Schema.parse(options.tokenSha256);
  const hashes = dnssrvTlsFileHashes();
  const hookSha256 = sha256Hex(options.hookScript);
  const dropInText = dnssrvTlsDropInText({
    app: options.app,
    domain: options.domain,
    acmeEmail: options.acmeEmail,
  });
  const dropInSha256 = sha256Hex(dropInText);

  const step: HostStep = {
    id: "dnssrv-acme-tls",
    title: `Configure wildcard Let's Encrypt TLS (*.${options.domain}) via OpsCrew Managed DNS ACME DNS-01`,
    scope: "app",
    state: "change",
    reason: `Installs root-owned ${DNSSRV_ACME_HOOK_SCRIPT}, ${DNSSRV_ACME_ENV_FILE} (0600, root-only), daily renewal timer (${dnssrvTlsTimer(options.app)}), and obtains *.${options.domain} for /srv/edge/tls/${options.app}/origin.pem.`,
    params: {
      app: options.app,
      domain: options.domain,
      dnssrvUrl: options.dnssrvUrl,
      ...(options.acmeEmail !== undefined ? { acmeEmail: options.acmeEmail } : {}),
      tokenSha256: options.tokenSha256,
      hookSha256,
      hookB64: Buffer.from(options.hookScript, "utf8").toString("base64"),
      tlsScriptVersion: DNSSRV_TLS_SCRIPT_VERSION,
      tlsScriptSha256: hashes.tlsScript,
      serviceSha256: hashes.service,
      timerSha256: hashes.timer,
      dropInSha256,
    },
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** Renders check/preApply/apply/verify scripts for the `dnssrv-acme-tls` host step (#203). */
export function dnssrvAcmeTlsStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = DnssrvAcmeTlsRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "dnssrv-acme-tls" removal step is invalid.',
      );
    }
    const p = parsed.data;
    const scriptParams = {
      APP: p.app,
      SHARED: p.shared ? "yes" : "no",
      ENV_FILE: DNSSRV_ACME_ENV_FILE,
      HOOK: DNSSRV_ACME_HOOK_SCRIPT,
      TLS_SCRIPT: DNSSRV_TLS_SCRIPT,
      SERVICE_UNIT: DNSSRV_TLS_SERVICE_UNIT,
      TIMER_UNIT: DNSSRV_TLS_TIMER_UNIT,
      DROP_IN_DIR: dnssrvTlsDropInDir(p.app),
      TLS_DIR: `${EDGE_DIR}/tls/${p.app}`,
    };
    return {
      check: buildScript(
        "dnssrv-acme-tls.remove.check",
        scriptParams,
        `left=no
if [ -d "$DROP_IN_DIR" ] || [ -e "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then left=yes; fi
if systemctl is-enabled --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null || systemctl is-active --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null; then left=yes; fi
if [ "$SHARED" = yes ]; then
  for f in "$HOOK" "$TLS_SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    if [ -e "$f" ] || [ -L "$f" ]; then left=yes; fi
  done
fi
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "dnssrv-acme-tls.remove.apply",
        scriptParams,
        `systemctl disable --now --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null || true
systemctl stop "opscrew-dnssrv-tls@$APP.service" 2>/dev/null || true
rm -rf "$DROP_IN_DIR"
rm -f "$ENV_FILE"
if command -v certbot >/dev/null 2>&1; then
  certbot delete --non-interactive --cert-name "\${APP}-wildcard" >/dev/null 2>&1 || true
fi
if [ -d "$TLS_DIR" ] && [ ! -L "$TLS_DIR" ]; then
  rm -f "$TLS_DIR/origin.pem" "$TLS_DIR/origin.key"
fi
if [ "$SHARED" = yes ]; then
  rm -f "$HOOK" "$TLS_SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"
fi
systemctl daemon-reload 2>/dev/null || true`,
      ),
      verify: buildScript(
        "dnssrv-acme-tls.remove.verify",
        scriptParams,
        `${FAIL_FN}[ ! -e "$DROP_IN_DIR" ] || fail "Wildcard TLS drop-in still exists." 5
[ ! -e "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] || fail "$ENV_FILE still exists." 5
if systemctl is-active --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null; then
  fail "opscrew-dnssrv-tls@$APP.timer is still active." 5
fi
if [ "$SHARED" = yes ]; then
  for f in "$HOOK" "$TLS_SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    [ ! -e "$f" ] && [ ! -L "$f" ] || fail "Shared wildcard TLS file $f still exists." 5
  done
fi`,
      ),
      doing: "removing the OpsCrew Managed DNS wildcard TLS setup",
      timeoutMs: 60_000,
    };
  }

  const parsed = DnssrvAcmeTlsInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "dnssrv-acme-tls" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const p = parsed.data;
  const tlsScriptText = renderDnssrvTlsScript();
  const dropInText = dnssrvTlsDropInText({
    app: p.app,
    domain: p.domain,
    acmeEmail: p.acmeEmail,
  });
  const payload = [
    p.hookB64,
    Buffer.from(tlsScriptText, "utf8").toString("base64"),
    Buffer.from(DNSSRV_TLS_SERVICE_TEXT, "utf8").toString("base64"),
    Buffer.from(DNSSRV_TLS_TIMER_TEXT, "utf8").toString("base64"),
    Buffer.from(dropInText, "utf8").toString("base64"),
  ].join("\n");

  const scriptParams = {
    APP: p.app,
    DOMAIN: p.domain,
    DNSSRV_URL: p.dnssrvUrl,
    ACME_EMAIL: p.acmeEmail ?? "",
    TOKEN_SHA256: p.tokenSha256,
    HOOK_SHA256: p.hookSha256,
    TLS_SCRIPT_SHA256: p.tlsScriptSha256,
    SERVICE_SHA256: p.serviceSha256,
    TIMER_SHA256: p.timerSha256,
    DROP_IN_SHA256: p.dropInSha256,
    ENV_DIR: DNSSRV_ACME_ENV_DIR,
    ENV_FILE: DNSSRV_ACME_ENV_FILE,
    HOOK: DNSSRV_ACME_HOOK_SCRIPT,
    TLS_SCRIPT: DNSSRV_TLS_SCRIPT,
    SERVICE_UNIT: DNSSRV_TLS_SERVICE_UNIT,
    TIMER_UNIT: DNSSRV_TLS_TIMER_UNIT,
    DROP_IN_DIR: dnssrvTlsDropInDir(p.app),
    DROP_IN_PATH: dnssrvTlsDropInPath(p.app),
    TLS_DIR: `${EDGE_DIR}/tls/${p.app}`,
  };

  return {
    check: buildScript(
      "dnssrv-acme-tls.check",
      scriptParams,
      `sha_of() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
ok=yes
[ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] && [ "$(stat -c %u:%a "$ENV_FILE" 2>/dev/null)" = "0:600" ] || ok=no
if [ "$ok" = yes ]; then
  cur_tok=$(sed -n 's/^OPSCREW_DNSSRV_ACME_TOKEN=//p' "$ENV_FILE" | head -n 1 | tr -d '\\r')
  cur_url=$(sed -n 's/^OPSCREW_DNSSRV_URL=//p' "$ENV_FILE" | head -n 1 | tr -d '\\r')
  cur_sha=$(printf '%s' "$cur_tok" | sha256sum | cut -d ' ' -f 1)
  cur_tok=''
  [ "$cur_sha" = "$TOKEN_SHA256" ] && [ "$cur_url" = "$DNSSRV_URL" ] || ok=no
fi
[ -f "$HOOK" ] && [ ! -L "$HOOK" ] && [ "$(stat -c %u:%a "$HOOK" 2>/dev/null)" = "0:755" ] && [ "$(sha_of "$HOOK")" = "$HOOK_SHA256" ] || ok=no
[ -f "$TLS_SCRIPT" ] && [ ! -L "$TLS_SCRIPT" ] && [ "$(stat -c %u:%a "$TLS_SCRIPT" 2>/dev/null)" = "0:755" ] && [ "$(sha_of "$TLS_SCRIPT")" = "$TLS_SCRIPT_SHA256" ] || ok=no
[ -f "$SERVICE_UNIT" ] && [ ! -L "$SERVICE_UNIT" ] && [ "$(sha_of "$SERVICE_UNIT")" = "$SERVICE_SHA256" ] || ok=no
[ -f "$TIMER_UNIT" ] && [ ! -L "$TIMER_UNIT" ] && [ "$(sha_of "$TIMER_UNIT")" = "$TIMER_SHA256" ] || ok=no
[ -f "$DROP_IN_PATH" ] && [ ! -L "$DROP_IN_PATH" ] && [ "$(sha_of "$DROP_IN_PATH")" = "$DROP_IN_SHA256" ] || ok=no
[ -s "$TLS_DIR/origin.pem" ] && [ ! -L "$TLS_DIR/origin.pem" ] && [ -s "$TLS_DIR/origin.key" ] && [ ! -L "$TLS_DIR/origin.key" ] || ok=no
systemctl is-enabled --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null && systemctl is-active --quiet "opscrew-dnssrv-tls@$APP.timer" 2>/dev/null || ok=no
if [ "$ok" = yes ]; then echo state=in-place; else echo state=change; fi`,
    ),
    preApply: buildScript(
      "dnssrv-acme-tls.packages",
      {},
      `if ! command -v certbot >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
${APT_FUNCTIONS}
apt_install certbot curl
fi`,
    ),
    apply: buildScript(
      "dnssrv-acme-tls.apply",
      scriptParams,
      `${FAIL_FN}umask 077
tok=''
IFS= read -r tok || true
case "$tok" in
  dnssrv_acme_*) ;;
  *) tok=''; fail "OPSCREW_DNSSRV_ACME_TOKEN did not arrive on stdin in dnssrv_acme_* format." 2 ;;
esac
case "$tok" in
  *[!0-9A-Za-z_-]*) tok=''; fail "OPSCREW_DNSSRV_ACME_TOKEN contains invalid characters." 2 ;;
esac
tok_sha=$(printf '%s' "$tok" | sha256sum | cut -d ' ' -f 1)
if [ "$tok_sha" != "$TOKEN_SHA256" ]; then
  tok=''
  fail "OPSCREW_DNSSRV_ACME_TOKEN does not match the SHA-256 hash approved in the host plan." 2
fi

read_b64_to() {
  _dest=$1 _mode=$2 _exp_sha=$3
  _b64=''
  IFS= read -r _b64 || true
  [ -n "$_b64" ] || fail "Missing payload for $_dest." 2
  [ ! -L "$_dest" ] || fail "$_dest is a symbolic link; refusing to overwrite." 2
  _dir=$(dirname "$_dest")
  install -d -m 0755 "$_dir"
  _tmp=$(mktemp "$_dir/.opscrew-tmp.XXXXXX")
  printf '%s' "$_b64" | base64 -d > "$_tmp" || { rm -f "$_tmp"; fail "Could not decode payload for $_dest." 2; }
  _got=$(sha256sum "$_tmp" | cut -d ' ' -f 1)
  if [ "$_got" != "$_exp_sha" ]; then
    rm -f "$_tmp"
    fail "SHA-256 mismatch while installing $_dest." 2
  fi
  chmod "$_mode" "$_tmp"
  chown 0:0 "$_tmp" 2>/dev/null || true
  mv -f "$_tmp" "$_dest"
}

read_b64_to "$HOOK" 0755 "$HOOK_SHA256"
read_b64_to "$TLS_SCRIPT" 0755 "$TLS_SCRIPT_SHA256"
read_b64_to "$SERVICE_UNIT" 0644 "$SERVICE_SHA256"
read_b64_to "$TIMER_UNIT" 0644 "$TIMER_SHA256"
read_b64_to "$DROP_IN_PATH" 0644 "$DROP_IN_SHA256"

[ ! -L "$ENV_DIR" ] || { tok=''; fail "$ENV_DIR is a symbolic link." 2; }
[ ! -L "$ENV_FILE" ] || { tok=''; fail "$ENV_FILE is a symbolic link." 2; }
install -d -m 0750 "$ENV_DIR"
chown 0:0 "$ENV_DIR" 2>/dev/null || true
env_tmp=$(mktemp "$ENV_DIR/.dnssrv-acme.XXXXXX")
printf 'OPSCREW_DNSSRV_ACME_TOKEN=%s\\nOPSCREW_DNSSRV_URL=%s\\n' "$tok" "$DNSSRV_URL" > "$env_tmp"
tok=''
chmod 0600 "$env_tmp"
chown 0:0 "$env_tmp" 2>/dev/null || true
mv -f "$env_tmp" "$ENV_FILE"

systemctl daemon-reload
systemctl enable --now "opscrew-dnssrv-tls@$APP.timer"
OPSCREW_APP="$APP" OPSCREW_WILDCARD_DOMAIN="$DOMAIN" OPSCREW_ACME_EMAIL="$ACME_EMAIL" OPSCREW_DNSSRV_ACME_ENV="$ENV_FILE" "$TLS_SCRIPT"`,
    ),
    verify: buildScript(
      "dnssrv-acme-tls.verify",
      scriptParams,
      `${FAIL_FN}[ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ] || fail "$ENV_FILE is missing." 5
[ "$(stat -c %u:%a "$ENV_FILE" 2>/dev/null)" = "0:600" ] || fail "$ENV_FILE must be owned by root with mode 0600." 5
[ -x "$HOOK" ] && [ ! -L "$HOOK" ] || fail "$HOOK is missing or not executable." 5
[ -x "$TLS_SCRIPT" ] && [ ! -L "$TLS_SCRIPT" ] || fail "$TLS_SCRIPT is missing or not executable." 5
[ -s "$TLS_DIR/origin.pem" ] && [ ! -L "$TLS_DIR/origin.pem" ] || fail "$TLS_DIR/origin.pem was not created." 5
[ -s "$TLS_DIR/origin.key" ] && [ ! -L "$TLS_DIR/origin.key" ] && [ "$(stat -c %a "$TLS_DIR/origin.key" 2>/dev/null)" = "600" ] || fail "$TLS_DIR/origin.key was not created with mode 0600." 5
systemctl is-enabled --quiet "opscrew-dnssrv-tls@$APP.timer" && systemctl is-active --quiet "opscrew-dnssrv-tls@$APP.timer" || fail "opscrew-dnssrv-tls@$APP.timer is not active." 5`,
    ),
    secrets: {
      names: ["dnssrvAcmeToken"],
      required: true,
    },
    payload: `${payload}\n`,
    doing: `configuring wildcard Let's Encrypt TLS (*.${p.domain}) via OpsCrew Managed DNS ACME DNS-01`,
    timeoutMs: 5 * 60_000,
  };
}
