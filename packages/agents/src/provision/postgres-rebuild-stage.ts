import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists, sha256Hex, writeFileAtomic } from "@opscrew/core";
import { appDir, runtimeDir, serverDeployCondition, shellQuote } from "@opscrew/iac-templates";
import { AppNameSchema, type DeployPlan, onGitHub } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { requirePipeline } from "../environments/no-runner";
import { readStrict } from "../rotate/values-pending";
import { planFile } from "../runners/words";
import { workflowDigestAt } from "../shared";
import { requestApproval } from "../shared/approvals";
import { deployPauseOf, setDeployPause, waitForDeploys } from "../shared/deploy-pause";
import { requireGitRepo } from "../shared/github";
import { setupGitHub } from "./credentials";
import { type PostgresRebuild, type RebuildInput, rebuildPlan } from "./postgres-rebuild";
import { activatePostgres } from "./postgres-rebuild-activate";
import { hostCheckpoint, saveCheckpoint } from "./postgres-rebuild-checkpoint";
import { RebuildFactsSchema, sourceImage } from "./postgres-rebuild-host";
import { generationRecord } from "./postgres-rebuild-layout";
import { postgresRelease } from "./postgres-rebuild-release";
import { Window } from "./postgres-rebuild-window";
import { prepareWorkflow, writeWorkflowChanges } from "./postgres-rebuild-workflow";
import type { ProvisionServices } from "./types";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
export const PendingSchema = z.strictObject({
  app: AppNameSchema,
  environment: z.string(),
  service: z.string().regex(/^[a-z][a-z0-9-]*$/),
  branch: z.string(),
  stage: digest,
  rehearsal: digest,
  archive: digest,
  sourceCompose: digest,
  targetCompose: digest,
  targetPlan: digest,
  workflow: digest,
  sourceWorkflow: digest,
  snapshot: z.strictObject({ source: digest, target: digest }),
  workflowChanges: z
    .array(
      z.strictObject({
        path: z.string().regex(/^(?!.*(?:^|\/)\.\.(?:\/|$))[a-zA-Z0-9_./-]+$/),
        source: digest,
        target: digest,
      }),
    )
    .max(128),
  base: commit,
  source: RebuildFactsSchema,
  window: Window.optional(),
  previousWindow: digest.optional(),
  completed: z.literal(true).optional(),
  cancelling: z.literal(true).optional(),
});
export type PendingPostgresRelease = z.infer<typeof PendingSchema>;

export function pendingPostgresFile(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "pending_postgres_rebuild.json");
}

export function pendingPostgresRelease(deps: Pick<PhaseDeps, "paths">) {
  return readStrict(pendingPostgresFile(deps), PendingSchema);
}

const stop = (message: string) => new OpsCrewError("PHASE_PRECONDITION", message);

/** Read the immutable GitHub release and verify it really honors this environment's pause. */
export async function postgresRepository(
  deps: PhaseDeps,
  services: ProvisionServices,
  plan: DeployPlan,
  at?: string,
) {
  requirePipeline(
    plan,
    deps.paths.environment,
    "rebuild the app's PostgreSQL for another image or version",
  );
  if (!onGitHub(plan.cicd))
    throw stop("PostgreSQL cutover currently requires a generated GitHub Actions deployment.");
  const git = await requireGitRepo(deps);
  const github = await setupGitHub(deps, git, services);
  const ref = await git.remoteBranchSha(plan.cicd.branch);
  if (!ref || !commit.safeParse(ref).success)
    throw stop("The release branch has no verified commit on origin.");
  const getFile = github.api.fileText?.bind(github.api);
  if (!getFile) throw stop("The GitHub adapter cannot read the committed release files.");
  const optionalFile = (path: string, at = ref) => getFile(github.owner, github.repo, path, at);
  const file = async (path: string, at = ref) => {
    const content = await optionalFile(path, at);
    if (!content) throw stop(`The release is missing ${path} at ${at}.`);
    return content;
  };
  // The generated deploy job can carry its commands inline or run versioned shell helpers.
  // Always read those helpers from the same immutable commit as the workflow.
  const workflowDigest = async (rev: string, workflow?: string) => {
    return workflowDigestAt(plan, (path) => optionalFile(path, rev), workflow);
  };
  const rev = at ?? ref;
  const workflow = await file(plan.cicd.workflowPath, rev);
  const parsed = parse(workflow);
  const condition = parsed?.jobs?.deploy?.if;
  if (condition !== serverDeployCondition(plan))
    throw stop(
      "Regenerate and merge the deployment workflow with the current OpsCrew version. The committed deploy job must honor the PostgreSQL maintenance pause for pushes, explicit image deployments and rollbacks.",
    );
  const digest = await workflowDigest(rev, workflow);
  if (!digest)
    throw stop(
      "The release is missing a file used by its generated deployment workflow. Restore its helpers and line-ending attributes in a reviewed commit.",
    );
  return { github, git, ref, file, optionalFile, workflow: digest, workflowDigest };
}

export async function postgresTargetCommitted(
  deps: PhaseDeps,
  services: ProvisionServices,
  plan: DeployPlan,
  pending: PendingPostgresRelease,
) {
  const repo = await postgresRepository(deps, services, plan);
  return (
    repo.workflow === pending.workflow &&
    sha256Hex(await repo.file(planFile(plan))) === pending.targetPlan &&
    sha256Hex(await repo.file(runtimeDir(plan) + "/compose.yaml")) === pending.targetCompose
  );
}

/** Stage the normal release after a verified rehearsal. The old live database continues serving. */
export async function stagePostgres(
  deps: PhaseDeps,
  services: ProvisionServices,
  args: {
    input: RebuildInput;
    rehearsal: PostgresRebuild;
    remote: RemoteExec;
    planOnly: boolean;
    command: string;
  },
): Promise<PostgresRebuild> {
  const { input, rehearsal, remote, planOnly, command } = args;
  const { plan } = input;
  const checksum = rehearsal.preparedChecksum;
  if (!checksum || rebuildPlan(input).hash !== rehearsal.hash)
    throw stop("The PostgreSQL rehearsal identity changed.");
  const repository = await postgresRepository(deps, services, plan);
  const old = await hostCheckpoint(remote, plan);
  if (old?.cancelling)
    throw stop("The release is being cancelled. Continue with --cancel-postgres-rebuild.");
  const baseCommit = old?.base ?? repository.ref;
  const path = `${runtimeDir(plan)}/compose.yaml`;
  const original = await repository.file(path, baseCommit);
  const generation = generationRecord(rehearsal.hash, input.facts.layout);
  const workflow = await prepareWorkflow(deps, services, input, generation, (p) =>
    repository.file(p, baseCommit),
  );
  const release = postgresRelease(
    plan,
    input.change.service.name,
    rehearsal.hash,
    checksum,
    baseCommit,
    original,
    {
      source: workflow.source,
      target: workflow.target,
      snapshot: workflow.snapshot,
      changed: workflow.files.map((f) => f.path),
    },
    generation,
    sourceImage(input.facts),
  );
  const pending: PendingPostgresRelease = {
    app: plan.app.name,
    environment: input.environment,
    service: release.service,
    branch: plan.cicd.branch,
    stage: release.hash,
    rehearsal: rehearsal.hash,
    archive: checksum,
    base: baseCommit,
    workflow: workflow.target,
    sourceWorkflow: workflow.source,
    snapshot: workflow.snapshot,
    workflowChanges: workflow.files.map((f) => ({
      path: f.path,
      source: sha256Hex(f.source),
      target: sha256Hex(f.target),
    })),
    sourceCompose: release.compose.source,
    targetCompose: release.compose.target,
    targetPlan: release.plan.target,
    source: input.facts,
  };
  if (old && (old.stage !== pending.stage || old.workflow !== pending.workflow))
    throw stop(
      "The staged PostgreSQL release differs from the previous one. Keep deploys paused and inspect the saved plan.",
    );
  const pause = await deployPauseOf(repository.github, plan);
  if (pause && !(pause.reason === "postgres-rebuild" && pause.hash === pending.stage))
    throw stop("Another operation already controls deployments for this environment.");
  const server = await remote.run(
    `sha256sum ${shellQuote(`${appDir(plan)}/compose.yaml`)} | cut -d ' ' -f 1`,
  );
  if (server.exitCode !== 0 || server.stdout.trim() !== pending.sourceCompose)
    throw stop("The live server's Compose file differs from the approved release source.");
  const staged: PostgresRebuild = {
    service: release.service,
    hash: release.hash,
    lines: release.lines,
    estimates: ["The app remains online while the release is staged. No paid resource is created."],
    alternatives: ["Keep the original database in service."],
    summary: {
      phase: "staging",
      text: "Pause automatic deployments and prepare the release files for review. The app stays online and accepts writes.",
    },
  };
  if (
    old &&
    repository.ref !== baseCommit &&
    repository.workflow === pending.workflow &&
    (await repository.file(path)) === release.compose.text &&
    sha256Hex(await repository.file(release.plan.path)) === pending.targetPlan &&
    pause?.reason === "postgres-rebuild"
  ) {
    deps.reporter.info(
      `Commit ${repository.ref} contains the staged PostgreSQL release and deployments are paused.`,
    );
    return activatePostgres(deps, services, { plan, pending: old, remote, command, planOnly });
  }
  if (repository.ref !== baseCommit)
    throw stop(
      "The release branch moved and does not contain the approved PostgreSQL release. Review its changes before continuing.",
    );
  const localCompose = await readTextIfExists(join(deps.paths.root, path));
  if (localCompose !== original && localCompose !== release.compose.text)
    throw stop(
      "The working tree's Compose file differs from the release. Preserve or commit those changes first.",
    );
  deps.reporter.info([...release.lines, `Release staging hash: ${release.hash}`].join("\n"));
  if (planOnly) return staged;
  await requestApproval(deps, {
    kind: "iac-apply",
    title: `Stage the PostgreSQL release for ${release.service}`,
    details: release.lines.join("\n"),
    hash: release.hash,
    refused: {
      plan: "PostgreSQL release staging",
      unchanged: "The database continues to serve the app.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(release.hash);
  if ((await repository.git.remoteBranchSha(plan.cicd.branch)) !== repository.ref)
    throw stop("The deployment branch changed after approval.");
  // Save the intended identity first. Retrying after an interrupted pause or local write is safe.
  await saveCheckpoint(deps, remote, plan, old, old ?? pending);
  await setDeployPause(
    deps,
    repository.github,
    plan,
    {
      reason: "postgres-rebuild",
      hash: release.hash,
      since: deps.clock.now().toISOString(),
    },
    true,
  );
  await waitForDeploys(deps, repository.github, plan, services, {
    outcome: "the database remains online.",
    hint: "Retry staging after the running deploy finishes.",
  });
  const confirmed = await deployPauseOf(repository.github, plan);
  if (confirmed?.reason !== "postgres-rebuild" || confirmed.hash !== release.hash)
    throw stop("The deployment pause changed before the release could be staged.");
  await writeWorkflowChanges(deps.paths.root, workflow.files);
  await writeFileAtomic(join(deps.paths.root, release.compose.path), release.compose.text);
  await writeFileAtomic(deps.paths.files.plan, release.plan.text);
  deps.reporter.info(
    `Review and merge ${[release.plan.path, release.compose.path, ...workflow.files.map((f) => f.path)].join(", ")} into ${plan.cicd.branch}. Keep deploys paused, then run ${command} --plan-only for the cutover.`,
  );
  return { ...staged, releaseStaged: true };
}
