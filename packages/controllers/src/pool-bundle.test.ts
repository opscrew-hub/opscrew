import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildPoolScript, poolProviderFolders } from "../scripts/gen-pool-bundle";
import { POOL_SCRIPT, POOL_SHA256 } from "./generated/pool-bundle";
import { newPoolSlots } from "./pool";
import { BOOT, RECIPE } from "./pool.test-world";
import { poolProgramInput } from "./pool-program";

describe("the pool program's bundle", () => {
  it("is the committed one: run gen:pool-bundle after changing the program or a provider", async () => {
    expect(POOL_SCRIPT).toBe(await buildPoolScript());
    expect(POOL_SHA256).toBe(sha256Hex(POOL_SCRIPT));
  }, 30_000);

  it("has every provider that can hold a credential to a pool, and no other", () => {
    const able = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.controllerToken !== undefined);
    expect(poolProviderFolders()).toEqual(able.map((d) => d.id).sort());
    for (const { id } of CLOUD_PROVIDER_DECLARATIONS) {
      const has = POOL_SCRIPT.includes(`// ../providers/${id}/src/definition.ts`);
      expect([id, has]).toEqual([id, able.some((d) => d.id === id)]);
    }
  });

  it("reads no file and starts no program: it has only stdin, stdout and the network", () => {
    const specifiers = [
      ...POOL_SCRIPT.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...POOL_SCRIPT.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...POOL_SCRIPT.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect([...new Set(specifiers)].sort()).toEqual(["node:crypto", "node:path", "node:process"]);
    expect(Buffer.byteLength(POOL_SCRIPT, "utf8")).toBeLessThanOrEqual(2 * 1024 * 1024);
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      expect(POOL_SCRIPT.match(new RegExp(pattern.source, pattern.flags)), id).toBeNull();
    }
  });

  it("runs as one script, and says nothing when its input is cut short", async () => {
    const script = join(await tempDir("opscrew-pool-bundle-"), "pool.mjs");
    await writeFile(script, POOL_SCRIPT, "utf8");
    const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const run = (input: string) =>
      spawnSync(process.execPath, [script], {
        input,
        env: system,
        encoding: "utf8",
        timeout: 20_000,
      });
    const recipe = `${JSON.stringify(RECIPE)}\n`;
    const input = poolProgramInput({
      recipe,
      recipeSha256: sha256Hex("another"),
      boot: BOOT,
      wanted: undefined,
      slots: newPoolSlots(BOOT),
      run: "r1",
      credential: JSON.stringify({ TOKEN: fakeSecret("hcloud-token") }),
      firstBoot: {},
    });
    const refused = run(input);
    expect([refused.status, refused.stderr]).toEqual([0, ""]);
    expect(refused.stdout).toMatch(/^trouble recipe recipe-changed .*\nresult refused\n$/);
    const cut = run(input.slice(0, -5));
    expect([cut.status, cut.stdout, cut.stderr]).toEqual([1, "", ""]);
  }, 30_000);
});
