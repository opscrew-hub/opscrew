// The own-server connection helpers live in `shared/own-server.ts`; they are exported here so the
// package root offers them (design's callers, drift, destroy and Portainer use them).

export {
  type ConnectOwnServerOptions,
  connectOwnServer,
  type InspectedOwnServer,
  inspectOwnServer,
  OWN_SERVER_DAMAGED_HINT,
  type OwnServerDeps,
  type OwnServerSession,
  ownServerFacts,
  ownServerKeyFile,
  ownServerLogin,
  ownServerLoginCheck,
  ownServerNotSetUp,
  ownServerPublicAddress,
  readOwnServerRecord,
  requireOwnServerKey,
} from "../shared/own-server";
export {
  agentValueRows,
  changeAgentValues,
  changesAgentValues,
  checkAgentValueChange,
} from "./agent-values";
export {
  type PoolCredentialOptions,
  type PoolTokenReprobeResult,
  reprobeAutoscalePoolToken,
  rotateAutoscaleControllerToken,
} from "./autoscale-pool";
export { checkBitbucketRun } from "./bitbucket-run";
export {
  type CloudflareSetup,
  checkProvider,
  type GitHubSetup,
  OWN_SERVER_CONNECT_HINT,
  setupCloudflare,
  setupGitHub,
} from "./credentials";
export {
  type GitPlatformSetup,
  platformRepository,
  publishPlatformChangeRequest,
  publishPlatformDeployment,
  RECOVERY_KEY_SECRET,
  setPlatformDeploySecrets,
  setupGitPlatform,
  storePlatformRecoveryKey,
  usesDirectPlatformSecrets,
} from "./git-platform";
export { type MoveInProgress, moveInProgress, requireNoMoveInProgress } from "./guard";
export {
  type BuiltK8sSecrets,
  buildK8sSecrets,
  describeK8sPlan,
  ensureK8sValueKey,
  K8S_ENV_IMAGE,
  type KubernetesDeploymentRecord,
  KubernetesDeploymentRecordSchema,
  type KubernetesServices,
  k8sPlanFile,
  k8sValueKeyFile,
  kubernetesRecordFile,
  provisionKubernetes,
  type ResolvedK8sClient,
  readKubernetesRecord,
  readSavedK8sPlan,
  releaseRunIdFromImage,
  resolveK8sClient,
  resolveKubernetesImage,
  saveK8sPlan,
  writeKubernetesRecord,
} from "./kubernetes";
export { type GiveUpServerOptions, giveUpExtraServer } from "./lost-extra";
export { remakesLostServer } from "./lost-guard";
export {
  mailReplaceLines,
  mailServerRest,
} from "./mail-outcome";
export {
  type FollowingPlan,
  followingPlans,
  laterTexts,
  type MorePlansFields,
  morePlansText,
  notCheckedTexts,
} from "./more-plans";
export {
  applyOwnHostPlan,
  desiredHost,
  ensurePortainerPassword,
  type OwnServerRun,
  ownDeployTarget,
  ownEngineEnv,
  ownTarget,
  portainerPasswordFile,
  prepareOwnServer,
  removeOldAccessMode,
} from "./own";
export {
  notCheckedText,
  type PendingPlan,
  type PlanField,
  pendingPlans,
  restText,
} from "./pending-plans";
export {
  approveLaterHint,
  changesNothing,
  describePlan,
  findSavedPlan,
  isMovesOnly,
  type PlanAndApplyOptions,
  type PlanAndApplyResult,
  planAndApply,
  REMOVAL_PLAN_SUFFIX,
} from "./plan-apply";
export { maskBySensitivity, maskSensitivePlanJson } from "./plan-json";
export { REGISTRY_TOKEN_VAR, REPOSITORY_TOKEN_VAR, stackPlanFile } from "./portainer";
export { isPostgresExtensionEnableRequest } from "./postgres-enable-extension";
export { loginsNeedSecrets } from "./postgres-logins";
export { PostgresRecoveryError } from "./postgres-rebuild-activate";
export { isPostgresRehearsalRequest } from "./postgres-rebuild-execute";
export {
  type RetainedArtifact,
  type RetirePostgresSourceOptions,
  type RetirePostgresSourceResult,
  retirePostgresSource,
} from "./postgres-rebuild-retire";
export {
  type ChooseDeployBranchOptions,
  chooseDeployBranch,
  DEPLOY_SETUP_BRANCH,
  type DeployBranch,
  deploySetupPullRequestBody,
  isRecoveryCopyPath,
  localDeployBranch,
  type PublishPhase,
  type PublishResult,
  publishDeploySetup,
} from "./publish";
export {
  committedTfvars,
  type DeploymentPreview,
  deploymentFiles,
  deploymentRenderContext,
  type OwnRenderInput,
  ownRenderFromTfvars,
  previewDeploymentFiles,
  readRequirements,
  withCloudflareZone,
} from "./render";
export { type PhaseFlowExtras, type RunProvisionOptions, runPhaseFlow, runProvision } from "./run";
export {
  buildAppEnvironment,
  deploySecretNames,
  deploySecrets,
  deploySecretsStoredFor,
  forgetDeploySecretsServer,
  nativeRconPassword,
  nativeRconPasswordPlan,
  serviceEnvSecrets,
  setDeploySecrets,
  storeNativeRconPassword,
} from "./secrets";
export {
  asksSharedSecretsConsent,
  consentToSharedSecrets,
  isSharedSecretsConsent,
} from "./secrets-consent";
export {
  SERVER_SECRETS_LIMITS,
  type ServerSecretsServices,
  serverSecretsLimits,
} from "./server-secrets";
export { isRemovalLiftRequest, removalConfirmPhrase } from "./servers";
export { describeStackPlan, ROUTE_CHANGE_NOTE } from "./stack-plan";
export {
  applyBackups,
  applyStorage,
  BACKUPS_PLAN_SUFFIX,
  type BucketProvider,
  backupsStateFile,
  NEW_STORAGE_KEY_VARS,
  OFFSITE_KEY_VARS,
  offsiteEnvFile,
  offsiteValues,
  orderedStorageStays,
  type ProviderBucket,
  providerBucket,
  requireOffsiteKey,
  requireStorageKey,
  STORAGE_KEY_VARS,
  STORAGE_PLAN_SUFFIX,
  type StorageKeyQuestion,
  storageEngineEnv,
  storageKeyFile,
  storageLogin,
  storageOrderPlanFile,
  storageStateFile,
} from "./storage";
export { isSwarmAddonStack } from "./swarm-steps";
export type {
  CloudflareApi,
  GitHubApi,
  LaterPlan,
  MailServerOutcome,
  NotChecked,
  OwnServerServices,
  ProvisionOptions,
  ProvisionResult,
  ProvisionServices,
  SavedPlan,
} from "./types";
export {
  accessTokenPermissions,
  CLOUDFLARE_ACCESS_PERMISSIONS,
  CLOUDFLARE_TUNNEL_PERMISSIONS,
  tunnelTokenPermissions,
} from "./zero-trust";
