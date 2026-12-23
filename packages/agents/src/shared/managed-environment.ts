/** The `environment` block of a plan on AWS, Azure or Google Cloud. */
import { type DeployPlan, EnvironmentSchema } from "@opscrew/plan-schema";

type Environment = NonNullable<DeployPlan["environment"]>;

/** What `opscrew env add` chose for a new environment. */
export type NewEnvironment = Pick<Environment, "deploySource"> & Partial<Environment>;

/**
 * The block of the environment `name`, which every environment but prod must name itself in, with
 * `settings` (new, or the earlier plan's). A cloud deploys each push to the environment's own
 * branch: an earlier plan's promotion, from when the app ran on a server, ends here.
 */
export function planEnvironment(
  name: string,
  settings: NewEnvironment | undefined,
): Pick<DeployPlan, "environment"> {
  if (name === "prod" && settings === undefined) return {};
  const block = { ...settings, ...(name === "prod" ? {} : { name }) };
  return { environment: EnvironmentSchema.parse({ ...block, deploySource: { from: "main" } }) };
}
