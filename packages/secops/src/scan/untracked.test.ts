import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitIn, isolatedGit } from "./test-utils";
import { untrackedFiles } from "./untracked";

const GIT = findExecutable("git");

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** A runner that answers with `result`, and the arguments and options it was called with. */
function answering(
  result: Partial<CommandResult>,
): CommandRunner & { calls: string[][]; options: (CommandOptions | undefined)[] } {
  const calls: string[][] = [];
  const options: (CommandOptions | undefined)[] = [];
  return {
    calls,
    options,
    run: async (_command, args, given) => {
      calls.push([...args]);
      options.push(given);
      return { exitCode: 0, stdout: "", stderr: "", ...result };
    },
  };
}

/** A temporary folder with a `.git`: the top of a checkout. */
async function checkout(): Promise<string> {
  root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "opscrew-untracked-")));
  await mkdir(path.join(root, ".git"));
  return root;
}

describe("untrackedFiles", () => {
  const files = [".npmrc", "my app/.npmrc"];

  it("names those git doesn't track, by their whole path, from the checkout's own Git", async () => {
    const repo = await checkout();
    const app = path.join(repo, "app");
    await mkdir(app);
    const runner = answering({ stdout: "my app/.npmrc\0" });
    expect(await untrackedFiles(runner, app, files)).toEqual(["my app/.npmrc"]);
    expect(runner.calls).toEqual([
      ["-C", app, "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files],
    ]);
    expect(runner.options[0]?.env).toMatchObject({
      GIT_DIR: path.join(repo, ".git"),
      GIT_WORK_TREE: repo,
    });
  });

  it("names none when git can't say, and doesn't ask it about no file or outside a checkout", async () => {
    const repo = await checkout();
    const failed = answering({ exitCode: 128, stdout: "my app/.npmrc\0" });
    expect(await untrackedFiles(failed, repo, files)).toEqual([]);
    const gone: CommandRunner = { run: () => Promise.reject(new Error("git isn't installed")) };
    expect(await untrackedFiles(gone, repo, files)).toEqual([]);
    const runner = answering({});
    expect(await untrackedFiles(runner, repo, [])).toEqual([]);
    await rm(path.join(repo, ".git"), { recursive: true });
    expect(await untrackedFiles(runner, repo, files)).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it.skipIf(GIT === undefined)(
    "names no file of a repository inside this one, whose own git has it",
    async () => {
      root = await mkdtemp(path.join(tmpdir(), "opscrew-untracked-"));
      const at = (...parts: string[]) => path.join(root as string, ...parts);
      const all = [
        ".npmrc",
        "ignored/.npmrc",
        "module/.npmrc",
        "nested/.npmrc",
        "plain/.npmrc",
        "tracked/.npmrc",
      ];
      for (const file of all) {
        await mkdir(path.dirname(at(file)), { recursive: true });
        await writeFile(at(file), "x\n");
      }
      await writeFile(at(".gitignore"), "ignored/\n");
      for (const folder of ["module", "nested"]) {
        await gitIn(root, at(folder), ["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "a"]);
      }
      // `git add` of a repository's folder records it as a submodule's.
      await gitIn(root, root, ["init", "-q"], ["add", "module", "tracked"]);
      expect(await untrackedFiles(isolatedGit(root), root, all)).toEqual([
        ".npmrc",
        "ignored/.npmrc",
        "plain/.npmrc",
      ]);
    },
    60_000,
  );

  it.skipIf(GIT === undefined || process.platform === "win32")(
    "lists a folder whose tracked files look like a repository, and starts no program of a config",
    async () => {
      const top = realpathSync.native(await mkdtemp(path.join(tmpdir(), "opscrew-untracked-")));
      root = top;
      const repo = path.join(top, "repo");
      const web = path.join(repo, "apps", "web");
      const marker = path.join(top, "marker");
      const program = path.join(top, "program.sh");
      await writeFile(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
      await chmod(program, 0o755);
      for (const file of ["objects/x", "refs/heads/x", "team/.npmrc"]) {
        await mkdir(path.dirname(path.join(web, file)), { recursive: true });
        await writeFile(path.join(web, file), "");
      }
      await writeFile(path.join(web, "HEAD"), "ref: refs/heads/main\n");
      await writeFile(
        path.join(web, "config"),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = ${program}\n`,
      );
      await gitIn(top, repo, ["init", "-q"], ["add", "-A", "-f"], ["commit", "-q", "-m", "app"]);
      // A checkout that isn't the user's own, with a program of its own.
      await gitIn(top, repo, ["config", "core.fsmonitor", program]);
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      await writeFile(path.join(web, ".npmrc"), "");

      const runner = new NodeCommandRunner();
      expect(await untrackedFiles(runner, web, [".npmrc", "team/.npmrc"])).toEqual([".npmrc"]);
      expect(existsSync(marker)).toBe(false);
    },
    60_000,
  );
});
