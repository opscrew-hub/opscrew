// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell templates, not JavaScript templates.
/**
 * Multi-app shared Grafana Alloy step scripts for user-owned servers (feature 072):
 *
 * - Directory layout under `/srv/opscrew/addons/alloy`:
 *   - `conf.d/00-server.alloy` (shared host exporters + Docker discovery, version-stamped)
 *   - `conf.d/app-<app>.alloy` (per-app self-contained config with `app_<key>__<suffix>` labels)
 *   - `Caddyfile` (shared read-only Docker proxy Caddyfile, version-stamped)
 *   - `compose.yaml.tmpl` (hardened Compose template rendered in TS, version-stamped)
 *   - `apps/<app>/needs.env` (plain version/image/memory/networks declaration)
 *   - `apps/<app>/.opscrew-destinations`, optional `.opscrew-postgres-host`
 *   - `apps/<app>/grafana_cloud_credential` and/or `postgres_monitor_credential` (`0600`)
 *   - `compose.yaml` (deterministically assembled from `compose.yaml.tmpl` + all `apps/* /needs.env`)
 * - Serialised with `flock -w 300` on `$DIR/.opscrew-alloy.lock` on both apply and remove.
 * - Fail-closed validation: pulls image if needed, stages combined `conf.d/*.alloy`, and runs
 *   `alloy validate` in an isolated read-only `--network none` container before touching live files.
 * - Version guard: refuses when `.opscrew-shared-version` on the server is newer than this OpsCrew.
 * - Partial vs final removal: refuses `keepShared: false` if another app's folder appeared in
 *   `$DIR/apps/`; removes `opscrew-alloy` and `$DIR` only when the last app leaves, including a
 *   partial removal (`keepShared: true`) that finds no other app's `needs.env` left.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  alloySecretReadLines,
  alloySecretWriteLines,
  COMPOSE_HELPERS,
  IDS_HELPER,
} from "./addon-helpers";
import {
  ADDON_PROJECTS,
  ADDONS_ROOT,
  ALLOY_APPS_DIR,
  ALLOY_COMPOSE_TEMPLATE_FILE,
  ALLOY_CONF_DIR,
  ALLOY_DESTINATIONS,
  ALLOY_DESTINATIONS_FILE,
  ALLOY_NEEDS_FILE,
  ALLOY_POSTGRES_HOST_FILE,
  ALLOY_SECRET_FILES,
  ALLOY_SERVER_CONFIG,
  ALLOY_SHARED_VERSION_FILE,
  addonDir,
  EMPTY_MASK,
  maskFilePath,
} from "./constants";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  ComposeTextSchema,
  type HostPlan,
  type HostStep,
  type SecretName,
  ServerNameSchema,
  ServiceNameSchema,
} from "./types";

const RunAsSchema = z.enum(["root", "login"]);

const MINUTE = 60_000;
const NETWORK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const IMAGE_REF_RE = /^[a-z0-9./:_-]+(?:@sha256:[0-9a-f]{64})?$/i;
const SEMVER_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const DEFAULT_SHARED_VERSION = 1;

/** Schema for shared multi-app Alloy metadata supplied in `planAddon("alloy", { enable: { shared } })`. */
export const SharedAlloyMetaSchema = z.strictObject({
  version: z.number().int().positive(),
  alloyVersion: z.string().regex(SEMVER_RE),
  image: z.string().regex(IMAGE_REF_RE),
  proxyImage: z.string().regex(IMAGE_REF_RE),
  alloyMb: z.number().int().min(64).max(65536),
  proxyMb: z.number().int().min(16).max(4096),
  networks: z.array(z.string().regex(NETWORK_NAME_RE)).default([]),
});
export type SharedAlloyMeta = z.infer<typeof SharedAlloyMetaSchema>;

const SharedAlloyStepParamsSchema = z.object({
  runAs: RunAsSchema,
  shared: z.literal(true),
  sharedVersion: z.number().int().positive(),
  alloyVersion: z.string().regex(SEMVER_RE),
  alloyImage: z.string().regex(IMAGE_REF_RE),
  proxyImage: z.string().regex(IMAGE_REF_RE),
  alloyMb: z.number().int().min(64).max(65536),
  proxyMb: z.number().int().min(16).max(4096),
  networks: z.string().default(""),
  server: ServerNameSchema.optional(),
  destinations: z.string().optional(),
  postgresHost: ServiceNameSchema.optional(),
  rewrite: z.boolean().optional(),
});

const SharedAlloyRemoveParamsSchema = z.object({
  remove: z.literal(true),
  runAs: RunAsSchema,
  keepData: z.boolean(),
  shared: z.literal(true),
  keepShared: z.boolean(),
  sharedVersion: z.number().int().positive().default(DEFAULT_SHARED_VERSION),
});

/** Deterministic plain `needs.env` written into `apps/<app>/needs.env` for server-side Compose assembly. */
function renderAlloyNeedsEnv(meta: {
  alloyVersion: string;
  alloyImage: string;
  proxyImage: string;
  alloyMb: number;
  proxyMb: number;
  networks: readonly string[];
}): string {
  const nets = [...new Set(meta.networks)].sort().join(" ");
  return [
    `ALLOY_VERSION=${meta.alloyVersion}`,
    `ALLOY_IMAGE=${meta.alloyImage}`,
    `PROXY_IMAGE=${meta.proxyImage}`,
    `ALLOY_MB=${meta.alloyMb}`,
    `PROXY_MB=${meta.proxyMb}`,
    `NETWORKS=${nets}`,
    "",
  ].join("\n");
}

/** Renders `needs.env` directly from {@link SharedAlloyMeta} (or its input shape with optional `networks`). */
export function needsEnvOf(
  meta: Omit<SharedAlloyMeta, "networks"> & { networks?: readonly string[] },
): string {
  return renderAlloyNeedsEnv({
    alloyVersion: meta.alloyVersion,
    alloyImage: meta.image,
    proxyImage: meta.proxyImage,
    alloyMb: meta.alloyMb,
    proxyMb: meta.proxyMb,
    networks: meta.networks ?? [],
  });
}

function invalid(step: HostStep, detail: string): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `Host step "${step.id}" has invalid parameter (${detail}).`,
  );
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

const LOCK_SH = `exec 9>"$DIR/.opscrew-alloy.lock"
flock -w 300 9 || fail "Another app's Grafana Alloy change did not finish within five minutes, so OpsCrew changed nothing."`;

const VERSION_GUARD_SH = `cur_sv=0
if [ -f "$DIR/${ALLOY_SHARED_VERSION_FILE}" ] && [ ! -L "$DIR/${ALLOY_SHARED_VERSION_FILE}" ]; then
  raw_sv=$(head -n 1 "$DIR/${ALLOY_SHARED_VERSION_FILE}")
  case "$raw_sv" in ''|*[!0-9]*) cur_sv=0 ;; *) cur_sv=$raw_sv ;; esac
fi
if [ "$cur_sv" -gt "$SHARED_VERSION" ]; then
  fail "Grafana Alloy on this server uses a newer shared layout (v$cur_sv) than this OpsCrew supports (v$SHARED_VERSION). Update OpsCrew and try again; nothing was changed."
fi`;

const COMMON_SH = `fail() { echo "$*" >&2; exit 1; }
write_file() {
  target=$1; mode=$2; owner=\${3:-}
  tmp="$target.opscrew-tmp.$$"
  cat > "$tmp"
  chmod "$mode" "$tmp"
  if [ -n "$owner" ]; then chown "$owner" "$tmp"; fi
  mv -f "$tmp" "$target"
}
${COMPOSE_HELPERS}
${IDS_HELPER}
nf_val() {
  _k=$2
  while IFS='=' read -r _rk _rv || [ -n "$_rk" ]; do
    if [ "$_rk" = "$_k" ]; then printf '%s' "$_rv"; return 0; fi
  done < "$1"
}
ver_gt() {
  _a=$1; _b=$2
  a1=\${_a%%.*}; _ar=\${_a#*.}; a2=\${_ar%%.*}; a3=\${_ar#*.}
  b1=\${_b%%.*}; _br=\${_b#*.}; b2=\${_br%%.*}; b3=\${_br#*.}
  [ "\${a1:-0}" -gt "\${b1:-0}" ] && return 0
  [ "\${a1:-0}" -lt "\${b1:-0}" ] && return 1
  [ "\${a2:-0}" -gt "\${b2:-0}" ] && return 0
  [ "\${a2:-0}" -lt "\${b2:-0}" ] && return 1
  [ "\${a3:-0}" -gt "\${b3:-0}" ]
}
scan_apps() {
  best_ver=\${1:-}; best_img=\${2:-}; best_proxy=''
  sum_alloy=0; max_proxy=0; raw_nets=''
  if [ -d "$DIR/${ALLOY_APPS_DIR}" ] && [ ! -L "$DIR/${ALLOY_APPS_DIR}" ]; then
    for nf in "$DIR/${ALLOY_APPS_DIR}"/*/${ALLOY_NEEDS_FILE}; do
      if [ ! -f "$nf" ] || [ -L "$nf" ] || [ "$nf" = "\${SKIP_NF:-}" ]; then continue; fi
      v=$(nf_val "$nf" ALLOY_VERSION)
      img=$(nf_val "$nf" ALLOY_IMAGE)
      pimg=$(nf_val "$nf" PROXY_IMAGE)
      amb=$(nf_val "$nf" ALLOY_MB)
      pmb=$(nf_val "$nf" PROXY_MB)
      nets=$(nf_val "$nf" NETWORKS)
      if [ -n "$v" ] && [ -n "$img" ]; then
        if [ -z "$best_ver" ] || ver_gt "$v" "$best_ver"; then
          best_ver=$v
          best_img=$img
          best_proxy=$pimg
        elif [ -z "$best_proxy" ] && [ -n "$pimg" ]; then
          best_proxy=$pimg
        fi
      fi
      sum_alloy=$((sum_alloy + \${amb:-0}))
      if [ "\${pmb:-0}" -gt "$max_proxy" ]; then max_proxy=$pmb; fi
      if [ -n "$nets" ]; then raw_nets="$raw_nets $nets"; fi
    done
  fi
}
validate_conf() {
  _stage=$1; _img=$2; _err="$DIR/.validate-err.$$"
  rm -f "$_err"
  if ! docker image inspect "$_img" >/dev/null 2>&1; then
    if ! docker pull "$_img" >/dev/null 2>"$_err"; then
      _msg=$(tail -n 5 "$_err" 2>/dev/null | tr '\\n' ' ')
      rm -f "$_err"
      rm -rf "$_stage"
      fail "Could not pull Grafana Alloy image $_img: \${_msg:-docker pull failed}. OpsCrew left the running Grafana Alloy unchanged."
    fi
  fi
  if ! docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true -v "$_stage:/etc/alloy/conf.d:ro" "$_img" validate /etc/alloy/conf.d >/dev/null 2>"$_err"; then
    _msg=$(tail -n 5 "$_err" 2>/dev/null | tr '\\n' ' ')
    rm -f "$_err"
    rm -rf "$_stage"
    fail "Grafana Alloy rejected the combined configuration in $DIR/${ALLOY_CONF_DIR} (alloy validate failed): \${_msg:-unknown error}. OpsCrew left the running Grafana Alloy unchanged."
  fi
  rm -f "$_err"
}
assemble_compose() {
  scan_apps
  [ -n "$best_img" ] || fail "No monitored app needs file was found in $DIR/${ALLOY_APPS_DIR}."
  [ -f "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}" ] && [ ! -L "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}" ] || fail "Missing shared Compose template $DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}."
  gomem=$((sum_alloy * 80 / 100))MiB
  sorted_nets=''
  if [ -n "$raw_nets" ]; then
    sorted_nets=$(printf '%s\\n' $raw_nets | grep -v '^$' | sort -u | tr '\\n' ' ')
  fi
  P_IMG="$best_proxy" P_MEM="\${max_proxy}m" A_IMG="$best_img" A_MEM="\${sum_alloy}m" A_GO="$gomem" NETS="$sorted_nets" awk '
    BEGIN {
      count = split(ENVIRON["NETS"], nets, " ")
      pending = ""
      has_pending = 0
    }
    function sub_scalars(s) {
      gsub(/"?@@PROXY_IMAGE@@"?/, ENVIRON["P_IMG"], s)
      gsub(/"?@@PROXY_MEM@@"?/, ENVIRON["P_MEM"], s)
      gsub(/"?@@ALLOY_IMAGE@@"?/, ENVIRON["A_IMG"], s)
      gsub(/"?@@ALLOY_MEM@@"?/, ENVIRON["A_MEM"], s)
      gsub(/"?@@ALLOY_GOMEMLIMIT@@"?/, ENVIRON["A_GO"], s)
      return s
    }
    {
      if (has_pending) {
        if (index($0, "@@ALLOY_SERVICE_NETWORKS@@") > 0) {
          if (count > 0) {
            print pending
            print "      - default"
            for (i = 1; i <= count; i++) print "      - " nets[i]
          }
          has_pending = 0
          next
        }
        if (index($0, "@@ALLOY_TOP_NETWORKS@@") > 0) {
          if (count > 0) {
            print pending
            print "  default: {}"
            for (i = 1; i <= count; i++) {
              print "  " nets[i] ":"
              print "    external: true"
            }
          }
          has_pending = 0
          next
        }
        print sub_scalars(pending)
        has_pending = 0
      }
      if ($0 == "    networks:" || $0 == "networks:") {
        pending = $0
        has_pending = 1
        next
      }
      print sub_scalars($0)
    }
    END {
      if (has_pending) print sub_scalars(pending)
    }
  ' "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}" | put "$DIR/compose.yaml" 0644
}`;

/**
 * Generates check/apply/verify scripts for a shared multi-app Alloy setup/update on an own server.
 */
export function sharedAlloyScripts(plan: HostPlan, step: HostStep): StepScripts {
  const parsed = SharedAlloyStepParamsSchema.safeParse(step.params);
  if (!parsed.success) throw invalid(step, parsed.error.issues[0]?.message ?? "shared params");
  const p = parsed.data;
  const appCheck = AppNameSchema.safeParse(plan.app);
  if (!appCheck.success) throw invalid(step, "app");
  const app = appCheck.data;

  const appConfName = `app-${app}.alloy`;
  const serverCfg = step.params[`file:${ALLOY_SERVER_CONFIG}`];
  const appCfg = step.params[`file:${appConfName}`];
  const caddyfile = step.params["file:Caddyfile"];
  const composeTmpl = step.params[`file:${ALLOY_COMPOSE_TEMPLATE_FILE}`];
  for (const [name, content] of [
    [ALLOY_SERVER_CONFIG, serverCfg],
    [appConfName, appCfg],
    ["Caddyfile", caddyfile],
    [ALLOY_COMPOSE_TEMPLATE_FILE, composeTmpl],
  ] as const) {
    if (!ComposeTextSchema.safeParse(content).success) {
      throw invalid(step, `file:${name}`);
    }
  }
  const destinations = (p.destinations ?? "grafanaCloud")
    .split(/\s+/)
    .filter((d): d is (typeof ALLOY_DESTINATIONS)[number] =>
      (ALLOY_DESTINATIONS as readonly string[]).includes(d),
    );
  if (destinations.length === 0) throw invalid(step, "destinations");
  if (p.postgresHost !== undefined && !destinations.includes("monitoring")) {
    throw invalid(step, "postgresHost");
  }
  const networks = p.networks.split(/\s+/).filter((n) => n.length > 0);
  for (const net of networks) {
    if (!NETWORK_NAME_RE.test(net)) throw invalid(step, `network ${net}`);
  }

  const cloud = destinations.includes("grafanaCloud");
  const postgres = p.postgresHost !== undefined;
  const [cloudFile, postgresFile] = ALLOY_SECRET_FILES;
  const secrets: SecretName[] = [
    ...(cloud ? (["grafanaCloudToken"] as const) : []),
    ...(postgres ? (["monitoringPostgresPassword"] as const) : []),
  ];
  const secretFiles = [...(cloud ? [cloudFile] : []), ...(postgres ? [postgresFile] : [])];
  const staleAppFiles = [
    ...(cloud ? [] : [cloudFile]),
    ...(postgres ? [] : [postgresFile, ALLOY_POSTGRES_HOST_FILE]),
  ];

  const needsEnv = renderAlloyNeedsEnv({
    alloyVersion: p.alloyVersion,
    alloyImage: p.alloyImage,
    proxyImage: p.proxyImage,
    alloyMb: p.alloyMb,
    proxyMb: p.proxyMb,
    networks,
  });

  const dir = addonDir("alloy", p.runAs);
  const appSubdir = `${dir}/${ALLOY_APPS_DIR}/${app}`;
  const appConfSha = sha256Hex(appCfg as string);
  const needsSha = sha256Hex(needsEnv);
  const serverCfgSha = sha256Hex(serverCfg as string);
  const caddySha = sha256Hex(caddyfile as string);
  const composeTmplSha = sha256Hex(composeTmpl as string);
  const appManifest = `${appConfName}:${appConfSha} ${ALLOY_NEEDS_FILE}:${needsSha}`;

  const params = {
    DIR: dir,
    PARENT: dir.slice(0, dir.lastIndexOf("/")),
    APP_DIR: appSubdir,
    APP_CONF_NAME: appConfName,
    RUN_AS: p.runAs,
    USER_NAME: "deploy",
    PROJECT: ADDON_PROJECTS.alloy,
    SHARED_VERSION: p.sharedVersion,
    ALLOY_VERSION: p.alloyVersion,
    ALLOY_IMAGE: p.alloyImage,
    SERVER_CFG_B64: base64(serverCfg as string),
    SERVER_CFG_SHA: serverCfgSha,
    CADDY_B64: base64(caddyfile as string),
    CADDY_SHA: caddySha,
    COMPOSE_TMPL_B64: base64(composeTmpl as string),
    COMPOSE_TMPL_SHA: composeTmplSha,
    APP_CFG_B64: base64(appCfg as string),
    APP_CFG_SHA: appConfSha,
    NEEDS_B64: base64(needsEnv),
    NEEDS_SHA: needsSha,
    APP_MANIFEST: appManifest,
    SECRET_FILES: secretFiles.join(" "),
    STALE_APP_FILES: staleAppFiles.join(" "),
    DESTINATIONS: destinations.join(" "),
    POSTGRES_HOST: p.postgresHost ?? "",
    MASK: maskFilePath(app),
    EMPTY_MASK,
  };

  const verifyHelper = `app_files_ok() {
  [ -d "$DIR/${ALLOY_CONF_DIR}" ] && [ ! -L "$DIR/${ALLOY_CONF_DIR}" ] || return 1
  [ -f "$DIR/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}" ] || return 1
  [ -f "$DIR/Caddyfile" ] && [ -f "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}" ] && [ -f "$DIR/compose.yaml" ] || return 1
  [ -f "$APP_DIR/.opscrew-files" ] && [ "$(cat "$APP_DIR/.opscrew-files")" = "$APP_MANIFEST" ] || return 1
  [ "$(sum_of "$DIR/${ALLOY_CONF_DIR}/$APP_CONF_NAME")" = "$APP_CFG_SHA" ] || return 1
  [ "$(sum_of "$APP_DIR/${ALLOY_NEEDS_FILE}")" = "$NEEDS_SHA" ] || return 1
  [ "$(cat "$APP_DIR/${ALLOY_DESTINATIONS_FILE}" 2>/dev/null)" = "$DESTINATIONS" ] || return 1
  for f in $SECRET_FILES; do [ -s "$APP_DIR/$f" ] || return 1; done
  [ -z "$POSTGRES_HOST" ] || [ "$(cat "$APP_DIR/${ALLOY_POSTGRES_HOST_FILE}" 2>/dev/null)" = "$POSTGRES_HOST" ] || return 1
  for f in $STALE_APP_FILES; do [ ! -e "$APP_DIR/$f" ] && [ ! -L "$APP_DIR/$f" ] || return 1; done
  [ -d "$DIR/data" ] && [ ! -L "$DIR/data" ] || return 1
  [ -f "$MASK" ] || return 1
  [ "$(cat "$DIR/.env" 2>/dev/null)" = "$(ids)" ] || return 1
  sv=$(cat "$DIR/${ALLOY_SHARED_VERSION_FILE}" 2>/dev/null || printf '0')
  case "$sv" in ''|*[!0-9]*) return 1 ;; esac
  [ "$sv" -eq "$SHARED_VERSION" ] || return 1
  [ "$(sum_of "$DIR/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}")" = "$SERVER_CFG_SHA" ] || return 1
  [ "$(sum_of "$DIR/Caddyfile")" = "$CADDY_SHA" ] || return 1
  [ "$(sum_of "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}")" = "$COMPOSE_TMPL_SHA" ] || return 1
}`;

  const checkBody = `${COMMON_SH}
${verifyHelper}
if [ -e "$DIR/compose.yaml" ]; then echo prev.installed=true; else echo prev.installed=false; fi
if [ "${p.rewrite === true}" != true ] && app_files_ok && all_running; then
  echo state=in-place
else
  echo state=change
fi`;

  const verifyBody = `${COMMON_SH}
${verifyHelper}
app_files_ok && all_running || fail "Grafana Alloy is not running as planned."`;

  const applyBody = `${COMMON_SH}
umask 077
getent passwd "$USER_NAME" >/dev/null 2>&1 || fail "The $USER_NAME user is missing, so OpsCrew cannot run Grafana Alloy as it."
owner=''
if [ "$RUN_AS" = root ]; then
  install -d -m 0700 "$PARENT"
  owner="$(id -u "$USER_NAME"):$(id -g "$USER_NAME")"
fi
${alloySecretReadLines(cloud, postgres).join("\n")}
own_dir "$DIR"
${LOCK_SH}
[ -e "$DIR/.opscrew-alloy.lock" ] || fail "Grafana Alloy was removed from this server while this change waited, so OpsCrew changed nothing. Run the command again."
${VERSION_GUARD_SH}
own_dir "$DIR/data"
own_dir "$DIR/${ALLOY_CONF_DIR}" 0755
own_dir "$DIR/${ALLOY_APPS_DIR}" 0755
own_dir "$APP_DIR" 0750

# Snapshot files before changes so we recreate only when needed.
before_compose=$(sum_of "$DIR/compose.yaml")
before_caddy=$(sum_of "$DIR/Caddyfile")
before_server=$(sum_of "$DIR/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}")
before_app=$(sum_of "$DIR/${ALLOY_CONF_DIR}/$APP_CONF_NAME")
before_secrets=$(for f in $SECRET_FILES; do printf '%s:%s\\n' "$f" "$(sum_of "$APP_DIR/$f")"; done)

# Stage combined conf.d/ and validate with alloy validate BEFORE touching live files.
STAGE="$DIR/.stage-conf.d.$$"
rm -rf "$STAGE"
own_dir "$STAGE" 0755
for existing in "$DIR/${ALLOY_CONF_DIR}"/*.alloy; do
  if [ -f "$existing" ] && [ ! -L "$existing" ]; then
    cp "$existing" "$STAGE/"
  fi
done
printf '%s' "$SERVER_CFG_B64" | base64 -d | put "$STAGE/${ALLOY_SERVER_CONFIG}" 0644
printf '%s' "$APP_CFG_B64" | base64 -d | put "$STAGE/$APP_CONF_NAME" 0644
scan_apps "$ALLOY_VERSION" "$ALLOY_IMAGE"
validate_conf "$STAGE" "$best_img"

# Validation passed: commit staged config files and per-app state/secrets.
mv -f "$STAGE/${ALLOY_SERVER_CONFIG}" "$DIR/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}"
printf '%s' "$CADDY_B64" | base64 -d | put "$DIR/Caddyfile" 0644
printf '%s' "$COMPOSE_TMPL_B64" | base64 -d | put "$DIR/${ALLOY_COMPOSE_TEMPLATE_FILE}" 0644
printf '%s\\n' "$SHARED_VERSION" | put "$DIR/${ALLOY_SHARED_VERSION_FILE}" 0644
mv -f "$STAGE/$APP_CONF_NAME" "$DIR/${ALLOY_CONF_DIR}/$APP_CONF_NAME"
rm -rf "$STAGE"

${alloySecretWriteLines("$APP_DIR", cloud, postgres).join("\n")}
for f in $STALE_APP_FILES; do rm -f "$APP_DIR/$f"; done
printf '%s\\n' "$DESTINATIONS" | put "$APP_DIR/${ALLOY_DESTINATIONS_FILE}" 0644
printf '%s' "$NEEDS_B64" | base64 -d | put "$APP_DIR/${ALLOY_NEEDS_FILE}" 0644

# Ensure the app's masking file exists until the first deploy writes it.
appdir=$(dirname "$MASK")
if [ -L "$appdir" ] || [ -L "$MASK" ]; then fail "$appdir holds a symbolic link; OpsCrew does not follow it."; fi
if [ ! -d "$appdir" ]; then
  install -d -m 0750 "$appdir"
  if [ -n "$owner" ]; then chown "$owner" "$appdir"; fi
fi
if [ ! -e "$MASK" ]; then printf '%s' "$EMPTY_MASK" | put "$MASK"; fi

# Clean up legacy single-app root files when migrating to shared folder layout.
rm -f "$DIR/config.alloy" "$DIR/.opscrew-files" "$DIR/${ALLOY_DESTINATIONS_FILE}" "$DIR/${ALLOY_POSTGRES_HOST_FILE}"
for f in ${ALLOY_SECRET_FILES.join(" ")}; do rm -f "$DIR/$f"; done

ids | put "$DIR/.env"
assemble_compose

after_compose=$(sum_of "$DIR/compose.yaml")
after_caddy=$(sum_of "$DIR/Caddyfile")
after_server=$(sum_of "$DIR/${ALLOY_CONF_DIR}/${ALLOY_SERVER_CONFIG}")
after_app=$(sum_of "$DIR/${ALLOY_CONF_DIR}/$APP_CONF_NAME")
after_secrets=$(for f in $SECRET_FILES; do printf '%s:%s\\n' "$f" "$(sum_of "$APP_DIR/$f")"; done)
recreate=''
if [ "$after_compose" != "$before_compose" ] || [ "$after_caddy" != "$before_caddy" ] || [ "$after_server" != "$before_server" ] || [ "$after_app" != "$before_app" ] || [ "$after_secrets" != "$before_secrets" ] || [ "$(cat "$APP_DIR/.opscrew-files" 2>/dev/null)" != "$APP_MANIFEST" ]; then
  recreate=--force-recreate
fi
# shellcheck disable=SC2086 # recreate is empty or one flag.
compose up -d --remove-orphans --quiet-pull $recreate >/dev/null 2>&1 || fail "Grafana Alloy did not start (docker compose up failed)."
printf '%s\\n' "$APP_MANIFEST" | put "$APP_DIR/.opscrew-files"
i=0
until all_running; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then fail "Grafana Alloy did not keep all its containers running within a minute. See docker compose -p $PROJECT logs on the server."; fi
  sleep 2
done`;

  return {
    check: buildScript("alloy.shared.check", params, checkBody),
    apply: buildScript("alloy.shared.apply", params, applyBody),
    verify: buildScript("alloy.shared.verify", params, verifyBody),
    doing: "starting shared Grafana Alloy",
    timeoutMs: 10 * MINUTE,
    ...(secrets.length > 0 ? { secrets: { names: secrets, required: true } } : {}),
  };
}

/**
 * Generates check/apply/verify scripts for removing one app's part of a shared Alloy (`keepShared: true`)
 * or tearing down the entire shared Alloy when it is the last app (`keepShared: false`).
 */
export function sharedAlloyRemoveScripts(plan: HostPlan, step: HostStep): StepScripts {
  const parsed = SharedAlloyRemoveParamsSchema.safeParse(step.params);
  if (!parsed.success) throw invalid(step, parsed.error.issues[0]?.message ?? "remove params");
  const p = parsed.data;
  if (p.keepData) throw invalid(step, "keepData");
  const appCheck = AppNameSchema.safeParse(plan.app);
  if (!appCheck.success) throw invalid(step, "app");
  const app = appCheck.data;

  const dir = addonDir("alloy", p.runAs);
  const appSubdir = `${dir}/${ALLOY_APPS_DIR}/${app}`;
  const appConf = `${dir}/${ALLOY_CONF_DIR}/app-${app}.alloy`;
  const params = {
    APP: app,
    DIR: dir,
    PARENT: dir.slice(0, dir.lastIndexOf("/")),
    APP_DIR: appSubdir,
    APP_CONF: appConf,
    APP_CONF_NAME: `app-${app}.alloy`,
    RUN_AS: p.runAs,
    USER_NAME: "deploy",
    PROJECT: ADDON_PROJECTS.alloy,
    SHARED_VERSION: p.sharedVersion,
    KEEP_SHARED: p.keepShared,
    MASK: maskFilePath(app),
    ADDONS_ROOT,
  };

  const projectGoneHelper = `label_ids() { docker "$1" ls -aq --filter "label=com.docker.compose.project=$2" 2>/dev/null || true; }
project_gone() {
  [ -z "$(label_ids container "$1")" ] || return 1
  [ -z "$(label_ids network "$1")" ] || return 1
  [ -z "$(label_ids volume "$1")" ]
}
remove_project() {
  if [ -f "$DIR/compose.yaml" ]; then
    docker compose -p "$PROJECT" -f "$DIR/compose.yaml" down --remove-orphans -v >/dev/null 2>&1 || true
  fi
  ids_c=$(label_ids container "$PROJECT"); [ -z "$ids_c" ] || docker rm -f $ids_c >/dev/null 2>&1 || true
  ids_n=$(label_ids network "$PROJECT"); [ -z "$ids_n" ] || docker network rm $ids_n >/dev/null 2>&1 || true
  ids_v=$(label_ids volume "$PROJECT"); [ -z "$ids_v" ] || docker volume rm $ids_v >/dev/null 2>&1 || true
}
remove_all() {
  remove_project
  rm -rf "$DIR"
  rm -f "$MASK"
  if [ -d "$PARENT" ] && [ -z "$(ls -A "$PARENT")" ]; then rmdir "$PARENT"; fi
  if [ "$RUN_AS" = root ] && [ -d "$ADDONS_ROOT" ] && [ -z "$(ls -A "$ADDONS_ROOT")" ]; then
    rmdir "$ADDONS_ROOT"
  fi
}
all_gone() { project_gone "$PROJECT" && [ ! -e "$DIR" ] && [ ! -L "$DIR" ]; }`;

  const checkBody = `${COMMON_SH}
${projectGoneHelper}
if [ "$KEEP_SHARED" = true ]; then
  if [ ! -e "$APP_CONF" ] && [ ! -e "$APP_DIR" ] && [ ! -e "$MASK" ] && { all_running || all_gone; }; then
    echo state=in-place
  else
    echo state=change
  fi
else
  if all_gone && [ ! -e "$MASK" ]; then
    echo state=in-place
  else
    echo state=change
  fi
fi`;

  const verifyBody = `${COMMON_SH}
${projectGoneHelper}
if [ "$KEEP_SHARED" = true ]; then
  [ ! -e "$APP_CONF" ] && [ ! -e "$APP_DIR" ] && [ ! -e "$MASK" ] && { all_running || all_gone; } || fail "This app's Grafana Alloy configuration was not cleanly removed."
else
  all_gone && [ ! -e "$MASK" ] || fail "Grafana Alloy is still on the server."
fi`;

  const applyBody = `${COMMON_SH}
${projectGoneHelper}
owner=''
if [ "$RUN_AS" = root ]; then
  owner="$(id -u "$USER_NAME"):$(id -g "$USER_NAME")"
fi
if [ -d "$DIR" ] && [ ! -L "$DIR" ]; then
  ${LOCK_SH}
  ${VERSION_GUARD_SH}
fi
if [ "$KEEP_SHARED" = true ]; then
  # Stage remaining conf.d files without this app and validate before touching live Alloy.
  STAGE="$DIR/.stage-conf.d.$$"
  rm -rf "$STAGE"
  own_dir "$STAGE" 0755
  if [ -d "$DIR/${ALLOY_CONF_DIR}" ] && [ ! -L "$DIR/${ALLOY_CONF_DIR}" ]; then
    for existing in "$DIR/${ALLOY_CONF_DIR}"/*.alloy; do
      if [ ! -f "$existing" ] || [ -L "$existing" ]; then continue; fi
      if [ "\${existing##*/}" = "$APP_CONF_NAME" ]; then continue; fi
      cp "$existing" "$STAGE/"
    done
  fi
  # The departing app's needs no longer count, so the rest validate with their own image.
  SKIP_NF="$APP_DIR/${ALLOY_NEEDS_FILE}"
  scan_apps
  if [ -n "$best_img" ]; then
    validate_conf "$STAGE" "$best_img"
  fi
  rm -rf "$STAGE"
  rm -f "$APP_CONF" "$MASK"
  rm -rf "$APP_DIR"
  # Re-assemble compose.yaml for the remaining apps and recreate Alloy.
  if ls "$DIR/${ALLOY_APPS_DIR}"/*/${ALLOY_NEEDS_FILE} >/dev/null 2>&1; then
    ids | put "$DIR/.env"
    assemble_compose
    compose up -d --remove-orphans --quiet-pull --force-recreate >/dev/null 2>&1 || fail "Grafana Alloy did not restart for the remaining apps."
    i=0
    until all_running; do
      i=$((i + 1))
      if [ "$i" -ge 30 ]; then fail "Grafana Alloy did not keep all its containers running within a minute."; fi
      sleep 2
    done
  else
    # This was the last app after all (another one left after this plan was made).
    remove_all
  fi
else
  # Guard against another app joining shared Alloy after this final teardown plan was approved.
  if [ -d "$DIR/${ALLOY_APPS_DIR}" ] && [ ! -L "$DIR/${ALLOY_APPS_DIR}" ]; then
    for other in "$DIR/${ALLOY_APPS_DIR}"/*; do
      if [ ! -e "$other" ] && [ ! -L "$other" ]; then continue; fi
      if [ "\${other##*/}" != "$APP" ]; then
        fail "Another app joined Grafana Alloy since this plan was made, so OpsCrew changed nothing. Make a fresh plan."
      fi
    done
  fi
  remove_all
fi`;

  return {
    check: buildScript("alloy.shared.remove.check", params, checkBody),
    apply: buildScript("alloy.shared.remove.apply", params, applyBody),
    verify: buildScript("alloy.shared.remove.verify", params, verifyBody),
    doing: p.keepShared ? "removing this app from shared Grafana Alloy" : "removing Grafana Alloy",
    timeoutMs: 5 * MINUTE,
  };
}
