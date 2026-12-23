/** Which app and environment a plan on AWS, Azure or Google Cloud is for, as the plan says it. */
import type { ProjectPaths } from "@opscrew/core";
import { type DeployPlan, EnvironmentSchema } from "@opscrew/plan-schema";

type Environment = NonNullable<DeployPlan["environment"]>;

/** The longest app name a cloud's design gives. */
const MAX_NAME = 41;

/**
 * The plan's `app.name` and, for a further app, its `app.key`. The first app is named `named`, a
 * further one after its key, which no other app of the repository has; every environment but prod
 * adds its own name. A further app keeps the name its earlier plan gave its resources.
 */
export function planApp(
  paths: Pick<ProjectPaths, "app" | "environment">,
  named: string,
  previous: Pick<DeployPlan, "app"> | undefined,
): Pick<DeployPlan["app"], "name" | "key"> {
  const { app: key, environment } = paths;
  const base = key ?? named;
  const suffix = `-${environment}`;
  const name =
    environment === "prod"
      ? base
      : `${base.slice(0, MAX_NAME - suffix.length).replace(/-+$/, "")}${suffix}`;
  return key === undefined ? { name } : { name: previous?.app.name ?? name, key };
}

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
