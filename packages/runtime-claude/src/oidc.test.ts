import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  HookInput,
  HookJSONOutput,
  Options,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { AuditLog, PhaseRequest } from "@opscrew/contracts";
import { DefaultToolPolicy, Redactor, resolveAnthropicOidcConfig } from "@opscrew/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS, startAnthropicOidcTokenFile } from "./oidc";
import { ClaudeAgentRuntime, type QueryFn } from "./runtime";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

const AUDIT: AuditLog = {
  append: async () => {},
};

function sampleRequest(projectRoot: string): PhaseRequest<undefined> {
  return {
    phase: "analyze",
    profile: "read-only",
    projectRoot,
    systemPrompt: "Inspect the repository.",
    prompt: "Summarize this app.",
  };
}

function okResultMessage(): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 10,
    duration_api_ms: 5,
    is_error: false,
    num_turns: 1,
    result: "Done.",
    session_id: "sess-1",
    total_cost_usd: 0.001,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: "00000000-0000-4000-8000-000000000001",
  } as unknown as SDKMessage;
}

function baseOidcEnv(runnerTemp: string): Record<string, string> {
  return {
    RUNNER_TEMP: runnerTemp,
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-req-secret-token-value",
    ANTHROPIC_ORGANIZATION_ID: "org_test_123",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test_456",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "sa_test_789",
    ANTHROPIC_WORKSPACE_ID: "wrk_test_012",
  };
}

describe("ClaudeAgentRuntime native OIDC federation (ANTHROPIC_IDENTITY_TOKEN_FILE)", () => {
  it("writes a 0600 JWT file in RUNNER_TEMP, passes federation IDs without ANTHROPIC_AUTH_TOKEN, and deletes the file on exit", async () => {
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    const redactor = new Redactor();
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig-initial-jwt-secret";
    let capturedOptions: Options | undefined;
    let tokenFileDuringRun: string | undefined;
    let cacheDirDuringRun: string | undefined;
    let tokenContentsDuringRun: string | undefined;
    let tokenModeDuringRun: number | undefined;
    let cacheModeDuringRun: number | undefined;

    const queryFn: QueryFn = async function* ({ options }) {
      capturedOptions = options;
      tokenFileDuringRun = options?.env?.ANTHROPIC_IDENTITY_TOKEN_FILE;
      cacheDirDuringRun = options?.env?.CLAUDE_CODE_FEDERATION_CACHE_DIR;
      if (tokenFileDuringRun !== undefined) {
        tokenContentsDuringRun = await readFile(tokenFileDuringRun, "utf8");
        tokenModeDuringRun = (await stat(tokenFileDuringRun)).mode & 0o777;
      }
      if (cacheDirDuringRun !== undefined) {
        cacheModeDuringRun = (await stat(cacheDirDuringRun)).mode & 0o777;
      }
      yield okResultMessage();
    };

    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: baseOidcEnv(runnerTemp),
      onSecret: (value, label) => redactor.addLiteral(value, label),
      fetch: async (input) => {
        expect(new URL(String(input)).searchParams.get("audience")).toBe(
          "https://api.anthropic.com",
        );
        return new Response(JSON.stringify({ value: jwt }), { status: 200 });
      },
      queryFn,
    });

    expect(await runtime.isConfigured()).toEqual({ ok: true });
    const result = await runtime.runPhase(sampleRequest(projectRoot));
    expect(result.stopReason).toBe("completed");

    // Claude Code receives federation IDs + ANTHROPIC_IDENTITY_TOKEN_FILE, never ANTHROPIC_AUTH_TOKEN or GHA token vars.
    expect(capturedOptions?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(capturedOptions?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(capturedOptions?.env?.ANTHROPIC_FEDERATION_RULE_ID).toBe("fdrl_test_456");
    expect(capturedOptions?.env?.ANTHROPIC_ORGANIZATION_ID).toBe("org_test_123");
    expect(capturedOptions?.env?.ANTHROPIC_SERVICE_ACCOUNT_ID).toBe("sa_test_789");
    expect(capturedOptions?.env?.ANTHROPIC_WORKSPACE_ID).toBe("wrk_test_012");
    expect(capturedOptions?.env?.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(capturedOptions?.env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();

    expect(tokenFileDuringRun).toBeDefined();
    expect(cacheDirDuringRun).toBeDefined();
    expect(path.dirname(tokenFileDuringRun as string)).toBe(path.resolve(runnerTemp));
    expect(path.dirname(cacheDirDuringRun as string)).toBe(path.resolve(runnerTemp));
    expect(tokenContentsDuringRun).toBe(jwt);
    if (process.platform !== "win32") {
      expect(tokenModeDuringRun).toBe(0o600);
      expect(cacheModeDuringRun).toBe(0o700);
    }

    // Deleted once the phase finishes, and JWT is registered with the redactor.
    expect(existsSync(tokenFileDuringRun as string)).toBe(false);
    expect(existsSync(cacheDirDuringRun as string)).toBe(false);
    expect(redactor.redact(`leaked ${jwt}`)).not.toContain(jwt);
    expect(redactor.redact("leaked gha-req-secret-token-value")).not.toContain(
      "gha-req-secret-token-value",
    );
  });

  it("refreshes ANTHROPIC_IDENTITY_TOKEN_FILE every 2 minutes across a >10-minute run (fake clock)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    const redactor = new Redactor();
    let fetchCount = 0;
    const seenTokens: string[] = [];
    let tokenPath = "";

    const queryFn: QueryFn = async function* ({ options }) {
      tokenPath = options?.env?.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
      seenTokens.push(await readFile(tokenPath, "utf8"));
      // Advance 11 minutes (past Anthropic's ~10-minute single-exchange cap) in 2-minute steps.
      for (let step = 0; step < 5; step++) {
        await vi.advanceTimersByTimeAsync(ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS);
        const expected = `jwt-token-generation-${step + 2}`;
        await vi.waitFor(async () => {
          expect(await readFile(tokenPath, "utf8")).toBe(expected);
        });
        seenTokens.push(await readFile(tokenPath, "utf8"));
      }
      await vi.advanceTimersByTimeAsync(60_000);
      yield okResultMessage();
    };

    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: baseOidcEnv(runnerTemp),
      onSecret: (value, label) => redactor.addLiteral(value, label),
      fetch: async () => {
        fetchCount++;
        return new Response(JSON.stringify({ value: `jwt-token-generation-${fetchCount}` }), {
          status: 200,
        });
      },
      queryFn,
    });

    const result = await runtime.runPhase(sampleRequest(projectRoot));
    expect(result.stopReason).toBe("completed");
    expect(fetchCount).toBe(6);
    expect(seenTokens).toEqual([
      "jwt-token-generation-1",
      "jwt-token-generation-2",
      "jwt-token-generation-3",
      "jwt-token-generation-4",
      "jwt-token-generation-5",
      "jwt-token-generation-6",
    ]);
    for (const tok of seenTokens) {
      expect(redactor.redact(`tok=${tok}`)).not.toContain(tok);
    }
    expect(existsSync(tokenPath)).toBe(false);
  });

  it("refreshes again when the next refresh came due during a slow one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    let fetchCount = 0;
    let finishSlow = () => {};
    const slow = new Promise<void>((resolve) => {
      finishSlow = resolve;
    });
    const env = baseOidcEnv(runnerTemp);
    const oidc = resolveAnthropicOidcConfig(env);
    if (oidc.status !== "ready") throw new Error("the test's OIDC settings are incomplete");
    const handle = await startAnthropicOidcTokenFile({
      env,
      config: oidc.config,
      projectRoot: await makeTempDir("opscrew-claude-proj-"),
      fetch: async () => {
        const count = ++fetchCount;
        if (count === 2) await slow;
        return new Response(JSON.stringify({ value: `jwt-token-generation-${count}` }));
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(2 * ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS);
      expect(fetchCount).toBe(2);
      finishSlow();
      await vi.waitFor(async () => {
        expect(await readFile(handle.filePath, "utf8")).toBe("jwt-token-generation-3");
      });
    } finally {
      await handle.stop();
    }
    expect(fetchCount).toBe(3);
    expect(existsSync(handle.filePath)).toBe(false);
  });

  it("deletes ANTHROPIC_IDENTITY_TOKEN_FILE on phase failure and never writes inside the checkout", async () => {
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const redactor = new Redactor();
    let tokenPath = "";

    const queryFn: QueryFn = ({ options }) => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          tokenPath = options?.env?.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
          // Even though RUNNER_TEMP was set inside projectRoot, OpsCrew places the file outside it.
          expect(path.relative(projectRoot, tokenPath).startsWith("..")).toBe(true);
          expect(existsSync(tokenPath)).toBe(true);
          throw new Error("simulated agent crash");
        },
      }),
    });

    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: baseOidcEnv(path.join(projectRoot, "nested-temp")),
      fetch: async () =>
        new Response(JSON.stringify({ value: "jwt-fail-cleanup" }), { status: 200 }),
      queryFn,
    });

    const result = await runtime.runPhase(sampleRequest(projectRoot));
    expect(result.stopReason).toBe("error");
    expect(tokenPath).not.toBe("");
    expect(existsSync(tokenPath)).toBe(false);
  });

  it("denies agent tool calls targeting ANTHROPIC_IDENTITY_TOKEN_FILE or CLAUDE_CODE_FEDERATION_CACHE_DIR", async () => {
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    const redactor = new Redactor();
    let readDecision: HookJSONOutput | undefined;
    let cacheReadDecision: HookJSONOutput | undefined;
    let bashDecision: HookJSONOutput | undefined;
    let cacheBashDecision: HookJSONOutput | undefined;

    const queryFn: QueryFn = async function* ({ options }) {
      const tokenPath = options?.env?.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
      const cacheDir = options?.env?.CLAUDE_CODE_FEDERATION_CACHE_DIR ?? "";
      const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0];
      if (preHook === undefined) throw new Error("PreToolUse hook missing");
      const abort = new AbortController();
      readDecision = await preHook(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          tool_name: "Read",
          tool_use_id: "tu-1",
          tool_input: { file_path: tokenPath },
        } as unknown as HookInput,
        "tu-1",
        { signal: abort.signal },
      );
      cacheReadDecision = await preHook(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          tool_name: "Read",
          tool_use_id: "tu-1b",
          tool_input: { file_path: path.join(cacheDir, "session.json") },
        } as unknown as HookInput,
        "tu-1b",
        { signal: abort.signal },
      );
      bashDecision = await preHook(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          tool_name: "Bash",
          tool_use_id: "tu-2",
          tool_input: { command: 'cat "$ANTHROPIC_IDENTITY_TOKEN_FILE"' },
        } as unknown as HookInput,
        "tu-2",
        { signal: abort.signal },
      );
      cacheBashDecision = await preHook(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          tool_name: "Bash",
          tool_use_id: "tu-2b",
          tool_input: { command: 'ls "$CLAUDE_CODE_FEDERATION_CACHE_DIR"' },
        } as unknown as HookInput,
        "tu-2b",
        { signal: abort.signal },
      );
      yield okResultMessage();
    };

    const runtime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: baseOidcEnv(runnerTemp),
      fetch: async () =>
        new Response(JSON.stringify({ value: "jwt-denied-read" }), { status: 200 }),
      queryFn,
    });

    const result = await runtime.runPhase(sampleRequest(projectRoot));
    expect(result.stopReason).toBe("completed");
    expect(readDecision).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(cacheReadDecision).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(bashDecision).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(cacheBashDecision).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("prefers static ANTHROPIC_API_KEY over OIDC and fails closed on partial OIDC configuration", async () => {
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    const redactor = new Redactor();
    let oidcFetched = false;

    const staticRuntime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: { ...baseOidcEnv(runnerTemp), ANTHROPIC_API_KEY: "sk-ant-static-test-key" },
      fetch: async () => {
        oidcFetched = true;
        return new Response("unexpected", { status: 500 });
      },
      queryFn: async function* () {
        yield okResultMessage();
      },
    });
    expect((await staticRuntime.runPhase(sampleRequest(projectRoot))).stopReason).toBe("completed");
    expect(oidcFetched).toBe(false);

    const incompleteRuntime = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_only" },
      queryFn: async function* () {
        yield okResultMessage();
      },
    });
    const avail = await incompleteRuntime.isConfigured();
    expect(avail.ok).toBe(false);
    expect(avail.reason).toContain("ANTHROPIC_ORGANIZATION_ID");
  });

  it("refuses Claude OIDC federation when ANTHROPIC_BASE_URL is off-host, non-default port, or has embedded credentials", async () => {
    const projectRoot = await makeTempDir("opscrew-claude-proj-");
    const runnerTemp = await makeTempDir("opscrew-claude-runner-temp-");
    const redactor = new Redactor();

    for (const badUrl of [
      "https://gateway.example.com",
      "https://api.anthropic.com:8443",
      "https://user:super-secret-cred@api.anthropic.com",
    ]) {
      let fetched = false;
      const rt = new ClaudeAgentRuntime({
        policy: new DefaultToolPolicy(),
        audit: AUDIT,
        redact: redactor.redact,
        env: { ...baseOidcEnv(runnerTemp), ANTHROPIC_BASE_URL: badUrl },
        fetch: async () => {
          fetched = true;
          return new Response("unexpected", { status: 500 });
        },
        queryFn: async function* () {
          yield okResultMessage();
        },
      });
      const avail = await rt.isConfigured();
      expect(avail.ok, badUrl).toBe(false);
      expect(avail.reason, badUrl).toContain("https://api.anthropic.com");
      expect(avail.reason, badUrl).not.toContain("super-secret-cred");

      const res = await rt.runPhase(sampleRequest(projectRoot));
      expect(res.stopReason, badUrl).toBe("error");
      expect(res.error, badUrl).toContain("https://api.anthropic.com");
      expect(res.error, badUrl).not.toContain("super-secret-cred");
      expect(fetched, badUrl).toBe(false);
    }

    // Official https://api.anthropic.com (and :443) is accepted.
    const okRt = new ClaudeAgentRuntime({
      policy: new DefaultToolPolicy(),
      audit: AUDIT,
      redact: redactor.redact,
      env: { ...baseOidcEnv(runnerTemp), ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      queryFn: async function* () {
        yield okResultMessage();
      },
    });
    expect(await okRt.isConfigured()).toEqual({ ok: true });
  });
});
