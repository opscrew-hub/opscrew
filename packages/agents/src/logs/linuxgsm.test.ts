import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import type { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { linuxGsmService } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServer, recordServerAddress } from "../shared";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeHostServer,
  freshFacts,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  testPlan,
} from "../testing";
import { journalHelperCommand, journalLogLine } from "./commands";
import { gameLineText } from "./lines";
import { logPart, logParts } from "./parts";
import { readLogs } from "./read";

function nativeLinuxGsmPlan(own = false): DeployPlan {
  const base = own ? ownPlan({ domain: undefined }) : testPlan({ domain: undefined });
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return {
    ...base,
    app: {
      ...appRest,
      name: "arma",
      healthCheck: { kind: "process" },
    },
    dns: { provider: "none", proxied: false, www: false },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
    },
  };
}

function fakeRemote(
  handler: (
    command: string,
    options?: Parameters<RemoteExec["run"]>[1],
  ) => CommandResult | Promise<CommandResult>,
): {
  remote: RemoteExec;
  commands: string[];
} {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.42",
    async run(command, options) {
      commands.push(command);
      return handler(command, options);
    },
  };
  return { remote, commands };
}

async function collectLines(read: Awaited<ReturnType<typeof readLogs>>) {
  const lines = [];
  for await (const line of read) lines.push(line);
  return lines;
}

describe("native LinuxGSM systemd journal logs (#376)", () => {
  it("resolves app and default service to the native systemd unit while preserving Docker plans", () => {
    const native = nativeLinuxGsmPlan();
    const parts = logParts(native);
    expect(parts.map((p) => p.service)).toContain("app");
    const appPart = logPart(native, "app");
    expect(appPart.systemdUnit).toBe(linuxGsmService(native));
    expect(appPart.systemdUnit).toBe("opscrew-gamesrv-arma.service");

    // Regular Docker web app keeps Docker container lookup with no systemdUnit.
    const dockerApp = logPart(testPlan(), "app");
    expect(dockerApp.systemdUnit).toBeUndefined();
    expect(dockerApp.composeService).toBe("app");
  });

  it("parses UTC journalctl short-iso-precise lines and rejects invalid app names", () => {
    expect(
      journalLogLine("2026-12-15T10:15:30.123456+0000 host armarserver[42]: failed to bind"),
    ).toEqual({
      stream: "stdout",
      time: "2026-12-15T10:15:30.123456Z",
      line: "host armarserver[42]: failed to bind",
    });
    expect(journalLogLine("-- No entries --")).toBeUndefined();
    expect(() => journalHelperCommand("bad;rm -rf /", { tail: 20 })).toThrow();
    // Large --tail values are capped to the helper's 5-digit limit (L6).
    expect(journalHelperCommand("arma", { tail: 100_000 })).toBe(
      "/usr/local/libexec/opscrew-linuxgsm-journal-arma -n 99999",
    );
  });

  it("reads bounded, redacted journal lines through the root-owned helper before any deploy PR exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-logs-"));
    const deps = await createTestPhaseDeps({
      root,
      clock: { now: () => new Date("2026-12-15T12:00:00Z") },
    });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });
    const secret = fakeSecret("cloudflare-token");
    deps.redactor.addLiteral(secret, "app-env");

    const { remote, commands } = fakeRemote(() => ({
      exitCode: 0,
      stdout: [
        "-- Boot abcdef123456 --",
        "2026-12-15T11:50:01.000000+0000 vps systemd[1]: Starting opscrew-gamesrv-arma.service...",
        `2026-12-15T11:50:02.000000+0000 vps armarserver[912]: token=${secret}`,
        "2026-12-15T11:50:03.000000+0000 vps systemd[1]: opscrew-gamesrv-arma.service: Failed with result 'exit-code'.",
      ].join("\n"),
      stderr: "",
    }));

    // Default service (omitting --service) and explicit --service app both work with --tail and --since.
    const read = await readLogs(deps, plan, {
      tail: 2,
      since: "15m",
      services: { remote: () => remote },
    });
    const lines = await collectLines(read);
    expect(commands).toEqual([
      "sudo -n /usr/local/libexec/opscrew-linuxgsm-journal-arma -n 2 --since @1797335100",
    ]);
    expect(read.first).toContain("opscrew-gamesrv-arma.service");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.service).toBe("app");
    expect(lines[0]?.text).not.toContain(secret);
    expect(lines[0]?.text).toContain("[REDACTED");
    expect(lines[1]?.text).toContain("Failed with result 'exit-code'");

    const explicit = await readLogs(deps, plan, {
      service: "app",
      tail: 10,
      services: { remote: () => remote },
    });
    expect(await collectLines(explicit)).toHaveLength(3);
  });

  it("hides a game's first password when LinuxGSM prints the start command", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-first-"));
    const deps = await createTestPhaseDeps({ root });
    const base = nativeLinuxGsmPlan();
    const plan: DeployPlan = {
      ...base,
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "pzserver" } },
    };
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });
    const password = "Zq3x".repeat(8);
    const { remote } = fakeRemote(() => ({
      exitCode: 0,
      stdout: `2026-12-15T11:50:02.000000+0000 vps pzserver[912]: tmux -L "pz" new-session -d "./start-server.sh -servername pzserver -adminpassword ${password}"\n`,
      stderr: "",
    }));
    const read = await readLogs(deps, plan, { tail: 2, services: { remote: () => remote } });
    const [line] = await collectLines(read);
    expect(line?.text).toContain("-adminpassword [REDACTED]");
    expect(line?.text).not.toContain(password);
  });

  it("hides start parameters in the parts that run a game only", () => {
    const line = "usage: --password sesame --port 5432";
    const games = new Set(["app", "zomboid"]);
    for (const service of games) {
      expect(gameLineText(games, service, line)).toBe("usage: --password [REDACTED]");
    }
    expect(gameLineText(games, "db", line)).toBe(line);
    expect(gameLineText(new Set(), "app", line)).toBe(line);
  });

  it("reads through the root-owned helper on an own server", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-own-"));
    const deps = await createTestPhaseDeps({
      root,
      runner: ownRunner(),
      interactive: false,
    });
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "alice",
      agent: true,
      reachable: true,
    });
    const host = new FakeHostServer(freshFacts({ user: "alice", privilege: "sudo" }));
    const { remote, commands } = fakeRemote((command) => {
      if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
      return {
        exitCode: 0,
        stdout: "2026-12-15T11:50:01.000000+0000 vps armarserver[42]: started\n",
        stderr: "",
      };
    });

    const read = await readLogs(deps, nativeLinuxGsmPlan(true), {
      tail: 20,
      hostKey: ED25519_FINGERPRINT,
      services: { own: { host, remote: () => remote } },
    });
    const lines = await collectLines(read);
    expect(commands).toEqual([
      "true",
      "sudo -n /usr/local/libexec/opscrew-linuxgsm-journal-arma -n 20",
    ]);
    expect(lines).toEqual([
      {
        time: "2026-12-15T11:50:01.000000Z",
        service: "app",
        stream: "stdout",
        text: "vps armarserver[42]: started",
      },
    ]);

    // On an own server logged in as root, invoke the helper directly without `sudo -n`.
    const rootDir = await mkdtemp(join(tmpdir(), "opscrew-lgsm-own-root-"));
    const rootDeps = await createTestPhaseDeps({
      root: rootDir,
      runner: ownRunner(),
      interactive: false,
    });
    await recordOwnServer(rootDeps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
    });
    const rootHost = new FakeHostServer(freshFacts({ user: "root", privilege: "root" }));
    const rootRemote = fakeRemote((command) => {
      if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
      return {
        exitCode: 0,
        stdout: "2026-12-15T11:50:01.000000+0000 vps armarserver[42]: started\n",
        stderr: "",
      };
    });
    await collectLines(
      await readLogs(rootDeps, nativeLinuxGsmPlan(true), {
        tail: 20,
        hostKey: ED25519_FINGERPRINT,
        services: { own: { host: rootHost, remote: () => rootRemote.remote } },
      }),
    );
    expect(rootRemote.commands).toEqual([
      "true",
      "/usr/local/libexec/opscrew-linuxgsm-journal-arma -n 20",
    ]);
  });

  it("follows without repeating lines from the last second already read", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-follow-"));
    const deps = await createTestPhaseDeps({ root });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });

    const { remote, commands } = fakeRemote((command, options) => {
      if (command.includes(" -f")) {
        options?.onLine?.(
          "stdout",
          "2026-12-15T11:50:03.200000+0000 vps armarserver[1]: earlier-same-second",
        );
        options?.onLine?.(
          "stdout",
          "2026-12-15T11:50:03.500000+0000 vps armarserver[1]: last-initial-line",
        );
        options?.onLine?.(
          "stdout",
          "2026-12-15T11:50:03.750000+0000 vps armarserver[1]: newer-same-second",
        );
        options?.onLine?.(
          "stdout",
          "2026-12-15T11:50:04.000000+0000 vps armarserver[1]: next-second",
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: [
          "2026-12-15T11:50:03.200000+0000 vps armarserver[1]: earlier-same-second",
          "2026-12-15T11:50:03.500000+0000 vps armarserver[1]: last-initial-line",
        ].join("\n"),
        stderr: "",
      };
    });

    const read = await readLogs(deps, plan, {
      tail: 10,
      follow: true,
      services: { remote: () => remote },
    });
    const lines = await collectLines(read);
    expect(commands[0]).toBe("sudo -n /usr/local/libexec/opscrew-linuxgsm-journal-arma -n 10");
    expect(commands[1]).toContain(
      "sudo -n /usr/local/libexec/opscrew-linuxgsm-journal-arma -n 10 --since @1797335403 -f",
    );
    expect(lines.map((l) => l.text)).toEqual([
      "vps armarserver[1]: earlier-same-second",
      "vps armarserver[1]: last-initial-line",
      "vps armarserver[1]: newer-same-second",
      "vps armarserver[1]: next-second",
    ]);
  });

  it("treats exit 0 with journalctl permission notice and -- No entries -- as COMMAND_FAILED", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-noperm-"));
    const deps = await createTestPhaseDeps({ root });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });
    const { remote } = fakeRemote(() => ({
      exitCode: 0,
      stdout: "-- No entries --\n",
      stderr:
        "Hint: You are currently not seeing messages from other users and the system.\nUsers in groups 'adm', 'systemd-journal' can see all messages.\n",
    }));

    const error = await readLogs(deps, plan, { services: { remote: () => remote } }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("opscrew-gamesrv-arma.service"),
    });
    expect((error as OpsCrewError).hint).toContain(
      "sudo journalctl -u opscrew-gamesrv-arma.service -n 50",
    );
  });

  it("maps missing helper sudo errors on older servers to a plain provision/journalctl hint (L5)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-nojournal-"));
    const deps = await createTestPhaseDeps({ root });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });

    for (const response of [
      { exitCode: 1, stdout: "", stderr: "sudo: a password is required\n" },
      { exitCode: 1, stdout: "", stderr: "sudo: interactive authentication is required\n" },
      {
        exitCode: 1,
        stdout: "",
        stderr: "sudo: I'm sorry deploy. I'm afraid I can't do that\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "sudo: /usr/local/libexec/opscrew-linuxgsm-journal-arma: command not found\n",
      },
      {
        exitCode: 127,
        stdout: "",
        stderr: "sh: 1: /usr/local/libexec/opscrew-linuxgsm-journal-arma: not found\n",
      },
    ]) {
      const { remote } = fakeRemote(() => response);
      const error = await readLogs(deps, plan, { services: { remote: () => remote } }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        code: "COMMAND_FAILED",
        message: expect.stringContaining(
          "cannot read the system journal for opscrew-gamesrv-arma.service",
        ),
      });
      expect((error as OpsCrewError).hint).toContain("opscrew provision");
      expect((error as OpsCrewError).hint).toContain(
        "sudo journalctl -u opscrew-gamesrv-arma.service -n 50",
      );
    }
  });

  it("points --failed users to opscrew logs when no failed-deploy files exist on a native LinuxGSM target", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-failed-"));
    const deps = await createTestPhaseDeps({ root });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });
    const { remote } = fakeRemote(() => ({ exitCode: 3, stdout: "", stderr: "" }));

    const result = await readLogs(deps, plan, {
      failed: true,
      services: { remote: () => remote },
    });
    expect(result.first).toContain("opscrew-gamesrv-arma.service");
    expect(result.first).toContain("opscrew logs");
    expect(await collectLines(result)).toEqual([]);
  });
});
