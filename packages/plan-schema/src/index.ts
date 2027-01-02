/**
 * @opscrew/plan-schema: zod schemas, inferred types and read/write helpers
 * for the OpsCrew artefacts (`opscrew/declared.yaml`, `opscrew/architecture.json`, `opscrew/requirements.yaml`,
 * `opscrew/plan.yaml`, `opscrew/credentials.yaml`, a further app's `opscrew/apps/<key>/app.yaml`), the names derived from an
 * app's key, and the non-persisted interview question and design option shapes.
 */
export type { Currency, Money, PhaseName } from "@opscrew/contracts";
export {
  type AdminPort,
  type AdminPortCloudflareAccess,
  AdminPortCloudflareAccessSchema,
  type AdminPortGate,
  AdminPortGateSchema,
  type AdminPortPublic,
  AdminPortPublicSchema,
  adminPortsOf,
  cloudflareAccessAdminPortsOf,
  hasPublicAdminPorts,
  isNativeGamePage,
  MIN_ADMIN_PORT_IPV4_PREFIX,
  MIN_ADMIN_PORT_IPV6_PREFIX,
  type ProvisionedPublicAdminPage,
  ProvisionedPublicAdminPageSchema,
  type PublicAdminPort,
  publicAdminPortsOf,
} from "./admin-ports";
export * from "./apps";
export * from "./architecture";
export * from "./aws";
export * from "./azure";
export {
  type CatalogueProvider,
  PlainUrlSchema,
  type ProviderCatalogue,
  ProviderCatalogueSchema,
} from "./catalogue";
export {
  CICD_HOSTS,
  CICD_PROVIDERS,
  CICD_REGISTRIES,
  type CicdHost,
  type CicdProvider,
  type CicdRegistry,
  type CicdRegistryMode,
  cicdHost,
  DEFAULT_CICD_PROVIDER,
  type GitHubOnlyFeature,
  onGitHub,
  type RegistryLogin,
} from "./cicd-hosts";
export { hasCloudFront, isCloudHostTarget } from "./cloud-host";
export {
  AbsContainerPathSchema,
  AppDependsOnSchema,
  allCompanionsOf,
  COMPANION_CAP_ALLOWLIST,
  type CompanionCapability,
  CompanionCapabilitySchema,
  CompanionEnvSchema,
  type CompanionHealthCheck,
  CompanionHealthCheckSchema,
  type CompanionImage,
  CompanionImageSchema,
  type CompanionService,
  CompanionServiceSchema,
  CompanionsSchema,
  CompanionUserSchema,
  type CompanionVolumeMount,
  CompanionVolumeMountSchema,
  checkCompanions,
  checkDeclaredCompanions,
  companionImageRef,
  companionMemoryMb,
  companionsOf,
  ExecArgvSchema,
  forbiddenCompanionEnvNameReason,
  hasCompanions,
  MAX_COMPANIONS,
  normalizeContainerPath,
} from "./companions";
export {
  COMPILED_BUILD_FIELD_LANGUAGES,
  COMPILED_BUILD_FIELDS,
  type CompiledBuildField,
  type CompiledBuildView,
  compiledBuildIssues,
  JVM_MAX_RAM_PERCENTAGE_RANGE,
} from "./compiled-runtime";
export * from "./components";
export * from "./controller-policies";
export * from "./credentials";
export {
  DATA_ENCRYPTION_FILE_SIZE_GB_RANGE,
  DATA_KEY_ENV_VAR,
  type DataEncryption,
  DataEncryptionSchema,
  UNLOCK_SSH_KEY_ENV_VAR,
} from "./data-encryption";
export { DECLARED_BY_DESIGN, type DeclaredApp, DeclaredAppSchema } from "./declared";
export * from "./design";
export {
  EDGE_PROVIDER_IDS,
  EDGES,
  type EdgePlanFacts,
  type EdgeProviderId,
  SEPARATE_EDGE_PROVIDER_IDS,
  type SeparateEdgeProviderId,
  SHARED_HEADER_EDGE_IDS,
} from "./edges";
export {
  ELIXIR_BUILD_FIELDS,
  ELIXIR_OTP_COMPAT,
  ELIXIR_VERSIONS,
  type ElixirBuildField,
  type ElixirBuildView,
  type ElixirVersion,
  elixirBuildIssues,
  OTP_VERSIONS,
  type OtpVersion,
} from "./elixir-runtime";
export {
  checkEncryptedEnvFile,
  type EncryptedEnvFileFields,
  EncryptedEnvFileSchema,
} from "./encrypted-env";
export {
  type EncryptedFileMount,
  EncryptedFileMountSchema,
  isAtOrInside,
  MAX_ENCRYPTED_FILES,
} from "./encrypted-files";
export * from "./enums";
export {
  appsOf,
  environmentsOf,
  otherAppDirs,
  previewEnvironmentOf,
  type RepositoryApp,
  resolveEnvironmentPaths,
} from "./environments";
export * from "./facts";
export * from "./game-server";
export * from "./gcp";
export {
  GITEA_DEFAULT_SSH_PORT,
  GITEA_DEFAULT_TOKEN_SCOPES,
  GITEA_MEMORY_DEFAULTS,
  GITEA_TOKEN_SCOPES,
  type GiteaAppIntegration,
  GiteaAppIntegrationSchema,
  type GiteaDatabase,
  GiteaDatabaseSchema,
  GiteaSchema,
  type GiteaSettings,
  GiteaSshSchema,
  type GiteaSshSettings,
  type GiteaTokenScope,
  GiteaTokenScopeSchema,
  GiteaWebhookSchema,
  type GiteaWebhookSettings,
  giteaOf,
} from "./gitea";
export {
  checkHeadscaleUpgrade,
  HEADSCALE_DEFAULT_ADMIN_USER,
  HEADSCALE_DEFAULT_BASE_DOMAIN,
  HEADSCALE_MEMORY_DEFAULT_MB,
  HeadscaleAdminUserSchema,
  HeadscaleSchema,
  type HeadscaleSemver,
  type HeadscaleSettings,
  type HeadscaleUpgradeCheck,
  HeadscaleVersionSchema,
  headscaleOf,
  parseHeadscaleVersion,
} from "./headscale";
export {
  dockerChecksApp,
  type HealthCheck,
  HealthCheckSchema,
  LINUXGSM_INSTALL_SECONDS_DEFAULT,
  requireWebProcess,
  type WebProcess,
  webProcessOf,
} from "./health-check";
export * from "./interview";
export {
  ArtifactError,
  type ArtifactKind,
  type ArtifactOf,
  isNewerOpscrewVersion,
  type ParseArtifactOptions,
  parseArtifact,
  readArtifact,
  readArtifactFields,
  readDeployedPlan,
  readOptionalArtifact,
  readOptionalDeployedPlan,
  serializeArtifact,
  setCurrentOpscrewVersion,
  writeArtifact,
} from "./io";
export {
  JS_BUILD_FIELDS,
  JS_RUNTIME_MATRIX,
  JS_RUNTIMES,
  type JsBuildField,
  type JsFramework,
  type JsRuntime,
  JsRuntimeSchema,
} from "./js-runtime";
export { ENABLED_JS_RUNTIMES } from "./js-runtime-gate";
export * from "./kubernetes";
export { LINUXGSM_FIRST_PASSWORDS, linuxGsmFirstPassword } from "./linuxgsm-first-password";
export {
  DOCKER_COMMAND_RCON_PROTOCOLS,
  type DockerCommandRconProtocol,
  dockerCommandRconProtocol,
  dockerRconMayBePublic,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_GAMES,
  LINUXGSM_RCON_PROTOCOLS,
  type LinuxGsmRconFormat,
  type LinuxGsmRconGame,
  type LinuxGsmRconProtocol,
  type LinuxGsmRconWrite,
  linuxGsmRconGame,
  linuxGsmRconReachable,
  linuxGsmRconRefusal,
  linuxGsmRconTransport,
} from "./linuxgsm-rcon";
export {
  GAME_STEAM_LOGIN_NAMES,
  GAME_STEAM_PASSWORD,
  GAME_STEAM_USER,
  gameNeedsSteamLogin,
  isGameSteamLoginName,
  LINUXGSM_STEAM_LOGIN_SCRIPTS,
  linuxGsmNeedsSteamLogin,
} from "./linuxgsm-steam-login";
export * from "./mail-server";
export { mailServerEnabled } from "./mail-server-gate";
export {
  MIGRATION_TOOLS,
  type Migrations,
  MigrationsSchema,
  type MigrationTool,
} from "./migrations";
export {
  kernelNumber,
  MONGODB_REFUSED_KERNELS,
  MONGODB_REFUSED_KERNELS_TEXT,
  mongodbRefusesKernel,
} from "./mongodb-kernel";
export { MONGODB_REPLICA_SET, mongodbInitiate } from "./mongodb-replica-set";
export { isOutsideMember, monitoringOf, monitoringServerName } from "./monitoring";
export { noRunnerRefusals, releasedByUser } from "./no-runner";
export {
  ENABLED_PHP_RUNTIMES,
  PHP_BUILD_FIELD_KINDS,
  PHP_RUNTIME_MATRIX,
  PHP_RUNTIMES,
  type PhpBuildField,
  type PhpFramework,
  type PhpRuntime,
  PhpRuntimeSchema,
  phpBuildIssues,
} from "./php-runtime";
export {
  type AppCopy,
  type AppCopyFields,
  appCopies,
  appCopyServers,
  createdCopies,
  DeviceNameSchema,
  GRANTABLE_KINDS,
  hasRemoteAppCopies,
  inPrivateNetworks,
  isMeshNodeFiltered,
  isMeshOnlyNetwork,
  type MeshAppliedPolicy,
  MeshAppliedPolicySchema,
  type MeshConfig,
  MeshConfigSchema,
  MeshControlUrlSchema,
  type MeshNode,
  MeshNodeSchema,
  MeshTagSchema,
  type Move,
  MoveSchema,
  type Network,
  type NetworkMember,
  NetworkSchema,
  networkInterface,
  networkMemberAddress,
  networkSshInterface,
  type ReplicaRecord,
  ReplicaRecordSchema,
  replicasOn,
  SERVER_ADDRESS_RANGE,
  serverOfService,
  serversRunning,
  servicesOn,
  TAILSCALE_INTERFACE,
  targetName,
  WIREGUARD_FIRST_PORT,
  WireGuardKeySchema,
  webServers,
  workerServers,
} from "./placement";
export * from "./plan";
export * from "./pool";
export {
  allPublicPortsOf,
  firewallPortsOf,
  formatPublicPort,
  hasMailPublicPorts,
  MAIL_PUBLIC_PORTS,
  MAX_PUBLIC_PORTS,
  MAX_SHARED_PORTS,
  type PublicPort,
  type PublicPortProtocol,
  PublicPortProtocolSchema,
  type PublicPortPublishMode,
  PublicPortPublishModeSchema,
  PublicPortSchema,
  PublicPortsSchema,
  publicPortsOf,
  rendersServerFirewall,
  type SharedPort,
  SharedPortSchema,
  SharedPortsSchema,
  type SharedWeb,
  SharedWebSchema,
  serverPublicPortsOf,
  type WebPortsOpenTo,
  WebPortsOpenToSchema,
} from "./public-ports";
export {
  PYTHON_BUILD_FIELD_KINDS,
  PYTHON_INTERFACES,
  PYTHON_RUNTIME_MATRIX,
  PYTHON_RUNTIMES,
  type PythonBuildField,
  type PythonFramework,
  type PythonInterface,
  type PythonRuntime,
  PythonRuntimeSchema,
} from "./python-runtime";
export { ENABLED_PYTHON_RUNTIMES } from "./python-runtime-gate";
export {
  DEPLOY_REST_MINUTES,
  mostJobMinutes,
  mostReleaseMinutes,
  PORTAINER_RELEASE_MINUTES,
  RELEASE_LIMIT_MINUTES,
  releaseLimitMinutes,
} from "./release-timeout";
export * from "./requirements";
export {
  RUBY_BUILD_FIELD_KINDS,
  RUBY_RUNTIME_MATRIX,
  RUBY_RUNTIMES,
  RUBY_VERSIONS,
  type RubyBuildField,
  type RubyFramework,
  type RubyRuntime,
  RubyRuntimeSchema,
  type RubyVersion,
} from "./ruby-runtime";
export { ENABLED_RUBY_RUNTIMES } from "./ruby-runtime-gate";
export {
  MAX_RUNNER_LABEL_LENGTH,
  MAX_RUNNER_LABELS,
  ownMachineField,
  RunnerLabelsSchema,
  runsOnOwnMachine,
} from "./runner-labels";
export * from "./scan-config";
export {
  cloudSchedule,
  readSchedule,
  runsPerMonth,
  type Schedule,
  type ScheduleTarget,
  scheduleDays,
  shortestGapSeconds,
} from "./schedule";
export { secretsOnServer, serverSecretsRefusals } from "./server-secrets";
export {
  publicServiceVariableNames,
  type ServiceVariables,
  ServiceVariablesSchema,
  serviceVariableNames,
} from "./service-variables";
export {
  SIGNING_KEY_TYPES,
  type SignedReleases,
  SignedReleasesSchema,
  type SigningKey,
  signedReleasesRefusals,
  signingKeyBody,
} from "./signed-releases";
export { type SingleWebRefusal, SingleWebSchema, singleWebRefusal } from "./single-web";
export { type StorageServer, StorageServerSchema } from "./storage-server";
export {
  appFolderSnapshotOf,
  hasLocalStorage,
  MAX_STORAGE_VOLUMES,
  RESERVED_STORAGE_VOLUME_NAMES,
  type SnapshotFolder,
  STORAGE_VOLUME_SNAPSHOTS,
  StorageFilesSchema,
  type StorageVolume,
  StorageVolumeNameSchema,
  StorageVolumeSchema,
  type StorageVolumeSnapshot,
  StorageVolumesSchema,
  snapshotFolders,
  storageDirsOverlap,
  storageFilesSnapshotOf,
  storageVolumeKey,
  storageVolumeSnapshotOf,
  storageVolumesCopied,
  storageVolumesOf,
} from "./storage-volumes";
export {
  hostTuning,
  serviceTuning,
  TUNING_SETTINGS,
  type TuningEntry,
  TuningEntrySchema,
  TuningSchema,
  type TuningSetting,
  TuningSettingSchema,
  tunableServices,
  tunedServers,
  tuningPlace,
  tuningThatFits,
  tuningValue,
} from "./tuning";
