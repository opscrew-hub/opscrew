// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * `backup` and `seed-docker` phases of the `game-migrate` root host step, plus the shared
 * transform, link-rewrite, archive-verification and manifest-verification helpers reused by
 * the `linuxgsm` step's native seed (`seedFrom`, T9207) (feature 092, plan.md D6, D7, D9;
 * research.md R4, R5; spec FR-9223, FR-9225, FR-9226).
 *
 * Security invariants:
 * - Every ancestor prefix from `/srv` down to `$SOURCE_ROOT`, `$DEST_ROOT`, `$MOVE_DIR`, and
 *   `.move.waiting` is checked with `[ ! -L ... ]` before reading or writing; root never follows
 *   a symbolic link inside a game's folder or migration path.
 * - Source files are read exclusively as the source owner (`deploy` or `gamesrv-<app>`) via
 *   `runuser`; destination files are cleared (on interrupted retry), extracted, rewritten and
 *   verified exclusively as the destination owner via `runuser` (root never runs `rm -rf` inside
 *   `$DEST_ROOT`, and calls `chown -h` on `$DEST_ROOT` only when an existing empty destination
 *   folder is owned by `root`).
 * - `.move.waiting` is read and written strictly as `$DEST_OWNER` via `runuser` (bounded with
 *   `head -c 16` after `[ -f ] && [ ! -L ]`), so root never follows a symlink or blocks on a FIFO.
 * - Archive, manifest, SHA-256 and state files live in `/srv/opscrew/game-migrations/<app>/<id>`
 *   (`0700 root:root`), written atomically under subshell `umask 077` with mode `0600 root:root`.
 *   Existing verified backup files are never deleted before precheck; they are replaced only by
 *   atomic `mv` after verification passes.
 * - Every mutating `apply` script inlines `GAME_MIGRATE_DIR_AND_LOCK_HELPERS` and holds `flock -n 9`
 *   for its entire lifetime.
 * - Dynamic paths and untrusted strings are passed to `awk` strictly via `ENVIRON[...]` (never
 *   `awk -v`).
 * - Constitution IV: secrets (`secrets-*.cfg`, passwords) travel only as opaque bytes inside
 *   `source.tar` (`0600 root:root`). `manifest.json` (`0600 root:root`) stores per-file SHA-256
 *   hashes, sizes, modes and symlink targets only (zero file content or secret bytes), and no
 *   secret ever appears in `state.json`, `source.tar.sha256`, or step output.
 */
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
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
import {
  DOCKER_LINUXGSM_HOME,
  GAME_MIGRATION_RUNTIMES,
  type GameMigrationRuntime,
} from "./game-migrate-layout";
import { linuxGsmHomeDir, linuxGsmUser } from "./linuxgsm";
import { buildScript, shellQuote } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, Sha256Schema } from "./types";

/** Minimum free disk reserve required during backup (1024 MiB, research.md R5). */
export const GAME_MIGRATE_BACKUP_RESERVE_BYTES = 1024 * 1024 * 1024;

/** Move marker filename in `/srv/apps/<app>` (matches `@opscrew/iac-templates` `MOVE_WAITING`). */
export const GAME_MIGRATE_MOVE_MARKER = ".move.waiting";

/** Marker content once the destination copy is verified (matches `@opscrew/iac-templates` `MOVE_COPIED`). */
export const GAME_MIGRATE_MOVE_COPIED = "copied";

/** Absolute path of the app's Docker move marker: `/srv/apps/<app>/.move.waiting`. */
export function gameMigrateMoveMarkerPath(app: string): string {
  AppNameSchema.parse(app);
  return `${APPS_DIR}/${app}/${GAME_MIGRATE_MOVE_MARKER}`;
}

/** Logical LinuxGSM home as seen by the game process itself (`/data` in Docker, `/srv/gamesrv/<app>` natively). */
export function gameMigrateLogicalHome(runtime: GameMigrationRuntime, app: string): string {
  AppNameSchema.parse(app);
  return runtime === "docker" ? DOCKER_LINUXGSM_HOME : linuxGsmHomeDir(app);
}

export type GameMigrateCopyPhase = "backup" | "seed-docker";

// ---------------------------------------------------------------------------------------------
// Strict manifest schema (FR-9223, plan.md D6)

const ModeOctalSchema = z.string().regex(/^[0-7]{4}$/, {
  message: "must be a 4-digit octal file mode such as 0644 or 0755",
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control chars in paths/targets.
const NO_CNTRL_RE = /^[^\x00-\x1f\x7f]+$/;

const SafeManifestRelPathSchema = z
  .string()
  .min(1)
  .regex(NO_CNTRL_RE, { message: "must not contain control characters" })
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.endsWith("/") &&
      !p.includes("\\") &&
      p.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== ".."),
    { message: "must be a clean relative POSIX path without .. or leading /" },
  );

const SafeLinkTargetSchema = z
  .string()
  .min(1)
  .regex(NO_CNTRL_RE, { message: "must not contain control characters" });

/** One member entry inside `<id>/manifest.json` (never holds file content or secrets). */
export const GameMigrateManifestEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("file"),
    path: SafeManifestRelPathSchema,
    size: z.number().int().nonnegative(),
    mode: ModeOctalSchema,
    sha256: Sha256Schema,
  }),
  z.strictObject({
    kind: z.literal("link"),
    path: SafeManifestRelPathSchema,
    mode: ModeOctalSchema,
    target: SafeLinkTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("dir"),
    path: SafeManifestRelPathSchema,
    mode: ModeOctalSchema,
  }),
]);
export type GameMigrateManifestEntry = z.infer<typeof GameMigrateManifestEntrySchema>;

/** Strict schema for `/srv/opscrew/game-migrations/<app>/<id>/manifest.json`. */
const MIGRATION_ID_RE = /^m-[0-9]{8}-[0-9a-f]{6}$/;

export const GameMigrateManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: z.string().regex(MIGRATION_ID_RE),
    app: AppNameSchema,
    fromRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    toRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    entries: z.array(GameMigrateManifestEntrySchema),
  })
  .superRefine((m, ctx) => {
    if (m.fromRuntime === m.toRuntime) {
      ctx.addIssue({
        code: "custom",
        path: ["toRuntime"],
        message: `must differ from fromRuntime ("${m.fromRuntime}")`,
      });
    }
  });
export type GameMigrateManifest = z.infer<typeof GameMigrateManifestSchema>;

/** Parses and strictly validates `<id>/manifest.json`. */
export function parseGameMigrateManifest(rawJson: string): GameMigrateManifest {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error) {
    throw new OpsCrewError("INVALID_INPUT", "The game migration manifest is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = GameMigrateManifestSchema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game migration manifest is invalid (${issue?.path.join(".") || "manifest"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------
// Pure shared helpers (exported for T9207 and tests)

function assertDifferentRuntimes(from: GameMigrationRuntime, to: GameMigrationRuntime): void {
  if (from === to) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Source and destination runtimes must be different runtimes (both were "${from}").`,
    );
  }
}

/**
 * Maps the step's carried top-level names into the exact relative archive paths passed to `tar -c`.
 * Natively, `lgsm` carries ONLY `lgsm/config-lgsm` (skipping `lgsm/data`, `lgsm/backup`,
 * `lgsm/modules`, `lgsm/config-default`, `lgsm/lock`, `lgsm/tmp` per research.md R4).
 */
export function carriedArchiveEntries(
  from: GameMigrationRuntime,
  carriedNames: readonly string[],
): string[] {
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const raw of carriedNames) {
    const name = raw.trim();
    if (
      name.length === 0 ||
      name.includes("/") ||
      name.includes("\\") ||
      name === "." ||
      name === ".." ||
      !NO_CNTRL_RE.test(name) ||
      /\s/.test(name)
    ) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Carried entry "${raw}" must be a single safe path segment without spaces or slashes.`,
      );
    }
    const entry = from === "linuxgsm" && name === "lgsm" ? "lgsm/config-lgsm" : name;
    if (!seen.has(entry)) {
      seen.add(entry);
      entries.push(entry);
    }
  }
  if (entries.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "At least one carried entry is required.");
  }
  return entries;
}

/**
 * GNU tar `--transform` expressions for each migration direction (plan.md D7, T9206, T9207).
 * Uses `flags=r` so GNU tar transforms regular member paths (including symlink names and
 * directories) while leaving symlink targets untouched for the explicit link-rewrite step.
 */
export function tarTransformRules(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
): readonly string[] {
  assertDifferentRuntimes(from, to);
  if (from === "docker") {
    return [
      "flags=r;s,^config-lgsm$,lgsm/config-lgsm,",
      "flags=r;s,^config-lgsm/,lgsm/config-lgsm/,",
    ];
  }
  return [
    "flags=r;s,^lgsm/config-lgsm$,config-lgsm,",
    "flags=r;s,^lgsm/config-lgsm/,config-lgsm/,",
  ];
}

/** Shell-quoted GNU tar `--transform` flags for `from -> to`. */
export function tarTransformArgs(from: GameMigrationRuntime, to: GameMigrationRuntime): string {
  return tarTransformRules(from, to)
    .map((rule) => `--transform=${shellQuote(rule)}`)
    .join(" ");
}

function normalizeAbsolutePosix(absPath: string): string {
  const parts = absPath.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length === 0 ? "/" : `/${stack.join("/")}`;
}

/**
 * Maps a relative source member path from `manifest.json` to its relative path in the destination
 * home under R4's renames (`config-lgsm` <-> `lgsm/config-lgsm`).
 */
export function manifestDestPath(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  sourcePath: string,
): string {
  assertDifferentRuntimes(from, to);
  const parsed = SafeManifestRelPathSchema.safeParse(sourcePath);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid manifest path "${sourcePath}": ${parsed.error.issues[0]?.message ?? "invalid"}.`,
    );
  }
  const p = parsed.data;
  if (from === "docker") {
    if (p === "config-lgsm") return "lgsm/config-lgsm";
    if (p.startsWith("config-lgsm/")) return `lgsm/${p}`;
    return p;
  }
  if (p === "lgsm/config-lgsm") return "config-lgsm";
  if (p.startsWith("lgsm/config-lgsm/")) return p.slice("lgsm/".length);
  return p;
}

export interface RewriteLinkTargetOptions {
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly app: string;
  /** Relative path of the symlink inside the destination home (after renames). */
  readonly linkDestRelPath: string;
  /** Raw symlink target recorded from the source home. */
  readonly target: string;
}

/**
 * Rewrites a symbolic link target for migration (FR-9226, plan.md D7, T9206 Accept):
 * - An absolute target inside the old logical home (`/data` or `/srv/gamesrv/<app>`) is rewritten
 *   to point to the same place in the new logical home through the renames
 *   (`/data/config-lgsm/...` <-> `/srv/gamesrv/<app>/lgsm/config-lgsm/...`).
 * - A relative target staying inside the home is kept unchanged.
 * - Any other target (absolute outside the old home, relative escaping the home, empty, or
 *   containing control characters) throws `OpsCrewError("INVALID_INPUT")`.
 */
export function rewriteMigrationLinkTarget(options: RewriteLinkTargetOptions): string {
  assertDifferentRuntimes(options.fromRuntime, options.toRuntime);
  AppNameSchema.parse(options.app);
  const { target, linkDestRelPath } = options;

  if (target.length === 0 || !NO_CNTRL_RE.test(target)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Refusing symbolic link with an empty target or control characters.",
    );
  }
  const relCheck = SafeManifestRelPathSchema.safeParse(linkDestRelPath);
  if (!relCheck.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid symbolic link path "${linkDestRelPath}": ${relCheck.error.issues[0]?.message ?? "invalid"}.`,
    );
  }

  const oldHome = normalizeAbsolutePosix(gameMigrateLogicalHome(options.fromRuntime, options.app));
  const newHome = normalizeAbsolutePosix(gameMigrateLogicalHome(options.toRuntime, options.app));

  if (target.startsWith("/")) {
    const normTarget = normalizeAbsolutePosix(target);
    if (normTarget === oldHome) {
      return newHome;
    }
    if (normTarget.startsWith(`${oldHome}/`)) {
      const relInside = normTarget.slice(oldHome.length + 1);
      const renamed = manifestDestPath(options.fromRuntime, options.toRuntime, relInside);
      return `${newHome}/${renamed}`;
    }
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refusing symbolic link "${linkDestRelPath}" pointing outside the old game home (${oldHome}).`,
    );
  }

  // Relative target: verify it does not escape the destination home
  const parentParts = linkDestRelPath.split("/").slice(0, -1);
  let depth = parentParts.length;
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      depth -= 1;
      if (depth < 0) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `Refusing relative symbolic link "${linkDestRelPath}" escaping the game home.`,
        );
      }
    } else {
      depth += 1;
    }
  }
  return target;
}

/**
 * Projects every entry of `manifest` onto its expected destination path and rewritten symlink
 * target under R4's renames, sorted by destination path.
 */
export function expectedManifestEntriesAfterRename(
  manifest: GameMigrateManifest,
): readonly GameMigrateManifestEntry[] {
  const out: GameMigrateManifestEntry[] = manifest.entries.map((entry) => {
    const destPath = manifestDestPath(manifest.fromRuntime, manifest.toRuntime, entry.path);
    if (entry.kind === "link") {
      return {
        kind: "link",
        path: destPath,
        mode: entry.mode,
        target: rewriteMigrationLinkTarget({
          fromRuntime: manifest.fromRuntime,
          toRuntime: manifest.toRuntime,
          app: manifest.app,
          linkDestRelPath: destPath,
          target: entry.target,
        }),
      };
    }
    return { ...entry, path: destPath };
  });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------------------------
// Shared POSIX shell helpers (exported for T9207 and used by backup / seed-docker)

/** Escapes single quotes for embedding a shell script inside `sh -c '...'`. */
function sq(s: string): string {
  return s.replaceAll("'", "'\\''");
}

/**
 * Pure POSIX awk program (compatible with `mawk`, `gawk`, BSD `awk`, BusyBox `awk`) that
 * classifies and rewrites one symlink target.
 *
 * All dynamic inputs are passed strictly via `ENVIRON[...]` (NEVER `awk -v`):
 * - `REL`: symlink's relative path inside the destination home
 * - `TGT`: raw symlink target from `readlink`
 * - `OLD_HOME`: old logical home (`/data` or `/srv/gamesrv/<app>`)
 * - `NEW_HOME`: new logical home (`/srv/gamesrv/<app>` or `/data`)
 * - `FROM_RT`: `"docker"` or `"linuxgsm"`
 * - `TO_RT`: `"linuxgsm"` or `"docker"`
 *
 * Prints one line:
 * - `KEEP` (valid relative target staying inside the home)
 * - `REWRITE\t<new_target>` (absolute target inside `OLD_HOME`, rewritten through renames)
 * - `FAIL\t<reason>` (target leaving the home or invalid)
 */
export const GAME_MIGRATE_LINK_REWRITE_AWK = `function norm_abs(p,    parts, n, stack, sp, i, seg, out) {
  n = split(p, parts, "/")
  sp = 0
  for (i = 1; i <= n; i++) {
    seg = parts[i]
    if (seg == "" || seg == ".") continue
    if (seg == "..") { if (sp > 0) sp-- }
    else { stack[++sp] = seg }
  }
  out = ""
  for (i = 1; i <= sp; i++) out = out "/" stack[i]
  return out == "" ? "/" : out
}
function rename_rel(r, from_rt, to_rt) {
  if (from_rt == "docker" && to_rt == "linuxgsm") {
    if (r == "config-lgsm") return "lgsm/config-lgsm"
    if (index(r, "config-lgsm/") == 1) return "lgsm/" r
    return r
  }
  if (from_rt == "linuxgsm" && to_rt == "docker") {
    if (r == "lgsm/config-lgsm") return "config-lgsm"
    if (index(r, "lgsm/config-lgsm/") == 1) return substr(r, 6)
    return r
  }
  return r
}
BEGIN {
  rel = ENVIRON["REL"]
  tgt = ENVIRON["TGT"]
  old_home = ENVIRON["OLD_HOME"]
  new_home = ENVIRON["NEW_HOME"]
  from_rt = ENVIRON["FROM_RT"]
  to_rt = ENVIRON["TO_RT"]
  if (tgt == "" || tgt ~ /[[:cntrl:]]/) {
    print "FAIL\\tinvalid or control-character symlink target"
    exit
  }
  if (substr(tgt, 1, 1) == "/") {
    nt = norm_abs(tgt)
    noh = norm_abs(old_home)
    nnh = norm_abs(new_home)
    if (nt == noh) {
      printf "REWRITE\\t%s\\n", nnh
      exit
    }
    if (index(nt, noh "/") == 1) {
      sub_rel = substr(nt, length(noh) + 2)
      ren = rename_rel(sub_rel, from_rt, to_rt)
      printf "REWRITE\\t%s/%s\\n", nnh, ren
      exit
    }
    print "FAIL\\tabsolute symlink target points outside the old game home"
    exit
  }
  n = split(rel, parts, "/")
  sp = 0
  for (i = 1; i < n; i++) {
    if (parts[i] != "" && parts[i] != ".") stack[++sp] = parts[i]
  }
  m = split(tgt, tparts, "/")
  for (i = 1; i <= m; i++) {
    seg = tparts[i]
    if (seg == "" || seg == ".") continue
    if (seg == "..") {
      sp--
      if (sp < 0) {
        print "FAIL\\trelative symlink escapes the game home"
        exit
      }
    } else {
      stack[++sp] = seg
    }
  }
  print "KEEP"
}`;

/**
 * Shared POSIX shell functions for reading and atomically updating `<id>/state.json`
 * (strictly preserving only FR-9230's listed keys and never passing untrusted values via `awk -v`).
 */
export const GAME_MIGRATE_STATE_UPDATE_HELPER = `read_state_archive_sha() {
  _rs_file=$1
  [ -f "$_rs_file" ] && [ ! -L "$_rs_file" ] || return 1
  awk '
    { buf = buf $0 }
    END {
      if (match(buf, /"archiveSha256"[[:space:]]*:[[:space:]]*"[0-9a-f]+"/)) {
        s = substr(buf, RSTART, RLENGTH)
        sub(/^"archiveSha256"[[:space:]]*:[[:space:]]*"/, "", s)
        sub(/"$/, "", s)
        if (length(s) == 64) print s
      }
    }' "$_rs_file" 2>/dev/null
}
state_has_phase_outcome() {
  _sh_file=$1
  _sh_phase=$2
  _sh_outcome=$3
  [ -f "$_sh_file" ] && [ ! -L "$_sh_file" ] || return 1
  SH_PHASE="$_sh_phase" SH_OUTCOME="$_sh_outcome" awk '
    BEGIN { want_p = ENVIRON["SH_PHASE"]; want_o = ENVIRON["SH_OUTCOME"] }
    { buf = buf $0 }
    END {
      pos = index(buf, "\\"events\\"")
      if (pos == 0) exit 1
      rest = substr(buf, pos)
      lb = index(rest, "[")
      if (lb == 0) exit 1
      rest = substr(rest, lb + 1)
      # Scan each {...} object inside events
      in_str = 0; esc = 0; depth = 0; obj = ""
      for (i = 1; i <= length(rest); i++) {
        c = substr(rest, i, 1)
        if (in_str) {
          if (depth > 0) obj = obj c
          if (esc) { esc = 0 }
          else if (c == "\\\\") { esc = 1 }
          else if (c == "\\"") { in_str = 0 }
          continue
        }
        if (c == "\\"") { in_str = 1; if (depth > 0) obj = obj c; continue }
        if (c == "]" && depth == 0) break
        if (c == "{") { depth++; obj = obj c; continue }
        if (c == "}") {
          obj = obj c; depth--
          if (depth == 0) {
            if (index(obj, "\\"phase\\":\\"" want_p "\\"") > 0 || index(obj, "\\"phase\\": \\"" want_p "\\"") > 0) {
              if (index(obj, "\\"outcome\\":\\"" want_o "\\"") > 0 || index(obj, "\\"outcome\\": \\"" want_o "\\"") > 0) {
                exit 0
              }
            }
            obj = ""
          }
          continue
        }
        if (depth > 0) obj = obj c
      }
      exit 1
    }' "$_sh_file" 2>/dev/null
}
last_phase_outcome() {
  _lp_file=$1
  _lp_phase=$2
  [ -f "$_lp_file" ] && [ ! -L "$_lp_file" ] || return 1
  LP_PHASE="$_lp_phase" awk '
    BEGIN { want_p = ENVIRON["LP_PHASE"]; last = "" }
    { buf = buf $0 }
    END {
      pos = index(buf, "\\"events\\"")
      if (pos == 0) exit 1
      rest = substr(buf, pos)
      lb = index(rest, "[")
      if (lb == 0) exit 1
      rest = substr(rest, lb + 1)
      in_str = 0; esc = 0; depth = 0; obj = ""
      for (i = 1; i <= length(rest); i++) {
        c = substr(rest, i, 1)
        if (in_str) {
          if (depth > 0) obj = obj c
          if (esc) { esc = 0 }
          else if (c == "\\\\") { esc = 1 }
          else if (c == "\\"") { in_str = 0 }
          continue
        }
        if (c == "\\"") { in_str = 1; if (depth > 0) obj = obj c; continue }
        if (c == "]" && depth == 0) break
        if (c == "{") { depth++; obj = obj c; continue }
        if (c == "}") {
          obj = obj c; depth--
          if (depth == 0) {
            if (index(obj, "\\"phase\\":\\"" want_p "\\"") > 0 || index(obj, "\\"phase\\": \\"" want_p "\\"") > 0) {
              if (match(obj, /"outcome"[[:space:]]*:[[:space:]]*"[a-z-]+"/)) {
                o = substr(obj, RSTART, RLENGTH)
                sub(/^"outcome"[[:space:]]*:[[:space:]]*"/, "", o)
                sub(/"$/, "", o)
                last = o
              }
            }
            obj = ""
          }
          continue
        }
        if (depth > 0) obj = obj c
      }
      if (last == "") exit 1
      print last
    }' "$_lp_file" 2>/dev/null
}
refuse_if_purging_state() {
  _rp_file=$1
  if [ ! -e "$_rp_file" ]; then return 0; fi
  [ -f "$_rp_file" ] && [ ! -L "$_rp_file" ] || fail "$_rp_file exists and is not a regular file."
  if awk '{ buf = buf $0 } END { if (match(buf, /"status"[[:space:]]*:[[:space:]]*"purging"/)) exit 0; exit 1 }' "$_rp_file" 2>/dev/null; then
    fail "Refusing to seed: migration $MIGRATION_ID is already purging. Complete opscrew game migrate --finish instead."
  fi
}
check_backup_allowed_by_state() {
  _cb_file=$1
  if [ ! -e "$_cb_file" ]; then return 0; fi
  [ -f "$_cb_file" ] && [ ! -L "$_cb_file" ] || fail "$_cb_file exists and is not a regular file."
  _cb_msg=$(awk '
    { buf = buf $0 }
    END {
      if (match(buf, /"status"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
        st = substr(buf, RSTART, RLENGTH)
        sub(/^"status"[[:space:]]*:[[:space:]]*"/, "", st)
        sub(/"$/, "", st)
        if (st != "in-progress") {
          printf "Refusing to overwrite backup: migration state is \\"%s\\" (only in-progress migrations may run backup).", st
          exit
        }
      }
      pos = index(buf, "\\"events\\"")
      if (pos == 0) exit
      rest = substr(buf, pos)
      lb = index(rest, "[")
      if (lb == 0) exit
      rest = substr(rest, lb + 1)
      in_str = 0; esc = 0; depth = 0; obj = ""
      for (i = 1; i <= length(rest); i++) {
        c = substr(rest, i, 1)
        if (in_str) {
          if (depth > 0) obj = obj c
          if (esc) { esc = 0 }
          else if (c == "\\\\") { esc = 1 }
          else if (c == "\\"") { in_str = 0 }
          continue
        }
        if (c == "\\"") { in_str = 1; if (depth > 0) obj = obj c; continue }
        if (c == "]" && depth == 0) break
        if (c == "{") { depth++; obj = obj c; continue }
        if (c == "}") {
          obj = obj c; depth--
          if (depth == 0) {
            if (match(obj, /"phase"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
              ph = substr(obj, RSTART, RLENGTH)
              sub(/^"phase"[[:space:]]*:[[:space:]]*"/, "", ph)
              sub(/"$/, "", ph)
              if (ph != "inspect" && ph != "prepare" && ph != "hold" && ph != "backup") {
                printf "Refusing to overwrite backup after later phase \\"%s\\" has already been recorded in state.json.", ph
                exit
              }
            }
            obj = ""
          }
          continue
        }
        if (depth > 0) obj = obj c
      }
    }' "$_cb_file" 2>/dev/null)
  [ -z "$_cb_msg" ] || fail "$_cb_msg"
}
update_move_state() {
  _us_phase=$1
  _us_outcome=$2
  _us_detail=\${3:-}
  _us_status=\${4:-}
  _us_sha=\${5:-}
  _us_cbytes=\${6:-}
  _us_cfiles=\${7:-}
  _us_abytes=\${8:-}
  _us_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  _us_prev=''
  if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
    _us_prev=$(cat "$STATE_FILE")
  fi
  ST_PREV="$_us_prev" \
  ST_ID="$MIGRATION_ID" \
  ST_APP="$APP" \
  ST_ENV="$ENVIRONMENT" \
  ST_FROM_RT="$FROM_RUNTIME" \
  ST_TO_RT="$TO_RUNTIME" \
  ST_FROM_ROOT="$SOURCE_ROOT" \
  ST_TO_ROOT="$DEST_ROOT" \
  ST_PHASE="$_us_phase" \
  ST_AT="$_us_at" \
  ST_OUTCOME="$_us_outcome" \
  ST_DETAIL="$_us_detail" \
  ST_STATUS="$_us_status" \
  ST_SHA="$_us_sha" \
  ST_CBYTES="$_us_cbytes" \
  ST_CFILES="$_us_cfiles" \
  ST_ABYTES="$_us_abytes" \
  awk '
    function jesc(s,    i, c, out) {
      out = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\\\\") out = out "\\\\\\\\"
        else if (c == "\\"") out = out "\\\\\\""
        else out = out c
      }
      return out
    }
    function extract_balanced(src, key, open_c, close_c,    pat, p, rest, start, in_s, esc, d, i, c) {
      pat = "\\"" key "\\""
      p = index(src, pat)
      if (p == 0) return ""
      rest = substr(src, p + length(pat))
      if (!match(rest, /^[[:space:]]*:/)) return ""
      rest = substr(rest, RLENGTH + 1)
      start = index(rest, open_c)
      if (start == 0) return ""
      in_s = 0; esc = 0; d = 0
      for (i = start; i <= length(rest); i++) {
        c = substr(rest, i, 1)
        if (in_s) {
          if (esc) esc = 0
          else if (c == "\\\\") esc = 1
          else if (c == "\\"") in_s = 0
          continue
        }
        if (c == "\\"") { in_s = 1; continue }
        if (c == open_c) { d++; continue }
        if (c == close_c) {
          d--
          if (d == 0) return substr(rest, start, i - start + 1)
        }
      }
      return ""
    }
    BEGIN {
      prev = ENVIRON["ST_PREV"]
      status = ENVIRON["ST_STATUS"]
      if (status == "" && match(prev, /"status"[[:space:]]*:[[:space:]]*"(in-progress|cut-over|purging|finished|aborted|rolled-back)"/)) {
        status = substr(prev, RSTART, RLENGTH)
        sub(/^"status"[[:space:]]*:[[:space:]]*"/, "", status)
        sub(/"$/, "", status)
      }
      if (status == "") status = "in-progress"

      sha = ENVIRON["ST_SHA"]
      if (sha == "" && match(prev, /"archiveSha256"[[:space:]]*:[[:space:]]*"[0-9a-f]+"/)) {
        sha = substr(prev, RSTART, RLENGTH)
        sub(/^"archiveSha256"[[:space:]]*:[[:space:]]*"/, "", sha)
        sub(/"$/, "", sha)
        if (length(sha) != 64) sha = ""
      }

      sizes = ""
      if (ENVIRON["ST_CBYTES"] != "" && ENVIRON["ST_CFILES"] != "") {
        sizes = "{\\"carriedBytes\\":" ENVIRON["ST_CBYTES"] ",\\"carriedFiles\\":" ENVIRON["ST_CFILES"]
        if (ENVIRON["ST_ABYTES"] != "") sizes = sizes ",\\"archiveBytes\\":" ENVIRON["ST_ABYTES"]
        sizes = sizes "}"
      } else {
        sizes = extract_balanced(prev, "sizes", "{", "}")
      }

      baseline = extract_balanced(prev, "baseline", "{", "}")

      ev_arr = extract_balanced(prev, "events", "[", "]")
      ev_inner = ""
      if (length(ev_arr) >= 2) {
        ev_inner = substr(ev_arr, 2, length(ev_arr) - 2)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", ev_inner)
      }
      new_ev = "{\\"phase\\":\\"" jesc(ENVIRON["ST_PHASE"]) "\\",\\"at\\":\\"" jesc(ENVIRON["ST_AT"]) "\\",\\"outcome\\":\\"" jesc(ENVIRON["ST_OUTCOME"]) "\\""
      if (ENVIRON["ST_DETAIL"] != "") {
        new_ev = new_ev ",\\"detail\\":\\"" jesc(ENVIRON["ST_DETAIL"]) "\\""
      }
      new_ev = new_ev "}"
      if (ev_inner == "") events_json = "[" new_ev "]"
      else events_json = "[" ev_inner "," new_ev "]"

      out = "{\\"schemaVersion\\":1"
      out = out ",\\"id\\":\\"" jesc(ENVIRON["ST_ID"]) "\\""
      out = out ",\\"app\\":\\"" jesc(ENVIRON["ST_APP"]) "\\""
      out = out ",\\"environment\\":\\"" jesc(ENVIRON["ST_ENV"]) "\\""
      out = out ",\\"fromRuntime\\":\\"" jesc(ENVIRON["ST_FROM_RT"]) "\\""
      out = out ",\\"toRuntime\\":\\"" jesc(ENVIRON["ST_TO_RT"]) "\\""
      out = out ",\\"fromRoot\\":\\"" jesc(ENVIRON["ST_FROM_ROOT"]) "\\""
      out = out ",\\"toRoot\\":\\"" jesc(ENVIRON["ST_TO_ROOT"]) "\\""
      out = out ",\\"status\\":\\"" jesc(status) "\\""
      out = out ",\\"events\\":" events_json
      if (sizes != "") out = out ",\\"sizes\\":" sizes
      if (sha != "") out = out ",\\"archiveSha256\\":\\"" jesc(sha) "\\""
      if (baseline != "") out = out ",\\"baseline\\":" baseline
      out = out "}"
      printf "%s\\n", out
    }' | write_state_file
}`;

/**
 * Shared POSIX shell function verifying that `<id>/source.tar` exists (no symlinks), matches
 * `<id>/source.tar.sha256`, and matches `archiveSha256` recorded in `<id>/state.json`.
 * Exported for T9207 (`linuxgsm` native seed) and used by `seed-docker`.
 */
export const GAME_MIGRATE_ARCHIVE_VERIFY_HELPER = `${GAME_MIGRATE_STATE_UPDATE_HELPER}
verify_archive_against_state() {
  _va_move_dir=$1
  _va_archive=$2
  _va_sha_file=$3
  _va_manifest=$4
  _va_state=$5
  for _va_p in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$_va_move_dir" "$_va_archive" "$_va_sha_file" "$_va_manifest" "$_va_state"; do
    [ ! -L "$_va_p" ] || fail "Refusing a symbolic link at $_va_p in the game migration folder."
  done
  [ -f "$_va_archive" ] || fail "Migration backup archive $_va_archive is missing. Run the backup step first."
  [ -f "$_va_sha_file" ] || fail "Migration backup SHA-256 file $_va_sha_file is missing. Run the backup step first."
  [ -f "$_va_manifest" ] || fail "Migration manifest $_va_manifest is missing. Run the backup step first."
  [ -f "$_va_state" ] || fail "Migration state file $_va_state is missing. Run the backup step first."
  _va_state_sha=$(read_state_archive_sha "$_va_state" || true)
  [ -n "$_va_state_sha" ] || fail "Migration state file $_va_state has no recorded archive SHA-256."
  _va_file_sha=$(awk 'NR == 1 { print $1 }' "$_va_sha_file" 2>/dev/null || true)
  [ "$_va_file_sha" = "$_va_state_sha" ] || fail "Archive SHA-256 file does not match the hash recorded in state.json."
  _va_actual_sha=$(sha256sum "$_va_archive" | awk '{ print $1 }')
  [ "$_va_actual_sha" = "$_va_state_sha" ] || fail "Migration archive SHA-256 mismatch: the backup file changed since it was verified."
}`;

/**
 * Shared POSIX shell function extracting `source.tar` into `$DEST_ROOT` as `$DEST_OWNER` via
 * `runuser` with the exact GNU tar `--transform` rules for `FROM_RUNTIME -> TO_RUNTIME`.
 * Exported for T9207 (`linuxgsm` native seed) and used by `seed-docker`.
 */
export const GAME_MIGRATE_EXTRACT_HELPER = `extract_migrated_archive() {
  _ex_dest=$1
  _ex_owner=$2
  _ex_archive=$3
  _ex_from=$4
  _ex_to=$5
  [ -d "$_ex_dest" ] && [ ! -L "$_ex_dest" ] || fail "Destination folder $_ex_dest is not a real directory."
  [ -f "$_ex_archive" ] && [ ! -L "$_ex_archive" ] || fail "Migration archive $_ex_archive is missing."
  if [ "$_ex_from" = docker ] && [ "$_ex_to" = linuxgsm ]; then
    runuser -u "$_ex_owner" -- tar --no-same-owner --preserve-permissions ${tarTransformArgs("docker", "linuxgsm")} -xf - -C "$_ex_dest" < "$_ex_archive" ||
      fail "Could not extract the migration archive into $_ex_dest as $_ex_owner."
  elif [ "$_ex_from" = linuxgsm ] && [ "$_ex_to" = docker ]; then
    runuser -u "$_ex_owner" -- tar --no-same-owner --preserve-permissions ${tarTransformArgs("linuxgsm", "docker")} -xf - -C "$_ex_dest" < "$_ex_archive" ||
      fail "Could not extract the migration archive into $_ex_dest as $_ex_owner."
  else
    fail "Unsupported migration direction: $_ex_from to $_ex_to."
  fi
}`;

/**
 * Shared POSIX shell function rewriting symbolic links in `$DEST_ROOT` as `$DEST_OWNER` via
 * `runuser`: absolute targets in `$OLD_HOME` are rewritten to `$NEW_HOME` through the renames;
 * relative targets staying inside the home are kept; any other link target fails.
 * Exported for T9207 (`linuxgsm` native seed) and used by `seed-docker`.
 */
const LINK_REWRITE_INNER = `set -eu
dest=$1; from_rt=$2; to_rt=$3; old_home=$4; new_home=$5
TAB=$(printf '\\t')
cd "$dest" || exit 1
find_rc=0
{
  find_rc=$(
    {
      { find . -mindepth 1 -type l -printf '%P\\n'; printf '%s\\n' "$?" >&3; } | while IFS= read -r rel; do
        [ -n "$rel" ] || continue
        case "$rel" in
          *[[:cntrl:]]*)
            printf 'opscrew: Refusing symbolic link with control characters in path.\\n' >&2
            exit 3
            ;;
        esac
        tgt=$(readlink -- "$rel") || exit 3
        res=$(REL="$rel" TGT="$tgt" OLD_HOME="$old_home" NEW_HOME="$new_home" FROM_RT="$from_rt" TO_RT="$to_rt" awk '${sq(GAME_MIGRATE_LINK_REWRITE_AWK)}') || exit 3
        action=\${res%%"$TAB"*}
        case "$action" in
          KEEP) ;;
          REWRITE)
            new_tgt=\${res#*"$TAB"}
            if [ "$new_tgt" != "$tgt" ]; then
              rm -f -- "$rel" && ln -s -- "$new_tgt" "$rel"
            fi
            ;;
          *)
            reason=\${res#*"$TAB"}
            printf 'opscrew: Refusing symbolic link "%s": %s.\\n' "$rel" "$reason" >&2
            exit 3
            ;;
        esac
      done >&4
    } 3>&1
  )
} 4>&1
[ "\${find_rc:-1}" -eq 0 ] || exit 3`;

export const GAME_MIGRATE_LINK_REWRITE_HELPER = `rewrite_migrated_links() {
  _rl_dest=$1
  _rl_owner=$2
  _rl_from=$3
  _rl_to=$4
  _rl_old_home=$5
  _rl_new_home=$6
  [ -d "$_rl_dest" ] && [ ! -L "$_rl_dest" ] || fail "Destination folder $_rl_dest is not a real directory."
  runuser -u "$_rl_owner" -- /bin/sh -c '${sq(LINK_REWRITE_INNER)}' opscrew "$_rl_dest" "$_rl_from" "$_rl_to" "$_rl_old_home" "$_rl_new_home" ||
    fail "Could not rewrite symbolic links in $_rl_dest."
}`;

/**
 * Pure POSIX awk program that parses `<id>/manifest.json` from stdin, projects each entry through
 * R4's renames (`FROM_RT -> TO_RT`), rewrites expected link targets (`OLD_HOME -> NEW_HOME`), and
 * prints tab-delimited verification rows:
 *   `<kind>\t<mode>\t<size>\t<sha256_or_expected_target>\t<dest_rel_path>`
 */
const MANIFEST_PARSE_AND_PROJECT_AWK = `function unesc_json(s,    i, c, n, out) {
  out = ""
  n = length(s)
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (c == "\\\\" && i < n) {
      i++
      c = substr(s, i, 1)
      if (c == "\\"" || c == "\\\\" || c == "/") out = out c
      else return ""
    } else {
      out = out c
    }
  }
  return out
}
function get_jstr(line, key,    pat, p, rest, i, c, esc, raw) {
  pat = "\\"" key "\\":\\""
  p = index(line, pat)
  if (p == 0) return ""
  rest = substr(line, p + length(pat))
  esc = 0
  for (i = 1; i <= length(rest); i++) {
    c = substr(rest, i, 1)
    if (esc) { esc = 0; continue }
    if (c == "\\\\") { esc = 1; continue }
    if (c == "\\"") {
      raw = substr(rest, 1, i - 1)
      return unesc_json(raw)
    }
  }
  return ""
}
function get_jint(line, key,    pat, p, rest) {
  pat = "\\"" key "\\":"
  p = index(line, pat)
  if (p == 0) return ""
  rest = substr(line, p + length(pat))
  if (match(rest, /^[0-9]+/)) return substr(rest, 1, RLENGTH)
  return ""
}
function norm_abs(p,    parts, n, stack, sp, i, seg, out) {
  n = split(p, parts, "/")
  sp = 0
  for (i = 1; i <= n; i++) {
    seg = parts[i]
    if (seg == "" || seg == ".") continue
    if (seg == "..") { if (sp > 0) sp-- }
    else { stack[++sp] = seg }
  }
  out = ""
  for (i = 1; i <= sp; i++) out = out "/" stack[i]
  return out == "" ? "/" : out
}
function rename_rel(r, from_rt, to_rt) {
  if (from_rt == "docker" && to_rt == "linuxgsm") {
    if (r == "config-lgsm") return "lgsm/config-lgsm"
    if (index(r, "config-lgsm/") == 1) return "lgsm/" r
    return r
  }
  if (from_rt == "linuxgsm" && to_rt == "docker") {
    if (r == "lgsm/config-lgsm") return "config-lgsm"
    if (index(r, "lgsm/config-lgsm/") == 1) return substr(r, 6)
    return r
  }
  return r
}
function is_safe_rel(r,    parts, n, i) {
  if (r == "" || substr(r, 1, 1) == "/" || r ~ /[[:cntrl:]]/) return 0
  n = split(r, parts, "/")
  for (i = 1; i <= n; i++) {
    if (parts[i] == "" || parts[i] == "." || parts[i] == "..") return 0
  }
  return 1
}
function rewrite_tgt(rel, tgt, old_home, new_home, from_rt, to_rt,    nt, noh, nnh, sub_rel, ren, parts, n, sp, i, tparts, m, seg) {
  if (tgt == "" || tgt ~ /[[:cntrl:]]/) return ""
  if (substr(tgt, 1, 1) == "/") {
    nt = norm_abs(tgt)
    noh = norm_abs(old_home)
    nnh = norm_abs(new_home)
    if (nt == noh) return nnh
    if (index(nt, noh "/") == 1) {
      sub_rel = substr(nt, length(noh) + 2)
      ren = rename_rel(sub_rel, from_rt, to_rt)
      return nnh "/" ren
    }
    return ""
  }
  n = split(rel, parts, "/")
  sp = 0
  for (i = 1; i < n; i++) {
    if (parts[i] != "" && parts[i] != ".") sp++
  }
  m = split(tgt, tparts, "/")
  for (i = 1; i <= m; i++) {
    seg = tparts[i]
    if (seg == "" || seg == ".") continue
    if (seg == "..") {
      sp--
      if (sp < 0) return ""
    } else {
      sp++
    }
  }
  return tgt
}
BEGIN {
  from_rt = ENVIRON["FROM_RT"]
  to_rt = ENVIRON["TO_RT"]
  old_home = ENVIRON["OLD_HOME"]
  new_home = ENVIRON["NEW_HOME"]
  schema_ok = 0
  count = 0
  failed = 0
}
/"schemaVersion":[[:space:]]*1/ { schema_ok = 1 }
/^[[:space:]]*\\{"kind":/ {
  kind = get_jstr($0, "kind")
  mode = get_jstr($0, "mode")
  path = get_jstr($0, "path")
  if (!is_safe_rel(path) || mode !~ /^[0-7][0-7][0-7][0-7]$/) { failed = 1; exit 1 }
  dest_rel = rename_rel(path, from_rt, to_rt)
  if (!is_safe_rel(dest_rel)) { failed = 1; exit 1 }
  if (kind == "file") {
    sha = get_jstr($0, "sha256")
    sz = get_jint($0, "size")
    if (length(sha) != 64 || sha ~ /[^0-9a-f]/ || sz == "") { failed = 1; exit 1 }
    printf "f\\t%s\\t%s\\t%s\\t%s\\n", mode, sz, sha, dest_rel
    count++
  } else if (kind == "link") {
    tgt = get_jstr($0, "target")
    exp_tgt = rewrite_tgt(dest_rel, tgt, old_home, new_home, from_rt, to_rt)
    if (exp_tgt == "") { failed = 1; exit 1 }
    printf "l\\t%s\\t0\\t%s\\t%s\\n", mode, exp_tgt, dest_rel
    count++
  } else if (kind == "dir") {
    printf "d\\t%s\\t0\\t-\\t%s\\n", mode, dest_rel
    count++
  } else {
    failed = 1
    exit 1
  }
}
END {
  if (failed || !schema_ok || count == 0) exit 1
}`;

/**
 * Shared POSIX shell function verifying every file's SHA-256, size and mode, every dir's mode,
 * and every symlink's rewritten target in `$DEST_ROOT` against `$MANIFEST_FILE` under the renames,
 * running as `$DEST_OWNER` via `runuser` with `$MANIFEST_FILE` piped on stdin.
 *
 * Pass `$CHECK_NO_EXTRA=1` when `$DEST_ROOT` must hold ONLY manifest entries (`seed-docker`),
 * or `0` when pre-existing runtime files live alongside (`linuxgsm` native seed, T9207).
 */
const MANIFEST_VERIFY_INNER = `set -eu
dest=$1; from_rt=$2; to_rt=$3; old_home=$4; new_home=$5; check_extra=$6
TAB=$(printf '\\t')
cd "$dest" || exit 1
tmp_rows=$(mktemp)
tmp_meta=$(mktemp)
tmp_sha=$(mktemp)
tmp_links=$(mktemp)
trap 'rm -f "$tmp_rows" "$tmp_meta" "$tmp_sha" "$tmp_links"' EXIT
FROM_RT="$from_rt" TO_RT="$to_rt" OLD_HOME="$old_home" NEW_HOME="$new_home" awk '${sq(MANIFEST_PARSE_AND_PROJECT_AWK)}' > "$tmp_rows"
[ -s "$tmp_rows" ] || { printf 'opscrew: Migration manifest is empty or invalid.\\n' >&2; exit 3; }
find . -mindepth 1 -printf '%y\\t%04m\\t%s\\t%P\\n' > "$tmp_meta"
# Compute SHA-256 in batches for all expected regular files that exist as regular files.
awk -F'\\t' '$1 == "f" { print $5 }' "$tmp_rows" | while IFS= read -r rel; do
  [ -f "$rel" ] && [ ! -L "$rel" ] || { printf 'opscrew: Manifest check failed: missing file %s.\\n' "$rel" >&2; exit 3; }
  printf '%s\\0' "$rel"
done | xargs -0 -r sha256sum -- > "$tmp_sha"
# Read symlink targets for all expected symlinks.
awk -F'\\t' '$1 == "l" { print $5 }' "$tmp_rows" | while IFS= read -r rel; do
  [ -L "$rel" ] || { printf 'opscrew: Manifest check failed: missing symbolic link %s.\\n' "$rel" >&2; exit 3; }
  tgt=$(readlink -- "$rel")
  printf '%s\\t%s\\n' "$rel" "$tgt"
done > "$tmp_links"
F_META="$tmp_meta" F_SHA="$tmp_sha" F_LINKS="$tmp_links" CHECK_EXTRA="$check_extra" awk '
  function unesc_sha_path(s,    i, c, n, out) {
    out = ""; n = length(s)
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (c == "\\\\" && i < n) { i++; out = out substr(s, i, 1) }
      else out = out c
    }
    return out
  }
  BEGIN {
    FS = "\\t"
    meta_file = ENVIRON["F_META"]
    sha_file = ENVIRON["F_SHA"]
    links_file = ENVIRON["F_LINKS"]
    check_extra = ENVIRON["CHECK_EXTRA"] + 0
    act_count = 0
    while ((getline line < meta_file) > 0) {
      n = split(line, cols, "\\t")
      if (n >= 4) {
        p = cols[4]
        act_kind[p] = cols[1]
        act_mode[p] = cols[2]
        act_size[p] = cols[3]
        act_count++
      }
    }
    close(meta_file)
    while ((getline line < sha_file) > 0) {
      if (substr(line, 1, 1) == "\\\\") {
        h = substr(line, 2, 64)
        p = unesc_sha_path(substr(line, 68))
      } else {
        h = substr(line, 1, 64)
        p = substr(line, 67)
      }
      act_sha[p] = h
    }
    close(sha_file)
    while ((getline line < links_file) > 0) {
      tpos = index(line, "\\t")
      if (tpos > 1) {
        act_tgt[substr(line, 1, tpos - 1)] = substr(line, tpos + 1)
      }
    }
    close(links_file)
    exp_count = 0
  }
  {
    kind = $1; mode = $2; sz = $3; expected = $4; rel = $5
    exp_count++
    if (!(rel in act_kind)) {
      printf "opscrew: Manifest check failed: missing entry %s.\\n", rel > "/dev/stderr"
      exit 3
    }
    if (kind == "d") {
      if (act_kind[rel] != "d") {
        printf "opscrew: Manifest check failed: missing directory %s.\\n", rel > "/dev/stderr"
        exit 3
      }
      if (act_mode[rel] != mode) {
        printf "opscrew: Manifest check failed: directory mode mismatch at %s (%s != %s).\\n", rel, act_mode[rel], mode > "/dev/stderr"
        exit 3
      }
    } else if (kind == "f") {
      if (act_kind[rel] != "f") {
        printf "opscrew: Manifest check failed: missing file %s.\\n", rel > "/dev/stderr"
        exit 3
      }
      if ((act_size[rel] + 0) != (sz + 0)) {
        printf "opscrew: Manifest check failed: file size mismatch at %s (%s != %s).\\n", rel, act_size[rel], sz > "/dev/stderr"
        exit 3
      }
      if (act_mode[rel] != mode) {
        printf "opscrew: Manifest check failed: file mode mismatch at %s (%s != %s).\\n", rel, act_mode[rel], mode > "/dev/stderr"
        exit 3
      }
      if (act_sha[rel] != expected) {
        printf "opscrew: Manifest check failed: SHA-256 mismatch at %s.\\n", rel > "/dev/stderr"
        exit 3
      }
    } else if (kind == "l") {
      if (act_kind[rel] != "l") {
        printf "opscrew: Manifest check failed: missing symbolic link %s.\\n", rel > "/dev/stderr"
        exit 3
      }
      if (act_tgt[rel] != expected) {
        printf "opscrew: Manifest check failed: symbolic link target mismatch at %s.\\n", rel > "/dev/stderr"
        exit 3
      }
    } else {
      printf "opscrew: Manifest check failed: unsupported entry kind.\\n" > "/dev/stderr"
      exit 3
    }
  }
  END {
    if (check_extra == 1 && act_count != exp_count) {
      printf "opscrew: Manifest check failed: destination contains unexpected extra files (%d != %d).\\n", act_count, exp_count > "/dev/stderr"
      exit 3
    }
  }' "$tmp_rows"`;

export const GAME_MIGRATE_MANIFEST_VERIFY_HELPER = `verify_migrated_manifest() {
  _vm_dest=$1
  _vm_owner=$2
  _vm_manifest=$3
  _vm_from=$4
  _vm_to=$5
  _vm_old_home=$6
  _vm_new_home=$7
  _vm_check_extra=\${8:-0}
  [ -d "$_vm_dest" ] && [ ! -L "$_vm_dest" ] || fail "Destination folder $_vm_dest is not a real directory."
  [ -f "$_vm_manifest" ] && [ ! -L "$_vm_manifest" ] || fail "Migration manifest $_vm_manifest is missing."
  runuser -u "$_vm_owner" -- /bin/sh -c '${sq(MANIFEST_VERIFY_INNER)}' opscrew "$_vm_dest" "$_vm_from" "$_vm_to" "$_vm_old_home" "$_vm_new_home" "$_vm_check_extra" < "$_vm_manifest" ||
    fail "Manifest verification of the migrated files in $_vm_dest failed."
}`;

/**
 * Combined POSIX shell helper bundle exported for T9207 (`linuxgsm` native seed) and used by
 * `seed-docker`: archive hash verification against `state.json`, transform extraction as owner,
 * symlink rewriting, and manifest verification under the renames.
 */
export const GAME_MIGRATE_SEED_HELPERS = `${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${GAME_MIGRATE_EXTRACT_HELPER}
${GAME_MIGRATE_LINK_REWRITE_HELPER}
${GAME_MIGRATE_MANIFEST_VERIFY_HELPER}`;

// ---------------------------------------------------------------------------------------------
// Path safety helpers for parent directories

/** Returns every ancestor path from `/srv` down to `root` inclusive for symlink checks. */
function pathPrefixesFromSrv(root: string): string[] {
  const parts = root.split("/").filter(Boolean);
  const prefixes: string[] = [];
  let cur = "";
  for (const part of parts) {
    cur = `${cur}/${part}`;
    prefixes.push(cur);
  }
  return prefixes;
}

function renderNoLinkLoop(paths: readonly string[], label: string): string {
  const quoted = paths.map((p) => shellQuote(p)).join(" ");
  return `for _gm_p in ${quoted}; do
  [ ! -L "$_gm_p" ] || fail "Refusing a symbolic link at $_gm_p in the ${label} path."
done`;
}

function renderNoLinkCheck(paths: readonly string[]): string {
  const quoted = paths.map((p) => shellQuote(p)).join(" ");
  return `for _gm_p in ${quoted}; do
  if [ -L "$_gm_p" ]; then echo state=change; exit 0; fi
done`;
}

// ---------------------------------------------------------------------------------------------
// Phase 1: `backup` (FR-9223, plan.md D6, D9)

/**
 * Inner script run as `$SOURCE_OWNER` via `runuser` during `backup.apply` to validate the carried
 * entries before archiving:
 * - every carried entry exists (and `lgsm` itself is not a symlink on native);
 * - refuses control-character filenames, hard links, devices, FIFOs, sockets, and symlinks
 *   leaving the old home;
 * - emits `bytes=<n>` and `entries=<n>` for free-space verification.
 */
const BACKUP_PRECHECK_INNER = `set -eu
root=$1; old_home=$2; from_rt=$3; to_rt=$4
shift 4
[ -d "$root" ] && [ ! -L "$root" ] || { printf 'opscrew: Source folder %s is missing or is a symbolic link.\\n' "$root" >&2; exit 3; }
cd "$root" || exit 1
if [ "$from_rt" = linuxgsm ]; then
  for e in "$@"; do
    case "$e" in
      lgsm/*)
        [ -d lgsm ] && [ ! -L lgsm ] || { printf 'opscrew: Source lgsm folder is missing or is a symbolic link.\\n' >&2; exit 3; }
        ;;
    esac
  done
fi
for e in "$@"; do
  [ -e "$e" ] || [ -L "$e" ] || { printf 'opscrew: Carried entry "%s" is missing in %s.\\n' "$e" "$root" >&2; exit 3; }
done
# 1. Refuse control characters in carried filenames
bad_ctrl=$(find "$@" -name '*[[:cntrl:]]*' -printf 'x\\n' | head -n 1)
[ -z "$bad_ctrl" ] || { printf 'opscrew: Refusing carried game file whose name contains a control character.\\n' >&2; exit 3; }
# 2. Refuse hard links, devices (char/block), pipes (FIFO), and sockets in the carried set
bad_special=$(find "$@" \\( \\( -type f -links +1 \\) -o -type c -o -type b -o -type p -o -type s \\) -printf '%y\\t%p\\n' | head -n 1)
if [ -n "$bad_special" ]; then
  TAB=$(printf '\\t')
  kind=\${bad_special%%"$TAB"*}
  path=\${bad_special#*"$TAB"}
  case "$kind" in
    f) printf 'opscrew: Refusing hard link in carried game files (%s). Replace it with a copy before migrating.\\n' "$path" >&2 ;;
    c|b) printf 'opscrew: Refusing device file in carried game files (%s). Remove it before migrating.\\n' "$path" >&2 ;;
    p) printf 'opscrew: Refusing named pipe (FIFO) in carried game files (%s). Remove it before migrating.\\n' "$path" >&2 ;;
    s) printf 'opscrew: Refusing socket in carried game files (%s). Stop the game and remove it before migrating.\\n' "$path" >&2 ;;
    *) printf 'opscrew: Refusing unsupported special file in carried game files (%s).\\n' "$path" >&2 ;;
  esac
  exit 3
fi
# 3. Refuse symlinks leaving the old home
find_rc=0
{
  find_rc=$(
    {
      { find "$@" -type l -printf '%p\\n'; printf '%s\\n' "$?" >&3; } | while IFS= read -r rel; do
        [ -n "$rel" ] || continue
        tgt=$(readlink -- "$rel") || exit 3
        res=$(REL="$rel" TGT="$tgt" OLD_HOME="$old_home" NEW_HOME="$old_home" FROM_RT="$from_rt" TO_RT="$to_rt" awk '${sq(GAME_MIGRATE_LINK_REWRITE_AWK)}') || exit 3
        TAB=$(printf '\\t')
        action=\${res%%"$TAB"*}
        if [ "$action" != KEEP ] && [ "$action" != REWRITE ]; then
          reason=\${res#*"$TAB"}
          printf 'opscrew: Refusing symbolic link "%s" in carried game files: %s.\\n' "$rel" "$reason" >&2
          exit 3
        fi
      done >&4
    } 3>&1
  )
} 4>&1
[ "\${find_rc:-1}" -eq 0 ] || exit 3
# 4. Sum carried bytes and entry count
find "$@" -printf '%y\\t%s\\n' | awk -F'\\t' '
  {
    entries++
    if ($1 == "f") { bytes += ($2 + 0); files++ }
    else if ($1 == "l") { files++ }
  }
  END {
    printf "bytes=%.0f\\nfiles=%d\\nentries=%d\\n", bytes + 0, files + 0, entries + 0
  }'`;

/**
 * Inner script run as `$SOURCE_OWNER` via `runuser` during `backup.apply` to stream tab-delimited
 * manifest rows (`<type>\t<mode>\t<size>\t<sha_or_target>\t<rel>`) for the carried entries.
 * Never reads or prints file content.
 */
const BACKUP_MANIFEST_SCAN_INNER = `set -eu
root=$1
shift
TAB=$(printf '\\t')
cd "$root" || exit 1
tmp_meta=$(mktemp)
tmp_sha=$(mktemp)
tmp_links=$(mktemp)
trap 'rm -f "$tmp_meta" "$tmp_sha" "$tmp_links"' EXIT
find "$@" -printf '%y\\t%04m\\t%s\\t%p\\n' > "$tmp_meta"
LC_ALL=C sort -t "$TAB" -k4,4 "$tmp_meta" -o "$tmp_meta"
[ -s "$tmp_meta" ] || exit 3
find "$@" -type f -exec sha256sum -- {} + > "$tmp_sha"
find "$@" -type l -printf '%p\\n' | while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  tgt=$(readlink -- "$rel")
  printf '%s\\t%s\\n' "$rel" "$tgt"
done > "$tmp_links"
F_SHA="$tmp_sha" F_LINKS="$tmp_links" awk '
  function unesc_sha_path(s,    i, c, n, out) {
    out = ""; n = length(s)
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (c == "\\\\" && i < n) { i++; out = out substr(s, i, 1) }
      else out = out c
    }
    return out
  }
  BEGIN {
    FS = "\\t"
    sha_file = ENVIRON["F_SHA"]
    links_file = ENVIRON["F_LINKS"]
    while ((getline line < sha_file) > 0) {
      if (substr(line, 1, 1) == "\\\\") {
        h = substr(line, 2, 64)
        p = unesc_sha_path(substr(line, 68))
      } else {
        h = substr(line, 1, 64)
        p = substr(line, 67)
      }
      sha_map[p] = h
    }
    close(sha_file)
    while ((getline line < links_file) > 0) {
      tpos = index(line, "\\t")
      if (tpos > 1) {
        link_map[substr(line, 1, tpos - 1)] = substr(line, tpos + 1)
      }
    }
    close(links_file)
  }
  {
    kind = $1; mode = $2; sz = $3; rel = $4
    if (kind == "d") {
      printf "d\\t%s\\t0\\t\\t%s\\n", mode, rel
    } else if (kind == "f") {
      if (!(rel in sha_map)) exit 3
      printf "f\\t%s\\t%s\\t%s\\t%s\\n", mode, sz, sha_map[rel], rel
    } else if (kind == "l") {
      if (!(rel in link_map)) exit 3
      printf "l\\t%s\\t0\\t%s\\t%s\\n", mode, link_map[rel], rel
    } else {
      exit 3
    }
  }' "$tmp_meta"`;

/** Formats tab-delimited manifest rows into strict `<id>/manifest.json` (one entry per line). */
const FORMAT_MANIFEST_AWK = `function jesc(s,    i, c, out) {
  out = ""
  for (i = 1; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (c == "\\\\") out = out "\\\\\\\\"
    else if (c == "\\"") out = out "\\\\\\""
    else out = out c
  }
  return out
}
BEGIN {
  FS = "\\t"
  n = 0
}
{
  kind = $1; mode = $2; sz = $3; val = $4; rel = $5
  if (kind == "file" || kind == "f") {
    lines[++n] = "    {\\"kind\\":\\"file\\",\\"mode\\":\\"" jesc(mode) "\\",\\"path\\":\\"" jesc(rel) "\\",\\"sha256\\":\\"" jesc(val) "\\",\\"size\\":" (sz + 0) "}"
  } else if (kind == "link" || kind == "l") {
    lines[++n] = "    {\\"kind\\":\\"link\\",\\"mode\\":\\"" jesc(mode) "\\",\\"path\\":\\"" jesc(rel) "\\",\\"target\\":\\"" jesc(val) "\\"}"
  } else if (kind == "dir" || kind == "d") {
    lines[++n] = "    {\\"kind\\":\\"dir\\",\\"mode\\":\\"" jesc(mode) "\\",\\"path\\":\\"" jesc(rel) "\\"}"
  } else {
    exit 1
  }
}
END {
  if (n == 0) exit 1
  printf "{\\n"
  printf "  \\"schemaVersion\\": 1,\\n"
  printf "  \\"id\\": \\"%s\\",\\n", jesc(ENVIRON["MF_ID"])
  printf "  \\"app\\": \\"%s\\",\\n", jesc(ENVIRON["MF_APP"])
  printf "  \\"fromRuntime\\": \\"%s\\",\\n", jesc(ENVIRON["MF_FROM_RT"])
  printf "  \\"toRuntime\\": \\"%s\\",\\n", jesc(ENVIRON["MF_TO_RT"])
  printf "  \\"entries\\": [\\n"
  for (i = 1; i <= n; i++) {
    printf "%s%s\\n", lines[i], (i < n ? "," : "")
  }
  printf "  ]\\n"
  printf "}\\n"
}`;

/** Compares archive member list (`tar --quoting-style=literal -tf`) against manifest entries. */
const COMPARE_ARCHIVE_TO_MANIFEST_FN = `check_archive_matches_manifest() {
  _cm_archive=$1
  _cm_manifest=$2
  _cm_t1=$(umask 077; mktemp "$MOVE_DIR/.tarlist.XXXXXX")
  _cm_t2=$(umask 077; mktemp "$MOVE_DIR/.mflist.XXXXXX")
  tar --quoting-style=literal -tf "$_cm_archive" | sed 's|/$||' | LC_ALL=C sort > "$_cm_t1"
  awk '
    function unesc(s,    i, c, n, out) {
      out = ""; n = length(s)
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\\\\" && i < n) { i++; out = out substr(s, i, 1) }
        else out = out c
      }
      return out
    }
    /^[[:space:]]*\\{"kind":/ {
      p = index($0, "\\"path\\":\\"")
      if (p == 0) exit 1
      rest = substr($0, p + 8)
      esc = 0
      for (i = 1; i <= length(rest); i++) {
        c = substr(rest, i, 1)
        if (esc) { esc = 0; continue }
        if (c == "\\\\") { esc = 1; continue }
        if (c == "\\"") { print unesc(substr(rest, 1, i - 1)); break }
      }
    }' "$_cm_manifest" | LC_ALL=C sort > "$_cm_t2"
  _cm_ok=0
  if [ -s "$_cm_t1" ] && cmp -s "$_cm_t1" "$_cm_t2"; then
    _cm_ok=1
  fi
  rm -f "$_cm_t1" "$_cm_t2"
  [ "$_cm_ok" -eq 1 ]
}`;

function backupStepScripts(p: GameMigrateStepParams): StepScripts {
  const sourceOwner = p.fromRuntime === "docker" ? "deploy" : linuxGsmUser(p.app);
  const oldHome = gameMigrateLogicalHome(p.fromRuntime, p.app);
  const carriedNames = p.carried.trim().split(/\s+/).filter(Boolean);
  const archiveEntries = carriedArchiveEntries(p.fromRuntime, carriedNames);
  const archiveEntriesQuoted = archiveEntries.map((e) => shellQuote(e)).join(" ");

  const sourcePrefixes = pathPrefixesFromSrv(p.fromRoot);
  const destPrefixes = pathPrefixesFromSrv(p.toRoot);

  const scriptParams = {
    APP: p.app,
    ENVIRONMENT: p.environment,
    MIGRATION_ID: p.id,
    FROM_RUNTIME: p.fromRuntime,
    TO_RUNTIME: p.toRuntime,
    SOURCE_OWNER: sourceOwner,
    SOURCE_ROOT: p.fromRoot,
    DEST_ROOT: p.toRoot,
    OLD_HOME: oldHome,
    MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
    MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
    MOVE_DIR: gameMigrateDir(p.app, p.id),
    LOCK_FILE: gameMigrateLockPath(p.app, p.id),
    STATE_FILE: gameMigrateStatePath(p.app, p.id),
    ARCHIVE_FILE: gameMigrateArchivePath(p.app, p.id),
    ARCHIVE_SHA_FILE: gameMigrateArchiveShaPath(p.app, p.id),
    MANIFEST_FILE: gameMigrateManifestPath(p.app, p.id),
    RESERVE_BYTES: GAME_MIGRATE_BACKUP_RESERVE_BYTES,
  };

  const checkBody = `${GAME_MIGRATE_STATE_UPDATE_HELPER}
for _gm_p in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"; do
  if [ -L "$_gm_p" ]; then echo state=change; exit 0; fi
done
if [ ! -f "$ARCHIVE_FILE" ] || [ ! -f "$ARCHIVE_SHA_FILE" ] || [ ! -f "$MANIFEST_FILE" ] || [ ! -f "$STATE_FILE" ]; then
  echo state=change
  exit 0
fi
if ! state_has_phase_outcome "$STATE_FILE" backup ok; then
  echo state=change
  exit 0
fi
state_sha=$(read_state_archive_sha "$STATE_FILE" || true)
file_sha=$(awk 'NR == 1 { print $1 }' "$ARCHIVE_SHA_FILE" 2>/dev/null || true)
if [ -z "$state_sha" ] || [ "$state_sha" != "$file_sha" ]; then
  echo state=change
  exit 0
fi
actual_sha=$(sha256sum "$ARCHIVE_FILE" 2>/dev/null | awk '{ print $1 }' || true)
if [ "$actual_sha" != "$state_sha" ]; then
  echo state=change
  exit 0
fi
echo state=in-place`;

  const applyBody = `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_STATE_UPDATE_HELPER}
${COMPARE_ARCHIVE_TO_MANIFEST_FN}
acquire_move_lock
${renderNoLinkLoop(sourcePrefixes, "source game")}
${renderNoLinkLoop(destPrefixes, "destination game")}
for _gm_f in "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"; do
  check_no_link "$_gm_f"
done

# Refuse to overwrite an archive once the migration is no longer in-progress or moved past backup (B3).
check_backup_allowed_by_state "$STATE_FILE"

# Clear ONLY leftover temporary files from an interrupted run before precheck; never delete an
# existing archive/manifest/SHA up front (they are replaced only by atomic mv after verification).
rm -f "$MOVE_DIR"/.source.tar.tmp* "$MOVE_DIR"/.manifest.scan.tmp* \
  "$MOVE_DIR"/.manifest.json.tmp* "$MOVE_DIR"/.source.tar.sha256.tmp* \
  "$MOVE_DIR"/.tarlist.* "$MOVE_DIR"/.mflist.*

# Pre-check source carried set as source owner (refuse hard links, devices, pipes, sockets, escaping links).
pre_out=$(runuser -u "$SOURCE_OWNER" -- /bin/sh -c '${sq(BACKUP_PRECHECK_INNER)}' opscrew "$SOURCE_ROOT" "$OLD_HOME" "$FROM_RUNTIME" "$TO_RUNTIME" ${archiveEntriesQuoted})
carried_bytes=$(printf '%s\\n' "$pre_out" | awk -F= '$1 == "bytes" { print $2 }')
carried_files=$(printf '%s\\n' "$pre_out" | awk -F= '$1 == "files" { print $2 }')
carried_entries=$(printf '%s\\n' "$pre_out" | awk -F= '$1 == "entries" { print $2 }')
[ -n "$carried_bytes" ] && [ -n "$carried_files" ] && [ -n "$carried_entries" ] ||
  fail "Could not measure the carried game files in $SOURCE_ROOT."

# Check free disk space on backup and destination filesystems (2x carried + 1024 MiB reserve when shared, R5).
existing_parent() {
  _ep=$1
  while [ ! -d "$_ep" ] || [ -L "$_ep" ]; do
    _ep_next=$(dirname "$_ep")
    [ "$_ep_next" != "$_ep" ] || break
    _ep=$_ep_next
  done
  printf '%s' "$_ep"
}
df_info() {
  _di_dir=$(existing_parent "$1")
  _di_line=$(df -P -B1 "$_di_dir" 2>/dev/null | awk 'NR==2 { printf "%s\\t%.0f\\t%s\\n", $1, $4 + 0, $6 }')
  if [ -z "$_di_line" ]; then
    _di_line=$(df -P -k "$_di_dir" 2>/dev/null | awk 'NR==2 { printf "%s\\t%.0f\\t%s\\n", $1, ($4 + 0) * 1024, $6 }')
  fi
  printf '%s' "$_di_line"
}
TAB=$(printf '\\t')
b_df=$(df_info "$MOVE_DIR")
d_df=$(df_info "$DEST_ROOT")
[ -n "$b_df" ] && [ -n "$d_df" ] || fail "Could not read free disk space on the server."
b_fs=\${b_df%%"$TAB"*}; _b_rest=\${b_df#*"$TAB"}; b_avail=\${_b_rest%%"$TAB"*}; b_mnt=\${_b_rest#*"$TAB"}
d_fs=\${d_df%%"$TAB"*}; _d_rest=\${d_df#*"$TAB"}; d_avail=\${_d_rest%%"$TAB"*}; d_mnt=\${_d_rest#*"$TAB"}

space_msg=$(C_BYTES="$carried_bytes" C_ENTRIES="$carried_entries" RESERVE="$RESERVE_BYTES" \
  B_FS="$b_fs" B_AVAIL="$b_avail" B_MNT="$b_mnt" \
  D_FS="$d_fs" D_AVAIL="$d_avail" D_MNT="$d_mnt" awk '
  BEGIN {
    cb = ENVIRON["C_BYTES"] + 0
    ce = ENVIRON["C_ENTRIES"] + 0
    res = ENVIRON["RESERVE"] + 0
    est = cb + ce * 1024 + 10240
    ba = ENVIRON["B_AVAIL"] + 0
    da = ENVIRON["D_AVAIL"] + 0
    if (ENVIRON["B_FS"] == ENVIRON["D_FS"] && ENVIRON["B_MNT"] == ENVIRON["D_MNT"]) {
      need = est * 2 + res
      if (ba < need) {
        printf "Not enough free disk space on %s (%s): need %.0f bytes (2x carried plus 1024 MiB reserve), only %.0f bytes free.", ENVIRON["B_MNT"], ENVIRON["B_FS"], need, ba
      }
    } else {
      need = est + res
      if (ba < need) {
        printf "Not enough free disk space for backup on %s (%s): need %.0f bytes, only %.0f bytes free.", ENVIRON["B_MNT"], ENVIRON["B_FS"], need, ba
      } else if (da < need) {
        printf "Not enough free disk space for destination on %s (%s): need %.0f bytes, only %.0f bytes free.", ENVIRON["D_MNT"], ENVIRON["D_FS"], need, da
      }
    }
  }')
[ -z "$space_msg" ] || fail "$space_msg"

update_move_state backup started "" in-progress

# Create temp files strictly with mode 0600 (root-only) in a subshell umask 077 so the rest of
# the script (including tar -c, find mode reads, and tar --compare) keeps the standard umask 022.
tmp_tar=$(umask 077; mktemp "$MOVE_DIR/.source.tar.tmp.XXXXXX")
tmp_scan=$(umask 077; mktemp "$MOVE_DIR/.manifest.scan.tmp.XXXXXX")
tmp_manifest=$(umask 077; mktemp "$MOVE_DIR/.manifest.json.tmp.XXXXXX")
tmp_sha=$(umask 077; mktemp "$MOVE_DIR/.source.tar.sha256.tmp.XXXXXX")
trap 'rm -f "$tmp_tar" "$tmp_scan" "$tmp_manifest" "$tmp_sha"' EXIT
chown root:root "$tmp_tar" "$tmp_scan" "$tmp_manifest" "$tmp_sha"
chmod 0600 "$tmp_tar" "$tmp_scan" "$tmp_manifest" "$tmp_sha"

# Stream uncompressed POSIX tar as source owner; root writes the stream into the 0700 move folder.
runuser -u "$SOURCE_OWNER" -- tar --format=posix -cf - -C "$SOURCE_ROOT" -- ${archiveEntriesQuoted} > "$tmp_tar" ||
  fail "Could not create the backup archive from $SOURCE_ROOT as $SOURCE_OWNER."

# Build manifest as source owner (sizes, modes, SHA-256, link targets — never file content).
runuser -u "$SOURCE_OWNER" -- /bin/sh -c '${sq(BACKUP_MANIFEST_SCAN_INNER)}' opscrew "$SOURCE_ROOT" ${archiveEntriesQuoted} > "$tmp_scan" ||
  fail "Could not scan the carried game files in $SOURCE_ROOT for the manifest."
MF_ID="$MIGRATION_ID" MF_APP="$APP" MF_FROM_RT="$FROM_RUNTIME" MF_TO_RT="$TO_RUNTIME" awk '${sq(FORMAT_MANIFEST_AWK)}' "$tmp_scan" > "$tmp_manifest" ||
  fail "Could not format the migration manifest for $SOURCE_ROOT."
rm -f "$tmp_scan"

# Verify manifest members match archive members 1-to-1.
check_archive_matches_manifest "$tmp_tar" "$tmp_manifest" ||
  fail "Backup verification failed: the manifest entries do not match the archive members."

# Verify archive byte-for-byte against the held source via tar --compare as source owner.
runuser -u "$SOURCE_OWNER" -- tar --compare -f - -C "$SOURCE_ROOT" < "$tmp_tar" >/dev/null 2>&1 ||
  fail "Backup verification failed: the archive does not match the held source files (tar --compare found differences)."

archive_sha=$(sha256sum "$tmp_tar" | awk '{ print $1 }')
[ -n "$archive_sha" ] || fail "Could not compute the SHA-256 of the backup archive."
archive_bytes=$(stat -c '%s' "$tmp_tar")
printf '%s\\n' "$archive_sha" > "$tmp_sha"

chown root:root "$tmp_tar" "$tmp_manifest" "$tmp_sha"
chmod 0600 "$tmp_tar" "$tmp_manifest" "$tmp_sha"
mv -f "$tmp_tar" "$ARCHIVE_FILE"
mv -f "$tmp_manifest" "$MANIFEST_FILE"
mv -f "$tmp_sha" "$ARCHIVE_SHA_FILE"
trap - EXIT

update_move_state backup ok "" in-progress "$archive_sha" "$carried_bytes" "$carried_files" "$archive_bytes"`;

  const verifyBody = `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_ARCHIVE_VERIFY_HELPER}
${COMPARE_ARCHIVE_TO_MANIFEST_FN}
${renderNoLinkLoop(sourcePrefixes, "source game")}
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
for _gm_f in "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"; do
  _gm_stat=$(stat -c '%a %u %g' "$_gm_f" 2>/dev/null || echo '')
  [ "$_gm_stat" = "600 0 0" ] ||
    fail "Backup file $_gm_f must have mode 0600 owned by root:root (got \${_gm_stat:-unknown})." 5
done
state_has_phase_outcome "$STATE_FILE" backup ok || fail "Backup phase is not recorded as ok in $STATE_FILE." 5
check_archive_matches_manifest "$ARCHIVE_FILE" "$MANIFEST_FILE" ||
  fail "Backup verification failed: manifest members do not match archive members." 5
runuser -u "$SOURCE_OWNER" -- tar --compare -f - -C "$SOURCE_ROOT" < "$ARCHIVE_FILE" >/dev/null 2>&1 ||
  fail "Backup verification failed: source files differ from the backup archive (tar --compare failed)." 5`;

  return {
    check: buildScript("game-migrate.backup.check", scriptParams, checkBody, { tolerant: true }),
    apply: buildScript("game-migrate.backup.apply", scriptParams, applyBody),
    verify: buildScript("game-migrate.backup.verify", scriptParams, verifyBody),
    doing: `backing up carried game files for "${p.app}"`,
    timeoutMs: 3_600_000,
  };
}

// ---------------------------------------------------------------------------------------------
// Phase 2: `seed-docker` (FR-9225, FR-9226, plan.md D7, D9)

function seedDockerStepScripts(p: GameMigrateStepParams): StepScripts {
  if (p.toRuntime !== "docker" || p.fromRuntime !== "linuxgsm") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The "seed-docker" phase requires a native-to-Docker migration (got ${p.fromRuntime} to ${p.toRuntime}).`,
    );
  }

  const oldHome = gameMigrateLogicalHome("linuxgsm", p.app);
  const newHome = gameMigrateLogicalHome("docker", p.app);
  const appDir = `${APPS_DIR}/${p.app}`;
  const markerPath = gameMigrateMoveMarkerPath(p.app);

  // All path prefixes from /srv down to $DEST_ROOT inclusive
  const destPrefixes = pathPrefixesFromSrv(p.toRoot);
  // Path prefixes starting at /srv/apps/<app> down to $DEST_ROOT inclusive (to create if absent)
  const createPrefixes = destPrefixes.filter(
    (prefix) => prefix === appDir || prefix.startsWith(`${appDir}/`),
  );
  const createPrefixesQuoted = createPrefixes.map((d) => shellQuote(d)).join(" ");

  const scriptParams = {
    APP: p.app,
    ENVIRONMENT: p.environment,
    MIGRATION_ID: p.id,
    FROM_RUNTIME: p.fromRuntime,
    TO_RUNTIME: p.toRuntime,
    SOURCE_ROOT: p.fromRoot,
    DEST_ROOT: p.toRoot,
    APP_DIR: appDir,
    MARKER_FILE: markerPath,
    MARKER_COPIED: GAME_MIGRATE_MOVE_COPIED,
    DEST_OWNER: "deploy",
    OLD_HOME: oldHome,
    NEW_HOME: newHome,
    MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
    MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
    MOVE_DIR: gameMigrateDir(p.app, p.id),
    LOCK_FILE: gameMigrateLockPath(p.app, p.id),
    STATE_FILE: gameMigrateStatePath(p.app, p.id),
    ARCHIVE_FILE: gameMigrateArchivePath(p.app, p.id),
    ARCHIVE_SHA_FILE: gameMigrateArchiveShaPath(p.app, p.id),
    MANIFEST_FILE: gameMigrateManifestPath(p.app, p.id),
  };

  const readMarkerFn = `read_move_marker() {
  _rm_file=$1
  _rm_owner=$2
  [ ! -L "$_rm_file" ] || return 1
  runuser -u "$_rm_owner" -- /bin/sh -c '[ -f "$1" ] && [ ! -L "$1" ] && head -c 16 -- "$1"' opscrew "$_rm_file" 2>/dev/null
}`;

  const checkBody = `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_SEED_HELPERS}
${readMarkerFn}
${renderNoLinkCheck([...destPrefixes, markerPath])}
for _gm_p in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"; do
  if [ -L "$_gm_p" ]; then echo state=change; exit 0; fi
done
if [ ! -d "$DEST_ROOT" ]; then
  echo state=change
  exit 0
fi
marker_val=$(read_move_marker "$MARKER_FILE" "$DEST_OWNER" || true)
if [ "$marker_val" != "$MARKER_COPIED" ]; then
  echo state=change
  exit 0
fi
deploy_uid=$(id -u "$DEST_OWNER" 2>/dev/null || echo '')
dest_uid=$(stat -c '%u' "$DEST_ROOT" 2>/dev/null || echo '')
if [ -z "$deploy_uid" ] || [ "$dest_uid" != "$deploy_uid" ]; then
  echo state=change
  exit 0
fi
if ! state_has_phase_outcome "$STATE_FILE" seed-docker ok; then
  echo state=change
  exit 0
fi
if ! (verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE") >/dev/null 2>&1; then
  echo state=change
  exit 0
fi
if ! (verify_migrated_manifest "$DEST_ROOT" "$DEST_OWNER" "$MANIFEST_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 1) >/dev/null 2>&1; then
  echo state=change
  exit 0
fi
echo state=in-place`;

  const applyBody = `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_SEED_HELPERS}
${COMPARE_ARCHIVE_TO_MANIFEST_FN}
acquire_move_lock
refuse_if_purging_state "$STATE_FILE"
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
check_archive_matches_manifest "$ARCHIVE_FILE" "$MANIFEST_FILE" ||
  fail "Migration manifest does not match the verified backup archive."

deploy_uid=$(id -u "$DEST_OWNER" 2>/dev/null || echo '')
[ -n "$deploy_uid" ] || fail "The $DEST_OWNER user does not exist on this server."

${renderNoLinkLoop([...destPrefixes, markerPath], "destination game")}
for _gm_p in ${destPrefixes.map((d) => shellQuote(d)).join(" ")}; do
  if [ -e "$_gm_p" ] && [ ! -d "$_gm_p" ]; then
    fail "$_gm_p exists and is not a directory."
  fi
done
if [ -e "$MARKER_FILE" ] && [ ! -f "$MARKER_FILE" ]; then
  fail "$MARKER_FILE exists and is not a regular file."
fi

# Destination folder must be absent, or empty and owned by root or deploy.
# Only a half-written copy from an interrupted run of THIS exact migration (last seed-docker
# event is "started") may be cleared, strictly as $DEST_OWNER (never rm -rf as root, B1).
dest_uid=''
if [ -e "$DEST_ROOT" ]; then
  dest_uid=$(stat -c '%u' "$DEST_ROOT" 2>/dev/null || echo '')
  if [ "$dest_uid" != "0" ] && [ "$dest_uid" != "$deploy_uid" ]; then
    fail "The destination folder $DEST_ROOT is owned by uid \${dest_uid:-unknown}, not root or $DEST_OWNER. Fix its ownership or move it away, then try again."
  fi
  if [ -n "$(ls -A "$DEST_ROOT" 2>/dev/null)" ]; then
    if [ "$(last_phase_outcome "$STATE_FILE" seed-docker || true)" = started ]; then
      if [ "$dest_uid" = "0" ]; then
        chown -h "$DEST_OWNER:$DEST_OWNER" "$DEST_ROOT"
        dest_uid=$deploy_uid
      fi
      runuser -u "$DEST_OWNER" -- /bin/sh -c 'set -eu; [ -d "$1" ] && [ ! -L "$1" ] || exit 3; find "$1" -mindepth 1 -maxdepth 1 -xdev -exec rm -rf --one-file-system -- {} +' opscrew "$DEST_ROOT" ||
        fail "Could not clear the incomplete copy in $DEST_ROOT as $DEST_OWNER. Check if a filesystem is mounted there, then try again."
      [ -z "$(ls -A "$DEST_ROOT" 2>/dev/null)" ] ||
        fail "Could not empty the incomplete copy in $DEST_ROOT. Check permissions and try again."
    else
      fail "The destination folder $DEST_ROOT already holds files. Move them away, or run opscrew game migrate --discard if they are from an earlier attempt, then try again."
    fi
  fi
fi

# Verify destination filesystem has enough free space for the archive's bytes before extracting.
archive_bytes=$(stat -c '%s' "$ARCHIVE_FILE")
dest_parent="$DEST_ROOT"
while [ ! -d "$dest_parent" ] || [ -L "$dest_parent" ]; do
  _dp_next=$(dirname "$dest_parent")
  [ "$_dp_next" != "$dest_parent" ] || break
  dest_parent=$_dp_next
done
dest_avail=$(df -P -B1 "$dest_parent" 2>/dev/null | awk 'NR==2 { printf "%.0f", $4 + 0 }')
if [ -z "$dest_avail" ]; then
  dest_avail=$(df -P -k "$dest_parent" 2>/dev/null | awk 'NR==2 { printf "%.0f", ($4 + 0) * 1024 }')
fi
if [ -n "$dest_avail" ]; then
  need_msg=$(AVAIL="$dest_avail" NEED="$archive_bytes" MNT="$dest_parent" awk '
    BEGIN {
      if ((ENVIRON["AVAIL"] + 0) < (ENVIRON["NEED"] + 0)) {
        printf "Not enough free disk space on %s to extract the backup: need %s bytes, only %s bytes free.", ENVIRON["MNT"], ENVIRON["NEED"], ENVIRON["AVAIL"]
      }
    }')
  [ -z "$need_msg" ] || fail "$need_msg"
fi

# Create missing destination directories; only chown -h $DEST_ROOT when an existing empty dir was root-owned (B1).
for _gm_p in ${createPrefixesQuoted}; do
  [ ! -L "$_gm_p" ] || fail "Refusing a symbolic link at $_gm_p."
  if [ ! -e "$_gm_p" ]; then
    install -d -m 0755 -o "$DEST_OWNER" -g "$DEST_OWNER" "$_gm_p"
  fi
done
[ ! -L "$DEST_ROOT" ] || fail "Refusing a symbolic link at $DEST_ROOT."
if [ "$dest_uid" = "0" ]; then
  chown -h "$DEST_OWNER:$DEST_OWNER" "$DEST_ROOT"
fi

update_move_state seed-docker started "" in-progress

# Extract archive as deploy with R4 renames, rewrite links, and verify every entry against manifest.
extract_migrated_archive "$DEST_ROOT" "$DEST_OWNER" "$ARCHIVE_FILE" "$FROM_RUNTIME" "$TO_RUNTIME"
rewrite_migrated_links "$DEST_ROOT" "$DEST_OWNER" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME"
verify_migrated_manifest "$DEST_ROOT" "$DEST_OWNER" "$MANIFEST_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 1

# Write "copied" into .move.waiting atomically as deploy.
[ ! -L "$MARKER_FILE" ] || fail "Refusing a symbolic link at $MARKER_FILE."
runuser -u "$DEST_OWNER" -- /bin/sh -c 'set -eu; f=$1; v=$2; tmp="$f.tmp.$$"; rm -f "$tmp"; printf "%s\\n" "$v" > "$tmp"; mv -f "$tmp" "$f"' opscrew "$MARKER_FILE" "$MARKER_COPIED" ||
  fail "Could not write $MARKER_COPIED to $MARKER_FILE."

update_move_state seed-docker ok "" in-progress`;

  const verifyBody = `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_SEED_HELPERS}
${readMarkerFn}
${renderNoLinkLoop([...destPrefixes, markerPath], "destination game")}
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
deploy_uid=$(id -u "$DEST_OWNER" 2>/dev/null || echo '')
[ -n "$deploy_uid" ] || fail "The $DEST_OWNER user does not exist on this server." 5
[ -d "$DEST_ROOT" ] && [ ! -L "$DEST_ROOT" ] || fail "Destination folder $DEST_ROOT is missing." 5
dest_uid=$(stat -c '%u' "$DEST_ROOT" 2>/dev/null || echo '')
[ "$dest_uid" = "$deploy_uid" ] || fail "Destination folder $DEST_ROOT is not owned by $DEST_OWNER." 5
verify_migrated_manifest "$DEST_ROOT" "$DEST_OWNER" "$MANIFEST_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 1
marker_val=$(read_move_marker "$MARKER_FILE" "$DEST_OWNER" || true)
[ "$marker_val" = "$MARKER_COPIED" ] ||
  fail "Move marker $MARKER_FILE is missing or does not say $MARKER_COPIED." 5
state_has_phase_outcome "$STATE_FILE" seed-docker ok ||
  fail "seed-docker phase is not recorded as ok in $STATE_FILE." 5`;

  return {
    check: buildScript("game-migrate.seed-docker.check", scriptParams, checkBody, {
      tolerant: true,
    }),
    apply: buildScript("game-migrate.seed-docker.apply", scriptParams, applyBody),
    verify: buildScript("game-migrate.seed-docker.verify", scriptParams, verifyBody),
    doing: `seeding Docker game data for "${p.app}" from migration backup`,
    timeoutMs: 3_600_000,
  };
}

/**
 * Fixed check, apply and verify root scripts for the `backup` and `seed-docker` phases of the
 * `game-migrate` host step (T9206, FR-9223, FR-9225, FR-9226).
 */
export function gameMigrateCopyScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateCopyPhase,
): StepScripts {
  const p = parseGameMigrateStepParams(params);
  if (phase === "backup") return backupStepScripts(p);
  return seedDockerStepScripts(p);
}
