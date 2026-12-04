import {
  type CredentialCheck,
  GIT_PLATFORM_CONTRACT_VERSION,
  type GitPlatformConnector,
  type GitPlatformConnectorDeps,
  type GitPlatformDefinition,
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
  parseRemote: parseBitbucketRemote,
  containerImage: bitbucketContainerImage,
  resolveToken: resolveBitbucketToken,
  createConnector: createBitbucketConnector,
};
