import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

interface PackMcpbModule {
  packMcpb(options?: { repoRoot?: string; outputPath?: string; cliBundlePath?: string }): Promise<{
    outputPath: string;
    sha256: string;
    bytes: number;
    entriesCount: number;
    version: string;
  }>;
  readZipEntries(zipBuffer: Buffer): Map<string, Buffer>;
}

interface PluginValidatorModule {
  validatePlugin(
    repoRoot?: string,
  ): Promise<{ errors: string[]; skillsCount: number; serversCount: number }>;
}

async function loadPacker(): Promise<PackMcpbModule> {
  const script = pathToFileURL(path.join(ROOT, "scripts", "pack-mcpb.mjs")).href;
  return (await import(script)) as PackMcpbModule;
}

async function loadValidator(): Promise<PluginValidatorModule> {
  const script = pathToFileURL(path.join(ROOT, "plugin", "validate.mjs")).href;
  return (await import(script)) as PluginValidatorModule;
}

async function withTempCheckout(fn: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "opscrew-mcpb-test-"));
  try {
    await cp(path.join(ROOT, "plugin"), path.join(tempRoot, "plugin"), { recursive: true });
    await cp(path.join(ROOT, ".claude-plugin"), path.join(tempRoot, ".claude-plugin"), {
      recursive: true,
    });
    await cp(path.join(ROOT, ".agents"), path.join(tempRoot, ".agents"), { recursive: true });
    await cp(path.join(ROOT, "LICENSE"), path.join(tempRoot, "LICENSE"));
    for (const companion of ["plugin-aws", "plugin-azure", "plugin-gcp"]) {
      await cp(path.join(ROOT, companion), path.join(tempRoot, companion), { recursive: true });
    }
    await fn(tempRoot);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

describe("Claude Desktop Extension (.mcpb) manifest, validation, and deterministic packaging (065)", () => {
  it("packs a byte-identical reproducible .mcpb archive with manifest, icon, CLI bundle, skills, and all provider user_config fields", async () => {
    const { packMcpb, readZipEntries } = await loadPacker();
    const outDir = await mkdtemp(path.join(tmpdir(), "opscrew-mcpb-out-"));
    try {
      const fakeCli = path.join(outDir, "opscrew.js");
      await writeFile(fakeCli, "#!/usr/bin/env node\nconsole.log('opscrew-mcp-stub');\n", "utf8");

      const out1 = path.join(outDir, "build-1.mcpb");
      const out2 = path.join(outDir, "build-2.mcpb");
      const res1 = await packMcpb({ repoRoot: ROOT, outputPath: out1, cliBundlePath: fakeCli });
      const res2 = await packMcpb({ repoRoot: ROOT, outputPath: out2, cliBundlePath: fakeCli });

      expect(res1.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(res2.sha256).toBe(res1.sha256);
      expect(res2.bytes).toBe(res1.bytes);

      const zip1 = await readFile(out1);
      const zip2 = await readFile(out2);
      expect(zip1.equals(zip2)).toBe(true);

      const entries = readZipEntries(zip1);
      expect(entries.has("manifest.json")).toBe(true);
      expect(entries.has("icon.png")).toBe(true);
      expect(entries.has("server/opscrew.js")).toBe(true);
      expect(entries.has("LICENSE")).toBe(true);
      expect(entries.has("README.md")).toBe(true);
      expect(entries.has("skills/opscrew-deploy/SKILL.md")).toBe(true);
      expect(entries.has("skills/opscrew-deploy/references/bug-reporting.md")).toBe(true);
      expect(entries.has("skills/opscrew-scan/SKILL.md")).toBe(true);

      const iconBytes = entries.get("icon.png");
      expect(iconBytes?.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );

      const manifest = JSON.parse(entries.get("manifest.json")?.toString("utf8") ?? "{}") as {
        manifest_version: string;
        version: string;
        server: { mcp_config: { env: Record<string, string> } };
        user_config: Record<string, { type: string; sensitive: boolean; required: boolean }>;
      };
      expect(manifest.manifest_version).toBe("0.3");
      expect(manifest.server.mcp_config.env.OPSCREW_MCP_CLIENT).toBe("claude-desktop");

      // Every built-in cloud provider's credentials are present, sensitive, and optional.
      for (const provider of CLOUD_PROVIDERS) {
        for (const envVar of provider.credentials.envVars) {
          const key = envVar.toLowerCase();
          expect(manifest.user_config[key], `missing user_config.${key}`).toMatchObject({
            type: "string",
            sensitive: true,
            required: false,
          });
          expect(manifest.server.mcp_config.env[envVar]).toBe(`\${user_config.${key}}`);
        }
      }
      expect(manifest.user_config.opscrew_app_env_file).toMatchObject({
        type: "file",
        sensitive: false,
        required: false,
      });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("catches invalid manifest_version, version skew, required/non-sensitive credentials, hardcoded literals, and missing skill prompts via plugin/validate.mjs", async () => {
    const { validatePlugin } = await loadValidator();
    await withTempCheckout(async (tempRoot) => {
      const manifestFile = path.join(tempRoot, "plugin/mcpb/manifest.json");
      const orig = JSON.parse(await readFile(manifestFile, "utf8"));
      expect((await validatePlugin(tempRoot)).errors).toEqual([]);

      const bad = structuredClone(orig);
      bad.manifest_version = "0.1";
      bad.version = "0.0.1";
      bad.user_config.hcloud_token.required = true;
      bad.user_config.hcloud_token.sensitive = false;
      bad.user_config.opscrew_app_env_file.sensitive = true;
      bad.server.mcp_config.env.HCLOUD_TOKEN = fakeSecret("hcloud-token");
      bad.prompts = bad.prompts.filter((p: { name: string }) => p.name !== "opscrew-scan");
      await writeFile(manifestFile, JSON.stringify(bad, null, 2), "utf8");

      const errs = (await validatePlugin(tempRoot)).errors;
      expect(errs).toContainEqual(expect.stringMatching(/manifest_version.*0\.3/));
      expect(errs).toContainEqual(expect.stringMatching(/version.*must equal/));
      expect(errs).toContainEqual(expect.stringMatching(/hcloud_token.*required: false/));
      expect(errs).toContainEqual(expect.stringMatching(/hcloud_token.*sensitive: true/));
      expect(errs).toContainEqual(expect.stringMatching(/opscrew_app_env_file.*sensitive: false/));
      expect(errs).toContainEqual(expect.stringMatching(/HCLOUD_TOKEN.*never a literal/));
      expect(errs).toContainEqual(
        expect.stringMatching(/missing a prompt entry for skill `opscrew-scan`/),
      );
    });
  });
});
