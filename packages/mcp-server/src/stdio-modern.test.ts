import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { forbiddenFetch, ScriptedRunner } from "@opscrew/agents/testing";
import { exists } from "@opscrew/core";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { resolveMcpDeps } from "./deps";
import { startStdioServer } from "./stdio";
import { registerDialogTool } from "./tools/dialog-tool";
import { runTool } from "./tools/shared";

const revision = "2026-07-28";
const forms = { elicitation: { form: {} } };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function modernClient() {
  const cwd = await mkdtemp(path.join(tmpdir(), "opscrew-modern-stdio-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const replies = lines[Symbol.asyncIterator]();
  const server = await startStdioServer({
    version: "0.0.0-test",
    cwd,
    env: { OPSCREW_HOME: path.join(cwd, ".home") },
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    stdin,
    stdout,
    stderr: new PassThrough(),
  });
  cleanups.push(async () => {
    lines.close();
    await server.close();
  });
  let id = 0;
  const progress: unknown[] = [];
  async function nextLine() {
    const line = await replies.next();
    if (line.done) throw new Error("The server closed before replying.");
    return JSON.parse(line.value);
  }
  async function exchange(
    method: string,
    params: Record<string, unknown> = {},
    capabilities: Record<string, unknown> = {},
    progressToken?: string,
  ) {
    const _meta = {
      ...(progressToken === undefined ? {} : { progressToken }),
      "io.modelcontextprotocol/protocolVersion": revision,
      "io.modelcontextprotocol/clientInfo": { name: "opscrew-test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": capabilities,
    };
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta } })}\n`,
    );
    let response = await nextLine();
    while (response.method === "notifications/progress") {
      progress.push(response.params);
      response = await nextLine();
    }
    expect(response).toMatchObject({ jsonrpc: "2.0", id });
    return response as { result?: Record<string, unknown>; error?: { code: number } };
  }
  async function request(...args: Parameters<typeof exchange>) {
    const reply = await exchange(...args);
    expect(reply.error).toBeUndefined();
    if (!reply.result) throw new Error("Missing JSON-RPC result.");
    return reply.result;
  }
  return { cwd, request, exchange, progress, server: server.server };
}

function formReply(dialog: Record<string, unknown>, answer: Record<string, unknown>) {
  expect(dialog.resultType).toBe("input_required");
  expect(dialog.requestState).toEqual(expect.any(String));
  const requests = Object.entries(dialog.inputRequests as Record<string, unknown>);
  expect(requests).toHaveLength(1);
  const first = requests[0];
  if (!first) throw new Error("Missing approval form.");
  const [key, prompt] = first;
  expect(prompt).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
  return { inputResponses: { [key]: answer }, requestState: dialog.requestState };
}

async function writeApp(cwd: string, name: string) {
  const dir = path.join(cwd, "opscrew", "apps", name);
  const record = path.join(dir, "app.yaml");
  await mkdir(dir, { recursive: true });
  await writeFile(record, `schemaVersion: 1\ndir: ${name}\n`);
  return record;
}

it("serves discovery, lists tools and runs a tool without a legacy initialize", async () => {
  const { request } = await modernClient();
  expect(await request("server/discover")).toMatchObject({
    supportedVersions: expect.arrayContaining([revision]),
    capabilities: { tools: expect.any(Object) },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "opscrew", version: "0.0.0-test" } },
  });
  expect(await request("tools/list")).toMatchObject({
    tools: expect.arrayContaining([expect.objectContaining({ name: "opscrew_status" })]),
  });
  expect(await request("tools/call", { name: "opscrew_status", arguments: {} })).toMatchObject({
    resultType: "complete",
    structuredContent: { nextStep: expect.stringContaining("opscrew_scan") },
  });
});

it.each([
  { action: "accept", content: { confirmation: "web" }, removes: true },
  { action: "accept", content: { confirmation: "wrong" }, removes: false },
  { action: "decline", removes: false },
])(
  "requires the typed app name before removing a fixture ($action, $content)",
  async ({ removes, ...answer }) => {
    const { cwd, request } = await modernClient();
    const record = await writeApp(cwd, "web");

    const call = { name: "opscrew_app_remove", arguments: { key: "web" } };
    await request("server/discover");
    const withoutForms = await request("tools/call", call);
    expect(withoutForms).toMatchObject({ resultType: "complete", isError: true });
    expect(await exists(record)).toBe(true);

    const dialog = await request("tools/call", call, forms);
    for (const prompt of Object.values(dialog.inputRequests as Record<string, unknown>)) {
      expect(prompt).toMatchObject({ params: { requestedSchema: { required: ["confirmation"] } } });
    }
    expect(await exists(record)).toBe(true);
    const reply = formReply(dialog, answer);
    const result = await request("tools/call", { ...call, ...reply }, forms);
    expect(result.resultType).toBe("complete");
    expect(result.isError === true).toBe(!removes);
    expect(await exists(record)).toBe(!removes);
  },
);

it("binds a pending confirmation to the original app and accepts its answer only once", async () => {
  const { cwd, request, exchange } = await modernClient();
  const web = await writeApp(cwd, "web");
  const docs = await writeApp(cwd, "docs");
  const call = { name: "opscrew_app_remove", arguments: { key: "web" } };
  const dialog = await request("tools/call", call, forms);
  const reply = formReply(dialog, { action: "accept", content: { confirmation: "web" } });

  const changedArgs = await request(
    "tools/call",
    { ...call, arguments: { key: "docs" }, ...reply },
    forms,
  );
  expect(changedArgs).toMatchObject({ resultType: "complete", isError: true });
  expect(await exists(web)).toBe(true);
  expect(await exists(docs)).toBe(true);

  const accepted = await request("tools/call", { ...call, ...reply }, forms);
  expect(accepted.isError).not.toBe(true);
  expect(await exists(web)).toBe(false);
  await writeApp(cwd, "web");
  const repeated = await exchange("tools/call", { ...call, ...reply }, forms);
  expect(repeated.error).toMatchObject({ code: -32602 });
  expect(await exists(web)).toBe(true);
  expect(await exists(docs)).toBe(true);
});

it("resumes a two-step operation without repeating its already approved work", async () => {
  const { server, request } = await modernClient();
  const completed: string[] = [];
  registerDialogTool(
    server,
    "test_two_steps",
    { inputSchema: z.object({}) },
    async (_args, ctx) => {
      for (const step of ["first", "second"]) {
        const answer = await ctx.elicit({
          mode: "form",
          message: step,
          requestedSchema: {
            type: "object",
            properties: { approve: { type: "boolean" } },
            required: ["approve"],
          },
        });
        if (answer.action !== "accept" || answer.content?.approve !== true) {
          return { isError: true, content: [{ type: "text", text: "Declined" }] };
        }
        completed.push(step);
      }
      return { content: [{ type: "text", text: "Done" }] };
    },
  );
  const call = { name: "test_two_steps", arguments: {} };
  const accept = { action: "accept", content: { approve: true } };
  const first = await request("tools/call", call, forms);
  expect(completed).toEqual([]);
  const second = await request("tools/call", { ...call, ...formReply(first, accept) }, forms);
  expect(completed).toEqual(["first"]);
  expect(second.requestState).not.toEqual(first.requestState);
  const done = await request("tools/call", { ...call, ...formReply(second, accept) }, forms);
  expect(done).toMatchObject({ resultType: "complete", content: [{ type: "text", text: "Done" }] });
  expect(completed).toEqual(["first", "second"]);
});

it("sends the steps after an answered dialog as progress of the request that answered it", async () => {
  const { cwd, server, exchange, progress } = await modernClient();
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    cwd,
    env: { OPSCREW_HOME: path.join(cwd, ".home") },
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
  });
  registerDialogTool(server, "test_progress", { inputSchema: z.object({}) }, (_args, ctx) =>
    runTool(deps, ctx, "test_progress", cwd, async (call) => {
      call.reporter.step("Checking");
      await ctx.elicit({
        mode: "form",
        message: "Approve?",
        requestedSchema: { type: "object", properties: {} },
      });
      call.reporter.step("Applying");
      call.reporter.step("Waiting");
      return { text: "Done", data: {} };
    }),
  );
  const call = { name: "test_progress", arguments: {} };
  const dialog = await exchange("tools/call", call, forms, "first");
  const reply = formReply(dialog.result ?? {}, { action: "accept", content: {} });
  const done = await exchange("tools/call", { ...call, ...reply }, forms, "second");
  expect(done.result).toMatchObject({ resultType: "complete" });
  // A step just before a dialog can arrive after the dialog's reply: names are hidden first.
  expect(progress).toEqual([
    { progressToken: "first", progress: 1, message: "Checking" },
    { progressToken: "second", progress: 2, message: "Applying" },
    { progressToken: "second", progress: 3, message: "Waiting" },
  ]);
});
