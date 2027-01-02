import { lstat, readFile as readFileFs, stat } from "node:fs/promises";
import path from "node:path";
import type { CommandRunner, FetchLike, ScanContext } from "@opscrew/contracts";
import {
  checkoutEnv,
  checkoutTop,
  inToolFolder,
  OpsCrewError,
  plural,
  shownPath,
  TOOL_FOLDERS,
} from "@opscrew/core";
import { listProjectFiles, MAX_FILE_BYTES, SKIPPED_DIRECTORIES } from "@opscrew/detect";
import { basename, mapConcurrent } from "./text";

/** Options for {@link createScanContext}. */
export interface ScanContextOptions {
  /** When true, scanners must not use the network. */
  offline: boolean;
  fetch: FetchLike;
  /** Used for `git ls-files` and by external scanners. */
  runner: CommandRunner;
  /** Stop listing after this many files (default: `listProjectFiles` default, 20,000). */
  maxFiles?: number;
  /** Use these repo-relative POSIX paths instead of listing the project. */
  files?: readonly string[];
  /** Receives plain-English warnings, such as the file listing stopping at `maxFiles`. */
  onWarning?: (message: string) => void;
}

const GIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FILES = 20_000;

/**
 * Paths tracked by git under `root`, relative to `root`, those of its submodules included;
 * `undefined` outside any checkout, `"unreadable"` in one whose Git can't list them (no Git, a
 * damaged index). Git is pointed at the checkout's top (`.git` found from `root` up), never left to
 * find a repository itself: tracked files in `root` can look like a bare repository of their own,
 * whose `config` could start a program. Pointed at it, Git doesn't check who owns it, so the
 * `core.fsmonitor` of its `config` is switched off ({@link checkoutEnv}).
 */
async function readGitTracked(
  root: string,
  runner: CommandRunner,
): Promise<ReadonlySet<string> | "unreadable" | undefined> {
  const top = checkoutTop(root);
  if (top === undefined) return undefined;
  // Without its submodules where git can't read one, or is too old to list them.
  for (const args of [
    ["ls-files", "-z", "--recurse-submodules"],
    ["ls-files", "-z"],
  ]) {
    try {
      const result = await runner.run("git", args, {
        cwd: root,
        env: checkoutEnv(top),
        timeoutMs: GIT_TIMEOUT_MS,
      });
      if (result.exitCode !== 0 || result.timedOut) continue;
      return new Set(
        result.stdout
          .split("\0")
          .map((file) => file.replace(/\\/g, "/"))
          .filter((file) => file !== ""),
      );
    } catch {
      return "unreadable";
    }
  }
  return "unreadable";
}

/**
 * The files of editors' and coding agents' folders among `tracked`, also those `.gitignore` names:
 * ordinary files that are there, of the size and outside the folders `listProjectFiles` leaves out.
 */
async function trackedToolFiles(root: string, tracked: Iterable<string>): Promise<string[]> {
  const candidates = [...tracked].filter(
    (file) =>
      inToolFolder(file) && !file.split("/").some((name) => SKIPPED_DIRECTORIES.has(name)),
  );
  const found = await mapConcurrent(candidates, 16, async (file) => {
    const info = await lstat(path.join(root, file)).catch(() => undefined);
    return info?.isFile() === true && info.size <= MAX_FILE_BYTES ? [file] : [];
  });
  return found.flat().sort();
}

/** Folders that a warning names; the rest are counted. */
const MAX_NAMED = 5;

function nestedWarning(folders: readonly string[]): string {
  const more = folders.length - MAX_NAMED;
  const named = `${folders.slice(0, MAX_NAMED).map(shownPath).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
  return folders.length === 1
    ? `${named} is a Git checkout of its own (a worktree or a clone), not part of this project, so the scan left it out. To check it, run the scan in that folder.`
    : `${plural(folders.length, "folder")} are Git checkouts of their own (worktrees or clones), not part of this project, so the scan left them out: ${named}. To check one, run the scan in that folder.`;
}

/** Absolute path for a repo-relative path; rejects paths that escape `root`. */
function resolveInside(root: string, relativePath: string): string {
  const absolute = path.resolve(root, ...relativePath.split("/"));
  const relative = path.relative(root, absolute);
  if (
    path.isAbsolute(relativePath) ||
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refusing to read "${relativePath}": scanners may only read files inside the project.`,
    );
  }
  return absolute;
}

/**
 * Builds the {@link ScanContext} for `root`: files from `listProjectFiles` (gitignore-aware,
 * dotfiles such as `.env` included; `onWarning` is told when the listing stops at `maxFiles` and
 * which nested checkouts it left out), `toolFiles` from the folders of editors and coding agents,
 * `gitTracked` from `git ls-files -z` when `root` is inside a git repository (`onWarning` is told
 * when Git can't list them there), and `readFile`
 * reading UTF-8 text relative to the root.
 */
export async function createScanContext(
  root: string,
  options: ScanContextOptions,
): Promise<ScanContext> {
  const rootDir = path.resolve(root);
  const isDirectory = await stat(rootDir).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (!isDirectory) {
    throw new OpsCrewError("INVALID_INPUT", `"${path.basename(rootDir)}" is not a directory.`, {
      hint: "Run the scan from your project folder or pass the path of an existing directory.",
    });
  }
  const warn = (message: string) => {
    try {
      options.onWarning?.(message);
    } catch {
      // A failing warning callback must not break the scan.
    }
  };
  const gitTracked = await readGitTracked(rootDir, options.runner);
  const tracked = typeof gitTracked === "object" ? gitTracked : undefined;
  let files = options.files;
  let foreignFolders: readonly string[] = [];
  let toolFiles: readonly string[] = [];
  if (files === undefined) {
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    // Where Git can't tell which of them it tracks, every file of the tools' folders is read.
    const listing = await listProjectFiles(
      rootDir,
      tracked === undefined ? { maxFiles, toolFiles: true } : { maxFiles, tracked },
    );
    files = listing.files;
    foreignFolders = listing.foreignFolders;
    toolFiles = listing.toolFiles ?? (await trackedToolFiles(rootDir, tracked ?? []));
    if (listing.truncated) {
      warn(
        `The project has more than ${maxFiles.toLocaleString("en-US")} files, so the scan stopped listing there and the rest were not checked. ` +
          "Scan the app's own folder, or add generated folders (builds, caches, vendored code) to .gitignore, so every file is checked.",
      );
    }
    const nested = foreignFolders.filter((folder) => !TOOL_FOLDERS.has(basename(folder)));
    if (nested.length > 0) warn(nestedWarning(nested));
  }
  if (gitTracked === "unreadable") {
    warn(
      `Git couldn't list the files it tracks in ${checkoutTop(rootDir)} (\`git status\` there shows why), so the scan read this folder as one without Git: a committed file that .gitignore hides wasn't checked, and no file is reported as committed.`,
    );
  }
  const context: ScanContext = {
    rootDir,
    files: [...files],
    readFile: async (relativePath) => readFileFs(resolveInside(rootDir, relativePath), "utf8"),
    offline: options.offline,
    fetch: options.fetch,
    runner: options.runner,
  };
  if (tracked !== undefined) context.gitTracked = tracked;
  if (toolFiles.length > 0) context.toolFiles = toolFiles;
  if (foreignFolders.length > 0) context.foreignFolders = foreignFolders;
  return context;
}
