/**
 * Synthetic LinuxGSM home tree fixtures for Feature 092 (game runtime migration).
 *
 * Every game binary and save is a few synthetic bytes. Every password is generated with
 * `fakeSecret("generic-password", ...)` from `@opscrew/core/testing` so no secret-shaped literal
 * is ever committed.
 *
 * POSIX-only filesystem entries (symlinks on Windows without developer mode, FIFOs on Windows)
 * are gated cleanly via `POSIX_SYMLINKS_SUPPORTED` and `POSIX_FIFO_SUPPORTED`.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import goldenData from "./golden.json";

export const GOLDEN_CARRIED = goldenData;

/** True when POSIX symbolic links can be created on this host (always true on Linux/macOS). */
export const POSIX_SYMLINKS_SUPPORTED = (() => {
  if (process.platform === "win32") return false;
  const dir = mkdtempSync(join(tmpdir(), "opscrew-gm-link-"));
  try {
    symlinkSync(join(dir, "target"), join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** True when POSIX named pipes (FIFOs) can be created with `mkfifo` on this host. */
export const POSIX_FIFO_SUPPORTED = (() => {
  if (process.platform === "win32") return false;
  const dir = mkdtempSync(join(tmpdir(), "opscrew-gm-fifo-"));
  try {
    const res = spawnSync("mkfifo", [join(dir, "test.fifo")]);
    return res.status === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

export interface FixtureTree {
  /** Absolute native path to the written home directory. */
  readonly dir: string;
  readonly app: string;
  readonly serverScript: string;
  readonly runtime: "docker" | "linuxgsm";
  /** Fake password planted in `secrets-<script>.cfg` (never appears in output/state/logs). */
  readonly password: string;
  /** Every relative file/link path logically part of this fixture (sorted). */
  readonly logicalPaths: readonly string[];
  /** Whether POSIX symlinks were written to disk (false on Windows). */
  readonly linksCreated: boolean;
  /** Removes the temporary directory when the caller created one. */
  dispose(): void;
}

export interface TreeBuildOptions {
  /** Existing destination directory; when omitted, a fresh temp directory is created. */
  dir?: string;
  /** App name (used for native home paths such as `/srv/gamesrv/<app>`). */
  app?: string;
  /** Override the fake password (defaults to a deterministic `fakeSecret("generic-password")`). */
  password?: string;
  /** Plant `password` inside every regular file of the fixture (for secret non-leak tests). */
  plantPasswordEverywhere?: boolean;
}

function resolveDir(dir?: string): { target: string; owned: boolean } {
  if (dir !== undefined) {
    mkdirSync(dir, { recursive: true });
    return { target: dir, owned: false };
  }
  return { target: mkdtempSync(join(tmpdir(), "opscrew-gm-tree-")), owned: true };
}

function writeTreeFile(root: string, relPath: string, content: string, mode?: number): void {
  const abs = join(root, ...relPath.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  if (mode !== undefined && process.platform !== "win32") {
    chmodSync(abs, mode);
  }
}

function maybeSymlink(root: string, relPath: string, target: string): boolean {
  if (!POSIX_SYMLINKS_SUPPORTED) return false;
  const abs = join(root, ...relPath.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  symlinkSync(target, abs);
  return true;
}

/** Recursively walks a materialized fixture tree and returns sorted relative POSIX paths. */
export function walkFixtureTree(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const abs = join(root, entry);
    const rel = prefix === "" ? entry : `${prefix}/${entry}`;
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      out.push(...walkFixtureTree(abs, rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Docker LinuxGSM home for `armarserver`:
 * - `serverfiles/ArmaReforgerServer` (mode 0755) and a save under `serverfiles/profile/`;
 * - `config-lgsm/armarserver/` with `common.cfg`, `armarserver.cfg`, `secrets-armarserver.cfg`;
 * - `data/`, `backup/`, `log/` and `.machine-id`;
 * - under `.steam/`, one relative link and one absolute link into `/data/serverfiles`.
 */
export function dockerArmar(options: TreeBuildOptions = {}): FixtureTree {
  const { target, owned } = resolveDir(options.dir);
  const app = options.app ?? "armar";
  const serverScript = "armarserver";
  const password = options.password ?? fakeSecret("generic-password", "docker-armar");
  const extra = options.plantPasswordEverywhere ? `\n# planted=${password}\n` : "";

  writeTreeFile(
    target,
    "serverfiles/ArmaReforgerServer",
    `#!/bin/sh\n# synthetic armar binary${extra}\n`,
    0o755,
  );
  writeTreeFile(target, "serverfiles/profile/save.bin", `SYNTHETIC-ARMA-SAVE-v1${extra}`);
  writeTreeFile(target, "config-lgsm/armarserver/common.cfg", `maxplayers="32"${extra}\n`);
  writeTreeFile(target, "config-lgsm/armarserver/armarserver.cfg", `port="2001"${extra}\n`);
  writeTreeFile(
    target,
    "config-lgsm/armarserver/secrets-armarserver.cfg",
    `steamuser="fakeuser"\nsteampass="${password}"\n`,
    0o600,
  );
  writeTreeFile(target, "data/serverlist.csv", `armarserver,Arma Reforger${extra}\n`);
  writeTreeFile(target, "backup/armar-20261217.tar.gz", `synthetic-backup${extra}`);
  writeTreeFile(target, "log/console/armarserver-console.log", `started${extra}\n`);
  writeTreeFile(target, ".machine-id", `0123456789abcdef0123456789abcdef${extra}\n`);
  writeTreeFile(target, ".steam/sdk64/steamclient.so", `synthetic-steamclient${extra}`);

  const relOk = maybeSymlink(target, ".steam/relative-link", "../serverfiles/ArmaReforgerServer");
  const absOk = maybeSymlink(target, ".steam/abs-link", "/data/serverfiles/ArmaReforgerServer");

  const logicalPaths = [
    ".machine-id",
    ".steam/abs-link",
    ".steam/relative-link",
    ".steam/sdk64/steamclient.so",
    "backup/armar-20261217.tar.gz",
    "config-lgsm/armarserver/armarserver.cfg",
    "config-lgsm/armarserver/common.cfg",
    "config-lgsm/armarserver/secrets-armarserver.cfg",
    "data/serverlist.csv",
    "log/console/armarserver-console.log",
    "serverfiles/ArmaReforgerServer",
    "serverfiles/profile/save.bin",
  ].sort();

  return {
    dir: target,
    app,
    serverScript,
    runtime: "docker",
    password,
    logicalPaths,
    linksCreated: relOk && absOk,
    dispose() {
      if (owned) rmSync(target, { recursive: true, force: true });
    },
  };
}

/**
 * Native LinuxGSM home for `vhserver`:
 * - a world under `.config/unity3d/IronGate/Valheim/worlds_local/`;
 * - `serverfiles/valheim_server.x86_64`, and `serverfiles/steamapps/libraryfolders.vdf` naming
 *   the old home's path (allowed: Steam's own);
 * - `lgsm/config-lgsm/vhserver/` with a fake password in `secrets-vhserver.cfg`;
 * - `lgsm/data`, `lgsm/backup`, `lgsm/modules`, `lgsm/config-default`, `lgsm/lock`, `lgsm/tmp`,
 *   `linuxgsm.sh`, the `vhserver` launcher and `log/`;
 * - OpsCrew's `.tmux/`, `game-backups/` and `.opscrew-config-recovery/`;
 * - an absolute link into `/srv/gamesrv/<app>/serverfiles`.
 */
export function nativeValheim(options: TreeBuildOptions = {}): FixtureTree {
  const { target, owned } = resolveDir(options.dir);
  const app = options.app ?? "valheim";
  const serverScript = "vhserver";
  const password = options.password ?? fakeSecret("generic-password", "native-valheim");
  const extra = options.plantPasswordEverywhere ? `\n# planted=${password}\n` : "";
  const nativeHome = `/srv/gamesrv/${app}`;

  writeTreeFile(
    target,
    ".config/unity3d/IronGate/Valheim/worlds_local/valheim.db",
    `SYNTHETIC-VALHEIM-WORLD-DB${extra}`,
  );
  writeTreeFile(
    target,
    ".config/unity3d/IronGate/Valheim/worlds_local/valheim.fwl",
    `SYNTHETIC-VALHEIM-WORLD-FWL${extra}`,
  );
  writeTreeFile(
    target,
    "serverfiles/valheim_server.x86_64",
    `#!/bin/sh\n# synthetic valheim binary${extra}\n`,
    0o755,
  );
  writeTreeFile(
    target,
    "serverfiles/steamapps/libraryfolders.vdf",
    `"libraryfolders"\n{\n  "0"\n  {\n    "path" "${nativeHome}/serverfiles"\n  }\n}${extra}\n`,
  );
  writeTreeFile(target, "lgsm/config-lgsm/vhserver/common.cfg", `servername="Test"${extra}\n`);
  writeTreeFile(target, "lgsm/config-lgsm/vhserver/vhserver.cfg", `port="2456"${extra}\n`);
  writeTreeFile(
    target,
    "lgsm/config-lgsm/vhserver/secrets-vhserver.cfg",
    `serverpassword="${password}"\n`,
    0o600,
  );
  writeTreeFile(target, "lgsm/data/serverlist.csv", `vhserver,Valheim${extra}\n`);
  writeTreeFile(target, "lgsm/backup/vh-20261217.tar.gz", `synthetic-backup${extra}`);
  writeTreeFile(target, "lgsm/modules/alert.sh", `#!/bin/sh\nexit 0${extra}\n`);
  writeTreeFile(
    target,
    "lgsm/config-default/config-lgsm/vhserver/_default.cfg",
    `gamename="Valheim"${extra}\n`,
  );
  writeTreeFile(target, "lgsm/lock/vhserver.lock", `12345${extra}\n`);
  writeTreeFile(target, "lgsm/tmp/work.tmp", `tmp${extra}\n`);
  writeTreeFile(target, "linuxgsm.sh", `#!/bin/sh\n# synthetic linuxgsm${extra}\n`, 0o755);
  writeTreeFile(target, "vhserver", `#!/bin/sh\n# synthetic launcher${extra}\n`, 0o755);
  writeTreeFile(target, "log/console/vhserver-console.log", `started${extra}\n`);
  writeTreeFile(target, ".tmux/tmux-999/vhserver-session", `socket-placeholder${extra}\n`);
  writeTreeFile(target, "game-backups/world-20261217.tar.gz", `agent-backup${extra}`);
  writeTreeFile(target, ".opscrew-config-recovery/recovery.json", `{"ok":true}${extra}\n`);

  const absOk = maybeSymlink(
    target,
    ".steam/abs-link",
    `${nativeHome}/serverfiles/valheim_server.x86_64`,
  );

  const logicalPaths = [
    ".config/unity3d/IronGate/Valheim/worlds_local/valheim.db",
    ".config/unity3d/IronGate/Valheim/worlds_local/valheim.fwl",
    ".opscrew-config-recovery/recovery.json",
    ".steam/abs-link",
    ".tmux/tmux-999/vhserver-session",
    "game-backups/world-20261217.tar.gz",
    "lgsm/backup/vh-20261217.tar.gz",
    "lgsm/config-default/config-lgsm/vhserver/_default.cfg",
    "lgsm/config-lgsm/vhserver/common.cfg",
    "lgsm/config-lgsm/vhserver/secrets-vhserver.cfg",
    "lgsm/config-lgsm/vhserver/vhserver.cfg",
    "lgsm/data/serverlist.csv",
    "lgsm/lock/vhserver.lock",
    "lgsm/modules/alert.sh",
    "lgsm/tmp/work.tmp",
    "linuxgsm.sh",
    "log/console/vhserver-console.log",
    "serverfiles/steamapps/libraryfolders.vdf",
    "serverfiles/valheim_server.x86_64",
    "vhserver",
  ].sort();

  return {
    dir: target,
    app,
    serverScript,
    runtime: "linuxgsm",
    password,
    logicalPaths,
    linksCreated: absOk,
    dispose() {
      if (owned) rmSync(target, { recursive: true, force: true });
    },
  };
}

/** Breaks the map: contains a symbolic link pointing outside the home (`/etc/passwd`). */
export function linkOutside(options: TreeBuildOptions = {}): FixtureTree {
  const base = dockerArmar(options);
  const ok = maybeSymlink(base.dir, "serverfiles/escape-link", "/etc/passwd");
  return {
    ...base,
    logicalPaths: [...base.logicalPaths, "serverfiles/escape-link"].sort(),
    linksCreated: base.linksCreated && ok,
  };
}

/** Breaks the map: contains a game config naming the old home's absolute path (`/data/serverfiles/...`). */
export function oldPathInConfig(options: TreeBuildOptions = {}): FixtureTree {
  const base = dockerArmar(options);
  const extra = options.plantPasswordEverywhere ? `,"secret":"${base.password}"` : "";
  writeTreeFile(
    base.dir,
    "serverfiles/profile/server.json",
    `{"profileDir":"/data/serverfiles/profile"${extra}}\n`,
  );
  return {
    ...base,
    logicalPaths: [...base.logicalPaths, "serverfiles/profile/server.json"].sort(),
  };
}

/** Breaks the map: contains a hard link inside the carried set (`serverfiles/profile/save-hardlink.bin`). */
export function hardLink(options: TreeBuildOptions = {}): FixtureTree {
  const base = dockerArmar(options);
  linkSync(
    join(base.dir, "serverfiles", "profile", "save.bin"),
    join(base.dir, "serverfiles", "profile", "save-hardlink.bin"),
  );
  return {
    ...base,
    logicalPaths: [...base.logicalPaths, "serverfiles/profile/save-hardlink.bin"].sort(),
  };
}

/** Breaks the map: contains a named pipe (FIFO) inside the carried set (requires POSIX `mkfifo`). */
export function fifo(options: TreeBuildOptions = {}): FixtureTree & { fifoCreated: boolean } {
  const base = dockerArmar(options);
  let fifoCreated = false;
  if (POSIX_FIFO_SUPPORTED) {
    const res = spawnSync("mkfifo", [join(base.dir, "serverfiles", "profile", "control.fifo")]);
    fifoCreated = res.status === 0;
  }
  return {
    ...base,
    fifoCreated,
    logicalPaths: fifoCreated
      ? [...base.logicalPaths, "serverfiles/profile/control.fifo"].sort()
      : base.logicalPaths,
  };
}

/** Breaks the map: Hytale (`hytserver`), on the denylist because saved credentials depend on machine id. */
export function hytserver(options: TreeBuildOptions = {}): FixtureTree {
  const { target, owned } = resolveDir(options.dir);
  const app = options.app ?? "hytale";
  const serverScript = "hytserver";
  const password = options.password ?? fakeSecret("generic-password", "hytserver");

  writeTreeFile(target, "serverfiles/HytaleServer", "#!/bin/sh\n# synthetic hytale\n", 0o755);
  writeTreeFile(target, "config-lgsm/hytserver/common.cfg", 'port="5520"\n');
  writeTreeFile(target, ".machine-id", "abcdef0123456789abcdef0123456789\n");

  return {
    dir: target,
    app,
    serverScript,
    runtime: "docker",
    password,
    logicalPaths: [
      ".machine-id",
      "config-lgsm/hytserver/common.cfg",
      "serverfiles/HytaleServer",
    ].sort(),
    linksCreated: true,
    dispose() {
      if (owned) rmSync(target, { recursive: true, force: true });
    },
  };
}

/** Reads every regular file's bytes in `root` (helper for tests). */
export function readFixtureFiles(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rel of walkFixtureTree(root)) {
    const abs = join(root, ...rel.split("/"));
    if (lstatSync(abs).isFile()) {
      result[rel] = readFileSync(abs, "utf8");
    }
  }
  return result;
}
