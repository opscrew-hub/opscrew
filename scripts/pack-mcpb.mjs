#!/usr/bin/env node
// Builds a reproducible Claude Desktop Extension (.mcpb) ZIP archive from pinned workspace outputs:
// plugin/mcpb/manifest.json, plugin/assets/logo.png, packages/cli/dist/opscrew.js, plugin/skills/**,
// plugin/README.md, and LICENSE (Feature 065, FR-6502).
//
// Zero external npm dependencies: uses built-in node:zlib with sorted POSIX entry paths, fixed DOS
// timestamp (1980-01-01 00:00:00), and normalized file modes so repeated builds are byte-identical.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { validatePlugin } from "../plugin/validate.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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
 * Parses a standard ZIP buffer and returns a Map of entry path -> decompressed Buffer,
 * verifying each entry's CRC-32 checksum.
 */
export function readZipEntries(zipBuffer) {
  const buf = Buffer.from(zipBuffer);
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
  const sha256 = createHash("sha256").update(zipBuf).digest("hex");
  const outputPath = resolve(
    options.outputPath ?? join(repoRoot, "dist", `opscrew-${version}.mcpb`),
  );
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, zipBuf);

  return {
    outputPath,
    sha256,
    bytes: zipBuf.length,
    entriesCount: entries.length,
    version,
  };
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const args = process.argv.slice(2);
  let outputPath;
  let cliBundlePath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outputPath = args[++i];
    else if (args[i] === "--cli-bundle" && args[i + 1]) cliBundlePath = args[++i];
  }
  const result = await packMcpb({
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(cliBundlePath !== undefined ? { cliBundlePath } : {}),
  });
  console.log(
    `Packed ${result.outputPath} (${result.bytes} bytes, ${result.entriesCount} entries, sha256:${result.sha256})`,
  );
}
