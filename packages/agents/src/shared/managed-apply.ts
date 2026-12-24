/**
 * The result of a managed-cloud apply (AWS, Azure, Google Cloud; issue #87). The engine reports a
 * failed apply as `{ ok: false }` rather than throwing, so each managed-cloud provision and destroy
 * checks it here before anything follows the apply (secrets, DNS records, success messages).
 */
import type { IacApplyResult } from "@opscrew/contracts";
import { OpsCrewError, redactOutput } from "@opscrew/core";
import type { PhaseDeps } from "../context";

export interface ManagedApplyOutcome {
  /** The provider in prose, for example `AWS`, `Azure` or `Google Cloud`. */
  readonly provider: string;
  /** Prefix of the audit action, as the provider's other entries use it (`aws`, `azure`, `gcp`). */
  readonly auditPrefix: string;
  /** `provision` applies a plan; `destroy` applies a destroy plan. */
  readonly operation: "provision" | "destroy";
  readonly appName: string;
  /** The approved plan's hash: the audit entry's target. */
  readonly planHash: string;
  readonly result: IacApplyResult;
  /** What to do about a cause of a failed provision that the cloud's own part knows. */
  readonly advice?: (log: string) => string | undefined;
}

/** What S3 and Cloud Storage answer when another customer has the bucket's name. */
const BUCKET_NAME_TAKEN = /BucketAlreadyExists|requested bucket name is not available/;

/** The last `count` lines of an engine log. */
function lastLines(text: string, count = 8): string {
  return text.trim().split(/\r?\n/).slice(-count).join("\n");
}

/**
 * Records the apply's outcome in the audit log, then stops with `ENGINE_FAILED` when the engine
 * reported a failure. The engine may have created, changed or deleted resources before it stopped,
 * and the message says so; it shows the last lines of the redacted engine log.
 */
export async function requireManagedApplySucceeded(
  deps: Pick<PhaseDeps, "audit" | "clock" | "redactor">,
  outcome: ManagedApplyOutcome,
): Promise<void> {
  const { provider, operation, appName, planHash, result } = outcome;
  await deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "iac",
    actor: "opscrew",
    action: `${outcome.auditPrefix}-${operation === "destroy" ? "destroy-apply" : "apply"}`,
    ...(operation === "provision" ? { phase: "provision" as const } : {}),
    target: planHash,
    decision: result.ok ? "approved" : "refused",
    detail: result.ok ? "apply finished" : "apply failed",
  });
  if (result.ok) return;

  // The engine refuses a saved plan when the state changed after it was made (another apply ran in
  // between), before it changes anything: a fresh plan is needed, not a check of the console.
  if (operation === "provision" && /Saved plan is stale/.test(result.log)) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The saved plan is out of date: the infrastructure changed after it was made. Nothing was changed.",
      { hint: "Run `opscrew provision --plan-only` again and approve the new hash." },
    );
  }

  const log = lastLines(redactOutput(result.log, deps.redactor.redact));
  if (operation === "destroy") {
    const head = `Destroying the ${provider} deployment ${appName} failed part-way. Some of its resources may already be deleted while others remain and are still billed.`;
    throw new OpsCrewError("ENGINE_FAILED", log === "" ? head : `${head}\n${log}`, {
      hint: `Check in the ${provider} console what is still running. Fix the cause shown above, then run \`opscrew destroy\` again; it plans the removal of what remains and asks for your typed confirmation again.`,
    });
  }
  const advice = outcome.advice?.(result.log);
  // Only an app designed before issue #540 has a bucket in its plan.
  const bucket = BUCKET_NAME_TAKEN.test(result.log)
    ? " Another customer of the cloud has a bucket with the name the plan gives the app's. OpsCrew no longer makes buckets: remove `components.storage` from `target` in opscrew/plan.yaml, and give the app a bucket you have through its own variables."
    : "";
  const head = `Applying the approved ${provider} plan for ${appName} failed part-way. ${provider} may already have created, changed or deleted some of its resources, and what it created is billed.`;
  throw new OpsCrewError("ENGINE_FAILED", log === "" ? head : `${head}\n${log}`, {
    hint: `${advice === undefined ? "" : `${advice} `}OpsCrew stopped there and wrote no secrets and no DNS records. OpsCrew does not undo what the apply already changed: check it in the ${provider} console.${bucket} Fix the cause shown above, then run \`opscrew provision\` again; it plans the remaining changes and asks for your approval again.`,
  });
}
