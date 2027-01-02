/**
 * A signed release's tag on this computer and at the Git host (feature 123, FR-12310, FR-12313): made by
 * the user's own Git with their key, checked here as the app's server checks it, and pushed. What the Git
 * host lists is only read for the numbers that are taken.
 */
import { keyFingerprint } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  parseReleaseTagMessage,
  releaseTagMessage,
  releaseTagName,
  type SignedRelease,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { harmless } from "../show";
import {
  keyInSignature,
  type RunGit,
  requireSshSigning,
  settingsEnv,
  signerOf,
  signTagOf,
} from "./signing-key";

/** How long a signed release may wait for the server (FR-12310). */
export const VALID_HOURS = 24;

/**
 * The widest gap between two releases' numbers. Whoever can push a tag, or is the Git host, could
 * otherwise end the releases with one high number that nobody signed.
 */
const MOST_STEP = 1000;

/** Above it, the setup starts a new deployment: a tag's number has at most nine digits. */
const MAX_NUMBER = 900_000_000;

/** A release as its tag says it, signed by one of the plan's keys. */
export interface SignedTag extends SignedRelease {
  /** The tag's own id, and its name in the repository. */
  id: string;
  name: string;
  commit: string;
  /** When it was signed, by the clock of the computer that did. */
  made: Date;
  /** The key's name in the plan. */
  key: string;
}

type TagDeps = Pick<PhaseDeps, "paths" | "runner" | "terminal" | "env" | "reporter" | "redactor">;

/** Git in the project, with the user's own settings. */
const projectGit =
  (deps: TagDeps): RunGit =>
  (args, { runner = deps.runner, env, input, timeoutMs = 120_000 } = {}) =>
    runner.run("git", args, {
      cwd: deps.paths.root,
      env: { ...deps.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", ...env },
      timeoutMs,
      maxOutputBytes: 64 * 1024 * 1024,
      ...(input === undefined ? {} : { input }),
    });

const keysOf = (plan: DeployPlan) => plan.environment?.signedReleases?.keys ?? [];

/** The last lines of what Git said, harmless, and without a login in the repository's address. */
const said = (deps: TagDeps, stderr: string): string =>
  deps.redactor
    .redact(stderr)
    .replace(/:\/\/[^/@\s]+@/g, "://")
    .trim()
    .split(/\r?\n/)
    .slice(-3)
    .map((line) => harmless(line))
    .join(" ")
    .replace(/\.$/, "") || "it gave no reason";

/** The numbers of an environment's release tags, each with its tag's id. */
export type Tags = ReadonlyMap<number, string>;

function tagsIn(text: string, prefix: string): Map<number, string> {
  const found = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const [id = "", name = ""] = line.split(/\s+/);
    const number = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) && /^[1-9]\d{0,8}$/.test(number)) {
      found.set(Number(number), id);
    }
  }
  return found;
}

const refPrefix = (plan: DeployPlan) => `refs/tags/${releaseTagName(plan, 0).slice(0, -1)}`;

/** The name of a remote that only these commands have. */
const PUSH_REMOTE = "opscrew-push";

/**
 * Where a push of this project goes, so that what is listed is what is pushed to. An address of its own
 * for pushes may hold a login, which no command line shows.
 */
async function pushTarget(git: RunGit): Promise<{ name: string; env: Record<string, string> }> {
  const url = async (...kind: string[]) =>
    (await git(["remote", "get-url", ...kind, "origin"])).stdout.trim();
  const pushed = await url("--push");
  if (pushed === "" || pushed === (await url())) return { name: "origin", env: {} };
  return { name: PUSH_REMOTE, env: settingsEnv([[`remote.${PUSH_REMOTE}.url`, pushed]]) };
}

/** The part of a repository's address that names it at its host: `owner/repo`. */
const repositoryPath = (url: string): string =>
  url
    .replace(/^[a-z+]+:\/\/[^/]*\//i, "")
    .replace(/^[^/]*:/, "")
    .replace(/^\/+/, "")
    .replace(/(?:\.git)?\/*$/, "")
    .toLowerCase();

/** The repository a push of this project goes to, when it isn't the one the server reads. */
export async function pushesElsewhere(
  deps: TagDeps,
  plan: DeployPlan,
): Promise<string | undefined> {
  const { stdout } = await projectGit(deps)(["remote", "get-url", "--push", "origin"]);
  const there = repositoryPath(stdout.trim());
  return there === repositoryPath(plan.deployment.signedReleases?.repository ?? "")
    ? undefined
    : harmless(there);
}

/**
 * The release tags of `plan`'s environment here and at the Git host.
 * @throws OpsCrewError `COMMAND_FAILED` when the Git host can't be read.
 */
export async function releaseTags(
  deps: TagDeps,
  plan: DeployPlan,
  flags: string,
): Promise<{ here: Tags; there: Tags }> {
  const git = projectGit(deps);
  const prefix = refPrefix(plan);
  const local = await git(["for-each-ref", "--format=%(objectname) %(refname)", prefix]);
  const { name, env } = await pushTarget(git);
  const remote = await git(["ls-remote", "--refs", "--tags", "--", name, `${prefix}*`], { env });
  if (remote.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Git couldn't read the release tags at the Git host: ${said(deps, remote.stderr)}. Nothing was signed, and nothing was changed.`,
      {
        hint: `The app's server takes signed releases from the Git host alone. While it doesn't answer, \`opscrew release${flags}\` releases over SSH without it.`,
      },
    );
  }
  return { here: tagsIn(local.stdout, prefix), there: tagsIn(remote.stdout, prefix) };
}

/**
 * The number of the next release: above the last one the server tried, and above the tags there are. A
 * tag far above the others is no release that OpsCrew signed, and counts for nothing.
 */
export function nextNumber(tried: number, taken: Iterable<number>): number {
  let last = tried;
  for (const number of [...taken].sort((a, b) => a - b)) {
    if (number - last > MOST_STEP) break;
    if (number > last) last = number;
  }
  return last + 1;
}

/** @throws OpsCrewError `PHASE_PRECONDITION` when the numbers are used up. */
export function requireNumber(number: number, flags: string): number {
  if (number <= MAX_NUMBER) return number;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The numbers of this deployment's signed releases are nearly used up. Nothing was signed.",
    { hint: `\`opscrew provision${flags}\` starts a new deployment, whose numbers begin anew.` },
  );
}

const TAG =
  /^object ([0-9a-f]{40}|[0-9a-f]{64})\ntype commit\ntag (\S+)\ntagger [^\n]* (\d{1,10}) [+-]\d{4}\n\n([^\n]*)\n-----BEGIN SSH SIGNATURE-----\n/;

/**
 * Release `number` from its tag in this repository, when everything the server asks of a tag's text and
 * signature holds; `undefined` for any other tag, and for none.
 */
export async function readSignedTag(
  deps: TagDeps,
  plan: DeployPlan,
  number: number,
): Promise<SignedTag | undefined> {
  const git = projectGit(deps);
  const name = releaseTagName(plan, number);
  const found = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${name}`]);
  const id = found.stdout.trim();
  if (found.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(id)) return undefined;
  const { stdout } = await git(["cat-file", "tag", id]);
  const [, commit, named, made, text = ""] = TAG.exec(stdout) ?? [];
  const release = parseReleaseTagMessage(text);
  if (commit === undefined || release === undefined || named !== name) return undefined;
  if (release.number !== number) return undefined;
  if (release.deployment !== plan.deployment.signedReleases?.id) return undefined;
  const signer = await signerOf(git, id, keysOf(plan));
  if (!("name" in signer)) return undefined;
  return { ...release, id, name, commit, made: new Date(Number(made) * 1000), key: signer.name };
}

/** Takes the tag `name` off this computer. */
export async function dropTag(deps: TagDeps, { name }: Pick<SignedTag, "name">): Promise<void> {
  await projectGit(deps)(["tag", "-d", name]);
}

/**
 * Signs release `number` of `commit` with the user's own Git, and checks it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when Git makes no signature that the server would take; no
 * tag is left then.
 */
export async function signTag(
  deps: TagDeps & Pick<PhaseDeps, "clock">,
  plan: DeployPlan,
  release: Pick<SignedRelease, "number" | "action"> & { commit: string },
  flags: string,
): Promise<SignedTag> {
  await requireSshSigning(deps);
  const git = projectGit(deps);
  const { number, action, commit } = release;
  const name = releaseTagName(plan, number);
  const message = releaseTagMessage({
    deployment: plan.deployment.signedReleases?.id ?? "",
    number,
    action,
    expires: new Date(deps.clock.now().getTime() + VALID_HOURS * 3_600_000),
  });
  await signTagOf(deps, git, { name, message, commit, what: `release ${number}` });
  const tag = await readSignedTag(deps, plan, number);
  if (tag !== undefined && tag.commit === commit && tag.action === action) return tag;
  const publicKey = keyInSignature((await git(["cat-file", "tag", `refs/tags/${name}`])).stdout);
  const keys = keysOf(plan);
  const signer = await signerOf(git, `refs/tags/${name}`, keys);
  await dropTag(deps, { name });
  const names = listText(keys.map((key) => key.name));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    publicKey === undefined || "name" in signer
      ? "Git on this computer made no tag that the app's server would take for a release. Nothing was pushed."
      : `Git on this computer signs with the key ${keyFingerprint(publicKey)}, and the app's server takes only ${names}. Nothing was pushed.`,
    {
      hint: `Sign with one of them: \`git config user.signingkey <its .pub file>\`. Or let this one release too: \`opscrew release keys${flags} --add <name>\`.`,
    },
  );
}

/** Pushes `tag`, with the commits that the Git host doesn't have yet. @throws OpsCrewError `COMMAND_FAILED`. */
export async function pushTag(
  deps: TagDeps,
  tag: Pick<SignedTag, "id" | "name" | "number" | "expires">,
  command: string,
): Promise<void> {
  const git = projectGit(deps);
  const ref = `refs/tags/${tag.name}`;
  const { name, env } = await pushTarget(git);
  const pushed = await git(
    ["push", "--quiet", "--no-follow-tags", "--recurse-submodules=no", name, `${ref}:${ref}`],
    { env, timeoutMs: 3_600_000 },
  );
  if (pushed.exitCode === 0) return;
  const why = said(deps, pushed.stderr);
  const there = await git(["ls-remote", "--refs", "--tags", "--", name, ref], { env });
  const id = there.stdout.split(/\s+/)[0] ?? "";
  // The connection ended after the Git host had taken it.
  if (there.exitCode === 0 && id === tag.id) return;
  if (there.exitCode === 0 && id !== "") {
    await dropTag(deps, tag);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Somebody else pushed release ${tag.number} while you signed yours, so yours was not pushed.`,
      { hint: `Run \`${command}\` again: it takes the next number.` },
    );
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `Release ${tag.number} is signed on this computer, but Git couldn't push its tag: ${why}. The server hasn't seen it.`,
    {
      hint: `Run \`${command}\` again: until ${tag.expires.toISOString().slice(0, 16).replace("T", " ")} UTC it pushes this same tag and needs no new signature. To give it up: \`git tag -d ${tag.name}\`.`,
    },
  );
}
