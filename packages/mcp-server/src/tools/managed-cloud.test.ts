/**
 * The tools on an app that AWS, Azure or Google Cloud runs (issue #531), each called as a client
 * calls it: the reads go to the cloud, and what OpsCrew doesn't do there is refused plainly.
 */
import { mkdir } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  forbiddenFetch,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedRunner,
} from "@opscrew/agents/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type OpscrewMcpDeps, resolveMcpDeps } from "../deps";
import { registerAdviseTool } from "./advise";
import { registerDeployTools } from "./deploy";
import { registerDriftTool } from "./drift";
import { registerLogsTool } from "./logs";
import { registerRestoreTool } from "./restore";
import { registerRollbackTool } from "./rollback";
import { registerSnapshotsTool } from "./snapshots";
import { registerStatusTool } from "./status";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** The app deployed on `id`, and a client whose user would approve every dialog. */
async function connect(
  id: (typeof MANAGED_CLOUDS)[number],
  options: ManagedCloudProjectOptions = {},
) {
  const project = await managedCloudProject(id, {
    ...options,
    outputs: { log_analytics_workspace_id: "workspace-1", ...options.outputs },
  });
  const { deps, services } = project;
  await mkdir(deps.paths.projectHomeDir, { recursive: true });
  const input: OpscrewMcpDeps = {
    version: "0.0.0-test",
    env: deps.env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: deps.paths.root,
    clock: deps.clock,
    scanners: () => [],
  };
  const resolved = resolveMcpDeps(input);
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerDriftTool(server, resolved, { services });
  registerStatusTool(server, resolved, { services });
  registerLogsTool(server, resolved, { services });
  registerAdviseTool(server, resolved);
  registerSnapshotsTool(server, resolved);
  registerRestoreTool(server, resolved, {
    services: { ...services, sleep: async () => undefined },
  });
  registerRollbackTool(server, resolved);
  registerDeployTools(server, resolved);
  const dialogs: string[] = [];
  const client = new Client(
    { name: "opscrew-test", version: "0.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler("elicitation/create", async (request) => {
    dialogs.push(JSON.stringify(request.params));
    return { action: "accept", content: { confirmation: "shop-api-drill" } };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    return { isError: result.isError === true, text };
  };
  return { ...project, call, dialogs };
}

const methods = (calls: readonly { method: string }[]) => calls.map((call) => call.method);

describe.each(MANAGED_CLOUDS)("the MCP tools on %s", (id) => {
  const { name, compute } = CLOUD_FACTS[id];

  it("opscrew_drift reads the cloud, and applies nothing", async () => {
    const { call, engine } = await connect(id);
    const { isError, text } = await call("opscrew_drift");
    expect(text).not.toContain("Nothing is deployed yet");
    expect(isError).toBe(false);
    expect(engine.planned.map((plan) => plan.refreshOnly)).toContain(true);
    expect(engine.applied).toBe(0);
  });

  it("opscrew_status shows the cloud's compute", async () => {
    const { call, cloud } = await connect(id);
    const { isError, text } = await call("opscrew_status");
    expect(isError).toBe(false);
    expect(text).toContain(compute);
    expect(methods(cloud.calls)).toEqual(["readStatus"]);
  });

  it("opscrew_logs reads the cloud's log store, and refuses what it can't do there", async () => {
    const { call, cloud } = await connect(id);
    const { isError, text } = await call("opscrew_logs", { since: "15m" });
    expect(isError).toBe(false);
    expect(text).toContain("ready on 3000");
    expect(methods(cloud.calls)).toEqual(["readLogs"]);
    for (const args of [{ service: "worker" }, { failed: true }]) {
      expect((await call("opscrew_logs", args)).isError).toBe(true);
    }
    expect(cloud.calls).toHaveLength(1);
  });

  it("opscrew_advise reads the cloud's scaling", async () => {
    const { call, cloud } = await connect(id, {
      ...(id === "aws"
        ? {
            setFlags: [
              "compute.minCopies=1",
              "compute.maxCopies=4",
              "compute.cpuTargetPercent=70",
              "pins.budgetCapUsd=400",
            ],
          }
        : {}),
      cloud: { readScaling: async () => ({ atMostSince: "2026-01-01T00:00:00.000Z" }) },
    });
    const { isError, text } = await call("opscrew_advise");
    expect(isError).toBe(false);
    expect(text).toContain("size.app.autoscale-at-most");
    expect(methods(cloud.calls)).toEqual(["readScaling"]);
  });

  it("opscrew_snapshots lists the cloud's backups", async () => {
    const { call, cloud } = await connect(id);
    const { isError, text } = await call("opscrew_snapshots");
    expect(isError).toBe(false);
    expect(text).toContain("backup-1");
    expect(text).toContain(`on ${name}`);
    expect(methods(cloud.calls)).toEqual(["listSnapshots"]);
  });

  it("opscrew_secure says who runs the servers", async () => {
    const { call } = await connect(id);
    const { text } = await call("opscrew_secure", { offline: true });
    expect(text).toContain("SECURITY_REPORT.md");
    expect(text).not.toMatch(/know the server's address/);
  });

  it("opscrew_restore drills a backup once <app>-drill is typed, and leaves no server", async () => {
    const { cloud: servers, servers: there } = fakeDatabaseServers();
    const { call, dialogs, engine } = await connect(id, { cloud: servers });
    Object.assign(engine.outputs, DATA_TASK_OUTPUTS);
    const { isError, text } = await call("opscrew_restore", { drill: true });
    expect(text).toContain("The snapshot backup-1 restored");
    expect(isError).toBe(false);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toContain("an hour");
    expect(there).toEqual([]);
  });

  it("opscrew_restore changes nothing for a backup the cloud doesn't have", async () => {
    const { cloud: servers } = fakeDatabaseServers();
    const { call, dialogs, engine } = await connect(id, { cloud: servers });
    Object.assign(engine.outputs, DATA_TASK_OUTPUTS);
    const { isError, text } = await call("opscrew_restore", { id: "20261011T110000Z" });
    expect(isError).toBe(true);
    expect(text).toContain(`no snapshot 20261011T110000Z on ${name}. Nothing was changed.`);
    expect(dialogs).toEqual([]);
  });

  it("opscrew_rollback is refused plainly, asking nothing", async () => {
    const { call, cloud, dialogs } = await connect(id);
    const { isError, text } = await call("opscrew_rollback");
    expect(isError).toBe(true);
    expect(text).toContain(`on ${name}. Nothing was changed.`);
    expect(text).toContain("git revert");
    expect(dialogs).toEqual([]);
    expect(cloud.calls).toEqual([]);
  });
});
