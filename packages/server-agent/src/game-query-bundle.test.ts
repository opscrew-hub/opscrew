import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildGameQueryScript } from "../scripts/gen-bundle";
import { gameQueryJsonSchema } from "../scripts/gen-schema";
import { challenge, HIDDEN_TEXTS, reforger } from "./game-query/__fixtures__/a2s";
import { fakeSockets } from "./game-query/__fixtures__/fake-socket";
import { a2sInfoRequest } from "./game-query/a2s";
import { createGameQuery } from "./game-query/reuse";
import { GAME_QUERY_SCRIPT } from "./generated/game-query";
import { GAME_QUERY_PROTOCOLS_SPOKEN, type GameQuerySample, GameQuerySampleSchema } from "./index";

const SCHEMA_FILE = new URL("../schemas/game-query-v1.json", import.meta.url);
const KEY = [0x0a, 0x0b, 0x0c, 0x0d];
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");
const PORT = 2302;
const NOW = Date.parse("2026-12-17T10:00:00.000Z");

/**
 * An ESM host like the game agents, with a fake socket maker in place of `dgram.createSocket`: it
 * embeds the fragment, answers the first send with a challenge and the second with `reforger`, and
 * prints the globals the fragment added, its protocols, the socket's calls, the sends and the sample.
 */
function hostScript(): string {
  return [
    "const before = new Set(Object.getOwnPropertyNames(globalThis));",
    GAME_QUERY_SCRIPT,
    "const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));",
    "const { protocols, createGameQuery } = globalThis.OpsCrewGameQuery;",
    `const answers = ${JSON.stringify([[...challenge(KEY)], [...reforger]])};`,
    "const calls = [];",
    "const sent = [];",
    "const createSocket = (type) => {",
    "  calls.push('create ' + type);",
    "  const listeners = {};",
    "  return {",
    "    connect(port, address, callback) {",
    "      calls.push('connect ' + address + ':' + port);",
    "      queueMicrotask(() => callback());",
    "    },",
    "    send(message, callback) {",
    "      calls.push('send');",
    "      const answer = answers[sent.length];",
    "      sent.push([...message]);",
    "      queueMicrotask(() => callback(null));",
    "      if (answer) queueMicrotask(() => listeners.message(new Uint8Array(answer)));",
    "    },",
    "    on(event, listener) {",
    "      listeners[event] = listener;",
    "    },",
    "    close() {",
    "      calls.push('close');",
    "    },",
    "  };",
    "};",
    "const gameQuery = createGameQuery({",
    `  query: { protocol: "a2s", port: ${PORT} },`,
    `  host: ${JSON.stringify(LOOPBACK)},`,
    "  createSocket,",
    `  now: () => ${NOW},`,
    "});",
    "const sample = await gameQuery.sample(true);",
    "process.stdout.write(JSON.stringify({ added, protocols, calls, sent, sample }));",
  ].join("\n");
}

interface HostRun {
  added: string[];
  protocols: string[];
  calls: string[];
  sent: number[][];
  sample: GameQuerySample;
}

/** Runs the committed fragment on this Node, outside Vitest, with no environment. */
async function runFragment(): Promise<HostRun> {
  const dir = await tempDir("opscrew-game-query-bundle-");
  const script = join(dir, "host.mjs");
  await writeFile(script, hostScript(), "utf8");
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const run = spawnSync(process.execPath, [script], {
    env: system,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout) as HostRun;
}

/** The sample T9004's code gives in this process for the same exchange. */
async function expectedSample(): Promise<GameQuerySample> {
  const { createSocket } = fakeSockets({
    answers: [{ reply: challenge(KEY) }, { reply: reforger }],
  });
  const gameQuery = createGameQuery({
    query: { protocol: "a2s", port: PORT },
    host: LOOPBACK,
    createSocket,
    now: () => NOW,
  });
  return gameQuery.sample(true);
}

describe("the game query fragment", () => {
  it("is the committed one: run gen:bundle after changing the game query", async () => {
    expect(GAME_QUERY_SCRIPT).toBe(await buildGameQueryScript());
  }, 30_000);

  it("says how it is made and that it is for Node 18", () => {
    const header = GAME_QUERY_SCRIPT.split("\n").slice(0, 4).join("\n");
    expect(header).toContain("src/game-query/main.ts");
    expect(header).toContain("Node 18");
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("is one IIFE that sets only OpsCrewGameQuery", () => {
    const code = GAME_QUERY_SCRIPT.split("\n")
      .filter((line) => !line.startsWith("//") && line.trim() !== "")
      .join("\n");
    expect(code).toMatch(/^\(\(\) => \{\n"use strict";\n/);
    expect(code).toMatch(/\}\)\(\);$/);
    expect(GAME_QUERY_SCRIPT).toContain("globalThis.OpsCrewGameQuery =");
    expect(GAME_QUERY_SCRIPT).not.toContain("module.exports");
  });

  it("loads nothing and reaches nothing but what its host hands it", () => {
    for (const text of ["import", "require(", "eval(", "Function(", "process.env", "node:"]) {
      expect(GAME_QUERY_SCRIPT, text).not.toContain(text);
    }
  });

  it("holds no zod", () => {
    expect(GAME_QUERY_SCRIPT).not.toMatch(/zod/i);
  });

  it("stays under 16 KiB", () => {
    expect(Buffer.byteLength(GAME_QUERY_SCRIPT, "utf8")).toBeLessThan(16 * 1024);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = GAME_QUERY_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("run under Node with a fake socket maker, gives the reforger sample after a challenge", async () => {
    const { added, protocols, calls, sent, sample } = await runFragment();
    expect(added).toEqual(["OpsCrewGameQuery"]);
    expect(protocols).toEqual([...GAME_QUERY_PROTOCOLS_SPOKEN]);
    expect(calls).toEqual(["create udp4", `connect ${LOOPBACK}:${PORT}`, "send", "send", "close"]);
    expect(sent).toEqual([[...a2sInfoRequest()], [...a2sInfoRequest(new Uint8Array(KEY))]]);
    expect(GameQuerySampleSchema.safeParse(sample).success).toBe(true);
    expect(sample).toEqual(await expectedSample());
    expect(sample).toMatchObject({ v: 1, protocol: "a2s", state: "ok", players: 0, bots: 0 });
    expect(sample.sampledAt).toBe(new Date(NOW).toISOString());
    const text = JSON.stringify(sample);
    for (const hidden of HIDDEN_TEXTS) expect(text).not.toContain(hidden);
  }, 30_000);
});

describe("GAME_QUERY_PROTOCOLS_SPOKEN", () => {
  it("is a2s alone", () => {
    expect(GAME_QUERY_PROTOCOLS_SPOKEN).toEqual(["a2s"]);
  });
});

describe("the game-query JSON Schema", () => {
  it("is the committed one: run gen:schema after changing GameQuerySampleSchema", async () => {
    // The committed file is Biome-formatted, so compare the parsed content.
    const committed = await readFile(SCHEMA_FILE, "utf8");
    expect(committed.endsWith("}\n")).toBe(true);
    expect(JSON.parse(committed)).toEqual(gameQueryJsonSchema());
  });

  it("is a 2020-12 schema of the sample's states", () => {
    const schema = gameQueryJsonSchema() as { $schema: string; oneOf?: unknown[] };
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(JSON.stringify(schema)).toContain('"unsupported"');
  });

  it("refuses a map with a control or hidden character, as the zod schema does", () => {
    const schema = gameQueryJsonSchema() as { oneOf?: unknown[]; anyOf?: unknown[] };
    const branches = schema.oneOf ?? schema.anyOf ?? [];
    const patterns = branches
      .map((branch) => (branch as { properties?: { map?: { pattern?: string } } }).properties)
      .map((properties) => properties?.map?.pattern)
      .filter((pattern): pattern is string => typeof pattern === "string");
    expect(patterns).toHaveLength(1);
    // JSON Schema validators read patterns as Unicode regular expressions.
    const pattern = new RegExp(patterns[0] as string, "u");
    expect(pattern.test("Fixture Scenario Alpha")).toBe(true);
    expect(pattern.test("Fixture Ŝcenario ü")).toBe(true);
    for (const code of [0x07, 0x7f, 0x85, 0x200b, 0x2028, 0x202e, 0x2066, 0xfeff]) {
      const map = `fixture${String.fromCharCode(code)}map`;
      expect(pattern.test(map)).toBe(false);
      expect(GameQuerySampleSchema.safeParse({ ...OK_SAMPLE, map }).success).toBe(false);
    }
  });
});

const OK_SAMPLE = {
  v: 1,
  protocol: "a2s",
  state: "ok",
  sampledAt: "2026-12-17T10:00:00.000Z",
  players: 0,
  maxPlayers: 64,
  bots: 0,
} as const;
