import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalRequest, ToolDecision } from "@opscrew/contracts";
import { lineRedactor, MemoryAuditLog, NodeCommandRunner, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAgentRuntime } from "./runtime";

// Runs the real Claude Code against a stand-in for the Claude API on this computer, so these tests
// see what the model gets, whatever way it takes there.

const TOKEN = fakeSecret("github-token", "receives");
const KEY = fakeSecret("private-key-pem", "receives").split("\n");
const SECRETS = [TOKEN, ...KEY.slice(1, -1)];

/** A tool call the stand-in model makes: the tool's name and its arguments. */
type Call = readonly [tool: string, input: Record<string, unknown>];

interface ApiMessage {
  content: string | Array<Record<string, unknown>>;
}

/** Makes `calls` one after the other, then ends; keeps each request's body. */
function standInModel(calls: readonly Call[], bodies: string[]): Server {
  let turn = 0;
  return createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      if (pathname !== "/v1/messages") {
        response.writeHead(404).end("{}");
        return;
      }
      bodies.push(body);
      const parsed = JSON.parse(body) as { model: string; tools?: unknown[] };
      const call = (parsed.tools?.length ?? 0) > 0 ? calls[turn++] : undefined;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, data: Record<string, unknown>) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send("message_start", {
        message: {
          id: `msg_${turn}`,
          type: "message",
          role: "assistant",
          model: parsed.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      if (call === undefined) {
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done." } });
      } else {
        const [name, input] = call;
        send("content_block_start", {
          index: 0,
          content_block: { type: "tool_use", id: `toolu_${turn}`, name, input: {} },
        });
        send("content_block_delta", {
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
        });
      }
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: { stop_reason: call === undefined ? "end_turn" : "tool_use", stop_sequence: null },
        usage: { output_tokens: 1 },
      });
      send("message_stop", {});
      response.end();
    });
  });
}

/** The text of each tool result in the last request, in the calls' order. */
function toolResults(bodies: readonly string[]): string[] {
  const { messages } = JSON.parse(bodies.at(-1) ?? '{"messages":[]}') as {
    messages: ApiMessage[];
  };
  const text = (content: unknown): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((block: { text?: string }) => block.text ?? "").join("")
        : "";
  return messages
    .flatMap(({ content }) => (typeof content === "string" ? [] : content))
    .filter((block) => block.type === "tool_result")
    .map(({ content }) => text(content));
}

let dir: string;
let root: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-model-receives-"));
  root = path.join(dir, "project");
  await mkdir(root);
  await writeFile(path.join(root, "app.txt"), `first line\ntoken ${TOKEN}\n`);
  await writeFile(path.join(root, "key.txt"), `${KEY.join("\n")}\n`);
  await writeFile(path.join(root, "broken.sh"), `echo started\n( ${TOKEN} ) )\n`);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function receives(
  calls: readonly Call[],
  options: { prompt?: string; decision?: ToolDecision; approve?: boolean } = {},
) {
  const bodies: string[] = [];
  const server = standInModel(calls, bodies);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const redactor = new Redactor();
    const audit = new MemoryAuditLog();
    const asked: ApprovalRequest[] = [];
    const runtime = new ClaudeAgentRuntime({
      policy: { evaluate: () => options.decision ?? { decision: "allow" } },
      audit,
      redact: redactor.redact,
      redactLines: lineRedactor(redactor),
      approvals: {
        request: async (request) => {
          asked.push(request);
          return { approved: options.approve === true };
        },
      },
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        USERPROFILE: dir,
        TEMP: process.env.TEMP,
        SystemRoot: process.env.SystemRoot,
        CLAUDE_CONFIG_DIR: path.join(dir, "config"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_API_KEY: "test",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      },
      sdk: {
        homeDir: path.join(dir, "home"),
        runner: new NodeCommandRunner(),
        reporter: { step() {}, info() {}, success() {}, warn() {}, error() {} },
      },
    });
    const result = await runtime.runPhase({
      phase: "adapt",
      profile: "edit-repo",
      systemPrompt: "You prepare the app.",
      prompt: options.prompt ?? "Prepare the app.",
      projectRoot: root,
    });
    expect(result.error).toBeUndefined();
    expect(bodies.length).toBeGreaterThan(calls.length);
    const all = bodies.join("\n");
    return {
      results: toolResults(bodies),
      leaked: SECRETS.filter((secret) => all.includes(secret)),
      audit: audit.entries.filter((entry) => entry.kind !== "phase"),
      asked,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("what the model receives from Claude Code", { timeout: 60_000 }, () => {
  it("gets a failed, a timed-out and a broken command's output masked, stderr too", async () => {
    const { results, leaked, audit } = await receives([
      ["Bash", { command: "cat app.txt; exit 3" }],
      ["Bash", { command: "cat app.txt; sleep 30", timeout_ms: 3000 }],
      ["Bash", { command: ". ./broken.sh" }],
      ["Bash", { command: "cat app.txt >&2; exit 1" }],
      ["Bash", { command: "tail -n 4 key.txt; exit 1" }],
      ["Bash", { command: "cat app.txt" }],
    ]);
    expect(leaked).toEqual([]);
    expect(results).toHaveLength(6);
    const masked = "token [REDACTED:github-token]";
    expect(results[0]).toBe(`Exit code 3\nfirst line\n${masked}`);
    expect(results[1]).toContain(masked);
    expect(results[1]).toContain("(command timed out after 3000ms)");
    expect(results[2]).toMatch(/syntax error/);
    expect(results[3]).toBe(`Exit code 1\nstderr:\nfirst line\n${masked}`);
    expect(results[4]).toContain("[REDACTED:private-key-line]");
    expect(results[5]).toBe(`first line\n${masked}`);
    // One audit line for each call, under the tool's usual name.
    expect(audit.map(({ kind, action, decision }) => [kind, action, decision])).toEqual(
      results.map(() => ["tool-call", "Bash", "allow"]),
    );
    expect(audit[0]).toMatchObject({
      target: "cat app.txt; exit 3",
      detail: expect.stringMatching(/^failed: Exit code 3/),
    });
    expect(SECRETS.filter((secret) => JSON.stringify(audit).includes(secret))).toEqual([]);
  });

  it("gets the other tools' failures and results without a secret", async () => {
    const file = path.join(root, "app.txt");
    const { results, leaked } = await receives([
      ["Read", { file_path: path.join(root, "missing.txt") }],
      ["Read", { file_path: file }],
      ["Grep", { pattern: "(", path: root, output_mode: "content" }],
      ["Grep", { pattern: "token", path: root, output_mode: "content" }],
      ["Glob", { pattern: "*.txt", path: path.join(root, "missing") }],
      ["Edit", { file_path: file, old_string: "not there", new_string: "x" }],
      ["Bash", { command: "echo changed >> app.txt" }],
      ["Edit", { file_path: file, old_string: "first line", new_string: "x" }],
      ["Write", { file_path: file, content: "new" }],
    ]);
    expect(results).toHaveLength(9);
    expect(leaked).toEqual([]);
    expect(results[1]).toContain("[REDACTED:github-token]");
    expect(results[3]).toContain("[REDACTED:github-token]");
  });

  it("gets no file named after an @ in the prompt, which no tool call asked for", async () => {
    const { leaked } = await receives([], {
      prompt: "Prepare the app, see @app.txt and @key.txt for it.",
    });
    expect(leaked).toEqual([]);
  });

  it("runs a command only once it is approved, and asks under the tool's usual name", async () => {
    const decision: ToolDecision = { decision: "ask", reason: "Needs approval." };
    const calls: Call[] = [["Bash", { command: "echo ran > ran.txt; cat app.txt; exit 2" }]];
    const refused = await receives(calls, { decision });
    expect(refused.asked[0]?.title).toBe("Allow the adapt agent to use Bash?");
    expect(refused.results[0]).toContain("The request was not approved.");
    expect(refused.audit).toMatchObject([{ kind: "tool-denied", action: "Bash" }]);
    const approved = await receives([...calls, ["Bash", { command: "cat ran.txt" }]], {
      decision,
      approve: true,
    });
    expect(approved.results).toEqual([
      "Exit code 2\nfirst line\ntoken [REDACTED:github-token]",
      "ran",
    ]);
    expect(approved.leaked).toEqual([]);
  });
});
