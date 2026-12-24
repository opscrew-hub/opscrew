/** `opscrew drift` of an app on AWS, Azure or Google Cloud, through that cloud's own drift. */
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { runAwsDrift } from "../aws/operations";
import { runAzureDrift } from "../azure/operations";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { runGcpDrift } from "../gcp/operations";
import { chooseEngine } from "../shared";
import { managedDeployed, managedGithubRepo, noManagedState } from "../shared/managed-cloud";
import { placedEngine } from "../shared/managed-place";
import type { DriftOptions, DriftReport } from "./types";
import { workflowDrift } from "./workflow";

/** The stop of a check before anything is deployed on a server or a site. */
export function nothingDeployed(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Nothing is deployed yet, so there is nothing to check for drift.",
    { hint: "Run `opscrew provision` first." },
  );
}

export async function cloudDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions,
): Promise<DriftReport> {
  if (!(await managedDeployed(deps.paths, plan))) {
    throw await noManagedState(deps, plan, "there is nothing here to compare it with");
  }
  const services = options.services ?? {};
  const engine = placedEngine(
    deps,
    plan,
    await chooseEngine(deps, options.engine ?? plan.infra.engine, services.engine),
  );
  const input = { plan, engine, githubRepo: (await managedGithubRepo(deps, plan)).name };
  const report =
    plan.target.provider === "aws"
      ? await runAwsDrift(deps, input)
      : plan.target.provider === "azure"
        ? await runAzureDrift(deps, input)
        : await runGcpDrift(deps, input);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const workflows = await workflowDrift(deps, plan, services, flag);
  return workflows === undefined
    ? report
    : { ...report, workflows, clean: report.clean && workflows.findings.length === 0 };
}
