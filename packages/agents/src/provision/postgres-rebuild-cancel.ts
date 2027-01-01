import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { appDir, runtimeDir, shellQuote, workflowStepPaths } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { isMap, isSeq, parseDocument } from "yaml";
import type { PhaseDeps } from "../context";
import { planFile } from "../runners/words";
import { requestApproval } from "../shared/approvals";
import { clearDeployPause, deployPauseOf, waitForDeploys } from "../shared/deploy-pause";
import { type PostgresRebuild, rebuildPaths } from "./postgres-rebuild";
import { saveCheckpoint } from "./postgres-rebuild-checkpoint";
import { containerImage, sourceImage, withoutTag } from "./postgres-rebuild-host";
import { type PendingPostgresRelease, postgresRepository } from "./postgres-rebuild-stage";
import { editableMap, literalString, literalStrings } from "./postgres-rebuild-yaml";
import type { ProvisionServices } from "./types";

/** Revert a release by an ordinary commit. Never revert a database that may have accepted a write. */
export async function cancelPostgres(
  deps: PhaseDeps,
  services: ProvisionServices,
  plan: DeployPlan,
  remote: RemoteExec,
  pending: PendingPostgresRelease,
  planOnly: boolean,
  command: string,
): Promise<PostgresRebuild> {
  const stop = (msg: string) => new OpsCrewError("PHASE_PRECONDITION", msg);
  const repo = await postgresRepository(deps, services, plan);
  if (
    pending.app !== plan.app.name ||
    pending.environment !== deps.paths.environment ||
    pending.branch !== plan.cicd.branch ||
    pending.completed
  )
    throw stop(
      "Only the active environment's unfinished PostgreSQL staging operation can be cancelled.",
    );
  if (
    ![pending.sourceWorkflow, pending.workflow].includes(repo.workflow) ||
    (await repo.workflowDigest(pending.base)) !== pending.sourceWorkflow
  )
    throw stop(
      "Restore the reviewed deployment workflow and its helpers in a forward commit before cancelling the PostgreSQL release.",
    );
  const pause = await deployPauseOf(repo.github, plan);
  if (pause && (pause.reason !== "postgres-rebuild" || pause.hash !== pending.stage))
    throw stop("Another operation owns this environment's deployments.");
  const path = planFile(plan),
    composePath = runtimeDir(plan) + "/compose.yaml";
  const originalCompose = await repo.file(composePath, pending.base);
  const originalPlan = await repo.file(path, pending.base);
  if (sha256Hex(originalCompose) !== pending.sourceCompose)
    throw stop("The original PostgreSQL release no longer verifies.");
  const doc = parseDocument(originalPlan);
  const entries = editableMap(doc.contents)?.get("services", true);
  if (doc.errors.length || !isSeq(entries) || entries.anchor)
    throw stop("The original plan must contain a directly editable list of services.");
  const names = entries.items.map((entry) =>
    isMap(entry) && !entry.has("<<") ? literalString(entry.get("name", true)) : undefined,
  );
  const index = names.indexOf(pending.service);
  if (names.includes(undefined) || index < 0 || index !== names.lastIndexOf(pending.service))
    throw stop("The original plan must identify the staged database unambiguously.");
  const entry = editableMap(entries.items[index]);
  const options = editableMap(entry?.get("options", true));
  if (
    !entry ||
    (entry.has("options") && !options) ||
    (options?.has("extensions") && !literalStrings(options.get("extensions", true)))
  )
    throw stop("The staged database options must be directly editable in the original plan.");
  const extensions = pending.source.extensions.filter((e) => e !== "plpgsql");
  const field = ["services", index, "options", "extensions"];
  if (extensions.length) doc.setIn(field, extensions);
  else doc.deleteIn(field);
  const backout = doc.toString({ lineWidth: 0 });
  const liveCompose = await repo.file(composePath),
    livePlan = await repo.file(path);
  if (
    ![pending.sourceCompose, pending.targetCompose].includes(sha256Hex(liveCompose)) ||
    ![sha256Hex(originalPlan), pending.targetPlan, sha256Hex(backout)].includes(sha256Hex(livePlan))
  )
    throw stop(
      "The deployment branch changed the staged files. Reconcile their unrelated changes in a reviewed forward commit before cancelling.",
    );
  const ready =
    repo.workflow === pending.sourceWorkflow &&
    liveCompose === originalCompose &&
    (livePlan === backout ||
      (extensions.length === 0 &&
        !doc.hasIn(field) &&
        originalPlan === livePlan &&
        !parseDocument(livePlan).hasIn(field)));
  const stage = ready ? "resume" : "prepare";
  const hash = sha256Hex(
    canonicalJson({
      kind: "postgres-rebuild-cancel",
      stage,
      pending: pending.stage,
      head: repo.ref,
      compose: sha256Hex(originalCompose),
      plan: sha256Hex(backout),
    }),
  );
  const paths = rebuildPaths(plan, { name: pending.service }, pending.source.layout);
  const dir = paths.source;
  const guards = [
    `cd ${shellQuote(appDir(plan))}`,
    ...(pending.window
      ? [
          `j=${shellQuote(`${paths.candidate}/window-${pending.window.hash}`)}; test ! -L "$j" && { test ! -e "$j" || { test "$(cat "$j/identity")" = ${shellQuote(pending.window.hash)} && test "$(cat "$j/state")" = recovered; }; } || exit 1`,
        ]
      : []),
    `test "$(sha256sum compose.yaml | cut -d ' ' -f 1)" = ${shellQuote(pending.sourceCompose)}`,
    `id="$(docker compose ps --status running -q ${shellQuote(pending.service)})"; test -n "$id" && test "$(${containerImage('"$id"')})" = ${shellQuote(withoutTag(sourceImage(pending.source)))} && test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$id")" = ${shellQuote(dir)} || exit 1`,
  ];
  const check = await remote.run("sh -s", { input: ["set -eu", ...guards].join("\n") + "\n" });
  if (check.timedOut || check.exitCode !== 0)
    throw stop(
      "The original generation is not verified live, or maintenance is in progress. Finish or recover the existing window before cancelling.",
    );
  const lines = [
    ready
      ? `The original stock runtime is committed at ${repo.ref}. Clear only this operation's deployment pause.`
      : `Stage the original deployment helpers, PostgreSQL Compose file and its former extensions in ${path}. Review and merge the staged files, then repeat this command to resume deployments.`,
    "Keep the original running database, its verified backups and the rehearsal copy.",
  ];
  const result = {
    service: pending.service,
    hash,
    ...(ready ? {} : { resumes: true }),
    lines,
    estimates: ["The original database stays online."],
    alternatives: ["Continue the staged upgrade."],
    summary: {
      phase: "cancellation" as const,
      text: ready
        ? "Clear the deployment pause. The original database stays online."
        : "Prepare the original release files for review. The original database stays online and deployments remain paused until the files are merged.",
    },
  };
  deps.reporter.info([...lines, `Cancellation hash: ${hash}`].join("\n"));
  if (planOnly) return result;
  await requestApproval(deps, {
    kind: "iac-apply",
    title: "Cancel the staged PostgreSQL release",
    details: lines.join("\n"),
    hash,
    refused: {
      plan: "PostgreSQL release cancellation",
      unchanged: "Deployments retain their current state.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedPlan(hash);
  if ((await repo.git.remoteBranchSha(plan.cicd.branch)) !== repo.ref)
    throw stop("The release branch moved. Review the cancellation again.");
  const cancelled = { ...pending, cancelling: true as const };
  await saveCheckpoint(deps, remote, plan, pending, cancelled, guards);
  if (!ready) {
    const originalWorkflow = await repo.file(plan.cicd.workflowPath, pending.base);
    const allowedPaths = new Set([
      plan.cicd.workflowPath,
      ...workflowStepPaths(plan, originalWorkflow),
    ]);
    const restoreHelpers = await Promise.all(
      pending.workflowChanges.map(async (f) => {
        if (!allowedPaths.has(f.path))
          throw stop("The pending release named a file outside this deployment workflow.");
        const text = await repo.file(f.path, pending.base);
        if (sha256Hex(text) !== f.source) throw stop("The original deployment helper changed.");
        return [f.path, join(deps.paths.root, f.path), [f.source, f.target], text] as const;
      }),
    );
    for (const [name, dest, allowed, text] of [
      ...restoreHelpers,
      [
        composePath,
        join(deps.paths.root, composePath),
        [pending.sourceCompose, pending.targetCompose],
        originalCompose,
      ],
      [
        path,
        deps.paths.files.plan,
        [sha256Hex(originalPlan), pending.targetPlan, sha256Hex(backout)],
        backout,
      ],
    ] as const) {
      const local = await readTextIfExists(dest);
      if (local === undefined || !allowed.some((d) => d === sha256Hex(local)))
        throw stop(`Preserve the local changes to ${name} before staging cancellation.`);
      if (local !== text) await writeFileAtomic(dest, text);
    }
    return { ...result, releaseStaged: true, cancellationStaged: true };
  }
  await waitForDeploys(deps, repo.github, plan, services, {
    outcome: "the current database remains online.",
    hint: "Retry cancellation after the deploy finishes.",
  });
  const now = await deployPauseOf(repo.github, plan);
  if (
    (await repo.git.remoteBranchSha(plan.cicd.branch)) !== repo.ref ||
    (now && (now.reason !== "postgres-rebuild" || now.hash !== pending.stage))
  )
    throw stop("The release or its pause changed. Review cancellation again.");
  if (now && !(await clearDeployPause(deps, repo.github, plan, "postgres-rebuild", pending.stage)))
    throw stop("The release pause changed before cancellation completed.");
  await saveCheckpoint(deps, remote, plan, cancelled, undefined, guards);
  return { ...result, cancelled: true };
}
