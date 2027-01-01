import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { loginsLoadNotes, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, postgresExtensions } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { moveTimeoutMs } from "../retarget/server-ops";
import { planFile } from "../runners/words";
import { changeGenerated, GeneratedValuesSchema } from "../shared/app-secrets";
import { requestApproval } from "../shared/approvals";
import { clearDeployPause, deployPauseOf, waitForDeploys } from "../shared/deploy-pause";
import type { PostgresRebuild, RebuildInput } from "./postgres-rebuild";
import { checkpointDigest, saveCheckpoint } from "./postgres-rebuild-checkpoint";
import { cutoverScript } from "./postgres-rebuild-cutover";
import { releaseImage } from "./postgres-rebuild-host";
import { generationRecord } from "./postgres-rebuild-layout";
import { type PendingPostgresRelease, postgresRepository } from "./postgres-rebuild-stage";
import { postgresWindow } from "./postgres-rebuild-window";
import type { ProvisionServices } from "./types";

const refuse = (text: string) => new OpsCrewError("PHASE_PRECONDITION", text);

/** Only these journal outcomes are safe to surface outside the operator's terminal. */
const recoveryMessages = {
  interrupted:
    "The PostgreSQL maintenance run did not report a terminal state. Keep deploys paused and re-plan to resume from the durable journal.",
  recovered:
    "The original PostgreSQL and its writers were recovered before any target writes. Re-plan the next maintenance window with its new hash.",
  fenced:
    "The new database is live and remains fenced from the old one. Fetch the release branch, restore the approved runtime files in a forward commit if they changed, then re-plan to reconcile the pause.",
} as const;

export class PostgresRecoveryError extends OpsCrewError {
  constructor(outcome: keyof typeof recoveryMessages) {
    super("PHASE_PRECONDITION", recoveryMessages[outcome]);
  }
}

/** Resume from the protected local approval record, including when the original is offline. */
export async function activatePostgres(
  deps: PhaseDeps,
  services: ProvisionServices,
  o: {
    plan: DeployPlan;
    pending: PendingPostgresRelease;
    remote: RemoteExec;
    command: string;
    planOnly: boolean;
  },
): Promise<PostgresRebuild> {
  const { plan, pending, remote, command, planOnly } = o;
  const service = plan.services.find((s) => s.name === pending.service && s.kind === "postgres");
  if (
    !service ||
    plan.app.name !== pending.app ||
    deps.paths.environment !== pending.environment ||
    plan.deployment.postgresDataGenerations?.[service.name] !==
      generationRecord(pending.rehearsal, pending.source.layout)
  )
    throw refuse("The staged database generation or environment changed.");
  const release = await postgresRepository(deps, services, plan, pending.window?.release);
  const originalRef = pending.window?.release ?? release.ref;
  const targetPath = `${runtimeDir(plan)}/compose.yaml`;
  const target = await release.file(targetPath, originalRef);
  if (
    sha256Hex(target) !== pending.targetCompose ||
    sha256Hex(await release.file(planFile(plan), originalRef)) !== pending.targetPlan ||
    release.workflow !== pending.workflow
  )
    throw refuse(
      "The deployment branch no longer contains the approved PostgreSQL runtime, plan and workflow. Keep deploys paused.",
    );
  const pause = await deployPauseOf(release.github, plan);
  if (pending.completed && pause === undefined && pending.window) {
    // The database and generated values were confirmed before clearing this exact pause. A lost
    // process between that clear and local cleanup must not initiate another cutover.
    if (!planOnly) await saveCheckpoint(deps, remote, plan, pending, undefined);
    return {
      service: pending.service,
      hash: pending.window.hash,
      lines: [],
      estimates: [],
      alternatives: [],
      summary: {
        phase: "cutover",
        text: "The database is already active and deployments have resumed. Finish clearing the maintenance checkpoint.",
      },
      ...(planOnly ? {} : { activated: true }),
    };
  }
  if (pause?.reason !== "postgres-rebuild" || pause.hash !== pending.stage)
    throw refuse(
      "The staged PostgreSQL deployment pause is absent or belongs to another operation.",
    );
  const input: RebuildInput = {
    plan,
    environment: pending.environment,
    change: {
      service,
      recorded: pending.source.extensions.filter((e) => e !== "plpgsql"),
      planned: postgresExtensions(service),
    },
    facts: pending.source,
  };
  const image = releaseImage(target, service.name);
  const freshWindow = () =>
    postgresWindow(remote, input, pending, { commit: release.ref, image }, pending.previousWindow);
  const window = pending.window ?? (await freshWindow());
  const moved = window.release !== release.ref;
  const compatible =
    !moved ||
    ((await release.git.isAncestor(window.release, release.ref)) &&
      sha256Hex((await release.optionalFile(targetPath)) ?? "") === pending.targetCompose &&
      sha256Hex((await release.optionalFile(planFile(plan))) ?? "") === pending.targetPlan &&
      (await release.workflowDigest(release.ref)) === pending.workflow);
  const lines = [...window.lines];
  if (moved)
    lines.push(
      compatible
        ? `Resume the approved database transition and allow deploys from descendant commit ${release.ref}. Its plan, workflow, deploy helpers and Compose are identical. Subsequent deploys can run the newer app code.`
        : `Recover only an already-started window using its immutable release ${window.release}. Keep deploys paused at ${release.ref}. Fetch the branch and merge a forward commit restoring the reviewed plan, Compose, workflow and deploy helpers before deployments can resume.`,
    );
  const approval = moved
    ? sha256Hex(
        canonicalJson({
          kind: "postgres-reconcile-release",
          window: window.hash,
          head: release.ref,
          compatible,
          lines,
        }),
      )
    : window.hash;
  const result: PostgresRebuild = {
    service: service.name,
    hash: approval,
    lines,
    estimates: window.estimates,
    alternatives: ["Keep the current database online and retain the verified backups."],
    cutover: true,
    summary:
      pending.window || moved
        ? {
            phase: "recovery",
            text: compatible
              ? "Resume the approved database transition using its journal. The original can be recovered before the new database accepts writes. After that, recovery continues on the new database."
              : "Recover the existing window using its reviewed release. Deployments stay paused until a forward commit restores the reviewed files.",
          }
        : {
            phase: "cutover",
            text: "Stop writers, preserve the original database, take a fresh backup and verify the restored data and permissions. The app is offline during the switch. Before the new database accepts writes, failure restores the original. After that, recovery preserves new writes on the new database.",
            ...(window.estimatedMinutes === undefined ? {} : { minutes: window.estimatedMinutes }),
          },
  };
  deps.reporter.info(
    [
      ...lines,
      ...window.estimates,
      `Production cutover hash: ${approval}. Confirm the app name ${plan.app.name} for this maintenance window.`,
    ].join("\n"),
  );
  if (planOnly) return result;
  await requestApproval(deps, {
    kind: "iac-apply",
    title: `Activate the pgvector generation for ${service.name}`,
    details: lines.join("\n"),
    hash: approval,
    guard: { allowDestroy: true, confirmPhrase: plan.app.name },
    refused: {
      plan: "PostgreSQL production cutover",
      unchanged: "The active database was not changed by this command.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(approval);
  await waitForDeploys(deps, release.github, plan, services, {
    outcome: "the database was not changed by this command.",
    hint: "Wait for the existing deploy, then retry the maintenance window.",
  });
  const confirmed = await deployPauseOf(release.github, plan);
  if (
    confirmed?.reason !== "postgres-rebuild" ||
    confirmed.hash !== pending.stage ||
    (await release.git.remoteBranchSha(plan.cicd.branch)) !== release.ref ||
    (!pending.window && (await freshWindow()).hash !== window.hash)
  )
    throw refuse("The deploy pause, release commit or running writers changed after approval.");
  const saved = { ...pending, window };
  await saveCheckpoint(deps, remote, plan, pending, saved);
  const reply = await remote.run("sh -s", {
    input:
      cutoverScript(input, pending, window, target, {
        record: checkpointDigest(saved),
        recoveryOnly: !compatible,
      }) + "\n",
    timeoutMs: Math.max(900000, moveTimeoutMs(input.facts.sizeBytes) * 8),
  });
  const state = reply.stdout.trim();
  if (
    reply.timedOut ||
    reply.exitCode !== 0 ||
    ![`window ${window.hash} live`, `window ${window.hash} recovered`].includes(state)
  )
    throw new PostgresRecoveryError("interrupted");
  if (state.endsWith(" recovered")) {
    const { window: _window, ...prior } = saved;
    await saveCheckpoint(deps, remote, plan, saved, { ...prior, previousWindow: window.hash });
    throw new PostgresRecoveryError("recovered");
  }
  for (const note of loginsLoadNotes(reply.stderr)) deps.reporter.warn(note);
  const latest = await deployPauseOf(release.github, plan);
  if (
    latest?.reason !== "postgres-rebuild" ||
    latest.hash !== pending.stage ||
    !compatible ||
    (await release.git.remoteBranchSha(plan.cicd.branch)) !== release.ref
  )
    throw new PostgresRecoveryError("fenced");
  await changeGenerated(deps, (values) => ({
    ...values,
    postgresExtensions: {
      ...GeneratedValuesSchema.parse(values).postgresExtensions,
      [service.name]: [...postgresExtensions(service)].sort(),
    },
    postgresDataGenerations: {
      ...GeneratedValuesSchema.parse(values).postgresDataGenerations,
      [service.name]: generationRecord(pending.rehearsal, pending.source.layout),
    },
  }));
  const completed = { ...saved, completed: true as const };
  await saveCheckpoint(deps, remote, plan, saved, completed);
  if (!(await clearDeployPause(deps, release.github, plan, "postgres-rebuild", pending.stage)))
    throw refuse(
      "The approved deployment pause changed before it could be cleared. Inspect the current pause.",
    );
  await saveCheckpoint(deps, remote, plan, completed, undefined);
  deps.reporter.info(
    `The pgvector generation of ${service.name} is live. The original cluster and both archives were retained.`,
  );
  return { ...result, activated: true };
}
