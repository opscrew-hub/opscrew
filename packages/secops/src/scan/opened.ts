/** The files that Git holds encrypted by git-crypt and that are open on this computer (feature 116). */
import type { Finding, ScanContext } from "@opscrew/contracts";
import { encryptedFile, readOpenedFiles } from "@opscrew/core";
import { createFinding } from "./finding";
import { mapConcurrent } from "./text";

const GIT_CONCURRENCY = 4;

/**
 * A project's own settings can name programs for Git to start: one that watches its files, and one
 * that fetches an object that isn't here. Reading it starts neither.
 */
const READ_ONLY = [
  "core.fsmonitor=false",
  "protocol.allow=never",
  ...["ext", "file", "ftp", "ftps", "git", "http", "https", "ssh"].map(
    (name) => `protocol.${name}.allow=never`,
  ),
].flatMap((setting) => ["-c", setting]);

/** The command that `git-crypt init` and `git-crypt unlock` set, with the name of its key. */
const CLEAN_COMMAND =
  /^(?:"(?:(?:[^"\\$`]|\\["\\$`])*(?:\/|\\\\))?git-crypt(?:\.exe)?"|git-crypt) clean(?: --key-name=([\w-]+))?$/;

/**
 * Those of `files` that are plain text on this computer only: both the committed version and the
 * one Git took for the next commit are encrypted by git-crypt, and Git is set to encrypt them
 * again. Git's settings are only read, never run, and a file Git can't tell this about is none.
 */
export async function openedByGitCrypt(
  { rootDir, runner }: Pick<ScanContext, "rootDir" | "runner">,
  files: readonly string[],
): Promise<ReadonlySet<string>> {
  if (files.length === 0) return new Set();
  const here = new Set(readOpenedFiles(rootDir).files);
  const candidates = files.filter((file) => here.has(file));
  if (candidates.length === 0) return new Set();
  const git = async (args: readonly string[], input?: string): Promise<string | undefined> => {
    const result = await runner
      .run("git", [...READ_ONLY, ...args], {
        cwd: rootDir,
        timeoutMs: 30_000,
        ...(input === undefined ? {} : { input }),
      })
      .catch(() => undefined);
    return result?.exitCode === 0 ? result.stdout : undefined;
  };

  const attributes = await git(
    ["check-attr", "-z", "--stdin", "filter"],
    candidates.map((file) => `${file}\0`).join(""),
  );
  // Of each file: its name, `filter`, and the filter's name.
  const filters = new Map<string, string>();
  const answers = attributes?.split("\0") ?? [];
  for (let i = 0; i + 2 < answers.length; i += 3) {
    filters.set(answers[i] as string, answers[i + 2] as string);
  }
  const encrypts = async (filter: string): Promise<boolean> => {
    const name = /^git-crypt(?:-([\w-]+))?$/.exec(filter);
    if (name === null) return false;
    const command = await git(["config", "-z", "--get", `filter.${filter}.clean`]);
    const set = CLEAN_COMMAND.exec(command?.split("\0")[0] ?? "");
    if (set === null || set[1] !== name[1]) return false;
    // Without it, Git commits the plain text when git-crypt can't run.
    const required = await git(["config", "--type=bool", "--get", `filter.${filter}.required`]);
    return required?.trim() === "true";
  };
  const working = new Set<string>();
  for (const filter of new Set(filters.values())) {
    if (await encrypts(filter)) working.add(filter);
  }

  const isEncrypted = async (file: string, version: string) => {
    // As it is stored: `git show` would open it.
    const blob = await git(["cat-file", "blob", `${version}:./${file}`]);
    return blob !== undefined && encryptedFile(file, blob)?.tool === "git-crypt";
  };
  const found = await mapConcurrent(
    candidates.filter((file) => working.has(filters.get(file) ?? "")),
    GIT_CONCURRENCY,
    async (file) =>
      (await isEncrypted(file, "HEAD")) && (await isEncrypted(file, "")) ? [file] : [],
  );
  return new Set(found.flat());
}

/** Files that a finding names; the rest are counted. */
const MAX_SHOWN = 20;

/**
 * `findings` without the secrets in files that git-crypt opened on this computer, which nobody
 * reads in the repository, and with one finding that lists all these files.
 */
export async function withoutOpenedSecrets(
  context: Pick<ScanContext, "rootDir" | "runner" | "files" | "gitTracked">,
  findings: readonly Finding[],
): Promise<Finding[]> {
  const files = new Set([...context.files, ...(context.gitTracked ?? [])]);
  const opened = await openedByGitCrypt(context, [...files].sort());
  if (opened.size === 0) return [...findings];
  const [first, ...others] = opened;
  const one = others.length === 0;
  const names = [...opened].map((file) => file.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?"));
  const shown = names.slice(0, MAX_SHOWN).join(", ");
  return [
    ...findings.filter(
      ({ category, file }) => !(category === "secret" && file !== undefined && opened.has(file)),
    ),
    createFinding({
      ruleId: "config/git-crypt-file-open",
      title: one
        ? "File that git-crypt encrypts is open on this computer"
        : `${opened.size} files that git-crypt encrypts are open on this computer`,
      severity: "info",
      category: "config",
      ...(one && first !== undefined ? { file: first } : {}),
      evidence: names.length > MAX_SHOWN ? `${shown} (+${names.length - MAX_SHOWN} more)` : shown,
      description: `Git holds ${one ? "this file" : "these files"} encrypted, so the scan doesn't report the secrets in ${one ? "it" : "them"} as committed. On this computer ${one ? "it is" : "they are"} plain text, which every program you run can read.`,
      remediation: `Nothing to change in the repository. Run \`git-crypt lock\` when you don't need ${one ? "the file" : "the files"} open.`,
      source: "opscrew-config",
      rawMatch: [...opened].join("\n"),
    }),
  ];
}
