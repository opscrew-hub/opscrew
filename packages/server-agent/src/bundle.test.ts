import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildAgentScript } from "../scripts/gen-bundle";
import { AGENT_SCRIPT } from "./generated/bundle";
import { AGENT_VERSION } from "./generated/version";

/** Made at run time, so no secret-shaped literal is committed. */
const token = fakeSecret("generic-password", "agent-token");

function agentEnv(): Record<string, string> {
  return {
    OPSCREW_AGENT_URL: "wss://example.com/agent",
    OPSCREW_AGENT_TOKEN: token,
    OPSCREW_APP: "shop",
    OPSCREW_ENVIRONMENT: "prod",
    OPSCREW_VERSION: "0.2.13",
    OPSCREW_PROJECT: "shop",
    OPSCREW_SERVICES: "app,worker",
    DOCKER_HOST: "unix:///run/opscrew-docker-ro/docker.sock",
  };
}

/** Runs the committed bundle on this Node with only `env` (and Windows' `SystemRoot`). */
async function runBundle(env: Record<string, string>) {
  const dir = await tempDir("opscrew-agent-bundle-");
  const script = join(dir, "agent.mjs");
  await writeFile(script, AGENT_SCRIPT, "utf8");
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const run = spawnSync(process.execPath, [script], {
    env: { ...system, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
  const output = `${run.stdout}${run.stderr}`;
  expect(output).not.toContain(token);
  return { status: run.status, output };
}

describe("the agent's bundle", () => {
  it("is the committed one: run gen:bundle after changing the agent", async () => {
    expect(AGENT_SCRIPT).toBe(await buildAgentScript());
  }, 30_000);

  it("names its version and how it is made", () => {
    const header = AGENT_SCRIPT.split("\n").slice(0, 3).join("\n");
    expect(header).toContain(AGENT_VERSION);
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("imports only Node's built-in modules", () => {
    const specifiers = [
      ...AGENT_SCRIPT.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...AGENT_SCRIPT.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...AGENT_SCRIPT.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ...AGENT_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier?.startsWith("node:"))).toEqual([]);
    expect(AGENT_SCRIPT).not.toMatch(/Dynamic require of/);
  });

  it("stays under 512 KiB", () => {
    expect(Buffer.byteLength(AGENT_SCRIPT, "utf8")).toBeLessThanOrEqual(512 * 1024);
  });

  it("holds no full zod: only zod/mini", () => {
    expect(AGENT_SCRIPT).not.toMatch(/zod\/v4\/locales\//);
    expect(AGENT_SCRIPT).not.toMatch(/zod\/v4\/classic\//);
    expect(AGENT_SCRIPT).not.toMatch(/["']ZodType["']/);
    expect(AGENT_SCRIPT).toMatch(/zod\/v4\/mini\//);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = AGENT_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("stops with the missing variable's name when one is not set", async () => {
    const env = agentEnv();
    delete env.OPSCREW_PROJECT;
    const { status, output } = await runBundle(env);
    expect(status).toBe(1);
    expect(output).toContain("OpsCrew's agent can't start: OPSCREW_PROJECT is not set.");
  }, 30_000);

  it("stops when it can't read its env files, since it couldn't mask their values", async () => {
    const { status, output } = await runBundle(agentEnv());
    expect(status).toBe(1);
    expect(output).toContain("OpsCrew's agent can't read its env files in /run/opscrew/env");
  }, 30_000);
});
