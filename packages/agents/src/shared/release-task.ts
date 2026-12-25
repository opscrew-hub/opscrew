/**
 * The app's release command on AWS, Azure and Google Cloud (`app.releaseCommand`, feature 104,
 * plan.md decision 12): each deploy runs it once in the new image, before that goes live.
 */
import type { ManagedCloudRelease, ResourceChange } from "@opscrew/contracts";
import { RELEASE_TASK_NAME, releaseTask } from "@opscrew/iac-templates";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { DATA_TASK_NAME } from "./data-task";

/** What a cloud's renderers need for the release command; nothing for an app without one. */
export function releaseInput(plan: Pick<DeployPlan, "app">): { release?: ManagedCloudRelease } {
  const command = plan.app.releaseCommand;
  return command === undefined ? {} : { release: releaseTask(command) };
}

/** The jobs that run it. AWS needs none: there the deploy gets rights to start a task of its own. */
const JOBS = ["azurerm_container_app_job", "google_cloud_run_v2_job"];
const DEPLOY_ROLE = "aws_iam_role_policy.github_deploy_least_privilege";

/** Whether an earlier plan gave the deploy of an app on AWS those rights; `undefined`: no change. */
function hadOnAws(planJson: unknown): boolean | undefined {
  const { resource_changes: all } = (planJson ?? {}) as { resource_changes?: unknown };
  const role = (Array.isArray(all) ? all : []).find((one) => one?.address === DEPLOY_ROLE);
  const change = role?.change as { actions?: unknown[]; before?: { policy?: unknown } } | undefined;
  if (change === undefined || change.actions?.includes("no-op")) return undefined;
  return String(change.before?.policy).includes("StartReleaseCommand");
}

/** The computes that are one server with Docker Compose, whose deploy runs the command itself. */
const SERVERS: readonly unknown[] = ["ec2-compose", "vm-compose", "compute-engine"];

/**
 * What the approvals of an app on one server say of its release command: that of its deploy's
 * files, which hold it, and that of its infrastructure. `undefined` for every other app.
 */
export function serverReleaseText(plan: Pick<DeployPlan, "app" | "target">): string | undefined {
  const command = plan.app.releaseCommand;
  const { target } = plan;
  if (command === undefined || !isManagedCloudTarget(target) || !SERVERS.includes(target.compute)) {
    return undefined;
  }
  return `Each deploy runs the release command (app.releaseCommand), \`${command}\`, once on the server in a container of the new image, before that image goes live. When it fails, the deploy stops there.`;
}

/** What the deploy may do for it, by the kind of resource that has it. */
const RIGHTS: Record<string, string> = {
  aws: "The deploy may start and stop tasks of it for that, look at the tasks of the app's cluster, and read what the command wrote.",
  azurerm_container_app_job:
    "The deploy may change and start its job for that, and read the app's logs, to show what it wrote.",
  google_cloud_run_v2_job:
    "The deploy may change and start its job for that, and read what the command wrote.",
};

/**
 * What the approval of a plan says of the release command it adds or takes out; else empty. On a
 * server nothing of the plan has it, so the approval says it each time.
 */
export function releaseTaskText(
  plan: Pick<DeployPlan, "app" | "target">,
  summary: {
    readonly changes: readonly Pick<ResourceChange, "type" | "name" | "action">[];
    readonly planJson: unknown;
  },
): string {
  const command = plan.app.releaseCommand;
  const onServer = serverReleaseText(plan);
  if (onServer !== undefined) return ` ${onServer}`;
  const adds = (type: string, name: string) =>
    summary.changes.some(
      (one) => one.type === type && one.name === name && one.action === "create",
    );
  const job = summary.changes.find(
    ({ type, name }) => name === RELEASE_TASK_NAME && JOBS.includes(type),
  );
  const had = job === undefined ? hadOnAws(summary.planJson) : job.action !== "create";
  const removed = job === undefined ? command === undefined : job.action === "delete";
  if (had === true && removed) {
    return " Deploys no longer run a release command (app.releaseCommand).";
  }
  if (had !== false || command === undefined) return "";
  const azure = job?.type === "azurerm_container_app_job";
  const environment = "azurerm_container_app_environment";
  const charged =
    azure && adds(environment, DATA_TASK_NAME) && !adds(job.type, DATA_TASK_NAME)
      ? " Its own Container Apps environment, which Azure charges for all month, is in the price above."
      : "";
  return ` Each deploy then runs the release command (app.releaseCommand), \`${command}\`, once in the new image as the app itself, before that image goes live. When it fails, the deploy stops there. ${RIGHTS[job?.type ?? "aws"]}${charged}`;
}
