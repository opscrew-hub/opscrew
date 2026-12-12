import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { describe, expect, it } from "vitest";
import { buildVerifierScript } from "../scripts/gen-bundle";
import { VERIFIER_SCRIPT } from "./generated/verifier";

describe("the verifier's bundle", () => {
  it("is the committed one: run gen:bundle after changing the verifier", async () => {
    expect(VERIFIER_SCRIPT).toBe(await buildVerifierScript());
  }, 30_000);

  it("says how it is made", () => {
    const header = VERIFIER_SCRIPT.split("\n").slice(0, 3).join("\n");
    expect(header).toContain("src/verifier/main.ts");
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("imports only Node's built-in modules", () => {
    const specifiers = [
      ...VERIFIER_SCRIPT.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...VERIFIER_SCRIPT.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...VERIFIER_SCRIPT.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ...VERIFIER_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier?.startsWith("node:"))).toEqual([]);
    expect(VERIFIER_SCRIPT).not.toMatch(/Dynamic require of/);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = VERIFIER_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });
});
