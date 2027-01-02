/**
 * Reads the ids an image can have from the archive `docker save` wrote (feature 123, D3a). One Docker
 * names an image after its configuration, another after its manifest, so the two sides of a transfer
 * may name the same image differently: the archive says both.
 */
import { open } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";

const BLOCK = 512;
/** The two files read are a few hundred bytes each. */
const MOST_BYTES = 1024 * 1024;

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ManifestSchema = z.tuple([
  z.looseObject({
    // `blobs/sha256/<hex>`, or `<hex>.json` from an older Docker.
    Config: z.string().regex(/^(?:blobs\/sha256\/)?[0-9a-f]{64}(?:\.json)?$/),
  }),
]);
const IndexSchema = z.looseObject({ manifests: z.tuple([z.looseObject({ digest })]) });

/** The text before the first NUL of a header's field. */
function field(header: Buffer, from: number, length: number): string {
  const text = header.toString("latin1", from, from + length);
  const end = text.indexOf("\0");
  return end < 0 ? text : text.slice(0, end);
}

/** A tar header's size: octal digits, or for a large file a number in the same bytes. */
function sizeOf(header: Buffer): number {
  if (((header[124] ?? 0) & 0x80) !== 0) return Number(header.readBigUInt64BE(128));
  return Number.parseInt(field(header, 124, 12).trim() || "0", 8);
}

/** The text of each of `names` at the top of the tar file `archive`. */
async function topFiles(archive: string, names: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const file = await open(archive, "r");
  try {
    const header = Buffer.alloc(BLOCK);
    for (let at = 0; found.size < names.length; ) {
      const { bytesRead } = await file.read(header, 0, BLOCK, at);
      if (bytesRead < BLOCK || header[0] === 0) break;
      const size = sizeOf(header);
      if (!Number.isSafeInteger(size) || size < 0) break;
      const name = field(header, 0, 100);
      if (names.includes(name) && size <= MOST_BYTES) {
        const content = Buffer.alloc(size);
        await file.read(content, 0, size, at + BLOCK);
        found.set(name, content.toString("utf8"));
      }
      at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    }
  } finally {
    await file.close();
  }
  return found;
}

/**
 * Every id a Docker can give the one image in `archive`.
 * @throws OpsCrewError when the archive doesn't say them.
 */
export async function archivedImageIds(archive: string): Promise<string[]> {
  const files = await topFiles(archive, ["manifest.json", "index.json"]);
  const json = (name: string): unknown => {
    try {
      return JSON.parse(files.get(name) ?? "");
    } catch {
      return undefined;
    }
  };
  const manifest = ManifestSchema.safeParse(json("manifest.json"));
  const index = IndexSchema.safeParse(json("index.json"));
  if (!manifest.success || !index.success) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "This computer's Docker saved the image in a form that doesn't say its id for the server, so OpsCrew could not check that the same image arrives. Nothing was sent, and nothing was changed.",
      { hint: "Update Docker on this computer (version 25 or newer), then release again." },
    );
  }
  const [{ Config }] = manifest.data;
  const [{ digest: id }] = index.data.manifests;
  return [`sha256:${Config.replace(/^.*\//, "").replace(/\.json$/, "")}`, id];
}
