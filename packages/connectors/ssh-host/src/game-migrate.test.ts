import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import {
  dockerArmar,
  fifo,
  hardLink,
  linkOutside,
  nativeValheim,
  oldPathInConfig,
  POSIX_FIFO_SUPPORTED,
  POSIX_SYMLINKS_SUPPORTED,
} from "./__fixtures__/game-migrate";
import { desiredFor } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import {
  GAME_MIGRATE_PHASES,
  GAME_MIGRATE_ROOT_DIR,
  type GameMigratePhase,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrateStepParams,
  GameMigrateStepParamsSchema,
  gameMigrateDir,
  gameMigrateLockPath,
  gameMigrateStatePath,
  gameMigrateStepScripts,
  inspectGameMigration,
  parseGameMigrateInspect,
  parseGameMigrateState,
  parseGameMigrateStepParams,
  renderGameMigrateInspectScript,
  renderGameMigrateLockAcquireScript,
} from "./game-migrate";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planLinuxGsm } from "./linuxgsm";
import { planHost } from "./plan";
import { stepScripts } from "./steps";
import {
  HOST_PLAN_SCHEMA_VERSION,
  HOST_STEP_IDS,
  type HostPlan,
  HostPlanSchema,
  type HostStep,
} from "./types";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MIGRATION_ID = "m-20261217-1a2b3c";

const VALID_DOCKER_TO_NATIVE: GameMigrateStepParams = {
  app: "armar",
  environment: "prod",
  id: MIGRATION_ID,
  phase: "inspect",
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

const VALID_NATIVE_TO_DOCKER: GameMigrateStepParams = {
  app: "valheim",
  environment: "prod",
  id: MIGRATION_ID,
  phase: "inspect",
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

function stepFor(params: Record<string, string | number | boolean>): HostStep {
  return {
    id: "game-migrate",
    title: "Game migration step",
    state: "change",
    scope: "app",
    params,
  };
}

function planFor(step: HostStep): HostPlan {
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: String(step.params.app ?? "armar"),
    steps: [step],
    findings: [],
  };
}

function assertValidPosixShell(script: string): void {
  execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
}

const HAS_WORKING_BASH =
  BASH_AVAILABLE && spawnSync("bash", ["-c", "true"], { encoding: "utf8" }).status === 0;

const HAS_GNU_FIND =
  HAS_WORKING_BASH &&
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; find . -maxdepth 0 -printf x -quit"], {
    encoding: "utf8",
  }).stdout === "x";

const HAS_REAL_FLOCK =
  process.platform !== "win32" &&
  spawnSync("sh", ["-c", "command -v flock >/dev/null 2>&1"]).status === 0;

describe("game-migrate host step registration and params schema (FR-9220, FR-9221)", () => {
  it("registers game-migrate in HOST_STEP_IDS and dispatches via stepScripts", () => {
    expect(HOST_STEP_IDS).toContain("game-migrate");
    const step = stepFor(VALID_DOCKER_TO_NATIVE);
    const scripts = stepScripts(planFor(step), step);
    expect(scripts.check).toContain("# opscrew-host: game-migrate.inspect.check");
    expect(scripts.apply).toContain("# opscrew-host: game-migrate.inspect");
    expect(scripts.verify).toContain("# opscrew-host: game-migrate.inspect.verify");
    if (BASH_AVAILABLE) {
      assertValidPosixShell(scripts.check);
      assertValidPosixShell(scripts.apply);
      assertValidPosixShell(scripts.verify);
    }
  });

  it("accepts valid Docker-to-native and native-to-Docker params", () => {
    expect(GameMigrateStepParamsSchema.parse(VALID_DOCKER_TO_NATIVE)).toEqual(
      VALID_DOCKER_TO_NATIVE,
    );
    expect(GameMigrateStepParamsSchema.parse(VALID_NATIVE_TO_DOCKER)).toEqual(
      VALID_NATIVE_TO_DOCKER,
    );
  });

  it("refuses an id outside ^m-[0-9]{8}-[0-9a-f]{6}$ with a plain message", () => {
    for (const bad of ["bad-id", "m-2026121-1a2b3c", "m-20261217-1A2B3C", "m-20261217-1a2b3g"]) {
      expect(() => gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, id: bad }))).toThrow(
        /m-YYYYMMDD|migration id/i,
      );
    }
  });

  it("refuses an unknown phase with a plain message", () => {
    expect(() =>
      gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, phase: "teleport" })),
    ).toThrow(/phase/i);
  });

  it("refuses equal runtimes with a plain message", () => {
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_DOCKER_TO_NATIVE,
          fromRuntime: "docker",
          toRuntime: "docker",
          toRoot: "/srv/apps/armar/game-data/data",
        }),
      ),
    ).toThrow(/different runtimes|must differ/i);
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_NATIVE_TO_DOCKER,
          fromRuntime: "linuxgsm",
          toRuntime: "linuxgsm",
          toRoot: "/srv/gamesrv/valheim",
        }),
      ),
    ).toThrow(/different runtimes|must differ/i);
  });

  it("refuses a root that is not /srv/gamesrv/<app> or /srv/apps/<app>/game-data/<dataDir> for this app", () => {
    // Wrong app in native root
    expect(() =>
      gameMigrateStepScripts(
        stepFor({ ...VALID_DOCKER_TO_NATIVE, toRoot: "/srv/gamesrv/otherapp" }),
      ),
    ).toThrow(/toRoot|\/srv\/gamesrv\/armar/i);

    // Wrong app in Docker root
    expect(() =>
      gameMigrateStepScripts(
        stepFor({ ...VALID_DOCKER_TO_NATIVE, fromRoot: "/srv/apps/otherapp/game-data/data" }),
      ),
    ).toThrow(/fromRoot|\/srv\/apps\/armar\/game-data/i);

    // Arbitrary host directory
    expect(() =>
      gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, fromRoot: "/etc/opscrew" })),
    ).toThrow(/fromRoot/i);

    // Swapped runtime roots
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_DOCKER_TO_NATIVE,
          fromRoot: "/srv/gamesrv/armar",
          toRoot: "/srv/apps/armar/game-data/data",
        }),
      ),
    ).toThrow(/fromRoot/i);
  });

  it("refuses a root containing .. with a plain message", () => {
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_DOCKER_TO_NATIVE,
          fromRoot: "/srv/apps/armar/game-data/../other",
        }),
      ),
    ).toThrow(/\.\.|fromRoot/i);
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_NATIVE_TO_DOCKER,
          toRoot: "/srv/apps/valheim/game-data/data/..",
        }),
      ),
    ).toThrow(/\.\.|toRoot/i);
  });

  it("refuses a serverScript outside the linuxgsm pattern with a plain message", () => {
    for (const bad of ["ArmarServer", "a", "armar-server", "armar;rm -rf /", "123server"]) {
      expect(() =>
        gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, serverScript: bad })),
      ).toThrow(/serverScript/i);
    }
  });

  it("refuses a Docker side without a valid image digest (sha256:<64 hex>) with a plain message", () => {
    for (const bad of [
      "",
      "latest",
      "sha256:1234",
      `sha256:${"A".repeat(64)}`,
      `md5:${"a".repeat(64)}`,
    ]) {
      expect(() =>
        gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, dockerImageDigest: bad })),
      ).toThrow(/dockerImageDigest|digest/i);
    }
    const { dockerImageDigest: _, ...missing } = VALID_DOCKER_TO_NATIVE;
    expect(() => gameMigrateStepScripts(stepFor(missing))).toThrow(/dockerImageDigest|digest/i);
  });

  it("allows omitting dockerImageDigest on prepare with deterministic, distinct hostPlanHash, while refusing missing digest on every other phase (092-pre Q2)", () => {
    const { dockerImageDigest: _removed, ...nativeToDockerNoDigest } = VALID_NATIVE_TO_DOCKER;
    const prepareWithoutDigest = { ...nativeToDockerNoDigest, phase: "prepare" as const };
    const prepareWithDigest = { ...VALID_NATIVE_TO_NATIVE_OR_DOCKER_PREPARE(DIGEST) };

    function VALID_NATIVE_TO_NATIVE_OR_DOCKER_PREPARE(digest: string) {
      return { ...VALID_NATIVE_TO_DOCKER, phase: "prepare" as const, dockerImageDigest: digest };
    }

    // 1. prepare without dockerImageDigest validates and omits the key completely.
    const parsedNoDigest = parseGameMigrateStepParams(prepareWithoutDigest);
    expect("dockerImageDigest" in parsedNoDigest).toBe(false);
    expect(parsedNoDigest.dockerImageDigest).toBeUndefined();

    // Passing explicit undefined also omits the key completely after parseGameMigrateStepParams.
    const parsedExplicitUndefined = parseGameMigrateStepParams({
      ...prepareWithoutDigest,
      dockerImageDigest: undefined,
    });
    expect("dockerImageDigest" in parsedExplicitUndefined).toBe(false);

    // Scripts render cleanly for prepare without a digest.
    const noDigestStep = stepFor(prepareWithoutDigest);
    const noDigestScripts = gameMigrateStepScripts(noDigestStep);
    expect(noDigestScripts.apply).toContain("# opscrew-host: game-migrate.prepare.apply");
    if (BASH_AVAILABLE) {
      assertValidPosixShell(noDigestScripts.check);
      assertValidPosixShell(noDigestScripts.apply);
      assertValidPosixShell(noDigestScripts.verify);
    }

    // HostPlanSchema validates and canonicalJson never serializes dockerImageDigest as null/undefined.
    const planWithoutDigest = HostPlanSchema.parse(planFor(noDigestStep));
    const canonical = canonicalJson(planWithoutDigest);
    expect(canonical).not.toContain("dockerImageDigest");

    // 2. prepare WITH a valid dockerImageDigest still validates and produces a distinct hash.
    const parsedWithDigest = parseGameMigrateStepParams(prepareWithDigest);
    expect(parsedWithDigest.dockerImageDigest).toBe(DIGEST);
    const planWithDigest = HostPlanSchema.parse(planFor(stepFor(prepareWithDigest)));
    const planWithZeroDigest = HostPlanSchema.parse(
      planFor(stepFor(VALID_NATIVE_TO_NATIVE_OR_DOCKER_PREPARE(`sha256:${"0".repeat(64)}`))),
    );

    const hashWithoutDigest = hostPlanHash(planWithoutDigest);
    expect(hashWithoutDigest).toBe(hostPlanHash(planWithoutDigest));
    expect(hashWithoutDigest).not.toBe(hostPlanHash(planWithDigest));
    expect(hashWithoutDigest).not.toBe(hostPlanHash(planWithZeroDigest));

    // 3. prepare with an INVALID dockerImageDigest still refuses.
    for (const bad of ["", "latest", "sha256:1234", `sha256:${"A".repeat(64)}`]) {
      expect(() =>
        parseGameMigrateStepParams({ ...prepareWithoutDigest, dockerImageDigest: bad }),
      ).toThrow(/dockerImageDigest|digest/i);
    }

    // 4. Every non-prepare phase (inspect, hold, backup, seed-docker, settle, release, purge-source, discard)
    // still refuses when dockerImageDigest is omitted.
    const requiredPhases = GAME_MIGRATE_PHASES.filter((phase) => phase !== "prepare");
    expect(requiredPhases).toEqual([
      "inspect",
      "hold",
      "backup",
      "seed-docker",
      "settle",
      "release",
      "purge-source",
      "discard",
    ]);
    for (const phase of requiredPhases) {
      expect(
        () => gameMigrateStepScripts(stepFor({ ...nativeToDockerNoDigest, phase })),
        `phase "${phase}" must require dockerImageDigest`,
      ).toThrow(/dockerImageDigest|digest/i);
    }
  });

  it("refuses a carried name that is not one path segment with a plain message", () => {
    for (const bad of ["serverfiles/profile", "lgsm/config-lgsm", "../etc", ".", ".."]) {
      expect(() =>
        gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, carried: bad })),
      ).toThrow(/carried|one path segment/i);
    }
  });

  it("refuses a carried name that is not in the layout map's carried set with a plain message", () => {
    for (const bad of ["data", "backup", "log", ".machine-id", "lgsm"]) {
      expect(() =>
        gameMigrateStepScripts(
          stepFor({ ...VALID_DOCKER_TO_NATIVE, carried: `serverfiles ${bad}` }),
        ),
      ).toThrow(/carried/i);
    }
    for (const bad of [
      "log",
      "linuxgsm.sh",
      "vhserver",
      ".tmux",
      "game-backups",
      ".opscrew-config-recovery",
      "config-lgsm",
    ]) {
      expect(() =>
        gameMigrateStepScripts(
          stepFor({ ...VALID_NATIVE_TO_DOCKER, carried: `serverfiles ${bad}` }),
        ),
      ).toThrow(/carried/i);
    }
  });

  it("refuses a Docker service name outside Compose's pattern with a plain message", () => {
    for (const bad of ["", "App", "-app", "app;id", "app/evil"]) {
      expect(() =>
        gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, dockerServices: bad })),
      ).toThrow(/dockerServices|service/i);
    }
  });

  it("refuses public ports in any shape app.publicPorts refuses, with a plain message", () => {
    for (const bad of [
      "",
      "22/tcp",
      "80/tcp",
      "443/tcp",
      "443/udp",
      "0/udp",
      "65536/udp",
      "2001/sctp",
      "2001->2002/udp",
      "2001/udp 2001/udp",
      "02001/udp",
    ]) {
      expect(() =>
        gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, publicPorts: bad })),
      ).toThrow(/publicPorts|port/i);
    }
    // Over 32 ports
    const tooMany = Array.from({ length: 33 }, (_, i) => `${20000 + i}/udp`).join(" ");
    expect(() =>
      gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, publicPorts: tooMany })),
    ).toThrow(/publicPorts|32/i);
  });

  it("refuses unknown extra keys on the strict params schema", () => {
    expect(() =>
      gameMigrateStepScripts(stepFor({ ...VALID_DOCKER_TO_NATIVE, unexpected: "nope" })),
    ).toThrow(/invalid parameters|unrecognized/i);
  });

  it("refuses denylisted server scripts (hytserver) at the root step schema (B3)", () => {
    expect(() =>
      gameMigrateStepScripts(
        stepFor({
          ...VALID_DOCKER_TO_NATIVE,
          serverScript: "hytserver",
        }),
      ),
    ).toThrow(/denylist|hytserver/i);
  });

  it("escapes ERE metacharacters in old_home, uses -ignore_readdir_race, passes link paths via ENVIRON, and has no dead fallback after head -n 1", () => {
    const script = renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE);
    expect(script).toContain("esc_home=$(printf");
    expect(script).toContain("| sed");
    expect(script).toContain("-ignore_readdir_race");
    expect(script).toContain('ENVIRON["REL"]');
    expect(script).toContain('ENVIRON["TGT"]');
    expect(script).toContain('ENVIRON["HOME_P"]');
    expect(script).not.toContain("awk -v rel=");
    expect(script).not.toMatch(/head -n 1 \|\| echo/);
  });

  it("skips mutation cleanly when applyHostPlan runs a read-only inspect step", async () => {
    const step = stepFor(VALID_DOCKER_TO_NATIVE);
    const plan = planFor(step);
    const commands: string[] = [];
    const result = await applyHostPlan(
      {
        host: "203.0.113.10",
        run: async (command) => {
          commands.push(command);
          if (command.includes("# opscrew-host: privilege")) {
            return { exitCode: 0, stdout: "root\n", stderr: "" };
          }
          if (command.includes("# opscrew-host: record.read")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (command.includes("# opscrew-host: apps.read")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (command.includes("# opscrew-host: game-migrate.inspect.check")) {
            return { exitCode: 0, stdout: "state=in-place\n", stderr: "" };
          }
          throw new Error(`Unexpected mutating command during inspect step: ${command}`);
        },
      },
      plan,
      {
        approvedHash: hostPlanHash(plan),
        command: "opscrew game migrate",
        verifyLogin: async () => true,
      },
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual(["game-migrate"]);
    expect(commands.some((c) => c.includes("# opscrew-host: record.write"))).toBe(false);
    expect(commands.some((c) => c.includes("# opscrew-host: game-migrate.inspect.check"))).toBe(
      true,
    );
  });
});

describe("all game-migrate phases dispatch cleanly (T9204–T9208)", () => {
  const dockerDestOnly = new Set<GameMigratePhase>(["seed-docker", "settle"]);

  it.each(GAME_MIGRATE_PHASES)(
    'phase "%s" dispatches and renders check, apply, and verify scripts',
    (phase) => {
      const base = dockerDestOnly.has(phase) ? VALID_NATIVE_TO_DOCKER : VALID_DOCKER_TO_NATIVE;
      const scripts = gameMigrateStepScripts(stepFor({ ...base, phase }));
      expect(scripts.check).toContain(`# opscrew-host: game-migrate.${phase}.check`);
      expect(scripts.verify).toContain(`# opscrew-host: game-migrate.${phase}.verify`);
    },
  );
});

describe("state file schema (FR-9230)", () => {
  const validState: GameMigrateState = {
    schemaVersion: 1,
    id: MIGRATION_ID,
    app: "armar",
    environment: "prod",
    fromRuntime: "docker",
    toRuntime: "linuxgsm",
    fromRoot: "/srv/apps/armar/game-data/data",
    toRoot: "/srv/gamesrv/armar",
    status: "in-progress",
    events: [
      {
        phase: "hold",
        at: "2026-12-17T12:00:00Z",
        outcome: "ok",
      },
    ],
    sizes: {
      carriedBytes: 1024,
      carriedFiles: 8,
      archiveBytes: 2048,
    },
    archiveSha256: "b".repeat(64),
    baseline: {
      map: "Everon",
      folder: "armareforger",
      game: "Arma Reforger",
      maxPlayers: 32,
    },
  };

  it("accepts a valid state file with all FR-9230 fields", () => {
    expect(GameMigrateStateSchema.parse(validState)).toEqual(validState);
    expect(parseGameMigrateState(JSON.stringify(validState))).toEqual(validState);
  });

  it("refuses any extra or unlisted key in the state file (top-level, events, sizes, baseline)", () => {
    const badVariants: unknown[] = [
      { ...validState, serverName: "My Secret Server" },
      { ...validState, password: fakeSecret("generic-password", "state-test") },
      { ...validState, content: "raw file bytes" },
      { ...validState, extraKey: true },
      {
        ...validState,
        events: [{ phase: "hold", at: "2026-12-17T12:00:00Z", outcome: "ok", secret: "nope" }],
      },
      {
        ...validState,
        sizes: { carriedBytes: 1, carriedFiles: 1, extra: 2 },
      },
      {
        ...validState,
        baseline: { ...validState.baseline, serverName: "Must Not Be Stored" },
      },
    ];
    for (const variant of badVariants) {
      expect(() => parseGameMigrateState(JSON.stringify(variant))).toThrow(/state file|invalid/i);
    }
  });

  it("refuses equal runtimes, mismatched roots, and multiline or non-ASCII event details in the state file", () => {
    const invalidStates: unknown[] = [
      { ...validState, toRuntime: "docker", toRoot: "/srv/apps/armar/game-data/data" },
      { ...validState, fromRoot: "/srv/apps/other/game-data/data" },
      { ...validState, toRoot: "/etc/opscrew" },
      {
        ...validState,
        events: [
          {
            phase: "hold",
            at: "2026-12-17T12:00:00Z",
            outcome: "failed",
            detail: "line1\nline2",
          },
        ],
      },
    ];
    for (const bad of invalidStates) {
      expect(() => parseGameMigrateState(JSON.stringify(bad))).toThrow(/state file|invalid/i);
    }
  });
});

describe.skipIf(!HAS_GNU_FIND)(
  "inspect script, parser, move folder and lock in ShellHarness (requires Bash and GNU find)",
  () => {
    let h: ShellHarness;

    beforeEach(() => {
      h = new ShellHarness();
      // Stub runuser to assert the expected owner and run the command cleanly inside the harness.
      h.stub(
        "runuser",
        `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
printf '%s\\n' "runuser:$2" >> "$S/runuser.log"
shift 3
exec "$@"`,
        { log: false },
      );
      h.stub("crontab", 'if [ -f "$S/crontab" ]; then cat "$S/crontab"; else exit 1; fi', {
        log: false,
      });
      h.stub("ss", 'if [ -f "$S/ss" ]; then cat "$S/ss"; fi', { log: false });
      h.stub("ps", 'if [ -f "$S/ps" ]; then cat "$S/ps"; fi', { log: false });
      h.stub(
        "systemctl",
        `case "$1" in
  show)
    case "$*" in
      *--value*)
        if [ -f "$S/agent-active" ]; then cat "$S/agent-active"; else echo inactive; fi ;;
      *)
        if [ -f "$S/unit-show" ]; then cat "$S/unit-show"; fi ;;
    esac ;;
  is-enabled)
    if [ -f "$S/unit-enabled" ]; then cat "$S/unit-enabled"; else echo disabled; fi ;;
esac`,
        { log: false },
      );
      h.stub(
        "docker",
        `case "$1" in
  ps) if [ -f "$S/docker-ps" ]; then cat "$S/docker-ps"; fi ;;
  image) if [ -f "$S/docker-image-env" ]; then cat "$S/docker-image-env"; fi ;;
esac`,
        { log: false },
      );
      h.stub("pgrep", 'if [ -f "$S/pgrep" ]; then cat "$S/pgrep"; else exit 1; fi', { log: false });
    });

    afterEach(() => h.dispose());

    it("inspects dockerArmar as deploy via runuser, reports entries, disk, listeners, containers, and leaks zero planted passwords", () => {
      const planted = fakeSecret("generic-password", "inspect-plant-everywhere");
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({
        dir: srcPath,
        password: planted,
        plantPasswordEverywhere: true,
      });

      h.write(
        "/state/ss",
        `${[
          'udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:* users:(("docker-proxy",pid=4100,fd=4))',
          'udp UNCONN 0 0 0.0.0.0:17777 0.0.0.0:* users:(("docker-proxy",pid=4101,fd=4))',
          'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=100,fd=3))',
        ].join("\n")}\n`,
      );
      h.write("/state/ps", "4100 root\n4101 root\n100 root\n");
      h.write(
        "/state/docker-ps",
        "armar-app-1|app|running|0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp\narmar-agent-1|opscrew-game-agent|running|\n",
      );
      h.write(
        "/state/docker-image-env",
        `${[
          "GAMESERVER=armarserver",
          "LGSM_LOGDIR=/data/log",
          "LGSM_SERVERFILES=/data/serverfiles",
          "LGSM_DATADIR=/data/data",
          "LGSM_CONFIG=/data/config-lgsm",
          "LGSM_BACKUPDIR=/data/backup",
          "UNRELATED_ENV=ignored",
        ].join("\n")}\n`,
      );

      const script = renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE);
      assertValidPosixShell(script);
      const res = h.run(script);
      expect(res.status, res.stderr).toBe(0);

      // Must have run source probes as deploy via runuser
      expect(h.read("/state/runuser.log")).toContain("runuser:deploy");

      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.status).toBe("present");

      const byName = new Map(parsed.source.entries.map((e) => [e.name, e]));
      expect(byName.get("serverfiles")).toMatchObject({ kind: "dir", files: 2 });
      expect(byName.get("serverfiles")?.bytes ?? 0).toBeGreaterThan(0);
      expect(byName.get("config-lgsm")).toMatchObject({ kind: "dir", files: 3 });
      expect(byName.get("data")).toMatchObject({ kind: "dir", files: 1 });
      expect(byName.get(".machine-id")).toMatchObject({ kind: "file", files: 1 });

      expect(parsed.source.linksOutside).toEqual([]);
      expect(parsed.source.hardLinks).toEqual([]);
      expect(parsed.source.devices).toEqual([]);
      expect(parsed.source.fifos).toEqual([]);
      expect(parsed.source.sockets).toEqual([]);
      expect(parsed.source.oldPathFiles).toEqual([]);
      expect(parsed.source.hasCrontab).toBe(false);

      expect(parsed.destination.state).toBe("absent");
      expect(parsed.diskFree.backup.availableBytes).toBeGreaterThan(0);
      expect(parsed.diskFree.destination.availableBytes).toBeGreaterThan(0);

      expect(parsed.listeners).toEqual([
        { proto: "udp", address: "0.0.0.0", port: 2001, process: "docker-proxy", owner: "root" },
        { proto: "udp", address: "0.0.0.0", port: 17777, process: "docker-proxy", owner: "root" },
      ]);
      expect(parsed.containers).toEqual([
        {
          name: "armar-app-1",
          service: "app",
          state: "running",
          ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp",
        },
        {
          name: "armar-agent-1",
          service: "opscrew-game-agent",
          state: "running",
          ports: "",
        },
      ]);
      expect(parsed.imageEnv).toEqual({
        GAMESERVER: "armarserver",
        LGSM_LOGDIR: "/data/log",
        LGSM_SERVERFILES: "/data/serverfiles",
        LGSM_DATADIR: "/data/data",
        LGSM_CONFIG: "/data/config-lgsm",
        LGSM_BACKUPDIR: "/data/backup",
      });

      // Zero secret/content leakage anywhere in stdout, stderr, or parsed JSON
      expect(res.stdout).not.toContain(planted);
      expect(res.stderr).not.toContain(planted);
      expect(JSON.stringify(parsed)).not.toContain(planted);
      expect(JSON.stringify(parsed)).not.toContain("UNRELATED_ENV");
      tree.dispose();
    }, 120_000);

    it("inspects nativeValheim as gamesrv-valheim, ignores Steam's libraryfolders.vdf, detects crontab, and reports unit state", () => {
      const planted = fakeSecret("generic-password", "native-plant-everywhere");
      const srcPath = h.native("/srv/gamesrv/valheim");
      const tree = nativeValheim({
        dir: srcPath,
        app: "valheim",
        password: planted,
        plantPasswordEverywhere: true,
      });

      h.write("/state/crontab", "*/5 * * * * /srv/gamesrv/valheim/vhserver monitor\n");
      h.write(
        "/state/unit-show",
        `${[
          "LoadState=loaded",
          "ActiveState=active",
          "SubState=exited",
          "NRestarts=0",
          "ActiveEnterTimestampMonotonic=123456",
        ].join("\n")}\n`,
      );
      h.write("/state/agent-active", "active\n");
      h.write("/state/unit-enabled", "enabled\n");
      h.write("/state/pgrep", "5501\n5502\n");
      h.write(
        "/state/ss",
        'udp UNCONN 0 0 0.0.0.0:2456 0.0.0.0:* users:(("valheim_server",pid=5501,fd=9))\n',
      );
      h.write("/state/ps", "5501 gamesrv-valheim\n");

      const script = renderGameMigrateInspectScript(VALID_NATIVE_TO_DOCKER);
      const res = h.run(script);
      expect(res.status, res.stderr).toBe(0);
      expect(h.read("/state/runuser.log")).toContain("runuser:gamesrv-valheim");

      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.hasCrontab).toBe(true);
      // libraryfolders.vdf mentions /srv/gamesrv/valheim/serverfiles, but sits in serverfiles/steamapps -> allowed!
      expect(parsed.source.oldPathFiles).toEqual([]);
      expect(parsed.unit).toMatchObject({
        loadState: "loaded",
        activeState: "active",
        subState: "exited",
        enabled: "enabled",
        restarts: 0,
        activeEnterMonotonicUsec: 123456,
        agentActiveState: "active",
        gameProcesses: 2,
      });
      expect(parsed.listeners).toEqual([
        {
          proto: "udp",
          address: "0.0.0.0",
          port: 2456,
          process: "valheim_server",
          owner: "gamesrv-valheim",
        },
      ]);
      // No crontab content or password leaks!
      expect(res.stdout).not.toContain("monitor");
      expect(res.stdout).not.toContain(planted);
      expect(JSON.stringify(parsed)).not.toContain(planted);
      tree.dispose();
    }, 120_000);

    it("reports oldPathInConfig by name only, ignores >1 MiB and binary files, and leaks no file content", () => {
      const planted = fakeSecret("generic-password", "old-path-secret");
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = oldPathInConfig({
        dir: srcPath,
        password: planted,
        plantPasswordEverywhere: true,
      });
      // Add a binary file with NUL bytes mentioning /data/serverfiles (must be ignored)
      writeFileSync(
        join(srcPath, "serverfiles", "binary.pak"),
        Buffer.from("\0\0/data/serverfiles/profile\0\0"),
      );
      // Add a >1 MiB text file mentioning /data/serverfiles (must be ignored)
      writeFileSync(
        join(srcPath, "serverfiles", "huge.txt"),
        `/data/serverfiles/big\n${"x".repeat(1024 * 1024 + 64)}`,
      );

      const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
      expect(res.status, res.stderr).toBe(0);
      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.oldPathFiles).toEqual(["serverfiles/profile/server.json"]);
      expect(res.stdout).not.toContain(planted);
      expect(res.stdout).not.toContain("profileDir");
      expect(JSON.stringify(parsed)).not.toContain(planted);
      tree.dispose();
    }, 120_000);

    it("detects hardLink in the carried set (and ignores hard links inside skipped folders)", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = hardLink({ dir: srcPath });
      const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
      expect(res.status, res.stderr).toBe(0);
      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.hardLinks).toContain("serverfiles/profile/save-hardlink.bin");
      expect(parsed.source.hardLinks).toContain("serverfiles/profile/save.bin");
      tree.dispose();
    }, 120_000);

    it("sanitizes control characters in ss process comm so a tab cannot spoof listener owner", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      h.write(
        "/state/ss",
        'udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:* users:(("evil\tspoof",pid=4100,fd=4))\n',
      );
      h.write("/state/ps", "4100 gamesrv-armar\n");

      const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
      expect(res.status, res.stderr).toBe(0);
      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.listeners).toEqual([
        {
          proto: "udp",
          address: "0.0.0.0",
          port: 2001,
          process: "evil?spoof",
          owner: "gamesrv-armar",
        },
      ]);
      tree.dispose();
    }, 120_000);

    it("prevents awk backslash-escape bypass (\\057) in both relative and absolute link classification (N1)", () => {
      // Extract and run the exact ENVIRON-based link-classifier awk program from the generated script
      // against both relative (`a\057b` -> `../../etc/passwd`) and absolute (`/srv/gamesrv/armar/a\057b/../../etc`
      // and `/data/a\057b/../../etc`) escape attempts. Works on every OS with Bash.
      const script = renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE);
      const match =
        /cls=\$\((REL="\$rel" TGT="\$target" HOME_P="\$old_home" awk '[\s\S]*?')\)/.exec(
          script.replaceAll("'\\''", "'"),
        );
      expect(match?.[1]).toBeTruthy();
      const awkCmd = match?.[1] ?? "";
      const cases = [
        { rel: "a\\057b", target: "../../etc/passwd", home: "/data", expected: "outside" },
        {
          rel: "serverfiles/octal-abs",
          target: "/srv/gamesrv/armar/a\\057b/../../etc",
          home: "/srv/gamesrv/armar",
          expected: "outside",
        },
        {
          rel: "serverfiles/octal-abs-docker",
          target: "/data/a\\057b/../../etc",
          home: "/data",
          expected: "outside",
        },
        {
          rel: "serverfiles/ok-rel",
          target: "../serverfiles/save.bin",
          home: "/data",
          expected: "inside",
        },
        {
          rel: ".steam/abs-link",
          target: "/data/serverfiles/ArmaReforgerServer",
          home: "/data",
          expected: "old-home",
        },
      ];
      for (const c of cases) {
        const res = spawnSync(
          "sh",
          ["-c", `rel=$1; target=$2; old_home=$3; ${awkCmd}`, "_", c.rel, c.target, c.home],
          { encoding: "utf8" },
        );
        expect(res.status, res.stderr).toBe(0);
        expect(res.stdout.trim(), JSON.stringify(c)).toBe(c.expected);
      }
    });

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "detects linkOutside, separates linksOldHome, and blocks \\057 symlink escape bypasses on real POSIX trees (N1, requires POSIX symlinks)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = linkOutside({ dir: srcPath });
        // Relative bypass attempt: filename with literal `\057` must stay depth 0, so `../../etc/passwd` escapes
        symlinkSync("../../etc/passwd", join(srcPath, "a\\057b"));
        // Absolute bypass attempt: `/data/a\057b/../../etc` has 1 segment `a\057b`, so `../..` escapes `/data`
        symlinkSync("/data/a\\057b/../../etc", join(srcPath, "serverfiles", "octal-abs"));

        const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
        expect(res.status, res.stderr).toBe(0);
        const parsed = parseGameMigrateInspect(res.stdout);
        expect(parsed.source.linksOutside).toEqual([
          "a\\057b",
          "serverfiles/escape-link",
          "serverfiles/octal-abs",
        ]);
        expect(parsed.source.linksOldHome).toEqual([".steam/abs-link"]);
        tree.dispose();
      },
    );

    it("detects destination-reserved layout collisions as a blocker in inspect (B4)", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      h.write("/srv/apps/armar/game-data/data/lgsm/stray.txt", "stray\n");
      const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
      expect(res.status, res.stderr).toBe(0);
      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.collisions).toEqual(["lgsm"]);
      expect(parsed.source.unreadable).toBe(false);
      tree.dispose();
    }, 120_000);

    it("fails closed (unreadable=true) when find exits non-zero on the source tree (B2)", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      h.stub("find", "exit 1", { log: false });
      const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
      expect(res.status, res.stderr).toBe(0);
      const parsed = parseGameMigrateInspect(res.stdout);
      expect(parsed.source.unreadable).toBe(true);
      expect(parsed.source.readErrors).toEqual([
        "source-entries",
        "source-anomalies",
        "source-old-paths",
      ]);
      tree.dispose();
    }, 120_000);

    it.skipIf(process.platform === "win32")(
      "blocks newline and tab filenames as unsafe-name without forging inspection sections (B1, requires POSIX filenames)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = dockerArmar({ dir: srcPath });
        // Place stray files in destination so dest-state MUST remain "other-files" (never forged to "empty")
        h.write("/srv/gamesrv/armar/stray.txt", "real-data\n");
        const forgedName = "evil\n@@opscrew-section dest-state\ndest=empty\n@@opscrew-exit 0\n";
        writeFileSync(join(srcPath, "serverfiles", forgedName), "x");
        writeFileSync(join(srcPath, "serverfiles", "has\ttab.cfg"), "x");

        const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
        expect(res.status, res.stderr).toBe(0);
        const parsed = parseGameMigrateInspect(res.stdout);
        expect(parsed.source.unsafeNameCount).toBe(2);
        expect(parsed.destination.state).toBe("other-files");
        expect(res.stdout).not.toContain("evil\n@@opscrew-section");
        tree.dispose();
      },
    );

    it.skipIf(process.platform === "win32")(
      "fails closed when a source subdirectory is chmod 000 (B2, requires POSIX permissions)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = dockerArmar({ dir: srcPath });
        const lockedDir = join(srcPath, "serverfiles", "locked");
        mkdirSync(lockedDir, { recursive: true });
        writeFileSync(join(lockedDir, "secret.bin"), "x");
        chmodSync(lockedDir, 0o000);
        try {
          if (process.getuid?.() === 0) return;
          const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
          expect(res.status, res.stderr).toBe(0);
          const parsed = parseGameMigrateInspect(res.stdout);
          expect(parsed.source.unreadable).toBe(true);
          expect(parsed.source.readErrors.length).toBeGreaterThan(0);
        } finally {
          chmodSync(lockedDir, 0o700);
          tree.dispose();
        }
      },
    );

    it.skipIf(!POSIX_FIFO_SUPPORTED)(
      "detects fifo outside skipped entries (requires POSIX mkfifo)",
      () => {
        const srcPath = h.native("/srv/apps/armar/game-data/data");
        const tree = fifo({ dir: srcPath });
        const res = h.run(renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE));
        expect(res.status, res.stderr).toBe(0);
        const parsed = parseGameMigrateInspect(res.stdout);
        expect(parsed.source.fifos).toEqual(["serverfiles/profile/control.fifo"]);
        tree.dispose();
      },
    );

    it("classifies destination root as absent, empty, earlier-attempt (from state.json), or other-files", () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      const script = renderGameMigrateInspectScript(VALID_DOCKER_TO_NATIVE);

      // 1. absent
      expect(parseGameMigrateInspect(h.run(script).stdout).destination).toEqual({
        state: "absent",
      });

      // 2. empty
      mkdirSync(h.native("/srv/gamesrv/armar"), { recursive: true });
      expect(parseGameMigrateInspect(h.run(script).stdout).destination.state).toBe("empty");

      // 3. other-files (files present, no earlier state file)
      h.write("/srv/gamesrv/armar/stray.txt", "stray\n");
      expect(parseGameMigrateInspect(h.run(script).stdout).destination.state).toBe("other-files");

      // 4. earlier-attempt matches BOTH toRuntime and exact toRoot, ignores finished, and prefers non-terminal
      const wrongRootId = "m-20261215-111111";
      h.write(
        gameMigrateStatePath("armar", wrongRootId),
        JSON.stringify({
          schemaVersion: 1,
          id: wrongRootId,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: h.posix("/srv/apps/armar/game-data/data"),
          toRoot: h.posix("/srv/gamesrv/otherapp"),
          status: "rolled-back",
          events: [],
        }),
      );
      expect(parseGameMigrateInspect(h.run(script).stdout).destination.state).toBe("other-files");

      // A suffix-only match (missing the harness root prefix) must NOT match exact dest_root == tr
      const suffixOnlyId = "m-20261215-222222";
      h.write(
        gameMigrateStatePath("armar", suffixOnlyId),
        JSON.stringify({
          schemaVersion: 1,
          id: suffixOnlyId,
          app: "armar",
          environment: "prod",
          fromRuntime: "docker",
          toRuntime: "linuxgsm",
          fromRoot: "/srv/apps/armar/game-data/data",
          toRoot: "/srv/gamesrv/armar",
          status: "rolled-back",
          events: [],
        }),
      );
      expect(parseGameMigrateInspect(h.run(script).stdout).destination.state).toBe("other-files");

      const prevId = "m-20261216-abcdef";
      const prevState = {
        schemaVersion: 1,
        id: prevId,
        app: "armar",
        environment: "prod",
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        fromRoot: h.posix("/srv/apps/armar/game-data/data"),
        toRoot: h.posix("/srv/gamesrv/armar"),
        status: "rolled-back",
        events: [{ phase: "hold", at: "2026-12-16T10:00:00Z", outcome: "ok" }],
      };
      h.write(gameMigrateStatePath("armar", prevId), JSON.stringify(prevState));
      const earlier = parseGameMigrateInspect(h.run(script).stdout).destination;
      expect(earlier.state).toBe("earlier-attempt");
      expect(earlier.earlierAttemptId).toBe(prevId);
      expect(earlier.earlierAttemptStatus).toBe("rolled-back");

      // Non-terminal in-progress attempt beats rolled-back deterministically
      const activeId = "m-20261216-aaaaaa";
      h.write(
        gameMigrateStatePath("armar", activeId),
        JSON.stringify({ ...prevState, id: activeId, status: "in-progress" }),
      );
      const active = parseGameMigrateInspect(h.run(script).stdout).destination;
      expect(active.state).toBe("earlier-attempt");
      expect(active.earlierAttemptId).toBe(activeId);
      expect(active.earlierAttemptStatus).toBe("in-progress");

      tree.dispose();
    }, 180_000);

    it("creates the move folder with mode 0700 (root-owned) and stops when flock is held", () => {
      const script = renderGameMigrateLockAcquireScript(VALID_DOCKER_TO_NATIVE);
      assertValidPosixShell(script);

      // First run succeeds and creates the move directory
      const first = h.run(script);
      expect(first.status, first.stderr).toBe(0);
      expect(h.exists(gameMigrateDir("armar", MIGRATION_ID))).toBe(true);
      expect(h.exists(gameMigrateLockPath("armar", MIGRATION_ID))).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(h.native(gameMigrateDir("armar", MIGRATION_ID))).mode & 0o777).toBe(0o700);
      }

      // Simulate held flock via stub: second run stops with a plain message
      h.stub("flock", "exit 1", { log: false });
      const second = h.run(script);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toMatch(/already in progress/i);
    });

    it.skipIf(!HAS_REAL_FLOCK)(
      "stops a concurrent second run while real flock is held (requires POSIX flock)",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "opscrew-gm-flock-"));
        try {
          const lockFile = join(dir, "lock");
          writeFileSync(lockFile, "");
          // Hold flock in a background child until we kill it
          const holder = spawn(
            "sh",
            ["-c", 'exec 9>"$1"; flock -n 9; echo ready; sleep 30', "_", lockFile],
            {
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          await new Promise<void>((resolve, reject) => {
            holder.stdout.once("data", () => resolve());
            holder.once("error", reject);
          });
          try {
            const contender = spawnSync(
              "sh",
              [
                "-c",
                'exec 9>"$1"; flock -n 9 || { printf "opscrew: Another game migration run is already in progress.\\n" >&2; exit 3; }',
                "_",
                lockFile,
              ],
              { encoding: "utf8" },
            );
            expect(contender.status).toBe(3);
            expect(contender.stderr).toMatch(/already in progress/i);
          } finally {
            holder.kill();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "refuses a symbolic link anywhere in the move folder's path (requires POSIX symlinks)",
      () => {
        const script = renderGameMigrateLockAcquireScript(VALID_DOCKER_TO_NATIVE);
        const candidates = [
          "/srv/opscrew",
          GAME_MIGRATE_ROOT_DIR,
          `${GAME_MIGRATE_ROOT_DIR}/armar`,
          gameMigrateDir("armar", MIGRATION_ID),
        ];
        for (const linkPath of candidates) {
          const harness = new ShellHarness();
          try {
            const decoy = harness.native("/tmp/decoy");
            mkdirSync(decoy, { recursive: true });
            const target = harness.native(linkPath);
            mkdirSync(join(target, ".."), { recursive: true });
            symlinkSync(decoy, target);
            const res = harness.run(script);
            expect(res.status, `link at ${linkPath} must fail`).not.toBe(0);
            expect(res.stderr).toMatch(/symbolic link/i);
          } finally {
            harness.dispose();
          }
        }
      },
    );

    it("inspectGameMigration runs read-only over RemoteExec and returns parsed facts", async () => {
      const srcPath = h.native("/srv/apps/armar/game-data/data");
      const tree = dockerArmar({ dir: srcPath });
      try {
        const facts = await inspectGameMigration(
          {
            host: "203.0.113.10",
            run: async (command) => {
              // Strip `sh -c '...'` wrapper and run in harness
              const inner = command.startsWith("sh -c '")
                ? command.slice("sh -c '".length, -1).replaceAll("'\\''", "'")
                : command;
              const out = h.run(inner);
              return { exitCode: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
            },
          },
          VALID_DOCKER_TO_NATIVE,
          "root",
        );
        expect(facts.source.status).toBe("present");
        expect(facts.destination.state).toBe("absent");
      } finally {
        tree.dispose();
      }
    });
  },
);

describe("parseGameMigrateInspect (all section tags and strict filtering)", () => {
  it("parses all anomaly kinds (links, old-home links, collisions, unsafe names, hard links, devices, fifos, sockets, old paths) and ignores unknown keys", () => {
    const raw = [
      "@@opscrew-section source-entries",
      "status=present",
      "entry\tserverfiles\tdir\t4096\t3",
      "entry\tconfig-lgsm\tdir\t512\t2",
      "find_rc=0",
      "@@opscrew-exit 0",
      "@@opscrew-section source-anomalies",
      "link-outside\tserverfiles/escape-link",
      "link-old-home\t.steam/abs-link",
      "hard-link\tserverfiles/profile/dup.bin",
      "device\tserverfiles/null-dev",
      "fifo\tserverfiles/control.fifo",
      "socket\tserverfiles/game.sock",
      "collision\tlgsm",
      "unsafe-name\t3",
      "unknown-tag\tshould-be-ignored",
      "find_rc=0",
      "@@opscrew-exit 0",
      "@@opscrew-section source-old-paths",
      "old-path\tserverfiles/profile/server.json",
      "find_rc=0",
      "@@opscrew-exit 0",
      "@@opscrew-section source-crontab",
      "crontab=present",
      "@@opscrew-exit 0",
      "@@opscrew-section dest-state",
      "dest=link",
      "@@opscrew-exit 0",
      "@@opscrew-section disk-free",
      "backup\t/dev/vda1\t10737418240\t/",
      "dest\t/dev/vda1\t10737418240\t/",
      "@@opscrew-exit 0",
      "@@opscrew-section ports-and-runtime",
      "listener\tudp\t0.0.0.0\t2001\tArmaReforger\tgamesrv-armar",
      "unit_load=loaded",
      "unit_active=active",
      "unit_sub=exited",
      "unit_enabled=enabled",
      "unit_restarts=1",
      "unit_active_enter_usec=999000",
      "agent_unit_active=active",
      "game_procs=3",
      "image_env\tGAMESERVER\tarmarserver",
      "image_env\tSECRET_TOKEN\tshould-never-be-kept",
      "@@opscrew-exit 0",
    ].join("\n");

    const parsed = parseGameMigrateInspect(raw);
    expect(parsed.source.linksOutside).toEqual(["serverfiles/escape-link"]);
    expect(parsed.source.linksOldHome).toEqual([".steam/abs-link"]);
    expect(parsed.source.hardLinks).toEqual(["serverfiles/profile/dup.bin"]);
    expect(parsed.source.devices).toEqual(["serverfiles/null-dev"]);
    expect(parsed.source.fifos).toEqual(["serverfiles/control.fifo"]);
    expect(parsed.source.sockets).toEqual(["serverfiles/game.sock"]);
    expect(parsed.source.collisions).toEqual(["lgsm"]);
    expect(parsed.source.unsafeNameCount).toBe(3);
    expect(parsed.source.oldPathFiles).toEqual(["serverfiles/profile/server.json"]);
    expect(parsed.source.hasCrontab).toBe(true);
    expect(parsed.source.unreadable).toBe(false);
    expect(parsed.source.readErrors).toEqual([]);
    expect(parsed.destination).toEqual({ state: "link" });
    expect(parsed.diskFree).toEqual({
      backup: { filesystem: "/dev/vda1", availableBytes: 10737418240, mountPoint: "/" },
      destination: { filesystem: "/dev/vda1", availableBytes: 10737418240, mountPoint: "/" },
    });
    expect(parsed.listeners).toEqual([
      {
        proto: "udp",
        address: "0.0.0.0",
        port: 2001,
        process: "ArmaReforger",
        owner: "gamesrv-armar",
      },
    ]);
    expect(parsed.unit).toEqual({
      loadState: "loaded",
      activeState: "active",
      subState: "exited",
      enabled: "enabled",
      restarts: 1,
      activeEnterMonotonicUsec: 999000,
      agentActiveState: "active",
      gameProcesses: 3,
    });
    expect(parsed.imageEnv).toEqual({ GAMESERVER: "armarserver" });
    expect(JSON.stringify(parsed)).not.toContain("should-never-be-kept");
  });

  it("refuses duplicate, nested, unexpected, or unclosed section markers (B1)", () => {
    // Duplicate dest-state forged earlier in stdout
    const duplicate = [
      "@@opscrew-section dest-state",
      "dest=empty",
      "@@opscrew-exit 0",
      "@@opscrew-section dest-state",
      "dest=other-files",
      "@@opscrew-exit 0",
    ].join("\n");
    expect(() => parseGameMigrateInspect(duplicate)).toThrow(/duplicate section marker/i);

    // Nested section marker inside an unclosed section
    const nested = [
      "@@opscrew-section source-entries",
      "@@opscrew-section dest-state",
      "dest=empty",
      "@@opscrew-exit 0",
    ].join("\n");
    expect(() => parseGameMigrateInspect(nested)).toThrow(/unclosed section/i);

    // Unexpected section name
    const unexpected = ["@@opscrew-section forged", "x=1", "@@opscrew-exit 0"].join("\n");
    expect(() => parseGameMigrateInspect(unexpected)).toThrow(/unexpected section marker/i);

    // Unclosed section at EOF
    const unclosed = ["@@opscrew-section source-entries", "status=present"].join("\n");
    expect(() => parseGameMigrateInspect(unclosed)).toThrow(/before closing section/i);
  });

  it("marks source.unreadable when any source section reports a non-zero or missing find_rc (B2)", () => {
    const failedFind = [
      "@@opscrew-section source-entries",
      "status=present",
      "find_rc=0",
      "@@opscrew-exit 0",
      "@@opscrew-section source-anomalies",
      "find_rc=1",
      "@@opscrew-exit 0",
      "@@opscrew-section source-old-paths",
      "@@opscrew-exit 0",
    ].join("\n");
    const parsed = parseGameMigrateInspect(failedFind);
    expect(parsed.source.unreadable).toBe(true);
    expect(parsed.source.readErrors).toEqual(["source-anomalies", "source-old-paths"]);
  });

  it("parses optional container id, startedAt, and restartCount while staying backward-compatible when omitted", () => {
    const out = [
      "@@opscrew-section ports-and-runtime",
      "container\tarmar-app-1\tapp\trunning\t0.0.0.0:2001->2001/udp\tdeadbeef01\t2026-12-20T12:00:00.123456Z\t2",
      "container\tarmar-agent-1\topscrew-game-agent\trunning\t",
      "@@opscrew-exit 0",
    ].join("\n");
    const parsed = parseGameMigrateInspect(out);
    expect(parsed.containers).toEqual([
      {
        name: "armar-app-1",
        service: "app",
        state: "running",
        ports: "0.0.0.0:2001->2001/udp",
        id: "deadbeef01",
        startedAt: "2026-12-20T12:00:00.123456Z",
        restartCount: 2,
      },
      {
        name: "armar-agent-1",
        service: "opscrew-game-agent",
        state: "running",
        ports: "",
      },
    ]);
  });
});

describe("byte identity of existing host plan fixtures (D12, T9204 Accept)", () => {
  it("renders existing host plans and LinuxGSM plans deterministically without any game-migrate step", async () => {
    const host = new FakeHost({ os: "ubuntu-24.04", arch: "amd64" });
    const facts = await inspectHost(host);
    const planA = planHost(facts, desiredFor(host), "opscrew provision");
    const planB = planHost(facts, desiredFor(host), "opscrew provision");
    expect(planA.steps.some((s) => s.id === "game-migrate")).toBe(false);
    expect(hostPlanHash(planA)).toBe(hostPlanHash(planB));

    const lgsmA = planLinuxGsm({
      app: "armar",
      enabled: true,
      serverScript: "armarserver",
      linuxgsmUrl:
        "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
      linuxgsmSha256: "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e",
    });
    const lgsmB = planLinuxGsm({
      app: "armar",
      enabled: true,
      serverScript: "armarserver",
      linuxgsmUrl:
        "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
      linuxgsmSha256: "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e",
    });
    expect(lgsmA.steps.map((s) => s.id)).toEqual(["linuxgsm"]);
    expect(hostPlanHash(lgsmA)).toBe(hostPlanHash(lgsmB));
  });
});
