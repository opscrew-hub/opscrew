import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PECL_EXTENSIONS } from "@opscrew/iac-templates";
import { CLOUD_PROVIDERS, CLOUD_TARGET_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import {
  antigravityServers,
  BLOCK_NAMES,
  claudeKeywords,
  codexServers,
  fillBlocks,
  generatedTexts,
  renderBlock,
  setJsonField,
} from "./manifests";
import { codexTable, KEYWORDS_AFTER, KEYWORDS_BEFORE, SERVER_NAME } from "./mcp-clients/entry";

/** The repository's root, where the plugin's folder, the README and the guide are. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

describe("setJsonField", () => {
  const text = [
    "{",
    '  "name": "x",',
    '  "author": {',
    '    "name": "nested"',
    "  },",
    '  "list": ["a", "b"],',
    '  "tail": { "keep": "as written" }',
    "}",
    "",
  ].join("\n");

  it("replaces only the top-level field's value and keeps the rest as written", () => {
    const out = setJsonField(text, "x.json", "list", ["c"]);
    expect(out).toBe(text.replace('["a", "b"]', '[\n    "c"\n  ]'));
    expect(JSON.parse(out)).toEqual({ ...JSON.parse(text), list: ["c"] });
  });

  it("writes an object of plain values on one line, as Biome keeps it", () => {
    const out = setJsonField(text, "x.json", "author", {
      name: "new",
      env: { A: "b" },
      args: ["-y"],
    });
    expect(out).toContain(
      '"author": {\n    "name": "new",\n    "env": { "A": "b" },\n    "args": [\n      "-y"\n    ]\n  },',
    );
    expect(out).toContain('  "tail": { "keep": "as written" }\n}\n');
  });

  it("never matches a nested key of the same name", () => {
    expect(() => setJsonField(text, "x.json", "keep", [])).toThrow(
      /x.json has no top-level "keep"/,
    );
  });
});

describe("fillBlocks", () => {
  const ids = CLOUD_TARGET_PROVIDERS.map(({ id }) => `\`${id}\``).join(", ");

  it("fills a block on its own lines and a block inside a line, and leaves the rest", () => {
    const text = [
      "Intro.",
      "<!-- opscrew:generated guide-links -->",
      "stale",
      "<!-- /opscrew:generated -->",
      "| <!-- opscrew:generated retarget-ids -->`old`<!-- /opscrew:generated --> | A new server |",
      "",
    ].join("\n");
    expect(fillBlocks(text, "x.md")).toBe(
      [
        "Intro.",
        "<!-- opscrew:generated guide-links -->",
        renderBlock("guide-links"),
        "<!-- /opscrew:generated -->",
        `| <!-- opscrew:generated retarget-ids -->${ids}<!-- /opscrew:generated --> | A new server |`,
        "",
      ].join("\n"),
    );
  });

  it("changes nothing in a text without blocks", () => {
    expect(fillBlocks("# Title\n\nNo blocks.\n", "x.md")).toBe("# Title\n\nNo blocks.\n");
  });

  it("refuses an unknown block and a block without its end marker, naming the file", () => {
    expect(() =>
      fillBlocks("<!-- opscrew:generated nope -->\n<!-- /opscrew:generated -->", "a.md"),
    ).toThrow(/a\.md: .*"nope".*guide-links/);
    expect(() => fillBlocks("<!-- opscrew:generated guide-links -->\nx\n", "b.md")).toThrow(
      /b\.md: .*end marker/,
    );
  });
});

describe("the generated blocks", () => {
  it("are the five ADR 0041 D9 names, the outgoing mail table, the capability lists, then the pinned versions", () => {
    expect([...BLOCK_NAMES]).toEqual([
      "guide-links",
      "readme-clouds",
      "codex-env-vars",
      "rotation-table",
      "outgoing-mail-table",
      "retarget-ids",
      "live-price-clouds",
      "no-price-api-clouds",
      "resize-clouds",
      "backup-clouds",
      "per-gb-snapshot-clouds",
      "included-snapshot-clouds",
      "server-bound-snapshot-clouds",
      "swoole-versions",
    ]);
  });

  it("say of every provider whether outgoing port 25 is open, or that it isn't known (103)", () => {
    const rows = renderBlock("outgoing-mail-table").split("\n").slice(2);
    expect(rows).toHaveLength(CLOUD_PROVIDERS.length);
    for (const row of rows) {
      expect(row).toMatch(
        /\| (?:\[(?:Open|On request|Closed|Not documented)\]\(https:|OpsCrew doesn't know)/,
      );
    }
  });

  it("name the providers with each capability, linked to their guide pages", () => {
    const names = (block: Parameters<typeof renderBlock>[0]) =>
      [...renderBlock(block).matchAll(/\[([^\]]+)\]\(([a-z]+)\.md\)/g)].map((m) => m[2]);
    const ids = (keep: (p: (typeof CLOUD_PROVIDERS)[number]) => boolean) =>
      CLOUD_PROVIDERS.filter(keep).map(({ id }) => id);
    expect(names("live-price-clouds")).toEqual(
      ids((p) => p.texts.design.livePricesVar !== undefined),
    );
    expect(names("no-price-api-clouds")).toEqual(
      ids((p) => p.texts.design.livePricesVar === undefined),
    );
    expect(names("resize-clouds")).toEqual(ids((p) => p.offering.resize));
    expect(names("backup-clouds")).toEqual(ids((p) => p.offering.providerBackups));
    expect(names("per-gb-snapshot-clouds")).toEqual(
      ids((p) => p.offering.snapshots.kind === "per-gb"),
    );
    expect(names("included-snapshot-clouds")).toEqual(
      ids((p) => p.offering.snapshots.kind === "included"),
    );
    expect(names("server-bound-snapshot-clouds")).toEqual(
      ids((p) => !p.offering.serverSnapshotsOutliveServer),
    );
    expect(names("live-price-clouds")).toContain("hetzner");
    expect(names("no-price-api-clouds")).toContain("contabo");
    expect(renderBlock("resize-clouds")).toMatch(
      /^\[Hetzner Cloud\]\(hetzner\.md\), .+ and \[[^\]]+\]\([a-z]+\.md\)$/,
    );
  });

  it("names the Swoole versions OpsCrew's image installs, from the pins", () => {
    const { swoole, openswoole } = PECL_EXTENSIONS;
    expect(renderBlock("swoole-versions")).toBe(
      `Swoole ${swoole.version} or OpenSwoole ${openswoole.version}`,
    );
  });

  it("list every built-in cloud provider in the registry's order", () => {
    expect(renderBlock("guide-links").split("\n")).toEqual(
      CLOUD_PROVIDERS.map(({ id, displayName }) => `- [Deploy to ${displayName}](${id}.md)`),
    );
    const links = CLOUD_PROVIDERS.map(
      ({ id, displayName }) => `[${displayName}](https://docs.opscrew.dev/${id}/)`,
    );
    expect(renderBlock("readme-clouds")).toBe(
      `${links.slice(0, -1).join(", ")}, and ${links.at(-1)}`,
    );
    // A move goes only to a cloud target (ADR 0029 D15).
    expect(renderBlock("retarget-ids")).toBe(
      CLOUD_TARGET_PROVIDERS.map(({ id }) => `\`${id}\``).join(", "),
    );
    const hostPlan = CLOUD_PROVIDERS.filter(({ id }) => setsUpByHostPlan(id));
    expect(hostPlan.length).toBeGreaterThan(0);
    for (const { id } of hostPlan) {
      expect(renderBlock("retarget-ids")).not.toContain(`\`${id}\``);
      expect(renderBlock("rotation-table")).not.toContain(`| \`${id}\` |`);
    }
    expect(renderBlock("codex-env-vars")).toBe(`\`\`\`toml\n${codexTable("<version>")}\`\`\``);
  });

  it("show each provider's rotation variables as `opscrew rotate` reads them", () => {
    const rows = renderBlock("rotation-table").split("\n");
    expect(rows.slice(0, 2)).toEqual(["| Name | Read from |", "|---|---|"]);
    expect(rows.slice(2).map((row) => row.split(" | ")[0])).toEqual(
      CLOUD_TARGET_PROVIDERS.map(({ id }) => `| \`${id}\``),
    );
    const row = (id: string) => rows.find((line) => line.startsWith(`| \`${id}\` |`));
    expect(row("hetzner")).toBe("| `hetzner` | `HCLOUD_TOKEN` |");
    expect(row("digitalocean")).toBe(
      "| `digitalocean` | `DIGITALOCEAN_TOKEN` or `DIGITALOCEAN_ACCESS_TOKEN` |",
    );
    expect(row("kamatera")).toBe(
      "| `kamatera` | `KAMATERA_API_CLIENT_ID` and `KAMATERA_API_SECRET`, both |",
    );
    expect(row("contabo")).toBe(
      "| `contabo` | `CNTB_OAUTH2_CLIENT_ID`, `CNTB_OAUTH2_CLIENT_SECRET`, `CNTB_OAUTH2_USER` and `CNTB_OAUTH2_PASS`, all four |",
    );
  });
});

describe("the manifests", () => {
  it("name OpsCrew's keywords around the built-in cloud providers' ids", () => {
    expect(claudeKeywords()).toEqual([
      ...KEYWORDS_BEFORE,
      ...CLOUD_PROVIDERS.map(({ id }) => id),
      ...KEYWORDS_AFTER,
    ]);
  });

  it("give Codex and Antigravity the server at the plugin's pinned version", async () => {
    const pinned = JSON.parse(await readFile(path.join(ROOT, "plugin/package.json"), "utf8"))
      .dependencies.opscrew as string;
    const servers = codexServers(pinned);
    expect(Object.keys(servers)).toEqual([SERVER_NAME]);
    expect(servers[SERVER_NAME]?.args).toEqual(["-y", `opscrew@${pinned}`, "mcp"]);

    const agy = antigravityServers(pinned);
    expect(Object.keys(agy)).toEqual([SERVER_NAME]);
    expect(agy[SERVER_NAME]).toEqual({
      command: "npx",
      args: ["-y", `opscrew@${pinned}`, "mcp"],
      timeoutSeconds: 1800,
    });
  });
});

describe("gen:manifests", () => {
  it("writes all plugin manifests and every Markdown file of the README and the guide", () => {
    const paths = generatedTexts(ROOT).map(({ path }) => path);
    expect(paths.slice(0, 6)).toEqual([
      "plugin/.claude-plugin/plugin.json",
      "plugin/.codex-plugin/plugin.json",
      "plugin/.antigravity-plugin/plugin.json",
      "plugin/mcp_config.json",
      "plugin/mcpb/manifest.json",
      "README.md",
    ]);
    expect(paths).toContain("docs/guide/index.md");
    expect(paths).toContain("docs/guide/credential-rotation.md");
  });

  it("has nothing to change (run `pnpm gen:providers` when this fails)", () => {
    const stale = generatedTexts(ROOT).filter(({ stale }) => stale);
    expect(stale.map(({ path }) => path)).toEqual([]);
  });
});
