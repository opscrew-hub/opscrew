import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POSIX_SYMLINKS_SUPPORTED } from "./__fixtures__/game-migrate";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  type GameMigrateStepParams,
  gameMigrateStatePath,
  gameMigrateStepScripts,
  parseGameMigrateState,
} from "./game-migrate";
import {
  GAME_MIGRATE_MARKER_COPIED,
  GAME_MIGRATE_MOVE_MARKER,
  type GameMigrateHoldPhase,
  gameMigrateHoldScripts,
  gameMigrateMarkerPath,
  gameMigrateSavedComposePath,
  planGameMigrateRollback,
} from "./game-migrate-hold";
import { linuxGsmHomeDir, linuxGsmStepScripts, linuxGsmUnitName, planLinuxGsm } from "./linuxgsm";
import { nativeAgentPaths } from "./native-game-agent";
import { HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MIGRATION_ID = "m-20261217-1a2b3c";

const DOCKER_TO_NATIVE: GameMigrateStepParams = {
  app: "armar",
  environment: "prod",
  id: MIGRATION_ID,
  phase: "hold",
  fromRuntime: "docker",
  toRuntime: "linuxgsm",
  fromRoot: "/srv/apps/armar/game-data/data",
  toRoot: "/srv/gamesrv/armar",
  serverScript: "armarserver",
  dockerImageDigest: DIGEST,
  dockerServices: "app opscrew-game-agent",
  carried: "serverfiles config-lgsm .steam",
  publicPorts: "2001/udp 17777/udp",
};

const NATIVE_TO_DOCKER: GameMigrateStepParams = {
  app: "valheim",
  environment: "prod",
  id: MIGRATION_ID,
  phase: "hold",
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

const SAMPLE_COMPOSE_SERVICES = `services:
  app:
    image: ghcr.io/example/game@sha256:${"a".repeat(64)}
    restart: unless-stopped
    volumes:
      - ./game-data/data:/data
      - ./game-control/data:/opscrew-control:ro
    ports:
      - "2001:2001/udp"
      - "17777:17777/udp"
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
`;

const SAMPLE_COMPOSE = `${SAMPLE_COMPOSE_SERVICES}volumes:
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

/**
 * Installs stateful stubs for `runuser`, `systemctl`, `docker`, `ss`, and `pgrep` in `h` so tests
 * can observe exact state transitions, assert that source and destination never run simultaneously,
 * and inject mid-phase interruptions.
 */
interface StubHostState {
  nativeRunning: boolean;
  nativeEnabled: boolean;
  nativeMasked: boolean;
  agentInstalled: boolean;
  agentRunning: boolean;
  agentEnabled: boolean;
  gameProcs: string[];
  dockerContainers: Record<string, { state: "running" | "exited" | "created"; ports: string }>;
  extraListeners: string[];
  nativePorts: string[];
  failOnCall?: { tool: string; match: string; count: number };
}

function setupStatefulStubs(h: ShellHarness, initial: Partial<StubHostState> = {}): void {
  const s: StubHostState = {
    nativeRunning: false,
    nativeEnabled: false,
    nativeMasked: false,
    agentInstalled: false,
    agentRunning: false,
    agentEnabled: false,
    gameProcs: [],
    dockerContainers: {},
    extraListeners: [],
    nativePorts: [],
    ...initial,
  };

  h.write("/state/native.running", s.nativeRunning ? "1" : "0");
  h.write("/state/native.enabled", s.nativeEnabled ? "1" : "0");
  h.write("/state/native.masked", s.nativeMasked ? "1" : "0");
  h.write("/state/agent.installed", s.agentInstalled ? "1" : "0");
  h.write("/state/agent.running", s.agentRunning ? "1" : "0");
  h.write("/state/agent.enabled", s.agentEnabled ? "1" : "0");
  h.write("/state/native.procs", s.gameProcs.join("\n") + (s.gameProcs.length ? "\n" : ""));
  h.write("/state/native.ports", s.nativePorts.join("\n") + (s.nativePorts.length ? "\n" : ""));
  h.write(
    "/state/extra.listeners",
    s.extraListeners.join("\n") + (s.extraListeners.length ? "\n" : ""),
  );
  h.write("/state/events.log", "");

  const containerLines = Object.entries(s.dockerContainers)
    .map(([svc, c]) => `${svc}|${c.state}|${c.ports}`)
    .join("\n");
  h.write("/state/docker.containers", containerLines + (containerLines ? "\n" : ""));

  if (s.failOnCall) {
    h.write("/state/fail.tool", s.failOnCall.tool);
    h.write("/state/fail.match", s.failOnCall.match);
    h.write("/state/fail.left", String(s.failOnCall.count));
  }

  // runuser stub: records the target user and executes the command in the harness
  h.stub(
    "runuser",
    `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
printf '%s\\n' "runuser:$2" >> "$S/runuser.log"
shift 3
exec "$@"`,
    { log: true },
  );

  // Shared fault-injection snippet for stubs
  const maybeFail = (tool: string) => `
if [ -f "$S/fail.tool" ] && [ "$(cat "$S/fail.tool")" = "${tool}" ]; then
  pat=$(cat "$S/fail.match")
  left=$(cat "$S/fail.left")
  case "$*" in
    *"$pat"*)
      if [ "$left" -gt 0 ]; then
        printf '%d' $((left - 1)) > "$S/fail.left"
        echo "injected failure on ${tool} $*" >&2
        exit 99
      fi ;;
  esac
fi`;

  // Shared timeline logger recording active status of both runtimes on every state change
  const recordTimeline = `
log_state() {
  nat=$(cat "$S/native.running" 2>/dev/null || echo 0)
  doc=0
  if grep -q '^app|running|' "$S/docker.containers" 2>/dev/null; then doc=1; fi
  printf '%s native=%s docker=%s\\n' "$1" "$nat" "$doc" >> "$S/events.log"
}`;

  // systemctl stub
  h.stub(
    "systemctl",
    `${maybeFail("systemctl")}
${recordTimeline}
cmd=$1
shift || true
# Handle flags like --quiet, -p, --value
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
  is-enabled)
    quiet=0
    if [ "$1" = --quiet ]; then quiet=1; shift; fi
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service)
        if [ "$(cat "$S/native.masked")" = "1" ]; then
          [ "$quiet" -eq 0 ] && echo masked
          exit 1
        fi
        if [ "$(cat "$S/native.enabled")" = "1" ]; then
          [ "$quiet" -eq 0 ] && echo enabled
          exit 0
        fi
        [ "$quiet" -eq 0 ] && echo disabled
        exit 1 ;;
      opscrew-game-agent-*.service)
        if [ "$(cat "$S/agent.enabled")" = "1" ]; then
          [ "$quiet" -eq 0 ] && echo enabled
          exit 0
        fi
        [ "$quiet" -eq 0 ] && echo disabled
        exit 1 ;;
      *) exit 1 ;;
    esac ;;
  show)
    # Expect: show -p LoadState --value <unit>
    unit=""
    for a in "$@"; do unit=$a; done
    case "$unit" in
      opscrew-gamesrv-*.service)
        if [ "$(cat "$S/native.masked")" = "1" ]; then echo masked; else echo loaded; fi ;;
      opscrew-game-agent-*.service)
        if [ "$(cat "$S/agent.installed")" = "1" ]; then echo loaded; else echo not-found; fi ;;
      *) echo not-found ;;
    esac ;;
  stop)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service)
        printf '0' > "$S/native.running"
        printf '' > "$S/native.procs"
        log_state "stop:$unit" ;;
      opscrew-game-agent-*.service)
        printf '0' > "$S/agent.running"
        log_state "stop:$unit" ;;
    esac ;;
  disable)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service) printf '0' > "$S/native.enabled" ;;
      opscrew-game-agent-*.service) printf '0' > "$S/agent.enabled" ;;
    esac ;;
  mask)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service) printf '1' > "$S/native.masked" ;;
    esac ;;
  unmask)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service) printf '0' > "$S/native.masked" ;;
    esac ;;
  enable)
    now=0
    if [ "$1" = --now ]; then now=1; shift; fi
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service)
        [ "$(cat "$S/native.masked")" = "0" ] || { echo "unit is masked" >&2; exit 1; }
        printf '1' > "$S/native.enabled"
        if [ "$now" -eq 1 ]; then
          printf '1' > "$S/native.running"
          printf '5501\\n' > "$S/native.procs"
          log_state "start:$unit"
        fi ;;
      opscrew-game-agent-*.service)
        printf '1' > "$S/agent.enabled"
        if [ "$now" -eq 1 ]; then
          printf '1' > "$S/agent.running"
          log_state "start:$unit"
        fi ;;
    esac ;;
  start)
    unit=$1
    case "$unit" in
      opscrew-gamesrv-*.service)
        [ "$(cat "$S/native.masked")" = "0" ] || { echo "unit is masked" >&2; exit 1; }
        printf '1' > "$S/native.running"
        printf '5501\\n' > "$S/native.procs"
        log_state "start:$unit" ;;
      opscrew-game-agent-*.service)
        printf '1' > "$S/agent.running"
        log_state "start:$unit" ;;
    esac ;;
esac`,
    { log: true },
  );

  // docker stub
  h.stub(
    "docker",
    `${maybeFail("docker")}
${recordTimeline}
sub=$1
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
    while IFS='|' read -r svc st ports; do
      [ -n "$svc" ] || continue
      if [ "$all" -eq 0 ] && [ "$st" != running ]; then continue; fi
      case "$fmt" in
        *Label*Ports*) printf '%s|%s\\n' "$svc" "$ports" ;;
        *Ports*) printf '%s\\n' "$ports" ;;
        *) printf '%s|%s\\n' "$svc" "$st" ;;
      esac
    done < "$S/docker.containers" ;;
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
        # Skip flags (--stop --force)
        svcs=""
        for a in "$@"; do
          case "$a" in -*) ;; *) svcs="$svcs $a " ;; esac
        done
        tmp="$S/docker.containers.tmp"
        : > "$tmp"
        while IFS='|' read -r svc st ports; do
          [ -n "$svc" ] || continue
          case "$svcs" in
            *" $svc "*) continue ;;
            *) printf '%s|%s|%s\\n' "$svc" "$st" "$ports" >> "$tmp" ;;
          esac
        done < "$S/docker.containers"
        mv -f "$tmp" "$S/docker.containers"
        log_state "docker-rm:$svcs" ;;
      stop)
        svcs=""
        for a in "$@"; do
          case "$a" in -*) ;; *) svcs="$svcs $a " ;; esac
        done
        tmp="$S/docker.containers.tmp"
        : > "$tmp"
        while IFS='|' read -r svc st ports; do
          [ -n "$svc" ] || continue
          case "$svcs" in
            *" $svc "*) printf '%s|exited|\\n' "$svc" >> "$tmp" ;;
            *) printf '%s|%s|%s\\n' "$svc" "$st" "$ports" >> "$tmp" ;;
          esac
        done < "$S/docker.containers"
        mv -f "$tmp" "$S/docker.containers"
        log_state "docker-stop:$svcs" ;;
      up)
        svcs=""
        for a in "$@"; do
          case "$a" in -*) ;; *) svcs="$svcs $a " ;; esac
        done
        for target in $svcs; do
          tmp="$S/docker.containers.tmp"
          : > "$tmp"
          found=0
          while IFS='|' read -r svc st ports; do
            [ -n "$svc" ] || continue
            if [ "$svc" = "$target" ]; then
              found=1
              p=""
              if [ "$svc" = app ]; then p=$(cat "$S/docker.app.ports" 2>/dev/null || echo ""); fi
              printf '%s|running|%s\\n' "$svc" "$p" >> "$tmp"
            else
              printf '%s|%s|%s\\n' "$svc" "$st" "$ports" >> "$tmp"
            fi
          done < "$S/docker.containers"
          if [ "$found" -eq 0 ]; then
            p=""
            if [ "$target" = app ]; then p=$(cat "$S/docker.app.ports" 2>/dev/null || echo ""); fi
            printf '%s|running|%s\\n' "$target" "$p" >> "$tmp"
          fi
          mv -f "$tmp" "$S/docker.containers"
        done
        log_state "docker-up:$svcs" ;;
    esac ;;
esac`,
    { log: true },
  );

  // pgrep stub
  h.stub(
    "pgrep",
    `if [ -s "$S/native.procs" ]; then cat "$S/native.procs"; exit 0; else exit 1; fi`,
    { log: false },
  );

  // ss stub: reports listeners from native game (when running), running Docker containers, and extraListeners
  h.stub(
    "ss",
    `if [ "$(cat "$S/native.running")" = "1" ] && [ -s "$S/native.ports" ]; then
  cat "$S/native.ports"
fi
while IFS='|' read -r svc st ports; do
  [ "$st" = running ] && [ -n "$ports" ] || continue
  # Emit udp/tcp listener lines from simple 0.0.0.0:PORT->PORT/PROTO specs
  printf '%s\\n' "$ports" | tr ',' '\\n' | while IFS= read -r seg; do
    seg=$(printf '%s' "$seg" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    case "$seg" in
      *"->"*/*)
        lhs=\${seg%%->*}
        rhs=\${seg#*->}
        proto=\${rhs##*/}
        port=\${lhs##*:}
        case "$port" in
          *-*)
            lo=\${port%-*}
            hi=\${port#*-}
            p=$lo
            while [ "$p" -le "$hi" ]; do
              printf '%s UNCONN 0 0 0.0.0.0:%s 0.0.0.0:*\\n' "$proto" "$p"
              p=$((p + 1))
            done ;;
          *)
            printf '%s UNCONN 0 0 0.0.0.0:%s 0.0.0.0:*\\n' "$proto" "$port" ;;
        esac ;;
    esac
  done
done < "$S/docker.containers"
if [ -s "$S/extra.listeners" ]; then cat "$S/extra.listeners"; fi`,
    { log: false },
  );
}

/** Reads `state.json` from the harness, stripping the temp-dir prefix so `parseGameMigrateState` validates real paths. */
function readParsedState(h: ShellHarness, app: string, id: string) {
  const raw = h.read(gameMigrateStatePath(app, id));
  expect(raw, "state.json should exist").toBeDefined();
  return parseGameMigrateState((raw ?? "").replaceAll(h.root, ""));
}

/** Asserts that no line in `$S/events.log` ever had both `native=1` and `docker=1`. */
function assertNeverTwoAtOnce(h: ShellHarness): void {
  const lines = (h.read("/state/events.log") ?? "").split("\n").filter(Boolean);
  for (const line of lines) {
    expect(line, `source and destination ran simultaneously: ${line}`).not.toContain(
      "native=1 docker=1",
    );
  }
}

const HAS_WORKING_BASH =
  BASH_AVAILABLE && spawnSync("bash", ["-c", "true"], { encoding: "utf8" }).status === 0;

describe("game-migrate-hold script validation and safety invariants", () => {
  it("renders valid POSIX shell for prepare, hold, settle and release with no awk -v and inlined flock", () => {
    const cases: Array<{ params: GameMigrateStepParams; phase: GameMigrateHoldPhase }> = [
      { params: { ...NATIVE_TO_DOCKER, phase: "prepare" }, phase: "prepare" },
      { params: { ...NATIVE_TO_DOCKER, phase: "hold" }, phase: "hold" },
      { params: { ...DOCKER_TO_NATIVE, phase: "hold" }, phase: "hold" },
      { params: { ...NATIVE_TO_DOCKER, phase: "settle" }, phase: "settle" },
      { params: { ...NATIVE_TO_DOCKER, phase: "release" }, phase: "release" },
      { params: { ...DOCKER_TO_NATIVE, phase: "release" }, phase: "release" },
    ];
    for (const { params, phase } of cases) {
      const scripts = gameMigrateStepScripts(stepFor(params));
      expect(scripts.check).toContain(`# opscrew-host: game-migrate.${phase}.check`);
      expect(scripts.apply).toContain(`# opscrew-host: game-migrate.${phase}.apply`);
      expect(scripts.verify).toContain(`# opscrew-host: game-migrate.${phase}.verify`);

      // Inlined flock helper in every mutating apply script
      expect(scripts.apply).toContain("acquire_move_lock");
      expect(scripts.apply).toContain("flock -n 9");

      // What stops or starts the game goes on to its end when the connection is lost (#671)
      expect(scripts.apply.includes("roll_back() ("), phase).toBe(phase !== "prepare");

      // Zero `awk -v` anywhere
      expect(scripts.check).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.apply).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.verify).not.toMatch(/\bawk\s+-v\b/);

      if (HAS_WORKING_BASH) {
        assertValidPosixShell(scripts.check);
        assertValidPosixShell(scripts.apply);
        assertValidPosixShell(scripts.verify);
      }
    }
  });

  it("refuses settle when toRuntime is not docker", () => {
    expect(() =>
      gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "settle" }, "settle"),
    ).toThrow(/settle|docker/i);
  });

  it("refuses phase mismatch between params.phase and requested phase (Constitution I)", () => {
    try {
      gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "prepare");
      expect.unreachable("should have thrown INVALID_INPUT");
    } catch (err) {
      expect(err).toMatchObject({ code: "INVALID_INPUT" });
      expect(String(err)).toMatch(/phase/i);
    }
  });

  it("release scripts delete nothing but the move marker (lists every rm they can run)", () => {
    for (const params of [
      { ...NATIVE_TO_DOCKER, phase: "release" as const },
      { ...DOCKER_TO_NATIVE, phase: "release" as const },
    ]) {
      const scripts = gameMigrateHoldScripts(params, "release");
      const rmLines: string[] = [];
      for (const [kind, text] of [
        ["check", scripts.check],
        ["apply", scripts.apply],
        ["verify", scripts.verify],
      ] as const) {
        for (const rawLine of text.split("\n")) {
          const line = rawLine.trim();
          if (line.startsWith("#")) continue;
          if (/\brm\b/.test(line)) {
            rmLines.push(`${kind}: ${line}`);
          }
        }
      }
      // Every single `rm` across check/apply/verify must delete ONLY "$MARKER_FILE"
      expect(rmLines.length).toBeGreaterThan(0);
      for (const entry of rmLines) {
        expect(entry).toMatch(/^apply: .*rm -f -- "\$MARKER_FILE"$/);
      }
    }
  });
});

describe.skipIf(!HAS_WORKING_BASH)("game-migrate-hold execution in ShellHarness", () => {
  let h: ShellHarness;

  beforeEach(() => {
    h = new ShellHarness();
  });

  afterEach(() => h.dispose());

  describe("prepare phase", () => {
    it("creates /srv/apps/<app> when missing, writes empty marker as deploy, and changes nothing on second run", () => {
      setupStatefulStubs(h);
      const params: GameMigrateStepParams = { ...NATIVE_TO_DOCKER, phase: "prepare" };
      const scripts = gameMigrateHoldScripts(params, "prepare");

      // Before: check says change
      const checkBefore = h.run(scripts.check);
      expect(checkBefore.status, checkBefore.stderr).toBe(0);
      expect(checkBefore.stdout.trim()).toBe("state=change");

      // First apply: creates /srv/apps/valheim and writes empty marker as deploy
      const apply1 = h.run(scripts.apply);
      expect(apply1.status, apply1.stderr).toBe(0);
      expect(h.exists("/srv/apps/valheim")).toBe(true);
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe("");
      expect(h.read("/state/runuser.log")).toContain("runuser:deploy");

      // Verify passes and check says in-place
      const verify1 = h.run(scripts.verify);
      expect(verify1.status, verify1.stderr).toBe(0);
      const checkAfter = h.run(scripts.check);
      expect(checkAfter.stdout.trim()).toBe("state=in-place");

      // State file records prepare ok
      const st1 = readParsedState(h, "valheim", MIGRATION_ID);
      expect(st1.events.map((e) => `${e.phase}:${e.outcome}`)).toEqual([
        "prepare:started",
        "prepare:ok",
      ]);

      // Second run: changes nothing (zero runuser calls, state unchanged)
      h.clearCalls();
      h.write("/state/runuser.log", "");
      const apply2 = h.run(scripts.apply);
      expect(apply2.status, apply2.stderr).toBe(0);
      expect(h.read("/state/runuser.log")).toBe("");
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe("");
      expect(readParsedState(h, "valheim", MIGRATION_ID).events).toEqual(st1.events);
    }, 120_000);

    it("preserves a copied marker as a no-op and refuses unexpected non-empty marker content", () => {
      setupStatefulStubs(h);
      const params: GameMigrateStepParams = { ...NATIVE_TO_DOCKER, phase: "prepare" };
      const scripts = gameMigrateHoldScripts(params, "prepare");

      // 1. Marker already says `copied` -> check is in-place, apply is a no-op preserving `copied`, verify passes
      h.write(gameMigrateMarkerPath("valheim"), `${GAME_MIGRATE_MARKER_COPIED}\n`);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
      h.write("/state/runuser.log", "");
      const applyCopied = h.run(scripts.apply);
      expect(applyCopied.status, applyCopied.stderr).toBe(0);
      expect(h.read("/state/runuser.log")).toBe("");
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe(`${GAME_MIGRATE_MARKER_COPIED}\n`);
      expect(h.run(scripts.verify).status).toBe(0);

      // 2. Marker has unexpected non-empty content -> fails closed and does NOT truncate it
      h.write(gameMigrateMarkerPath("valheim"), "unexpected-state\n");
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
      const applyBad = h.run(scripts.apply);
      expect(applyBad.status).not.toBe(0);
      expect(applyBad.stderr).toMatch(/unexpected content|refusing/i);
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe("unexpected-state\n");
    }, 120_000);

    it("refuses when flock is held by another migration run", () => {
      setupStatefulStubs(h);
      h.stub("flock", "exit 1", { log: false });
      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "prepare" }, "prepare");
      const res = h.run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/already in progress/i);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(false);
    });

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "refuses a symlink in /srv/apps, /srv/apps/<app>, or .move.waiting",
      () => {
        const scripts = gameMigrateHoldScripts(
          { ...NATIVE_TO_DOCKER, phase: "prepare" },
          "prepare",
        );
        const decoy = h.native("/tmp/decoy");
        mkdirSync(decoy, { recursive: true });
        mkdirSync(h.native("/srv"), { recursive: true });
        symlinkSync(decoy, h.native("/srv/apps"));

        setupStatefulStubs(h);
        const res = h.run(scripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/symbolic link/i);
      },
    );
  });

  describe("hold phase (native LinuxGSM source)", () => {
    it("stops, disables and masks the game unit, stops and disables the installed agent, and verifies cleanly", () => {
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        nativeMasked: false,
        agentInstalled: true,
        agentRunning: true,
        agentEnabled: true,
        gameProcs: ["5501"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
      });
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent unit\n");

      const params: GameMigrateStepParams = { ...NATIVE_TO_DOCKER, phase: "hold" };
      const scripts = gameMigrateHoldScripts(params, "hold");

      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
      const apply = h.run(scripts.apply);
      expect(apply.status, apply.stderr).toBe(0);

      // Verify exact systemctl operations happened
      const calls = h.calls();
      const unit = linuxGsmUnitName("valheim");
      const agentUnit = nativeAgentPaths("valheim").AGENT_UNIT;
      expect(calls).toContain(`systemctl stop ${agentUnit}`);
      expect(calls).toContain(`systemctl disable ${agentUnit}`);
      expect(calls).toContain(`systemctl stop ${unit}`);
      expect(calls).toContain(`systemctl disable ${unit}`);
      expect(calls).toContain(`systemctl mask ${unit}`);
      // Agent unit is NOT masked (plan.md D5)
      expect(calls).not.toContain(`systemctl mask ${agentUnit}`);

      // Verify passes and check reports in-place
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");

      const st = readParsedState(h, "valheim", MIGRATION_ID);
      expect(st.events.map((e) => `${e.phase}:${e.outcome}`)).toEqual(["hold:started", "hold:ok"]);
    });

    it("succeeds when the native agent unit is not installed", () => {
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        agentInstalled: false,
        gameProcs: ["5501"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
      });

      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "hold");
      const apply = h.run(scripts.apply);
      expect(apply.status, apply.stderr).toBe(0);
      expect(
        h
          .calls()
          .some((c) =>
            /systemctl (stop|disable|mask|start|enable) opscrew-game-agent-valheim/.test(c),
          ),
      ).toBe(false);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
    }, 120_000);

    it("verify fails when unit is unmasked, a game process remains, or a public port still has a listener", () => {
      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "hold");

      // 1. Unit stopped but NOT masked
      setupStatefulStubs(h, { nativeRunning: false, nativeMasked: false });
      expect(h.run(scripts.verify).status).not.toBe(0);

      // 2. Unit masked and inactive, but rogue process of gamesrv-valheim remains
      setupStatefulStubs(h, { nativeRunning: false, nativeMasked: true, gameProcs: ["9999"] });
      expect(h.run(scripts.verify).status).not.toBe(0);

      // 3. Unit masked, no process, but public port 2457/udp still has a listener
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: true,
        extraListeners: ["udp UNCONN 0 0 0.0.0.0:2457 0.0.0.0:*"],
      });
      expect(h.run(scripts.verify).status).not.toBe(0);
    });
  });

  describe("hold phase (Docker source)", () => {
    it("checks compose mounts, removes only matching services, writes empty marker, and leaves db untouched", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
          db: { state: "running", ports: "" },
        },
      });

      const params: GameMigrateStepParams = { ...DOCKER_TO_NATIVE, phase: "hold" };
      const scripts = gameMigrateHoldScripts(params, "hold");

      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
      const apply = h.run(scripts.apply);
      expect(apply.status, apply.stderr).toBe(0);

      // Only `app` and `opscrew-game-agent` were named in pinned `docker compose -p ... -f ... rm --stop --force`, NEVER `db`
      const rmCalls = h.calls().filter((c) => c.startsWith("docker compose "));
      expect(rmCalls).toEqual([
        `docker compose -p armar -f ${h.posix("/srv/apps/armar/compose.yaml")} rm --stop --force app opscrew-game-agent`,
      ]);
      expect(h.calls().some((c) => c.includes(" db"))).toBe(false);

      // `db` container still running; marker is empty
      expect(h.read("/state/docker.containers")).toContain("db|running|");
      expect(h.read("/state/docker.containers")).not.toContain("app|");
      expect(h.read("/state/docker.containers")).not.toContain("opscrew-game-agent|");
      expect(h.read(gameMigrateMarkerPath("armar"))).toBe("");

      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");

      const st = readParsedState(h, "armar", MIGRATION_ID);
      expect(st.events.map((e) => `${e.phase}:${e.outcome}`)).toEqual(["hold:started", "hold:ok"]);
    });

    it("fails BEFORE any change when compose services mounting ./game-data/<dataDir> differ from params", () => {
      // Extra worker mounts ./game-data/data but is NOT in params.dockerServices
      const extraWorkerCompose = `${SAMPLE_COMPOSE_SERVICES}  worker:
    image: ghcr.io/example/worker@sha256:${"c".repeat(64)}
    volumes:
      - ./game-data/data:/data:ro
volumes:
  db_data:
`;
      h.write("/srv/apps/armar/compose.yaml", extraWorkerCompose);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
          worker: { state: "running", ports: "" },
        },
      });

      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      const res = h.run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/do not match|compose/i);

      // Zero docker compose calls, zero marker, zero state.json written
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([]);
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.exists(gameMigrateStatePath("armar", MIGRATION_ID))).toBe(false);
    });

    it("does not confuse ./game-data/data2 with ./game-data/data in compose.yaml", () => {
      const siblingMountCompose = `${SAMPLE_COMPOSE_SERVICES}  other:
    image: ghcr.io/example/other@sha256:${"d".repeat(64)}
    volumes:
      - ./game-data/data2:/data:ro
volumes:
  db_data:
`;
      h.write("/srv/apps/armar/compose.yaml", siblingMountCompose);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
          other: { state: "running", ports: "" },
        },
      });
      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      const res = h.run(scripts.apply);
      expect(res.status, res.stderr).toBe(0);
      expect(h.read("/state/docker.containers")).toContain("other|running|");
    }, 120_000);

    it("refuses compose.override.yaml and interpolated volume sources BEFORE any change", () => {
      // 1. compose.override.yaml present -> refused before any docker compose or state write
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write("/srv/apps/armar/compose.override.yaml", "services:\n  app:\n    volumes: []\n");
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      const ovRes = h.run(scripts.apply);
      expect(ovRes.status).not.toBe(0);
      expect(ovRes.stderr).toMatch(/override/i);
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([]);
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.exists(gameMigrateStatePath("armar", MIGRATION_ID))).toBe(false);

      // 2. Interpolated host volume source (${DATA_DIR}) -> refused before any change
      const h2 = new ShellHarness();
      try {
        h2.write(
          "/srv/apps/armar/compose.yaml",
          `services:
  app:
    volumes:
      - ./game-data/\${DATA_DIR}:/data
  opscrew-game-agent:
    volumes:
      - ./game-data/data:/game-data
`,
        );
        setupStatefulStubs(h2, {
          dockerContainers: {
            app: { state: "running", ports: "0.0.0.0:2001->2001/udp" },
            "opscrew-game-agent": { state: "running", ports: "" },
          },
        });
        const interpRes = h2.run(scripts.apply);
        expect(interpRes.status).not.toBe(0);
        expect(interpRes.stderr).toMatch(/interpolated/i);
        expect(h2.calls().filter((c) => c.startsWith("docker compose"))).toEqual([]);
        expect(h2.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      } finally {
        h2.dispose();
      }
    }, 120_000);

    it("verify fails when a held container still exists or a public port (including port range) is still published", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write(gameMigrateMarkerPath("armar"), "");
      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");

      // 1. Stopped/exited container of `app` still exists
      setupStatefulStubs(h, {
        dockerContainers: { app: { state: "exited", ports: "" } },
      });
      expect(h.run(scripts.verify).status).not.toBe(0);

      // 2. Another container publishes a port range overlapping 2001/udp
      setupStatefulStubs(h, {
        dockerContainers: {
          rogue: { state: "running", ports: "0.0.0.0:2000-2002->2000-2002/udp" },
        },
      });
      expect(h.run(scripts.verify).status).not.toBe(0);
    });
  });

  describe("settle phase (Docker destination)", () => {
    it("removes the marker only when it says copied, Docker destination services run, and native source stays held", () => {
      const params: GameMigrateStepParams = { ...NATIVE_TO_DOCKER, phase: "settle" };
      const scripts = gameMigrateHoldScripts(params, "settle");

      // 1. Marker is empty (not "copied") -> refused, marker stays
      h.write(gameMigrateMarkerPath("valheim"), "");
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: true,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const failEmpty = h.run(scripts.apply);
      expect(failEmpty.status).not.toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);

      // 2. Marker says copied, but opscrew-game-agent is not running -> refused, marker stays
      h.write(gameMigrateMarkerPath("valheim"), `${GAME_MIGRATE_MARKER_COPIED}\n`);
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: true,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "exited", ports: "" },
        },
      });
      const failStopped = h.run(scripts.apply);
      expect(failStopped.status).not.toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);

      // 3. Marker says copied AND both services run, BUT native unit is unmasked -> refused, marker stays
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: false,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const failUnmasked = h.run(scripts.apply);
      expect(failUnmasked.status).not.toBe(0);
      expect(failUnmasked.stderr).toMatch(/masked and stopped/i);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);

      // 4. Marker says copied AND both services run, BUT native unit is active -> refused, marker stays
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeMasked: true,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const failActive = h.run(scripts.apply);
      expect(failActive.status).not.toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);

      // 5. Marker says copied, both services run, AND native source is masked & stopped -> succeeds
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: true,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");
      const ok = h.run(scripts.apply);
      expect(ok.status, ok.stderr).toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(false);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
    }, 120_000);
  });

  describe("release phase (FR-9227)", () => {
    it("before any hold (state file has none), only removes the marker and ignores ports held by running source", () => {
      // Simulate `prepare` ran, native source is STILL running and holding ports 2456/udp & 2457/udp
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        gameProcs: ["5501"],
        nativePorts: [
          "udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*",
          "udp UNCONN 0 0 0.0.0.0:2457 0.0.0.0:*",
        ],
      });
      const prepScripts = gameMigrateHoldScripts(
        { ...NATIVE_TO_DOCKER, phase: "prepare" },
        "prepare",
      );
      expect(h.run(prepScripts.apply).status).toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);

      h.clearCalls();
      const relScripts = gameMigrateHoldScripts(
        { ...NATIVE_TO_DOCKER, phase: "release" },
        "release",
      );
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=change");

      const apply = h.run(relScripts.apply);
      expect(apply.status, apply.stderr).toBe(0);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(false);

      // No systemctl or docker calls at all!
      expect(h.calls().filter((c) => c.startsWith("systemctl") || c.startsWith("docker"))).toEqual(
        [],
      );
      expect(h.run(relScripts.verify).status).toBe(0);
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=in-place");
    }, 120_000);

    it("fails closed when state.json is missing or corrupt (never treats as pre-hold)", () => {
      setupStatefulStubs(h);
      const relScripts = gameMigrateHoldScripts(
        { ...NATIVE_TO_DOCKER, phase: "release" },
        "release",
      );
      h.write(gameMigrateMarkerPath("valheim"), "");

      // 1. Missing state.json -> check says change, apply & verify fail closed, marker stays
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=change");
      const missingRes = h.run(relScripts.apply);
      expect(missingRes.status).not.toBe(0);
      expect(missingRes.stderr).toMatch(/missing|corrupt|state file/i);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);
      expect(h.run(relScripts.verify).status).not.toBe(0);

      // 2. Corrupt state.json -> check says change, apply & verify fail closed, marker stays
      h.write(gameMigrateStatePath("valheim", MIGRATION_ID), "{not-valid-json");
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=change");
      const corruptRes = h.run(relScripts.apply);
      expect(corruptRes.status).not.toBe(0);
      expect(corruptRes.stderr).toMatch(/missing|corrupt|state file/i);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);
      expect(h.run(relScripts.verify).status).not.toBe(0);
    }, 120_000);

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)("fails closed when state.json is a symbolic link", () => {
      setupStatefulStubs(h);
      const relScripts = gameMigrateHoldScripts(
        { ...NATIVE_TO_DOCKER, phase: "release" },
        "release",
      );
      h.write(gameMigrateMarkerPath("valheim"), "");
      const decoy = h.native("/tmp/fake-state.json");
      h.write("/tmp/fake-state.json", '{"schemaVersion":1,"events":[]}');
      const stateNative = h.native(gameMigrateStatePath("valheim", MIGRATION_ID));
      mkdirSync(h.native(`/srv/opscrew/game-migrations/valheim/${MIGRATION_ID}`), {
        recursive: true,
      });
      symlinkSync(decoy, stateNative);

      expect(h.run(relScripts.check).stdout.trim()).toBe("state=change");
      const symRes = h.run(relScripts.apply);
      expect(symRes.status).not.toBe(0);
      expect(symRes.stderr).toMatch(/symbolic link|corrupt|state file/i);
      expect(h.exists(gameMigrateMarkerPath("valheim"))).toBe(true);
      expect(h.run(relScripts.verify).status).not.toBe(0);
    });

    it("native -> Docker release stops Docker destination, writes marker, fails while a public port is held, then restores native source + agent", () => {
      h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent unit\n");
      h.write(gameMigrateMarkerPath("valheim"), `${GAME_MIGRATE_MARKER_COPIED}\n`);

      // Seed state.json with a prior `hold` event
      h.write(
        gameMigrateStatePath("valheim", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "valheim",
          environment: "prod",
          fromRuntime: "linuxgsm",
          toRuntime: "docker",
          fromRoot: h.posix("/srv/gamesrv/valheim"),
          toRoot: h.posix("/srv/apps/valheim/game-data/data"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );

      const relScripts = gameMigrateHoldScripts(
        { ...NATIVE_TO_DOCKER, phase: "release" },
        "release",
      );

      // 1. Fails while a rogue listener still holds 2456/udp (after stopping Docker destination)
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeEnabled: false,
        nativeMasked: true,
        agentInstalled: true,
        agentRunning: false,
        agentEnabled: false,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
          db: { state: "running", ports: "" },
        },
        extraListeners: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
      });
      const blocked = h.run(relScripts.apply);
      expect(blocked.status).not.toBe(0);
      expect(blocked.stderr).toMatch(/port/i);
      // Native unit was NOT started while port was held!
      expect(h.read("/state/native.running")).toBe("0");
      // Empty marker was written BEFORE `docker compose -p ... -f ... stop` (Should-fix #8 & Blocker #3)
      const allCalls = h.calls();
      const markerWriteIdx = allCalls.findIndex((c) => c.includes("runuser -u deploy"));
      const dockerStopIdx = allCalls.findIndex((c) =>
        c.includes(
          `docker compose -p valheim -f ${h.posix("/srv/apps/valheim/compose.yaml")} stop app opscrew-game-agent`,
        ),
      );
      expect(markerWriteIdx).toBeGreaterThanOrEqual(0);
      expect(dockerStopIdx).toBeGreaterThan(markerWriteIdx);
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe("");
      expect(h.read("/state/docker.containers")).toContain("db|running|");

      // 2. Clear rogue listener and rerun release -> unmasks, enables and starts native unit + agent
      h.write("/state/extra.listeners", "");
      const ok = h.run(relScripts.apply);
      expect(ok.status, ok.stderr).toBe(0);
      expect(h.read("/state/native.masked")).toBe("0");
      expect(h.read("/state/native.enabled")).toBe("1");
      expect(h.read("/state/native.running")).toBe("1");
      expect(h.read("/state/agent.enabled")).toBe("1");
      expect(h.read("/state/agent.running")).toBe("1");
      expect(h.read(gameMigrateMarkerPath("valheim"))).toBe("");

      expect(h.run(relScripts.verify).status).toBe(0);
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=in-place");
      assertNeverTwoAtOnce(h);
    });

    it("Docker -> native rollback plan runs linuxgsm removal (without purgeData) BEFORE release, then restarts Docker source", () => {
      const releaseParams: GameMigrateStepParams = { ...DOCKER_TO_NATIVE, phase: "release" };
      const plan: HostPlan = planGameMigrateRollback(releaseParams);

      // Step order check: linuxgsm removal (purgeData NOT set) comes BEFORE game-migrate release
      expect(plan.steps.map((s) => s.id)).toEqual(["linuxgsm", "game-migrate"]);
      const removeStep = plan.steps[0];
      expect(removeStep).toBeDefined();
      if (!removeStep) throw new Error("missing linuxgsm removal step");
      expect(removeStep.params.remove).toBe(true);
      expect(removeStep.params.purgeData).toBeUndefined();
      expect(plan.steps[1]?.params.phase).toBe("release");

      // Execute the rollback plan end-to-end in ShellHarness!
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write(gameMigrateMarkerPath("armar"), "");
      h.write("/etc/systemd/system/opscrew-gamesrv-armar.service", "# unit\n");
      h.write(`${linuxGsmHomeDir("armar")}/serverfiles/save.bin`, "keep-me\n");
      h.write("/state/docker.app.ports", "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp");
      h.write(
        gameMigrateStatePath("armar", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: h.posix("/srv/apps/armar/game-data/data"),
          toRoot: h.posix("/srv/gamesrv/armar"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );

      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        gameProcs: ["7001"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:*"],
        dockerContainers: {
          db: { state: "running", ports: "" },
        },
      });

      // If release ran BEFORE linuxgsm removal, it would fail because native still runs & holds 2001/udp!
      const relScripts = gameMigrateHoldScripts(releaseParams, "release");
      const tooEarly = h.run(relScripts.apply);
      expect(tooEarly.status).not.toBe(0);
      expect(h.read("/state/docker.containers")).not.toContain("app|running");

      // Now run step 1 (linuxgsm removal without purgeData) then step 2 (release)
      const rmScripts = linuxGsmStepScripts(removeStep);
      expect(h.run(rmScripts.apply).status).toBe(0);
      expect(h.run(rmScripts.verify).status).toBe(0);
      // Native data MUST stay intact!
      expect(h.read(`${linuxGsmHomeDir("armar")}/serverfiles/save.bin`)).toBe("keep-me\n");

      h.clearCalls();
      expect(h.run(relScripts.apply).status).toBe(0);
      expect(h.run(relScripts.verify).status).toBe(0);
      expect(h.run(relScripts.check).stdout.trim()).toBe("state=in-place");

      // Marker removed, pinned docker compose up -d named ONLY app and opscrew-game-agent
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.calls().filter((c) => c.startsWith("docker compose "))).toEqual([
        `docker compose -p armar -f ${h.posix("/srv/apps/armar/compose.yaml")} up -d app opscrew-game-agent`,
      ]);
      expect(h.read("/state/docker.containers")).toContain("app|running|");
      expect(h.read("/state/docker.containers")).toContain("opscrew-game-agent|running|");
      assertNeverTwoAtOnce(h);
    }, 120_000);

    it("saves Docker compose.yaml at hold and restores it on release after native deploy overwrites compose.yaml with supporting services only (issue #632)", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
          db: { state: "running", ports: "" },
        },
      });

      const holdScripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      const holdRes = h.run(holdScripts.apply);
      expect(holdRes.status, holdRes.stderr).toBe(0);
      expect(h.read(gameMigrateSavedComposePath("armar", MIGRATION_ID))).toBe(SAMPLE_COMPOSE);
      expect(h.run(holdScripts.verify).status).toBe(0);

      // Re-running hold after compose.yaml changes refreshes source-compose.yaml (review finding 5).
      const updatedCompose = `${SAMPLE_COMPOSE}# updated before retry\n`;
      h.write("/srv/apps/armar/compose.yaml", updatedCompose);
      const holdRetry = h.run(holdScripts.apply);
      expect(holdRetry.status, holdRetry.stderr).toBe(0);
      expect(h.read(gameMigrateSavedComposePath("armar", MIGRATION_ID))).toBe(updatedCompose);

      // Native deploy overwrites /srv/apps/armar/compose.yaml with only the supporting db service.
      const nativeSupportingOnlyCompose = `services:
  db:
    image: postgres:16
    restart: unless-stopped
    volumes:
      - db_data:/var/lib/postgresql/data
volumes:
  db_data:
`;
      h.write("/srv/apps/armar/compose.yaml", nativeSupportingOnlyCompose);
      h.write("/state/docker.app.ports", "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp");
      h.clearCalls();

      // Release restores the saved source compose.yaml (the updated copy) and starts the Docker game services cleanly.
      const relScripts = gameMigrateHoldScripts(
        { ...DOCKER_TO_NATIVE, phase: "release" },
        "release",
      );
      const relRes = h.run(relScripts.apply);
      expect(relRes.status, relRes.stderr).toBe(0);
      expect(h.read("/srv/apps/armar/compose.yaml")).toBe(updatedCompose);
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.calls().filter((c) => c.startsWith("docker compose "))).toEqual([
        `docker compose -p armar -f ${h.posix("/srv/apps/armar/compose.yaml")} up -d app opscrew-game-agent`,
      ]);
      expect(h.read("/state/docker.containers")).toContain("app|running|");
      expect(h.read("/state/docker.containers")).toContain("opscrew-game-agent|running|");
      expect(h.read("/state/docker.containers")).toContain("db|running|");
      expect(h.run(relScripts.verify).status).toBe(0);
    }, 120_000);

    it("refuses Docker release with clear instructions when compose.yaml lost game services and no saved copy exists (older attempt, issue #632)", () => {
      h.write("/srv/apps/armar/compose.yaml", "services:\n  db:\n    image: postgres:16\n");
      h.write(gameMigrateMarkerPath("armar"), "");
      h.write(
        gameMigrateStatePath("armar", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: h.posix("/srv/apps/armar/game-data/data"),
          toRoot: h.posix("/srv/gamesrv/armar"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );
      setupStatefulStubs(h, {
        nativeRunning: false,
        dockerContainers: {
          db: { state: "running", ports: "" },
        },
      });
      const relScripts = gameMigrateHoldScripts(
        { ...DOCKER_TO_NATIVE, phase: "release" },
        "release",
      );
      const res = h.run(relScripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/no longer defines Docker source services.*saved copy/i);
      // Marker was kept and docker compose was never called.
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(true);
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([]);
    }, 120_000);

    it("Docker -> native release still checks public ports when opscrew-game-agent runs but app is stopped", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write(gameMigrateMarkerPath("armar"), "");
      h.write(
        gameMigrateStatePath("armar", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: h.posix("/srv/apps/armar/game-data/data"),
          toRoot: h.posix("/srv/gamesrv/armar"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );
      setupStatefulStubs(h, {
        nativeRunning: false,
        dockerContainers: {
          "opscrew-game-agent": { state: "running", ports: "" },
        },
        extraListeners: ["udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:*"],
      });
      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "release" }, "release");
      const res = h.run(scripts.apply);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/port/i);
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([]);
    }, 120_000);

    it("planGameMigrateRollback for native -> Docker has only the game-migrate release step", () => {
      const plan = planGameMigrateRollback({ ...NATIVE_TO_DOCKER, phase: "release" });
      expect(plan.steps.map((s) => s.id)).toEqual(["game-migrate"]);
      expect(plan.steps[0]?.params.phase).toBe("release");
    });
  });

  describe("over a connection that is lost (#671)", () => {
    it("Docker -> native: the hold and the release go on to their end", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const hold = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      expect(h.runLost(hold.apply)).toBe(0);
      expect(h.read("/state/docker.containers")).not.toContain("app|");
      expect(h.run(hold.verify).status).toBe(0);

      h.write("/state/docker.app.ports", "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp");
      const release = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "release" }, "release");
      expect(h.runLost(release.apply)).toBe(0);
      expect(h.read("/state/docker.containers")).toContain("app|running|");
      expect(h.read("/state/docker.containers")).toContain("opscrew-game-agent|running|");
      expect(h.run(release.verify).status).toBe(0);
    }, 120_000);

    it("native -> Docker: the hold and the release go on to their end", () => {
      h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent unit\n");
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        agentInstalled: true,
        agentRunning: true,
        agentEnabled: true,
        gameProcs: ["5501"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
      });
      const hold = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "hold");
      expect(h.runLost(hold.apply)).toBe(0);
      expect(h.read("/state/native.running")).toBe("0");
      expect(h.read("/state/native.masked")).toBe("1");
      expect(h.run(hold.verify).status).toBe(0);

      const release = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "release" }, "release");
      expect(h.runLost(release.apply)).toBe(0);
      expect(h.read("/state/native.running")).toBe("1");
      expect(h.read("/state/agent.running")).toBe("1");
      expect(h.run(release.verify).status).toBe(0);
      assertNeverTwoAtOnce(h);
    }, 120_000);
  });

  describe("interruption and rerun idempotency (Accept bullet 6)", () => {
    it("native hold interrupted mid-systemctl and re-run ends in the exact same state", () => {
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent\n");
      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        agentInstalled: true,
        agentRunning: true,
        agentEnabled: true,
        gameProcs: ["5501"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
        // Inject failure on `systemctl mask` (after stop and disable already ran!)
        failOnCall: { tool: "systemctl", match: "mask", count: 1 },
      });

      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "hold");
      const interrupted = h.run(scripts.apply);
      expect(interrupted.status).not.toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");

      // Rerun completes cleanly and reaches the exact same verified state
      const rerun = h.run(scripts.apply);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
    });

    it("Docker hold interrupted after container removal (before marker write) and re-run ends in the same state", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      setupStatefulStubs(h, {
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2001->2001/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      // Inject failure on runuser (marker write) the first time
      h.stub(
        "runuser",
        `if [ ! -f "$S/runuser.failed.once" ]; then : > "$S/runuser.failed.once"; exit 99; fi
shift 3
exec "$@"`,
        { log: false },
      );

      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "hold" }, "hold");
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");

      const rerun = h.run(scripts.apply);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(h.read(gameMigrateMarkerPath("armar"))).toBe("");
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
    });

    it("native -> Docker release interrupted after starting game unit (before agent start) succeeds on rerun even though game holds its ports", () => {
      h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent\n");
      h.write(
        gameMigrateStatePath("valheim", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "valheim",
          environment: "prod",
          fromRuntime: "linuxgsm",
          toRuntime: "docker",
          fromRoot: h.posix("/srv/gamesrv/valheim"),
          toRoot: h.posix("/srv/apps/valheim/game-data/data"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );

      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeEnabled: false,
        nativeMasked: true,
        agentInstalled: true,
        agentRunning: false,
        agentEnabled: false,
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456->2456/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
        // Fail right when starting the agent unit (game unit is already running and holding 2456/udp!)
        failOnCall: {
          tool: "systemctl",
          match: `start ${nativeAgentPaths("valheim").AGENT_UNIT}`,
          count: 1,
        },
      });

      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "release" }, "release");
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(h.read("/state/native.running")).toBe("1");
      expect(h.read("/state/agent.running")).toBe("0");
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");

      // Rerun completes starting the agent without choking on the running native game's own ports!
      const rerun = h.run(scripts.apply);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
      assertNeverTwoAtOnce(h);
    }, 180_000);

    it("Docker -> native release interrupted after marker removal (before docker compose up -d) completes on rerun", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write(gameMigrateMarkerPath("armar"), "");
      h.write("/state/docker.app.ports", "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp");
      h.write(
        gameMigrateStatePath("armar", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: h.posix("/srv/apps/armar/game-data/data"),
          toRoot: h.posix("/srv/gamesrv/armar"),
          status: "in-progress",
          events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok" }],
        }),
      );
      setupStatefulStubs(h, {
        nativeRunning: false,
        dockerContainers: { db: { state: "running", ports: "" } },
        failOnCall: { tool: "docker", match: "up -d", count: 1 },
      });

      const scripts = gameMigrateHoldScripts({ ...DOCKER_TO_NATIVE, phase: "release" }, "release");
      expect(h.run(scripts.apply).status).not.toBe(0);
      // Marker was removed before `docker compose up -d` failed
      expect(h.exists(gameMigrateMarkerPath("armar"))).toBe(false);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=change");

      // Rerun starts Docker source cleanly and passes verify
      const rerun = h.run(scripts.apply);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
      assertNeverTwoAtOnce(h);
    }, 120_000);

    it("settle interrupted after marker removal (before state.json update) completes idempotently on rerun", () => {
      // Simulate marker already deleted while Docker destination services are running, and no settle:ok event yet
      h.write(
        gameMigrateStatePath("valheim", MIGRATION_ID),
        JSON.stringify({
          schemaVersion: 1,
          id: MIGRATION_ID,
          app: "valheim",
          environment: "prod",
          fromRuntime: "linuxgsm",
          toRuntime: "docker",
          fromRoot: h.posix("/srv/gamesrv/valheim"),
          toRoot: h.posix("/srv/apps/valheim/game-data/data"),
          status: "in-progress",
          events: [{ phase: "settle", at: "2026-12-17T12:05:00Z", outcome: "started" }],
        }),
      );
      setupStatefulStubs(h, {
        nativeRunning: false,
        nativeMasked: true,
        dockerContainers: {
          app: { state: "running", ports: "0.0.0.0:2456-2457->2456-2457/udp" },
          "opscrew-game-agent": { state: "running", ports: "" },
        },
      });
      const scripts = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "settle" }, "settle");
      const rerun = h.run(scripts.apply);
      expect(rerun.status, rerun.stderr).toBe(0);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout.trim()).toBe("state=in-place");
      const st = readParsedState(h, "valheim", MIGRATION_ID);
      expect(st.events.map((e) => `${e.phase}:${e.outcome}`)).toEqual([
        "settle:started",
        "settle:ok",
      ]);
    }, 120_000);
  });

  describe("never two at once and zero secret leakage (Accept bullet 7, SC-9202, SC-9207)", () => {
    it("full native -> Docker cutover + settle never has both runtimes running and leaks no secrets", () => {
      const secret = fakeSecret("generic-password", "hold-secret");
      h.write("/srv/apps/valheim/.env", `SECRET=${secret}\n`);
      h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
      h.write(nativeAgentPaths("valheim").AGENT_UNIT_PATH, "# agent\n");

      setupStatefulStubs(h, {
        nativeRunning: true,
        nativeEnabled: true,
        agentInstalled: true,
        agentRunning: true,
        agentEnabled: true,
        gameProcs: ["5501"],
        nativePorts: ["udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:*"],
      });

      // 1. prepare
      const prep = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "prepare" }, "prepare");
      const prepRes = h.run(prep.apply);
      expect(prepRes.status, prepRes.stderr).toBe(0);

      // 2. hold native
      const hold = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "hold" }, "hold");
      const holdRes = h.run(hold.apply);
      expect(holdRes.status, holdRes.stderr).toBe(0);
      expect(h.run(hold.verify).status).toBe(0);

      // 3. simulate seed-docker writing `copied` and deploy starting Docker destination
      h.write(gameMigrateMarkerPath("valheim"), `${GAME_MIGRATE_MARKER_COPIED}\n`);
      h.write(
        "/state/docker.containers",
        "app|running|0.0.0.0:2456-2457->2456-2457/udp\nopscrew-game-agent|running|\n",
      );

      // 4. settle
      const settle = gameMigrateHoldScripts({ ...NATIVE_TO_DOCKER, phase: "settle" }, "settle");
      const settleRes = h.run(settle.apply);
      expect(settleRes.status, settleRes.stderr).toBe(0);
      expect(h.run(settle.verify).status).toBe(0);

      assertNeverTwoAtOnce(h);
      const stateText = h.read(gameMigrateStatePath("valheim", MIGRATION_ID)) ?? "";
      for (const output of [
        prepRes.stdout,
        prepRes.stderr,
        holdRes.stdout,
        holdRes.stderr,
        settleRes.stdout,
        settleRes.stderr,
        stateText,
      ]) {
        expect(output).not.toContain(secret);
      }
      expect(GAME_MIGRATE_MOVE_MARKER).toBe(".move.waiting");
    });

    it("rollback plan matches planLinuxGsm removal without purgeData, keeping the Docker source's ports in ufw", () => {
      const direct = planLinuxGsm({
        app: "armar",
        enabled: false,
        purgeData: false,
        retainPorts: ["2001/udp", "17777/udp"],
      });
      const rollback = planGameMigrateRollback({ ...DOCKER_TO_NATIVE, phase: "release" });
      expect(rollback.steps[0]).toEqual(direct.steps[0]);
      expect(rollback.schemaVersion).toBe(HOST_PLAN_SCHEMA_VERSION);
    });
  });
});
