/**
 * Whose `.opscrew/` this is. Its records say where OpsCrew logs in, whom it sends a token to and
 * what it may change, so they count only when this computer wrote them, never when they came with
 * the repository.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { OpsCrewError } from "./errors";
import { checkoutOptions, checkoutTop, gitSync } from "./git-safety";
import { type ProjectPaths, projectHomeFolderId } from "./paths";
import { shownPath } from "./text";
import { sha256Hex } from "./values";

/** What the checks here need of a project's paths. */
export type LocalStatePaths = Pick<ProjectPaths, "root" | "homeDir" | "projectHomeDir">;

const STATE_DIR = ".opscrew";
const GIT_TIMEOUT_MS = 30_000;

/** Files that say nothing OpsCrew acts on: a scan in someone else's folder writes them too. */
const PLAIN_FILES: ReadonlySet<string> = new Set([
  ".gitignore",
  "scan.json",
  "state.json",
  "costs.jsonl",
]);

/**
 * The records that name a server, a Portainer, a cluster or a key, and what runs there:
 * `kubernetes.json` names the login of the user's own that OpsCrew takes, and
 * `kubernetes.<environment>.json` also the image that is deployed next.
 */
const CONNECTING_FILES = ["server.json", "recovery.json"];
const CLUSTER_RECORD = /^kubernetes\.(?:.+\.)?json$/iu;

/** Variables that point Git at another repository or index, or change how it reads a path. */
const MISLEADING =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|PREFIX|OBJECT_DIRECTORY|(?:LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS)$/i;

/** What `git <args>` prints in `dir`; `undefined` when it fails. */
function gitOutput(dir: string, ...args: readonly string[]): string | undefined {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !MISLEADING.test(name)),
  );
  try {
    return gitSync(["-C", dir, ...args], {
      env,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/** What the file system knows `file` by, whatever name leads to it; `undefined` when it can't say. */
function identity(file: string): string | undefined {
  try {
    const { dev, ino } = lstatSync(file, { bigint: true });
    return ino === 0n ? undefined : `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * True when the tracked path `names` could open as the path `wanted` by its name alone: any case,
 * the short name Windows gives the state folder (`OPSCRE~1`), and an ending Windows leaves out.
 */
function similarNames(names: readonly string[], wanted: readonly string[]): boolean {
  return names.every((name, index) => {
    const other = wanted[index] ?? "";
    if (name.toLowerCase() === other.toLowerCase()) return true;
    return other === STATE_DIR && /^(?:\.opscrew|opscre~\d+)(?:[. ]*|:.*)$/i.test(name);
  });
}

/**
 * The beginnings of the tracked `files` that are the folder `wanted` below `top`. The folders on
 * disk are compared, not their names: a checkout writes into one folder under every name the file
 * system knows it by (another case, another spelling, a short name). Names decide only for what
 * isn't on disk, or where the file system has no number for a folder.
 */
function namesOf(
  files: readonly string[],
  top: string,
  wanted: readonly string[],
): ReadonlySet<string> {
  const own = identity(path.join(top, ...wanted));
  const starts = new Set(files.map((file) => file.split("/").slice(0, wanted.length).join("/")));
  for (const start of starts) {
    const names = start.split("/");
    if (names.length === wanted.length) {
      if (start === wanted.join("/")) continue;
      const other = identity(path.join(top, start));
      if (own !== undefined && other !== undefined ? other === own : similarNames(names, wanted)) {
        continue;
      }
    }
    starts.delete(start);
  }
  return starts;
}

interface TrackedState {
  /** Tracked files of the state folder but for a `.gitignore`, as the user sees them. */
  files: string[];
  /** The names Git has for the state folder, as `git rm` takes them in the project's folder. */
  folders: string[];
}

/**
 * What Git tracks of the state folder below `root`. `"unreadable"`: in a checkout, but Git can't
 * say (no Git, a damaged index). `undefined`: in no checkout, or in a
 * folder that only lies inside one, which knows none of its files (an unpacked archive).
 *
 * Git is pointed at the checkout's top rather than asked where it is: tracked files can make a
 * folder below look like a repository of its own (`HEAD`, `objects/`, `refs/`), which Git would
 * take, and which tracks nothing.
 */
function trackedState(root: string): TrackedState | "unreadable" | undefined {
  const real = realFolder(root);
  const top = checkoutTop(root);
  if (top === undefined) return undefined;
  const tracked = gitOutput(top, ...checkoutOptions(top), "ls-files", "-z")
    ?.split("\0")
    .filter((file) => file !== "");
  if (tracked === undefined) return "unreadable";
  const parents = path
    .relative(top, real)
    .split(path.sep)
    .filter((name) => name !== "");
  if (parents.length > 0 && namesOf(tracked, top, parents).size === 0) return undefined;

  const starts = namesOf(tracked, top, [...parents, STATE_DIR]);
  const below = `${parents.join("/")}/`;
  const files: string[] = [];
  const folders = new Set<string>();
  for (const file of tracked) {
    const names = file.split("/");
    const start = names.slice(0, parents.length + 1).join("/");
    if (!starts.has(start) || names.at(-1) === ".gitignore") continue;
    const here = parents.length === 0 || file.startsWith(below);
    const cut = here && parents.length > 0 ? below.length : 0;
    files.push(file.slice(cut));
    // `:/` starts at the repository's top folder, where Git has another name for a parent folder.
    folders.add(`${here ? "" : ":/"}${start.slice(cut)}`);
  }
  return { files, folders: [...folders] };
}

/** A name from the repository as a message shows it: cut short, nothing a terminal acts on. */
function shown(name: string): string {
  const chars = [...name];
  return shownPath(chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : name);
}

/**
 * `name` as a shell takes it: quoted when a shell would read something else in it. Double quotes,
 * which cmd.exe knows too, unless the name has something a shell reads inside them.
 */
export function shellName(name: string): string {
  if (/^[\w.:/][\w.:/~-]*$/.test(name)) return name;
  return /["$`%!\\]/.test(name) ? `'${name.replaceAll("'", "'\\''")}'` : `"${name}"`;
}

/** True when `dir` (or what is there instead of a folder) holds more than {@link PLAIN_FILES}. */
function holdsRecords(dir: string): boolean {
  if (!lstatSync(dir).isDirectory()) return true;
  return readdirSync(dir, { withFileTypes: true }).some((entry) =>
    entry.isDirectory()
      ? holdsRecords(path.join(dir, entry.name))
      : !entry.isFile() || !PLAIN_FILES.has(entry.name),
  );
}

/** True when something is at `file`, a link that leads nowhere too. */
function present(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

/**
 * True when `dir`, or a folder in it, has one of the {@link CONNECTING_FILES}, a
 * {@link CLUSTER_RECORD} or a link. The first are looked up by name, so they are found under any name
 * that opens them.
 */
function holdsConnections(dir: string): boolean {
  if (!lstatSync(dir).isDirectory()) return true;
  if (CONNECTING_FILES.some((name) => present(path.join(dir, name)))) return true;
  return readdirSync(dir, { withFileTypes: true }).some(
    (entry) =>
      entry.isSymbolicLink() ||
      CLUSTER_RECORD.test(entry.name) ||
      (entry.isDirectory() && holdsConnections(path.join(dir, entry.name))),
  );
}

/** `root` as the file system spells it. */
function realFolder(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

/** This computer's own folder for the repository (every app and environment is below it). */
function repositoryHome(paths: LocalStatePaths): string {
  const id = projectHomeFolderId(paths);
  return id === undefined ? paths.projectHomeDir : path.join(paths.homeDir, "projects", id);
}

/**
 * The empty folder that says OpsCrew was in the project's folder on this computer before any record
 * was. It is not in the project's home: a recovery copy brings files of that home with it.
 */
function markOf(paths: LocalStatePaths): string {
  return path.join(paths.homeDir, "local-state", sha256Hex(realFolder(paths.root)));
}

const WHAT_THEY_SAY =
  "They say where OpsCrew connects and what it may change, so OpsCrew stopped before it connected or changed anything.";

/**
 * Why OpsCrew does not use the records in `<root>/.opscrew`, or `undefined` when they can be this
 * computer's. Records Git tracks came (or will go) with the repository. Others count when OpsCrew
 * has a folder for the project on this computer or was here before them ({@link claimLocalState}).
 * Without either, Git still settles it for records that lead nowhere, and where Git can't say, only
 * {@link PLAIN_FILES} go on. In a checkout Git can't read, records that lead somewhere stop
 * whatever this computer has: a pull may have brought them. Reads no record.
 */
export function localStateProblem(paths: LocalStatePaths): OpsCrewError | undefined {
  const dir = path.join(paths.root, STATE_DIR);
  if (!present(dir)) return undefined;
  const tracked = trackedState(paths.root);
  const known = typeof tracked === "object";
  if (known && tracked.files.length > 0) {
    const more = tracked.files.length - 3;
    const named = `${tracked.files.slice(0, 3).map(shown).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
    const folders = tracked.folders.map((folder) => shellName(shownPath(folder))).join(" ");
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `The repository at ${paths.root} has OpsCrew's own records in Git (${named}), so they may be someone else's. ${WHAT_THEY_SAY}`,
      {
        hint: `If you set this app up yourself, run \`git rm -r --cached ${folders}\`, then \`npx opscrew init --fix\`, and commit. That keeps the files on this computer, but Git deletes them on every other computer that pulls the commit: bring them back there with \`npx opscrew secrets restore\`. If someone you work with set it up, ask them to do that; don't delete the records yourself. If this is a stranger's repository, run \`git rm -r ${folders}\`, which deletes their records.`,
      },
    );
  }
  const git =
    tracked === "unreadable"
      ? " Git could not say whether they came with the repository (`git status` shows why)."
      : "";
  // A pull can bring such records at any time, so in a checkout nothing but Git clears them.
  if (tracked === "unreadable" && holdsConnections(dir)) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `${dir} has OpsCrew's own records, which may be someone else's.${git} ${WHAT_THEY_SAY}`,
      {
        hint: `Run \`git status\` in ${paths.root} and fix what it reports: install Git if it is missing, or remove a \`.git\` that doesn't belong there. Then run the command again.`,
      },
    );
  }
  const home = repositoryHome(paths);
  const mark = markOf(paths);
  if (existsSync(home) || existsSync(mark)) return undefined;
  if (!(known ? holdsConnections(dir) : holdsRecords(dir))) return undefined;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${dir} has OpsCrew's own records, but nothing on this computer shows that OpsCrew wrote them here, so they may be someone else's.${git} ${WHAT_THEY_SAY}`,
    {
      hint: `If someone else set this app up (a downloaded archive, for example), delete ${dir}. If you did, make the empty folder ${mark}, or, when you moved the app's folder, rename its earlier folder in ${path.dirname(home)} to ${path.basename(home)}. Then run the command again.`,
    },
  );
}

/** Stops with {@link localStateProblem} when there is one. */
export function requireOwnLocalState(paths: LocalStatePaths): void {
  const problem = localStateProblem(paths);
  if (problem !== undefined) throw problem;
}

/**
 * Notes that OpsCrew was in this project's folder while it held no record, or only records Git
 * says it doesn't track and that lead nowhere, so the records written from now on are this
 * computer's. `restored`: the run itself put the records there (a CI job's saved state), so they
 * count too, as long as Git can say that it tracks none of them.
 */
export function claimLocalState(paths: LocalStatePaths, restored = false): void {
  const mark = markOf(paths);
  if (existsSync(mark)) return;
  const dir = path.join(paths.root, STATE_DIR);
  if (present(dir) && holdsRecords(dir)) {
    const tracked = trackedState(paths.root);
    if (typeof tracked !== "object" || tracked.files.length > 0) return;
    if (!restored && holdsConnections(dir)) return;
  }
  try {
    mkdirSync(mark, { recursive: true, mode: 0o700 });
  } catch {
    // A folder that can't be written stops the command that needs it, with its own message.
  }
}
