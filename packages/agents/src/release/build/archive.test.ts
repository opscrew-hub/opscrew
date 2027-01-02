// Feature 123: the ids an image can have, from the archive that is sent (T12303, D3a).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { savedImage } from "../../testing";
import { archivedImageIds } from "./archive";

const CONFIG = `sha256:${"a".repeat(64)}`;
const MANIFEST = `sha256:${"b".repeat(64)}`;
let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "opscrew-archive-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

async function ids(archive: Buffer): Promise<string[]> {
  const file = join(folder, "image.tar");
  await writeFile(file, archive);
  return archivedImageIds(file);
}

describe("archivedImageIds (123)", () => {
  it("finds both ids behind the layers", async () => {
    const archive = savedImage(CONFIG, MANIFEST, "x".repeat(5000));
    expect(await ids(archive)).toEqual([CONFIG, MANIFEST]);
  });

  it("refuses an archive that doesn't say both, and one cut short", async () => {
    const whole = savedImage(CONFIG, MANIFEST);
    for (const archive of [
      savedImage(CONFIG, "sha256:short"),
      whole.subarray(0, 2048),
      Buffer.alloc(0),
    ]) {
      await expect(ids(archive)).rejects.toThrow("doesn't say its id");
    }
  });
});
