import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalRequest, ToolCall, ToolDecision } from "@opscrew/contracts";
import { lineRedactor, MemoryAuditLog, NodeCommandRunner, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAgentRuntime } from "./runtime";

// Runs the real Claude Code against a stand-in for the Claude API on this computer, so these tests
// see what the model gets, whatever way it takes there.

const TOKEN = fakeSecret("github-token", "receives");
const KEY = fakeSecret("private-key-pem", "receives").split("\n");
const SECRETS = [TOKEN, ...KEY.slice(1, -1)];

/** A tool call the stand-in model makes: the tool's name, its arguments and its id. */
type Call = readonly [tool: string, input: Record<string, unknown>, id?: string];
/** What it makes in one message. */
type Turn = Call | readonly Call[];
const callsOf = (turn: Turn): readonly Call[] =>
  (typeof turn[0] === "string" ? [turn] : turn) as readonly Call[];

interface ApiMessage {
  content: string | Array<Record<string, unknown>>;
}

/** Makes the calls of each of `turns` one after the other, then ends; keeps each request's body. */
function standInModel(turns: readonly Turn[], bodies: string[]): Server {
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
      const next = (parsed.tools?.length ?? 0) > 0 ? turns[turn++] : undefined;
      const calls = next === undefined ? [] : callsOf(next);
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
      if (calls.length === 0) {
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done." } });
        send("content_block_stop", { index: 0 });
      }
      calls.forEach(([name, input, id], at) => {
        send("content_block_start", {
          index: at,
          content_block: {
            type: "tool_use",
            id: id ?? `toolu_${turn}_${at}`,
            name,
            input: {},
          },
        });
        send("content_block_delta", {
          index: at,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
        });
        send("content_block_stop", { index: at });
      });
      send("message_delta", {
        delta: { stop_reason: calls.length === 0 ? "end_turn" : "tool_use", stop_sequence: null },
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
  turns: readonly Turn[],
  options: {
    prompt?: string;
    decision?: ToolDecision | ((call: ToolCall) => ToolDecision);
    approve?: boolean;
    env?: Record<string, string>;
    /** The phase may end with an error: only what ran matters. */
    mayStop?: boolean;
    redact?: (text: string) => string;
    signal?: AbortSignal;
  } = {},
) {
  const bodies: string[] = [];
  const server = standInModel(turns, bodies);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const redactor = new Redactor();
    const audit = new MemoryAuditLog();
    const asked: ApprovalRequest[] = [];
    const runtime = new ClaudeAgentRuntime({
      policy: {
        evaluate: (call) =>
          typeof options.decision === "function"
            ? options.decision(call)
            : (options.decision ?? { decision: "allow" }),
      },
      audit,
      redact: options.redact ?? redactor.redact,
      redactLines: options.redact ?? lineRedactor(redactor),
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
        ...options.env,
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
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (options.mayStop !== true) {
      expect(result.error).toBeUndefined();
      expect(bodies.length).toBeGreaterThan(turns.length);
    }
    const all = bodies.join("\n");
    return {
      error: result.error,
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

  it("gets nothing of a result that could not be masked", async () => {
    const read: Call = ["Read", { file_path: path.join(root, "app.txt") }];
    const grep: Call = ["Grep", { pattern: "token", path: root, output_mode: "content" }];
    const bash: Call = ["Bash", { command: "cat app.txt" }];
    const { redact } = new Redactor();
    const throws = (text: string) => {
      if (text.includes(TOKEN)) throw new Error(`could not mask ${text}`);
      return redact(text);
    };
    const wrongShape = (text: string) =>
      text.includes(TOKEN) ? (undefined as unknown as string) : redact(text);
    for (const failing of [throws, wrongShape]) {
      for (const call of [read, grep]) {
        const { leaked, error } = await receives([call], { redact: failing, mayStop: true });
        expect(leaked).toEqual([]);
        expect(error).toMatch(/could not mask/);
        expect(error).not.toContain(TOKEN);
      }
    }
    const { leaked, results } = await receives([bash], { redact: throws });
    expect(leaked).toEqual([]);
    expect(results[0]).toContain("OpsCrew could not mask this result, so it is not shown");
  });

  it("gets only masked results when the phase is cancelled during a call", async () => {
    const read: Call = ["Read", { file_path: path.join(root, "app.txt") }];
    const grep: Call = ["Grep", { pattern: "token", path: root, output_mode: "content" }];
    const { redact } = new Redactor();
    for (const turn of [read, grep, [read, grep]] as Turn[]) {
      for (const when of ["in the call", "while its result is masked"]) {
        const cancel = new AbortController();
        const { leaked, error } = await receives([turn], {
          mayStop: true,
          signal: cancel.signal,
          ...(when === "in the call"
            ? {
                decision: () => {
                  setTimeout(() => cancel.abort(), 5);
                  return { decision: "allow" };
                },
              }
            : {
                redact: (text) => {
                  if (text.includes(TOKEN)) cancel.abort();
                  return redact(text);
                },
              }),
        });
        expect(leaked).toEqual([]);
        expect(error).toMatch(/cancelled/);
      }
    }
  });

  it("gets files only through tool calls", async () => {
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

  it("runs no call on the decision of another one with the same id", async () => {
    const second = path.join(root, "second.txt");
    const command = "echo ran > second.txt";
    const decision = ({ input }: ToolCall): ToolDecision =>
      input.command === command
        ? { decision: "deny", reason: "Not this one." }
        : { decision: "allow" };
    const bash: Call = ["Bash", { command }, "toolu_same"];
    const first: Call = ["Bash", { command: "echo first" }, "toolu_same"];
    const read: Call = ["Read", { file_path: path.join(root, "app.txt") }, "toolu_same"];
    for (const turns of [
      [first, bash],
      [read, bash],
      [[first, bash]],
      [[read, bash]],
    ] as Turn[][]) {
      await receives(turns, { decision, mayStop: true });
      expect(existsSync(second)).toBe(false);
    }
  });

  it("runs a call that comes twice in one message at most once for each decision", async () => {
    const call: Call = ["Bash", { command: "echo ran >> twice.txt" }, "toolu_same"];
    let decided = 0;
    const decision = (): ToolDecision => {
      decided += 1;
      return { decision: "allow" };
    };
    await receives([[call, call]], { decision, mayStop: true });
    const ran = (await readFile(path.join(root, "twice.txt"), "utf8")).trim().split("\n");
    expect(ran.length).toBeLessThanOrEqual(decided);
  });

  it("can't write a placeholder over the value it stands for", async () => {
    const file = path.join(root, "app.txt");
    const before = await readFile(file, "utf8");
    const { results, audit } = await receives([
      ["Read", { file_path: file }],
      ["Write", { file_path: file, content: "changed\ntoken [REDACTED:github-token]\n" }],
      [
        "Edit",
        { file_path: file, old_string: "first line", new_string: "[REDACTED:github-token]" },
      ],
    ]);
    expect(await readFile(file, "utf8")).toBe(before);
    for (const result of results.slice(1)) expect(result).toContain("[REDACTED:github-token]");
    expect(audit.filter(({ kind }) => kind === "tool-denied")).toHaveLength(2);
  });

  it("gets a long command's output whole, whatever limits the user has set for MCP tools", async () => {
    const { results } = await receives(
      [
        ["Bash", { command: "sleep 4; echo slept" }],
        ["Bash", { command: "seq 1 12000" }],
      ],
      {
        env: {
          MCP_TOOL_TIMEOUT: "1500",
          CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "1500",
          MAX_MCP_OUTPUT_TOKENS: "500",
        },
      },
    );
    expect(results[0]).toBe("slept");
    expect(results[1]).toMatch(/^1\n2\n/);
    expect(results[1]).toMatch(/\n12000$/);
    expect(results[1]?.length).toBeGreaterThan(60_000);
  });
});
