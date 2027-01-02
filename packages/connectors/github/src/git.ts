import { randomUUID } from "node:crypto";
import { delimiter, join } from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { OpsCrewError, PlantedRepositoryError, plantedRefusal, Redactor } from "@opscrew/core";

export interface GitStatusEntry {
  /** Two-letter porcelain status, e.g. ` M`, `??`, `A `. */
  code: string;
  path: string;
}

export interface GitClientOptions {
  cwd: string;
  runner: CommandRunner;
  env?: Record<string, string | undefined>;
  git?: string;
  redactor?: Redactor;
}

/** `owner`/`repo` from a GitHub remote URL (https, ssh or scp-like), if it is a GitHub URL. */
export function parseGitHubRepo(url: string): { owner: string; repo: string } | undefined {
  const match = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!match) return undefined;
  return { owner: match[1] as string, repo: match[2] as string };
}

/** One file of a commit or tree. */
export interface GitTreeEntry {
  /** `100644`, `100755`, `120000` (a symbolic link) or `160000` (a submodule). */
  mode: string;
  /** The blob's id, or the submodule's commit. */
  sha: string;
  path: string;
}

/** A file one commit added or changed. */
export interface GitChange extends GitTreeEntry {
  commit: string;
}

const SUBMODULE_MODE = "160000";
/** Room for the file lists of a long history; a list cut off at it is refused, never used. */
const LIST_MAX_BYTES = 256 * 1024 * 1024;
const PUSH_TIMEOUT_MS = 60 * 60_000;
const READ_TIMEOUT_MS = 15 * 60_000;

/** Inherited `GIT_*` variables that say where Git and its certificates are; the rest is dropped. */
const KEPT_GIT_VARIABLES = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_EXEC_PATH",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

/**
 * `env` without the variables that point Git at another repository, add configuration, trace its
 * requests or ask for passwords, so a command acts on the folder it is given and nothing else.
 */
export function plainGitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      const upper = name.toUpperCase();
      if (upper === "SSH_ASKPASS") return false;
      return !upper.startsWith("GIT_") || KEPT_GIT_VARIABLES.has(upper);
    }),
  );
}

/**
 * {@link plainGitEnv} for the empty repository `gitDir`, which reads the project's commits from
 * `objects` (another repository's object folder) and its files from `workTree`. The project's own
 * Git configuration, hooks, replaced objects and grafts don't apply there, so what is checked
 * through it is what a push from it sends.
 */
export function isolatedGitEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { gitDir: string; workTree: string; objects?: string },
): Record<string, string | undefined> {
  const { gitDir, workTree, objects } = options;
  return {
    ...plainGitEnv(env),
    GIT_DIR: gitDir,
    GIT_WORK_TREE: workTree,
    GIT_NO_REPLACE_OBJECTS: "1",
    ...(objects === undefined
      ? {}
      : {
          GIT_ALTERNATE_OBJECT_DIRECTORIES:
            objects.includes(delimiter) || objects.startsWith('"')
              ? `"${objects.replace(/["\\]/g, "\\$&")}"`
              : objects,
        }),
  };
}

/** The Basic authorization value for a Git host that takes a token as the password. */
export function gitBasicAuth(token: string): string {
  // GitHub, GitLab, Forgejo and Gitea read only the password; the user name must not be empty.
  return Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
}

/**
 * Adds to `env` (an {@link isolatedGitEnv}) what one command needs to reach the repository at the
 * `https` address `url` with `token` (feature 102, D3 and D12; needs Git 2.31). The token goes only
 * in the environment, as a header Git sends to that address alone. Redirects, hooks, credential
 * helpers, password prompts and the user's address rewrites are off. Register the token and
 * {@link gitBasicAuth} with the redactor first.
 */
export function authorizedGitEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { url: string; token: string; gitDir: string },
): Record<string, string | undefined> {
  const { url, token, gitDir } = options;
  // Named by the full address: Git prefers the longest match, so no setting of the user's wins.
  const config: [string, string][] = [
    ["core.hooksPath", join(gitDir, "no-hooks")],
    ["core.askPass", ""],
    ["credential.helper", ""],
    [`credential.${url}.helper`, ""],
    [`url.${url}.insteadOf`, url],
    [`url.${url}.pushInsteadOf`, url],
    [`http.${url}.followRedirects`, "false"],
    [`http.${url}.sslVerify`, "true"],
    // The empty value drops headers set elsewhere for this address.
    [`http.${url}.extraHeader`, ""],
    [`http.${url}.extraHeader`, `Authorization: Basic ${gitBasicAuth(token)}`],
  ];
  return {
    ...env,
    GIT_ALLOW_PROTOCOL: "https",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  };
}

/** The parts of a `-z` list; refuses one that was cut off, which would hide files. */
function nulParts(out: string): string[] {
  if (out === "") return [];
  if (!out.endsWith("\0")) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "This repository's list of files is too long for OpsCrew to read in full.",
      { hint: "Use a repository with a shorter history or fewer files." },
    );
  }
  return out.slice(0, -1).split("\0");
}

/** Git operations through the injected command runner (`git -C <cwd> …`, never interactive). */
export class GitClient {
  readonly cwd: string;
  readonly #runner: CommandRunner;
  readonly #env: Record<string, string | undefined>;
  readonly #git: string;
  readonly #redactor: Redactor;

  constructor(options: GitClientOptions) {
    this.cwd = options.cwd;
    this.#runner = options.runner;
    this.#env = {
      ...(options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    };
    this.#git = options.git ?? "git";
    this.#redactor = options.redactor ?? new Redactor();
  }

  async #run(
    args: string[],
    allowFailure = false,
    options: Pick<CommandOptions, "input" | "timeoutMs" | "maxOutputBytes"> = {},
  ): Promise<CommandResult> {
    const result = await this.#runner.run(this.#git, ["-C", this.cwd, ...args], {
      env: this.#env,
      timeoutMs: 120_000,
      ...options,
    });
    // Whatever the call allows: Git refused a folder that looks like a repository of its own.
    const planted = result.exitCode === 0 ? undefined : plantedRefusal(result.stderr);
    if (planted !== undefined) throw new PlantedRepositoryError(planted);
    if (result.exitCode !== 0 && !allowFailure) {
      // Redacted before the last lines are taken, so no part of a secret is left.
      const detail = this.#redactor
        .redact(result.stderr || result.stdout)
        .trim()
        .split(/\r?\n/)
        .slice(-3)
        .join(" ");
      if (/Please tell me who you are|empty ident/i.test(result.stderr)) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          "git does not know who you are, so it cannot commit.",
          {
            hint: 'Run `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`.',
          },
        );
      }
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `git ${args[0]} failed: ${detail || `exit code ${result.exitCode}`}`,
      );
    }
    return result;
  }

  /**
   * True in a Git checkout. Throws `PlantedRepositoryError` when Git refuses the folder, which holds
   * files that look like a repository of its own: no `git init` should follow.
   */
  async isRepo(): Promise<boolean> {
    try {
      const result = await this.#run(["rev-parse", "--is-inside-work-tree"], true);
      return result.exitCode === 0 && result.stdout.trim() === "true";
    } catch (error) {
      if (error instanceof PlantedRepositoryError) throw error;
      return false;
    }
  }

  /** Current branch name, or `HEAD` when detached. */
  async currentBranch(): Promise<string> {
    return (await this.#run(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  }

  async headSha(): Promise<string> {
    return (await this.#run(["rev-parse", "HEAD"])).stdout.trim();
  }

  /** Working-tree status (porcelain v1, NUL-separated, renames reported with the new path). */
  async status(): Promise<GitStatusEntry[]> {
    const out = (await this.#run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .stdout;
    const parts = out.split("\0").filter((p) => p.length > 0);
    const entries: GitStatusEntry[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      const code = part.slice(0, 2);
      entries.push({ code, path: part.slice(3) });
      if (code.startsWith("R") || code.startsWith("C")) i++; // skip the original path of a rename/copy
    }
    return entries;
  }

  /** True when nothing outside the ignored path prefixes is modified or untracked. */
  async isClean(options: { ignore?: string[] } = {}): Promise<boolean> {
    const ignore = (options.ignore ?? []).map((p) => p.replace(/\/?$/, "/"));
    const entries = await this.status();
    return entries.every((e) =>
      ignore.some((prefix) => e.path === prefix.slice(0, -1) || e.path.startsWith(prefix)),
    );
  }

  async branchExists(name: string): Promise<boolean> {
    return (
      (await this.#run(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], true))
        .exitCode === 0
    );
  }

  async createBranch(name: string): Promise<void> {
    await this.#run(["checkout", "-b", name]);
  }

  async checkout(name: string): Promise<void> {
    await this.#run(["checkout", name]);
  }

  /** Switches to local branch `name` begun anew at HEAD, for one whose commits HEAD has: a merged one. */
  async restartBranch(name: string): Promise<void> {
    await this.#run(["checkout", "-B", name]);
  }

  /** Renames local branch `from` to `to` (refuses when `to` exists; never forced). */
  async renameBranch(from: string, to: string): Promise<void> {
    await this.#run(["branch", "-m", "--", from, to]);
  }

  /** Subject line of commit `ref` (default `HEAD`). */
  async commitSubject(ref = "HEAD"): Promise<string> {
    return (await this.#run(["log", "-1", "--format=%s", ref, "--"])).stdout.trim();
  }

  /**
   * Stages exactly `paths`: files OpsCrew wrote or removed, never a folder or a wildcard. They are
   * added even when the app's `.gitignore` ignores them (`*.pem` would drop OpsCrew's public
   * `pull.pem`); no other ignored file is.
   */
  async add(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.#run(["add", "-f", "--", ...paths]);
  }

  /**
   * Commits the staged changes and returns the new commit sha. With `only`, the commit holds just
   * those paths (`git commit --only`); every other staged change stays staged, uncommitted.
   */
  async commit(message: string, only?: readonly string[]): Promise<string> {
    await this.#run(["commit", "-m", message, ...(only ? ["--only", "--", ...only] : [])]);
    return this.headSha();
  }

  /** True when the index differs from HEAD in any of `paths`. */
  async hasStagedChanges(paths: readonly string[]): Promise<boolean> {
    return (await this.#run(["diff", "--cached", "--quiet", "--", ...paths], true)).exitCode !== 0;
  }

  async push(
    branch: string,
    options: { setUpstream?: boolean; remote?: string } = {},
  ): Promise<void> {
    await this.#run([
      "push",
      ...(options.setUpstream ? ["-u"] : []),
      options.remote ?? "origin",
      branch,
    ]);
  }

  /**
   * Commit sha of `branch` where `push` would send it (the remote's push URL), or undefined when
   * the remote has no such branch. Reaches the remote; throws `COMMAND_FAILED` when it cannot.
   */
  async remoteBranchSha(branch: string, remote = "origin"): Promise<string | undefined> {
    const url = (await this.#run(["remote", "get-url", "--push", remote])).stdout.trim();
    // A URL that looks like an option is never passed as one; the remote name is used instead.
    const target = url === "" || url.startsWith("-") ? remote : url;
    const ref = `refs/heads/${branch}`;
    const out = (await this.#run(["ls-remote", "--heads", target, ref])).stdout;
    for (const line of out.split(/\r?\n/)) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && sha !== undefined && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
    }
    return undefined;
  }

  /**
   * Every branch on `remote` whose name starts with `prefix`, with its commit sha, in one
   * `ls-remote` call. Reaches the remote; throws `COMMAND_FAILED` when it cannot.
   */
  async remoteBranchesWithPrefix(
    prefix: string,
    remote = "origin",
  ): Promise<Array<{ branch: string; sha: string }>> {
    const url = (await this.#run(["remote", "get-url", "--push", remote])).stdout.trim();
    const target = url === "" || url.startsWith("-") ? remote : url;
    const refPrefix = `refs/heads/${prefix}`;
    const out = (await this.#run(["ls-remote", "--heads", target, `${refPrefix}*`])).stdout;
    const found: Array<{ branch: string; sha: string }> = [];
    for (const line of out.split(/\r?\n/)) {
      const [sha, name] = line.trim().split(/\s+/);
      if (
        name !== undefined &&
        name.startsWith(refPrefix) &&
        sha !== undefined &&
        /^[0-9a-f]{40,64}$/.test(sha)
      ) {
        found.push({ branch: name.slice("refs/heads/".length), sha });
      }
    }
    return found;
  }

  /** True when commit `ancestor` is in the history of `ref` (false when either is unknown here). */
  async isAncestor(ancestor: string, ref: string): Promise<boolean> {
    return (await this.#run(["merge-base", "--is-ancestor", ancestor, ref], true)).exitCode === 0;
  }

  /** `git diff --stat` against HEAD including staged changes. */
  async diffStat(): Promise<string> {
    return (await this.#run(["diff", "--stat", "HEAD"], true)).stdout.trim();
  }

  async remoteUrl(name = "origin"): Promise<string | undefined> {
    const result = await this.#run(["remote", "get-url", name], true);
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  }

  /** The remote's default branch (`origin/HEAD`), falling back to `main`. */
  async defaultBranch(): Promise<string> {
    const result = await this.#run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], true);
    const ref = result.stdout.trim();
    return result.exitCode === 0 && ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : "main";
  }

  // What publishing needs (feature 102).

  /** Git's version as `[major, minor]`; undefined when its answer has none. */
  async version(): Promise<[number, number] | undefined> {
    const match = /(\d+)\.(\d+)/.exec((await this.#run(["version"])).stdout);
    return match ? [Number(match[1]), Number(match[2])] : undefined;
  }

  /** The folder's path inside its repository, empty at the repository's top. */
  async pathInRepo(): Promise<string> {
    return (await this.#run(["rev-parse", "--show-prefix"])).stdout.trim();
  }

  /** The branch HEAD names, also before its first commit; undefined when HEAD is detached. */
  async headBranch(): Promise<string | undefined> {
    const result = await this.#run(["symbolic-ref", "--quiet", "--short", "HEAD"], true);
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  }

  /** The commit HEAD is at; undefined before the first one. */
  async headCommit(): Promise<string | undefined> {
    const result = await this.#run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], true);
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  }

  /** True when the clone holds only the newest part of its history. */
  async isShallow(): Promise<boolean> {
    return (await this.#run(["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
  }

  /** Absolute path of `name` in the repository's Git folder, such as `objects`. */
  async gitPath(name: string): Promise<string> {
    const args = ["rev-parse", "--path-format=absolute", "--git-path", name];
    return (await this.#run(args)).stdout.replace(/\r?\n$/, "");
  }

  /** `sha1` or `sha256`: how the repository names its objects. */
  async objectFormat(): Promise<string> {
    return (await this.#run(["rev-parse", "--show-object-format"])).stdout.trim();
  }

  /** Makes the folder a repository whose first branch is `branch`. */
  async init(branch: string): Promise<void> {
    await this.#run(["init", "--quiet", `--initial-branch=${branch}`]);
  }

  /** Makes `GIT_DIR` an empty repository without the user's template (its hooks). */
  async initIsolated(objectFormat: string): Promise<void> {
    await this.#run(["init", "--quiet", "--template=", `--object-format=${objectFormat}`]);
  }

  /** Stops plainly when Git doesn't know the name and address to put on a commit. */
  async requireIdentity(): Promise<void> {
    for (const who of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) await this.#run(["var", who]);
  }

  /**
   * Every file in the folder that Git neither tracks nor ignores; a folder that is a repository of
   * its own is one entry ending in `/`. `excludeFrom` names a further file of ignore rules.
   */
  async untrackedFiles(excludeFrom?: string): Promise<string[]> {
    const args = ["ls-files", "-z", "--others", "--exclude-standard"];
    if (excludeFrom !== undefined) args.push(`--exclude-from=${excludeFrom}`);
    return nulParts((await this.#run(args, false, { maxOutputBytes: LIST_MAX_BYTES })).stdout);
  }

  /** Those of `paths` the ignore rules match, tracked or not. */
  async ignoredAmong(paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const result = await this.#run(["check-ignore", "--no-index", "--stdin", "-z"], true, {
      // `./` keeps a name that starts with `:` from being read as a pattern.
      input: paths.map((path) => `./${path}\0`).join(""),
      maxOutputBytes: LIST_MAX_BYTES,
    });
    // 1: none is ignored.
    if (result.exitCode > 1) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `git check-ignore failed: ${this.#redactor.redact(result.stderr.trim())}`,
      );
    }
    return nulParts(result.stdout).map((path) => path.slice(2));
  }

  /** Those of `paths` that `.gitattributes` gives a filter driver, such as `lfs`, with its name. */
  async filteredAmong(paths: readonly string[]): Promise<{ path: string; filter: string }[]> {
    if (paths.length === 0) return [];
    const { stdout } = await this.#run(["check-attr", "--stdin", "-z", "filter"], false, {
      input: paths.map((path) => `${path}\0`).join(""),
      maxOutputBytes: LIST_MAX_BYTES,
    });
    // Each file is three parts: its path, `filter` and the value.
    const parts = nulParts(stdout);
    const found: { path: string; filter: string }[] = [];
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const [path = "", , filter = ""] = parts.slice(i, i + 3);
      if (!["unspecified", "unset", "set"].includes(filter)) found.push({ path, filter });
    }
    return found;
  }

  /** Makes the index hold exactly `paths` as they are on disk; returns the resulting tree's id. */
  async treeOf(paths: readonly string[]): Promise<string> {
    await this.#run(["read-tree", "--empty"]);
    await this.#run(
      ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"],
      false,
      {
        input: paths.map((path) => `${path}\0`).join(""),
        timeoutMs: READ_TIMEOUT_MS,
      },
    );
    return (await this.#run(["write-tree"])).stdout.trim();
  }

  /**
   * Makes `tree` the first commit of `branch`, which must have none; returns the commit. No hook
   * runs, so the commit holds exactly that tree.
   */
  async commitFirst(branch: string, tree: string, message: string): Promise<string> {
    const commit = (await this.#run(["commit-tree", tree, "-m", message])).stdout.trim();
    await this.#run(["update-ref", `refs/heads/${branch}`, commit, "0".repeat(commit.length)]);
    return commit;
  }

  /** Every file of the commit or tree `ref`. */
  async treeFiles(ref: string): Promise<GitTreeEntry[]> {
    const { stdout } = await this.#run(["ls-tree", "-r", "-z", "--full-tree", ref], false, {
      maxOutputBytes: LIST_MAX_BYTES,
    });
    return nulParts(stdout).map((line) => {
      const tab = line.indexOf("\t");
      const [mode = "", , sha = ""] = line.slice(0, tab).split(" ");
      return { mode, sha, path: line.slice(tab + 1) };
    });
  }

  /** The commits of `ref` that `without` doesn't have (all of them without it), oldest first. */
  async commitsOf(ref: string, without?: string): Promise<string[]> {
    const { stdout } = await this.#run(
      ["rev-list", "--topo-order", "--reverse", ref, ...(without ? ["--not", without] : [])],
      false,
      { maxOutputBytes: LIST_MAX_BYTES },
    );
    return stdout.split(/\r?\n/).filter((line) => line !== "");
  }

  /** Every file each of `commits` added or changed, against each of its parents. */
  async changesIn(commits: readonly string[]): Promise<GitChange[]> {
    const { stdout } = await this.#run(
      ["diff-tree", "--stdin", "-r", "-m", "--root", "--no-renames", "--raw", "-z"],
      false,
      {
        input: commits.map((commit) => `${commit}\n`).join(""),
        timeoutMs: READ_TIMEOUT_MS,
        maxOutputBytes: LIST_MAX_BYTES,
      },
    );
    const parts = nulParts(stdout);
    const changes: GitChange[] = [];
    let commit = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      if (!part.startsWith(":")) {
        commit = part;
        continue;
      }
      // `:<old mode> <new mode> <old id> <new id> <status>`, then the path.
      const [, mode = "", , sha = "", status] = part.split(" ");
      const path = parts[++i] ?? "";
      if (status !== "D") changes.push({ commit, mode, sha, path });
    }
    return changes;
  }

  /** The size in bytes of each object of `shas`; stops when one isn't on this computer. */
  async objectSizes(shas: readonly string[]): Promise<Map<string, number>> {
    const { stdout } = await this.#run(
      ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
      false,
      {
        input: shas.map((sha) => `${sha}\n`).join(""),
        timeoutMs: READ_TIMEOUT_MS,
        maxOutputBytes: LIST_MAX_BYTES,
      },
    );
    const sizes = new Map<string, number>();
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^([0-9a-f]{40,64}) (\d+)$/.exec(line);
      if (match) sizes.set(match[1] as string, Number(match[2]));
    }
    if (shas.some((sha) => !sizes.has(sha))) throw incompleteHistory();
    return sizes;
  }

  /** The text of each object of `sizes` ({@link objectSizes}). */
  async objectTexts(sizes: ReadonlyMap<string, number>): Promise<Map<string, string>> {
    // Each text starts after a mark no file can hold, since it is made for this one call.
    const mark = `${randomUUID()} `;
    const total = [...sizes.values()].reduce((sum, size) => sum + size + 200, 0);
    const { stdout } = await this.#run(["cat-file", `--batch=${mark}%(objectname)`], false, {
      input: [...sizes.keys()].map((sha) => `${sha}\n`).join(""),
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: total,
    });
    const texts = new Map<string, string>();
    for (const part of stdout.split(mark).slice(1)) {
      const end = part.indexOf("\n");
      texts.set(part.slice(0, end), part.slice(end + 1, -1));
    }
    if ([...sizes.keys()].some((sha) => !texts.has(sha))) throw incompleteHistory();
    return texts;
  }

  /** Every ref of the repository at `url` and its commit or tag; empty for an empty repository. */
  async refsAt(url: string): Promise<Map<string, string>> {
    const refs = new Map<string, string>();
    for (const line of (await this.#run(["ls-remote", url])).stdout.split(/\r?\n/)) {
      const [sha, ref] = line.split("\t");
      if (ref !== undefined && sha !== undefined && /^[0-9a-f]{40,64}$/.test(sha)) {
        refs.set(ref, sha);
      }
    }
    return refs;
  }

  /** Pushes exactly `commit` to `branch` of the repository at `url`: no tags, never forced. */
  async pushCommit(url: string, commit: string, branch: string): Promise<void> {
    await this.#run(
      [
        "push",
        "--no-verify",
        "--no-follow-tags",
        "--no-signed",
        "--recurse-submodules=no",
        url,
        `${commit}:refs/heads/${branch}`,
      ],
      false,
      { timeoutMs: PUSH_TIMEOUT_MS },
    );
  }

  /** Adds the remote `name`; fails when there is one already. */
  async addRemote(name: string, url: string): Promise<void> {
    await this.#run(["remote", "add", name, url]);
  }
}

function incompleteHistory(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Part of this repository's history isn't on this computer, so OpsCrew can't read it.",
    { hint: "Get the full history with `git fetch --refetch origin`, then try again." },
  );
}

/** True for a submodule, whose files are in another repository. */
export function isSubmodule(entry: Pick<GitTreeEntry, "mode">): boolean {
  return entry.mode === SUBMODULE_MODE;
}
