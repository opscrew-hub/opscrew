import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dockerArmar, nativeValheim, POSIX_SYMLINKS_SUPPORTED } from "./__fixtures__/game-migrate";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan, HostApplyError } from "./apply";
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
  parseGameMigrateStepParams,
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
import { hostPlanHash } from "./hash";
import {
  LINUXGSM_UNIT_HEADER,
  type LinuxGsmFacts,
  linuxGsmHomeDir,
  linuxGsmStepScripts,
  linuxGsmUnitPath,
  linuxGsmUser,
} from "./linuxgsm";
import { nativeAgentPaths, nativeAgentScripts } from "./native-game-agent";
import { stepScripts } from "./steps";
import { HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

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

const INSPECTED_NATIVE_WITH_AGENT: LinuxGsmFacts = {
  userPresent: true,
  homePresent: true,
  tmuxDirPresent: true,
  serverScriptPresent: true,
  gameFilesPresent: true,
  unitActive: false,
  nativeAgentPresent: true,
};

const INSPECTED_NATIVE_WITHOUT_AGENT: LinuxGsmFacts = {
  userPresent: true,
  homePresent: true,
  tmuxDirPresent: true,
  serverScriptPresent: true,
  gameFilesPresent: true,
  unitActive: false,
  nativeAgentPresent: false,
};

const INSPECTED_NATIVE_ABSENT: LinuxGsmFacts = {
  userPresent: false,
  homePresent: false,
  tmuxDirPresent: false,
  serverScriptPresent: false,
  gameFilesPresent: false,
  unitActive: false,
  nativeAgentPresent: false,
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

/** Wraps a `ShellHarness` as a `RemoteExec` for `applyHostPlan` end-to-end ordering tests. */
function harnessRemote(h: ShellHarness, executedTags: string[]): RemoteExec {
  return {
    host: "203.0.113.10",
    run: async (command) => {
      const inner = command.startsWith("sh -c '")
        ? command.slice("sh -c '".length, -1).replaceAll("'\\''", "'")
        : command;
      const tagMatch = /# opscrew-host: ([^\r\n]+)/.exec(inner);
      const tag = tagMatch?.[1] ?? "unknown";
      executedTags.push(tag);
      if (tag === "privilege") return { exitCode: 0, stdout: "root\n", stderr: "" };
      if (tag === "record.read" || tag === "apps.read") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (tag === "record.write") return { exitCode: 0, stdout: "", stderr: "" };
      const out = h.run(inner);
      return { exitCode: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
    },
  };
}

/** Seeds a verified migration move directory (`source.tar`, `source.tar.sha256`, `manifest.json`, `state.json`). */
function seedMoveDir(
  h: ShellHarness,
  params: Omit<GameMigrateStepParams, "phase">,
  options: {
    status?: GameMigrateStatus;
    archiveContent?: string;
    omitArchive?: boolean;
    stateShaOverride?: string | null;
    shaFileOverride?: string;
    stateOverride?: string;
  } = {},
): string {
  const archiveContent = options.archiveContent ?? "synthetic-uncompressed-tar-bytes\n";
  const realSha = sha256(archiveContent);
  if (!options.omitArchive) {
    h.write(gameMigrateArchivePath(params.app, params.id), archiveContent);
  }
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
  it("renders valid POSIX shell for purge-source, discard, and guardOnly steps with flock, zero awk -v, zero root fallback on deploy targets, and --one-file-system on every rm", () => {
    const cases: Array<{ params: GameMigrateStepParams; phase: GameMigrateEndPhase }> = [
      { params: { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" }, phase: "purge-source" },
      { params: { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" }, phase: "purge-source" },
      {
        params: { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source", guardOnly: true },
        phase: "purge-source",
      },
      { params: { ...DOCKER_TO_NATIVE_BASE, phase: "discard" }, phase: "discard" },
      {
        params: { ...DOCKER_TO_NATIVE_BASE, phase: "discard", guardOnly: true },
        phase: "discard",
      },
      { params: { ...NATIVE_TO_DOCKER_BASE, phase: "discard" }, phase: "discard" },
    ];

    for (const { params, phase } of cases) {
      const scripts = gameMigrateStepScripts(stepFor(params));
      const suffix = params.guardOnly ? `${phase}.guard` : phase;
      expect(scripts.check).toContain(`# opscrew-host: game-migrate.${suffix}.check`);
      expect(scripts.apply).toContain(`# opscrew-host: game-migrate.${suffix}.apply`);
      expect(scripts.verify).toContain(`# opscrew-host: game-migrate.${suffix}.verify`);

      // Inlined flock helper in every mutating apply script (non-guard + purge-source guard)
      if (!params.guardOnly || phase === "purge-source") {
        expect(scripts.apply).toContain("acquire_move_lock");
        expect(scripts.apply).toContain("flock -n 9");
      }

      // The purge's guard goes on to its end when the connection is lost (#671)
      if (params.guardOnly && phase === "purge-source") {
        expect(scripts.apply).toContain("roll_back() (");
      }

      // Zero `awk -v` anywhere
      expect(scripts.check).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.apply).not.toMatch(/\bawk\s+-v\b/);
      expect(scripts.verify).not.toMatch(/\bawk\s+-v\b/);

      // Check & verify NEVER run `rm`; guardOnly NEVER runs `rm`; every file `rm` in apply uses `rm -rf --one-file-system --`
      for (const [kind, text] of [
        ["check", scripts.check],
        ["verify", scripts.verify],
      ] as const) {
        const rmLines = text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => !l.startsWith("#") && /\brm\b/.test(l));
        expect(rmLines, `${suffix}.${kind} must never run rm`).toEqual([]);
      }
      const applyRmLines = scripts.apply
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => !l.startsWith("#") && /\brm\b/.test(l));
      if (params.guardOnly) {
        expect(applyRmLines, `${suffix}.apply must delete nothing`).toEqual([]);
      } else {
        expect(applyRmLines.length).toBeGreaterThan(0);
        for (const line of applyRmLines) {
          if (/\bdocker\b.*\brm\b/.test(line)) continue;
          expect(line).toContain("rm -rf --one-file-system --");
        }
        // `safe_rm_deploy_target` must NEVER fall back to root `rm -rf` on deploy-writable trees (Finding #3)
        expect(scripts.apply).not.toContain('_sr_t_uid="0"');
        expect(scripts.apply).not.toContain('if [ "$_sr_t_uid" = "0" ]');
      }

      // Every `docker compose` call must pin `-p "$APP" -f "$COMPOSE_FILE"`
      for (const line of scripts.apply.split("\n")) {
        if (line.includes("docker compose")) {
          expect(line).toContain('docker compose -p "$APP" -f "$COMPOSE_FILE"');
        }
      }

      // `all_target_containers_running` must guard against empty DOCKER_SERVICES (Finding #10)
      expect(scripts.check).toContain('[ -n "$DOCKER_SERVICES" ] || return 1');
      expect(scripts.check).toContain('if (count == 0) { print "__empty__"; exit }');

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

  it("validates optional dockerBackupDir strictly and refuses it on native sources (Finding #8)", () => {
    expect(() =>
      gameMigrateEndScripts(
        { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source", dockerBackupDir: "worlds/prod" },
        "purge-source",
      ),
    ).not.toThrow();

    // Native source (`fromRuntime: "linuxgsm"`) MUST reject dockerBackupDir instead of ignoring it
    expect(() =>
      gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source", dockerBackupDir: "worlds" },
        "purge-source",
      ),
    ).toThrow(/dockerBackupDir.*docker|fromRuntime/i);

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

    // guardOnly is only valid for purge-source and discard
    expect(() =>
      gameMigrateStepScripts(stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "hold", guardOnly: true })),
    ).toThrow(/guardOnly/i);
  });

  it("keeps pre-T9208 GameMigrateStepParams host plan hash byte-identical when dockerBackupDir and guardOnly are absent (Finding #11)", () => {
    const preT9208Params = {
      app: "armar",
      environment: "prod",
      id: MIGRATION_ID,
      phase: "hold" as const,
      fromRuntime: "docker" as const,
      toRuntime: "linuxgsm" as const,
      fromRoot: "/srv/apps/armar/game-data/data",
      toRoot: "/srv/gamesrv/armar",
      serverScript: "armarserver",
      dockerImageDigest: DIGEST,
      dockerServices: "app opscrew-game-agent",
      carried: "serverfiles config-lgsm .steam",
      publicPorts: "2001/udp 17777/udp",
    };
    const parsed = parseGameMigrateStepParams(preT9208Params);
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(preT9208Params).sort());
    expect("dockerBackupDir" in parsed).toBe(false);
    expect("guardOnly" in parsed).toBe(false);

    const plan: HostPlan = {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: "armar",
      findings: [],
      steps: [
        {
          id: "game-migrate",
          scope: "app",
          state: "change",
          title: "Hold Docker game server",
          params: parsed,
        },
      ],
    };
    const expectedHash = hostPlanHash({
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: "armar",
      findings: [],
      steps: [
        {
          id: "game-migrate",
          scope: "app",
          state: "change",
          title: "Hold Docker game server",
          params: preT9208Params,
        },
      ],
    });
    expect(hostPlanHash(plan)).toBe(expectedHash);
    expect(hostPlanHash(plan)).toBe(
      "cdedb7e898de25683e25e2f5b78edd369fa1ef3311b1df6d385d1b414eda9522",
    );
  });

  it("enforces deleteData: true (allowDestroy gating) in stepScripts and applyHostPlan for purge-source and discard (Finding #6)", async () => {
    for (const step of [
      stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" }),
      stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "purge-source", guardOnly: true }),
      stepFor({ ...NATIVE_TO_DOCKER_BASE, phase: "discard" }),
      stepFor({ ...DOCKER_TO_NATIVE_BASE, phase: "discard", guardOnly: true }),
    ]) {
      const planWithoutDeleteData: HostPlan = {
        schemaVersion: HOST_PLAN_SCHEMA_VERSION,
        purpose: "setup",
        app: String(step.params.app),
        findings: [],
        steps: [step],
      };
      const planWithDeleteData: HostPlan = { ...planWithoutDeleteData, deleteData: true };
      // `plan.deleteData` is bound into `hostPlanHash` via `canonicalJson(plan)`.
      expect(hostPlanHash(planWithDeleteData)).not.toBe(hostPlanHash(planWithoutDeleteData));
      expect(() => stepScripts(planWithoutDeleteData, step)).toThrow(/deleteData/);
      expect(() => stepScripts(planWithDeleteData, step)).not.toThrow();

      // applyHostPlan also refuses before touching remote when deleteData is not true
      let remoteCalled = false;
      await expect(
        applyHostPlan(
          {
            host: "203.0.113.10",
            run: async () => {
              remoteCalled = true;
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
          planWithoutDeleteData,
          {
            approvedHash: hostPlanHash(planWithoutDeleteData),
            command: "opscrew game migrate --finish",
            verifyLogin: async () => true,
          },
        ),
      ).rejects.toThrow(/deleteData/);
      expect(remoteCalled).toBe(false);
    }
  });

  it("builds planGameMigrateFinish with guard step first, deleteData: true, and requires currentLinuxGsm for native sources (Findings #1, #5, #6)", () => {
    // Native source without currentLinuxGsm -> refuses (never fabricates host facts)
    expect(() =>
      planGameMigrateFinish({ ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" }),
    ).toThrow(/currentLinuxGsm/i);

    // Native source with agent installed: guard -> game-agent (keepBounds) -> linuxgsm (purgeData) -> purge-source
    const nativeFinishWithAgent = planGameMigrateFinish(
      { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
      { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
    );
    expect(nativeFinishWithAgent.deleteData).toBe(true);
    expect(nativeFinishWithAgent.steps.map((s) => s.id)).toEqual([
      "game-migrate",
      "game-agent",
      "linuxgsm",
      "game-migrate",
    ]);
    expect(nativeFinishWithAgent.steps[0]?.params).toMatchObject({
      app: "valheim",
      id: MIGRATION_ID,
      phase: "purge-source",
      guardOnly: true,
    });
    expect(nativeFinishWithAgent.steps[1]?.params).toEqual({
      native: true,
      app: "valheim",
      remove: true,
      keepBounds: true,
    });
    // The Docker destination publishes the same ports: ufw keeps their rules (094).
    expect(nativeFinishWithAgent.steps[2]?.params).toEqual({
      app: "valheim",
      remove: true,
      purgeData: true,
      retainPorts: "2456/udp 2457/udp",
    });
    expect(nativeFinishWithAgent.steps[3]?.params).toMatchObject({
      app: "valheim",
      id: MIGRATION_ID,
      phase: "purge-source",
    });
    expect(nativeFinishWithAgent.steps[3]?.params.guardOnly).toBeUndefined();

    // Native source without agent installed: omits game-agent removal cleanly
    const nativeFinishNoAgent = planGameMigrateFinish(
      { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
      { currentLinuxGsm: INSPECTED_NATIVE_WITHOUT_AGENT },
    );
    expect(nativeFinishNoAgent.steps.map((s) => s.id)).toEqual([
      "game-migrate",
      "linuxgsm",
      "game-migrate",
    ]);

    // Native source with everything already removed: omits BOTH guard and native removal steps
    const nativeFinishAlreadyGone = planGameMigrateFinish(
      { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
      { currentLinuxGsm: INSPECTED_NATIVE_ABSENT },
    );
    expect(nativeFinishAlreadyGone.deleteData).toBe(true);
    expect(nativeFinishAlreadyGone.steps.map((s) => s.id)).toEqual(["game-migrate"]);
    expect(nativeFinishAlreadyGone.steps[0]?.params.guardOnly).toBeUndefined();

    // Docker source -> native destination
    const dockerFinish = planGameMigrateFinish({
      ...DOCKER_TO_NATIVE_BASE,
      phase: "purge-source",
    });
    expect(dockerFinish.deleteData).toBe(true);
    expect(dockerFinish.steps.map((s) => s.id)).toEqual(["game-migrate"]);
    expect(dockerFinish.steps[0]?.params).toMatchObject({
      app: "armar",
      id: MIGRATION_ID,
      phase: "purge-source",
      dockerBackupDir: "worlds",
    });
  });

  it("builds planGameMigrateDiscard with guard step first, deleteData: true, and requires currentLinuxGsm for native destinations (Findings #2, #5, #6)", () => {
    // Native destination without currentLinuxGsm -> refuses
    expect(() => planGameMigrateDiscard({ ...DOCKER_TO_NATIVE_BASE, phase: "discard" })).toThrow(
      /currentLinuxGsm/i,
    );

    // Native destination without native agent: guard -> linuxgsm (purgeData) -> discard
    const nativeDiscard = planGameMigrateDiscard(
      { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
      { currentLinuxGsm: INSPECTED_NATIVE_WITHOUT_AGENT },
    );
    expect(nativeDiscard.deleteData).toBe(true);
    expect(nativeDiscard.steps.map((s) => s.id)).toEqual([
      "game-migrate",
      "linuxgsm",
      "game-migrate",
    ]);
    expect(nativeDiscard.steps[0]?.params).toMatchObject({
      app: "armar",
      id: MIGRATION_ID,
      phase: "discard",
      guardOnly: true,
    });
    // The Docker source, running again, publishes the same ports: ufw keeps their rules (094).
    expect(nativeDiscard.steps[1]?.params).toEqual({
      app: "armar",
      remove: true,
      purgeData: true,
      retainPorts: "2001/udp 17777/udp",
    });
    expect(nativeDiscard.steps[2]?.params).toMatchObject({
      app: "armar",
      id: MIGRATION_ID,
      phase: "discard",
    });
    expect(nativeDiscard.steps[2]?.params.guardOnly).toBeUndefined();

    // Native destination with native agent present: guard -> game-agent (keepBounds) -> linuxgsm -> discard
    const nativeDiscardWithAgent = planGameMigrateDiscard(
      { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
      { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
    );
    expect(nativeDiscardWithAgent.deleteData).toBe(true);
    expect(nativeDiscardWithAgent.steps.map((s) => s.id)).toEqual([
      "game-migrate",
      "game-agent",
      "linuxgsm",
      "game-migrate",
    ]);
    expect(nativeDiscardWithAgent.steps[1]?.params).toEqual({
      native: true,
      app: "armar",
      remove: true,
      keepBounds: true,
    });

    // Native destination with everything already removed: omits BOTH guard and native removal steps
    const nativeDiscardAlreadyGone = planGameMigrateDiscard(
      { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
      { currentLinuxGsm: INSPECTED_NATIVE_ABSENT },
    );
    expect(nativeDiscardAlreadyGone.deleteData).toBe(true);
    expect(nativeDiscardAlreadyGone.steps.map((s) => s.id)).toEqual(["game-migrate"]);
    expect(nativeDiscardAlreadyGone.steps[0]?.params.guardOnly).toBeUndefined();

    // Docker destination (native -> Docker)
    const dockerDiscard = planGameMigrateDiscard({
      ...NATIVE_TO_DOCKER_BASE,
      phase: "discard",
    });
    expect(dockerDiscard.deleteData).toBe(true);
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

  describe("purge-source refusals (Accept 1, SC-9209, Finding #4)", () => {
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

    it.each(["in-progress", "finished", "aborted", "rolled-back"] as const)(
      'refuses purge-source when state.json status is "%s" (allowlist only permits cut-over and purging, Finding #4)',
      (badStatus) => {
        seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status: badStatus });
        setupEndHarness(h, {
          dockerContainers: {
            app: { state: "running" },
            "opscrew-game-agent": { state: "running" },
          },
        });
        const scripts = gameMigrateEndScripts(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          "purge-source",
        );
        const check = h.run(scripts.check);
        expect(check.status).not.toBe(0);
        expect(check.stderr).toMatch(/cut-over|purging/i);

        const apply = h.run(scripts.apply);
        expect(apply.status).not.toBe(0);
        expect(recordedRmCalls(h)).toEqual([]);
      },
    );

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

  describe("purge-source Docker source (dockerArmar fixture, Accept 2, 5, 6, Findings #3, #7)", () => {
    it("removes held recreated containers (leaving db), exact Docker source folders, marker, and move folder, leaks zero secrets, and is idempotent", () => {
      const secret = fakeSecret("generic-password", "purge-docker-armar");
      const tree = dockerArmar({
        dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot),
        password: secret,
        plantPasswordEverywhere: true,
      });
      try {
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

        const check1 = h.run(scripts.check);
        expect(check1.status, check1.stderr).toBe(0);
        expect(check1.stdout.trim()).toBe("state=change");

        const apply = h.run(scripts.apply);
        expect(apply.status, apply.stderr).toBe(0);

        const composeCalls = h.calls().filter((c) => c.startsWith("docker compose "));
        expect(composeCalls).toEqual([
          `docker compose -p armar -f ${h.posix("/srv/apps/armar/compose.yaml")} rm --stop --force app opscrew-game-agent`,
        ]);
        expect(h.read("/state/docker.containers")).toContain("c-db|db|running|");
        expect(h.read("/state/docker.containers")).not.toContain("|app|");
        expect(h.read("/state/docker.containers")).not.toContain("|opscrew-game-agent|");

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
        expect(h.read("/state/runuser.log")).toContain("runuser:deploy");

        expect(h.exists("/srv/apps/armar/game-data/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-backups/worlds")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-control/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/game-config-recovery/data")).toBe(false);
        expect(h.exists("/srv/apps/armar/.move.waiting")).toBe(false);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(false);

        expect(h.exists("/srv/apps/armar/compose.yaml")).toBe(true);
        expect(h.exists("/srv/apps/armar/.env")).toBe(true);
        expect(h.exists("/srv/apps/armar/game-agent.audit.jsonl")).toBe(true);
        expect(h.exists("/srv/apps/armar/game-backups/other/keep.tar.gz")).toBe(true);
        expect(h.exists("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer")).toBe(true);
        expect(h.exists(`${gameMigrateDir("armar", OTHER_MIGRATION_ID)}/state.json`)).toBe(true);

        const verify = h.run(scripts.verify);
        expect(verify.status, verify.stderr).toBe(0);

        const check2 = h.run(scripts.check);
        expect(check2.status, check2.stderr).toBe(0);
        expect(check2.stdout.trim()).toBe("state=in-place");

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

    it("fails closed with operator guidance when deploy cannot delete a target (no root rm fallback, Finding #3)", () => {
      const tree = dockerArmar({ dir: h.native(DOCKER_TO_NATIVE_BASE.fromRoot) });
      try {
        seedMoveDir(h, DOCKER_TO_NATIVE_BASE);
        setupEndHarness(h, { nativeRunning: true });
        // Simulate `runuser -u deploy` failing with permission denied (e.g. Docker-created root-owned dir)
        h.stub("runuser", "echo 'rm: cannot remove: Permission denied' >&2; exit 1", {
          log: true,
        });

        const scripts = gameMigrateEndScripts(
          { ...DOCKER_TO_NATIVE_BASE, phase: "purge-source" },
          "purge-source",
        );
        const apply = h.run(scripts.apply);
        expect(apply.status).not.toBe(0);
        expect(apply.stderr).toMatch(/Could not delete.*as deploy/i);
        // Root must NOT fall back to `rm -rf` on deploy-writable trees!
        expect(recordedRmCalls(h)).toEqual([]);
        expect(h.exists(DOCKER_TO_NATIVE_BASE.fromRoot)).toBe(true);
      } finally {
        tree.dispose();
      }
    });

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

    it("recovers cleanly on rerun after a partial purge where status is already purging and source.tar was already unlinked (Finding #7)", () => {
      h.write(`${gameMigrateDockerControlDir("armar", "data")}/update-request`, "1\n");
      h.write(gameMigrateMarkerPath("armar"), "");
      seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { status: "purging", omitArchive: true });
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

      // Contrast: while status is still `cut-over`, a missing archive MUST still refuse!
      const h2 = new ShellHarness();
      try {
        h2.write(gameMigrateMarkerPath("armar"), "");
        seedMoveDir(h2, DOCKER_TO_NATIVE_BASE, { status: "cut-over", omitArchive: true });
        setupEndHarness(h2, { nativeRunning: true });
        expect(h2.run(scripts.check).status).not.toBe(0);
        expect(h2.run(scripts.apply).status).not.toBe(0);
        expect(recordedRmCalls(h2)).toEqual([]);
      } finally {
        h2.dispose();
      }
    });
  });

  describe("purge-source Native source (nativeValheim fixture, Accept 3, 5, 6, Finding #1)", () => {
    it("aborts at the Step 0 guard via applyHostPlan BEFORE linuxgsm/agent removal when archive SHA-256 differs or Docker destination is stopped (Finding #1)", async () => {
      const tree = nativeValheim({ dir: h.native(NATIVE_TO_DOCKER_BASE.fromRoot), app: "valheim" });
      try {
        const agent = nativeAgentPaths("valheim");
        h.write(agent.AGENT_UNIT_PATH, `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
        h.write(agent.AGENT_JS, "// native agent\n");
        h.write(agent.AGENT_BOUNDS, '{"schemaVersion":1}\n');
        h.write(linuxGsmUnitPath("valheim"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
        seedMoveDir(h, NATIVE_TO_DOCKER_BASE, {
          archiveContent: "tampered-archive\n",
          stateShaOverride: sha256("real-archive\n"),
          shaFileOverride: sha256("real-archive\n"),
        });

        setupEndHarness(h, {
          nativeRunning: false,
          users: ["root", "deploy", linuxGsmUser("valheim")],
          dockerContainers: {
            app: { state: "running" },
            "opscrew-game-agent": { state: "running" },
          },
        });

        const plan = planGameMigrateFinish(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
        );
        const tags: string[] = [];
        await expect(
          applyHostPlan(harnessRemote(h, tags), plan, {
            approvedHash: hostPlanHash(plan),
            command: "opscrew game migrate --finish",
            verifyLogin: async () => true,
          }),
        ).rejects.toBeInstanceOf(HostApplyError);

        // Guard failed at step 0: neither native-agent nor linuxgsm EVER ran!
        expect(tags).toContain("game-migrate.purge-source.guard.check");
        expect(tags.some((t) => t.startsWith("native-agent."))).toBe(false);
        expect(tags.some((t) => t.startsWith("linuxgsm."))).toBe(false);
        expect(recordedRmCalls(h)).toEqual([]);
        expect(h.exists(linuxGsmHomeDir("valheim"))).toBe(true);
        expect(h.exists(agent.AGENT_UNIT_PATH)).toBe(true);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("executes the full finish plan in order via applyHostPlan (guard -> native agent keeping bounds -> linuxgsm purgeData -> purge-source), preserving destination bounds and data", async () => {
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
        // Stub find so linuxgsm.remove.apply does not crawl host /tmp
        h.stub("find", "exit 0", { log: false });

        const plan = planGameMigrateFinish(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
        );

        const tags: string[] = [];
        const result = await applyHostPlan(harnessRemote(h, tags), plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew game migrate --finish",
          verifyLogin: async () => true,
        });

        expect(result.applied).toEqual(["game-migrate", "game-agent", "linuxgsm", "game-migrate"]);
        expect(tags.indexOf("game-migrate.purge-source.guard.apply")).toBeLessThan(
          tags.indexOf("native-agent.remove.apply"),
        );
        expect(tags.indexOf("native-agent.remove.apply")).toBeLessThan(
          tags.indexOf("linuxgsm.remove.apply"),
        );
        expect(tags.indexOf("linuxgsm.remove.apply")).toBeLessThan(
          tags.indexOf("game-migrate.purge-source.apply"),
        );

        // Bounds manifest MUST STAY for the Docker destination's agent!
        expect(h.read(gameAgentHostBoundsPath("valheim"))).toBe(boundsContent);
        expect(h.exists(agent.AGENT_UNIT_PATH)).toBe(false);
        expect(h.exists(agent.AGENT_JS)).toBe(false);
        expect(h.exists(linuxGsmHomeDir("valheim"))).toBe(false);
        expect(h.read("/state/users")).not.toContain(linuxGsmUser("valheim"));
        expect(h.exists(gameMigrateDir("valheim", MIGRATION_ID))).toBe(false);
        expect(h.exists("/srv/apps/valheim/game-data/data/serverfiles/valheim_server.x86_64")).toBe(
          true,
        );

        const rmCalls = recordedRmCalls(h);
        expect(rmCalls).toContainEqual({
          flags: "-rf --one-file-system",
          path: `/srv/opscrew/game-migrations/valheim/${MIGRATION_ID}`,
        });
        expect(rmCalls.map((r) => r.path)).not.toContain(agent.AGENT_BOUNDS);

        // Guard-only step MUST fail closed when `$MOVE_DIR` is missing (never short-circuit)
        const guardScripts = gameMigrateStepScripts(plan.steps[0] as HostStep);
        const purgeScripts = gameMigrateStepScripts(plan.steps[3] as HostStep);
        expect(h.run(guardScripts.check).status).not.toBe(0);
        expect(h.run(guardScripts.apply).status).not.toBe(0);
        // Final purge-source step itself reports state=in-place after finish
        expect(h.run(purgeScripts.check).stdout.trim()).toBe("state=in-place");

        // Rebuilding the finish plan with the now-absent native install omits guard + linuxgsm
        // and runs idempotently as a no-op via applyHostPlan.
        const rerunPlan = planGameMigrateFinish(
          { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
          { currentLinuxGsm: INSPECTED_NATIVE_ABSENT },
        );
        expect(rerunPlan.steps.map((s) => s.id)).toEqual(["game-migrate"]);
        const rerunTags: string[] = [];
        const rerunResult = await applyHostPlan(harnessRemote(h, rerunTags), rerunPlan, {
          approvedHash: hostPlanHash(rerunPlan),
          command: "opscrew game migrate --finish",
          verifyLogin: async () => true,
        });
        expect(rerunResult.applied).toEqual([]);
        expect(rerunResult.skipped).toEqual(["game-migrate"]);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses guardOnly purge-source when $MOVE_DIR is missing in both check and apply, halting planGameMigrateFinish BEFORE linuxgsm runs (Round 2 Blocking A)", async () => {
      const agent = nativeAgentPaths("valheim");
      h.write(agent.AGENT_UNIT_PATH, `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
      h.write(agent.AGENT_JS, "// native agent\n");
      h.write(linuxGsmUnitPath("valheim"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
      h.write(`${linuxGsmHomeDir("valheim")}/serverfiles/valheim_server.x86_64`, "live-native\n");
      // Intentionally do NOT create $MOVE_DIR (e.g., wrong migration id or manually deleted).
      setupEndHarness(h, {
        nativeRunning: false,
        users: ["root", "deploy", linuxGsmUser("valheim")],
        dockerContainers: {
          app: { state: "running" },
          "opscrew-game-agent": { state: "running" },
        },
      });

      const guardScripts = gameMigrateEndScripts(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source", guardOnly: true },
        "purge-source",
      );
      const guardCheck = h.run(guardScripts.check);
      expect(guardCheck.status).not.toBe(0);
      expect(guardCheck.stdout).not.toContain("state=in-place");
      expect(guardCheck.stderr).toMatch(/missing/i);

      const guardApply = h.run(guardScripts.apply);
      expect(guardApply.status).not.toBe(0);
      expect(guardApply.stderr).toMatch(/missing/i);

      const plan = planGameMigrateFinish(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
        { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
      );
      const tags: string[] = [];
      let thrown: unknown;
      try {
        await applyHostPlan(harnessRemote(h, tags), plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew game migrate --finish",
          verifyLogin: async () => true,
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HostApplyError);
      expect((thrown as HostApplyError).applied).toEqual([]);
      expect(tags).toContain("game-migrate.purge-source.guard.check");
      expect(tags.some((t) => t.startsWith("native-agent."))).toBe(false);
      expect(tags.some((t) => t.startsWith("linuxgsm."))).toBe(false);
      expect(recordedRmCalls(h)).toEqual([]);
      expect(h.exists(`${linuxGsmHomeDir("valheim")}/serverfiles/valheim_server.x86_64`)).toBe(
        true,
      );
      expect(h.exists(agent.AGENT_UNIT_PATH)).toBe(true);
    }, 120_000);

    it("halts applyHostPlan when guard.apply fails after guard.check passed, executing zero native-agent or linuxgsm commands (Round 2 Important C)", async () => {
      const agent = nativeAgentPaths("valheim");
      h.write(agent.AGENT_UNIT_PATH, `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
      h.write(agent.AGENT_JS, "// native agent\n");
      h.write(linuxGsmUnitPath("valheim"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
      h.write(`${linuxGsmHomeDir("valheim")}/serverfiles/valheim_server.x86_64`, "live-native\n");
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status: "cut-over" });
      setupEndHarness(h, {
        nativeRunning: false,
        users: ["root", "deploy", linuxGsmUser("valheim")],
        dockerContainers: {
          app: { state: "running" },
          "opscrew-game-agent": { state: "running" },
        },
      });

      const plan = planGameMigrateFinish(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
        { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
      );
      const tags: string[] = [];
      const baseRemote = harnessRemote(h, tags);
      // Tamper with source.tar right after guard.check returns state=change, before guard.apply runs.
      const tamperingRemote: RemoteExec = {
        host: baseRemote.host,
        run: async (command, opts) => {
          if (command.includes("# opscrew-host: game-migrate.purge-source.guard.apply")) {
            h.write(gameMigrateArchivePath("valheim", MIGRATION_ID), "tampered-after-check\n");
          }
          return baseRemote.run(command, opts);
        },
      };

      let thrown: unknown;
      try {
        await applyHostPlan(tamperingRemote, plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew game migrate --finish",
          verifyLogin: async () => true,
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HostApplyError);
      expect((thrown as HostApplyError).applied).toEqual([]);
      expect(tags).toContain("game-migrate.purge-source.guard.check");
      expect(tags).toContain("game-migrate.purge-source.guard.apply");
      expect(tags.some((t) => t.startsWith("native-agent."))).toBe(false);
      expect(tags.some((t) => t.startsWith("linuxgsm."))).toBe(false);
      expect(recordedRmCalls(h)).toEqual([]);
      expect(h.exists(`${linuxGsmHomeDir("valheim")}/serverfiles/valheim_server.x86_64`)).toBe(
        true,
      );
    }, 120_000);

    it("refuses purging state in all non-end phases (prepare, hold, settle, release, backup, seed-docker) with zero state changes (Round 2 Important B)", () => {
      h.write("/srv/apps/armar/compose.yaml", SAMPLE_COMPOSE);
      h.write("/srv/apps/armar/game-data/data/serverfiles/game.bin", "data\n");
      h.write("/srv/apps/valheim/compose.yaml", SAMPLE_COMPOSE);
      h.write("/srv/apps/valheim/game-data/data/serverfiles/game.bin", "data\n");
      h.write("/srv/gamesrv/valheim/serverfiles/game.bin", "native\n");
      h.write(gameMigrateMarkerPath("valheim"), "copied\n");
      seedMoveDir(h, DOCKER_TO_NATIVE_BASE, { status: "purging" });
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, { status: "purging" });
      setupEndHarness(h, {
        nativeRunning: false,
        users: ["root", "deploy", linuxGsmUser("valheim"), linuxGsmUser("armar")],
        dockerContainers: {
          app: { state: "running" },
          "opscrew-game-agent": { state: "running" },
        },
      });

      const cases: Array<{ label: string; params: GameMigrateStepParams }> = [
        {
          label: "prepare (docker->native)",
          params: { ...DOCKER_TO_NATIVE_BASE, phase: "prepare" },
        },
        { label: "hold (docker source)", params: { ...DOCKER_TO_NATIVE_BASE, phase: "hold" } },
        { label: "hold (native source)", params: { ...NATIVE_TO_DOCKER_BASE, phase: "hold" } },
        { label: "settle (native->docker)", params: { ...NATIVE_TO_DOCKER_BASE, phase: "settle" } },
        {
          label: "release (docker source)",
          params: { ...DOCKER_TO_NATIVE_BASE, phase: "release" },
        },
        {
          label: "release (native source)",
          params: { ...NATIVE_TO_DOCKER_BASE, phase: "release" },
        },
        { label: "backup (docker->native)", params: { ...DOCKER_TO_NATIVE_BASE, phase: "backup" } },
        {
          label: "seed-docker (native->docker)",
          params: { ...NATIVE_TO_DOCKER_BASE, phase: "seed-docker" },
        },
      ];

      for (const { label, params } of cases) {
        const scripts = gameMigrateStepScripts(stepFor(params));
        const res = h.run(scripts.apply);
        expect(res.status, `${label} must refuse status=purging`).not.toBe(0);
        expect(res.stderr, `${label} stderr`).toMatch(/purging|in-progress/i);
      }

      // Neither state.json was modified from status "purging"
      expect(JSON.parse(h.read(gameMigrateStatePath("armar", MIGRATION_ID)) ?? "").status).toBe(
        "purging",
      );
      expect(JSON.parse(h.read(gameMigrateStatePath("valheim", MIGRATION_ID)) ?? "").status).toBe(
        "purging",
      );
      expect(recordedRmCalls(h)).toEqual([]);
    }, 120_000);
  });

  describe("discard phase (Accept 4, 5, 6, SC-9209, Finding #2)", () => {
    it.each(["in-progress", "cut-over", "purging", "finished"] as const)(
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

      h.write("/srv/apps/valheim/game-data/data/serverfiles/save.bin", "copy\n");
      seedMoveDir(h, NATIVE_TO_DOCKER_BASE, {
        stateOverride: '{"status":"aborted", broken',
      });
      setupEndHarness(h);
      expect(h.run(scripts.check).status).not.toBe(0);
      expect(h.run(scripts.apply).status).not.toBe(0);
      expect(recordedRmCalls(h)).toEqual([]);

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

          const removed = recordedRmCalls(h);
          expect(removed.map((r) => r.path)).toEqual([
            "/srv/apps/valheim/game-data/data",
            `/srv/opscrew/game-migrations/valheim/${MIGRATION_ID}`,
          ]);
          for (const r of removed) {
            expect(r.flags).toContain("--one-file-system");
          }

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

    it("aborts planGameMigrateDiscard at Step 0 guard via applyHostPlan BEFORE linuxgsm runs when state is not aborted/rolled-back or native unit is running (Finding #2)", async () => {
      for (const scenario of [
        { name: "in-progress state", status: "in-progress" as const, nativeRunning: false },
        { name: "running native destination", status: "aborted" as const, nativeRunning: true },
      ]) {
        const harness = new ShellHarness();
        try {
          harness.write("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer", "live-native\n");
          harness.write(linuxGsmUnitPath("armar"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
          seedMoveDir(harness, DOCKER_TO_NATIVE_BASE, { status: scenario.status });
          setupEndHarness(harness, {
            nativeRunning: scenario.nativeRunning,
            users: ["root", "deploy", linuxGsmUser("armar")],
          });

          const plan = planGameMigrateDiscard(
            { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
            { currentLinuxGsm: INSPECTED_NATIVE_WITHOUT_AGENT },
          );
          const tags: string[] = [];
          await expect(
            applyHostPlan(harnessRemote(harness, tags), plan, {
              approvedHash: hostPlanHash(plan),
              command: "opscrew game migrate --discard",
              verifyLogin: async () => true,
            }),
          ).rejects.toBeInstanceOf(HostApplyError);

          expect(tags, scenario.name).toContain("game-migrate.discard.guard.check");
          expect(
            tags.some((t) => t.startsWith("linuxgsm.")),
            scenario.name,
          ).toBe(false);
          expect(recordedRmCalls(harness), scenario.name).toEqual([]);
          expect(harness.exists("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer")).toBe(true);
          if (scenario.nativeRunning) {
            expect(harness.read("/state/native.running")).toBe("1");
          }
        } finally {
          harness.dispose();
        }
      }
    }, 120_000);

    it("executes planGameMigrateDiscard for a native destination via applyHostPlan (guard -> linuxgsm purgeData -> discard), keeping Docker source and bounds intact", async () => {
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
        h.stub("find", "exit 0", { log: false });

        const plan = planGameMigrateDiscard(
          { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
          { currentLinuxGsm: INSPECTED_NATIVE_WITHOUT_AGENT },
        );
        expect(plan.steps.map((s) => s.id)).toEqual(["game-migrate", "linuxgsm", "game-migrate"]);

        const tags: string[] = [];
        const result = await applyHostPlan(harnessRemote(h, tags), plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew game migrate --discard",
          verifyLogin: async () => true,
        });

        expect(result.skipped).toContain("game-migrate");
        expect(result.applied).toEqual(["linuxgsm", "game-migrate"]);
        expect(tags.indexOf("game-migrate.discard.guard.check")).toBeLessThan(
          tags.indexOf("linuxgsm.remove.apply"),
        );
        expect(tags.indexOf("linuxgsm.remove.apply")).toBeLessThan(
          tags.indexOf("game-migrate.discard.apply"),
        );

        expect(h.exists("/srv/gamesrv/armar")).toBe(false);
        expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(false);
        expect(h.exists("/srv/apps/armar/game-data/data/serverfiles/ArmaReforgerServer")).toBe(
          true,
        );
        expect(h.read(gameAgentHostBoundsPath("armar"))).toBe(boundsContent);

        const rmCalls = recordedRmCalls(h);
        expect(rmCalls).toContainEqual({
          flags: "-rf --one-file-system",
          path: `/srv/opscrew/game-migrations/armar/${MIGRATION_ID}`,
        });

        // Guard-only step MUST fail closed when `$MOVE_DIR` is missing (never short-circuit)
        const guardScripts = gameMigrateStepScripts(plan.steps[0] as HostStep);
        const discardScripts = gameMigrateStepScripts(plan.steps[2] as HostStep);
        expect(h.run(guardScripts.check).status).not.toBe(0);
        expect(h.run(guardScripts.apply).status).not.toBe(0);
        // Final discard step itself reports state=in-place after discard
        expect(h.run(discardScripts.check).stdout.trim()).toBe("state=in-place");

        // Rebuilding the discard plan with the now-absent native install omits guard + linuxgsm
        // and runs idempotently as a no-op via applyHostPlan.
        const rerunPlan = planGameMigrateDiscard(
          { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
          { currentLinuxGsm: INSPECTED_NATIVE_ABSENT },
        );
        expect(rerunPlan.steps.map((s) => s.id)).toEqual(["game-migrate"]);
        const rerunTags: string[] = [];
        const rerunResult = await applyHostPlan(harnessRemote(h, rerunTags), rerunPlan, {
          approvedHash: hostPlanHash(rerunPlan),
          command: "opscrew game migrate --discard",
          verifyLogin: async () => true,
        });
        expect(rerunResult.applied).toEqual([]);
        expect(rerunResult.skipped).toEqual(["game-migrate"]);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses guardOnly discard when $MOVE_DIR is missing in both check and apply, halting planGameMigrateDiscard BEFORE linuxgsm runs (Round 2 Blocking A)", async () => {
      h.write("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer", "live-native\n");
      h.write(linuxGsmUnitPath("armar"), `${LINUXGSM_UNIT_HEADER}\n[Unit]\n`);
      // Intentionally do NOT create $MOVE_DIR (e.g., wrong migration id or manually deleted).
      setupEndHarness(h, {
        nativeRunning: false,
        users: ["root", "deploy", linuxGsmUser("armar")],
      });

      const guardScripts = gameMigrateEndScripts(
        { ...DOCKER_TO_NATIVE_BASE, phase: "discard", guardOnly: true },
        "discard",
      );
      const guardCheck = h.run(guardScripts.check);
      expect(guardCheck.status).not.toBe(0);
      expect(guardCheck.stdout).not.toContain("state=in-place");
      expect(guardCheck.stderr).toMatch(/missing/i);

      const guardApply = h.run(guardScripts.apply);
      expect(guardApply.status).not.toBe(0);
      expect(guardApply.stderr).toMatch(/missing/i);

      const plan = planGameMigrateDiscard(
        { ...DOCKER_TO_NATIVE_BASE, phase: "discard" },
        { currentLinuxGsm: INSPECTED_NATIVE_WITHOUT_AGENT },
      );
      const tags: string[] = [];
      let thrown: unknown;
      try {
        await applyHostPlan(harnessRemote(h, tags), plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew game migrate --discard",
          verifyLogin: async () => true,
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(HostApplyError);
      expect((thrown as HostApplyError).applied).toEqual([]);
      expect(tags).toContain("game-migrate.discard.guard.check");
      expect(tags.some((t) => t.startsWith("linuxgsm."))).toBe(false);
      expect(recordedRmCalls(h)).toEqual([]);
      expect(h.exists("/srv/gamesrv/armar/serverfiles/ArmaReforgerServer")).toBe(true);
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

    it("ensures native agent and linuxgsm step helpers run cleanly when composed directly", () => {
      const plan = planGameMigrateFinish(
        { ...NATIVE_TO_DOCKER_BASE, phase: "purge-source" },
        { currentLinuxGsm: INSPECTED_NATIVE_WITH_AGENT },
      );
      const agentScripts = nativeAgentScripts(plan.steps[1] as HostStep);
      const lgsmScripts = linuxGsmStepScripts(plan.steps[2] as HostStep);
      expect(agentScripts.check).toContain("native-agent.remove.check");
      expect(lgsmScripts.check).toContain("linuxgsm.remove.check");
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
