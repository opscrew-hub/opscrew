/**
 * What a rotation proven by a deploy does at a Git host that isn't GitHub (059, D21-D24): looks for
 * a deploy that runs, stores the new secrets where the deploy pipeline reads them, then starts that
 * pipeline and follows its run to the end. Only where the host's facts say that a finished run
 * tells whether it deployed (`GitHostFacts.provesRotations`): by itself, or by the result of its
 * deploy job (`GitHostPipeline.deployJob`).
 */
import { listText, OpsCrewError, realSleep } from "@opscrew/core";
import { gitPlatformWording } from "@opscrew/git-platforms";
import { PIPELINES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { type GitPlatformSetup, warnIfUnmaskedSecret } from "../provision/git-platform";
import { platformEnvironmentName } from "../provision/platform-environment";
import { DeployRunError, deployWaitMs } from "../shared/deploy-run";
import { codeOf, hintOf, reasonOf } from "../shared/errors";
import { hostDeploy } from "../shared/host-deploy";
import { versionBefore } from "../shared/host-version";

/** The time between two reads of a run. */
const READ_MS = 10_000;
/** The pipelines looked at for a preview's: a merge request's isn't the deploy branch's. */
const PREVIEW_RUNS = 100;
/** How many reads in a row may fail, or say nothing, before OpsCrew stops following a run. */
const MISSES = 6;

/** A deploy to start and follow. */
export interface PlatformProof {
  /** The rotation's hash, for the audit; a storage key's plans are the servers' own. */
  hash?: string;
  /** The rotation's command, to run again. */
  again: string;
  /** What the deploy proves, after "the proof of". */
  proves: string;
  /** What isn't true until it passed, after "so". */
  waits: string;
}

/** {@link platformHost}'s calls. */
export interface PlatformHost {
  /** The host's name: `Azure DevOps`. */
  name: string;
  /** The repository's full path there. */
  repository: string;
  /** The branch the deploy pipeline runs from. */
  branch: string;
  /** The deploy pipeline's file, which the proof runs. */
  workflowPath: string;
  /** The environment whose secrets the pipeline reads, when the host keeps them by environment. */
  environment: string | undefined;
  /** What storing a secret changes there besides the secret, for the approval. */
  notes: string[];
  /**
   * Refuses while a deploy is queued or runs, which may still read the old secret; warns when the
   * host doesn't say. `unchanged` says what was left alone.
   */
  requireNoDeploy(again: string, unchanged: string): Promise<void>;
  /**
   * Refuses where the host's version can't say how the deploy job of a started run ended, so that
   * nothing is changed that no deploy could prove.
   */
  requireProof(again: string): Promise<void>;
  /** Limits who may use the pipeline's secrets, as provision does, before any is stored. */
  limit(): Promise<void>;
  /** Stores one secret, audited by its name. */
  store(name: string, value: string): Promise<void>;
  /**
   * Waits until no pipeline of a preview is queued or runs, which may still use the old key. A job
   * that waits for a person's click doesn't count: it reads the new one when it starts.
   */
  previewsEnded(): Promise<void>;
  /** Starts a deploy and follows it. @throws DeployRunError unless it deployed. */
  prove(proof: PlatformProof): Promise<void>;
}

/** The Git host of `setup` for a rotation in `plan`'s environment. */
export async function platformHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<PlatformHost> {
  const { client, platform, remote } = setup;
  const name = platform.displayName;
  const { branch, workflowPath } = plan.cicd;
  const { available, branchProtected } = await client.environmentCapability(remote, { branch });
  const environment = available ? platformEnvironmentName(plan) : undefined;
  const pipeline =
    client.ensurePipeline === undefined || environment === undefined
      ? undefined
      : { workflowFile: workflowPath, environment, branch };
  const access = gitPlatformWording(platform).pipelineAccess;
  // A preview's pipeline runs on a merge request's branch, which reads no protected variable.
  const guard = plan.environment?.previews === undefined ? branchProtected : false;
  return {
    name,
    repository: remote.fullPath,
    branch,
    workflowPath,
    environment,
    notes: [
      ...(pipeline === undefined || access === undefined ? [] : [access({ remote, ...pipeline })]),
      ...(client.restrictPipelineVariables === undefined
        ? []
        : [
            `Turns off pipeline variables in the project holding ${remote.fullPath}, unless they are off already, so no one can replace the secret when starting a pipeline. This applies to every pipeline in that project, your own included.`,
          ]),
    ],
    requireNoDeploy: async (again, unchanged) => {
      const { running, unseen } = await hostDeploy(deps, plan, { platform, remote, client });
      if (unseen !== undefined) deps.reporter.warn(unseen);
      if (running === undefined) return;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A deploy is queued or runs on ${name} (${running}) and may still read the old secret. ${unchanged}`,
        { hint: `Let it end, then run \`${again}\` again.` },
      );
    },
    requireProof: async (again) => {
      const { deployJob } = PIPELINES[plan.cicd.provider];
      if (deployJob === undefined) return;
      const { since } = deployJob;
      const version = since === undefined ? undefined : await client.hostVersion?.(remote);
      const old = since !== undefined && (version === undefined || versionBefore(version, since));
      if (client.listPipelineJobs !== undefined && !old) return;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${remote.host} runs ${name} ${version ?? "of an unknown version"}, which can't say how the deploy job of a run ended, so no deploy could prove the new credential. Nothing was changed.`,
        {
          hint: `Update ${name} on ${remote.host}${since === undefined ? "" : ` to ${since} or newer`}, then run \`${again}\` again.`,
        },
      );
    },
    limit: async () => {
      await client.restrictPipelineVariables?.(remote);
      if (pipeline !== undefined) await client.ensurePipeline?.(remote, pipeline);
    },
    store: async (secret, value) => {
      const stored = await client.setSecret(remote, secret, value, {
        ...(environment === undefined ? {} : { environment }),
        ...(branchProtected === undefined ? {} : { protected: guard }),
      });
      warnIfUnmaskedSecret(deps.reporter, name, secret, stored);
      await deps.audit.append({
        kind: "secret-set",
        actor: "opscrew",
        action: "set",
        target: remote.fullPath,
        decision: "approved",
        detail: `${secret}${environment === undefined ? "" : ` (${environment})`}`,
      });
    },
    previewsEnded: () => waitForPreviews(deps, plan, setup, sleep),
    prove: (proof) => proveByDeploy(deps, plan, setup, proof, sleep),
  };
}

/** A pipeline of a preview of `plan` that is queued or runs: its page. */
async function runningPreview(
  plan: DeployPlan,
  { client, remote }: GitPlatformSetup,
): Promise<string | undefined> {
  const names = PIPELINES[plan.cicd.provider].previewJobs?.(plan);
  const active = ({ status }: { status: string }) => status === "queued" || status === "running";
  for (const run of await client.listPipelineRuns(remote, { limit: PREVIEW_RUNS })) {
    if (!active(run)) continue;
    const jobs = names === undefined ? undefined : await client.listPipelineJobs?.(remote, run.id);
    if (jobs === undefined || jobs.some((job) => names?.includes(job.name) && active(job))) {
      return run.url;
    }
  }
  return undefined;
}

async function waitForPreviews(
  deps: PhaseDeps,
  plan: DeployPlan,
  setup: GitPlatformSetup,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const limit = deployWaitMs(plan);
  let running: string | undefined;
  for (let waited = 0; waited <= limit; waited += READ_MS) {
    // One that read the old key right before the new one was stored may not be listed yet.
    await sleep(READ_MS);
    const before = running;
    running = await runningPreview(plan, setup);
    if (running === undefined) return;
    if (before === undefined) {
      deps.reporter.step(`Waiting for a preview's pipeline to end (${running})`);
    }
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `A preview's pipeline still runs on ${setup.platform.displayName} after ${Math.round(limit / 60_000)} minutes (${running}), and may use the old key.`,
    { hint: "Let it end, or cancel it there." },
  );
}

/** Starts the deploy pipeline of `plan` and follows its run until it deployed. */
async function proveByDeploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  { client, platform, remote }: GitPlatformSetup,
  proof: PlatformProof,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const { displayName } = platform;
  const { branch, workflowPath } = plan.cicd;
  const { deployJob, environmentInput } = PIPELINES[plan.cicd.provider];
  const job = deployJob?.name(plan);
  const target = deps.paths.environment;
  const { again, waits } = proof;
  const found = `Look for the run on ${displayName}; once none runs, run \`${again}\` again.`;
  deps.reporter.step(`Starting ${workflowPath} on ${branch}: the proof of ${proof.proves}`);
  const started = await client
    .triggerPipeline(remote, {
      ref: branch,
      workflowFile: workflowPath,
      ...(environmentInput === undefined
        ? {}
        : { inputs: { [environmentInput]: platformEnvironmentName(plan) } }),
    })
    .catch((error: unknown) => {
      throw new DeployRunError(
        { kind: "unknown" },
        codeOf(error),
        deps.redactor.redact(
          `OpsCrew can't tell whether ${displayName} started ${target}'s deploy: ${reasonOf(error)}. So ${waits}.`,
        ),
        `${hintOf(error)}${found}`,
        error,
      );
    });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "trigger pipeline",
    target: remote.fullPath,
    detail: `${workflowPath} on ${branch}: the proof of ${proof.proves}${proof.hash === undefined ? "" : ` (rotation ${proof.hash})`}`,
  });
  if (started === undefined) {
    throw new DeployRunError(
      { kind: "unknown" },
      "PROVIDER_ERROR",
      `${displayName} started ${target}'s deploy but didn't say which run it is, so ${waits}.`,
      found,
    );
  }
  const { id, url } = started;
  deps.reporter.step(`Waiting for the deploy run (${url})`);
  const unknown = (why: string, hint: string, cause?: unknown) =>
    new DeployRunError({ kind: "unknown", runId: id }, "PHASE_PRECONDITION", why, hint, cause);
  const limit = deployWaitMs(plan);
  let misses = 0;
  let missed = "";
  /** How the run ended: where its deploy job counts, that job too (one it doesn't have never ran). */
  const read = async () => {
    const { status } = await client.getPipelineRun(remote, id);
    if (job === undefined || status !== "success") return status;
    const jobs = (await client.listPipelineJobs?.(remote, id)) ?? [];
    return jobs.find(({ name }) => name === job)?.status ?? "skipped";
  };
  for (let waited = 0; waited <= limit; waited += READ_MS) {
    await sleep(READ_MS);
    let status: Awaited<ReturnType<typeof read>> = "unknown";
    try {
      status = await read();
      missed = "it is in a state OpsCrew doesn't know";
    } catch (error) {
      missed = reasonOf(error);
    }
    if (status === "queued" || status === "running") {
      misses = 0;
      continue;
    }
    if (status === "unknown") {
      misses += 1;
      if (misses < MISSES) continue;
      throw unknown(
        deps.redactor.redact(
          `OpsCrew could not follow ${target}'s deploy run to its end (${url}): ${missed}. So ${waits}.`,
        ),
        `Open the run to see how it ends, then run \`${again}\` again.`,
      );
    }
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "deploy workflow",
      target: url,
      decision: status === "success" ? "approved" : "refused",
      detail: `pipeline run ${id} finished: ${status}`,
    });
    if (status === "success") return;
    const skipped = status === "skipped";
    throw new DeployRunError(
      { kind: "failed", conclusion: status, runUrl: url, runId: id },
      "COMMAND_FAILED",
      skipped
        ? `${target}'s deploy run ended without running ${job === undefined ? "all of its jobs" : `its job "${job}"`} (${url}), so nothing shows that it deployed, and ${waits}.`
        : `${target}'s deploy run did not succeed (${status}): ${url}. So ${waits}.`,
      skipped
        ? `Open the run to see which job was skipped and why, and fix that. Then run \`${again}\` again.`
        : `Open the run to see which job failed and fix what it says, then run \`${again}\` again.`,
    );
  }
  throw unknown(
    `${target}'s deploy run didn't end within ${Math.round(limit / 60_000)} minutes (${url}), so ${waits}.`,
    `Open the run: it may wait for an agent or for an approval. Once it ended, run \`${again}\` again.`,
  );
}

/** `Azure DevOps's secrets A and B of Shop/web (production)`. */
export function platformSecretsText(
  host: Pick<PlatformHost, "name" | "repository" | "environment">,
  names: readonly string[],
): string {
  const where = host.environment === undefined ? "" : ` (in the environment ${host.environment})`;
  return `${host.name}'s secret${names.length === 1 ? "" : "s"} ${listText(names)}${where} of ${host.repository}`;
}
