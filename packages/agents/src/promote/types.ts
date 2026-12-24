import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import type { GitHubClient } from "@opscrew/connector-github";
import type { PhaseDeps } from "../context";
import type { DriftReport } from "../drift";
import type { ProvisionServices } from "../provision/types";

/** The GitHub and GHCR calls a promotion needs (a `GitHubClient` or a test fake). */
export type PromoteGitHubApi = Pick<
  GitHubClient,
  | "getRepo"
  | "fileSha"
  | "getEnvironment"
  | "taggedDigest"
  | "imageFacts"
  | "workflowRun"
  | "getWorkflowRun"
  | "dispatchWorkflow"
  | "waitForWorkflowRun"
  | "pagesRuns"
  | "runAttemptJobs"
  | "rerunWorkflowRun"
  | "runArtifacts"
  | "listCheckRuns"
  // Whether the target's deploys are paused (`OPSCREW_DEPLOY_PAUSED`).
  | "getRepoVariable"
>;

/** What tells which build an image of the app is, read-only: GHCR's records and the build's run. */
export type ImageReads = Pick<PromoteGitHubApi, "taggedDigest" | "imageFacts" | "workflowRun">;

/**
 * Collaborators that talk to the outside world. Each defaults to the real implementation built
 * from `PhaseDeps`; tests replace them with fakes.
 */
export interface PromoteServices {
  /** GitHub's API and registry (default: a client with the user's token); `null` means no token. */
  github?: PromoteGitHubApi | null;
  /**
   * The target environment's read-only check, given the target's deps (default: `runDrift`). What
   * it finds `opscrew provision` would change stops the promotion.
   */
  drift?: (deps: PhaseDeps) => Promise<DriftReport>;
  /** The shell of the source's server, for one with a crash-loop rollback (default: SSH). */
  remote?: ProvisionServices["remote"];
  /** Cloudflare's API for a site on Cloudflare's hosting (default: `CLOUDFLARE_API_TOKEN`'s). */
  sharedCloudflare?: CloudflareClient;
  /** The delay between reads of a re-run GitHub Pages run until GitHub shows it (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface PromoteOptions {
  /**
   * The environment to deploy to (`--to`): one promoted from another environment, or with
   * `version` any environment of a site on Cloudflare's hosting or GitHub Pages.
   */
  target: string;
  /**
   * `--digest sha256:…`: the image the source runs, or the target's previous image for a rollback
   * (default: the image the source runs, its `opscrew-<source>` label). When the source's server
   * went back from the labelled image by its crash-loop rollback, only this names the image it runs
   * now; when that server can't be asked, only this deploys the labelled one. Servers only.
   */
  digest?: string;
  /**
   * `--version <id>`, a rollback on a server-less target: on Cloudflare's hosting a version of the
   * environment's own Worker, activated again; on GitHub Pages an earlier successful run of its
   * workflow, re-run.
   */
  version?: string;
  /**
   * `--allow-old-secrets <names>`, with `version` on Cloudflare's hosting: the secrets Cloudflare
   * listed as changed since that Worker version was active, whose old values the user accepts.
   * Only then is the version activated anyway (Cloudflare's `force`); it runs with those values.
   */
  allowOldSecrets?: string[];
  /**
   * `--require-check <name>`: additional GitHub Actions check-run names (merged with
   * `environment.deploySource.requiredChecks` in `plan.yaml`) that must succeed on the promoted
   * commit before deploying. Ignored for rollbacks.
   */
  requireChecks?: string[];
  /**
   * `--override-check`: explicitly bypass missing, pending, or failed required check runs on a
   * forward promotion. Still requires hash-bound `promote` approval and is recorded in the audit
   * log.
   */
  overrideCheck?: boolean;
  /**
   * `--approve <hash>`: the promotion hash the user reviewed. The promotion stops before asking
   * when its hash is now another one (the image, an environment or the target's plan changed).
   */
  approveHash?: string;
  services?: PromoteServices;
}

export interface PromoteResult {
  /**
   * `deployed`: the run succeeded (and on a server the image is recorded), or the version is
   * active. `waiting`: the run still waits in GitHub for a required reviewer, and nothing is
   * recorded (a run that failed stops with an error).
   */
  status: "deployed" | "waiting";
  /** Servers: the image deployed, or to be deployed once the reviewer approves, by digest. */
  digest?: string;
  /** Cloudflare's hosting: the build a promotion deployed, by its run and SHA-256. */
  build?: { runId: number; sha256: string };
  /**
   * A rollback on a server-less target: the Worker version activated, or the GitHub Pages run
   * re-run (by its id).
   */
  version?: string;
  /** The deploy workflow's run (none for a rollback on Cloudflare, which runs no workflow). */
  runUrl?: string;
}
