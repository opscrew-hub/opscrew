/**
 * The built-in git hosting & CI/CD platforms (ADR 0039): the one place OpsCrew reads git platform
 * facts from. Every definition is validated when this module loads.
 */
import type { GitPlatformDefinition, GitPlatformRemote } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  definition as azureDevOps,
  wording as azureDevOpsWording,
} from "@opscrew/git-azure-devops";
import { definition as bitbucket } from "@opscrew/git-bitbucket";
import { forgejoDefinition, giteaDefinition } from "@opscrew/git-forgejo-gitea";
import { definition as github } from "@opscrew/git-github";
import { definition as gitlab } from "@opscrew/git-gitlab";
import { validateGitPlatform } from "./validate";

export { validateGitPlatform } from "./validate";

/** The built-in git platforms, in order. */
export const GIT_PLATFORMS: readonly GitPlatformDefinition[] = [
  github,
  gitlab,
  forgejoDefinition,
  giteaDefinition,
  azureDevOps,
  bitbucket,
].map(validateGitPlatform);

/**
 * A platform's wording that ADR 0039's `texts` have no field for, read by init and provision so
 * they name no platform themselves.
 */
export interface GitPlatformWording {
  /** Init's note after the remote's path, such as which Azure DevOps it is on. */
  remoteDetail?(remote: GitPlatformRemote): string;
  /**
   * The secrets approval's line for what the client's `ensurePipeline` registers and lets only the
   * pipeline use; every platform whose client has `ensurePipeline` has it.
   */
  pipelineAccess?(input: {
    remote: GitPlatformRemote;
    workflowFile: string;
    environment: string;
    branch: string;
    /** The agent pool `authorisePool` lets the pipeline use. */
    pool?: string;
  }): string;
  /**
   * What the approval of a stored recovery key says of who can use it, where the client's
   * `limitRepositorySecrets` limits that; every platform whose client has it has this.
   */
  recoveryKeyAccess?(input: {
    remote: GitPlatformRemote;
    branch: string;
    env: Record<string, string | undefined>;
  }): string;
  /**
   * Where secrets that belong to no environment of the app go on a platform that can't keep them
   * from people who can push, stored only after the user typed the repository's name.
   */
  sharedSecrets?: {
    /** The deployment environment that holds them, OpsCrew's own. */
    environment: string;
    /** What the user accepts. */
    consent(remote: GitPlatformRemote): string;
    /** How to limit who can use them, where the platform can. */
    limit: string;
  };
  /** Where the user replaces the stored recovery key by hand. */
  recoveryKeyPlace?(remote: GitPlatformRemote): string;
  /**
   * Optional platform-specific security notice shown in the secrets approval prompt (e.g.
   * Bitbucket Cloud's Free/Standard branch exposure limit and Premium manual restriction steps).
   */
  secretsNotice?(input: { environment: string; branch: string }): string;
}

/** Bitbucket's deployment environment for secrets that belong to no environment of the app. */
const BITBUCKET_SHARED_ENVIRONMENT = "opscrew-cloud";

const bitbucketWording: GitPlatformWording = {
  secretsNotice: ({ environment, branch }) =>
    `Bitbucket Cloud security note: on Free and Standard workspaces, anyone who can push a branch can add "deployment: ${environment}" in bitbucket-pipelines.yml and read these deployment secrets. On Bitbucket Cloud Premium, restrict "${environment}" manually in Repository settings > Deployments > ${environment} > Deployment permissions (allow branch "${branch}" and Admins only).`,
  sharedSecrets: {
    environment: BITBUCKET_SHARED_ENVIRONMENT,
    consent: (remote) =>
      `Everyone who can push to ${remote.fullPath} will be able to read these secrets and, with them, this app's servers and data. Bitbucket can only limit this on Premium.`,
    limit: `On Premium, limit it to named people in Repository settings > Deployments > ${BITBUCKET_SHARED_ENVIRONMENT} > Deployment permissions.`,
  },
  recoveryKeyPlace: () =>
    `Repository settings > Deployments > ${BITBUCKET_SHARED_ENVIRONMENT}, with Secured on`,
};

const WORDING: Readonly<Record<string, GitPlatformWording>> = {
  [azureDevOps.id]: azureDevOpsWording,
  [bitbucket.id]: bitbucketWording,
};

/** The wording `platform` adds beyond its definition's texts; none for most platforms. */
export function gitPlatformWording(
  platform: Pick<GitPlatformDefinition, "id">,
): GitPlatformWording {
  return WORDING[platform.id] ?? {};
}

/**
 * What a new plan's `cicd` block needs on a platform beyond its definition (#594), which ADR 0039's
 * contract has no field for: read by design, so it names no platform itself.
 */
export interface GitPlatformPlanning {
  /** The variable that names the user's own instance, the only one their token is used for. */
  hostVariable?: string;
  /**
   * The pipeline can push to a registry of the user's (`cicd.registryHost`): `required` where the
   * platform has none of its own.
   */
  externalRegistry?: "required" | "optional";
  /** An instance other than the public one has no machines: the plan names the user's (`cicd.pool`). */
  ownPool?: true;
  /** Said with a new plan about the platform's own registry. */
  registryNote?: string;
  /**
   * The platform runs one pipeline file, the first app's prod's, which includes every other app's
   * and environment's: without it, nothing runs theirs.
   */
  rootPipeline?: true;
  /** The pipeline builds each environment's image itself and promotes none. */
  promotesNothing?: true;
}

const PLANNING: Readonly<Record<string, GitPlatformPlanning>> = {
  [gitlab.id]: { hostVariable: "GITLAB_HOST", rootPipeline: true, promotesNothing: true },
  [forgejoDefinition.id]: { hostVariable: "FORGEJO_HOST" },
  [giteaDefinition.id]: { hostVariable: "GITEA_HOST" },
  [azureDevOps.id]: {
    hostVariable: "AZURE_DEVOPS_HOST",
    externalRegistry: "required",
    ownPool: true,
    promotesNothing: true,
  },
  [bitbucket.id]: {
    externalRegistry: "optional",
    promotesNothing: true,
    registryNote:
      "The pipeline pushes the app's image to Bitbucket Packages, which needs Bitbucket's Standard or Premium plan and a package you create and link first.",
  },
};

/** What a new plan needs to know about `platform` beyond its definition. */
export function gitPlatformPlanning(
  platform: Pick<GitPlatformDefinition, "id">,
): GitPlatformPlanning {
  return PLANNING[platform.id] ?? {};
}

/** The definition of git platform `id`; throws `INVALID_INPUT` for any unknown id. */
export function gitPlatform(id: string): GitPlatformDefinition {
  const found = GIT_PLATFORMS.find((platform) => platform.id === id);
  if (found !== undefined) return found;
  throw new OpsCrewError("INVALID_INPUT", `OpsCrew does not support the git platform "${id}".`, {
    hint: `Choose one of its supported git platforms: ${listText(GIT_PLATFORMS.map((p) => p.id))}.`,
  });
}

/** Looks up the git platform owning a `cicd.provider` value (e.g. `"gitlab-ci"` -> `gitlab`). */
export function gitPlatformByCicdProvider(cicdProvider: string): GitPlatformDefinition {
  const found = GIT_PLATFORMS.find((platform) => platform.cicdProvider === cicdProvider);
  if (found !== undefined) return found;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew does not recognise the CI/CD provider "${cicdProvider}".`,
    {
      hint: `Choose one of: ${listText(GIT_PLATFORMS.map((p) => p.cicdProvider))}.`,
    },
  );
}

/**
 * Parses `remoteUrl` across all registered git platforms, honoring `OPSCREW_GIT_PLATFORM` when set.
 * Returns both the matching platform definition and parsed remote coordinates, or `undefined`.
 */
export function detectGitPlatform(
  remoteUrl: string,
  env?: Record<string, string | undefined>,
): { platform: GitPlatformDefinition; remote: GitPlatformRemote } | undefined {
  const override = env?.OPSCREW_GIT_PLATFORM?.trim().toLowerCase();
  if (override) {
    const preferred = GIT_PLATFORMS.find((p) => p.id === override);
    if (preferred) {
      const remote = preferred.parseRemote(remoteUrl, env);
      if (remote) return { platform: preferred, remote };
    }
  }
  for (const platform of GIT_PLATFORMS) {
    const remote = platform.parseRemote(remoteUrl, env);
    if (remote) return { platform, remote };
  }
  return undefined;
}
