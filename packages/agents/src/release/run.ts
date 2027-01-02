/**
 * `opscrew release` (feature 123, FR-12303 to FR-12305): builds a commit of the repository on this
 * computer, or on the app's server within a memory limit, and starts it there, after an approval that
 * shows what changes. No Git host takes part, so whoever takes one over can't change what runs.
 *
 * On the server the release is a process of its own, which a lost connection doesn't stop. Each
 * `opscrew release` first looks at how the last one stands, and follows or reports it.
 */
import { listText, OpsCrewError, readTextIfExists, toPosixRelative } from "@opscrew/core";
import {
  PIPELINES,
  RELEASE_REF,
  type ReleaseRun,
  releaseReceiveCommand,
  releaseRepository,
  releaseRepositoryScript,
} from "@opscrew/iac-templates";
import { type DeployPlan, parseArtifact, releasedByUser } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { hashListed } from "../app-control/plan";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { requireGitRepo } from "../shared";
import { asLastProvisioned, onlyRecordsDiffer } from "../shared/provisioned-plan";
import { type ReleaseFactsShown, type Running, releaseHash, releaseRequest } from "./approval";
import { buildOnComputer } from "./build/computer";
import { type BuildChoice, checkBuildChoice, chooseBuildPlace } from "./build/place";
import { sendImage } from "./build/send";
import { type BuildInputs, buildInputs } from "./build/values";
import {
  afterChange,
  type CoveredChange,
  coveredHash,
  coveredRequest,
  requireApproval,
} from "./change";
import { type Commits, withCommits } from "./commit";
import { openRun, releasedEnvironment } from "./environment";
import {
  auditOf,
  doneText,
  newRunId,
  onServer,
  type Run,
  type RunPlace,
  refuse,
  requireStarted,
  settleLastRun,
  startAndFollow,
} from "./follow";
import { checkRenderedFiles } from "./rendered";
import { keepBuildValues } from "./signed/values";
import { type ReleaseFacts, type ReleaseServer, releaseFacts } from "./server";
import { harmless, shortCommit } from "./show";

/** How many paths a warning names. */
const SHOWN_PATHS = 10;

export interface ReleaseOptions {
  /** A commit, a branch or a tag of this computer's repository; default the one checked out. */
  commit?: string;
  build?: BuildChoice;
  /** Release although the running commit isn't on this computer, so no list can be shown. */
  withoutHistory?: boolean;
  /** `--plan-only`: show the plan, and neither follow nor note another run. */
  planOnly?: boolean;
  /** `--approve <hash>` of a script. */
  approved?: readonly string[];
  /** A change of the values the same approval covers, made just before the start. */
  change?: CoveredChange;
}

export interface ReleaseResult {
  /** False when nothing was left to do: the run found on the server had released it. */
  changed: boolean;
  commit: string;
  summary: string;
}

/** The plan that `commit` has for this environment. */
export async function committedPlan(
  run: RunPlace,
  commits: Commits,
  commit: string,
): Promise<DeployPlan> {
  const { deps, plan, flags } = run;
  const path = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const entry = (await commits.files(commit)).find(
    (file) => file.path === path && file.mode.startsWith("100"),
  );
  if (entry === undefined) {
    throw refuse(
      `${shortCommit(commit)} has no ${path}, so it can't be released to ${run.environment}.`,
      `Commit the deployment files \`opscrew provision${flags}\` wrote, then release that commit.`,
    );
  }
  const text = (await commits.texts([entry])).get(path) ?? "";
  const committed = parseArtifact("plan", text, `${path} of ${shortCommit(commit)}`);
  if (!releasedByUser(committed)) {
    throw refuse(
      `In ${shortCommit(commit)}, ${path} says that a pipeline deploys ${run.environment}, so the commit has no release script.`,
      "Release a commit from after the change to `environment.runner: none`, or commit that change first.",
    );
  }
  if (
    committed.app.name !== plan.app.name ||
    committed.target.provider !== plan.target.provider ||
    committed.environment?.name !== plan.environment?.name
  ) {
    throw refuse(
      `In ${shortCommit(commit)}, ${path} is for another app, environment or server than the one on this computer.`,
      "Release a commit whose plan is for the server the app runs on.",
    );
  }
  return committed;
}

/** Stops when `opscrew/` has changes that the commit checked out doesn't have. */
export async function requireCommitted(
  run: Pick<RunPlace, "deps">,
  commits: Commits,
  commit: string,
): Promise<void> {
  const { deps } = run;
  const git = await requireGitRepo(deps);
  const folder = `${toPosixRelative(deps.paths.root, deps.paths.artefactsDir)}/`;
  const planPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const changed: string[] = [];
  for (const { path } of await git.status()) {
    if (!path.startsWith(folder)) continue;
    if (path === planPath) {
      const entry = (await commits.files(commit)).find((file) => file.path === path);
      const now = await readTextIfExists(deps.paths.files.plan);
      // OpsCrew's own notes about the last runs are no change to release.
      if (entry !== undefined && now !== undefined) {
        const before = (await commits.texts([entry])).get(path) ?? "";
        if (onlyRecordsDiffer(before, now)) continue;
      }
    }
    changed.push(path);
  }
  if (changed.length === 0) return;
  const shown = changed.slice(0, 5).map((path) => harmless(path));
  const more = changed.length > 5 ? ` and ${changed.length - 5} more` : "";
  throw refuse(
    `${shown.join(", ")}${more} changed since the commit, and a release takes the commit's files only.`,
    "Commit the change (or undo it), then release. To release without it, name the commit: `opscrew release <commit>`.",
  );
}

/** What changes from `running`, a commit that is here, to `commit`. */
export const comparedWith = async (commits: Commits, running: string, commit: string) => ({
  commit: running,
  added: await commits.between(running, commit),
  removed: await commits.between(commit, running),
  changes: await commits.changes(running, commit),
});

/** What runs now, with what changes from it to `commit`. */
export async function runningNow(
  facts: ReleaseFacts,
  commits: Commits,
  commit: string,
  withoutHistory: boolean,
): Promise<Running> {
  if (facts.image === "") return { kind: "nothing" };
  const { running } = facts;
  if (running === "") return { kind: "unnamed" };
  if ((await commits.resolve(running)) === undefined) {
    if (withoutHistory) return { kind: "unknown", commit: running };
    throw refuse(
      `The server runs ${shortCommit(running)}, which isn't on this computer, so OpsCrew can't show what the release would change.`,
      "Get it with `git fetch --all`, then release again. If it is gone for good, `--without-history` releases without that list.",
    );
  }
  return { kind: "known", ...(await comparedWith(commits, running, commit)) };
}

/** The jobs and steps called `name` in a parsed pipeline: by their key, or by their `name`. */
function jobsNamed(node: unknown, name: string): unknown[] {
  if (typeof node !== "object" || node === null) return [];
  const own = (node as { name?: unknown }).name === name ? [node] : [];
  return [
    ...own,
    ...Object.entries(node).flatMap(([key, value]) =>
      key === name ? [value] : jobsNamed(value, name),
    ),
  ];
}

/**
 * The pipeline's file that deployed the environment before, when `commit` still has it. Where the Git
 * host's pipeline has a deploy job of a known name, only this environment's own job counts: the same
 * file can hold or include another environment's, and the user's own.
 */
export async function oldPipeline(
  plan: DeployPlan,
  commits: Pick<Commits, "files" | "texts">,
  commit: string,
): Promise<string | undefined> {
  const { workflowPath, provider } = plan.cicd;
  const entries = (await commits.files(commit)).filter(({ path }) => path === workflowPath);
  const text = (await commits.texts(entries)).get(workflowPath);
  const ours = (part: string) => /opscrew/i.test(part);
  if (text === undefined || !ours(text)) return undefined;
  const job = PIPELINES[provider].deployJob?.name(plan);
  if (job === undefined) return workflowPath;
  let pipeline: unknown;
  try {
    pipeline = parse(text, { logLevel: "error" });
  } catch {
    // Nobody can say which jobs such a file has: better one warning too many.
    return workflowPath;
  }
  const found = jobsNamed(pipeline, job);
  return found.some((part) => ours(JSON.stringify(part) ?? "")) ? workflowPath : undefined;
}

/** `paths` for a warning, the rest of a long list counted. */
function named(paths: readonly string[]): string {
  const more = paths.length - SHOWN_PATHS;
  const shown = paths.slice(0, SHOWN_PATHS).map((path) => harmless(path));
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What the user might not expect of this release. */
export async function warningsOf(
  run: RunPlace,
  committed: DeployPlan,
  commits: Commits,
  commit: string,
): Promise<string[]> {
  const { deps, plan, flags } = run;
  const warnings: string[] = [];
  const { branch } = committed.cicd;
  const onBranch = await commits.onBranch(commit, branch);
  if (onBranch === false) {
    warnings.push(`The commit isn't in ${branch}, the branch this environment releases from.`);
  }
  const pipeline = await oldPipeline(committed, commits, commit);
  if (pipeline !== undefined) {
    warnings.push(
      `The commit still has the pipeline that deployed before (${harmless(pipeline)}). Until that file and its runner are gone, a push can deploy too, and whoever takes over the Git host can still change what runs on the server.`,
    );
  }
  const missing = await commits.missing(commit);
  if (missing.submodules.length > 0) {
    warnings.push(
      `The image gets empty folders for the commit's Git submodules, whose files are in other repositories: ${named(missing.submodules)}. If the app needs them, commit their files instead.`,
    );
  }
  if (missing.lfs.length > 0) {
    warnings.push(
      `The image gets Git LFS's short text in place of these files, whose content is only in LFS: ${named(missing.lfs)}. If the app needs them, commit them without LFS.`,
    );
  }
  const by = plan.deployment.provisionedBy;
  if (by !== undefined && by !== deps.version) {
    warnings.push(
      `OpsCrew ${by} set the server up, and this is OpsCrew ${deps.version}. \`opscrew provision${flags}\` brings the server and the deployment files up to date.`,
    );
  }
  // The records are this computer's: a commit may be older than the last provision.
  if (!asLastProvisioned({ ...committed, deployment: plan.deployment })) {
    warnings.push(
      `The commit's plan isn't the one the server was last set up from. If it needs something new on the server, run \`opscrew provision${flags}\` first.`,
    );
  }
  return warnings;
}

/** The lines a run reads its build's public values from. */
export const valueLines = (inputs: Pick<BuildInputs, "public">) =>
  Object.entries(inputs.public).map(([name, value]) => `${name}=${value}`);

/** `deploy@<host>` in the form of a URL, where an IPv6 address stands in brackets. */
function repositoryUrl({ host }: ReleaseServer["reach"], plan: DeployPlan): string {
  return `ssh://deploy@${host.includes(":") ? `[${host}]` : host}${releaseRepository(plan)}`;
}

/** The commit that `named` is, or the one checked out. @throws OpsCrewError when there is none here. */
export async function namedCommit(commits: Commits, named: string | undefined): Promise<string> {
  const commit = await commits.resolve(named ?? "HEAD");
  if (commit !== undefined) return commit;
  throw named === undefined
    ? refuse("The repository has no commit yet.", "Commit the app's files, then release.")
    : refuse(
        `${harmless(named)} is no commit, branch or tag on this computer.`,
        "If it is at your Git host, get it with `git fetch`; `git log` lists the commits you have.",
      );
}

/** Releases a commit to the environment `deps` belong to. */
export async function releaseApp(
  deps: PhaseDeps,
  options: ReleaseOptions = {},
): Promise<ReleaseResult> {
  const choice = options.build ?? {};
  checkBuildChoice(choice);
  const { change } = options;
  const released = await releasedEnvironment(deps, "release");
  const { plan, environment, flags } = released;
  return withCommits(deps, async (commits) => {
    const commit = await namedCommit(commits, options.commit);
    const opened = await openRun(released);
    const { run } = opened;
    const { server } = run;
    let { facts } = opened;
    if (options.planOnly !== true) {
      const settled = await settleLastRun(
        run,
        facts,
        // With a change besides, no earlier run did the same.
        (last) => change === undefined && last.what === "release" && last.commit === commit,
      );
      if (settled !== undefined) {
        return { changed: settled.changed, commit, summary: doneText(run, settled.last) };
      }
      facts = await releaseFacts(server, plan);
    }

    const committed = await committedPlan(run, commits, commit);
    if (commit === (await commits.resolve("HEAD"))) await requireCommitted(run, commits, commit);
    const unknown = Object.entries(change?.build ?? {}).filter(
      ([name, value]) =>
        value !== undefined && !committed.app.env.some((variable) => variable.name === name),
    );
    if (unknown.length > 0) {
      throw refuse(
        `${listText(unknown.map(([name]) => name))} isn't in the plan of ${shortCommit(commit)}, the version that runs, so a build of it would not have the new value.`,
        `Leave the redeploy out, commit opscrew/plan.yaml, then run \`opscrew release${flags}\`.`,
      );
    }
    const running = await runningNow(facts, commits, commit, options.withoutHistory === true);
    const rendered = await checkRenderedFiles(deps, committed, commits, commit, flags);
    const build = await chooseBuildPlace(deps, committed, facts, choice);
    const inputs = await buildInputs(deps, committed, build.place, change?.build);
    const shown: ReleaseFactsShown = {
      plan: committed,
      environment,
      line: await commits.line(commit),
      running,
      ...(facts.run === undefined ? {} : { lastRun: facts.run.id }),
      build,
      values: inputs.public,
      hostKeys: server.hostKeys,
      rendered,
      warnings: await warningsOf(run, committed, commits, commit),
    };
    const planHash = coveredHash(releaseHash(shown), change);
    const command =
      change?.command ??
      `opscrew release${options.commit === undefined ? "" : ` ${shortCommit(commit)}`}${flags}`;
    if ((options.approved?.length ?? 0) > 0 && !hashListed(options.approved ?? [], planHash)) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `What this release would do changed since that plan was made: the commit, the running version, the deployment files, where the image is built, its public build values${change === undefined ? "" : ", the change itself"} or the server's host key. ${NOTHING_CHANGED}`,
        { hint: `Run \`${command} --plan-only\` to make a new plan.` },
      );
    }

    const audit = auditOf(run, commit);
    const bound = `script ${rendered.scriptSha256}; build ${build.place}; plan ${planHash}`;
    await audit("plan release", "ask", bound);
    const request = releaseRequest(shown, planHash);
    if (change !== undefined && request.confirmPhrase !== undefined) {
      throw refuse(
        "The deployment files of the running version are not what this OpsCrew writes, and only a release of its own shows them for your approval.",
        `Leave the redeploy out: the value is then stored, and \`opscrew release ${shortCommit(commit)}${flags}\` shows the files and builds with it.`,
      );
    }
    const approval = await requireApproval(
      deps,
      { ...coveredRequest(request, change), planHash },
      {
        plan: change === undefined ? `release of ${shortCommit(commit)}` : "change",
        unchanged: NOTHING_CHANGED,
        command,
      },
    ).catch(async (error: unknown) => {
      await audit("release refused", "deny", bound);
      throw error;
    });

    const id = newRunId();
    let image: ReleaseRun["image"];
    if (build.place === "server") image = { memoryMb: build.memoryMb };
    else {
      const built = await buildOnComputer(deps, committed, commits, { id, commit }, inputs);
      image = { id: await sendImage(deps, server, committed, id, built, facts.disk) };
    }
    deps.reporter.step("Sending the commit to the server");
    const { shell } = server;
    await onServer(
      run,
      shell,
      releaseRepositoryScript(plan, commits.objectFormat),
      `The server could not prepare its repository. ${NOTHING_CHANGED} It said`,
    );
    await commits.push(commit, repositoryUrl(server.reach, plan), RELEASE_REF, {
      ssh: server.ssh.slice(0, -1).map((word) => word.replaceAll("\\", "/")),
      receive: releaseReceiveCommand(plan),
    });

    // The build may have taken long: what was approved must still be what happens.
    const now = await releaseFacts(server, plan);
    if (now.image !== facts.image || now.running !== facts.running) {
      throw refuse(
        "The server runs another version than when you approved this release.",
        `Run \`${command}\` again to see what changes now.`,
      );
    }
    await afterChange(change, approval, planHash, async () => {
      await keepBuildValues(run, plan, inputs);
      const ended = await startAndFollow(run, {
        id,
        start: { commit, scriptSha256: rendered.scriptSha256, image },
        plan: committed,
        bound,
        values: valueLines(inputs),
      });
      requireStarted(run, ended, { commit });
    });
    const summary = doneText(run, { what: "release", commit });
    deps.reporter.success(summary);
    return { changed: true, commit, summary };
  });
}
