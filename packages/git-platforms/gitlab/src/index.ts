import {
  type CommandRunner,
  type CredentialCheck,
  GIT_PLATFORM_CONTRACT_VERSION,
  type GitPlatformConnector,
  type GitPlatformConnectorDeps,
  type GitPlatformDefinition,
} from "@opscrew/contracts";
import { envTokenFor, errorText, findExecutable, Redactor, TOKEN_PATTERNS } from "@opscrew/core";
import { GitLabClient } from "./client";
import { gitlabContainerImage, normalizeGitLabHost, parseGitLabRemote } from "./remote";

export { GitLabClient, isGitLabMaskable } from "./client";
export { gitlabContainerImage, normalizeGitLabHost, parseGitLabRemote } from "./remote";

/** Required GitLab token scopes for OpsCrew. */
export const GITLAB_TOKEN_PERMISSIONS = [
  "api (read/write repository, merge requests, CI/CD variables, environments, pipelines, container registry)",
  "create_runner (only when installing a self-hosted GitLab Runner on your server)",
] as const;

/** The variables `glab` takes a token from, for whichever host it is asked about. */
const GLAB_TOKEN_VARIABLES = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];

/**
 * The token under `host`'s own heading in what `glab auth status --show-token` prints: a line per
 * host, then its details indented, such as `Token: <token>`, `Token found: <token>` or
 * `Token found in <place>: <token>`.
 */
function glabTokenOf(output: string, host: string): string | undefined {
  let heading = "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: glab colours the headings.
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    if (/^\S/.test(line)) heading = line.trim().toLowerCase();
    if (heading !== host) continue;
    const token = /^\s.*\bToken(?: found(?: in [^:]*)?)?:\s*(\S+)\s*$/.exec(line)?.[1];
    if (token !== undefined && !/^\*+$/.test(token)) return token;
  }
  return undefined;
}

/**
 * GitLab token for `host` (`gitlab.com` when absent) from `GITLAB_TOKEN`, `GL_TOKEN`, or the GitLab
 * CLI's login to that host (`glab auth status`), in order.
 */
export async function resolveGitLabToken(
  env: Record<string, string | undefined>,
  runner: CommandRunner,
  host?: string,
): Promise<string | undefined> {
  const target = normalizeGitLabHost(host) ?? "gitlab.com";
  const fromEnv = envTokenFor(
    env,
    ["GITLAB_TOKEN", "GL_TOKEN"],
    { displayName: "GitLab", defaultHost: "gitlab.com", hostVariable: "GITLAB_HOST" },
    target,
  );
  if (fromEnv !== undefined) return fromEnv;
  const glab = findExecutable("glab", env);
  if (!glab) return undefined;
  try {
    const result = await runner.run(glab, ["auth", "status", "--hostname", target, "-t"], {
      env: { ...env, ...Object.fromEntries(GLAB_TOKEN_VARIABLES.map((name) => [name, undefined])) },
      timeoutMs: 15_000,
    });
    return glabTokenOf(`${result.stdout}\n${result.stderr}`, target);
  } catch {
    return undefined;
  }
}

function createGitLabConnector(deps: GitPlatformConnectorDeps): GitPlatformConnector {
  const redactor = deps.redactor ?? new Redactor();
  const host = normalizeGitLabHost(deps.host) ?? "gitlab.com";
  const client = deps.token
    ? new GitLabClient({
        token: deps.token,
        host,
        fetch: deps.fetch,
        redactor,
        ...(deps.version !== undefined ? { version: deps.version } : {}),
      })
    : undefined;
  return {
    id: "gitlab",
    displayName: "GitLab",
    credentials: {
      envVars: ["GITLAB_TOKEN", "GL_TOKEN"],
      description:
        "GitLab Personal or Project Access Token with `api` scope (or log in with `glab auth login`).",
      scopes: [...GITLAB_TOKEN_PERMISSIONS],
      createUrl: `https://${host}/-/user_settings/personal_access_tokens`,
    },
    client,
    async verifyCredentials(): Promise<CredentialCheck> {
      if (!client) {
        return {
          ok: false,
          message: "No GitLab token: set GITLAB_TOKEN (or GL_TOKEN) or run `glab auth login`.",
        };
      }
      try {
        const username = await client.whoAmI();
        return {
          ok: true,
          identity: username,
          message: `GitLab token works on ${host} (signed in as ${username}).`,
        };
      } catch (error) {
        return { ok: false, message: redactor.redact(errorText(error)) };
      }
    },
  };
}

/** The GitLab git platform definition (ADR 0039, contractVersion 1). */
export const definition: GitPlatformDefinition = {
  contractVersion: GIT_PLATFORM_CONTRACT_VERSION,
  id: "gitlab",
  displayName: "GitLab",
  defaultHost: "gitlab.com",
  cicdProvider: "gitlab-ci",
  registryId: "gitlab-registry",
  credentials: {
    envVars: ["GITLAB_TOKEN", "GL_TOKEN"],
    cliCommand: "glab",
    tokenRules: [
      {
        id: "gitlab-token",
        title: "GitLab token",
        severity: "critical",
        pattern: new RegExp(TOKEN_PATTERNS["gitlab-token"].source, "g"),
        description:
          "A GitLab access, runner, deploy, or pipeline trigger token is written in this file. Anyone who can read it can act on your GitLab projects.",
        sample: "glpat-{{alnum:20}}",
      },
    ],
  },
  texts: {
    changeRequestNoun: "merge request",
    pipelineNoun: "pipeline",
    remoteFixHint:
      "Run `opscrew publish --to gitlab` to create a private project and push to it, or create the project on GitLab (or your self-managed host), run `git remote add origin https://gitlab.com/<group>/<project>.git`, push, then run `opscrew init` again.",
    tokenFixHint:
      "Set GITLAB_TOKEN (with `api` scope; add `create_runner` for a self-hosted runner) or run `glab auth login`.",
  },
  // https://docs.gitlab.com/api/merge_requests/ ("Limited to 1,048,576 characters").
  changeRequestText: { maxLength: 1_048_576, comments: "html", folds: true },
  planning: { hostVariable: "GITLAB_HOST", rootPipeline: true, promotesNothing: true },
  runs: {
    wholeRepository: true,
    // Ids are the instance's, so another project's is on no list here:
    // https://docs.gitlab.com/ci/variables/predefined_variables/
    ownId: (env) => Number(env.CI_PIPELINE_ID) || undefined,
  },
  parseRemote: parseGitLabRemote,
  containerImage: gitlabContainerImage,
  resolveToken: resolveGitLabToken,
  createConnector: createGitLabConnector,
};
