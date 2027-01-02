import {
  type CommandRunner,
  type CredentialCheck,
  GIT_PLATFORM_CONTRACT_VERSION,
  type GitPlatformConnector,
  type GitPlatformConnectorDeps,
  type GitPlatformDefinition,
  type GitPlatformRemote,
} from "@opscrew/contracts";
import { envTokenFor, errorText, Redactor, TOKEN_PATTERNS } from "@opscrew/core";
import {
  AZURE_DEVOPS_TOKEN_SCOPES,
  AzureDevOpsClient,
  azurePipelineAccess,
  azureRecoveryKeyAccess,
  azureRecoveryKeyPlace,
  azureRepoSlug,
} from "./client";
import {
  AZURE_DEVOPS_SERVICES_HOST,
  apiBase,
  describeAzureDevOpsRemote,
  parseAzureDevOpsRemote,
} from "./remote";

export {
  AZURE_DEVOPS_TOKEN_SCOPES,
  AzureDevOpsClient,
  type AzureDevOpsClientOptions,
} from "./client";
export {
  AZURE_DEVOPS_SERVICES_HOST,
  apiBase,
  isAzureDevOpsServices,
  parseAzureDevOpsRemote,
} from "./remote";

const TOKEN_ENV = "AZURE_DEVOPS_TOKEN";
const PAT_HELP =
  "https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate";
const TOKEN_HINT = `Set ${TOKEN_ENV} to an organisation-scoped personal access token with a short lifetime and these scopes: ${AZURE_DEVOPS_TOKEN_SCOPES.join(", ")}.`;

/**
 * The PAT for `host` (Services' when absent) from `AZURE_DEVOPS_TOKEN` alone: Azure DevOps has no
 * CLI session OpsCrew reads (D3). Every address of Services is read as its one host.
 */
export async function resolveAzureDevOpsToken(
  env: Record<string, string | undefined>,
  _runner?: CommandRunner,
  host?: string,
): Promise<string | undefined> {
  return envTokenFor(
    env,
    [TOKEN_ENV],
    {
      displayName: "Azure DevOps Server",
      defaultHost: AZURE_DEVOPS_SERVICES_HOST,
      hostVariable: "AZURE_DEVOPS_HOST",
    },
    host,
  );
}

/**
 * The image `<registryHost>/<repository slug>`, `-<key>` for a further app, in lower case
 * (FR-5915): the same rule as the pipeline's `OPSCREW_IMAGE_BASE`, with the resource names' slug
 * ({@link azureRepoSlug}). Azure DevOps has no registry, so without a
 * `registryHost` (only the contract's tests call it so) it is `<host>/<fullPath>`.
 */
export function azureContainerImage(
  remote: Pick<GitPlatformRemote, "host" | "fullPath">,
  appKey?: string,
  registryHost?: string,
): string {
  const suffix = appKey === undefined ? "" : `-${appKey}`;
  const host = registryHost?.trim();
  const repo = remote.fullPath.split("/").at(-1) as string;
  return (
    host ? `${host}/${azureRepoSlug(repo)}${suffix}` : `${remote.host}/${remote.fullPath}${suffix}`
  ).toLowerCase();
}

function createAzureDevOpsConnector(deps: GitPlatformConnectorDeps): GitPlatformConnector {
  const redactor = deps.redactor ?? new Redactor();
  const { remote } = deps;
  const client = deps.token
    ? new AzureDevOpsClient({
        token: deps.token,
        fetch: deps.fetch,
        redactor,
        ...(remote !== undefined ? { remote } : {}),
        ...(deps.version !== undefined ? { version: deps.version } : {}),
      })
    : undefined;
  return {
    id: "azure-devops",
    displayName: "Azure DevOps",
    credentials: {
      envVars: [TOKEN_ENV],
      description:
        "An organisation-scoped Azure DevOps personal access token with a short lifetime and the scopes listed.",
      scopes: [...AZURE_DEVOPS_TOKEN_SCOPES],
      createUrl: remote ? `${apiBase(remote)}/_usersSettings/tokens` : PAT_HELP,
    },
    client,
    async verifyCredentials(): Promise<CredentialCheck> {
      if (!client) return { ok: false, message: `No Azure DevOps token: ${TOKEN_HINT}` };
      try {
        const identity = await client.whoAmI();
        const where = remote ? apiBase(remote).replace(/^https:\/\//, "") : "Azure DevOps";
        return {
          ok: true,
          identity,
          message: `Azure DevOps token works on ${where} (signed in as ${identity}).`,
        };
      } catch (error) {
        return { ok: false, message: redactor.redact(errorText(error)) };
      }
    },
  };
}

/** The Azure DevOps git platform definition: Services and Server alike (ADR 0039, feature 059). */
export const definition: GitPlatformDefinition = {
  contractVersion: GIT_PLATFORM_CONTRACT_VERSION,
  id: "azure-devops",
  displayName: "Azure DevOps",
  defaultHost: "dev.azure.com",
  cicdProvider: "azure-pipelines",
  registryId: "acr",
  credentials: {
    envVars: [TOKEN_ENV],
    tokenRules: [
      {
        id: "azure-devops-token",
        title: "Azure DevOps personal access token",
        severity: "critical",
        pattern: new RegExp(TOKEN_PATTERNS["azure-devops-token"].source, "g"),
        description:
          "An Azure DevOps personal access token is written in this file. Anyone who can read it can act on your Azure DevOps organisation with its scopes.",
        sample: "{{alnum:76}}AZDO{{alnum:4}}",
      },
    ],
  },
  texts: {
    changeRequestNoun: "pull request",
    pipelineNoun: "pipeline",
    remoteFixHint:
      "Create the repository in Azure Repos, run `git remote add origin https://dev.azure.com/<organisation>/<project>/_git/<repository>`, push, then run `opscrew init` again.",
    tokenFixHint: TOKEN_HINT,
  },
  // https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/update: "description
  // (up to 4000 characters)". Its Markdown guide has `<details>` for wiki pages only.
  changeRequestText: { maxLength: 4_000, comments: "html", folds: false },
  wording: {
    remoteDetail: describeAzureDevOpsRemote,
    pipelineAccess: azurePipelineAccess,
    recoveryKeyAccess: azureRecoveryKeyAccess,
    recoveryKeyPlace: azureRecoveryKeyPlace,
  },
  planning: {
    hostVariable: "AZURE_DEVOPS_HOST",
    externalRegistry: "required",
    ownPool: true,
    promotesNothing: true,
  },
  machines: "Microsoft's machines",
  parseRemote: parseAzureDevOpsRemote,
  containerImage: azureContainerImage,
  resolveToken: resolveAzureDevOpsToken,
  createConnector: createAzureDevOpsConnector,
};
