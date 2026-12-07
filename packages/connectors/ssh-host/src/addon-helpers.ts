// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell templates, not JavaScript templates.
/**
 * Shared shell helper snippets used by both single-app add-on steps (`steps.ts`) and shared
 * multi-app Alloy steps (`alloy-shared.ts`).
 */
import { ALLOY_POSTGRES_HOST_FILE, ALLOY_SECRET_FILES, MONITOR_LOGIN } from "./constants";

/**
 * Shell helpers of the add-on scripts and the monitoring stack's: its Compose project, a file's
 * SHA-256, writing a file or a folder for `$owner` (the deploy user when the step runs as root),
 * and whether every service runs.
 */
export const COMPOSE_HELPERS = `compose() { docker compose -p "$PROJECT" -f "$DIR/compose.yaml" "$@"; }
sum_of() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
put() {
  if [ -L "$1" ]; then fail "$1 is a symbolic link; OpsCrew does not follow it."; fi
  write_file "$1" "\${2:-0600}" "$owner"
}
own_dir() {
  if [ -L "$1" ]; then fail "$1 is a symbolic link; OpsCrew does not follow it."; fi
  install -d -m "\${2:-0700}" "$1"
  if [ -n "$owner" ]; then chown "$owner" "$1"; fi
}
all_running() {
  want=$(compose config --services 2>/dev/null | sort) || return 1
  have=$(compose ps --services --status running 2>/dev/null | sort) || return 1
  [ -n "$want" ] && [ "$want" = "$have" ]
}`;

/** Shell function printing `OPSCREW_DEPLOY_UID` / `OPSCREW_DEPLOY_GID` for Compose `.env`. */
export const IDS_HELPER = `ids() { printf 'OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n' "$(id -u "$USER_NAME")" "$(id -g "$USER_NAME")"; }`;

/** Shell lines reading and validating Alloy's secrets from stdin (never on a command line). */
export function alloySecretReadLines(cloud: boolean, postgres: boolean): string[] {
  const out: string[] = [];
  if (cloud) {
    out.push(
      "token=''",
      "IFS= read -r token || true",
      `case "$token" in ''|*[!A-Za-z0-9+/=_.-]*) token=''; fail 'No valid Grafana Cloud token arrived on standard input, so Grafana Alloy was not set up.' ;; esac`,
    );
  }
  if (postgres) {
    out.push(
      "pgpw=''",
      "IFS= read -r pgpw || true",
      `case "$pgpw" in ''|*[!A-Za-z0-9]*) pgpw=''; fail 'No valid password of the monitoring login arrived on standard input, so Grafana Alloy was not set up.' ;; esac`,
    );
  }
  return out;
}

/** Shell lines writing Alloy's secrets (0600) and optional Postgres host file into `dirVar`. */
export function alloySecretWriteLines(
  dirVar: "$DIR" | "$APP_DIR",
  cloud: boolean,
  postgres: boolean,
): string[] {
  const [cloudFile, postgresFile] = ALLOY_SECRET_FILES;
  const out: string[] = [];
  if (cloud) {
    out.push(`printf '%s' "$token" | put "${dirVar}/${cloudFile}"`, "token=''");
  }
  if (postgres) {
    out.push(
      `printf 'postgresql://${MONITOR_LOGIN}:%s@%s:5432/postgres?sslmode=disable' "$pgpw" "$POSTGRES_HOST" | put "${dirVar}/${postgresFile}"`,
      "pgpw=''",
      `printf '%s\\n' "$POSTGRES_HOST" | put "${dirVar}/${ALLOY_POSTGRES_HOST_FILE}" 0644`,
    );
  }
  return out;
}
