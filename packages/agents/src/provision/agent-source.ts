import type { GitClient } from "@opscrew/connector-github";
import type { GitPlatformClient } from "@opscrew/contracts";
import { isUserFacingError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { gitPlatformConnectorFor, requirePlanRemote } from "../shared/git-platform";
import { githubClientFromToken, githubCoordinates } from "../shared/github";
import { type AgentPlatform, type AgentSource, reportServerAgent, serverAgentOf } from "./agent";
import type { ProvisionServices } from "./types";

/**
 * The Git host that answers for OpsCrew's agent of `plan`, which isn't on GitHub, for a look that
 * changes nothing (`previewServerAgent`): through `client`, or one with the user's token. Undefined,
 * so that the committed files decide, without a token (`null`: none is looked for) and while origin
 * isn't on the plan's host.
 */
export async function platformAgentSource(
  deps: Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor" | "fetch" | "version">,
  plan: DeployPlan,
  client?: GitPlatformClient | null,
): Promise<AgentPlatform | undefined> {
  if (client === null) return undefined;
  try {
    const { platform, remote } = await requirePlanRemote(deps, plan);
    const found =
      client ?? (await gitPlatformConnectorFor(deps, platform, remote.host, remote)).client;
    return found === undefined ? undefined : { platform, remote, client: found };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/**
 * The Git host that answers for OpsCrew's agent of `plan` without changing anything or failing on a
 * missing token or remote: for GitHub, `services.github` or a client from the user's token with the
 * repository's coordinates; for another Git host, {@link platformAgentSource}. Undefined without a
 * token, with a `null` client, or when the repository has no matching remote.
 */
export async function optionalAgentSource(
  deps: Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor" | "fetch" | "version">,
  plan: DeployPlan,
  git: GitClient,
  services: Pick<ProvisionServices, "github" | "gitPlatform"> = {},
): Promise<AgentSource | undefined> {
  if (plan.cicd.provider !== "github-actions") {
    return platformAgentSource(deps, plan, services.gitPlatform);
  }
  if (services.github === null) return undefined;
  try {
    const coordinates = await githubCoordinates(git, deps.env);
    const api = services.github ?? (await githubClientFromToken(deps));
    return api === undefined ? undefined : { api, ...coordinates };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/**
 * Warns once through {@link serverAgentOf} and {@link reportServerAgent} when a target where the
 * agent can't run has the dashboard's agent token on the plan's own Git host, looking up the token
 * by name only and changing nothing. Without a token for the Git host, or when the host doesn't
 * answer, says nothing and never fails the run.
 */
export async function warnUnavailableServerAgent(
  deps: Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor" | "fetch" | "version" | "reporter">,
  plan: DeployPlan,
  git: GitClient,
  services: Pick<ProvisionServices, "github" | "gitPlatform"> = {},
): Promise<void> {
  const source = await optionalAgentSource(deps, plan, git, services);
  if (source === undefined) return;
  reportServerAgent(deps, await serverAgentOf(deps, plan, source));
}
