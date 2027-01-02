import {
  type CredentialCheck,
  GIT_PLATFORM_CONTRACT_VERSION,
  type GitPlatformConnector,
  type GitPlatformConnectorDeps,
  type GitPlatformDefinition,
  type GitPlatformRemote,
  type GitPlatformWording,
} from "@opscrew/contracts";
import { errorText, Redactor, TOKEN_PATTERNS } from "@opscrew/core";
import { BITBUCKET_TOKEN_SCOPES, BitbucketClient } from "./client";
import { BITBUCKET_CLOUD_HOST, bitbucketContainerImage, parseBitbucketRemote } from "./remote";

export {
  BITBUCKET_ENVIRONMENT_PREFIX,
  BITBUCKET_TOKEN_SCOPES,
  BitbucketClient,
  type BitbucketClientOptions,
  type BitbucketDeployKey,
  environmentTypeName,
} from "./client";
export {
  BITBUCKET_CLOUD_HOST,
  BITBUCKET_PACKAGES_REGISTRY,
  bitbucketContainerImage,
  parseBitbucketRemote,
} from "./remote";

/** Pattern matching Bitbucket Cloud's observed `ATCTT…` access tokens. */
export const BITBUCKET_TOKEN_PATTERN = TOKEN_PATTERNS["bitbucket-token"];

const TOKEN_ENV = "BITBUCKET_TOKEN";
const TOKEN_HINT = `Set ${TOKEN_ENV} to a Bitbucket Cloud Repository Access Token (Bearer auth; create one in Repository settings > Access tokens). Legacy App Passwords are retired.`;

/** Resolves `BITBUCKET_TOKEN` from the environment (no third-party CLI dependency). */
export async function resolveBitbucketToken(
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  return env[TOKEN_ENV]?.trim() || undefined;
}

function createBitbucketConnector(deps: GitPlatformConnectorDeps): GitPlatformConnector {
  const redactor = deps.redactor ?? new Redactor();
  const client = deps.token
    ? new BitbucketClient({
        token: deps.token,
        ...(deps.remote !== undefined ? { remote: deps.remote } : {}),
        fetch: deps.fetch,
        redactor,
        ...(deps.version !== undefined ? { version: deps.version } : {}),
      })
    : undefined;
  return {
    id: "bitbucket",
    displayName: "Bitbucket",
    credentials: {
      envVars: [TOKEN_ENV],
      description: "Bitbucket Cloud Repository Access Token (Bearer auth).",
      scopes: [...BITBUCKET_TOKEN_SCOPES],
      createUrl:
        "https://support.atlassian.com/bitbucket-cloud/docs/create-a-repository-access-token/",
    },
    client,
    async verifyCredentials(): Promise<CredentialCheck> {
      if (!client) {
        return {
          ok: false,
          message: `No Bitbucket token: ${TOKEN_HINT}`,
        };
      }
      try {
        const identity = await client.whoAmI();
        return {
          ok: true,
          identity,
          message: `Bitbucket token works on ${BITBUCKET_CLOUD_HOST} (signed in as ${identity}).`,
        };
      } catch (error) {
        return { ok: false, message: redactor.redact(errorText(error)) };
      }
    },
  };
}

/** Bitbucket's deployment environment for secrets that belong to no environment of the app. */
const BITBUCKET_SHARED_ENVIRONMENT = "opscrew-cloud";

const wording: GitPlatformWording = {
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

/** The pipeline this command runs in. Bitbucket counts per repository, so another's is none of these. */
function ownPipeline(
  env: Record<string, string | undefined>,
  remote: Pick<GitPlatformRemote, "fullPath">,
): number | undefined {
  // https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/
  const here = env.BITBUCKET_REPO_FULL_NAME?.toLowerCase() === remote.fullPath.toLowerCase();
  return here ? Number(env.BITBUCKET_BUILD_NUMBER) || undefined : undefined;
}

/** The Bitbucket Cloud git platform definition (ADR 0039, Feature 062). */
export const definition: GitPlatformDefinition = {
  contractVersion: GIT_PLATFORM_CONTRACT_VERSION,
  id: "bitbucket",
  displayName: "Bitbucket",
  defaultHost: BITBUCKET_CLOUD_HOST,
  cicdProvider: "bitbucket-pipelines",
  registryId: "bitbucket-packages",
  credentials: {
    envVars: [TOKEN_ENV],
    tokenRules: [
      {
        id: "bitbucket-token",
        title: "Bitbucket access token",
        severity: "critical",
        pattern: new RegExp(BITBUCKET_TOKEN_PATTERN.source, "g"),
        description:
          "A Bitbucket Cloud repository, workspace, or project access token is written in this file. Anyone who can read it can act on your Bitbucket repositories.",
        sample: "ATCTT{{alnum:32}}",
      },
    ],
  },
  texts: {
    changeRequestNoun: "pull request",
    pipelineNoun: "pipeline",
    remoteFixHint:
      "Create the repository on Bitbucket Cloud, run `git remote add origin https://bitbucket.org/<workspace>/<repo>.git`, push, then run `opscrew init` again.",
    tokenFixHint: TOKEN_HINT,
  },
  // https://support.atlassian.com/bitbucket-cloud/docs/markup-comments/: "We don't support arbitrary
  // HTML in Markdown", so an HTML comment or `<details>` would show as text.
  changeRequestText: {
    maxLength: 32_768,
    undocumented:
      "Bitbucket Cloud documents no limit; this is Bitbucket Data Center's (https://jira.atlassian.com/browse/BSERV-14135).",
    comments: "reference",
    folds: false,
  },
  wording,
  planning: {
    externalRegistry: "optional",
    promotesNothing: true,
    registryNote:
      "The pipeline pushes the app's image to Bitbucket Packages, which needs Bitbucket's Standard or Premium plan and a package you create and link first.",
  },
  runs: { wholeRepository: true, ownId: ownPipeline },
  parseRemote: parseBitbucketRemote,
  containerImage: bitbucketContainerImage,
  resolveToken: resolveBitbucketToken,
  createConnector: createBitbucketConnector,
};
