/**
 * What the approval of a plan says of the old versions an app's bucket keeps (feature 104, FR-10407):
 * that they are added or kept for another time, what that costs, and that nothing is replaced.
 */
import type { PlanSummary } from "@opscrew/contracts";
import { plural } from "@opscrew/core";

const BUCKETS = ["aws_s3_bucket", "azurerm_storage_account", "google_storage_bucket"];

type Planned = Pick<PlanSummary, "changes" | "planJson">;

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

/** Whether the plan makes the bucket, which then has no old versions yet. */
const makesBucket = ({ changes }: Planned) =>
  changes.some(
    ({ type, action }) => BUCKETS.includes(type) && (action === "create" || action === "replace"),
  );

/**
 * Whether `plan` can delete old versions of files for good that are kept today: its rule is new to a
 * bucket that was there before, or keeps them for a shorter time. Its approval then takes the app's
 * name typed, as for anything else that is deleted, although nothing in the plan is.
 */
export function deletesOldVersions(plan: Planned): boolean {
  const { before, after } = keptDays(plan.planJson);
  if (after === undefined) return false;
  return before === undefined ? !makesBucket(plan) : after < before;
}

/** The sentences for `plan`'s approval, with a space before them; empty for no change. */
export function fileVersionsText(plan: Planned): string {
  const { files_rules: rules } =
    (plan.planJson as { output_changes?: { files_rules?: { before?: unknown; after?: unknown } } })
      ?.output_changes ?? {};
  if (rules?.after === "yours" && rules.before !== "yours") {
    return " The app's file storage has a lifecycle rule of yours, so OpsCrew leaves its rules as they are and adds none. Old versions of files are kept until a rule of yours deletes them, and cost storage until then. When files go back to an earlier moment, OpsCrew can't tell a new file from one whose old version your rule deleted, so it removes none.";
  }
  const { before, after } = keptDays(plan.planJson);
  if (after === undefined || before === after) return "";
  const days = plural(after, "day");
  if (before !== undefined) {
    return ` The app's file storage keeps old versions of files for ${days} instead of ${before}${after < before ? ": older ones are deleted for good" : ", and they cost storage for as long"}.`;
  }
  const made = makesBucket(plan);
  const task = plan.changes.some(
    ({ type, name, action }) =>
      type === "azurerm_container_app_job" && name === "files_task" && action === "create",
  );
  const s3 = plan.changes.some(({ type }) => type === "aws_s3_bucket_lifecycle_configuration");
  const azure = plan.changes.some(({ type }) => type.startsWith("azurerm_"));
  return [
    ` The app's file storage keeps the old version of each replaced or deleted file for ${days} from now on, so that files can go back to an earlier moment.`,
    ...(made ? [] : ["The storage and the files in it stay as they are; neither is replaced."]),
    ...(made
      ? []
      : [
          s3
            ? `Until now S3 kept every old version without an end: those of files replaced or deleted more than ${days} ago are deleted for good.`
            : `If you had it keep old versions before, those from more than ${days} ago are deleted for good.`,
        ]),
    "Old versions cost storage like any other file.",
    ...(azure
      ? [
          "To keep deleted files too, it turns on Azure's soft delete, with which this kind of storage no longer answers at its Data Lake address (dfs.core.windows.net): an app that uses that one has to use the blob address.",
        ]
      : []),
    ...(task
      ? [
          "It also adds OpsCrew's files task, a container in the app's network that puts files back when you ask for it. It costs only while it runs.",
        ]
      : []),
  ].join(" ");
}
