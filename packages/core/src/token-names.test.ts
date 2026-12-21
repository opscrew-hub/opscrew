import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPSCREW_TOKEN_NAMES } from "./index";

/** The Codex plugin's manifest, which `pnpm gen:providers` writes. */
const MANIFEST = fileURLToPath(
  new URL("../../../plugin/.codex-plugin/plugin.json", import.meta.url),
);

function pluginEnvVars(): string[] {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as {
    mcpServers: { opscrew: { env_vars: string[] } };
  };
  return manifest.mcpServers.opscrew.env_vars;
}

describe("OPSCREW_TOKEN_NAMES", () => {
  it("is sorted, unique and frozen", () => {
    expect([...OPSCREW_TOKEN_NAMES]).toEqual([...new Set(OPSCREW_TOKEN_NAMES)].sort());
    expect(Object.isFrozen(OPSCREW_TOKEN_NAMES)).toBe(true);
  });

  it("equals the names the Codex plugin forwards to the MCP server (its env_vars)", () => {
    expect([...OPSCREW_TOKEN_NAMES]).toEqual([...new Set(pluginEnvVars())].sort());
  });
});
