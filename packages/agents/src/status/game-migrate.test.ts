import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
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
} from "./game-migrate";
import { componentStatusReport } from "./run";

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
        "attempt\tm-20261218-1a2b3c\taborted\tlinuxgsm\t/etc/passwd\t1024\t0",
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
