import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dockerArmar,
  fifo,
  GOLDEN_CARRIED,
  hardLink,
  linkOutside,
  nativeValheim,
  POSIX_FIFO_SUPPORTED,
  POSIX_SYMLINKS_SUPPORTED,
  readFixtureFiles,
  walkFixtureTree,
} from "./__fixtures__/game-migrate";
import { BASH_AVAILABLE, ShellHarness, type ShellResult } from "./__fixtures__/shell-harness";
import {
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  type GameMigrateStepParams,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateManifestPath,
  gameMigrateStatePath,
  gameMigrateStepScripts,
  parseGameMigrateState,
} from "./game-migrate";
import {
  carriedArchiveEntries,
  expectedManifestEntriesAfterRename,
  GAME_MIGRATE_ARCHIVE_VERIFY_HELPER,
  GAME_MIGRATE_BACKUP_RESERVE_BYTES,
  GAME_MIGRATE_LINK_REWRITE_AWK,
  GAME_MIGRATE_LINK_REWRITE_HELPER,
  GAME_MIGRATE_MANIFEST_VERIFY_HELPER,
  GAME_MIGRATE_MOVE_COPIED,
  GAME_MIGRATE_MOVE_MARKER,
  GAME_MIGRATE_SEED_HELPERS,
  gameMigrateCopyScripts,
  gameMigrateLogicalHome,
  gameMigrateMoveMarkerPath,
  manifestDestPath,
  parseGameMigrateManifest,
  rewriteMigrationLinkTarget,
  tarTransformArgs,
  tarTransformRules,
} from "./game-migrate-copy";
import { buildScript } from "./shell";
import type { HostStep } from "./types";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MIGRATION_ID = "m-20261217-1a2b3c";

const NATIVE_TO_DOCKER_BASE: Omit<GameMigrateStepParams, "phase"> = {
  app: "valheim",
  environment: "prod",
  id: MIGRATION_ID,
  fromRuntime: "linuxgsm",
  toRuntime: "docker",
  fromRoot: "/srv/gamesrv/valheim",
  toRoot: "/srv/apps/valheim/game-data/data",
  serverScript: "vhserver",
  dockerImageDigest: DIGEST,
  dockerServices: "app opscrew-game-agent",
  // nativeValheim()'s only file under .steam is a symlink, so .steam exists only when POSIX symlinks are supported.
  carried: POSIX_SYMLINKS_SUPPORTED
    ? ".config .steam lgsm serverfiles"
    : ".config lgsm serverfiles",
  publicPorts: "2456/udp 2457/udp",
};

const DOCKER_TO_NATIVE_BASE: Omit<GameMigrateStepParams, "phase"> = {
  app: "armar",
  environment: "prod",
  id: MIGRATION_ID,
  fromRuntime: "docker",
  toRuntime: "linuxgsm",
  fromRoot: "/srv/apps/armar/game-data/data",
  toRoot: "/srv/gamesrv/armar",
  serverScript: "armarserver",
  dockerImageDigest: DIGEST,
  dockerServices: "app opscrew-game-agent",
  carried: ".steam config-lgsm serverfiles",
  publicPorts: "2001/udp 17777/udp",
};

function stepFor(params: GameMigrateStepParams): HostStep {
  return {
    id: "game-migrate",
    title: `Game migration ${params.phase}`,
    state: "change",
    scope: "app",
    params,
  };
}

function assertValidPosixShell(script: string): void {
  execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
}

const HAS_WORKING_BASH =
  BASH_AVAILABLE && spawnSync("bash", ["-c", "true"], { encoding: "utf8" }).status === 0;

const HAS_GNU_TOOLS =
  HAS_WORKING_BASH &&
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; find . -maxdepth 0 -printf x -quit"], {
    encoding: "utf8",
  }).stdout === "x" &&
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; tar --version"], {
    encoding: "utf8",
  }).stdout.includes("GNU tar");

/**
 * Installs realistic stubs for `runuser`, `id`, `chown`, `chmod` (on Windows), and `stat`
 * inside a `ShellHarness` so owner/mode enforcement runs identically on Windows Git Bash and Linux.
 */
function setupCopyHarness(h: ShellHarness): void {
  const realStat = spawnSync("bash", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
  const realChmod = spawnSync("bash", ["-c", "command -v chmod"], {
    encoding: "utf8",
  }).stdout.trim();
  const realMv = spawnSync("bash", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
  const realInstall = spawnSync("bash", ["-c", "command -v install"], {
    encoding: "utf8",
  }).stdout.trim();
  const isWin = process.platform === "win32";

  h.stub(
    "runuser",
    `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
printf '%s\\n' "runuser:$2" >> "$S/runuser.log"
shift 3
exec "$@"`,
    { log: false },
  );

  h.stub(
    "id",
    `flag=$1
user=\${2:-root}
case "$user" in
  root) uid=0; gid=0 ;;
  deploy) uid=1000; gid=1000 ;;
  gamesrv-*) uid=999; gid=999 ;;
  *) exit 1 ;;
esac
case "$flag" in
  -u) echo "$uid" ;;
  -g) echo "$gid" ;;
  *) echo "uid=$uid($user) gid=$gid($user)" ;;
esac`,
    { log: false },
  );

  // Track logical ownership changes (including `chown -h`).
  h.stub(
    "chown",
    `if [ "\${1:-}" = -h ]; then shift; fi
owner=$1
shift
for target in "$@"; do
  printf '%s\\t%s\\n' "$target" "$owner" >> "$S/owners.log"
done`,
  );

  // Track logical chmod modes (and run real chmod on POSIX).
  h.stub(
    "chmod",
    `mode=$1
shift
norm_mode=\${mode#0}
for target in "$@"; do
  printf '%s\\t%s\\n' "$target" "$norm_mode" >> "$S/modes.log"
done
${isWin ? "exit 0" : `exec '${realChmod}' "$mode" "$@"`}`,
    { log: false },
  );

  // Propagate tracked logical owner/mode across atomic `mv -f <tmp> <dest>`.
  h.stub(
    "mv",
    `'${realMv}' "$@"
rc=$?
if [ "$rc" -eq 0 ]; then
  src=''
  dst=''
  for a in "$@"; do
    case "$a" in -*) continue ;; esac
    src=$dst
    dst=$a
  done
  if [ -n "$src" ] && [ -n "$dst" ]; then
    if [ -f "$S/owners.log" ]; then
      last_o=$(TARGET="$src" awk -F'\\t' 'BEGIN { t = ENVIRON["TARGET"] } $1 == t { o = $2 } END { print o }' "$S/owners.log")
      [ -z "$last_o" ] || printf '%s\\t%s\\n' "$dst" "$last_o" >> "$S/owners.log"
    fi
    if [ -f "$S/modes.log" ]; then
      last_m=$(TARGET="$src" awk -F'\\t' 'BEGIN { t = ENVIRON["TARGET"] } $1 == t { m = $2 } END { print m }' "$S/modes.log")
      [ -z "$last_m" ] || printf '%s\\t%s\\n' "$dst" "$last_m" >> "$S/modes.log"
    fi
  fi
fi
exit $rc`,
    { log: false },
  );

  // Track `-o` owner passed to `install -d` while dropping `-o`/`-g` (and `-m` on Windows).
  const dropped = isWin ? "-o|-g|-m" : "-o|-g";
  h.stub(
    "install",
    `skip=no
rec_owner=''
rec_mode=''
last_flag=''
args=''
for a do
  shift
  if [ "$skip" = yes ]; then
    if [ "$last_flag" = -o ]; then rec_owner=$a; fi
    if [ "$last_flag" = -m ]; then rec_mode=\${a#0}; fi
    skip=no
    last_flag=''
    continue
  fi
  case "$a" in
    ${dropped}) skip=yes; last_flag=$a; continue ;;
    -m) set -- "$@" "$a"; last_flag=-m; continue ;;
  esac
  if [ "$last_flag" = -m ]; then rec_mode=\${a#0}; last_flag=''; fi
  set -- "$@" "$a"
done
'${realInstall}' "$@"
rc=$?
if [ "$rc" -eq 0 ] && [ -n "$rec_owner" ]; then
  for a in "$@"; do
    case "$a" in -*|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) continue ;; esac
    printf '%s\\t%s:%s\\n' "$a" "$rec_owner" "$rec_owner" >> "$S/owners.log"
    [ -z "$rec_mode" ] || printf '%s\\t%s\\n' "$a" "$rec_mode" >> "$S/modes.log"
  done
fi
exit $rc`,
    { log: false },
  );

  // Delegate size/mode to real stat, and return tracked logical uid/gid/mode for %u and '%a %u %g'.
  h.stub(
    "stat",
    `resolve_uid_gid() {
  target=$1
  if [ -f "$S/owners.log" ]; then
    last=$(TARGET="$target" awk -F'\\t' 'BEGIN { t = ENVIRON["TARGET"] } $1 == t { o = $2 } END { print o }' "$S/owners.log")
    case "$last" in
      deploy|deploy:*) echo "1000 1000"; return 0 ;;
      root|root:*) echo "0 0"; return 0 ;;
      gamesrv-*|gamesrv-*:*) echo "999 999"; return 0 ;;
      [0-9]*) u="\${last%%:*}"; echo "$u $u"; return 0 ;;
    esac
  fi
  if [ -f "$S/default-dest-uid" ] && case "$target" in */game-data/*) true ;; *) false ;; esac; then
    u=$(cat "$S/default-dest-uid")
    echo "$u $u"
    return 0
  fi
  echo "0 0"
}
if [ "$1" = -c ] && [ "$2" = %u ]; then
  ug=$(resolve_uid_gid "$3")
  echo "\${ug%% *}"
  exit 0
fi
if [ "$1" = -c ] && [ "$2" = "%a %u %g" ]; then
  target=$3
  ug=$(resolve_uid_gid "$target")
  ${
    isWin
      ? `mode=''
  if [ -f "$S/modes.log" ]; then
    mode=$(TARGET="$target" awk -F'\\t' 'BEGIN { t = ENVIRON["TARGET"] } $1 == t { m = $2 } END { print m }' "$S/modes.log")
  fi
  [ -n "$mode" ] || mode=$('${realStat}' -c '%a' "$target")`
      : `mode=$('${realStat}' -c '%a' "$target")`
  }
  echo "$mode $ug"
  exit 0
fi
exec '${realStat}' "$@"`,
    { log: false },
  );
}

/** Strips the ShellHarness root prefix from stored root paths before strict schema validation. */
function parseHarnessState(h: ShellHarness, rawJson: string) {
  const normalized = rawJson.replaceAll(h.root, "");
  return parseGameMigrateState(normalized);
}

/**
 * Runs `script` in `ShellHarness` while preserving the logical symlink-target prefixes `OLD_HOME`
 * and `NEW_HOME` (`/srv/gamesrv/<app>`, `/data`): `ShellHarness.rooted()` rewrites every `/srv`
 * to `${h.root}/srv` so real filesystem I/O stays sandboxed, whereas symlink targets created by
 * `nativeValheim()` / `dockerArmar()` point to logical paths without `${h.root}`.
 */
function runCopyScript(h: ShellHarness, script: string): ShellResult {
  const escapedRoot = h.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rooted = h
    .rooted(script)
    .replace(new RegExp(`^(OLD_HOME|NEW_HOME)='${escapedRoot}/srv/`, "gm"), "$1='/srv/");
  const file = join(h.dir, "script.sh");
  writeFileSync(file, rooted);
  const run = spawnSync("sh", [`${h.root}/script.sh`], {
    cwd: join(h.dir, "work"),
    encoding: "utf8",
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("T9206 shared helpers (pure TypeScript)", () => {
  it("maps carried archive entries cleanly for both directions", () => {
    expect(carriedArchiveEntries("docker", [".steam", "config-lgsm", "serverfiles"])).toEqual([
      ".steam",
      "config-lgsm",
      "serverfiles",
    ]);
    expect(carriedArchiveEntries("linuxgsm", [".config", ".steam", "lgsm", "serverfiles"])).toEqual(
      [".config", ".steam", "lgsm/config-lgsm", "serverfiles"],
    );
  });

  it("provides exact GNU tar --transform rules for both directions and refuses equal runtimes", () => {
    const d2n = tarTransformRules("docker", "linuxgsm");
    const n2d = tarTransformRules("linuxgsm", "docker");
    expect(d2n.length).toBeGreaterThanOrEqual(2);
    expect(n2d.length).toBeGreaterThanOrEqual(2);
    expect(tarTransformArgs("docker", "linuxgsm")).toContain("--transform=");
    expect(tarTransformArgs("linuxgsm", "docker")).toContain("--transform=");
    expect(() => tarTransformRules("docker", "docker")).toThrow(/different runtimes/i);
    expect(() => tarTransformRules("linuxgsm", "linuxgsm")).toThrow(/different runtimes/i);
  });

  it("rewrites absolute targets inside the old home through the renames, keeps relative targets, and refuses any other target", () => {
    // Docker -> native
    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        app: "armar",
        linkDestRelPath: ".steam/cfg-link",
        target: "/data/config-lgsm/armarserver/common.cfg",
      }),
    ).toBe("/srv/gamesrv/armar/lgsm/config-lgsm/armarserver/common.cfg");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        app: "armar",
        linkDestRelPath: ".steam/cfg-dir",
        target: "/data/config-lgsm",
      }),
    ).toBe("/srv/gamesrv/armar/lgsm/config-lgsm");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        app: "armar",
        linkDestRelPath: ".steam/abs-link",
        target: "/data/serverfiles/ArmaReforgerServer",
      }),
    ).toBe("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        app: "armar",
        linkDestRelPath: ".steam/home-link",
        target: "/data",
      }),
    ).toBe("/srv/gamesrv/armar");

    // Native -> Docker
    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        app: "valheim",
        linkDestRelPath: ".steam/cfg-link",
        target: "/srv/gamesrv/valheim/lgsm/config-lgsm/vhserver/common.cfg",
      }),
    ).toBe("/data/config-lgsm/vhserver/common.cfg");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        app: "valheim",
        linkDestRelPath: ".steam/cfg-dir",
        target: "/srv/gamesrv/valheim/lgsm/config-lgsm",
      }),
    ).toBe("/data/config-lgsm");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        app: "valheim",
        linkDestRelPath: ".steam/abs-link",
        target: "/srv/gamesrv/valheim/serverfiles/valheim_server.x86_64",
      }),
    ).toBe("/data/serverfiles/valheim_server.x86_64");

    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        app: "valheim",
        linkDestRelPath: ".steam/home-link",
        target: "/srv/gamesrv/valheim",
      }),
    ).toBe("/data");

    // Relative target inside home stays unchanged
    expect(
      rewriteMigrationLinkTarget({
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        app: "armar",
        linkDestRelPath: ".steam/relative-link",
        target: "../serverfiles/ArmaReforgerServer",
      }),
    ).toBe("../serverfiles/ArmaReforgerServer");

    // Refused targets: outside home, sibling prefix, traversal escape, empty, control chars
    const badTargets = [
      "/etc/passwd",
      "/data2/serverfiles/x",
      "/data/serverfiles/../../etc/passwd",
      "/srv/gamesrv/otherapp/serverfiles/x",
      "../../etc/passwd",
      "",
      "/data/bad\nline",
    ];
    for (const bad of badTargets) {
      expect(() =>
        rewriteMigrationLinkTarget({
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          app: "armar",
          linkDestRelPath: ".steam/bad-link",
          target: bad,
        }),
      ).toThrow(/symbolic link|outside|escaping|control|empty/i);
    }
  });

  it("maps manifest paths and rewrites manifest link entries cleanly for both directions", () => {
    expect(manifestDestPath("docker", "linuxgsm", "config-lgsm/armarserver/common.cfg")).toBe(
      "lgsm/config-lgsm/armarserver/common.cfg",
    );
    expect(manifestDestPath("linuxgsm", "docker", "lgsm/config-lgsm/vhserver/common.cfg")).toBe(
      "config-lgsm/vhserver/common.cfg",
    );
    expect(manifestDestPath("linuxgsm", "docker", "serverfiles/valheim_server.x86_64")).toBe(
      "serverfiles/valheim_server.x86_64",
    );

    const manifest = parseGameMigrateManifest(
      JSON.stringify({
        schemaVersion: 1,
        id: MIGRATION_ID,
        app: "valheim",
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        entries: [
          {
            kind: "file",
            path: "lgsm/config-lgsm/vhserver/common.cfg",
            size: 10,
            mode: "0644",
            sha256: "b".repeat(64),
          },
          {
            kind: "link",
            path: ".steam/cfg-link",
            mode: "0777",
            target: "/srv/gamesrv/valheim/lgsm/config-lgsm/vhserver/common.cfg",
          },
        ],
      }),
    );

    const expected = expectedManifestEntriesAfterRename(manifest);
    expect(expected).toEqual([
      {
        kind: "link",
        path: ".steam/cfg-link",
        mode: "0777",
        target: "/data/config-lgsm/vhserver/common.cfg",
      },
      {
        kind: "file",
        path: "config-lgsm/vhserver/common.cfg",
        size: 10,
        mode: "0644",
        sha256: "b".repeat(64),
      },
    ]);
  });

  it("computes logical homes, marker path, and enforces safety invariants on rendered scripts", () => {
    expect(gameMigrateLogicalHome("docker", "armar")).toBe("/data");
    expect(gameMigrateLogicalHome("linuxgsm", "armar")).toBe("/srv/gamesrv/armar");
    expect(gameMigrateMoveMarkerPath("valheim")).toBe(
      `/srv/apps/valheim/${GAME_MIGRATE_MOVE_MARKER}`,
    );
    expect(GAME_MIGRATE_MOVE_COPIED).toBe("copied");
    expect(GAME_MIGRATE_BACKUP_RESERVE_BYTES).toBe(1024 * 1024 * 1024);

    // seed-docker refuses docker -> linuxgsm
    expect(() =>
      gameMigrateCopyScripts({ ...DOCKER_TO_NATIVE_BASE, phase: "seed-docker" }, "seed-docker"),
    ).toThrow(/docker/i);

    const backupScripts = gameMigrateStepScripts(
      stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
    );
    const seedScripts = gameMigrateStepScripts(
      stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
    );

    // Every mutating apply script inlines GAME_MIGRATE_DIR_AND_LOCK_HELPERS and acquires flock
    expect(backupScripts.apply).toContain("acquire_move_lock");
    expect(backupScripts.apply).toContain("flock -n 9");
    expect(seedScripts.apply).toContain("acquire_move_lock");
    expect(seedScripts.apply).toContain("flock -n 9");

    // B1: seed-docker.apply never runs rm -rf as root on $DEST_ROOT, and uses chown -h only when dest_uid=0
    expect(seedScripts.apply).not.toMatch(/rm -rf --one-file-system "\$DEST_ROOT"/);
    expect(seedScripts.apply).toContain('chown -h "$DEST_OWNER:$DEST_OWNER" "$DEST_ROOT"');
    expect(seedScripts.apply).toContain('if [ "$dest_uid" = "0" ]');
    expect(seedScripts.apply).toContain('last_phase_outcome "$STATE_FILE" seed-docker');
    expect(seedScripts.apply).toContain(
      'check_archive_matches_manifest "$ARCHIVE_FILE" "$MANIFEST_FILE"',
    );

    // B2: seed-docker check/verify read .move.waiting strictly via runuser + head -c 16 (never cat as root)
    expect(seedScripts.check).not.toContain('cat "$MARKER_FILE"');
    expect(seedScripts.verify).not.toContain('cat "$MARKER_FILE"');
    expect(seedScripts.check).toContain("head -c 16");
    expect(seedScripts.verify).toContain("head -c 16");

    // B3: backup.apply never deletes existing archive/manifest/SHA before precheck and enforces state guard
    expect(backupScripts.apply).toContain('check_backup_allowed_by_state "$STATE_FILE"');
    expect(backupScripts.apply).not.toContain('rm -f "$ARCHIVE_FILE"');
    expect(backupScripts.verify).toContain("stat -c '%a %u %g'");
    expect(backupScripts.verify).toContain("600 0 0");

    // Strict POSIX/BusyBox awk escaping for \{ in manifest parser
    expect(GAME_MIGRATE_MANIFEST_VERIFY_HELPER).toContain('/^[[:space:]]*\\{"kind":/');

    // Never use awk -v on any script (always ENVIRON[...])
    for (const s of [
      backupScripts.check,
      backupScripts.apply,
      backupScripts.verify,
      seedScripts.check,
      seedScripts.apply,
      seedScripts.verify,
      GAME_MIGRATE_ARCHIVE_VERIFY_HELPER,
      GAME_MIGRATE_LINK_REWRITE_HELPER,
      GAME_MIGRATE_MANIFEST_VERIFY_HELPER,
      GAME_MIGRATE_SEED_HELPERS,
    ]) {
      expect(s).not.toMatch(/\bawk\s+-v\b/);
    }

    if (BASH_AVAILABLE) {
      assertValidPosixShell(backupScripts.check);
      assertValidPosixShell(backupScripts.apply);
      assertValidPosixShell(backupScripts.verify);
      assertValidPosixShell(seedScripts.check);
      assertValidPosixShell(seedScripts.apply);
      assertValidPosixShell(seedScripts.verify);
    }
  });
});

describe.skipIf(!HAS_GNU_TOOLS)(
  "T9206 backup, shared copy helpers and seed-docker in ShellHarness (requires Bash and GNU tar/find)",
  () => {
    let h: ShellHarness;
    const run = (script: string) => runCopyScript(h, script);

    beforeEach(() => {
      h = new ShellHarness();
      setupCopyHarness(h);
    });

    afterEach(() => h.dispose());

    it("backs up nativeValheim as gamesrv-valheim into 0600 root files, passes tar --compare, and leaks zero password bytes", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      const params: GameMigrateStepParams = { ...NATIVE_TO_DOCKER_BASE, phase: "backup" };
      const scripts = gameMigrateStepScripts(stepFor(params));

      // Before backup, check reports state=change
      const preCheck = run(scripts.check);
      expect(preCheck.status, preCheck.stderr).toBe(0);
      expect(preCheck.stdout.trim()).toBe("state=change");

      // Run backup apply
      const applyRes = run(scripts.apply);
      expect(applyRes.status, applyRes.stderr).toBe(0);

      // Must have run tar & scans as gamesrv-valheim through runuser
      expect(h.read("/state/runuser.log")).toContain("runuser:gamesrv-valheim");

      const archiveRel = gameMigrateArchivePath("valheim", MIGRATION_ID);
      const shaRel = gameMigrateArchiveShaPath("valheim", MIGRATION_ID);
      const manifestRel = gameMigrateManifestPath("valheim", MIGRATION_ID);
      const stateRel = gameMigrateStatePath("valheim", MIGRATION_ID);

      expect(h.exists(archiveRel)).toBe(true);
      expect(h.exists(shaRel)).toBe(true);
      expect(h.exists(manifestRel)).toBe(true);
      expect(h.exists(stateRel)).toBe(true);

      if (process.platform !== "win32") {
        expect(statSync(h.native(gameMigrateDir("valheim", MIGRATION_ID))).mode & 0o777).toBe(
          0o700,
        );
        for (const f of [archiveRel, shaRel, manifestRel, stateRel]) {
          expect(statSync(h.native(f)).mode & 0o777).toBe(0o600);
        }
      }

      // Archive contains carried entries ONLY (never skipped lgsm/data, lgsm/backup, log, .tmux, etc.)
      const tarList = spawnSync(
        "tar",
        ["--force-local", "--quoting-style=literal", "-tf", h.posix(archiveRel)],
        {
          encoding: "utf8",
        },
      );
      expect(tarList.status).toBe(0);
      const members = tarList.stdout
        .split(/\r?\n/)
        .map((line) => line.replace(/\/$/, ""))
        .filter(Boolean);
      expect(members).toContain("lgsm/config-lgsm/vhserver/secrets-vhserver.cfg");
      expect(members).toContain(".config/unity3d/IronGate/Valheim/worlds_local/valheim.db");
      expect(members).toContain("serverfiles/valheim_server.x86_64");
      expect(members).not.toContain("lgsm/data/serverlist.csv");
      expect(members).not.toContain("lgsm/backup/vh-20261217.tar.gz");
      expect(members).not.toContain("lgsm/modules/alert.sh");
      expect(members).not.toContain("linuxgsm.sh");
      expect(members).not.toContain("vhserver");
      expect(members).not.toContain("log/console/vhserver-console.log");
      expect(members).not.toContain(".tmux/tmux-999/vhserver-session");
      expect(members).not.toContain("game-backups/world-20261217.tar.gz");
      expect(members).not.toContain(".opscrew-config-recovery/recovery.json");

      // Manifest and state file parse strictly and match archive SHA-256
      const manifestRaw = h.read(manifestRel) ?? "";
      const stateRaw = h.read(stateRel) ?? "";
      const shaRaw = (h.read(shaRel) ?? "").trim();

      const manifest = parseGameMigrateManifest(manifestRaw);
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.app).toBe("valheim");
      expect(manifest.entries.some((e) => e.path === "lgsm/config-lgsm/vhserver/common.cfg")).toBe(
        true,
      );

      const state = parseHarnessState(h, stateRaw);
      expect(state.archiveSha256).toBe(shaRaw);
      expect(state.sizes?.carriedFiles ?? 0).toBeGreaterThan(0);
      expect(state.sizes?.carriedBytes ?? 0).toBeGreaterThan(0);
      expect(state.sizes?.archiveBytes ?? 0).toBeGreaterThan(0);
      expect(state.events.some((e) => e.phase === "backup" && e.outcome === "ok")).toBe(true);

      // Verify passes while source is unchanged
      const verifyRes = run(scripts.verify);
      expect(verifyRes.status, verifyRes.stderr).toBe(0);

      // Re-running check now reports state=in-place
      const postCheck = run(scripts.check);
      expect(postCheck.status, postCheck.stderr).toBe(0);
      expect(postCheck.stdout.trim()).toBe("state=in-place");

      // Constitution IV: fake password bytes ARE in source.tar, NOWHERE in manifest, state, sha, or step output!
      const archiveBytes = readFileSync(h.native(archiveRel), "utf8");
      expect(archiveBytes).toContain(tree.password);
      expect(manifestRaw).not.toContain(tree.password);
      expect(stateRaw).not.toContain(tree.password);
      expect(shaRaw).not.toContain(tree.password);
      expect(applyRes.stdout).not.toContain(tree.password);
      expect(applyRes.stderr).not.toContain(tree.password);
      expect(verifyRes.stdout).not.toContain(tree.password);
      expect(verifyRes.stderr).not.toContain(tree.password);

      // Mutating ONE byte of a carried source file makes tar --compare fail!
      const cfgPath = join(srcPath, "lgsm", "config-lgsm", "vhserver", "vhserver.cfg");
      const original = readFileSync(cfgPath, "utf8");
      writeFileSync(cfgPath, original.replace("2456", "2457"), "utf8");

      const failedVerify = run(scripts.verify);
      expect(failedVerify.status).not.toBe(0);
      expect(failedVerify.stderr).toMatch(/compare|differ|match/i);

      tree.dispose();
    }, 120_000);

    it("fails backup.apply if a source byte changes between tar -c and tar --compare", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      const realTar = spawnSync("bash", ["-c", "command -v tar"], {
        encoding: "utf8",
      }).stdout.trim();
      const targetFile = h.posix("/srv/gamesrv/valheim/lgsm/config-lgsm/vhserver/vhserver.cfg");

      // Wrap tar so right after tar -c finishes, 1 byte of vhserver.cfg is mutated before tar --compare runs.
      h.stub(
        "tar",
        `'${realTar}' "$@"
rc=$?
case "$*" in
  *"--format=posix"*"-cf"*)
    printf 'port="9999"\\n' > '${targetFile}'
    ;;
esac
exit $rc`,
        { log: false },
      );

      const scripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
      );
      const res = run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/compare|differ|match/i);
      tree.dispose();
    }, 120_000);

    it("refuses a hard link in the carried set with a plain message", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = hardLink({ dir: srcPath });
      const scripts = gameMigrateStepScripts(
        stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
      );
      const res = run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/hard link/i);
      tree.dispose();
    }, 120_000);

    it("refuses a device, pipe, or socket in the carried set with a plain message", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      const realFind = spawnSync("bash", ["-c", "command -v find"], {
        encoding: "utf8",
      }).stdout.trim();

      for (const [kind, expectedPattern] of [
        ["c", /device/i],
        ["b", /device/i],
        ["p", /pipe|fifo/i],
        ["s", /socket/i],
      ] as const) {
        h.stub(
          "find",
          `case "$*" in
  *"-type c"*)
    printf '%s\\t%s\\n' '${kind}' 'serverfiles/bad-node'
    exit 0
    ;;
esac
exec '${realFind}' "$@"`,
          { log: false },
        );
        const scripts = gameMigrateStepScripts(
          stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
        );
        const res = run(scripts.apply);
        expect(res.status, `kind ${kind} must fail`).not.toBe(0);
        expect(res.stderr).toMatch(expectedPattern);
      }

      tree.dispose();
    }, 120_000);

    it.skipIf(!POSIX_FIFO_SUPPORTED)(
      "refuses a real POSIX FIFO in the carried set (requires POSIX mkfifo)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = fifo({ dir: srcPath });
        const scripts = gameMigrateStepScripts(
          stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
        );
        const res = run(scripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/pipe|fifo/i);
        tree.dispose();
      },
    );

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "refuses a symlink leaving the home during backup (requires POSIX symlinks)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = linkOutside({ dir: srcPath });
        const scripts = gameMigrateStepScripts(
          stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
        );
        const res = run(scripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/symbolic link|outside/i);
        tree.dispose();
      },
    );

    it("refuses backup when free disk space is too small, with a plain message", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      h.stub(
        "df",
        `printf 'Filesystem 1-blocks Used Available Capacity Mounted on\\n/dev/vda1 10000000 9999000 1000 99%% /\\n'`,
        { log: false },
      );
      const scripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
      );
      const res = run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/free.*space|disk space/i);
      tree.dispose();
    }, 120_000);

    it("removes and rebuilds a partial archive from an interrupted run", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      const moveDir = gameMigrateDir("valheim", MIGRATION_ID);

      // Plant a truncated partial archive and a leftover temp file from an interrupted run
      h.write(`${moveDir}/source.tar`, "PARTIAL-TRUNCATED-TAR-BYTES");
      h.write(`${moveDir}/.source.tar.tmp.9999`, "LEFTOVER-TEMP");

      const scripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
      );
      expect(run(scripts.check).stdout.trim()).toBe("state=change");

      const applyRes = run(scripts.apply);
      expect(applyRes.status, applyRes.stderr).toBe(0);
      expect(h.exists(`${moveDir}/.source.tar.tmp.9999`)).toBe(false);

      const verifyRes = run(scripts.verify);
      expect(verifyRes.status, verifyRes.stderr).toBe(0);
      expect(run(scripts.check).stdout.trim()).toBe("state=in-place");

      tree.dispose();
    }, 120_000);

    it("refuses backup.apply when state.json is not in-progress or a later phase was recorded, and preserves prior verified archive on failed precheck (B3)", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      const scripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
      );

      // 1. Produce a verified backup first
      expect(run(scripts.apply).status).toBe(0);
      const archiveRel = gameMigrateArchivePath("valheim", MIGRATION_ID);
      const shaRel = gameMigrateArchiveShaPath("valheim", MIGRATION_ID);
      const manifestRel = gameMigrateManifestPath("valheim", MIGRATION_ID);
      const stateRel = gameMigrateStatePath("valheim", MIGRATION_ID);
      const origArchive = readFileSync(h.native(archiveRel));
      const origSha = h.read(shaRel);
      const origManifest = h.read(manifestRel);
      const origState = h.read(stateRel);

      // 2. Failing precheck (insufficient space) MUST NOT delete or alter the existing verified backup
      h.stub(
        "df",
        `printf 'Filesystem 1-blocks Used Available Capacity Mounted on\\n/dev/vda1 10000000 9999000 1000 99%% /\\n'`,
        { log: false },
      );
      const lowSpaceRes = run(scripts.apply);
      expect(lowSpaceRes.status).not.toBe(0);
      expect(readFileSync(h.native(archiveRel)).equals(origArchive)).toBe(true);
      expect(h.read(shaRel)).toBe(origSha);
      expect(h.read(manifestRel)).toBe(origManifest);
      expect(h.read(stateRel)).toBe(origState);

      // Restore normal df
      h.stub(
        "df",
        `printf 'Filesystem 1-blocks Used Available Capacity Mounted on\\n/dev/vda1 100000000000 1000 99999999000 1%% /\\n'`,
        { log: false },
      );

      // 3. Refuse when state.json has a non-in-progress status (cut-over, rolled-back, aborted, finished)
      for (const status of ["cut-over", "rolled-back", "aborted", "finished"] as const) {
        const parsed = JSON.parse(origState ?? "{}") as Record<string, unknown>;
        parsed.status = status;
        h.write(stateRel, JSON.stringify(parsed));
        const res = run(scripts.apply);
        expect(res.status, `status ${status} must be refused`).not.toBe(0);
        expect(res.stderr).toMatch(/Refusing to overwrite backup|in-progress/i);
        expect(readFileSync(h.native(archiveRel)).equals(origArchive)).toBe(true);
      }

      // 4. Refuse when state.json already recorded a later phase (e.g. seed-docker)
      const withLaterPhase = JSON.parse(origState ?? "{}") as {
        events: { phase: string; at: string; outcome: string }[];
      };
      withLaterPhase.events.push({
        phase: "seed-docker",
        at: "2026-12-17T12:10:00Z",
        outcome: "started",
      });
      h.write(stateRel, JSON.stringify(withLaterPhase));
      const laterRes = run(scripts.apply);
      expect(laterRes.status).not.toBe(0);
      expect(laterRes.stderr).toMatch(/later phase "seed-docker"/i);
      expect(readFileSync(h.native(archiveRel)).equals(origArchive)).toBe(true);

      tree.dispose();
    }, 120_000);

    it("stops backup and seed-docker when flock is already held", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      h.stub("flock", "exit 1", { log: false });

      const backupRes = run(
        gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply,
      );
      expect(backupRes.status).not.toBe(0);
      expect(backupRes.stderr).toMatch(/already in progress/i);

      const seedRes = run(
        gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })).apply,
      );
      expect(seedRes.status).not.toBe(0);
      expect(seedRes.stderr).toMatch(/already in progress/i);

      tree.dispose();
    }, 120_000);

    it("seeds Docker copy from nativeValheim backup: exact world, renamed config-lgsm, no skipped entries, same modes, marker=copied, and idempotent check", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const dstPath = h.native("/srv/apps/valheim/game-data/data");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });
      const sourceBefore = readFixtureFiles(srcPath);

      // Step 1: backup
      const backupScripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
      );
      expect(run(backupScripts.apply).status).toBe(0);

      // Pre-create an empty root-owned destination folder (as Docker's held deploy would)
      mkdirSync(dstPath, { recursive: true });
      h.write("/state/default-dest-uid", "0");

      // Step 2: seed-docker
      const seedScripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
      );
      expect(run(seedScripts.check).stdout.trim()).toBe("state=change");

      const seedApply = run(seedScripts.apply);
      expect(seedApply.status, seedApply.stderr).toBe(0);

      // Must have handed destination folder to deploy before extracting as deploy
      expect(h.read("/state/owners.log")).toContain(
        `${h.posix("/srv/apps/valheim/game-data/data")}\tdeploy:deploy`,
      );
      expect(h.read("/state/runuser.log")).toContain("runuser:deploy");

      // Marker says "copied"
      const markerRel = gameMigrateMoveMarkerPath("valheim");
      expect((h.read(markerRel) ?? "").trim()).toBe("copied");

      // Verify passes, and running check again reports state=in-place
      const seedVerify = run(seedScripts.verify);
      expect(seedVerify.status, seedVerify.stderr).toBe(0);
      expect(run(seedScripts.check).stdout.trim()).toBe("state=in-place");

      // Compare extracted paths against golden.json (filtering symlinks on Windows where linksCreated=false)
      const extractedPaths = walkFixtureTree(dstPath);
      const expectedPaths = tree.linksCreated
        ? [...GOLDEN_CARRIED.nativeValheim.carriedPaths]
        : GOLDEN_CARRIED.nativeValheim.carriedPaths.filter((p) => p !== ".steam/abs-link");
      expect(extractedPaths).toEqual(expectedPaths);

      // World files and renamed configs arrive byte-for-byte identical
      expect(
        readFileSync(
          join(dstPath, ".config", "unity3d", "IronGate", "Valheim", "worlds_local", "valheim.db"),
          "utf8",
        ),
      ).toBe(sourceBefore[".config/unity3d/IronGate/Valheim/worlds_local/valheim.db"]);
      expect(
        readFileSync(
          join(dstPath, ".config", "unity3d", "IronGate", "Valheim", "worlds_local", "valheim.fwl"),
          "utf8",
        ),
      ).toBe(sourceBefore[".config/unity3d/IronGate/Valheim/worlds_local/valheim.fwl"]);
      expect(readFileSync(join(dstPath, "config-lgsm", "vhserver", "common.cfg"), "utf8")).toBe(
        sourceBefore["lgsm/config-lgsm/vhserver/common.cfg"],
      );
      expect(
        readFileSync(join(dstPath, "config-lgsm", "vhserver", "secrets-vhserver.cfg"), "utf8"),
      ).toContain(tree.password);

      // Skipped entries are absent
      expect(existsSync(join(dstPath, "lgsm"))).toBe(false);
      expect(existsSync(join(dstPath, "linuxgsm.sh"))).toBe(false);
      expect(existsSync(join(dstPath, "vhserver"))).toBe(false);
      expect(existsSync(join(dstPath, "log"))).toBe(false);
      expect(existsSync(join(dstPath, ".tmux"))).toBe(false);
      expect(existsSync(join(dstPath, "game-backups"))).toBe(false);
      expect(existsSync(join(dstPath, ".opscrew-config-recovery"))).toBe(false);

      // Modes preserved on POSIX
      if (process.platform !== "win32") {
        expect(statSync(join(dstPath, "serverfiles", "valheim_server.x86_64")).mode & 0o777).toBe(
          0o755,
        );
        expect(
          statSync(join(dstPath, "config-lgsm", "vhserver", "secrets-vhserver.cfg")).mode & 0o777,
        ).toBe(0o600);
      }

      // Source is byte-for-byte unchanged
      expect(readFixtureFiles(srcPath)).toEqual(sourceBefore);

      // State file records seed-docker ok and leaks zero secrets
      const stateRaw = h.read(gameMigrateStatePath("valheim", MIGRATION_ID)) ?? "";
      const state = parseHarnessState(h, stateRaw);
      expect(state.events.some((e) => e.phase === "seed-docker" && e.outcome === "ok")).toBe(true);
      expect(stateRaw).not.toContain(tree.password);
      expect(seedApply.stdout).not.toContain(tree.password);
      expect(seedApply.stderr).not.toContain(tree.password);

      // Tampering with one byte in destination causes verify to fail and check to report state=change
      writeFileSync(join(dstPath, "config-lgsm", "vhserver", "common.cfg"), "tampered\n", "utf8");
      expect(run(seedScripts.verify).status).not.toBe(0);
      expect(run(seedScripts.check).stdout.trim()).toBe("state=change");

      tree.dispose();
    }, 120_000);

    it("refuses seed-docker when destination holds files or is owned by an unexpected user", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const dstPath = h.native("/srv/apps/valheim/game-data/data");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });

      expect(
        run(gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply)
          .status,
      ).toBe(0);

      const seedScripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
      );

      // 1. Non-empty destination folder is refused and existing file stays untouched
      h.write("/srv/apps/valheim/game-data/data/existing.txt", "keep-me\n");
      const nonEmptyRes = run(seedScripts.apply);
      expect(nonEmptyRes.status).not.toBe(0);
      expect(nonEmptyRes.stderr).toMatch(/already holds files/i);
      expect(readFileSync(join(dstPath, "existing.txt"), "utf8")).toBe("keep-me\n");

      // 2. Empty destination owned by unexpected uid (e.g. 999 / gamesrv) is refused
      h.run(`rm -f '${h.posix("/srv/apps/valheim/game-data/data/existing.txt")}'`);
      h.write("/state/default-dest-uid", "999");
      const badOwnerRes = run(seedScripts.apply);
      expect(badOwnerRes.status).not.toBe(0);
      expect(badOwnerRes.stderr).toMatch(/not root or deploy/i);

      tree.dispose();
    }, 120_000);

    it("refuses seed-docker when the archive SHA-256 differs from state.json", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });

      expect(
        run(gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply)
          .status,
      ).toBe(0);

      // Corrupt the archive after backup
      const archiveAbs = h.native(gameMigrateArchivePath("valheim", MIGRATION_ID));
      writeFileSync(archiveAbs, Buffer.concat([readFileSync(archiveAbs), Buffer.from("corrupt")]));

      const seedRes = run(
        gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })).apply,
      );
      expect(seedRes.status).not.toBe(0);
      expect(seedRes.stderr).toMatch(/sha-256|mismatch|corrupt|hash/i);
      expect(h.exists("/srv/apps/valheim/game-data/data")).toBe(false);

      tree.dispose();
    }, 120_000);

    it("recovers cleanly when a previous seed-docker attempt of this migration was interrupted mid-copy", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });

      expect(
        run(gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply)
          .status,
      ).toBe(0);

      // Simulate an interrupted seed-docker: state.json has seed-docker started (no ok), dest has partial files
      const stateRel = gameMigrateStatePath("valheim", MIGRATION_ID);
      const rawState = JSON.parse(h.read(stateRel) ?? "{}") as {
        events: { phase: string; at: string; outcome: string }[];
      };
      rawState.events.push({
        phase: "seed-docker",
        at: "2026-12-17T12:05:00Z",
        outcome: "started",
      });
      h.write(stateRel, JSON.stringify(rawState));
      h.write("/srv/apps/valheim/game-data/data/partial.tmp", "half-written");
      h.write("/state/default-dest-uid", "1000");

      const seedScripts = gameMigrateStepScripts(
        stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
      );
      const retryRes = run(seedScripts.apply);
      expect(retryRes.status, retryRes.stderr).toBe(0);
      expect(h.exists("/srv/apps/valheim/game-data/data/partial.tmp")).toBe(false);
      expect(run(seedScripts.verify).status).toBe(0);

      // Once the LAST seed-docker event is "ok" (not "started"), a non-empty destination is refused again
      h.write("/srv/apps/valheim/game-data/data/stray.txt", "do-not-wipe");
      const postOkRes = run(seedScripts.apply);
      expect(postOkRes.status).not.toBe(0);
      expect(postOkRes.stderr).toMatch(/already holds files/i);
      expect(h.exists("/srv/apps/valheim/game-data/data/stray.txt")).toBe(true);

      tree.dispose();
    }, 120_000);

    it("refuses seed-docker when manifest.json does not match the verified backup archive", () => {
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({ dir: srcPath, app: "valheim" });

      expect(
        run(gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply)
          .status,
      ).toBe(0);

      // Tamper with manifest.json (archive SHA-256 still matches state.json, but manifest entries differ)
      const manifestRel = gameMigrateManifestPath("valheim", MIGRATION_ID);
      const mf = JSON.parse(h.read(manifestRel) ?? "{}") as { entries: unknown[] };
      mf.entries.pop();
      h.write(manifestRel, `${JSON.stringify(mf, null, 2).replace(/\{\n\s+"kind"/g, '{"kind"')}\n`);

      const seedRes = run(
        gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })).apply,
      );
      expect(seedRes.status).not.toBe(0);
      expect(seedRes.stderr).toMatch(/manifest does not match/i);
      expect(h.exists("/srv/apps/valheim/game-data/data")).toBe(false);

      tree.dispose();
    }, 120_000);

    it("exercises shared seed helpers in docker -> linuxgsm direction on dockerArmar (T9207 contract)", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const dstPath = h.native("/srv/gamesrv/armar");
      const tree = dockerArmar({ dir: srcPath, app: "armar" });

      // Step 1: backup dockerArmar
      const backupScripts = gameMigrateStepScripts(
        stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
      );
      const bRes = run(backupScripts.apply);
      expect(bRes.status, bRes.stderr).toBe(0);

      // Pre-populate native home with launcher & linuxgsm.sh as T9207 does before seeding
      h.write("/srv/gamesrv/armar/linuxgsm.sh", "#!/bin/sh\n");
      h.write("/srv/gamesrv/armar/armarserver", "#!/bin/sh\n");
      mkdirSync(join(dstPath, ".tmux"), { recursive: true });
      mkdirSync(join(dstPath, "lgsm", "modules"), { recursive: true });

      // Step 2: run shared helpers (verify_archive_against_state + extract + rewrite_links + verify_manifest with CHECK_NO_EXTRA=0)
      const seedScript = buildScript(
        "test.native-seed",
        {
          APP: "armar",
          MIGRATION_ID,
          MIGRATIONS_ROOT: "/srv/opscrew/game-migrations",
          MIGRATIONS_APP_DIR: "/srv/opscrew/game-migrations/armar",
          MOVE_DIR: gameMigrateDir("armar", MIGRATION_ID),
          ARCHIVE_FILE: gameMigrateArchivePath("armar", MIGRATION_ID),
          ARCHIVE_SHA_FILE: gameMigrateArchiveShaPath("armar", MIGRATION_ID),
          MANIFEST_FILE: gameMigrateManifestPath("armar", MIGRATION_ID),
          STATE_FILE: gameMigrateStatePath("armar", MIGRATION_ID),
          LOCK_FILE: `${gameMigrateDir("armar", MIGRATION_ID)}/lock`,
          DEST_ROOT: "/srv/gamesrv/armar",
          DEST_OWNER: "gamesrv-armar",
          FROM_RUNTIME: "docker",
          TO_RUNTIME: "linuxgsm",
          OLD_HOME: "/data",
          NEW_HOME: "/srv/gamesrv/armar",
        },
        `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${GAME_MIGRATE_SEED_HELPERS}
verify_archive_against_state "$MOVE_DIR" "$ARCHIVE_FILE" "$ARCHIVE_SHA_FILE" "$MANIFEST_FILE" "$STATE_FILE"
extract_migrated_archive "$DEST_ROOT" "$DEST_OWNER" "$ARCHIVE_FILE" "$FROM_RUNTIME" "$TO_RUNTIME"
rewrite_migrated_links "$DEST_ROOT" "$DEST_OWNER" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME"
verify_migrated_manifest "$DEST_ROOT" "$DEST_OWNER" "$MANIFEST_FILE" "$FROM_RUNTIME" "$TO_RUNTIME" "$OLD_HOME" "$NEW_HOME" 0`,
      );
      const sRes = run(seedScript);
      expect(sRes.status, sRes.stderr).toBe(0);

      // Verify renamed configs and carried files arrived alongside launcher
      expect(
        readFileSync(
          join(dstPath, "lgsm", "config-lgsm", "armarserver", "secrets-armarserver.cfg"),
          "utf8",
        ),
      ).toContain(tree.password);
      expect(readFileSync(join(dstPath, "serverfiles", "profile", "save.bin"), "utf8")).toContain(
        "SYNTHETIC-ARMA-SAVE-v1",
      );
      if (tree.linksCreated) {
        expect(readlinkSync(join(dstPath, ".steam", "abs-link"))).toBe(
          "/srv/gamesrv/armar/serverfiles/ArmaReforgerServer",
        );
        expect(readlinkSync(join(dstPath, ".steam", "relative-link"))).toBe(
          "../serverfiles/ArmaReforgerServer",
        );
      }
      // Skipped Docker entries are absent
      expect(existsSync(join(dstPath, ".machine-id"))).toBe(false);
      expect(existsSync(join(dstPath, "data"))).toBe(false);
      expect(existsSync(join(dstPath, "backup"))).toBe(false);
      expect(existsSync(join(dstPath, "log"))).toBe(false);
      // Native launcher & linuxgsm.sh were preserved
      expect(existsSync(join(dstPath, "linuxgsm.sh"))).toBe(true);
      expect(existsSync(join(dstPath, "armarserver"))).toBe(true);

      tree.dispose();
    }, 120_000);

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "rewrites absolute symlinks through renames in both directions and keeps relative links (requires POSIX symlinks)",
      () => {
        // 1. Native -> Docker with both serverfiles link and config-lgsm link + relative link
        const srcPath = h.native("/srv/gamesrv/valheim");
        const dstPath = h.native("/srv/apps/valheim/game-data/data");
        const tree = nativeValheim({ dir: srcPath, app: "valheim" });
        symlinkSync(
          "/srv/gamesrv/valheim/lgsm/config-lgsm/vhserver/common.cfg",
          join(srcPath, ".steam", "cfg-link"),
        );
        symlinkSync("../serverfiles/valheim_server.x86_64", join(srcPath, ".steam", "rel-link"));

        expect(
          run(gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })).apply)
            .status,
        ).toBe(0);
        const seedRes = run(
          gameMigrateStepScripts(stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })).apply,
        );
        expect(seedRes.status, seedRes.stderr).toBe(0);

        expect(lstatSync(join(dstPath, ".steam", "abs-link")).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(dstPath, ".steam", "abs-link"))).toBe(
          "/data/serverfiles/valheim_server.x86_64",
        );
        expect(readlinkSync(join(dstPath, ".steam", "cfg-link"))).toBe(
          "/data/config-lgsm/vhserver/common.cfg",
        );
        expect(readlinkSync(join(dstPath, ".steam", "rel-link"))).toBe(
          "../serverfiles/valheim_server.x86_64",
        );

        tree.dispose();
      },
    );

    it("prevents \\057 octal escape bypasses in the shell link-rewrite awk logic", () => {
      expect(GAME_MIGRATE_LINK_REWRITE_HELPER).toContain('ENVIRON["REL"]');
      const awkProg = GAME_MIGRATE_LINK_REWRITE_AWK;
      const cases = [
        {
          rel: ".steam/cfg-link",
          tgt: "/data/config-lgsm/armarserver/common.cfg",
          oldHome: "/data",
          newHome: "/srv/gamesrv/armar",
          fromRt: "docker",
          toRt: "linuxgsm",
          expected: "REWRITE\t/srv/gamesrv/armar/lgsm/config-lgsm/armarserver/common.cfg",
        },
        {
          rel: ".steam/cfg-link",
          tgt: "/srv/gamesrv/valheim/lgsm/config-lgsm/vhserver/common.cfg",
          oldHome: "/srv/gamesrv/valheim",
          newHome: "/data",
          fromRt: "linuxgsm",
          toRt: "docker",
          expected: "REWRITE\t/data/config-lgsm/vhserver/common.cfg",
        },
        {
          rel: ".steam/rel-link",
          tgt: "../serverfiles/ArmaReforgerServer",
          oldHome: "/data",
          newHome: "/srv/gamesrv/armar",
          fromRt: "docker",
          toRt: "linuxgsm",
          expected: "KEEP",
        },
        {
          rel: "a\\057b",
          tgt: "../../etc/passwd",
          oldHome: "/data",
          newHome: "/srv/gamesrv/armar",
          fromRt: "docker",
          toRt: "linuxgsm",
          expected: "FAIL",
        },
        {
          rel: "serverfiles/octal-abs",
          tgt: "/data/a\\057b/../../etc/passwd",
          oldHome: "/data",
          newHome: "/srv/gamesrv/armar",
          fromRt: "docker",
          toRt: "linuxgsm",
          expected: "FAIL",
        },
      ];

      for (const c of cases) {
        const res = spawnSync("awk", [awkProg], {
          env: {
            ...process.env,
            REL: c.rel,
            TGT: c.tgt,
            OLD_HOME: c.oldHome,
            NEW_HOME: c.newHome,
            FROM_RT: c.fromRt,
            TO_RT: c.toRt,
          },
          encoding: "utf8",
        });
        expect(res.status, res.stderr).toBe(0);
        const out = res.stdout.trim();
        if (c.expected === "FAIL") {
          expect(out.startsWith("FAIL\t"), `case ${JSON.stringify(c)} got ${out}`).toBe(true);
        } else {
          expect(out, `case ${JSON.stringify(c)}`).toBe(c.expected);
        }
      }
    });
  },
);
