import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

interface PackMcpbModule {
  checkMcpb(mcpbPath: string): { version: string };
  packMcpb(options?: {
    repoRoot?: string;
    outputPath?: string;
    cliBundlePath?: string;
    releaseVersion?: string;
    signCertPath?: string;
    signKeyPath?: string;
    signIntermediatePath?: string;
    opensslBin?: string;
  }): Promise<{
    outputPath: string;
    sha256: string;
    bytes: number;
    entriesCount: number;
    version: string;
    signed: boolean;
    signatureBytes?: number;
  }>;
  readZipEntries(zipBuffer: Buffer): Map<string, Buffer>;
  attachMcpbSignature(zipBuffer: Buffer, signatureDer: Buffer): Buffer;
  parseMcpbSignature(mcpbBuffer: Buffer): {
    signed: boolean;
    zipBuffer: Buffer;
    signatureDer?: Buffer;
  };
  signMcpbFile(options: {
    mcpbPath: string;
    outputPath?: string;
    certPath: string;
    keyPath: string;
    intermediatePath?: string;
    opensslBin?: string;
  }): { outputPath: string; sha256: string; bytes: number; signatureBytes: number };
  verifyMcpbFile(options: { mcpbPath: string; caPath?: string; opensslBin?: string }): {
    valid: boolean;
    sha256: string;
    signatureBytes: number;
    subject: string;
    fingerprint256: string;
  };
  resolveOpensslBin(explicitBin?: string): string;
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

  it("bundles the CLI's npm packages with their licenses, and stamps the release's version", async () => {
    const { checkMcpb, packMcpb, readZipEntries } = await loadPacker();
    const outDir = await mkdtemp(path.join(tmpdir(), "opscrew-mcpb-out-"));
    try {
      // A package in CommonJS that needs one of Node's own modules, as some of the CLI's do.
      const dep = path.join(outDir, "cli/node_modules/left-behind");
      await mkdir(dep, { recursive: true });
      await writeFile(
        path.join(dep, "package.json"),
        JSON.stringify({ name: "left-behind", version: "2.0.0", license: "MIT", main: "i.js" }),
      );
      await writeFile(
        path.join(dep, "i.js"),
        'module.exports = { eol: require("node:os").EOL, version: "9.8.7" };\n',
      );
      await writeFile(path.join(dep, "LICENSE"), "Permission is hereby granted\n");
      const cli = path.join(outDir, "cli/opscrew.js");
      await writeFile(
        cli,
        [
          "#!/usr/bin/env node",
          'import dep from "left-behind";',
          'if (process.argv[2] === "--version") process.stdout.write(dep.version + dep.eol);',
          'else process.stdout.write(JSON.stringify({ result: { serverInfo: {} } }) + "\\n");',
        ].join("\n"),
      );

      const out = path.join(outDir, "release.mcpb");
      const pack = { repoRoot: ROOT, outputPath: out, cliBundlePath: cli };
      expect((await packMcpb({ ...pack, releaseVersion: "9.8.7" })).version).toBe("9.8.7");
      const entries = readZipEntries(await readFile(out));
      const manifest = JSON.parse(entries.get("manifest.json")?.toString("utf8") ?? "{}");
      expect(manifest.version).toBe("9.8.7");
      const licenses = entries.get("THIRD_PARTY_LICENSES.txt")?.toString("utf8");
      expect(licenses).toContain("left-behind 2.0.0 (MIT)");
      expect(licenses).toContain("Permission is hereby granted");
      expect(checkMcpb(out)).toEqual({ version: "9.8.7" });

      await packMcpb({ ...pack, releaseVersion: "9.8.8" });
      expect(() => checkMcpb(out)).toThrow("reports 9.8.7, its manifest 9.8.8");
      await expect(packMcpb({ ...pack, releaseVersion: "v9.8.7" })).rejects.toThrow(
        'without a "v"',
      );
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

  it("frames and parses MCPB_SIG_V1 trailers, rejects corrupted trailers, and keeps ZIP entries readable", async () => {
    const { packMcpb, attachMcpbSignature, parseMcpbSignature, readZipEntries } =
      await loadPacker();
    const outDir = await mkdtemp(path.join(tmpdir(), "opscrew-mcpb-trailer-"));
    try {
      const fakeCli = path.join(outDir, "opscrew.js");
      await writeFile(fakeCli, "#!/usr/bin/env node\nconsole.log('stub');\n", "utf8");
      const out = path.join(outDir, "unsigned.mcpb");
      await packMcpb({ repoRoot: ROOT, outputPath: out, cliBundlePath: fakeCli });
      const unsignedBuf = await readFile(out);

      expect(parseMcpbSignature(unsignedBuf).signed).toBe(false);

      const fakeDer = Buffer.from([0x30, 0x82, 0x01, 0x02, 0x06, 0x09]);
      const framed = attachMcpbSignature(unsignedBuf, fakeDer);
      expect(framed.subarray(framed.length - 12).toString("ascii")).toBe("MCPB_SIG_END");

      const parsed = parseMcpbSignature(framed);
      expect(parsed.signed).toBe(true);
      expect(parsed.zipBuffer.equals(unsignedBuf)).toBe(true);
      expect(parsed.signatureDer?.equals(fakeDer)).toBe(true);

      // readZipEntries transparently reads a signed .mcpb bundle.
      const entries = readZipEntries(framed);
      expect(entries.has("manifest.json")).toBe(true);

      // Double-signing refuses cleanly.
      expect(() => attachMcpbSignature(framed, fakeDer)).toThrow(/already carries/);

      // Corrupted length field refuses cleanly.
      const corrupted = Buffer.from(framed);
      corrupted.writeUInt32LE(fakeDer.length + 7, unsignedBuf.length + 11);
      expect(() => parseMcpbSignature(corrupted)).toThrow(/length mismatch/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("signs and verifies a real PKCS#7 Code Signing .mcpb archive, rejecting tampering, unsigned bundles, and non-code-signing certs", async () => {
    const { packMcpb, verifyMcpbFile, resolveOpensslBin, readZipEntries } = await loadPacker();
    const opensslBin = resolveOpensslBin();
    const outDir = await mkdtemp(path.join(tmpdir(), "opscrew-mcpb-sign-test-"));
    try {
      const fakeCli = path.join(outDir, "opscrew.js");
      await writeFile(fakeCli, "#!/usr/bin/env node\nconsole.log('signed-stub');\n", "utf8");

      // Generate an ephemeral Code Signing test cert + key in temp dir.
      const csCert = path.join(outDir, "codesign.crt");
      const csKey = path.join(outDir, "codesign.key");
      execFileSync(
        opensslBin,
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          csKey,
          "-out",
          csCert,
          "-days",
          "1",
          "-subj",
          "/CN=OpsCrew Test Code Signer",
          "-addext",
          "keyUsage=critical,digitalSignature",
          "-addext",
          "extendedKeyUsage=critical,codeSigning",
        ],
        { stdio: "ignore" },
      );

      // Pack + sign in one step.
      const signedPath = path.join(outDir, "opscrew-signed.mcpb");
      const res = await packMcpb({
        repoRoot: ROOT,
        outputPath: signedPath,
        cliBundlePath: fakeCli,
        signCertPath: csCert,
        signKeyPath: csKey,
        opensslBin,
      });
      expect(res.signed).toBe(true);
      expect(res.signatureBytes).toBeGreaterThan(100);

      // Verify succeeds against the test CA/cert and ZIP remains readable.
      const verified = verifyMcpbFile({ mcpbPath: signedPath, caPath: csCert, opensslBin });
      expect(verified.valid).toBe(true);
      expect(verified.subject).toContain("OpsCrew Test Code Signer");
      expect(readZipEntries(await readFile(signedPath)).has("manifest.json")).toBe(true);

      // Tampering 1 byte of the ZIP content fails verification.
      const tamperedPath = path.join(outDir, "opscrew-tampered.mcpb");
      const tampered = Buffer.from(await readFile(signedPath));
      tampered[40] = (tampered[40] ?? 0) ^ 0xff;
      await writeFile(tamperedPath, tampered);
      expect(() =>
        verifyMcpbFile({ mcpbPath: tamperedPath, caPath: csCert, opensslBin }),
      ).toThrow();

      // Unsigned .mcpb fails verification closed.
      const unsignedPath = path.join(outDir, "opscrew-unsigned.mcpb");
      await packMcpb({ repoRoot: ROOT, outputPath: unsignedPath, cliBundlePath: fakeCli });
      expect(() => verifyMcpbFile({ mcpbPath: unsignedPath, caPath: csCert, opensslBin })).toThrow(
        /unsigned/i,
      );

      // Certificate without Code Signing EKU (e.g. TLS serverAuth only) fails closed.
      const tlsCert = path.join(outDir, "tls.crt");
      const tlsKey = path.join(outDir, "tls.key");
      execFileSync(
        opensslBin,
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          tlsKey,
          "-out",
          tlsCert,
          "-days",
          "1",
          "-subj",
          "/CN=OpsCrew Not Code Signer",
          "-addext",
          "keyUsage=critical,digitalSignature",
          "-addext",
          "extendedKeyUsage=critical,serverAuth",
        ],
        { stdio: "ignore" },
      );
      const wrongEkuPath = path.join(outDir, "opscrew-wrong-eku.mcpb");
      await packMcpb({
        repoRoot: ROOT,
        outputPath: wrongEkuPath,
        cliBundlePath: fakeCli,
        signCertPath: tlsCert,
        signKeyPath: tlsKey,
        opensslBin,
      });
      expect(() => verifyMcpbFile({ mcpbPath: wrongEkuPath, caPath: tlsCert, opensslBin })).toThrow(
        /Code Signing extended key usage/,
      );
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
