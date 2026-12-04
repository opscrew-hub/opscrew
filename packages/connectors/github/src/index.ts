export {
  type BugReportRunnerDeps,
  checkBugReportAccountStatus,
  type DuplicateIssueMatch,
  type EffectiveIdentityResult,
  GH_LOGIN_COMMAND,
  type GitHubAccountInfo,
  type GitHubCliProbe,
  type GitHubEnvTokenVar,
  type PostingAccountDecision,
  type PublishBugReportInput,
  type PublishBugReportResult,
  parseGhAuthStatusJson,
  probeGitHubCli,
  publishBugReport,
  resolvePostingAccount,
  searchDuplicateIssues,
  verifyEffectiveIdentity,
} from "./bug-report";
export { type GitHubConnector, githubConnector, resolveGitHubToken } from "./connector";
export type { AddedDeployKey, DeployKey } from "./deploy-keys";
export type { ImageFacts, ImagePlatform, ImageProvenance, RegistryCredential } from "./ghcr";
export { GitClient, type GitStatusEntry, parseGitHubRepo } from "./git";
export {
  type BranchPolicy,
  type CheckRun,
  type CheckWorkflowState,
  type DependabotAlert,
  type DependabotAlerts,
  type DependabotPull,
  type EnvironmentCapability,
  type EnvironmentReviewer,
  type EnvironmentSettings,
  type EnvironmentView,
  type ForkPrApprovalPolicy,
  GITHUB_TOKEN_PERMISSIONS,
  GitHubClient,
  type IssueDates,
  type OpenIssue,
  type PagesAllowed,
  type PagesHealth,
  type PagesRun,
  type PagesSite,
  type PullRequest,
  type RunArtifact,
  type RunJob,
  type RunnerInfo,
  type WorkflowRunSource,
} from "./github";
export { sealSecret } from "./seal";
export { createSealedSecretSink, type SealedSecretTargets } from "./sealed-sink";
