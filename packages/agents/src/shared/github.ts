import {
  GitClient,
  GitHubClient,
  parseGitHubRepo,
  resolveGitHubToken,
} from "@opscrew/connector-github";
import { checkoutEnv, checkoutTop, OpsCrewError } from "@opscrew/core";
import { detectGitPlatform } from "@opscrew/git-platforms";
import type { PhaseDeps } from "../context";
import { detectProjectGitPlatform, gitPlatformConnectorFor } from "./git-platform";

/** What the git and GitHub helpers need from the phase. */
type GitDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">;

/**
 * The app's image within its owner's GitHub Container Registry, as the connector reads it: the
 * repository's name `repo`, and `<repo>/<key>` for the further app `key` (plan-schema's
 * `ghcrImageFor` without `ghcr.io/<owner>/`).
 */
export function ghcrPackage(repo: string, key: string | undefined): string {
  return key === undefined ? repo : `${repo}/${key}`;
}

/** The project's git repository (`git -C <root> …`, never interactive); `git` is the binary. */
export function gitClient(deps: GitDeps, git?: string): GitClient {
  return new GitClient({
    cwd: deps.paths.root,
    runner: deps.runner,
    env: deps.env,
    redactor: deps.redactor,
    ...(git !== undefined ? { git } : {}),
  });
}

/** {@link gitClient}, after stopping plainly when the project is not a git repository. */
export async function requireGitRepo(deps: GitDeps, git?: string): Promise<GitClient> {
  const client = gitClient(deps, git);
  if (!(await client.isRepo())) {
    throw new OpsCrewError("PHASE_PRECONDITION", "This project is not a git repository.", {
      hint: "Run OpsCrew from a clone of your GitHub repository, or run `git init`, commit your code and add your GitHub remote, then try again.",
    });
  }
  return client;
}

/**
 * `owner`/`repo` of the `origin` remote; stops when there is no GitHub remote. `env` says which
 * hosts are self-hosted instances of the other platforms (`GITLAB_HOST`, `FORGEJO_HOST`, …).
 */
export async function githubCoordinates(
  git: GitClient,
  env: PhaseDeps["env"],
): Promise<{ owner: string; repo: string }> {
  const remote = await git.remoteUrl("origin");
  const coordinates = remote ? parseGitHubRepo(remote) : undefined;
  if (!coordinates) {
    const elsewhere = remote ? detectGitPlatform(remote, env) : undefined;
    if (elsewhere !== undefined) {
      const { displayName } = elsewhere.platform;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This repository is on ${displayName}, and OpsCrew does this only for a repository on GitHub so far.`,
        { hint: `OpsCrew's guide on deploying from ${displayName} says what works there.` },
      );
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This repository has no GitHub remote named origin, so there is nowhere to build and deploy from.",
      {
        hint: "Create the repository on GitHub, run `git remote add origin https://github.com/<owner>/<repo>.git`, push, then try again.",
      },
    );
  }
  return coordinates;
}

/** Whether two `owner/repo` are the same name: GitHub doesn't tell the letters' case apart. */
export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Stops when origin is another GitHub repository than `known`, the one `opscrew analyze` wrote down
 * (`owner/repo`). Without a GitHub remote there is nothing to compare.
 */
export async function requireKnownOrigin(
  deps: GitDeps,
  known: string | undefined,
  commands: { analyze: string; again: string },
): Promise<void> {
  if (known === undefined) return;
  const remote = await gitClient(deps)
    .remoteUrl("origin")
    .catch(() => undefined);
  const origin = remote === undefined ? undefined : parseGitHubRepo(remote);
  if (origin === undefined) return;
  const now = `${origin.owner}/${origin.repo}`;
  if (![now, known].every((name) => /^[\w.-]+\/[\w.-]+$/.test(name)) || sameRepo(now, known))
    return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `origin is ${now}, and OpsCrew knows this repository as ${known}. Nothing was changed.`,
    {
      hint: `If this repository is ${known} now, point origin at it. If origin is right, run \`${commands.analyze}\`. Then run \`${commands.again}\` again.`,
    },
  );
}

/**
 * A GitHub client with the user's token (`GITHUB_TOKEN`, `GH_TOKEN` or the GitHub CLI's login),
 * which is registered with the redactor first; `undefined` when there is no token.
 */
export async function githubClientFromToken(
  deps: Pick<PhaseDeps, "env" | "runner" | "redactor" | "fetch" | "version">,
): Promise<GitHubClient | undefined> {
  const token = await resolveGitHubToken(deps.env, deps.runner);
  if (!token) return undefined;
  deps.redactor.addLiteral(token, "github-token");
  return new GitHubClient({
    token,
    fetch: deps.fetch,
    version: deps.version,
    redactor: deps.redactor,
  });
}

/**
 * Whether the project's GitHub repository (the `origin` remote) is private, from GitHub's
 * repository API with the user's token; `undefined` when that is unknown (no GitHub remote, no
 * token, or GitHub did not answer). The interview's signing question then says what signing makes
 * public (FR-1219).
 */
export async function repositoryPrivate(
  deps: GitDeps & Pick<PhaseDeps, "fetch" | "version">,
): Promise<boolean | undefined> {
  try {
    const detected = await detectProjectGitPlatform(deps);
    if (!detected) return undefined;
    const connector = await gitPlatformConnectorFor(
      deps,
      detected.platform,
      detected.remote.host,
      detected.remote,
    );
    return connector.client === undefined
      ? undefined
      : (await connector.client.getRepo(detected.remote)).private;
  } catch {
    return undefined;
  }
}

/**
 * The paths git tracks under `paths` (`git ls-files`; with `deleted`, only those deleted in the
 * working copy), as git lists them. None when `paths` is empty or git fails. Git is pointed at the
 * checkout's top (`checkoutTop`), so tracked files in the project's folder that look like a bare
 * repository are listed, not taken for the repository, with `core.fsmonitor` off, since Git doesn't
 * check who owns a repository it is pointed at.
 */
export async function trackedFiles(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  paths: readonly string[],
  options: { deleted?: boolean } = {},
): Promise<string[]> {
  if (paths.length === 0) return [];
  const args = [
    "-C",
    deps.paths.root,
    "ls-files",
    ...(options.deleted === true ? ["--deleted"] : []),
    "--",
    ...paths,
  ];
  const top = checkoutTop(deps.paths.root);
  const listed =
    top === undefined
      ? await deps.runner.run("git", args)
      : await deps.runner.run("git", args, { env: checkoutEnv(top) });
  if (listed.exitCode !== 0) return [];
  return listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}
