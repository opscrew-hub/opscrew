import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { MemoryAuditLog } from "@opscrew/core";
import { describe, expect, it, vi } from "vitest";
import type { BashServerSdk } from "./bash-tool";
import { ClaudeAgentRuntime } from "./runtime";

describe("OpsCrew's Bash in Claude Code", () => {
  it("refuses a call without the gate's decision, runs nothing and stops the phase", async () => {
    const run = vi.fn();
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
    const answers: unknown[] = [];
    const runtime = new ClaudeAgentRuntime({
      policy: { evaluate: () => ({ decision: "allow" }) },
      audit,
      redact: (text) => text,
      env: { ANTHROPIC_API_KEY: "test" },
      runner: { run },
      sdkTools,
      queryFn: async function* () {
        answers.push(
          await bash?.handler(
            { command: "ls" },
            { signal: new AbortController().signal, _meta: { "claudecode/toolUseId": "unknown" } },
          ),
        );
        yield* [];
      },
    });
    const result = await runtime.runPhase({
      phase: "adapt",
      profile: "edit-repo",
      systemPrompt: "You prepare the app.",
      prompt: "Prepare the app.",
      projectRoot: "/project",
    });
    expect(answers).toMatchObject([{ isError: true }]);
    expect(run).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/without passing its safety gate/);
    expect(audit.entries[0]).toMatchObject({
      action: "Bash",
      target: "ls",
      detail: expect.stringMatching(/^ungated/),
    });
  });
});
