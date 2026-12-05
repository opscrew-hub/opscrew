import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult, ElicitResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  createProject,
  FakeGitHub,
  forbiddenFetch,
  projectRunner,
  testPlan,
} from "@opscrew/agents/testing";
import { findExecutable, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, setCurrentOpscrewVersion } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { createOpscrewMcpServer } from "../server";
import { auditText } from "./__fixtures__/audit";
import { registerValuesTools } from "./values";

const SESSION = fakeSecret("generic-password", "mcp-values-session");
const STRIPE_KEY = fakeSecret("stripe-live-key", "mcp-values-stripe");
const LEAKED_KEY = fakeSecret("stripe-live-key", "mcp-values-leaked");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  setCurrentOpscrewVersion(undefined);
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
// biome-ignore lint/suspicious/noExplicitAny: structured content is loosely typed JSON.
const dataOf = (result: CallToolResult) => result.structuredContent as Record<string, any>;

function valuesPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        ...base.app.env,
        { name: "FEATURE_FLAG", secret: false, source: "user" },
        { name: "OPTIONAL_MODE", secret: false, source: "user" },
      ],
    },
  });
}

async function connect(
  options: {
    dialogs?: boolean;
    approve?: boolean;
    record?: { app: Record<string, string>; build: Record<string, string> } | null;
  } = {},
) {
  const plan = valuesPlan();
  const project = await createProject(plan);
  cleanups.push(() => rm(project.root, { recursive: true, force: true, maxRetries: 3 }));
  cleanups.push(() => rm(project.bare, { recursive: true, force: true, maxRetries: 3 }));
  const env = {
    ...process.env,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    OPSCREW_HOME: await tempDir("opscrew-mcp-values-home-"),
  };
  const home = resolveProjectPaths(project.root, { env }).projectHomeDir;
  if (options.record !== null) {
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, "app_values.json"),
      `${JSON.stringify(
        options.record ?? {
          app: {
            SESSION_SECRET: SESSION,
            STRIPE_SECRET_KEY: STRIPE_KEY,
            FEATURE_FLAG: "off",
          },
          build: {},
        },
      )}\n`,
    );
  }
  const deps = resolveMcpDeps({
    version: "0.2.15",
    env,
    fetch: forbiddenFetch,
    runner: projectRunner(),
    clock: { now: () => new Date("2026-12-05T12:00:00.000Z") },
    cwd: project.root,
  });
  const github = new FakeGitHub();
  const server = new McpServer({ name: "opscrew", version: "0.2.15" });
  registerValuesTools(server, deps, { provisionServices: { github } });
  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    options.dialogs === true ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const elicited: unknown[] = [];
  if (options.dialogs === true) {
    client.setRequestHandler("elicitation/create", async (request) => {
      elicited.push(request.params);
      const reply: ElicitResult =
        options.approve === false
          ? { action: "decline" }
          : { action: "accept", content: { approve: true } };
      return reply;
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return {
    root: project.root,
    env,
    github,
    client,
    elicited,
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>,
  };
}

describe.skipIf(!findExecutable("git"))("app values MCP tools (#175)", () => {
  it("lists both tools with read-only vs user-gated annotations", async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("opscrew_values_list")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("opscrew_values_list")?.annotations?.openWorldHint).toBe(false);
    expect(byName.get("opscrew_values_set")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("opscrew_values_set")?._meta).toMatchObject({
      "anthropic/requiresUserInteraction": true,
    });
  });

  it("opscrew_values_list reports set/unset and plain values ONLY for secret: false, never secrets", async () => {
    const h = await connect();
    const result = await h.call("opscrew_values_list");
    expect(result.isError, textOf(result)).toBeFalsy();
    const data = dataOf(result);
    expect(data.hasRecord).toBe(true);
    expect(data.values).toEqual([
      { name: "DATABASE_URL", secret: true, source: "derived", set: false },
      { name: "FEATURE_FLAG", secret: false, source: "user", set: true, value: "off" },
      { name: "OPTIONAL_MODE", secret: false, source: "user", set: false },
      { name: "SESSION_SECRET", secret: true, source: "generated", set: true },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user", set: true },
    ]);
    const serialized = `${textOf(result)}\n${JSON.stringify(data)}`;
    expect(serialized).toContain("FEATURE_FLAG");
    expect(serialized).toContain("value: off");
    expect(serialized).not.toContain(SESSION);
    expect(serialized).not.toContain(STRIPE_KEY);
  });

  it("opscrew_values_list reports unknown set state cleanly when no local record exists", async () => {
    const h = await connect({ record: null });
    const result = await h.call("opscrew_values_list");
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(dataOf(result).hasRecord).toBe(false);
    expect(textOf(result)).toContain("set: unknown");
    expect(textOf(result)).toContain("opscrew secrets restore");
  });

  it("opscrew_values_set updates declared secret: false keys after dialog approval without wiping secrets", async () => {
    const h = await connect({ dialogs: true });
    const result = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: "on", OPTIONAL_MODE: "canary" },
      redeploy: true,
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
    const appEnv = h.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(appEnv).toContain(`SESSION_SECRET=${SESSION}`);
    expect(appEnv).toContain(`STRIPE_SECRET_KEY=${STRIPE_KEY}`);
    expect(appEnv).toContain("FEATURE_FLAG=on");
    expect(appEnv).toContain("OPTIONAL_MODE=canary");
    expect(h.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(dataOf(result)).toMatchObject({
      environment: "prod",
      updated: ["FEATURE_FLAG", "OPTIONAL_MODE"],
      runUrl: "https://github.com/acme/shop/actions/runs/42",
    });

    // Follow-up list reflects the updated plain values, still never exposing secrets.
    const listed = await h.call("opscrew_values_list");
    expect(dataOf(listed).values).toContainEqual({
      name: "FEATURE_FLAG",
      secret: false,
      source: "user",
      set: true,
      value: "on",
    });
    expect(dataOf(listed).values).toContainEqual({
      name: "OPTIONAL_MODE",
      secret: false,
      source: "user",
      set: true,
      value: "canary",
    });
    const combined = `${textOf(result)}\n${textOf(listed)}\n${await auditText(h.root, h.env)}`;
    expect(combined).not.toContain(SESSION);
    expect(combined).not.toContain(STRIPE_KEY);
  });

  it("refuses secret: true, undeclared, secret-shaped, empty, declined, and headless calls without touching CI", async () => {
    // Headless client (no dialog capability) is refused with terminal command.
    const headless = await connect({ dialogs: false });
    const noDialog = await headless.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(noDialog.isError).toBe(true);
    expect(textOf(noDialog)).toContain("npx opscrew values set --from-file <file>");
    expect(headless.github.secrets.size).toBe(0);

    const h = await connect({ dialogs: true });

    // Refuses secret: true key and never echoes the passed value.
    const secretRefused = await h.call("opscrew_values_set", {
      values: { STRIPE_SECRET_KEY: LEAKED_KEY },
    });
    expect(secretRefused.isError).toBe(true);
    expect(textOf(secretRefused)).toContain("marked secret");
    expect(textOf(secretRefused)).toContain("npx opscrew values set STRIPE_SECRET_KEY");
    expect(textOf(secretRefused)).not.toContain(LEAKED_KEY);

    // Refuses undeclared key and never echoes the passed value.
    const undeclared = await h.call("opscrew_values_set", {
      values: { UNDECLARED_VAR: LEAKED_KEY },
    });
    expect(undeclared.isError).toBe(true);
    expect(textOf(undeclared)).toContain("not declared in app.env");
    expect(textOf(undeclared)).not.toContain(LEAKED_KEY);

    // Refuses secret-shaped value passed to a secret: false key.
    const secretShaped = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: LEAKED_KEY },
    });
    expect(secretShaped.isError).toBe(true);
    expect(textOf(secretShaped)).toContain("looks like a secret");
    expect(textOf(secretShaped)).not.toContain(LEAKED_KEY);

    // Refuses empty values map.
    const empty = await h.call("opscrew_values_set", { values: {} });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain("at least one declared non-secret variable");

    expect(h.elicited).toHaveLength(0);
    expect(h.github.secrets.size).toBe(0);

    // Declined dialog changes nothing.
    const declined = await connect({ dialogs: true, approve: false });
    const res = await declined.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(res.isError).toBe(true);
    expect(declined.elicited).toHaveLength(1);
    expect(declined.github.secrets.size).toBe(0);
  });

  it("surfaces CLI-vs-plan version mismatch guidance when reading a newer plan.yaml via MCP (#175)", async () => {
    const dir = await tempDir("opscrew-mcp-newer-plan-");
    await mkdir(path.join(dir, "opscrew"), { recursive: true });
    await writeFile(
      path.join(dir, "opscrew", "plan.yaml"),
      [
        "schemaVersion: 1",
        "app:",
        "  name: shop",
        "  port: 3000",
        "  futureField: true",
        "deployment:",
        "  generatedBy: 0.2.99",
        "",
      ].join("\n"),
    );
    const server = createOpscrewMcpServer({
      version: "0.2.13",
      env: { OPSCREW_HOME: await tempDir("opscrew-mcp-ver-home-") },
      fetch: forbiddenFetch,
      runner: projectRunner(),
      cwd: dir,
    });
    const client = new Client({ name: "opscrew-test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const result = (await client.callTool({
      name: "opscrew_values_list",
      arguments: { projectDir: dir },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("generated by OpsCrew 0.2.99");
    expect(textOf(result)).toContain("newer than this OpsCrew (0.2.13)");
    expect(textOf(result)).toContain("npm i -g opscrew@latest");
  });
});
