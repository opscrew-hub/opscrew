import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { describe, expect, it } from "vitest";
import { buildEncryptedReaderScript } from "../scripts/gen-bundle";
import { ENCRYPTED_READER_SCRIPT } from "./generated/encrypted-reader";

describe("the encrypted-file reader's bundle", () => {
  it("is the committed one: run gen:bundle after changing the reader", async () => {
    expect(ENCRYPTED_READER_SCRIPT).toBe(await buildEncryptedReaderScript());
  }, 30_000);

  it("says how it is made", () => {
    const header = ENCRYPTED_READER_SCRIPT.split("\n").slice(0, 4).join("\n");
    expect(header).toContain("src/encrypted-reader/main.ts");
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("imports only Node's built-in modules", () => {
    const specifiers = [
      ...ENCRYPTED_READER_SCRIPT.matchAll(
        /^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm,
      ),
      ...ENCRYPTED_READER_SCRIPT.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...ENCRYPTED_READER_SCRIPT.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ...ENCRYPTED_READER_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier?.startsWith("node:"))).toEqual([]);
    expect(ENCRYPTED_READER_SCRIPT).not.toMatch(/Dynamic require of/);
  });

  it("starts no program and opens no connection: what is in a file can't run", () => {
    expect(ENCRYPTED_READER_SCRIPT).not.toMatch(
      /node:(?:child_process|vm|worker_threads|net|http|https|dgram|tls)\b|\beval\(|new Function/,
    );
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = ENCRYPTED_READER_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });
});
