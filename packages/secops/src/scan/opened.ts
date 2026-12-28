/** The files that Git holds encrypted by git-crypt and that are open on this computer (feature 116). */
import type { Finding, ScanContext } from "@opscrew/contracts";
import { encryptedFile, readOpenedFiles } from "@opscrew/core";
import { createFinding } from "./finding";
import { basename, mapConcurrent } from "./text";

const GIT_CONCURRENCY = 4;

/**
 * Those of `files` that are plain text on this computer only: git-crypt opens them, and both the
 * committed version and the one the next commit takes are encrypted. A file Git can't show is none.
 */
export async function openedByGitCrypt(
  { rootDir, runner }: Pick<ScanContext, "rootDir" | "runner">,
  files: readonly string[],
): Promise<ReadonlySet<string>> {
  if (files.length === 0) return new Set();
  const opened = readOpenedFiles(rootDir);
  const isEncrypted = async (file: string, version: string) => {
    // As it is stored: `git show` would open it.
    const blob = await runner
      .run("git", ["cat-file", "blob", `${version}:./${file}`], { cwd: rootDir, timeoutMs: 30_000 })
      .catch(() => undefined);
    return blob?.exitCode === 0 && encryptedFile(file, blob.stdout)?.tool === "git-crypt";
  };
  const found = await mapConcurrent(
    files.filter((file) => opened.has(file)),
    GIT_CONCURRENCY,
    async (file) =>
      (await isEncrypted(file, "HEAD")) && (await isEncrypted(file, "")) ? [file] : [],
  );
  return new Set(found.flat());
}

/**
 * `findings` without the secrets in files that git-crypt opened on this computer, which nobody
 * reads in the repository, and with one finding for each such file that says so.
 */
export async function withoutOpenedSecrets(
  context: Pick<ScanContext, "rootDir" | "runner">,
  findings: readonly Finding[],
): Promise<Finding[]> {
  const secrets = findings.filter(({ category }) => category === "secret");
  const files = [...new Set(secrets.flatMap(({ file }) => (file === undefined ? [] : [file])))];
  const opened = await openedByGitCrypt(context, files);
  const inOpened = ({ category, file }: Finding) =>
    category === "secret" && file !== undefined && opened.has(file);
  return [
    ...findings.filter((finding) => !inOpened(finding)),
    ...[...opened].map((file) =>
      createFinding({
        ruleId: "config/git-crypt-file-open",
        title: "File that git-crypt encrypts is open on this computer",
        severity: "info",
        category: "config",
        file,
        description: `Git holds "${basename(file)}" encrypted, so the scan doesn't report the secrets in it as committed. On this computer it is plain text, which every program you run can read.`,
        remediation:
          "Nothing to change in the repository. Run `git-crypt lock` when you don't need the file open.",
        source: "opscrew-config",
        rawMatch: file,
      }),
    ),
  ];
}
