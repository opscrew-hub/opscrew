import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { antigravityEntry, SERVER_NAME } from "./entry";

/** The repository's root, where `plugin/` and `docs/` live. */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

interface PluginValidatorModule {
  REQUIRED_DEPLOY_REFERENCES: readonly string[];
  validatePlugin(
    repoRoot?: string,
  ): Promise<{ errors: string[]; skillsCount: number; serversCount: number }>;
}

async function loadValidator(): Promise<PluginValidatorModule> {
  const script = pathToFileURL(path.join(ROOT, "plugin", "validate.mjs")).href;
  return (await import(script)) as PluginValidatorModule;
}

/** Copies the minimal plugin + marketplace files into a temp checkout for validator mutation tests. */
async function withTempCheckout(fn: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "opscrew-agy-validate-"));
  try {
    await cp(path.join(ROOT, "plugin"), path.join(tempRoot, "plugin"), { recursive: true });
    await cp(path.join(ROOT, ".claude-plugin"), path.join(tempRoot, ".claude-plugin"), {
      recursive: true,
    });
    await cp(path.join(ROOT, ".agents"), path.join(tempRoot, ".agents"), { recursive: true });
    // The marketplace lists the companion plugins too, so they must be there for a clean result.
    for (const companion of ["plugin-aws", "plugin-azure", "plugin-gcp"]) {
      await cp(path.join(ROOT, companion), path.join(tempRoot, companion), { recursive: true });
    }
    await fn(tempRoot);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

describe("the Google Antigravity plugin (051)", () => {
  it("passes plugin/validate.mjs cleanly and bundles a square PNG logo and matching guide snippets", async () => {
    const { validatePlugin } = await loadValidator();
    const result = await validatePlugin(ROOT);
    expect(result.errors).toEqual([]);

    const ag = JSON.parse(
      await readFile(path.join(ROOT, "plugin/.antigravity-plugin/plugin.json"), "utf8"),
    );
    const agMcp = JSON.parse(await readFile(path.join(ROOT, "plugin/mcp_config.json"), "utf8"));
    const pinned = JSON.parse(await readFile(path.join(ROOT, "plugin/package.json"), "utf8"))
      .dependencies.opscrew as string;

    expect(ag.$schema).toBe("https://antigravity.google/schemas/v1/plugin.json");
    expect(ag.displayName).toBe("OpsCrew");
    expect(ag.version).toBe(pinned);
    expect(agMcp.mcpServers).toEqual({ [SERVER_NAME]: antigravityEntry(pinned) });

    // Bundled logo exists inside plugin/ and is a square PNG >= 128x128.
    const logoBytes = await readFile(path.join(ROOT, "plugin", ag.logo));
    expect(logoBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const width = logoBytes.readUInt32BE(16);
    const height = logoBytes.readUInt32BE(20);
    expect(width).toBeGreaterThanOrEqual(128);
    expect(width).toBe(height);

    // Manual mcp_config.json snippet matches antigravityEntry("<version>") in both guides.
    const expected = JSON.stringify(
      { mcpServers: { [SERVER_NAME]: antigravityEntry("<version>") } },
      null,
      2,
    );
    const mcpGuide = await readFile(path.join(ROOT, "docs/guide/mcp-clients.md"), "utf8");
    const agGuide = await readFile(path.join(ROOT, "docs/guide/antigravity-plugin.md"), "utf8");
    expect(mcpGuide.replace(/\r\n/g, "\n")).toContain(`\`\`\`json\n${expected}\n\`\`\``);
    expect(agGuide.replace(/\r\n/g, "\n")).toContain(`\`\`\`json\n${expected}\n\`\`\``);
  });

  it("preserves bundled skill references on plugin install and offers bug reporting in every app (060)", async () => {
    const deployDir = path.join(ROOT, "plugin/skills/opscrew-deploy");
    const deploySkill = (await readFile(path.join(deployDir, "SKILL.md"), "utf8")).replace(
      /\s+/g,
      " ",
    );
    const bugDoc = (
      await readFile(path.join(deployDir, "references/bug-reporting.md"), "utf8")
    ).replace(/\s+/g, " ");
    expect(deploySkill).not.toMatch(/only in google antigravity/i);
    expect(bugDoc).not.toMatch(/only in google antigravity/i);
    expect(bugDoc).toContain("In your app");
    for (const app of ["Claude Code", "Codex", "Antigravity"]) expect(bugDoc).toContain(app);
    expect(bugDoc).toContain("https://github.com/opscrew-hub/opscrew/security/advisories/new");
    expect(bugDoc).toContain(".github/ISSUE_TEMPLATE/bug-report.yml");
    expect(bugDoc).toContain("opscrew_bug_report_publish");
    expect(bugDoc).toContain("Never run `opscrew bug-report publish` in a shell");
    expect(bugDoc).toContain("reviewHash");
    expect(bugDoc).toContain("gh auth login --hostname github.com");
    expect(bugDoc).toContain("~/.opscrew/settings.json");

    const { REQUIRED_DEPLOY_REFERENCES } = await loadValidator();
    await withTempCheckout(async (tempRoot) => {
      for (const ref of REQUIRED_DEPLOY_REFERENCES) {
        const installed = await readFile(
          path.join(tempRoot, "plugin/skills/opscrew-deploy", ...ref.split("/")),
          "utf8",
        );
        const source = await readFile(path.join(deployDir, ...ref.split("/")), "utf8");
        expect(installed).toBe(source);
      }
    });
  });

  it("catches version drift, floating @latest, unknown fields, extra servers, hardcoded env tokens, oversized descriptions, oversized UTF-8 skills, and missing references via plugin/validate.mjs", async () => {
    const { validatePlugin } = await loadValidator();
    await withTempCheckout(async (tempRoot) => {
      const agFile = path.join(tempRoot, "plugin/.antigravity-plugin/plugin.json");
      const mcpFile = path.join(tempRoot, "plugin/mcp_config.json");
      const skillFile = path.join(tempRoot, "plugin/skills/opscrew-deploy/SKILL.md");

      const origAg = JSON.parse(await readFile(agFile, "utf8"));
      const origMcp = JSON.parse(await readFile(mcpFile, "utf8"));
      const origSkill = await readFile(skillFile, "utf8");
      expect((await validatePlugin(tempRoot)).errors).toEqual([]);

      // 1. Version drift, unknown field, and over-160-char description.
      await writeFile(
        agFile,
        JSON.stringify({
          ...origAg,
          version: "0.0.1",
          unsupportedField: true,
          description: "x".repeat(200),
        }),
      );
      const manifestErrs = (await validatePlugin(tempRoot)).errors;
      expect(manifestErrs).toContainEqual(expect.stringMatching(/version.*must equal/));
      expect(manifestErrs).toContainEqual(
        expect.stringMatching(/unknown field `unsupportedField`/),
      );
      expect(manifestErrs).toContainEqual(expect.stringMatching(/description.*80–160 characters/));
      await writeFile(agFile, JSON.stringify(origAg));

      // 2. Floating @latest, extra server, and hardcoded env token in mcp_config.json.
      const badMcp = structuredClone(origMcp);
      badMcp.mcpServers[SERVER_NAME].args = ["-y", "opscrew@latest", "mcp"];
      badMcp.mcpServers[SERVER_NAME].env = { HCLOUD_TOKEN: fakeSecret("hcloud-token") };
      badMcp.mcpServers.other = { command: "npx", args: ["-y", "other"] };
      await writeFile(mcpFile, JSON.stringify(badMcp));
      const mcpErrs = (await validatePlugin(tempRoot)).errors;
      expect(mcpErrs).toContainEqual(expect.stringMatching(/only mcpServers\.opscrew/));
      expect(mcpErrs).toContainEqual(expect.stringMatching(/must not hardcode env values/));
      await writeFile(mcpFile, JSON.stringify(origMcp));

      // 3. Oversized UTF-8 skill body (> 24,000 bytes) and missing bundled reference file.
      await writeFile(
        skillFile,
        `---\nname: opscrew-deploy\ndescription: test\n---\n${"é".repeat(12_001)}\nSee references/missing.md.\n`,
      );
      const skillErrs = (await validatePlugin(tempRoot)).errors;
      expect(skillErrs).toContainEqual(expect.stringMatching(/max 24000 for Antigravity/));
      expect(skillErrs).toContainEqual(
        expect.stringMatching(/references\/missing\.md: referenced file is missing or empty/),
      );
      await writeFile(skillFile, origSkill);

      // 4. A skill file that limits a flow to one app (SC-6002), also when the line wraps.
      const bugFile = path.join(
        tempRoot,
        "plugin/skills/opscrew-deploy/references/bug-reporting.md",
      );
      const origBug = await readFile(bugFile, "utf8");
      await writeFile(bugFile, `${origBug}\nOnly in Google\nAntigravity; elsewhere, skip it.\n`);
      const gateErrs = (await validatePlugin(tempRoot)).errors;
      expect(gateErrs).toContainEqual(
        expect.stringMatching(/references\/bug-reporting\.md: limits a flow to one app/),
      );
      await writeFile(
        bugFile,
        `${origBug}\nSkip this flow if not running in\nGoogle Antigravity.\n`,
      );
      const skipGateErrs = (await validatePlugin(tempRoot)).errors;
      expect(skipGateErrs).toContainEqual(
        expect.stringMatching(/references\/bug-reporting\.md: limits a flow to one app/),
      );
      await writeFile(bugFile, origBug);
      expect((await validatePlugin(tempRoot)).errors).toEqual([]);
    });
  });
});
