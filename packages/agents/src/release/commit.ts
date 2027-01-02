/**
 * The commit `opscrew release` releases, read from the repository on this computer and never from the
 * Git host's website (feature 123, FR-12303). Everything goes through a temporary repository that
 * sees the project's commits and nothing else of it: no Git setting, hook, replaced object or graft
 * of the project or the user can change what is shown, built or sent.
 */
import { rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GitClient,
  type GitTreeEntry,
  isolatedGitEnv,
  isSubmodule,
  plainGitEnv,
} from "@opscrew/connector-github";
import type { CommandResult } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { RELEASE_ATTRIBUTES } from "@opscrew/iac-templates";
import type { PhaseDeps } from "../context";
import { requireGitRepo } from "../shared";
import { beforeStopping } from "../shared/run-end";
import { harmless, shortCommit } from "./show";

type CommitDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">;

/** Room for the lists of a long history. */
const LIST_MAX_BYTES = 256 * 1024 * 1024;
const LONG_MS = 60 * 60_000;

/** One commit as the approval shows it. */
export interface CommitLine {
  commit: string;
  author: string;
  /** The author's date, `2027-01-02`. */
  date: string;
  subject: string;
}

/** A file that differs between two commits: `A`, `M`, `D` or another of Git's letters. */
export interface FileChange {
  status: string;
  path: string;
}

/** The project's commits, read through a temporary repository. */
export interface Commits {
  /** A folder for this release's own files, removed after it. */
  temp: string;
  /** `sha1` or `sha256`, for the repository on the server. */
  objectFormat: "sha1" | "sha256";
  /** The commit `name` is (a branch, a tag, an id or its start); `undefined` when it isn't here. */
  resolve(name: string): Promise<string | undefined>;
  line(commit: string): Promise<CommitLine>;
  /** The commits of `to` that `from` doesn't have, newest first. */
  between(from: string, to: string): Promise<CommitLine[]>;
  changes(from: string, to: string): Promise<FileChange[]>;
  /** Whether the local branch `branch` has `commit`; `undefined` without such a branch. */
  onBranch(commit: string, branch: string): Promise<boolean | undefined>;
  files(commit: string): Promise<GitTreeEntry[]>;
  /** What a build of `commit` lacks: these folders are empty, and these files only name a file. */
  missing(commit: string): Promise<{ submodules: string[]; lfs: string[] }>;
  /** The text of each of `entries`, by path. */
  texts(entries: readonly GitTreeEntry[]): Promise<Map<string, string>>;
  /** Writes the commit's files into `folder`, as a checkout of the Git host has them. */
  writeFiles(commit: string, folder: string): Promise<void>;
  /** Sends `commit` to `ref` of the repository at `url`, with `ssh` as Git's way there. */
  push(commit: string, url: string, ref: string, by: PushBy): Promise<void>;
}

/** How a push gets to the server, and what the server runs to take it. */
export interface PushBy {
  ssh: readonly string[];
  receive: string;
}

/** A word for the POSIX shell Git runs `GIT_SSH_COMMAND` with, also on Windows. */
const shellWord = (word: string) => `'${word.replace(/'/g, "'\\''")}'`;

/** The start of a release's temporary folder, which its process' id follows. */
const TEMP_PREFIX = "opscrew-release-";

/** True while a process with this id runs, also another user's. */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes the folders in `dir` of releases whose process ended without removing its own. */
export async function sweepReleases(dir: string, isRunning = runs): Promise<void> {
  for (const name of await readdir(dir).catch(() => [])) {
    const pid = name.startsWith(TEMP_PREFIX)
      ? /^(\d+)-/.exec(name.slice(TEMP_PREFIX.length))?.[1]
      : undefined;
    if (pid === undefined || isRunning(Number(pid))) continue;
    // Another user's stays, and so does one that another release removes right now.
    await rm(join(dir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The line an LFS pointer starts with (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md). */
const LFS_POINTER = "^version https://git-lfs\\.github\\.com/spec/v1$";

/**
 * Runs `use` with the project's {@link Commits}, then removes the temporary repository, also when
 * Ctrl-C ends the release. A killed one's is removed by the next release.
 */
export async function withCommits<T>(
  deps: CommitDeps,
  use: (commits: Commits) => Promise<T>,
  o: { tempDir?: string } = {},
): Promise<T> {
  await requireGitRepo(deps);
  const { root } = deps.paths;
  const client = (env: Record<string, string | undefined>) =>
    new GitClient({ cwd: root, runner: deps.runner, redactor: deps.redactor, env });
  const project = client({ ...plainGitEnv(deps.env), GIT_NO_REPLACE_OBJECTS: "1" });
  if ((await project.pathInRepo()) !== "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This folder is part of a larger Git repository, and a release takes the files of a whole one. Nothing was changed.",
      { hint: "Run the command in the repository's top folder." },
    );
  }
  const tempDir = o.tempDir ?? tmpdir();
  await sweepReleases(tempDir);
  const temp = await mkdtemp(join(tempDir, `${TEMP_PREFIX}${process.pid}-`));
  const stop = beforeStopping(() => {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A build that still ends may hold a file: the next release removes the folder.
    }
  });
  try {
    const gitDir = join(temp, "repo.git");
    const settings = join(temp, "gitconfig");
    await writeFile(settings, "");
    const objectFormat = (await project.objectFormat()) === "sha256" ? "sha256" : "sha1";
    const isolatedEnv = (workTree: string) => ({
      ...isolatedGitEnv(deps.env, { gitDir, workTree, objects }),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: settings,
      GIT_TERMINAL_PROMPT: "0",
    });
    const objects = await project.gitPath("objects");
    const isolated = client(isolatedEnv(root));
    await isolated.initIsolated(objectFormat);
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "attributes"), `${RELEASE_ATTRIBUTES}\n`);
    // Without it, Git misses the parents a shallow clone doesn't have.
    const shallow = await project.gitPath("shallow");
    if ((await readTextIfExists(shallow)) !== undefined) {
      await copyFile(shallow, join(gitDir, "shallow"));
    }

    const git = async (
      args: readonly string[],
      o: { workTree?: string; env?: Record<string, string>; also?: number } = {},
    ): Promise<CommandResult> => {
      const workTree = o.workTree ?? root;
      const result = await deps.runner.run("git", ["-C", workTree, ...args], {
        env: { ...isolatedEnv(workTree), ...o.env },
        timeoutMs: LONG_MS,
        maxOutputBytes: LIST_MAX_BYTES,
      });
      if (result.exitCode !== 0 && result.exitCode !== o.also) {
        const detail = deps.redactor.redact(result.stderr).trim().split(/\r?\n/).slice(-3);
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `Git could not read or send the commit: ${detail.map((line) => harmless(line)).join(" ") || `exit code ${result.exitCode}`}`,
          {
            hint: "If part of the history isn't on this computer, get it with `git fetch --refetch origin`, then try again.",
          },
        );
      }
      return result;
    };
    const lines = async (range: string, ...more: string[]): Promise<CommitLine[]> => {
      const format = ["%H", "%an", "%ad", "%s"].join("%x00");
      const { stdout } = await git([
        ...["log", "-z", "--no-show-signature", "--no-color", "--no-decorate", "--date=short"],
        ...[`--format=${format}`, ...more, range, "--"],
      ]);
      const parts = stdout.replace(/\0$/, "").split("\0");
      const found: CommitLine[] = [];
      for (let i = 0; i + 3 < parts.length; i += 4) {
        const [commit = "", author = "", date = "", subject = ""] = parts.slice(i, i + 4);
        found.push({ commit, author, date, subject });
      }
      return found;
    };

    return await use({
      temp,
      objectFormat,
      resolve: async (name) => {
        const result = await deps.runner.run(
          "git",
          ["-C", root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`],
          { env: { ...plainGitEnv(deps.env), GIT_NO_REPLACE_OBJECTS: "1" }, timeoutMs: 60_000 },
        );
        const commit = result.stdout.trim();
        return result.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
      },
      line: async (commit) => {
        const [line] = await lines(commit, "-1");
        if (line === undefined) {
          throw new OpsCrewError("COMMAND_FAILED", `Git could not read ${shortCommit(commit)}.`);
        }
        return line;
      },
      between: (from, to) => lines(`${from}..${to}`),
      changes: async (from, to) => {
        const { stdout } = await git([
          ...["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-color"],
          ...[from, to, "--"],
        ]);
        const parts = stdout.replace(/\0$/, "").split("\0");
        const changes: FileChange[] = [];
        for (let i = 0; i + 1 < parts.length; i += 2) {
          changes.push({ status: parts[i] as string, path: parts[i + 1] as string });
        }
        return changes;
      },
      onBranch: async (commit, branch) =>
        (await project.branchExists(branch))
          ? project.isAncestor(commit, `refs/heads/${branch}`)
          : undefined,
      files: (commit) => isolated.treeFiles(commit),
      missing: async (commit) => {
        const submodules = (await isolated.treeFiles(commit)).filter(isSubmodule);
        // Git grep's exit code 1: no file has it.
        const found = await git(["grep", "-l", "-z", "-e", LFS_POINTER, commit, "--"], { also: 1 });
        const lfs = found.stdout.split("\0").filter((name) => name !== "");
        return {
          submodules: submodules.map(({ path }) => path),
          lfs: lfs.map((name) => name.slice(commit.length + 1)),
        };
      },
      texts: async (entries) => {
        const bySha = await isolated.objectTexts(
          await isolated.objectSizes([...new Set(entries.map((entry) => entry.sha))]),
        );
        return new Map(entries.map((entry) => [entry.path, bySha.get(entry.sha) ?? ""]));
      },
      writeFiles: async (commit, folder) => {
        await mkdir(folder, { recursive: true });
        // The line ends of a checkout on Linux, and Windows' long paths.
        const config = ["core.autocrlf=false", "core.eol=lf", "core.longpaths=true"];
        const as = config.flatMap((setting) => ["-c", setting]);
        await git([...as, "read-tree", commit], { workTree: folder });
        await git([...as, "checkout-index", "--all", "--force"], { workTree: folder });
      },
      push: async (commit, url, ref, { ssh, receive }) => {
        await git(
          [
            ...["push", "--quiet", "--force", "--no-verify", "--no-follow-tags", "--no-signed"],
            ...["--recurse-submodules=no", `--receive-pack=${receive}`, url, `${commit}:${ref}`],
          ],
          {
            env: {
              GIT_ALLOW_PROTOCOL: "ssh",
              GIT_SSH_COMMAND: ["ssh", ...ssh].map(shellWord).join(" "),
              GIT_SSH_VARIANT: "ssh",
            },
          },
        );
      },
    });
  } finally {
    stop();
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
