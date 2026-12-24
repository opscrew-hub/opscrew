import type {
  createSdkMcpServer,
  McpSdkServerConfigWithInstance,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { builtinToolSchemas, isRecord, type ToolExecResult } from "@opscrew/core";
import { z } from "zod";

/** The in-process MCP server that holds OpsCrew's own Bash tool. */
export const BASH_SERVER = "opscrew";
/** The name Claude Code gives that tool; everywhere else it is `Bash`. */
export const BASH_TOOL = `mcp__${BASH_SERVER}__Bash`;

/** Above the longest time limit a command can have, so that OpsCrew's own always ends it first. */
const CALL_TIMEOUT_MS = 330_000;
/** Above the longest output the tool returns (64,000 characters and a line on what was cut). */
const MAX_RESULT_CHARS = 80_000;

/** Claude Code's settings for MCP tools that would end a command or cut its output earlier. */
export const BASH_ENV = {
  MCP_TOOL_TIMEOUT: String(CALL_TIMEOUT_MS),
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(CALL_TIMEOUT_MS),
  MAX_MCP_OUTPUT_TOKENS: String(MAX_RESULT_CHARS),
} as const;

/** The SDK's functions that make an in-process MCP server. */
export interface BashServerSdk {
  createSdkMcpServer: typeof createSdkMcpServer;
  tool: typeof tool;
}

/**
 * OpsCrew's own Bash, the one the other runtimes use, for Claude Code. Its own Bash returns a failed
 * command's output as an error, which no hook can change; this one's output is masked before Claude
 * Code gets it, whether the command failed or not. `run` gets the call's id, by which the gate's
 * decision is found.
 */
export function bashServer(
  sdk: BashServerSdk,
  run: (
    input: Record<string, unknown>,
    toolUseId: string | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<ToolExecResult>,
): McpSdkServerConfigWithInstance {
  const description = builtinToolSchemas(["Bash"])[0]?.description ?? "";
  return sdk.createSdkMcpServer({
    name: BASH_SERVER,
    alwaysLoad: true,
    timeout: CALL_TIMEOUT_MS,
    tools: [
      {
        ...sdk.tool(
          "Bash",
          description,
          {
            command: z.string().describe("Shell command to run (use \\n for newlines)."),
            timeout_ms: z
              .number()
              .int()
              .optional()
              .describe("Optional timeout in milliseconds (default 120000, at most 300000)."),
          },
          async (args, extra) => {
            const { _meta: meta, signal } = isRecord(extra) ? extra : {};
            const id = isRecord(meta) ? meta["claudecode/toolUseId"] : undefined;
            const result = await run(
              args,
              typeof id === "string" ? id : undefined,
              signal instanceof AbortSignal ? signal : undefined,
            );
            return { content: [{ type: "text", text: result.output }], isError: !result.ok };
          },
        ),
        // Longer results reach the agent as a preview only.
        _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
      },
    ],
  });
}
