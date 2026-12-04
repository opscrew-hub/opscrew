/**
 * What `gen:manifests` (`scripts/gen-manifests.ts`, run by `pnpm gen:providers`) writes from the
 * registry (ADR 0041 D3, D9): the Codex manifest's `mcpServers`, the Claude manifest's `keywords`,
 * and every generated block of the README and the guide. Nothing here reads a network, a clock or
 * the environment.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderCredentials } from "@opscrew/contracts";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import {
  antigravityEntry,
  codexEntry,
  codexTable,
  KEYWORDS_AFTER,
  KEYWORDS_BEFORE,
  SERVER_NAME,
} from "./mcp-clients/entry";

/** The Claude and Antigravity plugin manifests' `keywords`: OpsCrew's, with the built-in cloud providers' ids. */
export function claudeKeywords(): string[] {
  return [...KEYWORDS_BEFORE, ...CLOUD_PROVIDERS.map(({ id }) => id), ...KEYWORDS_AFTER];
}

/** The Codex plugin manifest's `mcpServers`: OpsCrew's server at the plugin's pinned `version`. */
export function codexServers(version: string): Record<string, ReturnType<typeof codexEntry>> {
  return { [SERVER_NAME]: codexEntry(version) };
}

/** The Antigravity plugin's `mcp_config.json` `mcpServers`: OpsCrew's server at the plugin's pinned `version`. */
export function antigravityServers(
  version: string,
): Record<string, ReturnType<typeof antigravityEntry>> {
  return { [SERVER_NAME]: antigravityEntry(version) };
}

/**
 * `value` as JSON at `indent`. An object of plain values goes on one line, which Biome keeps when it
 * fits; everything else is expanded, and Biome puts an array that fits back on one line.
 */
function jsonText(value: unknown, indent: string): string {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${inner}${jsonText(item, inner)}`).join(",\n")}\n${indent}]`;
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  const items = entries.map(([key, item]) => `${JSON.stringify(key)}: ${jsonText(item, inner)}`);
  if (entries.every(([, item]) => item === null || typeof item !== "object")) {
    return `{ ${items.join(", ")} }`;
  }
  return `{\n${items.map((item) => `${inner}${item}`).join(",\n")}\n${indent}}`;
}

/** Where the JSON string starting at `start` (its opening quote) ends, after its closing quote. */
function stringEnd(text: string, start: number): number {
  let i = start + 1;
  while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/**
 * `text`, the JSON object in `file`, with the value of its top-level `key` (an array or an object) replaced
 * by `value`; every other byte stays as written.
 */
export function setJsonField(text: string, file: string, key: string, value: unknown): string {
  let depth = 0;
  let start: number | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const end = stringEnd(text, i);
      const colon = /^\s*:\s*/.exec(text.slice(end));
      if (start === undefined && depth === 1 && colon && text.slice(i, end) === `"${key}"`) {
        start = end + colon[0].length;
        if (text[start] !== "[" && text[start] !== "{") {
          throw new Error(`${file}: "${key}" must be an array or an object.`);
        }
      }
      i = end - 1;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
      if (start !== undefined && depth === 1) {
        return `${text.slice(0, start)}${jsonText(value, "  ")}${text.slice(i + 1)}`;
      }
    }
  }
  throw new Error(`${file} has no top-level "${key}"; add it, then run \`pnpm gen:providers\`.`);
}

/** `items` as one list, the last joined with `last` (" and ", ", and "). */
function listText(items: readonly string[], last: string): string {
  return items.length <= 1
    ? items.join("")
    : `${items.slice(0, -1).join(", ")}${last}${items.at(-1)}`;
}

/** How many variables a provider needs, all of them: "both", "all four". */
const ALL = ["", "", "both", "all three", "all four", "all five", "all six"];

/** The rotation table's "Read from" cell: the token, either of them, or every one of a set. */
function readFrom({ envVars, mode }: ProviderCredentials): string {
  const names = envVars.map((name) => `\`${name}\``);
  if (names.length === 1 || mode === "any") return names.join(" or ");
  return `${listText(names, " and ")}, ${ALL[names.length] ?? `all ${names.length}`}`;
}

/** Each generated Markdown block's text, from the registry (ADR 0041 D9). */
const BLOCKS = {
  /** The guide index's links to each provider's page. */
  "guide-links": () =>
    CLOUD_PROVIDERS.map(({ id, displayName }) => `- [Deploy to ${displayName}](${id}.md)`).join(
      "\n",
    ),
  /** The README's built-in cloud providers, linked to their guide pages. */
  "readme-clouds": () =>
    listText(
      CLOUD_PROVIDERS.map(
        ({ id, displayName }) => `[${displayName}](https://docs.opscrew.dev/${id}/)`,
      ),
      ", and ",
    ),
  /** The Codex table `opscrew mcp install` writes, as the MCP clients page shows it. */
  "codex-env-vars": () => `\`\`\`toml\n${codexTable("<version>")}\`\`\``,
  /** The credential rotation page's table of the cloud providers' tokens. */
  "rotation-table": () =>
    [
      "| Name | Read from |",
      "|---|---|",
      ...CLOUD_PROVIDERS.map(({ id, credentials }) => `| \`${id}\` | ${readFrom(credentials)} |`),
    ].join("\n"),
  /** The cloud providers `opscrew retarget --to` takes. */
  "retarget-ids": () => CLOUD_PROVIDERS.map(({ id }) => `\`${id}\``).join(", "),
} satisfies Record<string, () => string>;

/** The names of the generated Markdown blocks. */
export const BLOCK_NAMES = Object.keys(BLOCKS) as readonly (keyof typeof BLOCKS)[];

/** The text of the generated block `name`. */
export function renderBlock(name: keyof typeof BLOCKS): string {
  return BLOCKS[name]();
}

const OPEN = "<!-- opscrew:generated ";
const CLOSE = "<!-- /opscrew:generated -->";
/** Every generated block, on its own lines or inside one: its name and its text. */
export const GENERATED_BLOCK =
  /<!-- opscrew:generated (\S+) -->([\s\S]*?)<!-- \/opscrew:generated -->/g;

/**
 * `text` (the Markdown file `file`) with every block between `<!-- opscrew:generated <name> -->`
 * and `<!-- /opscrew:generated -->` rewritten. A block whose text starts on a new line keeps its
 * own lines; one inside a line (a table cell) stays inside it.
 */
export function fillBlocks(text: string, file: string): string {
  const filled = text.replace(GENERATED_BLOCK, (_, name: string, inner: string) => {
    if (!Object.hasOwn(BLOCKS, name)) {
      throw new Error(
        `${file}: there is no generated block "${name}"; the blocks are ${BLOCK_NAMES.join(", ")}.`,
      );
    }
    const content = renderBlock(name as keyof typeof BLOCKS);
    return `${OPEN}${name} -->${inner.startsWith("\n") ? `\n${content}\n` : content}${CLOSE}`;
  });
  const rest = filled.replace(GENERATED_BLOCK, "");
  if (rest.includes(OPEN) || rest.includes(CLOSE)) {
    throw new Error(
      `${file}: a generated block's start or end marker is missing; each \`${OPEN}<name> -->\` needs its \`${CLOSE}\`.`,
    );
  }
  return filled;
}

/** One file `gen:manifests` writes, relative to the repository's root. */
export interface GeneratedText {
  path: string;
  current: string;
  generated: string;
  /**
   * True when the file must be written: a manifest whose generated fields' values differ (Biome
   * formats it after writing), or a Markdown file whose text differs.
   */
  stale: boolean;
}

const json = (text: string) => JSON.stringify(JSON.parse(text));

/**
 * Every plugin manifest, the README and every page of the guide, each with its generated text,
 * read from the checkout at `root`.
 */
export function generatedTexts(root: string): GeneratedText[] {
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");
  const pinned = (JSON.parse(read("plugin/package.json")) as { dependencies: { opscrew: string } })
    .dependencies.opscrew;
  const manifests = [
    ["plugin/.claude-plugin/plugin.json", "keywords", claudeKeywords()],
    ["plugin/.codex-plugin/plugin.json", "mcpServers", codexServers(pinned)],
    ["plugin/.antigravity-plugin/plugin.json", "keywords", claudeKeywords()],
    ["plugin/mcp_config.json", "mcpServers", antigravityServers(pinned)],
  ] as const;
  const pages = readdirSync(path.join(root, "docs", "guide"))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `docs/guide/${name}`);
  return [
    ...manifests.map(([file, key, value]) => {
      const current = read(file);
      const generated = setJsonField(current, file, key, value);
      return { path: file, current, generated, stale: json(generated) !== json(current) };
    }),
    ...["README.md", ...pages].map((file) => {
      const current = read(file);
      const generated = fillBlocks(current, file);
      return { path: file, current, generated, stale: generated !== current };
    }),
  ];
}
