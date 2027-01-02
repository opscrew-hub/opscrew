/**
 * Folders in a project that aren't the app's: checkouts of their own (another worktree, a clone),
 * and the folders of editors and coding agents. Everything that walks a project's files asks here.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { checkoutOptions, checkoutTop, gitOutput, looksBare } from "./git-safety";

/**
 * The folders that editors and coding agents keep in a project, at any depth. Only names that are
 * one program's own: a name an app could have too doesn't belong here.
 */
export const TOOL_FOLDERS: ReadonlySet<string> = new Set([
  // Editors.
  ".fleet",
  ".idea",
  ".vs",
  ".vscode",
  ".zed",
  // Coding agents, and editors built around one.
  ".amazonq",
  ".augment",
  ".claude",
  ".cline",
  ".codex",
  ".continue",
  ".cursor",
  ".gemini",
  ".junie",
  ".kiro",
  ".opencode",
  ".qwen",
  ".roo",
  ".trae",
  ".windsurf",
]);

/** True when `file`, from the project's folder with `/`, is in one of the {@link TOOL_FOLDERS}. */
export function inToolFolder(file: string): boolean {
  return file
    .split("/")
    .slice(0, -1)
    .some((name) => TOOL_FOLDERS.has(name));
}

/** True when `file` is in one of `folders`; all from the project's folder with `/`. */
export function inFolders(folders: readonly string[], file: string): boolean {
  return folders.some((folder) => file.startsWith(`${folder}/`));
}

/** A config value as Git reads it: quotes, backslash escapes and a `#` or `;` comment at its end. */
export function parseGitConfigValue(text: string): string {
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (char === "\\" && i + 1 < text.length) {
      const next = text[++i] as string;
      value += next === "n" ? "\n" : next === "t" ? "\t" : next;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === "#" || char === ";")) {
      break;
    } else {
      value += char;
    }
  }
  return value.trim();
}

/**
 * The largest `.git` or `.gitmodules` file that is read; a real one is far smaller. A plain number:
 * a sum would stay in the controllers' generated programs, which don't use it.
 */
const MAX_BYTES = 1_000_000;

/** The text of an ordinary file of a usual size; undefined for anything else. */
function readSmall(file: string): string | undefined {
  try {
    const info = statSync(file);
    return info.isFile() && info.size <= MAX_BYTES ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/** `file` without links on the way to it, where it is there. */
function real(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The folder with the repository of the checkout in `folder`: its `.git` folder, or the one its
 * `.git` file names (a worktree's, a submodule's), there or not: a worktree that was moved is still
 * one. Undefined when its `.git` is nothing Git takes for a repository: empty, unreadable, or other
 * text.
 */
function repositoryOf(folder: string): { dir: string; linked: boolean } | undefined {
  const dotGit = path.join(folder, ".git");
  try {
    if (statSync(dotGit).isDirectory()) {
      return looksBare(dotGit) ? { dir: real(dotGit), linked: false } : undefined;
    }
  } catch {
    return undefined;
  }
  const named = /^gitdir: ([^\r\n]+)/.exec(readSmall(dotGit) ?? "")?.[1];
  return named === undefined ? undefined : { dir: real(path.resolve(folder, named)), linked: true };
}

/** True when `file` is below `folder`. */
function isBelow(folder: string, file: string): boolean {
  const inside = path.relative(folder, file);
  return inside !== "" && inside.split(path.sep)[0] !== ".." && !path.isAbsolute(inside);
}

/** `file` as every file system compares it: macOS and Windows open it under any case. */
const comparable = (file: string): string => file.normalize("NFC").toLowerCase();

/** Every folder that holds one of `files`, at any depth. */
function foldersOf(files: Iterable<string>): ReadonlySet<string> {
  const folders = new Set<string>();
  for (const file of files) {
    for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
      const folder = comparable(file.slice(0, end));
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  return folders;
}

/**
 * Tells which folders below `root` are a checkout of their own, which Git doesn't take for part of
 * the project: another worktree, or a clone. Ask it, parents first, about each folder with a `.git`
 * of its own, by its path from `root` with `/`. It says no for:
 * - a submodule: `.gitmodules` lists it, and its repository is in the outer one's `modules` folder
 *   or, as an older Git left it, in its own `.git` folder;
 * - a folder with files the outer repository tracks: Git goes on reading it as its own, so a `.git`
 *   put there hides nothing;
 * - a `.git` that Git takes for no repository;
 * - everything, when `root` is in no repository: then no folder is nested in one.
 *
 * `tracked` are the files Git tracks, from `root`; without it, Git is asked at most once for each
 * outer repository, and only when it has to be. Where Git can't say, a checkout counts as one.
 */
export function nestedCheckouts(
  root: string,
  tracked?: ReadonlySet<string>,
): (folder: string) => boolean {
  const project = real(root);
  let top: string | undefined | null = null;
  /** The submodules found so far; a deeper one comes after the one it is in. */
  const submodules: string[] = [];
  const modulePaths = new Map<string, ReadonlySet<string>>();
  const trackedFolders = new Map<string, ReadonlySet<string>>();
  const once = <T>(known: Map<string, T>, key: string, make: () => T): T => {
    const value = known.has(key) ? (known.get(key) as T) : make();
    known.set(key, value);
    return value;
  };

  const isSubmodule = (outer: string, dir: string, own: { dir: string; linked: boolean }) => {
    const listed = once(
      modulePaths,
      outer,
      () =>
        new Set(
          [...(readSmall(path.join(outer, ".gitmodules")) ?? "").matchAll(/^\s*path\s*=(.*)$/gim)]
            .map((line) => path.resolve(outer, parseGitConfigValue(line[1] ?? "")))
            .map(comparable),
        ),
    );
    if (!listed.has(comparable(dir))) return false;
    const repository = repositoryOf(outer);
    return (
      !own.linked ||
      (repository !== undefined && isBelow(path.join(repository.dir, "modules"), own.dir))
    );
  };
  const holdsTracked = (outer: string, dir: string, folder: string) => {
    if (tracked !== undefined) {
      return once(trackedFolders, "", () => foldersOf(tracked)).has(comparable(folder));
    }
    const folders = once(trackedFolders, outer, () =>
      foldersOf(gitOutput(outer, ...checkoutOptions(outer), "ls-files", "-z")?.split("\0") ?? []),
    );
    return folders.has(comparable(path.relative(outer, dir).split(path.sep).join("/")));
  };

  return (folder) => {
    const dir = path.join(project, ...folder.split("/"));
    const own = repositoryOf(dir);
    if (own === undefined) return false;
    if (top === null) top = checkoutTop(project);
    if (top === undefined) return false;
    const outer = submodules.findLast((submodule) => isBelow(submodule, dir)) ?? top;
    if (isSubmodule(outer, dir, own)) {
      submodules.push(dir);
      return false;
    }
    return !holdsTracked(outer, dir, folder);
  };
}
