/**
 * A deploy workflow started by OpsCrew (`workflow_dispatch`) and followed to its end: promote's
 * step 5, shared with `opscrew rollback` and its `--resume --deploy`.
 */
import type { GitHubClient } from "@opscrew/connector-github";
import { type ErrorCode, OpsCrewError, realSleep } from "@opscrew/core";
import {
  deployJobName,
  linuxgsmInstallSeconds,
  RELEASE_LIMIT_MINUTES,
  releaseLimitMinutes,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { codeOf, hintOf, reasonOf } from "./errors";
import { startWorkflow } from "./start-run";

/** What a run that may have deployed, or did not, says of OpsCrew's record. */
export const NOT_RECORDED = "OpsCrew did not record the image as running.";
const NOTHING = "Nothing was deployed.";

/**
 * How long OpsCrew waits for a run of `plan`'s deploy workflow: 30 minutes, and with a release
 * command the whole time that one may take besides (#622), an hour at least, and with LinuxGSM's
 * game the time its install may take. The run itself goes on after it.
 */
export function deployWaitMs(plan: Pick<DeployPlan, "app" | "deploy" | "target">): number {
  const release =
    plan.app.releaseCommand === undefined
      ? 0
      : Math.max(RELEASE_LIMIT_MINUTES, releaseLimitMinutes(plan));
  return (30 + release + linuxgsmInstallSeconds(plan) / 60) * 60_000;
}

/** The repository the workflow runs in, with the GitHub calls a dispatch needs. */
export interface DispatchRepository {
  api: Pick<GitHubClient, "dispatchWorkflow" | "waitForWorkflowRun">;
  owner: string;
  repo: string;
  defaultBranch: string;
}

/** The run to start. */
export interface DispatchInput {
  workflowFile: string;
  /** The branch the workflow is started on. */
  ref: string;
  inputs: Record<string, string>;
  /** The environment it deploys, as the messages name it. */
  target: string;
  /** The command to run again after a failure. */
  command: string;
  /** The audit entry's detail once GitHub accepted the dispatch. */
  detail: string;
  /** How long to wait for the run ({@link deployWaitMs}). */
  timeoutMs: number;
  /** What the workflow's verify job checks before its deploy job, named when the run fails. */
  verifies?: string;
}

/** A deploy run once it ended, or waits for a required reviewer. */
type FinishedRun = Awaited<ReturnType<DispatchRepository["api"]["waitForWorkflowRun"]>>;

/**
 * What a {@link dispatchAndFollow} or {@link followDeploy} that threw tells of the run ({@link deployRunFailure}): GitHub
 * definitely refused the dispatch, so none started (`refused`); the run or its deploy job ended
 * without success (`failed`, with its conclusion and link); or the run may have started, or
 * deployed (`unknown`), also when GitHub doesn't say how it or its deploy job ended.
 */
export type DeployRunFailure =
  | { kind: "refused" }
  | { kind: "failed"; conclusion: string; runUrl: string; runId: number }
  /** `runId` once GitHub accepted the dispatch and named its run. */
  | { kind: "unknown"; runId?: number };

/** An error that says what it tells of a deploy run ({@link deployRunFailure}). */
export class DeployRunError extends OpsCrewError {
  readonly failure: DeployRunFailure;

  constructor(
    failure: DeployRunFailure,
    code: ErrorCode,
    message: string,
    hint: string,
    cause?: unknown,
  ) {
    super(code, message, { hint, ...(cause === undefined ? {} : { cause }) });
    this.failure = failure;
  }
}

/** What an error of a deploy run tells of it; `unknown` for any other error. */
export function deployRunFailure(error: unknown): DeployRunFailure {
  return error instanceof DeployRunError ? error.failure : { kind: "unknown" };
}

/** Audits how the deploy run `run` finished: approved when it succeeded, refused otherwise. */
export async function auditFinishedRun(
  deps: Pick<PhaseDeps, "audit">,
  run: { id: number; conclusion: string | null; htmlUrl: string },
): Promise<void> {
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "deploy workflow",
    target: run.htmlUrl,
    decision: run.conclusion === "success" ? "approved" : "refused",
    detail: `workflow run ${run.id} finished: ${run.conclusion ?? "no result"}`,
  });
}

/**
 * Starts `input.workflowFile` of `plan`'s environment on `input.ref` with `input.inputs`
 * (audited as soon as GitHub accepts it, before any wait), then follows its run, and returns it with the commit it runs on
 * (`headSha`). A run left waiting for a required reviewer of its GitHub environment when the wait
 * ends is `waiting` (audited); the caller records it.
 * @throws OpsCrewError with GitHub's code and "Nothing was deployed." when GitHub definitely
 * refused the dispatch (its 404 or 422, or a refused token); saying the run may have started when
 * the dispatch's answer was lost or the run could not be followed; `COMMAND_FAILED` naming the run
 * when it did not succeed (audited). {@link deployRunFailure} tells the three apart.
 */
export async function dispatchAndFollow(
  deps: Pick<PhaseDeps, "audit" | "reporter" | "redactor" | "paths">,
  plan: Pick<DeployPlan, "environment">,
  github: DispatchRepository,
  input: DispatchInput,
): Promise<{
  status: "deployed" | "waiting";
  runId: number;
  runUrl: string;
  headSha: string;
  /** The run's attempt that ended, when GitHub says: more than 1 after a re-run. */
  attempt?: number;
}> {
  const { owner, repo } = github;
  const { workflowFile, ref, target, command } = input;
  let dispatched: { runId: number; url: string };
  let accepted = false;
  try {
    dispatched = await startWorkflow(
      deps,
      plan,
      github.api,
      owner,
      repo,
      workflowFile,
      ref,
      input.inputs,
      async () => {
        accepted = true;
        await deps.audit.append({
          kind: "provider-call",
          actor: "opscrew",
          action: "dispatch workflow",
          target: `${owner}/${repo}`,
          detail: input.detail,
        });
      },
    );
  } catch (error) {
    const code = codeOf(error);
    // A definite refusal starts nothing: GitHub's 404 or 422 (the connector's precondition), or a
    // token it refused. After a timeout or a dropped connection the run may have started.
    if (!accepted && (code === "PHASE_PRECONDITION" || code.startsWith("CREDENTIALS_"))) {
      const branch =
        ref === github.defaultBranch ? `the default branch ${ref}` : `the branch ${ref}`;
      throw new DeployRunError(
        { kind: "refused" },
        code,
        deps.redactor.redact(
          `${target}'s deploy workflow did not start: ${reasonOf(error)}. ${NOTHING}`,
        ),
        code === "PHASE_PRECONDITION"
          ? `GitHub starts it only from ${branch}, as \`opscrew provision --env ${target}\` writes it: run it, merge its pull request, then run \`${command}\` again.`
          : `${hintOf(error)}Then run \`${command}\` again.`,
      );
    }
    throw new DeployRunError(
      { kind: "unknown" },
      code,
      deps.redactor.redact(
        `${accepted ? `GitHub accepted the start of ${target}'s deploy workflow ${workflowFile}, but OpsCrew could not follow it` : `OpsCrew cannot tell whether GitHub started ${target}'s deploy workflow ${workflowFile}`}: ${reasonOf(error)}. The run may have started and may deploy the image. ${NOT_RECORDED}`,
      ),
      `Look for the run at https://github.com/${owner}/${repo}/actions: follow it if it is there, else run \`${command}\` again.`,
    );
  }
  deps.reporter.step(`Waiting for the deploy run (${dispatched.url})`);
  let run: FinishedRun;
  try {
    run = await github.api.waitForWorkflowRun(owner, repo, {
      workflowFile,
      ref,
      runId: dispatched.runId,
      timeoutMs: input.timeoutMs,
      onWaiting: (url) =>
        deps.reporter.info(
          `${target}'s deploy run waits in GitHub for a required reviewer: approve it at ${url}. OpsCrew follows the run and records the image once it succeeded.`,
        ),
    });
  } catch (error) {
    throw new DeployRunError(
      { kind: "unknown", runId: dispatched.runId },
      codeOf(error),
      deps.redactor.redact(
        `OpsCrew could not follow ${target}'s deploy run to its end: ${reasonOf(error)}. The run may still deploy the image. ${NOT_RECORDED}`,
      ),
      `Follow the run at ${dispatched.url}; if it fails, fix what it says, then run \`${command}\` again.`,
    );
  }
  const found = {
    runId: run.id,
    runUrl: run.htmlUrl,
    headSha: run.headSha,
    ...(run.attempt !== undefined ? { attempt: run.attempt } : {}),
  };
  if (run.status === "waiting") {
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "deploy workflow",
      target: run.htmlUrl,
      detail: `workflow run ${run.id} waits for a required reviewer`,
    });
    return { status: "waiting", ...found };
  }
  await auditFinishedRun(deps, run);
  if (run.conclusion !== "success") {
    const verifies =
      input.verifies !== undefined
        ? ` Its verify job checks ${input.verifies} before the deploy job runs.`
        : "";
    if (run.conclusion === null) {
      throw new DeployRunError(
        { kind: "unknown", runId: run.id },
        "PHASE_PRECONDITION",
        `${target}'s deploy run ended (${run.htmlUrl}), but GitHub doesn't say yet how. ${NOT_RECORDED}`,
        `Open the run to see it; if it failed, fix what it says, then run \`${command}\` again.`,
      );
    }
    throw new DeployRunError(
      { kind: "failed", conclusion: run.conclusion, runUrl: run.htmlUrl, runId: run.id },
      "COMMAND_FAILED",
      `${target}'s deploy run did not succeed (${run.conclusion}): ${run.htmlUrl}.${verifies} ${NOT_RECORDED}`,
      `Open the run to see which job failed, fix what it says, then run \`${command}\` again.`,
    );
  }
  return { status: "deployed", ...found };
}

/** The attempt of a run whose attempt GitHub didn't say. */
const FIRST_ATTEMPT = 1;
/** How often a deploy job without a conclusion is read, and the time between two reads. */
const JOB_READS = 4;
const JOB_READ_MS = 5_000;

/** The repository, with the GitHub call that says how a run's jobs ended. */
interface JobsRepository {
  api: Pick<GitHubClient, "runAttemptJobs">;
  owner: string;
  repo: string;
}

/**
 * How the deploy job of a successful run ended: it deployed, or it didn't (`failed`: skipped since
 * the deploys were paused, or ended another way). `unfinished` and `missing` say neither: GitHub
 * gives it no conclusion yet, or the run has no such job.
 */
export type DeployJobResult =
  | { job: "deployed" }
  | { job: "unfinished" }
  | { job: "missing" }
  | { job: "failed"; ended: string; conclusion: string };

/**
 * How the deploy job of the successful run `run` of `plan`'s deploy workflow ended, in the attempt
 * that ended, not the first. One without a conclusion is read a few times.
 */
export async function deployJobResult(
  github: JobsRepository,
  plan: DeployPlan,
  run: { runId: number; attempt?: number | undefined },
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<DeployJobResult> {
  const { owner, repo } = github;
  for (let read = 1; ; read++) {
    const jobs = await github.api.runAttemptJobs(
      owner,
      repo,
      run.runId,
      run.attempt ?? FIRST_ATTEMPT,
    );
    const job = jobs.find((one) => one.name === deployJobName(plan));
    if (job === undefined) return { job: "missing" };
    const ended = job.conclusion;
    if (ended === "success") return { job: "deployed" };
    if (ended !== null) {
      const conclusion = ended === "skipped" ? "deploy job skipped" : `deploy job: ${ended}`;
      return { job: "failed", ended, conclusion };
    }
    if (read === JOB_READS) return { job: "unfinished" };
    await sleep(JOB_READ_MS);
  }
}

/** Audits as refused the deploy job of a run that GitHub calls a success but that didn't deploy. */
export async function auditFailedJob(
  deps: Pick<PhaseDeps, "audit">,
  run: { id: number; htmlUrl: string },
  conclusion: string,
): Promise<void> {
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "deploy workflow",
    target: run.htmlUrl,
    decision: "refused",
    detail: `workflow run ${run.id}: ${conclusion}`,
  });
}

/** That the run named `run` (its link `url`) has no deploy job, so nothing says whether it deployed. */
export function noDeployJob(plan: DeployPlan, run: string, url: string): string {
  return `${run} has no job "${deployJobName(plan)}" (${url}), so OpsCrew can't tell whether it deployed`;
}

/** How long after its end GitHub may still say how a run, or its deploy job, ended. */
const UNTOLD_MS = 60 * 60_000;

/**
 * Whether GitHub calls the run completed for over an hour already: what it doesn't say by then of
 * how it ended, no later read finds either. False when GitHub doesn't say when it ended.
 */
export function endedLongAgo(
  deps: Pick<PhaseDeps, "clock">,
  run: { status: string; updatedAt?: string },
): boolean {
  if (run.status !== "completed" || run.updatedAt === undefined) return false;
  return deps.clock.now().getTime() - Date.parse(run.updatedAt) > UNTOLD_MS;
}

/** That GitHub never said how the run named `run` (its link `url`), or its deploy job, ended. */
export function neverTold(run: string, url: string): string {
  return `${run} ended over an hour ago (${url}), but GitHub never said how, so OpsCrew can't tell whether it deployed`;
}

/** What {@link requireDeployed} says of a run. */
export interface DeployedTexts extends Pick<DispatchInput, "workflowFile" | "ref" | "target"> {
  /** Ends the message after "so": what isn't true, and what still works. */
  waits: string;
  /** The same while OpsCrew can't tell whether the run deployed; `waits` by default. */
  unknown?: string;
  /** Ends the hint. */
  next?: string;
  /** The same while OpsCrew can't tell whether the run deployed; `next` by default. */
  unknownNext?: string;
  /** The wait between two reads of a deploy job without a conclusion. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Takes a run that succeeded for a deploy only when its deploy job did: GitHub counts a run whose
 * deploy job a pause skipped as a success too.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a run that didn't deploy (`failed` to
 * {@link deployRunFailure}, audited) and for one that doesn't say (`unknown`), and GitHub's when
 * its jobs can't be read (`unknown`).
 */
export async function requireDeployed(
  deps: Pick<PhaseDeps, "audit" | "paths" | "redactor">,
  plan: DeployPlan,
  github: JobsRepository,
  run: { runId: number; runUrl: string; attempt?: number | undefined },
  texts: DeployedTexts,
): Promise<void> {
  const { target, waits } = texts;
  const unknown = texts.unknown ?? waits;
  const { runId, runUrl } = run;
  const ending = (text: string | undefined) => (text === undefined ? "" : ` ${text}`);
  const next = ending(texts.next);
  const unknownNext = ending(texts.unknownNext ?? texts.next);
  const result = await deployJobResult(github, plan, run, texts.sleep).catch((error: unknown) => {
    throw new DeployRunError(
      { kind: "unknown", runId },
      codeOf(error),
      deps.redactor.redact(
        `${target}'s deploy run succeeded (${runUrl}), but OpsCrew could not read whether its deploy job ran: ${reasonOf(error)}. Until it can, ${unknown}.`,
      ),
      `${hintOf(error)}Open the run to see it.${unknownNext}`,
      error,
    );
  });
  if (result.job === "deployed") return;
  if (result.job === "missing") {
    const { root, environment, app } = deps.paths;
    throw new DeployRunError(
      { kind: "unknown", runId },
      "PHASE_PRECONDITION",
      `${noDeployJob(plan, `${target}'s deploy run`, runUrl)}: ${unknown}.`,
      `${texts.workflowFile} on ${texts.ref} isn't as OpsCrew writes it: run \`opscrew provision${await commandFlags(root, environment, app)}\` and merge its pull request.${unknownNext}`,
    );
  }
  if (result.job === "unfinished") {
    throw new DeployRunError(
      { kind: "unknown", runId },
      "PHASE_PRECONDITION",
      `${target}'s deploy run succeeded (${runUrl}), but GitHub doesn't say yet how its deploy job ended: ${unknown}.`,
      `Open the run to see it.${unknownNext}`,
    );
  }
  await auditFailedJob(deps, { id: runId, htmlUrl: runUrl }, result.conclusion);
  const [message, hint] =
    result.ended === "skipped"
      ? [
          `${target}'s deploy run skipped its deploy job (${runUrl}), so ${waits}.`,
          "The deploys were most likely paused when it ran: the run's summary says why, and what ends the pause. End it first.",
        ]
      : [
          `The deploy job of ${target}'s deploy run (${runUrl}) ended with ${result.ended}, so ${waits}.`,
          "Open the run to see what stopped that job, and fix what it says.",
        ];
  throw new DeployRunError(
    { kind: "failed", conclusion: result.conclusion, runUrl, runId },
    "PHASE_PRECONDITION",
    message,
    `${hint}${next}`,
  );
}

/**
 * {@link dispatchAndFollow}, whose run counts as `deployed` only when its deploy job succeeded
 * ({@link requireDeployed}).
 * @throws OpsCrewError `dispatchAndFollow`'s and `requireDeployed`'s.
 */
export async function followDeploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DispatchRepository & JobsRepository,
  input: Omit<DispatchInput, "timeoutMs"> & DeployedTexts,
): ReturnType<typeof dispatchAndFollow> {
  const run = await dispatchAndFollow(deps, plan, github, {
    ...input,
    timeoutMs: deployWaitMs(plan),
  });
  if (run.status === "deployed") await requireDeployed(deps, plan, github, run, input);
  return run;
}
