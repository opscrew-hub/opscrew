import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";

const runner = new NodeCommandRunner();

/** A real folder whose name has a space and other letters, and Git set apart from the user's. */
export interface TestFolder {
  root: string;
  /** The folder around it, for bare repositories. */
  outside: string;
  env: Record<string, string | undefined>;
  write(files: Record<string, string>): Promise<void>;
  /** Runs Git in the folder (or `cwd`) and returns its output, trimmed. */
  git(args: string[], cwd?: string): Promise<string>;
  /** `git add -f` of everything and a commit; returns the commit. */
  commit(message: string, files?: Record<string, string>): Promise<string>;
}

export async function testFolder(files: Record<string, string> = {}): Promise<TestFolder> {
  const outside = await mkdtemp(join(tmpdir(), "opscrew-publish-test-"));
  const root = join(outside, "Moja aplikacija š");
  await mkdir(root);
  const config = join(outside, "gitconfig");
  await writeFile(
    config,
    "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n",
  );
  const env: TestFolder["env"] = {
    PATH: process.env.PATH ?? process.env.Path,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    HOME: outside,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    OPSCREW_HOME: join(outside, "opscrew-home"),
  };
  const folder: TestFolder = {
    root,
    outside,
    env,
    async write(more) {
      for (const [path, text] of Object.entries(more)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
    },
    async git(args, cwd = root) {
      const result = await runner.run("git", args, { cwd, env });
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    },
    async commit(message, more = {}) {
      await folder.write(more);
      await folder.git(["add", "-f", "-A"]);
      await folder.git(["commit", "-q", "-m", message]);
      return folder.git(["rev-parse", "HEAD"]);
    },
  };
  await folder.write(files);
  return folder;
}
