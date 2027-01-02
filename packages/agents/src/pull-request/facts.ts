/**
 * What a branch of OpsCrew's changes, read from git between the commit it left the base branch at
 * and its head: the plans as they were and are, the credentials rotated, the values its commits
 * name, the images and OpsCrew's own version. Nothing here words or judges it (`describe.ts`).
 */
import { isUserFacingError } from "@opscrew/core";
import { parseMarker, serviceImageChanges, serviceImagesOf } from "@opscrew/iac-templates";
import { type CredentialsRecord, type DeployPlan, parseArtifact } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { MovedImage } from "../shared/files";
import { type CopyCommit, type NewValues, readNewValues, valuesPlace } from "./new-values";

type GitDeps = Pick<PhaseDeps, "paths" | "runner">;

/** A path a commit or pull request changes; `added` when the file is new there, or `removed`. */
export interface PathChange {
  path: string;
  added: boolean;
  removed?: true;
}

/** A plan as one side has it: read, not there, or there and unreadable for this OpsCrew. */
export type PlanSide =
  | { state: "read"; plan: DeployPlan }
  | { state: "missing" }
  | { state: "unreadable" };

/** One environment's plan that the branch changes. */
export interface PlanFacts {
  file: string;
  /** `prod`, `staging`, `<key>/prod`: as the commits name it. */
  place: string;
  was: PlanSide;
  is: PlanSide;
}

/** What a branch, or a commit, changes. */
export interface BranchFacts {
  changes: readonly PathChange[];
  /** The services whose image the changes move. */
  moved: readonly MovedImage[];
  plans: readonly PlanFacts[];
  /** The credentials rotated, by their names in `opscrew rotate`, by environment. */
  rotated: ReadonlyMap<string, readonly string[]>;
  newValues: NewValues;
  /** The branch's own commits; none when they are only about to be made. */
  commits: readonly string[];
  /** The OpsCrew versions that wrote the changed files before and now, when they differ. */
  version?: { was: string; is: string };
  /** Whether this run's commit alone changes all of it. */
  onlyThisRun: boolean;
}

/** Runs `git -C <root> <args>` and returns its output; a failure is an error. */
export async function gitOutput(deps: GitDeps, args: readonly string[]): Promise<string> {
  const result = await deps.runner.run("git", ["-C", deps.paths.root, ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/**
 * The files (of `paths`, by default all) that `git diff <range>` names, each with whether it was
 * added or removed.
 */
export async function changesOf(
  deps: GitDeps,
  range: readonly string[],
  paths: readonly string[] = [],
): Promise<PathChange[]> {
  const out = await gitOutput(deps, [
    "diff",
    "--name-status",
    "--no-renames",
    "--relative",
    ...range,
    "--",
    ...paths,
  ]);
  return out
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [status, path] = line.split("\t");
      return {
        path: path ?? "",
        added: status === "A",
        ...(status === "D" ? { removed: true as const } : {}),
      };
    });
}

/** A file's text at `rev` (`""`: as it is staged); `undefined` when that side doesn't have it. */
async function textAt(deps: GitDeps, rev: string, path: string): Promise<string | undefined> {
  const shown = await deps.runner.run("git", ["-C", deps.paths.root, "show", `${rev}:./${path}`]);
  return shown.exitCode === 0 ? shown.stdout : undefined;
}

/** The services whose image the Compose files and stack templates of `changes` move. */
async function movedImages(
  deps: GitDeps,
  changes: readonly PathChange[],
  from: string,
  to: string,
): Promise<MovedImage[]> {
  const moved: MovedImage[] = [];
  for (const { path, added } of changes) {
    if (added || !/^opscrew\/.*\.ya?ml$/.test(path)) continue;
    const [was, is] = [await textAt(deps, from, path), await textAt(deps, to, path)];
    const images = serviceImageChanges(serviceImagesOf(was ?? ""), serviceImagesOf(is ?? ""));
    moved.push(...images.moved.map((image) => ({ ...image, path })));
  }
  return moved;
}

/** A plan's folder: of an app (`apps/<key>/`), of an environment (`environments/<name>/`). */
const PLAN_FILE = /^opscrew\/(?:apps\/([^/]+)\/)?(?:environments\/([^/]+)\/)?plan\.yaml$/;
const COPY_FILE = /^opscrew\/(?:apps\/([^/]+)\/)?(?:environments\/([^/]+)\/)?secrets\.sops\.json$/;
const CREDENTIALS_FILE = /^opscrew\/(?:apps\/([^/]+)\/)?credentials\.yaml$/;

const placeOf = (app: string | undefined, environment = "prod") =>
  valuesPlace({ ...(app === undefined ? {} : { app }), environment });

/** The environments whose recovery copies are among `paths`. */
const copiesIn = (paths: readonly string[]): string[] =>
  paths.flatMap((path) => {
    const copy = COPY_FILE.exec(path);
    return copy === null ? [] : [placeOf(copy[1], copy[2])];
  });

/** An artefact's text parsed, and whether it was there and readable. */
function planSide(text: string | undefined, file: string): PlanSide {
  if (text === undefined) return { state: "missing" };
  try {
    return { state: "read", plan: parseArtifact("plan", text, file) };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { state: "unreadable" };
  }
}

/** The credentials `is` records as rotated since `was`, by environment; none when unreadable. */
function rotatedSince(
  was: string | undefined,
  is: string | undefined,
  file: string,
): [string, string[]][] {
  const read = (text: string | undefined): CredentialsRecord["environments"] => {
    if (text === undefined) return {};
    try {
      return parseArtifact("credentials", text, file).environments;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      return {};
    }
  };
  const before = read(was);
  return Object.entries(read(is)).flatMap(([environment, entries]): [string, string[]][] => {
    const names = Object.entries(entries).filter(([name, entry]) => {
      const old = before[environment]?.[name];
      return (
        entry.rotatedAt !== undefined &&
        (entry.rotatedAt !== old?.rotatedAt || entry.generation !== old?.generation)
      );
    });
    return names.length === 0 ? [] : [[environment, names.map(([name]) => name)]];
  });
}

/** The most files whose markers say which OpsCrew wrote them: they are all written together. */
const MARKED_FILES = 40;

/** The OpsCrew version most of `paths` are marked with at `rev`. */
async function versionAt(
  deps: GitDeps,
  rev: string,
  paths: readonly string[],
): Promise<string | undefined> {
  const found = await deps.runner.run("git", [
    "-C",
    deps.paths.root,
    "grep",
    "-h",
    "-e",
    "^# opscrew: generator=",
    "-e",
    "^// opscrew: generator=",
    rev,
    "--",
    ...paths,
  ]);
  if (found.exitCode !== 0) return undefined;
  const counts = new Map<string, number>();
  for (const line of found.stdout.split("\n")) {
    const version = parseMarker(line.trimEnd())?.generator;
    if (version !== undefined) counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  return [...counts].sort(([, a], [, b]) => b - a)[0]?.[0];
}

/** The commits after `from` up to HEAD, the oldest first. */
async function commitsSince(
  deps: GitDeps,
  from: string,
): Promise<(CopyCommit & { sha: string })[]> {
  const out = await gitOutput(deps, [
    "log",
    "--reverse",
    "--no-merges",
    "--relative",
    "--name-only",
    "--format=%x1e%H%x1f%B%x1f",
    `${from}..HEAD`,
  ]);
  return out
    .split("\x1e")
    .slice(1)
    .map((commit) => {
      const [sha = "", message = "", files = ""] = commit.split("\x1f");
      return { sha, message, copies: copiesIn(files.split("\n").map((path) => path.trim())) };
    });
}

/** The plans and rotated credentials among `changes`, and the images they move. */
async function contentFacts(
  deps: GitDeps,
  changes: readonly PathChange[],
  from: string,
  to: string,
): Promise<Pick<BranchFacts, "moved" | "plans" | "rotated">> {
  const plans: PlanFacts[] = [];
  const rotated = new Map<string, string[]>();
  for (const { path } of changes) {
    const plan = PLAN_FILE.exec(path);
    const credentials = plan === null ? CREDENTIALS_FILE.exec(path) : null;
    if (plan === null && credentials === null) continue;
    const [was, is] = [await textAt(deps, from, path), await textAt(deps, to, path)];
    if (plan !== null) {
      const place = placeOf(plan[1], plan[2]);
      plans.push({ file: path, place, was: planSide(was, path), is: planSide(is, path) });
    } else {
      for (const [environment, names] of rotatedSince(was, is, path)) {
        rotated.set(placeOf(credentials?.[1], environment), names);
      }
    }
  }
  return { moved: await movedImages(deps, changes, from, to), plans, rotated };
}

/** What the staged changes of `paths` are, for the message of the commit that takes them. */
export async function stagedFacts(
  deps: GitDeps,
  paths: readonly string[],
  message: string,
): Promise<BranchFacts> {
  const changes = await changesOf(deps, ["--cached"], paths);
  return {
    changes,
    ...(await contentFacts(deps, changes, "HEAD", "")),
    newValues: readNewValues([{ message, copies: copiesIn(changes.map(({ path }) => path)) }]),
    commits: [],
    onlyThisRun: true,
  };
}

/**
 * What HEAD changes since it left `base` (a commit or branch); `committed` are the paths this run's
 * own commit changed.
 * @throws Error when git can't tell: no merge base, or a shallow clone.
 */
export async function branchFacts(
  deps: GitDeps,
  base: string,
  committed: readonly string[],
): Promise<BranchFacts> {
  const from = (await gitOutput(deps, ["merge-base", base, "HEAD"])).trim();
  const changes = await changesOf(deps, [from, "HEAD"]);
  const own = new Set(committed);
  const commits = await commitsSince(deps, from);
  const both = changes
    .filter(({ path, added }) => !added && /\.(?:ya?ml|sh|[cm]?js)$|file$/i.test(path))
    .map(({ path }) => path)
    .slice(0, MARKED_FILES);
  const [was, is] =
    both.length === 0
      ? []
      : [await versionAt(deps, from, both), await versionAt(deps, "HEAD", both)];
  return {
    changes,
    ...(await contentFacts(deps, changes, from, "HEAD")),
    newValues: readNewValues(commits),
    commits: commits.map(({ sha }) => sha),
    ...(was !== undefined && is !== undefined && was !== is ? { version: { was, is } } : {}),
    onlyThisRun: changes.every(({ path }) => own.has(path)),
  };
}
