import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ApprovalRequest,
  AuditEntry,
  AuditInput,
  AuditLog,
  PhaseName,
  PhaseRequest,
  RuntimeEvent,
} from "@opscrew/contracts";
import { DefaultToolPolicy, nodeRealpath, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type ChatCreateFn, DEFAULT_MAX_TOTAL_TOKENS, OpenAICompatibleAgentRuntime } from "./chat";

const LOCAL = "http://localhost:11434/v1";
const REMOTE = "https://gateway.example.test/v1";

class MemoryAudit implements AuditLog {
  entries: AuditInput[] = [];
  async append(entry: AuditInput): Promise<void> {
    this.entries.push(entry);
  }
  async readAll(): Promise<AuditEntry[]> {
    return this.entries.map((e) => ({ ...e, at: e.at ?? "2026-12-01T00:00:00.000Z" }));
  }
}

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-compatible-runtime-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
}

function reply(
  opts: {
    content?: string | null;
    calls?: Array<{ id: string; name: string; args: Record<string, unknown> | string }>;
    refusal?: string;
    finish?: string;
    usage?: Usage;
  } = {},
) {
  const calls = opts.calls ?? [];
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "served-model",
    choices: [
      {
        index: 0,
        finish_reason: opts.finish ?? (calls.length > 0 ? "tool_calls" : "stop"),
        message: {
          role: "assistant",
          content: opts.content ?? null,
          refusal: opts.refusal ?? null,
          ...(calls.length === 0
            ? {}
            : {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: {
                    name: c.name,
                    arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args),
                  },
                })),
              }),
        },
      },
    ],
    ...(opts.usage === undefined ? {} : { usage: opts.usage }),
  };
}

function scripted(turns: unknown[], seen: ChatCompletionCreateParamsNonStreaming[] = []) {
  let i = 0;
  const create: ChatCreateFn = async (params) => {
    seen.push(structuredClone(params));
    const next = turns[Math.min(i++, turns.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  };
  return create;
}

function makeRuntime(opts: {
  chatCreate?: ChatCreateFn;
  fetch?: typeof globalThis.fetch;
  env?: Record<string, string | undefined>;
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  costLedger?: {
    append(entry: { phase: PhaseName; model?: string; costUsd: number }): Promise<void>;
  };
  defaultModel?: string | null;
  redactor?: Redactor;
  redactLines?: (text: string) => string;
}) {
  const audit = new MemoryAudit();
  const redactor = opts.redactor ?? new Redactor();
  const defaultModel = opts.defaultModel === undefined ? "local-coder" : opts.defaultModel;
  const runtime = new OpenAICompatibleAgentRuntime({
    policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
    audit,
    redact: redactor.redact,
    env: opts.env ?? { OPSCREW_COMPATIBLE_BASE_URL: LOCAL },
    ...(opts.chatCreate === undefined ? {} : { chatCreate: opts.chatCreate }),
    ...(opts.redactLines === undefined ? {} : { redactLines: opts.redactLines }),
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    ...(opts.approvals === undefined ? {} : { approvals: opts.approvals }),
    ...(opts.costLedger === undefined ? {} : { costLedger: opts.costLedger }),
    ...(defaultModel === null ? {} : { defaultModel }),
  });
  return { runtime, audit, redactor };
}

function phase<T = unknown>(root: string, extra: Partial<PhaseRequest<T>> = {}): PhaseRequest<T> {
  return {
    phase: "analyze",
    systemPrompt: "Read-only analyst.",
    prompt: "Describe the app.",
    projectRoot: root,
    profile: "read-only",
    ...extra,
  };
}

describe("OpenAICompatibleAgentRuntime configuration", () => {
  it("is `openai-compatible` and needs OPSCREW_COMPATIBLE_BASE_URL, not a key", async () => {
    const { runtime } = makeRuntime({ env: {} });
    expect(runtime.id).toBe("openai-compatible");
    const missing = await runtime.isConfigured();
    expect(missing.ok).toBe(false);
    expect(missing.reason).toContain("OPSCREW_COMPATIBLE_BASE_URL");
    expect(missing.hint).toContain("OPSCREW_COMPATIBLE_BASE_URL");

    for (const bad of ["   ", "not a url", "ftp://files.example.test/v1"]) {
      const { runtime: r } = makeRuntime({ env: { OPSCREW_COMPATIBLE_BASE_URL: bad } });
      expect((await r.isConfigured()).ok).toBe(false);
    }

    const { runtime: ok } = makeRuntime({ env: { OPSCREW_COMPATIBLE_BASE_URL: LOCAL } });
    expect(await ok.isConfigured()).toEqual({ ok: true });
  });

  it("has no default open model: a plain-English error asks for --model or OPSCREW_MODEL", async () => {
    const root = await makeTempProject();
    const seen: ChatCompletionCreateParamsNonStreaming[] = [];
    const { runtime } = makeRuntime({
      defaultModel: null,
      chatCreate: scripted([reply({ content: "never" })], seen),
    });
    expect(() => runtime.defaultModelFor("analyze")).toThrow(
      expect.objectContaining({
        code: "RUNTIME_NOT_CONFIGURED",
        message: expect.stringContaining("no default open model"),
        hint: expect.stringMatching(/--model.*OPSCREW_MODEL/),
      }),
    );

    const res = await runtime.runPhase(phase(root));
    expect(res.ok).toBe(false);
    expect(res.stopReason).toBe("error");
    expect(res.error).toMatch(/--model.*OPSCREW_MODEL/);
    expect(seen).toHaveLength(0);

    const { runtime: named } = makeRuntime({ defaultModel: "qwen-local" });
    expect(named.defaultModelFor("adapt")).toBe("qwen-local");
  });

  it("is not configured without a model, so callers stop before asking for one", async () => {
    const { runtime } = makeRuntime({ defaultModel: null });
    expect(await runtime.isConfigured()).toEqual({
      ok: false,
      reason: expect.stringContaining("no default open model"),
      hint: expect.stringMatching(/--model.*OPSCREW_MODEL/),
    });
    const { runtime: blank } = makeRuntime({ defaultModel: "  " });
    expect((await blank.isConfigured()).ok).toBe(false);
  });
});

describe("OpenAICompatibleAgentRuntime loop", () => {
  it("runs tools through Chat Completions, redacts, and validates json_schema output with zod", async () => {
    const root = await makeTempProject();
    const secret = fakeSecret("hcloud-token");
    await writeFile(path.join(root, "notes.txt"), `port 8080 ${secret}\n`);
    const redactor = new Redactor();
    redactor.addLiteral(secret, "HCLOUD_TOKEN");
    const seen: ChatCompletionCreateParamsNonStreaming[] = [];
    const events: RuntimeEvent[] = [];

    const { runtime, audit } = makeRuntime({
      redactor,
      chatCreate: scripted(
        [
          reply({
            content: "Reading notes.",
            calls: [{ id: "call_1", name: "Read", args: { file_path: "notes.txt" } }],
          }),
          reply({ content: '```json\n{"port": 8080}\n```' }),
        ],
        seen,
      ),
    });

    const res = await runtime.runPhase(
      phase(root, {
        prompt: `Find the port (ignore ${secret}).`,
        model: "qwen-local",
        output: { name: "app facts!", schema: z.object({ port: z.number() }) },
        onEvent: (e) => events.push(e),
      }),
    );

    expect(res.ok).toBe(true);
    expect(res.stopReason).toBe("completed");
    expect(res.output).toEqual({ port: 8080 });
    expect(res.turns).toBe(2);
    expect(res.model).toBe("qwen-local");
    expect(res.sessionId).toBe("chatcmpl-1");

    const first = seen[0];
    expect(first?.model).toBe("qwen-local");
    expect(first?.messages[0]).toEqual({ role: "system", content: "Read-only analyst." });
    expect(first?.tools?.map((t) => (t.type === "function" ? t.function.name : t.type))).toEqual([
      "Read",
      "Glob",
      "Grep",
    ]);
    expect(first?.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "app_facts_", strict: false },
    });
    expect(first).not.toHaveProperty("tool_choice");

    const second = seen[1];
    expect(second?.messages.at(-2)).toMatchObject({
      role: "assistant",
      content: "Reading notes.",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "Read" } }],
    });
    expect(second?.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(JSON.stringify(second?.messages.at(-1))).toContain("port 8080");
    expect(JSON.stringify(seen)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(audit.entries.some((e) => e.kind === "tool-call" && e.action === "Read")).toBe(true);
  });

  it("denies tools the policy or profile refuses and names unknown tools", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, ".env"), "SECRET=super-secret-value\n");
    const seen: ChatCompletionCreateParamsNonStreaming[] = [];
    const { runtime, audit } = makeRuntime({
      chatCreate: scripted(
        [
          reply({
            calls: [
              { id: "c1", name: "Read", args: { file_path: ".env" } },
              { id: "c2", name: "Write", args: { file_path: "hacked.txt", content: "bad" } },
              { id: "c3", name: "web_search", args: { query: "x" } },
              { id: "c4", name: "Read", args: "{not json" },
            ],
          }),
          reply({ content: "Done." }),
        ],
        seen,
      ),
    });

    const res = await runtime.runPhase(phase(root));
    expect(res.ok).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("super-secret-value");
    expect(audit.entries.filter((e) => e.kind === "tool-denied").map((e) => e.action)).toEqual([
      "Read",
      "Write",
      "web_search",
      "Read",
    ]);
    const toolMessages = seen[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMessages).toHaveLength(4);
    expect(String(toolMessages[0]?.content)).toContain("Tool call denied");
    await expect(readFile(path.join(root, "hacked.txt"), "utf8")).rejects.toThrow();
  });

  it("asks the approval handler when the policy asks, and refuses without approval", async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, ".github/workflows"), { recursive: true });
    const requests: ApprovalRequest[] = [];
    const { runtime, audit } = makeRuntime({
      approvals: {
        request: async (req) => {
          requests.push(req);
          return { approved: false };
        },
      },
      chatCreate: scripted([
        reply({
          calls: [
            {
              id: "c1",
              name: "Write",
              args: { file_path: ".github/workflows/ci.yml", content: "name: ci\n" },
            },
          ],
        }),
        reply({ content: "Left it." }),
      ]),
    });

    const res = await runtime.runPhase(phase(root, { phase: "adapt", profile: "edit-repo" }));
    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.details).toContain("The new content:");
    expect(audit.entries.some((e) => e.kind === "tool-denied" && e.decision === "refused")).toBe(
      true,
    );
    await expect(readFile(path.join(root, ".github/workflows/ci.yml"), "utf8")).rejects.toThrow();
  });
});

describe("OpenAICompatibleAgentRuntime stop reasons", () => {
  it("maps invalid output, max turns, refusals and aborts", async () => {
    const root = await makeTempProject();

    const { runtime: invalid } = makeRuntime({
      chatCreate: scripted([reply({ content: '{"port": "eighty"}' })]),
    });
    const bad = await invalid.runPhase(
      phase(root, { output: { name: "facts", schema: z.object({ port: z.number() }) } }),
    );
    expect(bad.stopReason).toBe("invalid_output");
    expect(bad.ok).toBe(false);

    const looping = reply({ calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }] });
    const { runtime: loop } = makeRuntime({ chatCreate: scripted([looping]) });
    const turns = await loop.runPhase(phase(root, { maxTurns: 2 }));
    expect(turns.stopReason).toBe("max_turns");
    expect(turns.turns).toBe(2);

    const { runtime: refuser } = makeRuntime({
      chatCreate: scripted([reply({ refusal: "I can't help with that." })]),
    });
    const refused = await refuser.runPhase(phase(root));
    expect(refused.stopReason).toBe("refused");
    expect(refused.error).toContain("I can't help with that.");

    const { runtime: filtered } = makeRuntime({
      chatCreate: scripted([reply({ content: "", finish: "content_filter" })]),
    });
    expect((await filtered.runPhase(phase(root))).stopReason).toBe("refused");

    const controller = new AbortController();
    controller.abort();
    const { runtime: early } = makeRuntime({ chatCreate: scripted([reply({ content: "x" })]) });
    expect((await early.runPhase(phase(root, { signal: controller.signal }))).stopReason).toBe(
      "aborted",
    );

    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    const { runtime: midway } = makeRuntime({ chatCreate: scripted([abortError]) });
    expect((await midway.runPhase(phase(root))).stopReason).toBe("aborted");
  });

  it("fails cleanly on malformed responses and maps HTTP errors without printing the key", async () => {
    const root = await makeTempProject();
    const key = fakeSecret("openai-key");

    const { runtime: malformed } = makeRuntime({ chatCreate: scripted([{ choices: [] }]) });
    const res = await malformed.runPhase(phase(root));
    expect(res.stopReason).toBe("error");
    expect(res.error).toContain("unexpected response");

    const cases: Array<[number, RegExp]> = [
      [401, /OPSCREW_COMPATIBLE_API_KEY/],
      [403, /OPSCREW_COMPATIBLE_API_KEY/],
      [404, /"local-coder".*OPSCREW_COMPATIBLE_BASE_URL/],
    ];
    for (const [status, pattern] of cases) {
      const error = Object.assign(new Error(`HTTP ${status} ${key}`), { status });
      const { runtime } = makeRuntime({
        env: { OPSCREW_COMPATIBLE_BASE_URL: LOCAL, OPSCREW_COMPATIBLE_API_KEY: key },
        chatCreate: scripted([error]),
      });
      const failed = await runtime.runPhase(phase(root));
      expect(failed.stopReason).toBe("error");
      expect(failed.error).toMatch(pattern);
      expect(failed.error).toContain("http://localhost:11434");
      expect(failed.error).not.toContain(key);
    }

    const offline = Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    const { runtime: down } = makeRuntime({ chatCreate: scripted([offline]) });
    expect((await down.runPhase(phase(root))).error).toContain("could not reach");
  });

  it("stops at the total-token limit when the server reports usage, and at turns when it doesn't", async () => {
    const root = await makeTempProject();
    const call = { id: "c", name: "Glob", args: { pattern: "*" } };

    const { runtime } = makeRuntime({
      chatCreate: scripted([
        reply({ calls: [call], usage: { total_tokens: DEFAULT_MAX_TOTAL_TOKENS - 10 } }),
        reply({ calls: [call], usage: { prompt_tokens: 8, completion_tokens: 2 } }),
        reply({ content: "never" }),
      ]),
    });
    const res = await runtime.runPhase(phase(root));
    expect(res.stopReason).toBe("budget_exceeded");
    expect(res.turns).toBe(2);
    expect(res.error).toContain("tokens");

    const { runtime: answered } = makeRuntime({
      chatCreate: scripted([
        reply({ content: "Fine.", usage: { total_tokens: DEFAULT_MAX_TOTAL_TOKENS + 1 } }),
      ]),
    });
    expect((await answered.runPhase(phase(root))).stopReason).toBe("completed");

    const { runtime: silent } = makeRuntime({ chatCreate: scripted([reply({ calls: [call] })]) });
    expect((await silent.runPhase(phase(root, { maxTurns: 3 }))).stopReason).toBe("max_turns");
  });
});

describe("OpenAICompatibleAgentRuntime cost", () => {
  it("records a local server at USD 0 and lets it run under a budget", async () => {
    const root = await makeTempProject();
    for (const url of [LOCAL, "http://192.168.1.20:8000/v1", "http://[::1]:1234/v1"]) {
      const ledger: Array<{
        phase: PhaseName;
        model?: string;
        costUsd: number;
        priced?: "local";
      }> = [];
      const { runtime } = makeRuntime({
        env: { OPSCREW_COMPATIBLE_BASE_URL: url },
        costLedger: { append: async (entry) => void ledger.push(entry) },
        chatCreate: scripted([
          reply({
            calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }],
            usage: { total_tokens: 900 },
          }),
          reply({ content: "Done.", usage: { total_tokens: 1000 } }),
        ]),
      });
      const res = await runtime.runPhase(phase(root, { maxBudgetUsd: 0.01 }));
      expect(res.stopReason).toBe("completed");
      expect(res.costUsd).toBe(0);
      expect(res.priced).toBe("local");
      expect(ledger).toEqual([
        { phase: "analyze", model: "local-coder", costUsd: 0, priced: "local" },
      ]);
    }
  });

  it("counts a cost a local server reports, since a local proxy may forward to a paid API", async () => {
    const root = await makeTempProject();
    const ledger: Array<{ costUsd: number; priced?: "local" }> = [];
    const { runtime: proxy } = makeRuntime({
      costLedger: { append: async (entry) => void ledger.push(entry) },
      chatCreate: scripted([
        reply({
          calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }],
          usage: { total_tokens: 10, cost: 0.25 },
        }),
        reply({ content: "Fine.", usage: { total_tokens: 10, cost: 0.5 } }),
      ]),
    });
    const ok = await proxy.runPhase(phase(root, { maxBudgetUsd: 1 }));
    expect(ok.stopReason).toBe("completed");
    expect(ok.costUsd).toBeCloseTo(0.75);
    expect(ok).not.toHaveProperty("priced");
    expect(ledger[0]?.costUsd).toBeCloseTo(0.75);
    expect(ledger[0]).not.toHaveProperty("priced");

    const { runtime: costly } = makeRuntime({
      chatCreate: scripted([
        reply({
          calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }],
          usage: { cost: 1.5 },
        }),
      ]),
    });
    expect((await costly.runPhase(phase(root, { maxBudgetUsd: 1 }))).stopReason).toBe(
      "budget_exceeded",
    );
  });

  it("refuses an unpriced remote server under a budget unless it reports a cost", async () => {
    const root = await makeTempProject();
    const env = { OPSCREW_COMPATIBLE_BASE_URL: REMOTE };

    const { runtime: unpriced, audit } = makeRuntime({
      env,
      chatCreate: scripted([
        reply({ calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }] }),
        reply({ content: "never" }),
      ]),
    });
    const refused = await unpriced.runPhase(phase(root, { maxBudgetUsd: 1 }));
    expect(refused.stopReason).toBe("error");
    expect(refused.error).toContain("spending limit");
    expect(audit.entries.some((e) => e.kind === "tool-call")).toBe(false);

    const { runtime: free } = makeRuntime({
      env,
      chatCreate: scripted([reply({ content: "Fine." })]),
    });
    const noBudget = await free.runPhase(phase(root));
    expect(noBudget.stopReason).toBe("completed");
    expect(noBudget.costUsd).toBe(0);
    expect(noBudget).not.toHaveProperty("priced");

    const ledger: Array<{ costUsd: number; priced?: "local" }> = [];
    const { runtime: priced } = makeRuntime({
      env,
      costLedger: { append: async (entry) => void ledger.push(entry) },
      chatCreate: scripted([
        reply({
          calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }],
          usage: { total_tokens: 10, cost: 0.25 },
        }),
        reply({ content: "Fine.", usage: { total_tokens: 10, cost: 0.5 } }),
      ]),
    });
    const ok = await priced.runPhase(phase(root, { maxBudgetUsd: 1 }));
    expect(ok.stopReason).toBe("completed");
    expect(ok.costUsd).toBeCloseTo(0.75);
    expect(ledger[0]?.costUsd).toBeCloseTo(0.75);
    expect(ledger[0]).not.toHaveProperty("priced");

    const { runtime: costly } = makeRuntime({
      env,
      chatCreate: scripted([
        reply({
          calls: [{ id: "c", name: "Glob", args: { pattern: "*" } }],
          usage: { cost: 1.5 },
        }),
      ]),
    });
    expect((await costly.runPhase(phase(root, { maxBudgetUsd: 1 }))).stopReason).toBe(
      "budget_exceeded",
    );
  });

  it("warns when http:// goes to a non-private address", async () => {
    const root = await makeTempProject();
    const warnings = async (url: string) => {
      const events: RuntimeEvent[] = [];
      const { runtime } = makeRuntime({
        env: { OPSCREW_COMPATIBLE_BASE_URL: url },
        chatCreate: scripted([reply({ content: "ok" })]),
      });
      await runtime.runPhase(phase(root, { onEvent: (e) => events.push(e) }));
      return events.filter((e) => e.message.includes("unencrypted"));
    };
    expect(await warnings("http://models.example.test/v1")).toHaveLength(1);
    expect(await warnings("https://models.example.test/v1")).toHaveLength(0);
    expect(await warnings(LOCAL)).toHaveLength(0);
  });
});

describe("OpenAICompatibleAgentRuntime over the OpenAI client", () => {
  it("posts to the base URL's /chat/completions with a placeholder key, or the set key", async () => {
    const root = await makeTempProject();
    vi.stubEnv("OPENAI_ORG_ID", "org-should-not-leak");
    const key = fakeSecret("openai-key");
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: input.toString(),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify(reply({ content: "Hello." })), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const { runtime: keyless } = makeRuntime({ fetch: fetchFake });
    const res = await keyless.runPhase(phase(root, { profile: "none" }));
    expect(res.ok).toBe(true);
    expect(res.text).toBe("Hello.");
    expect(requests[0]?.url).toBe(`${LOCAL}/chat/completions`);
    expect(requests[0]?.headers.get("authorization")).toMatch(/^Bearer \S+$/);
    expect(requests[0]?.headers.get("openai-organization")).toBeNull();
    expect(requests[0]?.body).toMatchObject({ model: "local-coder" });
    expect(requests[0]?.body).not.toHaveProperty("tools");

    const { runtime: keyed } = makeRuntime({
      fetch: fetchFake,
      env: { OPSCREW_COMPATIBLE_BASE_URL: REMOTE, OPSCREW_COMPATIBLE_API_KEY: key },
    });
    await keyed.runPhase(phase(root, { profile: "none" }));
    expect(requests[1]?.url).toBe(`${REMOTE}/chat/completions`);
    expect(requests[1]?.headers.get("authorization")).toBe(`Bearer ${key}`);
  });

  it("turns a 401 from the server into a key error that never shows the key", async () => {
    const root = await makeTempProject();
    const key = fakeSecret("openai-key");
    const fetchFake = (async () =>
      new Response(JSON.stringify({ error: { message: `bad key ${key}` } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;
    const { runtime } = makeRuntime({
      fetch: fetchFake,
      env: { OPSCREW_COMPATIBLE_BASE_URL: REMOTE, OPSCREW_COMPATIBLE_API_KEY: key },
    });
    const res = await runtime.runPhase(phase(root, { profile: "none" }));
    expect(res.stopReason).toBe("error");
    expect(res.error).toContain("OPSCREW_COMPATIBLE_API_KEY");
    expect(res.error).not.toContain(key);
  });
});

describe("OpenAICompatibleAgentRuntime reading a part of a file", () => {
  it("masks the whole file with `redactLines` first", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "app.txt"), "one\ntwo\nthree");
    const seen: ChatCompletionCreateParamsNonStreaming[] = [];
    const args = { file_path: "app.txt", offset: 2, limit: 1 };
    const { runtime } = makeRuntime({
      redactLines: (text) => (text === "one\ntwo\nthree" ? "one\nmasked\nthree" : text),
      chatCreate: scripted(
        [reply({ calls: [{ id: "c1", name: "Read", args }] }), reply({ content: "Done." })],
        seen,
      ),
    });
    await runtime.runPhase(phase(root));
    expect(JSON.stringify(seen.at(-1))).toContain("2\\tmasked");
  });

  it("sends nothing of a file it could not mask", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "app.txt"), "one\ntwo\nthree");
    const seen: ChatCompletionCreateParamsNonStreaming[] = [];
    const args = { file_path: "app.txt", offset: 2, limit: 1 };
    const { runtime } = makeRuntime({
      redactLines: (text) => {
        if (text.includes("two")) throw new Error(`could not mask ${text}`);
        return text;
      },
      chatCreate: scripted(
        [reply({ calls: [{ id: "c1", name: "Read", args }] }), reply({ content: "Done." })],
        seen,
      ),
    });
    await runtime.runPhase(phase(root));
    expect(JSON.stringify(seen)).toContain("could not mask this result");
    expect(JSON.stringify(seen)).not.toContain("two");
  });
});
