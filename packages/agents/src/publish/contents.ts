/**
 * What `opscrew publish` would send off this computer (feature 102, FR-10203 to FR-10205): the
 * files, the commits, what never leaves, and the check of all of them for secrets.
 */
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type GitChange,
  GitClient,
  type GitTreeEntry,
  isolatedGitEnv,
  isSubmodule,
  plainGitEnv,
} from "@opscrew/connector-github";
import type { Finding } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { isEnvExampleFile } from "@opscrew/detect";
import { applyIgnores, findSecrets, readScanIgnores } from "@opscrew/secops";
import type { PhaseDeps } from "../context";

type SourceDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">;

/** The project's folder, and a temporary empty repository its commits are read and pushed through. */
export interface PublishSource {
  root: string;
  /** Git in the project's folder. */
  git: GitClient;
  /** The temporary repository's folder. */
  gitDir: string;
  /** The environment of commands in the temporary repository, which sees the project's commits. */
  isolatedEnv(): Promise<Record<string, string | undefined>>;
  /** Git in the temporary repository (`isolatedGitEnv`), with `env` or {@link isolatedEnv}. */
  isolated(env?: Record<string, string | undefined>): Promise<GitClient>;
}

/** What is to be published: a branch's commit, or the files of a first commit not made yet. */
export interface PublishContents {
  branch: string;
  /** Whether the folder is a Git repository already. */
  isRepo: boolean;
  /** The commit to push; undefined before the first one. */
  commit?: string;
  /** The first commit's tree, when there is no commit yet. */
  tree?: string;
  /** Every file of the commit or tree. */
  files: GitTreeEntry[];
  /** Files on disk that stay out of the first commit, with what they are. */
  leftOut: { path: string; kind: string }[];
}

/** What {@link checkContents} found out about contents that may be sent. */
export interface CheckedContents {
  /** The commits the destination doesn't have; empty before the first commit. */
  commits: string[];
  /** Guessed secrets in test code or in paths `opscrew/scan.yaml` ignores, as in `opscrew scan`. */
  guessesLeftOut: number;
  /** Some files are kept in Git LFS, whose contents a push without hooks doesn't send. */
  usesLfs: boolean;
}

const MAX_FILES = 20_000;
const MAX_BYTES = 500_000_000;
/** How much text is held at once. */
const BATCH_BYTES = 32_000_000;
const BATCH_OBJECTS = 1_000;
/** Problems named in an error; the rest are counted. */
const MAX_SHOWN = 20;

const NOTHING_SENT = "Nothing was sent or created.";

/** The kinds of files that never leave this computer, by their names (FR-10204). */
const NEVER_SENT: readonly { pattern: RegExp; kind: string }[] = [
  { pattern: /(?:^|\/)\.opscrew(?:\/|$)/i, kind: "OpsCrew's own folder" },
  {
    pattern: /\.tfstate(?:\.[^/]*)?(?:\/|$)|(?:^|\/)\.terraform(?:\/|$)/i,
    kind: "Terraform state",
  },
  { pattern: /(?:^|\/)age\/keys\.txt$|\.agekey$/i, kind: "an age key" },
  {
    pattern: /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$|\.(?:key|ppk|p12|pfx|jks|keystore)$/i,
    kind: "a private key",
  },
];
/** Android's debug key is the same on every computer and meant to be shared. */
const PUBLIC_KEY_STORE = /(?:^|\/)debug\.keystore$/i;
const ENV_FILE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.env)$/i;
/** `example.env`, and `.env.vault`, which is encrypted to be committed (as `opscrew scan` treats it). */
const PUBLIC_ENV_FILE = /(?:example|sample|template)[^/]*\.env$|(?:^|\/)\.env\.vault$/i;
/** OpsCrew's recovery copy of the secrets: committed by design, once every value is encrypted. */
const SOPS_COPY = /(?:^|\/)secrets\.sops\.json$/i;
const AGE_KEY = /(?<![A-Za-z0-9_])AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]{50,}/;

/** What `path` is when it is one of the files that never leave this computer (FR-10204). */
export function neverSent(path: string): string | undefined {
  if (ENV_FILE.test(path) && !isEnvExampleFile(path) && !PUBLIC_ENV_FILE.test(path)) {
    return "a .env file";
  }
  if (PUBLIC_KEY_STORE.test(path)) return undefined;
  return NEVER_SENT.find(({ pattern }) => pattern.test(path))?.kind;
}

/** `text` with characters that could disguise it in a terminal written as `\u…`. */
export function shownPath(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to show.
    /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Runs `use` with the project's {@link PublishSource}, then removes its temporary repository. */
export async function withPublishSource<T>(
  deps: SourceDeps,
  use: (source: PublishSource) => Promise<T>,
): Promise<T> {
  const { root } = deps.paths;
  const client = (env: Record<string, string | undefined>) =>
    new GitClient({ cwd: root, runner: deps.runner, redactor: deps.redactor, env });
  const git = client(plainGitEnv(deps.env));
  const version = await git.version();
  if (version === undefined || version[0] < 2 || (version[0] === 2 && version[1] < 31)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Publishing needs Git 2.31 or newer${version === undefined ? "" : `, and this computer has ${version.join(".")}`}. ${NOTHING_SENT}`,
      { hint: "Update Git (https://git-scm.com/downloads), then try again." },
    );
  }
  const temp = await mkdtemp(join(tmpdir(), "opscrew-publish-"));
  try {
    const gitDir = join(temp, "repo.git");
    // Found once; until the folder is a repository, each command looks again.
    let objects: string | undefined;
    const isolatedEnv = async () => {
      if (objects === undefined && (await git.isRepo())) objects = await git.gitPath("objects");
      return isolatedGitEnv(deps.env, {
        gitDir,
        workTree: root,
        ...(objects === undefined ? {} : { objects }),
      });
    };
    const isolated = async (env?: Record<string, string | undefined>) =>
      client(env ?? (await isolatedEnv()));
    const format = (await git.isRepo()) ? await git.objectFormat() : "sha1";
    await (await isolated()).initIsolated(format);
    return await use({ root, git, gitDir, isolatedEnv, isolated });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Reads what would be published. Changes nothing in the project's folder. */
export async function readContents(source: PublishSource): Promise<PublishContents> {
  const { git, root } = source;
  const isRepo = await git.isRepo();
  if (!isRepo && existsSync(join(root, ".git"))) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This folder has a .git entry, but Git can't use it as a repository. ${NOTHING_SENT}`,
      { hint: "Run `git status` here: it says what is wrong. Fix that, then try again." },
    );
  }
  if (isRepo && (await git.pathInRepo()) !== "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This folder is part of a larger Git repository, and publishing would send all of that one. ${NOTHING_SENT}`,
      {
        hint: "Run the command from the repository's top folder, or copy this folder out of it to publish it alone.",
      },
    );
  }
  const branch = isRepo ? await git.headBranch() : "main";
  if (branch === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `No branch is checked out here, so OpsCrew can't tell which one to publish. ${NOTHING_SENT}`,
      { hint: "Check out a branch (`git switch main`), then try again." },
    );
  }
  const commit = isRepo ? await git.headCommit() : undefined;
  if (commit === undefined) return { branch, isRepo, ...(await firstCommit(source, isRepo)) };
  if (await git.isShallow()) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This clone holds only part of its history, so OpsCrew can't check or publish it. ${NOTHING_SENT}`,
      { hint: "Get the rest with `git fetch --unshallow`, then try again." },
    );
  }
  const files = await (await source.isolated()).treeFiles(commit);
  return { branch, isRepo, commit, files, leftOut: [] };
}

/** The files a first commit would hold, and its tree, made in the temporary repository. */
async function firstCommit(
  source: PublishSource,
  isRepo: boolean,
): Promise<Pick<PublishContents, "tree" | "files" | "leftOut">> {
  const { git, root, gitDir } = source;
  await git.requireIdentity();
  const isolated = await source.isolated();
  const exclude = isRepo ? await git.gitPath("info/exclude") : undefined;
  // An index left by an earlier read would hide its files from this one.
  await rm(join(gitDir, "index"), { force: true });
  const found = await isolated.untrackedFiles(
    exclude !== undefined && existsSync(exclude) ? exclude : undefined,
  );
  const leftOut: PublishContents["leftOut"] = [];
  const paths: string[] = [];
  for (const path of found) {
    const kind = neverSent(path);
    if (kind !== undefined) leftOut.push({ path, kind });
    else paths.push(path);
  }
  const nested = paths.find((path) => path.endsWith("/"));
  if (nested !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${shownPath(nested)} is a Git repository of its own inside this folder, so its files can't be part of this one's first commit. ${NOTHING_SENT}`,
      { hint: "Remove its .git folder, or add it to .gitignore, then try again." },
    );
  }
  if (paths.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no file here to publish. ${NOTHING_SENT}`,
      { hint: "Run the command from your project's folder, or name it with --cwd <folder>." },
    );
  }
  requireCheckable(paths.length, 0, false);
  let bytes = 0;
  for (const path of paths) bytes += (await lstat(join(root, path))).size;
  requireCheckable(paths.length, bytes, false);
  const tree = await isolated.treeOf(paths);
  return { tree, files: await isolated.treeFiles(tree), leftOut };
}

/** Stops when there is more than OpsCrew checks in full (plan D4). */
function requireCheckable(files: number, bytes: number, history: boolean): void {
  if (files <= MAX_FILES && bytes <= MAX_BYTES) return;
  const size =
    files > MAX_FILES
      ? `${files.toLocaleString("en-US")} ${history ? "versions of files" : "files"}`
      : `${Math.ceil(bytes / 1_000_000).toLocaleString("en-US")} MB`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${history ? "The history to publish" : "This folder"} holds ${size}, too much for OpsCrew to check in full for secrets (the limit is 20,000 files and 500 MB). ${NOTHING_SENT}`,
    {
      hint: history
        ? "To publish without the old history, copy the folder without its .git folder and run the command in the copy."
        : "Add folders that installs and builds create, such as node_modules, to .gitignore, then try again.",
    },
  );
}

interface Problem {
  file: string;
  commit?: string | undefined;
  kind: string;
}

function problemLines(problems: readonly Problem[]): string {
  const lines = [
    ...new Set(
      problems.map(
        ({ file, commit, kind }) =>
          `- ${shownPath(file)}${commit === undefined ? "" : `, commit ${commit.slice(0, 12)}`}: ${kind}`,
      ),
    ),
  ];
  const more = lines.length - MAX_SHOWN;
  return [...lines.slice(0, MAX_SHOWN), ...(more > 0 ? [`- and ${more} more`] : [])].join("\n");
}

const REWRITE =
  "Deleting a file in a new commit isn't enough: the old commits still hold it. Remove it from the history with git filter-repo (https://github.com/newren/git-filter-repo), or copy the folder without its .git folder and publish the copy.";

/**
 * Checks everything that would be sent to a destination whose branch is at `base` (absent for an
 * empty one): every file of `contents`, every version in every commit the destination doesn't
 * have, and those commits' messages. Stops, naming the file, the commit and the kind but never a
 * value, on a file that never leaves this computer or a secret, and when there is too much to
 * check in full.
 */
export async function checkContents(
  source: PublishSource,
  contents: PublishContents,
  base?: string,
): Promise<CheckedContents> {
  const { commit, files } = contents;
  const isolated = await source.isolated();
  const commits = commit === undefined ? [] : await isolated.commitsOf(commit, base);
  // Oldest first, so a problem is named with the commit that brought it in.
  const versions: (Omit<GitChange, "commit"> & { commit?: string })[] = [
    ...(await isolated.changesIn(commits)),
    ...files.map((file) => ({ ...file, ...(commit === undefined ? {} : { commit }) })),
  ];

  const forbidden = new Map<string, Problem>();
  for (const { path, commit: at } of versions) {
    const kind = neverSent(path);
    if (kind !== undefined && !forbidden.has(path)) {
      forbidden.set(path, { file: path, commit: at, kind });
    }
  }
  if (forbidden.size > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `These files never leave your computer with OpsCrew, but they are committed:\n${problemLines([...forbidden.values()])}\n${NOTHING_SENT}`,
      { hint: `${REWRITE} Add them to .gitignore too.` },
    );
  }
  const ignored =
    commit === undefined ? [] : await source.git.ignoredAmong(files.map((file) => file.path));
  if (ignored.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `These files are committed although your ignore rules say to leave them out:\n${problemLines(ignored.map((file) => ({ file, commit, kind: "an ignored file" })))}\n${NOTHING_SENT}`,
      {
        hint: "If a file may be published, add a rule for it to .gitignore, such as !path/to/file. Otherwise run `git rm --cached <file>` and commit, and if it holds anything private, remove it from the history too.",
      },
    );
  }

  /** Each object, with the names it has and the first commit that has it under that name. */
  const objects = new Map<string, Map<string, string | undefined>>();
  for (const version of versions) {
    if (isSubmodule(version)) continue;
    const names = objects.get(version.sha) ?? new Map<string, string | undefined>();
    if (!names.has(version.path)) names.set(version.path, version.commit);
    objects.set(version.sha, names);
  }
  requireCheckable(objects.size, 0, commit !== undefined);
  const sizes = await isolated.objectSizes([...objects.keys(), ...commits]);
  const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  requireCheckable(objects.size, bytes, commit !== undefined);

  const current = new Set(files.map((file) => file.sha));
  const found: { finding: Finding; commit: string | undefined }[] = [];
  let usesLfs = false;
  for (const batch of batches(sizes)) {
    for (const [sha, text] of await isolated.objectTexts(batch)) {
      const names = objects.get(sha);
      if (names === undefined) {
        // A commit: its message starts after the first empty line.
        const at = text.indexOf("\n\n");
        const message = at < 0 ? "" : text.slice(at + 2);
        for (const finding of secretsIn("commit-message.txt", message)) {
          found.push({ finding: { ...finding, file: "the commit's message" }, commit: sha });
        }
        continue;
      }
      for (const [path, at] of names) {
        for (const finding of secretsIn(path, text)) found.push({ finding, commit: at });
        if (current.has(sha) && basename(path) === ".gitattributes" && /filter=lfs/.test(text)) {
          usesLfs = true;
        }
      }
    }
  }
  const { findings } = applyIgnores(
    found.map(({ finding }) => finding),
    await readScanIgnores(source.root),
    (text) => text,
  );
  const kept = new Set(findings);
  const problems = found.filter(({ finding }) => kept.has(finding));
  if (problems.length > 0) {
    const guessed = problems.some(
      ({ finding }) => finding.ruleId === "secrets/generic-high-entropy",
    );
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew found what look like secrets in what would be sent:\n${problemLines(
        problems.map(({ finding, commit: at }) => ({
          file: finding.file ?? "",
          commit: at,
          kind: finding.title.replace(/ in (?:source|the repository)$/, ""),
        })),
      )}\n${NOTHING_SENT}`,
      {
        hint: `Replace each one where it is used, and take it out of the file (\`opscrew scan\` shows the lines).${commit === undefined ? "" : ` ${REWRITE}`}${guessed ? ' A "Hard-coded secret" is a guess from its name: if it isn\'t one, list the file in opscrew/scan.yaml.' : ""}`,
      },
    );
  }
  return { commits, guessesLeftOut: found.length - problems.length, usesLfs };
}

function secretsIn(path: string, text: string): Finding[] {
  const copy = SOPS_COPY.test(path);
  const encrypted = copy && isEncryptedCopy(text);
  // Encrypted values look random, so the guess by name would stop every such copy.
  const findings = findSecrets(path, text).filter(
    ({ ruleId }) => !(encrypted && ruleId === "secrets/generic-high-entropy"),
  );
  const own = (id: string, title: string, description: string, remediation: string): Finding => ({
    id: `publish-${id}`,
    ruleId: `secrets/${id}`,
    title,
    severity: "critical",
    category: "secret",
    file: path,
    description,
    remediation,
    source: "opscrew-publish",
  });
  if (AGE_KEY.test(text)) {
    findings.push(
      own(
        "age-key",
        "age private key",
        "An age private key is written in this file.",
        "Make a new key, and keep this file out of the repository.",
      ),
    );
  }
  if (copy && !encrypted) {
    findings.push(
      own(
        "recovery-copy",
        "recovery copy that isn't encrypted",
        "Not every value in this recovery copy is encrypted.",
        "Replace the secrets in it, and let OpsCrew write the file again.",
      ),
    );
  }
  return findings;
}

/** Whether `text` is a SOPS file whose every value is encrypted (SOPS leaves empty ones empty). */
function isEncryptedCopy(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || !("sops" in parsed)) return false;
  const { sops, ...values } = parsed as Record<string, unknown>;
  if (typeof sops !== "object" || sops === null || !("mac" in sops)) return false;
  const encrypted = (value: unknown): boolean =>
    typeof value === "object" && value !== null
      ? Object.values(value).every(encrypted)
      : value === "" || (typeof value === "string" && /^ENC\[AES256_GCM,[^\]]+\]$/.test(value));
  return Object.values(values).every(encrypted);
}

/** `sizes` in parts small enough to hold in memory; a larger object is a part of its own. */
function* batches(sizes: ReadonlyMap<string, number>): Generator<Map<string, number>> {
  let batch = new Map<string, number>();
  let bytes = 0;
  for (const [sha, size] of sizes) {
    if (batch.size > 0 && (batch.size >= BATCH_OBJECTS || bytes + size > BATCH_BYTES)) {
      yield batch;
      batch = new Map();
      bytes = 0;
    }
    batch.set(sha, size);
    bytes += size;
  }
  if (batch.size > 0) yield batch;
}
