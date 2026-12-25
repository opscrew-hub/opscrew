/**
 * What the approval of a plan says of the old versions an app's bucket keeps (feature 104, FR-10407):
 * that they are added or kept for another time, what that costs, and that nothing is replaced.
 */
import type { PlanSummary } from "@opscrew/contracts";
import { plural } from "@opscrew/core";

const BUCKETS = ["aws_s3_bucket", "azurerm_storage_account", "google_storage_bucket"];

/** The output `files_kept_days` before and after the plan, each absent for no such output. */
function keptDays(planJson: unknown): { before?: number; after?: number } {
  const json = planJson as
    | { output_changes?: { files_kept_days?: { before?: unknown; after?: unknown } } }
    | undefined;
  const { before, after } = json?.output_changes?.files_kept_days ?? {};
  return {
    ...(typeof before === "number" ? { before } : {}),
    ...(typeof after === "number" ? { after } : {}),
  };
}

/** The sentences for `plan`'s approval, with a space before them; empty for no change. */
export function fileVersionsText(plan: Pick<PlanSummary, "changes" | "planJson">): string {
  const { before, after } = keptDays(plan.planJson);
  if (after === undefined || before === after) return "";
  const days = plural(after, "day");
  if (before !== undefined) {
    return ` The app's file storage keeps old versions of files for ${days} instead of ${before}${after < before ? ": older ones are deleted for good" : ", and they cost storage for as long"}.`;
  }
  const made = plan.changes.some(
    ({ type, action }) => BUCKETS.includes(type) && (action === "create" || action === "replace"),
  );
  const task = plan.changes.some(
    ({ type, name, action }) =>
      type === "azurerm_container_app_job" && name === "files_task" && action === "create",
  );
  const s3 = plan.changes.some(({ type }) => type === "aws_s3_bucket_lifecycle_configuration");
  return [
    ` The app's file storage keeps the old version of each replaced or deleted file for ${days} from now on, so that files can go back to an earlier moment.`,
    ...(made ? [] : ["The storage and the files in it stay as they are; neither is replaced."]),
    ...(s3 && !made
      ? [
          `Until now S3 kept every old version without an end: those of files replaced or deleted more than ${days} ago are deleted for good.`,
        ]
      : []),
    "Old versions cost storage like any other file.",
    ...(task
      ? [
          "It also adds OpsCrew's files task, a container in the app's network that puts files back when you ask for it. It costs only while it runs.",
        ]
      : []),
  ].join(" ");
}
