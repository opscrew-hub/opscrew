#!/usr/bin/env node
// Builds a reproducible Claude Desktop Extension (.mcpb) ZIP archive from pinned workspace outputs:
// plugin/mcpb/manifest.json, plugin/assets/logo.png, packages/cli/dist/opscrew.js, plugin/skills/**,
// plugin/README.md, and LICENSE (Feature 065, FR-6502).
//
// Zero external npm dependencies: uses built-in node:zlib with sorted POSIX entry paths, fixed DOS
// timestamp (1980-01-01 00:00:00), and normalized file modes so repeated builds are byte-identical.
// Supports the official modelcontextprotocol/mcpb PKCS#7 detached signature trailer
// (`MCPB_SIG_V1` + 4-byte LE DER length + DER PKCS#7 signature + `MCPB_SIG_END`) via OpenSSL CMS.
import { execFileSync } from "node:child_process";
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

/**
 * Validates the repository plugin manifests and builds a reproducible `.mcpb` archive.
 * Throws if manifest validation fails or `packages/cli/dist/opscrew.js` has not been built.
 */
export async function packMcpb(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot);
  const { errors } = await validatePlugin(repoRoot);
  if (errors.length > 0) {
    throw new Error(`Plugin validation failed before packing .mcpb:\n- ${errors.join("\n- ")}`);
  }

  const manifestPath = join(repoRoot, "plugin", "mcpb", "manifest.json");
  const manifestBuf = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  const version = manifest.version;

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

  const entries = [
    { name: "manifest.json", data: manifestBuf },
    { name: "icon.png", data: readFileSync(iconPath) },
    { name: "server/opscrew.js", data: readFileSync(cliBundlePath) },
    { name: "LICENSE", data: readFileSync(licensePath) },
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

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const args = process.argv.slice(2);
  let outputPath;
  let cliBundlePath;
  let signCertPath;
  let signKeyPath;
  let signIntermediatePath;
  let verifyPath;
  let caPath;
  let opensslBin;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outputPath = args[++i];
    else if (args[i] === "--cli-bundle" && args[i + 1]) cliBundlePath = args[++i];
    else if (args[i] === "--sign-cert" && args[i + 1]) signCertPath = args[++i];
    else if (args[i] === "--sign-key" && args[i + 1]) signKeyPath = args[++i];
    else if (args[i] === "--sign-intermediate" && args[i + 1]) signIntermediatePath = args[++i];
    else if (args[i] === "--verify" && args[i + 1]) verifyPath = args[++i];
    else if (args[i] === "--ca" && args[i + 1]) caPath = args[++i];
    else if (args[i] === "--openssl" && args[i + 1]) opensslBin = args[++i];
  }

  if (verifyPath) {
    const verified = verifyMcpbFile({ mcpbPath: verifyPath, caPath, opensslBin });
    console.log(
      `Verified ${verifyPath} (sha256:${verified.sha256}, signer:${verified.subject}, sig:${verified.signatureBytes} bytes)`,
    );
  } else {
    const result = await packMcpb({
      ...(outputPath !== undefined ? { outputPath } : {}),
      ...(cliBundlePath !== undefined ? { cliBundlePath } : {}),
      ...(signCertPath !== undefined ? { signCertPath } : {}),
      ...(signKeyPath !== undefined ? { signKeyPath } : {}),
      ...(signIntermediatePath !== undefined ? { signIntermediatePath } : {}),
      ...(opensslBin !== undefined ? { opensslBin } : {}),
    });
    const status = result.signed
      ? `signed (${result.signatureBytes}B PKCS#7)`
      : "unsigned (local dev build)";
    console.log(
      `Packed ${result.outputPath} (${result.bytes} bytes, ${result.entriesCount} entries, ${status}, sha256:${result.sha256})`,
    );
  }
}
