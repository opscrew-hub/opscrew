import type { HookJSONOutput, Options, SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { ToolDecision } from "@opscrew/contracts";
import { MemoryAuditLog } from "@opscrew/core";
import { describe, expect, it, vi } from "vitest";
import type { BashServerSdk } from "./bash-tool";
import { ClaudeAgentRuntime } from "./runtime";
import { CLAUDE_AGENT_SDK_VERSION } from "./sdk";

const REQUEST = {
  phase: "adapt",
  profile: "edit-repo",
  systemPrompt: "You prepare the app.",
  prompt: "Prepare the app.",
  projectRoot: "/project",
} as const;

/** What a phase's script calls, as Claude Code would. */
interface Calls {
  /** The gate's hook before a call: whether it allows it. */
  gate(id: string, tool: string, input: Record<string, unknown>): Promise<boolean>;
  /** The Bash tool itself: whether it ran. */
  bash(id: string, input: Record<string, unknown>): Promise<boolean>;
  /** The hook after a call. */
  done(id: string, tool: string, input: Record<string, unknown>): Promise<void>;
}

/** Runs a phase that makes `script`'s calls; `rm` commands are denied, everything else allowed. */
async function phase(script: (calls: Calls) => Promise<void>) {
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
  const evaluate = vi.fn(
    ({ input }: { input: Record<string, unknown> }): ToolDecision =>
      String(input.command).startsWith("rm")
        ? { decision: "deny", reason: "No." }
        : { decision: "allow" },
  );
  const audit = new MemoryAuditLog();
  let bash: SdkMcpToolDefinition | undefined;
  // The SDK's shapes, keeping the tool so the test can call it as Claude Code would.
  const sdkTools = {
    tool: (name: string, description: string, inputSchema: object, handler: unknown) => ({
      name,
      description,
      inputSchema,
      handler,
    }),
    createSdkMcpServer: ({ name, tools }: { name: string; tools: SdkMcpToolDefinition[] }) => {
      bash = tools[0];
      return { type: "sdk", name, instance: {} };
    },
  } as unknown as BashServerSdk;
  const hook = async (
    options: Options | undefined,
    event: "PreToolUse" | "PostToolUse",
    id: string,
    tool: string,
    input: Record<string, unknown>,
  ): Promise<HookJSONOutput | undefined> =>
    options?.hooks?.[event]?.[0]?.hooks[0]?.(
      {
        hook_event_name: event,
        tool_name: tool,
        tool_input: input,
        tool_response: "ok",
        tool_use_id: id,
        session_id: "s",
        transcript_path: "",
        cwd: "/project",
      } as Parameters<NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]>[0]["hooks"][0]>[0],
      id,
      { signal: new AbortController().signal },
    );
  const runtime = new ClaudeAgentRuntime({
    policy: { evaluate },
    audit,
    redact: (text) => text,
    env: { ANTHROPIC_API_KEY: "test" },
    runner: { run },
    sdkTools,
    queryFn: async function* ({ options }) {
      await script({
        gate: async (id, tool, input) => {
          const answer = await hook(options, "PreToolUse", id, tool, input);
          return JSON.stringify(answer).includes('"permissionDecision":"allow"');
        },
        bash: async (id, input) => {
          const answer = await bash?.handler(input, {
            signal: new AbortController().signal,
            _meta: { "claudecode/toolUseId": id },
          });
          return answer?.isError === false;
        },
        done: async (id, tool, input) => {
          await hook(options, "PostToolUse", id, tool, input);
        },
      });
      yield* [];
    },
  });
  return { result: await runtime.runPhase(REQUEST), run, evaluate, audit };
}

const UNGATED = /without passing its safety gate/;

describe("OpsCrew's Bash in Claude Code", () => {
  it("refuses a call without the gate's decision, runs nothing and stops the phase", async () => {
    const { result, run, audit } = await phase(async ({ bash }) => {
      expect(await bash("unknown", { command: "ls" })).toBe(false);
    });
    expect(run).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(UNGATED);
    expect(audit.entries[0]).toMatchObject({
      action: "Bash",
      target: "ls",
      detail: expect.stringMatching(/^ungated/),
    });
  });

  it.each([
    ["another command", { command: "pwd", timeout_ms: 1000 }],
    ["another time limit", { command: "ls", timeout_ms: 2000 }],
    ["no time limit", { command: "ls" }],
  ])("refuses a call with %s than the gate decided on", async (_name, input) => {
    const { result, run } = await phase(async ({ gate, bash }) => {
      expect(await gate("t1", "Bash", { command: "ls", timeout_ms: 1000 })).toBe(true);
      expect(await bash("t1", input)).toBe(false);
    });
    expect(run).not.toHaveBeenCalled();
    expect(result.error).toMatch(UNGATED);
  });

  it("uses a decision once", async () => {
    const { result, run } = await phase(async ({ gate, bash }) => {
      // An argument the tool doesn't have never reaches it.
      expect(await gate("t1", "Bash", { command: "ls", description: "List" })).toBe(true);
      expect(await bash("t1", { command: "ls" })).toBe(true);
      expect(await bash("t1", { command: "ls" })).toBe(false);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.error).toMatch(UNGATED);
  });

  it("uses no other tool's decision", async () => {
    const { result, run } = await phase(async ({ gate, bash }) => {
      expect(await gate("t1", "Read", { command: "ls" })).toBe(true);
      expect(await bash("t1", { command: "ls" })).toBe(false);
    });
    expect(run).not.toHaveBeenCalled();
    expect(result.error).toMatch(UNGATED);
  });

  it("decides on each call of its own when an id comes again after its call ended", async () => {
    const { result, run, evaluate } = await phase(async ({ gate, bash, done }) => {
      const ls = { command: "ls" };
      for (let turn = 0; turn < 2; turn++) {
        expect(await gate("t1", "Bash", ls)).toBe(true);
        expect(await bash("t1", ls)).toBe(true);
        await done("t1", "mcp__opscrew__Bash", ls);
      }
      expect(await gate("t1", "Bash", { command: "rm -rf build" })).toBe(false);
    });
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.error).not.toMatch(UNGATED);
  });

  it("denies a call whose id another call in progress has, the same one too", async () => {
    const { run, audit } = await phase(async ({ gate, bash }) => {
      expect(await gate("t1", "Bash", { command: "ls" })).toBe(true);
      expect(await gate("t1", "Bash", { command: "pwd" })).toBe(false);
      expect(await gate("t1", "Bash", { command: "ls" })).toBe(false);
      expect(await gate("t1", "Read", { file_path: "a.txt" })).toBe(false);
      expect(await bash("t1", { command: "ls" })).toBe(true);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(audit.entries.filter(({ kind }) => kind === "tool-denied")).toHaveLength(3);
  });

  it("says which SDK version to install when the SDK can't hold the tool", async () => {
    const runtime = new ClaudeAgentRuntime({
      policy: { evaluate: () => ({ decision: "allow" }) },
      audit: new MemoryAuditLog(),
      redact: (text) => text,
      env: { ANTHROPIC_API_KEY: "test" },
      queryFn: async function* () {
        yield* [];
      },
    });
    const { error } = await runtime.runPhase(REQUEST);
    expect(error).toContain(`@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}`);
    expect(error).toContain("npm install");
  });
});
