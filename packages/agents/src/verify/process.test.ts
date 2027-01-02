import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandResult, FetchLike, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  type HealthCheck,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { createTestPhaseDeps, ScriptedRunner, type TestPhaseDeps } from "../testing";
import { SERVER, SERVER_IPV4, testPlan } from "./__fixtures__/plan";
import { appInspectCommand, appProcessCheck, parseAppInspect } from "./process";
import { runVerify } from "./run";

const NOW = "2026-10-11T12:00:00.000Z";
const RUN_URL = "https://github.com/acme/bot/actions/runs/77";

/** A valid no-web deploy plan on a created server (recreate, dns.provider: none). */
function noWebPlan(
  healthCheck: HealthCheck = { kind: "process" },
  options: { ip?: boolean; name?: string } = {},
): DeployPlan {
  const base = testPlan({ domain: undefined, ip: options.ip ?? true });
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...appRest, name: options.name ?? "bot", healthCheck },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: { provider: "none", proxied: false, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}

function fakeShell(
  handler: (command: string) => CommandResult | Promise<CommandResult>,
  host = SERVER_IPV4,
): { remote: RemoteExec; commands: string[] } {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host,
    run: async (command) => {
      commands.push(command);
      return handler(command);
    },
  };
  return { remote, commands };
}

function fakeGitHubFetch(
  runs: { status: string; conclusion: string | null; createdAt?: string }[] = [
    { status: "completed", conclusion: "success", createdAt: "2026-10-11T11:30:00Z" },
  ],
): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = async (input) => {
    const url = String(input);
    urls.push(url);
    const parsed = new URL(url);
    if (parsed.host !== "api.github.com") {
      throw new Error(`Unexpected HTTP request for a no-web app: ${url}`);
    }
    if (parsed.pathname === "/repos/acme/bot") {
      return Response.json({ default_branch: "main", private: true });
    }
    return Response.json({
      workflow_runs: runs.map((run, i) => ({
        id: 77 - i,
        status: run.status,
        conclusion: run.conclusion,
        html_url: RUN_URL,
        head_sha: "abc123",
        created_at: run.createdAt ?? "2026-10-11T11:30:00Z",
      })),
    });
  };
  return { fetch, urls };
}

async function setupNoWeb(
  plan: DeployPlan,
  options: { ip?: boolean; deployKey?: boolean } = {},
): Promise<TestPhaseDeps> {
  const token = fakeSecret("github-token");
  const root = await mkdtemp(join(tmpdir(), "opscrew-verify-noweb-"));
  const deps = await createTestPhaseDeps({
    root,
    env: {
      OPSCREW_HOME: join(root, ".home-opscrew"),
      GITHUB_TOKEN: token,
    },
    runner: new ScriptedRunner((command, args) =>
      command === "git" && args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/bot.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "unexpected command" },
    ),
    clock: { now: () => new Date(NOW) },
  });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  if (options.ip !== false) await recordServerAddress(deps.paths, SERVER);
  if (options.deployKey !== false) {
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "dummy-test-key\n");
  }
  return deps;
}

describe("parseAppInspect", () => {
  it("parses running container output with and without Docker health status", () => {
    expect(parseAppInspect("running false 0 \n")).toEqual({
      status: "running",
      restarting: false,
      restartCount: 0,
    });
    expect(parseAppInspect("running false 0 healthy\n")).toEqual({
      status: "running",
      restarting: false,
      restartCount: 0,
      health: "healthy",
    });
    expect(parseAppInspect("running false 2 unhealthy\n")).toEqual({
      status: "running",
      restarting: false,
      restartCount: 2,
      health: "unhealthy",
    });
    expect(parseAppInspect("running false 0 none\n")).toEqual({
      status: "running",
      restarting: false,
      restartCount: 0,
    });
    expect(parseAppInspect("restarting true 4 \n")).toEqual({
      status: "restarting",
      restarting: true,
      restartCount: 4,
    });
    expect(parseAppInspect("exited false 0  start-error\n")).toEqual({
      status: "exited",
      restarting: false,
      restartCount: 0,
      startError: true,
    });
    expect(parseAppInspect("running false 0 starting word=down\n word=working\n")).toMatchObject({
      health: "starting",
      word: "working",
    });
    expect(parseAppInspect("garbage")).toBeUndefined();
  });
});

describe("appProcessCheck", () => {
  it.each([
    { exitCode: 0, status: "pass", message: "active and has live tasks" },
    { exitCode: 1, status: "fail", message: "Could not confirm live tasks" },
    { exitCode: 3, status: "fail", message: "is not active" },
    { exitCode: 255, status: "fail", message: "SSH" },
    { exitCode: 0, timedOut: true, status: "fail", message: "timed out" },
    { exitCode: undefined, status: "fail", message: "SSH" },
  ])(
    "checks the native LinuxGSM process without a container (exit $exitCode, $message)",
    async (sample) => {
      const plan = DeployPlanSchema.parse({
        ...noWebPlan(),
        gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
      });
      const shell = fakeShell(() => {
        if (sample.exitCode === undefined) throw new Error("private server output");
        return {
          exitCode: sample.exitCode,
          timedOut: sample.timedOut ?? false,
          stdout: "",
          stderr: "private server output",
        };
      });
      const check = await appProcessCheck(shell.remote, plan);
      expect(shell.commands).toHaveLength(1);
      expect(shell.commands[0]).toContain("systemctl is-active");
      expect(shell.commands[0]).toContain("opscrew-gamesrv-bot.service");
      expect(shell.commands[0]).not.toContain("docker");
      expect(check.status).toBe(sample.status);
      expect(check.message).toContain("opscrew-gamesrv-bot.service");
      expect(check.message).toContain(sample.message);
      if (sample.status === "fail") expect(check.remediation).toContain("opscrew verify");
      expect(JSON.stringify(check)).not.toContain("private server output");
    },
  );

  it("runs one docker inspect for the app container and passes when running with 0 restarts", async () => {
    const plan = noWebPlan({ kind: "process" });
    const shell = fakeShell(() => ({ exitCode: 0, stdout: "running false 0 \n", stderr: "" }));
    const result = await appProcessCheck(shell.remote, plan);

    expect(shell.commands).toEqual([appInspectCommand("bot")]);
    expect(shell.commands[0]).toContain('ids="$(docker ps -aq');
    expect(shell.commands[0]).toContain(
      "docker inspect --format '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}{{if .State.Error}} start-error{{end}}'",
    );
    expect(result).toMatchObject({
      id: "app-running",
      title: "The app's process runs",
      status: "pass",
    });
  });

  it("warns when the container is running but restarted since the last deploy", async () => {
    const plan = noWebPlan({ kind: "process" });
    const shell = fakeShell(() => ({ exitCode: 0, stdout: "running false 3 \n", stderr: "" }));
    const result = await appProcessCheck(shell.remote, plan);

    expect(result.status).toBe("warn");
    expect(result.message).toContain("3 times");
    expect(result.remediation).toContain("opscrew logs");
  });

  it("fails with remediation when the container exited or is restarting", async () => {
    const plan = noWebPlan({ kind: "process" });

    const exited = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "exited false 1  start-error\n", stderr: "" }))
        .remote,
      plan,
    );
    expect(exited.status).toBe("fail");
    expect(exited.message).toContain("exited");
    expect(exited.remediation).toContain("opscrew logs");

    const restarting = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "restarting true 2 \n", stderr: "" })).remote,
      plan,
    );
    expect(restarting.status).toBe("fail");
    expect(restarting.message).toContain("restarting");
    expect(restarting.remediation).toContain("opscrew logs");
  });

  it("warns about a container someone stopped, whatever its check", async () => {
    for (const check of [
      { kind: "process" },
      { kind: "command", command: "node health.js" },
      { kind: "linuxgsm" },
    ] as const) {
      const result = await appProcessCheck(
        fakeShell(() => ({ exitCode: 0, stdout: "exited false 0 unhealthy\n", stderr: "" })).remote,
        noWebPlan(check),
      );
      expect(result.status).toBe("warn");
      expect(result.remediation).toContain("opscrew start");
    }
  });

  it("fails for a stopped app that OpsCrew holds or whose data is locked, with what goes on", async () => {
    const plan = noWebPlan();
    const seen = async (held: CommandResult | undefined, crypt = "unlocked", encrypted = false) => {
      const shell = fakeShell((command) => {
        if (command.includes("docker inspect"))
          return { exitCode: 0, stdout: "exited false 0 \n", stderr: "" };
        if (command.includes("mountpoint"))
          return { exitCode: 0, stdout: `${crypt}\n`, stderr: "" };
        return held ?? { exitCode: 0, stdout: "", stderr: "" };
      });
      const { status, message, remediation } = await appProcessCheck(
        shell.remote,
        encrypted ? { ...plan, dataEncryption: { mode: "luks2" } as never } : plan,
        { flag: " --env staging" },
      );
      return { status, text: `${message} ${remediation}` };
    };
    const held = (text: string) => ({ exitCode: 0, stdout: `held ${text}\n`, stderr: "" });
    for (const [hold, next] of [
      ["restore", "opscrew restore <id> --env staging"],
      ["rotation abc", "opscrew rotate <name> --env staging --undo"],
      ["move abc", "opscrew status --env staging"],
      ["promotion db:1", "opscrew db promote --env staging"],
      ["encryption locked", "opscrew unlock --env staging"],
      ["something new", "Update OpsCrew"],
    ] as const) {
      const { status, text } = await seen(held(hold));
      expect(status).toBe("fail");
      expect(text).toContain(next);
      expect(text).not.toContain("opscrew start");
      expect(text).not.toContain("someone stopped");
    }
    // `opscrew start` passes this hold, and data that is open.
    expect((await seen(held("encryption abc"), "unlocked", true)).status).toBe("warn");
    expect((await seen(undefined, "unlocked", true)).status).toBe("warn");
    const locked = await seen(undefined, "locked", true);
    expect(locked.status).toBe("fail");
    expect(locked.text).toContain("opscrew unlock --env staging");
    const moving = await seen(undefined, "moving", true);
    expect(moving.status).toBe("fail");
    expect(moving.text).toContain("opscrew provision --env staging");
    // Not known is not fine.
    expect((await seen({ exitCode: 255, stdout: "", stderr: "" })).status).toBe("fail");
  });

  it("for kind=linuxgsm, tells a running game from one that installs, was stopped or is down", async () => {
    const seen = async (stdout: string) => {
      const shell = fakeShell(() => ({ exitCode: 0, stdout, stderr: "" }));
      const { status, message } = await appProcessCheck(
        shell.remote,
        noWebPlan({ kind: "linuxgsm" }),
      );
      expect(shell.commands[0]).toContain(".State.Health.Log");
      return [status, message];
    };
    expect(await seen("running false 0 healthy word=running\n")).toEqual([
      "pass",
      "LinuxGSM's game runs in the app's container, with no restarts since the last deploy.",
    ]);
    expect((await seen("running false 2 healthy word=running\n"))[0]).toBe("warn");
    const working = await seen("running false 0 starting word=down\n word=working\n");
    expect(working).toEqual(["warn", expect.stringContaining("installing, updating or starting")]);
    const stopped = await seen("running false 0 unhealthy word=stopped\n");
    expect(stopped).toEqual(["warn", expect.stringContaining("LinuxGSM's `stop`")]);
    const down = await seen("running false 0 unhealthy word=down\n");
    expect(down).toEqual(["fail", expect.stringContaining("does not run in it")]);
    expect((await seen("running false 0 \n"))[1]).toContain("no health status");
  });

  it("for kind=command, passes when healthy, warns on restarts, and fails when unhealthy or starting", async () => {
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });

    const healthy = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "running false 0 healthy\n", stderr: "" })).remote,
      plan,
    );
    expect(healthy.status).toBe("pass");
    expect(healthy.message).toContain("healthy");

    const restarted = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "running false 1 healthy\n", stderr: "" })).remote,
      plan,
    );
    expect(restarted.status).toBe("warn");
    expect(restarted.message).toContain("1 time");

    const unhealthy = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "running false 0 unhealthy\n", stderr: "" })).remote,
      plan,
    );
    expect(unhealthy.status).toBe("fail");
    expect(unhealthy.message).toContain("unhealthy");
    expect(unhealthy.message).toContain("python -m bot.health");
    expect(unhealthy.remediation).toContain("python -m bot.health");

    const starting = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "running false 0 starting\n", stderr: "" })).remote,
      plan,
    );
    expect(starting.status).toBe("fail");
    expect(starting.message).toContain("still starting");
    expect(starting.remediation).toContain("Wait a minute");

    const missingHealth = await appProcessCheck(
      fakeShell(() => ({ exitCode: 0, stdout: "running false 0 \n", stderr: "" })).remote,
      plan,
    );
    expect(missingHealth.status).toBe("fail");
    expect(missingHealth.message).toContain("no health status");
    expect(missingHealth.remediation).toContain("Push a deploy");
  });

  it("fails cleanly when the container is missing, SSH fails, or no shell is available", async () => {
    const plan = noWebPlan({ kind: "process" });

    const missing = await appProcessCheck(
      fakeShell(() => ({ exitCode: 1, stdout: "", stderr: "no app container" })).remote,
      plan,
    );
    expect(missing.status).toBe("fail");
    expect(missing.message).toContain("No app container");

    const sshError = await appProcessCheck(
      fakeShell(() => ({ exitCode: 255, stdout: "", stderr: "connection refused" })).remote,
      plan,
    );
    expect(sshError.status).toBe("fail");
    expect(sshError.message).toContain("exit code 255");

    const noShell = await appProcessCheck(undefined, plan);
    expect(noShell.status).toBe("fail");
    expect(noShell.message).toContain("no SSH login");
  });
});

describe("runVerify for an app without a web process (FR-6810)", () => {
  it("skips site checks with one reason, runs app-running and deploy-run, sets firstDeployAt and no URL", async () => {
    const plan = noWebPlan({ kind: "process" });
    const deps = await setupNoWeb(plan);
    const github = fakeGitHubFetch();
    const shell = fakeShell(() => ({ exitCode: 0, stdout: "running false 0 \n", stderr: "" }));

    const result = await runVerify(deps, {
      fetch: github.fetch,
      remote: () => shell.remote,
      resolver: {
        resolve4: async () => {
          throw new Error("DNS should not be queried for a no-web app");
        },
        resolve6: async () => {
          throw new Error("DNS should not be queried for a no-web app");
        },
      },
      tlsConnect: async () => {
        throw new Error("TLS should not be checked for a no-web app");
      },
      tcpConnect: async () => {
        throw new Error("TCP origin check should not run for a no-web app");
      },
    });

    expect(result.passed).toBe(true);
    expect(result.url).toBeUndefined();
    expect(result.runbookPath).toBe("opscrew/RUNBOOK.md");
    // The container, and Docker's version (#653).
    expect(shell.commands).toHaveLength(2);
    expect(github.urls.every((u) => u.startsWith("https://api.github.com/"))).toBe(true);

    const skippedIds = [
      "dns-records",
      "tls-certificate",
      "http-redirect",
      "health-endpoint",
      "security-headers",
      "env-file-not-served",
      "git-config-not-served",
      "origin-not-direct",
    ];
    for (const id of skippedIds) {
      const check = result.checks.find((c) => c.id === id);
      expect(check, `missing skipped check ${id}`).toBeDefined();
      expect(check?.status).toBe("skip");
      expect(check?.message).toContain("the app has no web process");
    }

    expect(result.checks.find((c) => c.id === "app-running")).toMatchObject({
      title: "The app's process runs",
      status: "pass",
    });
    expect(result.checks.find((c) => c.id === "deploy-run")).toMatchObject({
      status: "pass",
    });

    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.deployment.firstDeployAt).toBe("2026-10-11T11:30:00.000Z");
    expect(saved.deployment.url).toBeUndefined();
    expect((await deps.state.read()).phases.verify?.status).toBe("ok");
  });

  it("fails verify when the command health check is unhealthy and leaves plan.yaml untouched", async () => {
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });
    const deps = await setupNoWeb(plan);
    const github = fakeGitHubFetch();
    const shell = fakeShell(() => ({
      exitCode: 0,
      stdout: "running false 0 unhealthy\n",
      stderr: "",
    }));

    const result = await runVerify(deps, {
      fetch: github.fetch,
      remote: () => shell.remote,
    });

    expect(result.passed).toBe(false);
    expect(result.checks.find((c) => c.id === "app-running")?.status).toBe("fail");
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.deployment.firstDeployAt).toBeUndefined();
    expect(saved.deployment.url).toBeUndefined();
    expect((await deps.state.read()).phases.verify?.status).toBe("failed");
  });

  it("refuses with PHASE_PRECONDITION when the server address is unknown on this computer", async () => {
    const plan = noWebPlan({ kind: "process" }, { ip: false });
    const deps = await setupNoWeb(plan, { ip: false });
    await expect(runVerify(deps, { fetch: fakeGitHubFetch().fetch })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
  });
});
