/**
 * Writes the package's JSON Schemas from its zod schemas, then formats them with the repo's Biome
 * config so `pnpm lint` stays clean:
 * - `schemas/agent-protocol-v1.json`, the agent protocol;
 * - `schemas/game-query-v1.json`, the game-query sample in a game agent's `status` (feature 090).
 * Run `pnpm --filter @opscrew/server-agent gen:schema` and commit the result;
 * `src/protocol.test.ts` and `src/game-query-bundle.test.ts` fail when a committed file is out of
 * date.
 */
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as z from "zod/mini";
import { GameQuerySampleSchema } from "../src/game-query/schema";
import { protocolJsonSchema } from "../src/protocol";

/** The JSON Schema of a game-query sample, version 1, for the dashboard. */
export function gameQueryJsonSchema(): object {
  const { $schema: _, ...definition } = z.toJSONSchema(GameQuerySampleSchema, { io: "input" });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "OpsCrew's game-query sample, version 1",
    description:
      "The `query` field of a game-server agent's `status` reply: the players, slots, bots and map its game reports (feature 090). Counts and map come only with `ok`. Generated from @opscrew/server-agent; do not edit.",
    ...definition,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outDir = fileURLToPath(new URL("../schemas/", import.meta.url));
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const outputs = [
    ["agent-protocol-v1.json", protocolJsonSchema()],
    ["game-query-v1.json", gameQueryJsonSchema()],
  ] as const;

  await mkdir(outDir, { recursive: true });
  const files: string[] = [];
  for (const [name, schema] of outputs) {
    const file = fileURLToPath(new URL(`../schemas/${name}`, import.meta.url));
    await writeFile(file, `${JSON.stringify(schema, null, 2)}\n`, "utf8");
    files.push(file);
    console.log(`wrote schemas/${name}`);
  }

  const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
  const result = spawnSync(process.execPath, [biome, "format", "--write", ...files], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error("Biome could not format the generated schemas; run `pnpm format`.");
    process.exitCode = 1;
  }
}
