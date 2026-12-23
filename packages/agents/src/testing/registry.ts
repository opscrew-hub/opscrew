import type { ImageFacts, RunArtifact, WorkflowRunSource } from "@opscrew/connector-github";
import { OpsCrewError } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE, environmentTag } from "@opscrew/iac-templates";

/** One build of an image: its run and commit, and what the run built it from and for. */
export interface FakeBuild {
  runId: number;
  commit: string;
  /** The environment whose workflow built it (default staging). */
  environment?: string;
  /** The branch it was built from (default main). */
  branch?: string;
  /** The CPU it is built for (default amd64). */
  architecture?: string;
  /** The repository whose run built it (default acme/shop). */
  repository?: string;
}

/**
 * GHCR and GitHub's records of the runs that built its images, as a promoted environment's
 * deploys read them: each image's commit tag, provenance and platforms, and each run's source.
 */
export class FakeImageRegistry {
  /** The image's tags on GHCR: tag → digest. */
  readonly tags = new Map<string, string>();
  readonly facts = new Map<string, ImageFacts>();
  readonly runs = new Map<number, WorkflowRunSource>();
  /** The artifacts GitHub keeps of each run, by its id. */
  readonly artifacts = new Map<number, RunArtifact[]>();

  /** An image a push to `branch` built in the workflow of `environment`. */
  build(digest: string, build: FakeBuild): void {
    const { runId, commit, environment = "staging", branch = "main" } = build;
    const repository = build.repository ?? "acme/shop";
    this.facts.set(digest, {
      provenance: {
        builderId: `https://github.com/${repository}/actions/runs/${runId}/attempts/1`,
        runId,
        repository,
      },
      platforms: [{ architecture: build.architecture ?? "amd64", os: "linux" }],
    });
    this.runs.set(runId, {
      repository,
      headRepository: repository,
      event: "push",
      headBranch: branch,
      headSha: commit,
      path: `.github/workflows/opscrew-deploy-${environment}.yml`,
      createdAt: "2026-10-11T12:00:00Z",
    });
    this.tags.set(environmentTag(commit, environment), digest);
  }
}

/** The reads of {@link FakeImageRegistry} as GitHub's client has them, for a fake of its own. */
export function imageReads(registry: FakeImageRegistry) {
  return {
    taggedDigest: async (_owner: string, _image: string, tag: string) => registry.tags.get(tag),
    imageFacts: async (_owner: string, _image: string, digest: string) =>
      registry.facts.get(digest),
    workflowRun: async (_owner: string, _repo: string, runId: number) => registry.runs.get(runId),
    runArtifacts: async (_owner: string, _repo: string, runId: number) =>
      registry.artifacts.get(runId),
  };
}

/**
 * What GitHub and the workflow of a promoted environment ask of its runs (the fakes of GitHub
 * take none of this unless they are given one): a run is started on the repository's default
 * branch, with every input the workflow requires, and its deploy job is skipped while the
 * environment's deploys are paused, unless it is a rollback; GitHub counts that run as a success.
 */
export class PromotedWorkflow {
  constructor(
    /** The environment, as `OPSCREW_DEPLOY_PAUSED` names it (`shop/prod`). */
    readonly environment: string,
    /** The inputs its workflow requires (`digest` and `tag`, or a site's `run` and `sha256`). */
    readonly requires: readonly string[] = ["digest", "tag"],
    readonly defaultBranch = "main",
  ) {}

  /** Refuses the dispatch as GitHub's API does. */
  check(ref: string, inputs: Readonly<Record<string, string>> = {}): void {
    if (ref !== this.defaultBranch) {
      throw new Error(`GitHub (HTTP 404): the workflow is not on the branch ${ref}`);
    }
    const missing = this.requires.find((name) => !inputs[name]);
    if (missing !== undefined) {
      throw new Error(`GitHub (HTTP 422): Required input '${missing}' not provided`);
    }
  }

  /** True when the pause in `variables` makes the workflow skip the deploy of `inputs`' run. */
  skips(
    variables: ReadonlyMap<string, string>,
    inputs: Readonly<Record<string, string>> = {},
  ): boolean {
    if (inputs.rollback === "true") return false;
    const paused = JSON.parse(variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}");
    return paused[this.environment] !== undefined;
  }
}

/**
 * GitHub's side of the deploys' pause, for a fake of GitHub: the repository's variables, and the
 * jobs of a finished run, whose deploy job `deployJob` was skipped when `skipsDeploy` says so.
 */
export class FakeDeployPause {
  readonly variables = new Map<string, string>();
  /** The token may not read the variables (it lacks Variables: read). */
  hidesVariables = false;
  /** The deploy job's name in the workflow. */
  deployJob = "Deploy to the server";
  skipsDeploy = false;
  /** What an attempt's deploy job ended with, where it isn't what `skipsDeploy` says. */
  readonly attempts = new Map<number, string>();

  /** Pauses the deploys of `environment` (`shop/prod`) with `entry`; resumes them without one. */
  pause(environment: string, entry?: Record<string, unknown>): void {
    if (entry === undefined) this.variables.delete(DEPLOY_PAUSED_VARIABLE);
    else this.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ [environment]: entry }));
  }
  async getRepoVariable(_owner: string, _repo: string, name: string) {
    if (this.hidesVariables) {
      throw new OpsCrewError("CREDENTIALS_INVALID", "GitHub refused to read the variable.");
    }
    return this.variables.get(name);
  }
  async runAttemptJobs(_owner: string, _repo: string, _runId: number, attempt: number) {
    const ended = this.attempts.get(attempt) ?? (this.skipsDeploy ? "skipped" : "success");
    return [
      { name: this.deployJob, conclusion: ended },
      { name: "Report the deploy pause", conclusion: this.skipsDeploy ? "success" : "skipped" },
    ];
  }
}

/** Every reason that can pause an environment's deploys, with the command its refusal names. */
export const DEPLOY_PAUSES: readonly (readonly [
  entry: Record<string, unknown> & { reason: string },
  command: string,
])[] = [
  [
    {
      reason: "rollback",
      since: "2026-10-12T09:00:00.000Z",
      image: `sha256:${"a".repeat(64)}`,
      commit: "b".repeat(40),
    },
    "opscrew rollback",
  ],
  [{ reason: "promote", since: "2026-10-12T09:00:00.000Z", db: "db" }, "opscrew provision"],
  [
    { reason: "rotation", since: "2026-10-12T09:00:00.000Z", hash: "c".repeat(64) },
    "opscrew rotate",
  ],
  [{ reason: "move", since: "2026-10-12T09:00:00.000Z" }, "OPSCREW_DEPLOY_PAUSED"],
];
