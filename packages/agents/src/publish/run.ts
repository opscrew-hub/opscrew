/**
 * `opscrew publish --to <platform>` (feature 102): creates a private repository on the user's Git
 * host and pushes the current branch to it, after one approval bound to the SHA-256 hash of the
 * destination, the commit and the file list. Everything is read again after the approval, and a
 * difference stops the run. Each step is skipped when it is already done, so a rerun after any
 * failure goes on where the last one stopped. Nothing is ever force-pushed or made public.
 */
import { basename, posix } from "node:path";
import { authorizedGitEnv, type GitClient, gitBasicAuth } from "@opscrew/connector-github";
import type {
  ApprovalRequest,
  AuditKind,
  GitPlatformClient,
  GitPlatformDefinition,
  GitPlatformRemote,
  GitPlatformRepoInfo,
} from "@opscrew/contracts";
import {
  canonicalJson,
  isPlanHash,
  listText,
  OpsCrewError,
  orText,
  plural,
  Redactor,
  sha256Hex,
} from "@opscrew/core";
import { parseGitRemote } from "@opscrew/detect";
import { GIT_PLATFORMS, gitPlatform } from "@opscrew/git-platforms";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { continued } from "../shared/errors";
import {
  type CheckedContents,
  checkContents,
  type PublishContents,
  type PublishSource,
  readContents,
  shownPath,
  withPublishSource,
} from "./contents";

const TITLE = "Publish ";
const HASH_TAIL = /\nPlan hash: ([0-9a-f]{64})$/;
const FIRST_COMMIT = "First commit";

/**
 * True for the approval of `opscrew publish`: a hash-bound `remote-exec` request titled
 * `Publish …` that ends with its own hash. `--approve <hash>` grants it; `--yes` never does.
 */
export function isPublishRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(TITLE) &&
    isPlanHash(request.planHash) &&
    HASH_TAIL.exec(request.details)?.[1] === request.planHash &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

export interface PublishOptions {
  /** `--to`: the Git platform's id. */
  to: string;
  /** `--host`: a self-hosted platform's host; default `<PLATFORM>_HOST`, then the platform's own. */
  host?: string;
  /** `--owner`: a user, organisation or group; default the token's user. */
  owner?: string;
  /** `--name`: the repository's name; default the folder's name. */
  name?: string;
}

export interface PublishedProject {
  platform: string;
  /** The repository's address, without credentials. */
  url: string;
  branch: string;
  /** False when everything was published already. */
  changed: boolean;
  /** What to do next, one sentence each. */
  nextSteps: string[];
}

/** A platform client that can publish. */
type PublishClient = GitPlatformClient &
  Required<Pick<GitPlatformClient, "createRepository" | "repositoryIsEmpty">>;

/** Where the project goes. */
interface Target {
  platform: GitPlatformDefinition;
  client: PublishClient;
  token: string;
  remote: GitPlatformRemote;
  url: string;
  /** The token's user owns it, rather than an organisation or a group. */
  ownAccount: boolean;
}

/** What is already at the destination. */
interface Destination {
  exists: boolean;
  /** The commit its branch is at; absent when the repository is empty or doesn't exist. */
  base?: string;
}

/** Everything the approval is bound to. */
interface Plan {
  contents: PublishContents;
  destination: Destination;
  hasOrigin: boolean;
  hash: string;
}

function refused(message: string, hint: string): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING_CHANGED}`, { hint });
}

function publishClient(client: GitPlatformClient | undefined): client is PublishClient {
  return client?.createRepository !== undefined && client.repositoryIsEmpty !== undefined;
}

/** The platform `id`, when OpsCrew can create a repository there. */
function platformToPublishTo(deps: PhaseDeps, id: string): GitPlatformDefinition {
  const platform = gitPlatform(id.trim().toLowerCase());
  const canPublish = (candidate: GitPlatformDefinition) =>
    publishClient(
      // Only asks which operations there are; the placeholder reaches no host and no redactor.
      candidate.createConnector({ token: "unset", fetch: deps.fetch, redactor: new Redactor() })
        .client,
    );
  if (canPublish(platform)) return platform;
  throw refused(
    `OpsCrew can't publish to ${platform.displayName} yet.`,
    `Choose ${orText(GIT_PLATFORMS.filter(canPublish).map((each) => `--to ${each.id}`))}, or create the repository on ${platform.displayName} yourself, add it with \`git remote add origin <address>\` and push.`,
  );
}

/** The variable that names the user's own host of `platform`. */
const hostVariable = (platform: GitPlatformDefinition) => `${platform.id.toUpperCase()}_HOST`;

/** `raw` without `https://` and a closing slash, in lower case. */
const bareHost = (raw: string) =>
  raw
    .trim()
    .replace(/^https:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();

/** The platform's host to use, as `host` or `host:port`. */
function hostFor(deps: PhaseDeps, platform: GitPlatformDefinition, given?: string): string {
  // A token of a self-hosted platform must not go to the public one, so its host setting counts.
  const setting = deps.env[hostVariable(platform)];
  const raw = given ?? (setting?.trim() ? setting : platform.defaultHost);
  const host = bareHost(raw);
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(host)) {
    throw refused(
      `"${shownPath(raw)}" is not a host OpsCrew can publish to: it needs a name such as git.example.com, reached over https.`,
      "Pass the host alone with --host, without http:// and without a path.",
    );
  }
  return host;
}

/** The repository name a folder's name gives: `Moja aplikacija š` becomes `Moja-aplikacija-s`. */
function nameFromFolder(root: string): string {
  return basename(root)
    .normalize("NFKD")
    .replace(/\p{Mark}+/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

function requireName(value: string, flag: "--name" | "--owner"): string {
  const parts = flag === "--owner" ? value.split("/") : [value];
  if (parts.every((part) => NAME.test(part)) && !/\.git$/i.test(value)) return value;
  throw refused(
    value === ""
      ? "OpsCrew can't make a repository name from this folder's name."
      : `"${shownPath(value)}" can't be used as ${flag === "--name" ? "a repository's name" : "an owner"}.`,
    `Pass ${flag} with letters, digits, dots, dashes and underscores only.`,
  );
}

function remoteUrl(host: string, owner: string, name: string): string {
  return `https://${host}/${owner}/${name}.git`;
}

/** `env` in which `platform` recognises its remotes on any host. */
function envOf(deps: PhaseDeps, platform: GitPlatformDefinition) {
  return { ...deps.env, OPSCREW_GIT_PLATFORM: platform.id };
}

async function openTarget(deps: PhaseDeps, options: PublishOptions): Promise<Target> {
  const platform = platformToPublishTo(deps, options.to);
  const host = hostFor(deps, platform, options.host);
  const name = requireName(options.name?.trim() ?? nameFromFolder(deps.paths.root), "--name");
  const given =
    options.owner === undefined ? undefined : requireName(options.owner.trim(), "--owner");
  const remoteFor = (owner: string): GitPlatformRemote => {
    const remote = platform.parseRemote(remoteUrl(host, owner, name), envOf(deps, platform));
    if (remote?.host === host && remote.owner === owner && remote.repo === name) return remote;
    throw refused(
      `OpsCrew can't publish to ${host}/${owner}/${name} on ${platform.displayName}.`,
      `Check --host and --owner. ${platform.displayName}'s own host is ${platform.defaultHost}.`,
    );
  };
  // Refuses an address the platform doesn't have before the token goes anywhere.
  remoteFor(given ?? "owner");

  // The user named this host, with --host or the platform's setting, so the token is for it.
  const token = await platform.resolveToken(
    { ...deps.env, [hostVariable(platform)]: host },
    deps.runner,
    host,
  );
  const variable = platform.credentials.envVars[0] ?? "";
  if (token === undefined || token.trim() === "") {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `OpsCrew has no ${platform.displayName} token, so it can't publish there. ${NOTHING_CHANGED}`,
      {
        hint: `Create a token that may create repositories (https://docs.opscrew.dev/publish/ lists the permissions) and store it with \`opscrew credentials set ${variable}\`, or set ${orText(platform.credentials.envVars)}. Then run the command again.`,
      },
    );
  }
  const { client } = platform.createConnector({
    token,
    host,
    fetch: deps.fetch,
    redactor: deps.redactor,
    version: deps.version,
  });
  deps.redactor.addLiteral(token, "git-token");
  deps.redactor.addLiteral(gitBasicAuth(token), "git-token");
  if (!publishClient(client)) {
    throw new OpsCrewError("INTERNAL", `${platform.displayName} has no client to publish with.`);
  }
  const user = await client.whoAmI();
  const ownAccount = given === undefined || given.toLowerCase() === user.toLowerCase();
  const remote = remoteFor(ownAccount ? user : given);
  return { platform, client, token, remote, url: remoteUrl(host, remote.owner, name), ownAccount };
}

/** Git with the token, for the one repository of `target`, apart from the project's settings. */
async function authorizedGit(source: PublishSource, target: Target): Promise<GitClient> {
  return source.isolated(
    authorizedGitEnv(await source.isolatedEnv(), {
      url: target.url,
      token: target.token,
      gitDir: source.gitDir,
    }),
  );
}

/** Whether `origin` is set. Stops when it leads anywhere but the destination (FR-10208). */
async function readOrigin(deps: PhaseDeps, source: PublishSource, target: Target) {
  if (!(await source.git.isRepo())) return false;
  const origin = await source.git.remoteUrl("origin");
  if (origin === undefined) return false;
  const { platform, remote } = target;
  const parsed = platform.parseRemote(origin, envOf(deps, platform));
  // An address over SSH has a port of its own, so only an https one is compared with it.
  const web = /^https?:\/\/(?:[^@/]*@)?([^/]+)/i.exec(origin)?.[1];
  const plain = /^http:/i.test(origin);
  const hostName = (host: string) => host.replace(/:\d+$/, "").toLowerCase();
  const found = web ?? parseGitRemote(origin).host ?? "";
  const sameHost =
    web === undefined
      ? hostName(found) === hostName(remote.host)
      : web.toLowerCase() === remote.host;
  if (!plain && sameHost && parsed?.fullPath.toLowerCase() === remote.fullPath.toLowerCase()) {
    return true;
  }
  throw refused(
    `This repository's origin is ${shownPath(parseGitRemote(origin).remoteUrl)}, not ${target.url}, and OpsCrew never changes an existing remote.${plain ? " It also never publishes over http, which would send your login unencrypted." : ""}`,
    "To publish here instead, rename it with `git remote rename origin old-origin`, then run the command again. To publish to where origin points, pass its --to, --host, --owner and --name.",
  );
}

function isPrivate(info: GitPlatformRepoInfo): boolean {
  return info.visibility === undefined ? info.private : info.visibility === "private";
}

function samePath(info: GitPlatformRepoInfo, remote: GitPlatformRemote): boolean {
  return info.fullPath.toLowerCase() === remote.fullPath.toLowerCase();
}

/** What is at the destination; stops when publishing there could overwrite or expose anything. */
async function readDestination(
  source: PublishSource,
  target: Target,
  contents: PublishContents,
): Promise<Destination> {
  const { client, remote, platform, url } = target;
  const label = `${remote.host}/${remote.fullPath}`;
  const empty = await client.repositoryIsEmpty(remote);
  if (empty === undefined) return { exists: false };
  const info = await client.getRepo(remote);
  if (!samePath(info, remote)) {
    throw refused(
      `${label} has moved to ${shownPath(info.fullPath)}.`,
      "Pass its new place with --owner and --name, or choose another --name.",
    );
  }
  if (!isPrivate(info)) {
    throw refused(
      `${label} exists already and isn't private, and OpsCrew publishes only to private repositories.`,
      `Make it private on ${platform.displayName}, or choose another name with --name.`,
    );
  }
  const refs = await (await authorizedGit(source, target)).refsAt(url);
  if (empty && refs.size === 0) return { exists: true };
  const otherName =
    "Choose another name with --name, or bring the two together yourself with `git pull` and `git push`.";
  const base = refs.get(`refs/heads/${contents.branch}`);
  if (base === undefined) {
    throw refused(
      `${label} exists already, isn't empty and has no branch ${shownPath(contents.branch)}, so OpsCrew leaves it alone.`,
      otherName,
    );
  }
  const related =
    contents.commit !== undefined &&
    (base === contents.commit ||
      (await (await source.isolated()).isAncestor(base, contents.commit)));
  if (!related) {
    throw refused(
      `${label} exists already, and its branch ${shownPath(contents.branch)} holds commits this folder doesn't have. OpsCrew never overwrites them.`,
      otherName,
    );
  }
  return { exists: true, base };
}

async function readPlan(deps: PhaseDeps, source: PublishSource, target: Target): Promise<Plan> {
  const contents = await readContents(source);
  const hasOrigin = await readOrigin(deps, source, target);
  const destination = await readDestination(source, target, contents);
  const hash = sha256Hex(
    canonicalJson({
      action: "publish",
      platform: target.platform.id,
      url: target.url,
      branch: contents.branch,
      isRepo: contents.isRepo,
      commit: contents.commit ?? null,
      tree: contents.tree ?? null,
      files: contents.files.map(({ mode, sha, path }) => ({ mode, sha, path })),
      exists: destination.exists,
      base: destination.base ?? null,
      hasOrigin,
    }),
  );
  return { contents, destination, hasOrigin, hash };
}

/** Every file, one line per folder. */
function fileLines(files: readonly { path: string }[]): string[] {
  const folders = new Map<string, string[]>();
  for (const { path } of files) {
    const folder = posix.dirname(path);
    const names = folders.get(folder) ?? [];
    names.push(shownPath(posix.basename(path)));
    folders.set(folder, names);
  }
  return [...folders]
    .sort(([a], [b]) => (a === "." ? -1 : b === "." ? 1 : a < b ? -1 : 1))
    .map(
      ([folder, names]) =>
        `  ${folder === "." ? "(top folder)" : `${shownPath(folder)}/`}: ${names.join(", ")}`,
    );
}

/** Ignored files named one by one in the approval; above it they are counted per folder. */
const MAX_IGNORED_NAMED = 20;

/**
 * The committed files the ignore rules leave out now. Many are counted in as few folders as fit,
 * each as deep as possible, with the commit that first had one of them.
 */
function ignoredLines(ignored: CheckedContents["ignored"]): string[] {
  const at = (commit: string | undefined) => `commit ${(commit ?? "").slice(0, 12)}`;
  if (ignored.length <= MAX_IGNORED_NAMED) {
    return ignored.map(({ path, commit }) => `  ${shownPath(path)}: ${at(commit)}`);
  }
  const grouped = (depth: number) => {
    const folders = new Map<string, CheckedContents["ignored"]>();
    for (const file of ignored) {
      const folder = file.path.split("/").slice(0, -1).slice(0, depth).join("/");
      folders.set(folder, [...(folders.get(folder) ?? []), file]);
    }
    return folders;
  };
  let depth = Math.max(...ignored.map(({ path }) => path.split("/").length - 1), 1);
  let folders = grouped(depth);
  while (folders.size > MAX_IGNORED_NAMED && depth > 1) folders = grouped(--depth);
  return [...folders].map(
    ([folder, files]) =>
      `  ${folder === "" ? "(top folder)" : `${shownPath(folder)}/`}: ${plural(files.length, "file")}, the first in ${at(files[0]?.commit)}`,
  );
}

/** The files left out, with a folder that is left out whole named once. */
function leftOutLines(leftOut: PublishContents["leftOut"]): string[] {
  const lines = leftOut.map(
    ({ path, kind }) =>
      `  ${shownPath(path.replace(/((?:^|\/)\.(?:opscrew|terraform)\/).*$/i, "$1"))}: ${kind}`,
  );
  return [...new Set(lines)];
}

function detailsOf(
  target: Target,
  plan: Plan,
  checked: CheckedContents,
  uncommitted: number,
): string {
  const { platform, remote } = target;
  const { contents, destination, hasOrigin, hash } = plan;
  const { branch, commit, files, leftOut, isRepo } = contents;
  const pushed = commit !== undefined && destination.base === commit;
  const count = commit === undefined ? 1 : checked.commits.length;
  const submodules = files.filter((file) => file.mode === "160000").length;
  const steps = [
    ...(commit !== undefined
      ? []
      : [
          `- ${isRepo ? "Makes" : "Makes this folder a Git repository, with"} a first commit of exactly the files below.`,
        ]),
    destination.exists
      ? "- The repository exists already and is private."
      : "- Creates the repository, private. OpsCrew never makes one public.",
    pushed
      ? "- The branch is there already, so no file is sent."
      : `- Pushes the branch ${shownPath(branch)}: ${plural(count, "commit")}, never forced.`,
    hasOrigin
      ? "- This folder's origin leads there already."
      : `- Adds it to this folder as the remote origin, ${target.url}.`,
  ];
  const notes = [
    ...(uncommitted === 0
      ? []
      : [
          `- ${plural(uncommitted, "file")} with changes you haven't committed: those changes stay on this computer.`,
        ]),
    ...(submodules === 0
      ? []
      : [`- ${plural(submodules, "submodule")}: only the link is sent, not its files.`]),
    ...(checked.usesLfs
      ? ["- Files kept in Git LFS: only their pointers are sent now, not their contents."]
      : []),
    ...(checked.guessesLeftOut === 0
      ? []
      : [
          `- ${plural(checked.guessesLeftOut, "possible secret")} in test code or in files opscrew/scan.yaml ignores: \`opscrew scan\` counts them the same way.`,
        ]),
    ...(checked.binaries === 0
      ? []
      : [
          `- ${plural(checked.binaries, "binary file")}, such as images and archives: OpsCrew can't check them for secrets.`,
        ]),
  ];
  return [
    `Publish this project to ${platform.displayName}:`,
    `- Host: ${remote.host}`,
    `- Owner: ${remote.owner}`,
    `- Repository: ${remote.repo} (private)`,
    `- Branch: ${shownPath(branch)}${commit === undefined ? "" : ` at commit ${commit}`}`,
    "",
    "What OpsCrew does:",
    ...steps,
    ...(notes.length === 0 ? [] : ["", "Good to know:", ...notes]),
    ...(pushed
      ? []
      : [
          "",
          `${plural(files.length, "file")}${commit === undefined ? "" : " in the newest commit; earlier versions in the commits are sent too, and were checked"}:`,
          ...fileLines(files),
        ]),
    ...(checked.ignored.length === 0
      ? []
      : [
          "",
          "Sent too, although your ignore rules leave them out now, because these commits hold them (if one is private, don't approve, and take it out of the history first):",
          ...ignoredLines(checked.ignored),
        ]),
    ...(leftOut.length === 0
      ? []
      : [
          "",
          "Left out, and never sent (add them to .gitignore, so a later commit leaves them out too):",
          ...leftOutLines(leftOut),
        ]),
    "",
    `Plan hash: ${hash}`,
  ].join("\n");
}

/** A push GitHub refused for its workflow files, in plain words; any other error as it is. */
function pushError(error: unknown, target: Target): unknown {
  if (!(error instanceof OpsCrewError)) return error;
  if (/without [`'"]?workflows?[`'"]? (?:scope|permission)/i.test(error.message)) {
    return new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${target.platform.displayName} refused the push: it holds workflow files, and the token has no workflow permission.`,
      {
        hint: "Give the token the workflow scope (on a fine-grained token: Workflows, Read and write).",
        cause: error,
      },
    );
  }
  return error;
}

/** Does what `plan` still needs, in order; `done` collects the finished steps for an error. */
async function carryOut(
  deps: PhaseDeps,
  source: PublishSource,
  target: Target,
  plan: Plan,
  done: string[],
): Promise<void> {
  const { client, remote, platform, url } = target;
  const { contents, destination, hash } = plan;
  const { branch } = contents;
  const label = `${remote.host}/${remote.fullPath}`;
  const audit = (kind: AuditKind, action: string, detail: string) =>
    deps.audit.append({
      kind,
      actor: "opscrew",
      action,
      target: label,
      decision: "approved",
      detail: deps.redactor.redact(`${detail} (${hash})`),
    });

  let { commit } = contents;
  if (commit === undefined) {
    deps.reporter.step("Making the first commit");
    if (!contents.isRepo) {
      await source.git.init(branch);
      done.push("this folder became a Git repository, with a .git folder");
    }
    // Built again with the project's own settings, and used only if it is what was approved.
    const tree = await source.git.treeOf(contents.files.map((file) => file.path));
    if (tree !== contents.tree) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        "The files changed while OpsCrew was making the first commit, or this repository's own Git settings change them, so the commit was not made.",
        { hint: "Make the first commit yourself with `git add` and `git commit`." },
      );
    }
    commit = await source.git.commitFirst(branch, tree, FIRST_COMMIT);
    done.push("the first commit was made");
    await audit("git", "make the first commit", `${commit} on ${branch}`);
  }

  if (!destination.exists) {
    deps.reporter.step(`Creating the private repository ${label}`);
    await audit("provider-call", "create a private repository", label);
    const created = await client.createRepository({
      ...(target.ownAccount ? {} : { owner: remote.owner }),
      name: remote.repo,
    });
    done.push(`the repository ${label} was created`);
    if (!isPrivate(created) || !samePath(created, remote)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${platform.displayName} created ${shownPath(created.fullPath)}${isPrivate(created) ? ", not the repository OpsCrew asked for" : ", but not as private"}, so nothing was pushed to it.`,
        {
          hint: `Check it on ${platform.displayName}: make it private or delete it.`,
        },
      );
    }
  }

  if (destination.base !== commit) {
    deps.reporter.step(`Pushing ${shownPath(branch)} to ${label}`);
    await audit("git", "push", `${commit} to ${branch}`);
    const git = await authorizedGit(source, target);
    try {
      await git.pushCommit(url, commit, branch);
    } catch (error) {
      throw pushError(error, target);
    }
    if ((await git.refsAt(url)).get(`refs/heads/${branch}`) !== commit) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${platform.displayName} accepted the push, but its branch ${shownPath(branch)} isn't at the commit OpsCrew sent.`,
        { hint: "Someone may have pushed to it just now: look at it there." },
      );
    }
    done.push(`the branch ${shownPath(branch)} was pushed`);
  }

  if (!plan.hasOrigin) {
    await source.git.addRemote("origin", url);
    await audit("git", "add the remote origin", url);
  }
}

/** The commands that go on from here (FR-10211). */
async function nextStepsOf(
  deps: PhaseDeps,
  target: Target,
  plan: Plan,
  usesLfs: boolean,
): Promise<string[]> {
  const { platform, remote } = target;
  const { branch } = plan.contents;
  const setting = hostVariable(platform);
  const known =
    remote.host === platform.defaultHost || bareHost(deps.env[setting] ?? "") === remote.host;
  const { phases } = await deps.state.read();
  return [
    ...(known
      ? []
      : [
          `set ${setting}=${remote.host} in your environment, so OpsCrew knows it is your ${platform.displayName} and uses your token there.`,
        ]),
    ...(usesLfs
      ? [`run \`git lfs push origin ${branch}\` to send the files kept in Git LFS.`]
      : []),
    ...(Object.keys(phases).length === 0
      ? [
          "run `opscrew scan` to check the repository for security problems.",
          "then `opscrew analyze`, `opscrew interview` and `opscrew design` to plan the deployment.",
        ]
      : ["run `opscrew status` to see where the deployment stands and what comes next."]),
  ];
}

/** Publishes the project's current branch to a private repository; see the file's comment. */
export async function publishProject(
  deps: PhaseDeps,
  options: PublishOptions,
): Promise<PublishedProject> {
  const target = await openTarget(deps, options);
  const { platform, remote, url } = target;
  const label = `${remote.host}/${remote.fullPath}`;
  return withPublishSource(deps, async (source) => {
    const plan = await readPlan(deps, source, target);
    const { contents, destination, hash } = plan;
    const pushed = contents.commit !== undefined && destination.base === contents.commit;
    const result = async (changed: boolean, usesLfs: boolean): Promise<PublishedProject> => ({
      platform: platform.id,
      url,
      branch: contents.branch,
      changed,
      nextSteps: await nextStepsOf(deps, target, plan, usesLfs),
    });
    if (pushed && plan.hasOrigin) {
      deps.reporter.success(
        `${label} already has the branch ${shownPath(contents.branch)} at its newest commit. ${NOTHING_CHANGED}`,
      );
      return result(false, false);
    }

    let checked: CheckedContents = {
      commits: [],
      guessesLeftOut: 0,
      usesLfs: false,
      ignored: [],
      binaries: 0,
    };
    if (!pushed) {
      deps.reporter.step("Checking the files and the commits for secrets");
      checked = await checkContents(source, contents, destination.base);
    }
    const uncommitted =
      contents.commit === undefined
        ? 0
        : (await source.git.status()).filter(({ path }) => !path.startsWith(".opscrew/")).length;
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `${TITLE}this project to the private repository ${label}`,
      details: detailsOf(target, plan, checked, uncommitted),
      planHash: hash,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The project was not published${approval.reason === undefined ? "" : `: ${approval.reason.replace(/\.$/, "")}`}. ${NOTHING_CHANGED}`,
        {
          hint: `Run the command again and approve it, or in a script pass --approve ${hash}.`,
        },
      );
    }
    await deps.approvals.assertApprovedRemoteExec(hash);
    if ((await readPlan(deps, source, target)).hash !== hash) {
      throw new OpsCrewError(
        "PLAN_NOT_APPROVED",
        `The files, the commit or the repository changed after you approved. ${NOTHING_CHANGED}`,
        { hint: "Run the command again to see what would be sent now." },
      );
    }

    const done: string[] = [];
    try {
      await carryOut(deps, source, target, plan, done);
    } catch (error) {
      throw continued(error, {
        said:
          done.length === 0
            ? "Nothing before that was changed."
            : `Before that, ${listText(done)}.`,
        next: "Then run the same command again: it goes on from there.",
      });
    }
    deps.reporter.success(`Published ${shownPath(contents.branch)} to ${label} (private).`);
    return result(true, checked.usesLfs);
  });
}
