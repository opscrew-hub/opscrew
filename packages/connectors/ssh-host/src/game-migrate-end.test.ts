import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dockerArmar, nativeValheim, POSIX_SYMLINKS_SUPPORTED } from "./__fixtures__/game-migrate";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { gameAgentHostBoundsPath } from "./game-agent";
import {
  GAME_MIGRATE_ROOT_DIR,
  type GameMigrateState,
  type GameMigrateStatus,
  type GameMigrateStepParams,
  gameMigrateAppDir,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateManifestPath,
  gameMigrateStatePath,
  gameMigrateStepScripts,
} from "./game-migrate";
import {
  type GameMigrateEndPhase,
  gameMigrateDockerBackupDir,
  gameMigrateDockerControlDir,
  gameMigrateDockerRecoveryDir,
  gameMigrateEndScripts,
  planGameMigrateDiscard,
  planGameMigrateFinish,
} from "./game-migrate-end";
import { gameMigrateMarkerPath } from "./game-migrate-hold";
import {
  LINUXGSM_UNIT_HEADER,
  linuxGsmHomeDir,
  linuxGsmStepScripts,
  linuxGsmUnitPath,
  linuxGsmUser,
} from "./linuxgsm";
import { nativeAgentPaths, nativeAgentScripts } from "./native-game-agent";
import type { HostStep } from "./types";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MIGRATION_ID = "m-20261217-1a2b3c";
const OTHER_MIGRATION_ID = "m-20261216-fedcba";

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
  carried: "serverfiles config-lgsm .steam",
  publicPorts: "2001/udp 17777/udp",
  dockerBackupDir: "worlds",
};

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
  carried: ".config .steam lgsm serverfiles",
  publicPorts: "2456/udp 2457/udp",
};

const SAMPLE_COMPOSE = `services:
  app:
    image: ghcr.io/example/game@sha256:${"a".repeat(64)}
    volumes:
      - ./game-data/data:/data
  opscrew-game-agent:
    image: ghcr.io/example/agent@sha256:${"b".repeat(64)}
    volumes:
      - ./game-data/data:/game-data
      - ./game-backups/worlds:/game-backups
  db:
    image: postgres:16
    volumes:
      - db_data:/var/lib/postgresql/data
volumes:
  db_data:
`;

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

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const HAS_WORKING_BASH =
  BASH_AVAILABLE && spawnSync("bash", ["-c", "true"], { encoding: "utf8" }).status === 0;

interface EndStubOptions {
  nativeRunning?: boolean;
  agentRunning?: boolean;
  gameProcs?: string[];
  users?: string[];
  dockerContainers?: Record<
    string,
    { id?: string; state: "running" | "exited" | "created"; ports?: string }
  >;
}

/**
 * Installs stateful stubs for `rm` (recording every deleted target and asserting
 * `-rf --one-file-system`), `runuser`, `id`, `systemctl`, `docker`, `pgrep`, `pkill`, `userdel`,
 * and `crontab` inside `ShellHarness`.
 */
function setupEndHarness(h: ShellHarness, opts: EndStubOptions = {}): void {
  const realRm = spawnSync("bash", ["-c", "command -v rm"], { encoding: "utf8" }).stdout.trim();

  h.write("/state/native.running", opts.nativeRunning ? "1" : "0");
  h.write("/state/agent.running", opts.agentRunning ? "1" : "0");
  h.write(
    "/state/native.procs",
    (opts.gameProcs ?? []).join("\n") + (opts.gameProcs?.length ? "\n" : ""),
  );
  h.write("/state/users", `${(opts.users ?? ["root", "deploy"]).join("\n")}\n`);
  h.write("/state/rm.log", "");
  h.write("/state/runuser.log", "");

  const containerLines = Object.entries(opts.dockerContainers ?? {})
    .map(([svc, c], idx) => `${c.id ?? `cid-${idx + 1}`}|${svc}|${c.state}|${c.ports ?? ""}`)
    .join("\n");
  h.write("/state/docker.containers", containerLines + (containerLines ? "\n" : ""));

  // Wrap real `rm` to log every invocation (`<flags>\t<path>`) while executing the real `rm`.
  h.stub(
    "rm",
    `flags=""
targets=""
end_opts=0
for a in "$@"; do
  if [ "$end_opts" -eq 0 ]; then
    case "$a" in
      --) end_opts=1; continue ;;
      -*) flags="$flags $a"; continue ;;
    esac
  fi
  printf '%s\\t%s\\n' "\${flags# }" "$a" >> "$S/rm.log"
done
exec '${realRm}' "$@"`,
    { log: false },
  );

  h.stub(
    "runuser",
    `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
printf '%s\\n' "runuser:$2" >> "$S/runuser.log"
shift 3
exec "$@"`,
    { log: true },
  );

  h.stub(
    "id",
    `flag=$1
user=\${2:-root}
if ! grep -qxF "$user" "$S/users" 2>/dev/null; then exit 1; fi
case "$user" in
  root) uid=0; gid=0 ;;
  deploy) uid=1000; gid=1000 ;;
  gamesrv-*) uid=999; gid=999 ;;
  *) uid=2000; gid=2000 ;;
esac
case "$flag" in
  -u) echo "$uid" ;;
  -g) echo "$gid" ;;
  *) echo "uid=$uid($user) gid=$gid($user)" ;;
esac`,
    { log: false },
  );

  h.stub(
    "userdel",
    `user=$1
tmp="$S/users.tmp"
grep -vxF "$user" "$S/users" > "$tmp" || true
mv -f "$tmp" "$S/users"`,
    { log: true },
  );

  h.stub("pkill", "printf '' > \"$S/native.procs\"", { log: false });
  h.stub("crontab", "exit 0", { log: false });
  h.stub(
    "pgrep",
    `if [ -s "$S/native.procs" ]; then cat "$S/native.procs"; exit 0; else exit 1; fi`,
    { log: false },
  );

  h.stub(
    "systemctl",
    `cmd=$1
shift || true
case "$cmd" in
  daemon-reload) exit 0 ;;
  is-active)
    [ "$1" = --quiet ] && shift
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service) [ "$(cat "$S/native.running")" = "1" ] && exit 0 || exit 3 ;;
      opscrew-game-agent-*.service) [ "$(cat "$S/agent.running")" = "1" ] && exit 0 || exit 3 ;;
      *) exit 3 ;;
    esac ;;
  stop)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service) printf '0' > "$S/native.running"; printf '' > "$S/native.procs" ;;
      opscrew-game-agent-*.service) printf '0' > "$S/agent.running" ;;
    esac ;;
  disable)
    if [ "$1" = --now ]; then
      shift
      unit=$1
      case "$unit" in
        opscrew-gamesrv-*.service) printf '0' > "$S/native.running"; printf '' > "$S/native.procs" ;;
        opscrew-game-agent-*.service) printf '0' > "$S/agent.running" ;;
      esac
    fi ;;
esac`,
    { log: true },
  );

  h.stub(
    "docker",
    `sub=$1
shift || true
case "$sub" in
  ps)
    all=0
    fmt=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -a) all=1; shift ;;
        --filter) shift 2 ;;
        --format) fmt=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    while IFS='|' read -r cid svc st ports; do
      [ -n "$svc" ] || continue
      if [ "$all" -eq 0 ] && [ "$st" != running ]; then continue; fi
      case "$fmt" in
        *ID*Label*) printf '%s|%s\\n' "$cid" "$svc" ;;
        *Label*State*) printf '%s|%s\\n' "$svc" "$st" ;;
        *Label*Ports*) printf '%s|%s\\n' "$svc" "$ports" ;;
        *) printf '%s|%s\\n' "$svc" "$st" ;;
      esac
    done < "$S/docker.containers" ;;
  rm)
    ids=""
    for a in "$@"; do
      case "$a" in -*) ;; *) ids="$ids $a " ;; esac
    done
    tmp="$S/docker.containers.tmp"
    : > "$tmp"
    while IFS='|' read -r cid svc st ports; do
      [ -n "$svc" ] || continue
      case "$ids" in
        *" $cid "*) continue ;;
        *) printf '%s|%s|%s|%s\\n' "$cid" "$svc" "$st" "$ports" >> "$tmp" ;;
      esac
    done < "$S/docker.containers"
    mv -f "$tmp" "$S/docker.containers" ;;
  compose)
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -p|-f|--project-name|--file) shift 2 ;;
        *) break ;;
      esac
    done
    action=$1
    shift || true
    case "$action" in
      rm)
        svcs=""
        for a in "$@"; do
          case "$a" in -*) ;; *) svcs="$svcs $a " ;; esac
        done
        tmp="$S/docker.containers.tmp"
        : > "$tmp"
        while IFS='|' read -r cid svc st ports; do
          [ -n "$svc" ] || continue
          case "$svcs" in
            *" $svc "*) continue ;;
            *) printf '%s|%s|%s|%s\\n' "$cid" "$svc" "$st" "$ports" >> "$tmp" ;;
          esac
        done < "$S/docker.containers"
        mv -f "$tmp" "$S/docker.containers" ;;
    esac ;;
esac`,
    { log: true },
  );
}

/** Seeds a verified migration move directory (`source.tar`, `source.tar.sha256`, `manifest.json`, `state.json`). */
function seedMoveDir(
  h: ShellHarness,
  params: Omit<GameMigrateStepParams, "phase">,
  options: {
    status?: GameMigrateStatus;
    archiveContent?: string;
    stateShaOverride?: string | null;
    shaFileOverride?: string;
    stateOverride?: string;
  } = {},
): string {
  const archiveContent = options.archiveContent ?? "synthetic-uncompressed-tar-bytes\n";
  const realSha = sha256(archiveContent);
  h.write(gameMigrateArchivePath(params.app, params.id), archiveContent);
  h.write(
    gameMigrateArchiveShaPath(params.app, params.id),
    `${options.shaFileOverride ?? realSha}\n`,
  );
  h.write(
    gameMigrateManifestPath(params.app, params.id),
    JSON.stringify({
      schemaVersion: 1,
      id: params.id,
      app: params.app,
      fromRuntime: params.fromRuntime,
      toRuntime: params.toRuntime,
      entries: [
        {
          kind: "file",
          path: "serverfiles/game.bin",
          size: 4,
          mode: "0644",
          sha256: "b".repeat(64),
        },
      ],
    }),
  );

  if (options.stateOverride !== undefined) {
    h.write(gameMigrateStatePath(params.app, params.id), options.stateOverride);
  } else {
    const state: GameMigrateState = {
      schemaVersion: 1,
      id: params.id,
      app: params.app,
      environment: params.environment,
      fromRuntime: params.fromRuntime,
      toRuntime: params.toRuntime,
      fromRoot: params.fromRoot,
      toRoot: params.toRoot,
      status: options.status ?? "cut-over",
      events: [{ phase: "backup", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
      ...(options.stateShaOverride === null
        ? {}
        : { archiveSha256: options.stateShaOverride ?? realSha }),
    };
    h.write(gameMigrateStatePath(params.app, params.id), `${JSON.stringify(state)}\n`);
  }
  return realSha;
}

/** Reads every recorded `rm` entry from `$S/rm.log`, normalizing paths by stripping `h.root`. */
function recordedRmCalls(h: ShellHarness): Array<{ flags: string; path: string }> {
  const raw = h.read("/state/rm.log") ?? "";
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const flags = tab >= 0 ? line.slice(0, tab) : "";
      const p = tab >= 0 ? line.slice(tab + 1) : line;
      const norm = p.replaceAll("\\", "/").replace(h.root.replaceAll("\\", "/"), "");
      return { flags, path: norm };
    });
}

describe("game-migrate-end script validation and safety invariants (T9208)", () => {
  it("renders valid POSIX shell for purge-source and discard in both directions with flock, zero awk -v, and --one-file-system on every rm", () => {
    const cases: Array<{ params: GameMigrateStepParams; phase: GameMigrateEndPhase }> = [
      { params: { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" }, phase: "purge-source" },
      { params: { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" }, phase: "purge-source" },
      { params: { ...DOCKER_TO_NATIVE_BASE, phase: "discard" }, phase: "discard" },
      { params: { ...NATIVE_TO_DOCKER_BASE, phase: "discard" }, phase: "discard" },
    ];

    for (const { params, phase } of cases) {
      const scripts = gameMigrateStepScripts(stepFor(params));
      expect(scripts.check).toContain(`# opscrew-host: game-migrate.${phase}.check`);
      expect(scripts.apply).toContain(`# opscrew-host: game-migrate.${phase}.apply`);
      expect(scripts.verify).toContain(`# opscrew-host: game-migrate.${phase}.verify`);

      // Inlined flock helper in every mutating apply script
      expect(scripts.apply).toContain("acquire_move_lock");
      expect(scripts.apply).toContain("flock -n 9");

      // Zero `awk -v` anywhere
      expect(scripts.check).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.apply).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.verify).not.toMatch(/\bawk\s+-v\b/);

      // Check & verify NEVER run `rm`; every `rm` in apply uses `rm -rf --one-file-system --`
      for (const [kind, text] of [
        ["check", scripts.check],
        ["verify", scripts.verify],
      ] as const) {
        const rmLines = text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => !l.startsWith("#") && /\brm\b/.test(l));
        expect(rmLines, `${phase}.${kind} must never run rm`).toEqual([]);
      }
      const applyRmLines = scripts.apply
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => !l.startsWith("#") && /\brm\b/.test(l));
      expect(applyRmLines.length).toBeGreaterThan(0);
      for (const line of applyRmLines) {
        // Allow `docker compose ... rm --stop --force` or `docker rm -f`; every file `rm` must use `-rf --one-file-system --`
        if (/\bdocker\b.*\brm\b/.test(line)) continue;
        expect(line).toContain("rm -rf --one-file-system --");
      }

      // Every `docker compose` call must pin `-p "$APP" -f "$COMPOSE_FILE"`
      for (const line of scripts.apply.split("\n")) {
        if (line.includes("docker compose")) {
          expect(line).toContain('docker compose -p "$APP" -f "$COMPOSE_FILE"');
        }
      }

      if (HAS_WORKING_BASH) {
        assertValidPosixShell(scripts.check);
        assertValidPosixShell(scripts.apply);
        assertValidPosixShell(scripts.verify);
      }
    }
  });

  it("refuses phase mismatch between params.phase and requested phase with INVALID_INPUT", () => {
    try {
      gameMigrateEndScripts({ ...DOCKER_TO_NATIVE_BASE, phase: "discard" }, "purge-source");
      expect.unreachable("should have thrown INVALID_INPUT");
    } catch (err) {
      expect(err).toMatchObject({ code: "INVALID_INPUT" });
      expect(String(err)).toMatch(/phase/i);
    }

    try {
      gameMigrateEndScripts({ ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" }, "discard");
      expect.unreachable("should have thrown INVALID_INPUT");
    } catch (err) {
      expect(err).toMatchObject({ code: "INVALID_INPUT" });
      expect(String(err)).toMatch(/phase/i);
    }
  });

  it("validates optional dockerBackupDir strictly (accepts clean relative dirs, refuses traversal/absolute/reserved/metachars)", () => {
    expect(() =>
      gameMigrateEndScripts(
        { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source", dockerBackupDir: "worlds/prod" },
        "purge-source",
      ),
    ).not.toThrow();

    for (const bad of [
      "/etc",
      "../escape",
      "a/../b",
      "./worlds",
      "worlds/",
      "a//b",
      ".ssh",
      ".git/hooks",
      "secrets/keys",
      "worlds;rm -rf /",
      "a\\b",
    ]) {
      expect(() =>
        gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source", dockerBackupDir: bad },
          "purge-source",
        ),
      ).toThrow(/dockerBackupDir/i);
    }
  });

  it("builds planGameMigrateFinish in exact step order for native source (agent removal keeping bounds, linuxgsm purgeData, then purge-source) and Docker source", () => {
    // Native source -> Docker destination
    const nativeFinish = planGameMigrateFinish({
      ...NATIVE_TO_DOCKER_BASE,
      phase: "purge-source",
    });
    expect(nativeFinish.steps.map((s) => s.id)).toEqual(["game-agent", "linuxgsm", "game-migrate"]);
    expect(nativeFinish.steps[0]?.params).toEqual({
      native: true,
      app: "valheim",
      remove: true,
      keepBounds: true,
    });
    expect(nativeFinish.steps[1]?.params).toEqual({
      app: "valheim",
      remove: true,
      purgeData: true,
    });
    expect(nativeFinish.steps[2]?.params).toMatchObject({
      app: "valheim",
      id: MIGRATION_ID,
      phase: "purge-source",
    });

    // Docker source -> native destination
    const dockerFinish = planGameMigrateFinish({
      ...DOCKER_TO_NATIVE_BASE,
      phase: "purge-source",
    });
    expect(dockerFinish.steps.map((s) => s.id)).toEqual(["game-migrate"]);
    expect(dockerFinish.steps[0]?.params).toMatchObject({
      app: "armar",
      id: MIGRATION_ID,
      phase: "purge-source",
      dockerBackupDir: "worlds",
    });
  });

  it("builds planGameMigrateDiscard in exact step order for native destination (linuxgsm purgeData first, then discard) and Docker destination", () => {
    // Native destination (Docker -> native)
    const nativeDiscard = planGameMigrateDiscard({
      ...DOCKER_TO_NATIVE_BASE,
      phase: "discard",
    });
    expect(nativeDiscard.steps.map((s) => s.id)).toEqual(["linuxgsm", "game-migrate"]);
    expect(nativeDiscard.steps[0]?.params).toEqual({
      app: "armar",
      remove: true,
      purgeData: true,
    });
    expect(nativeDiscard.steps[1]?.params).toMatchObject({
      app: "armar",
      id: MIGRATION_ID,
      phase: "discard",
    });

    // Native destination when native agent was also installed before rollback: keeps Docker source bounds!
    const nativeDiscardWithAgent = planGameMigrateDiscard(
      { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
      {
        currentLinuxGsm: {
          userPresent: true,
          homePresent: true,
          tmuxDirPresent: true,
          serverScriptPresent: true,
          gameFilesPresent: true,
          unitActive: false,
          nativeAgentPresent: true,
        },
      },
    );
    expect(nativeDiscardWithAgent.steps.map((s) => s.id)).toEqual([
      "game-agent",
      "linuxgsm",
      "game-migrate",
    ]);
    expect(nativeDiscardWithAgent.steps[0]?.params).toEqual({
      native: true,
      app: "armar",
      remove: true,
      keepBounds: true,
    });
    expect(nativeDiscardWithAgent.steps[1]?.params).toEqual({
      app: "armar",
      remove: true,
      purgeData: true,
    });

    // Docker destination (native -> Docker)
    const dockerDiscard = planGameMigrateDiscard({
      ...NATIVE_TO_DOCKER_BASE,
      phase: "discard",
    });
    expect(dockerDiscard.steps.map((s) => s.id)).toEqual(["game-migrate"]);
    expect(dockerDiscard.steps[0]?.params).toMatchObject({
      app: "valheim",
      id: MIGRATION_ID,
      phase: "discard",
    });
  });
});

describe.skipIf(!HAS_WORKING_BASH)("game-migrate-end execution in ShellHarness", () => {
  let h: ShellHarness;

  beforeEach(() => {
    h = new ShellHarness();
  });

  afterEach(() => h.dispose());

  describe("purge-source refusals (Accept 1, SC-9209)", () => {
    it("refuses in check and apply when archive SHA-256 differs from state.json, deleting nothing", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
        h.write(gameMigrateMarkerPath("armar"), "");
        h.write(`${gameMigrateDockerBackupDir("armar", "worlds")}/b1.tar.gz`, "backup\n");
        h.write(`${gameMigrateDockerControlDir("armar", "data")}/update-request`, "1\n");
        h.write(`${gameMigrateDockerRecoveryDir("armar", "data")}/cfg.bak`, "cfg\n");
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE, {
          archiveContent: "corrupted-archive-bytes\n",
          stateShaOverride: sha256("original-archive-bytes\n"),
          shaFileOverride: sha256("original-archive-bytes\n"),
        });
        setupEndHarness(h, {
          nativeRunning: true,
          dockerContainers: {
            app: { state: "created" },
            db: { state: "running" },
          },
        });

        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );
        const check = h.run(scripts.check);
        expect(check.status).not.toBe(0);
        expect(check.stderr).toMatch(/SHA-256 mismatch|changed/i);
        expect(check.stdout).not.toContain("state=in-place");

        const apply = h.run(scripts.apply);
        expect(apply.status).not.toBe(0);
        expect(apply.stderr).toMatch(/SHA-256 mismatch|changed/i);

        // Zero deletions and containers untouched
        expect(recordedRmCalls(h)).toEqual([]);
        expect(h.exists(DOCKER_TO_NATIVE_BASE.fromRoot)).toBe(true);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(true);
        expect(h.read("/state/docker.containers")).toContain("|app|created|");
      } finally {
        tree.dispose();
      }
    });

    it("refuses in check and apply when state.json has no archiveSha256 or source.tar.sha256 differs, deleting nothing", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { stateShaOverride: null });
        setupEndHarness(h, { nativeRunning: true });
        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );

        expect(h.run(scripts.check).status).not.toBe(0);
        expect(h.run(scripts.apply).status).not.toBe(0);
        expect(recordedRmCalls(h)).toEqual([]);

        // Now mismatch source.tar.sha256 vs state.json
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { shaFileOverride: "f".repeat(64) });
        expect(h.run(scripts.check).status).not.toBe(0);
        expect(h.run(scripts.apply).status).not.toBe(0);
        expect(recordedRmCalls(h)).toEqual([]);
      } finally {
        tree.dispose();
      }
    });

    it("refuses in check and apply when native destination isn't running (Docker source), deleting nothing", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE);
        setupEndHarness(h, { nativeRunning: false });
        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );

        const check = h.run(scripts.check);
        expect(check.status).not.toBe(0);
        expect(check.stderr).toMatch(/not running/i);

        const apply = h.run(scripts.apply);
        expect(apply.status).not.toBe(0);
        expect(apply.stderr).toMatch(/not running/i);

        expect(recordedRmCalls(h)).toEqual([]);
        expect(h.exists(DOCKER_TO_NATIVE_BASE.fromRoot)).toBe(true);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(true);
      } finally {
        tree.dispose();
      }
    });

    it("refuses in check and apply when Docker destination services aren't all running (native source), deleting nothing", () => {
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE);
      setupEndHarness(h, {
        dockerContainers: {
          app: { state: "running" },
          "opscrew-game-agent": { state: "exited" },
        },
      });
      const scripts = gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
        "purge-source",
      );

      const check = h.run(scripts.check);
      expect(check.status).not.toBe(0);
      expect(check.stderr).toMatch(/not all running|not running/i);

      const apply = h.run(scripts.apply);
      expect(apply.status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);
      expect(h.exists(gameMigrateDir("valheim", MIGRATION_ID))).toBe(true);
    });

    it("refuses purge-source when state.json says aborted or rolled-back, deleting nothing", () => {
      for (const badStatus of ["aborted", "rolled-back"] as const) {
        const harness = new ShellHarness();
        try {
          seedMoveDir(harness, NATIVE_TO_DOCKER_BASE, { status: badStatus });
          setupEndHarness(harness, {
            dockerContainers: {
              app: { state: "running" },
              "opscrew-game-agent": { state: "running" },
            },
          });
          const scripts = gameMigrateEndScripts(
            { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
            "purge-source",
          );
          expect(harness.run(scripts.check).status).not.toBe(0);
          expect(harness.run(scripts.apply).status).not.toBe(0);
          expect(recordedRmCalls(harness)).toEqual([]);
        } finally {
          harness.dispose();
        }
      }
    });

    it("refuses purge-source when flock is held by another run", () => {
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE);
      setupEndHarness(h, {
        dockerContainers: {
          app: { state: "running" },
          "opscrew-game-agent": { state: "running" },
        },
      });
      h.stub("flock", "exit 1", { log: false });

      const scripts = gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
        "purge-source",
      );
      const res = h.run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/already in progress/i);
      expect(recordedRmCalls(h)).toEqual([]);
    });
  });

  describe("purge-source Docker source (dockerArmar fixture, Accept 2, 5, 6)", () => {
    it("removes held recreated containers (leaving db), exact Docker source folders, marker, and move folder, leaks zero secrets, and is idempotent", () => {
      const secret = fakeSecret("generic-password", "purge-docker-armar");
      const tree = dockerArmar({
        dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot),
        password: secret,
        plantPasswordEverywhere: true,
      });
      try {
        // Files that MUST be removed
        h.write(`${gameMigrateDockerBackupDir("armar", "worlds")}/world-1.tar.gz`, "backup\n");
        h.write(`${gameMigrateDockerControlDir("armar", "data")}/update-request`, "req-1\n");
        h.write(`${gameMigrateDockerRecoveryDir("armar", "data")}/server.json`, "{}\n");
        h.write(gameMigrateMarkerPath("armar"), "");
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE);

        // Files that MUST STAY untouched
        h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
        h.write("/srv/apps/armar/.env", "IMAGE=ghcr.io/example/game\n");
        h.write("/srv/apps/armar/game-agent.audit.jsonl", '{"action":"status"}\n');
        h.write("/srv/apps/armar/game-backups/other/keep.tar.gz", "keep\n");
        h.write("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer", "native-dest\n");
        h.write(`${gameMigrateDir("armar", OTHER_MIGRATION_ID)}/state.json`, "{}\n");

        // A held deploy recreated `app` and `opscrew-game-agent` while `db` kept running
        setupEndHarness(h, {
          nativeRunning: true,
          dockerContainers: {
            app: { id: "c-app", state: "created" },
            "opscrew-game-agent": { id: "c-agent", state: "created" },
            db: { id: "c-db", state: "running" },
          },
        });

        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );

        // Before: check says change
        const check1 = h.run(scripts.check);
        expect(check1.status, check1.stderr).toBe(0);
        expect(check1.stdout.trim()).toBe("state=change");

        // Apply
        const apply = h.run(scripts.apply);
        expect(apply.status, apply.stderr).toBe(0);

        // Held containers removed via pinned docker compose; db untouched!
        const composeCalls = h.calls().filter((c) => c.startsWith("docker compose "));
        expect(composeCalls).toEqual([
          `docker compose -p armar -f ${h.posix("/srv/apps/armar/compose.yaml")} rm --stop --force app opscrew-game-agent`,
        ]);
        expect(h.read("/state/docker.containers")).toContain("c-db|db|running|");
        expect(h.read("/state/docker.containers")).not.toContain("|app|");
        expect(h.read("/state/docker.containers")).not.toContain("|opscrew-game-agent|");

        // Exact removed path list — EVERY call used `-rf --one-file-system`
        const removed = recordedRmCalls(h);
        expect(removed.map((r) => r.path)).toEqual([
          "/srv/apps/armar/game-data/data",
          "/srv/apps/armar/game-backups/worlds",
          "/srv/apps/armar/game-control/data",
          "/srv/apps/armar/game-config-recovery/data",
          "/srv/apps/armar/.move.waiting",
          `/srv/opscrew/game-migrations/armar/${MIGRATION_ID}`,
        ]);
        for (const r of removed) {
          expect(r.flags).toContain("--one-file-system");
        }

        // Deploy-writable deletions ran as deploy via runuser
        expect(h.read("/state/runuser.log")).toContain("runuser:deploy");

        // Verify all expected targets are gone
        expect(h.exists("/srv/apps/armar/game-data/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-backups/worlds")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-control/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-config-recovery/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/.move.waiting")).toBe(false);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(false);

        // Verify everything else stayed intact
        expect(h.exists("/srv/apps/armar/compose.yaml")).toBe(true);
        expect(h.exists("/srv/apps/armar/.env")).toBe(true);
        expect(h.exists("/srv/apps/armar/game-agent.audit.jsonl")).toBe(true);
        expect(h.exists("/srv/apps/armar/game-backups/other/keep.tar.gz")).toBe(true);
        expect(h.exists("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer")).toBe(true);
        expect(h.exists(`${gameMigrateDir("armar", OTHER_MIGRATION_ID)}/state.json`)).toBe(true);

        // Verify script passes
        const verify = h.run(scripts.verify);
        expect(verify.status, verify.stderr).toBe(0);

        // Idempotency: check now reports done (`state=in-place`)
        const check2 = h.run(scripts.check);
        expect(check2.status, check2.stderr).toBe(0);
        expect(check2.stdout.trim()).toBe("state=in-place");

        // Zero secret leakage
        for (const out of [
          check1.stdout,
          check1.stderr,
          apply.stdout,
          apply.stderr,
          verify.stdout,
          verify.stderr,
        ]) {
          expect(out).not.toContain(secret);
        }
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("removes leftover held containers via label-matched docker rm when compose.yaml was already removed, without touching db or game-backups when dockerBackupDir is omitted", () => {
      const { dockerBackupDir: _omit, ...noBackupParams } = DOCKER_TO_NATIVE_BASE;
      const tree = dockerArmar({ dir: h.native(noBackupParams.fromRoot) });
      try {
        h.write("/srv/apps/armar/game-backups/worlds/keep.tar.gz", "untouched\n");
        h.write(gameMigrateMarkerPath("armar"), "");
        seedMoveDir(h, noBackupParams);
        setupEndHarness(h, {
          nativeRunning: true,
          dockerContainers: {
            app: { id: "c-app-leftover", state: "created" },
            db: { id: "c-db", state: "running" },
          },
        });

        const scripts = gameMigrateEndScripts(
          { ...noBackupParams, phase: "purge-source" },
          "purge-source",
        );
        const apply = h.run(scripts.apply);
        expect(apply.status, apply.stderr).toBe(0);

        expect(h.read("/state/docker.containers")).toContain("c-db|db|running|");
        expect(h.read("/state/docker.containers")).not.toContain("c-app-leftover");
        expect(h.exists("/srv/apps/armar/game-backups/worlds/keep.tar.gz")).toBe(true);
        expect(recordedRmCalls(h).map((r) => r.path)).toEqual([
          "/srv/apps/armar/game-data/data",
          "/srv/apps/armar/.move.waiting",
          `/srv/opscrew/game-migrations/armar/${MIGRATION_ID}`,
        ]);
        expect(h.run(scripts.verify).status).toBe(0);
        expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses Compose override files before changing anything", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
        h.write("/srv/apps/armar/compose.override.yaml", "services: {}\n");
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE);
        setupEndHarness(h, {
          nativeRunning: true,
          dockerContainers: { app: { state: "created" } },
        });
        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );
        const res = h.run(scripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/override/i);
        expect(recordedRmCalls(h)).toEqual([]);
      } finally {
        tree.dispose();
      }
    });

    it("completes cleanly when rerun after an interruption mid-purge (before move dir was removed)", () => {
      // Simulate game-data/data already deleted, remaining folders + move dir still present
      h.write(`${gameMigrateDockerControlDir("armar", "data")}/update-request`, "1\n");
      h.write(gameMigrateMarkerPath("armar"), "");
      seedMoveDir(h, DOCKER_TO_NATIVE_BASE);
      setupEndHarness(h, { nativeRunning: true });

      const scripts = gameMigrateEndScripts(
        { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
        "purge-source",
      );
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
      const apply = h.run(scripts.apply);
      expect(apply.status, apply.stderr).toBe(0);
      expect(recordedRmCalls(h).map((r) => r.path)).toEqual([
        "/srv/apps/armar/game-control/data",
        "/srv/apps/armar/.move.waiting",
        `/srv/opscrew/game-migrations/armar/${MIGRATION_ID}`,
      ]);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
    });
  });

  describe("purge-source Native source (nativeValheim fixture, Accept 3, 5, 6)", () => {
    it("executes the full finish plan in order (native agent removal keeping bounds, linuxgsm purgeData, then purge-source), preserving destination bounds and data", () => {
      const secret = fakeSecret("generic-password", "purge-native-valheim");
      const tree = nativeValheim({
        dir: h.native(NATIVE_TO_DOCKER_BASE.fromRoot),
        app: "valheim",
        password: secret,
        plantPasswordEverywhere: true,
      });
      try {
        const agent = nativeAgentPaths("valheim");
        const boundsContent = '{"schemaVersion":1,"app":"valheim","destination":"docker"}\n';
        h.write(agent.AGENT_UNIT_PATH, `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
        h.write(agent.AGENT_JS, "// native agent\n");
        h.write(agent.AGENT_BOUNDS, boundsContent);
        h.write(linuxGsmUnitPath("valheim"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
        h.write("/srv/apps/valheim/game-data/data/serverfiles/valheim_server.x86_64", "docker\n");
        seedMoveDir(h, NATIVE_TO_DOCKER_BASE);

        setupEndHarness(h, {
          nativeRunning: false,
          agentRunning: false,
          users: ["root", "deploy", linuxGsmUser("valheim")],
          dockerContainers: {
            app: { state: "running" },
            "opscrew-game-agent": { state: "running" },
          },
        });

        const plan = planGameMigrateFinish({
          ...NATIVE_TO_DOCKER_BASE,
          phase: "purge-source",
        });

        // Step 1: native agent removal (keepBounds: true)
        const step0 = plan.steps[0];
        const step1 = plan.steps[1];
        const step2 = plan.steps[2];
        expect(step0 && step1 && step2).toBeTruthy();

        const agentScripts = nativeAgentScripts(step0 as HostStep);
        expect(h.run(agentScripts.apply).status).toBe(0);
        expect(h.run(agentScripts.verify).status).toBe(0);
        // Bounds manifest MUST STAY for the Docker destination's agent!
        expect(h.read(gameAgentHostBoundsPath("valheim"))).toBe(boundsContent);
        expect(h.exists(agent.AGENT_UNIT_PATH)).toBe(false);
        expect(h.exists(agent.AGENT_JS)).toBe(false);
        const agentRmPaths = recordedRmCalls(h).map((r) => r.path);
        expect(agentRmPaths).toContain(agent.AGENT_SUDO);
        expect(agentRmPaths).toContain(agent.AGENT_SEND);
        expect(agentRmPaths).not.toContain(agent.AGENT_BOUNDS);

        // Step 2: linuxgsm removal with purgeData: true (stub find so /tmp isn't crawled on host)
        h.stub("find", "exit 0", { log: false });
        const lgsmScripts = linuxGsmStepScripts(step1 as HostStep);
        expect(h.run(lgsmScripts.apply).status).toBe(0);
        expect(h.run(lgsmScripts.verify).status).toBe(0);
        expect(h.exists(linuxGsmHomeDir("valheim"))).toBe(false);
        expect(h.read("/state/users")).not.toContain(linuxGsmUser("valheim"));

        // Step 3: game-migrate purge-source (clear rm log first to verify exact paths purged by purge-source itself)
        h.write("/state/rm.log", "");
        const purgeScripts = gameMigrateStepScripts(step2 as HostStep);
        expect(h.run(purgeScripts.check).stdout.trim()).toBe("state=change");
        const apply = h.run(purgeScripts.apply);
        expect(apply.status, apply.stderr).toBe(0);

        expect(recordedRmCalls(h)).toEqual([
          {
            flags: "-rf --one-file-system",
            path: `/srv/opscrew/game-migrations/valheim/${MIGRATION_ID}`,
          },
        ]);
        expect(h.exists(gameMigrateDir("valheim", MIGRATION_ID))).toBe(false);

        // Destination Docker data and bounds manifest MUST STILL BE INTACT
        expect(h.read(gameAgentHostBoundsPath("valheim"))).toBe(boundsContent);
        expect(h.exists("/srv/apps/valheim/game-data/data/serverfiles/valheim_server.x86_64")).toBe(
          true,
        );

        expect(h.run(purgeScripts.verify).status).toBe(0);
        expect(h.run(purgeScripts.check).stdout.trim()).toBe("state=in-place");

        expect(apply.stdout).not.toContain(secret);
        expect(apply.stderr).not.toContain(secret);
      } finally {
        tree.dispose();
      }
    }, 120_000);
  });

  describe("discard phase (Accept 4, 5, 6, SC-9209)", () => {
    it.each(["in-progress", "cut-over", "finished"] as const)(
      'refuses discard when state.json status is "%s", deleting nothing',
      (status) => {
        h.write("/srv/apps/valheim/game-data/data/serverfiles/save.bin", "copy\n");
        seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status });
        setupEndHarness(h, { nativeRunning: true });

        const scripts = gameMigrateEndScripts(
          { ...NATIVE_TO_DOCKER_BASE, phase: "discard" },
          "discard",
        );
        const check = h.run(scripts.check);
        expect(check.status).not.toBe(0);
        expect(check.stderr).toMatch(/aborted|rolled-back/i);

        const apply = h.run(scripts.apply);
        expect(apply.status).not.toBe(0);
        expect(apply.stderr).toMatch(/aborted|rolled-back/i);

        expect(recordedRmCalls(h)).toEqual([]);
        expect(h.exists("/srv/apps/valheim/game-data/data/serverfiles/save.bin")).toBe(true);
        expect(h.exists(gameMigrateDir("valheim", MIGRATION_ID))).toBe(true);
      },
    );

    it("refuses discard when state.json is missing, corrupt, or names another migration id/app", () => {
      const scripts = gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "discard" },
        "discard",
      );

      // 1. Corrupt JSON (even with "status":"aborted" inside broken JSON)
      h.write("/srv/apps/valheim/game-data/data/serverfiles/save.bin", "copy\n");
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, {
        stateOverride: '{"status":"aborted", broken',
      });
      setupEndHarness(h);
      expect(h.run(scripts.check).status).not.toBe(0);
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);

      // 2. Mismatched migration id
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, {
        stateOverride: JSON.stringify({
          schemaVersion: 1,
          id: OTHER_MIGRATION_ID,
          app: "valheim",
          environment: "prod",
          fromRuntime: "linuxgsm",
          toRuntime: "docker",
          fromRoot: "/srv/gamesrv/valheim",
          toRoot: "/srv/apps/valheim/game-data/data",
          status: "aborted",
          events: [],
        }),
      });
      expect(h.run(scripts.check).status).not.toBe(0);
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);
    });

    it.each(["aborted", "rolled-back"] as const)(
      'discards Docker destination copy and move folder when status is "%s" (nativeValheim fixture), preserving running native source and marker',
      (status) => {
        const secret = fakeSecret("generic-password", `discard-docker-${status}`);
        const tree = nativeValheim({
          dir: h.native(NATIVE_TO_DOCKER_BASE.fromRoot),
          app: "valheim",
          password: secret,
          plantPasswordEverywhere: true,
        });
        try {
          h.write("/srv/apps/valheim/game-data/data/serverfiles/valheim_server.x86_64", "copy\n");
          h.write(
            "/srv/apps/valheim/game-data/data/config-lgsm/vhserver/secrets-vhserver.cfg",
            `pass="${secret}"\n`,
          );
          h.write(gameMigrateMarkerPath("valheim"), "");
          h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
          h.write("/srv/apps/valheim/game-backups/worlds/b1.tar.gz", "keep\n");
          h.write(`${gameMigrateDir("valheim", OTHER_MIGRATION_ID)}/state.json`, "{}\n");
          seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status });

          setupEndHarness(h, {
            nativeRunning: true,
            dockerContainers: {
              app: { state: "exited" },
              "opscrew-game-agent": { state: "exited" },
            },
          });

          const scripts = gameMigrateEndScripts(
            { ...NATIVE_TO_DOCKER_BASE, phase: "discard" },
            "discard",
          );
          expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
          const apply = h.run(scripts.apply);
          expect(apply.status, apply.stderr).toBe(0);

          // Exact removed path list
          const removed = recordedRmCalls(h);
          expect(removed.map((r) => r.path)).toEqual([
            "/srv/apps/valheim/game-data/data",
            `/srv/opscrew/game-migrations/valheim/${MIGRATION_ID}`,
          ]);
          for (const r of removed) {
            expect(r.flags).toContain("--one-file-system");
          }

          // Native source, marker, compose.yaml, backups, and other attempt stay intact!
          expect(h.exists("/srv/gamesrv/valheim/serverfiles/valheim_server.x86_64")).toBe(true);
          expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);
          expect(h.exists("/srv/apps/valheim/compose.yaml")).toBe(true);
          expect(h.exists("/srv/apps/valheim/game-backups/worlds/b1.tar.gz")).toBe(true);
          expect(h.exists(`${gameMigrateDir("valheim", OTHER_MIGRATION_ID)}/state.json`)).toBe(
            true,
          );

          expect(h.run(scripts.verify).status).toBe(0);
          expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");

          expect(apply.stdout).not.toContain(secret);
          expect(apply.stderr).not.toContain(secret);
        } finally {
          tree.dispose();
        }
      },
      120_000,
    );

    it("refuses to discard a Docker destination while its containers are still running", () => {
      h.write("/srv/apps/valheim/game-data/data/serverfiles/save.bin", "copy\n");
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status: "aborted" });
      setupEndHarness(h, {
        dockerContainers: {
          app: { state: "running" },
        },
      });
      const scripts = gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "discard" },
        "discard",
      );
      expect(h.run(scripts.check).status).not.toBe(0);
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);
    });

    it("executes planGameMigrateDiscard for a native destination (linuxgsm purgeData first, then discard), keeping Docker source and bounds intact", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        const boundsContent = '{"schemaVersion":1,"app":"armar","source":"docker"}\n';
        h.write(gameAgentHostBoundsPath("armar"), boundsContent);
        h.write("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer", "aborted-native-copy\n");
        h.write(linuxGsmUnitPath("armar"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { status: "rolled-back" });

        setupEndHarness(h, {
          nativeRunning: false,
          users: ["root", "deploy", linuxGsmUser("armar")],
          dockerContainers: {
            app: { state: "running" },
            "opscrew-game-agent": { state: "running" },
          },
        });

        const plan = planGameMigrateDiscard({
          ...DOCKER_TO_NATIVE_BASE,
          phase: "discard",
        });
        expect(plan.steps.map((s) => s.id)).toEqual(["linuxgsm", "game-migrate"]);

        // Step 1: linuxgsm removal with purgeData: true removes /srv/gamesrv/armar and user
        h.stub("find", "exit 0", { log: false });
        const lgsmScripts = linuxGsmStepScripts(plan.steps[0] as HostStep);
        expect(h.run(lgsmScripts.apply).status).toBe(0);
        expect(h.run(lgsmScripts.verify).status).toBe(0);
        expect(h.exists("/srv/gamesrv/armar")).toBe(false);

        // Step 2: game-migrate discard removes ONLY the attempt's move folder
        h.write("/state/rm.log", "");
        const discardScripts = gameMigrateStepScripts(plan.steps[1] as HostStep);
        expect(h.run(discardScripts.check).stdout.trim()).toBe("state=change");
        const apply = h.run(discardScripts.apply);
        expect(apply.status, apply.stderr).toBe(0);

        expect(recordedRmCalls(h)).toEqual([
          {
            flags: "-rf --one-file-system",
            path: `/srv/opscrew/game-migrations/armar/${MIGRATION_ID}`,
          },
        ]);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(false);

        // Docker source and bounds manifest stay completely untouched!
        expect(h.exists("/srv/apps/armar/game-data/data/serverfiles/ArmaReforgerServer")).toBe(
          true,
        );
        expect(h.read(gameAgentHostBoundsPath("armar"))).toBe(boundsContent);

        expect(h.run(discardScripts.verify).status).toBe(0);
        expect(h.run(discardScripts.check).stdout.trim()).toBe("state=in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses native-destination discard while native unit or game processes are still running", () => {
      seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { status: "aborted" });
      setupEndHarness(h, { nativeRunning: true, gameProcs: ["4242"] });

      const scripts = gameMigrateEndScripts(
        { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
        "discard",
      );
      expect(h.run(scripts.check).status).not.toBe(0);
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);
    });
  });

  describe.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
    "symlink refusal on every removal path (Accept 5, requires POSIX symlinks)",
    () => {
      it("refuses a symbolic link at every ancestor or target path for Docker purge-source with zero deletions", () => {
        const candidates = [
          "/srv/opscrew",
          GAME_MIGRATE_ROOT_DIR,
          gameMigrateAppDir("armar"),
          gameMigrateDir("armar", MIGRATION_ID),
          "/srv/apps",
          "/srv/apps/armar",
          "/srv/apps/armar/game-data",
          "/srv/apps/armar/game-data/data",
          "/srv/apps/armar/game-backups",
          "/srv/apps/armar/game-backups/worlds",
          "/srv/apps/armar/game-control",
          "/srv/apps/armar/game-control/data",
          "/srv/apps/armar/game-config-recovery",
          "/srv/apps/armar/game-config-recovery/data",
          "/srv/apps/armar/.move.waiting",
        ];

        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );

        for (const linkPath of candidates) {
          const harness = new ShellHarness();
          try {
            const decoy = harness.native("/tmp/decoy");
            mkdirSync(decoy, { recursive: true });
            harness.write("/tmp/decoy/victim.txt", "do-not-delete\n");

            if (!linkPath.startsWith("/srv/opscrew")) {
              seedMoveDir(harness, DOCKER_TO_NATIVE_BASE);
            }
            if (!linkPath.startsWith("/srv/apps")) {
              harness.write("/srv/apps/armar/game-data/data/save.bin", "data\n");
            }
            const target = harness.native(linkPath);
            mkdirSync(dirname(target), { recursive: true });
            symlinkSync(decoy, target);

            setupEndHarness(harness, { nativeRunning: true });

            const check = harness.run(scripts.check);
            expect(check.status, `check must refuse link at ${linkPath}`).not.toBe(0);
            expect(check.stderr).toMatch(/symbolic link/i);

            const apply = harness.run(scripts.apply);
            expect(apply.status, `apply must refuse link at ${linkPath}`).not.toBe(0);
            expect(apply.stderr).toMatch(/symbolic link/i);

            expect(recordedRmCalls(harness), `zero rm for link at ${linkPath}`).toEqual([]);
            expect(harness.exists("/tmp/decoy/victim.txt")).toBe(true);
          } finally {
            harness.dispose();
          }
        }
      });

      it("refuses a symbolic link at every ancestor or target path for Docker discard with zero deletions", () => {
        const candidates = [
          "/srv/opscrew",
          GAME_MIGRATE_ROOT_DIR,
          gameMigrateAppDir("valheim"),
          gameMigrateDir("valheim", MIGRATION_ID),
          "/srv/apps",
          "/srv/apps/valheim",
          "/srv/apps/valheim/game-data",
          "/srv/apps/valheim/game-data/data",
        ];

        const scripts = gameMigrateEndScripts(
          { ...NATIVE_TO_DOCKER_BASE, phase: "discard" },
          "discard",
        );

        for (const linkPath of candidates) {
          const harness = new ShellHarness();
          try {
            const decoy = harness.native("/tmp/decoy");
            mkdirSync(decoy, { recursive: true });
            harness.write("/tmp/decoy/victim.txt", "do-not-delete\n");

            if (!linkPath.startsWith("/srv/opscrew")) {
              seedMoveDir(harness, NATIVE_TO_DOCKER_BASE, { status: "aborted" });
            }
            if (!linkPath.startsWith("/srv/apps")) {
              harness.write("/srv/apps/valheim/game-data/data/save.bin", "data\n");
            }
            const target = harness.native(linkPath);
            mkdirSync(dirname(target), { recursive: true });
            symlinkSync(decoy, target);

            setupEndHarness(harness);

            const check = harness.run(scripts.check);
            expect(check.status, `check must refuse link at ${linkPath}`).not.toBe(0);
            expect(check.stderr).toMatch(/symbolic link/i);

            const apply = harness.run(scripts.apply);
            expect(apply.status, `apply must refuse link at ${linkPath}`).not.toBe(0);
            expect(apply.stderr).toMatch(/symbolic link/i);

            expect(recordedRmCalls(harness), `zero rm for link at ${linkPath}`).toEqual([]);
            expect(harness.exists("/tmp/decoy/victim.txt")).toBe(true);
          } finally {
            harness.dispose();
          }
        }
      });

      it("refuses a symbolic link in the move folder path for native purge-source and native discard", () => {
        const candidates = [
          "/srv/opscrew",
          GAME_MIGRATE_ROOT_DIR,
          gameMigrateAppDir("valheim"),
          gameMigrateDir("valheim", MIGRATION_ID),
        ];
        const purgeScripts = gameMigrateEndScripts(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          "purge-source",
        );
        const discardScripts = gameMigrateEndScripts(
          {
            ...DOCKER_TO_NATIVE_BASE,
            app: "valheim",
            fromRoot: "/srv/apps/valheim/game-data/data",
            toRoot: "/srv/gamesrv/valheim",
            phase: "discard",
          },
          "discard",
        );

        for (const linkPath of candidates) {
          for (const scripts of [purgeScripts, discardScripts]) {
            const harness = new ShellHarness();
            try {
              const decoy = harness.native("/tmp/decoy");
              mkdirSync(decoy, { recursive: true });
              harness.write("/tmp/decoy/victim.txt", "do-not-delete\n");
              const target = harness.native(linkPath);
              mkdirSync(dirname(target), { recursive: true });
              symlinkSync(decoy, target);
              setupEndHarness(harness, {
                dockerContainers: {
                  app: { state: "running" },
                  "opscrew-game-agent": { state: "running" },
                },
              });

              expect(harness.run(scripts.check).status).not.toBe(0);
              expect(harness.run(scripts.apply).status).not.toBe(0);
              expect(recordedRmCalls(harness)).toEqual([]);
              expect(harness.exists("/tmp/decoy/victim.txt")).toBe(true);
            } finally {
              harness.dispose();
            }
          }
        }
      });
    },
  );
});
