/**
 * Bundles OpsCrew's code for a server into unminified scripts that need only Node's built-in
 * modules:
 * - the agent (`src/main.ts`) into `src/generated/bundle.ts` as `AGENT_SCRIPT`, which provision
 *   writes into a repository as `agent.mjs`;
 * - the storage link verifier (`src/verifier/main.ts`) into `src/generated/verifier.ts` as
 *   `VERIFIER_SCRIPT`, which the storage edge writes as `verifier.mjs`;
 * - the reader of encrypted repository files (`src/encrypted-reader/main.ts`) into
 *   `src/generated/encrypted-reader.ts` as `ENCRYPTED_READER_SCRIPT`, which a deploy runs on the
 *   user's runner as `read-encrypted.mjs` (feature 127);
 * - the game config adapters (`src/game-config/main.ts`) into `src/generated/game-config.ts` as
 *   `GAME_CONFIG_SCRIPT`, an IIFE for Node 18 that the game agents embed (feature 089);
 * - the game query (`src/game-query/main.ts`) into `src/generated/game-query.ts` as
 *   `GAME_QUERY_SCRIPT`, an IIFE for Node 18 that the game agents embed (feature 090);
 * - the game controls and RCON adapters (`src/game-controls/main.ts`) into
 *   `src/generated/game-controls.ts` as `GAME_CONTROLS_SCRIPT`, a dialect-free IIFE for Node 18
 *   that the game agents embed (feature 091, T9138);
 * - one per-dialect IIFE fragment for each entry in {@link DIALECT_BUNDLES} into
 *   `src/generated/game-rcon-dialects.ts` as `GAME_RCON_DIALECT_SCRIPTS`, so each agent carries
 *   only its own game's dialect (feature 091, T9138);
 * - RCON for bare-metal LinuxGSM games (`src/game-rcon-native/main.ts`) into
 *   `src/generated/game-rcon.ts` as `GAME_RCON_SCRIPT`, an IIFE for Node 18 that the native game
 *   agent embeds (#600).
 * Run `pnpm --filter @opscrew/server-agent gen:bundle` and commit the result; `src/bundle.test.ts`,
 * `src/verifier-bundle.test.ts`, `src/game-config-bundle.test.ts`, `src/game-query-bundle.test.ts`,
 * `src/game-controls-bundle.test.ts`, `src/game-rcon-bundle.test.ts` and
 * `src/encrypted-reader-bundle.test.ts` fail when a committed bundle is out of date.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { AGENT_VERSION } from "../src/generated/version";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

/**
 * How a script is built when it isn't the default, an ESM module for Node 24. `iife` wraps
 * esbuild's CommonJS output in `(() => { … })();`, so the built-ins it loads are plain
 * `require("node:…")` calls on the host's `require`, with no dynamic-require shim.
 */
interface ScriptFormat {
  readonly format: "esm" | "iife";
  readonly target: string;
}

/** `entry` as one script with `header` as its first lines, built the same way on every machine. */
async function buildScript(
  entry: string,
  header: string,
  { format, target }: ScriptFormat = { format: "esm", target: "node24" },
): Promise<string> {
  const result = await build({
    absWorkingDir: packageDir,
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: format === "iife" ? "cjs" : "esm",
    target,
    // jsonc-parser's `main` is a UMD build, which breaks once bundled; its `module` is plain ESM.
    mainFields: ["module", "main"],
    minify: false,
    banner: { js: format === "iife" ? `${header}\n(() => {` : header },
    ...(format === "iife" ? { footer: { js: "})();" } } : {}),
    charset: "utf8",
    write: false,
    logLevel: "silent",
  });
  const [file] = result.outputFiles;
  if (!file) throw new Error(`esbuild wrote no bundle for ${entry}.`);
  return file.text;
}

/** The agent as one script, `agent.mjs`. */
export function buildAgentScript(): Promise<string> {
  return buildScript(
    "src/main.ts",
    [
      `// OpsCrew's agent ${AGENT_VERSION}: reads the app's logs and status and sends them to the dashboard.`,
      "// Generated from @opscrew/server-agent's src/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
  );
}

/** The storage link verifier as one script, `verifier.mjs`. */
export function buildVerifierScript(): Promise<string> {
  return buildScript(
    "src/verifier/main.ts",
    [
      "// OpsCrew's link verifier: tells Caddy whether a signed storage link is valid.",
      "// Generated from @opscrew/server-agent's src/verifier/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
  );
}

/** The reader of encrypted repository files as one script, `read-encrypted.mjs` (feature 127). */
export function buildEncryptedReaderScript(): Promise<string> {
  return buildScript(
    "src/encrypted-reader/main.ts",
    [
      "// OpsCrew's reader of files that dotenvx, git-crypt or age encrypted: the encrypted file comes on",
      "// standard input, the plain one leaves on standard output. It runs nothing it finds in a file.",
      "// Generated from @opscrew/server-agent's src/encrypted-reader/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
  );
}

/** The game config adapters as one IIFE fragment, which sets only `OpsCrewGameConfig`. */
export function buildGameConfigScript(): Promise<string> {
  return buildScript(
    "src/game-config/main.ts",
    [
      "// OpsCrew's game config adapters for Node 18 and later: sets only globalThis.OpsCrewGameConfig.",
      "// It loads Node's built-ins with `require`; an ESM host defines it with createRequire first.",
      "// Generated from @opscrew/server-agent's src/game-config/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
    { format: "iife", target: "node18" },
  );
}

/**
 * The game query as one IIFE fragment for Node 18, which sets only `OpsCrewGameQuery` (feature 090).
 * esbuild's CommonJS output wrapped in `(() => { … })();`: the entry exports nothing and loads no
 * module, so the fragment has no `require`, `import` or `module.exports`.
 */
export async function buildGameQueryScript(): Promise<string> {
  const header = [
    "// OpsCrew's game query for Node 18 and later: sets only globalThis.OpsCrewGameQuery.",
    "// It loads no module; its host hands it a UDP socket maker and a clock.",
    "// Generated from @opscrew/server-agent's src/game-query/main.ts; do not edit.",
    "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
  ].join("\n");
  const result = await build({
    absWorkingDir: packageDir,
    entryPoints: ["src/game-query/main.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    mainFields: ["module", "main"],
    minify: false,
    banner: { js: `${header}\n(() => {` },
    footer: { js: "})();" },
    charset: "utf8",
    write: false,
    logLevel: "silent",
  });
  const [file] = result.outputFiles;
  if (!file) throw new Error("esbuild wrote no bundle for src/game-query/main.ts.");
  return file.text;
}

/**
 * Per-dialect fragments built into `src/generated/game-rcon-dialects.ts` (feature 091, T9138).
 * Adding a new dialect needs its file under `src/game-rcon/dialects/`, its table entry in
 * `@opscrew/plan-schema`, and one line here.
 */
export interface DialectBundleSpec {
  readonly id: string;
  readonly module: string;
  readonly spec: string;
  readonly create: string;
  readonly setConfig?: { readonly module: string; readonly name: string };
}

export const DIALECT_BUNDLES: readonly DialectBundleSpec[] = [
  {
    id: "arma-reforger",
    module: "arma-reforger",
    spec: "ARMA_REFORGER_DIALECT",
    create: "createArmaReforgerDialect",
    setConfig: { module: "../arma-config", name: "setArmaReforgerRcon" },
  },
  {
    id: "minecraft-java",
    module: "minecraft-java",
    spec: "MINECRAFT_JAVA_DIALECT",
    create: "createMinecraftJavaDialect",
  },
  { id: "quake3", module: "id-games", spec: "QUAKE3_DIALECT", create: "createQuake3Dialect" },
  { id: "rtcw", module: "id-games", spec: "RTCW_DIALECT", create: "createRtcwDialect" },
  {
    id: "enemy-territory",
    module: "id-games",
    spec: "ENEMY_TERRITORY_DIALECT",
    create: "createEnemyTerritoryDialect",
  },
  { id: "quake2", module: "id-games", spec: "QUAKE2_DIALECT", create: "createQuake2Dialect" },
  {
    id: "quakeworld",
    module: "id-games",
    spec: "QUAKEWORLD_DIALECT",
    create: "createQuakeWorldDialect",
  },
  { id: "cod4x", module: "cod4x", spec: "COD4X_DIALECT", create: "createCod4xDialect" },
  { id: "rust", module: "rust", spec: "RUST_DIALECT", create: "createRustDialect" },
  {
    id: "source-engine",
    module: "source-engine",
    spec: "SOURCE_ENGINE_DIALECT",
    create: "createSourceEngineDialect",
  },
  { id: "cs2", module: "cs2", spec: "CS2_DIALECT", create: "createCs2Dialect" },
  { id: "squad", module: "squad", spec: "SQUAD_DIALECT", create: "createSquadDialect" },
  { id: "ark", module: "ark", spec: "ARK_DIALECT", create: "createArkDialect" },
  {
    id: "sandstorm",
    module: "sandstorm",
    spec: "SANDSTORM_DIALECT",
    create: "createSandstormDialect",
  },
  {
    id: "factorio",
    module: "factorio",
    spec: "FACTORIO_DIALECT",
    create: "createFactorioDialect",
  },
  { id: "zomboid", module: "zomboid", spec: "ZOMBOID_DIALECT", create: "createZomboidDialect" },
  { id: "goldsrc", module: "goldsrc", spec: "GOLDSRC_DIALECT", create: "createGoldSrcDialect" },
  {
    id: "battleye",
    module: "battleye",
    spec: "BATTLEYE_DIALECT",
    create: "createBattlEyeDialect",
  },
  { id: "conan", module: "conan", spec: "CONAN_DIALECT", create: "createConanDialect" },
  {
    id: "palworld",
    module: "palworld",
    spec: "PALWORLD_DIALECT",
    create: "createPalworldDialect",
  },
  {
    id: "seven-days",
    module: "seven-days",
    spec: "SEVEN_DAYS_DIALECT",
    create: "createSevenDaysDialect",
  },
];

const dialectsDir = fileURLToPath(new URL("../src/game-rcon/dialects", import.meta.url));

/**
 * The game controls and RCON adapters as one dialect-free IIFE fragment for Node 18, which sets
 * only `OpsCrewGameControls` (feature 091, T9138).
 */
export function buildGameControlsScript(): Promise<string> {
  return buildScript(
    "src/game-controls/main.ts",
    [
      "// OpsCrew's game controls and RCON adapters for Node 18 and later: sets only globalThis.OpsCrewGameControls.",
      "// It carries no dialect and loads only node:net and node:dgram with `require`; an ESM host defines it with createRequire first.",
      "// Generated from @opscrew/server-agent's src/game-controls/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
    { format: "iife", target: "node18" },
  );
}

/** One game's RCON dialect as an IIFE fragment that registers into `OpsCrewGameControls` (T9138). */
export async function buildGameDialectScript(entry: DialectBundleSpec): Promise<string> {
  const imports = [
    `import { ${entry.spec} as spec, ${entry.create} as create } from "./${entry.module}";`,
    ...(entry.setConfig
      ? [`import { ${entry.setConfig.name} as setConfig } from "${entry.setConfig.module}";`]
      : []),
  ];
  const reg = entry.setConfig ? "{ spec, create, setConfig }" : "{ spec, create }";
  const contents = [
    ...imports,
    "const controls = (globalThis as { OpsCrewGameControls?: { registerDialect(id: string, entry: unknown): void } }).OpsCrewGameControls;",
    'if (controls === undefined) throw new Error("OpsCrewGameControls must be loaded before a dialect fragment.");',
    `controls.registerDialect(${JSON.stringify(entry.id)}, ${reg});`,
  ].join("\n");
  const header = [
    `// OpsCrew's ${entry.id} RCON dialect for Node 18 and later: registers into globalThis.OpsCrewGameControls.`,
    `// Generated from @opscrew/server-agent's src/game-rcon/dialects/${entry.module}.ts; do not edit.`,
    "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
  ].join("\n");
  const result = await build({
    absWorkingDir: packageDir,
    stdin: {
      contents,
      resolveDir: dialectsDir,
      sourcefile: `dialect-${entry.id}.ts`,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    mainFields: ["module", "main"],
    minify: false,
    banner: { js: `${header}\n(() => {\n"use strict";` },
    footer: { js: "})();" },
    charset: "utf8",
    write: false,
    logLevel: "silent",
  });
  const [file] = result.outputFiles;
  if (!file) throw new Error(`esbuild wrote no bundle for dialect ${entry.id}.`);
  return file.text;
}

/** Builds every dialect fragment in {@link DIALECT_BUNDLES}' order. */
export async function buildGameDialectScripts(): Promise<Record<string, string>> {
  const entries = await Promise.all(
    DIALECT_BUNDLES.map(async (entry) => [entry.id, await buildGameDialectScript(entry)] as const),
  );
  return Object.fromEntries(entries);
}

/**
 * RCON for bare-metal LinuxGSM games as one IIFE fragment for Node 18, which sets only
 * `OpsCrewGameRcon` (#600).
 */
export function buildGameRconScript(): Promise<string> {
  return buildScript(
    "src/game-rcon-native/main.ts",
    [
      "// OpsCrew's RCON for bare-metal LinuxGSM games, Node 18 and later: sets only globalThis.OpsCrewGameRcon.",
      "// It loads only node:crypto, node:dgram, node:https and node:net with `require`; an ESM host defines it with createRequire first.",
      "// Generated from @opscrew/server-agent's src/game-rcon-native/main.ts; do not edit.",
      "// Regenerate with `pnpm --filter @opscrew/server-agent gen:bundle`.",
    ].join("\n"),
    { format: "iife", target: "node18" },
  );
}

/** `src/generated/bundle.ts` for `script`. */
export function renderGeneratedBundle(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing the agent.",
    "/** OpsCrew's agent as one script for the server (`agent.mjs`); the renderer refuses it empty. */",
    `export const AGENT_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/verifier.ts` for `script`. */
export function renderGeneratedVerifier(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/verifier/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing the verifier.",
    "/** OpsCrew's storage link verifier as one script for the storage server (`verifier.mjs`). */",
    `export const VERIFIER_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/encrypted-reader.ts` for `script`. */
export function renderGeneratedEncryptedReader(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/encrypted-reader/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing the reader.",
    "/** OpsCrew's reader of encrypted repository files as one script for the runner (`read-encrypted.mjs`). */",
    `export const ENCRYPTED_READER_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/game-config.ts` for `script`. */
export function renderGeneratedGameConfig(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/game-config/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing the adapters.",
    "/** OpsCrew's game config adapters as one IIFE fragment the game agents embed (feature 089). */",
    `export const GAME_CONFIG_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/game-query.ts` for `script`. */
export function renderGeneratedGameQuery(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/game-query/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing the game query.",
    "/** OpsCrew's game query as one IIFE fragment the game agents embed (feature 090). */",
    `export const GAME_QUERY_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/game-controls.ts` for `script`. */
export function renderGeneratedGameControls(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/game-controls/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing game controls or RCON.",
    "/** OpsCrew's dialect-free game controls and RCON adapters IIFE fragment (feature 091, T9138). */",
    `export const GAME_CONTROLS_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

/** `src/generated/game-rcon-dialects.ts` for `scripts`. */
export function renderGeneratedGameDialects(scripts: Readonly<Record<string, string>>): string {
  const lines = Object.entries(scripts).map(
    ([id, script]) => `  ${JSON.stringify(id)}: ${JSON.stringify(script)},`,
  );
  return [
    "// Generated by scripts/gen-bundle.ts from DIALECT_BUNDLES. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing an RCON dialect.",
    "/** One IIFE fragment per RCON dialect, each registering into `OpsCrewGameControls` (feature 091, T9138). */",
    "export const GAME_RCON_DIALECT_SCRIPTS: Readonly<Record<string, string>> = {",
    ...lines,
    "};",
    "",
  ].join("\n");
}

/** `src/generated/game-rcon.ts` for `script`. */
export function renderGeneratedGameRcon(script: string): string {
  return [
    "// Generated by scripts/gen-bundle.ts from src/game-rcon-native/main.ts. Do not edit.",
    "// Run `pnpm --filter @opscrew/server-agent gen:bundle` after changing RCON on bare metal.",
    "/** OpsCrew's RCON for bare-metal LinuxGSM games as one IIFE fragment the native agent embeds (#600). */",
    `export const GAME_RCON_SCRIPT = ${JSON.stringify(script)};`,
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outputs = [
    ["bundle.ts", renderGeneratedBundle(await buildAgentScript())],
    ["verifier.ts", renderGeneratedVerifier(await buildVerifierScript())],
    ["encrypted-reader.ts", renderGeneratedEncryptedReader(await buildEncryptedReaderScript())],
    ["game-config.ts", renderGeneratedGameConfig(await buildGameConfigScript())],
    ["game-query.ts", renderGeneratedGameQuery(await buildGameQueryScript())],
    ["game-controls.ts", renderGeneratedGameControls(await buildGameControlsScript())],
    ["game-rcon-dialects.ts", renderGeneratedGameDialects(await buildGameDialectScripts())],
    ["game-rcon.ts", renderGeneratedGameRcon(await buildGameRconScript())],
  ] as const;
  for (const [name, content] of outputs) {
    writeFileSync(fileURLToPath(new URL(`../src/generated/${name}`, import.meta.url)), content);
    console.log(`wrote src/generated/${name} (${Buffer.byteLength(content, "utf8")} bytes)`);
  }
}
