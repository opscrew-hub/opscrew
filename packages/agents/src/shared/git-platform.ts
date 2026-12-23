import type {
  GitPlatformClient,
  GitPlatformConnector,
  GitPlatformDefinition,
  GitPlatformRemote,
} from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { detectGitPlatform, GIT_PLATFORMS } from "@opscrew/git-platforms";
import type { PhaseDeps } from "../context";
import { gitClient } from "./github";

type GitPlatformDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">;

/** A resolved git platform, its remote coordinates, and authenticated client. */
export interface GitPlatformTarget {
  platform: GitPlatformDefinition;
  remote: GitPlatformRemote;
  client: GitPlatformClient;
}

/**
 * Detects the git platform and remote coordinates from the repository's `origin` remote.
 * Returns `undefined` when `origin` is absent or not a recognised git platform.
 */
export async function detectProjectGitPlatform(
  deps: GitPlatformDeps,
  git?: string,
): Promise<{ platform: GitPlatformDefinition; remote: GitPlatformRemote } | undefined> {
  const client = gitClient(deps, git);
  const remoteUrl = await client.remoteUrl("origin");
  if (!remoteUrl) return undefined;
  return detectGitPlatform(remoteUrl, deps.env);
}

/**
 * Like {@link detectProjectGitPlatform}, stopping with a plain `PHASE_PRECONDITION` when no
 * supported git platform remote named `origin` exists.
 */
export async function requireGitPlatformRemote(
  deps: GitPlatformDeps,
  git?: string,
): Promise<{ platform: GitPlatformDefinition; remote: GitPlatformRemote }> {
  const detected = await detectProjectGitPlatform(deps, git);
  if (detected !== undefined) return detected;
  const names = listText(GIT_PLATFORMS.map((p) => p.displayName));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This repository has no ${names} remote named origin, so there is nowhere to build and deploy from.`,
    {
      hint: GIT_PLATFORMS.map((p) => p.texts.remoteFixHint).join(" "),
    },
  );
}

/**
 * Builds the platform connector for `platform` (resolving its API token from `deps.env` or the
 * platform CLI, for that host only; the connector registers it with `deps.redactor`), for `remote`
 * when known
 * (Azure DevOps checks its token in the remote's organisation).
 */
export async function gitPlatformConnectorFor(
  deps: Pick<PhaseDeps, "env" | "runner" | "redactor" | "fetch" | "version">,
  platform: GitPlatformDefinition,
  host?: string,
  remote?: GitPlatformRemote,
): Promise<GitPlatformConnector> {
  const token = await platform.resolveToken(deps.env, deps.runner, host ?? remote?.host);
  return platform.createConnector({
    token,
    ...(host !== undefined ? { host } : {}),
    ...(remote !== undefined ? { remote } : {}),
    fetch: deps.fetch,
    redactor: deps.redactor,
    version: deps.version,
  });
}
