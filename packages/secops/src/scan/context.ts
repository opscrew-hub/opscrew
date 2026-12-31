import { readFile as readFileFs, stat } from "node:fs/promises";
import path from "node:path";
import type { CommandRunner, FetchLike, ScanContext } from "@opscrew/contracts";
import { checkoutEnv, checkoutTop, OpsCrewError } from "@opscrew/core";
import { listProjectFiles } from "@opscrew/detect";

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
 * dotfiles such as `.env` included; `onWarning` is told when the listing stops at `maxFiles`),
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
  let files = options.files;
  if (files === undefined) {
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const listing = await listProjectFiles(rootDir, { maxFiles });
    files = listing.files;
    if (listing.truncated) {
      try {
        options.onWarning?.(
          `The project has more than ${maxFiles.toLocaleString("en-US")} files, so the scan stopped listing there and the rest were not checked. ` +
            "Scan the app's own folder, or add generated folders (builds, caches, vendored code) to .gitignore, so every file is checked.",
        );
      } catch {
        // A failing warning callback must not break the scan.
      }
    }
  }
  const gitTracked = await readGitTracked(rootDir, options.runner);
  if (gitTracked === "unreadable") {
    try {
      options.onWarning?.(
        `Git couldn't list the files it tracks in ${checkoutTop(rootDir)} (\`git status\` there shows why), so the scan read this folder as one without Git: a committed file that .gitignore hides wasn't checked, and no file is reported as committed.`,
      );
    } catch {
      // A failing warning callback must not break the scan.
    }
  }
  const context: ScanContext = {
    rootDir,
    files: [...files],
    readFile: async (relativePath) => readFileFs(resolveInside(rootDir, relativePath), "utf8"),
    offline: options.offline,
    fetch: options.fetch,
    runner: options.runner,
  };
  if (typeof gitTracked === "object") context.gitTracked = gitTracked;
  return context;
}
