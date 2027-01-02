/**
 * `opscrew release` (feature 123, FR-12303 to FR-12305): builds a commit of the repository on this
 * computer, or on the app's server within a memory limit, and starts it there, after an approval that
 * shows what changes. No Git host takes part, so whoever takes one over can't change what runs.
 *
 * On the server the release is a process of its own, which a lost connection doesn't stop. Each
 * `opscrew release` first looks at how the last one stands, and follows or reports it.
 */
import { randomBytes } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists, toPosixRelative } from "@opscrew/core";
import {
  PIPELINES,
  RELEASE_BUSY_CODE,
  RELEASE_REF,
  type ReleaseRun,
  releaseCleanScript,
  releaseFollowScript,
  releaseRepository,
  releaseRepositoryScript,
  releaseSeenScript,
  releaseStartScript,
  VALUES_END,
} from "@opscrew/iac-templates";
import { type DeployPlan, parseArtifact, readArtifact, releasedByUser } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { hashListed } from "../app-control/plan";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { NOTHING_CHANGED } from "../promote/shared";
import { requireGitRepo } from "../shared";
import { asLastProvisioned, onlyRecordsDiffer } from "../shared/provisioned-plan";
import { requireNoRetarget } from "../snapshot/run";
import { type ReleaseFactsShown, type Running, releaseHash, releaseRequest } from "./approval";
import { buildOnComputer } from "./build/computer";
import { type BuildChoice, checkBuildChoice, chooseBuildPlace } from "./build/place";
import { sendImage } from "./build/send";
import { type BuildInputs, buildInputs } from "./build/values";
import { type Commits, withCommits } from "./commit";
import { checkRenderedFiles } from "./rendered";
import {
  type LastRun,
  type ReleaseFacts,
  type ReleaseServer,
  releaseFacts,
  releaseServer,
  requireReleaseServer,
} from "./server";
import { harmless, shortCommit } from "./show";

const FOLLOW_MS = 12 * 60 * 60_000;
/** How many of a failed run's last lines are shown again. */
const LAST_LINES = 30;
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
}

export interface ReleaseResult {
  /** False when nothing was left to do: the run found on the server had released it. */
  changed: boolean;
  commit: string;
  summary: string;
}

/** One `opscrew release`, once it knows its environment. */
interface Run {
  deps: PhaseDeps;
  plan: DeployPlan;
  environment: string;
  /** What the commands in hints add. */
  flags: string;
  server: ReleaseServer;
}

const refuse = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING_CHANGED}`, { hint });

/** The last line ssh or the server said, harmless. */
const reasonOf = (stderr: string): string => {
  const line = harmless(stderr.trim().split("\n").at(-1) ?? "");
  return line === "" ? "" : `: ${line.replace(/\.$/, "")}`;
};

/** The plan that `commit` has for this environment. */
async function committedPlan(run: Run, commits: Commits, commit: string): Promise<DeployPlan> {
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
async function requireCommitted(run: Run, commits: Commits, commit: string): Promise<void> {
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

/** What runs now, with what changes from it to `commit`. */
async function runningNow(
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
  return {
    kind: "known",
    commit: running,
    added: await commits.between(running, commit),
    removed: await commits.between(commit, running),
    changes: await commits.changes(running, commit),
  };
}

/** Prints the run `id` until it ends, and returns its lines. */
async function follow(run: Run, id: string, print: boolean): Promise<string[]> {
  const { deps, plan, server } = run;
  const lines: string[] = [];
  const show = (line: string) => {
    lines.push(harmless(line));
    if (lines.length > 10 * LAST_LINES) lines.splice(0, lines.length - LAST_LINES);
    if (print) deps.reporter.info(harmless(line));
  };
  const result = await server.shell.run(releaseFollowScript(plan, id), {
    timeoutMs: FOLLOW_MS,
    onLine: (stream, line) => {
      if (stream === "stdout") show(line);
    },
  });
  if (result.exitCode !== 0) throw lost(run, reasonOf(deps.redactor.redact(result.stderr)));
  return lines;
}

/** The error for a connection that ended while the server goes on. */
const lost = (run: Run, reason: string) =>
  new OpsCrewError(
    "COMMAND_FAILED",
    `The connection to the server was lost${reason}. The release goes on there without it.`,
    {
      hint: `Run \`opscrew release${run.flags}\` again: it follows the same release, or says how it ended.`,
    },
  );

/** Notes that the user was shown how `last` ended. */
async function noteSeen({ server, plan }: Run, last: Pick<LastRun, "id">): Promise<void> {
  // A note that can't be written only shows the same result once more.
  await server.shell.run(releaseSeenScript(plan, last.id)).catch(() => undefined);
}

const auditOf =
  (run: Run, commit: string) =>
  (action: string, decision: "ask" | "deny" | "approved", detail: string) =>
    run.deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      target: run.plan.app.name,
      decision,
      detail: `env ${run.environment}; commit ${commit}; ${detail}`,
    });

/** Removes what a run that was cut off left on the server; the next run does it as well. */
async function cleanUp({ server, plan }: Run): Promise<void> {
  await server.shell.run(releaseCleanScript(plan), { timeoutMs: 120_000 }).catch(() => undefined);
}

/** What the server runs after a release that didn't go through, from what it says itself. */
function stillRuns(facts: ReleaseFacts): string {
  if (facts.image === "") return "Nothing runs there yet.";
  return facts.running === ""
    ? "The version from before keeps running."
    : `The server runs ${shortCommit(facts.running)}.`;
}

/**
 * Says how the run `id` ended, from what the server left and never from its log.
 * @throws OpsCrewError when it failed, was cut off or still runs.
 */
async function conclude(run: Run, id: string, lines: readonly string[]): Promise<ReleaseFacts> {
  const facts = await releaseFacts(run.server, run.plan);
  const last = facts.run;
  if (last?.id !== id) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Another release started on the server meanwhile, so how this one ended isn't known. ${stillRuns(facts)}`,
      { hint: `\`opscrew release${run.flags}\` follows the one that runs.` },
    );
  }
  const audit = auditOf(run, last.commit);
  if (last.state === "running") throw lost(run, "");
  if (last.state === "done") {
    await audit("release finished", "approved", `run ${id}`);
    return facts;
  }
  await audit(
    last.state === "failed" ? "release failed" : "release cut off",
    "approved",
    `run ${id}`,
  );
  await noteSeen(run, last);
  if (last.state === "cut") {
    await cleanUp(run);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The release of ${shortCommit(last.commit)} was cut off on the server, as by a restart. ${stillRuns(facts)}`,
      {
        hint: `Check the app with \`opscrew status${run.flags}\`, then run \`opscrew release${run.flags}\` again.`,
      },
    );
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The release of ${shortCommit(last.commit)} failed. ${stillRuns(facts)}${lines.length === 0 ? "" : `\nIts last lines:\n${lines.slice(-LAST_LINES).join("\n")}`}`,
    { hint: "Fix what the lines above name, then release again." },
  );
}

/** @throws OpsCrewError when the run of `commit` ended well, but the server runs another version. */
function requireStarted(run: Run, facts: ReleaseFacts, commit: string): void {
  if (facts.running === commit) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The run on the server ended, but ${shortCommit(commit)} isn't what runs there. ${stillRuns(facts)}`,
    {
      hint: `The lines above say why the new version was not started, or another release came after it. \`opscrew release${run.flags}\` shows what would change now.`,
    },
  );
}

/**
 * Looks at the last run on the server before anything new: one that goes on is followed to its end, and
 * one that ended unseen is reported. Returns the result when that was the release of `commit`, which
 * still runs.
 */
async function settleLastRun(
  run: Run,
  facts: ReleaseFacts,
  commit: string | undefined,
): Promise<ReleaseResult | undefined> {
  const { deps } = run;
  const last = facts.run;
  if (last === undefined) return undefined;
  const running = last.state === "running";
  if (!running && last.seen) return undefined;
  const same = last.commit === commit;
  const name = shortCommit(last.commit);
  if (!running && !same) {
    const how = { done: "succeeded", failed: "failed", cut: "was cut off" }[last.state as "done"];
    deps.reporter.info(
      `The release of ${name} before this one ${how}; nobody had been shown that yet.`,
    );
    if (last.state === "cut") await cleanUp(run);
    await noteSeen(run, last);
    return undefined;
  }
  deps.reporter.step(
    running
      ? `A release of ${name} is running on the server. Following it`
      : `Reading how the release of ${name} ended`,
  );
  const lines = await follow(run, last.id, running);
  const now = await conclude(run, last.id, lines);
  await noteSeen(run, last);
  if (now.running !== last.commit) {
    deps.reporter.info(
      `The release of ${name} ended, but the server runs another version now. ${stillRuns(now)} This release goes on.`,
    );
    return undefined;
  }
  const summary = `${name} was released to ${run.environment}.`;
  deps.reporter.success(summary);
  if (same) return { changed: running, commit: last.commit, summary };
  deps.reporter.info("That was another commit, so this release goes on with yours.");
  return undefined;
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
async function warningsOf(
  run: Run,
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
const valueLines = (inputs: BuildInputs) =>
  [
    ...Object.entries(inputs.public).map(([name, value]) => `${name}=${value}`),
    VALUES_END,
    "",
  ].join("\n");

/** Runs `script` on the server. @throws OpsCrewError with `what` when it fails. */
async function onServer(
  { deps }: Run,
  shell: RemoteExec,
  script: string,
  what: string,
  input?: string,
): Promise<void> {
  const result = await shell.run(script, {
    timeoutMs: 120_000,
    ...(input === undefined ? {} : { input }),
  });
  if (result.exitCode === 0) return;
  const reason = reasonOf(deps.redactor.redact(result.stderr));
  if (result.exitCode === RELEASE_BUSY_CODE) {
    throw refuse("Another release is running on the server.", "Run the command again: it follows.");
  }
  throw new OpsCrewError("COMMAND_FAILED", `${what}${reason}.`, {
    hint: "Check that the server answers (`opscrew status`), then release again.",
  });
}

/** `deploy@<host>` in the form of a URL, where an IPv6 address stands in brackets. */
function repositoryUrl({ host }: ReleaseServer["reach"], plan: DeployPlan): string {
  return `ssh://deploy@${host.includes(":") ? `[${host}]` : host}${releaseRepository(plan)}`;
}

/** Releases a commit to the environment `deps` belong to. */
export async function releaseApp(
  deps: PhaseDeps,
  options: ReleaseOptions = {},
): Promise<ReleaseResult> {
  const choice = options.build ?? {};
  checkBuildChoice(choice);
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const { environment } = deps.paths;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  const envSet = `opscrew env set ${environment}${await appFlag(deps.paths.root, deps.paths.app)}`;
  if (!releasedByUser(plan)) {
    throw refuse(
      `A pipeline deploys ${environment}, so there is nothing to release from this computer.`,
      `Push to ${plan.cicd.branch} to deploy. To release from your own computer instead, run \`${envSet} --runner none --secrets server\`.`,
    );
  }
  requireNoRetarget({ plan }, "release");
  return withCommits(deps, async (commits) => {
    const named = options.commit ?? "HEAD";
    const commit = await commits.resolve(named);
    if (commit === undefined) {
      throw refuse(
        options.commit === undefined
          ? "The repository has no commit yet."
          : `${harmless(named)} is no commit, branch or tag on this computer.`,
        options.commit === undefined
          ? "Commit the app's files, then release."
          : "If it is at your Git host, get it with `git fetch`; `git log` lists the commits you have.",
      );
    }
    const server = await releaseServer(deps, plan);
    const run: Run = { deps, plan, environment, flags, server };
    let facts = await releaseFacts(server, plan);
    requireReleaseServer(facts, plan, flags, envSet);
    if (options.planOnly !== true) {
      const settled = await settleLastRun(run, facts, commit);
      if (settled !== undefined) return settled;
      facts = await releaseFacts(server, plan);
    }

    const committed = await committedPlan(run, commits, commit);
    if (commit === (await commits.resolve("HEAD"))) await requireCommitted(run, commits, commit);
    const running = await runningNow(facts, commits, commit, options.withoutHistory === true);
    const rendered = await checkRenderedFiles(deps, committed, commits, commit, flags);
    const build = await chooseBuildPlace(deps, committed, facts, choice);
    const inputs = await buildInputs(deps, committed, build.place);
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
    const planHash = releaseHash(shown);
    const command = `opscrew release${options.commit === undefined ? "" : ` ${shortCommit(commit)}`}${flags}`;
    if ((options.approved?.length ?? 0) > 0 && !hashListed(options.approved ?? [], planHash)) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `What this release would do changed since that plan was made: the commit, the running version, the deployment files, where the image is built, its public build values or the server's host key. ${NOTHING_CHANGED}`,
        { hint: `Run \`${command} --plan-only\` to make a new plan.` },
      );
    }

    const audit = auditOf(run, commit);
    const bound = `script ${rendered.scriptSha256}; build ${build.place}; plan ${planHash}`;
    await audit("plan release", "ask", bound);
    const request = releaseRequest(shown, planHash);
    const approval = await deps.approvals.request(request);
    if (!approval.approved) {
      await audit("release refused", "deny", bound);
      const confirm = request.confirmPhrase === undefined ? "" : ` --confirm ${plan.app.name}`;
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `${shortCommit(commit)} was not released${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
        {
          hint: `Run \`${command}\` again and approve it, or pass --approve ${planHash}${confirm} in a script (it works once).`,
        },
      );
    }
    await deps.approvals.assertApprovedRemoteExec(planHash);

    const id = randomBytes(8).toString("hex");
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
    await commits.push(
      commit,
      repositoryUrl(server.reach, plan),
      RELEASE_REF,
      server.ssh.slice(0, -1).map((word) => word.replaceAll("\\", "/")),
    );

    // The build may have taken long: what was approved must still be what happens.
    const now = await releaseFacts(server, plan);
    if (now.image !== facts.image || now.running !== facts.running) {
      throw refuse(
        "The server runs another version than when you approved this release.",
        `Run \`${command}\` again to see what changes now.`,
      );
    }
    await audit("start release", "approved", `${bound}; run ${id}`);
    await onServer(
      run,
      shell,
      releaseStartScript(committed, { id, commit, scriptSha256: rendered.scriptSha256, image }),
      "The release could not be started on the server",
      valueLines(inputs),
    );
    deps.reporter.step(`Releasing ${shortCommit(commit)} on the server`);
    const lines = await follow(run, id, true);
    const ended = await conclude(run, id, lines);
    await noteSeen(run, { id });
    requireStarted(run, ended, commit);
    const summary = `${shortCommit(commit)} was released to ${environment}.`;
    deps.reporter.success(summary);
    return { changed: true, commit, summary };
  });
}
