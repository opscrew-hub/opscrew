/**
 * The facts of {@link PIPELINES} (`./git-hosts`) that the pipelines' own parts read: a file of its
 * own, since the table with the renderers imports those parts.
 */
import { posix } from "node:path";
import type { CicdProvider, DeployPlan } from "@opscrew/plan-schema";
import { opscrew, provisionCommand } from "./shared";

/** The token on the user's computer a cluster or Portainer pulls the app's image from GHCR with. */
export const GHCR_READ_TOKEN_VAR = "OPSCREW_GHCR_READ_TOKEN";
/** A deploy token's name and value, for a cluster's pulls. */
export const PULL_USER_VAR = "OPSCREW_REGISTRY_PULL_USER";
export const PULL_TOKEN_VAR = "OPSCREW_REGISTRY_PULL_TOKEN";

/** The login that may only read the app's image, which a cluster's pods pull it with. */
export interface ClusterPullFacts {
  /**
   * What it is: a `classic-token`, whose owner and scopes the host's API tells, or a
   * `deploy-token` with a name of its own.
   */
  login: "classic-token" | "deploy-token";
  /** Where the user makes it and what to set, after a message saying that it is missing or wrong. */
  hint: string;
}

/** What the pipeline OpsCrew writes for one Git host is like, besides its renderer. */
export interface GitHostFacts {
  /** Whether the platform keeps secrets by environment; elsewhere the repository has them all. */
  secretsByEnvironment: boolean;
  /**
   * Whether the pipeline file holds the server's address and SSH host key: whoever may start a
   * pipeline there may replace a variable for that run, and could lead a deploy elsewhere. For the
   * same reason one stored variable holds an agent's address and token together: with two, they
   * could send the stored token to an address of their own.
   */
  pinsServerAddress: boolean;
  /**
   * Whether the workflow names the instance the repository is on (`cicd.host`), its registry and
   * its API, so that the plan has to name the right one.
   */
  namesInstance: boolean;
  /**
   * The environment an earlier OpsCrew stored every environment's prefixed secrets in, before each
   * had its own ({@link PIPELINES}' `environmentName`, #126); undefined where it never did.
   */
  formerEnvironment?: string;
  /** Whether the platform runs one pipeline file for the whole repository, which others write too. */
  singleFile: boolean;
  /**
   * Whether the runner honors `::add-mask::<value>` workflow commands to mask values decrypted
   * dynamically during a job (GitHub Actions, Forgejo Actions, Gitea Actions).
   */
  supportsAddMask: boolean;
  /**
   * Whether the image is built on the environment's runner machine whenever it has one
   * (`environment.runner` `host`); elsewhere only with `environment.build` `runner`.
   */
  runnerMachineBuilds: boolean;
  /** Whether OpsCrew writes a pipeline there that deploys to the user's Kubernetes cluster. */
  deploysToCluster: boolean;
  /** The login the cluster's pods pull the image with; only where {@link deploysToCluster}. */
  clusterPull?: ClusterPullFacts;
  /** Whether the deploy unlocks the app's encrypted data itself (`plan.dataEncryption`). */
  unlocksData: boolean;
  /** The variable of the run that holds its id, digits only (`.deploy-progress`'s first column). */
  runId: string;
  /**
   * Whether OpsCrew rotates the deploy key and the registry login there, off GitHub: the host's
   * client replaces a stored secret without a moment in which a deploy finds none, and a run tells
   * whether it deployed: the client calls it a success only when all of its jobs ran (059, D21 and
   * D22), or the pipeline says which job's result counts (`GitHostPipeline.deployJob`, #775).
   */
  provesRotations?: true;
  /** What a deploy that fails does there, in words. */
  rollsBack: string;
  /**
   * The input of a run started by hand that names the environment to deploy, where one file deploys
   * every environment of a branch.
   */
  environmentInput?: string;
  /**
   * The registry of the platform's own public instance, where a self-managed one's may have any
   * address, so that OpsCrew only guesses it from a plan that doesn't name it.
   */
  publicRegistry?: string;
  /**
   * What the host calls a variable for every environment, where OpsCrew looks for the dashboard's
   * agent in the deploy's own environment only: such a variable is there, yet not used.
   */
  everyEnvironment?: string;
  /** Where the user stores an agent's `names`: the address and the token, or the one variable. */
  valuesPlace(names: readonly string[]): string;
  /** The command that stores the app's value `name`, and what follows it in the sentence. */
  storeValue(plan: DeployPlan, name: string): string;
  /**
   * Plain-English instruction for starting a deploy of `branch` by hand after merging a change
   * request that does not trigger CI on push (for example an older workflow that skips `plan.yaml`).
   */
  manualDeployHint(plan: Pick<DeployPlan, "cicd">, branch: string): string;
  /**
   * Exact CLI command to start a deploy of `branch` by hand when the Git host has a standard CLI
   * trigger (such as `gh workflow run <file> --ref <branch>` on GitHub); undefined otherwise.
   */
  manualDeployCommand?: (plan: Pick<DeployPlan, "cicd">, branch: string) => string;
}

const PLAIN = {
  secretsByEnvironment: true,
  pinsServerAddress: false,
  namesInstance: false,
  singleFile: false,
  supportsAddMask: true,
  runnerMachineBuilds: false,
  deploysToCluster: false,
  unlocksData: true,
  // GitHub's, which Forgejo's and Gitea's runners set too.
  runId: "GITHUB_RUN_ID",
  rollsBack: "rolling back when the health check fails",
} as const;

/** `opscrew values set` stores a value where the pipeline reads it. */
const setValue: GitHostFacts["storeValue"] = (plan, name) => opscrew(plan, `values set ${name}`);

/** `opscrew values set` doesn't write there yet; provision asks for what is missing. */
const askedByProvision: GitHostFacts["storeValue"] = (plan, name) =>
  `${provisionCommand(plan)}, which asks for ${name}`;

const actionsPlace: GitHostFacts["valuesPlace"] = ([variable, secret]) =>
  `the repository's Actions variable ${variable} and its Actions secret ${secret}`;

const forgeFacts = (platform: string): GitHostFacts => ({
  ...PLAIN,
  secretsByEnvironment: false,
  namesInstance: true,
  provesRotations: true,
  valuesPlace: actionsPlace,
  storeValue: setValue,
  manualDeployHint: (plan, branch) =>
    `run ${posix.basename(plan.cicd.workflowPath)} by hand on ${branch} in ${platform} Actions (Run workflow)`,
});

const githubManualCommand: NonNullable<GitHostFacts["manualDeployCommand"]> = (plan, branch) =>
  `gh workflow run ${posix.basename(plan.cicd.workflowPath)} --ref ${branch}`;

/** The facts of each Git host's pipeline, by `cicd.provider`. */
export const PIPELINE_FACTS: Readonly<Record<CicdProvider, GitHostFacts>> = {
  "github-actions": {
    ...PLAIN,
    deploysToCluster: true,
    clusterPull: {
      login: "classic-token",
      hint: `Create a classic token with only the read:packages scope at https://github.com/settings/tokens/new?scopes=read:packages, set ${GHCR_READ_TOKEN_VAR} to it and run the command again. OpsCrew puts it only into the app's namespace. If you made the image public on GitHub, run the command with \`--public-image\` instead.`,
    },
    valuesPlace: actionsPlace,
    storeValue: setValue,
    manualDeployCommand: githubManualCommand,
    manualDeployHint: (plan, branch) =>
      `run \`${githubManualCommand(plan, branch)}\` or click Run workflow on ${branch} in GitHub Actions`,
  },
  "gitlab-ci": {
    ...PLAIN,
    deploysToCluster: true,
    clusterPull: {
      login: "deploy-token",
      hint: `In the project on GitLab, open Settings > Repository > Deploy tokens and create one with only the read_registry scope. Set ${PULL_USER_VAR} to its username and ${PULL_TOKEN_VAR} to its value, then run the command again. OpsCrew puts it only into the app's namespace. If everyone may read the project's container registry, run the command with \`--public-image\` instead.`,
    },
    supportsAddMask: false,
    runnerMachineBuilds: true,
    unlocksData: false,
    formerEnvironment: "production",
    provesRotations: true,
    runId: "CI_PIPELINE_ID",
    rollsBack: "rolling back to the previous version when the deploy fails or is cancelled",
    environmentInput: "target",
    publicRegistry: "registry.gitlab.com",
    everyEnvironment: "All (default)",
    valuesPlace: ([variable, secret]) =>
      `the project's CI/CD variables ${variable} and ${secret} (masked) on GitLab`,
    storeValue: setValue,
    manualDeployHint: (_plan, branch) =>
      `run a pipeline on ${branch} in GitLab CI/CD (Run pipeline)`,
  },
  "forgejo-actions": forgeFacts("Forgejo"),
  "gitea-actions": forgeFacts("Gitea"),
  "azure-pipelines": {
    ...PLAIN,
    supportsAddMask: false,
    unlocksData: false,
    provesRotations: true,
    runId: "BUILD_BUILDID",
    rollsBack: "rolling back to the previous version when the deploy fails or is canceled",
    valuesPlace: ([variable, secret]) =>
      `the variables ${variable} and ${secret} (secret) of the environment's variable group in Azure Pipelines`,
    storeValue: askedByProvision,
    manualDeployHint: (_plan, branch) =>
      `run the pipeline on ${branch} in Azure Pipelines (Run pipeline)`,
  },
  "bitbucket-pipelines": {
    ...PLAIN,
    supportsAddMask: false,
    unlocksData: false,
    pinsServerAddress: true,
    singleFile: true,
    provesRotations: true,
    runId: "BITBUCKET_BUILD_NUMBER",
    rollsBack: "rolling back to the previous version when the deploy or health check fails",
    valuesPlace: ([variable]) =>
      `the secured variable ${variable} (the address, a space and the token) of the environment's deployment variables on Bitbucket`,
    storeValue: askedByProvision,
    manualDeployHint: (_plan, branch) =>
      `run the pipeline on ${branch} in Bitbucket Pipelines (Run pipeline)`,
  },
};
