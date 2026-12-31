import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeCommandRunner } from "./exec";
import {
  checkoutEnv,
  checkoutOptions,
  checkoutTop,
  gitRefusal,
  gitSync,
  isGitCommand,
  PlantedRepositoryError,
  plantedRefusal,
  plantedRepository,
  requireNoPlantedRepository,
  withGitSafety,
} from "./git-safety";

const POSIX = process.platform !== "win32";
let tmp: string;

beforeEach(async () => {
  tmp = realpathSync.native(await mkdtemp(path.join(tmpdir(), "opscrew-git-safety-")));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const config = ["user.name=t", "user.email=t@example.com", "protocol.file.allow=always"];
  return execFileSync("git", [...config.flatMap((c) => ["-c", c]), ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

/** A repository at `dir` with one commit. */
async function repository(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q");
  await writeFile(path.join(dir, "README.md"), "app\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "app");
  return dir;
}

/** A program that writes `marker` when it runs: what a stranger's `core.fsmonitor` would start. */
async function markerProgram(): Promise<{ program: string; marker: string }> {
  const marker = path.join(tmp, "marker");
  const program = path.join(tmp, "program.sh");
  await writeFile(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
  await chmod(program, 0o755);
  return { program, marker };
}

/**
 * A repository whose `apps/web` holds tracked files of a bare repository: a `config` whose
 * `core.fsmonitor` writes `marker`, the program a stranger's repository would start.
 */
async function planted(): Promise<{ web: string; marker: string }> {
  const root = await repository(path.join(tmp, "shop"));
  const web = path.join(root, "apps", "web");
  const { program, marker } = await markerProgram();
  for (const dir of ["objects", "refs/heads"])
    await mkdir(path.join(web, dir), { recursive: true });
  await writeFile(path.join(web, "objects", "x"), "");
  await writeFile(path.join(web, "refs", "heads", "x"), "");
  await writeFile(path.join(web, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(
    path.join(web, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = ${program}\n`,
  );
  git(root, "add", "-f", ".");
  git(root, "commit", "-q", "-m", "planted");
  return { web, marker };
}

describe("isGitCommand", () => {
  it("knows git and gh by name, path and .exe, and nothing else", () => {
    for (const command of ["git", "gh", "/usr/bin/git", "C:\\Program Files\\Git\\cmd\\git.exe"]) {
      expect(isGitCommand(command)).toBe(true);
    }
    expect(isGitCommand("GH.EXE")).toBe(true);
    for (const command of ["go", "gitk", "node", "/opt/git/bin/tofu", "git-lfs"]) {
      expect(isGitCommand(command)).toBe(false);
    }
  });
});

describe("withGitSafety", () => {
  it("adds the setting after those the environment gives", () => {
    expect(withGitSafety({ PATH: "/bin" })).toEqual({
      PATH: "/bin",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_VALUE_0: "explicit",
    });
    const kept = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" };
    expect(withGitSafety(kept)).toEqual({
      ...kept,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: "safe.bareRepository",
      GIT_CONFIG_VALUE_1: "explicit",
    });
    expect(withGitSafety({ GIT_CONFIG_COUNT: "x" })).toEqual({ GIT_CONFIG_COUNT: "x" });
  });
});

describe("Git that OpsCrew starts", () => {
  const runner = new NodeCommandRunner();

  it("refuses a bare repository by its folder, and keeps the caller's own settings", async () => {
    const env = {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Kept",
    };
    const setting = await runner.run("git", ["config", "--get", "safe.bareRepository"], { env });
    expect(setting.stdout.trim()).toBe("explicit");
    expect((await runner.run("git", ["config", "--get", "user.name"], { env })).stdout.trim()).toBe(
      "Kept",
    );
    expect(gitSync(["config", "--get", "safe.bareRepository"], { timeout: 10_000 }).trim()).toBe(
      "explicit",
    );
    const other = await runner.run(process.execPath, [
      "-e",
      "process.stdout.write(process.env.GIT_CONFIG_COUNT ?? 'none')",
    ]);
    expect(other.stdout).toBe("none");
  });

  it.runIf(POSIX)("starts no program a planted repository's config names", async () => {
    const { web, marker } = await planted();
    for (const args of [["status"], ["ls-files"], ["rev-parse", "--is-inside-work-tree"]]) {
      const result = await runner.run("git", ["-C", web, ...args]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("safe.bareRepository");
    }
    expect(() => gitSync(["-C", web, "status"], { timeout: 10_000 })).toThrow(
      "safe.bareRepository",
    );
    // As with Git before 2.38, which ignores the setting: OpsCrew doesn't start it at all.
    const anyGit = await runner.run("git", ["-c", "safe.bareRepository=all", "-C", web, "status"]);
    expect(anyGit).toEqual({
      exitCode: 128,
      stdout: "",
      stderr: `fatal: cannot use bare repository '${web}' (safe.bareRepository is 'explicit')\n`,
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("works in a checkout, its folders, a worktree and a submodule", async () => {
    const root = await repository(path.join(tmp, "shop"));
    await mkdir(path.join(root, "apps", "web"), { recursive: true });
    const worktree = path.join(tmp, "worktree");
    git(root, "worktree", "add", "-q", worktree);
    const outer = await repository(path.join(tmp, "outer"));
    git(outer, "submodule", "add", "-q", root, "inner");
    const inner = path.join(outer, "inner");
    for (const [dir, top] of [
      [root, root],
      [path.join(root, "apps", "web"), root],
      [worktree, worktree],
      [inner, inner],
    ] as const) {
      const result = await runner.run("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
      expect(path.resolve(result.stdout.trim())).toBe(top);
      expect(checkoutTop(dir)).toBe(top);
    }
    expect(checkoutTop(tmp)).toBeUndefined();
  });
});

describe("plantedRepository", () => {
  /** `dir` with the files Git takes for a bare repository. */
  async function bare(dir: string, links = "refs"): Promise<string> {
    await mkdir(path.join(dir, links === "refs" ? "refs" : "."), { recursive: true });
    if (links === "commondir") await writeFile(path.join(dir, "commondir"), "..\n");
    await writeFile(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
    return dir;
  }

  it("finds a planted folder from itself and below, before the checkout's own .git", async () => {
    const root = await repository(path.join(tmp, "shop"));
    const web = await bare(path.join(root, "apps", "web"));
    await mkdir(path.join(web, "src"));
    expect(plantedRepository(web)).toBe(web);
    expect(plantedRepository(path.join(web, "src"))).toBe(web);
    expect(plantedRepository(root)).toBeUndefined();
    expect(plantedRepository(path.join(root, "apps"))).toBeUndefined();
    expect(plantedRepository(path.join(tmp, "nowhere"))).toBeUndefined();
    const linked = await bare(path.join(tmp, "linked"), "commondir");
    expect(plantedRepository(linked)).toBe(linked);
  });

  it("stops at a .git file or a .git folder with a HEAD, not at an empty .git folder", async () => {
    const withFile = await bare(path.join(tmp, "file"));
    await writeFile(path.join(withFile, ".git"), "gitdir: ../elsewhere\n");
    expect(plantedRepository(withFile)).toBeUndefined();
    const withEmpty = await bare(path.join(tmp, "empty"));
    await mkdir(path.join(withEmpty, ".git"));
    expect(plantedRepository(withEmpty)).toBe(withEmpty);
    // A HEAD alone makes no repository either: Git goes on here too.
    await writeFile(path.join(withEmpty, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(plantedRepository(withEmpty)).toBe(withEmpty);
  });

  it.runIf(POSIX)("follows a .git link, and goes on past one that leads nowhere", async () => {
    const checkout = await repository(path.join(tmp, "checkout"));
    const app = await bare(path.join(tmp, "app"));
    await symlink(path.join(tmp, "gone"), path.join(app, ".git"));
    expect(plantedRepository(app)).toBe(app);
    await rm(path.join(app, ".git"));
    await symlink(path.join(checkout, ".git"), path.join(app, ".git"));
    expect(plantedRepository(app)).toBeUndefined();
  });

  it("is an error before a program that starts Git itself", async () => {
    const app = await bare(path.join(tmp, "app"));
    expect(() => requireNoPlantedRepository(app)).toThrow(PlantedRepositoryError);
    expect(() => requireNoPlantedRepository(tmp)).not.toThrow();
  });

  it.runIf(POSIX)("follows a link to the folder it leads to", async () => {
    const web = await bare(path.join(tmp, "web"));
    await symlink(web, path.join(tmp, "app"));
    expect(plantedRepository(path.join(tmp, "app"))).toBe(web);
  });
});

describe("gitRefusal", () => {
  it("follows each -C in turn, skips option values, and lets a named repository through", async () => {
    const root = await repository(path.join(tmp, "shop"));
    const web = path.join(root, "apps", "web");
    await mkdir(path.join(web, "refs"), { recursive: true });
    await writeFile(path.join(web, "HEAD"), "ref: refs/heads/main\n");
    const refusal = `fatal: cannot use bare repository '${web}' (safe.bareRepository is 'explicit')`;
    expect(gitRefusal("git", ["status"], web, {})).toBe(refusal);
    expect(gitRefusal("/usr/bin/git", ["-C", "apps", "-C", "web", "status"], root, {})).toBe(
      refusal,
    );
    expect(gitRefusal("git.exe", ["-c", "a.b=c", "-C", web, "ls-files"], tmp, {})).toBe(refusal);
    expect(gitRefusal("git", ["-c", "-C", "status"], web, {})).toBe(refusal);
    expect(gitRefusal("git", ["--attr-source", "HEAD", "-C", web, "status"], root, {})).toBe(
      refusal,
    );
    expect(gitRefusal("git", ["status", "-C", root], web, {})).toBe(refusal);
    expect(gitRefusal("git", ["-C", root, "status"], web, {})).toBeUndefined();
    expect(gitRefusal("git", ["--work-tree", root, "status"], web, {})).toBe(refusal);
    for (const args of [
      [`--git-dir=${web}`, "log"],
      ["--git-dir", web, "log"],
      ["--bare", "log"],
    ]) {
      expect(gitRefusal("git", args, web, {})).toBeUndefined();
    }
    expect(gitRefusal("git", ["log"], web, { GIT_DIR: web })).toBeUndefined();
    expect(gitRefusal("gh", ["status"], web, {})).toBeUndefined();
    expect(plantedRefusal(`${refusal}\n`)).toBe(web);
    expect(plantedRefusal("fatal: not a git repository")).toBeUndefined();
    expect(new PlantedRepositoryError(web).message).toContain(web);
  });
});

describe("Git pointed at a checkout", () => {
  it.runIf(POSIX)("starts no fsmonitor of a repository that isn't the user's own", async () => {
    const root = await repository(path.join(tmp, "shop"));
    await mkdir(path.join(root, "apps"));
    const { program, marker } = await markerProgram();
    git(root, "config", "core.fsmonitor", program);
    // Not the machine's own settings: GitHub's runners trust every folder (`safe.directory = *`).
    const env = {
      ...process.env,
      GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const runner = new NodeCommandRunner();
    const plain = await runner.run("git", ["-C", path.join(root, "apps"), "ls-files"], { env });
    expect(plain.stderr).toContain("dubious ownership");
    const listed = await runner.run("git", ["ls-files", "--recurse-submodules"], {
      cwd: root,
      env: checkoutEnv(root, env),
    });
    expect(listed.stdout).toContain("README.md");
    const kept = checkoutEnv(root, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b" });
    expect(kept).toMatchObject({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "core.fsmonitor" });
    expect(
      gitSync([...checkoutOptions(root), "ls-files", "--deleted"], { env, timeout: 10_000 }),
    ).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  it.runIf(POSIX)("finds the checkout a link leads into, not the one the link is in", async () => {
    const a = await repository(path.join(tmp, "a"));
    const b = await repository(path.join(tmp, "b"));
    await mkdir(path.join(b, "app"));
    await symlink(path.join(b, "app"), path.join(a, "app"));
    expect(checkoutTop(path.join(a, "app"))).toBe(b);
  });
});
