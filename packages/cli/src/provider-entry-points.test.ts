import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type CallToolResult, Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { forbiddenFetch, ScriptedRunner } from "@opscrew/agents/testing";
import { createOpscrewMcpServer } from "@opscrew/mcp-server";
import { ProviderCatalogueSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import type { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProgram } from "./program";
import { createTestContext } from "./test-context";
import { projectContext, run, type TempProject, tempProject } from "./ui/__fixtures__/harness";

/**
 * Every place a user or a tool picks a cloud server provider offers each one in the registry
 * (ADR 0041 D11), so a provider's package is all it takes to appear in all of them.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const IDS = CLOUD_PROVIDERS.map(({ id }) => id);

// biome-ignore lint/suspicious/noExplicitAny: the files are loosely typed JSON.
async function readJson(file: string): Promise<any> {
  return JSON.parse(await readFile(path.join(ROOT, file), "utf8"));
}

/** The choices of `opscrew <command…> <flag>`. */
function choices(commandPath: readonly string[], flag: string): readonly string[] | undefined {
  let command: Command | undefined = createProgram(createTestContext());
  for (const name of commandPath) command = command?.commands.find((c) => c.name() === name);
  return command?.options.find((option) => option.long === flag)?.argChoices;
}

/** Every `enum` of a deploy target in a plan schema that names at least one cloud provider. */
function targetEnums(schema: unknown, inTarget = false): string[][] {
  if (Array.isArray(schema)) return schema.flatMap((item) => targetEnums(item, inTarget));
  if (schema === null || typeof schema !== "object") return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    inTarget && key === "enum" && Array.isArray(value) && value.some((item) => IDS.includes(item))
      ? [value as string[]]
      : targetEnums(value, inTarget || key === "target"),
  );
}

let project: TempProject;
beforeAll(async () => {
  project = await tempProject();
  await writeFile(
    path.join(project.root, "package.json"),
    JSON.stringify({ name: "shop", dependencies: { express: "^5.0.0" } }),
  );
});
afterAll(async () => {
  await project.cleanup();
});

describe.each(CLOUD_PROVIDERS)("the cloud provider $id", (provider) => {
  const { id, displayName, credentials } = provider;
  // A move never goes to a provider whose servers are set up by host plans (ADR 0029 D15).
  const movable = !setsUpByHostPlan(id);

  it("is in the catalogue, with its credential variables", async () => {
    const ctx = createTestContext({ env: {}, cwd: project.root });
    expect(await run(ctx, "providers", "--json")).toBe(0);
    const catalogue = ProviderCatalogueSchema.parse(JSON.parse(ctx.output));
    const entry = catalogue.providers.find((p) => p.kind === "cloud-server" && p.id === id);
    expect(entry?.credentials.variables.map(({ name }) => name)).toEqual(credentials.envVars);
  });

  it("is a choice of interview --target, retarget --to (a cloud target) and env add --target", () => {
    expect(choices(["interview"], "--target")).toContain(id);
    if (movable) expect(choices(["retarget"], "--to")).toContain(id);
    else expect(choices(["retarget"], "--to")).not.toContain(id);
    expect(choices(["env", "add"], "--target")).toContain(id);
  });

  it("is in the MCP server's placement tool, interview help and retarget command (a cloud target)", async () => {
    const server = createOpscrewMcpServer({
      version: "0.0.0-test",
      env: { OPSCREW_HOME: path.join(project.dir, "mcp-home") },
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(),
      cwd: project.root,
    });
    const client = new Client({ name: "opscrew-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      // The tool takes the provider as a string it checks itself, so it must accept a cloud
      // target's id, and refuse one whose servers are set up by host plans (ADR 0029, D15).
      const placement = (await client.callTool({
        name: "opscrew_placement_estimate",
        arguments: { service: "db", provider: id, location: "any" },
      })) as CallToolResult;
      const refused = JSON.stringify(placement.content).includes("has no provider called");
      expect(refused, id).toBe(!movable);

      const questions = (await client.callTool({
        name: "opscrew_interview_questions",
        arguments: {},
      })) as CallToolResult;
      const help = questions.content
        .flatMap((content) => (content.type === "text" ? content.text.split("\n") : []))
        .find((line) => line.includes("Answer: Where the app runs"));
      expect(help).toContain(`"${id}" (${displayName})`);

      const retarget = /`npx opscrew retarget --to <([^>]+)>`/.exec(client.getInstructions() ?? "");
      if (movable) expect(retarget?.[1]?.split("|")).toContain(id);
      else expect(retarget?.[1]?.split("|")).not.toContain(id);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("is in the published plan and requirements schemas' provider enums", async () => {
    const plan = targetEnums(await readJson("packages/plan-schema/schemas/plan.schema.json"));
    expect(plan.length).toBeGreaterThan(0);
    for (const values of plan) expect(values).toContain(id);
    const requirements = await readJson("packages/plan-schema/schemas/requirements.schema.json");
    expect(requirements.properties.provider.enum).toContain(id);
  });

  it("has its credential variables forwarded by the Codex plugin", async () => {
    const codex = await readJson("plugin/.codex-plugin/plugin.json");
    expect(codex.mcpServers.opscrew.env_vars).toEqual(
      expect.arrayContaining([...credentials.envVars]),
    );
  });

  it("is checked by opscrew init when its credentials alone are set", async () => {
    const others = new Set(CLOUD_PROVIDERS.flatMap((p) => p.credentials.envVars));
    const env = Object.fromEntries(
      Object.entries(project.env).filter(([name]) => !others.has(name)),
    );
    const set = credentials.mode === "all" ? credentials.envVars : credentials.envVars.slice(0, 1);
    set.forEach((name, i) => {
      env[name] = `entry-point-parity-value-${i}`;
    });
    const ctx = projectContext({ ...project, env });
    await run(ctx, "init", "--offline");
    const title = `${displayName} ${credentials.mode === "all" ? "credentials" : "token"}`;
    const line = ctx.output.split("\n").find((text) => text.includes(`✓ ${title} — `));
    expect(line, ctx.output).toBeDefined();
    for (const name of set) expect(line).toContain(name);
  });
});
