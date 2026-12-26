import type { GitPlatformClient } from "@opscrew/contracts";
import { isUserFacingError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { gitPlatformConnectorFor, requirePlanRemote } from "../shared/git-platform";
import type { AgentPlatform } from "./agent";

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
