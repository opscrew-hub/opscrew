import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScanContext } from "./context";
import { failingRunner, gitIn, gitRunner, isolatedGit, noFetch } from "./test-utils";

const GIT = findExecutable("git");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opscrew-context-"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(root, "README.md"), "# hello\n");
  await writeFile(path.join(root, ".env"), "PORT=3000\n");
  await writeFile(path.join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(path.join(root, "ignored.txt"), "x\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("createScanContext", () => {
  it("lists gitignore-aware files including dotfiles", async () => {
    const context = await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: failingRunner,
    });
    expect(context.rootDir).toBe(path.resolve(root));
    expect(context.files).toEqual([".env", ".gitignore", "README.md", "src/a.ts"]);
    expect(context.offline).toBe(true);
    expect(context.gitTracked).toBeUndefined();
  });

  it("respects maxFiles", async () => {
    const context = await createScanContext(root, {
      offline: false,
      fetch: noFetch,
      runner: failingRunner,
      maxFiles: 2,
    });
    expect(context.files).toHaveLength(2);
    expect(context.offline).toBe(false);
  });

  it("reads git-tracked files with git ls-files -z when .git exists", async () => {
    await mkdir(path.join(root, ".git"));
    const runner = gitRunner(["src/a.ts", "README.md", "ignored.txt"]);
    const context = await createScanContext(root, { offline: true, fetch: noFetch, runner });
    expect(runner.calls).toEqual([
      { command: "git", args: ["ls-files", "-z", "--recurse-submodules"], cwd: path.resolve(root) },
    ]);
    expect([...(context.gitTracked ?? [])].sort()).toEqual([
      "README.md",
      "ignored.txt",
      "src/a.ts",
    ]);
  });

  it("asks git from a subfolder of a repository, so it sees what is tracked there", async () => {
    await mkdir(path.join(root, ".git"));
    const sub = path.join(root, "src");
    // `git ls-files` run in a subfolder lists paths relative to that folder.
    const runner = gitRunner(["a.ts"]);
    const context = await createScanContext(sub, { offline: true, fetch: noFetch, runner });
    expect(runner.calls).toEqual([
      { command: "git", args: ["ls-files", "-z", "--recurse-submodules"], cwd: path.resolve(sub) },
    ]);
    expect([...(context.gitTracked ?? [])]).toEqual(["a.ts"]);
  });

  it("does not run git when neither the folder nor a parent has a .git entry", async () => {
    const runner = gitRunner(["src/a.ts"]);
    const context = await createScanContext(root, { offline: true, fetch: noFetch, runner });
    expect(runner.calls).toEqual([]);
    expect(context.gitTracked).toBeUndefined();
  });

  it.skipIf(GIT === undefined)(
    "sees a committed .env when scanning a nested folder of a real repository",
    async () => {
      const app = path.join(root, "apps", "web");
      await mkdir(app, { recursive: true });
      await writeFile(path.join(app, ".env"), "API_TOKEN=committed-by-mistake\n");
      await writeFile(path.join(app, "index.js"), "console.log(1);\n");
      const runner = isolatedGit(root);
      const git = async (...args: string[]) => {
        const result = await runner.run(
          GIT ?? "git",
          ["-c", "user.name=OpsCrew Test", "-c", "user.email=test@opscrew.invalid", ...args],
          { cwd: root, timeoutMs: 30_000 },
        );
        expect(result.exitCode, result.stderr).toBe(0);
      };
      await git("init", "-q");
      await git("add", "-A");
      await git("commit", "-q", "-m", "initial");
      const context = await createScanContext(app, { offline: true, fetch: noFetch, runner });
      expect([...(context.gitTracked ?? [])].sort()).toEqual([".env", "index.js"]);
    },
    60_000,
  );

  it.skipIf(GIT === undefined)(
    "sees what a submodule committed, and the rest when git can't list submodules",
    async () => {
      const library = path.join(root, "library");
      await mkdir(library);
      await writeFile(path.join(library, ".env"), "API_TOKEN=committed-by-mistake\n");
      await gitIn(root, library, ["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "initial"]);
      const app = path.join(root, "app");
      await mkdir(app);
      await writeFile(path.join(app, "index.js"), "console.log(1);\n");
      await gitIn(
        root,
        app,
        ["init", "-q"],
        ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"],
        ["add", "-A"],
        ["commit", "-q", "-m", "initial"],
      );
      await writeFile(path.join(app, "lib", "local.txt"), "not committed\n");
      const runner = isolatedGit(root);
      const tracked = async (use: CommandRunner) => {
        const context = await createScanContext(app, {
          offline: true,
          fetch: noFetch,
          runner: use,
        });
        return [...(context.gitTracked ?? [])].sort();
      };
      expect(await tracked(runner)).toEqual([".gitmodules", "index.js", "lib/.env"]);
      const old: CommandRunner = {
        run: async (command, args, options) =>
          args.includes("--recurse-submodules")
            ? { exitCode: 129, stdout: "", stderr: "error: unknown option" }
            : runner.run(command, args, options),
      };
      expect(await tracked(old)).toEqual([".gitmodules", "index.js", "lib"]);
    },
    60_000,
  );

  it.skipIf(GIT === undefined)("leaves gitTracked undefined outside a git repository", async () => {
    const context = await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: isolatedGit(root),
    });
    // The temp folder is not inside a repository (git exits non-zero).
    expect(context.gitTracked).toBeUndefined();
  });

  it("warns when the file listing stops at maxFiles, and stays quiet otherwise", async () => {
    const warnings: string[] = [];
    const onWarning = (message: string) => warnings.push(message);
    await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: failingRunner,
      onWarning,
    });
    expect(warnings).toEqual([]);
    const context = await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: failingRunner,
      maxFiles: 2,
      onWarning,
    });
    expect(context.files).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/more than 2 files.*not checked/);
    expect(warnings[0]).not.toContain(root);
  });

  it("leaves gitTracked undefined when git is missing or fails, and says so", async () => {
    await mkdir(path.join(root, ".git"));
    const throwing: CommandRunner = {
      run: async () => {
        throw new Error("spawn git ENOENT");
      },
    };
    for (const runner of [failingRunner, throwing]) {
      const warnings: string[] = [];
      const context = await createScanContext(root, {
        offline: true,
        fetch: noFetch,
        runner,
        onWarning: (message) => warnings.push(message),
      });
      expect(context.gitTracked).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringMatching(/^Git couldn't list the files it tracks in .*`git status`/),
      ]);
      expect(warnings[0]).toContain("a committed file that .gitignore hides wasn't checked");
    }
  });

  it.skipIf(GIT === undefined || process.platform === "win32")(
    "lists a folder whose tracked files look like a bare repository, and starts no program of a config",
    async () => {
      const web = path.join(root, "apps", "web");
      const marker = path.join(root, "..", `${path.basename(root)}-marker`);
      const program = path.join(root, "..", `${path.basename(root)}-program.sh`);
      await writeFile(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
      await chmod(program, 0o755);
      for (const file of ["objects/x", "refs/heads/x"]) {
        await mkdir(path.dirname(path.join(web, file)), { recursive: true });
        await writeFile(path.join(web, file), "");
      }
      await writeFile(path.join(web, "HEAD"), "ref: refs/heads/main\n");
      await writeFile(
        path.join(web, "config"),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = ${program}\n`,
      );
      await gitIn(root, root, ["init", "-q"], ["add", "-A", "-f"], ["commit", "-q", "-m", "app"]);
      // A checkout that isn't the user's own, with a program of its own: Git pointed at it doesn't
      // check its owner.
      await gitIn(root, root, ["config", "core.fsmonitor", program]);
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      try {
        const context = await createScanContext(web, {
          offline: true,
          fetch: noFetch,
          runner: new NodeCommandRunner(),
        });
        expect([...(context.gitTracked ?? [])].sort()).toEqual([
          "HEAD",
          "config",
          "objects/x",
          "refs/heads/x",
        ]);
        expect(existsSync(marker)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        await rm(program, { force: true });
        await rm(marker, { force: true });
      }
    },
    60_000,
  );

  it("reads UTF-8 relative to the root and refuses paths outside it", async () => {
    await writeFile(path.join(root, "src", "u.txt"), "héllo ✓\n", "utf8");
    const context = await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: failingRunner,
    });
    expect(await context.readFile("src/u.txt")).toBe("héllo ✓\n");
    await expect(context.readFile("../outside.txt")).rejects.toThrow(/inside the project/);
    await expect(context.readFile(path.resolve(root, "src/a.ts"))).rejects.toThrow(
      /inside the project/,
    );
  });

  it("uses an explicit file list when given", async () => {
    const context = await createScanContext(root, {
      offline: true,
      fetch: noFetch,
      runner: failingRunner,
      files: ["src/a.ts"],
    });
    expect(context.files).toEqual(["src/a.ts"]);
  });

  it("fails with a plain-English error when the root is not a directory", async () => {
    await expect(
      createScanContext(path.join(root, "missing"), {
        offline: true,
        fetch: noFetch,
        runner: failingRunner,
      }),
    ).rejects.toThrow(/is not a directory/);
  });
});
