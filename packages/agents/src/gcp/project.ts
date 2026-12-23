/** The Google Cloud project of an environment's own resources, which every command on them reads. */
import type { IacEngine } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { ownFirst, readManagedAddress } from "../shared/managed-address";

/** `<region>-docker.pkg.dev/<project>/<repository>`; an old project's id has a domain before it. */
const REPOSITORY = /^[a-z0-9-]+-docker\.pkg\.dev\/(.+)\/[^/]+$/;

/**
 * `deps` with the project the environment's resources are in as `GOOGLE_CLOUD_PROJECT`, read from
 * its infrastructure's outputs; the terminal's own project when there are none on this computer.
 */
export async function withOwnProject(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
): Promise<PhaseDeps> {
  const images = await readManagedAddress(deps, plan, ["artifact_registry_repository"], engine);
  const own = images?.match(REPOSITORY)?.[1]?.replaceAll("/", ":");
  const variable = deps.env.GOOGLE_CLOUD_PROJECT ? "GOOGLE_CLOUD_PROJECT" : "GCP_PROJECT_ID";
  const project = ownFirst(deps, own, variable, "Google Cloud project");
  if (project === undefined) return deps;
  return { ...deps, env: { ...deps.env, GOOGLE_CLOUD_PROJECT: project } };
}
