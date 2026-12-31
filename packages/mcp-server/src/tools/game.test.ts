import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { recordServerAddress } from "@opscrew/agents";
import { forbiddenFetch, ScriptedRunner, SERVER_IPV4, testPlan } from "@opscrew/agents/testing";
import { claimLocalState, resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { registerGameSettingsTool } from "./game";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const VALUE = "a-value-only-the-file-holds";

/** `opscrew_game_settings` with `args`, on a native game whose files all hold `VALUE`. */
async function call(args: Record<string, unknown>, text = JSON.stringify({ name: VALUE })) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-game-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const base = testPlan({ deployed: true });
  await writeArtifact(
    "plan",
    path.join(dir, "opscrew", "plan.yaml"),
    DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } },
    }),
  );
  const paths = resolveProjectPaths(dir, { env });
  claimLocalState(paths);
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
  });
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerGameSettingsTool(server, deps, {
    services: {
      remote: (host) => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stderr: "",
          stdout: !command.includes("run --rm")
            ? "ids 1003:1003\npresent\n"
            : command.includes("'-iname'")
              ? "ok\n30 ./a.json\nend\n"
              : `ok\n${Buffer.from(text).toString("base64")}\n`,
        }),
      }),
    },
  });
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const { tools } = await client.listTools();
  const result = (await client.callTool({
    name: "opscrew_game_settings",
    arguments: args,
  })) as CallToolResult;
  return { result, tool: tools[0] };
}

describe("opscrew_game_settings", () => {
  it("lists files, then one file's settings, read-only and with no value", async () => {
    const files = await call({});
    expect(files.tool?.annotations?.readOnlyHint).toBe(true);
    expect(files.result.structuredContent).toMatchObject({
      version: 1,
      files: [
        { root: "data", path: "a.json", size: 30 },
        { root: "home", path: "a.json", size: 30 },
      ],
    });
    const { result } = await call({ file: "a.json" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      version: 1,
      format: "json",
      settings: [{ pointer: "/name", type: "string", access: "read-write" }],
    });
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  it("only counts the names without a value, and points to the terminal for them", async () => {
    const text = "Server\n{\n\tPvP true\n\tKilimanjaro\n}\n";
    for (const more of [{}, { format: "unturned" }, { showEmpty: true }, { "show-empty": true }]) {
      const { result, tool } = await call({ file: "Config.txt", ...more }, text);
      expect(JSON.stringify(result)).not.toContain("Kilimanjaro");
      expect(Object.keys(tool?.inputSchema.properties ?? {}).join(" ")).not.toMatch(/empty/i);
      expect(tool?.description).toContain("npx opscrew game settings");
      expect(tool?.description).toContain("--show-empty");
      if ("showEmpty" in more || "show-empty" in more) continue;
      expect(result.structuredContent).toMatchObject({ settings: [{}], withoutValue: 1 });
    }
  });

  it("answers a refusal with its code", async () => {
    const { result } = await call({ file: "../a.json" });
    expect(result.structuredContent).toMatchObject({ version: 1, error: { code: "path-refused" } });
  });
});
