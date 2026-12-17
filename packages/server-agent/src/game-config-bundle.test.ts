import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { expandFakeSecrets, fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildGameConfigScript } from "../scripts/gen-bundle";
import { GAME_CONFIG_SCRIPT } from "./generated/game-config";

/** Arma Reforger's config and plan.md D5's grant, as in T8906's edit core tests. */
const ARMA_PATH = "serverfiles/armarserver_config.json";
const ARMA_ENTRY = {
  path: ARMA_PATH,
  format: "json",
  fields: [
    { pointer: "/game/name", type: "string", maxLength: 64, access: "read-write" },
    { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128, access: "read-write" },
    { pointer: "/game/visible", type: "boolean", access: "read-write" },
    { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean", access: "read-write" },
    { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
  ],
};
const ARMA_TEXT = expandFakeSecrets(
  readFileSync(
    new URL("./game-config/__fixtures__/json/armar-server.json", import.meta.url),
    "utf8",
  ),
);
const ARMA_PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
const ARMA_PATCHED = ARMA_TEXT.replace('"maxPlayers": 64', '"maxPlayers": 48').replace(
  '"disableThirdPerson": false',
  '"disableThirdPerson": true',
);
const FIXTURE_SECRETS = ["rcon", "game", "admin"].map((seed) =>
  fakeSecret("generic-password", seed),
);

/**
 * An ESM host like the game agents: it gives the fragment `require` through `createRequire`,
 * embeds it, and runs a read, a patch, a read and a rollback on the data folder in argv[2].
 */
function hostScript(): string {
  return [
    'import { createRequire } from "node:module";',
    'import { readFileSync } from "node:fs";',
    "const require = createRequire(import.meta.url);",
    "const before = new Set(Object.getOwnPropertyNames(globalThis));",
    GAME_CONFIG_SCRIPT,
    "const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));",
    "const { createGameConfigEditor, nodeConfigFiles } = globalThis.OpsCrewGameConfig;",
    "const [dataRoot, recoveryRoot, entryFile] = process.argv.slice(2);",
    "const editor = createGameConfigEditor({",
    "  entries: [JSON.parse(readFileSync(entryFile, 'utf8'))],",
    "  files: nodeConfigFiles({ dataRoot, recoveryRoot }),",
    "  revisionKey: new Uint8Array(32).fill(7),",
    "  checks: { knownSecrets: [], redact: (text) => text },",
    "  now: () => new Date('2026-12-17T10:00:00.000Z'),",
    "});",
    `const file = ${JSON.stringify(ARMA_PATH)};`,
    "const stopped = { running: false };",
    "const results = [];",
    "const handle = async (request) => {",
    "  const { reply } = await editor.handle({ action: 'config-edit', file, ...request }, stopped);",
    "  results.push(reply);",
    "  if (!reply.ok) throw new Error(reply.code);",
    "  return reply;",
    "};",
    "const first = await handle({ requestId: 'read-1', op: 'read' });",
    `const patched = await handle({ requestId: 'patch-1', op: 'patch', revision: first.revision, set: ${JSON.stringify(ARMA_PATCH)} });`,
    "const patchedText = readFileSync(dataRoot + '/' + file, 'utf8');",
    "await handle({ requestId: 'read-2', op: 'read' });",
    "await handle({ requestId: 'rollback-1', op: 'rollback', revision: patched.revision });",
    "const rolledBackText = readFileSync(dataRoot + '/' + file, 'utf8');",
    "process.stdout.write(JSON.stringify({ added, results, patchedText, rolledBackText }));",
  ].join("\n");
}

interface HostRun {
  added: string[];
  results: Record<string, unknown>[];
  patchedText: string;
  rolledBackText: string;
}

/** Runs the committed fragment on this Node, outside Vitest, on a copy of the Arma fixture. */
async function runFragment(): Promise<HostRun> {
  const dir = await tempDir("opscrew-game-config-bundle-");
  const dataRoot = join(dir, "data");
  mkdirSync(join(dataRoot, "serverfiles"), { recursive: true });
  writeFileSync(join(dataRoot, ...ARMA_PATH.split("/")), ARMA_TEXT);
  const entryFile = join(dir, "entry.json");
  writeFileSync(entryFile, JSON.stringify(ARMA_ENTRY));
  const script = join(dir, "host.mjs");
  writeFileSync(script, hostScript());
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const run = spawnSync(process.execPath, [script, dataRoot, join(dir, "recovery"), entryFile], {
    env: system,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout) as HostRun;
}

describe("the game config fragment", () => {
  it("is the committed one: run gen:bundle after changing the adapters", async () => {
    expect(GAME_CONFIG_SCRIPT).toBe(await buildGameConfigScript());
  }, 30_000);

  it("says how it is made and what it needs", () => {
    const header = GAME_CONFIG_SCRIPT.split("\n").slice(0, 4).join("\n");
    expect(header).toContain("src/game-config/main.ts");
    expect(header).toContain("Node 18");
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("is one IIFE that sets only OpsCrewGameConfig", () => {
    const code = GAME_CONFIG_SCRIPT.split("\n")
      .filter((line) => !line.startsWith("//") && line.trim() !== "")
      .join("\n");
    expect(code).toMatch(/^\(\(\) => \{\n"use strict";\n/);
    expect(code).toMatch(/\}\)\(\);$/);
    expect(GAME_CONFIG_SCRIPT).toContain("globalThis.OpsCrewGameConfig =");
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/^\s*(?:import|export)\b/m);
  });

  it("requires only Node's built-in modules, and has no eval, Function or dynamic import", () => {
    const specifiers = [...GAME_CONFIG_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
      (match) => match[1],
    );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier?.startsWith("node:"))).toEqual([]);
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/\brequire\(\s*[^"'\s]/);
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/Dynamic require of/);
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/\beval\b/);
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/(?<![\w$.])Function\s*\(/);
    expect(GAME_CONFIG_SCRIPT).not.toMatch(/\bimport\s*\(/);
  });

  it("stays under 128 KiB", () => {
    expect(Buffer.byteLength(GAME_CONFIG_SCRIPT, "utf8")).toBeLessThanOrEqual(128 * 1024);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = GAME_CONFIG_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("run under Node, reads, patches and rolls back the Arma Reforger config", async () => {
    const { added, results, patchedText, rolledBackText } = await runFragment();
    expect(added).toEqual(["OpsCrewGameConfig"]);
    expect(results.map((reply) => [reply.op, reply.ok])).toEqual([
      ["read", true],
      ["patch", true],
      ["read", true],
      ["rollback", true],
    ]);
    const [first, patch, second, rollback] = results;
    expect(first?.adapter).toBe("json@1");
    expect(first?.fields).toContainEqual({
      pointer: "/game/maxPlayers",
      type: "integer",
      access: "read-write",
      state: "set",
      value: 64,
    });
    expect(patch?.changed).toEqual(["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"]);
    expect(patchedText).toBe(ARMA_PATCHED);
    expect(second?.revision).toBe(patch?.revision);
    expect(second?.fields).toContainEqual({
      pointer: "/game/maxPlayers",
      type: "integer",
      access: "read-write",
      state: "set",
      value: 48,
    });
    expect(rollback?.revision).toBe(first?.revision);
    expect(rolledBackText).toBe(ARMA_TEXT);
    const replies = JSON.stringify(results);
    for (const secret of FIXTURE_SECRETS) expect(replies).not.toContain(secret);
  }, 30_000);
});
