import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { nestedCheckouts, TOOL_FOLDERS } from "@opscrew/core";
import ignore from "ignore";
import { joinRel, sortStrings, toFsPath } from "./paths";

/** Directory names that are never walked, at any depth. */
export const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".opscrew",
  ".terraform",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".output",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  "vendor",
]);

/** Files larger than this many bytes aren't listed, unless asked. */
export const MAX_FILE_BYTES = 1_000_000;

/** Options for {@link listProjectFiles}. */
export interface ListProjectFilesOptions {
  /** Stop after this many files and report `truncated: true` (default 20,000). */
  maxFiles?: number;
  /** Skip files larger than this many bytes (default {@link MAX_FILE_BYTES}). */
  maxFileBytes?: number;
  /** Extra gitignore-style patterns, relative to the root. */
  extraIgnores?: readonly string[];
  /** The files Git tracks, from the root, when the caller knows them already. */
  tracked?: ReadonlySet<string>;
  /** List the files of editors' and coding agents' folders too, apart, in `toolFiles`. */
  toolFiles?: boolean;
}

/** Result of {@link listProjectFiles}. */
export interface ProjectFileList {
  /** Sorted, repo-relative POSIX paths. */
  files: string[];
  /** True when the walk stopped at `maxFiles`. */
  truncated: boolean;
  /** The listed files' total size, in bytes. */
  bytes: number;
  /**
   * The folders left out because they aren't the app's, sorted: checkouts of their own
   * (`nestedCheckouts`), and those of editors and coding agents (`TOOL_FOLDERS`).
   */
  foreignFolders: string[];
  /** With `toolFiles`: the sorted files of editors' and coding agents' folders, never in `files`. */
  toolFiles?: string[];
}

type Ignore = ReturnType<typeof ignore>;

interface Matcher {
  /** Repo-relative directory the patterns are relative to. */
  base: string;
  ig: Ignore;
}

function createMatcher(base: string, patterns: readonly string[]): Matcher {
  return { base, ig: ignore({ ignorecase: false }).add([...patterns]) };
}

/**
 * Git semantics, simplified: every `.gitignore` from the root down to the entry's directory is
 * consulted in order and the last one with a matching rule decides (so a deeper `!pattern` can
 * re-include). Directories are tested with a trailing slash so `dir/` patterns match them.
 */
function isIgnored(matchers: readonly Matcher[], rel: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const { base, ig } of matchers) {
    const sub = base === "." ? rel : rel.slice(base.length + 1);
    const result = ig.test(isDirectory ? `${sub}/` : sub);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * Lists the project's files as sorted, repo-relative POSIX paths. Skips
 * {@link SKIPPED_DIRECTORIES}, anything matched by `.gitignore` files at any level (or by
 * `extraIgnores`), symbolic links, files larger than `maxFileBytes`, and the folders that aren't
 * the app's (`foreignFolders`). Stops at `maxFiles`.
 */
export async function listProjectFiles(
  root: string,
  options: ListProjectFilesOptions = {},
): Promise<ProjectFileList> {
  const maxFiles = options.maxFiles ?? 20_000;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const files: string[] = [];
  const toolFiles: string[] = [];
  const foreignFolders: string[] = [];
  const isNested = nestedCheckouts(root, options.tracked);
  /** Editors' and agents' folders, walked last: the app's own files come first at `maxFiles`. */
  const toolFolders: { dir: string; matchers: readonly Matcher[] }[] = [];
  let truncated = false;
  let bytes = 0;

  const rootMatchers: Matcher[] = [];
  if (options.extraIgnores && options.extraIgnores.length > 0) {
    rootMatchers.push(createMatcher(".", options.extraIgnores));
  }

  async function walk(
    dir: string,
    inherited: readonly Matcher[],
    found: string[],
  ): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(toFsPath(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    if (dir !== "." && entries.some((entry) => entry.name === ".git") && isNested(dir)) {
      foreignFolders.push(dir);
      return;
    }
    const matchers = [...inherited];
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const text = await readFile(toFsPath(root, joinRel(dir, ".gitignore")), "utf8").catch(
        () => "",
      );
      matchers.push(createMatcher(dir, text.split(/\r?\n/)));
    }

    const names = sortStrings(entries.map((entry) => entry.name));
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const subdirectories: string[] = [];
    const candidates: string[] = [];
    for (const name of names) {
      const entry = byName.get(name);
      // A backslash cannot be represented in a POSIX repo-relative path; skip such names.
      if (!entry || name.includes("\\")) continue;
      const rel = joinRel(dir, name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(name) || isIgnored(matchers, rel, true)) continue;
        if (found === files && TOOL_FOLDERS.has(name)) {
          foreignFolders.push(rel);
          toolFolders.push({ dir: rel, matchers });
        } else {
          subdirectories.push(rel);
        }
      } else if (entry.isFile() && !isIgnored(matchers, rel, false)) {
        candidates.push(rel);
      }
    }

    const sizes = await Promise.all(
      candidates.map((rel) =>
        stat(toFsPath(root, rel)).then(
          (s) => s.size,
          () => -1,
        ),
      ),
    );
    for (const [index, rel] of candidates.entries()) {
      const size = sizes[index] ?? -1;
      if (size < 0 || size > maxFileBytes) continue;
      if (files.length + toolFiles.length >= maxFiles) {
        truncated = true;
        return;
      }
      found.push(rel);
      if (found === files) bytes += size;
    }
    for (const subdirectory of subdirectories) {
      await walk(subdirectory, matchers, found);
      if (truncated) return;
    }
  }

  await walk(".", rootMatchers, files);
  if (options.toolFiles === true) {
    for (const { dir, matchers } of toolFolders) {
      if (truncated) break;
      await walk(dir, matchers, toolFiles);
    }
  }
  return {
    files: sortStrings(files),
    truncated,
    bytes,
    foreignFolders: sortStrings(foreignFolders),
    ...(options.toolFiles === true ? { toolFiles: sortStrings(toolFiles) } : {}),
  };
}
