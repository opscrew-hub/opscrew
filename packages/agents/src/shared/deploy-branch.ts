/** The deploy branch as the Git host has it, read through git alone, at one commit. */
import type { PhaseDeps } from "../context";

/** A fetched deploy branch pinned to one commit SHA, with a reader scoped to that exact commit. */
export interface DeploymentBranchSnapshot {
  /** The resolved commit SHA (40 or 64 hex characters), or `undefined` when the branch could not be fetched. */
  readonly sha: string | undefined;
  readonly read: (path: string) => Promise<string | undefined>;
}

/** Fetches `branch` once, pins its commit SHA, and returns a file reader bound to that commit. */
export async function deploymentBranchSnapshot(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  branch: string,
): Promise<DeploymentBranchSnapshot> {
  const git = (args: string[]) => deps.runner.run("git", ["-C", deps.paths.root, ...args]);
  const url = (await git(["remote", "get-url", "--push", "origin"])).stdout.trim();
  // A URL that looks like an option is never passed as one; the remote's name is used instead.
  const remote = url === "" || url.startsWith("-") ? "origin" : url;
  if ((await git(["fetch", "--quiet", remote, `refs/heads/${branch}`])).exitCode !== 0) {
    return { sha: undefined, read: async () => undefined };
  }
  const resolved = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  const sha = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    return { sha: undefined, read: async () => undefined };
  }
  return {
    sha,
    read: async (path) => {
      const shown = await git(["show", `${sha}:${path}`]);
      return shown.exitCode === 0 ? shown.stdout : undefined;
    },
  };
}
