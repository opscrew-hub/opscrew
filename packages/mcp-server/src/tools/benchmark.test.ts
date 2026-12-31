/**
 * `opscrew_benchmark` (feature 106, T10603): the real command against a faked server, with its
 * approval in the client's dialog.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitResult,
} from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { BenchmarkReportSchema, recordServerAddress } from "@opscrew/agents";
import {
  BENCHMARK_START,
  BenchmarkTestServer,
  forbiddenFetch,
  ScriptedRunner,
  SERVER_IPV4,
  testPlan,
} from "@opscrew/agents/testing";
import { claimLocalState, resolveProjectPaths } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerBenchmarkTool } from "./benchmark";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** The tool on a deployed prod; `answers` answer the dialogs in order (none: it can't show one). */
async function connect(answers?: ElicitResult[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-benchmark-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const paths = resolveProjectPaths(dir, { env });
  await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true }));
  claimLocalState(paths);
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
    clock: { now: () => new Date(BENCHMARK_START * 1000) },
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  const machine = new BenchmarkTestServer();
  registerBenchmarkTool(server, deps, {
    services: { remote: machine.remote, sleep: async () => {}, runId: () => "0123456789ab" },
  });
  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    answers === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  const dialogs: string[] = [];
  if (answers !== undefined) {
    client.setRequestHandler("elicitation/create", async (request) => {
      dialogs.push((request.params as ElicitRequestFormParams).message);
      return answers.shift() ?? { action: "cancel" };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({
      name: "opscrew_benchmark",
      arguments: args,
    })) as CallToolResult;
    return {
      isError: result.isError === true,
      text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
      data: result.structuredContent as Record<string, unknown> | undefined,
    };
  };
  return { machine, dialogs, call };
}

const yes: ElicitResult = { action: "accept", content: { approve: true } };

describe("opscrew_benchmark", () => {
  it("shows the plan in one dialog, runs once approved, and returns the report", async () => {
    const { dialogs, call } = await connect([yes]);
    const { isError, text, data } = await call({ internet: true });
    expect(isError, text).toBe(false);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toContain("OpsCrew asks for your approval: Benchmark the app's server");
    expect(dialogs[0]).toContain("The tests, one at a time:");
    expect(dialogs[0]).toContain("M-Lab publishes every result together with the server's public");
    expect(text).toContain("Everything the benchmark brought to the server is removed.");
    expect(BenchmarkReportSchema.parse(data?.report).outcome).toBe("completed");
    expect(JSON.stringify([text, data, dialogs])).not.toContain(SERVER_IPV4);
  });

  it("runs nothing when the user declines, and offers the terminal's command", async () => {
    const { machine, call } = await connect([{ action: "decline" }]);
    const { isError, text } = await call({ for: ["web", "game"] });
    expect(isError).toBe(true);
    expect(text).toContain("npx opscrew benchmark --for web,game");
    expect(text).not.toContain("--approve");
    expect(machine.calls).toEqual(["benchmark-look"]);
  });

  it("looks at nothing when the client can't show the dialog", async () => {
    const { machine, call } = await connect();
    const { isError, text } = await call();
    expect(isError).toBe(true);
    expect(text).toContain("cannot show OpsCrew's approval dialog");
    expect(machine.calls).toEqual([]);
  });

  it("returns the report of a run whose call was cut off, without asking again", async () => {
    const { machine, dialogs, call } = await connect([yes]);
    machine.onRead = () => {
      machine.silent = 100;
    };
    expect((await call()).text).toContain("The run goes on there");
    machine.silent = 0;
    machine.onRead = () => {};
    const { isError, data } = await call();
    expect(isError).toBe(false);
    expect(data?.report).toMatchObject({ runId: "0123456789ab", outcome: "completed" });
    expect(dialogs).toHaveLength(1);
  });

  it("is an error with the report when the run ends early", async () => {
    const { machine, call } = await connect([yes]);
    machine.change = (log) => [
      ...log.slice(0, 5),
      `${BENCHMARK_START + 60} stopped memory`,
      `${BENCHMARK_START + 61} cleaned`,
      `${BENCHMARK_START + 61} done`,
    ];
    const { isError, text } = await call();
    expect(isError).toBe(true);
    expect(text).toContain("ended early");
  });
});
