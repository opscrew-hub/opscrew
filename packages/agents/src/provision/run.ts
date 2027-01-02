import { join, posix } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  type AppRecord,
  applyHostPlan,
  type HostFacts,
  inspectHost,
  otherActiveApps,
} from "@opscrew/connector-ssh-host";
import { DOCKER_IPV6_TEXT, type IacEngine } from "@opscrew/contracts";
import {
  exists,
  isUserFacingError,
  listText,
  loadManagedProviderPlugin,
  OpsCrewError,
  plural,
  readTextIfExists,
} from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  APP_COPY_PROXY_PORT,
  additionsPath,
  agentVariables,
  allocateLoadBalancerPrivateIps,
  assignedNetwork,
  type CloudInitInputs,
  certificateInState,
  certificateLaterHosts,
  checkEnvironmentKey,
  checkGameServerAgent,
  DEPLOY_SECRETS,
  gameAgentSecret,
  hasPreviewGate,
  homeMode,
  KAMAL_PROXY_MEMORY_MB,
  loadBalancerCertificateName,
  makesIpv6Network,
  previewRecipeDir,
  proxyingEdge,
  renderBackups,
  renderCloudInit,
  renderInfra,
  renderStorage,
  renderWorkflowFiles,
  requireKubernetesSupport,
  rootMainFile,
  thirdPartyEdgeId,
  tunnelMode,
  usesManagedLoadBalancer,
  usesOriginMtls,
  usesTunnel,
  webPortsOpenTo,
  withServerImports,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  backupsBucketOf,
  type CloudProvider,
  type DeployPlan,
  gameServerRuntimeOf,
  isCloudHostTarget,
  isCloudProvider,
  isCloudTarget,
  isHostingTarget,
  isManagedCloudTarget,
  isServerlessProvider,
  linuxGsmOf,
  onGitHub,
  type ProjectFacts,
  readArtifact,
  releasedByUser,
  rendersServerFirewall,
  secretsOnServer,
  snapshotOffsiteOf,
  tunedServers,
} from "@opscrew/plan-schema";
import { closedPublicPorts } from "@opscrew/secops";
import { appFlag } from "../apps/choice";
import {
  readyEc2ComposeHost,
  requireCloudflareDnsToken,
  storeEc2ComposeDeploySecrets,
} from "../aws/server";
import { hasCheckKey, listsCheckKey } from "../check/host";
import type { CheckKey } from "../check/key";
import {
  type CheckServer,
  checkKeyStep,
  deploySetupCheck,
  environmentCheckKey,
  provisionCheck,
  renderedCheckKeyLine,
  resumeCheck,
} from "../check/provision";
import { checkLeftOut, requireCheckSettingsPlace, requireUptimeSettings } from "../check/settings";
import { planProvisionUptime, provisionUptime } from "../check/uptime";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import { adminPageApprovalNotes } from "../design/admin-pages";
import { requireCronInImage } from "../design/cloud-processes";
import { setupFeeOf } from "../design/cost";
import { serverOf } from "../design/idle-processes";
import { requireNoNativeMove, withRanPlacement } from "../design/moves";
import { resolveCatalog } from "../design/run";
import { appServerChange } from "../design/server-changes";
import { ownServerMemory } from "../design/sizing";
import { orderedStorageAt } from "../design/storage";
import { readStorageRemovalContext } from "../destroy/servers";
import { createDnssrvClient } from "../dnssrv/client";
import {
  closedFor,
  dnssrvEdgeOf,
  readDnssrvEdge,
  readRecordedEdge,
  readServedNames,
  recordCertificate,
  recordClosedFor,
  recordDnssrvEdge,
  recordServedNames,
  servedDomain,
} from "../dnssrv/edge";
import {
  doubtfulAtEdge,
  doubtfulAtServer,
  doubtfulNote,
  edgeInState,
  type LeftAtEdge,
  leftAtEdge,
  leftAtServer,
  leftNote,
  notedTargets,
  removeLeftAtEdge,
  servedWww,
} from "../dnssrv/left";
import {
  type DnssrvRecordsOutcome,
  dnssrvRecordsPlan,
  preflightDnssrv,
  replacedForMs,
  syncDnssrvRecords,
  targetsOf,
} from "../dnssrv/records";
import { mailDnsPlanFile } from "../domain/mail-dns";
import { builderBranch, followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { requireOwnHostnames } from "../environments/hostnames";
import { requireSharedParts, sharedPartsSource } from "../environments/shared-parts";
import {
  hasGameMigration,
  requireNoGameMigration,
  requireNoUnmigratedRuntimeSwitch,
} from "../game-migrate";
import { requireSteamLogin } from "../game-steam/login";
import { deleteLeftNames, previewLeftNames } from "../home/left";
import { removeUnusedOutsideCheck } from "../home/outside-check";
import { provisionHosting } from "../hosting/provision";
import { localPlanFile } from "../localhost/plan";
import { provisionLocalhost } from "../localhost/provision";
import { finishMove, recordSwitchedMove, requireMovable, runMove } from "../move";
import { moveShell } from "../move/shells";
import {
  isOwnSwarmPlan,
  requireNoOwnSwarmPin,
  requireNoOwnSwarmStackOnHost,
  requireOwnSwarmDeploys,
} from "../own/swarm";
import { cloudConnectorRemoval } from "../portainer/run";
import { appZoneDomain, requireAppZonePreviews, waitForPreviewsPack } from "../previews/app-zone";
import { requireNoStrandedGate } from "../previews/gate-neighbours";
import {
  refusedBeforeChange,
  requireNoForeignPreviews,
  requireNoNetworkBesidePreviews,
  requireNoSharedPreviews,
} from "../previews/host";
import { ensurePreviewKey } from "../previews/keys";
import { provisionPortainerSwarmPreviews } from "../previews/portainer-swarm";
import { previewShell } from "../previews/remote";
import {
  applyPreviewsHostPlan,
  prepareSharedServer,
  previewDeploySecrets,
  previewEnvironment,
  requireIgnoredValues,
  requirePreviewValues,
  requireServerForPreviews,
  staleSharedEdge,
} from "../previews/setup";
import { provisionOwnSwarmPreviews } from "../previews/swarm";
import { readPendingPromotion, readPromotion } from "../promote/record";
import { planProvider, providerProfile, vpsConnector } from "../providers";
import { promotionRecorded } from "../replica/stay-paused";
import { ownHostPlans } from "../rotate/keys";
import { readPendingStorageRotation } from "../rotate/storage";
import { readStrict } from "../rotate/values-pending";
import {
  applyCloudRunner,
  checkCloudRunner,
  checkMachineRunner,
  planFile,
  provisionRunnerMachines,
  type RunnerRepository,
  requireKeyOpensFile,
} from "../runners";
import { sealingRecipients } from "../secrets/recipients";
import {
  ownOrNoCopy,
  readRecord,
  readRepositoryCopy,
  requireOwnCopy,
  validateFirstKeyDestination,
} from "../secrets/store";
import { provisionCloudflareWorkers, provisionGithubPages } from "../serverless";
import {
  addressFromOutputs,
  approvalEntry,
  approveAndWriteRenderedFiles,
  chooseEngine,
  closedPlan,
  continuesHint,
  createsServer,
  ensureDeployKey,
  type HostPlanOutcome,
  hasDeployment,
  hidesServerAddress,
  infrastructureOutputs,
  localhostNotSupported,
  type NewServerRepair,
  networkReach,
  type PlanApproval,
  prepareRenderedFile,
  publicPortsWarnings,
  readServerAddresses,
  readyNewServer,
  recordOwnServer,
  recordServerAddress,
  requireDashboardPart,
  requireGitRepo,
  requireKnownOrigin,
  type ServerAddress,
  sameRenderedCopy,
  serverAddress,
  serverInstallFile,
  serverlessDnsByProvision,
  setStateCertificate,
  stringOutput,
  trackedFiles,
  updateApprovedArtifact,
  withUnmadeServers,
  writePlanIfChanged,
  writeRenderedFiles,
} from "../shared";
import {
  GeneratedValuesSchema,
  generatedValuesFile,
  requireBasicAuthSecret,
} from "../shared/app-secrets";
import { PlanRefusedError } from "../shared/approvals";
import { partsFromBucket } from "../shared/cloud-bucket";
import { deployedComputes } from "../shared/cloud-data";
import {
  type DeployPause,
  deployPauseOf,
  pinnedText,
  readableDeployPause,
  rotationPauseRefusal,
} from "../shared/deploy-pause";
import { dockerVersionOver, isDockerGame, requireDockerFor32Bit } from "../shared/docker-32bit";
import {
  gitHubOnlySettingWarnings,
  repositoryOf,
  requireOriginsPlatform,
  requirePromotes,
  requireRootPipeline,
  requireSourceOnHost,
} from "../shared/git-platform";
import { withHostKey } from "../shared/host-keys";
import { hostPlanFile } from "../shared/host-plan";
import { hostView, managedDeployed } from "../shared/managed-cloud";
import { placedEngine, requireOwnPlace } from "../shared/managed-place";
import { cacheTlsNote, managedAppServices } from "../shared/managed-services";
import {
  appMemoryMb,
  memoryHeadroom,
  SYSTEM_RESERVE_MB,
  serverEdgeMemoryMb,
} from "../shared/memory";
import { withoutUsersRootFile } from "../shared/own-pipeline";
import { readOwnServerRecord } from "../shared/own-server";
import { runPhase } from "../shared/phase-status";
import { leftPool, readPoolRecord } from "../shared/pool-record";
import {
  appliedWebPorts,
  provisionedPlanSha256,
  withAppliedWebPorts,
} from "../shared/provisioned-plan";
import { privateReach, serverRemote } from "../shared/server-address";
import { extraCloudProviders, serversToMake } from "../shared/servers";
import { tokenSubjectRepo } from "../shared/token-subject";
import { connectorFirst, type HostChangeResult, tunnelChange } from "../shared/tunnel-connections";
import { readValuesFile } from "../shared/values-file";
import { keysFor, knownHostsName } from "../shared/wait";
import { servesWeb } from "../shares/first-app";
import {
  appWords,
  type OtherAppsServices,
  otherAppsOnServer,
  requireNoOtherApps,
  unreachableHint,
} from "../shares/guard";
import { requirePortsApart, sharedPortsOf } from "../shares/ports";
import { sharedWebProblem, webSourcesMisfit } from "../shares/web";
import { letsIn } from "../shares/web-ports";
import { restoredDatabase } from "../snapshot/cloud";
import { deletesOldVersions } from "../snapshot/cloud-files-text";
import {
  requireNoUnfinishedFiles,
  requireNoUnfinishedRestore,
} from "../snapshot/cloud-restore-record";
import { PREVIEW_VALUES_FILE } from "../snapshot/drill-core";
import { neverRan } from "../snapshot/never-ran";
import { takeSnapshot } from "../snapshot/take";
import { deployShell } from "../status/certificates";
import {
  recordAppliedStorageServer,
  refuseVolumeShrink,
  setOwnStorageServerAddress,
  storageServerHostPlans,
  storageServerOf,
} from "../storage-server/provision";
import { tuneCreatedServers, withTuned } from "../tuning";
import { additionsContext, checkAdditions } from "./additions";
import { provisionedPublicAdminPagesOf, requireSafeAdminPageTransition } from "./admin-pages";
import { adoptApproved, adoptedTarget, adoptionNotes, requireAdoptableServer } from "./adopted";
import {
  agentPullRequestParagraph,
  agentTokenPlaces,
  removeAgentFiles,
  reportServerAgent,
  requireOwnGameAgentToken,
  serverAgentOf,
} from "./agent";
import { warnUnavailableServerAgent } from "./agent-source";
import { GAME_AGENT, requireAgentValues, SERVER_AGENT } from "./agent-values";
import { applyAutoscaleController, hadAutoscaleController } from "./autoscale";
import {
  cancelApprovalNotes,
  cancelFailedNote,
  cancelledByPlan,
  givenServers,
  showCancelDates,
  shutDownCancelled,
} from "./cancel";
import {
  applyCloudCrashLoop,
  applyMultiServerCrashLoop,
  hadCrashLoopController,
} from "./crash-loop";
import {
  createdHandOffPending,
  createdStop,
  createdTarget,
  handOffCreated,
  requireNoUnknownServer,
  withCurrentAddress,
} from "./created";
import { withSlotKeys } from "./created-servers";
import { checkProvider, type GitHubSetup, setupCloudflare, setupGitHub } from "./credentials";
import { readDataKey, requireValidDataEncryptionPolicies } from "./data-encryption";
import { deploySetupDependabot } from "./dependabot";
import {
  judgedByPlan,
  onlyPlannedText,
  plannedServerChanges,
  refuseFixedResize,
  renderedServers,
  requireNoSmallerDisk,
  tfvarsText,
} from "./disk-guard";
import {
  afterCertificate,
  afterOlderNames,
  beforeNamesNote,
  certificateFirst,
  closedServerNote,
  deployedEdge,
  deployedUrl,
  edgeApprovalNotes,
  edgeCertificateStep,
  leavesEdgeNote,
  namesBeforeEdgeGoes,
  newEdgeNotes,
  originCertificateStep,
  preflightOriginCertificate,
  requireOnlyEdge,
  requireTokenForNewServer,
  unreachableNote,
  withAppliedEdgeNames,
  withoutEdge,
  withServedEdgeNames,
} from "./dnssrv-edge";
import { dockerFirstPasswordNotes } from "./docker-first-password";
import { edgeOriginStep } from "./edge-origin-step";
import { setupThirdPartyEdge } from "./edge-origin-token";
import { dataEncryptionStep, refuseDataVolumeDeletion } from "./encryption-step";
import { applyCloudGameAgent, committedHasGameAgent } from "./game-agent";
import {
  checkOwnRunner,
  prepareFirstRecoveryKey,
  publishPlatformDeployment,
  registryLoginSecrets,
  removeGitHubWorkflow,
  requireKeyOffGitHost,
  setPlatformDeploySecrets,
  setupGitPlatform,
} from "./git-platform";
import { requireNoMoveInProgress, warnInTempFolder } from "./guard";
import { type LeavingHome, sayDeletion, switchAccessMode } from "./home-switch";
import {
  appSetUp,
  onlyPlans,
  requireKnownValues,
  requireNewestStore,
  requireNewestValues,
  storedAppValues,
} from "./known-values";
import { k8sPlanFile } from "./kubernetes";
import { provisionKubernetesApp } from "./kubernetes-flow";
import {
  applyCloudLinuxGsm,
  applyOwnLinuxGsm,
  committedHasLinuxGsm,
  nativeToDockerWorldNote,
} from "./linuxgsm";
import {
  applyLoadBalancerPrivateFilters,
  balancerServerChanges,
  deleteLoadBalancerOriginCertificate,
  detectLoadBalancerProbeCidr,
  ensureLoadBalancerOriginCertificate,
  finishedLoadBalancer,
  hasPrivateFilters,
  type LoadBalancerCertResult,
  loadBalancerApprovalNote,
  loadBalancerCertificateDeletionHash,
  loadBalancerCertificateUploadHashes,
  loadBalancerHealthGateStageForRun,
  loadBalancerNextStepNote,
  loadBalancerStageForRun,
  preparesAgainNote,
  recordedLoadBalancer,
  removedLoadBalancer,
  replacedRuleNotes,
  uploadsCertificate,
  verifyLoadBalancerGateReady,
  verifyLoadBalancerHealthy,
  verifyReadyToDestroyLoadBalancer,
  withLoadBalancerRecord,
} from "./load-balancer";
import { heldData, infraConfirmPhrase, lostServerNotes, remakesLostServer } from "./lost-guard";
import { provisionMailServer } from "./mail-server";
import { managedCloudflareZone } from "./managed-dns";
import { MANAGED_PLAN_SUFFIXES } from "./managed-plan";
import { managedCacheConnected } from "./managed-values";
import { monitoringHostPlans } from "./monitoring";
import { markMeshNodesFiltered } from "./network";
import {
  checkOffPipeline,
  offPipelineFollows,
  protectionText,
  removePipelineFile,
  removeReleaseScript,
  stillReachable,
  takePipelineAway,
  wayBackText,
} from "./off-pipeline";
import { requireOfferedRuntime, warnDroppedRuntime } from "./offered-runtime";
import { checkOffsiteWriteOnServers } from "./offsite-check";
import { askApp, leftOnServer, type OnServer } from "./on-server";
import { orderedServerFollows, ordersServer, rebuildOrdered, resolveEarlierOrder } from "./ordered";
import {
  deployRenewedCertificate,
  edgeSwitch,
  ensureLocalOriginMtlsValues,
  keepCertificateRequest,
  originMtlsHostnames,
  originTlsApply,
  originTlsHostnames,
  originTlsNotes,
  originTlsSecret,
  planOriginTls,
  readEdgeOver,
  readServerEdge,
  renewsOriginCertificate,
  requirePreviewCertificate,
  serverNeedsCertificate,
  tlsWarnings,
} from "./origin-tls";
import {
  applyOwnHostPlan,
  connectForProvision,
  dashboardsOnNetwork,
  type ExtraOwnServerRun,
  extraOwnReach,
  homeProvisionLines,
  type OwnServerRun,
  ownConnectorFirst,
  ownDeployHostTarget,
  ownDeployTarget,
  ownEngineEnv,
  ownTarget,
  portainerWaitsForNetwork,
  prepareExtraOwnServer,
  prepareOwnServer,
  secondAppPortsStep,
  secondAppWebStep,
} from "./own";
import { ownDnsNote } from "./own-dns";
import { provisionOwnSwarm } from "./own-swarm";
import { ownSwarmRepository } from "./own-swarm-repository";
import { keepShownHashes, shownHashFile } from "./pending-plans";
import {
  pipelineShortfall,
  requireRunnableBranch,
  requireRunnablePipeline,
} from "./pipeline-needs";
import {
  findSavedPlan,
  planAndApply,
  REMOVAL_PLAN_SUFFIX,
  ROTATION_PLAN_SUFFIX,
} from "./plan-apply";
import { plannedImports } from "./plan-json";
import { planAfterInfrastructure } from "./plan-only";
import { follows, planStep, type Unplanned } from "./plan-steps";
import { platformSecretsScope } from "./platform-environment";
import { poolDeletionFile } from "./pool-from-here";
import { preparePool } from "./pool-install";
import {
  deletePoolOfLostServer,
  type PoolRemovalInput,
  previewCreatedServers,
  removeCreatedServers,
  removeLeftPoolOfSilentApp,
  requireNoRotationNeedsPool,
} from "./pool-removal";
import { bringsOriginTls, provisionPortainer } from "./portainer-flow";
import { postgresExtensionsStep } from "./postgres-extensions";
import {
  forgetSwitchPasswords,
  loginsNeedSecrets,
  loginsWaitText,
  postgresLoginsStep,
  switchSnapshot,
} from "./postgres-logins";
import type { PostgresRebuild } from "./postgres-rebuild";
import { activatePostgres } from "./postgres-rebuild-activate";
import { cancelPostgres } from "./postgres-rebuild-cancel";
import { hostCheckpoint } from "./postgres-rebuild-checkpoint";
import {
  pendingPostgresRelease,
  postgresTargetCommitted,
  stagePostgres,
} from "./postgres-rebuild-stage";
import {
  applyPrivateInterfaces,
  joinApprovalNote,
  joinNextStepNote,
  joinRun,
  joinTurn,
  withAssigned,
  withJoined,
  withJoining,
} from "./private-network";
import { promotionNotRecorded, publishPromotionDuringMove } from "./promotion";
import {
  pinnedAddressNote,
  pinsServerAddress,
  type RecoveryCopy,
  requireDeployCheckout,
} from "./publish";
import { workflowPushPaths } from "./push-paths";
import {
  committedTfvars,
  deploymentFiles,
  deploymentRenderContext,
  type OwnRenderInput,
  readRequirements,
  recordedEdge,
  requireSavedWebPorts,
} from "./render";
import { planReplicas, provisionReplicas, replicasLeft, withoutFilledCaps } from "./replica";
import { type LastRootFiles, lastRootFiles } from "./root-files";
import {
  atGitHost,
  buildAppEnvironment,
  deploySecrets,
  placeDeploySecrets,
  requireReadableValues,
  type ServerReach,
  setDeploySecrets,
} from "./secrets";
import { requireCloudServerFit, requireServerFit } from "./server-fit";
import { movingBack, requireServerSecrets } from "./server-secrets";
import { endMoveBack, removeHostCopies, requireAgentsAtHost } from "./server-secrets-move";
import {
  provisionServerSecrets,
  RELEASED_SECRETS_FOLLOW,
  REST_ON_SERVER,
  SERVER_SECRETS_FOLLOW,
} from "./server-secrets-provision";
import {
  deletedStorageVolumes,
  liftRemovedProtection,
  readyExtraServers,
  recordExtraServers,
  removalNotes,
  removedCloudServers,
  removedOwnServers,
  requireDesignedPlacement,
  requirePublicSshForRemoval,
  serverForNetwork,
  serverHostPlans,
  withPlacement,
} from "./servers";
import {
  applySharedCloudflare,
  cloudflarePlanHashes,
  planSharedCloudflare,
  readCloudflareRecord,
  sharedCloudflareClient,
} from "./shared-cloudflare";
import { requireOwnSecretNames } from "./shared-secrets";
import { readStartScript } from "./start-script";
import {
  currentOutputs,
  deployBranchFor,
  deploymentRecord,
  deploySecretsStep,
  mergeDeploysNote,
  type ProvisionPhase,
  pausedMergeNote,
  previewsMergeNote,
  provisionEngine,
  publicOutputs,
  publishDeployment,
  resumePromotedDeploys,
  type SavedInfrastructureHashes,
  withLearnedZone,
} from "./steps";
import {
  applyBackups,
  applyStorage,
  BACKUPS_PLAN_SUFFIX,
  bucketKeyOf,
  offsiteEnvFile,
  offsitePreflight,
  offsiteSetup,
  prepareOrderedStorage,
  providerBucket,
  requireR2Cloudflare,
  requireStorageKey,
  STORAGE_PLAN_SUFFIX,
  storageLogin,
  storageOrderPlanFile,
} from "./storage";
import {
  clearApplyMarker,
  lostServers,
  markApplyStarted,
  NOTHING_LOST,
  requireNoEarlierSetup,
  sinceStoppedApply,
  takeoverNotes,
} from "./takeover";
import type {
  LaterPlan,
  NotChecked,
  PlanToCome,
  ProvisionOptions,
  ProvisionResult,
  ProvisionServices,
  SavedPlan,
} from "./types";

/**
 * After a failed apply: the apply may have replaced the server before it stopped, so the address
 * in `.opscrew/server.json` is refreshed from the state's outputs. Best effort: when they cannot be
 * read (or name no server) the record stays as it was, and the apply's own error is what the user
 * sees either way.
 */
async function refreshServerAddress(
  deps: PhaseDeps,
  engine: IacEngine,
  dir: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  try {
    const address = addressFromOutputs(await engine.output(dir, { env }));
    if (address !== undefined) await recordServerAddress(deps.paths, address);
  } catch {
    // Keep the record; the failed apply is reported.
  }
}

async function requireDockerfile(deps: PhaseDeps, git: GitClient, plan: DeployPlan) {
  // Buildpacks and Railpack build the image from the code: such an app has no Dockerfile.
  const builder = plan.app.build?.builder;
  if (builder === "buildpacks" || builder === "railpack") return;
  const dockerfile = join(plan.app.buildContext, plan.app.dockerfile).replace(/\\/g, "/");
  const tracked = await trackedFiles(deps, [dockerfile]);
  if (!(await exists(join(deps.paths.root, dockerfile))) || tracked.length === 0) {
    throw new OpsCrewError(
      "DOCKERFILE_NOT_COMMITTED",
      `${dockerfile} is not committed on ${await git.currentBranch()}, so ${releasedByUser(plan) ? "a release" : "GitHub Actions"} has nothing to build.`,
      {
        hint: "Run `opscrew adapt`, merge its pull request, check out the updated branch, then run `opscrew provision` again.",
      },
    );
  }
  await requireCronInImage(deps.paths.root, plan);
}

/**
 * Where the scheduled check's key goes and how: on the user's own server as root (it has the key
 * when inspection lists the repository's; a second app on a server OpsCrew created adds it as its
 * deploy login), on a server OpsCrew created as deploy (it has the key
 * when this run created it, from its first boot, or when its authorized_keys holds it).
 * `undefined` when this computer cannot reach the server OpsCrew created (none exists yet).
 */
async function checkKeyServer(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: ProvisionServices;
    ownRun: OwnServerRun | undefined;
    key: CheckKey;
    repository: string;
    created: boolean;
  },
): Promise<Omit<CheckServer, "reach"> | undefined> {
  const { ownRun, services, repository } = input;
  if (ownRun !== undefined) {
    const adapter = services.own?.host;
    return {
      remote: ownRun.session.remote,
      runAs: ownRun.target.shares === undefined ? "root" : "login",
      apply:
        adapter === undefined
          ? applyHostPlan
          : (remote, hostPlan, options) => adapter.apply(remote, hostPlan, options),
      hasKey: async () => listsCheckKey(ownRun.facts.deployUser, repository, input.plan),
    };
  }
  const remote = await deployShell(deps, input.plan, services);
  if (remote === undefined) return undefined;
  const adapter = services.checkHost;
  return {
    remote,
    runAs: "login",
    apply:
      adapter === undefined
        ? applyHostPlan
        : (shell, hostPlan, options) => adapter.apply(shell, hostPlan, options),
    hasKey: async () =>
      input.created || hasCheckKey(deps, remote, input.key, repository, input.plan),
  };
}

/** Extra inputs a phase passes to the shared flow. */
export interface PhaseFlowExtras {
  /** Plain-English warnings added to the infrastructure (`iac-apply`) approval details. */
  approvalNotes?: readonly string[];
  /**
   * The plan to deploy when the phase changed it in memory (`opscrew dns`); it is written to
   * `opscrew/plan.yaml` by {@link PhaseFlowExtras.ready}, after the branch checks passed.
   */
  plan?: DeployPlan;
  /**
   * Runs once the preconditions and branch checks passed, before anything is written or applied
   * (`opscrew dns` saves its plan change here, so a stop leaves the repository as it was).
   */
  ready?: () => Promise<void>;
  /**
   * The snapshot a switch to PostgreSQL's own logins takes (047, {@link switchSnapshot}), run right
   * before the switch's first write: its new passwords, made with the app's environment.
   */
  beforeSwitch?: () => Promise<void>;
  /**
   * Whether the server's address was public before this run (the deployment was served without
   * Cloudflare's proxy). Default: judged from the committed `terraform.tfvars.json`.
   */
  addressWasPublic?: boolean;
  /** {@link RunProvisionOptions.liftConfirmedBy}. */
  liftConfirmedBy?: readonly string[];
  /** Stops the run once no PostgreSQL rebuild in progress is left for it to go on with. */
  afterRebuild?: () => void;
}

/** The PostgreSQL release a rebuild staged and this computer has no finished record of. */
async function stagedPostgres(deps: PhaseDeps, plan: DeployPlan) {
  const local = await pendingPostgresRelease(deps);
  const generations = Object.entries(plan.deployment.postgresDataGenerations ?? {});
  const records =
    generations.length > 0
      ? await readStrict(generatedValuesFile(deps), GeneratedValuesSchema)
      : undefined;
  const unknownGeneration = generations.some(
    ([name, value]) => records?.postgresDataGenerations?.[name] !== value,
  );
  return { generations, pending: local !== undefined || unknownGeneration };
}

/**
 * Said once when a running deployment that was served without Cloudflare's proxy goes behind it:
 * the proxy hides the address from now on, but it may already be known.
 */
export const ADDRESS_MAY_BE_PUBLIC_NOTE =
  "The server's address may already be public: the app was served without Cloudflare's proxy, so earlier DNS records, the runbook or reports in the git history can show it. The proxy hides it from now on, but only a new server gets a fresh, private address (for example `opscrew retarget` to another provider, or `opscrew destroy` and `opscrew provision` again).";

/**
 * True when the committed `terraform.tfvars.json` (the files of the last run) has the domain
 * without Cloudflare's proxy, or no domain (served on the server's address); `false` when the file
 * is missing or unreadable (nothing is known).
 */
async function tfvarsShowPublicAddress(root: string, plan: DeployPlan): Promise<boolean> {
  const values = await committedTfvars(root, plan);
  return values !== undefined && !("proxied" in values && values.proxied === true);
}

/** Whether an apply deletes the app's own server, which may have the program for servers on demand. */
function replacesAppServer(plan: DeployPlan, { changes }: Pick<SavedPlan, "changes">): boolean {
  const provider = createdTarget(plan)?.provider ?? planProvider(plan);
  if (provider === "own" || !isCloudProvider(provider)) return false;
  const type = providerProfile(provider).serverResourceType;
  return changes.some(
    (change) =>
      change.type === type &&
      change.address.startsWith("module.server.") &&
      (change.action === "delete" || change.action === "replace"),
  );
}

/**
 * True when `hash` names a saved host plan (`host-<hash>.json`), local plan (`local-<hash>.json`),
 * object storage order (`object-storage-<hash>.json`), a deletion of servers on demand
 * (`pool-<hash>.json`), a new server's install (`server-install-<hash>.json`) or a plan OpsCrew
 * showed that has no file (`shown-<hash>.json`), each granted by the approval handler.
 */
async function namesHostOrLocalPlan(deps: PhaseDeps, hash: string): Promise<boolean> {
  const name = hash.toLowerCase();
  return (
    (await exists(hostPlanFile(deps.paths, name))) ||
    (await exists(localPlanFile(deps.paths, name))) ||
    (await exists(storageOrderPlanFile(deps.paths, name))) ||
    (await exists(mailDnsPlanFile(deps.paths, name))) ||
    (await exists(poolDeletionFile(deps.paths, name))) ||
    (await exists(serverInstallFile(deps.paths, name))) ||
    (await exists(k8sPlanFile(deps.paths, name))) ||
    exists(shownHashFile(deps.paths, name))
  );
}

/**
 * The saved infrastructure plans the `--approve` hashes name, apart from this run's Cloudflare
 * plans (`cloudflare`, granted by the approval handler). Servers OpsCrew creates have one
 * infrastructure plan, so the main plan is the first other hash that names a saved plan not applied
 * yet; none when every saved plan named was applied (a script that names every hash again plans
 * afresh, which finds nothing to change); else the first other hash given (applying it then fails
 * plainly). A server the user owns and
 * the user's Portainer have more (infrastructure, host or stack plan and, when an earlier setup
 * goes, its removal): the main plan is the hash whose saved plan exists, is not a removal and was
 * not applied yet (a script that names both hashes again after the infrastructure was applied
 * plans afresh, which finds nothing to change); a saved removal plan is kept apart and only ever
 * applied as the removal; the host or stack plan's hash is granted by the approval handler. On
 * every target, the saved plan of the `storage` root (the app's bucket) is kept apart as `storage`,
 * and the `backups` root's (the off-server copies' bucket) as `backups`.
 * A hash that names a saved host plan or local plan is left out, and so are the `uploads` of the
 * load balancer's certificate.
 */
async function savedInfrastructureHashes(
  deps: PhaseDeps,
  options: ProvisionOptions,
  plan: DeployPlan,
  cloudflare: readonly string[] = [],
  uploads: readonly string[] = [],
): Promise<SavedInfrastructureHashes> {
  const found: SavedInfrastructureHashes = {};
  const others: string[] = [];
  const saved = new Map<string, SavedPlan>();
  for (const hash of (options.approveHashes ?? []).filter(
    (hash) => !cloudflare.includes(hash.toLowerCase()) && !uploads.includes(hash.toLowerCase()),
  )) {
    const savedPlan = await findSavedPlan(deps.paths, hash);
    // A credential rotation's saved plan is only ever applied by that rotation.
    if (savedPlan?.planFile.endsWith(ROTATION_PLAN_SUFFIX)) continue;
    // A managed cloud's saved plan (AWS, Azure, Google Cloud) is only ever applied in that cloud's
    // root, never in a server's or a serverless target's.
    if (MANAGED_PLAN_SUFFIXES.some((suffix) => savedPlan?.planFile.endsWith(suffix))) continue;
    if (savedPlan !== undefined) saved.set(hash, savedPlan);
    // A host plan's (a server's or a runner machine's) or the local plan's hash is granted by the
    // approval handler: it never names the infrastructure plan.
    if (savedPlan === undefined && (await namesHostOrLocalPlan(deps, hash))) continue;
    // The `storage` root's saved plan (the app's bucket) is only ever applied as that root's, and
    // once it was applied a run that names it again plans the bucket afresh.
    if (savedPlan?.planFile.endsWith(STORAGE_PLAN_SUFFIX)) {
      if (savedPlan.appliedAt === undefined) found.storage ??= hash;
    } else if (savedPlan?.planFile.endsWith(BACKUPS_PLAN_SUFFIX)) {
      // Likewise the `backups` root's (the off-server copies' bucket).
      if (savedPlan.appliedAt === undefined) found.backups ??= hash;
    } else others.push(hash);
  }
  if (plan.target.provider !== "own" && plan.target.provider !== "portainer") {
    // A Cloudflare plan an earlier run applied may be named too: the saved plan's hash wins. A
    // saved plan already applied (a script that gives every hash again, its servers' host plans
    // too) plans afresh, which finds nothing to change: a real engine refuses a stale plan.
    const unapplied = others.find((hash) => saved.has(hash) && !saved.get(hash)?.appliedAt);
    if (unapplied !== undefined) return { ...found, apply: unapplied };
    if (others.some((hash) => saved.has(hash))) return found;
    // The run before this one stopped at the load balancer's certificate, before any plan was saved:
    // another hash given with it is an earlier Cloudflare plan's, and the infrastructure is planned
    // (and asked for) now.
    if (options.approveHashes?.some((hash) => uploads.includes(hash.toLowerCase()))) return found;
    return others[0] === undefined ? found : { ...found, apply: others[0] };
  }
  const applied = plan.deployment.lastPlanHash?.toLowerCase();
  for (const hash of others) {
    const savedPlan = saved.get(hash);
    if (hash.toLowerCase() === applied || savedPlan === undefined) continue;
    if (savedPlan.planFile.endsWith(REMOVAL_PLAN_SUFFIX)) found.removal ??= hash;
    else found.apply ??= hash;
  }
  return found;
}

/**
 * Provision and DNS share this flow: credentials (and the Cloudflare plan of OpsCrew's shared rules
 * and Zero Trust pieces, read-only: for the plan's Cloudflare zone, and for a zone the record
 * names that the app leaves) → engine, deploy key and state
 * encryption → the Cloudflare plan's approval by its hash, apply and `.opscrew/cloudflare.json` →
 * render (approved write) → plan, policies, approval, apply → record the deployment → wait for the
 * server and pin its host key → deploy secrets → commit, push and pull request.
 *
 * A server the user owns (`target.provider: own`) differs after the credentials: connect and
 * confirm its host key, inspect it read-only and stop on blocking findings before any change; the
 * address reaches the engine only as `TF_VAR_*`; a switch between public and tunnel mode first
 * removes the old records (an apply of its own); after the infrastructure apply the host plan is
 * saved, shown, approved by its hash and applied; then the address is recorded and the deploy
 * secrets (with the tunnel's service token) are stored.
 *
 * The user's Portainer (`target.provider: portainer`) leaves this flow after the repository checks
 * for {@link provisionPortainer}: no server, SSH or deploy key, and its changes in Portainer as a
 * stack plan approved by its hash (`stack-apply`).
 */
async function provisionFlow(
  deps: PhaseDeps,
  optionsArg: ProvisionOptions,
  phase: ProvisionPhase,
  extras: PhaseFlowExtras,
  lastFiles: LastRootFiles,
): Promise<ProvisionResult> {
  const root = deps.paths.root;
  // A native game deployed before 093 records no placement: where its services really ran.
  let plan = await withRanPlacement(
    deps,
    extras.plan ?? (await readArtifact("plan", deps.paths.files.plan)),
  );
  const initialRecovery =
    optionsArg.planOnly === true
      ? optionsArg.recovery
      : await validateFirstKeyDestination(deps.paths, optionsArg.recovery);
  const options: ProvisionOptions = {
    ...optionsArg,
    ...(initialRecovery === undefined ? {} : { recovery: initialRecovery }),
  };
  const services = options.services ?? {};
  const flagsEarly = await commandFlags(root, deps.paths.environment, deps.paths.app);
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew ${phase}${flagsEarly}`, {
    flags: flagsEarly,
  });
  await requireSafeAdminPageTransition(deps, plan, `opscrew ${phase}${flagsEarly}`);
  if (linuxGsmOf(plan) !== undefined) checkGameServerAgent(plan);
  // A live service's move stops the app's containers during its window; a native game has none,
  // so it would go on writing to the old copy (093, D7): neither a placement edited by hand nor a
  // move goes on, before any change.
  if (linuxGsmOf(plan) !== undefined && plan.move !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't move ${plan.move.service} of a LinuxGSM game to another server yet: the game keeps running during a move and would go on using the old copy. Nothing was changed.`,
      {
        hint: `Remove move from ${planFile(plan)} and keep services[].server of ${plan.move.service} as it was, then run \`opscrew design\` and \`opscrew provision\` again. A service that never ran may go on any server.`,
      },
    );
  }
  requireNoNativeMove(plan, plan, "Nothing was changed.");
  // Nor does a move start while the app has copies on other servers (100, decision 11).
  await requireMovable(deps, plan);
  // Nor for an app renamed while servers on demand carry its old name (100, T10021).
  await leftPool(deps, plan);
  /**
   * The plan a connection to a server before the infrastructure apply reaches it by: with
   * `privateSshUntilApply`, over the private network, as with public SSH closed.
   */
  const beforeApply = (p: DeployPlan): DeployPlan =>
    options.privateSshUntilApply === true ? closedPlan(p) : p;
  const command = `opscrew ${phase}`;
  if (plan.target.provider === "localhost") {
    if (phase !== "provision") throw localhostNotSupported(`\`${command}\``);
    return provisionLocalhost(deps, plan, options, extras.beforeSwitch);
  }
  if (plan.target.provider === "kubernetes") {
    if (phase !== "provision") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `\`${command}\` is not used on Kubernetes targets: \`opscrew provision\` manages external DNS/Tunnel and Kubernetes manifests together.`,
        { hint: "Run `opscrew provision` instead." },
      );
    }
    // What a cluster can't have (another Git host among it), before anything is read.
    requireKubernetesSupport(plan);
  }
  // `opscrew dns` stays refused for the server-less targets: provision manages their DNS.
  if (isServerlessProvider(plan.target.provider) && phase !== "provision") {
    throw serverlessDnsByProvision(plan.target.provider, planFile(plan));
  }
  // The check's interval and webhook are the repository's: only opscrew/plan.yaml sets them. The
  // Cloudflare uptime Worker opens no issue, so it needs that webhook (and no hosting account).
  requireCheckSettingsPlace(deps.paths, plan);
  await requireUptimeSettings(deps.paths, plan);
  const requirements = await readRequirements(deps);
  // What its image needs and doesn't have (another Git host, a promotion), before anything is read.
  requireOwnSwarmDeploys(plan);
  const ownServer = plan.target.provider === "own";
  const flags = await commandFlags(root, deps.paths.environment, deps.paths.app);
  /** The command again for this environment. */
  const rerun = `${command}${flags}`;
  // Back from a Swarm to Compose (#623): before anything is read or changed.
  if (ownServer && !isOwnSwarmPlan(plan) && phase === "provision") {
    await requireNoOwnSwarmPin(deps.paths, plan, flags);
  }
  /** What pauses the environment's deploys, once it is read below. */
  let paused: DeployPause | undefined;
  /** Servers on demand that the plan doesn't have any more go (feature 100, T10021). */
  const leftPoolRemoval = (p: DeployPlan): PoolRemovalInput => ({
    plan: p,
    what: "left",
    command: rerun,
    phase,
    paused,
    services,
  });
  // A server another environment's previews are set up on keeps public SSH, which GitHub's
  // machines reach them over: no switch to a Cloudflare Tunnel meanwhile (FR-2228).
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    await requireNoSharedPreviews(
      deps.paths,
      `serving ${deps.paths.environment}'s server through a Cloudflare Tunnel`,
      rerun,
      true,
    );
  }
  // Nor at home (M5): SSH answers only on the home network, and the address changes.
  if (homeMode(plan)) await requireNoSharedPreviews(deps.paths, "serving it at home", rerun, true);
  // Nor a private network on it: a preview's containers would reach what it connects.
  await requireNoNetworkBesidePreviews(deps.paths, plan, rerun);

  // 1–2. Preconditions and credentials. A promoted environment's plan must have its source's
  // build, components and port (FR-1539), and every environment serves hostnames of its own; a
  // recovery copy another computer updated stops the run before any plan or change (FR-1417).
  await requireSharedParts(deps.paths, plan);
  await requireOwnHostnames(deps.paths, plan);
  requireOwnCopy(deps.paths, await readRepositoryCopy(deps.paths), await readRecord(deps.paths));
  const git = await requireGitRepo(deps);
  // A plan for another Git host than origin's (#594); a mail server is deployed from none.
  if (plan.mailServer === undefined) {
    await requireOriginsPlatform(deps, plan);
    // A native game's start script that the server couldn't run stops the run before any change.
    await readStartScript(deps, plan);
    for (const warning of [
      await requirePromotes(deps.paths, plan, "Nothing was changed."),
      await requireRootPipeline(
        deps.paths,
        { provider: plan.cicd.provider, deployed: hasDeployment(plan) },
        "Nothing was changed.",
      ),
    ]) {
      if (warning !== undefined) deps.reporter.warn(warning);
    }
    const source = await sharedPartsSource(deps.paths, plan);
    if (source !== undefined) {
      await requireSourceOnHost(deps.paths, source, plan.cicd.provider, "Nothing was changed.");
    }
  }
  // A run that commits stops off the environment's branch before it reaches anything.
  if (!options.planOnly || (options.approveHashes ?? []).length > 0) {
    await requireDeployCheckout(git, plan, phase);
  }
  // The user's own Docker Swarm (ADR 0045): pull-request preview environments install the
  // SHA-256 verified preview recipe and forced-command SSH key; regular environments deploy the
  // app stack over SSH.
  if (isOwnSwarmPlan(plan)) {
    await requireDockerfile(deps, git, plan);
    if (plan.environment?.previews !== undefined) {
      return provisionOwnSwarmPreviews(deps, plan, options, { git, phase });
    }
    const noCheck = checkLeftOut(plan);
    if (noCheck !== undefined) deps.reporter.warn(noCheck);
    await warnUnavailableServerAgent(deps, plan, git, services);
    const input = { plan, git, options, phase, requirements };
    return provisionOwnSwarm(
      deps,
      plan,
      options,
      await ownSwarmRepository(deps, input),
      requirements,
    );
  }
  // What the plan has on and OpsCrew does only for a repository on GitHub.
  const checkOff = checkLeftOut(plan);
  for (const warning of [
    ...gitHubOnlySettingWarnings(plan),
    ...(checkOff === undefined ? [] : [checkOff]),
  ]) {
    deps.reporter.warn(warning);
  }
  // The Cloudflare uptime Worker's plan, read-only now: its findings stop the run before anything
  // changes, its hash is told apart from the infrastructure's `--approve` hashes, and it is applied
  // at the check's step.
  const uptime = await planProvisionUptime(deps, {
    plan,
    github: () => repositoryOf(deps, plan),
    services,
    command: rerun,
    ask: options.planOnly !== true,
  });
  const uptimeHashes = uptime === undefined ? [] : [uptime.plan.hash];
  // A server-less site needs no Dockerfile, server or deploy key.
  if (isServerlessProvider(plan.target.provider)) {
    await warnUnavailableServerAgent(deps, plan, git, services);
    const saved = await savedInfrastructureHashes(deps, options, plan, uptimeHashes);
    const input = { plan, requirements, git, saved, uptime };
    return plan.target.provider === "cloudflare-workers"
      ? provisionCloudflareWorkers(deps, options, input)
      : provisionGithubPages(deps, options, input);
  }
  // A hosting account (ADR 0030): no Dockerfile, server or deploy key; its changes are hosting
  // plans approved by their hash (`hosting-apply`), and provision manages its DNS record too.
  if (isHostingTarget(plan.target)) {
    if (phase !== "provision") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "`opscrew dns` does not change the DNS record of an app on a hosting account: `opscrew provision` manages it with the app.",
        {
          hint: `To move the app to another hostname, answer \`opscrew interview\` again, run \`opscrew design\`, then \`opscrew provision\`.`,
        },
      );
    }
    await warnUnavailableServerAgent(deps, plan, git, services);
    return provisionHosting(deps, options, { plan, requirements, git });
  }
  // The user's Kubernetes cluster (ADR 0046): the namespace's resources through its API, no server.
  if (plan.target.provider === "kubernetes") {
    await requireDockerfile(deps, git, plan);
    return provisionKubernetesApp(deps, options, { plan, requirements, git, uptime });
  }
  // A mail server (feature 103): mailcow's own installer sets it up, with no image, workflow,
  // deploy secrets or pull request.
  if (plan.mailServer !== undefined) {
    await warnUnavailableServerAgent(deps, plan, git, services);
    return provisionMailServer(deps, options, {
      plan,
      mail: plan.mailServer,
      requirements,
      git,
      phase,
      lastFiles,
      command: rerun,
      saved: await savedInfrastructureHashes(deps, options, plan, uptimeHashes),
      refreshAddress: (engine, dir, env) => refreshServerAddress(deps, engine, dir, env),
      repair: (outputs, sshPublicKey) =>
        appServerRepair(deps, plan, {
          phase,
          outputs,
          services,
          firstBoot: { sshPublicKey, checkKeyLine: undefined },
          command: rerun,
        }),
    });
  }
  if (linuxGsmOf(plan) === undefined) await requireDockerfile(deps, git, plan);
  // A game in Docker that LinuxGSM would start with a public password.
  if (phase === "provision") {
    for (const note of await dockerFirstPasswordNotes(deps, plan)) deps.reporter.warn(note);
  }
  if (plan.target.provider === "portainer") {
    if (plan.dns.provider === "dnssrv") {
      // Its records would need the Portainer host's public address, which OpsCrew doesn't record.
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "OpsCrew Managed DNS (dns.provider: dnssrv) doesn't write records for an app in your Portainer yet, so nothing would point the domain at it. Nothing was changed.",
        {
          hint: 'Set dns.provider in opscrew/plan.yaml to "cloudflare" (or "none" and create the records yourself), then run `opscrew provision` again.',
        },
      );
    }
    // The user's Portainer: no server, SSH or deploy key; stacks through Portainer's API.
    const saved = await savedInfrastructureHashes(deps, options, plan, uptimeHashes);
    const input = { plan, requirements, git, phase, saved, extras, uptime };
    // Previews on a Docker Swarm there (113): a gate starts them, and the app has no stack.
    return hasPreviewGate(plan)
      ? provisionPortainerSwarmPreviews(deps, options, input)
      : provisionPortainer(deps, options, input);
  }
  // A live service placed on another server moves only as design plans it, with its data.
  requireDesignedPlacement(plan, command);
  // An extra own server is taken off only while public SSH reaches it.
  await requirePublicSshForRemoval(deps, plan, command);
  // A preview environment (ADR 0026): its env templates, and its own values from `.env.<env>`,
  // which git must ignore and which must hold every value the app needs, before any change.
  const previews = plan.environment?.previews !== undefined;
  /** The command again for this environment, as the preview steps name it. */
  const again = previews ? rerun : command;
  if (previews) await requireIgnoredValues(deps, again);
  const previewEnv = previews ? await previewEnvironment(deps, plan) : undefined;
  if (previewEnv !== undefined) requirePreviewValues(deps, previewEnv, again);
  // Previews on another environment's server (spec.md US9): no server, base or edge switch of
  // their own; that server is reached through its environment's login (`prepareSharedServer`).
  const sharedHost = plan.environment?.previews?.server?.environment;
  const profile = providerProfile(planProvider(plan));
  // The providers of the extra servers OpsCrew creates, besides the app server's.
  const extraProviders = extraCloudProviders(plan, profile.id);
  const others = extraProviders.map((provider) => `${providerProfile(provider).displayName}, `);
  const cicdPlatform = gitPlatformByCicdProvider(plan.cicd.provider);
  const platformName = cicdPlatform.displayName;
  deps.reporter.step(
    sharedHost !== undefined
      ? `Checking the login to ${sharedHost}'s server, Cloudflare and ${platformName} access`
      : ownServer
        ? `Checking the login to your server, ${others.join("")}Cloudflare and ${platformName} access`
        : `Checking your ${profile.displayName}, ${others.join("")}Cloudflare and ${platformName} access`,
  );
  if (sharedHost === undefined) await checkProvider(deps, profile.id, services, plan);
  for (const provider of extraProviders) {
    const check = services.providers?.[provider];
    await checkProvider(deps, provider, check !== undefined ? { provider: check } : {});
  }
  // A server of this app's that no state on this computer knows: before any key is made (#663).
  await requireNoEarlierSetup(deps, { plan, services, command: rerun });
  // A deployed server never moves to a type with a smaller disk: the provider refuses only after
  // switching it off (research R5, S1). The same holds for the server OpsCrew created for an own
  // target, sized from its creator's catalogue as design reads it.
  const catalogFor = async (provider: CloudProvider, location?: string) =>
    location === undefined
      ? vpsConnector(provider, deps).catalog()
      : (await resolveCatalog(deps, provider, location)).catalog;
  const diskWarnings = await requireNoSmallerDisk({ root, plan, catalogFor, command });
  // What the files say of the servers until this run writes them, for the look at its plan.
  const sizesBefore = await tfvarsText(root, plan);
  for (const warning of diskWarnings) deps.reporter.warn(warning);
  // Nor, while apps from other repositories share the server OpsCrew created, a replace, another
  // set of addresses on the web ports or a new private network; a resize keeps room for them
  // (FR-3012, FR-3013). Before anything is written, so a refused `--plan-only` leaves no files.
  // The looks at the server read it once: nothing changes there between them.
  const lookOnce = { ...services, otherApps: inspectOnce(services.otherApps) };
  const serverChanges = await appServerChanges(deps, plan, options);
  const restarts = await requireRoomForOtherApps(deps, plan, {
    changes: serverChanges,
    reach: beforeApply(plan),
    again: rerun,
    options,
    services: lookOnce,
  }).catch((error: unknown) => {
    if (serverChanges.byFiles !== true || !(error instanceof OpsCrewError)) throw error;
    const hint = [error.hint, onlyPlannedText(plan)].filter((text) => text !== undefined).join(" ");
    throw new OpsCrewError(error.code, error.message, { hint, cause: error });
  });
  for (const line of restarts) deps.reporter.warn(line);
  const portsUnseen =
    sharedHost === undefined &&
    (await requireSharedPortsListed(deps, plan, {
      reach: beforeApply(plan),
      again: rerun,
      options,
      services: lookOnce,
    }));
  // Managed cloud load balancers are not yet supported on servers shared by multiple apps (030):
  // their private-network CIDRs and :18090 bindings assume dedicated web servers for this app.
  if (usesManagedLoadBalancer(plan) && sharedHost !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Managed cloud load balancers are not supported on a server shared with another OpsCrew app.",
      {
        hint: "Use dedicated servers for an app with a managed load balancer, or keep `scaling.loadBalancer.kind: edge`.",
      },
    );
  }
  // A server the user owns, or the one a second app shares: connected and inspected (read-only)
  // now, so its memory holds this app beside the other OpsCrew apps there before anything is
  // planned (FR-3024); the preparation below goes on from this inspection.
  // A server OpsCrew creates (ADR 0029, D15) has no login until its first apply created it and it
  // answered SSH: until then it is planned first and handed to the own-server flow after the apply.
  // It is handed off until the state holds it, the recorded login is its own and, at home, SSH's
  // sources are known, so a run that stopped before that goes on from the hand-off.
  const createdState =
    ownServer && sharedHost === undefined && createdTarget(plan) !== undefined
      ? await infrastructureOutputs(deps, plan, {
          ...(services.engine !== undefined ? { engine: services.engine } : {}),
          ...(options.engine !== undefined ? { preference: options.engine } : {}),
        })
      : undefined;
  // A DHCP lease may have changed since: the address is the one the creator reports now, so a
  // server at a new address is handed off there instead of connected to at the old one.
  const createdNow =
    createdState === undefined
      ? undefined
      : await withCurrentAddress(deps, {
          plan,
          outputs: createdState,
          ...(services.provider?.servers !== undefined
            ? { servers: services.provider.servers }
            : {}),
        });
  const creating =
    ownServer &&
    sharedHost === undefined &&
    createdTarget(plan) !== undefined &&
    createdHandOffPending(plan, createdNow, await readOwnServerRecord(deps.paths));
  const early =
    ownServer && sharedHost === undefined && !creating
      ? await connectForProvision(deps, {
          plan,
          hostKey: options.hostKey,
          services,
          phase,
        }).catch((error: unknown) =>
          options.planOnly === true
            ? Promise.reject(error)
            : deletePoolOfLostServer(deps, leftPoolRemoval(plan), error),
        )
      : undefined;
  // A preview environment on the user's own server is refused first when the server holds another
  // app: previews need a server with nothing else on it.
  if (previews && early !== undefined) requireServerForPreviews(early.facts, plan.app.name, again);
  if (ownServer && phase === "provision" && early !== undefined) {
    requireNoOwnSwarmStackOnHost(plan, early.facts, flags);
  }
  const cloudflare = await setupCloudflare(deps, plan, services);
  const thirdPartyEdge = await setupThirdPartyEdge(deps, plan, services);
  // Previews below the app's zone (FR-2231): the zone checked again, read-only, before any plan.
  const belowZone = appZoneDomain(plan);
  if (belowZone !== undefined && cloudflare !== undefined) {
    await requireAppZonePreviews(deps.paths, sharedCloudflareClient(deps, services), {
      zoneId: cloudflare.zoneId,
      zone: cloudflare.zoneName,
      domain: belowZone,
      again,
    });
  }
  // The user's registry login (Azure Pipelines needs it, Forgejo and Gitea may take a token), read
  // before any change; `--plan-only`, which changes nothing, only warns when it is missing.
  const refusable = onlyPlans(options);
  // Without a pipeline the image is built and kept on the app's server: no registry is signed in to.
  const released = releasedByUser(plan);
  const registryLogin = released ? {} : registryLoginSecrets(deps, plan, { planOnly: refusable });
  const gitPlatform = onGitHub(plan.cicd)
    ? undefined
    : await setupGitPlatform(deps, plan, {
        ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
        mayRefuse: refusable,
      });
  if (gitPlatform !== undefined) {
    await requireDashboardPart(root, plan);
    if (!released) await checkOwnRunner(deps, gitPlatform, plan);
  }
  const github: GitHubSetup | undefined =
    gitPlatform === undefined ? await setupGitHub(deps, git, services) : undefined;
  await requireServerSecrets(deps, gitPlatform ?? (github as GitHubSetup), plan);
  await requireKeyOffGitHost(deps, plan, options.recovery, github !== undefined);
  // From the app's server back to the Git host (122): every secret goes there before anything else ends.
  const secretsGoBack = await movingBack(deps, plan);
  if (secretsGoBack && options.secrets === false && !refusable) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The plan keeps the deploy secrets at the Git host again, where the deploys need them from the next pull request on, and this command stores none. Nothing was changed.",
      { hint: "Run `opscrew provision` for this environment first, then the command again." },
    );
  }
  const repoCoords =
    gitPlatform !== undefined
      ? {
          owner: gitPlatform.remote.owner,
          repo: gitPlatform.remote.repo,
          defaultBranch: gitPlatform.defaultBranch,
          fullPath: gitPlatform.remote.fullPath,
        }
      : {
          owner: (github as GitHubSetup).owner,
          repo: (github as GitHubSetup).repo,
          defaultBranch: (github as GitHubSetup).defaultBranch,
          fullPath: `${(github as GitHubSetup).owner}/${(github as GitHubSetup).repo}`,
        };
  // New values, or older ones than the app has, stop here: before anything is asked (#580). Each
  // preview makes its own.
  if (options.secrets !== false && !previews) {
    const look = {
      again: rerun,
      planOnly: options.planOnly,
      mayRefuse: refusable,
      there: () =>
        appSetUp(plan, { facts: early?.facts, github, gitPlatform, mayRefuse: refusable }),
    };
    // Once the app's server has its secrets, its set says how new they are; until then the Git host's.
    const onServer =
      (secretsOnServer(plan) || secretsGoBack) &&
      (await requireNewestStore(deps, plan, {
        again: rerun,
        planOnly: options.planOnly,
        services,
        mayMiss: true,
      }));
    const at = secretsOnServer(plan) && !onServer ? await atGitHost(deps, plan) : plan;
    if (secretsGoBack && onServer) {
      // What the Git host has is from before the move to the server, or from this run's first try.
    } else if (github !== undefined) await requireNewestValues(deps, at, github, look);
    else if (!onServer) {
      const host = gitPlatform?.platform.displayName ?? "your Git host";
      await requireKnownValues(deps, at, { ...look, host });
    }
  }
  // OpsCrew's agent for the dashboard (ADR 0036): on with its token and URL, by their names only;
  // its 96 MB count in the memory check, on the user's server and on one OpsCrew creates alone.
  const agentSource = github ?? gitPlatform;
  const agent = await serverAgentOf(deps, plan, agentSource);
  reportServerAgent(deps, agent);
  if (agentSource !== undefined) await requireOwnGameAgentToken(deps, plan, agentSource);
  await requireAgentValues(deps, plan, SERVER_AGENT, async () => agent.committed);
  await requireAgentValues(
    deps,
    plan,
    GAME_AGENT,
    async () =>
      agentSource !== undefined &&
      (await agentTokenPlaces(agentSource, plan, gameAgentSecret(plan))).length > 0,
  );
  if (agentSource !== undefined) await requireAgentsAtHost(deps, plan, agentSource, agent);
  // A deploy secret another app keeps a value of its own in stops here where the names say it
  // (#642), also a run without secrets; once a server is there, only what the values show does.
  const secretHost = gitPlatform?.remote.fullPath ?? (github as GitHubSetup);
  await requireOwnSecretNames(deps, secretHost, plan);
  if (early !== undefined) requireServerFit(deps, plan, early, rerun, agent.serverAgent === "on");
  else if (agent.serverAgent === "on" && sharedHost === undefined) {
    await requireCloudServerFit(deps, plan, rerun);
  }
  // A rollback pins the environment (ADR 0023): a move's deploy and window need its deploys, and
  // what this run merges deploys only once the pin ends. Only a move needs the variable read; the
  // note doesn't ask a token for a new permission.
  paused =
    github === undefined
      ? undefined
      : plan.move !== undefined
        ? await deployPauseOf(github, plan)
        : await readableDeployPause(github, plan);
  await checkOffPipeline(deps, plan, { pause: paused, services });
  const pinned = paused?.reason === "rollback" ? paused : undefined;
  if (pinned !== undefined && plan.move !== undefined) {
    const resume = `opscrew rollback${await commandFlags(deps.paths.root, plan.environment?.name ?? "prod", plan.app.key)} --resume`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pinned.since}: ${pinnedText(pinned)}, and ${plan.move.service}'s move needs the app's deploys. Nothing was changed.`,
      { hint: `Run \`${resume}\` first, then \`${command}\` again.` },
    );
  }
  // A database's promotion pauses the deploys until its rewritten plan is published (057 plan
  // 19.): a plan that doesn't record it (a promotion that stopped part way, or another computer's
  // checkout from before it) would point the app back at the old primary.
  if (paused?.reason === "promote" && !promotionRecorded(plan.deployment.replicas, paused.since)) {
    throw promotionNotRecorded(plan, paused, {
      rerun,
      flags,
      defaultBranch: repoCoords.defaultBranch,
    });
  }
  // A credential rotation's pause holds the deploys until it ends; a move's window would end it.
  if (paused?.reason === "rotation" && plan.move !== undefined) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw await rotationPauseRefusal(deps, {
      plan,
      environment: checkEnvironmentKey(plan),
      pause: paused,
      flags,
      why: `and ${plan.move.service}'s move needs the app's deploys. Nothing was changed.`,
      command,
    });
  }
  // Nor can servers on demand that left the plan go while a rotation needs their copies' settings: said
  // now, not after half of the run.
  if (options.planOnly !== true) await requireNoRotationNeedsPool(deps, leftPoolRemoval(plan));
  // Those of the plan need a credential of their own, which reaches nothing else (100, T10008): asked
  // for before anything is changed. `--plan-only` asks in a step of its own.
  const pool =
    options.planOnly === true
      ? undefined
      : await preparePool(deps, {
          plan,
          command,
          remote: () => deployShell(deps, plan, services),
          pool: services.serverPool,
        });
  // The app's bucket at a provider: R2 needs the plan's Cloudflare account, and a bucket at a cloud
  // provider is created with the user's key, so it is needed now (R2's comes after its bucket; a
  // bucket in a storage OpsCrew orders has the key the provider made with it, read at 4b).
  requireR2Cloudflare(plan, cloudflare);
  const bucket = providerBucket(plan);
  let storageKey =
    bucket !== undefined &&
    bucket.provider !== "r2" &&
    orderedStorageAt(bucket.provider) === undefined
      ? await requireStorageKey(deps, plan, services, {
          command,
          ...(options.rotateStorageKey === true ? { rotate: true } : {}),
        })
      : undefined;
  // The off-server copies' bucket likewise (024 plan.md 7.), with a key of its own, and the age
  // key the copies are encrypted to, or what makes it, before any change (D16).
  const offsite = snapshotOffsiteOf(plan);
  const { key: offsiteKey, recovery } = await offsitePreflight(deps, plan, services, {
    command,
    planOnly: options.planOnly,
    recovery: options.recovery,
    ...(options.rotateStorageKey === true ? { rotate: true } : {}),
  });
  // Off GitHub, a run that has to make the recovery copy's first key can keep it and the copy, or
  // stops here: what it creates would be lost with its runner.
  const firstKey =
    gitPlatform === undefined
      ? undefined
      : await prepareFirstRecoveryKey(deps, {
          git,
          setup: gitPlatform,
          plan,
          push: options.push !== false,
          recovery,
          planOnly: options.planOnly === true && (options.approveHashes ?? []).length === 0,
          phase,
        });
  // The app's own additions to its site, checked before any change (FR-1443) against the site
  // this run means to deploy.
  const cloudflareIntended = originTlsHostnames(plan);
  const intended = cloudflareIntended.length > 0 ? cloudflareIntended : originMtlsHostnames(plan);
  await checkAdditions(
    deps,
    plan,
    await deploymentRenderContext(deps, {
      plan,
      builderBranch: await builderBranch(deps.paths, plan),
      requirements,
      github: repoCoords,
      deployPublicKey: "",
      cloudflare,
      edge: {
        ...(intended.length > 0 ? { originTls: { hostnames: intended } } : {}),
        ...(await additionsContext(deps.paths.root, plan)),
      },
    }),
    services,
  );
  // What the server runs now (read-only, over SSH as deploy): its proxy, and the app's origin
  // certificate and client-certificate requirement, which the origin TLS clean-up waits for. A
  // preview environment's origin certificate covers its zone's names, with no client certificate.
  // On another environment's server it is read through that environment's login (`previewShell`).
  const served =
    sharedHost === undefined
      ? await readServerEdge(deps, beforeApply(plan), services)
      : await readEdgeOver(deps, await previewShell(deps, plan, services), plan.app.name);
  const tls =
    cloudflare === undefined
      ? undefined
      : await planOriginTls(deps, {
          plan,
          record: await readCloudflareRecord(deps.paths).then((r) =>
            r?.zoneId === cloudflare.zoneId ? r : undefined,
          ),
          served: served?.served,
        });
  // A hostname leaving Cloudflare's proxy keeps its DNS record proxied for this run, while the
  // deploy gives the origin a public certificate (research R3); plan.yaml keeps the user's choice.
  const userProxied = plan.dns.proxied;
  const persisted = (p: DeployPlan): DeployPlan => ({
    ...p,
    dns: { ...p.dns, proxied: userProxied },
  });
  if (tls?.holdsProxy) plan = { ...plan, dns: { ...plan.dns, proxied: true } };
  // OpsCrew's shared Cloudflare change (also the removal of this app's hostnames from a zone it
  // no longer uses), with the app's origin TLS and the zone's minimum TLS, planned read-only now
  // (it stops on its findings) and applied before the infrastructure plan. A preview
  // environment's renewed certificate needs no deploy: its host plan below installs it.
  const shared = await planSharedCloudflare(deps, {
    services,
    plan,
    cloudflare,
    command,
    tls: { ...(tls !== undefined ? { tls: tls.desired } : {}), minTls: true },
    ...(tls !== undefined
      ? {
          notes: originTlsNotes(
            tls,
            previews
              ? undefined
              : followsBranch(plan)
                ? {
                    workflow: posix.basename(plan.cicd.workflowPath),
                    branch: workflowBranch(plan, repoCoords.defaultBranch),
                  }
                : { promoted: deps.paths.environment },
          ),
        }
      : {}),
  });
  if (tls !== undefined && shared?.main !== undefined) {
    await keepCertificateRequest(deps, tls, shared.main.plan);
  }
  if (previews) requirePreviewCertificate(plan, shared?.main?.plan, again);
  // Before anything is applied: an edited pipeline this run can't leave as it is (issue #749).
  const replaces = await requireRunnablePipeline(deps, plan, {
    command: `opscrew provision${flags}`,
    originTls:
      (await recordedEdge(deps, persisted(plan))).edge.originTls !== undefined ||
      (shared?.main !== undefined && bringsOriginTls(shared.main.plan, [])),
  });
  // A server OpsCrew creates holds only this app, so a proxy switch there is planned and said.
  const edgeNotes: string[] = [];
  // An app without a website brings no proxy: another app's may run there (108).
  const switchNote = ownServer || !servesWeb(plan) ? undefined : edgeSwitch(plan, served, []);
  // Except while another environment's previews run there too (FR-2230).
  if (switchNote !== undefined) {
    await requireNoProxySwitch(deps, rerun);
    edgeNotes.push(switchNote);
  }
  // The certificate the server serves to a third-party edge (#599, #607), before anything is created.
  const edgeZone =
    thirdPartyEdge?.dnsZoneId === undefined || thirdPartyEdge.dnsZoneName === undefined
      ? undefined
      : { id: thirdPartyEdge.dnsZoneId, name: thirdPartyEdge.dnsZoneName };
  if (!previews) await preflightOriginCertificate(deps, plan, edgeZone, services, rerun);
  // OpsCrew Managed DNS (#187): what can stop its records is checked before anything is created
  // (read-only), and with the server's address known, its records plan is computed, so its hash is
  // never taken for the infrastructure plan's among `--approve` hashes.
  const dnssrv =
    plan.dns.provider === "dnssrv" ? (services.dnssrv ?? createDnssrvClient(deps)) : undefined;
  const dnssrvHashes: string[] = [];
  // Where the app's names pointed before this run, which changes what this computer notes of it.
  const pointedAt = await notedTargets(deps.paths, plan);
  if (dnssrv !== undefined) {
    await preflightDnssrv(deps, { client: dnssrv, plan });
    const known = (await readServerAddresses(deps.paths)).deployment;
    const edge = await readDnssrvEdge(deps.paths, plan);
    // An edge not on record yet: the names may go to the server first, before the one it replaces.
    if (known !== undefined) {
      const target = edge === undefined ? withoutEdge(plan) : plan;
      // The state may tell later that a `www.` is the app's (`pointedAt`), and that is another hash.
      for (const ours of [pointedAt, "any"] as const) {
        const found = await dnssrvRecordsPlan(
          ...([dnssrv, target, known, undefined, undefined, edge, ours] as const),
        );
        dnssrvHashes.push(found.plan.planHash);
      }
    }
  }
  // The names an edit of the plan leaves at an edge: their records go before the infrastructure.
  const managedDns = () => services.dnssrv ?? createDnssrvClient(deps);
  let left =
    (await leftAtEdge(deps, { plan, client: managedDns })) ??
    (await leftAtServer(deps, { plan, client: managedDns }));
  let leftSaid = false;
  /** Deletes those records, or shows the plan for it; undefined with nothing left. */
  const settleLeft = async (planOnly: boolean, unchanged: (left: LeftAtEdge) => string) => {
    if (left === undefined) return undefined;
    if (left.unseen === true && !leftSaid) deps.reporter.warn(leftNote(left));
    leftSaid = true;
    const outcome = await removeLeftAtEdge(deps, left, {
      ...{ plan, client: managedDns(), command: rerun, phase, planOnly },
      unchanged: unchanged(left),
    });
    if (!planOnly) left = undefined;
    return outcome;
  };
  // Likewise the deletion of a certificate the app's load balancer used, and the upload of its own.
  const recordedLb = plan.deployment.loadBalancer;
  const certificateHash =
    recordedLb === undefined ? undefined : loadBalancerCertificateDeletionHash(plan, recordedLb);
  const uploadHashes =
    ownServer || previews ? [] : await loadBalancerCertificateUploadHashes(deps, plan);
  // The saved infrastructure plans the `--approve` hashes name (applied instead of planning again).
  const saved = await savedInfrastructureHashes(
    deps,
    options,
    plan,
    [
      ...cloudflarePlanHashes(shared),
      ...uptimeHashes,
      ...dnssrvHashes,
      ...(left?.planHash === undefined ? [] : [left.planHash]),
      ...(certificateHash === undefined ? [] : [certificateHash]),
    ],
    uploadHashes,
  );
  const approveHash = saved.apply;
  const approvedPlan =
    approveHash === undefined ? undefined : await findSavedPlan(deps.paths, approveHash);
  if (approvedPlan !== undefined) {
    const { edgeRanges } = thirdPartyEdge ?? {};
    await requireSavedWebPorts(deps, {
      saved: approvedPlan,
      plan,
      cloudflare,
      edgeRanges,
      command,
    });
  }
  // `--plan-only` commits nothing.
  const commits = !(options.planOnly && approveHash === undefined);
  // On another environment's server: that server, checked and inspected the same way.
  const sharedRun =
    sharedHost === undefined
      ? undefined
      : await prepareSharedServer(deps, plan, { services, phase, again });
  // Where the deploy secrets live, before anything is rendered (a plan-only run asks GitHub
  // nothing); a preview environment is refused here while a pull request could read another
  // environment's deploy secrets.
  const placed =
    github !== undefined
      ? await placeDeploySecrets(deps, github, plan, {
          command,
          phase,
          planOnly: !commits,
        })
      : { plan, branchRules: undefined, readable: [] as string[] };
  if (placed.plan !== plan) {
    await requireOwnSecretNames(
      deps,
      secretHost,
      placed.plan,
      "No server and no deploy secret was changed.",
    );
  }
  plan = placed.plan;
  const deployBranch =
    github !== undefined
      ? await deployBranchFor(deps, {
          git,
          github,
          plan,
          phase,
          commits,
          push: options.push !== false,
        })
      : undefined;
  if (deployBranch !== undefined && !replaces && !released) {
    await requireRunnableBranch(deps, plan, {
      command: `opscrew provision${flags}`,
      git,
      branch: deployBranch.branch,
    });
  }
  await extras.ready?.();
  const hadDeployment = hasDeployment(plan);
  // The note's advice (a new server for a fresh address) is for servers OpsCrew creates.
  const addressWasPublic =
    !ownServer && (extras.addressWasPublic ?? (await tfvarsShowPublicAddress(root, plan)));
  if (addressWasPublic && hadDeployment && hidesServerAddress(plan)) {
    deps.reporter.warn(ADDRESS_MAY_BE_PUBLIC_NOTE);
  }
  const learned = withLearnedZone(deps, plan, cloudflare, command);
  // An edge's certificates that went with it are asked for again once its names point at it (#599).
  const edgeBefore = previews ? undefined : await deployedEdge(deps, learned.plan);
  plan = withServedEdgeNames(learned.plan, edgeBefore);
  const leftEdge = leavesEdgeNote(plan, edgeBefore);
  if (leftEdge !== undefined) edgeNotes.push(leftEdge);

  // 3. Engine, state encryption, deploy key
  // Ensure local origin mTLS keypair exists and is registered with deps.redactor BEFORE any
  // OpenTofu/Terraform invocation so no refreshed state or plan output can ever leak ssl_client_key.
  if (usesOriginMtls(plan) && !tunnelMode(plan)) {
    await ensureLocalOriginMtlsValues(deps, plan);
  }
  const { engine, env: engineEnv, creator } = await provisionEngine(deps, plan, options);
  if (thirdPartyEdge !== undefined) {
    engineEnv[thirdPartyEdge.envVar] = thirdPartyEdge.apiKey;
    if (thirdPartyEdge.dnsProvider !== undefined) {
      engineEnv[thirdPartyEdge.dnsProvider.envVar] = thirdPartyEdge.dnsProvider.apiKey;
    }
  }
  const deployKey = await ensureDeployKey(deps.paths, deps.redactor);
  if (deployKey.created) deps.reporter.info("Created a dedicated SSH deploy key for this project.");
  // A preview environment's deploy key stays here; GitHub gets only its preview key.
  const previewKey = previews ? await ensurePreviewKey(deps.paths, deps.redactor) : undefined;
  if (previewKey?.created) {
    deps.reporter.info(
      "Created the preview key, which the preview server lets run only its preview command; it is the only key of that server GitHub gets.",
    );
  }
  // The scheduled check's key (the repository's), where the check reads the disk over SSH.
  const repository = repoCoords.fullPath;
  const checkKey = await environmentCheckKey(deps, plan);
  if (checkKey?.created) {
    deps.reporter.info(
      "Created the scheduled check's key, which servers let run only OpsCrew's read-only command for the disk and the scheduled snapshots' results.",
    );
  }
  const dir = join(root, plan.infra.dir);
  const approvals: PlanApproval[] = [];

  // 3a. The plan's servers the provider has and the state lost (a create that stopped halfway):
  // taken over in the plan, never bought again (FR-2607). A saved plan holds its imports already.
  const lost =
    approveHash === undefined
      ? await lostServers(deps, { plan, engine, env: engineEnv, services, command })
      : NOTHING_LOST;
  for (const note of lost.notes) deps.reporter.warn(note);

  // 3b. A server the user owns: connect and confirm its host key, inspect it (read-only) and stop
  // on blocking findings before anything changes; its address reaches the engine only as TF_VAR_*.
  let ownRun: OwnServerRun | undefined;
  let ownRender: OwnRenderInput | undefined;
  /** The host plan applied before a mode switch's removal deleted the tunnel. */
  let earlyHost: HostChangeResult | undefined;
  // With `--plan-only`, leaving home: its host plan and its records' deletion, for the command.
  let leavingHome: LeavingHome | undefined;
  /** A server OpsCrew creates with the server's runner: the repository, checked before any change. */
  let runnerRepository: RunnerRepository | undefined;
  /** Why that server couldn't be read, when it may be gone: only a plan that makes it again goes on. */
  let runnerUnread: { error: unknown } | undefined;
  // The extra servers the user owns, before anything is applied: connected (their host keys pinned
  // at design), inspected read-only, and stopped on blocking findings, as the app's server is.
  const extraOwn: ExtraOwnServerRun[] = [];
  for (const server of plan.servers ?? []) {
    if (server.target.provider !== "own") continue;
    extraOwn.push(
      await prepareExtraOwnServer(deps, {
        plan,
        name: server.name,
        services,
        deployPublicKey: deployKey.publicKeyOpenSsh,
        deployKeyFile: deployKey.privateKeyFile,
        ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
        phase,
        command,
        placesServices: phase === "provision",
      }),
    );
  }
  if (sharedRun !== undefined) {
    // Its address reaches the engine only as TF_VAR_*, read from the host environment; the
    // preview workflow connects on the host's login port.
    await ownEngineEnv(deps, { target: ownTarget(plan), address: sharedRun.address }, engineEnv);
    ownRender = { sshPort: sharedRun.reach.sshPort };
  } else if (creating) {
    // Not set up yet: its root's variables come from the interview's answers, and no server of the
    // app's may be there that the state doesn't know (a read only). A server the user ordered is
    // listed first, read only: it must be there and free for this app, and its addresses are read.
    if (adoptedTarget(plan) !== undefined) {
      await requireAdoptableServer(deps, {
        plan,
        outputs: createdState,
        adoption: services.provider?.adoption,
        approving: approveHash !== undefined,
        command: rerun,
      });
    }
    // The new server's runner has no key yet, and its host plan comes only once the server runs.
    if (plan.environment?.runner === "server") {
      await requireKeyOpensFile(deps, plan, options.planOnly === true ? undefined : services);
    }
    await resolveEarlierOrder(deps, { plan, outputs: createdState, services });
    await ownEngineEnv(
      deps,
      { target: ownTarget(plan) },
      engineEnv,
      createdState === undefined ? undefined : async () => createdState,
    );
    ownRender = { sshPort: 22 };
    await requireNoUnknownServer(deps, {
      plan,
      outputs: createdState,
      ...(services.provider?.servers !== undefined ? { servers: services.provider.servers } : {}),
      command,
    });
  } else if (ownServer) {
    ownRun = await prepareOwnServer(deps, {
      plan,
      options,
      services,
      deployPublicKey: deployKey.publicKeyOpenSsh,
      deployKeyFile: deployKey.privateKeyFile,
      phase,
      command,
      placesServices: phase === "provision",
      keepsRunner: released,
      ...(early !== undefined ? { inspected: early } : {}),
      ...(cloudflare !== undefined ? { cloudflare } : {}),
    });
    // Never beside previews it doesn't host by its own choice: pull requests' code runs there.
    await requireNoForeignPreviews(deps.paths, plan, ownRun.facts, rerun);
    // The server's proxy, which every OpsCrew app on it shares: another one is refused while other
    // apps are there, and planned with its interruption while this app is alone (FR-1440, FR-1444).
    const running = await readEdgeOver(deps, ownRun.session.remote, plan.app.name);
    const others = otherActiveApps(ownRun.facts.apps, plan.app.name).map((r) => r.app);
    // One without a website shares none of it.
    const ownSwitch = servesWeb(plan) ? edgeSwitch(plan, running, others) : undefined;
    if (ownSwitch !== undefined) {
      await requireNoProxySwitch(deps, rerun);
      edgeNotes.push(ownSwitch);
    }
    await ownEngineEnv(deps, ownRun, engineEnv, () =>
      infrastructureOutputs(deps, plan, { engine: async () => engine, engineEnv }),
    );
    // The port the deploy reaches: the login's in public mode, sshd's own in tunnel mode.
    ownRender = { sshPort: ownRun.sshPort };
    // Switching between public mode, the tunnel and home: the old records go first, in an apply of
    // their own. Only a saved removal plan is applied as the removal (never the new setup's plan).
    // When it deletes the tunnel, the server's change (without the connector) goes before it;
    // leaving home, the address updater and its records go before it (`home-switch.ts`).
    const removal = await switchAccessMode(deps, {
      engine,
      dir,
      env: engineEnv,
      plan,
      ...(saved.removal !== undefined ? { approvePlanHash: saved.removal } : {}),
      ...(options.planOnly ? { planOnly: true } : {}),
      phase,
      host: {
        run: ownRun,
        deployPublicKey: deployKey.publicKeyOpenSsh,
        ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
        ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
      },
      ...(cloudflare !== undefined ? { cloudflare } : {}),
    });
    earlyHost = removal?.host;
    leavingHome = removal?.leaving;
    if (removal === undefined && saved.removal !== undefined) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The plan ${saved.removal} you approved removes the current setup before a switch between public and tunnel mode, but no switch is pending, so OpsCrew did not apply it. Nothing was changed.`,
        { hint: `Run \`${command} --plan-only\`, review the plan and approve the new hash.` },
      );
    }
    if (removal !== undefined) {
      const pending = (removal.plan?.changes.length ?? 0) > 0 && !removal.applied;
      if (options.planOnly && pending) {
        // The new setup's Cloudflare plan is shown too; it is approved after the removal.
        for (const zone of [shared?.leave, shared?.main]) {
          if (zone !== undefined && zone.plan.changes.length > 0) deps.reporter.info(zone.details);
        }
        const first = removal.host;
        const later: LaterPlan[] = [];
        follows(deps, later, {
          plan: "the plans of the new setup",
          why:
            first !== undefined
              ? `After this removal and the host plan are applied (\`${command} --approve ${removal.planHash} --approve ${first.hash}\`, typing the app name to confirm; the host plan goes first, because Cloudflare deletes the tunnel only after its connector on your server has stopped), run \`${command}\` again for the plan of the new setup.`
              : `After this removal is applied (\`${command} --approve ${removal.planHash}\`, typing the app name to confirm), run \`${command}\` again for the plan of the new setup.`,
        });
        return {
          ...(removal.planHash ? { planHash: removal.planHash } : {}),
          ...(first !== undefined ? { hostPlanHash: first.hash } : {}),
          ...leavingHashes(leavingHome),
          later,
          applied: false,
          outputs: {},
        };
      }
      if (removal.approval) approvals.push(approvalEntry(removal.approval));
      if (removal.host?.approval) approvals.push(approvalEntry(removal.host.approval));
    }
  } else {
    // A game in Docker on a server that is there already: its Docker must let SteamCMD connect.
    if (phase === "provision" && (await isDockerGame(deps, plan))) {
      const version = await dockerVersionOver(() => deployShell(deps, plan, services));
      requireDockerFor32Bit(version, "The server", command);
    }
    // A server OpsCrew creates with the server's runner, before any change: an existing server's
    // first-boot parts the runner needs, and the repository's check (a public one needs its own
    // approval, FR-1527). One that can't be read may be gone: the plan says so further on.
    runnerRepository = await checkCloudRunner(deps, beforeApply(plan), services, {
      phase,
      command,
      planOnly: options.planOnly === true,
      ...(heldData(plan)
        ? {
            unread: (error: unknown) => {
              runnerUnread = { error };
            },
          }
        : {}),
    });
  }
  // A runner machine (`runner: host`), before any change: recorded here, not the environment's own
  // server, and allowed for the repository (a public one needs its own approval, FR-1527).
  const machineRepository = await checkMachineRunner(deps, plan, services, {
    phase,
    command,
    planOnly: options.planOnly === true,
  });

  // 3c. OpsCrew's shared Cloudflare change (its rules in the zone, the account's Zero Trust
  // organization and one-time PIN login) before the infrastructure plan of this setup (after a
  // mode switch's removal of the old one): shown, approved by its hash, applied and recorded. The
  // infrastructure takes the PIN login's id from it.
  const sharedResult =
    shared === undefined
      ? undefined
      : await applySharedCloudflare(deps, shared, {
          app: plan.app.name,
          planOnly: options.planOnly === true,
          command,
          phase,
          ...originTlsApply(deps, tls, services),
        });
  const cloudflareHash = sharedResult?.fields ?? {};
  if (sharedResult?.infrastructureWaits) {
    const { later } = sharedResult;
    return { ...cloudflareHash, ...leavingHashes(leavingHome), later, applied: false, outputs: {} };
  }
  for (const approval of sharedResult?.approvals ?? []) approvals.push(approvalEntry(approval));
  if (sharedResult?.oneTimePinId !== undefined) {
    ownRender = { ...ownRender, oneTimePinIdentityProviderId: sharedResult.oneTimePinId };
  }
  // The new origin certificate of a renewal reaches the server only with a deploy.
  const renewed =
    sharedResult?.applied === true &&
    shared?.main !== undefined &&
    renewsOriginCertificate(shared.main.plan);

  // 3d. Extra servers no longer in the plan: a cloud server goes in the infrastructure plan (its
  // delete protection lifted first, while the files still declare it), one the user owns gets its
  // undo host plans after the infrastructure apply.
  const serverRecord = await readServerAddresses(deps.paths);
  const removedOwn = removedOwnServers(plan, serverRecord);
  const hadServers = (plan.servers ?? []).length > 0 || serverRecord.servers !== undefined;
  if (hadServers && approveHash === undefined) {
    const stateOutputs = await infrastructureOutputs(deps, plan, {
      engine: async () => engine,
      engineEnv,
    });
    const lift = await liftRemovedProtection(deps, {
      engine,
      env: engineEnv,
      dir,
      plan,
      removed: removedCloudServers(plan, stateOutputs, serverRecord.lostServers),
      planOnly: options.planOnly === true,
      confirmedBy: extras.liftConfirmedBy,
      command,
      phase,
    });
    if (lift !== undefined) approvals.push(approvalEntry(lift));
  }

  // 3e. A PostgreSQL standby (057): its slot's cap filled in from the primary's disk and written
  // into the plan (`--plan-only` shows it only), and what the plan says of a standby added or
  // removed (read-only on a deployed primary). Nothing is read without one.
  const reachable = beforeApply(plan);
  const uncapped = plan;
  const replicas = await planReplicas(deps, plan, {
    catalogFor: async (provider, location) =>
      (await resolveCatalog(deps, provider, location)).catalog,
    ownShell: (server) =>
      server === APP_SERVER
        ? ownRun?.session.remote
        : extraOwn.find((run) => run.name === server)?.session.remote,
    shell: (server) => moveShell(deps, reachable, services, server),
    planOnly: !commits,
  });
  if (replicas.plan !== plan) {
    plan = replicas.plan;
    if (commits) await writePlanIfChanged(deps, persisted(plan));
  }
  for (const line of replicas.lines) deps.reporter.info(line);

  // 3f. Managed cloud load balancer pre-plan gates & origin certificate upload (Feature 058 Wave A):
  // Each `opscrew provision` executes AT MOST ONE cutover stage (`prepare` -> deploy -> `active`,
  // or `rollback` -> deploy + DNS TTL -> `edge`).
  const previousLb = plan.deployment.loadBalancer;
  let lbCutover = !ownServer && !previews ? loadBalancerStageForRun(plan) : undefined;
  // Before the balancer, a running server that can't join its private network without a restart
  // joins it, one a run (126, FR-12605).
  const lbOutputsBefore = () =>
    infrastructureOutputs(deps, plan, { engine: async () => engine, engineEnv });
  // Nothing waits for a server that isn't there: the run that makes it again would never start.
  const lbServerChanges = async () => {
    const { provider } = plan.target;
    const servers =
      services.provider !== undefined || !isCloudProvider(provider)
        ? services.provider?.servers
        : vpsConnector(provider, deps).servers;
    return balancerServerChanges(plan, await lbOutputsBefore(), servers, serverRecord.lostServers);
  };
  if (lbCutover === "active" && previousLb?.stage === "prepare") {
    const changes = await lbServerChanges();
    if (changes.missing.length + changes.removed.length > 0) {
      lbCutover = "prepare";
      deps.reporter.info(preparesAgainNote(changes));
    }
  }
  const joining = lbCutover === undefined ? undefined : await joinTurn(plan, lbOutputsBefore);
  const joinStep =
    joining === undefined
      ? undefined
      : joinRun(deps, {
          plan,
          turn: joining,
          record: async () => {
            plan = withJoining(plan, joining);
            await writePlanIfChanged(deps, persisted(plan));
          },
          services,
          command,
          phase,
        });
  await joinStep?.check();
  if (options.planOnly !== true) await joinStep?.resume();
  const lbStage = joining === undefined ? lbCutover : "join";
  if (
    joining === undefined &&
    !ownServer &&
    !previews &&
    assignedNetwork(plan.target.provider) !== undefined
  ) {
    plan = withAssigned(plan, await lbOutputsBefore());
  }
  let lbHealthGate = !ownServer && !previews ? loadBalancerHealthGateStageForRun(plan) : undefined;
  const lbManaged = lbStage !== undefined && (lbStage !== "edge" || previousLb !== undefined);
  if (lbStage === "active" && previousLb?.stage === "prepare") {
    const lbOutputs =
      (await infrastructureOutputs(deps, plan, { engine: async () => engine, engineEnv })) ??
      (await currentOutputs({ outputs: {} }, engine, dir, engineEnv));
    const lbIpv4 = stringOutput(lbOutputs, "load_balancer_ipv4");
    await verifyLoadBalancerHealthy(deps, plan, previousLb, lbIpv4, services, command);
  }
  // Only the switch of the check waits for every server's gate: a balancer that checks it already
  // takes a server that doesn't answer out itself.
  if (
    lbStage === "active" &&
    lbHealthGate === "active" &&
    previousLb?.stage === "active" &&
    previousLb.healthGate !== "active"
  ) {
    const { missing } = await lbServerChanges();
    if (missing.length > 0) {
      lbHealthGate = "prepare";
      deps.reporter.info(
        `The load balancer keeps checking port ${APP_COPY_PROXY_PORT} in this run, which makes ${listText(missing)} again first.`,
      );
    } else {
      await verifyLoadBalancerGateReady(deps, plan, previousLb, services, command);
    }
  }
  if (lbStage === "edge" && previousLb?.id !== undefined) {
    const { missing } = await lbServerChanges();
    await verifyReadyToDestroyLoadBalancer(deps, plan, previousLb, services, command, missing);
  }
  let lbCert: LoadBalancerCertResult | undefined;
  if (
    lbStage !== undefined &&
    lbStage !== "join" &&
    usesManagedLoadBalancer(plan) &&
    uploadsCertificate(plan)
  ) {
    lbCert = await ensureLoadBalancerOriginCertificate(deps, plan, services, {
      command,
      phase,
      planOnly: !commits,
    });
    if (lbCert.approval !== undefined) approvals.push(approvalEntry(lbCert.approval));
    // Record certificateId/certificateName immediately after upload so an abandoned run before
    // `tofu apply` still cleans up the uploaded certificate on removal (and retries reuse it).
    if (!lbCert.alreadyUploaded && lbCert.certificateId !== undefined) {
      plan = withLoadBalancerRecord(
        plan,
        recordedLoadBalancer(plan, "prepare", {
          id: previousLb?.id,
          certificateId: lbCert.certificateId,
          certificateName: lbCert.certificateName,
          certificateSha256: lbCert.certificateSha256,
        }),
      );
      await writePlanIfChanged(deps, persisted(plan));
    }
  }
  // A provider that takes the certificate only with the balancer itself (FR-12612): the run may have
  // issued it after the engine was set up.
  if (
    lbStage !== undefined &&
    lbStage !== "join" &&
    lbStage !== "edge" &&
    certificateInState(plan) &&
    !(await setStateCertificate(deps, plan, { engine, env: engineEnv }))
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The load balancer ends HTTPS with a Cloudflare origin certificate, and this computer doesn't have it with its key. Nothing was changed.",
      {
        hint: `Ensure CLOUDFLARE_API_TOKEN has "Zone -> SSL and Certificates -> Edit" and dns.proxied is true, or bring the app's values from the recovery copy (\`opscrew secrets restore\`), then run \`${command}\` again.`,
      },
    );
  }
  const lbProbeCidr =
    lbStage !== undefined
      ? await detectLoadBalancerProbeCidr(deps, plan, lbStage, services)
      : undefined;
  if (lbProbeCidr !== undefined) {
    engineEnv.TF_VAR_lb_probe_cidrs = JSON.stringify([lbProbeCidr]);
  }
  await setOwnStorageServerAddress(deps.paths, plan, engineEnv);

  // 4. Render
  const keyLine = await renderedCheckKeyLine(deps, plan, repository);
  const knownServer =
    hidesServerAddress(plan) || ownServer
      ? undefined
      : await serverAddress(deps, plan, { engine: async () => engine, engineEnv });
  // When the host and SSH host key that a pipeline file holds are already known (later runs),
  // include `pinnedTarget` up front so `approveAndWriteRenderedFiles` sees zero changes (SC-6104).
  const pinnedTarget = await knownPinnedTarget(deps, plan, {
    ...(sharedRun !== undefined ? { sharedRun } : {}),
    ...(ownRun !== undefined ? { ownRun } : {}),
    ...(knownServer !== undefined ? { knownServer } : {}),
  });
  // The app's site: origin TLS as Cloudflare now has it (a missing permission keeps today's
  // site), or locally generated origin TLS + mTLS (`pull.pem` + per-app origin CA) for
  // `mtls-client-cert` edges such as Fastly (ensured before step 3), plus the user's additions.
  const site = await recordedEdge(deps, persisted(plan));
  const lbContextStage = lbManaged ? lbStage : undefined;
  // Capture once before step 4 rewrites compose.yaml so deleting the entire `gameServer` block
  // (even across `--plan-only` followed by apply) still cleans up `game-agent.env` and host bounds.
  const hadGameAgent =
    plan.gameServer?.agent?.enabled !== true &&
    (plan.gameServer?.agent?.enabled === false ||
      (await committedHasGameAgent(deps.paths.root, plan, deps.runner)));
  const hadLinuxGsm =
    plan.gameServer?.runtime !== "linuxgsm" &&
    (await committedHasLinuxGsm(deps.paths.root, plan, deps.runner));
  const nativeToDockerNote = hadLinuxGsm
    ? nativeToDockerWorldNote(
        plan,
        await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
      )
    : undefined;
  let nativeToDockerNoteShown = false;
  // Capture once before step 4 so removing `scaling.crashLoopRollback` or `scaling.autoscale`
  // from `plan.yaml` still removes the controller on the next provision run.
  const hadCrashLoop =
    plan.scaling?.crashLoopRollback === undefined && (await hadCrashLoopController(deps));
  const hadAutoscale =
    plan.scaling?.autoscale === undefined && (await hadAutoscaleController(deps));
  // What the server itself still has of them is asked once it can answer (#668).
  const recorded: OnServer = {
    crashLoop: hadCrashLoop,
    autoscale: hadAutoscale,
    linuxGsm: hadLinuxGsm,
  };
  const asked = askApp(deps, { plan, services, admin: ownRun?.session.remote });
  const installed = async (notChecked?: NotChecked[]): Promise<OnServer> =>
    hadDeployment && sharedRun === undefined
      ? leftOnServer(deps, {
          plan,
          had: recorded,
          ask: asked,
          ...(notChecked === undefined ? {} : { notChecked }),
        })
      : recorded;
  const ctx = {
    ...(await deploymentRenderContext(deps, {
      plan,
      builderBranch: await builderBranch(deps.paths, plan),
      requirements,
      github: repoCoords,
      deployPublicKey: deployKey.publicKeyOpenSsh,
      cloudflare,
      ...(thirdPartyEdge !== undefined ? { thirdPartyEdge } : {}),
      server: knownServer,
      ...(ownRender !== undefined ? { own: ownRender } : {}),
      edge: site.edge,
      // A new cloud server (the app's or an extra one) gets the check's key at its first boot,
      // inside the infrastructure plan, as drift's preview renders it.
      ...(keyLine !== undefined ? { checkKeyLine: keyLine } : {}),
      dashboardsOnNetwork: dashboardsOnNetwork(plan, ownRun?.facts),
      serverAgent: agent.serverAgent,
      hadGameAgent,
      ...(lbContextStage !== undefined ? { loadBalancerStage: lbContextStage } : {}),
      ...(joining !== undefined ? { privateNetworkJoin: joining.joins } : {}),
      ...(lbHealthGate !== undefined ? { loadBalancerHealthGate: lbHealthGate } : {}),
    })),
    ...(pinnedTarget !== undefined ? { pinnedTarget } : {}),
  };
  // Dependabot's configuration comes with the workflow and runtime files it watches (FR-1221); a
  // preview environment has no runtime files for it.
  const dependabot =
    previews || github === undefined
      ? undefined
      : await deploySetupDependabot(deps, plan, { writes: approveHash === undefined });
  // The scheduled check's files, rendered from every app's and environment's plan; off GitHub, those
  // a repository that moved from there still has go.
  const check = await deploySetupCheck(deps, plan, github);
  const deployment = deploymentFiles(
    plan,
    ctx,
    site.values,
    previewEnv === undefined
      ? undefined
      : { templates: previewEnv.templates, host: sharedRun?.server.plan },
  );
  const rendered = [
    ...(await withoutUsersRootFile(root, plan, deployment)),
    ...(dependabot?.action === "write" ? [dependabot.file] : []),
    ...check.files,
  ];
  // The servers the state lost are imported by the plan made from these files.
  const files = withServerImports(rendered, plan, lost.takeovers);
  // Finding 9: evaluate data-encryption SecOps policies on rendered workflows & runtime files
  // with the in-memory data key before writing anything to disk.
  if (plan.dataEncryption !== undefined) {
    const existingDataKey = await readDataKey(deps);
    requireValidDataEncryptionPolicies({
      plan,
      dataKey: existingDataKey?.key,
      renderedFiles: Object.fromEntries(files.map((f) => [f.path, f.content])),
    });
  }
  // Applying a saved plan keeps the infrastructure code the --plan-only run wrote, which that plan
  // was made from. The other files are in no hashed plan (the pull request and the deploy bring
  // them), so they get the site Cloudflare has now, as in a single run: the client certificate is
  // active at Cloudflare before the deploy makes the server require it. A refusal names the
  // Cloudflare plans this run applied (each one's approval is this run's).
  const cloudflareApplied = [shared?.leave, shared?.main].flatMap((zone) =>
    zone !== undefined && sharedResult?.approvals.some((a) => a.planHash === zone.plan.hash)
      ? [`Cloudflare plan ${zone.plan.hash}, ${plural(zone.plan.changes.length, "change")}`]
      : [],
  );
  lastFiles.putBack = await lastRootFiles(deps, plan, files, [
    ...renderStorage(plan, ctx),
    ...renderBackups(plan, ctx),
  ]);
  const writtenFiles = await approveAndWriteRenderedFiles(
    deps,
    root,
    approveHash === undefined ? files : files.filter((f) => f.kind !== "infra"),
    {
      note: pinnedAddressNote(plan),
      needed: await pipelineShortfall(deps, plan, { originTls: ctx.originTls !== undefined }),
      ...(cloudflareApplied.length === 0
        ? {}
        : {
            refused: `OpsCrew applied the Cloudflare changes you approved (${cloudflareApplied.join("; ")}); it wrote no files and created nothing else. Run \`${command}\` again to finish.`,
          }),
    },
  );
  // Another environment's previews on this server hold its edge in their recipe (spec.md US9).
  const staleEdge = await staleSharedEdge(deps.paths, plan, files);
  if (staleEdge !== undefined) deps.reporter.warn(staleEdge);

  // 4b. The app's bucket (the `storage` root): its own plan, approved by its hash, before the
  // infrastructure plan. A bucket in a storage OpsCrew orders needs the storage first: the
  // account's in the region, or one ordered through the provider's API after its own plan is approved
  // by its hash.
  let orderPlanHash: string | undefined;
  if (bucket !== undefined && orderedStorageAt(bucket.provider) !== undefined) {
    const ordered = await prepareOrderedStorage(deps, plan, services, {
      command,
      phase,
      planOnly: options.planOnly,
    });
    if ("orderPlanHash" in ordered) orderPlanHash = ordered.orderPlanHash;
    else storageKey = ordered.key;
  }
  const storage =
    bucket === undefined || orderPlanHash !== undefined
      ? undefined
      : await applyStorage(deps, {
          engine,
          env: engineEnv,
          plan,
          files: renderStorage(plan, ctx),
          key: storageKey,
          ...(saved.storage !== undefined ? { approvePlanHash: saved.storage } : {}),
          ...(options.planOnly ? { planOnly: true } : {}),
          command,
          phase,
          ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        });
  if (storage?.approval) approvals.push(approvalEntry(storage.approval));
  // 4c. The off-server copies' bucket (the `backups` root, D9) the same way, with its own state,
  // when OpsCrew plans it: the user's own bucket or SFTP machine has no plan.
  const backupsBucket = backupsBucketOf(plan);
  const backups =
    backupsBucket === undefined
      ? undefined
      : await applyBackups(deps, {
          engine,
          env: engineEnv,
          plan,
          files: renderBackups(plan, ctx),
          key: bucketKeyOf(offsiteKey),
          ...(saved.backups !== undefined ? { approvePlanHash: saved.backups } : {}),
          ...(options.planOnly ? { planOnly: true } : {}),
          command,
          phase,
          ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        });
  if (backups?.approval) approvals.push(approvalEntry(backups.approval));
  const storagePlanHash =
    orderPlanHash ??
    (storage?.plan !== undefined && storage.plan.changes.length > 0 ? storage.planHash : undefined);
  const backupsPlanHash =
    backups?.plan !== undefined && backups.plan.changes.length > 0 ? backups.planHash : undefined;
  const storageHash = {
    ...(storagePlanHash !== undefined ? { storagePlanHash } : {}),
    ...(backupsPlanHash !== undefined ? { backupsPlanHash } : {}),
  };

  // The server's proxy switch, said now and in the infrastructure approval; CAA records of the
  // user's next to OpsCrew's, and a client certificate near its end.
  for (const note of edgeNotes) deps.reporter.warn(note);
  const lbStageNote =
    lbStage === undefined || !lbManaged
      ? undefined
      : joining !== undefined
        ? joinApprovalNote(plan, joining)
        : loadBalancerApprovalNote(
            lbStage,
            lbCert,
            lbProbeCidr,
            previousLb,
            plan.target.provider,
            lbHealthGate,
          );
  const publicPortWarnings = previews ? [] : publicPortsWarnings(plan);
  for (const warning of publicPortWarnings) deps.reporter.warn(warning);
  const adminPageNotes = previews ? [] : adminPageApprovalNotes(plan);
  const approvalNotes = [
    ...(extras.approvalNotes ?? []),
    ...(lbStageNote === undefined ? [] : [lbStageNote]),
    ...edgeNotes,
    ...restarts,
    ...replicas.lines,
    ...publicPortWarnings,
    ...adminPageNotes,
  ];
  const warnings = previews ? [] : tlsWarnings(plan, cloudflare, shared?.main?.plan, deps.clock);
  for (const warning of warnings) deps.reporter.warn(warning);

  // 5. Plan → policies → approval → apply. A plan that deletes the tunnel (for example when
  // plan.yaml no longer has a Portainer subdomain) is applied only after the connector on the
  // server is removed (its own host-apply approval) and Cloudflare reports no active connections.
  // The connector removal's hash, once it is shown (the hint names it when the deletion stops).
  let cloudHostHash: string | undefined;
  const cloudConnector = (planOnly: boolean) =>
    cloudConnectorRemoval(deps, {
      plan: beforeApply(plan),
      services,
      command,
      planOnly,
      shown: (hash) => {
        cloudHostHash = hash;
      },
    });
  const first = ownRun
    ? ownConnectorFirst(deps, {
        run: ownRun,
        plan,
        deployPublicKey: deployKey.publicKeyOpenSsh,
        ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
        phase,
        ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        done: "The change on your server is applied (its Cloudflare Tunnel connector is removed); the Cloudflare Tunnel this plan deletes is still there.",
        ...(approvalNotes.length > 0 ? { notes: approvalNotes } : {}),
      })
    : connectorFirst(deps, {
        command,
        app: plan.app.name,
        where: "on the server",
        hostChange: () => cloudConnector(false),
        hostHash: () => cloudHostHash,
        done: "The Cloudflare Tunnel connector is removed from the server; the Cloudflare Tunnel this plan deletes is still there.",
        ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        ...(approvalNotes.length > 0 ? { notes: approvalNotes } : {}),
      });
  // What the plan closes while OpsCrew doesn't know every other app's ports: said once it is made.
  const warnClosed = (saved: Pick<SavedPlan, "planJson">): string[] => {
    const warning = portsUnseen ? closedPortsWarning(saved, plan) : undefined;
    if (warning === undefined) return [];
    deps.reporter.warn(warning);
    return [warning];
  };
  // The disks and the other apps again, by the infrastructure plan itself (#583): the first looks
  // go by the files, which hold its changes already after a run that only planned, or whose plan
  // was declined or failed. What the first looks said isn't said twice.
  const lookAtPlan = (made: SavedPlan): Promise<string[]> =>
    judgedByPlan(async () => {
      const disks = await requireNoSmallerDisk({ root, plan, catalogFor, command, planned: made });
      const lines = [
        ...disks.filter((line) => !diskWarnings.includes(line)),
        ...(await requireRoomForOtherApps(deps, plan, {
          changes: unseenServerChange(serverChanges, made, plan),
          reach: beforeApply(plan),
          again: rerun,
          options,
          services: lookOnce,
        })),
      ];
      for (const line of lines) deps.reporter.warn(line);
      return lines;
    });
  // Another size where the provider can't change it, by the made plan; until then, a run that stops
  // leaves the last run's files, which tell what the servers run on.
  const planMade = async (made: SavedPlan): Promise<void> => {
    await judgedByPlan(() =>
      refuseFixedResize({ plan, command, planned: made, before: sizesBefore }),
    );
    if (createsServer(made.changes, providerProfile(planProvider(plan)))) {
      requireTokenForNewServer(deps, plan, edgeZone, rerun);
    }
    delete lastFiles.putBack;
  };
  // Encryption at rest that was turned off: the infrastructure plan deletes its volume, so the
  // app's data is moved out before that plan is made (7b-4 finds nothing left to do then).
  if (commits && ownRun === undefined && plan.dataEncryption === undefined) {
    const off = await dataEncryptionStep(deps, {
      plan: beforeApply(plan),
      services,
      hadDeployment,
      files,
      outputs: async () => ({}),
      beforeInfrastructure: true,
      repository,
      github,
      command,
      phase,
    });
    for (const approval of off.approvals) approvals.push(approvalEntry(approval));
    if (off.approvals.length > 0) {
      await writePlanIfChanged(
        deps,
        persisted({ ...plan, approvals: [...plan.approvals, ...approvals] }),
      );
    }
  }
  // A server the plan removes at a provider that cancels it at the end of its term.
  const cancel = { deps, plan, services, command, phase };
  let applied: Awaited<ReturnType<typeof planAndApply>>;
  let infraApprovalRecorded = false;
  /** The app's server while its edge goes, before this run's own steps on it. */
  const edgeServer = () =>
    serverForNetwork(deps, { plan, services, phase, ownRun, extraOwn }, APP_SERVER);
  // Without this computer's record of the edge, or with one from before the app was deployed at
  // another domain, the state says where the names pointed (#599).
  const noted = await readRecordedEdge(deps.paths);
  const edgeId = edgeBefore ?? noted?.id;
  let stateOutputs: ReturnType<typeof infrastructureOutputs> | undefined;
  const unknownEdge =
    edgeId === undefined || (noted !== undefined && noted.domain === servedDomain(plan))
      ? undefined
      : {
          id: edgeId,
          outputs: () => {
            stateOutputs ??= infrastructureOutputs(deps, plan, {
              engine: async () => engine,
              engineEnv,
            });
            return stateOutputs;
          },
        };
  if (unknownEdge !== undefined) {
    const found = await leftAtEdge(deps, { plan, client: managedDns, state: unknownEdge });
    if (edgeBefore !== undefined || found !== undefined) left = found;
  }
  if (left === undefined && edgeBefore === undefined && hadDeployment) {
    // Another computer's app: the state has the server's address (#607).
    const outputs = () =>
      infrastructureOutputs(deps, plan, { engine: async () => engine, engineEnv });
    left = await leftAtServer(deps, { plan, client: managedDns, state: { outputs } });
  }
  const doubtful = previews
    ? undefined
    : await doubtfulAtEdge(deps, {
        ...{ plan, client: managedDns, left },
        ...(unknownEdge === undefined ? {} : { state: unknownEdge }),
      });
  const doubtfulHere =
    previews || edgeBefore !== undefined
      ? undefined
      : await doubtfulAtServer(deps, { plan, client: managedDns, left });
  for (const names of [doubtful, doubtfulHere]) {
    if (names !== undefined) deps.reporter.warn(doubtfulNote(names, plan.app.name));
  }
  const inState = unknownEdge === undefined ? undefined : await edgeInState(plan, unknownEdge);
  if (inState?.domain === plan.dns.domain) pointedAt.push(...targetsOf(undefined, inState));
  const servedNow =
    dnssrv !== undefined || thirdPartyEdgeId(plan) !== edgeBefore ? undefined : inState;
  const stillServed =
    servedNow === undefined
      ? undefined
      : { ...servedNow, www: await servedWww(deps, plan, servedNow) };
  /** When resolvers have let go of the records this run replaced. */
  let settledAt = 0;
  const now = services.now ?? Date.now;
  const replacedNames = (outcome: DnssrvRecordsOutcome | undefined): void => {
    const forMs = outcome === undefined ? 0 : replacedForMs(outcome);
    if (forMs > 0) settledAt = Math.max(settledAt, now() + forMs);
  };
  /** What a plan that puts an empty server in the place of a lost one says, or why it stops. */
  const lostNotes = async (saved: SavedPlan): Promise<string[]> =>
    remakesLostServer(plan, saved)
      ? lostServerNotes(plan, saved, flags, {
          promoted: (await readPromotion(deps.paths)) !== undefined,
          pending: (await readPendingPromotion(deps.paths)) !== undefined,
        })
      : [];
  // Names in DNS that OpsCrew doesn't write (#607); the ones above are in OpsCrew Managed DNS.
  const ownDns =
    previews || left !== undefined || (await readServedNames(deps.paths)) !== undefined
      ? undefined
      : await ownDnsNote(deps, plan, {});
  let ownDnsSaid = false;
  const newEdge = previews ? [] : newEdgeNotes(plan, edgeBefore);
  let certificateDone = false;
  let certificateAdded = false;
  /** The certificate a new edge checks, while the app's names still are where they were (#607). */
  const certificateBeforeNames = async (saved: SavedPlan): Promise<void> => {
    if (
      previews ||
      ownServer ||
      replacesAppServer(plan, saved) ||
      createsServer(saved.changes, providerProfile(planProvider(plan))) ||
      !(await certificateFirst(deps, plan, edgeBefore))
    ) {
      return;
    }
    try {
      const outcome = await originCertificateStep(deps, {
        plan,
        zone: edgeZone,
        before: edgeBefore,
        server: async () => sharedRun?.network ?? (await edgeServer()),
        command: rerun,
        phase,
      });
      certificateDone = true;
      certificateAdded = outcome?.applied === true;
      if (outcome?.approval) approvals.push(approvalEntry(outcome.approval));
    } catch (error) {
      deps.reporter.warn(beforeNamesNote(plan));
      throw error;
    }
  };
  try {
    applied = await planAndApply(deps, {
      engine,
      dir,
      env: engineEnv,
      deployPlan: plan,
      files,
      command,
      phase,
      firewalls: services.firewalls,
      providerBackups: services.providerBackups,
      servers: (provider) => givenServers(cancel, provider),
      serverFirewall: {
        plan: beforeApply(plan),
        ...(services.remote !== undefined ? { remote: services.remote } : {}),
        ...(services.serverHost !== undefined ? { host: services.serverHost } : {}),
      },
      ...first.hooks,
      planMade,
      // An extra server no longer in the plan is deleted only with its name typed, as destroy asks.
      // A saved plan's servers taken over are named from its imports (it is not planned again).
      approvalNotes: async (saved) => {
        const seen = await lookAtPlan(saved);
        refuseVolumeShrink(saved);
        await refuseDataVolumeDeletion(deps, beforeApply(plan), services, saved.changes, command);
        // Open SSH to the storage server only when the saved plan deletes a volume (R5).
        const storageRemoval =
          deletedStorageVolumes(saved.changes).length > 0
            ? await readStorageRemovalContext(deps, plan, services)
            : undefined;
        if (nativeToDockerNote !== undefined) nativeToDockerNoteShown = true;
        // The server is still there, so what couldn't be read of it stops this run as before.
        if (runnerUnread !== undefined && !remakesLostServer(plan, saved)) throw runnerUnread.error;
        leftSaid = true;
        ownDnsSaid = true;
        await certificateBeforeNames(saved);
        return [
          ...(await lostNotes(saved)),
          ...first.hooks.approvalNotes(saved),
          ...edgeApprovalNotes(plan, saved.changes, left),
          ...replacedRuleNotes(saved.changes),
          ...(ownDns === undefined ? [] : [ownDns]),
          ...newEdge,
          ...seen,
          ...warnClosed(saved),
          ...(nativeToDockerNote === undefined ? [] : [nativeToDockerNote]),
          ...removalNotes(
            plan,
            saved,
            cancelledByPlan(plan, saved).map((s) => s.server),
            { ...storageRemoval, lost: serverRecord.lostServers },
          ),
          ...cancelApprovalNotes(plan, saved),
          ...adoptionNotes(plan, saved, rerun),
          ...(approveHash === undefined ? lost.notes : takeoverNotes(plan, saved)),
        ];
      },
      // The marker of an apply under way, with the servers it creates: one that stops leaves it,
      // for the next run's takeover. A server the plan cancels is shut down first; a server the
      // user ordered is adopted, by the id the approved plan holds.
      beforeApply: async (saved) => {
        // First of all: refused, nothing has changed yet.
        const leaves = left;
        const older = await settleLeft(false, ({ displayName, edge, names }) =>
          edge === undefined
            ? `Nothing was changed: the app keeps working at ${listText(names)}.`
            : `Nothing was changed: ${displayName} is still in front of the app, which keeps working.`,
        );
        if (dnssrv !== undefined) {
          const namesFirst = await namesBeforeEdgeGoes(deps, {
            plan,
            changes: saved.changes,
            client: dnssrv,
            address: () => serverAddress(deps, plan, { engine: async () => engine, engineEnv }),
            command: rerun,
            phase,
            server: edgeServer,
            left: leaves,
            ours: pointedAt,
          }).catch((error: unknown) => {
            throw older?.applied === true ? afterOlderNames(error, leaves?.names ?? []) : error;
          });
          replacedNames(namesFirst);
        }
        // The certificate went with the server it was on.
        if (replacesAppServer(plan, saved)) await recordCertificate(deps.paths, undefined);
        await first.hooks.beforeApply(saved);
        // The program that deletes a pool's servers goes with the app's server: they go first. An
        // emptied pool's list is read after it (7c-2), when no program makes any more.
        const emptied = (await readPoolRecord(deps.paths))?.emptied === true;
        if (replacesAppServer(plan, saved) && !emptied) {
          const given = `${rerun} --approve ${saved.planHash}${infraConfirmPhrase(plan, saved)
            .split(" ")
            .map((name) => ` --confirm ${name}`)
            .join("")}`;
          const removed = await removeCreatedServers(deps, {
            ...leftPoolRemoval(plan),
            scriptCommand: given,
          });
          approvals.push(...removed.map(approvalEntry));
        }
        await shutDownCancelled(cancel, saved);
        await adoptApproved(deps, {
          plan,
          saved,
          adoption: services.provider?.adoption,
          deployPublicKey: deployKey.publicKeyOpenSsh,
          phase,
          command: rerun,
        });
        await markApplyStarted(deps, plan, saved);
        await joinStep?.beforeApply();
      },
      // The servers the apply cancelled and the infra apply approval: recorded immediately after
      // apply succeeds so a subsequent firewall host-plan failure never loses the approval record.
      afterApply: async (saved, approval) => {
        await showCancelDates(cancel, saved);
        if (approval !== undefined) {
          approvals.push(approvalEntry(approval));
          infraApprovalRecorded = true;
          await writePlanIfChanged(
            deps,
            persisted({ ...plan, approvals: [...plan.approvals, ...approvals] }),
          );
        }
        await joinStep?.afterApply();
      },
      // A server the plan cancels stays billed until its term ends: no cost change is claimed.
      withoutCostDelta: (saved) => cancelledByPlan(plan, saved).length > 0,
      failedNote: (saved) => cancelFailedNote(plan, saved),
      confirmPhrase: (saved) => infraConfirmPhrase(plan, saved),
      needsName: (saved) => remakesLostServer(plan, saved),
      ...(approveHash !== undefined ? { approvePlanHash: approveHash } : {}),
      ...(options.planOnly ? { planOnly: true } : {}),
    });
  } catch (error) {
    if (!ownServer && isUserFacingError(error) && error.code === "ENGINE_FAILED") {
      await refreshServerAddress(deps, engine, dir, engineEnv);
    }
    const stop = first.stopped(error);
    throw certificateAdded ? afterCertificate(stop) : stop;
  } finally {
    await joinStep?.start();
  }
  // A plan that asked for no approval (`--plan-only`, or nothing to change) said nothing of it yet.
  if (ownDns !== undefined && !ownDnsSaid) deps.reporter.warn(ownDns);
  if (
    runnerUnread !== undefined &&
    !(applied.plan !== undefined && remakesLostServer(plan, applied.plan))
  ) {
    throw runnerUnread.error;
  }
  if (options.planOnly === true && applied.plan !== undefined) {
    await lookAtPlan(applied.plan);
    for (const note of [...edgeApprovalNotes(plan, applied.plan.changes, left), ...newEdge]) {
      deps.reporter.warn(note);
    }
    for (const note of await lostNotes(applied.plan)) deps.reporter.warn(note);
    warnClosed(applied.plan);
  }
  // Applied, or nothing left to apply: the firewall is as the plan asks, which another app on the
  // server reads (108), and no apply of this environment stopped halfway any more.
  if (options.planOnly !== true) {
    plan = withAppliedEdgeNames(
      { ...plan, deployment: withAppliedWebPorts(plan.deployment, plan) },
      deps.clock.now().toISOString(),
    );
    await writePlanIfChanged(
      deps,
      persisted({ ...plan, approvals: [...plan.approvals, ...approvals] }),
    );
    await clearApplyMarker(deps);
  }
  // After an apply that imported servers the state holds them, so the root's main.tf goes back to
  // what OpsCrew renders without the imports (a plan from it changes nothing; drift compares the
  // files with that render) before anything below commits it.
  if (applied.applied && plannedImports(applied.plan?.planJson).length > 0) {
    await writeRenderedFiles(
      root,
      rendered.filter((file) => file.path === rootMainFile(plan)),
      { version: deps.version },
    );
  }
  if (applied.applied && storageServerOf(plan) !== undefined) {
    await recordAppliedStorageServer(deps, plan);
  }
  if (applied.approval && !infraApprovalRecorded) approvals.push(approvalEntry(applied.approval));
  for (const outcome of applied.serverFirewallPlans ?? []) {
    if (outcome.approval) approvals.push(approvalEntry(outcome.approval));
  }
  if (first.host !== undefined) {
    earlyHost ??= first.host;
    if (first.host.approval) approvals.push(approvalEntry(first.host.approval));
  }
  /** What the app's servers' own host plans need (`serverHostPlans`). */
  const serverPlansInput = {
    services,
    ownRun,
    extraOwn,
    removedOwn,
    deployPublicKey: deployKey.publicKeyOpenSsh,
    deployKeyFile: deployKey.privateKeyFile,
    ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
    checkKey,
    repository,
    command,
    phase,
  };
  /** The app's server as its host plans reach it, inspected now. */
  const appServer = async (current: DeployPlan, using = deps) =>
    sharedRun?.network ??
    (await serverForNetwork(using, { ...serverPlansInput, plan: current }, APP_SERVER));
  /** What the previews' host plan needs besides that server (`applyPreviewsHostPlan`). */
  const previewsInput =
    previewEnv === undefined || previewKey === undefined
      ? undefined
      : {
          ...(sharedRun !== undefined ? { shared: sharedRun.shared } : {}),
          recipe: files.filter((file) => file.path.startsWith(`${previewRecipeDir(plan)}/`)),
          env: previewEnv,
          key: previewKey,
          repository,
          imageName:
            gitPlatform?.containerImage ??
            cicdPlatform.containerImage(
              { host: cicdPlatform.defaultHost, fullPath: repository },
              plan.app.key,
              plan.cicd.registryHost,
            ),
          branchRules: placed.branchRules,
          readable: placed.readable ?? [],
          command: again,
          phase,
        };
  const engineOutputs = () => currentOutputs(applied, engine, dir, engineEnv);
  /** The edge in front of a domain in OpsCrew Managed DNS (#599), from the outputs. */
  const managedDnsEdge = async () =>
    plan.dns.edge === undefined ? undefined : dnssrvEdgeOf(plan, await engineOutputs());
  const encryptionInput = {
    services,
    ownRun,
    outputs: engineOutputs,
    hadDeployment,
    files,
    repository,
    github,
    command,
    phase,
  };
  // LinuxGSM has its own approval in addition to the server's base setup.
  let linuxGsmHost: HostPlanOutcome | undefined;
  const withLinuxGsm = (outcomes: readonly HostPlanOutcome[]) => [
    ...(linuxGsmHost === undefined ? [] : [linuxGsmHost]),
    ...outcomes,
  ];
  const serverHashes = (outcomes: readonly HostPlanOutcome[]) => {
    const hashes = withLinuxGsm(outcomes).map((outcome) => outcome.hash);
    return hashes.length > 0 ? { serverHostPlanHashes: hashes } : {};
  };
  if (options.planOnly && approveHash === undefined) {
    refuseVolumeShrink(applied.plan);
    /** Why something may be left although no plan of this run waits. */
    const unplanned: Unplanned = { later: [...(sharedResult?.later ?? [])], notChecked: [] };
    const { later, notChecked } = unplanned;
    // From here on a step that needs a server this plan makes looks for one that isn't there, and
    // says what follows: the one before it, when there is one, goes with everything on it.
    const unmade = serversToMake(plan, applied.plan?.changes ?? []);
    const ahead = withUnmadeServers(deps, unmade);
    const appUnmade = unmade.has(APP_SERVER);
    if (orderPlanHash !== undefined) {
      follows(deps, later, {
        plan: "the plan of the app's bucket",
        why: "The plan of the app's bucket follows once the storage is ordered, because the bucket goes in it: applying the order shows the bucket's plan and asks for its approval separately.",
      });
    }
    /** The LinuxGSM server of a server the user owns, whose own setup can't be planned yet. */
    const gameFollows = () => {
      if (linuxGsmOf(plan) === undefined) return;
      follows(deps, later, {
        plan: "the host plan for the LinuxGSM game server",
        why: "The host plan that installs the LinuxGSM game server follows once the server's own host plan is applied: applying that shows it and asks for its approval separately.",
      });
    };
    // The run that applies this asks for it: no plan of its own.
    if (firstKey?.waits !== undefined) {
      deps.reporter.info(firstKey.waits);
      later.push({ why: firstKey.waits, noPlan: "the run that applies this plan asks for it" });
    }
    if (secretsOnServer(plan) && options.secrets !== false) {
      follows(deps, later, released ? RELEASED_SECRETS_FOLLOW : SERVER_SECRETS_FOLLOW);
      const taken = appUnmade
        ? undefined
        : await offPipelineFollows(deps, plan, {
            host: gitPlatform ?? (github as GitHubSetup),
            services,
            phase,
            command,
          });
      if (taken !== undefined) follows(deps, later, taken);
    }
    /** The host plan of the app's server, when it has one. */
    let appHost: HostPlanOutcome | undefined;
    /** The controllers' host plans on a server OpsCrew created. */
    const cloudPlans: HostPlanOutcome[] = [];
    let dnsRecordsPlanHash: string | undefined;
    const leftRecordsPlanHash = (await settleLeft(true, () => ""))?.pendingHash;
    if (dnssrv !== undefined) {
      const known = sharedRun?.address ?? (await readServerAddresses(deps.paths)).deployment;
      const before = await namesBeforeEdgeGoes(deps, {
        plan,
        changes: applied.plan?.changes ?? [],
        client: dnssrv,
        address: async () => known,
        command: rerun,
        phase,
        server: edgeServer,
        left,
        ours: pointedAt,
        planOnly: true,
      });
      dnsRecordsPlanHash = before?.pendingHash;
      // While an edge is being replaced, the outputs still name the old one.
      const edge = before === undefined ? await managedDnsEdge() : undefined;
      // Without an edge the records hold the server's address, and a server made anew gets another.
      const moves = appUnmade && plan.dns.edge === undefined;
      if (known !== undefined && plan.dns.edge !== undefined && edge === undefined) {
        follows(deps, later, {
          plan: "the records in OpsCrew Managed DNS",
          why: `The domain's records in OpsCrew Managed DNS follow once this infrastructure plan is applied, because they point at ${edgeProvider(plan.dns.edge).displayName}'s hostname: \`opscrew provision\` then shows their plan and asks for its approval separately.`,
        });
      } else if (known !== undefined && before === undefined && !moves) {
        // The server exists: the records plan and its hash, for `--approve` in a script.
        dnsRecordsPlanHash = (
          await syncDnssrvRecords(deps, {
            client: dnssrv,
            plan,
            address: known,
            ...(edge === undefined ? {} : { edge }),
            ours: pointedAt,
            planOnly: true,
            command: rerun,
            phase,
          })
        ).pendingHash;
      } else if (known === undefined || moves) {
        follows(deps, later, {
          plan: "the records in OpsCrew Managed DNS",
          why: "The domain's records in OpsCrew Managed DNS follow once this infrastructure plan is applied, because they point at the server's address: `opscrew provision` then shows their plan and asks for its approval separately.",
        });
      }
    }
    const waiting = certificateLaterHosts(plan);
    const waitingAt = proxyingEdge(plan);
    if (waiting.length > 0 && waitingAt !== undefined) {
      const { displayName } = edgeProvider(waitingAt);
      follows(deps, later, {
        plan: `the infrastructure plan for ${displayName}'s certificate`,
        why: `A second infrastructure plan for ${displayName}'s certificate of ${listText(waiting)} follows once the records point there, because ${displayName} issues it only then: \`opscrew provision\` waits for the records, shows the plan and asks for its approval separately. Until it is applied, HTTPS doesn't work there.`,
      });
    }
    let hostPlanHash: string | undefined;
    /** The app's server the user owns has setup changes to apply first. */
    let appPending = false;
    const pending = (applied.plan?.changes.length ?? 0) > 0;
    const there = appUnmade
      ? { crashLoop: false, autoscale: false, linuxGsm: false }
      : creating
        ? recorded
        : await installed(notChecked);
    if (!ownRun && pending && tunnelChange(applied.plan?.changes ?? [], "delete")) {
      // The connector's removal goes before this plan: show it now, so both can be approved.
      appHost = await cloudConnector(true);
      hostPlanHash = appHost.hash;
      deps.reporter.info(
        `Approve both plans to apply them (\`${command} --approve ${applied.planHash} --approve ${hostPlanHash}\`, typing ${plan.app.name} to confirm): the change on the server goes first, because Cloudflare deletes a tunnel only after its connector has stopped.`,
      );
    }
    if (ownRun) {
      // The host plan can be shown now unless it needs a tunnel the plan has yet to create.
      const outputs = await currentOutputs(applied, engine, dir, engineEnv);
      const tunnelKnown =
        !usesTunnel(plan) ||
        (stringOutput(outputs, "tunnel_id") !== undefined &&
          !tunnelChange(applied.plan?.changes ?? []));
      if (tunnelKnown) {
        const host = await applyOwnHostPlan(deps, ownRun, {
          plan,
          outputs,
          deployPublicKey: deployKey.publicKeyOpenSsh,
          ...(options.passwordLogins !== undefined
            ? { passwordLogins: options.passwordLogins }
            : {}),
          planOnly: true,
          phase,
          command,
        });
        appHost = host;
        hostPlanHash = host.hash;
        appPending = host.plan.steps.some((step) => step.state === "change");
        if (leavingHome === undefined) {
          const planned = await previewLeftNames(deps, { plan, facts: ownRun.facts });
          for (const deletion of planned) {
            sayDeletion(deps, plan.app.name, {
              ...deletion,
              hostHash: appPending ? host.hash : undefined,
            });
          }
          if (planned.length > 0) {
            leavingHome = { recordsPlanHashes: planned.map(({ planHash }) => planHash) };
          }
        }
        linuxGsmHost = await applyOwnLinuxGsm(deps, {
          plan,
          remote: ownRun.session.remote,
          privilege: ownRun.facts.privilege,
          apply: ownRun.host.apply,
          phase,
          command,
          planOnly: true,
          hadLinuxGsm: there.linuxGsm,
          skipNativeToDockerNote: nativeToDockerNoteShown,
        });
      } else {
        appPending = true;
        follows(deps, later, {
          plan: "the host plan for your server",
          why: "The host plan for your server follows once this infrastructure plan is applied, because it needs the Cloudflare Tunnel's id. Applying it shows the host plan and asks for its approval separately (in scripts: run with `--approve` and this hash, then again with `--approve` and the host plan's hash).",
        });
        gameFollows();
      }
    } else if (creating) {
      appPending = true;
      if (ordersServer(plan)) follows(deps, later, orderedServerFollows());
      follows(deps, later, {
        plan: "the host plan for the new server",
        why: "The host plan for the new server follows once this infrastructure plan is applied and the server answers SSH: applying it shows the host plan and asks for its approval separately.",
      });
      gameFollows();
    } else if (sharedRun === undefined) {
      // The server's runner on a server OpsCrew created: its own host plan, shown and saved.
      appHost ??= await applyCloudRunner(ahead, {
        plan,
        services,
        phase,
        command,
        planOnly: true,
        later,
        repository: runnerRepository,
        keepsRunner: released,
      });
      hostPlanHash = appHost?.hash;
      const controller = { plan, services, phase, command, planOnly: true, later };
      for (const outcome of [
        await planStep(deps, unplanned, "The host plan for the game server's limits", () =>
          applyCloudGameAgent(ahead, {
            ...controller,
            hadGameAgent: hadGameAgent && !appUnmade,
          }),
        ),
        await planStep(deps, unplanned, "The crash-loop controller's host plan", () =>
          applyCloudCrashLoop(ahead, { ...controller, hadCrashLoop: there.crashLoop }),
        ),
        await planStep(deps, unplanned, "The host plan for the server's certificate", () =>
          originCertificateStep(ahead, {
            plan,
            zone: edgeZone,
            before: edgeBefore,
            server: () => appServer(plan, ahead),
            command,
            phase,
            planOnly: true,
            later,
          }),
        ),
      ]) {
        if (outcome !== undefined) cloudPlans.push(outcome);
      }
      linuxGsmHost = await applyCloudLinuxGsm(ahead, {
        plan,
        services,
        phase,
        command,
        planOnly: true,
        later,
        hadLinuxGsm: there.linuxGsm,
        skipNativeToDockerNote: nativeToDockerNoteShown,
      });
    }
    // The scheduled check's key on a server that exists: its host plan, shown and saved (a new
    // server gets it at its first boot, from the infrastructure plan).
    let checkKeyPlanHash: string | undefined;
    if (
      checkKey !== undefined &&
      !creating &&
      !createsServer(applied.plan?.changes ?? [], profile)
    ) {
      const server = await checkKeyServer(deps, {
        plan,
        services,
        ownRun,
        key: checkKey,
        repository,
        created: false,
      });
      if (server !== undefined) {
        checkKeyPlanHash = (
          await checkKeyStep(deps, {
            plan,
            key: checkKey,
            repository,
            server,
            command,
            phase,
            planOnly: true,
          })
        )?.hash;
      }
    }
    // The Cloudflare uptime Worker's plan, shown with its hash (applied at the check's step).
    const uptimePlans = await provisionUptime(ahead, uptime, {
      command,
      phase,
      planOnly: true,
      later,
    });
    // The environment's runner on the runner machines it leaves and on its own: their host plans,
    // shown and saved.
    const machines = released
      ? []
      : await provisionRunnerMachines(deps, {
          plan,
          services,
          phase,
          command,
          planOnly: true,
          repository: machineRepository,
        });
    const poolRecorded = (await readPoolRecord(deps.paths)) !== undefined;
    const poolUnread: NotChecked[] = [];
    const poolApproval =
      hadDeployment || poolRecorded
        ? await previewCreatedServers(deps, {
            ...leftPoolRemoval(plan),
            notChecked: poolUnread,
            asked,
          })
        : undefined;
    notChecked.push(
      ...poolUnread.map(
        (unread): NotChecked =>
          appUnmade && !poolRecorded
            ? { text: unread.text, noPlan: "the new server can't tell of a pool either" }
            : unread,
      ),
    );
    // The app's servers' own host plans (feature 018), then the storage server's (feature 076),
    // then the monitoring's (feature 020), shown and saved in apply order where the servers exist.
    const serverPlans = [
      ...(applied.serverFirewallPlans ?? []),
      ...cloudPlans,
      ...(await serverHostPlans(ahead, {
        ...serverPlansInput,
        plan,
        appPending,
        planOnly: true,
        later,
      })),
    ];
    if (storageServerOf(plan) !== undefined) {
      const storagePlanOnly = await storageServerHostPlans(ahead, plan, {
        ...serverPlansInput,
        outputs: await currentOutputs(applied, engine, dir, engineEnv),
        planOnly: true,
        later,
      });
      serverPlans.push(...storagePlanOnly.outcomes);
    }
    serverPlans.push(
      ...(await monitoringHostPlans(ahead, plan, {
        ...serverPlansInput,
        planOnly: true,
        later,
      })),
    );
    if (ownRun !== undefined && portainerWaitsForNetwork(plan, ownRun.facts)) {
      follows(deps, later, portainerOnNetwork(command));
    }
    // What a run that applies plans once the infrastructure is there and the servers answer.
    const after = await planAfterInfrastructure(
      ahead,
      {
        plan,
        pending,
        serverPending: appPending || appUnmade,
        unmade,
        creating,
        servers: serverPlansInput,
        edge: {
          edge: thirdPartyEdge,
          outputs: engineOutputs,
          address:
            sharedRun?.address ??
            ownRun?.address ??
            (await readServerAddresses(deps.paths)).deployment,
          command,
          fetch: services.edgeFetch,
        },
        encryption: encryptionInput,
        loadBalancer: { stage: lbStage, managed: lbManaged, healthGate: lbHealthGate },
        hadAutoscale: there.autoscale,
        hadCrashLoop: there.crashLoop,
        ...(previewsInput === undefined
          ? {}
          : {
              previews: {
                input: previewsInput,
                server: () => appServer(plan, ahead),
                certificatePending:
                  shared?.main !== undefined &&
                  bringsOriginTls(shared.main.plan, ctx.originTls?.hostnames ?? []),
              },
            }),
      },
      unplanned,
    );
    serverPlans.push(...after.outcomes);
    // The only change such a run applies, a script's lift of delete protection, keeps its approval.
    if (approvals.length > 0) plan = { ...plan, approvals: [...plan.approvals, ...approvals] };
    if (learned.zoneLearned || approvals.length > 0) {
      await writePlanIfChanged(deps, persisted(withoutFilledCaps(plan, uncapped)));
    }
    let lbCertDeletePlanHash: string | undefined;
    if (joining !== undefined && joining.last !== true) {
      const next = joining.after[0];
      follows(deps, later, {
        plan:
          next === undefined
            ? "the load balancer"
            : `server ${next} joining the private network, then the load balancer`,
        why: `Each running server joins the private network in a run of its own, because that restarts it: run \`${command}\` again after this plan is applied.`,
      });
    } else if (lbStage === "prepare") {
      follows(deps, later, {
        plan: "the switch of the traffic to the load balancer",
        why: "Managed load balancer cutover run 2 (health gate + DNS cutover) follows on a later `opscrew provision` after this prepare plan is applied and the deploy publishes port 18090.",
      });
    } else if (lbStage === "active" && lbHealthGate === "prepare") {
      const controllers =
        plan.scaling?.crashLoopRollback !== undefined && plan.scaling?.autoscale === undefined
          ? "the crash-loop rollback controller"
          : plan.scaling?.crashLoopRollback !== undefined
            ? "the autoscaler and crash-loop rollback controller"
            : "the autoscaler";
      follows(deps, later, {
        plan: `the switch of the load balancer health check to port 18091 and ${controllers}`,
        why: "Run 2 follows on a later `opscrew provision` after this prepare plan is applied and the deploy publishes port 18091 on every web server.",
      });
    } else if (lbStage === "rollback") {
      follows(deps, later, {
        plan: "the removal of the load balancer",
        why: "Managed load balancer removal run 2 (destroying the idle load balancer) follows on a later `opscrew provision` after this rollback plan is applied, the deploy unbinds port 18090, and DNS TTL (5 minutes) elapses.",
      });
    } else if (lbStage === "edge" && previousLb !== undefined && !pending) {
      const certDelPreview = await deleteLoadBalancerOriginCertificate(
        deps,
        plan,
        previousLb,
        services,
        { command, phase, requireApproval: true, planOnly: true },
      );
      lbCertDeletePlanHash = certDelPreview.planHash;
    }
    later.push(...unfinished(plan, phase));
    const typedNames = {
      ...after.typed,
      ...typedNamesOf([appHost, ...withLinuxGsm(serverPlans), ...machines]),
      ...(poolApproval?.confirm === undefined
        ? {}
        : { [poolApproval.hash]: { phrase: poolApproval.confirm, deletes: true } }),
    };
    return {
      ...(applied.planHash ? { planHash: applied.planHash } : {}),
      ...(lbCertDeletePlanHash === undefined
        ? {}
        : { loadBalancerCertificatePlanHash: lbCertDeletePlanHash }),
      ...(dnsRecordsPlanHash === undefined ? {} : { dnsRecordsPlanHash }),
      ...(leftRecordsPlanHash === undefined ? {} : { leftRecordsPlanHash }),
      ...after.fields,
      ...storageHash,
      ...cloudflareHash,
      ...leavingHashes(leavingHome),
      ...(hostPlanHash !== undefined ? { hostPlanHash } : {}),
      ...(checkKeyPlanHash !== undefined ? { checkKeyPlanHash } : {}),
      ...uptimePlans,
      ...(machines.length > 0 ? { runnerHostPlanHashes: machines.map((m) => m.hash) } : {}),
      ...serverHashes(serverPlans),
      ...(poolApproval === undefined ? {} : { poolPlanHash: poolApproval.hash }),
      ...(Object.keys(typedNames).length > 0 ? { typedNames } : {}),
      ...(firstKey?.confirm === undefined ? {} : { confirmRepository: firstKey.confirm }),
      ...(later.length > 0 ? { later } : {}),
      ...(notChecked.length > 0 ? { notChecked } : {}),
      applied: false,
      outputs: {},
    };
  }

  // 5a. A server OpsCrew created (074 design 8; 080 design 6): for a server ordered in a declared
  // provider location whose OS image id was not yet resolved, resolve it once from the newly
  // created server and apply a second hash-approved plan to rebuild it with the admin SSH key.
  // Then wait for SSH, pin its host key, record its login, and prepare it for the host plan below.
  if (creating) {
    applied = await rebuildOrdered(deps, {
      applied,
      main: {
        engine,
        dir,
        env: engineEnv,
        deployPlan: plan,
        files,
        command,
        phase,
        firewalls: services.firewalls,
        providerBackups: services.providerBackups,
        servers: (provider) => givenServers(cancel, provider),
      },
      services,
      saved: approveHash !== undefined,
      record: async (approval) => {
        approvals.push(approvalEntry(approval));
        await writePlanIfChanged(
          deps,
          persisted({ ...plan, approvals: [...plan.approvals, ...approvals] }),
        );
      },
    });
    const handed = await handOffCreated(deps, {
      plan,
      outputs: await currentOutputs(applied, engine, dir, engineEnv),
      known: createdState,
      hostKey: options.hostKey,
      services,
      phase,
      command,
    });
    try {
      ownRun = await prepareOwnServer(deps, {
        plan,
        options,
        services,
        deployPublicKey: deployKey.publicKeyOpenSsh,
        deployKeyFile: deployKey.privateKeyFile,
        phase,
        command,
        placesServices: phase === "provision",
        keepsRunner: released,
        inspected: handed,
        ...(cloudflare !== undefined ? { cloudflare } : {}),
      });
    } catch (error) {
      throw createdStop(plan, error);
    }
    serverPlansInput.ownRun = ownRun;
  }

  // 5b. Record managed cloud load balancer state for this run's single cutover stage (`prepare`,
  // `active`, `rollback`, or `edge` removal + deleting the uploaded provider certificate).
  // Public balancer IPv4 stays in OpenTofu outputs (never persisted in `opscrew/plan.yaml`).
  let lbServerPrivateIps: Record<string, string> = previousLb?.serverPrivateIps ?? {};
  if (joining !== undefined && joinStep !== undefined) {
    const outputs = await currentOutputs(applied, engine, dir, engineEnv);
    await recordExtraServers(deps, plan, outputs);
    const restarted = await joinStep.restart(applied.applied, outputs);
    if (restarted !== undefined) approvals.push(approvalEntry(restarted));
    const interfaces = await applyPrivateInterfaces(
      deps,
      plan,
      joining.privateIp === undefined ? {} : { [joining.server]: joining.privateIp },
      outputs,
      { plan, services, ownRun, extraOwn, command, phase, planOnly: false },
    );
    for (const { approval } of interfaces) {
      if (approval !== undefined) approvals.push(approvalEntry(approval));
    }
    await joinStep.healthy();
    plan = withJoined(plan, "join", outputs, joining.joins);
    await writePlanIfChanged(deps, persisted(plan));
  } else if (lbStage !== undefined && lbManaged) {
    if (lbStage === "edge" && previousLb !== undefined) {
      const certDel = await deleteLoadBalancerOriginCertificate(deps, plan, previousLb, services, {
        command,
        phase,
        requireApproval: !applied.applied,
      });
      if (certDel.approval !== undefined) approvals.push(approvalEntry(certDel.approval));
      const hadCert =
        previousLb.certificateId !== undefined || previousLb.certificateName !== undefined;
      if (applied.applied || certDel.deleted || !hadCert) {
        // The servers' filters go later in this run; one that stops there goes on with them next time.
        plan = withLoadBalancerRecord(plan, removedLoadBalancer(previousLb));
        await writePlanIfChanged(deps, persisted(plan));
      }
    } else {
      const stageOutputs = await currentOutputs(applied, engine, dir, engineEnv);
      const lbId = stringOutput(stageOutputs, "load_balancer_id") ?? previousLb?.id;
      if (lbStage === "prepare" || lbStage === "active") {
        lbServerPrivateIps = allocateLoadBalancerPrivateIps(plan) ?? {};
      }
      plan = withLoadBalancerRecord(
        plan,
        recordedLoadBalancer(plan, lbStage, {
          id: lbId,
          certificateId: lbCert?.certificateId ?? previousLb?.certificateId,
          certificateName:
            lbCert?.certificateName ??
            previousLb?.certificateName ??
            (usesManagedLoadBalancer(plan) && uploadsCertificate(plan)
              ? loadBalancerCertificateName(plan)
              : undefined),
          certificateSha256: lbCert?.certificateSha256 ?? previousLb?.certificateSha256,
          serverPrivateIps: lbServerPrivateIps,
          rollbackAt: lbStage === "rollback" ? deps.clock.now().toISOString() : undefined,
          healthGate: lbHealthGate,
        }),
      );
      plan = withJoined(plan, lbStage, stageOutputs);
      await writePlanIfChanged(deps, persisted(plan));
    }
  }

  // 6. Record the deployment: the server's address in the local state (never in the repository),
  // the apply and the domain URL in the plan.
  let address: ServerAddress | undefined;
  if (sharedRun !== undefined) {
    // Another environment's server: its address stays that environment's, never recorded here.
    address = sharedRun.address;
  } else if (ownRun) {
    // Right after the infrastructure apply, as for cloud servers: the DNS records now point at this
    // address (none in tunnel mode), and a later switch's removal plan needs it.
    address = ownRun.address;
    await recordServerAddress(deps.paths, address);
    const connection = ownRun.session.connection;
    if (
      address !== undefined &&
      (connection.publicIpv4 !== address.ipv4 || connection.publicIpv6 !== address.ipv6)
    ) {
      const { publicIpv4: _v4, publicIpv6: _v6, ...rest } = connection;
      await recordOwnServer(deps.paths, {
        ...rest,
        publicIpv4: address.ipv4,
        ...(address.ipv6 !== undefined ? { publicIpv6: address.ipv6 } : {}),
      });
    }
  } else {
    address =
      addressFromOutputs(applied.outputs) ??
      (await serverAddress(deps, plan, { engine: async () => engine, engineEnv }));
    if (address === undefined) {
      throw new OpsCrewError("ENGINE_FAILED", "The server's address is unknown after the apply.", {
        hint: "Run `opscrew provision` again; it reads the address from the infrastructure state.",
      });
    }
    await recordServerAddress(deps.paths, address);
  }
  // The extra cloud servers' addresses, local only as the app server's.
  await recordExtraServers(deps, plan, applied.outputs);
  // Without a domain the output is `http://<server IP>`, which is not committed.
  const outputUrl = stringOutput(applied.outputs, "url");
  // An apply whose run stopped before recording it (setting a firewall after it failed, say) is
  // recorded now: the state holds the deployment, though nothing new was applied (026 R8).
  const applyUnrecorded =
    !applied.applied &&
    plan.deployment.lastApplyAt === undefined &&
    Object.keys(applied.outputs).length > 0;
  // The one-time fee the provider charged for the server: when this apply created (or replaced)
  // it, or, after a first apply that made it and stopped before it was recorded, when this run
  // records the deployment's first apply (031 US4).
  const created = createsServer(applied.plan?.changes ?? [], profile);
  const firstApply = plan.deployment.lastApplyAt === undefined;
  const firstRecord = firstApply && (applied.applied || applyUnrecorded);
  const setupFee =
    isCloudTarget(plan.target) && ((applied.applied && created) || firstRecord)
      ? await setupFeeOf(
          deps,
          plan.target,
          deps.clock.now().toISOString(),
          plan.cost.monthly.currency,
        )
      : undefined;
  const recordOf = deploymentRecord(deps, {
    plan,
    url: await deployedUrl(deps, plan, outputUrl),
    iac: applied,
    approvals,
    setupFee,
  });
  // With what later steps change in the plan, such as a mesh filter, a move they record or the keys
  // `app` makes for its servers on demand (100).
  const record = (otherApplied: boolean) => recordOf(otherApplied, plan);
  plan = record(applyUnrecorded);
  await writePlanIfChanged(deps, persisted(plan));

  // Names left at an edge that an earlier run took them off: no infrastructure plan was due now.
  await settleLeft(
    false,
    ({ names, displayName, edge }) =>
      `The records of ${listText(names)} still point at ${displayName}, which ${edge === undefined ? "stops serving them with the next deploy" : "no longer serves them"}.`,
  );

  // Said once: the outdated record has no more to tell. Behind an edge the next lines write it anew.
  if (doubtful !== undefined) await recordDnssrvEdge(deps.paths, plan, undefined);
  if (doubtfulHere !== undefined) await recordServedNames(deps.paths, plan, undefined);

  // The DNS moved elsewhere and the same edge stays: a later run has to find its names again.
  if (stillServed !== undefined && stillServed.domain === plan.dns.domain) {
    const { id, domain, www, ...edge } = stillServed;
    const at = { dns: { ...plan.dns, domain, www, edge: id as DeployPlan["dns"]["edge"] } };
    await recordDnssrvEdge(deps.paths, at, edge);
  }

  // 6a. OpsCrew Managed DNS (#187): the domain's records, now that the server's address is known
  // and the apply is recorded (a refused or failed records plan never loses that record), through
  // a records plan of their own approved by its hash.
  if (dnssrv !== undefined && address !== undefined) {
    const notYet = `The server is set up; only its records in OpsCrew Managed DNS are not written yet.${closedServerNote(plan)}`;
    try {
      const edge = await managedDnsEdge();
      await recordDnssrvEdge(deps.paths, plan, edge);
      replacedNames(
        await syncDnssrvRecords(deps, {
          client: dnssrv,
          plan,
          address,
          ...(edge === undefined ? {} : { edge }),
          ours: pointedAt,
          planOnly: false,
          command: rerun,
          phase,
          unchanged: notYet,
        }),
      );
    } catch (error) {
      // After the apply, never "nothing was changed": the server exists.
      if (!(error instanceof OpsCrewError) || error instanceof PlanRefusedError) throw error;
      const said = error.message.replace(
        /\s*Nothing(?: in OpsCrew Managed DNS)? was changed\./g,
        "",
      );
      throw new OpsCrewError(error.code, said.includes(notYet) ? said : `${said} ${notYet}`, {
        hint: error.hint ?? `Run \`${rerun}\` again to write them.`,
      });
    }
  }

  // 6b. How the edge provider proves itself to the server (ADR 0038 D6): its secret header or its
  // client certificate, approved by hash and set through its API, never in Terraform state.
  const { token: edgeOriginTokenValue } = await edgeOriginStep(deps, {
    plan,
    edge: thirdPartyEdge,
    outputs: engineOutputs,
    address,
    command,
    fetch: services.edgeFetch,
  });

  let secretsTarget: {
    host: string;
    knownHosts: string;
    tunnel?: { serviceTokenId: string; serviceTokenSecret: string };
  };
  let host: HostPlanOutcome | undefined;
  let there = recorded;
  if (sharedRun !== undefined) {
    // 7 (another environment's server): GitHub's machines reach it as that environment's do.
    secretsTarget = { host: sharedRun.reach.host, knownHosts: sharedRun.reach.knownHosts };
  } else if (ownRun) {
    // 7 (own server). Host plan → policy → host-apply approval by its hash → apply.
    const outputs = await currentOutputs(applied, engine, dir, engineEnv);
    host = await applyOwnHostPlan(deps, ownRun, {
      plan,
      outputs,
      deployPublicKey: deployKey.publicKeyOpenSsh,
      ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
      phase,
      command,
    });
    if (host.approval) approvals.push(approvalEntry(host.approval));
    await deleteLeftNames(deps, { plan, facts: ownRun.facts, command, phase });
    // The server changed before the removal already when that deleted the tunnel.
    let hostApplied = host.applied || earlyHost?.applied === true;
    plan = record(hostApplied);
    await writePlanIfChanged(deps, persisted(plan));
    there = await installed();
    // 7 (own server, bare-metal LinuxGSM): separate hash-approved host plan so both approvals are recorded.
    linuxGsmHost = await applyOwnLinuxGsm(deps, {
      plan,
      remote: ownRun.session.remote,
      privilege: ownRun.facts.privilege,
      apply: ownRun.host.apply,
      phase,
      command,
      hadLinuxGsm: there.linuxGsm,
      skipNativeToDockerNote: nativeToDockerNoteShown,
    });
    if (linuxGsmHost?.approval) {
      approvals.push(approvalEntry(linuxGsmHost.approval));
      hostApplied = hostApplied || linuxGsmHost.applied;
      plan = record(hostApplied);
      await writePlanIfChanged(deps, persisted(plan));
    }
    host = { ...host, applied: hostApplied };
    secretsTarget = ownDeployTarget(deps, ownRun, { plan, outputs });
  } else {
    const ipv4 = (address as ServerAddress).ipv4;
    // 7. Wait for the server and pin its SSH host key (over the private network once public SSH
    // is closed, where the deploy reaches it then).
    const network = await networkReach(deps, plan, APP_SERVER, ipv4, services.remote);
    // An app that is off or lost can't delete its servers on demand, and the wait below ends the run.
    const poolGone = await removeLeftPoolOfSilentApp(deps, leftPoolRemoval(plan));
    if (poolGone.length > 0) {
      approvals.push(...poolGone.map(approvalEntry));
      plan = record(false);
      await writePlanIfChanged(deps, persisted(plan));
    }
    const repair = appServerRepair(deps, plan, {
      phase,
      outputs: applied.outputs,
      services,
      firstBoot: {
        sshPublicKey: ctx.deploySshPublicKey.trim(),
        checkKeyLine: ctx.checkKeyLine,
        packages: ctx.firstBootPackages,
      },
      command: rerun,
    });
    const pinned = await readyNewServer(deps, {
      host: ipv4,
      server: "server",
      profile,
      keyFile: deployKey.privateKeyFile,
      again: continuesHint(command),
      services,
      ...(network !== undefined ? { network } : {}),
      ...(repair !== undefined ? { repair } : {}),
    });
    secretsTarget = { host: network?.host ?? ipv4, knownHosts: pinned.knownHostsLines };
    // 7b. The server's runner (or its removal): its own host plan, as deploy.
    host = await applyCloudRunner(deps, {
      plan,
      services,
      phase,
      command,
      repository: runnerRepository,
      keepsRunner: released,
    });
    if (host?.approval) {
      approvals.push(approvalEntry(host.approval));
      plan = record(host.applied);
      await writePlanIfChanged(deps, persisted(plan));
    }
    there = await installed();
    // 7b-2. Game-server standing approval bounds manifest (ADR 0043 D1): root-owned host plan.
    const gameAgentHost = await applyCloudGameAgent(deps, {
      plan,
      services,
      phase,
      command,
      hadGameAgent,
    });
    if (gameAgentHost?.approval) {
      approvals.push(approvalEntry(gameAgentHost.approval));
      plan = record(gameAgentHost.applied || host?.applied === true);
      await writePlanIfChanged(deps, persisted(plan));
    }
    // 7b-2b. Bare-metal LinuxGSM game-server runtime (ADR 0043, feature 082): root-owned host plan.
    linuxGsmHost = await applyCloudLinuxGsm(deps, {
      plan,
      services,
      phase,
      command,
      hadLinuxGsm: there.linuxGsm,
      skipNativeToDockerNote: nativeToDockerNoteShown,
    });
    if (linuxGsmHost?.approval) {
      approvals.push(approvalEntry(linuxGsmHost.approval));
      plan = record(
        linuxGsmHost.applied || gameAgentHost?.applied === true || host?.applied === true,
      );
      await writePlanIfChanged(deps, persisted(plan));
    }
    // 7b-3. Crash-loop auto-rollback controller (ADR 0042 Follow-up PR 3): hash-approved host plan.
    const crashLoopHost = await applyCloudCrashLoop(deps, {
      plan,
      services,
      phase,
      command,
      hadCrashLoop: there.crashLoop,
    });
    if (crashLoopHost?.approval) {
      approvals.push(approvalEntry(crashLoopHost.approval));
      plan = record(
        crashLoopHost.applied ||
          linuxGsmHost?.applied === true ||
          gameAgentHost?.applied === true ||
          host?.applied === true,
      );
      await writePlanIfChanged(deps, persisted(plan));
    }
  }
  // 7b-4. Encryption at rest (feature 081, T8114, ADR 0044): sets up the LUKS2 container,
  // installs the forced-command unlock key, writes GitHub environment secrets & recovery copy
  // before formatting, moves existing data in when enabling on a deployed app, or moves data out
  // and removes encryption artifacts when encryption is turned off.
  const encryption = await dataEncryptionStep(deps, { ...encryptionInput, plan });
  for (const approval of encryption.approvals) approvals.push(approvalEntry(approval));
  if (encryption.applied) {
    plan = record(true);
    await writePlanIfChanged(deps, persisted(plan));
  }
  // 7c. The environment's runner: removed from each runner machine it left, then installed on its
  // own (`runner: host`), each machine's host plan approved by its hash; the server is ready for
  // the deploy job's SSH from there now.
  // Where the plan has no runner any more, they go only once the app can be released without them.
  let machines: HostPlanOutcome[] = [];
  const runnerMachines = async () => {
    machines = await provisionRunnerMachines(deps, {
      plan,
      services,
      phase,
      command,
      repository: machineRepository,
    });
    const machineApprovals = machines.flatMap((m) => (m.approval ? [m.approval] : []));
    if (machineApprovals.length > 0) {
      for (const approval of machineApprovals) approvals.push(approvalEntry(approval));
      plan = record(machines.some((m) => m.applied) || host?.applied === true);
      await writePlanIfChanged(deps, persisted(plan));
    }
  };
  if (!released) await runnerMachines();

  // 7c-2. Servers on demand that the plan doesn't have any more (feature 100): deleted while `app`
  // still reaches them over the private network, and before anything is installed in their place.
  if (hadDeployment || (await readPoolRecord(deps.paths)) !== undefined) {
    const removed = await removeCreatedServers(deps, { ...leftPoolRemoval(plan), asked });
    if (removed.length > 0) {
      for (const approval of removed) approvals.push(approvalEntry(approval));
      plan = record(true);
      await writePlanIfChanged(deps, persisted(plan));
    }
  }

  // 7d. The extra servers OpsCrew created: ready, their host keys pinned, as the app's server. Then
  // the servers' own host plans, each approved by its own hash: an extra own server's removal or
  // setup, and each server's private network before any deploy publishes a port on it; then the
  // monitoring's (feature 020).
  const cloudReach = await readyExtraServers(deps, {
    plan,
    keyFile: deployKey.privateKeyFile,
    command,
    services,
  });
  // The balancer's private network on each server that leaves its interface to OpsCrew (126, D12),
  // before the filter on its address and before a deploy publishes a port on it.
  const interfacePlans =
    lbStage === "prepare" || lbStage === "active"
      ? await applyPrivateInterfaces(
          deps,
          plan,
          lbServerPrivateIps,
          await currentOutputs(applied, engine, dir, engineEnv),
          { ...serverPlansInput, plan, planOnly: false },
        )
      : [];
  const lbFilterPlans =
    lbStage === "prepare" || lbStage === "active"
      ? await applyLoadBalancerPrivateFilters(deps, plan, "install", lbServerPrivateIps, {
          ...serverPlansInput,
          plan,
          planOnly: false,
        })
      : lbStage === "edge" && hasPrivateFilters(previousLb)
        ? await applyLoadBalancerPrivateFilters(deps, plan, "remove", lbServerPrivateIps, {
            ...serverPlansInput,
            plan,
            planOnly: false,
          })
        : [];
  const baseServerPlans = await serverHostPlans(deps, {
    ...serverPlansInput,
    plan,
    appPending: false,
    planOnly: false,
  });
  // 7d-1. The kernel settings of `tuning` on the servers OpsCrew created (106); a server of the
  // user's got them in its own host plan. Which servers have any is written down first, so a run
  // that stops here is taken back when the plan doesn't ask for them any more.
  plan = withTuned(plan, [...new Set([...(plan.deployment.tuned ?? []), ...tunedServers(plan)])]);
  await writePlanIfChanged(deps, persisted(plan));
  const tuningPlans = await tuneCreatedServers(deps, { plan, services, phase, command });
  plan = withTuned(plan);
  await writePlanIfChanged(deps, persisted(plan));
  const ownReach: ServerReach[] = [];
  for (const run of extraOwn) ownReach.push(await extraOwnReach(deps, run));
  const serverReach = [...cloudReach, ...ownReach];
  const storageServerResult =
    storageServerOf(plan) === undefined
      ? { outcomes: [], keysWritten: false }
      : await storageServerHostPlans(deps, plan, {
          ...serverPlansInput,
          outputs: await currentOutputs(applied, engine, dir, engineEnv),
          serverReach,
          planOnly: false,
        });
  const serverPlans = [
    ...baseServerPlans,
    ...tuningPlans,
    ...storageServerResult.outcomes,
    ...interfacePlans,
    ...lbFilterPlans,
    ...(await monitoringHostPlans(deps, plan, { ...serverPlansInput, planOnly: false })),
  ];
  const filteredMeshPlan = markMeshNodesFiltered(plan, serverPlans);
  if (filteredMeshPlan !== plan) {
    plan = filteredMeshPlan;
    await writePlanIfChanged(deps, persisted(plan));
    deps.reporter.info(
      `OpsCrew's mesh network filter on tailscale0 is now active; run \`${command}\` once more to publish private services on the tailnet addresses.`,
    );
  }
  if (ownRun !== undefined && portainerWaitsForNetwork(plan, ownRun.facts)) {
    deps.reporter.info(portainerOnNetwork(command).why);
  }
  if (serverPlans.some((outcome) => outcome.approval !== undefined)) {
    for (const outcome of serverPlans) {
      // An extra server's setup is kept as that server's (`lastServerSetup`), never among the
      // plan's approvals, where it would read as the app's server's last setup.
      const setup = outcome.plan.steps.some((step) => step.id === "sshd");
      if (outcome.approval && !setup) approvals.push(approvalEntry(outcome.approval));
    }
    plan = record(serverPlans.some((outcome) => outcome.applied) || host?.applied === true);
    await writePlanIfChanged(deps, persisted(plan));
  }

  // 7d-2. Bounded autoscaling controller (ADR 0042 Follow-up PR 6, v1 kept pool): runs after
  // extra servers are ready and joined to WireGuard so copy-control SSH keys and known_hosts pin
  // over the private network.
  const scalingNext: string[] = [];
  const autoscaleHosts =
    lbHealthGate === "prepare"
      ? []
      : await applyAutoscaleController(deps, {
          plan,
          services,
          phase,
          command,
          pool,
          next: scalingNext,
          hadAutoscale: there.autoscale,
          deferLeftCopyKeys:
            (plan.scaling?.crashLoopRollback !== undefined || there.crashLoop) &&
            (appCopyServers(plan).length > 0 || (plan.servers?.length ?? 0) > 0),
          serverReach,
          link: {
            save: async (keys) => {
              plan = withSlotKeys(plan, keys);
              await writePlanIfChanged(deps, persisted(plan));
            },
            server: (linked, name) =>
              serverForNetwork(deps, { ...serverPlansInput, plan: linked }, name),
          },
        });
  if (autoscaleHosts.some((outcome) => outcome.approval !== undefined)) {
    for (const outcome of autoscaleHosts) {
      if (outcome.approval) approvals.push(approvalEntry(outcome.approval));
    }
    plan = record(autoscaleHosts.some((outcome) => outcome.applied) || host?.applied === true);
    await writePlanIfChanged(deps, persisted(plan));
  }

  // 7d-2b. Multi-server crash-loop rollback controller (Feature 115, ADR 0042 Amendment):
  // installs `opscrew-copy-control` v8 on every kept copy and the multi-server controller on `app`
  // once extra servers have joined the private WireGuard network (and cleans up leftover copy keys
  // after both controllers are updated, including when the last kept copy is removed).
  const runMultiCrashLoop =
    (appCopyServers(plan).length > 0 ||
      ((plan.scaling?.crashLoopRollback !== undefined || there.crashLoop) &&
        (plan.servers?.length ?? 0) > 0)) &&
    !(lbHealthGate === "prepare" && plan.scaling?.crashLoopRollback !== undefined);
  const crashLoopHosts = !runMultiCrashLoop
    ? []
    : await applyMultiServerCrashLoop(deps, {
        plan,
        services,
        phase,
        command,
        hadCrashLoop: there.crashLoop,
        serverReach,
      });
  if (crashLoopHosts.some((outcome) => outcome.approval !== undefined)) {
    for (const outcome of crashLoopHosts) {
      if (outcome.approval) approvals.push(approvalEntry(outcome.approval));
    }
    plan = record(crashLoopHosts.some((outcome) => outcome.applied) || host?.applied === true);
    await writePlanIfChanged(deps, persisted(plan));
  }

  // 7d-3. A third-party edge (#599, #607): the server's certificate through the
  // domain's DNS, before the deploy brings the site that serves it; then the certificate the edge
  // issues only now that the names point at it, an infrastructure plan of its own.
  if (!ownServer) {
    const certificate = certificateDone
      ? undefined
      : await originCertificateStep(deps, {
          plan,
          zone: edgeZone,
          before: edgeBefore,
          server: () => appServer(plan),
          command,
          phase,
        });
    if (certificate?.approval) {
      approvals.push(approvalEntry(certificate.approval));
      plan = record(certificate.applied || host?.applied === true);
      await writePlanIfChanged(deps, persisted(plan));
    }
    await edgeCertificateStep(deps, {
      plan,
      address,
      services,
      command: rerun,
      settledAt,
      save: async (change) => {
        plan = change(plan);
        await writePlanIfChanged(deps, persisted(plan));
        return plan;
      },
      apply: async (next, notes) => {
        const again = rendered.map((file) =>
          file.path === rootMainFile(next)
            ? (renderInfra(next, ctx).find(({ path }) => path === file.path) ?? file)
            : file,
        );
        await writeRenderedFiles(
          root,
          again.filter((file) => file.path === rootMainFile(next)),
          { version: deps.version },
        );
        const second = await planAndApply(deps, {
          engine,
          dir,
          env: engineEnv,
          deployPlan: next,
          files: again,
          command,
          phase,
          firewalls: services.firewalls,
          providerBackups: services.providerBackups,
          servers: (provider) => givenServers(cancel, provider),
          planMade: async (made) => requireOnlyEdge(made.changes, rerun),
          approvalNotes: notes,
          afterApply: async (_saved, approval) => {
            if (approval === undefined) return;
            approvals.push(approvalEntry(approval));
            plan = record(true);
            await writePlanIfChanged(deps, persisted(plan));
          },
        });
        if (Object.keys(second.outputs).length > 0)
          applied = { ...applied, outputs: second.outputs };
      },
    });
  }

  // 7e. A preview environment: the previews' recipe on its server, the standing approval GitHub
  // Actions acts under (plan.md "7."), its own host plan approved by its hash with the typed name.
  let previewsHost: Awaited<ReturnType<typeof applyPreviewsHostPlan>> | undefined;
  if (previewsInput !== undefined) {
    previewsHost = await applyPreviewsHostPlan(deps, plan, {
      ...previewsInput,
      server: await appServer(plan),
    });
    if (previewsHost.tls?.approval) {
      approvals.push(approvalEntry(previewsHost.tls.approval));
    }
    if (previewsHost.approval) {
      approvals.push(approvalEntry(previewsHost.approval));
    }
    if (previewsHost.approval || previewsHost.tls?.approval) {
      plan = record(previewsHost.applied || host?.applied === true);
      await writePlanIfChanged(deps, persisted(plan));
    }
  }

  // The app's settings on its server say where a moving service is: a window that already switched
  // them drives the secrets below (never the old copy's address again), and `switched` is saved
  // only once the secret holds the new one.
  const unrecorded = plan;
  if (options.secrets !== false) plan = await recordSwitchedMove(deps, plan, services);

  // 8–9. Production environment and GitHub Actions secrets; a preview environment's workflow gets
  // only the server's address and host key, the preview key and the build values.
  /** The recovery copy, when the off-server copy's secret needed it first (D11). */
  let recoveryCopy: RecoveryCopy | undefined;
  const secretsStored = await deploySecretsStep(deps, {
    store: options.secrets !== false,
    plan,
    save: async () => {
      if (previewEnv !== undefined && previewKey !== undefined) {
        const build = previewEnv.build.names;
        const previewSecrets = previewDeploySecrets({
          ...secretsTarget,
          key: previewKey,
          env: previewEnv,
        });
        const about = `The SSH key is the preview key, which can run only the preview command on the preview server; the environment's deploy key stays on this computer. The previews' build values: ${build.length > 0 ? build.join(", ") : "none"}.`;
        if (gitPlatform !== undefined) {
          await setPlatformDeploySecrets(deps, gitPlatform, plan, {
            secrets: previewSecrets,
            variableNames: build,
            environment: platformSecretsScope(plan),
            branch: plan.cicd.branch,
            phase,
            about,
          });
        } else {
          await setDeploySecrets(deps, github as GitHubSetup, plan, previewSecrets, build, phase, {
            about,
          });
        }
        return;
      }
      // R2's key is a token the user limits to the bucket, so it comes now that the bucket exists.
      const key =
        bucket === undefined
          ? undefined
          : (storageKey ??
            (await requireStorageKey(deps, plan, services, {
              command,
              already: `The bucket ${bucket.bucket} exists; the deploy secrets are not stored yet.`,
              ...(cloudflare?.accountId === undefined ? {} : { account: cloudflare.accountId }),
              ...(options.rotateStorageKey === true ? { rotate: true } : {}),
            })));
      // A switch's snapshot, now that every plan applied before it is approved (047).
      await extras.beforeSwitch?.();
      // Without a domain, host lists (`ALLOWED_HOSTS`) hold the address recorded in local state.
      const environment = await buildAppEnvironment(deps, plan, services, address?.ipv4, {
        ...(key === undefined ? {} : { storage: storageLogin(plan, key, cloudflare) }),
        ...(storageServerResult.storageServerEnv === undefined
          ? {}
          : { storageServer: storageServerResult.storageServerEnv }),
      });
      // The off-server copy's env file, naming the recovery copy's age recipient, whose key this
      // makes first when there is none yet (D11).
      const offsiteAlready =
        backupsBucket === undefined
          ? "The deploy secrets are not stored yet."
          : `The bucket ${backupsBucket.bucket} exists; the deploy secrets are not stored yet.`;
      const copy =
        offsite === undefined || github === undefined
          ? undefined
          : await offsiteSetup(deps, plan, services, {
              github,
              ...(recovery !== undefined ? { recovery } : {}),
              key: offsiteKey,
              cloudflare,
              command,
              already: offsiteAlready,
              ...(options.rotateStorageKey === true ? { rotate: true } : {}),
            });
      // On the user's own bucket or SFTP machine, each server with data writes and deletes a test
      // file there first, as its copies will: a refusal stops before the deploy secrets.
      if (copy !== undefined) {
        await checkOffsiteWriteOnServers(deps, plan, services, copy.values, {
          already: offsiteAlready,
          command,
        });
      }
      recoveryCopy = copy?.recoveryCopy;
      const basicAuthEntry = await requireBasicAuthSecret(deps, plan);
      const secretValues = deploySecrets({
        plan,
        host: secretsTarget.host,
        privateKey: deployKey.privateKeyOpenSsh,
        knownHosts: secretsTarget.knownHosts,
        ...(copy !== undefined ? { offsite: offsiteEnvFile(copy.values) } : {}),
        environment,
        ...(secretsTarget.tunnel !== undefined ? { tunnel: secretsTarget.tunnel } : {}),
        ...(ctx.originTls !== undefined ? { originTls: originTlsSecret(site.values) } : {}),
        ...(edgeOriginTokenValue !== undefined ? { edgeOriginToken: edgeOriginTokenValue } : {}),
        ...(basicAuthEntry !== undefined ? { basicAuth: basicAuthEntry } : {}),
        ...(serverReach.length > 0 ? { servers: serverReach } : {}),
      });
      const onServer = secretsOnServer(plan);
      const rest = onServer
        ? ({ restOnServer: true, about: REST_ON_SERVER } as const)
        : ({} as const);
      const atHost = async () => {
        // No pipeline builds or deploys the app, so nothing of it is read there.
        if (released) return;
        if (gitPlatform !== undefined) {
          // Where the host and known_hosts are pinned directly into the pipeline file, a run-time
          // variable can never redirect deploys; omit OPSCREW_HOST/OPSCREW_KNOWN_HOSTS.
          const platformSecrets = pinsServerAddress(plan)
            ? Object.fromEntries(
                Object.entries({ ...secretValues, ...registryLogin }).filter(
                  ([k]) => k !== DEPLOY_SECRETS.host && k !== DEPLOY_SECRETS.knownHosts,
                ),
              )
            : { ...secretValues, ...registryLogin };
          await setPlatformDeploySecrets(deps, gitPlatform, plan, {
            secrets: platformSecrets,
            variableNames: environment.names,
            environment: platformSecretsScope(plan),
            branch: plan.cicd.branch,
            protected: true,
            phase,
            ...rest,
          });
        } else {
          await setDeploySecrets(
            deps,
            github as GitHubSetup,
            plan,
            secretValues,
            environment.names,
            phase,
            rest,
          );
        }
      };
      const host = gitPlatform ?? (github as GitHubSetup);
      const move = { command, phase, services };
      if (!onServer) {
        await atHost();
        await endMoveBack(deps, plan, host, move);
        return;
      }
      await provisionServerSecrets(deps, plan, {
        ctx,
        secrets: secretValues,
        variableNames: environment.names,
        atHost,
        ...move,
      });
      if (!released) await removeHostCopies(deps, plan, host, move);
    },
    where: { host: secretsTarget.host, owner: repoCoords.owner, repo: repoCoords.repo },
    noun: "server",
  });
  if (plan !== unrecorded) await writePlanIfChanged(deps, persisted(plan));

  // 9b. The Cloudflare uptime Worker's entry, on every platform; then the scheduled check: its key
  // on the server (a host plan of its own, approved by its hash) where it reads the disk over SSH,
  // then its secrets.
  // A server this apply created got the key at its first boot (`created`).
  const keyServer =
    checkKey === undefined || github === undefined
      ? undefined
      : await checkKeyServer(deps, { plan, services, ownRun, key: checkKey, repository, created });
  const checkHost = await provisionCheck(deps, {
    plan,
    github,
    ...(checkKey !== undefined ? { key: checkKey } : {}),
    ...(keyServer !== undefined
      ? {
          server: {
            ...keyServer,
            reach: {
              host: secretsTarget.host,
              port: ownRun?.sshPort ?? 22,
              user: "deploy",
              knownHosts: secretsTarget.knownHosts,
            },
          },
        }
      : {}),
    storeSecrets: options.secrets !== false,
    services,
    uptime,
    command,
    phase,
  });
  if (checkHost?.approval) {
    approvals.push(approvalEntry(checkHost.approval));
    plan = record(checkHost.applied || host?.applied === true);
    await writePlanIfChanged(deps, persisted(plan));
  }

  // 9c. The old pipeline of an environment its user releases now (feature 123): its runner, the Git
  // host's secrets and the deploy key it had, once the server can take a release. The file goes below.
  const offPipeline = { host: gitPlatform ?? (github as GitHubSetup), services, phase, command };
  if (released && secretsStored && options.secrets !== false) {
    recoveryCopy =
      (await takePipelineAway(deps, plan, {
        ...offPipeline,
        removeRunners: async (there) => {
          if (there && ownServer) {
            await ownHostPlans(deps, plan, command, {
              provision: services,
              engine: async () => engine,
            })({ server: APP_SERVER, deployKey: deployKey.publicKeyOpenSsh });
          } else if (there) {
            const removed = await applyCloudRunner(deps, {
              plan,
              services,
              phase,
              command,
              repository: runnerRepository,
            });
            if (removed?.approval) approvals.push(approvalEntry(removed.approval));
          }
          await runnerMachines();
        },
      })) ?? recoveryCopy;
  }

  // Where each service runs, once verify saw a deploy succeed and no move is under way.
  plan = withPlacement(plan);

  // Pin the server's non-secret host and SSH known_hosts directly into the pipeline file, where its
  // Git host needs that, before committing, so no run-time pipeline variable can redirect a deploy.
  // When the post-apply target differs from the pre-apply target (first run, replaced server, or
  // rotated host key):
  // - If this run already approved and wrote the workflow, rewrite it and update its remembered
  //   approved artifact digest.
  // - If step 4 saw no change because disk matched OpsCrew's pre-apply render, approve and write
  //   the newly pinned copy through `approveAndWriteRenderedFiles` so the repin is never skipped.
  // - Never overwrite a declined hand-edited copy.
  const pinnedTargetChanged =
    pinnedTarget === undefined ||
    pinnedTarget.host !== secretsTarget.host ||
    pinnedTarget.knownHosts.trim() !== secretsTarget.knownHosts.trim();
  if (pinsServerAddress(plan) && pinnedTargetChanged) {
    const [pinnedWorkflow] = renderWorkflowFiles(plan, {
      ...ctx,
      pinnedTarget: { host: secretsTarget.host, knownHosts: secretsTarget.knownHosts },
    });
    if (writtenFiles.some((file) => file.path === plan.cicd.workflowPath)) {
      const [writtenPinned] = await writeRenderedFiles(deps.paths.root, [pinnedWorkflow], {
        version: deps.version,
      });
      if (writtenPinned !== undefined) updateApprovedArtifact(deps.approvals, writtenPinned);
    } else {
      const preApplyWorkflow = files.find((file) => file.path === plan.cicd.workflowPath);
      const onDisk = await readTextIfExists(join(deps.paths.root, plan.cicd.workflowPath));
      if (
        onDisk !== undefined &&
        preApplyWorkflow !== undefined &&
        sameRenderedCopy(onDisk, prepareRenderedFile(preApplyWorkflow, onDisk, deps.version))
      ) {
        await approveAndWriteRenderedFiles(deps, deps.paths.root, [pinnedWorkflow], {
          what: "the deploy workflow",
          note: pinnedAddressNote(plan),
          refused: `Stopped without updating the ${gitPlatformByCicdProvider(plan.cicd.provider).displayName} deploy pipeline to the new server address and host key. Infrastructure changes already applied remain in place.`,
        });
      }
    }
  }

  // Everything of the load balancer's stage is done but the files the deploy needs: the plan they are
  // published with has a finished record, and a run that can't publish them does the stage again.
  const lbUnpublished = plan.deployment.loadBalancer;
  plan = finishedLoadBalancer(plan);
  const publishing = async <T>(publish: () => Promise<T>): Promise<T> => {
    try {
      return await publish();
    } catch (error) {
      if (lbUnpublished?.unfinished === true) {
        await writePlanIfChanged(deps, persisted(withLoadBalancerRecord(plan, lbUnpublished)));
      }
      throw error;
    }
  };

  // What this run provisioned, as it is committed, and with which OpsCrew, which
  // `opscrew workflows update` compares the plan with. For games, also record the deployed game
  // runtime so the migration guard can trust it directly without looking at HEAD (#632).
  const provisioned = provisionedPlanSha256(persisted(plan), deps.version);
  const {
    gameRuntime: _previousGameRuntime,
    publicAdminPages: _previousPublicAdminPages,
    ...restDeployment
  } = plan.deployment;
  const publicAdminPages = provisionedPublicAdminPagesOf(plan);
  plan = {
    ...plan,
    deployment: {
      ...restDeployment,
      provisionedPlanSha256: provisioned,
      provisionedBy: deps.version,
      ...(plan.gameServer !== undefined ? { gameRuntime: gameServerRuntimeOf(plan) } : {}),
      // Keep `publicAdminPages: []` when clearing previously provisioned pages so step 2 of a
      // two-step gate/hostname change never falls back to stale `HEAD:<planFile>` (Round-2 L2).
      ...(publicAdminPages.length > 0 || _previousPublicAdminPages !== undefined
        ? { publicAdminPages }
        : {}),
    },
  };

  // 10. Commit, push and open the pull/merge request (with the user's additions, which the deploy
  // uploads, and the recovery copy when this computer's files changed).
  const releaseScript = await removeReleaseScript(deps, plan, services);
  const publishPaths = [
    ...files.map((f) => f.path),
    ...(ctx.additions === true ? [additionsPath(plan)] : []),
    ...check.removed,
    // Moved off GitHub: the workflow GitHub would still run in a copy of the repository there goes.
    ...(await removeGitHubWorkflow(deps, plan)),
    // The pipeline of an app its user releases now, and the release script of one with a pipeline again.
    ...(await removePipelineFile(
      deps,
      plan,
      files.map((f) => f.path),
    )),
    ...releaseScript,
    // Out of home with the repository's last app there: the outside check's workflow goes.
    ...(await removeUnusedOutsideCheck(deps, plan)),
    // Without OpsCrew's agent, its committed script and proxy settings go.
    ...(await removeAgentFiles(deps, plan, agent)),
  ];
  const connectionNames = secretsOnServer(plan)
    ? [SERVER_AGENT.url, SERVER_AGENT.token]
    : undefined;
  const published =
    gitPlatform !== undefined
      ? await publishing(() =>
          publishPlatformDeployment(deps, {
            git,
            setup: gitPlatform,
            plan: persisted(plan),
            files: publishPaths,
            push: options.push !== false,
            secretsStored,
            phase,
            ...(recovery !== undefined ? { recovery } : {}),
            ...(recoveryCopy !== undefined ? { recoveryCopy } : {}),
            ...(firstKey?.store !== undefined ? { firstKey: firstKey.store } : {}),
            agentNote: agentPullRequestParagraph(agent, connectionNames ?? agentVariables(plan)),
          }),
        )
      : await publishing(() =>
          publishDeployment(deps, {
            git,
            github: github as GitHubSetup,
            plan: persisted(plan),
            files: publishPaths,
            push: options.push !== false,
            secretsStored,
            phase,
            branch: deployBranch,
            dependabot,
            ...(recovery !== undefined ? { recovery } : {}),
            ...(recoveryCopy !== undefined ? { recoveryCopy } : {}),
            agentNote: agentPullRequestParagraph(agent, connectionNames),
          }),
        );
  plan = published.plan;
  // No first deploy for a preview environment: its previews come from pull requests.
  const pushPaths = previews
    ? undefined
    : await workflowPushPaths(deps.paths.root, plan.cicd.workflowPath);
  const merge = previews
    ? previewsMergeNote(plan, published.published)
    : mergeDeploysNote(
        plan,
        published.published,
        options.secrets !== false,
        pushPaths === undefined ? {} : { pushPaths },
      );
  if (secretsStored && merge !== undefined) deps.reporter.info(merge);
  if (releaseScript.length > 0) deps.reporter.warn(wayBackText(plan, flags));
  // A server OpsCrew creates: the certificate trust and the CA's fingerprint its creator's check
  // found before the engine ran.
  const createdBy = createdTarget(plan)?.provider;
  if (creator !== undefined && createdBy !== undefined) {
    deps.reporter.info(
      `Checked ${providerProfile(createdBy).displayName} before the engine ran: ${creator}`,
    );
  }
  // On a server of the user's the host plan's `ipv6-forwarding` step says it.
  if (plan.target.provider !== "own" && makesIpv6Network(plan)) {
    deps.reporter.info(`The next deploy makes a Docker network for visitors. ${DOCKER_IPV6_TEXT}`);
  }
  // A server at home: the router's settings, then the check from outside the home.
  for (const line of homeProvisionLines(plan, ownRun?.home)) deps.reporter.info(line);
  // A second app: the first app's step that opens its ports in the firewall (FR-9428).
  for (const line of await secondAppPortsStep(deps, plan, ownRun?.first)) deps.reporter.info(line);
  // And the one that limits the web ports to Cloudflare for its website (108, FR-10805).
  for (const line of await secondAppWebStep(deps, plan, ownRun?.first)) deps.reporter.info(line);
  for (const line of scalingNext) deps.reporter.info(line);
  const pausedNote = await pausedMergeNote(deps, plan, pinned);
  if (pausedNote !== undefined) deps.reporter.info(pausedNote);
  // A database's promotion paused the deploys until the branch holds its rewritten plan (057 plan
  // 19.): then they resume, and a deploy starts.
  if (gitPlatform === undefined && github !== undefined) {
    await resumePromotedDeploys(deps, github as GitHubSetup, plan, paused, rerun, (server) =>
      moveShell(deps, plan, services, server),
    );
  }
  // The environment is set up again: a pause of its check (a move's window, a teardown) ends.
  if (github !== undefined) await resumeCheck(deps, github, plan, { command, phase });
  // Nothing starts a promotion for the user, so it is said until the server has the certificate.
  const certificateWaits =
    renewed ||
    (!followsBranch(plan) &&
      serverNeedsCertificate(await readCloudflareRecord(deps.paths), served?.served));
  if (
    certificateWaits &&
    secretsStored &&
    ctx.originTls !== undefined &&
    (github !== undefined || released)
  ) {
    // No deploy starts while a service moves: its window decides when the app's server changes.
    if (plan.move !== undefined && plan.move.step !== "switched") {
      deps.reporter.info(
        `The renewed origin certificate goes to the server with the next deploy: OpsCrew starts none while ${plan.move.service} moves to another server.`,
      );
    } else {
      await deployRenewedCertificate(deps, github, plan, phase);
    }
  }
  if (tls !== undefined && tls.leaving.length > 0) {
    deps.reporter.info(
      `${listText(tls.leaving)} left Cloudflare's proxy. Once the deploy has given the server ${tls.leaving.length === 1 ? "its" : "their"} public certificate, run \`${command}\` again: it turns Cloudflare's client certificate off for ${tls.leaving.length === 1 ? "it" : "them"}${tls.holdsProxy ? " and switches the DNS records to DNS only" : ""}.`,
    );
  }
  // A service moving between the app's servers continues once everything else is set up.
  if (plan.move !== undefined) plan = await runMove(deps, { plan, services });
  // A PostgreSQL standby's first copy once the deploy turned replication on, or a removed one's
  // slot, each after its own approval (057); `opscrew dns` leaves them to provision.
  if (phase === "provision") plan = await provisionReplicas(deps, { plan, services });
  // Previews below the app's zone answer once Cloudflare issues their pack (FR-2232).
  if (belowZone !== undefined && cloudflare !== undefined) {
    await waitForPreviewsPack(
      deps,
      sharedCloudflareClient(deps, services),
      {
        zoneId: cloudflare.zoneId,
        domain: belowZone,
        verifyCommand: `opscrew verify${flags}`,
      },
      services,
    );
  }
  if (joining !== undefined) {
    deps.reporter.info(joinNextStepNote(joining, command));
  } else if (lbStage !== undefined && lbManaged) {
    const nextStep = loadBalancerNextStepNote(lbStage, command, lbHealthGate, plan);
    if (nextStep !== undefined) deps.reporter.info(nextStep);
  }
  if (released) {
    const left = await stillReachable(deps, plan, offPipeline);
    const text = await protectionText(deps, plan, left);
    if (left.length === 0) deps.reporter.success(text);
    else deps.reporter.warn(text);
  }
  return {
    ...(applied.planHash ? { planHash: applied.planHash } : {}),
    ...storageHash,
    ...cloudflareHash,
    applied: applied.applied,
    ...(host !== undefined ? { hostPlanHash: host.hash, hostApplied: host.applied } : {}),
    ...((applied.applied && created) || (firstApply && host?.applied === true)
      ? { newServer: true }
      : {}),
    ...(machines.length > 0 ? { runnerHostPlanHashes: machines.map((m) => m.hash) } : {}),
    ...serverHashes(serverPlans),
    ...(previewsHost !== undefined
      ? { previewsHostPlanHash: previewsHost.hash, previewsApplied: previewsHost.applied }
      : {}),
    outputs: publicOutputs(applied.outputs),
    branch: published.published.branch,
    base: published.published.base,
    ...(published.published.prUrl ? { prUrl: published.published.prUrl } : {}),
    published: published.published.published,
    pushed: published.published.pushed,
  };
}

/**
 * Refuses a switch of the server's proxy while another environment's previews run on the server
 * of the environment `deps.paths` belong to (FR-2230): they need Caddy. `again` is the command
 * a refusal says to run again.
 */
async function requireNoProxySwitch(deps: PhaseDeps, again: string): Promise<void> {
  await requireNoSharedPreviews(
    deps.paths,
    `switching ${deps.paths.environment}'s server to another proxy`,
    again,
  );
}

/** What a provision does to the app's server OpsCrew created that breaks other apps on it. */
interface AppServerChanges {
  /** A change any app that runs there refuses, as `requireNoOtherApps` words it. */
  what?: string;
  /**
   * Which addresses reach the web ports: they change, which only the websites there can refuse, or
   * nothing says whether they do (`unknown`), which only warns.
   */
  webSources?: "change" | "unknown";
  /** A resize: the server's new type. */
  resizeTo?: string;
  /** The files have the server on a private network, which a run that only planned it wrote too. */
  networkInFiles?: true;
  /** The replace or resize is by the files, which may hold one that was only planned. */
  byFiles?: true;
}

/**
 * What this provision of `plan` (deployed, on a server OpsCrew created; nothing for any other)
 * does to the app's server that would break apps from other repositories there, before anything is
 * written. A run that applies an approved saved plan reads the server's replace, delete or resize
 * from that plan's JSON (`plannedServerChanges`), since the run that made it rewrote the files;
 * otherwise from the files of the last run (`renderedServers`, as the disk check reads them), and
 * again from the plan it makes ({@link unseenServerChange}). The web ports' sources:
 * {@link webSourcesOf}. A private network: only the run that makes it, when the last run's
 * `main.tf` put no server on one; when it did, the server itself says whether it is on one
 * (`networkInFiles`). Without the last run's `terraform.tfvars.json` (committed with the
 * repository, so rarely missing) only an approved saved plan says what this run does to the server.
 */
async function appServerChanges(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
): Promise<AppServerChanges> {
  if (!isCloudTarget(plan.target) || !hasDeployment(plan)) return {};
  const root = deps.paths.root;
  const approved = (await savedInfrastructureHashes(deps, options, plan)).apply;
  const saved = approved === undefined ? undefined : await findSavedPlan(deps.paths, approved);
  const enablingLb = usesManagedLoadBalancer(plan) && plan.deployment.loadBalancer === undefined;
  const tfvars = await committedTfvars(root, plan);
  const web = await webSourcesOf(deps, plan, tfvars);
  if (tfvars === undefined) {
    if (saved?.planJson === undefined) {
      return enablingLb ? { what: "enabling a managed cloud load balancer", ...web } : web;
    }
    const fromSaved = plannedServerChanges(saved, plan).get(APP_SERVER);
    if (fromSaved?.kind === "replace") return { what: REPLACING };
    const resize = {
      ...web,
      ...(fromSaved?.kind === "resize" ? { resizeTo: fromSaved.to } : {}),
    };
    if (enablingLb) return { what: "enabling a managed cloud load balancer", ...resize };
    return resize;
  }
  let resizeTo: string | undefined;
  if (saved?.planJson !== undefined) {
    const server = plannedServerChanges(saved, plan).get(APP_SERVER);
    if (server?.kind === "replace") return { what: REPLACING };
    resizeTo = server?.to;
  } else {
    const last = (await renderedServers(root, plan)).get(APP_SERVER);
    const change =
      last === undefined
        ? undefined
        : appServerChange({ ...plan, target: { ...plan.target, ...last } }, plan);
    if (change?.kind === "replace") return { what: REPLACING, byFiles: true };
    resizeTo = change?.after.serverType;
  }
  const changes: AppServerChanges = {
    ...web,
    ...(resizeTo !== undefined ? { resizeTo } : {}),
    ...(resizeTo !== undefined && saved?.planJson === undefined ? { byFiles: true } : {}),
  };
  if (plan.network !== undefined) {
    const main = await readTextIfExists(join(root, rootMainFile(plan)));
    if (main?.includes("wireguard_port") !== true) return { what: NETWORKING, ...changes };
    changes.networkInFiles = true;
  }
  if (enablingLb) return { what: "enabling a managed cloud load balancer", ...changes };
  return changes;
}

/** A replace of the app's server, as `requireNoOtherApps` words it. */
const REPLACING = "replacing the server";

/** The app's server becoming a member of a private network, as `requireNoOtherApps` words it. */
const NETWORKING = "putting the server on a private network";

/**
 * The replace or resize of the app's server in the infrastructure plan `made` that the look before
 * it was made (`seen`) didn't know of. Once that look passed a change no other app allows, none
 * runs there, or the run goes on without knowing as the user asked.
 */
function unseenServerChange(
  seen: AppServerChanges,
  made: SavedPlan,
  plan: DeployPlan,
): AppServerChanges {
  const change = plannedServerChanges(made, plan).get(APP_SERVER);
  if (change === undefined || seen.what !== undefined) return {};
  if (change.kind === "replace") return { what: REPLACING };
  return change.to === seen.resizeTo ? {} : { resizeTo: change.to };
}

/**
 * Whether this run changes which addresses reach the web ports: against the last apply's
 * (`appliedWebPorts`). When that isn't known, the files of the last run (`tfvars`) that differ from
 * `plan` say so too, but files that agree with it say nothing: one that only planned, or whose
 * apply failed, wrote them as well.
 */
async function webSourcesOf(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  tfvars: Record<string, unknown> | undefined,
): Promise<Pick<AppServerChanges, "webSources">> {
  const planned = webPortsOpenTo(plan);
  const applied = appliedWebPorts(await sinceStoppedApply(deps.paths, plan));
  if (applied !== undefined) return applied === planned ? {} : { webSources: "change" };
  const web = tfvars?.http_allowed_cidrs;
  const wasOpen = Array.isArray(web) ? web.includes("0.0.0.0/0") : undefined;
  return {
    webSources: wasOpen === undefined || wasOpen === (planned === "any") ? "unknown" : "change",
  };
}

/** A change of the web ports' sources, as `requireNoOtherApps` words it. */
const WEB_SOURCES = "changing which addresses reach the web ports";

/**
 * Whether the websites of the other apps on the server refuse this run's change of the web ports'
 * sources (`plan`'s are the new ones): one whose visitors it shuts out, or that it opens past
 * Cloudflare's proxy (`webSourcesMisfit`). A plan of an app without a website that disagrees with
 * their records is refused by `requireSharedPortsListed`, which names what to run. A server that
 * can't be looked at, or a record that can't be read, counts as one that refuses.
 */
async function webSourcesRefused(
  deps: PhaseDeps,
  plan: DeployPlan,
  reach: DeployPlan,
  services: OtherAppsServices,
): Promise<boolean> {
  const found = await otherAppsOnServer(deps, reach, { services });
  if (!found.reached || found.unreadable.length > 0) return true;
  return servesWeb(plan) && webSourcesMisfit(plan, found.apps).length > 0;
}

/**
 * Whether the server is on no private network of OpsCrew's yet, by the server itself: a provider's
 * plan doesn't show it where the firewall is the server's own. One that can't be looked at doesn't
 * count, since a server on a network may answer there alone.
 */
async function offPrivateNetwork(
  deps: PhaseDeps,
  reach: DeployPlan,
  services: OtherAppsServices,
): Promise<boolean> {
  const found = await otherAppsOnServer(deps, reach, { services });
  return found.reached && found.onPrivateNetwork === false;
}

/**
 * The warning while nothing says whether this run changes the web ports' sources, and `plan`'s
 * don't fit a website there. It can't refuse: a provision is what records them again, so an app
 * that has been served like this all along could never be provisioned.
 */
async function webSourcesDoubt(
  deps: PhaseDeps,
  plan: DeployPlan,
  reach: DeployPlan,
  services: OtherAppsServices,
): Promise<string | undefined> {
  const found = await otherAppsOnServer(deps, reach, { services });
  const sites = found.reached && servesWeb(plan) ? webSourcesMisfit(plan, found.apps) : [];
  if (sites.length === 0) return undefined;
  const them = listText(sites.map((app) => `"${app}"`));
  const one = sites.length === 1;
  return `OpsCrew doesn't know whom the firewall lets reach ports 80 and 443 now. This plan lets ${letsIn(webPortsOpenTo(plan))} reach them, which doesn't fit how ${them} on this server ${one ? "is" : "are"} served. If the infrastructure plan changes the firewall's rules for these ports, don't approve it while ${one ? "it runs" : "they run"} there.`;
}

/**
 * Refuses the first app's provision before any change while an active app on its server has a
 * public port that `target.sharedPorts` doesn't list, so the server's firewall would leave it
 * closed (spec FR-9427): the plan was made before that app joined or changed, and `opscrew design`
 * lists it. Names each app, its ports and the commands. An active app's port that is one of this
 * app's own is refused too (`requirePortsApart`), and so is a `target.sharedWeb` the websites there
 * disagree with (`requireSharedWebRight`). It looks at every deployed server whose firewall
 * OpsCrew renders from the plan's ports (`rendersServerFirewall`), whether or not the plan lists
 * other apps' ports. When the server can't be looked at, it refuses only when the plan lists other
 * apps' ports, or limits the web ports for them, and the app's first deploy was checked (`deployment.firstDeployAt`, set by verify);
 * otherwise it warns and goes on. The ports the plan lists stay open either way, so going on harms
 * no app a current plan knows of; a plan from before another app joined closes that app's ports,
 * which {@link closedPortsWarning} names once the infrastructure is planned. When an app's record
 * there can't be read, it refuses. `--skip-other-apps-check` only warns in both cases; the flag is
 * no part of any plan or its hash.
 * @returns whether the run goes on without knowing every other app's ports.
 */
async function requireSharedPortsListed(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    reach: DeployPlan;
    again: string;
    options: ProvisionOptions;
    services: ProvisionServices;
  },
): Promise<boolean> {
  const { target } = plan;
  if (!rendersServerFirewall(target) || !hasDeployment(plan)) return false;
  const { again } = input;
  const skip = input.options.skipOtherAppsCheck === true;
  const found = await otherAppsOnServer(deps, input.reach, {
    services: input.services.otherApps ?? {},
  });
  // An app without a website: its plan says too which addresses reach the other apps' websites.
  const sharedWeb = servesWeb(plan)
    ? ""
    : `, or whether target.sharedWeb there fits how the other apps' websites are served`;
  if (!found.reached) {
    const why = `OpsCrew couldn't look at the server for other apps (${found.reason}), so it can't tell whether target.sharedPorts in opscrew/plan.yaml lists every other app's public ports${sharedWeb}`;
    if (skip) {
      deps.reporter.warn(`${why}, and is going on as you asked (--skip-other-apps-check).`);
      return true;
    }
    const listsApps = (target.sharedPorts ?? []).length > 0 || target.sharedWeb !== undefined;
    if (!listsApps || plan.deployment.firstDeployAt === undefined) {
      deps.reporter.warn(
        `${why}. It goes on: the ports listed there stay open, and the server's firewall closes another app's port that isn't listed. If another app shares this server, run \`opscrew design\` once the server can be reached, which lists its public ports${servesWeb(plan) ? "" : " and sets target.sharedWeb for its website"}.`,
      );
      return true;
    }
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${why}.`,
      `${unreachableHint(found.reason, again)} Where it reaches the server, \`opscrew design\` lists the other apps' public ports in target.sharedPorts${servesWeb(plan) ? "" : " and sets target.sharedWeb"}.`,
    );
  }
  const open = new Set(
    (target.sharedPorts ?? []).map((entry) => `${entry.port}/${entry.protocol}`),
  );
  requirePortsApart(plan, found.apps, [], again);
  const missing = sharedPortsOf(found.apps).filter(
    (entry) => !open.has(`${entry.port}/${entry.protocol}`),
  );
  if (missing.length > 0) {
    const apps = [...new Set(missing.map((entry) => entry.app))];
    const words = listText(
      apps.map((app) => {
        const ports = missing.filter((entry) => entry.app === app);
        return `"${app}" (${listText(ports.map((entry) => `${entry.port}/${entry.protocol}`))})`;
      }),
    );
    const one = missing.length === 1;
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${words} ${apps.length === 1 ? "runs" : "run"} on this app's server, and target.sharedPorts in opscrew/plan.yaml doesn't list ${one ? "its public port" : "those public ports"}, so the server's firewall would keep ${one ? "it" : "them"} closed.`,
      `Run \`opscrew design\`, which lists ${one ? "it" : "them"}, then \`${again}\` again.`,
    );
  }
  requireSharedWebRight(plan, found.apps, again);
  // A record OpsCrew can't read never counts as an app without ports. Only its name is shown.
  const { unreadable } = found;
  if (unreadable.length === 0) return false;
  const one = unreadable.length === 1;
  const why = `The server also runs ${listText(unreadable.map((app) => `"${app}"`))}, whose ${one ? "record" : "records"} on the server OpsCrew can't read (written by a newer OpsCrew, or damaged), so it can't tell whether target.sharedPorts in opscrew/plan.yaml lists ${one ? "its" : "their"} public ports${sharedWeb}`;
  if (skip) {
    deps.reporter.warn(
      `${why}; going on as you asked (--skip-other-apps-check), the server's firewall may close them.`,
    );
    return true;
  }
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${why}.`,
    `Provision ${one ? "it" : "each one"} again with a current OpsCrew in ${one ? "its" : "each one's"} repository, then run \`opscrew design\` here, which lists the other apps' public ports, and \`${again}\` again; or run \`${again} --skip-other-apps-check\` to go on without checking ${one ? "its" : "their"} ports.`,
  );
}

/**
 * Refuses the first app's plan `plan`, of an app without a website, while `target.sharedWeb`
 * disagrees with the records of the websites on its server (spec 108, FR-10806): without it one
 * behind Cloudflare's proxy can be reached past it, and with it nobody reaches one served
 * otherwise. Names each website and the commands.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
function requireSharedWebRight(
  plan: DeployPlan,
  records: readonly AppRecord[],
  again: string,
): void {
  const problem = sharedWebProblem(plan, records);
  if (problem === undefined) return;
  const apps = listText(problem.apps.map((app) => `"${app}"`));
  const are = problem.apps.length === 1 ? "is" : "are";
  const them = problem.apps.length === 1 ? "it" : "them";
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    problem.kind === "missing"
      ? `${apps} on this app's server ${are} served behind Cloudflare's proxy, and opscrew/plan.yaml has no target.sharedWeb, so the server's firewall would let everyone reach ${them} past it.`
      : `${apps} on this app's server ${problem.apps.length === 1 ? "isn't" : "aren't"} served behind Cloudflare's proxy, and target.sharedWeb in opscrew/plan.yaml lets only Cloudflare's addresses reach ports 80 and 443, so the server's firewall would keep visitors away from ${them}.`,
    `Run \`opscrew design\`, which ${problem.kind === "missing" ? "adds target.sharedWeb: cloudflare" : "removes target.sharedWeb"}, then \`${again}\` again.`,
  );
}

/**
 * The warning of a run that doesn't know every other app's public ports, once its infrastructure
 * plan (`saved`) closes ports that are open now, naming them: a plan.yaml from before another app
 * joined closes that app's. `undefined` when it closes none.
 */
function closedPortsWarning(
  saved: Pick<SavedPlan, "planJson">,
  plan: DeployPlan,
): string | undefined {
  const closed = closedPublicPorts(saved.planJson, plan.target.provider);
  if (closed.length === 0) return undefined;
  const one = closed.length === 1;
  return `This plan closes ${listText(closed)} in the server's firewall, which ${one ? "is" : "are"} open now, and OpsCrew couldn't check whether another app on the server uses ${one ? "it" : "them"}. If one does, don't approve this plan: run \`opscrew design\` once the server can be reached, which lists the other apps' ports.`;
}

/**
 * `services` whose inspection reads the server once: the first inspection's facts, or its failure,
 * answer every later one, for the looks that run back to back before any change.
 */
function inspectOnce(services: OtherAppsServices = {}): OtherAppsServices {
  const { inspect = inspectHost } = services;
  let facts: Promise<HostFacts> | undefined;
  return {
    ...services,
    inspect: (remote, options) => {
      facts ??= inspect(remote, options);
      return facts;
    },
  };
}

/**
 * The first app's look at its server OpsCrew created before this run changes what holds the apps
 * from other repositories that share it (FR-3012, FR-3013), through `reach` (the plan the server
 * is reached by before the infrastructure apply): one of `changes` ({@link appServerChanges})
 * refuses while one is there (`requireNoOtherApps`), which a resize in the same run needs no other look
 * for; a resize alone must still hold their memory limits beside this app's, the edge and the
 * system's reserve, on a type the provider's catalogue lists. Returns what the infrastructure
 * approval says once a resize fits: that they restart with the server, and design's warning when
 * less than 15% of the new type's memory stays free.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
async function requireRoomForOtherApps(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    changes: AppServerChanges;
    reach: DeployPlan;
    again: string;
    options: ProvisionOptions;
    services: ProvisionServices;
  },
): Promise<string[]> {
  const { target } = plan;
  if (!isCloudTarget(target)) return [];
  const { changes, reach, again, options } = input;
  const skip = options.skipOtherAppsCheck;
  const { resizeTo } = changes;
  const services = input.services.otherApps ?? {};
  const webRefused =
    changes.webSources === "change" && (await webSourcesRefused(deps, plan, reach, services));
  if (changes.webSources === "unknown") {
    const doubt = await webSourcesDoubt(deps, plan, reach, services);
    if (doubt !== undefined) deps.reporter.warn(doubt);
  }
  const what = webRefused
    ? WEB_SOURCES
    : (changes.what ??
      (changes.networkInFiles && (await offPrivateNetwork(deps, reach, services))
        ? NETWORKING
        : undefined));
  if (what !== undefined) {
    // Past it, no app runs there that a resize could leave too little memory.
    await requireNoOtherApps(deps, reach, what, again, { skip, services });
    return [];
  }
  if (resizeTo === undefined) return [];
  const resizing = `resizing the server to ${resizeTo}`;
  const found = await otherAppsOnServer(deps, reach, { services });
  if (!found.reached) {
    const why = `OpsCrew couldn't look at the server for other apps (${found.reason})`;
    const harm = `${resizing} restarts any that run there and may leave them too little memory`;
    if (skip === true) {
      deps.reporter.warn(
        `${why}, and is going on as you asked (--skip-other-apps-check): ${harm}.`,
      );
      return [];
    }
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${why}, and ${harm}.`,
      unreachableHint(found.reason, again),
    );
  }
  // An app whose record OpsCrew can't read: its memory is unknown, as the guard refuses it.
  if (found.unreadable.length > 0) {
    await requireNoOtherApps(deps, reach, resizing, again, { skip, services });
  }
  const active = found.apps.filter((record) => record.state === "active");
  if (active.length === 0) return [];
  const them = listText(active.map(appWords));
  const one = active.length === 1;
  const restart = `${them} ${one ? "runs" : "run"} on the server too and ${one ? "restarts" : "restart"} with it.`;
  const offers = await (
    await resolveCatalog(deps, target.provider, target.location)
  ).catalog.listOffers();
  const memoryGb = offers.find((offer) => offer.id === resizeTo)?.memoryGb;
  const appMb = appMemoryMb(plan);
  // The apps share the server's Caddy, which has at least its default limit; it runs only when one
  // of them serves the web, and only an app with web has a proxy of its own (spec FR-9431).
  const edgeMb = serverEdgeMemoryMb(
    plan,
    true,
    active.some((record) => record.web !== false),
  );
  const proxyMb = (record: AppRecord) =>
    edgeMb > 0 && record.web !== false ? KAMAL_PROXY_MEMORY_MB : 0;
  const othersMb = active.reduce((sum, record) => sum + record.memoryMb + proxyMb(record), 0);
  const needMb = appMb + othersMb + edgeMb + SYSTEM_RESERVE_MB;
  const instead = `Pick a server type with at least ${needMb} MB of memory with \`opscrew design\`, lower the memory limits in opscrew/plan.yaml, or remove an app from the server; then run \`${again}\` again.`;
  if (memoryGb === undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The provider's catalogue doesn't list ${resizeTo}, so OpsCrew can't tell whether it holds ${them} beside this app (${needMb} MB with the system${edgeMb > 0 ? " and the edge" : ""}).`,
      instead,
    );
  }
  const serverMb = Math.round(memoryGb * 1024);
  if (!memoryHeadroom(serverMb, appMb + othersMb, edgeMb).fits) {
    const each = listText(
      active.map(
        (record) =>
          `"${record.app}" ${record.memoryMb} MB${proxyMb(record) > 0 ? ` and ${proxyMb(record)} MB for its proxy` : ""}`,
      ),
    );
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${resizeTo} has ${serverMb} MB of memory. After ${SYSTEM_RESERVE_MB} MB for the system${edgeMb > 0 ? ` and ${edgeMb} MB for OpsCrew's edge` : ""}, it doesn't hold this app's ${appMb} MB of memory limits beside the ${othersMb} MB of the other ${one ? "app" : "apps"} on the server (${each}).`,
      instead,
    );
  }
  // Design's warning below 15% free on the new type (FR-3024).
  const others = active.map((record) => ({
    name: record.app,
    memoryMb: record.memoryMb,
    tunnel: false,
    proxy: record.web !== false,
  }));
  const low = ownServerMemory(serverMb, appMb, others, edgeMb)?.warning;
  return low === undefined ? [restart] : [restart, low];
}

/**
 * PostgreSQL's extensions (045) and own logins (047) before anything else of `opscrew provision`
 * or `opscrew dns`: the refusals, the notices and an existing database's switch, approved by its
 * hash (`postgresLoginsStep`). Returns `options` with the switch's hash out of `--approve`'s, as
 * it names no other plan of the run, the databases that switch, and the switch's snapshot, which
 * the flow takes right before the switch's first write ({@link PhaseFlowExtras.beforeSwitch}).
 */
async function loginsFirst(
  deps: PhaseDeps,
  phase: ProvisionPhase,
  options: ProvisionOptions,
  extras: PhaseFlowExtras,
): Promise<{
  options: ProvisionOptions;
  switching?: readonly string[];
  /** With `planOnly`: the hash of the switch's plan, to approve too. */
  switchHash?: string;
  /** The switch this run leaves for one that stores the app's secrets, as a sentence. */
  waits?: string;
  beforeSwitch?: () => Promise<void>;
  /** A `--plan-only` run that showed a PostgreSQL rebuild's plan (T4508) stops with this. */
  stop?: ProvisionResult;
}> {
  const plan = extras.plan ?? (await readArtifact("plan", deps.paths.files.plan));
  const selected = options.postgresRebuildHash;
  const readOnlyRebuild = options.planOnly === true || selected === false;
  if (typeof selected === "string" && !options.planOnly) {
    const preview = await loginsFirst(
      deps,
      phase,
      { ...options, planOnly: true },
      { ...extras, plan },
    );
    if (preview.stop?.postgresRebuildPlanHash !== selected)
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The PostgreSQL maintenance plan changed. Run opscrew_plan again.",
      );
  }
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const services = options.services ?? {};
  const { remote, localhost, portainer } = services;
  const snapshotServices = {
    ...(remote === undefined ? {} : { remote }),
    ...(localhost === undefined ? {} : { localhost }),
    ...(portainer === undefined ? {} : { portainer }),
  };
  const snapshot = services.snapshot ?? {
    neverRan: (names: readonly string[]) => neverRan(deps, names, snapshotServices),
    take: (skip: readonly string[]) => takeSnapshot(deps, { skip, services: snapshotServices }),
  };
  const command = `opscrew ${phase}${flags}`;
  // Only provision plans a rebuild of an existing PostgreSQL (T4508); `opscrew dns` refuses it.
  const rebuildRemote = services.postgresRebuildRemote;
  const remoteForRebuild = () => {
    options.onPostgresRebuild?.();
    return rebuildRemote ? rebuildRemote(plan) : serverRemote(deps, plan, APP_SERVER);
  };
  const { generations, pending } = await stagedPostgres(deps, plan);
  const ongoing =
    pending || options.cancelPostgresRebuild
      ? await hostCheckpoint(await remoteForRebuild(), plan)
      : undefined;
  if (!ongoing && (pending || options.cancelPostgresRebuild))
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "No matching staged PostgreSQL release exists on this server. Check the environment and its recovered deployment records before provisioning.",
    );
  if (ongoing && phase !== "provision")
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A PostgreSQL upgrade is in progress. Run opscrew provision${flags} to continue.`,
    );
  const rebuild =
    ongoing && (options.cancelPostgresRebuild || ongoing.cancelling)
      ? await cancelPostgres(
          deps,
          services,
          plan,
          await remoteForRebuild(),
          ongoing,
          readOnlyRebuild,
          `${command} --cancel-postgres-rebuild`,
        )
      : ongoing &&
          (ongoing.window ||
            generations.some(
              ([name, value]) => name === ongoing.service && value === ongoing.rehearsal,
            )) &&
          (ongoing.window || (await postgresTargetCommitted(deps, services, plan, ongoing)))
        ? await activatePostgres(deps, services, {
            plan,
            pending: ongoing,
            remote: await remoteForRebuild(),
            command,
            planOnly: readOnlyRebuild,
          })
        : await postgresExtensionsStep(deps, plan, {
            command,
            snapshot,
            ...(phase === "provision"
              ? {
                  rebuild: {
                    planOnly: readOnlyRebuild,
                    environment: deps.paths.environment,
                    approvals: deps.approvals,
                    stage: (input, rehearsal, remote) =>
                      stagePostgres(deps, services, {
                        input,
                        rehearsal,
                        remote,
                        planOnly: readOnlyRebuild,
                        command,
                      }),
                    remote: remoteForRebuild,
                    reporter: deps.reporter,
                    redact: (text: string) => deps.redactor.redact(text),
                    command,
                  },
                }
              : {}),
          });
  if (rebuild !== undefined) {
    if (selected === false && !options.planOnly)
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "A PostgreSQL maintenance plan is pending. Call opscrew_plan and apply its postgresRebuildPlanHash separately.",
      );
    return {
      options,
      stop: {
        applied:
          options.planOnly !== true &&
          (rebuild.cancelled === true ||
            rebuild.preparedChecksum !== undefined ||
            rebuild.releaseStaged === true ||
            rebuild.activated === true ||
            rebuild.extensionsEnabled === true),
        ...(rebuild.cancelled ? { postgresCancelled: true } : {}),
        ...(rebuild.cancellationStaged ? { postgresCancellationStaged: true } : {}),
        ...(rebuild.cutover ? { postgresCutover: true } : {}),
        ...(rebuild.activated ? { postgresActivated: true } : {}),
        ...(rebuild.releaseStaged === true ? { postgresReleaseStaged: true } : {}),
        outputs: {},
        postgresRebuildPlanHash: rebuild.hash,
        postgresRebuildSummary: rebuild.summary,
        ...(options.planOnly === true ? { later: afterRebuild(deps, rebuild) } : {}),
        ...(rebuild.preparedChecksum === undefined
          ? {}
          : { postgresRebuildArchive: rebuild.preparedChecksum }),
      },
    };
  }
  if (typeof selected === "string")
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "No matching PostgreSQL maintenance is pending. Run opscrew_plan again.",
    );
  // The switch gives the database new passwords, which on a server only a run that stores the
  // deploy secrets hands to the app.
  const stores = options.secrets !== false || !loginsNeedSecrets(plan);
  const storing = `opscrew provision${flags}`;
  const change = await postgresLoginsStep(deps, plan, {
    command,
    planOnly: options.planOnly,
    ...(stores ? {} : { storedBy: storing }),
  });
  if (change === undefined) return { options };
  const { approveHashes } = options;
  return {
    options:
      approveHashes === undefined
        ? options
        : {
            ...options,
            approveHashes: approveHashes.filter((hash) => hash.toLowerCase() !== change.hash),
          },
    switching: change.services,
    ...(options.planOnly === true
      ? { switchHash: change.hash }
      : !stores
        ? { waits: loginsWaitText(change, storing) }
        : { beforeSwitch: () => switchSnapshot(deps, plan, change, { command, snapshot }) }),
  };
}

/** With `--plan-only`: what follows this PostgreSQL plan, which goes before every other. */
function afterRebuild(
  deps: Pick<PhaseDeps, "reporter">,
  { summary: { phase }, resumes }: Pick<PostgresRebuild, "summary" | "resumes">,
): LaterPlan[] {
  const later: LaterPlan[] = [];
  if (resumes === true) {
    follows(deps, later, {
      plan: "the plan that lets the deploys go on",
      why: "The cancellation has a second plan, which clears the deployment pause. It follows once the original release files are merged: the same command shows it then and asks for its approval separately.",
    });
  }
  if (phase === "rehearsal") {
    follows(deps, later, {
      plan: "the plan that stages the PostgreSQL release",
      why: "The plan that stages the PostgreSQL release files follows once the rehearsal passed.",
    });
  }
  if (phase === "rehearsal" || phase === "staging") {
    follows(deps, later, {
      plan: "the PostgreSQL cutover",
      why: "The PostgreSQL cutover has a plan of its own, which follows once the release files are staged and merged.",
    });
  }
  follows(deps, later, {
    plan: "provision's other plans",
    why: "OpsCrew looks at the rest of the deployment once this PostgreSQL plan is done: `opscrew provision` then shows a plan for each change that is left.",
    when: "if anything else has to change",
  });
  return later;
}

/**
 * Stops when a values file this run reads later is encrypted, before anything changes (feature
 * 116). A run that reads none goes on: one that only plans, or that stores no deploy secrets.
 * @throws OpsCrewError `INVALID_INPUT` naming the file and what to do.
 */
async function requireReadableFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
): Promise<void> {
  if (options.planOnly === true && (options.approveHashes ?? []).length === 0) return;
  const { target } = plan;
  const onServer = isCloudTarget(target) || target.provider === "own";
  if (onServer && plan.snapshots?.drills?.schedule !== undefined) {
    await readValuesFile(deps, PREVIEW_VALUES_FILE, {
      from: "previews",
      stopped: "Nothing was changed.",
    });
  }
  const readsNone =
    plan.mailServer !== undefined ||
    (isHostingTarget(target) && target.app === "static") ||
    (target.provider === "github-pages" && plan.app.env.length === 0) ||
    ((onServer || isServerlessProvider(target.provider)) && options.secrets === false);
  // These read a file of their own, before they change anything.
  const readsItsOwn = plan.environment?.previews !== undefined || isOwnSwarmPlan(plan);
  if (!readsNone && !readsItsOwn) {
    await requireReadableValues(deps, options.services ?? {}, plan);
  }
}

/** Runs the shared flow and records the phase outcome (`ok`, or `failed` with the reason). */
export async function runPhaseFlow(
  deps: PhaseDeps,
  phase: ProvisionPhase,
  options: ProvisionOptions,
  extras: PhaseFlowExtras = {},
): Promise<ProvisionResult> {
  return runPhase(deps, phase, async () => {
    // Before any plan is shown or anything changes, in both phases: a game whose files need a Steam
    // login has both values (#636). Cancelling a PostgreSQL upgrade never touches the game.
    if (options.cancelPostgresRebuild !== true) {
      await requireSteamLogin(
        deps,
        extras.plan ?? (await readArtifact("plan", deps.paths.files.plan)),
      );
    }
    const logins = await loginsFirst(deps, phase, options, extras);
    if (logins.stop !== undefined) return logins.stop;
    extras.afterRebuild?.();
    const lastFiles: LastRootFiles = {};
    try {
      const { beforeSwitch } = logins;
      await requireReadableFiles(
        deps,
        extras.plan ?? (await readArtifact("plan", deps.paths.files.plan)),
        logins.options,
      );
      const result = await provisionFlow(
        deps,
        logins.options,
        phase,
        beforeSwitch === undefined ? extras : { ...extras, beforeSwitch },
        lastFiles,
      );
      if (!(options.planOnly && (options.approveHashes ?? []).length === 0)) {
        await deps.state.markPhase(
          phase,
          "ok",
          result.prUrl ? `deployment files in ${result.prUrl}` : `applied: ${result.applied}`,
        );
        await recordClosedFor(deps.paths, undefined);
      }
      const whole: ProvisionResult = {
        ...result,
        ...(logins.switchHash === undefined ? {} : { postgresLoginsPlanHash: logins.switchHash }),
        ...(logins.waits === undefined
          ? {}
          : {
              later: [
                ...(result.later ?? []),
                { plan: "the switch to separate PostgreSQL logins", why: logins.waits },
              ],
            }),
      };
      if (options.planOnly === true) await keepShownHashes(deps.paths, whole);
      return whole;
    } catch (error) {
      await lastFiles.putBack?.();
      // The names left an edge, in this run or an earlier one (#599): no stop leaves that out.
      const closed = await closedFor(deps.paths);
      if (closed !== undefined && error instanceof OpsCrewError) {
        const { root, environment, app } = deps.paths;
        const again = `opscrew provision${await commandFlags(root, environment, app)}`;
        error.message = `${error.message} ${unreachableNote(closed, again)}`;
      }
      throw error;
    } finally {
      // A run that only showed a switch, or left it for another one, keeps none of the new logins'
      // passwords it rendered: with them, the next run would take the switch for made.
      if (logins.beforeSwitch === undefined && logins.switching !== undefined) {
        await forgetSwitchPasswords(deps, logins.switching);
      }
    }
  });
}

/** {@link runProvision}'s options. */
export interface RunProvisionOptions extends ProvisionOptions {
  /**
   * `--finish-move`: deletes the old copy of the service a move switched to another server
   * (`finishMove`), and nothing else.
   */
  finishMove?: boolean;
  /**
   * A script's `--confirm` names in a `planOnly` run: they approve lifting the delete protection
   * of the removed extra servers they name (`<app>-<server>`), every one the lift covers, before
   * the run plans their deletion. The deletion plan still needs `--approve` with its hash.
   */
  liftConfirmedBy?: readonly string[];
}

/**
 * `opscrew provision`: creates the hardened server on the plan's provider (Hetzner Cloud or
 * DigitalOcean, and Cloudflare DNS when planned) through
 * plan → policies → approval → apply, waits for it, stores the deploy secrets in GitHub Actions and
 * opens a pull request with the generated files. Safe to re-run: it plans only what is missing and
 * reuses the deploy key, state passphrase, pinned host key and generated passwords. Stops with
 * `PHASE_PRECONDITION` before doing anything while `opscrew retarget` is moving the deployment.
 *
 * On a server the user already owns (`target.provider: own`) it never creates or deletes the
 * server: it confirms and pins the host key (`hostKey` in scripts), inspects the server, plans
 * Cloudflare's records (or tunnel and Access) as infrastructure and the server's preparation as a
 * host plan, applies each only after an approval bound to its hash (two `--approve` hashes in
 * scripts), then stores the deploy secrets and opens the pull request.
 *
 * In a Portainer the user already runs (`target.provider: portainer`) it changes nothing on the
 * host: it inspects Portainer through its API with the pinned certificate, plans Cloudflare's
 * tunnels and Access (when the plan has them) as infrastructure and the stacks as a stack plan,
 * applies each only after an approval bound to its hash (`--yes` never grants a `stack-apply`),
 * records what it created in `.opscrew/server.json`, then stores the deploy secrets and opens the
 * pull request (see `provisionPortainer`).
 *
 * While the app's zone moves to another Cloudflare account, it only publishes a database's
 * promotion that paused the deploys (`publishPromotionDuringMove`), else it stops.
 *
 * With `finishMove` it only deletes a moved service's old copy (`finishMove`). Otherwise a project
 * in the system's temporary folder gets a warning before the flow starts (`warnInTempFolder`).
 */
export async function runProvision(
  given: PhaseDeps,
  options: RunProvisionOptions = {},
): Promise<ProvisionResult> {
  const deps = await withHostKey(given, options.hostKey);
  if (options.finishMove && typeof options.postgresRebuildHash === "string")
    throw new OpsCrewError(
      "INVALID_INPUT",
      "PostgreSQL maintenance must run separately from a move.",
    );
  if (options.finishMove === true) {
    await finishMove(deps, options.services ?? {});
    return { applied: false, outputs: {} };
  }
  let afterRebuild: (() => void) | undefined;
  // An unreadable plan is reported by the flow itself (and recorded as a failed phase).
  const plan = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
  if (
    typeof options.postgresRebuildHash === "string" &&
    (!plan || (!isCloudTarget(plan.target) && plan.target.provider !== "own"))
  )
    throw new OpsCrewError(
      "INVALID_INPUT",
      "PostgreSQL maintenance requires a supported single-server plan.",
    );
  if (plan !== undefined) {
    // During a move to another Cloudflare account, a database's promotion is still published: the
    // move needs the deploys it paused.
    const promotion = await publishPromotionDuringMove(deps, plan, options);
    if (promotion !== undefined) return promotion;
    requireNoMoveInProgress(plan);
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    // Previews taken out of the plan by hand leave a gate behind, with full access to the Swarm.
    await requireNoStrandedGate(deps.paths, plan, { again: `opscrew provision${flags}` });
    if (hasGameMigration(plan)) {
      requireNoGameMigration(plan, `opscrew provision${flags}`, { flags });
    }
    await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew provision${flags}`, { flags });
    const requireBuilds = () =>
      requireOfferedRuntime(plan, { command: "opscrew provision", flags });
    // A rebuild of PostgreSQL in progress keeps the deploys paused: it can be finished or cancelled
    // first, with the workflow it staged.
    const rebuilding =
      !isManagedCloudTarget(plan.target) &&
      (options.cancelPostgresRebuild === true || (await stagedPostgres(deps, plan)).pending);
    if (rebuilding) afterRebuild = requireBuilds;
    // Replacing a token without pushing leaves the workflow in the repository as it is.
    else if (options.push === false && options.replaceTokens !== undefined) {
      warnDroppedRuntime(deps, plan, `opscrew provision${flags}`);
    } else requireBuilds();
  }
  const pendingStorageRotation = await readPendingStorageRotation(deps);
  if (pendingStorageRotation !== undefined) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A ${pendingStorageRotation} rotation is still in progress for ${deps.paths.environment}, so OpsCrew will not run provision until it finishes (provision would overwrite the staged keys).`,
      {
        hint: `Finish the rotation first with \`opscrew rotate ${pendingStorageRotation}${flags}\`, then run \`opscrew provision${flags}\` again.`,
      },
    );
  }
  // Age keys this computer doesn't know are settled before any change. With another computer's copy
  // in the checkout, `requireOwnCopy` stops first: before any change in `provisionFlow`, and on a
  // managed cloud when the copy is due, so nothing is encrypted to a stranger's key.
  if (
    plan !== undefined &&
    plan.target.provider !== "localhost" &&
    options.planOnly !== true &&
    ownOrNoCopy(await readRepositoryCopy(deps.paths), await readRecord(deps.paths))
  ) {
    await sealingRecipients(deps, options.recovery?.given);
  }
  if (plan !== undefined && isManagedCloudTarget(plan.target)) {
    return provisionManagedCloud(deps, plan, options);
  }
  await warnInTempFolder(deps, options.services?.tempDir);
  const { liftConfirmedBy, ...flow } = options;
  return runPhaseFlow(deps, "provision", flow, {
    ...(liftConfirmedBy === undefined ? {} : { liftConfirmedBy }),
    ...(afterRebuild === undefined ? {} : { afterRebuild }),
  });
}

/**
 * `plan` on its cloud's server that a deploy reaches over SSH, with that compute; `undefined` when
 * the app is on one, or the cloud has none.
 */
function onCloudHost(plan: DeployPlan): { plan: DeployPlan; compute: string } | undefined {
  const { target } = plan;
  if (!isManagedCloudTarget(target) || isCloudHostTarget(target)) return undefined;
  const compute = serverOf(target.compute);
  const host = { ...target, compute } as typeof target;
  return isCloudHostTarget(host) ? { plan: { ...plan, target: host }, compute } : undefined;
}

/** The repository and GitHub a managed cloud's deploy setup is stored in and published to. */
interface ManagedGitHubTarget {
  git: GitClient;
  github: GitHubSetup;
}

/**
 * The repository and GitHub of a managed cloud's deploy setup. When git or GitHub setup fails,
 * warns plainly with the reason and next step and gives none.
 */
async function managedGitHubTarget(
  deps: PhaseDeps,
  options: Pick<RunProvisionOptions, "services">,
): Promise<ManagedGitHubTarget | undefined> {
  try {
    const git = await requireGitRepo(deps);
    const github = await setupGitHub(deps, git, options.services ?? {});
    return { git, github };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    const reason = deps.redactor.redact(error.message);
    const rawHint = error instanceof OpsCrewError ? error.hint : undefined;
    const nextStep =
      rawHint !== undefined
        ? `${deps.redactor.redact(rawHint)} You can also commit and push the generated files yourself, or re-run \`opscrew provision${flag}\` once resolved.`
        : `Commit and push the generated files yourself, or fix the issue above and re-run \`opscrew provision${flag}\`.`;
    deps.reporter.warn(`The deploy-setup pull request was not opened (${reason}). ${nextStep}`);
    return undefined;
  }
}

/**
 * Commits and opens the deploy-setup pull request for a managed cloud (AWS, Azure, Google Cloud).
 * When git or GitHub setup fails, warns plainly with the reason and next step rather than
 * silently skipping the pull request; approval refusals from `publishDeployment` still propagate.
 * `stored.target` is the repository and GitHub already set up (`null`: that setup failed and
 * warned), and `stored.secretsStored` whether the deploy secrets are in GitHub.
 */
export async function publishManagedCloudDeployment(
  deps: PhaseDeps,
  plan: DeployPlan,
  renderedFiles: readonly string[],
  options: Pick<RunProvisionOptions, "push" | "services">,
  stored: {
    target?: ManagedGitHubTarget | null;
    secretsStored?: boolean;
    /** What the app still needs in its own code, for the pull request. */
    appNote?: string | undefined;
  } = {},
): Promise<Partial<Pick<ProvisionResult, "branch" | "base" | "prUrl" | "published" | "pushed">>> {
  const publishTarget =
    stored.target === undefined
      ? await managedGitHubTarget(deps, options)
      : (stored.target ?? undefined);
  if (publishTarget === undefined) return {};
  const { published } = await publishDeployment(deps, {
    git: publishTarget.git,
    github: publishTarget.github,
    plan,
    files: renderedFiles,
    push: options.push !== false,
    secretsStored: stored.secretsStored === true,
    phase: "provision",
    branch: undefined,
    dependabot: undefined,
    appNote: stored.appNote,
  });
  return {
    branch: published.branch,
    base: published.base,
    ...(published.prUrl === undefined ? {} : { prUrl: published.prUrl }),
    published: published.published,
    pushed: published.pushed,
  };
}

/** What an app that got the cloud's cache still needs for it ({@link cacheTlsNote}), if anything. */
async function managedCacheNote(
  deps: PhaseDeps,
  plan: DeployPlan,
  facts: ProjectFacts | undefined,
): Promise<string | undefined> {
  const { target } = plan;
  if (facts === undefined || !isManagedCloudTarget(target)) return undefined;
  if (!(await managedCacheConnected(deps))) return undefined;
  const plugin = await loadManagedProviderPlugin(target.provider, {
    homeDir: deps.paths.homeDir,
    runner: deps.runner,
    env: deps.env,
    reporter: deps.reporter,
  });
  return cacheTlsNote(managedAppServices(plugin, target), facts);
}

/**
 * `opscrew provision` on a managed cloud (AWS, Azure, Google Cloud): the domain's Cloudflare zone
 * found first (a missing token or zone stops before anything changes), then the cloud's own flow,
 * which writes the domain's records through a Cloudflare records plan approved by its hash. With
 * `--plan-only` that plan's hash is `cloudflarePlanHash`.
 */
async function provisionManagedCloud(
  deps: PhaseDeps,
  designed: DeployPlan,
  options: RunProvisionOptions,
): Promise<ProvisionResult> {
  let plan = designed;
  await requireReadableFiles(deps, plan, options);
  const chosen = await chooseEngine(deps, plan.infra.engine, options.services?.engine);
  await requireOwnPlace(deps, plan, { command: "provision", engine: chosen });
  if (options.planOnly !== true && (await managedDeployed(deps.paths, plan))) {
    await requireNoUnfinishedRestore(
      deps,
      plan,
      "change the infrastructure",
      restoredDatabase(deps, plan, async () => chosen),
      // `rotate database` leaves that to it, for a host and after a stop.
      { setsPassword: true },
    );
    if (partsFromBucket(plan)) {
      await requireNoUnfinishedFiles(deps, plan, "take the app's bucket from it");
    }
  }
  // OpsCrew 0.2.17 and older designed a further app here without its key, which the names of its
  // GitHub variables and secrets need: without it they are the first app's.
  const key = deps.paths.app;
  if (key !== undefined && plan.app.key === undefined) {
    plan = { ...plan, app: { ...plan.app, key } };
    if (options.planOnly !== true) await writePlanIfChanged(deps, plan);
  }
  const arch = await readArtifact("architecture", deps.paths.files.architecture).catch(
    () => undefined,
  );
  const owner = arch?.facts.git.owner?.trim();
  const repo = arch?.facts.git.repo?.trim();
  const githubRepo = owner && repo ? `${owner}/${repo}` : undefined;
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  await requireKnownOrigin(deps, githubRepo, {
    analyze: `opscrew analyze${await appFlag(deps.paths.root, deps.paths.app)}`,
    again: `opscrew provision${flag}`,
  });
  const zone = await managedCloudflareZone(deps, plan, options.services ?? {});
  const engine = placedEngine(deps, plan, chosen);
  // An ec2-compose host deploys as OpsCrew's servers do (#87): where its deploy secrets live (a
  // GitHub environment, created when missing, or repository secrets) is settled before anything is
  // rendered, since the deploy workflow reads them from there. A plan-only run doesn't ask for it.
  let github: ManagedGitHubTarget | null | undefined;
  // A deploy secret another app keeps a value of its own in stops here, before the server (#642).
  if (owner && repo) await requireOwnSecretNames(deps, { owner, repo }, plan);
  // What the deploys' login is bound to is part of the plan, so a plan-only run reads it too.
  const githubSubjectRepo = await tokenSubjectRepo(deps, {
    plan,
    githubRepo,
    github: options.services?.github,
    again: `opscrew provision${flag}`,
  });
  if (isCloudHostTarget(plan.target) && options.planOnly !== true) {
    github = (await managedGitHubTarget(deps, options)) ?? null;
    // The deploy secrets stored after the apply need this token: check it before any change.
    if (github !== null && options.secrets !== false) {
      requireCloudflareDnsToken(deps, plan);
      await requireNewestValues(deps, await hostView(deps, plan), github.github, {
        again: `opscrew provision${flag}`,
      });
    }
    if (github !== null) {
      const placed = await placeDeploySecrets(deps, github.github, plan, {
        command: `opscrew provision${flag}`,
        phase: "provision",
        planOnly: false,
      });
      if (placed.plan !== plan) {
        const { owner, repo } = github.github;
        await requireOwnSecretNames(
          deps,
          { owner, repo },
          placed.plan,
          "No server and no deploy secret was changed.",
        );
        plan = placed.plan;
        await writePlanIfChanged(deps, plan);
      }
    }
  }
  // An app that leaves its EC2 server takes this computer's values along (#564): older ones than
  // the server's deploys have, or none, stop here (#580). Once it left, those deploys are over.
  const server = onCloudHost(plan);
  if (server !== undefined && options.planOnly !== true) {
    const host = await hostView(deps, server.plan);
    const on = await deployedComputes(deps.paths, plan);
    // A state that can't be read here says nothing, so this computer's record does.
    const leaves =
      on.includes(server.compute) || (on.length === 0 && (await storedAppValues(deps, host)));
    if (leaves) github = (await managedGitHubTarget(deps, options)) ?? null;
    if (leaves && github) {
      await requireNewestValues(deps, host, github.github, { again: `opscrew provision${flag}` });
    }
  }
  const common = {
    plan,
    engine,
    ...(githubRepo === undefined ? {} : { githubRepo }),
    githubSubjectRepo,
    ...(zone === undefined ? {} : { cloudflare: zone }),
    ...(options.planOnly === true ? { planOnly: true } : {}),
    // A hash that names the cloud's saved plan applies it instead of planning again.
    ...(options.approveHashes === undefined ? {} : { approveHashes: options.approveHashes }),
    valueServices: options.services ?? {},
  };
  const result = await cloudOfPlan(plan).provision(deps, common);
  // Then its SSH host key is pinned, its address recorded for the commands that reach it later
  // (status, logs, verify), and the deploy secrets stored in GitHub, before the pull request.
  const { serverHost, serverCreated, appEnvironment: environment } = result;
  let stored: { target?: ManagedGitHubTarget | null; secretsStored?: boolean } =
    github === undefined ? {} : { target: github };
  if (serverHost !== undefined && options.planOnly !== true) {
    const services = options.services ?? {};
    const reach = await readyEc2ComposeHost(deps, {
      host: serverHost,
      again: continuesHint(`opscrew provision${flag}`),
      services,
      infraDir: plan.infra.dir,
      ...(serverCreated ? { created: true } : {}),
    });
    await recordServerAddress(deps.paths, { ipv4: serverHost });
    const target = github ?? undefined;
    if (target === undefined) {
      deps.reporter.warn(
        `The deploy secrets were not stored in GitHub either, so a deploy would fail. Fix the issue above and re-run \`opscrew provision${flag}\`.`,
      );
    }
    const cloudfrontOriginKvsArn =
      typeof result.applyResult?.outputs?.cloudfront_origin_kvs_arn === "string" &&
      result.applyResult.outputs.cloudfront_origin_kvs_arn.length > 0
        ? result.applyResult.outputs.cloudfront_origin_kvs_arn
        : undefined;
    const secretsStored =
      target === undefined
        ? false
        : await deploySecretsStep(deps, {
            store: options.secrets !== false,
            plan,
            save: async () => {
              await storeEc2ComposeDeploySecrets(deps, {
                plan,
                github: target.github,
                host: reach.host,
                knownHosts: reach.knownHosts,
                services,
                ...(environment === undefined ? {} : { environment }),
                ...(cloudfrontOriginKvsArn !== undefined ? { cloudfrontOriginKvsArn } : {}),
              });
            },
            where: { host: reach.host, owner: target.github.owner, repo: target.github.repo },
            noun: "server",
          });
    stored = { target: target ?? null, secretsStored };
  }
  const pr =
    options.planOnly !== true
      ? await publishManagedCloudDeployment(deps, plan, result.renderedFiles, options, {
          ...stored,
          appNote: await managedCacheNote(deps, plan, arch?.facts),
        })
      : {};
  if (result.mergeFirst !== undefined) deps.reporter.warn(result.mergeFirst);
  // The plan's own counts don't say that it takes a name when it is a rule that deletes.
  const typedName =
    options.planOnly !== true
      ? undefined
      : (result.typedName ?? (deletesOldVersions(result.planSummary) ? plan.app.name : undefined));
  return {
    applied: result.applied,
    outputs: result.applyResult?.outputs ?? {},
    planHash: result.planSummary.planHash,
    ...(typedName === undefined
      ? {}
      : { typedNames: { [result.planSummary.planHash]: { phrase: typedName, deletes: true } } }),
    ...(result.dnsPlanHash === undefined ? {} : { cloudflarePlanHash: result.dnsPlanHash }),
    ...(result.leftDnsPlanHash === undefined
      ? {}
      : { leftRecordsPlanHash: result.leftDnsPlanHash }),
    ...(result.later === undefined ? {} : { later: result.later }),
    ...pr,
  };
}

/**
 * The repair of the app's server when its first boot fails (FR-3109): only in `opscrew provision`,
 * before the app's first deploy (the server holds nothing yet), with the server's id from the
 * infrastructure outputs, the image it was created from and the first-boot file its module
 * renders from `firstBoot`. None otherwise.
 */
function appServerRepair(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    phase: ProvisionPhase;
    outputs: Record<string, unknown>;
    services: Pick<ProvisionServices, "provider">;
    firstBoot: Omit<CloudInitInputs, "web">;
    command: string;
  },
): NewServerRepair | undefined {
  const serverId = stringOutput(input.outputs, "server_id");
  const { target } = plan;
  if (
    input.phase !== "provision" ||
    plan.deployment.firstDeployAt !== undefined ||
    serverId === undefined ||
    !isCloudTarget(target)
  ) {
    return undefined;
  }
  return {
    servers: (input.services.provider ?? vpsConnector(target.provider, deps)).servers,
    serverId,
    app: plan.app.name,
    image: target.image,
    // The app's server serves the web, as its module's `web` defaults to.
    userData: async () => renderCloudInit({ ...input.firstBoot, web: true }),
    command: input.command,
    // The restart takes the app's name alone, but a script's `--confirm` without `--approve`
    // only plans: the run that restarts names the infrastructure plan, which changes nothing.
    script: `run \`${input.command} --plan-only\`, then \`${input.command} --approve <the hash it prints> --confirm ${plan.app.name}\``,
  };
}

/**
 * Resolves the server's non-secret host and pinned SSH `known_hosts` for a pipeline file that holds
 * them ({@link pinsServerAddress}) before step 4 renders it, when they are already known here.
 * On a rerun after the first provision, rendering the pinned workflow up front keeps the copy on
 * disk identical so `approveAndWriteRenderedFiles` sees zero changes (SC-6104).
 */
async function knownPinnedTarget(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  input: {
    sharedRun?: { reach: { host: string; knownHosts: string } };
    ownRun?: Pick<OwnServerRun, "session" | "address" | "target" | "sshPort">;
    knownServer?: ServerAddress;
  },
): Promise<{ host: string; knownHosts: string } | undefined> {
  if (!pinsServerAddress(plan)) return undefined;
  if (input.sharedRun !== undefined) {
    return { host: input.sharedRun.reach.host, knownHosts: input.sharedRun.reach.knownHosts };
  }
  if (input.ownRun !== undefined) return ownDeployHostTarget(input.ownRun, plan);
  if (input.knownServer === undefined) return undefined;
  const knownHostsText = await readTextIfExists(deps.paths.files.knownHosts);
  if (knownHostsText === undefined) return undefined;
  const reach = await privateReach(deps, plan, APP_SERVER, { port: 22, own: false });
  const host = reach?.host ?? input.knownServer.ipv4;
  const name = knownHostsName(host, reach?.port ?? 22);
  const pinnedForName = keysFor(knownHostsText, name);
  const keys =
    pinnedForName.length > 0 ? pinnedForName : keysFor(knownHostsText, input.knownServer.ipv4);
  if (keys.length === 0) return undefined;
  return { host, knownHosts: `${keys.map((key) => `${name} ${key}`).join("\n")}\n` };
}

/** What an earlier run of `plan` left unfinished: only a run that applies goes on. */
export function unfinished(plan: DeployPlan, phase: ProvisionPhase): LaterPlan[] {
  const notes: LaterPlan[] = [];
  if (plan.move !== undefined && plan.move.step !== "switched") {
    notes.push({
      plan: `the switch of ${plan.move.service} to another server`,
      why: `The move of ${plan.move.service} to another server isn't finished.`,
    });
  }
  const standbys = phase === "provision" ? replicasLeft(plan) : [];
  if (standbys.length > 0) {
    notes.push({
      plan: `the copy or the removal of the standby of ${listText(standbys)}`,
      why: `The standby of ${listText(standbys)} still has to be copied or removed, which has approvals of its own.`,
    });
  }
  return notes;
}

/** The host plan of the next run once the server has its private address. */
const portainerOnNetwork = (command: string): PlanToCome => ({
  plan: "the host plan that puts Portainer's web UI on your server's private address",
  why: `Portainer's web UI goes on your server's private address at the next \`${command}\`: this run sets up the private network, and Docker can publish only on an address the server has.`,
});

/** What approving each host plan of `outcomes` needs typed, by the plan's hash. */
function typedNamesOf(outcomes: readonly (HostPlanOutcome | undefined)[]) {
  return Object.fromEntries(
    outcomes.flatMap((outcome) =>
      outcome?.typed === undefined ? [] : [[outcome.hash, outcome.typed] as const],
    ),
  );
}

/** The plans of leaving home a `--plan-only` run names for its approval command. */
function leavingHashes(
  leaving: LeavingHome | undefined,
): Pick<ProvisionResult, "leaveHomeHostPlanHash" | "homeRecordsPlanHashes"> {
  return {
    ...(leaving?.hostPlanHash !== undefined ? { leaveHomeHostPlanHash: leaving.hostPlanHash } : {}),
    ...(leaving?.recordsPlanHashes !== undefined
      ? { homeRecordsPlanHashes: leaving.recordsPlanHashes }
      : {}),
  };
}
