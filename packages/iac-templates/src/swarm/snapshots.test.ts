import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import {
  formatSwarmScaleRecord,
  parseSwarmScaleRecord,
  portainerSwarmScheduleRefusal,
  renderOwnSwarmSnapshotUnits,
  renderPortainerSwarmScheduleStack,
  renderSwarmStack,
  requireSwarmStackSupport,
  SWARM_SCALE_RECORD_FILE,
  SWARM_SCHEDULE_MANAGED_MARKER,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
  swarmOnlineExecRestoreCommand,
} from "./index";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function posixSh(): string {
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
      "C:\\Program Files\\Git\\bin\\sh.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "sh";
}

function toPosixPath(p: string): string {
  if (process.platform !== "win32") return p;
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
}

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";

function portainerSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" } });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, swarm: true },
    ...overrides,
  });
}

function ownSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, proxied: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    ...overrides,
  });
}

describe("Swarm snapshots, schedules, and drills templates (T11309, FR-11309..11311)", () => {
  it("enables snapshots in renderSwarmStack without setting attachable: true on internal", () => {
    const plan = portainerSwarmPostgres({
      deploy: { strategy: "rolling", snapshots: true },
      snapshots: { schedule: { every: "daily", keep: 4 } },
    });
    expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();
    const rendered = renderSwarmStack(plan, testContext(), {
      configs: "external",
      dataNodeId: NODE,
    });
    const doc = parse(rendered.stack.content) as {
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, unknown>;
    };
    expect(doc.networks.internal).toEqual({ driver: "overlay", internal: true });
    expect(doc.networks.internal).not.toHaveProperty("attachable");
    expect(doc.volumes).toHaveProperty("snapshots");
  });

  it("renders Portainer Swarm static schedule & drill stack with NO Docker socket, NO PORTAINER_API_KEY, and external internal network", () => {
    const plan = portainerSwarmPostgres({
      snapshots: {
        schedule: { every: "daily", keep: 7 },
        drills: { schedule: "weekly" },
      },
    });
    const rendered = renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE });
    expect(rendered.stackName).toBe("opscrew-shop-snapshots");
    expect(rendered.parts).toEqual(["db"]);
    expect(rendered.drillParts).toEqual(["db"]);
    expect(rendered.compose).toContain(SWARM_SCHEDULE_MANAGED_MARKER);
    expect(rendered.compose).not.toContain("docker.sock");
    expect(rendered.compose).not.toContain("PORTAINER_API_KEY");
    expect(rendered.compose).not.toMatch(/^\s*ports\s*:/m);
    // Scheduled drill starts an ephemeral local Postgres on /scratch and verifies table count (B2).
    expect(rendered.compose).toContain("initdb -D /scratch/pgdata");
    expect(rendered.compose).toContain("information_schema.tables");

    const doc = parse(rendered.compose) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, Record<string, unknown>>;
    };
    expect(doc.networks.app_internal).toEqual({ name: "opscrew-shop_internal", external: true });
    expect(doc.networks.drill_isolated).toEqual({ driver: "overlay", internal: true });
    expect(doc.volumes.snapshots).toEqual({ name: "opscrew-shop_snapshots", external: true });
    expect(doc.services["snapshot-db"]?.deploy).toMatchObject({
      replicas: 1,
      placement: { constraints: [`node.id == ${NODE}`] },
    });
    // Drill service stays completely isolated from app_internal, mounts snapshots read-only,
    // and keeps cap_drop: ALL with only CHOWN, SETUID, SETGID added back for chown/su (R2).
    expect(doc.services["drill-db"]?.networks).toEqual(["drill_isolated"]);
    expect(doc.services["drill-db"]?.volumes).toContain("snapshots:/snapshots:ro");
    expect(doc.services["drill-db"]?.cap_drop).toEqual(["ALL"]);
    expect(doc.services["drill-db"]?.cap_add).toEqual(["CHOWN", "SETUID", "SETGID"]);
  });

  it("refuses scheduled snapshots on Portainer Swarm when SQLite, files, snapshotStop, or stopped volumes require stopping a service", () => {
    const withSqlite = portainerSwarmPostgres({
      deploy: { strategy: "recreate", snapshots: true },
      storage: { sqlite: { dir: "data" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withSqlite)?.problem).toContain("SQLite");
    expect(() => renderPortainerSwarmScheduleStack(withSqlite, { dataNodeId: NODE })).toThrow(
      /Docker socket/,
    );
    expect(() => requireSwarmStackSupport(withSqlite, {})).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("Docker socket"),
        hint: expect.stringContaining("remove snapshots.schedule"),
      }),
    );

    const withFiles = portainerSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withFiles)?.problem).toContain("storage.files");

    const withStoppedVol = {
      ...portainerSwarmPostgres(),
      storage: { volumes: [{ name: "media", dir: "media", snapshot: "stopped" as const }] },
      snapshots: { schedule: { every: "daily" as const } },
    };
    expect(portainerSwarmScheduleRefusal(withStoppedVol)?.problem).toContain("media");

    const basePortainer = portainerSwarmPostgres();
    const withSnapshotStop = {
      ...basePortainer,
      services: [
        ...basePortainer.services,
        {
          name: "mq",
          kind: "rabbitmq" as const,
          version: "4",
          memoryMb: 256,
          enabled: true,
          reason: "Queue",
          licence: "MPL-2.0",
          options: {},
        },
      ],
      deploy: { ...basePortainer.deploy, snapshotStop: ["mq"] },
      snapshots: { schedule: { every: "daily" as const } },
    };
    expect(portainerSwarmScheduleRefusal(withSnapshotStop)?.problem).toContain(
      "deploy.snapshotStop",
    );
  });

  it("renders Own Swarm systemd timer, SWARM_GUARD, crash-safe scale-to-0 record + trap, and drill units", () => {
    const plan = ownSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: {
        schedule: { every: "daily", keep: 5 },
        drills: { schedule: "weekly" },
      },
    });
    const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
    expect(units.serviceName).toBe("opscrew-swarm-snapshot-shop.service");
    expect(units.timerName).toBe("opscrew-swarm-snapshot-shop.timer");
    expect(units.script).toContain(`CLUSTER_ID="${CLUSTER}"`);
    expect(units.script).toContain(`DATA_NODE_ID="${NODE}"`);
    expect(units.script).toContain(
      `SCALE_RECORD="/srv/apps/shop/.snapshots/${SWARM_SCALE_RECORD_FILE}"`,
    );
    expect(units.script).toContain("trap on_exit EXIT INT TERM");
    expect(units.script).toContain("docker service scale --detach=true");
    expect(units.script).not.toContain("docker stop");
    // B2: never default unreadable replica count to 1, fail on wait timeout, archive stopped volumes, record real services.
    expect(units.script).not.toContain("|| echo 1");
    expect(units.script).toContain("Could not read integer replica count");
    expect(units.script).toContain("Timed out waiting for");
    expect(units.script).toContain("Expected running container for opscrew-shop_db was not found");
    expect(units.script).toContain("opscrew-shop_files:/data:ro");
    expect(units.script).toContain(
      "Keeping $SCALE_RECORD because one or more services did not scale back",
    );
    expect(units.script).not.toContain('"services":[]');
    // B4: acquires .swarm.lock and .snapshots/.held before scaling down.
    expect(units.script).toContain('HOLD_FILE="/srv/apps/shop/.snapshots/.held"');
    expect(units.script).toContain('mv -f "$HOLD_FILE.tmp.$$" "$HOLD_FILE"');
    expect(units.script).toContain("com.docker.swarm.service.name=opscrew-shop_db");
    // R1: scheduled script refuses to start services if .swarm-scale is marked partial-restore.
    expect(units.script).toContain("^# status=partial-restore$");
    expect(units.script).toContain("return 12");
    expect(units.timerUnit).toContain("OnCalendar=daily");
    expect(units.drill?.serviceName).toBe("opscrew-swarm-drill-shop.service");
    expect(units.drill?.script).toContain('DRILL_STACK="opscrew-shop-drill"');
    // B2: Own Swarm drill restores into an isolated --network none container and counts tables before logging healthy.
    expect(units.drill?.script).toContain("docker run -d --network none --name");
    expect(units.drill?.script).toContain("pg_restore");
    expect(units.drill?.script).toContain("information_schema.tables");
    expect(units.drill?.script).toContain("scheduled failed");
  });

  it("passes sh -n and executes scheduled snapshot & drill scripts cleanly against a stand-in docker for EVERY engine (R2)", () => {
    const engines: {
      kind: "postgres" | "mysql" | "mariadb" | "mongodb" | "valkey";
      version: string;
      file: string;
      expectedDumpToken: string;
      expectedRestoreToken?: string;
      expectedCountToken?: string;
    }[] = [
      {
        kind: "postgres",
        version: "17",
        file: "db.dump",
        expectedDumpToken: "pg_dump",
        expectedRestoreToken: "pg_restore",
        expectedCountToken: "WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
      },
      {
        kind: "mysql",
        version: "8.4",
        file: "db.dump",
        expectedDumpToken: "ALTER DATABASE CHARACTER SET",
        expectedRestoreToken: "max_allowed_packet",
        expectedCountToken: "WHERE table_schema = 'app'",
      },
      {
        kind: "mariadb",
        version: "11.4",
        file: "db.dump",
        expectedDumpToken: "ALTER DATABASE CHARACTER SET",
        expectedRestoreToken: "max_allowed_packet",
        expectedCountToken: "WHERE table_schema = 'app'",
      },
      {
        kind: "mongodb",
        version: "8",
        file: "db.dump",
        expectedDumpToken: "mongodump",
        expectedRestoreToken: 'connect("mongodb://127.0.0.1:27017/admin")',
        expectedCountToken: 'connect("mongodb://127.0.0.1:27017/admin")',
      },
      {
        kind: "valkey",
        version: "8",
        file: "db.rdb",
        expectedDumpToken: "valkey-cli -h 127.0.0.1 --rdb -",
      },
    ];

    const sh = posixSh();
    for (const eng of engines) {
      const base = ownSwarmPostgres();
      const plan = DeployPlanSchema.parse({
        ...base,
        services: [
          {
            name: "db",
            kind: eng.kind,
            version: eng.version,
            memoryMb: 256,
            enabled: true,
            reason: "Primary data",
            licence: "MIT",
            options: eng.kind === "valkey" ? { mode: "cache" } : {},
          },
        ],
        snapshots: {
          schedule: { every: "daily", keep: 3 },
          drills: { schedule: "weekly" },
        },
      });
      const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
      const dir = mkdtempSync(join(tmpdir(), `opscrew-r2-${eng.kind}-`));
      tempDirs.push(dir);
      const appDir = join(dir, "app");
      const snapDir = join(appDir, ".snapshots", "20261228T120000Z");
      const binDir = join(dir, "bin");
      mkdirSync(snapDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(snapDir, "about.json"), '{"id":"20261228T120000Z"}\n');
      writeFileSync(join(snapDir, eng.file), "dummy-backup-bytes\n");

      const argsLog = join(dir, "docker-args.log");
      const stubDocker = [
        "#!/bin/sh",
        `LOG=${JSON.stringify(toPosixPath(argsLog))}`,
        'printf "CALL:" >> "$LOG"',
        'for a in "$@"; do printf " [%s]" "$a" >> "$LOG"; done',
        'printf "\\n" >> "$LOG"',
        'case "$1" in',
        `  info) echo "active true ${CLUSTER} ${NODE}" ;;`,
        '  ps) echo "cid-123" ;;',
        "  exec)",
        "    shift",
        '    [ "${1:-}" = "-i" ] && shift',
        "    shift", // container
        "    shift", // sh
        "    shift", // -c
        '    printf "EXEC_SH_C:%s\\n" "$1" >> "$LOG"',
        '    echo "7"',
        "    ;;",
        "  run) echo 'cid-run' ;;",
        "  rm) exit 0 ;;",
        "  stack) exit 0 ;;",
        "esac",
        "exit 0",
        "",
      ].join("\n");
      const dockerPath = join(binDir, "docker");
      writeFileSync(dockerPath, stubDocker);
      chmodSync(dockerPath, 0o755);
      // Git Bash on Windows does not bundle util-linux `flock`; provide a POSIX no-op stub on PATH.
      const flockPath = join(binDir, "flock");
      writeFileSync(flockPath, "#!/bin/sh\nexit 0\n");
      chmodSync(flockPath, 0o755);

      const snapScript = units.script.replaceAll("/srv/apps/shop", toPosixPath(appDir));
      const snapScriptPath = join(dir, "swarm-snapshot.sh");
      writeFileSync(snapScriptPath, snapScript);
      // 1. sh -n syntax check on rendered snapshot script
      execFileSync(sh, ["-n", toPosixPath(snapScriptPath)], { stdio: "pipe", timeout: 15_000 });

      const drillScript = (units.drill?.script ?? "").replaceAll(
        "/srv/apps/shop",
        toPosixPath(appDir),
      );
      const drillScriptPath = join(dir, "swarm-drill.sh");
      writeFileSync(drillScriptPath, drillScript);
      // 2. sh -n syntax check on rendered drill script
      execFileSync(sh, ["-n", toPosixPath(drillScriptPath)], { stdio: "pipe", timeout: 15_000 });

      const pathSep = process.platform === "win32" ? ";" : ":";
      const env = {
        ...process.env,
        PATH: `${binDir}${pathSep}${process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin;" : ""}${process.env.PATH ?? ""}`,
      };

      // 3. Execute rendered snapshot script (for dump quoting check) & drill script against stand-in docker
      execFileSync(sh, [toPosixPath(snapScriptPath)], { env, stdio: "pipe", timeout: 15_000 });
      execFileSync(sh, [toPosixPath(drillScriptPath)], { env, stdio: "pipe", timeout: 15_000 });

      const logged = readFileSync(argsLog, "utf8");
      expect(logged, `${eng.kind} dump token`).toContain(eng.expectedDumpToken);
      if (eng.expectedRestoreToken !== undefined) {
        expect(logged, `${eng.kind} restore token`).toContain(eng.expectedRestoreToken);
      }
      if (eng.expectedCountToken !== undefined) {
        expect(logged, `${eng.kind} count token`).toContain(eng.expectedCountToken);
      }
      // Every inner `sh -c <cmd>` delivered to `docker exec` must itself pass `sh -n`!
      const execCommands = logged
        .split(/\r?\n/)
        .filter((l) => l.startsWith("EXEC_SH_C:"))
        .map((l) => l.slice("EXEC_SH_C:".length));
      expect(execCommands.length, `${eng.kind} exec commands`).toBeGreaterThan(0);
      for (const innerCmd of execCommands) {
        execFileSync(sh, ["-n", "-c", innerCmd], { env, stdio: "pipe" });
      }
      // Drill log must record scheduled healthy!
      const drillsLog = readFileSync(join(appDir, ".snapshots", "drills.log"), "utf8");
      expect(drillsLog, `${eng.kind} drills.log`).toContain("scheduled healthy");
    }
  });

  it("reuses shared DATABASES commands (MySQL CHARACTER_SET + --max-allowed-packet and Postgres feature 047 separate logins) with ZERO passwords on argv (B6, R8)", () => {
    for (const kind of ["postgres", "mysql", "mariadb", "mongodb", "valkey", "redis"] as const) {
      const dump = swarmOnlineExecDumpCommand({
        name: "db",
        kind,
        file: "db.dump",
        online: true,
      });
      expect(dump, `dump ${kind}`).toBeDefined();
      expect(dump, `dump ${kind}`).not.toMatch(/--password(?:=|\s)|-p["'$]/);
      const restore = swarmOnlineExecRestoreCommand({
        name: "db",
        kind,
        file: "db.dump",
        online: true,
      });
      if (restore !== undefined) {
        expect(restore, `restore ${kind}`).not.toMatch(/--password(?:=|\s)|-p["'$]/);
      }
    }
    // R8: MySQL & MariaDB preserve CHARACTER_SET + --max-allowed-packet=1G from shared DATABASES.
    const mysqlDump = swarmOnlineExecDumpCommand({
      name: "db",
      kind: "mysql",
      file: "db.dump",
      online: true,
    });
    expect(mysqlDump).toContain("ALTER DATABASE CHARACTER SET");
    expect(mysqlDump).toContain("--max-allowed-packet=1G");
    // R8: PostgreSQL with feature 047 separate logins (`logins: true`) reuses loginsDump/loginsLoad/loginsCheck.
    const pgSeparatePart = {
      name: "db",
      kind: "postgres" as const,
      file: "db.dump",
      online: true,
      logins: true as const,
    };
    expect(swarmOnlineExecDumpCommand(pgSeparatePart)).toContain("--role=app");
    const pgSeparateRestore = swarmOnlineExecRestoreCommand(pgSeparatePart);
    expect(pgSeparateRestore).toContain('cat > "$d/dump"');
    expect(pgSeparateRestore).toContain("app_owner");
    expect(swarmOnlineExecCountCommand(pgSeparatePart)).toContain("search_path=pg_catalog");
  });

  it("fails scheduled drills on 0, empty, or non-numeric table/collection count on both Own Swarm and Portainer Swarm (S2)", () => {
    const sh = posixSh();
    const pathSep = process.platform === "win32" ? ";" : ":";
    const baseEnv = {
      ...process.env,
      PATH: `${process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin;" : ""}${process.env.PATH ?? ""}`,
    };

    // 1. Own Swarm swarm-drill.sh: count outputs "0", "", and "ERR" MUST ALL exit non-zero and log `scheduled failed`.
    const ownPlan = ownSwarmPostgres({
      snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
    });
    const units = renderOwnSwarmSnapshotUnits(ownPlan, { clusterId: CLUSTER, dataNodeId: NODE });
    for (const badCount of ["0", "", "ERR"]) {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-s2-own-"));
      tempDirs.push(dir);
      const appDir = join(dir, "app");
      const snapDir = join(appDir, ".snapshots", "20261228T120000Z");
      const binDir = join(dir, "bin");
      mkdirSync(snapDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(snapDir, "about.json"), '{"id":"20261228T120000Z"}\n');
      writeFileSync(join(snapDir, "db.dump"), "dummy\n");
      const stubDocker = [
        "#!/bin/sh",
        'case "$1" in',
        `  info) echo "active true ${CLUSTER} ${NODE}" ;;`,
        "  exec)",
        '    case "$*" in',
        `      *information_schema.tables*) printf '%s\\n' ${JSON.stringify(badCount)} ;;`,
        "      *) exit 0 ;;",
        "    esac",
        "    ;;",
        "  *) exit 0 ;;",
        "esac",
        "",
      ].join("\n");
      const dockerPath = join(binDir, "docker");
      writeFileSync(dockerPath, stubDocker);
      chmodSync(dockerPath, 0o755);
      const drillPath = join(dir, "swarm-drill.sh");
      writeFileSync(
        drillPath,
        (units.drill?.script ?? "").replaceAll("/srv/apps/shop", toPosixPath(appDir)),
      );
      let failed = false;
      try {
        execFileSync(sh, [toPosixPath(drillPath)], {
          env: { ...baseEnv, PATH: `${binDir}${pathSep}${baseEnv.PATH}` },
          stdio: "pipe",
          timeout: 15_000,
        });
      } catch {
        failed = true;
      }
      expect(failed, `Own Swarm drill with count=${JSON.stringify(badCount)}`).toBe(true);
      const log = readFileSync(join(appDir, ".snapshots", "drills.log"), "utf8");
      expect(log, `Own Swarm drills.log with count=${JSON.stringify(badCount)}`).toContain(
        "scheduled failed",
      );
      expect(log).not.toContain("scheduled healthy");
    }

    // 2. Portainer Swarm drill-<part> count check: verify the exact rendered guard rejects "0", "", "ERR" and accepts "5".
    const portainerRendered = renderPortainerSwarmScheduleStack(
      portainerSwarmPostgres({
        snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
      }),
      { dataNodeId: NODE },
    );
    const guardSnippet = 'case "$count" in ""|*[!0-9]*) false ;; *) [ "$count" -gt 0 ] ;; esac';
    expect(portainerRendered.compose).toContain(guardSnippet.replaceAll("$", () => "$$"));
    for (const badCount of ["0", "", "ERR"]) {
      let failed = false;
      try {
        execFileSync(sh, ["-c", `count=${JSON.stringify(badCount)}; ${guardSnippet}`], {
          env: baseEnv,
          stdio: "pipe",
          timeout: 10_000,
        });
      } catch {
        failed = true;
      }
      expect(failed, `Portainer drill guard with count=${JSON.stringify(badCount)}`).toBe(true);
    }
    execFileSync(sh, ["-c", `count="5"; ${guardSnippet}`], {
      env: baseEnv,
      stdio: "pipe",
      timeout: 10_000,
    });
  });

  it("round-trips the single canonical .swarm-scale format including # status=partial-restore and # partial-volumes (B3, R1, S1)", () => {
    const formatted = formatSwarmScaleRecord({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["sqlite", "files"],
      services: { worker: 2, app: 3 },
    });
    expect(formatted).toContain("# version=1\n# stack=opscrew-shop\n");
    expect(formatted).toContain("# status=partial-restore\n");
    expect(formatted).toContain("# partial-volumes=files,sqlite\n");
    expect(formatted).toContain("app=3\nworker=2\n");
    expect(parseSwarmScaleRecord(formatted)).toEqual({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["files", "sqlite"],
      services: { app: 3, worker: 2 },
    });
    expect(() => parseSwarmScaleRecord("# only comments\n")).toThrow(/lists no services/i);
    expect(() => parseSwarmScaleRecord("app=notanumber\n")).toThrow(/invalid entry/i);
  });
});
