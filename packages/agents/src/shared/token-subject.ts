/**
 * The repository in the subject of the tokens that GitHub gives the app's deploys (issue #753). A
 * managed cloud's login is bound to exactly that subject. GitHub writes it as `repo:acme/shop:…`, or
 * with numeric ids, `repo:acme@12/shop@34:…`, for a repository that was created, renamed or
 * transferred since 15 July 2026 or that asked for it. Only GitHub knows which one it is.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubClient, RepoIdentity } from "@opscrew/connector-github";
import { isUserFacingError, listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget, onGitHub } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { factsOfTarget } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { githubClientFromToken } from "./github";
import { managedCloudName } from "./vps-target";

/** The day from which GitHub gives a new repository the subject with ids. */
const IDS_SINCE = Date.parse("2026-07-15T00:00:00Z");

/** `acme/shop` or `acme@12/shop@34`: nothing else goes into the infrastructure's files. */
const SUBJECT_REPO = /^([\w.-]+)(?:@(\d+))?\/([\w.-]+)(?:@(\d+))?$/;

/** The claims of GitHub's default subject. */
const DEFAULT_CLAIMS = "repo,context";

type SubjectDeps = Pick<
  PhaseDeps,
  "env" | "runner" | "redactor" | "fetch" | "version" | "paths" | "reporter"
>;

export interface TokenSubjectInput {
  readonly plan: Pick<DeployPlan, "target" | "cicd" | "infra">;
  /** The app's GitHub repository (`owner/repo`), when it is known. */
  readonly githubRepo: string | undefined;
  /** GitHub; absent: a client with the user's token. `null`: none. */
  readonly github?: Pick<GitHubClient, "getRepo" | "oidcSubject"> | null | undefined;
  /** The command that goes on after a stop (`opscrew provision --env staging`). */
  readonly again: string;
}

/** The input a cloud's render takes, from what {@link tokenSubjectRepo} gave. */
export function subjectInput({
  githubSubjectRepo,
}: {
  readonly githubSubjectRepo?: string | undefined;
}): { githubSubjectRepo?: string } {
  return githubSubjectRepo === undefined ? {} : { githubSubjectRepo };
}

/** The repository's name in `text`, and whether it has ids; `undefined` for any other text. */
function readSubjectRepo(text: string): { name: string; ids: boolean } | undefined {
  const [, owner, ownerId, repo, repoId] = SUBJECT_REPO.exec(text) ?? [];
  if (owner === undefined || (ownerId === undefined) !== (repoId === undefined)) return undefined;
  return { name: `${owner}/${repo}`, ids: repoId !== undefined };
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The cloud whose login is bound to the subject, in words; `undefined` when none is. */
function boundCloud({ plan }: TokenSubjectInput): string | undefined {
  const { target } = plan;
  if (!isManagedCloudTarget(target) || !onGitHub(plan.cicd)) return undefined;
  return factsOfTarget(target)?.trustsTokenSubject(target) === true
    ? managedCloudName(target.provider)
    : undefined;
}

/**
 * The repository with ids that the infrastructure files on this computer trust, from the provision
 * before. They are where it is remembered: a run without a GitHub token still renders the same.
 */
async function trustedRepo(
  deps: Pick<PhaseDeps, "paths">,
  plan: TokenSubjectInput["plan"],
  githubRepo: string,
): Promise<string | undefined> {
  const dir = join(deps.paths.root, plan.infra.dir);
  const names = await readdir(dir).catch(() => []);
  for (const name of names.filter((one) => one.endsWith(".tf")).sort()) {
    const text = (await readTextIfExists(join(dir, name))) ?? "";
    for (const [, repo = ""] of text.matchAll(/"repo:([^":\s]+):(?:environment|ref):/g)) {
      const read = readSubjectRepo(repo);
      if (read?.ids === true && sameRepo(read.name, githubRepo)) return repo;
    }
  }
  return undefined;
}

/** The stop when GitHub knows the repository under another name than OpsCrew. */
async function renamed(
  deps: SubjectDeps,
  { again }: TokenSubjectInput,
  names: { cloud: string; before: string; now: string },
): Promise<OpsCrewError> {
  const { cloud, before, now } = names;
  const app = await appFlag(deps.paths.root, deps.paths.app);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `GitHub calls this repository ${now} now, and OpsCrew still knows it as ${before}, so ${cloud} would refuse its deploys. Nothing was changed at ${cloud}.`,
    {
      hint: `Run \`git remote set-url origin https://github.com/${now}.git\` and \`opscrew analyze${app}\`, then \`${again}\` again.`,
    },
  );
}

/** What GitHub says the repository is in the subject, or why that can't be read. */
async function askGitHub(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: { cloud: string; githubRepo: string },
): Promise<{ repo: string } | { why: string; identity?: RepoIdentity | undefined }> {
  const { cloud, githubRepo } = at;
  const github = input.github === undefined ? await githubClientFromToken(deps) : input.github;
  if (!github) return { why: "there is no GitHub token here" };
  const [owner = "", name = ""] = githubRepo.split("/");
  let why = "GitHub doesn't show it to your token";
  try {
    const subject = await github.oidcSubject(owner, name);
    const { claimKeys, prefix = `repo:${githubRepo}` } = subject ?? {};
    if (claimKeys !== undefined && claimKeys.join() !== DEFAULT_CLAIMS) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${githubRepo} has a sign-in token format of its own on GitHub${claimKeys.length === 0 ? "" : ` (made of ${listText(claimKeys)})`}, and ${cloud} would refuse its deploys: OpsCrew lets ${cloud} trust GitHub's standard format only. Nothing was changed at ${cloud}.`,
        {
          hint: `Check first whether another service relies on that format. Then go back to the standard one with \`gh api --method PUT repos/${githubRepo}/actions/oidc/customization/sub -F use_default=true\`, and run \`${input.again}\` again.`,
        },
      );
    }
    if (subject !== undefined) {
      const repo = prefix.replace(/^repo:/, "");
      const read = readSubjectRepo(repo);
      if (read !== undefined && read.ids === subject.immutable) {
        if (sameRepo(read.name, githubRepo)) return { repo };
        throw await renamed(deps, input, { cloud, before: githubRepo, now: read.name });
      }
      why = "GitHub's answer has a form OpsCrew doesn't know";
    }
  } catch (error) {
    if (!isUserFacingError(error) || error.code === "PHASE_PRECONDITION") throw error;
    why = error.message.replace(/\.$/, "");
  }
  try {
    return { why, identity: (await github.getRepo(owner, name)).identity };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { why };
  }
}

/** The repository in the subject, and what to tell the user when GitHub didn't say it. */
async function settle(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: { cloud: string; githubRepo: string },
): Promise<{ repo?: string | undefined; warning?: string }> {
  const { cloud, githubRepo } = at;
  const said = await askGitHub(deps, input, at);
  if ("repo" in said) return said;
  const unread = `OpsCrew couldn't read how GitHub names this repository when a deploy signs in (${said.why}).`;
  const fix = `give the GitHub token Actions: Read on ${githubRepo} (or run \`gh auth login\`), then run \`${input.again}\` again.`;
  const { identity } = said;
  if (identity !== undefined && !sameRepo(identity.fullName, githubRepo)) {
    throw await renamed(deps, input, { cloud, before: githubRepo, now: identity.fullName });
  }
  if (identity !== undefined && Date.parse(identity.createdAt) >= IDS_SINCE) {
    const [owner, name] = identity.fullName.split("/");
    const repo = `${owner}@${identity.ownerId}/${name}@${identity.id}`;
    return {
      repo,
      warning: `${unread} It was created after GitHub began to add numbers to the name, so OpsCrew lets ${cloud} trust ${repo}. If ${cloud} refuses a deploy's sign-in, ${fix}`,
    };
  }
  const trusted = await trustedRepo(deps, input.plan, githubRepo);
  if (trusted !== undefined) {
    return {
      repo: trusted,
      warning: `${unread} So ${cloud} goes on trusting ${trusted}, as before. If ${cloud} refuses a deploy's sign-in, ${fix}`,
    };
  }
  return {
    warning: `${unread} So OpsCrew lets ${cloud} trust ${githubRepo}, without the numbers that GitHub adds for a repository that was created, renamed or transferred since 15 July 2026. ${cloud} refuses the deploys of such a repository: for one, ${fix}`,
  };
}

/**
 * The repository as it stands in the subject of the deploys' tokens, for the infrastructure files
 * that a provision renders; `undefined` where no login is bound to it, or where `githubRepo` itself
 * is the best that is known. Warns when GitHub didn't say it.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is changed, when GitHub knows the
 * repository under another name, or writes a subject that OpsCrew's can't match.
 */
export async function tokenSubjectRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
): Promise<string | undefined> {
  const cloud = boundCloud(input);
  const { githubRepo } = input;
  if (cloud === undefined || githubRepo === undefined) return undefined;
  const { repo, warning } = await settle(deps, input, { cloud, githubRepo });
  if (warning !== undefined) deps.reporter.warn(deps.redactor.redact(warning));
  return repo;
}

/**
 * {@link tokenSubjectRepo} for a comparison, which changes nothing: it needs no GitHub token, since
 * the files on this computer hold what a provision settled, and says what would stop a provision.
 */
export async function comparedSubjectRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
): Promise<string | undefined> {
  const cloud = boundCloud(input);
  const { githubRepo } = input;
  if (cloud === undefined || githubRepo === undefined) return undefined;
  try {
    return (await settle(deps, input, { cloud, githubRepo })).repo;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const hint = error instanceof OpsCrewError && error.hint !== undefined ? ` ${error.hint}` : "";
    deps.reporter.warn(deps.redactor.redact(`${error.message}${hint}`));
    return trustedRepo(deps, input.plan, githubRepo);
  }
}
