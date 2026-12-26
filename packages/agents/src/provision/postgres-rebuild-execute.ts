import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { requestApproval } from "../shared/approvals";
import type { PostgresRebuild, RebuildInput } from "./postgres-rebuild";
import { prepareRebuild } from "./postgres-rebuild-remote";

const PREPARATION_TITLE = "Rehearse the PostgreSQL extension upgrade for ";

/** The CLI can accept an exact rehearsal hash in scripts. Other remote commands keep their gate. */
export function isPostgresRehearsalRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(PREPARATION_TITLE) &&
    /^[a-z][a-z0-9-]*$/.test(request.title.slice(PREPARATION_TITLE.length)) &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** The approved rehearsal writes only its candidate and backup. The active database is unaffected. */
export async function executePreparation(
  deps: Pick<PhaseDeps, "approvals"> & { reporter: Pick<PhaseDeps["reporter"], "warn"> },
  plan: PostgresRebuild,
  command: string,
  recheck: () => Promise<{ remote: RemoteExec; input: RebuildInput; plan: PostgresRebuild }>,
): Promise<string> {
  await requestApproval(deps, {
    kind: "remote-exec",
    title: `${PREPARATION_TITLE}${plan.service}`,
    details: [...plan.lines, ...plan.estimates].join("\n"),
    hash: plan.hash,
    refused: {
      plan: "PostgreSQL restore rehearsal",
      again: command,
      unchanged: "The source and the candidate were not changed.",
    },
  });
  await deps.approvals.assertApprovedRemoteExec(plan.hash);
  const fresh = await recheck();
  if (fresh.plan.hash !== plan.hash) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The source database or the rehearsal plan changed after approval. Generate a new plan.",
    );
  }
  const checksum = await prepareRebuild(fresh.remote, fresh.input, plan.hash, (note) =>
    deps.reporter.warn(note),
  );
  return checksum;
}
