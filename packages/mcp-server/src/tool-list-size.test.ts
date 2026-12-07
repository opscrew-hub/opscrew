import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ScriptedRunner } from "@opscrew/agents/testing";
import { describe, expect, it } from "vitest";
import { createOpscrewMcpServer } from "./server";

/**
 * A client without MCP tool search loads every tool definition into every session, so the list
 * has a target (issue #9): about 10,000 tokens at four characters a token. It is a target, not a
 * cap: the list may grow past it as OpsCrew grows (the founder, 2026-12-07), and this test only
 * warns, so that growth is seen and kept lean, never blocked.
 */
const TOOL_LIST_TARGET = 40_000;

/** No tool may be removed to meet the target. */
const TOOL_COUNT = 48;

describe("tools/list", () => {
  it(`lists every tool and reports the list's size against its ${TOOL_LIST_TARGET}-character target`, async () => {
    const server = createOpscrewMcpServer({
      version: "0.0.0-test",
      env: {},
      fetch: async () => {
        throw new Error("no network in this test");
      },
      runner: new ScriptedRunner(),
      cwd: process.cwd(),
    });
    const client = new Client({ name: "opscrew-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { tools } = await client.listTools();
      const total = JSON.stringify(tools).length;
      const descriptions = tools.reduce((sum, t) => sum + (t.description?.length ?? 0), 0);
      const inputSchemas = tools.reduce((sum, t) => sum + JSON.stringify(t.inputSchema).length, 0);
      const instructions = client.getInstructions()?.length ?? 0;
      console.info(
        `tools/list: ${tools.length} tools, ${total} characters (descriptions ${descriptions}, input schemas ${inputSchemas}); instructions ${instructions}`,
      );
      expect(tools).toHaveLength(TOOL_COUNT);
      if (total > TOOL_LIST_TARGET) {
        console.warn(
          `tools/list is ${total - TOOL_LIST_TARGET} characters over its ${TOOL_LIST_TARGET}-character target: keep new descriptions short.`,
        );
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
