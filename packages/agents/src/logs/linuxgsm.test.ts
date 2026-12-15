import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { linuxGsmService } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { createTestPhaseDeps, ownPlan, testPlan } from "../testing";
import { journalctlArgs, journalLogLine } from "./commands";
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

function fakeRemote(handler: (command: string) => CommandResult): {
  remote: RemoteExec;
  commands: string[];
} {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.42",
    async run(command) {
      commands.push(command);
      return handler(command);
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

  it("parses journalctl short-iso-precise lines and rejects invalid unit names", () => {
    expect(
      journalLogLine("2026-12-15T10:15:30.123456+0000 host armarserver[42]: failed to bind"),
    ).toEqual({
      stream: "stdout",
      time: "2026-12-15T10:15:30.123456Z",
      line: "host armarserver[42]: failed to bind",
    });
    expect(journalLogLine("-- No entries --")).toBeUndefined();
    expect(() => journalctlArgs("bad;rm -rf /", { tail: 20 })).toThrow(OpsCrewError);
  });

  it("reads bounded, redacted journal lines for a failed first start before any deploy PR exists", async () => {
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
      "journalctl -u opscrew-gamesrv-arma.service --no-pager --output=short-iso-precise -n 2 --since @1797335100",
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

  it("reports a clear redacted error when systemd journalctl is unavailable", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-lgsm-nojournal-"));
    const deps = await createTestPhaseDeps({ root });
    const plan = nativeLinuxGsmPlan();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.42" });
    const { remote } = fakeRemote(() => ({
      exitCode: 127,
      stdout: "",
      stderr: "sh: 1: journalctl: not found\n",
    }));

    await expect(
      readLogs(deps, plan, { services: { remote: () => remote } }),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("opscrew-gamesrv-arma.service"),
    });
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
