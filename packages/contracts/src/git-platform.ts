/**
 * The contract for a git hosting & CI/CD platform (ADR 0039, mirroring ADR 0029 & ADR 0038):
 * everything OpsCrew knows about one git platform (GitHub, GitLab, and later Forgejo/Gitea), in
 * one definition a platform package exports. Only plain data, regular expressions, and functions
 * cross it — never a zod schema or a class instance (ADR 0029 D2). OpsCrew validates every
 * definition it loads (`@opscrew/git-platforms`) and reads platform facts from that registry alone.
 *
 * Fields and client methods are added alongside their callers (ADR 0039 D1).
 */
import type { Connector } from "./connector";
import type { CommandRunner, FetchLike } from "./io";
import type { ProviderRedactor, ProviderTokenRule } from "./provider";

/** The contract version this OpsCrew reads; a definition of another version is refused. */
export const GIT_PLATFORM_CONTRACT_VERSION = 1;

/** Parsed coordinates of a repository remote on a git platform. */
export interface GitPlatformRemote {
  /** Hostname (lower-case, e.g. `"github.com"`, `"gitlab.com"`, `"gitlab.company.internal"`). */
  host: string;
  /** Namespace / owner path (for GitHub: `<owner>`; for GitLab: `<group>` or `<group>/<subgroup>`). */
  owner: string;
  /** Repository / project slug. */
  repo: string;
  /** Canonical `<owner>/<repo>` path on the platform. */
  fullPath: string;
}

/** How the platform's API credentials are supplied and scanned. */
export interface GitPlatformCredentials {
  /** Environment variables checked in order (e.g. `["GITHUB_TOKEN", "GH_TOKEN"]`). */
  envVars: readonly string[];
  /** Optional CLI binary that can supply an existing session token (`"gh"`, `"glab"`). */
  cliCommand?: string;
  /** Secret-scanning token rules for `opscrew scan`. */
  tokenRules: readonly ProviderTokenRule[];
}

/** Plain-English wording per platform read by shared phases and checks. */
export interface GitPlatformTexts {
  /** Singular noun for a proposed code change (`"pull request"` or `"merge request"`). */
  changeRequestNoun: string;
  /** Singular noun for a CI/CD run configuration (`"workflow"` or `"pipeline"`). */
  pipelineNoun: string;
  /** Guidance when no recognised remote named `origin` exists. */
  remoteFixHint: string;
  /** Guidance when no valid API token is configured. */
  tokenFixHint: string;
}

/** Repository metadata returned by a git platform. */
export interface GitPlatformRepoInfo {
  id: number | string;
  fullPath: string;
  defaultBranch: string;
  private: boolean;
  visibility?: "public" | "private" | "internal";
  webUrl: string;
  /** Where Git reaches it over SSH, as the platform says it; absent when it doesn't. */
  sshUrl?: string;
}

/** A pull request (GitHub) or merge request (GitLab). */
export interface GitPlatformChangeRequest {
  number: number;
  url: string;
  title: string;
  head: string;
  base: string;
}

/** Whether deployment environments (and optional protection rules) are available on this repo/tier. */
export interface GitPlatformEnvironmentCapability {
  available: boolean;
  protectedAvailable: boolean;
  /** Whether the probed deploy branch is protected on the host (e.g. GitLab protected branch rule). */
  branchProtected?: boolean;
  reason?: string;
}

/** Options when probing deployment environment support on a platform. */
export interface GitPlatformEnvironmentProbeOptions {
  /** Throwaway environment name used when a platform must probe by creating/deleting one (GitHub). */
  probeName?: string;
  /** Branch name used when probing branch-restricted environment protection rules. */
  branch?: string;
}

/** Options when storing a CI/CD secret on a platform. */
export interface GitPlatformSecretOptions {
  /** Optional environment scope (absent means repository/project-wide). */
  environment?: string;
  /**
   * Restrict exposure to protected branches/tags. On GitHub, repository-wide secrets cannot be
   * branch-restricted, so `protected: true` requires `environment` to be set.
   */
  protected?: boolean;
}

/** Optional metadata returned by {@link GitPlatformClient.setSecret} when a platform reports masking state. */
export interface GitPlatformSetSecretResult {
  /** False when the platform stored a single-line secret unmasked because its value did not meet masking rules (e.g. GitLab). */
  masked?: boolean;
}

/** A pipeline / workflow run summary. */
export interface GitPlatformPipelineRun {
  id: number;
  status: "queued" | "running" | "success" | "failed" | "cancelled" | "skipped" | "unknown";
  url: string;
  ref?: string;
  sha?: string;
  createdAt?: string;
  /** The platform's own id of the run, where it has one besides the number (Bitbucket). */
  uuid?: string;
  /** The names of the variables the run was started with, where the platform says (Bitbucket). */
  variableNames?: readonly string[];
}

/** One job of a run (Bitbucket: a step), by the name the pipeline's file gives it. */
export interface GitPlatformPipelineJob {
  name: string;
  /** How far it is, or how it ended; `skipped` when it never ran. */
  status: GitPlatformPipelineRun["status"];
}

/** A project-scoped self-hosted runner. */
export interface GitPlatformRunnerInfo {
  id: number;
  name: string;
  online: boolean;
  busy: boolean;
  labels: readonly string[];
}

/** Result of creating a runner registration / authentication token on the platform. */
export interface GitPlatformRunnerToken {
  /** Registration token (GitHub, Gitea) or the runner's own token (GitLab's `glrt-`, Forgejo). */
  token: string;
  /** Runner id when created up-front (GitLab `POST /user/runners`, Forgejo `POST .../actions/runners`). */
  runnerId?: number;
  /** The name Forgejo knows the runner by when it connects. */
  runnerUuid?: string;
}

/** A deploy key: an SSH key that opens one repository, and nothing else of its owner's. */
export interface GitPlatformDeployKey {
  id: number;
  title: string;
  /** The public key as the platform keeps it: its type, its base64 body and maybe a comment. */
  key: string;
  /** False when the key can change the repository too. */
  readOnly: boolean;
}

/** Unified platform API implemented by each git platform package. */
export interface GitPlatformClient {
  whoAmI(): Promise<string>;
  getRepo(remote: GitPlatformRemote): Promise<GitPlatformRepoInfo>;
  /**
   * Creates an empty repository, always private and without a first commit, for the token's user
   * or the organisation or group `owner` (feature 102). Absent where OpsCrew can't publish to the
   * platform; a platform with it also has {@link repositoryIsEmpty}.
   */
  createRepository?(input: { owner?: string; name: string }): Promise<GitPlatformRepoInfo>;
  /** Whether the repository has no commits; undefined when the token sees no such repository. */
  repositoryIsEmpty?(remote: GitPlatformRemote): Promise<boolean | undefined>;

  findOpenChangeRequest(
    remote: GitPlatformRemote,
    head: string,
    base?: string,
  ): Promise<GitPlatformChangeRequest | undefined>;
  createChangeRequest(
    remote: GitPlatformRemote,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest>;
  updateChangeRequest(
    remote: GitPlatformRemote,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitPlatformChangeRequest>;

  environmentCapability(
    remote: GitPlatformRemote,
    options?: GitPlatformEnvironmentProbeOptions,
  ): Promise<GitPlatformEnvironmentCapability>;
  ensureEnvironment(remote: GitPlatformRemote, name: string): Promise<void>;
  deleteEnvironment(remote: GitPlatformRemote, name: string): Promise<void>;

  setSecret(
    remote: GitPlatformRemote,
    name: string,
    value: string,
    options?: GitPlatformSecretOptions,
    // biome-ignore lint/suspicious/noConfusingVoidType: allows existing Promise<void> implementations alongside platforms returning masking metadata.
  ): Promise<void | GitPlatformSetSecretResult>;
  /**
   * With `sure`, a host that can't list its secrets (an old version) is an error; without it, it
   * counts as not having `name`.
   */
  secretExists(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment"> & { sure?: boolean },
  ): Promise<boolean>;
  /**
   * The value of the plain CI/CD variable `name`, one that is no secret (an address): `undefined`
   * only when it isn't there. Absent where a platform gives none back or OpsCrew reads none.
   * @throws OpsCrewError when the platform doesn't say, also for a variable whose value it hides.
   */
  readVariable?(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<string | undefined>;
  deleteSecret(
    remote: GitPlatformRemote,
    name: string,
    options?: Pick<GitPlatformSecretOptions, "environment">,
  ): Promise<void>;

  /** Lets no one override the project's CI/CD variables with pipeline variables (GitLab: `ci_pipeline_variables_minimum_override_role: no_one_allowed`); absent where a platform has none. */
  restrictPipelineVariables?(remote: GitPlatformRemote): Promise<void>;

  /**
   * Registers `workflowFile` as a pipeline where pushing the file runs nothing (Azure DevOps), and lets
   * only that pipeline, and only from `branch`, use `environment`'s secrets and deployment
   * environment. Absent where pushing the file is enough.
   */
  ensurePipeline?(
    remote: GitPlatformRemote,
    input: { workflowFile: string; environment: string; branch: string },
  ): Promise<void>;

  /**
   * Lets `workflowFile`'s registered pipeline, and no further one, use the agent pool `pool` the
   * user runs (Azure DevOps). It never opens the pool to every pipeline and takes no other
   * pipeline's access away. Absent where a pipeline needs no such permission.
   */
  authorisePool?(
    remote: GitPlatformRemote,
    input: { workflowFile: string; pool: string },
  ): Promise<void>;

  /**
   * Makes the place of the secrets that belong to no environment ready before the first is stored
   * (Azure DevOps: a variable group of the repository), open only to the pipeline this run is of,
   * read from `env`, and only from `branch`. Outside a run no pipeline is added. Absent where the
   * platform has such a place already.
   */
  limitRepositorySecrets?(
    remote: GitPlatformRemote,
    input: { branch: string; env: Record<string, string | undefined> },
  ): Promise<void>;

  triggerPipeline(
    remote: GitPlatformRemote,
    input: { ref: string; workflowFile?: string; inputs?: Record<string, string> },
  ): Promise<GitPlatformPipelineRun | undefined>;
  listPipelineRuns(
    remote: GitPlatformRemote,
    options?: { ref?: string; workflowFile?: string; limit?: number },
  ): Promise<GitPlatformPipelineRun[]>;
  getPipelineRun(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineRun>;
  /**
   * The jobs of a run, each with its own result: on some platforms a run succeeds though jobs of it
   * were skipped. Absent when the host or its version can't say; a version that can't is refused by
   * the caller first, which knows the one it needs.
   */
  listPipelineJobs?(remote: GitPlatformRemote, runId: number): Promise<GitPlatformPipelineJob[]>;
  retryPipelineRun(remote: GitPlatformRemote, runId: number): Promise<void>;

  /** The version of the instance `remote` is on, where a runner OpsCrew installs needs a minimum one. */
  hostVersion?(remote: GitPlatformRemote): Promise<string>;
  /** Every runner registered for this repository, and no shared one. */
  listRunners(remote: GitPlatformRemote): Promise<GitPlatformRunnerInfo[]>;
  createRunnerToken(
    remote: GitPlatformRemote,
    options?: { description?: string; labels?: readonly string[] },
  ): Promise<GitPlatformRunnerToken>;
  deleteRunner(remote: GitPlatformRemote, id: number): Promise<void>;

  /**
   * The repository's deploy keys, all of them. A platform has all three calls for deploy keys or none:
   * none where an app's server can't be given a key that only reads this one repository
   * (`noReadKey` in `@opscrew/plan-schema`).
   */
  deployKeys?(remote: GitPlatformRemote): Promise<GitPlatformDeployKey[]>;
  /**
   * Lets `publicKey` (an OpenSSH public key line) read the repository, under `title`, and answers the
   * key; one that is there already is answered as it is.
   * @throws OpsCrewError when the platform says that the key can write.
   */
  addReadKey?(
    remote: GitPlatformRemote,
    input: { title: string; publicKey: string },
  ): Promise<GitPlatformDeployKey>;
  /** Removes the deploy key `id`; one that is already gone is no error. */
  removeDeployKey?(remote: GitPlatformRemote, id: number): Promise<void>;
}

/** Dependencies OpsCrew passes when constructing a git platform connector. */
export interface GitPlatformConnectorDeps {
  token: string | undefined;
  /** Hostname of the platform instance (e.g. `"github.com"`, `"gitlab.com"`, or self-managed host). */
  host?: string;
  fetch: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
  /** The repository the connector is for, when known (Azure DevOps's API needs its organisation). */
  remote?: GitPlatformRemote;
}

/** A git platform connector: credential check + optional typed platform client. */
export interface GitPlatformConnector extends Omit<Connector, "id"> {
  readonly id: string;
  readonly client: GitPlatformClient | undefined;
}

/** How a platform lists its runs, for the question whether a deploy runs there (feature 119). */
export interface GitPlatformRuns {
  /**
   * The platform has one pipeline for the whole repository, so any run of the deploy branch may be a
   * deploy. Absent: the runs of the deploy's own workflow file are.
   */
  wholeRepository?: true;
  /**
   * The id, as {@link GitPlatformPipelineRun} has it, of the run the command is part of, read from
   * `env`; undefined outside a run of `remote`'s repository.
   */
  ownId(
    env: Record<string, string | undefined>,
    remote: Pick<GitPlatformRemote, "fullPath">,
  ): number | undefined;
}

/**
 * A platform's wording beyond {@link GitPlatformTexts}, read by init and provision so they name no
 * platform themselves.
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

/**
 * What a new plan's `cicd` block needs on a platform beyond its definition's other fields (#594),
 * read by design so it names no platform itself.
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

/** Everything OpsCrew reads about one git hosting & CI/CD platform (ADR 0039). */
export interface GitPlatformDefinition {
  contractVersion: typeof GIT_PLATFORM_CONTRACT_VERSION;
  id: string;
  displayName: string;
  /** Default SaaS hostname for this platform (e.g. `"github.com"`, `"gitlab.com"`). */
  defaultHost: string;
  /** Value of `cicd.provider` in `opscrew/plan.yaml` (e.g. `"github-actions"`, `"gitlab-ci"`). */
  cicdProvider: string;
  /**
   * True where a run can't store secrets itself and hands them over sealed in its report (GitHub).
   * Absent where OpsCrew stores them through the platform's API, in a run and in a terminal alike.
   */
  sealsRunSecrets?: true;
  /** Value of `cicd.registry` in `opscrew/plan.yaml` (e.g. `"ghcr"`, `"gitlab-registry"`). */
  registryId: string;
  credentials: GitPlatformCredentials;
  texts: GitPlatformTexts;
  /** Wording most platforms don't need. */
  wording?: GitPlatformWording;
  /** What a new plan needs to know; absent where the other fields say everything. */
  planning?: GitPlatformPlanning;
  /** How it lists its runs; absent where a run is found by its workflow file, and by nothing else. */
  runs?: GitPlatformRuns;
  /** Whose machines run a pipeline (`"Microsoft's machines"`); absent: `<displayName>'s machines`. */
  machines?: string;
  /** Parses a git remote URL if it belongs to this platform; returns `undefined` otherwise. */
  parseRemote(url: string, env?: Record<string, string | undefined>): GitPlatformRemote | undefined;
  /** Builds the lower-case container image name for this platform's registry. */
  containerImage(
    remote: Pick<GitPlatformRemote, "host" | "fullPath">,
    appKey?: string,
    registryHost?: string,
  ): string;
  /**
   * The API token for `host` (absent: {@link defaultHost}) from `env` or the platform's CLI if
   * installed. Each token goes only to its own host: one the CLI keeps for another host is never
   * given, and one in `env` only for the default host or the host the user set in
   * `<PLATFORM>_HOST`.
   * @throws OpsCrewError `CREDENTIALS_MISSING` when `env` has a token and `host` is neither.
   */
  resolveToken(
    env: Record<string, string | undefined>,
    runner: CommandRunner,
    host?: string,
  ): Promise<string | undefined>;
  /** Builds the connector (credential verifier + platform client). */
  createConnector(deps: GitPlatformConnectorDeps): GitPlatformConnector;
}
