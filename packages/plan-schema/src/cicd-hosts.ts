/**
 * What a plan may say on each Git host (`cicd` in `opscrew/plan.yaml`): the facts this package
 * and those above it read by `cicd.provider`, so none of them asks for a host by name (feature
 * 119). What the platform itself does is in its package (`@opscrew/git-platforms`), which imports
 * this one; what its rendered pipeline is like is in `@opscrew/iac-templates`.
 */

/** The values of `cicd.provider`, in the plan's order. */
export const CICD_PROVIDERS = [
  "github-actions",
  "gitlab-ci",
  "forgejo-actions",
  "gitea-actions",
  "azure-pipelines",
  "bitbucket-pipelines",
] as const;
export type CicdProvider = (typeof CICD_PROVIDERS)[number];

/** `cicd.provider` of a plan that names none. */
export const DEFAULT_CICD_PROVIDER: CicdProvider = "github-actions";

/** The values of `cicd.registry`, in the plan's order. */
export const CICD_REGISTRIES = [
  "ghcr",
  "gitlab-registry",
  "forgejo-registry",
  "gitea-registry",
  "acr",
  "docker-hub",
  "bitbucket-packages",
] as const;
export type CicdRegistry = (typeof CICD_REGISTRIES)[number];

/** What works only with a GitHub workflow and its identity. */
export type GitHubOnlyFeature = "deployTags" | "sign" | "previews" | "dataEncryption";

/**
 * The login a pipeline needs for the registry it pushes the image to, stored beside the deploy
 * secrets: a user name and a token, or a token that the platform's own replaces when there is none.
 */
export type RegistryLogin = "user-and-token" | "optional-token";

/**
 * Which registry and host-specific plan rules `checkCicd` applies:
 * - `own`: the host's own single registry (`registry`),
 * - `external`: no registry of its own; pushes to the user's external registry with `registryHost`,
 * - `own-or-external`: requires an explicit choice between the host's own registry and an external
 *   one, with single-file restrictions.
 */
export type CicdRegistryMode = "own" | "external" | "own-or-external";

/** One Git host's pipelines, as a plan may use them. */
export interface CicdHost {
  /** The platform's id in `@opscrew/git-platforms`. */
  readonly platformId: string;
  /** The platform's name in a sentence. */
  readonly platform: string;
  /** Its pipelines' name in a sentence. */
  readonly pipeline: string;
  /**
   * The deploy pipeline's file of an app's environment, from the parts of its name: a further
   * app's key, then the environment's name; none for the first app's prod.
   */
  readonly workflowPath: (parts: readonly string[]) => string;
  /** `cicd.registry` of a plan that names none. */
  readonly registry: CicdRegistry;
  /** Which registry and host-specific plan rules `checkCicd` applies. */
  readonly registryMode: CicdRegistryMode;
  /**
   * The `cicd` field that names a machine of the user's own to deploy from, where OpsCrew installs
   * no runner; undefined where it does (`environment.runner`).
   */
  readonly ownMachine: "pool" | "runnerLabels" | undefined;
  /** Whether OpsCrew can install a deploy runner on the app's server (`environment.runner: "server"`). */
  readonly serverRunner: boolean;
  /** The login its pipeline needs for `registry` (`cicd.registry`); undefined for none. */
  readonly registryLogin: (registry: string | undefined) => RegistryLogin | undefined;
  /** Whether its pipeline deploys over SSH to the app's own server alone. */
  readonly sshOnly: boolean;
  /** Whether the pipeline's file has the server's address in it, for all who read the repository. */
  readonly addressInWorkflow: boolean;
  /** Whether its pipelines can skip a push by the paths it changes (`cicd.skipPaths`). */
  readonly filtersPaths: boolean;
  /** Whether its pipelines support deploying to an existing Kubernetes cluster (ADR 0046). */
  readonly kubernetes: boolean;
  /**
   * How long the platform's own runners let one job run, in minutes. A runner of the user's may
   * have another limit, which OpsCrew doesn't see.
   */
  readonly jobMinutes: number;
  /**
   * Why an app's server can't be given a key of its own that only reads this repository, which it needs
   * to pick up signed releases (`environment.signedReleases`); absent where OpsCrew adds one.
   */
  readonly noReadKey?: string;
  /** What a plan is refused with the platform's name, since only GitHub has it. */
  readonly refuses: readonly GitHubOnlyFeature[];
}

/** A folder of workflow files, one for each environment of an app, as on GitHub. */
const workflowsIn = (folder: string) => (parts: readonly string[]) =>
  `${folder}/opscrew-deploy${parts.map((part) => `-${part}`).join("")}.yml`;

/** Every Git host's pipelines, by `cicd.provider`. */
export const CICD_HOSTS: Readonly<Record<CicdProvider, CicdHost>> = {
  "github-actions": {
    platformId: "github",
    platform: "GitHub",
    pipeline: "GitHub Actions",
    workflowPath: workflowsIn(".github/workflows"),
    registry: "ghcr",
    registryMode: "own",
    ownMachine: undefined,
    serverRunner: true,
    registryLogin: () => undefined,
    sshOnly: false,
    addressInWorkflow: false,
    filtersPaths: true,
    kubernetes: true,
    // https://docs.github.com/en/actions/reference/limits
    jobMinutes: 360,
    refuses: [],
  },
  "gitlab-ci": {
    platformId: "gitlab",
    platform: "GitLab",
    pipeline: "GitLab CI",
    workflowPath: (parts) =>
      parts.length === 0 ? ".gitlab-ci.yml" : `.gitlab/opscrew-deploy-${parts.join("-")}.yml`,
    registry: "gitlab-registry",
    registryMode: "own",
    ownMachine: undefined,
    serverRunner: true,
    registryLogin: () => undefined,
    sshOnly: true,
    addressInWorkflow: false,
    filtersPaths: false,
    kubernetes: true,
    // https://docs.gitlab.com/ci/runners/hosted_runners/ (3 hours, whatever the job says)
    jobMinutes: 180,
    refuses: ["dataEncryption"],
  },
  "forgejo-actions": {
    platformId: "forgejo",
    platform: "Forgejo",
    pipeline: "Forgejo Actions",
    workflowPath: workflowsIn(".forgejo/workflows"),
    registry: "forgejo-registry",
    registryMode: "own",
    ownMachine: undefined,
    serverRunner: true,
    registryLogin: () => "optional-token",
    sshOnly: false,
    addressInWorkflow: false,
    filtersPaths: true,
    kubernetes: false,
    // 3 hours unless their administrator set another limit
    jobMinutes: 180,
    refuses: ["deployTags", "sign", "previews", "dataEncryption"],
  },
  "gitea-actions": {
    platformId: "gitea",
    platform: "Gitea",
    pipeline: "Gitea Actions",
    workflowPath: workflowsIn(".gitea/workflows"),
    registry: "gitea-registry",
    registryMode: "own",
    ownMachine: undefined,
    serverRunner: true,
    registryLogin: () => "optional-token",
    sshOnly: false,
    addressInWorkflow: false,
    filtersPaths: true,
    kubernetes: false,
    // 3 hours unless their administrator set another limit
    jobMinutes: 180,
    refuses: ["deployTags", "sign", "previews", "dataEncryption"],
  },
  "azure-pipelines": {
    platformId: "azure-devops",
    platform: "Azure DevOps",
    pipeline: "Azure Pipelines",
    workflowPath: workflowsIn(".azure-pipelines"),
    registry: "acr",
    registryMode: "external",
    ownMachine: "pool",
    serverRunner: false,
    // Azure DevOps has no registry of its own.
    registryLogin: () => "user-and-token",
    sshOnly: true,
    addressInWorkflow: false,
    filtersPaths: false,
    kubernetes: false,
    // https://learn.microsoft.com/azure/devops/pipelines/process/phases (a private
    // project's free jobs end after 60 minutes)
    jobMinutes: 360,
    // https://learn.microsoft.com/azure/devops/repos/git/use-ssh-keys-to-authenticate
    noReadKey:
      "an SSH key there belongs to a user's profile, so the server's key could do all that the user can",
    refuses: ["dataEncryption"],
  },
  "bitbucket-pipelines": {
    platformId: "bitbucket",
    platform: "Bitbucket",
    pipeline: "Bitbucket Pipelines",
    // Bitbucket reads this one file and no other.
    workflowPath: () => "bitbucket-pipelines.yml",
    registry: "bitbucket-packages",
    registryMode: "own-or-external",
    ownMachine: "runnerLabels",
    serverRunner: false,
    registryLogin: (registry) => (registry === "bitbucket-packages" ? undefined : "user-and-token"),
    sshOnly: true,
    addressInWorkflow: true,
    filtersPaths: false,
    kubernetes: false,
    // https://support.atlassian.com/bitbucket-cloud/docs/step-options/ (`max-time`)
    jobMinutes: 720,
    noReadKey: "OpsCrew can't add the server's read-only key there yet",
    refuses: ["dataEncryption"],
  },
};

/** The row of `provider` (`cicd.provider`); undefined for a value no plan may have. */
export function cicdHost(provider: string | undefined): CicdHost | undefined {
  return provider !== undefined && Object.hasOwn(CICD_HOSTS, provider)
    ? CICD_HOSTS[provider as CicdProvider]
    : undefined;
}

/**
 * Whether an app deploys from GitHub: the one place that asks. What only GitHub does (sealed
 * secrets, promotion, previews, signing) stands behind it; its opposite is "not on GitHub", never
 * one certain other host.
 */
export function onGitHub({ provider }: { readonly provider: string }): boolean {
  return provider === "github-actions";
}
