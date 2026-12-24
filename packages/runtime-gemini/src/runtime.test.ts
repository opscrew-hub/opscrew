import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Content, GenerateContentParameters } from "@google/genai";
import type {
  ApprovalRequest,
  AuditEntry,
  AuditInput,
  AuditLog,
  PhaseName,
  RuntimeEvent,
} from "@opscrew/contracts";
import { DefaultToolPolicy, nodeRealpath, Redactor } from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { calculateUsageCost } from "./pricing";
import {
  DEFAULT_GEMINI_ANALYST_MODEL,
  DEFAULT_GEMINI_MODEL,
  GeminiAgentRuntime,
  type GeminiAgentRuntimeOptions,
  type GenerateContentFn,
  resolveGeminiAuth,
} from "./runtime";

class MemoryAudit implements AuditLog {
  entries: AuditInput[] = [];
  async append(entry: AuditInput): Promise<void> {
    this.entries.push(entry);
  }
  async readAll(): Promise<AuditEntry[]> {
    return this.entries.map((e) => ({ ...e, at: e.at ?? "2026-12-02T00:00:00.000Z" }));
  }
}

/** Fixed clock: after the 2026-12-01 price step, before the 2027-01-01 one. */
const NOW = new Date("2026-12-02T12:00:00.000Z");

type LedgerEntry = { phase: PhaseName; model?: string; costUsd: number };

function makeRuntime(
  opts: Partial<Omit<GeminiAgentRuntimeOptions, "policy" | "audit" | "redact">> & {
    redactor?: Redactor;
  } = {},
) {
  const audit = new MemoryAudit();
  const { redactor = new Redactor(), ...rest } = opts;
  const runtime = new GeminiAgentRuntime({
    policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
    audit,
    redact: redactor.redact,
    env: { GEMINI_API_KEY: fakeSecret("google-api-key") },
    now: () => NOW,
    ...rest,
  });
  return { runtime, audit, redactor };
}

/** A fake `generateContent` that returns `turns` in order and records every request. */
function scripted(turns: unknown[]): { fn: GenerateContentFn; seen: GenerateContentParameters[] } {
  const seen: GenerateContentParameters[] = [];
  let i = 0;
  return {
    seen,
    fn: async (params) => {
      seen.push(
        structuredClone({ ...params, config: { ...params.config, abortSignal: undefined } }),
      );
      const turn = turns[Math.min(i, turns.length - 1)];
      i += 1;
      return turn;
    },
  };
}

function textTurn(text: string, extra: Record<string, unknown> = {}) {
  return {
    responseId: "resp_text",
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    ...extra,
  };
}

function callTurn(
  calls: Array<{ name: string; args: Record<string, unknown>; id?: string }>,
  usage: Record<string, number> = { promptTokenCount: 100, candidatesTokenCount: 20 },
) {
  return {
    responseId: "resp_call",
    candidates: [
      {
        content: {
          role: "model",
          parts: calls.map((call) => ({
            functionCall: { name: call.name, args: call.args, ...(call.id ? { id: call.id } : {}) },
          })),
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: usage,
  };
}

function functionResponses(params: GenerateContentParameters | undefined) {
  const contents = (params?.contents ?? []) as Content[];
  return contents.flatMap((content) =>
    (content.parts ?? []).flatMap((part) =>
      part.functionResponse === undefined ? [] : [part.functionResponse],
    ),
  );
}

describe("GeminiAgentRuntime configuration and defaults", () => {
  it("accepts GEMINI_API_KEY or GOOGLE_API_KEY and explains what to set otherwise", async () => {
    const key = fakeSecret("google-api-key");
    for (const env of [{ GEMINI_API_KEY: key }, { GOOGLE_API_KEY: key }]) {
      expect(await makeRuntime({ env }).runtime.isConfigured()).toEqual({ ok: true });
    }
    for (const env of [{}, { GEMINI_API_KEY: "  ", GOOGLE_API_KEY: "" }]) {
      const status = await makeRuntime({ env }).runtime.isConfigured();
      expect(status.ok).toBe(false);
      expect(status.reason).toContain("Gemini");
      expect(status.hint).toContain("GEMINI_API_KEY");
      expect(status.hint).toContain("GOOGLE_GENAI_USE_VERTEXAI");
    }
  });

  it("accepts the Vertex AI flag with a project and a location, and names what is missing", async () => {
    const vertex = {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "demo-project",
      GOOGLE_CLOUD_LOCATION: "us-central1",
    };
    expect(await makeRuntime({ env: vertex }).runtime.isConfigured()).toEqual({ ok: true });
    expect(
      await makeRuntime({
        env: {
          GOOGLE_GENAI_USE_ENTERPRISE: "TRUE",
          GOOGLE_CLOUD_PROJECT: "demo-project",
          GOOGLE_CLOUD_LOCATION: "global",
        },
      }).runtime.isConfigured(),
    ).toEqual({ ok: true });

    const key = fakeSecret("google-api-key");
    const missing = await makeRuntime({
      env: { GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_PROJECT: "demo", GEMINI_API_KEY: key },
    }).runtime.isConfigured();
    expect(missing.ok).toBe(false);
    expect(missing.reason).toContain("Vertex AI");
    expect(missing.reason).toContain("GOOGLE_CLOUD_LOCATION");
    expect(missing.hint).toContain("gcloud auth application-default login");
    expect(JSON.stringify(missing)).not.toContain(key);
  });

  it("resolves the Gemini API key (GEMINI_API_KEY first) or Vertex AI without any key", () => {
    const gemini = fakeSecret("google-api-key", "gemini");
    const google = fakeSecret("google-api-key", "google");
    expect(resolveGeminiAuth({ GEMINI_API_KEY: gemini, GOOGLE_API_KEY: google })).toEqual({
      kind: "api-key",
      variable: "GEMINI_API_KEY",
      apiKey: gemini,
    });
    expect(resolveGeminiAuth({ GOOGLE_API_KEY: ` ${google} ` })).toEqual({
      kind: "api-key",
      variable: "GOOGLE_API_KEY",
      apiKey: google,
    });
    expect(
      resolveGeminiAuth({
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_CLOUD_PROJECT: "demo",
        GOOGLE_CLOUD_LOCATION: "europe-west4",
        GEMINI_API_KEY: gemini,
      }),
    ).toEqual({ kind: "vertex", project: "demo", location: "europe-west4" });
    // The newer flag wins over the older one, as in the SDK.
    expect(
      resolveGeminiAuth({
        GOOGLE_GENAI_USE_ENTERPRISE: "false",
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GEMINI_API_KEY: gemini,
      }),
    ).toMatchObject({ kind: "api-key" });
  });

  it("picks gemini-3.8-flash for analyze and gemini-4-hydrogen otherwise, unless a model is given", () => {
    const { runtime } = makeRuntime();
    expect(runtime.id).toBe("gemini");
    expect(DEFAULT_GEMINI_ANALYST_MODEL).toBe("gemini-3.8-flash");
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-4-hydrogen");
    expect(runtime.defaultModelFor("analyze")).toBe("gemini-3.8-flash");
    expect(runtime.defaultModelFor("adapt")).toBe("gemini-4-hydrogen");
    const custom = makeRuntime({ defaultModel: " gemini-4-neon " }).runtime;
    expect(custom.defaultModelFor("analyze")).toBe("gemini-4-neon");
    expect(custom.defaultModelFor("adapt")).toBe("gemini-4-neon");
  });
});

describe("GeminiAgentRuntime execution loop", () => {
  it("runs its own tool loop, replays the model's parts unchanged and validates the JSON answer", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "demo-app" }));
    const ledger: LedgerEntry[] = [];
    const modelContent = {
      role: "model",
      parts: [
        { text: "Looking at the manifest.", thought: true, thoughtSignature: "c2lnLXRob3VnaHQ=" },
        {
          functionCall: { id: "call-1", name: "Read", args: { file_path: "package.json" } },
          thoughtSignature: "c2lnLWNhbGw=",
          partMetadata: { kept: true },
        },
      ],
    };
    const usage1 = { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 };
    const usage2 = {
      promptTokenCount: 2000,
      cachedContentTokenCount: 1000,
      candidatesTokenCount: 100,
      thoughtsTokenCount: 50,
    };
    const answer = { summary: "Node app demo-app", risks: ["No health check"] };
    const { fn, seen } = scripted([
      {
        responseId: "resp_1",
        modelVersion: "gemini-3.8-flash-001",
        candidates: [{ content: modelContent, finishReason: "STOP", index: 0 }],
        usageMetadata: usage1,
      },
      {
        responseId: "resp_2",
        candidates: [
          {
            content: { role: "model", parts: [{ text: JSON.stringify(answer) }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: usage2,
      },
    ]);
    const { runtime, audit } = makeRuntime({
      generateContent: fn,
      costLedger: { append: async (entry) => void ledger.push(entry) },
    });

    const schema = z.object({ summary: z.string(), risks: z.array(z.string()) });
    const result = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Inspect the repo.",
      prompt: "Summarize this app.",
      projectRoot: root,
      profile: "read-only",
      output: { name: "architecture_summary", schema },
      effort: "xhigh",
    });

    expect(result).toMatchObject({
      ok: true,
      stopReason: "completed",
      output: answer,
      turns: 2,
      sessionId: "resp_1",
      model: "gemini-3.8-flash",
    });
    const expectedCost =
      calculateUsageCost("gemini-3.8-flash", usage1, NOW).costUsd +
      calculateUsageCost("gemini-3.8-flash", usage2, NOW).costUsd;
    expect(result.costUsd).toBeCloseTo(expectedCost, 12);
    expect(ledger).toEqual([
      { phase: "analyze", model: "gemini-3.8-flash", costUsd: result.costUsd },
    ]);

    expect(seen).toHaveLength(2);
    const first = seen[0];
    expect(first?.model).toBe("gemini-3.8-flash");
    expect(first?.config?.automaticFunctionCalling).toEqual({ disable: true });
    // gemini-3.8-flash has no xhigh thinking level, so xhigh maps to high.
    expect(first?.config?.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
    expect(first?.config?.tools).toEqual([
      {
        functionDeclarations: ["Read", "Glob", "Grep"].map((name) => ({
          name,
          description: expect.any(String),
          parametersJsonSchema: expect.objectContaining({ type: "object" }),
        })),
      },
    ]);
    // Tools and a response schema are never combined: the schema goes in the instruction.
    expect(first?.config?.responseJsonSchema).toBeUndefined();
    expect(first?.config?.responseMimeType).toBeUndefined();
    expect(String(first?.config?.systemInstruction)).toContain("Inspect the repo.");
    expect(String(first?.config?.systemInstruction)).toContain('"risks"');

    const second = seen[1]?.contents as Content[];
    expect(second).toHaveLength(3);
    expect(second[0]).toEqual({ role: "user", parts: [{ text: "Summarize this app." }] });
    expect(second[1]).toEqual(modelContent);
    expect(second[2]?.role).toBe("user");
    const [response] = functionResponses(seen[1]);
    expect(response?.id).toBe("call-1");
    expect(response?.name).toBe("Read");
    expect(String(response?.response?.output)).toContain("demo-app");

    expect(audit.entries.some((e) => e.kind === "tool-call" && e.action === "Read")).toBe(true);
    expect(audit.entries.some((e) => e.kind === "phase" && e.action === "analyze")).toBe(true);
  });

  it("asks for JSON with a response schema when the phase has no tools", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const { fn, seen } = scripted([textTurn('```json\n{"summary":"ok"}\n```')]);
    const { runtime } = makeRuntime({ generateContent: fn });
    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none",
      model: "gemini-4-neon",
      effort: "max",
      output: { name: "out", schema: z.object({ summary: z.string() }) },
    });
    expect(res).toMatchObject({ ok: true, output: { summary: "ok" } });
    expect(seen[0]?.config?.tools).toBeUndefined();
    expect(seen[0]?.config?.responseMimeType).toBe("application/json");
    expect(seen[0]?.config?.responseJsonSchema).toMatchObject({
      type: "object",
      properties: { summary: { type: "string" } },
    });
    expect(seen[0]?.config?.thinkingConfig).toEqual({ thinkingLevel: "XHIGH" });
  });

  it("asks once more without tools for the JSON when the final answer of a tool loop is not valid", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const prose = {
      role: "model",
      parts: [{ text: "The app is fine.", thoughtSignature: "c2ln" }],
    };
    const { fn, seen } = scripted([
      { responseId: "r1", candidates: [{ content: prose, finishReason: "STOP" }] },
      textTurn('{"summary":"fine"}'),
    ]);
    const { runtime } = makeRuntime({ generateContent: fn });
    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "read-only",
      output: { name: "out", schema: z.object({ summary: z.string() }) },
    });
    expect(res).toMatchObject({ ok: true, output: { summary: "fine" }, turns: 2 });
    expect(seen[1]?.config?.tools).toBeUndefined();
    expect(seen[1]?.config?.responseMimeType).toBe("application/json");
    const contents = seen[1]?.contents as Content[];
    expect(contents[1]).toEqual(prose);
    expect(contents[2]?.role).toBe("user");

    // Still invalid after the retry: invalid_output.
    const bad = scripted([textTurn("prose"), textTurn('{"wrong":true}')]);
    const { runtime: badRuntime } = makeRuntime({ generateContent: bad.fn });
    const failed = await badRuntime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "read-only",
      output: { name: "out", schema: z.object({ summary: z.string() }) },
    });
    expect(failed).toMatchObject({ ok: false, stopReason: "invalid_output", turns: 2 });
    expect(failed.error).toContain("out");
  });

  it("enforces ToolPolicy and answers every parallel call, refusing hosted or unknown tools", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    await writeFile(path.join(root, ".env"), "SECRET=super-secret-value\n");
    const events: RuntimeEvent[] = [];
    const { fn, seen } = scripted([
      callTurn([
        { name: "Read", args: { file_path: ".env" }, id: "a" },
        { name: "Write", args: { file_path: "hacked.txt", content: "bad" }, id: "b" },
        { name: "google_search", args: { query: "secrets" }, id: "c" },
        { name: "code_execution", args: { code: "print(1)" } },
      ]),
      textTurn("Done without secrets."),
    ]);
    const { runtime, audit } = makeRuntime({ generateContent: fn });
    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Read-only.",
      prompt: "Check.",
      projectRoot: root,
      profile: "read-only",
      onEvent: (e) => events.push(e),
    });

    expect(res).toMatchObject({ ok: true, text: "Done without secrets." });
    expect(JSON.stringify(seen)).not.toContain("super-secret-value");
    const responses = functionResponses(seen[1]);
    expect(responses.map((r) => [r.id, r.name])).toEqual([
      ["a", "Read"],
      ["b", "Write"],
      ["c", "google_search"],
      [undefined, "code_execution"],
    ]);
    for (const r of responses) expect(String(r.response?.error)).toContain("Tool call denied");
    const denied = audit.entries.filter((e) => e.kind === "tool-denied");
    expect(denied.map((e) => e.action)).toEqual([
      "Read",
      "Write",
      "google_search",
      "code_execution",
    ]);
    expect(events.filter((e) => e.kind === "tool-denied")).toHaveLength(4);
    await expect(readFile(path.join(root, "hacked.txt"), "utf8")).rejects.toThrow();
  });

  it("asks the ApprovalHandler on ask, shows workflow content redacted, and redacts what it sends", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const secret = fakeSecret("hcloud-token");
    await mkdir(path.join(root, ".github/workflows"), { recursive: true });
    await writeFile(path.join(root, "notes.txt"), `leaked ${secret}\n`);
    const redactor = new Redactor();
    redactor.addLiteral(secret, "HCLOUD_TOKEN");
    const approvalRequests: ApprovalRequest[] = [];
    const { fn, seen } = scripted([
      callTurn([
        { name: "Read", args: { file_path: "notes.txt" } },
        {
          name: "Write",
          args: { file_path: ".github/workflows/ci.yml", content: `env:\n  TOKEN: ${secret}\n` },
        },
      ]),
      textTurn("All done."),
    ]);
    const { runtime, audit } = makeRuntime({
      redactor,
      generateContent: fn,
      approvals: {
        request: async (req) => {
          approvalRequests.push(req);
          return { approved: false };
        },
      },
    });
    const res = await runtime.runPhase({
      phase: "adapt",
      systemPrompt: `Edit repo, never print ${secret}.`,
      prompt: `Prepare repo (ignore ${secret}).`,
      projectRoot: root,
      profile: "edit-repo",
    });

    expect(res.ok).toBe(true);
    expect(seen[0]?.model).toBe("gemini-4-hydrogen");
    const sent = JSON.stringify(
      seen.map((p) => ({ ...p, contents: (p.contents as Content[]).slice(0, 1) })),
    );
    expect(sent).not.toContain(secret);
    expect(JSON.stringify(functionResponses(seen[1]))).not.toContain(secret);
    expect(JSON.stringify(functionResponses(seen[1]))).toContain("leaked");
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.details).toContain("The new content:");
    expect(approvalRequests[0]?.details).not.toContain(secret);
    expect(audit.entries.some((e) => e.kind === "tool-denied" && e.decision === "refused")).toBe(
      true,
    );
    await expect(readFile(path.join(root, ".github/workflows/ci.yml"), "utf8")).rejects.toThrow();
  });

  it("refuses an unpriced model under maxBudgetUsd before the first call, and runs it without one", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    let calls = 0;
    const generateContent: GenerateContentFn = async () => {
      calls += 1;
      return textTurn("ok");
    };
    const { runtime } = makeRuntime({ generateContent });
    const request = {
      phase: "analyze" as const,
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none" as const,
      model: "gemini-9-mystery",
    };
    const denied = await runtime.runPhase({ ...request, maxBudgetUsd: 0.5 });
    expect(denied).toMatchObject({ ok: false, stopReason: "error", turns: 0 });
    expect(denied.error).toContain("list price");
    expect(denied.error).toContain("gemini-9-mystery");
    expect(calls).toBe(0);

    const ok = await runtime.runPhase(request);
    expect(ok).toMatchObject({ ok: true, costUsd: 0 });
    expect(calls).toBe(1);
  });

  it("fails closed under maxBudgetUsd on a response without usageMetadata, before any tool runs", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const { usageMetadata: _usage, ...noUsage } = callTurn([
      { name: "Glob", args: { pattern: "*" } },
    ]);
    const request = {
      phase: "adapt" as const,
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "edit-repo" as const,
    };

    const { runtime, audit } = makeRuntime({ generateContent: scripted([noUsage]).fn });
    const res = await runtime.runPhase({ ...request, maxBudgetUsd: 1 });
    expect(res).toMatchObject({ ok: false, stopReason: "error", turns: 1 });
    expect(res.error).toContain("usageMetadata");
    expect(res.error).toContain("spending limit");
    expect(audit.entries.some((e) => e.kind === "tool-call")).toBe(false);

    const { runtime: unlimited } = makeRuntime({
      generateContent: scripted([noUsage, textTurn("Done.")]).fn,
    });
    expect(await unlimited.runPhase(request)).toMatchObject({ ok: true, stopReason: "completed" });
  });

  it("fails closed under maxBudgetUsd on usageMetadata without token counts", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const emptyUsage = {
      ...callTurn([{ name: "Glob", args: { pattern: "*" } }]),
      usageMetadata: {},
    };
    const { runtime, audit } = makeRuntime({ generateContent: scripted([emptyUsage]).fn });
    const res = await runtime.runPhase({
      phase: "adapt",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "edit-repo",
      maxBudgetUsd: 1,
    });
    expect(res).toMatchObject({ ok: false, stopReason: "error", turns: 1 });
    expect(res.error).toContain("usageMetadata");
    expect(audit.entries.some((e) => e.kind === "tool-call")).toBe(false);
  });

  it("fails cleanly on a response that does not match the expected shape", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const { runtime } = makeRuntime({
      generateContent: async () => ({
        candidates: [
          { content: { role: "model", parts: [{ functionCall: { name: "Read", args: "x" } }] } },
        ],
      }),
    });
    const res = await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "read-only",
    });
    expect(res).toMatchObject({ ok: false, stopReason: "error" });
    expect(res.error).toContain("unexpected response");
  });

  it("maps every stop reason", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const base = { systemPrompt: "sys", prompt: "p", projectRoot: root };

    // invalid_output (no tools, so no second try)
    {
      const { runtime } = makeRuntime({ generateContent: scripted([textTurn('{"wrong":1}')]).fn });
      const res = await runtime.runPhase({
        ...base,
        phase: "analyze",
        profile: "none",
        output: { name: "out", schema: z.object({ summary: z.string() }) },
      });
      expect(res).toMatchObject({ ok: false, stopReason: "invalid_output", turns: 1 });
    }

    // max_turns
    {
      const { fn, seen } = scripted([callTurn([{ name: "Glob", args: { pattern: "*.ts" } }])]);
      const { runtime } = makeRuntime({ generateContent: fn });
      const res = await runtime.runPhase({
        ...base,
        phase: "analyze",
        profile: "read-only",
        maxTurns: 2,
      });
      expect(res).toMatchObject({ ok: false, stopReason: "max_turns", turns: 2 });
      expect(res.error).toContain("2 turns");
      expect(seen).toHaveLength(2);
    }

    // budget_exceeded: 1M input + 100k output on gemini-4-hydrogen = 1.50 + 0.75 USD
    {
      const ledger: LedgerEntry[] = [];
      const { runtime } = makeRuntime({
        generateContent: scripted([
          callTurn([{ name: "Glob", args: { pattern: "*.ts" } }], {
            promptTokenCount: 1_000_000,
            candidatesTokenCount: 100_000,
          }),
        ]).fn,
        costLedger: { append: async (entry) => void ledger.push(entry) },
      });
      const res = await runtime.runPhase({
        ...base,
        phase: "adapt",
        profile: "edit-repo",
        maxBudgetUsd: 1,
      });
      expect(res).toMatchObject({ ok: false, stopReason: "budget_exceeded", turns: 1 });
      expect(res.costUsd).toBeCloseTo(2.25, 9);
      expect(ledger).toEqual([
        { phase: "adapt", model: "gemini-4-hydrogen", costUsd: res.costUsd },
      ]);
    }

    // refused: a blocked prompt and a safety stop
    for (const turn of [
      {
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
        usageMetadata: { promptTokenCount: 10 },
      },
      {
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }],
        usageMetadata: { promptTokenCount: 10 },
      },
    ]) {
      const { runtime } = makeRuntime({ generateContent: scripted([turn]).fn });
      const res = await runtime.runPhase({ ...base, phase: "analyze", profile: "none" });
      expect(res).toMatchObject({ ok: false, stopReason: "refused" });
      expect(res.error).toContain("declined");
    }

    // aborted: before the first call, and during a call
    {
      const controller = new AbortController();
      controller.abort();
      const { runtime } = makeRuntime({
        generateContent: async () => {
          throw new Error("should not run");
        },
      });
      const res = await runtime.runPhase({
        ...base,
        phase: "analyze",
        profile: "none",
        signal: controller.signal,
      });
      expect(res).toMatchObject({ ok: false, stopReason: "aborted", turns: 0 });
    }
    {
      const controller = new AbortController();
      let signal: AbortSignal | undefined;
      const { runtime } = makeRuntime({
        generateContent: async (params) => {
          signal = params.config?.abortSignal;
          controller.abort();
          throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        },
      });
      const res = await runtime.runPhase({
        ...base,
        phase: "analyze",
        profile: "none",
        signal: controller.signal,
      });
      expect(res.stopReason).toBe("aborted");
      expect(signal).toBe(controller.signal);
    }

    // error: a stop the loop cannot continue from
    {
      const { runtime } = makeRuntime({
        generateContent: scripted([
          {
            candidates: [
              { content: { role: "model", parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" },
            ],
          },
        ]).fn,
      });
      const res = await runtime.runPhase({ ...base, phase: "analyze", profile: "read-only" });
      expect(res).toMatchObject({ ok: false, stopReason: "error" });
      expect(res.error).toContain("MALFORMED_FUNCTION_CALL");
    }
  });

  it("maps a rejected key or Vertex AI credentials to a plain-English error without the key", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const base = {
      phase: "analyze" as const,
      systemPrompt: "sys",
      prompt: "p",
      projectRoot: root,
      profile: "none" as const,
    };
    const key = fakeSecret("google-api-key");
    for (const status of [401, 403]) {
      const { runtime } = makeRuntime({
        env: { GOOGLE_API_KEY: key },
        generateContent: async () => {
          throw Object.assign(new Error(`{"error":{"code":${status}}}`), {
            name: "ApiError",
            status,
          });
        },
      });
      const res = await runtime.runPhase(base);
      expect(res).toMatchObject({ ok: false, stopReason: "error" });
      expect(res.error).toContain("GOOGLE_API_KEY");
      expect(res.error).toContain(`HTTP ${status}`);
      expect(res.error).not.toContain(key);
    }

    const { runtime: vertex } = makeRuntime({
      env: {
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_CLOUD_PROJECT: "p",
        GOOGLE_CLOUD_LOCATION: "global",
      },
      generateContent: async () => {
        throw Object.assign(new Error("denied"), { name: "ApiError", status: 403 });
      },
    });
    const res = await vertex.runPhase(base);
    expect(res.error).toContain("Vertex AI");
    expect(res.error).toContain("gcloud auth application-default login");
    expect(res.error).toContain("google-github-actions/auth");

    const { runtime: vertexAdc } = makeRuntime({
      env: {
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_CLOUD_PROJECT: "p",
        GOOGLE_CLOUD_LOCATION: "us-central1",
      },
      generateContent: async () => {
        throw new Error(
          "Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started",
        );
      },
    });
    const adcFail = await vertexAdc.runPhase(base);
    expect(adcFail).toMatchObject({ ok: false, stopReason: "error" });
    expect(adcFail.error).toContain("Vertex AI sign-in failed");
    expect(adcFail.error).toContain("google-github-actions/auth");
    expect(adcFail.error).toContain("id-token: write");
    expect(adcFail.error).toContain("roles/aiplatform.user");

    const { runtime: missing } = makeRuntime({ env: {} });
    const none = await missing.runPhase(base);
    expect(none).toMatchObject({ ok: false, stopReason: "error", turns: 0 });
    expect(none.error).toContain("GEMINI_API_KEY");
  });

  it("calls the Gemini API through the SDK client with the key and maps a rejected key", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    const key = fakeSecret("google-api-key");
    const redactor = new Redactor();
    redactor.addLiteral(key, "GEMINI_API_KEY");
    const urls: string[] = [];
    const keys: Array<string | null> = [];
    const bodies: Array<Record<string, unknown>> = [];
    let reply: () => Response = () =>
      Response.json({
        responseId: "resp_sdk",
        candidates: [
          { content: { role: "model", parts: [{ text: "SDK works." }] }, finishReason: "STOP" },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
      });
    const { runtime } = makeRuntime({
      redactor,
      env: { GEMINI_API_KEY: key },
      fetch: async (input, init) => {
        urls.push(input.toString());
        keys.push(new Headers(init?.headers).get("x-goog-api-key"));
        bodies.push(JSON.parse(String(init?.body)));
        return reply();
      },
    });
    const request = {
      phase: "analyze" as const,
      systemPrompt: "sys",
      prompt: "hello",
      projectRoot: root,
      profile: "read-only" as const,
    };
    const res = await runtime.runPhase(request);
    expect(res).toMatchObject({ ok: true, text: "SDK works.", sessionId: "resp_sdk" });
    expect(urls[0]).toContain("generativelanguage.googleapis.com");
    expect(urls[0]).toContain("models/gemini-3.8-flash:generateContent");
    expect(keys[0]).toBe(key);
    const tools = (bodies[0]?.tools ?? []) as Array<Record<string, unknown>>;
    expect(Object.keys(tools[0] ?? {})).toEqual(["functionDeclarations"]);

    reply = () =>
      Response.json(
        {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        },
        { status: 400 },
      );
    const rejected = await runtime.runPhase(request);
    expect(rejected).toMatchObject({ ok: false, stopReason: "error" });
    expect(rejected.error).toContain("GEMINI_API_KEY");
    expect(rejected.error).not.toContain(key);
  });
});

describe("GeminiAgentRuntime reading a part of a file", () => {
  it("masks the whole file with `redactLines` first", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    await writeFile(path.join(root, "app.txt"), "one\ntwo\nthree");
    const args = { file_path: "app.txt", offset: 2, limit: 1 };
    const { fn, seen } = scripted([callTurn([{ name: "Read", args }]), textTurn("Done.")]);
    const { runtime } = makeRuntime({
      generateContent: fn,
      redactLines: (text) => (text === "one\ntwo\nthree" ? "one\nmasked\nthree" : text),
    });
    await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Read.",
      prompt: "Read.",
      projectRoot: root,
      profile: "read-only",
    });
    expect(JSON.stringify(functionResponses(seen.at(-1)))).toContain("2\\tmasked");
  });

  it("sends nothing of a file it could not mask", async () => {
    const root = await tempDir("opscrew-gemini-runtime-");
    await writeFile(path.join(root, "app.txt"), "one\ntwo\nthree");
    const args = { file_path: "app.txt", offset: 2, limit: 1 };
    const { fn, seen } = scripted([callTurn([{ name: "Read", args }]), textTurn("Done.")]);
    const { runtime } = makeRuntime({
      generateContent: fn,
      redactLines: (text) => {
        if (text.includes("two")) throw new Error(`could not mask ${text}`);
        return text;
      },
    });
    await runtime.runPhase({
      phase: "analyze",
      systemPrompt: "Read.",
      prompt: "Read.",
      projectRoot: root,
      profile: "read-only",
    });
    expect(JSON.stringify(seen)).toContain("could not mask this result");
    expect(JSON.stringify(seen)).not.toContain("two");
  });
});
