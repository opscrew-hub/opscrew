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
 * - Deletions inside the `deploy`-writable `/srv/apps/<app>` tree run exclusively via
 *   `runuser -u deploy` with NO root fallback (eliminating TOCTOU races on deploy-owned trees).
 * - Every `docker compose` invocation pins `-p "$APP" -f "$COMPOSE_FILE"` and refuses Compose
 *   override files.
 * - `purge-source` enforces an explicit state allowlist (`cut-over` or `purging`), verifies the
 *   archive SHA-256 against `state.json`, and verifies the destination is running before any
 *   deletion. Before deleting any source data, it records `status: "purging"` in `state.json` so
 *   an interruption mid-cleanup of `$MOVE_DIR` can resume cleanly without wedging.
 * - `planGameMigrateFinish` (native source) and `planGameMigrateDiscard` (native destination)
 *   place a hash-bound `guardOnly: true` `game-migrate` pre-check step FIRST, before any
 *   `game-agent` or `linuxgsm` (`purgeData: true`) removal step can execute, require inspected
 *   `currentLinuxGsm` facts (never fabricating them), and mark the returned `HostPlan` with
 *   `deleteData: true` (enforced by `stepScripts` for `allowDestroy` gating).
 * - `discard` refuses in both `check` and `apply` unless `state.json` exists, matches this
 *   migration's identity, says `aborted` or `rolled-back`, and the destination is stopped.
 * - Constitution IV: never reads or prints game file contents, archive bytes, or secrets.
 */
import { OpsCrewError } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import {
  dockerBackupDirIssue,
  dockerDataDirIssue,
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

/** Docker game agent world backups folder: `/srv/apps/<app>/game-backups/<backupDir>`. */
export function gameMigrateDockerBackupDir(app: string, backupDir: string): string {
  AppNameSchema.parse(app);
  const issue = dockerBackupDirIssue(backupDir);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid dockerBackupDir "${backupDir}": ${issue}.`);
  }
  return `${APPS_DIR}/${app}/game-backups/${backupDir}`;
}

/** Docker game agent control folder: `/srv/apps/<app>/game-control/<dataDir>`. */
export function gameMigrateDockerControlDir(app: string, dataDir: string): string {
  AppNameSchema.parse(app);
  const issue = dockerDataDirIssue(dataDir);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid dockerDataDir "${dataDir}": ${issue}.`);
  }
  return `${APPS_DIR}/${app}/game-control/${dataDir}`;
}

/** Docker game agent typed-config recovery folder: `/srv/apps/<app>/game-config-recovery/<dataDir>`. */
export function gameMigrateDockerRecoveryDir(app: string, dataDir: string): string {
  AppNameSchema.parse(app);
  const issue = dockerDataDirIssue(dataDir);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid dockerDataDir "${dataDir}": ${issue}.`);
  }
  return `${APPS_DIR}/${app}/game-config-recovery/${dataDir}`;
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
  const dataDir = dockerRoot.slice(prefix.length);
  const issue = dockerDataDirIssue(dataDir);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid dockerDataDir "${dataDir}": ${issue}.`);
  }
  return dataDir;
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
  [ -n "$DOCKER_SERVICES" ] || return 1
  command -v docker >/dev/null 2>&1 || return 1
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  missing=$(printf '%s\\n' "$out" | SVCS="$DOCKER_SERVICES" awk -F'|' '
    BEGIN {
      n = split(ENVIRON["SVCS"], arr, /[[:space:]]+/)
      count = 0
      for (i = 1; i <= n; i++) if (arr[i] != "") { need[arr[i]] = 1; count++ }
    }
    $2 == "running" { running[$1] = 1 }
    END {
      if (count == 0) { print "__empty__"; exit }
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
 *   exclusively as `deploy` via `runuser` (zero root fallback, preventing TOCTOU symlink races in
 *   deploy-writable trees).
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
  runuser -u deploy -- /bin/sh -c 'set -eu; [ ! -L "$1" ] || exit 3; rm -rf --one-file-system -- "$1"' opscrew "$_sr_target" </dev/null ||
    fail "Could not delete $_sr_target as deploy. If Docker created it as root, change its owner to deploy (or check for a mounted filesystem), then run the command again."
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

  // Explicit allowlist: only post-cutover (`cut-over`) or already-committed partial purge
  // (`purging`) states may proceed. Any other state (`in-progress`, `aborted`, `rolled-back`,
  // `finished`, missing, corrupt, mismatched) fails closed before any deletion.
  const stateAndArchiveCheck = `state_status=$(read_verified_state_status) ||
  fail "Refusing to purge: migration state file $STATE_FILE is missing, corrupt, or does not match $APP ($MIGRATION_ID)."
case "$state_status" in
  cut-over|purging) ;;
  *)
    fail "Refusing to purge the source: migration $MIGRATION_ID has status \\"$state_status\\" (only cut-over or purging migrations may be purged)."
    ;;
esac
if [ "$state_status" = cut-over ] || [ -e "$ARCHIVE_FILE" ]; then
  verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
fi`;

  // Guard-only mode: runs BEFORE native `game-agent` and `linuxgsm` (`purgeData: true`) removal
  // steps in `planGameMigrateFinish`. NEVER short-circuits when `$MOVE_DIR` is absent (which
  // would let `linuxgsm` purge native data unguarded on a wrong id or deleted move folder).
  // Verifies archive SHA-256, allowlisted state, and running destination, then commits
  // `status: "purging"` into `state.json` under `flock -n 9` with ZERO deletions.
  if (p.guardOnly === true) {
    return {
      check: buildScript(
        "game-migrate.purge-source.guard.check",
        vars,
        `${FAIL_FUNCTION}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
[ -d "$MOVE_DIR" ] || fail "Refusing to purge: migration folder $MOVE_DIR is missing, so the backup archive and state cannot be verified."
${stateAndArchiveCheck}
${destinationRunningCheck}
if [ "$state_status" = purging ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
        { tolerant: true },
      ),
      apply: buildScript(
        "game-migrate.purge-source.guard.apply",
        vars,
        `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
[ -d "$MOVE_DIR" ] || fail "Refusing to purge: migration folder $MOVE_DIR is missing, so the backup archive and state cannot be verified."
acquire_move_lock
${stateAndArchiveCheck}
${destinationRunningCheck}
if [ "$state_status" != purging ]; then
  update_move_state purge-source started "" purging
fi`,
        { finishes: true },
      ),
      verify: buildScript(
        "game-migrate.purge-source.guard.verify",
        vars,
        `${FAIL_FUNCTION}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "purge-source")}
[ -d "$MOVE_DIR" ] || fail "Refusing to purge: migration folder $MOVE_DIR is missing after guard." 5
${stateAndArchiveCheck}
[ "$state_status" = purging ] || fail "Migration state $STATE_FILE did not enter purging state." 5
${destinationRunningCheck}`,
      ),
      doing: `verifying migration archive and running destination before purging "${p.app}"`,
      timeoutMs: 2 * MINUTE,
    };
  }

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
${stateAndArchiveCheck}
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
${stateAndArchiveCheck}
${destinationRunningCheck}
if [ "$state_status" != purging ]; then
  update_move_state purge-source started "" purging
fi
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

  // Guard-only mode: runs BEFORE native `game-agent` and `linuxgsm` (`purgeData: true`) removal
  // steps in `planGameMigrateDiscard`. NEVER short-circuits when `$MOVE_DIR` is absent (which
  // would let `linuxgsm` stop/delete a native install unguarded on a wrong id or missing move
  // folder). Read-only: fails closed if `$MOVE_DIR` is missing, state is not `aborted`/`rolled-back`,
  // or native destination is still running.
  if (p.guardOnly === true) {
    const guardCheck = `${FAIL_FUNCTION}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "discard")}
[ -d "$MOVE_DIR" ] || fail "Refusing to discard: migration folder $MOVE_DIR is missing, so its state cannot be verified."
${discardStatusCheck}
${destinationStoppedCheck}
echo state=in-place`;
    return {
      check: buildScript("game-migrate.discard.guard.check", vars, guardCheck, { tolerant: true }),
      apply: buildScript(
        "game-migrate.discard.guard.apply",
        vars,
        `${FAIL_FUNCTION}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "discard")}
[ -d "$MOVE_DIR" ] || fail "Refusing to discard: migration folder $MOVE_DIR is missing, so its state cannot be verified."
${discardStatusCheck}
${destinationStoppedCheck}`,
      ),
      verify: buildScript(
        "game-migrate.discard.guard.verify",
        vars,
        `${FAIL_FUNCTION}
${STATE_STATUS_HELPER}
${DOCKER_END_HELPERS}
${NATIVE_END_HELPERS}
${renderNoLinkChecks(allGuardedPaths, "discard")}
[ -d "$MOVE_DIR" ] || fail "Refusing to discard: migration folder $MOVE_DIR is missing, so its state cannot be verified." 5
${discardStatusCheck}
${destinationStoppedCheck}`,
      ),
      doing: `verifying aborted or rolled-back migration state before discarding "${p.app}"`,
      timeoutMs: 2 * MINUTE,
    };
  }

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
   * Inspected LinuxGSM facts from `inspectLinuxGsm` for a native source (`fromRuntime === "linuxgsm"`).
   * Required when `fromRuntime === "linuxgsm"` so OpsCrew never fabricates host state when deciding
   * whether to remove the native game agent and LinuxGSM files.
   */
  readonly currentLinuxGsm?: LinuxGsmFacts | undefined;
  /**
   * Whether to keep `/etc/opscrew/game-agent/<app>/bounds.json` when removing the native agent.
   * Defaults to `true` because the Docker destination's agent uses that bounds manifest.
   */
  readonly keepAgentBounds?: boolean | undefined;
}

/**
 * Builds the deterministic, hash-bindable destructive finish {@link HostPlan} (`--finish`,
 * `deleteData: true`, FR-9228, D4):
 * - For a native source (`fromRuntime === "linuxgsm"`):
 *   1. `game-migrate` (`phase: "purge-source", guardOnly: true`): verifies the backup archive
 *      SHA-256, allowlisted state (`cut-over` or `purging`), and running Docker destination, then
 *      marks `state.json` as `purging` before any destructive removal runs;
 *   2. native agent removal (`keepBounds: true`, when `currentLinuxGsm` shows it installed) and
 *      `linuxgsm` removal with `purgeData: true`;
 *   3. `game-migrate` (`phase: "purge-source"`): removes the move's folder.
 * - For a Docker source (`fromRuntime === "docker"`):
 *   1. `game-migrate` (`phase: "purge-source"`): verifies preconditions, marks `purging`, removes
 *      any recreated held containers, the Docker source folders and marker, and the move's folder.
 */
export function planGameMigrateFinish(
  rawParams: GameMigrateStepParams,
  options: PlanGameMigrateFinishOptions = {},
): HostPlan {
  const { guardOnly: _dropGuard, ...cleanRaw } = rawParams;
  const p = parseGameMigrateStepParams({ ...cleanRaw, phase: "purge-source" });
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

  let steps: HostStep[];
  if (p.fromRuntime === "linuxgsm") {
    if (options.currentLinuxGsm === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `planGameMigrateFinish requires inspected currentLinuxGsm facts for native source "${p.app}".`,
        { hint: "Run inspectLinuxGsm on the server before building the finish host plan." },
      );
    }
    const nativeSteps = planLinuxGsm({
      app: p.app,
      enabled: false,
      purgeData: true,
      keepAgentBounds: options.keepAgentBounds ?? true,
      // The Docker destination publishes these ports: ufw keeps their rules (feature 094).
      retainPorts: p.publicPorts.trim().split(/\s+/),
      current: options.currentLinuxGsm,
    }).steps;
    const hasNativeChanges = nativeSteps.some((s) => s.state === "change");
    if (hasNativeChanges) {
      const guardStep: HostStep = {
        id: "game-migrate",
        scope: "app",
        state: "change",
        title: `Verify migration backup and running Docker destination before removing native source "${p.app}" (${p.id})`,
        params: { ...p, guardOnly: true },
      };
      steps = [guardStep, ...nativeSteps, purgeStep];
    } else {
      steps = [purgeStep];
    }
  } else {
    steps = [purgeStep];
  }

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    deleteData: true,
    findings: [],
    steps,
  };
}

export interface PlanGameMigrateDiscardOptions {
  /**
   * Inspected LinuxGSM facts from `inspectLinuxGsm` for a native destination
   * (`toRuntime === "linuxgsm"`). Required when `toRuntime === "linuxgsm"` so OpsCrew never
   * fabricates host state when deciding whether to remove the native agent and LinuxGSM files.
   */
  readonly currentLinuxGsm?: LinuxGsmFacts | undefined;
  /**
   * Whether to keep `/etc/opscrew/game-agent/<app>/bounds.json` when removing a native agent.
   * Defaults to `true` because the running Docker source uses that bounds manifest.
   */
  readonly keepAgentBounds?: boolean | undefined;
}

/**
 * Builds the deterministic, hash-bindable destructive discard {@link HostPlan} (`--discard`,
 * `deleteData: true`, FR-9229):
 * - For a native destination (`toRuntime === "linuxgsm"`):
 *   1. `game-migrate` (`phase: "discard", guardOnly: true`): verifies `state.json` says `aborted`
 *      or `rolled-back` and the native destination is stopped BEFORE any `linuxgsm` removal step
 *      can stop or delete anything;
 *   2. native agent removal (`keepBounds: true`, when installed) and `linuxgsm` removal with
 *      `purgeData: true`;
 *   3. `game-migrate` (`phase: "discard"`): removes the attempt's folder.
 * - For a Docker destination (`toRuntime === "docker"`):
 *   1. `game-migrate` (`phase: "discard"`): removes the destination folder filled by that attempt
 *      and then that attempt's folder.
 */
export function planGameMigrateDiscard(
  rawParams: GameMigrateStepParams,
  options: PlanGameMigrateDiscardOptions = {},
): HostPlan {
  const { guardOnly: _dropGuard, ...cleanRaw } = rawParams;
  const p = parseGameMigrateStepParams({ ...cleanRaw, phase: "discard" });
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

  let steps: HostStep[];
  if (p.toRuntime === "linuxgsm") {
    if (options.currentLinuxGsm === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `planGameMigrateDiscard requires inspected currentLinuxGsm facts for native destination "${p.app}".`,
        { hint: "Run inspectLinuxGsm on the server before building the discard host plan." },
      );
    }
    const nativeSteps = planLinuxGsm({
      app: p.app,
      enabled: false,
      purgeData: true,
      keepAgentBounds: options.keepAgentBounds ?? true,
      // The Docker source, running again, publishes these ports: ufw keeps their rules (094).
      retainPorts: p.publicPorts.trim().split(/\s+/),
      current: options.currentLinuxGsm,
    }).steps;
    const hasNativeChanges = nativeSteps.some((s) => s.state === "change");
    if (hasNativeChanges) {
      const guardStep: HostStep = {
        id: "game-migrate",
        scope: "app",
        state: "change",
        title: `Verify aborted or rolled-back state and stopped native destination before discarding "${p.app}" (${p.id})`,
        params: { ...p, guardOnly: true },
      };
      steps = [guardStep, ...nativeSteps, discardStep];
    } else {
      steps = [discardStep];
    }
  } else {
    steps = [discardStep];
  }

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    deleteData: true,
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
