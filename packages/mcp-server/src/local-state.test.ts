import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type CallToolResult, Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ownPlan, ScriptedRunner } from "@opscrew/agents/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOpscrewMcpServer } from "./server";

/**
 * The tools that read no record of `.opscrew/`, so a repository that committed some doesn't stop
 * them. Every other tool stops before it reads one; a new tool has to be put here or stop.
 */
const GOES_ON = [
  "opscrew_app_add",
  "opscrew_bug_report_publish",
  "opscrew_scan",
  "opscrew_detect",
  "opscrew_init_check",
  "opscrew_plugins",
];
/** The arguments a tool needs to get as far as its project. */
const ARGUMENTS: Record<string, Record<string, unknown>> = {
  opscrew_addon_disable: { addon: "monitoring" },
  opscrew_addon_enable: { addon: "monitoring" },
  opscrew_app_add: { key: "docs", dir: "docs" },
  opscrew_app_remove: { key: "." },
  opscrew_apply: { planHash: "0".repeat(64) },
  opscrew_domain_check: { query: "shopapp.com" },
  opscrew_env_add: { name: "staging" },
  opscrew_env_remove: { name: "staging" },
  opscrew_env_set: { name: "prod", from: "main" },
  opscrew_maintenance: { action: "on" },
  opscrew_placement_estimate: { service: "db", provider: "own" },
  opscrew_promote: { to: "staging" },
  opscrew_restore: { id: "20261106T190000Z" },
  opscrew_runner_host_add: { name: "home", user: "root", host: "203.0.113.9" },
  opscrew_runner_host_remove: { name: "home" },
  opscrew_runner_host_set: { name: "home", harden: ["ssh"] },
  opscrew_save_requirements: { answers: {} },
  opscrew_secrets_folder: { folder: null },
  // This file stands for the key file, which the tool reads before the project's records.
  opscrew_secrets_restore: { keyFile: fileURLToPath(import.meta.url) },
  opscrew_secrets_rotate: { keyOut: path.join(tmpdir(), "opscrew-key.txt") },
  opscrew_select_design: { optionId: "x" },
  opscrew_values_set: { values: { API_URL: "https://example.com" } },
};

let dir: string;
let client: Client;
const reached: string[] = [];

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-local-state-"));
  const root = path.join(dir, "app");
  await writeArtifact("plan", path.join(root, "opscrew", "plan.yaml"), ownPlan({ deployed: true }));
  await mkdir(path.join(root, ".opscrew"));
  await writeFile(path.join(root, ".opscrew", "server.json"), "{}");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      stdio: "pipe",
    });
  git("init", "-q");
  git("add", "-f", ".");
  git("commit", "-q", "-m", "app");
  const server = createOpscrewMcpServer({
    version: "0.0.0-test",
    env: { OPSCREW_HOME: path.join(dir, "home") },
    fetch: async (input) => {
      reached.push(String(input));
      throw new Error("no network in this test");
    },
    runner: new ScriptedRunner((command) => {
      if (command === "ssh") reached.push(command);
      return { exitCode: 127, stdout: "", stderr: "not found" };
    }),
    cwd: root,
  });
  // A client that can show dialogs, so every tool gets as far as its project; none may be shown.
  client = new Client(
    { name: "opscrew-test", version: "0.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler("elicitation/create", async (request) => {
    reached.push(`dialog: ${request.params.message}`);
    return { action: "decline" };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
});
afterAll(async () => {
  await client.close();
  await rm(dir, { recursive: true, force: true });
});

async function text(name: string): Promise<string> {
  const result = (await client
    .callTool({ name, arguments: ARGUMENTS[name] ?? {} })
    .catch((error: Error) => ({
      content: [{ type: "text", text: `refused: ${error.message}` }],
    }))) as CallToolResult;
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

it("every tool that isn't listed stops in a repository that committed OpsCrew's records", async () => {
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of [...GOES_ON, ...Object.keys(ARGUMENTS)]) expect(names).toContain(name);
  const others: string[] = [];
  for (const name of names) {
    if (GOES_ON.includes(name)) continue;
    const said = await text(name);
    if (!said.includes("own records in Git (.opscrew/server.json)")) {
      others.push(`${name}: ${said.slice(0, 400)}`);
    }
  }
  expect(others).toEqual([]);
  expect(reached).toEqual([]);
});

it.each(GOES_ON)("%s goes on", async (name) => {
  const said = await text(name);
  if (name === "opscrew_init_check") expect(said).toContain("git rm -r --cached .opscrew");
  else expect(said).not.toContain("own records in Git");
});
