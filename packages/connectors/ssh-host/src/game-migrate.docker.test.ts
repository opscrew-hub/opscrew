/**
 * Docker container integration tests for Feature 092 host steps (T9217):
 * Runs the real `game-migrate` and `linuxgsm` (`seedFrom`) host step scripts in real Debian 12
 * (`debian:12-slim`) containers with real GNU `tar`, `runuser`, `flock`, `mawk`, `ss`, `visudo`,
 * and real Linux users `deploy` and `gamesrv-test`, backed by `systemctl` and `docker` stubs that
 * spawn real synthetic UDP game listeners so `ss -H -lntu` port checks run for real.
 *
 * Covers:
 * - both directions (`nativeValheim()` native -> Docker, `dockerArmar()` Docker -> native),
 *   full cutover then `--finish` (`purge-source`);
 * - byte-for-byte file identity, R4 renames, exact ownership (`deploy` / `gamesrv-test`), exact
 *   modes, absent skipped entries, and untouched source until `--finish`;
 * - symlinks (relative kept, absolute inside home rewritten across renames, outside `/etc/...`
 *   refused);
 * - fault injection at every phase after `hold` (including full disk via small `tmpfs`), proving
 *   `release` restores the source with nothing deleted;
 * - deterministic mid-phase `SIGKILL` interruption and rerun ending in the exact same state as an
 *   uninterrupted run;
 * - never two game runtimes running simultaneously (verified from the stubs' unified lifecycle log);
 * - zero secret leakage (Constitution IV) across all stdout/stderr, `state.json`, and `manifest.json`;
 * - guaranteed cleanup of every container, image, and temp directory on pass or fail.
 *
 * Gated on `OPSCREW_DOCKER_TESTS=1`; skips with a clear message otherwise.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dockerArmar,
  type FixtureTree,
  GOLDEN_CARRIED,
  linkOutside,
  nativeValheim,
  readFixtureFiles,
} from "./__fixtures__/game-migrate";
import { applyHostPlan, HostApplyError } from "./apply";
import { gameAgentHostBoundsPath } from "./game-agent";
import {
  type GameMigrateStepParams,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateManifestPath,
  gameMigrateStatePath,
  inspectGameMigration,
  parseGameMigrateState,
  readGameMigrateState,
  renderGameMigrateLockAcquireScript,
} from "./game-migrate";
import { parseGameMigrateManifest } from "./game-migrate-copy";
import {
  gameMigrateDockerBackupDir,
  gameMigrateDockerControlDir,
  gameMigrateDockerRecoveryDir,
  planGameMigrateFinish,
} from "./game-migrate-end";
import { gameMigrateMarkerPath, planGameMigrateRollback } from "./game-migrate-hold";
import { hostPlanHash } from "./hash";
import {
  inspectLinuxGsm,
  LINUXGSM_UNIT_HEADER,
  linuxGsmHomeDir,
  linuxGsmJournalHelperPath,
  linuxGsmJournalSudoersPath,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUser,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
  renderLinuxGsmUnit,
} from "./linuxgsm";
import { nativeAgentPaths } from "./native-game-agent";
import { pipedScript } from "./shell";
import { HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping game-migrate.docker.test.ts: ${reason}`);
}

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "game-migrate");

const APP = "test";
const GAME_USER = linuxGsmUser(APP); // "gamesrv-test"
const NATIVE_ROOT = linuxGsmHomeDir(APP); // "/srv/gamesrv/test"
const DOCKER_ROOT = `/srv/apps/${APP}/game-data/data`;
const MIGRATION_ID = "m-20261220-1a2b3c";
const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;
const LINUXGSM_URL = `https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/${"1".repeat(40)}/linuxgsm.sh`;
const SYNTHETIC_LINUXGSM_TEXT = readFileSync(
  join(FIXTURES_DIR, "synthetic-linuxgsm.sh"),
  "utf8",
).replaceAll("\r\n", "\n");
const SYNTHETIC_LINUXGSM_SHA = sha256Hex(SYNTHETIC_LINUXGSM_TEXT);

const VALHEIM_PORTS = [2456, 2457] as const;
const ARMAR_PORTS = [2001, 17777] as const;

const NATIVE_TO_DOCKER_BASE: Omit<GameMigrateStepParams, "phase"> = {
  app: APP,
  environment: "prod",
  id: MIGRATION_ID,
  fromRuntime: "linuxgsm",
  toRuntime: "docker",
  fromRoot: NATIVE_ROOT,
  toRoot: DOCKER_ROOT,
  serverScript: "vhserver",
  dockerImageDigest: IMAGE_DIGEST,
  dockerServices: "app opscrew-game-agent",
  carried: ".config .steam lgsm serverfiles",
  publicPorts: "2456/udp 2457/udp",
};

const DOCKER_TO_NATIVE_BASE: Omit<GameMigrateStepParams, "phase"> = {
  app: APP,
  environment: "prod",
  id: MIGRATION_ID,
  fromRuntime: "docker",
  toRuntime: "linuxgsm",
  fromRoot: DOCKER_ROOT,
  toRoot: NATIVE_ROOT,
  serverScript: "armarserver",
  dockerImageDigest: IMAGE_DIGEST,
  dockerServices: "app opscrew-game-agent",
  carried: ".steam config-lgsm serverfiles",
  publicPorts: "2001/udp 17777/udp",
  dockerBackupDir: "worlds",
};

function composeYamlFor(ports: readonly number[]): string {
  const portLines = ports.map((p) => `      - "${p}:${p}/udp"`).join("\n");
  return `services:
  app:
    image: ghcr.io/example/game@${IMAGE_DIGEST}
    restart: unless-stopped
    volumes:
      - ./game-data/data:/data
      - ./game-control/data:/opscrew-control:ro
    ports:
${portLines}
  opscrew-game-agent:
    image: ghcr.io/example/agent@sha256:${"b".repeat(64)}
    restart: unless-stopped
    volumes:
      - ./game-agent/game-agent.mjs:/game-agent/game-agent.mjs:ro
      - type: bind
        source: ./game-data/data
        target: /game-data
        read_only: false
      - ./game-backups/worlds:/game-backups
  db:
    image: postgres:16
    restart: unless-stopped
    volumes:
      - db_data:/var/lib/postgresql/data
volumes:
  db_data:
`;
}

interface TreeEntrySnapshot {
  readonly kind: "file" | "dir" | "link";
  readonly mode: string;
  readonly owner: string;
  readonly size: number;
  readonly sha256?: string;
  readonly target?: string;
}

type TreeSnapshot = Record<string, TreeEntrySnapshot>;

interface LifecycleEvent {
  readonly ts_ns: number;
  readonly runtime: "native" | "docker" | "native-agent";
  readonly action: "start" | "stop";
  readonly target: string;
  readonly service?: string;
  readonly native_running: boolean;
  readonly docker_running: boolean;
}

interface KillTrigger {
  readonly tool: "systemctl" | "docker" | "runuser";
  readonly match: string;
  readonly script_contains?: string;
  readonly after?: number;
}

const activeContainers = new Set<string>();
const activeTempDirs = new Set<string>();
const activeFixtures = new Set<FixtureTree>();
let testImageTag = "";

function disposeFixture(fixture: FixtureTree | undefined): void {
  if (fixture === undefined) return;
  fixture.dispose();
  activeFixtures.delete(fixture);
}

/** Copies fixture runner scripts to a temp dir with guaranteed LF endings and builds the test image. */
function buildTestImage(): string {
  const ctxDir = mkdtempSync(join(tmpdir(), "opscrew-gm-img-"));
  activeTempDirs.add(ctxDir);
  try {
    const runnerFiles = [
      "Dockerfile.test",
      "udp-game.py",
      "stub-common.py",
      "stub-systemctl.py",
      "stub-docker.py",
      "stub-runuser-kill.py",
      "stub-apt-get.sh",
      "stub-dpkg.sh",
      "stub-curl.sh",
      "synthetic-linuxgsm.sh",
    ];
    for (const file of runnerFiles) {
      const text = readFileSync(join(FIXTURES_DIR, file), "utf8").replaceAll("\r\n", "\n");
      writeFileSync(join(ctxDir, file), text, "utf8");
    }
    const tag = `opscrew-gm-test:${randomBytes(6).toString("hex")}`;
    const res = spawnSync(
      "docker",
      ["build", "-q", "-f", join(ctxDir, "Dockerfile.test"), "-t", tag, ctxDir],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`docker build failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
    }
    return tag;
  } finally {
    rmSync(ctxDir, { recursive: true, force: true });
    activeTempDirs.delete(ctxDir);
  }
}

/**
 * A running Debian 12 container exposing `RemoteExec` so real `@opscrew/connector-ssh-host` plans
 * and functions (`applyHostPlan`, `inspectGameMigration`, `inspectLinuxGsm`, etc.) run directly
 * against real Linux users, GNU `tar`, `runuser`, `flock`, `mawk`, `ss`, and `visudo`.
 */
class DockerHost {
  readonly containerId: string;
  readonly allOutputs: string[] = [];
  readonly remote: RemoteExec;
  private disposed = false;

  constructor(options: { tmpfs?: readonly string[]; privileged?: boolean } = {}) {
    // `--cap-add SYS_PTRACE` matches a real Linux root host so `ss -H -ltnup` reports socket
    // process PIDs across users (`gamesrv-test`, `deploy`) instead of hiding them in Docker.
    const args = ["run", "-d", "--init", "--rm", "--cap-add", "SYS_PTRACE"];
    if (options.privileged) {
      args.push("--privileged");
    }
    for (const mountSpec of options.tmpfs ?? []) {
      args.push("--tmpfs", mountSpec);
    }
    args.push(testImageTag);

    const run = spawnSync("docker", args, { encoding: "utf8" });
    if (run.status !== 0) {
      throw new Error(`docker run failed (${run.status}):\n${run.stderr}\n${run.stdout}`);
    }
    this.containerId = run.stdout.trim();
    activeContainers.add(this.containerId);

    this.remote = {
      host: `docker:${this.containerId.slice(0, 12)}`,
      run: (command, opts) => this.execRemote(command, opts),
    };
  }

  private execRemote(
    command: string,
    opts?: { input?: string; timeoutMs?: number },
  ): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      // Pipe the command via stdin (`sh -s`) so large host scripts never hit Windows' 32 KiB
      // CreateProcess command-line limit (`ENAMETOOLONG`), while preserving `opts.input` on stdin.
      const child = spawn("docker", ["exec", "-i", this.containerId, "sh", "-s"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      const timer =
        opts?.timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGKILL");
            }, opts.timeoutMs)
          : undefined;

      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        this.allOutputs.push(stdout, stderr);
        resolve({
          exitCode: code ?? (timedOut ? 124 : 137),
          stdout,
          stderr,
          timedOut,
        });
      });

      child.stdin.write(pipedScript(command, opts?.input), "utf8");
      child.stdin.end();
    });
  }

  /** Executes a setup/assertion shell command synchronously inside the container. */
  sh(script: string, stdin?: string): { status: number; stdout: string; stderr: string } {
    const res = spawnSync("docker", ["exec", "-i", this.containerId, "sh", "-c", script], {
      input: stdin,
      encoding: "utf8",
    });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  }

  /** Like `sh`, but throws on non-zero exit status. */
  mustSh(script: string, stdin?: string): string {
    const res = this.sh(script, stdin);
    if (res.status !== 0) {
      throw new Error(
        `Container command failed (exit ${res.status}):\nSCRIPT:\n${script}\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`,
      );
    }
    return res.stdout;
  }

  /** Writes a text file inside the container with exact owner and octal mode. */
  writeFile(path: string, content: string, mode = "0644", owner = "root:root"): void {
    const normalized = content.replaceAll("\r\n", "\n");
    const res = spawnSync(
      "docker",
      [
        "exec",
        "-i",
        this.containerId,
        "sh",
        "-c",
        'set -eu; mkdir -p "$(dirname "$1")"; cat > "$1"; chown "$2" "$1"; chmod "$3" "$1"',
        "opscrew-write",
        path,
        owner,
        mode,
      ],
      { input: normalized, encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`writeFile(${path}) failed: ${res.stderr}`);
    }
  }

  /** Reads a UTF-8 file inside the container, or returns `undefined` if absent. */
  readFile(path: string): string | undefined {
    const out = spawnSync(
      "docker",
      [
        "exec",
        this.containerId,
        "sh",
        "-c",
        'if [ -f "$1" ]; then cat "$1"; else exit 44; fi',
        "opscrew-read",
        path,
      ],
      { encoding: "utf8" },
    );
    if (out.status === 44) return undefined;
    if (out.status !== 0) throw new Error(`readFile(${path}) failed: ${out.stderr}`);
    return out.stdout;
  }

  /** True when `path` exists (file, dir, or symlink) inside the container. */
  exists(path: string): boolean {
    const res = spawnSync(
      "docker",
      ["exec", this.containerId, "sh", "-c", '[ -e "$1" ] || [ -L "$1" ]', "opscrew-exists", path],
      { encoding: "utf8" },
    );
    return res.status === 0;
  }

  /**
   * Bootstraps container state in ONE `docker exec` call: initializes stub state, creates
   * directories with exact ownership/modes, materializes all regular files from `fixture` with
   * exact POSIX modes, symlinks, and ownership on the container's native Linux filesystem, writes
   * additional system/app files, and optionally runs a startup command (e.g. `systemctl enable --now`
   * or `docker compose up -d`).
   */
  bootstrap(options: {
    stubState: Record<string, unknown>;
    dirs?: ReadonlyArray<{ path: string; owner: string; mode: string }>;
    tree: {
      fixture: FixtureTree;
      destDir: string;
      owner: string;
      rootMode: string;
      fileModes: Readonly<Record<string, string>>;
      dirModes?: Readonly<Record<string, string>>;
      symlinks: Readonly<Record<string, string>>;
      extraFiles?: Readonly<Record<string, { content: string; mode: string }>>;
    };
    systemFiles?: ReadonlyArray<{ path: string; content: string; owner: string; mode: string }>;
    postCommands?: readonly string[];
  }): void {
    const fixtureFiles = readFixtureFiles(options.tree.fixture.dir);
    const treeFiles: Record<string, string> = { ...fixtureFiles };
    const fileModes: Record<string, string> = { ...options.tree.fileModes };
    for (const [rel, ex] of Object.entries(options.tree.extraFiles ?? {})) {
      treeFiles[rel] = ex.content;
      fileModes[rel] = ex.mode;
    }

    const payload = JSON.stringify({
      stubState: options.stubState,
      dirs: options.dirs ?? [],
      tree: {
        destDir: options.tree.destDir,
        owner: options.tree.owner,
        rootMode: options.tree.rootMode,
        files: treeFiles,
        fileModes,
        dirModes: options.tree.dirModes ?? {},
        symlinks: options.tree.symlinks,
      },
      systemFiles: (options.systemFiles ?? []).map((f) => ({
        ...f,
        content: f.content.replaceAll("\r\n", "\n"),
      })),
      postCommands: options.postCommands ?? [],
    });

    const res = spawnSync(
      "docker",
      [
        "exec",
        "-i",
        this.containerId,
        "python3",
        "-c",
        `import grp, json, os, pwd, subprocess, sys
cfg = json.load(sys.stdin)

def resolve_ids(owner):
    u, g = owner.split(":")
    return pwd.getpwnam(u).pw_uid, grp.getgrnam(g).gr_gid

os.makedirs("/var/lib/opscrew-stub", exist_ok=True)
with open("/var/lib/opscrew-stub/state.json", "w", encoding="utf-8") as fh:
    json.dump(cfg["stubState"], fh, indent=2, sort_keys=True)
    fh.write("\\n")

for d in cfg["dirs"]:
    os.makedirs(d["path"], exist_ok=True)
    uid, gid = resolve_ids(d["owner"])
    os.chown(d["path"], uid, gid)
    os.chmod(d["path"], int(d["mode"], 8))

tree = cfg["tree"]
root = tree["destDir"]
t_uid, t_gid = resolve_ids(tree["owner"])
os.makedirs(root, exist_ok=True)

for rel, content in tree["files"].items():
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="") as fh:
        fh.write(content)

for dirpath, _dirnames, filenames in os.walk(root):
    os.chmod(dirpath, 0o755)
    for fn in filenames:
        p = os.path.join(dirpath, fn)
        if not os.path.islink(p):
            os.chmod(p, 0o644)

for rel, mode_str in tree["fileModes"].items():
    os.chmod(os.path.join(root, rel), int(mode_str, 8))

for rel, target in tree["symlinks"].items():
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    if os.path.lexists(p):
        os.unlink(p)
    os.symlink(target, p)

for rel, mode_str in tree["dirModes"].items():
    p = os.path.join(root, rel)
    os.makedirs(p, exist_ok=True)
    os.chmod(p, int(mode_str, 8))

os.chmod(root, int(tree["rootMode"], 8))
os.lchown(root, t_uid, t_gid)
for dirpath, dirnames, filenames in os.walk(root):
    for name in dirnames + filenames:
        os.lchown(os.path.join(dirpath, name), t_uid, t_gid)

for sf in cfg["systemFiles"]:
    p = sf["path"]
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="") as fh:
        fh.write(sf["content"])
    uid, gid = resolve_ids(sf["owner"])
    os.chown(p, uid, gid)
    os.chmod(p, int(sf["mode"], 8))

for cmd in cfg["postCommands"]:
    subprocess.run(["/bin/sh", "-eu", "-c", cmd], check=True)
`,
      ],
      { input: payload, encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`bootstrap failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
    }
  }

  /** Takes a complete snapshot of every file, dir, and symlink under `root` (owner, mode, SHA-256, target). */
  snapshotTree(root: string): TreeSnapshot {
    const res = spawnSync(
      "docker",
      [
        "exec",
        this.containerId,
        "python3",
        "-c",
        `import grp, hashlib, json, os, pwd, stat, sys
root = sys.argv[1]
out = {}
if not os.path.isdir(root):
    print("{}")
    sys.exit(0)
for dirpath, dirnames, filenames in os.walk(root):
    dirnames.sort()
    filenames.sort()
    for name in dirnames + filenames:
        full = os.path.join(dirpath, name)
        rel = os.path.relpath(full, root).replace(os.sep, "/")
        st = os.lstat(full)
        try:
            u = pwd.getpwuid(st.st_uid).pw_name
        except KeyError:
            u = str(st.st_uid)
        try:
            g = grp.getgrgid(st.st_gid).gr_name
        except KeyError:
            g = str(st.st_gid)
        mode = f"{stat.S_IMODE(st.st_mode):04o}"
        owner = f"{u}:{g}"
        if stat.S_ISLNK(st.st_mode):
            out[rel] = {"kind": "link", "mode": mode, "owner": owner, "size": st.st_size, "target": os.readlink(full)}
        elif stat.S_ISDIR(st.st_mode):
            out[rel] = {"kind": "dir", "mode": mode, "owner": owner, "size": 0}
        elif stat.S_ISREG(st.st_mode):
            h = hashlib.sha256()
            with open(full, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
            out[rel] = {"kind": "file", "mode": mode, "owner": owner, "size": st.st_size, "sha256": h.hexdigest()}
print(json.dumps(out, sort_keys=True))`,
        root,
      ],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`snapshotTree(${root}) failed: ${res.stderr}`);
    }
    return JSON.parse(res.stdout) as TreeSnapshot;
  }

  /** Reads every event from the stubs' unified `/var/lib/opscrew-stub/lifecycle.log`. */
  readLifecycleLog(): LifecycleEvent[] {
    const raw = this.readFile("/var/lib/opscrew-stub/lifecycle.log") ?? "";
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LifecycleEvent);
  }

  /** Arms a one-shot deterministic mid-phase SIGKILL trigger (and installs runuser wrapper if needed). */
  armKillTrigger(trigger: KillTrigger): void {
    this.mustSh("rm -f /var/lib/opscrew-stub/kill-fired.txt");
    if (trigger.tool === "runuser") {
      this.mustSh("install -m 0755 /opt/opscrew-gm/stub-runuser-kill.py /usr/local/bin/runuser");
    }
    this.writeFile(
      "/var/lib/opscrew-stub/kill-trigger.json",
      `${JSON.stringify({ after: 1, seen: 0, ...trigger })}\n`,
    );
  }

  /** Disarms any kill trigger and removes the temporary `/usr/local/bin/runuser` wrapper. */
  disarmKillTrigger(): void {
    this.mustSh("rm -f /var/lib/opscrew-stub/kill-trigger.json /usr/local/bin/runuser");
  }

  /** Returns the fired-kill breadcrumb text (empty if no kill fired). */
  readKillFired(): string {
    return (this.readFile("/var/lib/opscrew-stub/kill-fired.txt") ?? "").trim();
  }

  /** Updates `state.json` `status` (matching the Wave 3 orchestrator after check or rollback). */
  async setMigrationStatus(status: "cut-over" | "rolled-back" | "aborted"): Promise<void> {
    const current = await readGameMigrateState(this.remote, APP, MIGRATION_ID);
    if (current === undefined) {
      throw new Error("Expected state.json to exist before updating migration status");
    }
    const next = parseGameMigrateState(JSON.stringify({ ...current, status }));
    this.writeFile(
      gameMigrateStatePath(APP, MIGRATION_ID),
      `${JSON.stringify(next)}\n`,
      "0600",
      "root:root",
    );
  }

  /** Reads currently listening UDP ports directly from real `ss -H -lntu`. */
  listeningUdpPorts(): number[] {
    const out = this.mustSh("ss -H -lntu");
    const ports: number[] = [];
    for (const line of out.split("\n")) {
      const cols = line.trim().split(/\s+/);
      if (cols[0] !== "udp" || !cols[4]) continue;
      const idx = cols[4].lastIndexOf(":");
      if (idx <= 0) continue;
      const port = Number(cols[4].slice(idx + 1));
      if (Number.isInteger(port)) ports.push(port);
    }
    return [...new Set(ports)].sort((a, b) => a - b);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    spawnSync("docker", ["rm", "-f", "-v", this.containerId], { encoding: "utf8" });
    activeContainers.delete(this.containerId);
  }
}

function migrateStep(params: GameMigrateStepParams): HostStep {
  return {
    id: "game-migrate",
    scope: "app",
    state: "change",
    title: `Game migration ${params.phase} (${params.app})`,
    params,
  };
}

function makePlan(steps: HostStep[], options: { deleteData?: true } = {}): HostPlan {
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: APP,
    ...(options.deleteData ? { deleteData: true } : {}),
    findings: [],
    steps,
  };
}

async function applyApproved(host: DockerHost, plan: HostPlan) {
  return applyHostPlan(host.remote, plan, {
    approvedHash: hostPlanHash(plan),
    command: "opscrew game migrate",
    verifyLogin: async () => true,
  });
}

function assertNeverTwoAtOnce(events: readonly LifecycleEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  let nativeRunning = false;
  let dockerRunning = false;
  for (const ev of events) {
    // Live kernel/stub process snapshot at the moment of the event
    expect(
      ev.native_running && ev.docker_running,
      `Both runtimes active simultaneously at event ${JSON.stringify(ev)}`,
    ).toBe(false);

    if (ev.runtime === "native") {
      nativeRunning = ev.action === "start";
    } else if (ev.runtime === "docker" && ev.service === "app") {
      dockerRunning = ev.action === "start";
    }
    expect(
      nativeRunning && dockerRunning,
      `Replayed start/stop overlap at event ${JSON.stringify(ev)}\nFull log:\n${JSON.stringify(events, null, 2)}`,
    ).toBe(false);
  }
}

function assertNoSecretLeak(
  host: DockerHost,
  password: string,
  extraTexts: readonly (string | undefined)[] = [],
): void {
  expect(password.length).toBeGreaterThanOrEqual(8);
  for (const out of host.allOutputs) {
    expect(out).not.toContain(password);
  }
  const containerArtefacts: Array<string | undefined> = [
    host.readFile(gameMigrateStatePath(APP, MIGRATION_ID)),
    host.readFile(gameMigrateManifestPath(APP, MIGRATION_ID)),
    host.readFile(gameMigrateArchiveShaPath(APP, MIGRATION_ID)),
    host.sh('for f in /var/lib/opscrew-stub/*.log; do [ -f "$f" ] && cat "$f"; done').stdout,
  ];
  for (const text of [...extraTexts, ...containerArtefacts]) {
    if (text !== undefined) {
      expect(text).not.toContain(password);
    }
  }
}

function leafEntriesOf(snapshot: TreeSnapshot): Record<string, TreeEntrySnapshot> {
  const out: Record<string, TreeEntrySnapshot> = {};
  for (const [k, v] of Object.entries(snapshot)) {
    if (v.kind !== "dir") out[k] = v;
  }
  return out;
}

/** Sets up a complete running native Valheim source inside `host` in a single exec. */
function setupNativeValheimSource(
  host: DockerHost,
  options: {
    extraSymlinks?: Readonly<Record<string, string>>;
    extraFiles?: Readonly<Record<string, { content: string; mode: string }>>;
    withNativeAgent?: boolean;
  } = {},
): FixtureTree {
  const fixture = nativeValheim({ app: APP });
  activeFixtures.add(fixture);
  const systemFiles: Array<{ path: string; content: string; owner: string; mode: string }> = [
    {
      path: linuxGsmUnitPath(APP),
      content: renderLinuxGsmUnit({ app: APP, serverScript: "vhserver" }),
      owner: "root:root",
      mode: "0644",
    },
    {
      path: linuxGsmJournalHelperPath(APP),
      content: renderLinuxGsmJournalHelper(APP),
      owner: "root:root",
      mode: "0755",
    },
    {
      path: linuxGsmJournalSudoersPath(APP),
      content: renderLinuxGsmJournalSudoers(APP),
      owner: "root:root",
      mode: "0440",
    },
  ];
  const postCommands: string[] = [];

  if (options.withNativeAgent) {
    const agent = nativeAgentPaths(APP);
    systemFiles.push(
      {
        path: agent.AGENT_UNIT_PATH,
        content: `${LINUXGSM_UNIT_HEADER}\n[Unit]\nDescription=Test native agent\n`,
        owner: "root:root",
        mode: "0644",
      },
      { path: agent.AGENT_JS, content: "// synthetic agent\n", owner: "root:root", mode: "0644" },
      {
        path: agent.AGENT_BOUNDS,
        content: `${JSON.stringify({ schemaVersion: 1, app: APP })}\n`,
        owner: "root:root",
        mode: "0644",
      },
      {
        path: agent.AGENT_SUDO,
        content: `${LINUXGSM_UNIT_HEADER}\n`,
        owner: "root:root",
        mode: "0440",
      },
    );
    postCommands.push(`systemctl enable --now ${agent.AGENT_UNIT}`);
  }
  postCommands.push(`systemctl enable --now ${linuxGsmUnitName(APP)}`);

  try {
    host.bootstrap({
      stubState: {
        units: {},
        containers: {},
        app_ports: { [APP]: [...VALHEIM_PORTS] },
        docker_app_ports: { [APP]: [...VALHEIM_PORTS] },
        images: {
          [IMAGE_DIGEST]: [
            "GAMESERVER=vhserver",
            "LGSM_LOGDIR=/data/log",
            "LGSM_SERVERFILES=/data/serverfiles",
            "LGSM_DATADIR=/data/data",
            "LGSM_CONFIG=/data/config-lgsm",
            "LGSM_BACKUPDIR=/data/backup",
          ],
        },
      },
      tree: {
        fixture,
        destDir: NATIVE_ROOT,
        owner: `${GAME_USER}:${GAME_USER}`,
        rootMode: "0750",
        fileModes: {
          "serverfiles/valheim_server.x86_64": "0755",
          "lgsm/config-lgsm/vhserver/secrets-vhserver.cfg": "0600",
          "linuxgsm.sh": "0755",
          vhserver: "0755",
          "lgsm/modules/alert.sh": "0755",
        },
        dirModes: {
          ".tmux": "0700",
        },
        symlinks: {
          ".steam/abs-link": `${NATIVE_ROOT}/serverfiles/valheim_server.x86_64`,
          ...(options.extraSymlinks ?? {}),
        },
        extraFiles: options.extraFiles,
      },
      systemFiles,
      postCommands,
    });
  } catch (err) {
    disposeFixture(fixture);
    throw err;
  }

  return fixture;
}

/** Sets up a complete running Docker Arma Reforger source inside `host` in a single exec. */
function setupDockerArmarSource(
  host: DockerHost,
  options: {
    fixture?: FixtureTree;
    extraSymlinks?: Readonly<Record<string, string>>;
    extraFiles?: Readonly<Record<string, { content: string; mode: string }>>;
  } = {},
): FixtureTree {
  const fixture = options.fixture ?? dockerArmar({ app: APP });
  activeFixtures.add(fixture);
  try {
    host.bootstrap({
      stubState: {
        units: {},
        containers: {},
        app_ports: { [APP]: [...ARMAR_PORTS] },
        docker_app_ports: { [APP]: [...ARMAR_PORTS] },
        images: {
          [IMAGE_DIGEST]: [
            "GAMESERVER=armarserver",
            "LGSM_LOGDIR=/data/log",
            "LGSM_SERVERFILES=/data/serverfiles",
            "LGSM_DATADIR=/data/data",
            "LGSM_CONFIG=/data/config-lgsm",
            "LGSM_BACKUPDIR=/data/backup",
          ],
        },
      },
      dirs: [
        { path: "/srv/apps", owner: "deploy:deploy", mode: "0750" },
        { path: `/srv/apps/${APP}`, owner: "deploy:deploy", mode: "0750" },
        { path: `/srv/apps/${APP}/game-data`, owner: "deploy:deploy", mode: "0750" },
        { path: `/srv/apps/${APP}/game-backups`, owner: "deploy:deploy", mode: "0750" },
        { path: gameMigrateDockerBackupDir(APP, "worlds"), owner: "deploy:deploy", mode: "0750" },
        { path: `/srv/apps/${APP}/game-control`, owner: "deploy:deploy", mode: "0750" },
        { path: gameMigrateDockerControlDir(APP, "data"), owner: "deploy:deploy", mode: "0750" },
        { path: `/srv/apps/${APP}/game-config-recovery`, owner: "deploy:deploy", mode: "0750" },
        { path: gameMigrateDockerRecoveryDir(APP, "data"), owner: "deploy:deploy", mode: "0750" },
      ],
      tree: {
        fixture,
        destDir: DOCKER_ROOT,
        owner: "deploy:deploy",
        rootMode: "0755",
        fileModes: {
          "serverfiles/ArmaReforgerServer": "0755",
          "config-lgsm/armarserver/secrets-armarserver.cfg": "0600",
        },
        symlinks: {
          ".steam/relative-link": "../serverfiles/ArmaReforgerServer",
          ".steam/abs-link": "/data/serverfiles/ArmaReforgerServer",
          ...(options.extraSymlinks ?? {}),
        },
        extraFiles: options.extraFiles,
      },
      systemFiles: [
        {
          path: `/srv/apps/${APP}/compose.yaml`,
          content: composeYamlFor(ARMAR_PORTS),
          owner: "deploy:deploy",
          mode: "0644",
        },
        {
          path: `${gameMigrateDockerBackupDir(APP, "worlds")}/world-20261220.tar.gz`,
          content: "synthetic-docker-world-backup\n",
          owner: "deploy:deploy",
          mode: "0644",
        },
        {
          path: `${gameMigrateDockerControlDir(APP, "data")}/control.json`,
          content: '{"ok":true}\n',
          owner: "deploy:deploy",
          mode: "0644",
        },
        {
          path: `${gameMigrateDockerRecoveryDir(APP, "data")}/recovery.json`,
          content: '{"ok":true}\n',
          owner: "deploy:deploy",
          mode: "0644",
        },
      ],
      postCommands: [
        `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up -d app opscrew-game-agent db`,
      ],
    });
  } catch (err) {
    disposeFixture(fixture);
    throw err;
  }
  return fixture;
}

describe.skipIf(reason !== undefined)(
  "game-migrate host steps in Debian 12 containers, both directions (T9217)",
  () => {
    beforeAll(() => {
      testImageTag = buildTestImage();
    }, 180_000);

    afterAll(() => {
      for (const fixture of [...activeFixtures]) {
        fixture.dispose();
        activeFixtures.delete(fixture);
      }
      for (const cid of [...activeContainers]) {
        spawnSync("docker", ["rm", "-f", "-v", cid], { encoding: "utf8" });
        activeContainers.delete(cid);
      }
      for (const dir of [...activeTempDirs]) {
        rmSync(dir, { recursive: true, force: true });
        activeTempDirs.delete(dir);
      }
      if (testImageTag !== "") {
        spawnSync("docker", ["rmi", "-f", testImageTag], { encoding: "utf8" });
        testImageTag = "";
      }
    });

    it("proves real Debian 12 tooling (tar, runuser, flock, mawk, ss), real users, UDP listeners, and flock serialization", {
      timeout: 120_000,
    }, async () => {
      const host = new DockerHost();
      let fixture: FixtureTree | undefined;
      try {
        fixture = setupNativeValheimSource(host);
        // Verify real Debian binaries and users are in place.
        const tools = host.mustSh(
          `set -eu
tar --version | head -n 1
for bin in runuser flock awk ss visudo; do command -v "$bin"; done
awk -W version 2>&1 | head -n 1
id -u deploy
id -u ${GAME_USER}`,
        );
        expect(tools).toContain("GNU tar");
        expect(tools).toContain("/usr/sbin/runuser");
        expect(tools).toContain("/usr/bin/flock");
        expect(tools).toContain("mawk");
        expect(tools).toContain("/usr/bin/ss");

        // Real kernel UDP sockets bound by the synthetic game listener owned by gamesrv-test.
        expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
        const inspect = await inspectGameMigration(host.remote, {
          ...NATIVE_TO_DOCKER_BASE,
          phase: "inspect",
        });
        expect(inspect.listeners.map((l) => `${l.port}/${l.proto}:${l.owner}`).sort()).toEqual([
          `2456/udp:${GAME_USER}`,
          `2457/udp:${GAME_USER}`,
        ]);

        // Real kernel flock serialization: holding the migration lock blocks a second run.
        const lockScript = renderGameMigrateLockAcquireScript({
          ...NATIVE_TO_DOCKER_BASE,
          phase: "prepare",
        });
        const firstAcquire = await host.remote.run(lockScript);
        expect(firstAcquire.exitCode).toBe(0);
        expect(firstAcquire.stdout).toContain("locked=yes");

        // Hold the lock from a separate background docker exec process.
        const holder = spawn(
          "docker",
          [
            "exec",
            host.containerId,
            "sh",
            "-c",
            `exec 9>"/srv/opscrew/game-migrations/${APP}/${MIGRATION_ID}/lock"; flock -n 9 || exit 1; echo LOCKED; sleep 30`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            let buf = "";
            holder.stdout.on("data", (chunk: Buffer) => {
              buf += chunk.toString("utf8");
              if (buf.includes("LOCKED")) resolve();
            });
            holder.on("error", reject);
            holder.on("exit", (code) =>
              reject(new Error(`lock holder exited unexpectedly (${code})`)),
            );
          });

          const blocked = await host.remote.run(lockScript);
          expect(blocked.exitCode).not.toBe(0);
          expect(blocked.stderr).toContain("already in progress");
        } finally {
          holder.kill("SIGKILL");
          await new Promise<void>((resolve) => holder.once("close", () => resolve()));
          // Ensure no lingering sleep holds the fd inside the container.
          host.sh(`pkill -f "sleep 30" 2>/dev/null || true`);
        }

        const afterRelease = await host.remote.run(lockScript);
        expect(afterRelease.exitCode).toBe(0);
        expect(afterRelease.stdout).toContain("locked=yes");

        assertNoSecretLeak(host, fixture.password);
      } finally {
        disposeFixture(fixture);
        host.dispose();
      }
    });

    it("migrates nativeValheim() from native LinuxGSM to Docker (full cutover + --finish)", {
      timeout: 300_000,
    }, async () => {
      const host = new DockerHost();
      let fixture: FixtureTree | undefined;
      try {
        fixture = setupNativeValheimSource(host, { withNativeAgent: true });
        const sourceBefore = host.snapshotTree(NATIVE_ROOT);

        // 1. Read-only inspect confirms source layout, real listeners, and absent destination.
        const preInspect = await inspectGameMigration(host.remote, {
          ...NATIVE_TO_DOCKER_BASE,
          phase: "inspect",
        });
        expect(preInspect.source.status).toBe("present");
        expect(preInspect.source.linksOutside).toEqual([]);
        expect(preInspect.source.linksOldHome).toEqual([".steam/abs-link"]);
        expect(preInspect.source.unreadable).toBe(false);
        expect(preInspect.destination.state).toBe("absent");
        expect(preInspect.unit?.activeState).toBe("active");
        expect(preInspect.unit?.gameProcesses).toBeGreaterThanOrEqual(1);
        expect(preInspect.listeners.map((l) => l.port).sort((a, b) => a - b)).toEqual([
          ...VALHEIM_PORTS,
        ]);

        // 2. Prepare writes empty move marker as deploy while native keeps running.
        const prepRes = await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" })]),
        );
        expect(prepRes.applied).toEqual(["game-migrate"]);
        expect(host.readFile(gameMigrateMarkerPath(APP))).toBe("");
        expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);

        // 3. Simulate merged PR held deploy (created app container + empty root-owned data dir).
        host.writeFile(
          `/srv/apps/${APP}/compose.yaml`,
          composeYamlFor(VALHEIM_PORTS),
          "0644",
          "deploy:deploy",
        );
        host.mustSh(
          `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up --no-start --no-deps app`,
        );
        host.mustSh(`install -d -m 0755 -o root -g root ${DOCKER_ROOT}`);

        // 4. Cutover plan: hold -> backup -> seed-docker.
        const cutoverRes = await applyApproved(
          host,
          makePlan([
            migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
            migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
            migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
          ]),
        );
        expect(cutoverRes.applied).toEqual(["game-migrate", "game-migrate", "game-migrate"]);

        // Native source is held stopped and all public ports are free.
        expect(host.listeningUdpPorts()).toEqual([]);
        expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).not.toBe(0);
        expect(
          host.mustSh(`systemctl show -p LoadState --value ${linuxGsmUnitName(APP)}`).trim(),
        ).toBe("masked");

        // Move folder and backup artefacts have strict root-only permissions.
        expect(
          host.mustSh(`stat -c '%a %u %g' "${gameMigrateDir(APP, MIGRATION_ID)}"`).trim(),
        ).toBe("700 0 0");
        const rawState = host.readFile(gameMigrateStatePath(APP, MIGRATION_ID));
        const rawManifest = host.readFile(gameMigrateManifestPath(APP, MIGRATION_ID));
        const rawSha = host.readFile(gameMigrateArchiveShaPath(APP, MIGRATION_ID));
        expect(rawState).toBeDefined();
        expect(rawManifest).toBeDefined();
        expect(rawSha).toBeDefined();
        const parsedState = parseGameMigrateState(rawState ?? "");
        const parsedManifest = parseGameMigrateManifest(rawManifest ?? "");
        expect(parsedState.archiveSha256).toBe((rawSha ?? "").trim());
        expect(parsedManifest.entries.length).toBeGreaterThan(0);

        // Destination copy matches GOLDEN_CARRIED.nativeValheim byte-for-byte with owner deploy.
        const destSnap = host.snapshotTree(DOCKER_ROOT);
        const destLeaves = leafEntriesOf(destSnap);
        expect(Object.keys(destLeaves).sort()).toEqual(
          [...GOLDEN_CARRIED.nativeValheim.carriedPaths].sort(),
        );
        for (const [rel, entry] of Object.entries(destSnap)) {
          expect(entry.owner, `owner of ${rel}`).toBe("deploy:deploy");
        }
        // Verify byte-for-byte content and exact mode for EVERY regular file in GOLDEN_CARRIED.nativeValheim.
        const expectedRenames: Record<string, string> = {
          ".config/unity3d/IronGate/Valheim/worlds_local/valheim.db":
            ".config/unity3d/IronGate/Valheim/worlds_local/valheim.db",
          ".config/unity3d/IronGate/Valheim/worlds_local/valheim.fwl":
            ".config/unity3d/IronGate/Valheim/worlds_local/valheim.fwl",
          "config-lgsm/vhserver/common.cfg": "lgsm/config-lgsm/vhserver/common.cfg",
          "config-lgsm/vhserver/secrets-vhserver.cfg":
            "lgsm/config-lgsm/vhserver/secrets-vhserver.cfg",
          "config-lgsm/vhserver/vhserver.cfg": "lgsm/config-lgsm/vhserver/vhserver.cfg",
          "serverfiles/steamapps/libraryfolders.vdf": "serverfiles/steamapps/libraryfolders.vdf",
          "serverfiles/valheim_server.x86_64": "serverfiles/valheim_server.x86_64",
        };
        const goldenNativeRegularFiles = GOLDEN_CARRIED.nativeValheim.carriedPaths
          .filter((rel) => destLeaves[rel]?.kind === "file")
          .sort();
        expect(Object.keys(expectedRenames).sort()).toEqual(goldenNativeRegularFiles);
        for (const [destRel, srcRel] of Object.entries(expectedRenames)) {
          expect(destLeaves[destRel]?.sha256, `sha256 of ${destRel}`).toBe(
            sourceBefore[srcRel]?.sha256,
          );
          expect(destLeaves[destRel]?.size, `size of ${destRel}`).toBe(sourceBefore[srcRel]?.size);
          expect(destLeaves[destRel]?.mode, `mode of ${destRel}`).toBe(sourceBefore[srcRel]?.mode);
        }
        expect(destLeaves["serverfiles/valheim_server.x86_64"]?.mode).toBe("0755");
        expect(destLeaves["config-lgsm/vhserver/secrets-vhserver.cfg"]?.mode).toBe("0600");
        // Absolute symlink rewritten into Docker's /data home.
        expect(destLeaves[".steam/abs-link"]?.target).toBe(
          "/data/serverfiles/valheim_server.x86_64",
        );
        // Every skipped entry is absent.
        for (const skipped of [
          "lgsm",
          "log",
          "linuxgsm.sh",
          "vhserver",
          ".tmux",
          "game-backups",
          ".opscrew-config-recovery",
        ]) {
          expect(host.exists(`${DOCKER_ROOT}/${skipped}`), `skipped ${skipped}`).toBe(false);
        }
        expect(host.readFile(gameMigrateMarkerPath(APP))?.trim()).toBe("copied");

        // 5. Simulate Docker deploy starting destination services, then run settle.
        host.mustSh(
          `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up -d app opscrew-game-agent`,
        );
        expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);

        const settleRes = await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "settle" })]),
        );
        expect(settleRes.applied).toEqual(["game-migrate"]);
        expect(host.exists(gameMigrateMarkerPath(APP))).toBe(false);

        // 6. Source is byte-for-byte unchanged until --finish!
        expect(host.snapshotTree(NATIVE_ROOT)).toEqual(sourceBefore);

        // 7. Mark cut-over (after outside check) and run --finish (planGameMigrateFinish).
        // Pass no serverScript to inspectLinuxGsm when destination is Docker (matching
        // provision/linuxgsm.ts so the shared bounds.json kept for Docker isn't flagged as native).
        await host.setMigrationStatus("cut-over");
        const currentLinuxGsm = await inspectLinuxGsm(host.remote, APP);
        const finishPlan = planGameMigrateFinish(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          { currentLinuxGsm, keepAgentBounds: true },
        );
        const finishRes = await applyApproved(host, finishPlan);
        expect(finishRes.applied).toEqual([
          "game-migrate",
          "game-agent",
          "linuxgsm",
          "game-migrate",
        ]);

        // Source data, game user, and move folder are gone; bounds manifest and Docker destination stay.
        expect(host.exists(NATIVE_ROOT)).toBe(false);
        expect(host.sh(`id -u ${GAME_USER}`).status).not.toBe(0);
        expect(host.exists(gameMigrateDir(APP, MIGRATION_ID))).toBe(false);
        expect(host.exists(gameAgentHostBoundsPath(APP))).toBe(true);
        expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
        expect(host.snapshotTree(DOCKER_ROOT)).toEqual(destSnap);

        // Idempotent rerun after finish makes no changes.
        const afterFinishLinuxGsm = await inspectLinuxGsm(host.remote, APP);
        const finishRerunPlan = planGameMigrateFinish(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          { currentLinuxGsm: afterFinishLinuxGsm, keepAgentBounds: true },
        );
        const rerunRes = await applyApproved(host, finishRerunPlan);
        expect(rerunRes.applied).toEqual([]);

        const lifecycle = host.readLifecycleLog();
        expect(lifecycle.some((e) => e.runtime === "native" && e.action === "stop")).toBe(true);
        expect(
          lifecycle.some(
            (e) => e.runtime === "docker" && e.service === "app" && e.action === "start",
          ),
        ).toBe(true);
        expect(
          lifecycle.some(
            (e) =>
              e.runtime === "docker" && e.service === "opscrew-game-agent" && e.action === "start",
          ),
        ).toBe(true);
        assertNeverTwoAtOnce(lifecycle);
        assertNoSecretLeak(host, fixture.password, [rawState, rawManifest, rawSha]);
      } finally {
        disposeFixture(fixture);
        host.dispose();
      }
    });

    it("migrates dockerArmar() from Docker to native LinuxGSM (full cutover + --finish)", {
      timeout: 300_000,
    }, async () => {
      const host = new DockerHost();
      let fixture: FixtureTree | undefined;
      try {
        fixture = setupDockerArmarSource(host);
        const sourceBefore = host.snapshotTree(DOCKER_ROOT);

        // 1. Read-only inspect confirms Docker source, image env, and real UDP listeners.
        const preInspect = await inspectGameMigration(host.remote, {
          ...DOCKER_TO_NATIVE_BASE,
          phase: "inspect",
        });
        expect(preInspect.source.status).toBe("present");
        expect(preInspect.source.linksOutside).toEqual([]);
        expect(preInspect.source.linksOldHome).toEqual([".steam/abs-link"]);
        expect(preInspect.source.unreadable).toBe(false);
        expect(preInspect.imageEnv.GAMESERVER).toBe("armarserver");
        expect(preInspect.destination.state).toBe("absent");
        expect(preInspect.listeners.map((l) => l.port).sort((a, b) => a - b)).toEqual([
          ...ARMAR_PORTS,
        ]);

        // 2. Cutover plan: hold -> backup -> linuxgsm (with seedFrom).
        const linuxgsmPlan = planLinuxGsm({
          app: APP,
          enabled: true,
          serverScript: "armarserver",
          linuxgsmUrl: LINUXGSM_URL,
          linuxgsmSha256: SYNTHETIC_LINUXGSM_SHA,
          seedFrom: MIGRATION_ID,
        });
        const cutoverRes = await applyApproved(
          host,
          makePlan([
            migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" }),
            migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
            ...linuxgsmPlan.steps,
          ]),
        );
        expect(cutoverRes.applied).toEqual(["game-migrate", "game-migrate", "linuxgsm"]);

        // Capture state & manifest before --finish deletes the move dir.
        const rawState = host.readFile(gameMigrateStatePath(APP, MIGRATION_ID));
        const rawManifest = host.readFile(gameMigrateManifestPath(APP, MIGRATION_ID));
        const rawSha = host.readFile(gameMigrateArchiveShaPath(APP, MIGRATION_ID));
        expect(rawState).toBeDefined();
        expect(rawManifest).toBeDefined();
        expect(rawSha).toBeDefined();
        expect(parseGameMigrateState(rawState ?? "").archiveSha256).toBe((rawSha ?? "").trim());
        expect(parseGameMigrateManifest(rawManifest ?? "").entries.length).toBeGreaterThan(0);

        // Native destination is running with real UDP listeners owned by gamesrv-test.
        expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
        const postInspect = await inspectGameMigration(host.remote, {
          ...DOCKER_TO_NATIVE_BASE,
          phase: "inspect",
        });
        expect(postInspect.unit?.activeState).toBe("active");
        expect(postInspect.listeners.map((l) => `${l.port}/${l.proto}:${l.owner}`).sort()).toEqual([
          `17777/udp:${GAME_USER}`,
          `2001/udp:${GAME_USER}`,
        ]);
        // Unrelated `db` container stayed running untouched!
        expect(postInspect.containers.map((c) => `${c.service}:${c.state}`)).toEqual([
          "db:running",
        ]);

        // Verify carried files and directories in /srv/gamesrv/test: exact bytes, owner gamesrv-test, exact modes.
        const nativeSnap = host.snapshotTree(NATIVE_ROOT);
        const nativeLeaves = leafEntriesOf(nativeSnap);
        for (const carriedRel of GOLDEN_CARRIED.dockerArmar.carriedPaths) {
          expect(nativeLeaves[carriedRel], `carried path ${carriedRel}`).toBeDefined();
        }
        const carriedRoots = [".steam", "lgsm/config-lgsm", "serverfiles"];
        const carriedEntries = Object.entries(nativeSnap).filter(
          ([rel]) =>
            rel === "lgsm" ||
            carriedRoots.some((root) => rel === root || rel.startsWith(`${root}/`)),
        );
        expect(carriedEntries.some(([, entry]) => entry.kind === "dir")).toBe(true);
        for (const [rel, entry] of carriedEntries) {
          expect(entry.owner, `owner of ${rel} (${entry.kind})`).toBe(`${GAME_USER}:${GAME_USER}`);
        }
        const expectedRenames: Record<string, string> = {
          ".steam/sdk64/steamclient.so": ".steam/sdk64/steamclient.so",
          "lgsm/config-lgsm/armarserver/armarserver.cfg": "config-lgsm/armarserver/armarserver.cfg",
          "lgsm/config-lgsm/armarserver/common.cfg": "config-lgsm/armarserver/common.cfg",
          "lgsm/config-lgsm/armarserver/secrets-armarserver.cfg":
            "config-lgsm/armarserver/secrets-armarserver.cfg",
          "serverfiles/ArmaReforgerServer": "serverfiles/ArmaReforgerServer",
          "serverfiles/profile/save.bin": "serverfiles/profile/save.bin",
        };
        const goldenDockerRegularFiles = GOLDEN_CARRIED.dockerArmar.carriedPaths
          .filter((rel) => nativeLeaves[rel]?.kind === "file")
          .sort();
        expect(Object.keys(expectedRenames).sort()).toEqual(goldenDockerRegularFiles);
        for (const [destRel, srcRel] of Object.entries(expectedRenames)) {
          expect(nativeLeaves[destRel]?.sha256, `sha256 of ${destRel}`).toBe(
            sourceBefore[srcRel]?.sha256,
          );
          expect(nativeLeaves[destRel]?.size, `size of ${destRel}`).toBe(
            sourceBefore[srcRel]?.size,
          );
          expect(nativeLeaves[destRel]?.mode, `mode of ${destRel}`).toBe(
            sourceBefore[srcRel]?.mode,
          );
        }
        expect(nativeLeaves["serverfiles/ArmaReforgerServer"]?.mode).toBe("0755");
        expect(nativeLeaves["lgsm/config-lgsm/armarserver/secrets-armarserver.cfg"]?.mode).toBe(
          "0600",
        );
        // Relative symlink stays relative; absolute symlink rewritten to /srv/gamesrv/test.
        expect(nativeLeaves[".steam/relative-link"]?.target).toBe(
          "../serverfiles/ArmaReforgerServer",
        );
        expect(nativeLeaves[".steam/abs-link"]?.target).toBe(
          `${NATIVE_ROOT}/serverfiles/ArmaReforgerServer`,
        );
        // Every skipped Docker entry is absent in the native home.
        for (const skipped of [".machine-id", "data", "backup", "log", "config-lgsm"]) {
          expect(host.exists(`${NATIVE_ROOT}/${skipped}`), `skipped ${skipped}`).toBe(false);
        }

        // Re-running seeded linuxgsm step reports in-place (nothing to do).
        const rerunSeedRes = await applyApproved(host, makePlan([...linuxgsmPlan.steps]));
        expect(rerunSeedRes.applied).toEqual([]);

        // Source is byte-for-byte unchanged until --finish!
        expect(host.snapshotTree(DOCKER_ROOT)).toEqual(sourceBefore);

        // 3. Mark cut-over, simulate a recreated held `app` container, and run --finish.
        await host.setMigrationStatus("cut-over");
        host.mustSh(
          `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up --no-start --no-deps app`,
        );
        const finishPlan = planGameMigrateFinish({
          ...DOCKER_TO_NATIVE_BASE,
          phase: "purge-source",
        });
        const finishRes = await applyApproved(host, finishPlan);
        expect(finishRes.applied).toEqual(["game-migrate"]);

        // All Docker source folders, marker, held app container, and move folder are gone.
        expect(host.exists(DOCKER_ROOT)).toBe(false);
        expect(host.exists(gameMigrateDockerBackupDir(APP, "worlds"))).toBe(false);
        expect(host.exists(gameMigrateDockerControlDir(APP, "data"))).toBe(false);
        expect(host.exists(gameMigrateDockerRecoveryDir(APP, "data"))).toBe(false);
        expect(host.exists(gameMigrateMarkerPath(APP))).toBe(false);
        expect(host.exists(gameMigrateDir(APP, MIGRATION_ID))).toBe(false);

        // Unrelated `db` container and native destination remain running and untouched.
        expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
        expect(host.snapshotTree(NATIVE_ROOT)).toEqual(nativeSnap);
        const remainingContainers = host
          .mustSh(
            `docker ps -a --filter "label=com.docker.compose.project=${APP}" --format '{{.Label "com.docker.compose.service"}}:{{.State}}'`,
          )
          .trim();
        expect(remainingContainers).toBe("db:running");

        // Idempotent rerun after finish.
        const finishRerun = await applyApproved(host, finishPlan);
        expect(finishRerun.applied).toEqual([]);

        const lifecycle = host.readLifecycleLog();
        expect(
          lifecycle.some(
            (e) => e.runtime === "docker" && e.service === "app" && e.action === "stop",
          ),
        ).toBe(true);
        expect(
          lifecycle.some(
            (e) =>
              e.runtime === "docker" && e.service === "opscrew-game-agent" && e.action === "stop",
          ),
        ).toBe(true);
        expect(
          lifecycle.some(
            (e) => e.runtime === "docker" && e.service === "db" && e.action === "start",
          ),
        ).toBe(true);
        expect(
          lifecycle.some(
            (e) => e.runtime === "docker" && e.service === "db" && e.action === "stop",
          ),
        ).toBe(false);
        expect(lifecycle.some((e) => e.runtime === "native" && e.action === "start")).toBe(true);
        assertNeverTwoAtOnce(lifecycle);
        assertNoSecretLeak(host, fixture.password, [rawState, rawManifest, rawSha]);
      } finally {
        disposeFixture(fixture);
        host.dispose();
      }
    });

    it("preserves relative symlinks, rewrites absolute links across R4 renames in both directions, and refuses links escaping the home", {
      timeout: 300_000,
    }, async () => {
      // Part A: Docker -> Native (relative link + absolute serverfiles link + absolute config-lgsm link).
      {
        const host = new DockerHost();
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupDockerArmarSource(host, {
            extraSymlinks: {
              ".steam/cfg-abs-link": "/data/config-lgsm/armarserver/common.cfg",
            },
          });
          const linuxgsmPlan = planLinuxGsm({
            app: APP,
            enabled: true,
            serverScript: "armarserver",
            linuxgsmUrl: LINUXGSM_URL,
            linuxgsmSha256: SYNTHETIC_LINUXGSM_SHA,
            seedFrom: MIGRATION_ID,
          });
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" }),
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
              ...linuxgsmPlan.steps,
            ]),
          );
          const dest = host.snapshotTree(NATIVE_ROOT);
          expect(dest[".steam/relative-link"]?.target).toBe("../serverfiles/ArmaReforgerServer");
          expect(dest[".steam/abs-link"]?.target).toBe(
            `${NATIVE_ROOT}/serverfiles/ArmaReforgerServer`,
          );
          expect(dest[".steam/cfg-abs-link"]?.target).toBe(
            `${NATIVE_ROOT}/lgsm/config-lgsm/armarserver/common.cfg`,
          );
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Part B: Native -> Docker (relative link + absolute serverfiles link + absolute lgsm/config-lgsm link).
      {
        const host = new DockerHost();
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupNativeValheimSource(host, {
            extraSymlinks: {
              ".steam/relative-link": "../serverfiles/valheim_server.x86_64",
              ".steam/cfg-abs-link": `${NATIVE_ROOT}/lgsm/config-lgsm/vhserver/common.cfg`,
            },
          });
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
            ]),
          );
          const dest = host.snapshotTree(DOCKER_ROOT);
          expect(dest[".steam/relative-link"]?.target).toBe("../serverfiles/valheim_server.x86_64");
          expect(dest[".steam/abs-link"]?.target).toBe("/data/serverfiles/valheim_server.x86_64");
          expect(dest[".steam/cfg-abs-link"]?.target).toBe("/data/config-lgsm/vhserver/common.cfg");
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Part C: Links escaping the home (/etc/passwd and relative ../../../etc/passwd) are refused.
      {
        const host = new DockerHost();
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupDockerArmarSource(host, {
            fixture: linkOutside({ app: APP }),
            extraSymlinks: {
              "serverfiles/escape-link": "/etc/passwd",
              "serverfiles/rel-escape": "../../../etc/passwd",
            },
          });
          const inspect = await inspectGameMigration(host.remote, {
            ...DOCKER_TO_NATIVE_BASE,
            phase: "inspect",
          });
          expect(inspect.source.linksOutside).toEqual([
            "serverfiles/escape-link",
            "serverfiles/rel-escape",
          ]);

          await applyApproved(
            host,
            makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" })]),
          );
          await expect(
            applyApproved(
              host,
              makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" })]),
            ),
          ).rejects.toThrow(/Refusing symbolic link/i);
          expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(false);
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }
    });

    it("rolls back cleanly on faults at EVERY phase after hold (native -> Docker), including small tmpfs full disk, leaving source running and nothing deleted", {
      timeout: 300_000,
    }, async () => {
      // Fault 1: `backup` fails due to full disk on a 1 MiB tmpfs at /srv/opscrew/game-migrations.
      {
        const host = new DockerHost({
          tmpfs: ["/srv/opscrew/game-migrations:rw,size=1m"],
        });
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupNativeValheimSource(host);
          const sourceBefore = host.snapshotTree(NATIVE_ROOT);
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
            ]),
          );
          expect(host.listeningUdpPorts()).toEqual([]);

          await expect(
            applyApproved(
              host,
              makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })]),
            ),
          ).rejects.toThrow(/Not enough free disk space/i);

          // Rollback restores native source; nothing deleted.
          const rollbackPlan = planGameMigrateRollback({
            ...NATIVE_TO_DOCKER_BASE,
            phase: "release",
          });
          await applyApproved(host, rollbackPlan);

          expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
          expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).toBe(0);
          expect(host.snapshotTree(NATIVE_ROOT)).toEqual(sourceBefore);
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Fault 2: `seed-docker` fails due to full disk on a 32 KiB tmpfs mounted at DOCKER_ROOT.
      {
        const host = new DockerHost({ privileged: true });
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupNativeValheimSource(host, {
            extraFiles: {
              "serverfiles/big-world.bin": { content: "W".repeat(65_536), mode: "0644" },
            },
          });
          const sourceBefore = host.snapshotTree(NATIVE_ROOT);
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
            ]),
          );

          // Mount a 32 KiB tmpfs directly onto DOCKER_ROOT (smaller than the >64 KiB archive).
          host.mustSh(
            `set -eu; mkdir -p "${DOCKER_ROOT}"; mount -t tmpfs -o size=32k tmpfs "${DOCKER_ROOT}"; chown deploy:deploy "${DOCKER_ROOT}"`,
          );
          try {
            await expect(
              applyApproved(
                host,
                makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })]),
              ),
            ).rejects.toThrow(/Not enough free disk space/i);

            const rollbackPlan = planGameMigrateRollback({
              ...NATIVE_TO_DOCKER_BASE,
              phase: "release",
            });
            await applyApproved(host, rollbackPlan);

            expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
            expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).toBe(0);
            expect(host.snapshotTree(NATIVE_ROOT)).toEqual(sourceBefore);
            expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);
            assertNeverTwoAtOnce(host.readLifecycleLog());
            assertNoSecretLeak(host, fixture.password);
          } finally {
            host.sh(`umount "${DOCKER_ROOT}" 2>/dev/null || true`);
          }
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Fault 3: `settle` fails because Docker `app` started (holding ports) while `opscrew-game-agent` failed.
      {
        const host = new DockerHost();
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupNativeValheimSource(host);
          const sourceBefore = host.snapshotTree(NATIVE_ROOT);
          host.mustSh(`install -d -m 0750 -o deploy -g deploy /srv/apps /srv/apps/${APP}`);
          host.writeFile(
            `/srv/apps/${APP}/compose.yaml`,
            composeYamlFor(VALHEIM_PORTS),
            "0644",
            "deploy:deploy",
          );

          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
            ]),
          );
          const seededBeforeRollback = host.snapshotTree(DOCKER_ROOT);

          // Start ONLY `app` (holding real UDP ports 2456 & 2457), omitting `opscrew-game-agent`.
          host.mustSh(
            `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up -d app`,
          );
          expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);

          await expect(
            applyApproved(
              host,
              makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "settle" })]),
            ),
          ).rejects.toThrow(/not all running/i);

          // Rollback stops Docker `app` (releasing ports) and restarts native source; nothing deleted!
          const rollbackPlan = planGameMigrateRollback({
            ...NATIVE_TO_DOCKER_BASE,
            phase: "release",
          });
          await applyApproved(host, rollbackPlan);

          expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
          expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).toBe(0);
          expect(host.snapshotTree(NATIVE_ROOT)).toEqual(sourceBefore);
          expect(host.snapshotTree(DOCKER_ROOT)).toEqual(seededBeforeRollback);
          expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }
    });

    it("rolls back cleanly on faults at EVERY phase after hold (Docker -> native), including small tmpfs full disk, leaving source running and nothing deleted", {
      timeout: 300_000,
    }, async () => {
      // Fault 1: `backup` fails due to full disk on a 1 MiB tmpfs at /srv/opscrew/game-migrations.
      {
        const host = new DockerHost({
          tmpfs: ["/srv/opscrew/game-migrations:rw,size=1m"],
        });
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupDockerArmarSource(host);
          const sourceBefore = host.snapshotTree(DOCKER_ROOT);
          await applyApproved(
            host,
            makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" })]),
          );
          expect(host.listeningUdpPorts()).toEqual([]);

          await expect(
            applyApproved(
              host,
              makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" })]),
            ),
          ).rejects.toThrow(/Not enough free disk space/i);

          const rollbackPlan = planGameMigrateRollback({
            ...DOCKER_TO_NATIVE_BASE,
            phase: "release",
          });
          await applyApproved(host, rollbackPlan);

          expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
          expect(host.snapshotTree(DOCKER_ROOT)).toEqual(sourceBefore);
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Fault 2: `linuxgsm` (native seed) hits real kernel ENOSPC on a 32 KiB tmpfs at NATIVE_ROOT.
      {
        const host = new DockerHost({ privileged: true });
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupDockerArmarSource(host, {
            extraFiles: {
              "serverfiles/profile/big-save.bin": { content: "S".repeat(65_536), mode: "0644" },
            },
          });
          const sourceBefore = host.snapshotTree(DOCKER_ROOT);
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" }),
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
            ]),
          );

          // Mount a 32 KiB tmpfs on /srv/gamesrv/test right before seeded linuxgsm extracts >64 KiB.
          host.mustSh(
            `set -eu; mkdir -p "${NATIVE_ROOT}"; mount -t tmpfs -o size=32k tmpfs "${NATIVE_ROOT}"; chown ${GAME_USER}:${GAME_USER} "${NATIVE_ROOT}"; chmod 0750 "${NATIVE_ROOT}"`,
          );
          try {
            const linuxgsmPlan = planLinuxGsm({
              app: APP,
              enabled: true,
              serverScript: "armarserver",
              linuxgsmUrl: LINUXGSM_URL,
              linuxgsmSha256: SYNTHETIC_LINUXGSM_SHA,
              seedFrom: MIGRATION_ID,
            });
            const outputOffset = host.allOutputs.length;
            let seedError: unknown;
            try {
              await applyApproved(host, makePlan([...linuxgsmPlan.steps]));
            } catch (err) {
              seedError = err;
            }
            expect(seedError).toBeInstanceOf(HostApplyError);
            const seedCombinedOutput = `${(seedError as Error).message}\n${host.allOutputs.slice(outputOffset).join("\n")}`;
            expect(seedCombinedOutput).toMatch(
              /No space left on device|Not enough free disk space/i,
            );

            const rollbackPlan = planGameMigrateRollback({
              ...DOCKER_TO_NATIVE_BASE,
              phase: "release",
            });
            await applyApproved(host, rollbackPlan);

            expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).not.toBe(
              0,
            );
            expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
            expect(host.snapshotTree(DOCKER_ROOT)).toEqual(sourceBefore);
            expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);
            assertNeverTwoAtOnce(host.readLifecycleLog());
            assertNoSecretLeak(host, fixture.password);
          } finally {
            host.sh(`umount "${NATIVE_ROOT}" 2>/dev/null || true`);
          }
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }

      // Fault 3: Post-start check failure after native LinuxGSM is already running and holding UDP ports.
      {
        const host = new DockerHost();
        let fixture: FixtureTree | undefined;
        try {
          fixture = setupDockerArmarSource(host);
          const sourceBefore = host.snapshotTree(DOCKER_ROOT);
          const linuxgsmPlan = planLinuxGsm({
            app: APP,
            enabled: true,
            serverScript: "armarserver",
            linuxgsmUrl: LINUXGSM_URL,
            linuxgsmSha256: SYNTHETIC_LINUXGSM_SHA,
            seedFrom: MIGRATION_ID,
          });
          await applyApproved(
            host,
            makePlan([
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" }),
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
              ...linuxgsmPlan.steps,
            ]),
          );
          const nativeSeededSnap = host.snapshotTree(NATIVE_ROOT);
          expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);

          // Rollback stops native without purgeData (freeing UDP ports) and restarts Docker source.
          const rollbackPlan = planGameMigrateRollback({
            ...DOCKER_TO_NATIVE_BASE,
            phase: "release",
          });
          await applyApproved(host, rollbackPlan);

          expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).not.toBe(
            0,
          );
          expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
          // Nothing deleted: both source and native copy + backup remain intact!
          expect(host.snapshotTree(DOCKER_ROOT)).toEqual(sourceBefore);
          expect(host.snapshotTree(NATIVE_ROOT)).toEqual(nativeSeededSnap);
          expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);
          assertNeverTwoAtOnce(host.readLifecycleLog());
          assertNoSecretLeak(host, fixture.password);
        } finally {
          disposeFixture(fixture);
          host.dispose();
        }
      }
    });

    it("recovers identically after mid-phase SIGKILL in every phase (native -> Docker)", {
      timeout: 300_000,
    }, async () => {
      // 1. Capture reference destination state from an uninterrupted run.
      let refDestSnap: TreeSnapshot;
      let refSourceSnap: TreeSnapshot;
      {
        const refHost = new DockerHost();
        let refFixture: FixtureTree | undefined;
        try {
          refFixture = setupNativeValheimSource(refHost);
          refHost.mustSh(`install -d -m 0750 -o deploy -g deploy /srv/apps /srv/apps/${APP}`);
          refHost.writeFile(
            `/srv/apps/${APP}/compose.yaml`,
            composeYamlFor(VALHEIM_PORTS),
            "0644",
            "deploy:deploy",
          );
          await applyApproved(
            refHost,
            makePlan([
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" }),
              migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" }),
            ]),
          );
          refHost.mustSh(
            `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up -d app opscrew-game-agent`,
          );
          await applyApproved(
            refHost,
            makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "settle" })]),
          );
          refDestSnap = refHost.snapshotTree(DOCKER_ROOT);
          refSourceSnap = refHost.snapshotTree(NATIVE_ROOT);
          assertNeverTwoAtOnce(refHost.readLifecycleLog());
          assertNoSecretLeak(refHost, refFixture.password);
        } finally {
          disposeFixture(refFixture);
          refHost.dispose();
        }
      }

      // 2. Kill inside EACH phase (prepare, hold, backup, seed-docker, settle) and rerun.
      const host = new DockerHost();
      let fixture: FixtureTree | undefined;
      try {
        fixture = setupNativeValheimSource(host);
        host.mustSh(`install -d -m 0750 -o deploy -g deploy /srv/apps /srv/apps/${APP}`);
        host.writeFile(
          `/srv/apps/${APP}/compose.yaml`,
          composeYamlFor(VALHEIM_PORTS),
          "0644",
          "deploy:deploy",
        );

        // Kill mid-prepare right after runuser creates .move.waiting (before prepare ok).
        host.armKillTrigger({
          tool: "runuser",
          match: ": >",
          script_contains: "game-migrate.prepare.apply",
        });
        await expect(
          applyApproved(
            host,
            makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" })]),
          ),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("runuser");
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "prepare" })]),
        );

        // Kill mid-hold right after systemctl stops the game unit (before disable/mask).
        host.armKillTrigger({
          tool: "systemctl",
          match: `stop ${linuxGsmUnitName(APP)}`,
          script_contains: "game-migrate.hold.apply",
        });
        await expect(
          applyApproved(host, makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" })])),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("systemctl");
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "hold" })]),
        );

        // Kill mid-backup right after tar writes .source.tar.tmp.* (leaving partial temp file behind!).
        host.armKillTrigger({
          tool: "runuser",
          match: "tar --format=posix",
          script_contains: "game-migrate.backup.apply",
        });
        await expect(
          applyApproved(
            host,
            makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })]),
          ),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("runuser");
        expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(false);
        expect(
          host
            .mustSh(`ls -A "${gameMigrateDir(APP, MIGRATION_ID)}"`)
            .split("\n")
            .some((f) => f.startsWith(".source.tar.tmp.")),
        ).toBe(true);
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "backup" })]),
        );
        expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);
        // No leftover .tmp files remain after clean rerun.
        expect(
          host
            .mustSh(`ls -A "${gameMigrateDir(APP, MIGRATION_ID)}"`)
            .split("\n")
            .some((f) => f.includes(".tmp.")),
        ).toBe(false);

        // Kill mid-seed-docker right after tar extracts (before symlink rewrite & "copied" marker).
        host.armKillTrigger({
          tool: "runuser",
          match: "tar --no-same-owner",
          script_contains: "game-migrate.seed-docker.apply",
        });
        await expect(
          applyApproved(
            host,
            makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })]),
          ),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("runuser");
        expect(host.readFile(gameMigrateMarkerPath(APP))).toBe("");
        expect(host.exists(`${DOCKER_ROOT}/serverfiles/valheim_server.x86_64`)).toBe(true);
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" })]),
        );
        expect(host.readFile(gameMigrateMarkerPath(APP))?.trim()).toBe("copied");

        // Start Docker destination, kill mid-settle, then rerun settle.
        host.mustSh(
          `cd /srv/apps/${APP} && docker compose -p ${APP} -f /srv/apps/${APP}/compose.yaml up -d app opscrew-game-agent`,
        );
        host.armKillTrigger({
          tool: "docker",
          match: "ps -a",
          script_contains: "game-migrate.settle.apply",
        });
        await expect(
          applyApproved(
            host,
            makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "settle" })]),
          ),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("docker");
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...NATIVE_TO_DOCKER_BASE, phase: "settle" })]),
        );

        // Final state matches uninterrupted run byte-for-byte!
        expect(host.exists(gameMigrateMarkerPath(APP))).toBe(false);
        expect(host.snapshotTree(DOCKER_ROOT)).toEqual(refDestSnap);
        expect(host.snapshotTree(NATIVE_ROOT)).toEqual(refSourceSnap);
        expect(host.listeningUdpPorts()).toEqual([...VALHEIM_PORTS]);
        assertNeverTwoAtOnce(host.readLifecycleLog());
        assertNoSecretLeak(host, fixture.password);
      } finally {
        disposeFixture(fixture);
        host.dispose();
      }
    });

    it("recovers identically after mid-phase SIGKILL in every phase (Docker -> native, including purge-source)", {
      timeout: 300_000,
    }, async () => {
      const linuxgsmPlan = planLinuxGsm({
        app: APP,
        enabled: true,
        serverScript: "armarserver",
        linuxgsmUrl: LINUXGSM_URL,
        linuxgsmSha256: SYNTHETIC_LINUXGSM_SHA,
        seedFrom: MIGRATION_ID,
      });

      // 1. Reference uninterrupted run snapshot.
      let refNativeSnap: TreeSnapshot;
      {
        const refHost = new DockerHost();
        let refFixture: FixtureTree | undefined;
        try {
          refFixture = setupDockerArmarSource(refHost);
          await applyApproved(
            refHost,
            makePlan([
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" }),
              migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" }),
              ...linuxgsmPlan.steps,
            ]),
          );
          refNativeSnap = refHost.snapshotTree(NATIVE_ROOT);
          assertNeverTwoAtOnce(refHost.readLifecycleLog());
          assertNoSecretLeak(refHost, refFixture.password);
        } finally {
          disposeFixture(refFixture);
          refHost.dispose();
        }
      }

      // 2. Kill inside EACH phase (hold, backup, linuxgsm seed, purge-source) and rerun.
      const host = new DockerHost();
      let fixture: FixtureTree | undefined;
      try {
        fixture = setupDockerArmarSource(host);
        // Kill mid-hold right after docker compose rm removes containers (before .move.waiting).
        host.armKillTrigger({
          tool: "docker",
          match: "rm --stop --force",
          script_contains: "game-migrate.hold.apply",
        });
        await expect(
          applyApproved(host, makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" })])),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("docker");
        expect(host.exists(gameMigrateMarkerPath(APP))).toBe(false);
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "hold" })]),
        );
        expect(host.readFile(gameMigrateMarkerPath(APP))).toBe("");

        // Kill mid-backup right after tar writes .source.tar.tmp.*.
        host.armKillTrigger({
          tool: "runuser",
          match: "tar --format=posix",
          script_contains: "game-migrate.backup.apply",
        });
        await expect(
          applyApproved(
            host,
            makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" })]),
          ),
        ).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("runuser");
        expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(false);
        host.disarmKillTrigger();
        await applyApproved(
          host,
          makePlan([migrateStep({ ...DOCKER_TO_NATIVE_BASE, phase: "backup" })]),
        );
        expect(host.exists(gameMigrateArchivePath(APP, MIGRATION_ID))).toBe(true);

        // Kill mid-linuxgsm seed right after tar extracts into /srv/gamesrv/test (before symlink rewrite & service start).
        host.armKillTrigger({
          tool: "runuser",
          match: "tar --no-same-owner",
          script_contains: "linuxgsm.install.apply",
        });
        await expect(applyApproved(host, makePlan([...linuxgsmPlan.steps]))).rejects.toThrow(
          HostApplyError,
        );
        expect(host.readKillFired()).toContain("runuser");
        expect(host.readFile(`/etc/opscrew/gamesrv/${APP}.installing`)?.trim()).toBe(
          `seed:${MIGRATION_ID}`,
        );
        expect(host.sh(`systemctl is-active --quiet ${linuxGsmUnitName(APP)}`).status).not.toBe(0);
        host.disarmKillTrigger();
        await applyApproved(host, makePlan([...linuxgsmPlan.steps]));

        const rawState = host.readFile(gameMigrateStatePath(APP, MIGRATION_ID));
        const rawManifest = host.readFile(gameMigrateManifestPath(APP, MIGRATION_ID));

        // Final seeded native home matches uninterrupted run byte-for-byte!
        expect(host.snapshotTree(NATIVE_ROOT)).toEqual(refNativeSnap);
        expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
        expect(host.exists(`/etc/opscrew/gamesrv/${APP}.installing`)).toBe(false);

        // Kill mid-purge-source after first deploy deletion (game-data/data gone, move dir still present with status "purging").
        await host.setMigrationStatus("cut-over");
        const finishPlan = planGameMigrateFinish({
          ...DOCKER_TO_NATIVE_BASE,
          phase: "purge-source",
        });
        host.armKillTrigger({
          tool: "runuser",
          match: "rm -rf --one-file-system",
          script_contains: "game-migrate.purge-source.apply",
          after: 1,
        });
        await expect(applyApproved(host, finishPlan)).rejects.toThrow(HostApplyError);
        expect(host.readKillFired()).toContain("runuser");
        expect(host.exists(DOCKER_ROOT)).toBe(false);
        expect(host.exists(gameMigrateDir(APP, MIGRATION_ID))).toBe(true);
        const midPurgeState = await readGameMigrateState(host.remote, APP, MIGRATION_ID);
        expect(midPurgeState?.status).toBe("purging");

        // Rerun finish plan completes remaining cleanup cleanly!
        host.disarmKillTrigger();
        await applyApproved(host, finishPlan);
        expect(host.exists(gameMigrateDockerBackupDir(APP, "worlds"))).toBe(false);
        expect(host.exists(gameMigrateDir(APP, MIGRATION_ID))).toBe(false);
        expect(host.listeningUdpPorts()).toEqual([...ARMAR_PORTS]);
        expect(host.snapshotTree(NATIVE_ROOT)).toEqual(refNativeSnap);

        assertNeverTwoAtOnce(host.readLifecycleLog());
        assertNoSecretLeak(host, fixture.password, [rawState, rawManifest]);
      } finally {
        disposeFixture(fixture);
        host.dispose();
      }
    });
  },
);
