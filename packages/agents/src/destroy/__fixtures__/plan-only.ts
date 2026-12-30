import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect } from "vitest";
import { StoppedAfterPlanning } from "../plan-only";

/** Git's own files, which reading a repository touches, and the plans a run may keep. */
const LEFT_OUT = [/^\.git(\/|$)/, /^\.opscrew\/plans(\/|$)/, /^\.opscrew$/];

/** Every folder and file under `root`, with a digest of what each file holds. */
async function everythingUnder(root: string): Promise<Record<string, string>> {
  const found: [string, string][] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const name = relative(root, file).replaceAll("\\", "/");
    if (LEFT_OUT.some((pattern) => pattern.test(name))) continue;
    const digest = entry.isFile()
      ? createHash("sha256")
          .update(await readFile(file))
          .digest("hex")
      : "folder";
    found.push([name, digest]);
  }
  return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Proves that `run`, an `opscrew destroy --plan-only`, ends by its own stop and writes nothing under
 * `root` (the project, with OpsCrew's home in it in these tests) but its plans.
 */
export async function plansOnly(root: string, run: () => Promise<unknown>): Promise<void> {
  const before = await everythingUnder(root);
  const thrown = await run().then(
    () => "it went on to the end",
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(StoppedAfterPlanning);
  expect(await everythingUnder(root)).toEqual(before);
}
