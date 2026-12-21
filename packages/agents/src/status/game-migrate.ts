// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Feature 092 (T9213; FR-9270, plan.md D10): reports an active game-server runtime migration step
 * (`started` / `cut-over`) from `plan.gameServer.migration`, and when the server is reachable,
 * inspects `/srv/opscrew/game-migrations/<app>` read-only for any aborted or rolled-back attempt's
 * leftover copy and its size. Produces nothing and makes zero SSH calls for non-game apps.
 */
import {
  GAME_MIGRATE_ROOT_DIR,
  GAME_MIGRATION_ID_RE,
  type GameMigrationRuntime,
  gameMigrateAppDir,
  type HostPrivilege,
  linuxGsmHomeDir,
  probePrivilege,
} from "@opscrew/connector-ssh-host";
import { isUserFacingError } from "@opscrew/core";
import { IMAGES, shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  type GameMigrationStep,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  isCloudTarget,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  ABORT_COMMAND,
  DISCARD_COMMAND,
  FINISH_COMMAND,
  MIGRATE_COMMAND,
  runtimeLabel,
  sizeText,
} from "../game-migrate/texts";
import { sharesOf } from "../provision/own";
import { hasDeployment } from "../shared";
import { loginShell } from "../shared/servers";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import type { ComponentStatusOptions } from "./run";

/** Active game-server runtime migration summary shown by `opscrew status`. */
export interface ActiveGameMigrationStatus {
  readonly id: string;
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly step: GameMigrationStep;
  readonly archiveBytes?: number;
}

/** An aborted or rolled-back migration attempt's leftover copy on the server. */
export interface LeftoverGameMigrationCopy {
  readonly id: string;
  readonly status: "aborted" | "rolled-back";
  readonly toRuntime: GameMigrationRuntime;
  readonly toRoot: string;
  readonly destBytes: number;
  readonly backupBytes: number;
}

/** Combined game-server migration status for `opscrew status`. */
export interface GameMigrationStatus {
  readonly active?: ActiveGameMigrationStatus;
  readonly leftoverCopies: readonly LeftoverGameMigrationCopy[];
}

function isValidAppMigrationRoot(
  app: string,
  runtime: GameMigrationRuntime,
  root: string,
): boolean {
  if (root.includes("..") || root.includes("\0") || /[\r\n]/.test(root)) return false;
  if (runtime === "linuxgsm") return root === linuxGsmHomeDir(app);
  const prefix = `/srv/apps/${app}/game-data/`;
  if (!root.startsWith(prefix)) return false;
  const tail = root.slice(prefix.length);
  if (tail.length === 0 || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(tail)) return false;
  return !tail.split("/").some((seg) => seg === "." || seg === "..");
}

/**
 * Builds the read-only POSIX shell script that lists aborted and rolled-back migration attempts
 * under `/srv/opscrew/game-migrations/<app>` with the byte sizes of their destination copy and
 * migration backup folder. Refuses symlinks anywhere in the path and validates `toRoot` against
 * this app's own migration roots before running `du`. Never prints file content.
 */
export function renderReadGameMigrateAttemptsScript(app: string): string {
  const appDir = gameMigrateAppDir(app);
  const nativeRoot = linuxGsmHomeDir(app);
  const dockerPrefix = `/srv/apps/${app}/game-data/`;
  return [
    "set -u",
    `MIGRATIONS_ROOT='${GAME_MIGRATE_ROOT_DIR}'`,
    `APP_DIR='${appDir}'`,
    'for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$APP_DIR"; do',
    '  [ ! -L "$d" ] || exit 0',
    "done",
    '[ -d "$APP_DIR" ] || exit 0',
    'for sf in "$APP_DIR"/m-*/state.json; do',
    '  [ -f "$sf" ] && [ ! -L "$sf" ] || continue',
    "  move_dir=${sf%/state.json}",
    '  [ ! -L "$move_dir" ] || continue',
    "  id=${move_dir##*/}",
    '  case "$id" in',
    "    m-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;",
    "    *) continue ;;",
    "  esac",
    "  meta=$(awk '",
    "    { buf = buf $0 }",
    "    END {",
    '      if (!match(buf, /"status"[[:space:]]*:[[:space:]]*"(aborted|rolled-back)"/)) exit',
    "      st = substr(buf, RSTART, RLENGTH)",
    '      sub(/^"status"[[:space:]]*:[[:space:]]*"/, "", st)',
    '      sub(/"$/, "", st)',
    '      if (!match(buf, /"toRuntime"[[:space:]]*:[[:space:]]*"(docker|linuxgsm)"/)) exit',
    "      rt = substr(buf, RSTART, RLENGTH)",
    '      sub(/^"toRuntime"[[:space:]]*:[[:space:]]*"/, "", rt)',
    '      sub(/"$/, "", rt)',
    '      if (!match(buf, /"toRoot"[[:space:]]*:[[:space:]]*"[^"]+"/)) exit',
    "      tr = substr(buf, RSTART, RLENGTH)",
    '      sub(/^"toRoot"[[:space:]]*:[[:space:]]*"/, "", tr)',
    '      sub(/"$/, "", tr)',
    '      printf "%s\\t%s\\t%s\\n", st, rt, tr',
    '    }\' "$sf" 2>/dev/null)',
    '  [ -n "$meta" ] || continue',
    '  st=$(printf "%s" "$meta" | cut -f1)',
    '  rt=$(printf "%s" "$meta" | cut -f2)',
    '  tr=$(printf "%s" "$meta" | cut -f3)',
    "  valid_root=0",
    '  case "$tr" in',
    `    '${nativeRoot}')`,
    '      [ "$rt" = linuxgsm ] && valid_root=1',
    "      ;;",
    `    '${dockerPrefix}'?*)`,
    '      if [ "$rt" = docker ]; then',
    `        tail=\${tr#'${dockerPrefix}'}`,
    '        case "$tail" in',
    '          ""|*/|*//*|.|..|./*|*/.|*/..|../*|*/./*|*/../*|*[!A-Za-z0-9._/-]*)',
    "            valid_root=0",
    "            ;;",
    "          *)",
    "            valid_root=1",
    "            ;;",
    "        esac",
    "      fi",
    "      ;;",
    "  esac",
    '  [ "$valid_root" -eq 1 ] || continue',
    "  dest_bytes=0",
    "  link_found=0",
    "  cur=''",
    "  old_ifs=$IFS",
    "  IFS='/'",
    "  for seg in $tr; do",
    '    [ -n "$seg" ] || continue',
    '    cur="$cur/$seg"',
    '    if [ -L "$cur" ]; then',
    "      link_found=1",
    "      break",
    "    fi",
    "  done",
    "  IFS=$old_ifs",
    '  if [ "$link_found" -eq 0 ] && [ -d "$tr" ]; then',
    "    dest_bytes=$(du -sb \"$tr\" 2>/dev/null | awk '{print $1}')",
    '    if [ -z "$dest_bytes" ]; then',
    "      kb=$(du -sk \"$tr\" 2>/dev/null | awk '{print $1}')",
    "      dest_bytes=$(( ${kb:-0} * 1024 ))",
    "    fi",
    "  fi",
    "  backup_bytes=0",
    '  if [ ! -L "$move_dir" ] && [ -d "$move_dir" ]; then',
    "    backup_bytes=$(du -sb \"$move_dir\" 2>/dev/null | awk '{print $1}')",
    '    if [ -z "$backup_bytes" ]; then',
    "      kb=$(du -sk \"$move_dir\" 2>/dev/null | awk '{print $1}')",
    "      backup_bytes=$(( ${kb:-0} * 1024 ))",
    "    fi",
    "  fi",
    '  if [ "${dest_bytes:-0}" -gt 0 ] || [ "${backup_bytes:-0}" -gt 0 ]; then',
    '    printf "attempt\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$id" "$st" "$rt" "$tr" "${dest_bytes:-0}" "${backup_bytes:-0}"',
    "  fi",
    "done",
  ].join("\n");
}

function nonNegativeSafeInt(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** Strictly parses stdout of {@link renderReadGameMigrateAttemptsScript}, dropping invalid lines. */
export function parseGameMigrateAttemptsOutput(
  app: string,
  stdout: string,
): LeftoverGameMigrationCopy[] {
  const out: LeftoverGameMigrationCopy[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("attempt\t")) continue;
    const [, id, status, toRuntime, toRoot, destRaw, backupRaw] = line.split("\t");
    if (!id || !GAME_MIGRATION_ID_RE.test(id)) continue;
    if (status !== "aborted" && status !== "rolled-back") continue;
    if (toRuntime !== "docker" && toRuntime !== "linuxgsm") continue;
    if (!toRoot || !isValidAppMigrationRoot(app, toRuntime, toRoot)) continue;
    const destBytes = nonNegativeSafeInt(destRaw);
    const backupBytes = nonNegativeSafeInt(backupRaw);
    if (destBytes === 0 && backupBytes === 0) continue;
    out.push({ id, status, toRuntime, toRoot, destBytes, backupBytes });
  }
  return out;
}

/** Formats the `opscrew status` lines for an active migration and any leftover attempt copies. */
export function gameMigrationStatusLines(status: GameMigrationStatus, flags = ""): string[] {
  const lines: string[] = [];
  const active = status.active;
  if (active !== undefined) {
    const from = runtimeLabel(active.fromRuntime);
    const to = runtimeLabel(active.toRuntime);
    const backup =
      active.archiveBytes !== undefined ? `, backup ${sizeText(active.archiveBytes)}` : "";
    const next =
      active.step === "cut-over"
        ? `Run \`${FINISH_COMMAND}${flags}\` to remove the old runtime or \`${ABORT_COMMAND}${flags}\` to roll back.`
        : `Run \`${MIGRATE_COMMAND}${flags}\` to continue or \`${ABORT_COMMAND}${flags}\` to cancel.`;
    lines.push(
      `Game migration: in progress (${from} to ${to}, step: ${active.step}, id ${active.id}${backup}). ${next}`,
    );
  }
  for (const copy of status.leftoverCopies) {
    const sizeDetails =
      copy.destBytes > 0 && copy.backupBytes > 0
        ? `${sizeText(copy.destBytes)}; backup ${sizeText(copy.backupBytes)}`
        : copy.destBytes > 0
          ? sizeText(copy.destBytes)
          : `backup ${sizeText(copy.backupBytes)}`;
    const what =
      copy.destBytes > 0
        ? `left a copy at ${copy.toRoot} (${sizeDetails})`
        : `left migration files (${sizeDetails})`;
    lines.push(
      `Game migration leftover: ${copy.status} attempt ${copy.id} ${what}. Run \`${DISCARD_COMMAND}${flags}\` to delete it.`,
    );
  }
  return lines;
}

/**
 * Reads the active game migration step from `plan.gameServer.migration` and, when the server is
 * reachable, inspects aborted/rolled-back attempts' leftover copies read-only. Returns empty lines
 * with zero SSH calls when `plan.gameServer` is absent.
 */
export async function gameMigrationStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { checkServer?: boolean } = {},
): Promise<{ lines: string[]; gameMigration?: GameMigrationStatus }> {
  if (plan.gameServer === undefined) return { lines: [] };
  const migration = gameServerMigrationOf(plan);
  const active: ActiveGameMigrationStatus | undefined =
    migration === undefined
      ? undefined
      : {
          id: migration.id,
          fromRuntime: migration.from.runtime,
          toRuntime: gameServerRuntimeOf(plan),
          step: migration.step,
          ...(migration.archive !== undefined ? { archiveBytes: migration.archive.bytes } : {}),
        };

  let leftoverCopies: LeftoverGameMigrationCopy[] = [];
  const shouldReadServer =
    options.checkServer !== false &&
    hasDeployment(plan) &&
    sharesOf(plan) === undefined &&
    (isCloudTarget(plan.target) || plan.target.provider === "own");

  if (shouldReadServer) {
    try {
      const { remote, login } = await loginShell(
        deps,
        plan,
        APP_SERVER,
        options.services?.remote === undefined ? {} : { remote: options.services.remote },
      );
      const privilege: HostPrivilege | "sudo-password" | "none" = login.own
        ? await probePrivilege(remote)
        : "docker";
      if (privilege === "root" || privilege === "sudo" || privilege === "docker") {
        const script = renderReadGameMigrateAttemptsScript(plan.app.name);
        const result =
          privilege === "docker"
            ? await remote.run(
                `docker run --rm -i --privileged --pid=host --net=host --ipc=host --uts=host ${IMAGES.caddy.ref} nsenter -t 1 -m -u -i -n -p -- sh -s`,
                { timeoutMs: READ_TIMEOUT_MS, input: script },
              )
            : await remote.run(
                privilege === "sudo"
                  ? `sudo -n sh -c ${shellQuote(script)}`
                  : `sh -c ${shellQuote(script)}`,
                { timeoutMs: READ_TIMEOUT_MS },
              );
        await deps.audit.append({
          kind: "remote-exec",
          actor: "opscrew",
          action: "check game migration state on the server (read-only)",
          target: login.own ? "own server" : "server",
          decision: "allow",
        });
        if (result.exitCode === 0) {
          leftoverCopies = parseGameMigrateAttemptsOutput(plan.app.name, result.stdout);
        }
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      // Server unreachable: still report any active migration step from the plan.
    }
  }

  if (active === undefined && leftoverCopies.length === 0) return { lines: [] };
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const gameMigration: GameMigrationStatus = {
    ...(active !== undefined ? { active } : {}),
    leftoverCopies,
  };
  return {
    lines: gameMigrationStatusLines(gameMigration, flags).map((line) => deps.redactor.redact(line)),
    gameMigration,
  };
}
