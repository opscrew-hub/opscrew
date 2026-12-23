/**
 * The npm, Yarn and Bun settings files in a repository that hold a package registry's token.
 */
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { holdsNpmToken, isNpmSettingsFile } from "@opscrew/secops";

/** The folders the walk leaves out: no image is given Git's data, nor the installed packages. */
const LEFT_OUT = new Set([".git", "node_modules"]);

/**
 * The npm, Yarn and Bun settings files that hold a package registry's token in their text, in
 * `folder` (default the repository's root) or below it: the part an image copies. It looks in
 * every folder, those that `.gitignore` matches or that are named like a build's output too: a
 * file in one that git tracks is copied with the rest.
 */
export async function npmTokenFiles(root: string, folder = "."): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(join(root, ...dir.split("/")), { withFileTypes: true }).catch(
      (): Dirent[] => [],
    );
    for (const entry of entries) {
      const path = dir === "." ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!LEFT_OUT.has(entry.name)) await walk(path);
      } else if (entry.isFile() && isNpmSettingsFile(entry.name)) {
        const text = await readTextIfExists(join(root, ...path.split("/"))).catch(() => undefined);
        if (text !== undefined && holdsNpmToken(path, text)) found.push(path);
      }
    }
  };
  await walk(folder);
  return found.sort();
}
