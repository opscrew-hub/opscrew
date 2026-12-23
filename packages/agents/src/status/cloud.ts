/**
 * What `status` shows of an app on AWS, Azure or Google Cloud (issue #531), read-only through the
 * cloud's own API: whether its compute runs, its address, and the managed services.
 */
import type { IacEngine, ManagedCloudStatusSummary } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { runAwsStatus } from "../aws/operations";
import { runAzureStatus } from "../azure/operations";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { runGcpStatus } from "../gcp/operations";
import { managedCloudName, managedDeployed } from "../shared/managed-cloud";

/**
 * The cloud's lines, with a note instead when its state isn't on this computer or it could not be
 * read. `cloud` is what the cloud answered; absent for a compute whose state OpsCrew doesn't read.
 */
export async function cloudStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
): Promise<{ lines: string[]; cloud?: ManagedCloudStatusSummary }> {
  const name = managedCloudName(plan.target.provider);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  if (!(await managedDeployed(deps.paths, plan))) {
    return {
      lines: [
        `${name}: this computer holds no state of the app's resources there, so OpsCrew read nothing. Run \`opscrew provision${flag}\` to set them up; when they exist already, run \`opscrew status${flag}\` on the computer that provisioned them.`,
      ],
    };
  }
  const input = { plan, ...(engine === undefined ? {} : { engine }) };
  try {
    deps.reporter.step(`Reading the app's state on ${name} (read-only)`);
    const read =
      plan.target.provider === "aws"
        ? await runAwsStatus(deps, input)
        : plan.target.provider === "azure"
          ? await runAzureStatus(deps, input)
          : await runGcpStatus(deps, input);
    return { lines: read.lines, ...(read.status === undefined ? {} : { cloud: read.status }) };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        deps.redactor.redact(`OpsCrew could not read the app on ${name}. ${errorText(error)}`),
      ],
    };
  }
}
