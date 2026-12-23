import type { CommandRunner } from "@opscrew/contracts";

/**
 * Those of `files` (from the repository's root) that git doesn't track, such as a developer's own
 * `.npmrc`: they are on this computer, and not in a copy of the repository. None when git can't say.
 * Git names each by itself, so a file of another repository inside this one (a submodule's, or one
 * nested in it) is never among them: that repository may have committed it.
 */
export async function untrackedFiles(
  runner: CommandRunner,
  root: string,
  files: readonly string[],
): Promise<string[]> {
  if (files.length === 0) return [];
  const listed = await runner
    .run("git", ["-C", root, "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files])
    .catch(() => undefined);
  if (listed?.exitCode !== 0) return [];
  const others = new Set(listed.stdout.split("\0"));
  return files.filter((file) => others.has(file));
}
