import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServer, recordServerAddress } from "../shared";
import { createTestPhaseDeps, ownPlan, SERVER_IPV4, testPlan } from "../testing";
import {
  type GameMigrationStatus,
  gameMigrationStatusLines,
  gameMigrationStatusReport,
  parseGameMigrateAttemptsOutput,
  renderReadGameMigrateAttemptsScript,
} from "./game-migrate";
import { componentStatusReport } from "./run";

const execFileAsync = promisify(execFile);
const SH_BIN = findExecutable("sh");

const ARCHIVE_SHA = "b".repeat(64);

function gamePlan(
  options: {
    runtime?: "docker" | "linuxgsm";
    own?: boolean;
    step?: "started" | "cut-over";
    withArchive?: boolean;
  } = {},
): DeployPlan {
  const base = options.own ? ownPlan({ deployed: true }) : testPlan({ deployed: true });
  const runtime = options.runtime ?? "linuxgsm";
  const fromRuntime = runtime === "linuxgsm" ? "docker" : "linuxgsm";
  const migration =
    options.step === undefined
      ? undefined
      : {
          id: "m-20261218-1a2b3c",
          startedAt: "2026-12-18T14:30:00Z",
          step: options.step,
          from:
            fromRuntime === "docker"
              ? {
                  runtime: "docker" as const,
                  agent: {
                    enabled: true,
                    console: "linuxgsm" as const,
                    appDataPath: "/data",
                    allowedActions: ["status" as const],
                  },
                }
              : {
                  runtime: "linuxgsm" as const,
                  linuxgsm: { serverScript: "vhserver" },
                  agent: {
                    enabled: true,
                    console: "linuxgsm" as const,
                    allowedActions: ["status" as const],
                  },
                },
          ...(options.withArchive
            ? { archive: { sha256: ARCHIVE_SHA, bytes: 5_368_709_120, files: 1240 } }
            : {}),
        };

  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    deployment: { ...base.deployment, firstDeployAt: "2026-12-01T10:00:00.000Z" },
    processes: { workers: [], cron: [] },
    services: [],
    gameServer:
      runtime === "linuxgsm"
        ? {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "armarserver" },
            ...(migration === undefined ? {} : { migration }),
          }
        : {
            runtime: "docker",
            ...(migration === undefined ? {} : { migration }),
          },
  });
}

describe("game-migrate status (T9213, FR-9270)", () => {
  it("produces nothing and makes zero SSH calls for non-game apps", async () => {
    const deps = await createTestPhaseDeps({});
    const plain = testPlan({ deployed: true });
    let called = 0;
    const report = await gameMigrationStatusReport(deps, plain, {
      services: {
        remote: () => ({
          host: SERVER_IPV4,
          async run() {
            called += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      },
    });
    expect(report).toEqual({ lines: [] });
    expect(called).toBe(0);
  });

  it("formats active migration steps (started and cut-over) cleanly", () => {
    const started: GameMigrationStatus = {
      active: {
        id: "m-20261218-1a2b3c",
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        step: "started",
      },
      leftoverCopies: [],
    };
    const startedLines = gameMigrationStatusLines(started, "");
    expect(startedLines).toHaveLength(1);
    expect(startedLines[0]).toContain("step: started");
    expect(startedLines[0]).toContain("m-20261218-1a2b3c");
    expect(startedLines[0]).toContain("opscrew game migrate");
    expect(startedLines[0]).toContain("--abort");

    const cutOver: GameMigrationStatus = {
      active: {
        id: "m-20261218-1a2b3c",
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        step: "cut-over",
        archiveBytes: 5_368_709_120,
      },
      leftoverCopies: [],
    };
    const cutOverLines = gameMigrationStatusLines(cutOver, " --env staging");
    expect(cutOverLines).toHaveLength(1);
    expect(cutOverLines[0]).toContain("step: cut-over");
    expect(cutOverLines[0]).toContain("5.0 GB");
    expect(cutOverLines[0]).toContain("opscrew game migrate --finish --env staging");
    expect(cutOverLines[0]).toContain("opscrew game migrate --abort --env staging");
  });

  it("shows the active migration step even when the server is unreachable", async () => {
    const deps = await createTestPhaseDeps({});
    const plan = gamePlan({ runtime: "linuxgsm", step: "started" });
    // No recorded server address: server is unreachable.
    const report = await gameMigrationStatusReport(deps, plan);
    expect(report.gameMigration?.active?.step).toBe("started");
    expect(report.lines.join("\n")).toContain("step: started");
    expect(report.lines.join("\n")).toContain("m-20261218-1a2b3c");
  });

  it("reads an aborted or rolled-back attempt's copy and its size read-only when the server is reachable", async () => {
    const deps = await createTestPhaseDeps({});
    const plan = gamePlan({ runtime: "docker" });
    const app = plan.app.name;
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "test deploy key");

    const secret = fakeSecret("generic-password");
    deps.redactor.addLiteral(secret, "game-secret");

    const commands: string[] = [];
    const remote: RemoteExec = {
      host: SERVER_IPV4,
      async run(command) {
        commands.push(command);
        return {
          exitCode: 0,
          stdout: [
            `attempt\tm-20261218-1a2b3c\taborted\tlinuxgsm\t/srv/gamesrv/${app}\t2147483648\t1073741824`,
            `attempt\tm-20261219-abcdef\trolled-back\tdocker\t/srv/apps/${app}/game-data/data\t536870912\t0`,
          ].join("\n"),
          stderr: "",
        };
      },
    };

    const report = await gameMigrationStatusReport(deps, plan, {
      services: { remote: () => remote },
    });
    expect(commands).toHaveLength(1);
    // Cloud VPS uses docker rootImage helper, never sudo.
    expect(commands[0]).toContain("docker");
    expect(commands[0]).not.toContain("sudo");

    expect(report.gameMigration?.leftoverCopies).toHaveLength(2);
    const text = report.lines.join("\n");
    expect(text).toContain("aborted");
    expect(text).toContain("m-20261218-1a2b3c");
    expect(text).toContain(`/srv/gamesrv/${app}`);
    expect(text).toContain("2.0 GB");
    expect(text).toContain("rolled-back");
    expect(text).toContain("m-20261219-abcdef");
    expect(text).toContain(`/srv/apps/${app}/game-data/data`);
    expect(text).toContain("512.0 MB");
    expect(text).toContain("opscrew game migrate --discard");
    expect(text).not.toContain(secret);
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        target: "server",
        decision: "allow",
      }),
    );
  });

  it("ignores invalid attempt ids and paths outside the app's roots", () => {
    const parsed = parseGameMigrateAttemptsOutput(
      "shop",
      [
        "attempt\tbad-id\taborted\tlinuxgsm\t/srv/gamesrv/shop\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tlinuxgsm\t/\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tlinuxgsm\t/etc/passwd\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tdocker\t/srv/apps/shop/game-data/../../etc\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tdocker\t/srv/apps/shop/game-data/.\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tdocker\t/srv/apps/shop/game-data/data/\t1024\t0",
        "attempt\tm-20261218-1a2b3c\taborted\tlinuxgsm\t/srv/gamesrv/other\t1024\t0",
        "attempt\tm-20261218-1a2b3c\tin-progress\tlinuxgsm\t/srv/gamesrv/shop\t1024\t0",
        "attempt\tm-20261218-1a2b3c\trolled-back\tlinuxgsm\t/srv/gamesrv/shop\t4096\t2048",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        id: "m-20261218-1a2b3c",
        status: "rolled-back",
        toRuntime: "linuxgsm",
        toRoot: "/srv/gamesrv/shop",
        destBytes: 4096,
        backupBytes: 2048,
      },
    ]);
  });

  it("validates toRoot in-script and walks every parent component for symlinks before running du", async () => {
    const script = renderReadGameMigrateAttemptsScript("shop");
    // Static guards: allowlist case and parent-component symlink loop precede `du -sb "$tr"`.
    const allowlistIdx = script.indexOf("'/srv/gamesrv/shop'");
    const dockerCaseIdx = script.indexOf("'/srv/apps/shop/game-data/'?*");
    const symlinkLoopIdx = script.indexOf('if [ -L "$cur" ]; then');
    const duDestIdx = script.indexOf('du -sb "$tr"');
    expect(allowlistIdx).toBeGreaterThan(0);
    expect(dockerCaseIdx).toBeGreaterThan(allowlistIdx);
    expect(symlinkLoopIdx).toBeGreaterThan(dockerCaseIdx);
    expect(duDestIdx).toBeGreaterThan(symlinkLoopIdx);

    if (SH_BIN === undefined) return;
    // Execute the rendered script against a temporary root with a stubbed `du` that records every
    // path argument so we prove `du` is never called on "/", "..", or a symlinked parent.
    const root = await mkdtemp(join(tmpdir(), "opscrew-gm-status-"));
    try {
      const toPosix = (p: string) =>
        p
          .replace(/\\/g, "/")
          .replace(/^([A-Za-z]):\//, (_m, drive: string) => `/${drive.toLowerCase()}/`);
      const posixRoot = toPosix(root);
      const appMigrations = join(root, "srv", "opscrew", "game-migrations", "shop");
      const duLog = join(root, "du.log");
      const stubBin = join(root, "bin");
      await mkdir(stubBin, { recursive: true });
      await writeFile(duLog, "", "utf8");
      await writeFile(
        join(stubBin, "du"),
        `#!/bin/sh\nprintf '%s\\n' "$2" >> '${toPosix(duLog)}'\nprintf '4096\\t%s\\n' "$2"\n`,
        { mode: 0o755 },
      );

      // Attempt 1: forged toRoot = "/" (must NOT run du on "/")
      const a1 = join(appMigrations, "m-20261218-000001");
      await mkdir(a1, { recursive: true });
      await writeFile(
        join(a1, "state.json"),
        JSON.stringify({ status: "aborted", toRuntime: "linuxgsm", toRoot: "/" }),
        "utf8",
      );

      // Attempt 2: traversal toRoot containing ".." (must NOT run du)
      const a2 = join(appMigrations, "m-20261218-000002");
      await mkdir(a2, { recursive: true });
      await writeFile(
        join(a2, "state.json"),
        JSON.stringify({
          status: "aborted",
          toRuntime: "docker",
          toRoot: `${posixRoot}/srv/apps/shop/game-data/../../etc`,
        }),
        "utf8",
      );

      // Attempt 3: valid native toRoot (MUST run du and emit attempt)
      const a3 = join(appMigrations, "m-20261218-000003");
      const validNative = join(root, "srv", "gamesrv", "shop");
      await mkdir(a3, { recursive: true });
      await mkdir(validNative, { recursive: true });
      await writeFile(
        join(a3, "state.json"),
        JSON.stringify({
          status: "rolled-back",
          toRuntime: "linuxgsm",
          toRoot: `${posixRoot}/srv/gamesrv/shop`,
        }),
        "utf8",
      );

      // Attempt 4: symlinked parent component (/srv/apps/shop/game-data -> outside dir)
      let symlinkCreated = false;
      const a4 = join(appMigrations, "m-20261218-000004");
      const outside = join(root, "outside");
      await mkdir(join(outside, "data"), { recursive: true });
      await mkdir(join(root, "srv", "apps", "shop"), { recursive: true });
      try {
        await symlink(outside, join(root, "srv", "apps", "shop", "game-data"), "dir");
        symlinkCreated = true;
        await mkdir(a4, { recursive: true });
        await writeFile(
          join(a4, "state.json"),
          JSON.stringify({
            status: "aborted",
            toRuntime: "docker",
            toRoot: `${posixRoot}/srv/apps/shop/game-data/data`,
          }),
          "utf8",
        );
      } catch {
        // Windows without Developer Mode / symlink privilege: symlink check still verified statically above.
      }

      // Rewrite /srv references in the rendered script to the temp root (exact same logic).
      const sandboxed = [
        `PATH='${toPosix(stubBin)}:'"$PATH"`,
        script.replaceAll("/srv", `${posixRoot}/srv`),
      ].join("\n");

      const { stdout } = await execFileAsync(SH_BIN, ["-c", sandboxed]);
      const duCalls = (await readFile(duLog, "utf8"))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      // du MUST NEVER be called on "/", "..", or the symlinked parent path.
      expect(duCalls).not.toContain("/");
      expect(duCalls.some((p) => p.includes(".."))).toBe(false);
      expect(duCalls).not.toContain(`${posixRoot}/srv/apps/shop/game-data/data`);
      // du IS called for the legitimate attempt 3 root.
      expect(duCalls).toContain(`${posixRoot}/srv/gamesrv/shop`);
      expect(stdout).toContain("m-20261218-000003");
      expect(stdout).not.toContain("m-20261218-000001");
      expect(stdout).not.toContain("m-20261218-000002");
      if (symlinkCreated) {
        // Attempt 4's dest_bytes must be 0 because its parent component is a symlink.
        const a4Line = stdout.split(/\r?\n/).find((line) => line.includes("m-20261218-000004"));
        if (a4Line !== undefined) {
          expect(a4Line.split("\t")[5]).toBe("0");
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("includes active migration step and aborted copy in componentStatusReport on an own server", async () => {
    const deps = await createTestPhaseDeps({});
    const plan = gamePlan({
      runtime: "linuxgsm",
      own: true,
      step: "cut-over",
      withArchive: true,
    });
    const app = plan.app.name;
    await recordOwnServer(deps.paths, { host: SERVER_IPV4, port: 22, user: "root", agent: true });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "test deploy key");

    const remote: RemoteExec = {
      host: SERVER_IPV4,
      async run(command) {
        if (command.includes("privilege")) {
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        }
        if (command.includes("game-migrations")) {
          return {
            exitCode: 0,
            stdout: `attempt\tm-20261217-001122\taborted\tlinuxgsm\t/srv/gamesrv/${app}\t104857600\t0\n`,
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: "ActiveState=active\nSubState=running\nTasksCurrent=2\n",
          stderr: "",
        };
      },
    };

    const report = await componentStatusReport(deps, plan, {
      services: { remote: () => remote },
    });
    const text = report.lines.join("\n");
    expect(report.gameMigration?.active?.step).toBe("cut-over");
    expect(text).toContain("step: cut-over");
    expect(text).toContain("5.0 GB");
    expect(text).toContain("aborted");
    expect(text).toContain("m-20261217-001122");
    expect(text).toContain("100.0 MB");
    expect(text).toContain("opscrew game migrate --discard");
  });
});
