/**
 * A change of the deploy secrets on the server that one approval covers together with the start that
 * gives the app the new values (feature 123, FR-12307): `opscrew values set --redeploy` and
 * `opscrew rotate` where no pipeline deploys the app. Either both are approved or nothing changes, and
 * a change whose start then didn't succeed says which command finishes it.
 */
import type { ApprovalRecord, ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, sha256Hex } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "../shared/approvals";
import { continued } from "../shared/errors";

/** A change approved with the start after it. */
export interface CoveredChange {
  /** The approval's title. */
  title: string;
  /** What the approval says of the change; the start's own lines follow. */
  lines: readonly string[];
  /** The change's own hash: its plans', which the approval's hash binds. */
  hash: string;
  /** Build values as the change leaves them, `undefined` for a removed one: the release builds with them. */
  build?: Readonly<Record<string, string | undefined>>;
  /** The command that asks, with its flags and no `--approve`. */
  command: string;
  /** Makes the change, under `approval` of the hash `approvedAs`, just before the start. */
  apply(approval: ApprovalRecord, approvedAs: string): Promise<void>;
  /** What is so when the change is made and the start didn't succeed, as a sentence. */
  made: string;
  /** The command that then finishes it. */
  finish: string;
}

/** The approval's hash for a start whose own is `start`. */
export function coveredHash(start: string, change: CoveredChange | undefined): string {
  if (change === undefined) return start;
  return sha256Hex(canonicalJson({ kind: "change-and-start", change: change.hash, start }));
}

/**
 * The request for `start`'s approval, or for the change's and the start's together: then it has the
 * kind of a plan of the server, which the change is. `start` names `hash` already.
 */
export function coveredRequest(
  start: ApprovalRequest,
  change: CoveredChange | undefined,
): ApprovalRequest {
  if (change === undefined) return start;
  return {
    ...start,
    kind: "host-apply",
    title: change.title,
    details: [
      ...change.lines,
      "",
      `Then, under this same approval: ${start.title}`,
      start.details,
    ].join("\n"),
  };
}

/** Asks for `request`. @throws PlanRefusedError, or the store's error for an approval it lacks. */
export async function requireApproval(
  deps: Pick<PhaseDeps, "approvals">,
  request: ApprovalRequest & { planHash: string },
  refusal: { plan: string; unchanged: string; command: string },
): Promise<ApprovalRecord> {
  const { planHash, confirmPhrase } = request;
  const approval = await deps.approvals.request(request);
  if (!approval.approved) {
    const confirm = confirmPhrase === undefined ? "" : ` --confirm ${confirmPhrase}`;
    throw new PlanRefusedError({
      plan: refusal.plan,
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: refusal.unchanged,
      hint: `Run \`${refusal.command}\` again and approve it, or pass --approve ${planHash}${confirm} in a script (it works once).`,
    });
  }
  if (request.kind === "host-apply") await deps.approvals.assertApprovedHostPlan(planHash);
  else await deps.approvals.assertApprovedRemoteExec(planHash);
  return approval;
}

/** Runs `start` after the change; its error then says what is changed already, and the way on. */
export async function afterChange<T>(
  change: CoveredChange | undefined,
  approval: ApprovalRecord,
  approvedAs: string,
  start: () => Promise<T>,
): Promise<T> {
  if (change === undefined) return start();
  await change.apply(approval, approvedAs);
  try {
    return await start();
  } catch (error) {
    throw continued(error, {
      said: change.made,
      next: `Then run \`${change.finish}\`.`,
    });
  }
}
