/**
 * The app's release command on AWS, Azure and Google Cloud (`app.releaseCommand`, feature 104,
 * plan.md decision 12): each deploy runs it once in the new image, before that goes live.
 */
import type { ManagedCloudRelease, ResourceChange } from "@opscrew/contracts";
import { RELEASE_TASK_NAME, releaseTask } from "@opscrew/iac-templates";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { factsOfTarget } from "../clouds/facts";
import { DATA_TASK_NAME } from "./data-task";

/** What a cloud's renderers need for the release command; nothing for an app without one. */
export function releaseInput(plan: Pick<DeployPlan, "app">): { release?: ManagedCloudRelease } {
  const command = plan.app.releaseCommand;
  return command === undefined ? {} : { release: releaseTask(command) };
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
  const cloud = factsOfTarget(plan.target)?.releaseTask;
  if (cloud === undefined) return "";
  const job = summary.changes.find(
    ({ type, name }) => name === RELEASE_TASK_NAME && type === cloud.job,
  );
  const had = job === undefined ? cloud.hadBefore(summary.planJson) : job.action !== "create";
  const removed = job === undefined ? command === undefined : job.action === "delete";
  if (had === true && removed) {
    return " Deploys no longer run a release command (app.releaseCommand).";
  }
  if (had !== false || command === undefined) return "";
  const charge = cloud.charge((type) =>
    summary.changes.some(
      (one) => one.type === type && one.name === DATA_TASK_NAME && one.action === "create",
    ),
  );
  return ` Each deploy then runs the release command (app.releaseCommand), \`${command}\`, once in the new image as the app itself, before that image goes live. When it fails, the deploy stops there. ${cloud.rights}${charge}`;
}
