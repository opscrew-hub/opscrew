import type { CommandRunner } from "@opscrew/contracts";
import { checkoutEnv, checkoutTop } from "@opscrew/core";

/**
 * Those of `files` (from the repository's root) that git doesn't track, such as a developer's own
 * `.npmrc`: they are on this computer, and not in a copy of the repository. None when git can't say.
 * Git names each by itself, so a file of another repository inside this one (a submodule's, or one
 * nested in it) is never among them: that repository may have committed it. Git is pointed at the
 * checkout's top, never left to find a repository: tracked files in `root` can look like a
 * repository of their own, whose `config` could start a program.
 */
export async function untrackedFiles(
  runner: CommandRunner,
  root: string,
  files: readonly string[],
): Promise<string[]> {
  const top = checkoutTop(root);
  if (files.length === 0 || top === undefined) return [];
  const listed = await runner
    .run("git", ["-C", root, "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files], {
      env: checkoutEnv(top),
    })
    .catch(() => undefined);
  if (listed?.exitCode !== 0) return [];
  const others = new Set(listed.stdout.split("\0"));
  return files.filter((file) => others.has(file));
}
