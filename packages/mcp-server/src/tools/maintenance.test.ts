/**
 * `opscrew_maintenance` (feature 107): a dialog tool. The agents' `maintainApp` is a fake that asks
 * what the real one asks, so these tests show what the user sees and that the model approves nothing.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitResult,
} from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import type { MaintenanceOptions, MaintenanceResult, PhaseDeps } from "@opscrew/agents";
import { forbiddenFetch, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import { OpsCrewError, resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerMaintenanceTool } from "./maintenance";

const fake = vi.hoisted(() => ({ calls: [] as MaintenanceOptions[], changed: false }));
const HASH = sha256Hex("maintenance");

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  return {
    ...agents,
    maintainApp: async (
      deps: PhaseDeps,
      options: MaintenanceOptions,
    ): Promise<MaintenanceResult> => {
      fake.calls.push(options);
      const on = options.verb === "on";
      const decision = await deps.approvals.request({
        kind: "remote-exec",
        title: on
          ? "Close the app shop in prod for maintenance"
          : "Open the app shop in prod after maintenance",
        details: `1. What happens.\nPlan hash: ${HASH}`,
        planHash: HASH,
        ...(on ? { confirmPhrase: "shop" } : {}),
      });
      if (!decision.approved) {
        throw new OpsCrewError("APPROVAL_REFUSED", "The app was not closed.", {
          hint: `pass --approve ${HASH}`,
        });
      }
      fake.changed = true;
      return {
        verb: options.verb,
        environment: "prod",
        closed: on,
        changed: true,
        summary: on ? "Closed the app shop in prod." : "Opened the app shop in prod.",
        planHash: HASH,
        servers: [{ name: "app", services: ["app", "cron"] }],
        warnings: on ? ["Something to know."] : [],
      };
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  fake.calls.length = 0;
  fake.changed = false;
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

/** The tool on prod; `answers` answer the dialogs in order (none: the client can't show one). */
async function connect(answers?: ElicitResult[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-maintenance-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const file = resolveProjectPaths(dir, { env }).files.plan;
  await writeArtifact("plan", file, testPlan({ deployed: true }));
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerMaintenanceTool(server, deps);
  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    answers === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  const elicited: string[] = [];
  if (answers !== undefined) {
    client.setRequestHandler("elicitation/create", async (request) => {
      elicited.push((request.params as ElicitRequestFormParams).message);
      return answers.shift() ?? { action: "cancel" };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "opscrew_maintenance", arguments: args })) as CallToolResult;
  return { dir, client, elicited, call };
}

describe("opscrew_maintenance (107)", () => {
  it("closes the app once the user typed its name, and passes the reason on", async () => {
    const h = await connect([{ action: "accept", content: { confirmation: "shop" } }]);
    const result = await h.call({ action: "on", reason: "The move" });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(fake.calls).toEqual([{ verb: "on", reason: "The move" }]);
    expect(fake.changed).toBe(true);
    expect(h.elicited[0]).toContain("Close the app shop in prod for maintenance");
    expect(textOf(result)).toContain("Stopped on app: app, cron.");
    expect(textOf(result)).toContain("Warning: Something to know.");
    expect(result.structuredContent).toMatchObject({ closed: true, planHash: HASH });
  });

  it("changes nothing when the user declines, and offers no hash to pass", async () => {
    const h = await connect([{ action: "decline" }]);
    const result = await h.call({ action: "off" });
    expect(result.isError).toBe(true);
    expect(fake.changed).toBe(false);
    expect(textOf(result)).toContain("npx opscrew maintenance off");
    expect(textOf(result)).not.toContain("--approve");
  });

  it("refuses without dialogs, with the terminal command, and asks no server", async () => {
    const h = await connect();
    const result = await h.call({ action: "on", reason: "it's late" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("npx opscrew maintenance on --reason ");
    expect(fake.calls).toEqual([]);
    expect((await h.call({ action: "off", reason: "x" })).isError).toBe(true);
  });

  it("writes the page for the user to change without a dialog, once", async () => {
    const h = await connect();
    expect(textOf(await h.call({ action: "page" }))).toContain("opscrew/maintenance.html");
    expect(await readFile(path.join(h.dir, "opscrew", "maintenance.html"), "utf8")).toContain(
      "<!doctype html>",
    );
    expect(textOf(await h.call({ action: "page" }))).toContain("left it as it is");
  });
});
