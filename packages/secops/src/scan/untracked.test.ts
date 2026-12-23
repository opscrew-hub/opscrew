import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandResult, CommandRunner } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { gitIn, isolatedGit } from "./test-utils";
import { untrackedFiles } from "./untracked";

const GIT = findExecutable("git");

let root: string | undefined;
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** A runner that answers with `result`, and the arguments it was called with. */
function answering(result: Partial<CommandResult>): CommandRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (_command, args) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: "", stderr: "", ...result };
    },
  };
}

describe("untrackedFiles", () => {
  const files = [".npmrc", "my app/.npmrc"];

  it("names those git doesn't track, by their whole path", async () => {
    const runner = answering({ stdout: "my app/.npmrc\0" });
    expect(await untrackedFiles(runner, "/repo", files)).toEqual(["my app/.npmrc"]);
    expect(runner.calls).toEqual([
      ["-C", "/repo", "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files],
    ]);
  });

  it("names none when git can't say, and doesn't ask it about no file", async () => {
    const failed = answering({ exitCode: 128, stdout: "my app/.npmrc\0" });
    expect(await untrackedFiles(failed, "/repo", files)).toEqual([]);
    const gone: CommandRunner = { run: () => Promise.reject(new Error("git isn't installed")) };
    expect(await untrackedFiles(gone, "/repo", files)).toEqual([]);
    const runner = answering({});
    expect(await untrackedFiles(runner, "/repo", [])).toEqual([]);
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
});
