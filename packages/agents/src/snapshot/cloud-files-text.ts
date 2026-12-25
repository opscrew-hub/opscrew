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

const isEmpty = (value: unknown) => !Array.isArray(value) || value.length === 0;

/** Whether one of a Google bucket's rules, as the plan's JSON has them, deletes old versions. */
const endsVersions = (rules: unknown) =>
  /"days_since_noncurrent_time":[1-9]/.test(JSON.stringify(rules) ?? "");

/**
 * Whether the plan makes or changes the rule that ends old versions. Google's is a part of the
 * bucket, which can change for other reasons.
 */
function setsRule({ changes, planJson }: Planned): "makes" | "changes" | undefined {
  const types = ["aws_s3_bucket_lifecycle_configuration", "azurerm_storage_management_policy"];
  const rule = changes.find(({ type, action }) => types.includes(type) && action !== "delete");
  if (rule !== undefined) return rule.action === "update" ? "changes" : "makes";
  const { resource_changes: all } = (planJson ?? {}) as { resource_changes?: unknown };
  for (const one of Array.isArray(all) ? all : []) {
    const { type, change } = one as {
      type?: unknown;
      change?: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null };
    };
    if (type !== "google_storage_bucket") continue;
    const [before, after] = [change?.before?.lifecycle_rule, change?.after?.lifecycle_rule];
    if (isEmpty(after) || JSON.stringify(before) === JSON.stringify(after)) continue;
    return endsVersions(before) ? "changes" : "makes";
  }
  return undefined;
}

/** Whether the plan makes the bucket, which then has no old versions yet. */
const makesBucket = ({ changes }: Planned) =>
  changes.some(
    ({ type, action }) => BUCKETS.includes(type) && (action === "create" || action === "replace"),
  );

/**
 * Whether `plan` can delete old versions of files for good that are kept today: its rule is new to a
 * bucket that was there before, keeps them for a shorter time, or is set again after someone removed
 * or changed it outside OpsCrew. Its approval then takes the app's name typed, as for anything else
 * that is deleted, although nothing in the plan is.
 */
export function deletesOldVersions(plan: Planned): boolean {
  const { before, after } = keptDays(plan.planJson);
  if (after === undefined) return false;
  if (makesBucket(plan)) return false;
  if (before === undefined || after < before) return true;
  const rule = setsRule(plan);
  return rule === "makes" || (rule === "changes" && after === before);
}

/** The sentences for `plan`'s approval, with a space before them; empty for no change. */
export function fileVersionsText(plan: Planned): string {
  const { files_rules: rules } =
    (plan.planJson as { output_changes?: { files_rules?: { before?: unknown; after?: unknown } } })
      ?.output_changes ?? {};
  const { before, after } = keptDays(plan.planJson);
  if (rules?.after === "yours" && rules.before !== "yours") {
    return ` The app's file storage has a lifecycle rule of yours, so OpsCrew leaves its rules as they are and adds none.${before === undefined ? " Old versions of files are kept until a rule there deletes them, and cost storage until then." : ` OpsCrew's own rule stays beside it and still deletes old versions after ${plural(before, "day")}: OpsCrew can't take it away without writing yours anew, so delete it yourself if you want only yours.`} When files go back to an earlier moment, OpsCrew can't tell a new file from one whose old version a rule deleted, so it removes none as new.`;
  }
  if (after === undefined) return "";
  const days = plural(after, "day");
  if (before !== undefined && before <= after) {
    if (deletesOldVersions(plan)) {
      return ` The rule that ends old versions of the app's files was removed or changed outside OpsCrew, and this sets it again: those of files replaced or deleted more than ${days} ago are deleted for good.`;
    }
    if (before === after) return "";
  }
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
