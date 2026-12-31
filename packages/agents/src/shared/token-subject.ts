/**
 * The repository that a managed cloud's login trusts (issue #753). Most logins are bound to the
 * subject of the tokens that GitHub gives the app's deploys. GitHub writes it as `repo:acme/shop:…`,
 * or with numeric ids, `repo:acme@12/shop@34:…`, for a repository that was created, renamed or
 * transferred since 15 July 2026 or that asked for it. Only GitHub knows which one it is. Other
 * logins compare the repository's name and its own id, which every repository has. The cloud's facts
 * say which form it is (`clouds/repo-trust`).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubClient, RepoIdentity } from "@opscrew/connector-github";
import { isUserFacingError, listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget, onGitHub } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { factsOfTarget } from "../clouds/facts";
import {
  type LoginRepo,
  type RepoTrust,
  readSubjectRepo,
  repoInWords,
  repoWithId,
} from "../clouds/repo-trust";
import type { PhaseDeps } from "../context";
import { githubClientFromToken, sameRepo } from "./github";
import { managedCloudName } from "./vps-target";

/** The day from which GitHub gives a new repository the subject with ids. */
const IDS_SINCE = Date.parse("2026-07-15T00:00:00Z");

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

/** What the steps below work with. */
interface At {
  /** The cloud, in words. */
  readonly cloud: string;
  readonly trust: RepoTrust;
  readonly githubRepo: string;
}

/** The cloud whose login trusts the repository; `undefined` when none does. */
function boundCloud({ plan, githubRepo }: TokenSubjectInput): At | undefined {
  const { target } = plan;
  if (githubRepo === undefined || !isManagedCloudTarget(target) || !onGitHub(plan.cicd)) {
    return undefined;
  }
  const trust = factsOfTarget(target)?.repoTrust(target);
  const cloud = managedCloudName(target.provider);
  if (trust === undefined || cloud === undefined) return undefined;
  return { cloud, trust, githubRepo };
}

/** What the infrastructure files on this computer trust. */
interface Trusted {
  readonly repo: LoginRepo;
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
  trust: RepoTrust,
): Promise<Trusted | undefined> {
  const dir = join(deps.paths.root, plan.infra.dir);
  const names = await readdir(dir).catch(() => []);
  let older: Trusted | undefined;
  for (const name of names.filter((one) => one.endsWith(".tf")).sort()) {
    const text = (await readTextIfExists(join(dir, name))) ?? "";
    for (const repo of trust.inFile(text)) {
      const trusted = { repo, file: `${plan.infra.dir}/${name}` };
      if (repo.id !== undefined) return trusted;
      older ??= trusted;
    }
  }
  return older;
}

/** What GitHub says of the repository; `why` is what couldn't be read. */
interface Said {
  /** The repository, in the form that the login compares. */
  readonly repo?: LoginRepo;
  /** The claims of a subject that isn't GitHub's default one. */
  readonly ownFormat?: readonly string[];
  /** The repository itself, whatever the subject calls it. */
  readonly identity?: RepoIdentity;
  readonly canPush?: boolean;
  readonly why: string;
}

/** What GitHub says of the repository itself, whatever its tokens' subject is. */
async function askGitHubForId(github: Pick<GitHubClient, "getRepo">, name: string): Promise<Said> {
  const [owner = "", repo = ""] = name.split("/");
  try {
    const { canPush, identity } = await github.getRepo(owner, repo);
    if (identity === undefined || readSubjectRepo(identity.fullName)?.name !== identity.fullName) {
      return { canPush, why: "GitHub's answer has a form OpsCrew doesn't know" };
    }
    return { canPush, identity, repo: repoWithId(identity.fullName, `${identity.id}`), why: "" };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { why: error.message.replace(/\.$/, "") };
  }
}

async function askGitHub(
  deps: SubjectDeps,
  { github: given }: TokenSubjectInput,
  { githubRepo, trust }: At,
  trusted: Trusted | undefined,
): Promise<Said> {
  const github = given === undefined ? await githubClientFromToken(deps) : given;
  if (!github) return { why: "there is no GitHub token here" };
  if (trust.by === "id") return askGitHubForId(github, githubRepo);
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
  // Nothing changes, or both ids are known: nothing else is needed.
  const { repo } = said;
  if (repo !== undefined && repo.text === trusted?.repo.text) return said;
  if (repo?.id !== undefined && trusted?.repo.id !== undefined) return said;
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
    const { repo: _unconfirmed, ...rest } = said;
    return repo === undefined ? said : { ...rest, why: error.message.replace(/\.$/, "") };
  }
}

const stop = (cloud: string, why: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${why} Nothing was changed at ${cloud}.`, { hint });

const analyzeCommand = async ({ paths }: Pick<PhaseDeps, "paths">) =>
  `\`opscrew analyze${await appFlag(paths.root, paths.app)}\``;

/** Stops for another repository than the trusted one, and for a subject OpsCrew can't match. */
async function requireSameRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: At & { trusted: Trusted | undefined; said: Said },
): Promise<void> {
  const { cloud, trust, githubRepo, trusted, said } = at;
  const { again } = input;
  const analyze = await analyzeCommand(deps);
  const { identity } = said;
  const now = said.repo?.name ?? identity?.fullName ?? githubRepo;
  const id = said.repo?.id ?? (identity === undefined ? undefined : String(identity.id));
  if (trusted?.repo.id !== undefined && id !== undefined && id !== trusted.repo.id) {
    const known = trust.by === "id" ? repoInWords(trusted.repo) : trusted.repo.text;
    throw stop(
      cloud,
      `GitHub's ${now} is another repository now than the one ${cloud} trusts (${known}).`,
      `If yours was renamed or transferred, point origin at its new address and run ${analyze}, then \`${again}\` again. If ${now} is your own copy of it, or you deleted it on GitHub and made it again yourself, delete ${trusted.file} and run \`${again}\` again.`,
    );
  }
  if (!sameRepo(now, githubRepo)) {
    throw stop(
      cloud,
      `GitHub calls this repository ${now} now, and OpsCrew still knows it as ${githubRepo}, so ${cloud} would refuse its deploys.`,
      `Point origin at ${now} and run ${analyze}, then \`${again}\` again.`,
    );
  }
  const { ownFormat } = said;
  if (ownFormat !== undefined) {
    throw stop(
      cloud,
      `${githubRepo} has a sign-in token format of its own on GitHub${ownFormat.length === 0 ? "" : ` (made of ${listText(ownFormat)})`}, and ${cloud} would refuse its deploys: OpsCrew lets ${cloud} trust GitHub's standard format only.`,
      `Check first whether another service relies on that format. Then go back to the standard one with \`gh api --method PUT repos/${githubRepo}/actions/oidc/customization/sub -F use_default=true\`, and run \`${again}\` again.`,
    );
  }
}

/** The repository to trust, and what to tell the user when GitHub didn't say it. */
async function settle(
  deps: SubjectDeps,
  input: TokenSubjectInput,
  at: At,
): Promise<{ repo: string; warning?: string }> {
  const { cloud, githubRepo } = at;
  const trusted = await trustedRepo(deps, input.plan, at.trust);
  const said = await askGitHub(deps, input, at, trusted);
  await requireSameRepo(deps, input, { ...at, trusted, said });
  // The files keep what they have until a token that can push adds the id.
  if (
    at.trust.by === "id" &&
    said.canPush === false &&
    trusted !== undefined &&
    trusted.repo.id === undefined &&
    sameRepo(trusted.repo.name, githubRepo)
  ) {
    return {
      repo: trusted.repo.text,
      warning: `${cloud} goes on checking the repository's name and the environment, as before. It checks the ID of ${githubRepo} on GitHub as well once \`${input.again}\` runs with a GitHub token that can push to ${githubRepo} (or after \`gh auth login\`).`,
    };
  }
  const settled = await subjectRepo(input, { ...at, trusted, said });
  // A login that has no id yet is only given to a repository that is surely the user's.
  const changes = settled.repo !== trusted?.repo.text;
  if (trusted?.repo.id === undefined && changes && said.canPush === false) {
    throw stop(
      cloud,
      `OpsCrew can't confirm that ${githubRepo} is your repository, and ${cloud} would accept its deploys: your GitHub token may only read it, or GitHub doesn't report what the token may do there.`,
      `If it is yours, use a token that can push to it (or run \`gh auth login\`), then run \`${input.again}\` again. If it isn't, point origin at your own repository and run ${await analyzeCommand(deps)} first.`,
    );
  }
  return settled;
}

/** What {@link settle} gives, from what the files trust and what GitHub says. */
async function subjectRepo(
  input: TokenSubjectInput,
  at: At & { trusted: Trusted | undefined; said: Said },
): Promise<{ repo: string; warning?: string }> {
  const { cloud, trust, githubRepo, trusted, said } = at;
  const { identity } = said;
  // An answer without ids, where the files have them, needs the repository's id to be compared.
  const compared = trusted?.repo.id === undefined || (said.repo?.id ?? identity?.id) !== undefined;
  if (said.repo !== undefined && compared) return { repo: said.repo.text };
  const unread = `OpsCrew couldn't read how GitHub names this repository when a deploy signs in (${said.why}).`;
  const fix = `give the GitHub token Actions: Read on ${githubRepo} (or run \`gh auth login\`), then run \`${input.again}\` again.`;
  const sameName = trusted !== undefined && sameRepo(trusted.repo.name, githubRepo);
  const hadIds = trusted?.repo.id !== undefined;
  if (hadIds && !sameName && identity === undefined) {
    throw stop(
      cloud,
      `The infrastructure files trust ${trusted.repo.name}, and this repository is ${githubRepo}. OpsCrew couldn't ask GitHub whether it is the same one (${said.why}).`,
      `Set a GitHub token that can read ${githubRepo} (or run \`gh auth login\`), so OpsCrew can tell whether it is the same repository, then run \`${input.again}\` again.`,
    );
  }
  if (hadIds && sameName) {
    const { text: repo } = trusted.repo;
    // Its id is known, and nothing else could have changed under the same name.
    if (trust.by === "id") return { repo };
    return {
      repo,
      warning: `${unread} So ${cloud} goes on trusting ${repo}, as before. If ${cloud} refuses a deploy's sign-in, ${fix}`,
    };
  }
  if (trust.by === "id") {
    const repo = sameName ? trusted.repo.text : githubRepo;
    return {
      repo,
      warning: `OpsCrew couldn't read the ID of ${githubRepo} on GitHub (${said.why}), so ${cloud} checks the repository's name and the environment only. Set a GitHub token that can push to ${githubRepo} (or run \`gh auth login\`), then run \`${input.again}\` again, and it checks the ID as well.`,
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
 * The repository in the form that the cloud's login compares ({@link RepoTrust.by}), for the
 * infrastructure files that a provision renders; `undefined` where no login trusts it. Warns when
 * GitHub didn't say it.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is changed, when it may be someone
 * else's repository, when GitHub knows it under another name, or when it writes a subject that
 * OpsCrew's can't match.
 */
export async function tokenSubjectRepo(
  deps: SubjectDeps,
  input: TokenSubjectInput,
): Promise<string | undefined> {
  const at = boundCloud(input);
  if (at === undefined) return undefined;
  const { repo, warning } = await settle(deps, input, at);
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
  const at = boundCloud(input);
  if (at === undefined) return undefined;
  try {
    return (await settle(deps, input, at)).repo;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const hint = error instanceof OpsCrewError && error.hint !== undefined ? ` ${error.hint}` : "";
    deps.reporter.warn(deps.redactor.redact(`${error.message}${hint}`));
    return (await trustedRepo(deps, input.plan, at.trust))?.repo.text;
  }
}

/**
 * What the approval of an infrastructure plan says when it changes whose deploys may sign in: the
 * repository before and after, from the plan itself, so also for a plan that an earlier run saved.
 */
export function subjectChangeText(
  planJson: unknown,
  trust: RepoTrust | undefined,
): string | undefined {
  if (trust === undefined) return undefined;
  const { resource_changes: all } = (planJson ?? {}) as { resource_changes?: unknown };
  const changes = (Array.isArray(all) ? all : []).map(
    (one: { change?: { before?: unknown; after?: unknown } } | null) => one?.change,
  );
  const side = (which: "before" | "after") =>
    new Map(
      changes.flatMap((change) => trust.inPlan(change?.[which])).map((repo) => [repo.text, repo]),
    );
  const [before, after] = [side("before"), side("after")];
  const gone = [...before.keys()].filter((one) => !after.has(one));
  const added = [...after.values()].filter(({ text }) => !before.has(text));
  const [first] = added;
  if (first === undefined || gone.length === 0) return undefined;
  if (first.id !== undefined && gone.join() === added.map(({ name }) => name).join()) {
    return `From this plan on, a deploy's sign-in is also checked for the ID of ${first.name} on GitHub (${first.id}). Its deploys go on working.`;
  }
  return `This plan changes whose deploys may sign in: ${listText(gone)} until now, ${listText(added.map(({ text }) => text))} from then on.`;
}
