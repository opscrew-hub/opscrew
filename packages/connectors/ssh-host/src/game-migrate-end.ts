// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * `purge-source` and `discard` phases of the `game-migrate` root host step, plus deterministic
 * finish and discard host plan builders (`planGameMigrateFinish`, `planGameMigrateDiscard`)
 * (feature 092, plan.md D4 & D6, spec FR-9228, FR-9229, SC-9209, T9208).
 *
 * Security & safety invariants:
 * - Every mutating `apply` script inlines `GAME_MIGRATE_DIR_AND_LOCK_HELPERS` and holds
 *   `flock -n 9` on `<id>/lock` for its entire lifetime.
 * - All external/dynamic values passed to `awk` travel strictly via `ENVIRON[...]` (never `awk -v`).
 * - Every ancestor and target path is checked with `[ ! -L ... ]` BEFORE any deletion; any
 *   symbolic link fails closed with zero deletions.
 * - Every filesystem deletion uses `rm -rf --one-file-system --`.
 * - Deletions inside the `deploy`-writable `/srv/apps/<app>` tree run via `runuser -u deploy`
 *   (falling back to root only if Docker created a root-owned bind-mount directory after
 *   re-verifying zero symlinks on every prefix).
 * - Every `docker compose` invocation pins `-p "$APP" -f "$COMPOSE_FILE"` and refuses Compose
 *   override files.
 * - `purge-source` refuses in both `check` and `apply` while the backup archive's SHA-256 differs
 *   from `state.json`, while `state.json` is aborted/rolled-back, or while the destination is not
 *   running.
 * - `discard` refuses in both `check` and `apply` unless `state.json` exists, matches this
 *   migration's identity, says `aborted` or `rolled-back`, and the destination is not running.
 * - Constitution IV: never reads or prints game file contents, archive bytes, or secrets.
 */
import { OpsCrewError } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import {
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  GAME_MIGRATE_ROOT_DIR,
  type GameMigrateStepParams,
  gameMigrateAppDir,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateLockPath,
  gameMigrateManifestPath,
  gameMigrateStatePath,
  parseGameMigrateStepParams,
} from "./game-migrate";
import { GAME_MIGRATE_ARCHIVE_VERIFY_HELPER } from "./game-migrate-copy";
import { gameMigrateMarkerPath } from "./game-migrate-hold";
import { type LinuxGsmFacts, linuxGsmUnitName, linuxGsmUser, planLinuxGsm } from "./linuxgsm";
import { buildScript, FAIL_FUNCTION, shellQuote } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

export type GameMigrateEndPhase = "purge-source" | "discard";

const MINUTE = 60_000;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_BACKUP_SEGMENTS = new Set([".ssh", ".git", "secrets"]);

function assertSafeRelativeSubdir(raw: string, label: string): string {
  if (raw.length === 0 || raw.startsWith("/") || raw.includes("\\") || /[\r\n\0]/.test(raw)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid ${label} "${raw}".`);
  }
  const segs = raw.split("/");
  for (const seg of segs) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      !SAFE_SEGMENT_RE.test(seg) ||
      FORBIDDEN_BACKUP_SEGMENTS.has(seg.toLowerCase())
    ) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid ${label} "${raw}".`);
    }
  }
  return raw;
}

/** Docker game agent world backups folder: `/srv/apps/<app>/game-backups/<backupDir>`. */
export function gameMigrateDockerBackupDir(app: string, backupDir: string): string {
  AppNameSchema.parse(app);
  return `${APPS_DIR}/${app}/game-backups/${assertSafeRelativeSubdir(backupDir, "dockerBackupDir")}`;
}

/** Docker game agent control folder: `/srv/apps/<app>/game-control/<dataDir>`. */
export function gameMigrateDockerControlDir(app: string, dataDir: string): string {
  AppNameSchema.parse(app);
  return `${APPS_DIR}/${app}/game-control/${assertSafeRelativeSubdir(dataDir, "dockerDataDir")}`;
}

/** Docker game agent typed-config recovery folder: `/srv/apps/<app>/game-config-recovery/<dataDir>`. */
export function gameMigrateDockerRecoveryDir(app: string, dataDir: string): string {
  AppNameSchema.parse(app);
  return `${APPS_DIR}/${app}/game-config-recovery/${assertSafeRelativeSubdir(dataDir, "dockerDataDir")}`;
}

/** Extracts `<dataDir>` from a validated Docker game root (`/srv/apps/<app>/game-data/<dataDir>`). */
function dockerDataDirOf(app: string, dockerRoot: string): string {
  const prefix = `${APPS_DIR}/${app}/game-data/`;
  if (!dockerRoot.startsWith(prefix)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Docker game data root "${dockerRoot}" must start with "${prefix}".`,
    );
  }
  return assertSafeRelativeSubdir(dockerRoot.slice(prefix.length), "dockerDataDir");
}

/** Returns every ancestor path from `/srv` down to `target` inclusive for symlink validation. */
function pathPrefixesFromSrv(target: string): string[] {
  const parts = target.split("/").filter(Boolean);
  const prefixes: string[] = [];
  let cur = "";
  for (const part of parts) {
    cur = `${cur}/${part}`;
    prefixes.push(cur);
  }
  return prefixes;
}

/** Deduplicates a list of paths while preserving order. */
function uniquePaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function renderNoLinkChecks(paths: readonly string[], label: string): string {
  const quoted = uniquePaths(paths)
    .map((p) => shellQuote(p))
    .join(" ");
  return `for _gm_p in ${quoted}; do
  [ ! -L "$_gm_p" ] || fail "Refusing a symbolic link at $_gm_p in the ${label} path."
done`;
}

/**
 * Pure POSIX `awk` (compatible with `mawk 1.3.4`, `gawk`, BusyBox `awk`) that validates
 * `<id>/state.json` is a well-formed JSON object matching `MIGRATION_ID`, `APP`, `FROM_RUNTIME`,
 * and `TO_RUNTIME`, and prints its top-level `"status"` string. Never reads nested objects or
 * arrays as top-level keys and never uses `awk -v`.
 */
const STATE_STATUS_HELPER = `read_verified_state_status() {
  [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ] || return 2
  MIGRATION_ID="$MIGRATION_ID" APP="$APP" FROM_RUNTIME="$FROM_RUNTIME" TO_RUNTIME="$TO_RUNTIME" awk '
    function read_str(s, pos,    i, c, esc, out, len) {
      len = length(s)
      esc = 0; out = ""
      for (i = pos + 1; i <= len; i++) {
        c = substr(s, i, 1)
        if (esc) { out = out c; esc = 0; continue }
        if (c == "\\\\") { esc = 1; continue }
        if (c == "\\"") {
          _str_val = out
          _str_end = i
          return 1
        }
        out = out c
      }
      return 0
    }
    { buf = buf $0 "\\n" }
    END {
      sub(/^[ \\t\\r\\n]+/, "", buf)
      sub(/[ \\t\\r\\n]+$/, "", buf)
      len = length(buf)
      if (len < 2 || substr(buf, 1, 1) != "{" || substr(buf, len, 1) != "}") exit 2
      depth = 0; arr = 0; i = 1; expect_val_for = ""
      while (i <= len) {
        c = substr(buf, i, 1)
        if (c == " " || c == "\\t" || c == "\\r" || c == "\\n") { i++; continue }
        if (c == "\\"") {
          if (!read_str(buf, i)) exit 2
          if (depth == 1 && arr == 0) {
            if (expect_val_for != "") {
              fields[expect_val_for] = _str_val
              expect_val_for = ""
            } else {
              j = _str_end + 1
              while (j <= len && index(" \\t\\r\\n", substr(buf, j, 1)) > 0) j++
              if (j <= len && substr(buf, j, 1) == ":") {
                expect_val_for = _str_val
                i = j + 1
                continue
              }
            }
          }
          i = _str_end + 1
          continue
        }
        if (depth == 1 && arr == 0 && expect_val_for != "") {
          expect_val_for = ""
        }
        if (c == "{") { depth++; i++; continue }
        if (c == "}") {
          depth--
          if (depth < 0) exit 2
          if (depth == 0 && i < len) exit 2
          i++; continue
        }
        if (c == "[") { arr++; i++; continue }
        if (c == "]") {
          arr--
          if (arr < 0) exit 2
          i++; continue
        }
        if (c == "," && depth == 1 && arr == 0) { expect_val_for = "" }
        i++
      }
      if (depth != 0 || arr != 0) exit 2
      if (fields["id"] != ENVIRON["MIGRATION_ID"]) exit 3
      if (fields["app"] != ENVIRON["APP"]) exit 3
      if (fields["fromRuntime"] != ENVIRON["FROM_RUNTIME"]) exit 3
      if (fields["toRuntime"] != ENVIRON["TO_RUNTIME"]) exit 3
      if (fields["status"] == "") exit 3
      print fields["status"]
    }' "$STATE_FILE"
}`;

/** Shared Docker container query & Compose override helpers (all values via `ENVIRON[...]`). */
const DOCKER_END_HELPERS = `no_target_containers_exist() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  found=$(printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"] }
    index(svcs, " " $1 " ") > 0 { print $1 }')
  [ -z "$found" ]
}
no_target_containers_running() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  found=$(printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"] }
    $2 == "running" && index(svcs, " " $1 " ") > 0 { print $1 }')
  [ -z "$found" ]
}
all_target_containers_running() {
  command -v docker >/dev/null 2>&1 || return 1
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  missing=$(printf '%s\\n' "$out" | SVCS="$DOCKER_SERVICES" awk -F'|' '
    BEGIN {
      n = split(ENVIRON["SVCS"], arr, /[[:space:]]+/)
      for (i = 1; i <= n; i++) if (arr[i] != "") need[arr[i]] = 1
    }
    $2 == "running" { running[$1] = 1 }
    END {
      for (s in need) if (!(s in running)) print s
    }')
  [ -z "$missing" ]
}
target_container_ids() {
  command -v docker >/dev/null 2>&1 || return 0
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.ID}}|{{.Label "com.docker.compose.service"}}' 2>/dev/null) || return 1
  printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"] }
    $1 != "" && index(svcs, " " $2 " ") > 0 { print $1 }'
}
check_no_compose_override() {
  for ov in "$APP_DIR/compose.override.yaml" "$APP_DIR/compose.override.yml" "$APP_DIR/docker-compose.override.yaml" "$APP_DIR/docker-compose.override.yml"; do
    if [ -e "$ov" ] || [ -L "$ov" ]; then
      fail "Refusing Compose override file $ov; remove it before purging the Docker source."
    fi
  done
}`;

/** Shared native LinuxGSM running-state helpers. */
const NATIVE_END_HELPERS = `native_unit_running() {
  command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null
}
no_game_processes() {
  pids=$(pgrep -u "$GAME_USER" 2>/dev/null || true)
  [ -z "$pids" ]
}`;

/**
 * Safe symlink-refusing removal helpers using `rm -rf --one-file-system --`:
 * - `safe_rm_deploy_target <target> <ancestor_prefixes...>` removes a path inside `/srv/apps/<app>`
 *   as `deploy` via `runuser`, falling back to root only for Docker-created root-owned mount
 *   directories after re-verifying zero symlinks on every prefix.
 * - `safe_rm_root_target <target> <ancestor_prefixes...>` removes root-owned paths (`$MOVE_DIR`).
 */
const SAFE_RM_HELPERS = `safe_rm_deploy_target() {
  _sr_target=$1
  shift
  for _sr_p in "$@"; do
    [ ! -L "$_sr_p" ] || fail "Refusing a symbolic link at $_sr_p before deleting $_sr_target."
  done
  [ ! -L "$_sr_target" ] || fail "Refusing a symbolic link at $_sr_target."
  if [ ! -e "$_sr_target" ]; then return 0; fi
  _sr_deploy_uid=$(id -u deploy 2>/dev/null || echo '')
  [ -n "$_sr_deploy_uid" ] || fail "The deploy user does not exist on this server."
  if ! runuser -u deploy -- /bin/sh -c 'set -eu; [ ! -L "$1" ] || exit 3; rm -rf --one-file-system -- "$1"' opscrew "$_sr_target" </dev/null; then
    _sr_t_uid=$(stat -c '%u' "$_sr_target" 2>/dev/null || echo '')
    _sr_p_uid=$(stat -c '%u' "$(dirname "$_sr_target")" 2>/dev/null || echo '')
    if [ "$_sr_t_uid" = "0" ] || [ "$_sr_p_uid" = "0" ]; then
      for _sr_p in "$@"; do
        [ ! -L "$_sr_p" ] || fail "Refusing a symbolic link at $_sr_p before deleting $_sr_target."
      done
      [ ! -L "$_sr_target" ] || fail "Refusing a symbolic link at $_sr_target."
      rm -rf --one-file-system -- "$_sr_target" ||
        fail "Could not delete $_sr_target: check whether a filesystem is mounted there, then try again."
    else
      fail "Could not delete $_sr_target as deploy: check permissions or whether a filesystem is mounted there, then try again."
    fi
  fi
  [ ! -e "$_sr_target" ] && [ ! -L "$_sr_target" ] || fail "$_sr_target still exists after deletion."
}
safe_rm_root_target() {
  _sr_target=$1
  shift
  for _sr_p in "$@"; do
    [ ! -L "$_sr_p" ] || fail "Refusing a symbolic link at $_sr_p before deleting $_sr_target."
  done
  [ ! -L "$_sr_target" ] || fail "Refusing a symbolic link at $_sr_target."
  if [ ! -e "$_sr_target" ]; then return 0; fi
  rm -rf --one-file-system -- "$_sr_target" ||
    fail "Could not delete $_sr_target: check whether a filesystem is mounted there, then try again."
  [ ! -e "$_sr_target" ] && [ ! -L "$_sr_target" ] || fail "$_sr_target still exists after deletion."
}`;

function quotedArgs(paths: readonly string[]): string {
  return paths.map((p) => shellQuote(p)).join(" ");
}

function commonEndParams(p: GameMigrateStepParams) {
  const appDir = `${APPS_DIR}/${p.app}`;
  const moveDir = gameMigrateDir(p.app, p.id);
  const dockerRoot = p.fromRuntime === "docker" ? p.fromRoot : p.toRoot;
  const dockerDataDir = dockerDataDirOf(p.app, dockerRoot);
  const dockerBackupRoot =
    p.dockerBackupDir !== undefined ? gameMigrateDockerBackupDir(p.app, p.dockerBackupDir) : "";
  return {
    APP: p.app,
    ENVIRONMENT: p.environment,
    MIGRATION_ID: p.id,
    FROM_RUNTIME: p.fromRuntime,
    TO_RUNTIME: p.toRuntime,
    SOURCE_ROOT: p.fromRoot,
    DEST_ROOT: p.toRoot,
    APPS_DIR,
    APP_DIR: appDir,
    COMPOSE_FILE: `${appDir}/compose.yaml`,
    MARKER_FILE: gameMigrateMarkerPath(p.app),
    DOCKER_SERVICES: p.dockerServices,
    DOCKER_BACKUP_ROOT: dockerBackupRoot,
    DOCKER_CONTROL_ROOT: gameMigrateDockerControlDir(p.app, dockerDataDir),
    DOCKER_RECOVERY_ROOT: gameMigrateDockerRecoveryDir(p.app, dockerDataDir),
    UNIT_NAME: linuxGsmUnitName(p.app),
    GAME_USER: linuxGsmUser(p.app),
    MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
    MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
    MOVE_DIR: moveDir,
    LOCK_FILE: gameMigrateLockPath(p.app, p.id),
    STATE_FILE: gameMigrateStatePath(p.app, p.id),
    ARCHIVE_FILE: gameMigrateArchivePath(p.app, p.id),
    ARCHIVE_SHA_FILE: gameMigrateArchiveShaPath(p.app, p.id),
    MANIFEST_FILE: gameMigrateManifestPath(p.app, p.id),
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: `purge-source` (FR-9228, SC-9209, T9208)

function purgeSourceScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonEndParams(p);
  const movePrefixes = pathPrefixesFromSrv(vars.MOVE_DIR);

  const dockerTargets: Array<{ label: string; path: string; prefixes: string[] }> =
    p.fromRuntime === "docker"
      ? [
          {
            label: "Docker game data",
            path: vars.SOURCE_ROOT,
            prefixes: pathPrefixesFromSrv(vars.SOURCE_ROOT),
          },
          ...(vars.DOCKER_BACKUP_ROOT !== ""
            ? [
                {
                  label: "Docker game backups",
                  path: vars.DOCKER_BACKUP_ROOT,
                  prefixes: pathPrefixesFromSrv(vars.DOCKER_BACKUP_ROOT),
                },
              ]
            : []),
          {
            label: "Docker game control",
            path: vars.DOCKER_CONTROL_ROOT,
            prefixes: pathPrefixesFromSrv(vars.DOCKER_CONTROL_ROOT),
          },
          {
            label: "Docker game config recovery",
            path: vars.DOCKER_RECOVERY_ROOT,
            prefixes: pathPrefixesFromSrv(vars.DOCKER_RECOVERY_ROOT),
          },
          {
            label: "Docker move marker",
            path: vars.MARKER_FILE,
            prefixes: pathPrefixesFromSrv(vars.MARKER_FILE),
          },
        ]
      : [];

  const allGuardedPaths = uniquePaths([
    ...movePrefixes,
    ...(p.fromRuntime === "docker"
      ? [...pathPrefixesFromSrv(vars.COMPOSE_FILE), ...dockerTargets.flatMap((t) => t.prefixes)]
      : []),
  ]);

  const allTargetsAbsentExpr =
    p.fromRuntime === "docker"
      ? [
          '[ ! -e "$MOVE_DIR" ]',
          "no_target_containers_exist",
          ...dockerTargets.map((t) => `[ ! -e ${shellQuote(t.path)} ]`),
        ].join(" && ")
      : '[ ! -e "$MOVE_DIR" ]';

  const destinationRunningCheck =
    p.toRuntime === "linuxgsm"
      ? `command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to confirm the native destination $UNIT_NAME is running."
native_unit_running || fail "Refusing to purge the Docker source: native destination $UNIT_NAME is not running."`
      : `command -v docker >/dev/null 2>&1 || fail "Docker is required to confirm the Docker destination services ($DOCKER_SERVICES) are running."
all_target_containers_running || fail "Refusing to purge the native source: Docker destination services ($DOCKER_SERVICES) are not all running."`;

  const stateGuardCheck = `state_status=$(read_verified_state_status) ||
  fail "Refusing to purge: migration state file $STATE_FILE is missing, corrupt, or does not match $APP ($MIGRATION_ID)."
case "$state_status" in
  aborted|rolled-back)
    fail "Refusing to purge the source: migration $MIGRATION_ID is \\"$state_status\\". Use opscrew game migrate --discard to remove the failed attempt instead."
    ;;
esac`;

  const dockerPurgeApply =
    p.fromRuntime === "docker"
      ? `check_no_compose_override
if command -v docker >/dev/null 2>&1 && ! no_target_containers_exist; then
  if [ -f "$COMPOSE_FILE" ]; then
    # shellcheck disable=SC2086 # DOCKER_SERVICES is validated by ServiceNameSchema.
    (cd "$APP_DIR" && docker compose -p "$APP" -f "$COMPOSE_FILE" rm --stop --force $DOCKER_SERVICES)
  fi
  if ! no_target_containers_exist; then
    leftover_ids=$(target_container_ids)
    if [ -n "$leftover_ids" ]; then
      # shellcheck disable=SC2086 # container IDs come from docker ps -a filtered by project & approved services.
      docker rm -f $leftover_ids >/dev/null
    fi
  fi
  no_target_containers_exist || fail "Could not remove held Docker containers for $DOCKER_SERVICES."
fi
${dockerTargets
  .map((t) => `safe_rm_deploy_target ${shellQuote(t.path)} ${quotedArgs(t.prefixes)}`)
  .join("\n")}`
      : "";

  const dockerVerify =
    p.fromRuntime === "docker"
      ? `no_target_containers_exist || fail "Held Docker containers for $DOCKER_SERVICES still exist." 5
${dockerTargets
  .map(
    (t) =>
      `[ ! -e ${shellQuote(t.path)} ] && [ ! -L ${shellQuote(t.path)} ] || fail "${t.label} path ${t.path} still exists after purge." 5`,
  )
  .join("\n")}`
      : "";

  return {
    check: buildScript(
      "game-migrate.purge-source.check",
      vars,
      `${FAIL_FUNCTION}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
if ${allTargetsAbsentExpr}; then
  echo state=in-place
  exit 0
fi
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
${stateGuardCheck}
${destinationRunningCheck}
echo state=change`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.purge-source.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${SAFE_RM_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
if ${allTargetsAbsentExpr}; then
  exit 0
fi
[ -d "$MOVE_DIR" ] || fail "Refusing to purge: migration folder $MOVE_DIR is missing, so the backup archive cannot be verified."
acquire_move_lock
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
${stateGuardCheck}
${destinationRunningCheck}
${dockerPurgeApply}
safe_rm_root_target "$MOVE_DIR" ${quotedArgs(movePrefixes)}`,
    ),
    verify: buildScript(
      "game-migrate.purge-source.verify",
      vars,
      `${FAIL_FUNCTION}
${DOCKER_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
${dockerVerify}
[ ! -e "$MOVE_DIR" ] && [ ! -L "$MOVE_DIR" ] || fail "Migration folder $MOVE_DIR still exists after purge." 5`,
    ),
    doing:
      p.fromRuntime === "docker"
        ? `purging Docker game source and migration backup for "${p.app}"`
        : `removing migration backup folder for "${p.app}"`,
    timeoutMs: 10 * MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: `discard` (FR-9229, SC-9209, T9208)

function discardScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonEndParams(p);
  const movePrefixes = pathPrefixesFromSrv(vars.MOVE_DIR);
  const destPrefixes = p.toRuntime === "docker" ? pathPrefixesFromSrv(vars.DEST_ROOT) : [];

  const allGuardedPaths = uniquePaths([...movePrefixes, ...destPrefixes]);

  const allTargetsAbsentExpr =
    p.toRuntime === "docker"
      ? '[ ! -e "$MOVE_DIR" ] && [ ! -e "$DEST_ROOT" ]'
      : '[ ! -e "$MOVE_DIR" ]';

  const discardStatusCheck = `state_status=$(read_verified_state_status) ||
  fail "Refusing to discard: migration state file $STATE_FILE is missing, corrupt, or does not match $APP ($MIGRATION_ID)."
case "$state_status" in
  aborted|rolled-back) ;;
  *)
    fail "Refusing to discard migration $MIGRATION_ID: state is \\"$state_status\\" (only aborted or rolled-back attempts may be discarded)."
    ;;
esac`;

  const destinationStoppedCheck =
    p.toRuntime === "docker"
      ? `no_target_containers_running || fail "Refusing to discard $DEST_ROOT: Docker destination services ($DOCKER_SERVICES) are still running."`
      : `! native_unit_running || fail "Refusing to discard migration $MIGRATION_ID: native destination $UNIT_NAME is still running."
no_game_processes || fail "Refusing to discard migration $MIGRATION_ID: processes of $GAME_USER are still running."`;

  const dockerDestRemove =
    p.toRuntime === "docker"
      ? `safe_rm_deploy_target "$DEST_ROOT" ${quotedArgs(destPrefixes)}`
      : "";

  const dockerDestVerify =
    p.toRuntime === "docker"
      ? `[ ! -e "$DEST_ROOT" ] && [ ! -L "$DEST_ROOT" ] || fail "Discarded destination folder $DEST_ROOT still exists." 5`
      : "";

  return {
    check: buildScript(
      "game-migrate.discard.check",
      vars,
      `${FAIL_FUNCTION}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "discard")}
if ${allTargetsAbsentExpr}; then
  echo state=in-place
  exit 0
fi
${discardStatusCheck}
${destinationStoppedCheck}
echo state=change`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.discard.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${SAFE_RM_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "discard")}
if ${allTargetsAbsentExpr}; then
  exit 0
fi
[ -d "$MOVE_DIR" ] || fail "Refusing to discard: migration folder $MOVE_DIR is missing, so its state cannot be verified."
acquire_move_lock
${discardStatusCheck}
${destinationStoppedCheck}
${dockerDestRemove}
safe_rm_root_target "$MOVE_DIR" ${quotedArgs(movePrefixes)}`,
    ),
    verify: buildScript(
      "game-migrate.discard.verify",
      vars,
      `${FAIL_FUNCTION}
${renderNoLinkChecks(allGuardedPaths, "discard")}
${dockerDestVerify}
[ ! -e "$MOVE_DIR" ] && [ ! -L "$MOVE_DIR" ] || fail "Discarded migration folder $MOVE_DIR still exists." 5`,
    ),
    doing: `discarding failed game migration attempt "${p.id}" for "${p.app}"`,
    timeoutMs: 10 * MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// Finish & Discard host plan builders (plan.md D4, FR-9228, FR-9229, T9208)

export interface PlanGameMigrateFinishOptions {
  /**
   * Optional inspected LinuxGSM facts for a native source. When omitted for a native source,
   * both the native agent removal (with `keepBounds: true`) and `linuxgsm` removal (with
   * `purgeData: true`) are scheduled before `game-migrate` (`purge-source`).
   */
  readonly currentLinuxGsm?: LinuxGsmFacts | undefined;
  /**
   * Whether to keep `/etc/opscrew/game-agent/<app>/bounds.json` when removing the native agent.
   * Defaults to `true` because the Docker destination's agent uses that bounds manifest.
   */
  readonly keepAgentBounds?: boolean | undefined;
}

/**
 * Builds the deterministic, hash-bindable finish {@link HostPlan} (`--finish`, FR-9228, D4):
 * - For a native source (`fromRuntime === "linuxgsm"`), schedules the native agent removal
 *   (keeping `/etc/opscrew/game-agent/<app>/bounds.json` for the Docker destination) and the
 *   `linuxgsm` removal with `purgeData: true` FIRST, followed by `game-migrate` (`purge-source`)
 *   to remove the move's folder.
 * - For a Docker source (`fromRuntime === "docker"`), schedules `game-migrate` (`purge-source`)
 *   to remove any recreated held containers, the Docker source folders and marker, and the move's
 *   folder.
 */
export function planGameMigrateFinish(
  rawParams: GameMigrateStepParams,
  options: PlanGameMigrateFinishOptions = {},
): HostPlan {
  const p = parseGameMigrateStepParams({ ...rawParams, phase: "purge-source" });
  const purgeStep: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: "change",
    title:
      p.fromRuntime === "docker"
        ? `Purge Docker game source data and migration backup for "${p.app}" (${p.id})`
        : `Remove migration backup folder for "${p.app}" (${p.id})`,
    params: p,
  };

  const steps: HostStep[] =
    p.fromRuntime === "linuxgsm"
      ? [
          ...planLinuxGsm({
            app: p.app,
            enabled: false,
            purgeData: true,
            keepAgentBounds: options.keepAgentBounds ?? true,
            current: options.currentLinuxGsm ?? {
              userPresent: true,
              homePresent: true,
              tmuxDirPresent: true,
              serverScriptPresent: true,
              gameFilesPresent: true,
              unitActive: false,
              nativeAgentPresent: true,
            },
          }).steps,
          purgeStep,
        ]
      : [purgeStep];

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    findings: [],
    steps,
  };
}

export interface PlanGameMigrateDiscardOptions {
  /**
   * Optional inspected LinuxGSM facts for a native destination. When present with
   * `nativeAgentPresent: true`, removes the native agent (keeping the Docker source's bounds
   * manifest) before removing LinuxGSM with `purgeData: true`.
   */
  readonly currentLinuxGsm?: LinuxGsmFacts | undefined;
  /**
   * Whether to keep `/etc/opscrew/game-agent/<app>/bounds.json` when removing a native agent.
   * Defaults to `true` because the running Docker source uses that bounds manifest.
   */
  readonly keepAgentBounds?: boolean | undefined;
}

/**
 * Builds the deterministic, hash-bindable discard {@link HostPlan} (`--discard`, FR-9229):
 * - For a native destination (`toRuntime === "linuxgsm"`), schedules the `linuxgsm` removal with
 *   `purgeData: true` (and native agent removal keeping bounds when installed) FIRST, followed by
 *   `game-migrate` (`discard`) to remove the attempt's folder.
 * - For a Docker destination (`toRuntime === "docker"`), schedules `game-migrate` (`discard`) to
 *   remove the destination folder filled by that attempt and then that attempt's folder.
 */
export function planGameMigrateDiscard(
  rawParams: GameMigrateStepParams,
  options: PlanGameMigrateDiscardOptions = {},
): HostPlan {
  const p = parseGameMigrateStepParams({ ...rawParams, phase: "discard" });
  const discardStep: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: "change",
    title:
      p.toRuntime === "docker"
        ? `Discard aborted migration copy in ${p.toRoot} and attempt folder for "${p.app}" (${p.id})`
        : `Remove discarded migration attempt folder for "${p.app}" (${p.id})`,
    params: p,
  };

  const steps: HostStep[] =
    p.toRuntime === "linuxgsm"
      ? [
          ...planLinuxGsm({
            app: p.app,
            enabled: false,
            purgeData: true,
            keepAgentBounds: options.keepAgentBounds ?? true,
            current: options.currentLinuxGsm,
          }).steps,
          discardStep,
        ]
      : [discardStep];

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    findings: [],
    steps,
  };
}

/** Dispatches `purge-source` and `discard` of the `game-migrate` host step. */
export function gameMigrateEndScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateEndPhase,
): StepScripts {
  if (params.phase !== phase) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "game-migrate" step has phase "${params.phase}", which does not match requested phase "${phase}".`,
    );
  }
  const p = parseGameMigrateStepParams(params);
  if (phase === "purge-source") {
    return purgeSourceScripts(p);
  }
  return discardScripts(p);
}
