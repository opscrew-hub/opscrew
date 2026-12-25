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
 *
 * With `names: "app"` (#599) the same step gets the certificate of an app's own names, for an app
 * behind an edge proxy that answers Let's Encrypt's HTTP challenge itself: `<domain>`, and
 * `*.<domain>` when `www.` is served too. Its token (bound to `_acme-challenge.<domain>`), hook,
 * script, timer and folder (`/srv/edge/tls/.dns01-<app>/`, which no deploy touches) are its own.
 * With `dns` too (#607) the domain's zone is at another DNS provider: the hook is that provider's,
 * and the token (`acmeDns01Token`) one that can change records there.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { CADDY_FORCED_RELOAD, EDGE_DIR } from "./constants";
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
# The marker is there from before the files change until the proxy has loaded them, so a run that is
# cut off, or a reload that fails, is made up for by the next one. Without a new certificate nothing
# is reloaded: that would end the open connections of every app on the server.
if [ "\${OPSCREW_TLS_RELOAD:-}" = yes ] || ! cmp -s "$TMP_CERT" "$TLS_DIR/origin.pem" || ! cmp -s "$TMP_KEY" "$TLS_DIR/origin.key"; then
  mkdir -p "$TLS_DIR/.reload"
fi
mv -f "$TMP_CERT" "$TLS_DIR/origin.pem"
mv -f "$TMP_KEY" "$TLS_DIR/origin.key"

# Reload the shared edge proxy if Caddy is running (first provision starts edge on first preview).
if [ -d "$TLS_DIR/.reload" ] && command -v docker >/dev/null 2>&1; then
  if CADDY_CID=$(docker ps --filter "label=com.docker.compose.project=opscrew-edge" --filter "label=com.docker.compose.service=caddy" -q 2>/dev/null) &&
    { [ -z "$CADDY_CID" ] || docker exec "$CADDY_CID" ${CADDY_FORCED_RELOAD} >/dev/null 2>&1; }; then
    rmdir "$TLS_DIR/.reload"
  else
    echo "opscrew-dnssrv-tls: the proxy did not load the certificate; the next daily run tries again." >&2
  fi
fi
`;
}

/** `text` with each of `pairs` replaced; a missing one is a mistake in this file. */
function reworded(text: string, pairs: readonly (readonly [string, string])[]): string {
  return pairs.reduce((now, [from, to]) => {
    if (!now.includes(from)) throw new Error(`Not in the wildcard's text: ${from}`);
    return now.split(from).join(to);
  }, text);
}

/** What differs between the previews' wildcard and an app's own names (#599). */
interface TlsFiles {
  envFile: string;
  hook: string;
  script: string;
  serviceUnit: string;
  timerUnit: string;
  /** The units' name before `@<app>`. */
  unit: string;
  dropInDir: string;
  tlsDir: string;
  text: { script: string; service: string; timer: string };
}

const APP_TLS_UNIT = "opscrew-app-tls";
const APP_TLS_SCRIPT = `/usr/local/lib/opscrew/${APP_TLS_UNIT}.sh`;
const APP_TLS_SERVICE_UNIT = `/etc/systemd/system/${APP_TLS_UNIT}@.service`;
const APP_TLS_TIMER_UNIT = `/etc/systemd/system/${APP_TLS_UNIT}@.timer`;

/** The app's own ACME token file: root-owned `0600`, beside the previews' {@link DNSSRV_ACME_ENV_FILE}. */
export function appTlsEnvFile(app: string): string {
  return `${DNSSRV_ACME_ENV_DIR}/dnssrv-acme-${app}.env`;
}

/** `/srv/edge/tls/.dns01-<app>`: apart from the app's own folder, which deploys replace. */
export function appTlsDir(app: string): string {
  return `${EDGE_DIR}/tls/.dns01-${app}`;
}

/** {@link renderDnssrvTlsScript} for an app's own names, reloading whichever proxy the edge runs. */
export function renderAppTlsScript(): string {
  const wildcard = renderDnssrvTlsScript();
  const reload = wildcard.slice(wildcard.indexOf("# Reload the shared edge proxy"));
  return reworded(wildcard, [
    [
      reload,
      `# Reload the shared edge proxy when it runs (the first deploy starts it).
if [ -d "$TLS_DIR/.reload" ] && command -v docker >/dev/null 2>&1; then
  LOADED=yes
  for PROXY in caddy nginx openlitespeed; do
    CID=$(docker ps --filter "label=com.docker.compose.project=opscrew-edge" --filter "label=com.docker.compose.service=$PROXY" -q 2>/dev/null) || LOADED=no
    [ -n "$CID" ] || continue
    case "$PROXY" in
      caddy) docker exec "$CID" ${CADDY_FORCED_RELOAD} >/dev/null 2>&1 || LOADED=no ;;
      nginx) docker exec "$CID" sh -c 'nginx -t -q && nginx -s reload' >/dev/null 2>&1 || LOADED=no ;;
      openlitespeed) docker exec "$CID" sh /etc/opscrew/reload.sh >/dev/null 2>&1 || LOADED=no ;;
    esac
  done
  if [ "$LOADED" = yes ]; then
    rmdir "$TLS_DIR/.reload"
  else
    echo "opscrew-app-tls: the proxy did not load the certificate; the next daily run tries again." >&2
  fi
fi
`,
    ],
    [
      `# Managed by OpsCrew: obtains and renews a wildcard Let's Encrypt certificate via OpsCrew Managed
# DNS ACME DNS-01 and installs origin.pem / origin.key for the shared edge (ADR 0026, #203).
# Runs as root only; OPSCREW_DNSSRV_ACME_TOKEN stays in ${DNSSRV_ACME_ENV_FILE} (root:root, 0600).`,
      `# Managed by OpsCrew: obtains and renews the Let's Encrypt certificate of an app behind an edge
# proxy via OpsCrew Managed DNS ACME DNS-01 and installs origin.pem / origin.key for the server's
# proxy (ADR 0038, #599). Runs as root only; the token stays in its root:root 0600 file.`,
    ],
    [
      `DOMAIN="\${OPSCREW_WILDCARD_DOMAIN:-}"`,
      `DOMAIN="\${OPSCREW_DOMAIN:-}"\nWWW="\${OPSCREW_DOMAIN_WWW:-no}"`,
    ],
    [`:-${DNSSRV_ACME_ENV_FILE}}`, `:-${DNSSRV_ACME_ENV_DIR}/dnssrv-acme-$APP.env}`],
    [`:-${DNSSRV_ACME_HOOK_SCRIPT}}`, `:-${DNSSRV_ACME_HOOK_SCRIPT}-app}`],
    ["invalid OPSCREW_WILDCARD_DOMAIN", "invalid OPSCREW_DOMAIN"],
    ["on the preview server.", "on the server."],
    [
      `export OPSCREW_DNSSRV_ACME_ENV="$ENV_FILE"\n`,
      `export OPSCREW_DNSSRV_ACME_ENV="$ENV_FILE"\nset -- -d "$DOMAIN"\nif [ "$WWW" = yes ]; then set -- "$@" -d "*.$DOMAIN"; fi\n`,
    ],
    [`    -d "*.$DOMAIN"\n`, `    --renew-with-new-domains "$@"\n`],
    [`"\${APP}-wildcard"`, `"\${APP}-dns01"`],
    ["Wildcard certificate", "Certificate"],
    ["Wildcard private key", "Private key"],
    [`"$EDGE_DIR/tls/$APP"`, `"$EDGE_DIR/tls/.dns01-$APP"`],
    // Before the first deploy the folders may be missing, and the deploys write in them as `deploy`.
    [
      `mkdir -p "$EDGE_DIR/tls" "$TLS_DIR"
chmod 0755 "$EDGE_DIR" "$EDGE_DIR/tls"
`,
      `for DIR in "$EDGE_DIR" "$EDGE_DIR/tls" "$TLS_DIR"; do
  [ ! -d "$DIR" ] || continue
  mkdir -m 0750 "$DIR"
  if id deploy >/dev/null 2>&1; then chown deploy:deploy "$DIR"; fi
done
`,
    ],
    ["opscrew-dnssrv-tls", APP_TLS_UNIT],
  ]);
}

/**
 * The files, units and texts of the step for `app`: the previews' wildcard, or its own names, with
 * the hook of the DNS `provider` its zone is at (#607; none: OpsCrew Managed DNS).
 */
function tlsFiles(app: string, names: "app" | undefined, provider?: string): TlsFiles {
  if (names === undefined) {
    return {
      envFile: DNSSRV_ACME_ENV_FILE,
      hook: DNSSRV_ACME_HOOK_SCRIPT,
      script: DNSSRV_TLS_SCRIPT,
      serviceUnit: DNSSRV_TLS_SERVICE_UNIT,
      timerUnit: DNSSRV_TLS_TIMER_UNIT,
      unit: "opscrew-dnssrv-tls",
      dropInDir: dnssrvTlsDropInDir(app),
      tlsDir: `${EDGE_DIR}/tls/${app}`,
      text: {
        script: renderDnssrvTlsScript(),
        service: DNSSRV_TLS_SERVICE_TEXT,
        timer: DNSSRV_TLS_TIMER_TEXT,
      },
    };
  }
  const units = [
    ["opscrew-dnssrv-tls", APP_TLS_UNIT],
    ["(#203)", "(#599)"],
  ] as const;
  return {
    envFile: appTlsEnvFile(app),
    hook: `${DNSSRV_ACME_HOOK_SCRIPT}-${provider ?? "app"}`,
    script: APP_TLS_SCRIPT,
    serviceUnit: APP_TLS_SERVICE_UNIT,
    timerUnit: APP_TLS_TIMER_UNIT,
    unit: APP_TLS_UNIT,
    dropInDir: `/etc/systemd/system/${APP_TLS_UNIT}@${app}.service.d`,
    tlsDir: appTlsDir(app),
    text: {
      script: renderAppTlsScript(),
      service: reworded(DNSSRV_TLS_SERVICE_TEXT, [...units, ["wildcard ", ""]]),
      timer: reworded(DNSSRV_TLS_TIMER_TEXT, [...units, ["wildcard ", ""]]),
    },
  };
}

/** The drop-in of an app's own names (#599), as {@link dnssrvTlsDropInText} is the wildcard's. */
function appTlsDropInText(options: {
  app: string;
  domain: string;
  www: boolean;
  acmeEmail?: string | undefined;
  provider?: string | undefined;
}): string {
  return [
    `# ${tlsFiles(options.app, "app").dropInDir}/config.conf`,
    `# Managed by OpsCrew: the certificate's names for ${options.app} (#599).`,
    "[Service]",
    `Environment=OPSCREW_DOMAIN=${options.domain}`,
    `Environment=OPSCREW_DOMAIN_WWW=${options.www ? "yes" : "no"}`,
    ...(options.acmeEmail !== undefined
      ? [`Environment=OPSCREW_ACME_EMAIL=${options.acmeEmail}`]
      : []),
    ...(options.provider !== undefined
      ? [`Environment=OPSCREW_ACME_HOOK=${tlsFiles(options.app, "app", options.provider).hook}`]
      : []),
    "",
  ].join("\n");
}

/** What {@link readAppTls} found on the server. */
export interface AppTlsLook {
  /** The names of the certificate the server has and renews (`dns`: not through Managed DNS). */
  renews?: { domain: string; www: boolean; dns?: string };
  /** True while anything of the renewal is there, its certificate's files included. */
  left: boolean;
  /** True while the certificate's folder is there. */
  files: boolean;
}

/** The read-only look at an app's certificate renewal, which needs no root (#599). */
export function appTlsLookCommand(app: string): string {
  AppNameSchema.parse(app);
  const { dropInDir, tlsDir, unit } = tlsFiles(app, "app");
  return `echo look=app-tls
cat '${dropInDir}/config.conf' 2>/dev/null
if systemctl is-enabled --quiet '${unit}@${app}.timer' 2>/dev/null; then echo timer=yes; fi
if [ -d '${tlsDir}' ]; then echo files=yes; fi
if [ -s '${tlsDir}/origin.pem' ]; then echo certificate=yes; fi
exit 0`;
}

/** Runs {@link appTlsLookCommand}; undefined when the server can't be asked. */
export async function readAppTls(remote: RemoteExec, app: string): Promise<AppTlsLook | undefined> {
  const { exitCode, stdout } = await remote.run(appTlsLookCommand(app), { timeoutMs: 30_000 });
  const lines = stdout.split(/\r?\n/);
  if (exitCode !== 0 || !lines.includes("look=app-tls")) return undefined;
  const domain = /^Environment=OPSCREW_DOMAIN=(\S+)$/m.exec(stdout)?.[1];
  const has = (line: string) => lines.includes(line);
  const files = has("files=yes");
  const dns = /^Environment=OPSCREW_ACME_HOOK=\S+-acme-dns01-(\S+)$/m.exec(stdout)?.[1];
  return {
    ...(domain !== undefined && has("timer=yes") && has("certificate=yes")
      ? {
          renews: {
            domain,
            www: has("Environment=OPSCREW_DOMAIN_WWW=yes"),
            ...(dns === undefined ? {} : { dns }),
          },
        }
      : {}),
    left: domain !== undefined || has("timer=yes") || files,
    files,
  };
}

export function dnssrvTlsFileHashes() {
  return {
    tlsScript: sha256Hex(renderDnssrvTlsScript()),
    service: sha256Hex(DNSSRV_TLS_SERVICE_TEXT),
    timer: sha256Hex(DNSSRV_TLS_TIMER_TEXT),
  };
}

/** The zone at a DNS provider other than OpsCrew Managed DNS (#607). */
const ZoneSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  zone: HostnameSchema,
  zoneId: z.number().int().positive(),
});

export const DnssrvAcmeTlsInstallParamsSchema = z.strictObject({
  app: AppNameSchema,
  domain: HostnameSchema,
  dnssrvUrl: DnssrvUrlSchema.optional(),
  acmeEmail: EmailSchema.optional(),
  tokenSha256: Sha256Schema,
  hookSha256: Sha256Schema,
  hookB64: z.string().min(1),
  tlsScriptVersion: z.number().int().positive(),
  tlsScriptSha256: Sha256Schema,
  serviceSha256: Sha256Schema,
  timerSha256: Sha256Schema,
  dropInSha256: Sha256Schema,
  names: z.literal("app").optional(),
  www: z.boolean().optional(),
  /** A zone at another DNS provider ({@link ZoneSchema}), all three or none (#607). */
  dnsId: ZoneSchema.shape.id.optional(),
  dnsZone: ZoneSchema.shape.zone.optional(),
  dnsZoneId: ZoneSchema.shape.zoneId.optional(),
});

export const DnssrvAcmeTlsRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  app: AppNameSchema,
  shared: z.boolean(),
  names: z.literal("app").optional(),
});

export type PlanDnssrvAcmeTlsOptions =
  | {
      app: string;
      domain: string;
      /** The Managed DNS API's address; required without `dns`. */
      dnssrvUrl?: string | undefined;
      acmeEmail?: string | undefined;
      tokenSha256: string;
      hookScript: string;
      remove?: false | undefined;
      /** `app`: the app's own names (`domain`, and `www.` with `www`), not a wildcard (#599). */
      names?: "app" | undefined;
      www?: boolean | undefined;
      /** With `names: "app"`: the zone at another DNS provider, whose hook `hookScript` is (#607). */
      dns?: { id: string; displayName: string; zone: string; zoneId: number } | undefined;
    }
  | {
      app: string;
      remove: true;
      shared?: boolean | undefined;
      names?: "app" | undefined;
    };

/**
 * Builds a standalone hash-bindable {@link HostPlan} installing or removing the root-owned
 * OpsCrew Managed DNS ACME DNS-01 wildcard TLS setup on a preview server (#203), or with
 * `names: "app"` the one of an app's own names (#599).
 */
export function planDnssrvAcmeTls(options: PlanDnssrvAcmeTlsOptions): HostPlan {
  AppNameSchema.parse(options.app);
  if (options.names === "app") return planAppTls(options);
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
  const dnssrvUrl = DnssrvUrlSchema.parse(options.dnssrvUrl);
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
    reason: `Installs root-owned ${DNSSRV_ACME_HOOK_SCRIPT}, ${DNSSRV_ACME_ENV_FILE} (0600, root-only), daily renewal timer (${dnssrvTlsTimer(options.app)}), and obtains *.${options.domain} for /srv/edge/tls/${options.app}/origin.pem. After a renewal the proxy loads the new certificate, and a load that failed is tried again the next day; before, the proxy went on with the old one until it restarted.`,
    params: {
      app: options.app,
      domain: options.domain,
      dnssrvUrl,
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

/** {@link planDnssrvAcmeTls} for an app's own names (#599). */
function planAppTls(options: PlanDnssrvAcmeTlsOptions): HostPlan {
  const { app } = options;
  const elsewhere = options.remove === true ? undefined : options.dns;
  const files = tlsFiles(app, "app", elsewhere?.id);
  const plan = (step: Pick<HostStep, "title" | "reason" | "params">): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [{ id: "dnssrv-acme-tls", scope: "app", state: "change", ...step }],
  });
  if (options.remove === true) {
    return plan({
      title: `Remove the renewal of ${app}'s certificate through the domain's DNS and its token`,
      reason: `Removes the renewal timer and the root-only token file (${files.envFile}), and the certificate once the app's site doesn't use it any more.`,
      params: { remove: true, names: "app", app, shared: true },
    });
  }
  HostnameSchema.parse(options.domain);
  const dns =
    elsewhere === undefined
      ? undefined
      : ZoneSchema.parse({ id: elsewhere.id, zone: elsewhere.zone, zoneId: elsewhere.zoneId });
  Sha256Schema.parse(options.tokenSha256);
  const { domain, acmeEmail } = options;
  const www = options.www === true;
  const names = www ? `${domain} and www.${domain}` : domain;
  return plan({
    title: `Get the Let's Encrypt certificate of ${names} for the server through ${elsewhere?.displayName ?? "OpsCrew Managed DNS"} (ACME DNS-01)`,
    reason: `Installs root-owned ${files.hook}, ${files.envFile} (0600, root-only) and a daily renewal timer (${files.unit}@${app}.timer), and gets the certificate into ${files.tlsDir}/origin.pem.`,
    params: {
      names: "app",
      app,
      domain,
      www,
      ...(dns === undefined
        ? { dnssrvUrl: DnssrvUrlSchema.parse(options.dnssrvUrl) }
        : { dnsId: dns.id, dnsZone: dns.zone, dnsZoneId: dns.zoneId }),
      ...(acmeEmail !== undefined ? { acmeEmail } : {}),
      tokenSha256: options.tokenSha256,
      hookSha256: sha256Hex(options.hookScript),
      hookB64: Buffer.from(options.hookScript, "utf8").toString("base64"),
      tlsScriptVersion: DNSSRV_TLS_SCRIPT_VERSION,
      tlsScriptSha256: sha256Hex(files.text.script),
      serviceSha256: sha256Hex(files.text.service),
      timerSha256: sha256Hex(files.text.timer),
      dropInSha256: sha256Hex(
        appTlsDropInText({ app, domain, www, acmeEmail, provider: elsewhere?.id }),
      ),
    },
  });
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** Renders check/preApply/apply/verify scripts for the `dnssrv-acme-tls` host step (#203). */
export function dnssrvAcmeTlsStepScripts(step: HostStep): StepScripts {
  return step.params.names === "app" ? appScripts(step) : tlsStepScripts(step);
}

/** The step's scripts for an app's own names: the wildcard's with its own files and units (#599). */
function appScripts(step: HostStep): StepScripts {
  const scripts = tlsStepScripts(step);
  const elsewhere = step.params.dnsId !== undefined;
  const own = (text: string) => {
    const named = text.split("opscrew-dnssrv-tls@").join(`${APP_TLS_UNIT}@`);
    // The zone takes the API address's place in the token's file (#607).
    return elsewhere
      ? named
          .split("OPSCREW_DNSSRV_ACME_TOKEN")
          .join("OPSCREW_ACME_DNS01_TOKEN")
          .split("DNSSRV_URL")
          .join("ACME_DNS01_ZONE")
      : named;
  };
  if (step.params.remove !== true) {
    return {
      ...scripts,
      check: own(scripts.check),
      apply: reworded(own(scripts.apply), [
        [
          'OPSCREW_WILDCARD_DOMAIN="$DOMAIN"',
          'OPSCREW_DOMAIN="$DOMAIN" OPSCREW_DOMAIN_WWW="$WWW" OPSCREW_ACME_HOOK="$HOOK"',
        ],
        ...(elsewhere
          ? ([
              [
                `case "$tok" in
  dnssrv_acme_*) ;;
  *) tok=''; fail "OPSCREW_ACME_DNS01_TOKEN did not arrive on stdin in dnssrv_acme_* format." 2 ;;
esac
case "$tok" in
  *[!0-9A-Za-z_-]*) tok=''; fail "OPSCREW_ACME_DNS01_TOKEN contains invalid characters." 2 ;;
esac`,
                `case "$tok" in
  "" | *[!0-9A-Za-z_\\$.-]*) tok=''; fail "The token did not arrive on stdin, or has characters a token never has." 2 ;;
esac`,
              ],
              [
                "OPSCREW_ACME_DNS01_TOKEN does not match the SHA-256 hash",
                "The token does not match the SHA-256 hash",
              ],
            ] as const)
          : []),
      ]),
      verify: own(scripts.verify),
      ...(elsewhere
        ? {
            secrets: { names: ["acmeDns01Token"] as const, required: true },
            // Each name waits until a public resolver has its record.
            timeoutMs: 15 * 60_000,
          }
        : {}),
    };
  }
  // The files every app of the server shares go with the last one; the certificate once the app's
  // site, which the next deploy changes, doesn't name it any more.
  const others = `for d in /etc/systemd/system/${APP_TLS_UNIT}@*.service.d; do
  if [ -d "$d" ] && [ "$d" != "$DROP_IN_DIR" ]; then SHARED=no; fi
done
used=no
if grep -qsF "/.dns01-$APP/" ${EDGE_DIR}/sites/"$APP".*; then used=yes; fi
`;
  const start = (text: string, first: string) =>
    reworded(own(text), [[first, `${others}${first}`]]);
  return {
    ...scripts,
    check: reworded(start(scripts.check, "left=no\n"), [
      [
        'if [ "$left" = no ]',
        'if [ "$used" = no ] && [ -d "$TLS_DIR" ]; then left=yes; fi\nif [ "$left" = no ]',
      ],
    ]),
    apply: reworded(start(scripts.apply, "systemctl disable --now"), [
      ["-wildcard", "-dns01"],
      ['if [ -d "$TLS_DIR" ]', 'if [ "$used" = no ] && [ -d "$TLS_DIR" ]'],
      [
        'rmdir "$TLS_DIR/.reload" 2>/dev/null || true',
        'rmdir "$TLS_DIR/.reload" 2>/dev/null || true\n  rmdir "$TLS_DIR" 2>/dev/null || true',
      ],
      // The hook of every DNS provider.
      ['rm -f "$HOOK" "$TLS_SCRIPT"', `rm -f "$HOOK" ${DNSSRV_ACME_HOOK_SCRIPT}-* "$TLS_SCRIPT"`],
    ]),
    verify: reworded(start(scripts.verify, '[ ! -e "$DROP_IN_DIR" ]'), [
      ["Wildcard TLS drop-in", "The renewal's drop-in"],
      ["Shared wildcard TLS file", "The renewal's file"],
    ]),
    doing: "removing the renewal of the app's certificate through the domain's DNS",
  };
}

function tlsStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = DnssrvAcmeTlsRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "dnssrv-acme-tls" removal step is invalid.',
      );
    }
    const p = parsed.data;
    const files = tlsFiles(p.app, p.names);
    const scriptParams = {
      APP: p.app,
      SHARED: p.shared ? "yes" : "no",
      ENV_FILE: files.envFile,
      HOOK: files.hook,
      TLS_SCRIPT: files.script,
      SERVICE_UNIT: files.serviceUnit,
      TIMER_UNIT: files.timerUnit,
      DROP_IN_DIR: files.dropInDir,
      TLS_DIR: files.tlsDir,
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
  rmdir "$TLS_DIR/.reload" 2>/dev/null || true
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
  const zone = [p.dnsId, p.dnsZone, p.dnsZoneId].filter((part) => part !== undefined);
  if (zone.length === 0 ? p.dnssrvUrl === undefined : zone.length !== 3) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'The host plan\'s "dnssrv-acme-tls" step says neither the zone nor the Managed DNS API.',
    );
  }
  const files = tlsFiles(p.app, p.names, p.dnsId);
  const dropIn = { app: p.app, domain: p.domain, acmeEmail: p.acmeEmail };
  const dropInText =
    p.names === "app"
      ? appTlsDropInText({ ...dropIn, www: p.www === true, provider: p.dnsId })
      : dnssrvTlsDropInText(dropIn);
  const payload = [
    p.hookB64,
    Buffer.from(files.text.script, "utf8").toString("base64"),
    Buffer.from(files.text.service, "utf8").toString("base64"),
    Buffer.from(files.text.timer, "utf8").toString("base64"),
    Buffer.from(dropInText, "utf8").toString("base64"),
  ].join("\n");

  const scriptParams = {
    APP: p.app,
    DOMAIN: p.domain,
    ...(p.names === "app" ? { WWW: p.www === true ? "yes" : "no" } : {}),
    DNSSRV_URL: p.dnsId === undefined ? (p.dnssrvUrl ?? "") : `${p.dnsZoneId}/${p.dnsZone}`,
    ACME_EMAIL: p.acmeEmail ?? "",
    TOKEN_SHA256: p.tokenSha256,
    HOOK_SHA256: p.hookSha256,
    TLS_SCRIPT_SHA256: p.tlsScriptSha256,
    SERVICE_SHA256: p.serviceSha256,
    TIMER_SHA256: p.timerSha256,
    DROP_IN_SHA256: p.dropInSha256,
    ENV_DIR: DNSSRV_ACME_ENV_DIR,
    ENV_FILE: files.envFile,
    HOOK: files.hook,
    TLS_SCRIPT: files.script,
    SERVICE_UNIT: files.serviceUnit,
    TIMER_UNIT: files.timerUnit,
    DROP_IN_DIR: files.dropInDir,
    DROP_IN_PATH: `${files.dropInDir}/config.conf`,
    TLS_DIR: files.tlsDir,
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
OPSCREW_APP="$APP" OPSCREW_WILDCARD_DOMAIN="$DOMAIN" OPSCREW_ACME_EMAIL="$ACME_EMAIL" OPSCREW_DNSSRV_ACME_ENV="$ENV_FILE" OPSCREW_TLS_RELOAD=yes "$TLS_SCRIPT"`,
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
    doing:
      p.names === "app"
        ? `getting the certificate of ${p.domain} through the domain's DNS`
        : `configuring wildcard Let's Encrypt TLS (*.${p.domain}) via OpsCrew Managed DNS ACME DNS-01`,
    timeoutMs: 5 * 60_000,
  };
}
