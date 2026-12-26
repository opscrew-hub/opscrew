/**
 * The typed consent to store secrets that belong to no environment of the app (the recovery key,
 * a provider's token) on a git platform that can't keep them from people who can push (Bitbucket
 * Cloud): `sharedSecrets` in the platform's wording says where they go and what the user accepts.
 */
import type { ApprovalRequest } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider, gitPlatformWording } from "@opscrew/git-platforms";
import { type DeployPlan, environmentsOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitPlatformSetup } from "./git-platform";

const TITLE = "Let everyone who can push read secrets stored in";

/** True for the request of {@link consentToSharedSecrets}, which a script grants by `--confirm`. */
export function isSharedSecretsConsent(request: Pick<ApprovalRequest, "kind" | "title">): boolean {
  return request.kind === "github-secrets" && request.title.startsWith(TITLE);
}

/** True when `plan`'s repository is on a platform that asks {@link consentToSharedSecrets}. */
export function asksSharedSecretsConsent(plan: Pick<DeployPlan, "cicd">): boolean {
  const platform = gitPlatformByCicdProvider(plan.cicd.provider);
  return gitPlatformWording(platform).sharedSecrets !== undefined;
}

/**
 * Asks before the secrets `names` (what they are for: `purpose`) go to the platform's deployment
 * environment for them: the user types the repository's full name, or gives it to `opscrew
 * provision` with `--confirm` in a script; `--yes` never grants it. The approval gate records who
 * agreed and when. Then makes that environment when it is missing. Call it before storing any.
 * @returns the environment to store them in.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a repository that isn't private, or when an
 *   environment of the app has the same name; `APPROVAL_REFUSED` when the user doesn't agree.
 */
export async function consentToSharedSecrets(
  deps: Pick<PhaseDeps, "approvals" | "paths">,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client">,
  input: { names: readonly string[]; purpose: string },
): Promise<string> {
  const { platform, remote, client } = setup;
  const shared = gitPlatformWording(platform).sharedSecrets;
  if (shared === undefined) {
    throw new Error(`${platform.id} has no environment for secrets that belong to none.`);
  }
  const names = listText([...input.names]);
  const { environment } = shared;
  if ((await client.getRepo(remote)).private !== true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew doesn't store ${names} in ${platform.displayName} for ${remote.fullPath}, because that repository isn't private. Nothing was stored.`,
      { hint: "Keep it on your computer, or make the repository private and run this again." },
    );
  }
  // The deploys of an environment of the same name would get these secrets too.
  const taken = (await environmentsOf(deps.paths.root)).find(
    (name) => `opscrew-${name}` === environment,
  );
  if (taken !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's environment ${taken} already uses ${platform.displayName}'s deployment environment ${environment}, so its deploys would get ${names} too. Nothing was stored.`,
      { hint: "Keep it on your computer instead." },
    );
  }
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `${TITLE} ${platform.displayName} for ${remote.fullPath}`,
    details: [
      shared.consent(remote),
      "",
      `Stores ${names} (names only; values are never shown) as secured variables of the deployment environment ${environment}, which OpsCrew makes when it is missing. Only a pipeline step with that deployment gets them.`,
      input.purpose,
      shared.limit,
    ].join("\n"),
    confirmPhrase: remote.fullPath,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `You didn't agree to store ${names} in ${platform.displayName}, so nothing was stored there.`,
      {
        hint: `To store it, run \`opscrew provision\` in a terminal and type ${remote.fullPath} when it asks, or add \`--confirm ${remote.fullPath}\` in a script.`,
      },
    );
  }
  await client.ensureEnvironment(remote, environment);
  return environment;
}
