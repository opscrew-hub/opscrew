#!/usr/bin/env node
// Builds a reproducible Claude Desktop Extension (.mcpb) ZIP archive from pinned workspace outputs:
// plugin/mcpb/manifest.json, plugin/assets/logo.png, packages/cli/dist/opscrew.js, plugin/skills/**,
// plugin/README.md, and LICENSE (Feature 065, FR-6502).
//
// The CLI's own bundle leaves its npm packages outside, because npm installs them beside it. Claude
// Desktop installs nothing, so they are bundled in here, at the lockfile's versions, with their
// licenses in THIRD_PARTY_LICENSES.txt. The bundler is esbuild, which builds the CLI too (tsup).
//
// The archive itself needs no npm package: it uses built-in node:zlib with sorted POSIX entry paths, fixed DOS
// timestamp (1980-01-01 00:00:00), and normalized file modes so repeated builds are byte-identical.
// Supports the official modelcontextprotocol/mcpb PKCS#7 detached signature trailer
// (`MCPB_SIG_V1` + 4-byte LE DER length + DER PKCS#7 signature + `MCPB_SIG_END`) via OpenSSL CMS.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { validatePlugin } from "../plugin/validate.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MCPB_SIG_HEADER = Buffer.from("MCPB_SIG_V1", "ascii");
const MCPB_SIG_FOOTER = Buffer.from("MCPB_SIG_END", "ascii");
const CODE_SIGNING_EKU_PATTERN = /Code Signing|1\.3\.6\.1\.5\.5\.7\.3\.3/;

// Standard IEEE 802.3 CRC-32 lookup table.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

/** Computes IEEE 802.3 CRC-32 for a Buffer. */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Fixed DOS timestamp: 1980-01-01 00:00:00 UTC.
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;
const UTF8_FLAG = 0x0800;
const UNIX_FILE_MODE = (0o100644 << 16) >>> 0;

/**
 * Builds a deterministic standard ZIP buffer from `{ name: string, data: Buffer }[]`.
 * Entries are sorted lexically by POSIX path with fixed timestamps and permissions.
 */
export function createDeterministicZip(entries) {
  const sorted = [...entries]
    .map((entry) => {
      const normalized = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
      if (normalized === "" || normalized.split("/").includes("..")) {
        throw new Error(`Invalid ZIP entry path: ${entry.name}`);
      }
      return { name: normalized, data: Buffer.from(entry.data) };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data);
    const deflated = deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6); // General purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // Compression method
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by: UNIX (3), ZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(UNIX_FILE_MODE, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(sorted.length, 8); // Entries on this disk
  eocd.writeUInt16LE(sorted.length, 10); // Total entries
  eocd.writeUInt32LE(centralDir.length, 12); // Size of central directory
  eocd.writeUInt32LE(offset, 16); // Offset of central directory
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Appends the official `modelcontextprotocol/mcpb` PKCS#7 signature trailer to a ZIP buffer:
 * `[ZIP bytes]MCPB_SIG_V1[4-byte LE uint32 length][DER PKCS#7 signature]MCPB_SIG_END`.
 */
export function attachMcpbSignature(zipBuffer, signatureDer) {
  const zipBuf = Buffer.from(zipBuffer);
  const sigBuf = Buffer.from(signatureDer);
  if (
    zipBuf.length >= MCPB_SIG_FOOTER.length &&
    zipBuf.subarray(zipBuf.length - MCPB_SIG_FOOTER.length).equals(MCPB_SIG_FOOTER)
  ) {
    throw new Error("Cannot sign .mcpb archive: it already carries an MCPB_SIG_V1 trailer.");
  }
  if (sigBuf.length === 0 || sigBuf.length > 0xffffffff) {
    throw new Error("Invalid PKCS#7 DER signature length.");
  }
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(sigBuf.length, 0);
  return Buffer.concat([zipBuf, MCPB_SIG_HEADER, lenBuf, sigBuf, MCPB_SIG_FOOTER]);
}

/**
 * Inspects an `.mcpb` buffer for an `MCPB_SIG_V1`...`MCPB_SIG_END` trailer.
 * Returns `{ signed: false, zipBuffer }` when unsigned, or
 * `{ signed: true, zipBuffer, signatureDer }` when validly framed.
 * Throws on malformed or truncated trailers.
 */
export function parseMcpbSignature(mcpbBuffer) {
  const buf = Buffer.from(mcpbBuffer);
  if (
    buf.length < MCPB_SIG_FOOTER.length ||
    !buf.subarray(buf.length - MCPB_SIG_FOOTER.length).equals(MCPB_SIG_FOOTER)
  ) {
    return { signed: false, zipBuffer: buf };
  }
  const footerStart = buf.length - MCPB_SIG_FOOTER.length;
  const headerOffset = buf.lastIndexOf(MCPB_SIG_HEADER, Math.max(0, footerStart - 4));
  if (headerOffset < 0) {
    throw new Error("Malformed .mcpb signature trailer: missing MCPB_SIG_V1 header.");
  }
  const lenOffset = headerOffset + MCPB_SIG_HEADER.length;
  const sigStart = lenOffset + 4;
  if (sigStart > footerStart) {
    throw new Error("Malformed .mcpb signature trailer: truncated length field.");
  }
  const expectedLen = buf.readUInt32LE(lenOffset);
  const actualLen = footerStart - sigStart;
  if (expectedLen === 0 || expectedLen !== actualLen) {
    throw new Error(
      `Malformed .mcpb signature trailer: length mismatch (declared ${expectedLen}, actual ${actualLen}).`,
    );
  }
  return {
    signed: true,
    zipBuffer: buf.subarray(0, headerOffset),
    signatureDer: buf.subarray(sigStart, footerStart),
  };
}

/** Resolves an OpenSSL binary, falling back to Git for Windows' bundled openssl.exe when absent on PATH. */
export function resolveOpensslBin(explicitBin) {
  if (explicitBin) return explicitBin;
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return "openssl";
  } catch {
    if (process.platform === "win32") {
      const gitOpenssl = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
      if (existsSync(gitOpenssl)) return gitOpenssl;
    }
    return "openssl";
  }
}

/**
 * Signs an unsigned `.mcpb` ZIP file with an X.509 Code Signing certificate and private key
 * (and optional intermediate chain PEM) using OpenSSL CMS detached DER PKCS#7, writing the
 * `MCPB_SIG_V1`-framed signed `.mcpb` file.
 */
export function signMcpbFile(options) {
  const { mcpbPath, certPath, keyPath, intermediatePath, opensslBin } = options;
  const outputPath = resolve(options.outputPath ?? mcpbPath);
  if (!existsSync(mcpbPath)) throw new Error(`Unsigned .mcpb archive not found at ${mcpbPath}.`);
  if (!existsSync(certPath)) throw new Error(`Signing certificate not found at ${certPath}.`);
  if (!existsSync(keyPath)) throw new Error(`Signing private key not found at ${keyPath}.`);
  if (intermediatePath && !existsSync(intermediatePath)) {
    throw new Error(`Intermediate certificate chain not found at ${intermediatePath}.`);
  }

  const inputBuf = readFileSync(mcpbPath);
  if (parseMcpbSignature(inputBuf).signed) {
    throw new Error(`Cannot sign ${mcpbPath}: archive is already signed.`);
  }

  const bin = resolveOpensslBin(opensslBin);
  const workDir = mkdtempSync(join(tmpdir(), "opscrew-mcpb-sign-"));
  try {
    const zipTmp = join(workDir, "unsigned.zip");
    const sigTmp = join(workDir, "sig.der");
    writeFileSync(zipTmp, inputBuf);
    const args = [
      "cms",
      "-sign",
      "-binary",
      "-md",
      "sha256",
      "-outform",
      "DER",
      "-in",
      zipTmp,
      "-out",
      sigTmp,
      "-signer",
      resolve(certPath),
      "-inkey",
      resolve(keyPath),
    ];
    if (intermediatePath) {
      args.push("-certfile", resolve(intermediatePath));
    }
    execFileSync(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    const sigDer = readFileSync(sigTmp);
    const signedBuf = attachMcpbSignature(inputBuf, sigDer);
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, signedBuf);
    const sha256 = createHash("sha256").update(signedBuf).digest("hex");
    return {
      outputPath,
      sha256,
      bytes: signedBuf.length,
      signatureBytes: sigDer.length,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Verifies an `.mcpb` archive's PKCS#7 detached signature (`MCPB_SIG_V1`...`MCPB_SIG_END`),
 * certificate chain (against `caPath` or system roots), and Code Signing EKU.
 * Fails closed on unsigned, tampered, or untrusted archives.
 */
export function verifyMcpbFile(options) {
  const { mcpbPath, caPath, opensslBin } = options;
  if (!existsSync(mcpbPath)) throw new Error(`.mcpb archive not found at ${mcpbPath}.`);
  const fullBuf = readFileSync(mcpbPath);
  const parsed = parseMcpbSignature(fullBuf);
  if (!parsed.signed) {
    throw new Error(
      `${mcpbPath} is unsigned (no MCPB_SIG_V1 trailer). Published OpsCrew .mcpb releases must be code-signed.`,
    );
  }
  const bin = resolveOpensslBin(opensslBin);
  const workDir = mkdtempSync(join(tmpdir(), "opscrew-mcpb-verify-"));
  try {
    const zipTmp = join(workDir, "content.zip");
    const sigTmp = join(workDir, "sig.der");
    const signerTmp = join(workDir, "signer.pem");
    const outTmp = join(workDir, "verified.out");
    writeFileSync(zipTmp, parsed.zipBuffer);
    writeFileSync(sigTmp, parsed.signatureDer);

    const verifyArgs = [
      "cms",
      "-verify",
      "-binary",
      "-inform",
      "DER",
      "-in",
      sigTmp,
      "-content",
      zipTmp,
      "-purpose",
      "any",
      "-signer",
      signerTmp,
      "-out",
      outTmp,
    ];
    if (caPath) {
      verifyArgs.push("-CAfile", resolve(caPath), "-no-CApath");
    }
    execFileSync(bin, verifyArgs, { stdio: ["ignore", "ignore", "pipe"] });

    const ekuOut = execFileSync(
      bin,
      ["x509", "-in", signerTmp, "-noout", "-ext", "extendedKeyUsage"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (!CODE_SIGNING_EKU_PATTERN.test(ekuOut)) {
      throw new Error(
        "Signer certificate does not include the Code Signing extended key usage (1.3.6.1.5.5.7.3.3).",
      );
    }

    const cert = new X509Certificate(readFileSync(signerTmp));
    return {
      valid: true,
      sha256: createHash("sha256").update(fullBuf).digest("hex"),
      signatureBytes: parsed.signatureDer.length,
      subject: cert.subject,
      fingerprint256: cert.fingerprint256,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Parses a standard (or `MCPB_SIG_V1`-signed) `.mcpb` ZIP buffer and returns a Map of entry
 * path -> decompressed Buffer, verifying each entry's CRC-32 checksum.
 */
export function readZipEntries(zipBuffer) {
  const buf = parseMcpbSignature(Buffer.from(zipBuffer)).zipBuffer;
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid ZIP: missing End of Central Directory record.");
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP: bad central directory signature at ${pos}.`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP: bad local header for ${name}.`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : null;
    if (data === null) throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`);
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ${name}: expected ${expectedCrc}, got ${actualCrc}.`);
    }
    entries.set(name, data);
  }
  return entries;
}

/** Recursively collects regular files under `dir` with POSIX paths prefixed by `prefix`. */
function collectDirEntries(dir, prefix) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    const rel = `${prefix}/${name}`;
    if (st.isDirectory()) {
      out.push(...collectDirEntries(full, rel));
    } else if (st.isFile()) {
      out.push({ name: rel, data: readFileSync(full) });
    }
  }
  return out;
}

/** The esbuild that tsup builds the CLI with. */
function loadEsbuild() {
  const fromCli = createRequire(join(defaultRepoRoot, "packages", "cli", "package.json"));
  return createRequire(fromCli.resolve("tsup"))("esbuild");
}

/** The folder of the npm package a bundled file belongs to, or undefined for OpsCrew's own code. */
function packageFolder(file) {
  const match = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(file);
  return match?.[1];
}

/**
 * Bundles the built CLI with the npm packages it imports into one file that runs alone, and
 * collects those packages' licenses. The Claude Agent SDK stays outside: the MCP server never
 * calls a model.
 */
async function bundleStandalone(cliBundlePath) {
  const result = await loadEsbuild().build({
    absWorkingDir: dirname(cliBundlePath),
    entryPoints: [cliBundlePath],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["@anthropic-ai/claude-agent-sdk"],
    // Packages in CommonJS call `require` for Node's own modules, which an ES module doesn't have.
    banner: {
      js: 'import { createRequire as __mcpbRequire } from "node:module"; const require = __mcpbRequire(import.meta.url);',
    },
    // Whitespace only, which also drops the comments that name this computer's folders.
    minifyWhitespace: true,
    legalComments: "none",
    logLevel: "silent",
    metafile: true,
    write: false,
  });
  const packages = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    const folder = packageFolder(resolve(dirname(cliBundlePath), input));
    if (folder === undefined || packages.has(folder)) continue;
    const { name, version, license } = JSON.parse(
      readFileSync(join(folder, "package.json"), "utf8"),
    );
    const texts = readdirSync(folder)
      .filter((file) => /^(licen[cs]e|notice|copying)/i.test(file))
      .sort()
      .map((file) => readFileSync(join(folder, file), "utf8").replaceAll("\r\n", "\n").trim());
    packages.set(folder, {
      title: `${name} ${version}${typeof license === "string" ? ` (${license})` : ""}`,
      texts,
    });
  }
  const sections = [...packages.values()]
    .sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
    .map(({ title, texts }) => [title, "=".repeat(title.length), ...texts].join("\n\n"));
  return {
    code: Buffer.from(result.outputFiles[0].contents),
    licenses: Buffer.from(
      `${["The npm packages in server/opscrew.js, and their licenses.", ...new Set(sections)].join("\n\n\n")}\n`,
      "utf8",
    ),
  };
}

/**
 * Validates the repository plugin manifests and builds a reproducible `.mcpb` archive.
 * `releaseVersion` replaces the manifest's version: at a release's tag the plugins still name the
 * version before, since they move once npm has the new one (docs/releasing.md).
 * Throws if manifest validation fails or `packages/cli/dist/opscrew.js` has not been built.
 */
export async function packMcpb(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot);
  const { errors } = await validatePlugin(repoRoot);
  if (errors.length > 0) {
    throw new Error(`Plugin validation failed before packing .mcpb:\n- ${errors.join("\n- ")}`);
  }

  const manifestPath = join(repoRoot, "plugin", "mcpb", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const version = options.releaseVersion ?? manifest.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Not a release's version: ${version}. Give it as 1.2.3, without a "v".`);
  }
  const manifestBuf = Buffer.from(`${JSON.stringify({ ...manifest, version }, null, 2)}\n`, "utf8");

  const cliBundlePath = resolve(
    options.cliBundlePath ?? join(repoRoot, "packages", "cli", "dist", "opscrew.js"),
  );
  if (!existsSync(cliBundlePath)) {
    throw new Error(
      `Built CLI bundle not found at ${cliBundlePath}. Run \`pnpm --filter opscrew run build\` first.`,
    );
  }

  const iconPath = join(repoRoot, "plugin", "assets", "logo.png");
  const licensePath = join(repoRoot, "LICENSE");
  const readmePath = join(repoRoot, "plugin", "README.md");
  const skillsDir = join(repoRoot, "plugin", "skills");

  const server = await bundleStandalone(cliBundlePath);
  const entries = [
    { name: "manifest.json", data: manifestBuf },
    { name: "icon.png", data: readFileSync(iconPath) },
    { name: "server/opscrew.js", data: server.code },
    // Node reads the file above as an ES module only with this beside it.
    { name: "server/package.json", data: Buffer.from('{ "type": "module" }\n', "utf8") },
    { name: "LICENSE", data: readFileSync(licensePath) },
    { name: "THIRD_PARTY_LICENSES.txt", data: server.licenses },
    { name: "README.md", data: readFileSync(readmePath) },
    ...collectDirEntries(skillsDir, "skills"),
  ];

  const zipBuf = createDeterministicZip(entries);
  const outputPath = resolve(
    options.outputPath ?? join(repoRoot, "dist", `opscrew-${version}.mcpb`),
  );
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, zipBuf);

  if (options.signCertPath || options.signKeyPath) {
    if (!options.signCertPath || !options.signKeyPath) {
      throw new Error("Both signCertPath and signKeyPath are required to sign an .mcpb archive.");
    }
    const signed = signMcpbFile({
      mcpbPath: outputPath,
      outputPath,
      certPath: options.signCertPath,
      keyPath: options.signKeyPath,
      intermediatePath: options.signIntermediatePath,
      opensslBin: options.opensslBin,
    });
    return {
      outputPath: signed.outputPath,
      sha256: signed.sha256,
      bytes: signed.bytes,
      entriesCount: entries.length,
      version,
      signed: true,
      signatureBytes: signed.signatureBytes,
    };
  }

  const sha256 = createHash("sha256").update(zipBuf).digest("hex");
  return {
    outputPath,
    sha256,
    bytes: zipBuf.length,
    entriesCount: entries.length,
    version,
    signed: false,
  };
}

/**
 * Unpacks an archive into a folder of its own and starts what is in it, as Claude Desktop does:
 * the command must report the manifest's version, and its MCP server must answer. Nothing else is
 * in that folder, so a package that wasn't bundled stops it.
 */
export function checkMcpb(mcpbPath) {
  const entries = readZipEntries(parseMcpbSignature(readFileSync(mcpbPath)).zipBuffer);
  const { version } = JSON.parse(entries.get("manifest.json").toString("utf8"));
  const folder = mkdtempSync(join(tmpdir(), "opscrew-mcpb-check-"));
  try {
    for (const [name, data] of entries) {
      const file = resolve(folder, name);
      if (!file.startsWith(folder)) throw new Error(`The archive has a path outside it: ${name}`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    const run = (args, input) => {
      const done = spawnSync(process.execPath, [join(folder, "server", "opscrew.js"), ...args], {
        cwd: folder,
        encoding: "utf8",
        input,
        timeout: 60_000,
      });
      if (done.status !== 0) {
        throw new Error(`The extension doesn't start (${args[0]}):\n${done.stderr}`);
      }
      return done.stdout;
    };
    const reported = run(["--version"], "").trim();
    // A build off the release's tag adds `-dev.<commit>`: fine for a rehearsal, and the Release
    // workflow checks its own build's version exactly.
    if (reported.replace(/-dev\..*$/, "") !== version) {
      throw new Error(`The extension's command reports ${reported}, its manifest ${version}.`);
    }
    const hello = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "pack-mcpb", version: "1" },
      },
    };
    if (!run(["mcp"], `${JSON.stringify(hello)}\n`).includes('"serverInfo"')) {
      throw new Error("The extension's MCP server doesn't answer.");
    }
    return { version };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const args = process.argv.slice(2);
  let outputPath;
  let releaseVersion;
  let cliBundlePath;
  let signCertPath;
  let signKeyPath;
  let signIntermediatePath;
  let verifyPath;
  let checkPath;
  let caPath;
  let opensslBin;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outputPath = args[++i];
    else if (args[i] === "--release-version" && args[i + 1]) releaseVersion = args[++i];
    else if (args[i] === "--cli-bundle" && args[i + 1]) cliBundlePath = args[++i];
    else if (args[i] === "--sign-cert" && args[i + 1]) signCertPath = args[++i];
    else if (args[i] === "--sign-key" && args[i + 1]) signKeyPath = args[++i];
    else if (args[i] === "--sign-intermediate" && args[i + 1]) signIntermediatePath = args[++i];
    else if (args[i] === "--verify" && args[i + 1]) verifyPath = args[++i];
    else if (args[i] === "--check" && args[i + 1]) checkPath = args[++i];
    else if (args[i] === "--ca" && args[i + 1]) caPath = args[++i];
    else if (args[i] === "--openssl" && args[i + 1]) opensslBin = args[++i];
  }

  if (checkPath) {
    console.log(`${checkPath} starts on its own and reports ${checkMcpb(checkPath).version}.`);
  } else if (verifyPath) {
    const verified = verifyMcpbFile({ mcpbPath: verifyPath, caPath, opensslBin });
    console.log(
      `Verified ${verifyPath} (sha256:${verified.sha256}, signer:${verified.subject}, sig:${verified.signatureBytes} bytes)`,
    );
  } else {
    const result = await packMcpb({
      ...(outputPath !== undefined ? { outputPath } : {}),
      ...(releaseVersion !== undefined ? { releaseVersion } : {}),
      ...(cliBundlePath !== undefined ? { cliBundlePath } : {}),
      ...(signCertPath !== undefined ? { signCertPath } : {}),
      ...(signKeyPath !== undefined ? { signKeyPath } : {}),
      ...(signIntermediatePath !== undefined ? { signIntermediatePath } : {}),
      ...(opensslBin !== undefined ? { opensslBin } : {}),
    });
    const status = result.signed ? `signed (${result.signatureBytes}B PKCS#7)` : "unsigned";
    console.log(
      `Packed ${result.outputPath} (${result.bytes} bytes, ${result.entriesCount} entries, ${status}, sha256:${result.sha256})`,
    );
  }
}
