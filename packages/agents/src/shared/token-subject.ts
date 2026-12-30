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

/** A repository as a subject has it: `text` is `name`, with the ids in it when it has them. */
interface SubjectRepo {
  readonly text: string;
  readonly name: string;
  /** The repository's own id, which it keeps when it is renamed or transferred. */
  readonly id?: string;
}

/** The repository that `text` is; `undefined` for any other text. */
function readSubjectRepo(text: string): SubjectRepo | undefined {
  const [, owner, ownerId, repo, id] = SUBJECT_REPO.exec(text) ?? [];
  if (owner === undefined || (ownerId === undefined) !== (id === undefined)) return undefined;
  return { text, name: `${owner}/${repo}`, ...(id === undefined ? {} : { id }) };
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

/** What the infrastructure files on this computer trust. */
interface Trusted {
  readonly repo: SubjectRepo;
  /** The file that says it, from the repository's root. */
  readonly file: string;
}

/**
 * The repository that the infrastructure files on this computer trust, from the provision before:
 * the one with ids when there is one. They are where it is remembered, so a run without a GitHub
 * token renders the same, and a repository that took over the name is told from the user's own.
 */
async function trustedRepo(
  deps: Pick<PhaseDeps, "paths">,
  plan: TokenSubjectInput["plan"],
): Promise<Trusted | undefined> {
  const dir = join(deps.paths.root, plan.infra.dir);
  const names = await readdir(dir).catch(() => []);
  let older: Trusted | undefined;
  for (const name of names.filter((one) => one.endsWith(".tf")).sort()) {
    const text = (await readTextIfExists(join(dir, name))) ?? "";
    for (const [, found = ""] of text.matchAll(/"repo:([^":\s]+):(?:environment|ref):/g)) {
      const repo = readSubjectRepo(found);
      if (repo === undefined) continue;
      const trusted = { repo, file: `${plan.infra.dir}/${name}` };
      if (repo.id !== undefined) return trusted;
      older ??= trusted;
    }
  }
  return older;
}

/** What GitHub says of the repository; `why` is what couldn't be read. */
interface Said {
  /** The repository in the subject. */
  readonly repo?: SubjectRepo;
  /** The claims of a subject that isn't GitHub's default one. */
  readonly ownFormat?: readonly string[];
  /** The repository itself, whatever the subject calls it. */
  readonly identity?: RepoIdentity;
  readonly canPush?: boolean;
  readonly why: string;
}

async function askGitHub(
  deps: SubjectDeps,
  { github: given }: TokenSubjectInput,
  githubRepo: string,
  trusted: Trusted | undefined,
): Promise<Said> {
  const github = given === undefined ? await githubClientFromToken(deps) : given;
  if (!github) return { why: "there is no GitHub token here" };
  const [owner = "", name = ""] = githubRepo.split("/");
  let said: Said = { why: "GitHub doesn't show it to your token" };
  try {
    const subject = await github.oidcSubject(owner, name);
    if (subject !== undefined) {
      const { claimKeys, immutable, prefix = `repo:${githubRepo}` } = subject;
      const repo = readSubjectRepo(prefix.replace(/^repo:/, ""));
      const known = repo !== undefined && (repo.id !== undefined) === immutable;
      said = {
        ...(known
          ? { repo, why: "GitHub didn't say which repository has the name now" }
          : { why: "GitHub's answer has a form OpsCrew doesn't know" }),
        ...(claimKeys !== undefined && claimKeys.join() !== DEFAULT_CLAIMS
          ? { ownFormat: claimKeys }
          : {}),
      };
    }
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    said = { why: error.message.replace(/\.$/, "") };
  }
  // Both ids are known: nothing else is needed to tell whether it is the same repository.
  if (said.repo?.id !== undefined && trusted?.repo.id !== undefined) return said;
  try {
    const { canPush, identity } = await github.getRepo(owner, name);
    const named = identity === undefined ? undefined : readSubjectRepo(identity.fullName);
    return {
      ...said,
      canPush,
      ...(identity !== undefined && named !== undefined && named.id === undefined
        ? { identity }
        : {}),
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    // Whose repository it is can't be told, so what the subject says isn't used either.
    const { repo, ...rest } = said;
    return repo === undefined ? rest : { ...rest, why: error.message.replace(/\.$/, "") };
  }
}

/** Stops for a repository that may not be the user's, or whose subject OpsCrew can't match. */
async function requireOwnRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: { cloud: string; githubRepo: string; trusted: Trusted | undefined; said: Said },
): Promise<void> {
  const { cloud, githubRepo, trusted, said } = at;
  const { again } = input;
  const stop = (why: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${why} Nothing was changed at ${cloud}.`, { hint });
  const analyze = `\`opscrew analyze${await appFlag(deps.paths.root, deps.paths.app)}\``;
  const { identity } = said;
  const now = said.repo?.name ?? identity?.fullName ?? githubRepo;
  const id = said.repo?.id ?? (identity === undefined ? undefined : String(identity.id));
  if (trusted?.repo.id !== undefined && id !== undefined && id !== trusted.repo.id) {
    throw stop(
      `GitHub's ${now} is another repository now than the one ${cloud} trusts (${trusted.repo.text}).`,
      `If yours was renamed or transferred, point origin at its new address and run ${analyze}, then \`${again}\` again. If you deleted it on GitHub and made it again yourself, delete ${trusted.file} and run \`${again}\` again.`,
    );
  }
  if (!sameRepo(now, githubRepo)) {
    throw stop(
      `GitHub calls this repository ${now} now, and OpsCrew still knows it as ${githubRepo}, so ${cloud} would refuse its deploys.`,
      `Point origin at ${now} and run ${analyze}, then \`${again}\` again.`,
    );
  }
  if (trusted?.repo.id === undefined && said.canPush === false) {
    throw stop(
      `Your GitHub token can read ${now} but can't push to it, so OpsCrew can't tell that it is your repository, and ${cloud} would accept its deploys.`,
      `If it is yours, use a token that can push to it (or run \`gh auth login\`), then run \`${again}\` again. If it isn't, point origin at your own repository and run ${analyze} first.`,
    );
  }
  const { ownFormat } = said;
  if (ownFormat !== undefined) {
    throw stop(
      `${githubRepo} has a sign-in token format of its own on GitHub${ownFormat.length === 0 ? "" : ` (made of ${listText(ownFormat)})`}, and ${cloud} would refuse its deploys: OpsCrew lets ${cloud} trust GitHub's standard format only.`,
      `Check first whether another service relies on that format. Then go back to the standard one with \`gh api --method PUT repos/${githubRepo}/actions/oidc/customization/sub -F use_default=true\`, and run \`${again}\` again.`,
    );
  }
}

/** The repository in the subject, and what to tell the user when GitHub didn't say it. */
async function settle(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: { cloud: string; githubRepo: string; trusted: Trusted | undefined },
): Promise<{ repo: string; warning?: string }> {
  const { cloud, githubRepo, trusted } = at;
  const said = await askGitHub(deps, input, githubRepo, trusted);
  await requireOwnRepo(deps, input, { ...at, said });
  const { identity } = said;
  // An answer without ids, where the files have them, needs the repository's id to be compared.
  const compared = trusted?.repo.id === undefined || (said.repo?.id ?? identity?.id) !== undefined;
  if (said.repo !== undefined && compared) return { repo: said.repo.text };
  const unread = `OpsCrew couldn't read how GitHub names this repository when a deploy signs in (${said.why}).`;
  const fix = `give the GitHub token Actions: Read on ${githubRepo} (or run \`gh auth login\`), then run \`${input.again}\` again.`;
  const sameName = trusted !== undefined && sameRepo(trusted.repo.name, githubRepo);
  const hadIds = trusted?.repo.id !== undefined;
  // Without GitHub, the ids in the files stay, also under a name the repository had before.
  if (hadIds && (sameName || identity === undefined)) {
    const { text: repo } = trusted.repo;
    return {
      repo,
      warning: `${unread} So ${cloud} goes on trusting ${repo}, as before. If ${cloud} refuses a deploy's sign-in, ${fix}`,
    };
  }
  if (identity !== undefined && (hadIds || Date.parse(identity.createdAt) >= IDS_SINCE)) {
    const [owner, name] = identity.fullName.split("/");
    const repo = `${owner}@${identity.ownerId}/${name}@${identity.id}`;
    const since = hadIds ? "was renamed or transferred" : "was created";
    return {
      repo,
      warning: `${unread} It ${since} after GitHub began to add numbers to the name, so OpsCrew lets ${cloud} trust ${repo}. If ${cloud} refuses a deploy's sign-in, ${fix}`,
    };
  }
  // The clouds compare the letters' case too, and the remote may have it wrong.
  const repo = (sameName ? trusted.repo.text : identity?.fullName) ?? githubRepo;
  return {
    repo,
    warning: `${unread} So OpsCrew lets ${cloud} trust ${repo}, without the numbers that GitHub adds for a repository that was created, renamed or transferred since 15 July 2026. ${cloud} refuses the deploys of such a repository: for one, ${fix}`,
  };
}

/**
 * The repository as it stands in the subject of the deploys' tokens, for the infrastructure files
 * that a provision renders; `undefined` where no login is bound to it. Warns when GitHub didn't say
 * it, and says when it isn't the one trusted until now.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is changed, when it may be someone
 * else's repository, when GitHub knows it under another name, or when it writes a subject that
 * OpsCrew's can't match.
 */
export async function tokenSubjectRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
): Promise<string | undefined> {
  const cloud = boundCloud(input);
  const { githubRepo } = input;
  if (cloud === undefined || githubRepo === undefined) return undefined;
  const trusted = await trustedRepo(deps, input.plan);
  const { repo, warning } = await settle(deps, input, { cloud, githubRepo, trusted });
  if (warning !== undefined) deps.reporter.warn(deps.redactor.redact(warning));
  if (trusted !== undefined && trusted.repo.text !== repo) {
    deps.reporter.info(
      `The repository whose deploys ${cloud} lets in changes: ${trusted.repo.text} until now, ${repo} from this plan on.`,
    );
  }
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
  const trusted = await trustedRepo(deps, input.plan);
  try {
    return (await settle(deps, input, { cloud, githubRepo, trusted })).repo;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const hint = error instanceof OpsCrewError && error.hint !== undefined ? ` ${error.hint}` : "";
    deps.reporter.warn(deps.redactor.redact(`${error.message}${hint}`));
    return trusted?.repo.text;
  }
}
