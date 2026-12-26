import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { APP_KAMAL_PROXY_SERVICE, EDGE_PROJECT } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type HealthCheck,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ED25519_FINGERPRINT, ownProject, provisionOwn } from "../drift/__fixtures__/own-project";
import { recordOwnServer, recordServerAddress } from "../shared";
import { createTestPhaseDeps, ownPlan, SERVER_IPV4, testPlan } from "../testing";
import {
  componentStatus,
  componentStatusLines,
  plannedComponents,
  serviceContainers,
} from "./components";
import { componentStatusReport, readComponentStatus } from "./run";

/** A deployed no-web plan with a worker and PostgreSQL. */
function noWebPlan(healthCheck: HealthCheck = { kind: "process" }): DeployPlan {
  const base = testPlan({ deployed: true });
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...appRest, name: "bot", healthCheck },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: { provider: "none", proxied: false, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
    deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    processes: {
      workers: [{ name: "worker", command: "node worker.js", source: "procfile", count: 1 }],
      cron: [],
    },
  });
}

function linuxGsmPlan(own = false): DeployPlan {
  const base = noWebPlan();
  return DeployPlanSchema.parse({
    ...base,
    target: own ? ownPlan().target : base.target,
    processes: { workers: [], cron: [] },
    services: [],
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
  });
}

function fakeDockerPs(stdout: string) {
  const commands: string[] = [];
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command: string): Promise<CommandResult> => {
      commands.push(command);
      return { exitCode: 0, stdout, stderr: "" };
    },
  });
  return { remote, commands };
}

describe("status for an app without a web process (FR-6811)", () => {
  it("reports the native LinuxGSM unit and its live tasks instead of a missing container", async () => {
    const plan = linuxGsmPlan();
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "test deploy key");
    const { remote, commands } = fakeDockerPs("");
    const status = await readComponentStatus(deps, plan, { services: { remote } });
    const lines = componentStatusLines(plan, status).join("\n");
    expect(lines).toContain("opscrew-gamesrv-bot.service");
    expect(lines).toContain("running");
    expect(lines).toContain("is active and has live tasks");
    expect(lines).not.toContain("no container");
    expect(commands.join("\n")).toContain("TasksCurrent");
    expect(commands.join("\n")).not.toContain("docker");
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({ kind: "remote-exec", target: "server" }),
    );
  });

  it("explains where to check LinuxGSM when this computer has no server login", async () => {
    const plan = linuxGsmPlan();
    const deps = await createTestPhaseDeps();
    await expect(readComponentStatus(deps, plan)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew provision"),
    });
    const report = await componentStatusReport(deps, plan);
    expect(report.lines.join("\n")).toContain("opscrew provision");
    expect(deps.audit.entries).not.toContainEqual(expect.objectContaining({ kind: "remote-exec" }));
  });

  it("shows a failed LinuxGSM check and its redacted next step on an own server", async () => {
    const plan = linuxGsmPlan(true);
    const deps = await createTestPhaseDeps();
    await recordOwnServer(deps.paths, { host: SERVER_IPV4, port: 22, user: "root", agent: true });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "test deploy key");
    deps.redactor.addLiteral("on the server", "test");
    const remote = (host: string): RemoteExec => ({
      host,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "private server output" }),
    });
    const report = await componentStatusReport(deps, plan, { services: { remote } });
    const lines = report.lines.join("\n");
    expect(lines).toContain(
      "LinuxGSM (opscrew-gamesrv-bot.service): unconfirmed\n    Could not confirm live tasks",
    );
    expect(lines).toContain("systemctl status opscrew-gamesrv-bot.service");
    expect(lines).toContain("opscrew verify");
    expect(lines).toContain("[REDACTED:test]");
    expect(lines).not.toMatch(/on the server|private server output/);
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        target: "own server",
        action: expect.stringContaining("LinuxGSM"),
      }),
    );
  });

  it("names app 'the app's process' in plannedComponents and leaves web plans unchanged", () => {
    expect(plannedComponents(noWebPlan({ kind: "process" }))[0]).toEqual({
      service: "app",
      what: "the app's process",
    });
    expect(plannedComponents(testPlan())[0]).toEqual({
      service: "app",
      what: "the web process",
    });
  });

  it("expects no app-proxy and flags a leftover kamal-proxy as stray", () => {
    const plan = noWebPlan({ kind: "process" });
    const clean = componentStatus(
      plan,
      serviceContainers("bot", [
        { name: "bot-app-1", running: true, networks: ["bot_internal"] },
        { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
        { name: "bot-db-1", running: true, networks: ["bot_internal"] },
      ]),
    );
    expect(clean.missingAppProxy).toBeUndefined();
    expect(clean.others).toEqual([]);

    const leftover = componentStatus(
      plan,
      serviceContainers("bot", [
        { name: "bot-app-1", running: true, networks: ["bot_internal"] },
        {
          name: `bot-${APP_KAMAL_PROXY_SERVICE}-1`,
          running: true,
          networks: ["bot_internal", EDGE_PROJECT],
        },
      ]),
    );
    expect(leftover.missingAppProxy).toBeUndefined();
    expect(leftover.others).toEqual([APP_KAMAL_PROXY_SERVICE]);
  });

  it("renders component lines for healthCheck.kind = process (snapshot)", () => {
    const plan = noWebPlan({ kind: "process" });
    const beforeDeploy = componentStatusLines(plan, undefined);
    const running = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [
          { name: "bot-app-1", running: true, networks: ["bot_internal"] },
          { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
          { name: "bot-db-1", running: true, networks: ["bot_internal"] },
        ]),
      ),
    );
    const stopped = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [
          { name: "bot-app-1", running: false, networks: ["bot_internal"] },
          { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
          { name: "bot-db-1", running: true, networks: ["bot_internal"] },
        ]),
      ),
    );

    expect({ beforeDeploy, running, stopped }).toMatchSnapshot();
  });

  it("renders component lines for healthCheck.kind = command with Docker health status (snapshot)", () => {
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });
    const healthy = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [
          { name: "bot-app-1", running: true, networks: ["bot_internal"], health: "healthy" },
          { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
          { name: "bot-db-1", running: true, networks: ["bot_internal"] },
        ]),
      ),
    );
    const unhealthy = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [
          { name: "bot-app-1", running: true, networks: ["bot_internal"], health: "unhealthy" },
          { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
          { name: "bot-db-1", running: true, networks: ["bot_internal"] },
        ]),
      ),
    );
    const starting = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [
          { name: "bot-app-1", running: true, networks: ["bot_internal"], health: "starting" },
          { name: "bot-worker-1", running: true, networks: ["bot_internal"] },
          { name: "bot-db-1", running: true, networks: ["bot_internal"] },
        ]),
      ),
    );

    expect({ healthy, unhealthy, starting }).toMatchSnapshot();
  });

  it("shows LinuxGSM's game's health as a command's (#650)", () => {
    const plan = noWebPlan({ kind: "linuxgsm" });
    const lines = componentStatusLines(
      plan,
      componentStatus(
        plan,
        serviceContainers("bot", [{ name: "bot-app-1", running: true, health: "unhealthy" }]),
      ),
    );
    expect(lines.join("\n")).toContain("unhealthy");
  });

  it("reads Docker health status from docker ps when healthCheck.kind = command", async () => {
    const deps = await createTestPhaseDeps();
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const ssh = fakeDockerPs(
      [
        "bot-app-1|running|bot_internal|Up 5 minutes (healthy)",
        "bot-worker-1|running|bot_internal|Up 5 minutes",
        "bot-db-1|running|bot_internal|Up 5 minutes (healthy)",
      ].join("\n"),
    );

    const status = await readComponentStatus(deps, plan, { services: { remote: ssh.remote } });
    expect(ssh.commands[0]).toContain("{{.Names}}|{{.State}}|{{.Networks}}|{{.Status}}");
    expect(status.components[0]).toMatchObject({
      service: "app",
      what: "the app's process",
      containers: 1,
      running: 1,
      health: "healthy",
    });
    expect(status.missingAppProxy).toBeUndefined();
    expect(componentStatusLines(plan, status)).toContain(
      "  The app's process (app): running (healthy)",
    );
  });

  it.skipIf(!findExecutable("git"))(
    "audits the read-only health check SSH call on an own server when healthCheck.kind = command",
    async () => {
      const base = ownPlan({ deployed: true });
      const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
      const plan = DeployPlanSchema.parse({
        ...base,
        app: {
          ...appRest,
          name: "bot",
          healthCheck: { kind: "command", command: "python -m bot.health" },
        },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false, www: false },
        security: { ...base.security, httpAllowedFrom: "any" },
        deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      });
      const s = await ownProject({ plan });
      await provisionOwn(s);
      s.host.facts = {
        ...s.host.facts,
        containers: [{ name: "bot-app-1", project: "bot", ports: "", running: true }],
      };
      const status = await readComponentStatus(s.deps, plan, {
        hostKey: ED25519_FINGERPRINT,
        services: {
          ...s.services,
          remote: (host: string): RemoteExec => ({
            host,
            run: async () => ({
              exitCode: 0,
              stdout: "running false 0 healthy\n",
              stderr: "",
            }),
          }),
        },
      });
      expect(status.components[0]).toMatchObject({
        service: "app",
        what: "the app's process",
        health: "healthy",
      });
      expect(s.deps.audit.entries).toContainEqual(
        expect.objectContaining({
          kind: "remote-exec",
          action: "check the app's container health (read-only)",
          target: "own server",
          decision: "allow",
        }),
      );
    },
  );
});
