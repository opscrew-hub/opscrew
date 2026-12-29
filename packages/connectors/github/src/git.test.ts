import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitClient } from "./git";

describe.skipIf(!findExecutable("git"))("GitClient.remoteBranchesWithPrefix", () => {
  let dir: string;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-git-prefix-"));
    const config = join(dir, "gitconfig");
    await writeFile(config, "[user]\n\tname = Test\n\temail = test@example.com\n");
    env = {
      PATH: process.env.PATH ?? process.env.Path,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("lists every matching remote branch and its sha in one ls-remote call", async () => {
    const bare = join(dir, "remote.git");
    const clone = join(dir, "clone");
    await mkdir(bare);
    await mkdir(clone);
    const real = new NodeCommandRunner();
    const run = async (cwd: string, args: string[]) => {
      const res = await real.run("git", args, { cwd, env });
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout);
      return res.stdout.trim();
    };
    await run(bare, ["init", "--bare", "--initial-branch=main"]);
    await run(clone, ["init", "--initial-branch=main"]);
    await run(clone, ["remote", "add", "origin", bare]);
    await writeFile(join(clone, "README.md"), "hello\n");
    await run(clone, ["add", "README.md"]);
    await run(clone, ["commit", "-m", "initial"]);
    await run(clone, ["push", "-u", "origin", "main"]);

    const shas: Record<string, string> = {};
    for (const branch of [
      "opscrew/deploy-setup",
      "opscrew/deploy-setup-2",
      "opscrew/deploy-setup-api",
      "feature/other",
    ]) {
      await run(clone, ["checkout", "-b", branch, "main"]);
      await writeFile(join(clone, "file.txt"), `${branch}\n`);
      await run(clone, ["add", "file.txt"]);
      await run(clone, ["commit", "-m", branch]);
      shas[branch] = await run(clone, ["rev-parse", "HEAD"]);
      await run(clone, ["push", "origin", branch]);
    }
    await run(clone, ["checkout", "main"]);

    const lsRemoteCalls: string[][] = [];
    const spyingRunner: CommandRunner = {
      run(command, args, options) {
        if (args.includes("ls-remote")) lsRemoteCalls.push([...args]);
        return real.run(command, args, options);
      },
    };
    const client = new GitClient({ cwd: clone, runner: spyingRunner, env });
    const found = await client.remoteBranchesWithPrefix("opscrew/deploy-setup");
    expect(lsRemoteCalls).toHaveLength(1);
    expect(lsRemoteCalls[0]).toContain("refs/heads/opscrew/deploy-setup*");
    expect(found).toEqual([
      { branch: "opscrew/deploy-setup", sha: shas["opscrew/deploy-setup"] },
      { branch: "opscrew/deploy-setup-2", sha: shas["opscrew/deploy-setup-2"] },
      { branch: "opscrew/deploy-setup-api", sha: shas["opscrew/deploy-setup-api"] },
    ]);
  });

  it("returns an empty list when no remote branch matches the prefix", async () => {
    const runner: CommandRunner = {
      async run(_cmd, args) {
        if (args.includes("get-url")) {
          return { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" };
        }
        if (args.includes("ls-remote")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    };
    const client = new GitClient({ cwd: dir, runner, env });
    expect(await client.remoteBranchesWithPrefix("opscrew/deploy-setup")).toEqual([]);
  });
});
