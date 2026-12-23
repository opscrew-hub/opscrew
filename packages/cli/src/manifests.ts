/**
 * What `gen:manifests` (`scripts/gen-manifests.ts`, run by `pnpm gen:providers`) writes from the
 * registry (ADR 0041 D3, D9): the Codex manifest's `mcpServers`, the Claude manifest's `keywords`,
 * and every generated block of the README and the guide. Nothing here reads a network, a clock or
 * the environment.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CLOUD_PROVIDER_OUTGOING_MAIL, type ProviderCredentials } from "@opscrew/contracts";
import { PECL_EXTENSIONS } from "@opscrew/iac-templates";
import { CLOUD_PROVIDERS, CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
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

/** One entry of `plugin/mcpb/manifest.json`'s `user_config` (MCPB manifest_version 0.3, feature 065). */
export interface McpbUserConfigField {
  type: "string" | "file";
  title: string;
  description: string;
  sensitive: boolean;
  required: boolean;
}

interface McpbEnvSpec {
  envVar: string;
  key: string;
  field: McpbUserConfigField;
}

function mcpbEnvSpecs(): McpbEnvSpec[] {
  const seen = new Set<string>();
  const specs: McpbEnvSpec[] = [];
  for (const provider of CLOUD_PROVIDERS) {
    for (const envVar of provider.credentials.envVars) {
      if (seen.has(envVar)) continue;
      seen.add(envVar);
      specs.push({
        envVar,
        key: envVar.toLowerCase(),
        field: {
          type: "string",
          title: `${provider.displayName}: ${envVar} (optional)`,
          description: `Optional ${provider.displayName} credential (${envVar}). Stored by Claude Desktop in your OS credential store; leave blank unless deploying to ${provider.displayName}.`,
          sensitive: true,
          required: false,
        },
      });
    }
  }
  const shared: ReadonlyArray<{ envVar: string; field: McpbUserConfigField }> = [
    {
      envVar: "CLOUDFLARE_API_TOKEN",
      field: {
        type: "string",
        title: "Cloudflare: CLOUDFLARE_API_TOKEN (optional)",
        description:
          "Optional Cloudflare API token for DNS, WAF, Origin CA TLS, or Cloudflare Workers hosting.",
        sensitive: true,
        required: false,
      },
    },
    {
      envVar: "GITHUB_TOKEN",
      field: {
        type: "string",
        title: "GitHub: GITHUB_TOKEN (optional)",
        description:
          "Optional GitHub token for setting repository deploy secrets and opening deploy-setup pull requests.",
        sensitive: true,
        required: false,
      },
    },
    {
      envVar: "OPSCREW_APP_ENV_FILE",
      field: {
        type: "file",
        title: "App .env file path: OPSCREW_APP_ENV_FILE (optional)",
        description:
          "Optional path to your local .env file (a path, not a secret). The file it points to is read only by the tools that need it, as in the terminal.",
        sensitive: false,
        required: false,
      },
    },
  ];
  for (const { envVar, field } of shared) {
    if (seen.has(envVar)) continue;
    seen.add(envVar);
    specs.push({ envVar, key: envVar.toLowerCase(), field });
  }
  return specs;
}

/** Generated `user_config` for `plugin/mcpb/manifest.json`, derived from `@opscrew/providers`. */
export function mcpbUserConfig(): Record<string, McpbUserConfigField> {
  return Object.fromEntries(mcpbEnvSpecs().map(({ key, field }) => [key, field]));
}

/** Generated `server` for `plugin/mcpb/manifest.json`, wiring every `user_config` field cleanly. */
export function mcpbServer() {
  const env: Record<string, string> = {
    OPSCREW_MCP_CLIENT: "claude-desktop",
    ...Object.fromEntries(
      mcpbEnvSpecs().map(({ envVar, key }) => [envVar, `\${user_config.${key}}`]),
    ),
  };
  return {
    type: "node",
    entry_point: "server/opscrew.js",
    mcp_config: {
      command: "node",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB runtime variable, not a JS template.
      args: ["${__dirname}/server/opscrew.js", "mcp"],
      env,
    },
  };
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

type CloudProvider = (typeof CLOUD_PROVIDERS)[number];

/** The cloud providers `keep` holds for, linked to their guide pages: `[A](a.md), [B](b.md) and …`. */
function guideClouds(keep: (provider: CloudProvider) => boolean): string {
  return listText(
    CLOUD_PROVIDERS.filter(keep).map(({ id, displayName }) => `[${displayName}](${id}.md)`),
    " and ",
  );
}

/** A mail server's outgoing port 25 at each provider, as its declaration says it. */
const PORT_25 = {
  open: "Open",
  "on-request": "On request",
  blocked: "Closed",
  unknown: "Not documented",
} as const;

/** The mail server page's row on `provider`: outgoing port 25, what it asks, and reverse DNS. */
function outgoingMailRow({ id, displayName }: CloudProvider): string {
  const mail = CLOUD_PROVIDER_OUTGOING_MAIL[id];
  const name = `[${displayName}](${id}.md)`;
  if (mail === undefined)
    return `| ${name} | OpsCrew doesn't know: ask the provider | Ask the provider |`;
  const reverse =
    mail.reverseDns === undefined
      ? "Ask the provider"
      : `${mail.reverseDns}${mail.reverseDnsPage === undefined ? "" : ` ([its page](${mail.reverseDnsPage}))`}`;
  return `| ${name} | [${PORT_25[mail.port25]}](${mail.page}).${mail.requires === undefined ? "" : ` ${mail.requires}`} | ${reverse} |`;
}

/** Each generated Markdown block's text, from the registry (ADR 0041 D9) and the pins. */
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
      // As `opscrew rotate` names them: the cloud targets (ADR 0029, D15).
      ...CLOUD_TARGET_PROVIDERS.map(
        ({ id, credentials }) => `| \`${id}\` | ${readFrom(credentials)} |`,
      ),
    ].join("\n"),
  /** Outgoing mail and reverse DNS at each provider, for a mail server. */
  "outgoing-mail-table": () =>
    [
      "| Provider | Outgoing port 25 | Reverse DNS |",
      "|---|---|---|",
      ...CLOUD_PROVIDERS.map(outgoingMailRow),
    ].join("\n"),
  /** The cloud providers `opscrew retarget --to` takes: the cloud targets (ADR 0029, D15). */
  "retarget-ids": () => CLOUD_TARGET_PROVIDERS.map(({ id }) => `\`${id}\``).join(", "),
  /** The providers whose prices OpsCrew reads live with their token (`texts.design.livePricesVar`). */
  "live-price-clouds": () => guideClouds((p) => p.texts.design.livePricesVar !== undefined),
  /** The providers without a price API, priced from OpsCrew's dated list. */
  "no-price-api-clouds": () => guideClouds((p) => p.texts.design.livePricesVar === undefined),
  /** The providers that change a server's size in place (`offering.resize`). */
  "resize-clouds": () => guideClouds((p) => p.offering.resize),
  /** The providers whose automated server backups OpsCrew turns on (`offering.providerBackups`). */
  "backup-clouds": () => guideClouds((p) => p.offering.providerBackups),
  /** The providers that bill whole-server snapshots per GB. */
  "per-gb-snapshot-clouds": () => guideClouds((p) => p.offering.snapshots.kind === "per-gb"),
  /** The providers whose whole-server snapshots are included in the server's price. */
  "included-snapshot-clouds": () => guideClouds((p) => p.offering.snapshots.kind === "included"),
  /** The providers that delete a server's whole-server snapshots with the server. */
  "server-bound-snapshot-clouds": () =>
    guideClouds((p) => !p.offering.serverSnapshotsOutliveServer),
  /** The releases of Swoole and OpenSwoole the PHP image installs, from the pins. */
  "swoole-versions": () =>
    `Swoole ${PECL_EXTENSIONS.swoole.version} or OpenSwoole ${PECL_EXTENSIONS.openswoole.version}`,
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
  const manifests: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, unknown]>]> = [
    ["plugin/.claude-plugin/plugin.json", [["keywords", claudeKeywords()]]],
    ["plugin/.codex-plugin/plugin.json", [["mcpServers", codexServers(pinned)]]],
    ["plugin/.antigravity-plugin/plugin.json", [["keywords", claudeKeywords()]]],
    ["plugin/mcp_config.json", [["mcpServers", antigravityServers(pinned)]]],
    [
      "plugin/mcpb/manifest.json",
      [
        ["keywords", claudeKeywords()],
        ["server", mcpbServer()],
        ["user_config", mcpbUserConfig()],
      ],
    ],
  ];
  const pages = readdirSync(path.join(root, "docs", "guide"))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `docs/guide/${name}`);
  return [
    ...manifests.map(([file, fields]) => {
      const current = read(file);
      let generated = current;
      for (const [key, value] of fields) {
        generated = setJsonField(generated, file, key, value);
      }
      return { path: file, current, generated, stale: json(generated) !== json(current) };
    }),
    ...["README.md", ...pages].map((file) => {
      const current = read(file);
      const generated = fillBlocks(current, file);
      return { path: file, current, generated, stale: generated !== current };
    }),
  ];
}
