import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { FakeAgentRuntime, fakeSecret } from "@opscrew/core/testing";
import { ClaudeAgentRuntime } from "@opscrew/runtime-claude";
import { GeminiAgentRuntime } from "@opscrew/runtime-gemini";
import { OpenAIAgentRuntime, OpenAICompatibleAgentRuntime } from "@opscrew/runtime-openai";
import { describe, expect, it } from "vitest";
import {
  budgetOption,
  createPhaseDeps,
  MODEL_SETUP_HINT,
  modelOption,
  promptsOf,
  servicesOf,
  withServices,
} from "./deps";
import { createTestContext } from "./test-context";
import { clackPrompts } from "./ui/prompts";

// Without OPSCREW_HOME a command writes below the user's home: here a folder of this test run.
process.env.HOME = path.join(tmpdir(), "opscrew-test-home");
process.env.USERPROFILE = process.env.HOME;

const root = path.resolve("project-root");
const home = path.resolve("opscrew-home");

describe("createPhaseDeps", () => {
  it("builds paths, stores and defaults from the context", () => {
    const ctx = createTestContext({ cwd: root, env: { OPSCREW_HOME: home } });
    const deps = createPhaseDeps(ctx);
    expect(deps.paths.root).toBe(root);
    expect(deps.paths.homeDir).toBe(home);
    expect(deps.runner).toBeInstanceOf(NodeCommandRunner);
    expect(typeof deps.fetch).toBe("function");
    expect(deps.reporter).toBe(ctx.reporter);
    expect(deps.redactor).toBe(ctx.redactor);
    expect(deps.version).toBe(ctx.version);
    expect(deps.interactive).toBe(false);
    expect(deps.runtime).toBeUndefined();
  });

  it("asks the registries over the network, unless fetch is faked; attached lookups win", async () => {
    const ctx = createTestContext({ cwd: root, env: { OPSCREW_HOME: home } });
    const real = createPhaseDeps(ctx);
    expect(typeof real.registryDs).toBe("function");
    expect(typeof real.registryNs).toBe("function");
    const faked = createPhaseDeps(
      withServices(createTestContext({ cwd: root }), { fetch: async () => new Response("") }),
    );
    expect(faked.registryDs).toBeUndefined();
    expect(faked.registryNs).toBeUndefined();
    const registryNs = async () => ["ns1.example.net"];
    const attached = createPhaseDeps(
      withServices(createTestContext({ cwd: root }), {
        fetch: async () => new Response(""),
        registryNs,
      }),
    );
    expect(attached.registryNs).toBe(registryNs);
  });

  it("registers the environment's secrets with the redactor", () => {
    const token = fakeSecret("hcloud-token");
    const ctx = createTestContext({ cwd: root, env: { HCLOUD_TOKEN: token } });
    const deps = createPhaseDeps(ctx);
    expect(deps.redactor.redact(`token ${token}`)).not.toContain(token);
  });

  it("adds the Claude runtime only when credentials exist and --no-ai is not given", () => {
    const env = { OPSCREW_HOME: home, ANTHROPIC_API_KEY: fakeSecret("anthropic-key") };
    const ctx = createTestContext({ cwd: root, env });
    expect(createPhaseDeps(ctx).runtime).toBeInstanceOf(ClaudeAgentRuntime);
    expect(createPhaseDeps(ctx, { ai: false }).runtime).toBeUndefined();
    const bedrock = createTestContext({ cwd: root, env: { CLAUDE_CODE_USE_BEDROCK: "1" } });
    expect(createPhaseDeps(bedrock).runtime).toBeInstanceOf(ClaudeAgentRuntime);
  });

  it("selects Claude or OpenAI runtimes for GitHub Actions OIDC federation", async () => {
    const gha = {
      OPSCREW_HOME: home,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-token-123456",
      GITHUB_REPOSITORY: "acme/shop",
      GITHUB_REF: "refs/heads/main",
    };
    const claudeOidc = createTestContext({
      cwd: root,
      env: {
        ...gha,
        ANTHROPIC_ORGANIZATION_ID: "org-1",
        ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      },
    });
    const claudeRuntime = createPhaseDeps(claudeOidc).runtime;
    expect(claudeRuntime).toBeInstanceOf(ClaudeAgentRuntime);
    expect(await claudeRuntime?.isConfigured()).toEqual({ ok: true });
    expect(claudeOidc.redactor.redact(`tok=${gha.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`)).not.toContain(
      gha.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    );

    const openaiOidc = createTestContext({
      cwd: root,
      env: {
        ...gha,
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
        OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1",
      },
    });
    const openaiRuntime = createPhaseDeps(openaiOidc).runtime;
    expect(openaiRuntime).toBeInstanceOf(OpenAIAgentRuntime);
    expect(await openaiRuntime?.isConfigured()).toEqual({ ok: true });

    // A stray ANTHROPIC_ORGANIZATION_ID without ANTHROPIC_FEDERATION_RULE_ID must not shadow OPENAI_API_KEY.
    const strayAnthropicOrg = createTestContext({
      cwd: root,
      env: {
        OPSCREW_HOME: home,
        ANTHROPIC_ORGANIZATION_ID: "org_stray",
        OPENAI_API_KEY: fakeSecret("openai-key"),
      },
    });
    expect(createPhaseDeps(strayAnthropicOrg).runtime).toBeInstanceOf(OpenAIAgentRuntime);

    // A stray OPENAI_WIF_AUDIENCE without provider/service-account IDs must not shadow GEMINI_API_KEY.
    const strayOpenAiAudience = createTestContext({
      cwd: root,
      env: {
        OPSCREW_HOME: home,
        OPENAI_WIF_AUDIENCE: "https://api.openai.com/v1",
        GEMINI_API_KEY: fakeSecret("google-api-key"),
      },
    });
    expect(createPhaseDeps(strayOpenAiAudience).runtime).toBeInstanceOf(GeminiAgentRuntime);
  });

  it("selects OpenAI when OPENAI_API_KEY is set without Anthropic, or when OPSCREW_RUNTIME=openai", async () => {
    const openaiKey = fakeSecret("openai-key");
    const anthropicKey = fakeSecret("anthropic-key");

    const openaiOnly = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, OPENAI_API_KEY: openaiKey },
    });
    expect(createPhaseDeps(openaiOnly).runtime).toBeInstanceOf(OpenAIAgentRuntime);
    expect(createPhaseDeps(openaiOnly, { ai: false }).runtime).toBeUndefined();

    const both = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, ANTHROPIC_API_KEY: anthropicKey, OPENAI_API_KEY: openaiKey },
    });
    expect(createPhaseDeps(both).runtime).toBeInstanceOf(ClaudeAgentRuntime);

    const forcedOpenai = createTestContext({
      cwd: root,
      env: {
        OPSCREW_HOME: home,
        ANTHROPIC_API_KEY: anthropicKey,
        OPENAI_API_KEY: openaiKey,
        OPSCREW_RUNTIME: "openai",
      },
    });
    expect(createPhaseDeps(forcedOpenai).runtime).toBeInstanceOf(OpenAIAgentRuntime);
    expect(createPhaseDeps(forcedOpenai, { ai: false }).runtime).toBeUndefined();

    const forcedWithoutKey = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, OPSCREW_RUNTIME: "openai" },
    });
    const runtime = createPhaseDeps(forcedWithoutKey).runtime;
    expect(runtime).toBeInstanceOf(OpenAIAgentRuntime);
    expect((await runtime?.isConfigured())?.ok).toBe(false);

    const typo = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, OPENAI_API_KEY: openaiKey, OPSCREW_RUNTIME: "openaai" },
    });
    expect(createPhaseDeps(typo).runtime).toBeInstanceOf(OpenAIAgentRuntime);
    expect(typo.errors).toContain('Ignoring unknown OPSCREW_RUNTIME="openaai"');
    expect(typo.errors).toContain('"gemini"');
    expect(typo.errors).toContain('"openai-compatible"');
  });

  it("orders Anthropic, OpenAI, Gemini, then an OpenAI-compatible server; OPSCREW_RUNTIME forces one", () => {
    const anthropic = { ANTHROPIC_API_KEY: fakeSecret("anthropic-key") };
    const openai = { OPENAI_API_KEY: fakeSecret("openai-key") };
    const gemini = { GEMINI_API_KEY: fakeSecret("google-api-key") };
    const compatible = { OPSCREW_COMPATIBLE_BASE_URL: "http://localhost:11434/v1" };
    const runtimeOf = (env: Record<string, string>) =>
      createPhaseDeps(createTestContext({ cwd: root, env: { OPSCREW_HOME: home, ...env } }))
        .runtime;

    expect(runtimeOf({ ...anthropic, ...openai, ...gemini, ...compatible })).toBeInstanceOf(
      ClaudeAgentRuntime,
    );
    expect(runtimeOf({ ...openai, ...gemini, ...compatible })).toBeInstanceOf(OpenAIAgentRuntime);
    expect(runtimeOf({ ...gemini, ...compatible })).toBeInstanceOf(GeminiAgentRuntime);
    expect(runtimeOf({ GOOGLE_API_KEY: fakeSecret("google-api-key") })).toBeInstanceOf(
      GeminiAgentRuntime,
    );
    expect(runtimeOf({ GOOGLE_GENAI_USE_VERTEXAI: "True" })).toBeInstanceOf(GeminiAgentRuntime);
    // GOOGLE_GENAI_USE_ENTERPRISE wins when set, as the Gemini runtime reads it.
    expect(
      runtimeOf({ GOOGLE_GENAI_USE_ENTERPRISE: "false", GOOGLE_GENAI_USE_VERTEXAI: "true" }),
    ).toBeUndefined();
    expect(runtimeOf(compatible)).toBeInstanceOf(OpenAICompatibleAgentRuntime);

    const all = { ...anthropic, ...openai, ...gemini, ...compatible };
    expect(runtimeOf({ ...all, OPSCREW_RUNTIME: "gemini" })).toBeInstanceOf(GeminiAgentRuntime);
    expect(runtimeOf({ ...all, OPSCREW_RUNTIME: "openai-compatible" })).toBeInstanceOf(
      OpenAICompatibleAgentRuntime,
    );
    expect(runtimeOf({ ...all, OPSCREW_RUNTIME: "Claude" })).toBeInstanceOf(ClaudeAgentRuntime);

    const noAi = createTestContext({ cwd: root, env: { ...all, OPSCREW_RUNTIME: "gemini" } });
    expect(createPhaseDeps(noAi, { ai: false }).runtime).toBeUndefined();
  });

  it("gives the Gemini and compatible runtimes the model named, and the compatible one none by default", async () => {
    const gemini = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, GEMINI_API_KEY: fakeSecret("google-api-key") },
    });
    expect(createPhaseDeps(gemini).runtime?.defaultModelFor?.("adapt")).toBe("gemini-4-hydrogen");
    expect(
      createPhaseDeps(gemini, { model: "gemini-4-neon" }).runtime?.defaultModelFor?.("analyze"),
    ).toBe("gemini-4-neon");

    const compatible = createTestContext({
      cwd: root,
      env: { OPSCREW_HOME: home, OPSCREW_COMPATIBLE_BASE_URL: "http://localhost:11434/v1" },
    });
    const unnamed = createPhaseDeps(compatible).runtime;
    expect(await unnamed?.isConfigured()).toMatchObject({
      ok: false,
      hint: expect.stringMatching(/--model.*OPSCREW_MODEL/),
    });
    const named = createPhaseDeps(compatible, { model: "qwen-coder" }).runtime;
    expect(await named?.isConfigured()).toEqual({ ok: true });
    expect(named?.defaultModelFor?.("adapt")).toBe("qwen-coder");
  });

  it("gives the runtime the redaction that keeps a file's lines", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-deps-"));
    try {
      const key = fakeSecret("private-key-pem", "deps").split("\n");
      await writeFile(path.join(dir, "app.txt"), ["one", ...key, "after"].join("\n"));
      const bodies: string[] = [];
      const call = {
        id: "c1",
        type: "function",
        function: {
          name: "Read",
          arguments: JSON.stringify({ file_path: "app.txt", offset: 4, limit: 1 }),
        },
      };
      const fetch = async (_url: unknown, init?: { body?: unknown }) => {
        bodies.push(String(init?.body));
        const message =
          bodies.length === 1
            ? { role: "assistant", content: null, tool_calls: [call] }
            : { role: "assistant", content: "Done." };
        const finish_reason = bodies.length === 1 ? "tool_calls" : "stop";
        return Response.json({
          id: "x",
          object: "chat.completion",
          created: 1,
          model: "local",
          choices: [{ index: 0, finish_reason, message }],
        });
      };
      const ctx = createTestContext({
        cwd: dir,
        env: { OPSCREW_HOME: home, OPSCREW_COMPATIBLE_BASE_URL: "http://localhost:11434/v1" },
      });
      const { runtime } = createPhaseDeps(withServices(ctx, { fetch }), { model: "local" });
      await runtime?.runPhase({
        phase: "analyze",
        systemPrompt: "Read.",
        prompt: "Read.",
        projectRoot: dir,
        profile: "read-only",
      });
      expect(bodies.at(-1)).toContain("4\\t[REDACTED:pem-private-key]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("registers the Gemini and compatible keys with the redactor", () => {
    // Values no built-in pattern masks, so only the variables' registration can hide them.
    const keys = {
      GEMINI_API_KEY: fakeSecret("hcloud-token", "gemini"),
      GOOGLE_API_KEY: fakeSecret("hcloud-token", "google"),
      OPSCREW_COMPATIBLE_API_KEY: fakeSecret("hcloud-token", "compatible"),
    };
    const deps = createPhaseDeps(createTestContext({ cwd: root, env: keys }));
    for (const key of Object.values(keys)) {
      expect(deps.redactor.redact(`key ${key}`)).not.toContain(key);
    }
  });

  it("names every runtime's variables in the setup hint", () => {
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "OPSCREW_COMPATIBLE_BASE_URL",
      "OPSCREW_RUNTIME",
    ]) {
      expect(MODEL_SETUP_HINT).toContain(name);
    }
  });

  it("uses attached services, but never a runtime with --no-ai", async () => {
    const runtime = new FakeAgentRuntime();
    const clock = { now: () => new Date("2026-10-11T00:00:00.000Z") };
    const ctx = withServices(createTestContext({ cwd: root, env: { OPSCREW_HOME: home } }), {
      runtime,
      clock,
    });
    expect(createPhaseDeps(ctx).runtime).toBe(runtime);
    expect(createPhaseDeps(ctx).clock).toBe(clock);
    expect(createPhaseDeps(ctx, { ai: false }).runtime).toBeUndefined();
    expect(servicesOf(createTestContext())).toEqual({});
    expect(promptsOf(createTestContext())).toBe(clackPrompts);
  });

  it("refuses non-plan approvals without a terminal and records them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-deps-"));
    try {
      const ctx = createTestContext({
        cwd: path.join(dir, "app"),
        env: { OPSCREW_HOME: path.join(dir, "home") },
      });
      const deps = createPhaseDeps(ctx, { approveHashes: ["a".repeat(64)] });
      const record = await deps.approvals.request({
        kind: "repo-write",
        title: "Commit 2 files",
        details: "",
      });
      expect(record.approved).toBe(false);
      expect(record.reason).toContain("needs a human approval");
      const apply = await deps.approvals.request({
        kind: "iac-apply",
        title: "Apply the plan",
        details: "",
        planHash: "A".repeat(64),
      });
      expect(apply.approved).toBe(true);
      const stored = await readFile(deps.paths.files.approvals, "utf8");
      expect(stored).toContain("Commit 2 files");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("budgetOption", () => {
  it("takes a positive number of US dollars", () => {
    expect(budgetOption("2")).toBe(2);
    expect(budgetOption(" 0.25 ")).toBe(0.25);
    for (const bad of ["0", "-1", "two", "", "Infinity"]) {
      expect(() => budgetOption(bad)).toThrow("Give the spending limit in US dollars");
    }
  });
});

describe("modelOption", () => {
  it("prefers --model, then OPSCREW_MODEL", () => {
    const ctx = createTestContext({ env: { OPSCREW_MODEL: "from-env" } });
    expect(modelOption(ctx, "flag")).toBe("flag");
    expect(modelOption(ctx, undefined)).toBe("from-env");
    expect(modelOption(createTestContext(), " ")).toBeUndefined();
  });
});
