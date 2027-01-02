import { join } from "node:path";
import {
  type HomeNetwork,
  type HostFacts,
  readableRecords,
  type SwapDeviceFact,
} from "@opscrew/connector-ssh-host";
import type { ComputeCatalog, VpsProviderId } from "@opscrew/contracts";
import {
  canonicalJson,
  formatMoney,
  isUserFacingError,
  listText,
  lowerFirst,
  MANAGED_CLOUD_NAMES,
  OpsCrewError,
  plural,
  readTextIfExists,
  toPosixRelative,
} from "@opscrew/core";
import {
  type CompiledRuntimeSignals,
  detectPhpNeeds,
  detectProjectDetails,
  detectPythonRuntime,
  detectRubyRuntime,
  detectSite,
  type ElixirRuntimeSignals,
  listProjectFiles,
  normalizeAppDir,
  type PhpRuntimeSignals,
  type PythonRuntimeSignals,
  type RubyRuntimeSignals,
  type SiteDetection,
} from "@opscrew/detect";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  type CompiledRuntimeLanguage,
  caddyMemoryMb,
  checkGameServerAgent,
  type EdgeProxy,
  ELIXIR_DEFAULT_PORT,
  edgeMemoryMb,
  edgeProxy,
  gameAgentControlsLine,
  gameAgentTypedConfigLine,
  gameServerBoundsDisclosure,
  KAMAL_PROXY_MEMORY_MB,
  nativeLocalServices,
  nativeRemoteServices,
  onSwarm,
  portainerSwarmBindMountWarning,
  type RubyBuiltApp,
  requireKubernetesSupport,
  serviceSpec,
  swarmOverlayEncrypted,
  webOnlyFromCloudflare,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  allPublicPortsOf,
  type CloudDeployTarget,
  type CloudProvider,
  CloudProviderSchema,
  type DataEncryption,
  DEFAULT_CICD_PROVIDER,
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type DeployProvider,
  type DeployTarget,
  type DesignOption,
  dockerRconMayBePublic,
  ENABLED_JS_RUNTIMES,
  ENABLED_PYTHON_RUNTIMES,
  EnvironmentSchema,
  environmentsOf,
  GameServerAgentSchema,
  gameServerAgentOf,
  type HealthCheck,
  infraDirFor,
  isCloudProvider,
  isHostingTarget,
  isManagedCloudProvider,
  isManagedCloudTarget,
  isNativeGamePage,
  isServerlessProvider,
  isServerlessTarget,
  type LinuxGsmPort,
  type LocalhostDeployTarget,
  linuxGsmOf,
  linuxGsmRconGame,
  linuxGsmRconToken,
  type MonitoringSettings,
  nativeGameRootIssue,
  type Observability,
  type OwnDeployTarget,
  onGitHub,
  onOneServer,
  type PlanService,
  type PortainerDeployTarget,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  readOptionalArtifact,
  runsWithoutWeb,
  type ServerlessProvider,
  webProcessOf,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { cloudProvider, setsUpByHostPlan } from "@opscrew/providers";
import {
  checkCompiledRuntimeConfig,
  checkElixirRuntimeConfig,
  untrackedFiles,
} from "@opscrew/secops";
import {
  compiledDockerAssetOptions,
  compiledRuntimeDockerfileOf,
  elixirRuntimeDockerfileOf,
  jsRuntimeDockerfileOf,
  plannedPythonDockerfile,
  pythonRuntimeDockerfileOf,
  rubyRuntimeDockerfileOf,
} from "../adapt/build-files";
import {
  type CompiledBuiltAppPayload,
  compiledBuiltAppFor,
  compiledRuntimeSignals,
} from "../analyze/compiled";
import { elixirBuiltApp, elixirRuntimeSignals } from "../analyze/elixir";
import { phpRuntimeSignals } from "../analyze/php";
import { appCandidatesText } from "../analyze/summary";
import { appFlag } from "../apps/choice";
import { requireOnePagesSite, requireUniqueNames, uniqueNamesHint } from "../apps/names";
import { readBenchmarkStore } from "../benchmark/store";
import {
  type CheckRepositoryApi,
  type CheckRepositoryFacts,
  checkDesignText,
  readCheckRepository,
} from "../check/design";
import {
  repositoryCheckSettings,
  requireCheckSettingsPlace,
  requireUptimeSettings,
  withDesignedCheck,
} from "../check/settings";
import { cloudOf } from "../clouds";
import type { PhaseDeps } from "../context";
import {
  applyDeclared,
  declaredFile,
  declaredForTarget,
  readDeclared,
  withDeclaredComponents,
  withDeclaredFacts,
  withoutDeclaredChanges,
} from "../declared";
import { movedGamePort } from "../declared/apply";
import { defaultBranchOf } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { refuseClusterPromotion, requireNoneFromCluster } from "../environments/cluster-promotion";
import { requireOwnHostnames } from "../environments/hostnames";
import { environmentPaths, referenceAppName } from "../environments/paths";
import { readEnvironmentRequirements } from "../environments/requirements";
import {
  type SharedPartsSource,
  sharedPartsSource,
  sharedStorage,
  withSharedParts,
} from "../environments/shared-parts";
import { steamLoginDesignLine } from "../game-steam/login";
import {
  buildLocalhostOption,
  LOCALHOST_PRICE_NOTE,
  type LocalhostDesignChoice,
  localhostDesignChoice,
  localhostImageWarnings,
  onThisComputer,
} from "../localhost/design";
import { githubRegistry, type LocalRegistry } from "../localhost/image";
import type { LocalhostServices } from "../localhost/services";
import type { NetworkHostFacts } from "../network";
import {
  requireOwnSwarmDeploys,
  swarmCloudflareAccessWarnings,
  swarmCompanionTmpfsWarnings,
  swarmCopiesWarnings,
  swarmEncryptionWarnings,
} from "../own/swarm";
import { requireSwarmStack } from "../portainer/swarm";
import { refusedBeforeChange, sharedPreviewsLimit } from "../previews/host";
import {
  DEFAULT_CLOUD_PROVIDER,
  type OwnServerFacts,
  planProvider,
  providerProfile,
  requestedProvider,
  requestedRegion,
  vpsConnector,
} from "../providers";
import { type AgentGitHub, previewServerAgent } from "../provision/agent";
import { platformAgentSource } from "../provision/agent-source";
import { dockerFirstPasswordNotes } from "../provision/docker-first-password";
import { moveInProgress, requireNoMoveInProgress } from "../provision/guard";
import { type KubernetesServices, readKubernetesRecord } from "../provision/kubernetes-client";
import type { ProvisionServices } from "../provision/types";
import {
  adoptsServers,
  appMemoryMb,
  designOptionLine,
  hasDeployment,
  hasState,
  keepCostTimes,
  type MemoryLimit,
  memoryHeadroom,
  type OwnServerConnection,
  readAdoptedServer,
  readCreatedServer,
  readOwnServer,
  readPortainerConnection,
  serverAddress,
  serverlessName,
  serviceFilledNames,
  writePlan,
} from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { decryptedFilesOf, readAppFiles } from "../shared/encrypted-files";
import { reasonOf } from "../shared/errors";
import {
  gitHubOnlySettingWarnings,
  promotesNothing,
  requirePromotes,
  requireRootPipeline,
  requireSourceOnHost,
  withInstanceHost,
} from "../shared/git-platform";
import { githubClientFromToken } from "../shared/github";
import { NATIVE_GAME_AGENT_MEMORY_MB } from "../shared/memory";
import type { OwnServerSession } from "../shared/own-server";
import { requireSecondAppFits } from "../shared/own-server-design";
import { buildStatusLines, runPhase, supplyChainLines } from "../shared/phase-status";
import { releaseText, runningRelease } from "../shared/running-release";
import { readEncryptedEnvFile } from "../shared/values-file";
import { refuseRootProbes } from "../shared/wordpress-site";
import { servesWeb } from "../shares/first-app";
import type { OtherAppsServices } from "../shares/guard";
import type { ServingThere } from "../shares/serving";
import { siteServing, webPortsBeside } from "../shares/web-ports";
import { vercelAdditions } from "./additions";
import { adminPageLines } from "./admin-pages";
import { backgroundJobsWarning } from "./background-jobs";
import { backupsOnOrderPage, orderPageBackupsText } from "./backups";
import { besideOtherApps } from "./beside";
import {
  appBuildOf,
  type BuilderChoice,
  chooseBuilder,
  isBun,
  phpExtensionsLine,
  railpackPhpExtensions,
} from "./builder";
import {
  appDirOf,
  type CodeChangeSignals,
  collectCodeChangeSignals,
  deriveCodeChanges,
  readScanReport,
} from "./code-changes";
import {
  checkCompiledApp,
  compiledSetFlags,
  compiledSettingsOf,
  compiledSummaryLines,
  designCompiledBuild,
  isCompiledLanguage,
} from "./compiled-runtime";
import {
  type Components,
  type DesignedComponents,
  designComponents,
  dropUnsupportedAbsoluteStorage,
  keptChangesLine,
  memoryText,
  type PlannedProcesses,
  routeJobsOffText,
  uncallableRouteJobs,
} from "./components";
import { convertMoney, EXCHANGE_RATE_NOTE, offerTerms, priceLabel } from "./cost";
import {
  type CreatedTarget,
  createdHomeDesign,
  createdPlan,
  createdServerUnknown,
  priceCreated,
} from "./created";
import {
  dataEncryptionSummaryLines,
  designDataEncryption,
  requireDataEncryptionSupported,
  resolveEncryptDataChoice,
} from "./data-encryption";
import {
  checkElixirApp,
  designElixirBuild,
  elixirSetFlags,
  elixirSettingsOf,
} from "./elixir-runtime";
import { encryptedEnvSummary } from "./encrypted-env";
import { keepFolderCopies } from "./folder-copies";
import { gameExtraDiskGb, gameServerFit } from "./game-capacity";
import {
  type GamePortFacts,
  installedPortOffset,
  pickGamePortOffset,
  takenPorts,
} from "./game-ports";
import {
  checkDockerToNativeSwitch,
  dockerToNativeDesignNote,
  dropNativeCatalogAgentWorker,
  rebaseAgentForRuntimeSwitch,
} from "./game-runtime-switch";
import {
  cicdSetFlags,
  type DesignedGitHost,
  designGitHost,
  gitPlatformOf,
  noImageHere,
  planOnGitHost,
  readOrigin,
  requireHostTakes,
  validOnHost,
} from "./git-host";
import { designHome, type HomeDesign, homePlan, piStorageWarning, recordHomeDesign } from "./home";
import { designHosting, type HostingDesignChoice, hostingDeployLine } from "./hosting";
import { checkJsPlan, jsDockerfileWarning } from "./js-checks";
import { designJsBuild, type JsAppSource, jsSetFlags, jsSettingsOf, readJsApp } from "./js-runtime";
import { keptEdits } from "./kept-edits";
import {
  buildKubernetesOption,
  KUBERNETES_IMAGE_NOTE,
  KUBERNETES_PRICE_NOTE,
  type KubernetesDesignChoice,
  keptKubernetesTarget,
  kubernetesDesignChoice,
  kubernetesDnsNote,
  kubernetesServiceLines,
  onKubernetes,
  overPrivilegedText,
  refuseOverPrivileged,
  requireNoKubernetesData,
  withoutServerParts,
  writeKubernetesBootstrapRbac,
} from "./kubernetes";
import {
  MAIL_SERVER_MEMORY_MB,
  mailServerLines,
  refuseMailServerAccess,
  refuseMailServerPreviews,
  requireMailServerAlone,
  requireMailServerAvailable,
  requireMailServerKept,
  requireMailServerProvider,
  requireMailServerSize,
} from "./mail-server";
import {
  plannedParts,
  replacedValueLines,
  requireOneValueEach,
  usersOwnNames,
} from "./mapped-names";
import { checkNpmTokens, imageNpmTokens, NPM_TOKEN_FORM } from "./npm-tokens";
import { buildDesignOptionSet, lowHeadroomText, minimumMonthlyCost } from "./options";
import {
  besidePortsText,
  buildOwnServerOption,
  hasCloudflareDomain,
  hostServerNote,
  mayHavePublicIpv4,
  OWN_SERVER_PRICE_NOTE,
  type OwnServerAccess,
  type OwnServerServing,
  ownBackupsNote,
  ownServerServing,
  proxyNeedsIpv4Message,
  quotedApps,
  requireSharedEdge,
  requireSharedServing,
  servingAccess,
  sharedAccessWarning,
  sharedBackupsNote,
  sharedPlan,
  sharedPriceNote,
  sharedServerOption,
  tunnelDomainMessage,
  tunnelNeedsCloudflareDomain,
} from "./own";
import {
  behindProbeRule,
  designPhpBuild,
  phpPlanNotes,
  phpSetFlags,
  phpSettingsOf,
  readPhpSiteTexts,
  requireWordPressDatabase,
  wordpressCronJob,
  wordpressProbeNote,
  wordpressXmlrpcIgnored,
} from "./php-runtime";
import { designPlacement, onAppServer, type PlacementOptions } from "./placement";
import { hasPlacement, type PlacementEdits, readPlanWithEdits } from "./placement-edits";
import {
  noWebCheckOf,
  optionToPlan,
  refuseNoWebTarget,
  requireNoWebCron,
  unknownPortWarning,
} from "./plan";
import {
  buildPortainerOption,
  PORTAINER_HOST_NOTE,
  PORTAINER_PRICE_NOTE,
  type PortainerDesignChoice,
  portainerChoiceProblem,
  portainerDataNote,
  portainerDesignChoice,
} from "./portainer";
import {
  type PreviewDesignInput,
  type PreviewHost,
  previewCapacity,
  previewEdits,
  previewMemoryText,
  previewNeedsText,
  previewPlan,
  previewStorageLine,
  previewsLine,
  requirePreviewsFit,
} from "./previews";
import { checkPythonApp } from "./python-checks";
import {
  designPythonBuild,
  installedPythonServers,
  pythonDockerfileWarning,
  pythonPlanNotes,
  pythonSetFlags,
  pythonSettingsOf,
  servedPythonApp,
} from "./python-runtime";
import { currentOption, requireCurrentOption } from "./recorded";
import { releaseCommandNote } from "./release";
import { checkRubyApp } from "./ruby-checks";
import {
  designRubyBuild,
  rubyBuiltApp,
  rubyDockerfileWarning,
  rubyPlanWarnings,
  rubySetFlags,
  rubySettingsOf,
  rubyUnusedTokenWarning,
} from "./ruby-runtime";
import { resolveRuntime } from "./runtime-version";
import { checkPoolSize, withLoadBalancerCost } from "./scaling";
import { applied, appServerChange, deployedAppServer } from "./server-changes";
import { serverSecretsSummary } from "./server-secrets";
import {
  buildServerlessOption,
  pagesAllowedFor,
  requireServerlessFit,
  type ServerlessDesignChoice,
  serverlessCodeChanges,
  serverlessDeployLine,
  serverlessSecretWarnings,
} from "./serverless";
import {
  designedCaddyMemoryMb,
  ownServerFreeDiskGb,
  ownServerMemory,
  regionLocations,
  type ServerApp,
  sizeFor,
} from "./sizing";
import {
  droppedOffsiteLine,
  noProviderBackupsText,
  scheduleStopNote,
  snapshotDesignLines,
  withDesignedSnapshots,
} from "./snapshots";
import { checkKeptFolder, checkSqliteFolder, volumeOwnerWarning } from "./storage";
import { s3StorageServer, withStoragePlacement } from "./storage-server";
import {
  keptDeploy,
  keptHealthTimeout,
  keptReleaseTimeout,
  releaseTimeoutNote,
  snapshotSettings,
  snapshotStopNote,
} from "./strategy";
import { designWording } from "./wording";

/**
 * Besides the choice: how design reaches the extra servers the user owns (their login is asked
 * once with `askServerLogin`) and makes the private network's keys (`PlacementOptions`).
 */
export interface RunDesignOptions extends PlacementOptions {
  /**
   * Interactive picker: receives the options, and the id of the one the plan is on now when it
   * records one, and returns the chosen option id. Ignored when `optionId` is set; without either,
   * the recommended option is used.
   */
  choose?: (options: readonly DesignOption[], currentId?: string) => Promise<string>;
  /** Option id chosen up front (`opscrew design --option <id>`). */
  optionId?: string;
  /**
   * With neither `optionId` nor `choose`: use the option the plan records (`designOption`) instead
   * of the recommended one, and stop when it is no longer on offer or the plan no longer is on it
   * (`opscrew design` with no terminal, feature 098). A plan that records none gets the recommended.
   */
  reuseRecorded?: boolean;
  /**
   * Repeatable `--set <component>.<field>=<value>`: overrides for managed-cloud targets (e.g. AWS),
   * and on the other targets a Python app's runtime and workers (`build.pythonRuntime`,
   * `build.pythonWorkers`, feature 084). On every target, what only the user knows about the
   * repository's Git host: `cicd.registryHost`, `cicd.pool`, and `cicd.provider` to move a plan
   * that exists to the host origin is on (#594).
   */
  setFlags?: readonly string[];
  /**
   * Explicit `--encrypt-data` (`true`) or `--no-encrypt-data` (`false`) override for this
   * environment (feature 081, FR-8102). When omitted, an existing plan keeps its own setting and
   * a new environment inherits `requirements.encryptData`.
   */
  encryptData?: boolean;
  /**
   * Catalogue override (tests, MCP). Default: the requested provider's live catalogue when its
   * token works, else its dated static price list.
   */
  catalog?: ComputeCatalog;
  /** A server the user owns: what inspection found and how the internet reaches it. */
  ownServer?: OwnServerDesignInput;
  /**
   * A new environment's deploy source and runner (`opscrew env add`), with its runner machine and
   * where it builds, written into its first plan; a later design keeps the plan's own.
   */
  environment?: Pick<
    NonNullable<DeployPlan["environment"]>,
    "deploySource" | "runner" | "runnerHost" | "build" | "previews"
  >;
  /** A new preview environment's Cloudflare zone and chosen server type (`opscrew env add`). */
  preview?: PreviewDesignInput;
  /**
   * A new environment's `cicd.branch` (`opscrew env add --branch`), written into its first plan;
   * a later design keeps the plan's own.
   */
  branch?: string;
  /** This computer (the localhost target): its CPU and the port probe (fakes in tests). */
  localhost?: Pick<LocalhostServices, "arch" | "portFree">;
  /** The user's Kubernetes cluster, which design only reads (a fake in tests). */
  kubernetes?: KubernetesServices;
  /**
   * The app's image on GHCR (a fake in tests; default `githubRegistry`, with the user's GitHub
   * token). A promoted environment's design reads which image it and its source run when it has a
   * service its source no longer has.
   */
  registry?: Pick<LocalRegistry, "taggedDigest" | "image">;
  /**
   * The shell of an environment's server, asked for the same when it has a crash-loop rollback
   * (default: SSH).
   */
  remote?: ProvisionServices["remote"];
  /**
   * GitHub, for the scheduled check's cost: the repository's visibility, issues and the owner's
   * included Actions minutes (default: a client with the user's token; `null`: none, all unknown).
   */
  github?: CheckRepositoryApi | null;
  /**
   * GitHub, for whether OpsCrew's agent runs on the app's server: its token's name and the
   * dashboard's URL variable (default: a client with the user's token; `null`: none, and the
   * committed files decide).
   */
  agentGitHub?: AgentGitHub["api"] | null;
  /**
   * The first app's look at the server OpsCrew created for it, for the other apps' public ports
   * (`target.sharedPorts`, feature 094; default: SSH with the deploy key and ssh-host's
   * `inspectHost`; a fake in tests).
   */
  otherApps?: OtherAppsServices;
  /** Where this design replaces no plan: the workers and cron jobs the app runs where it is now. */
  running?: PlannedProcesses;
}

/**
 * Design input for a server the user already owns. The caller inspects the server (over SSH,
 * through the host adapter); design itself never connects to it.
 */
export interface OwnServerDesignInput {
  /** The inspected server, offered as the single option (ignored with a catalogue override). */
  facts?: OwnServerFacts;
  /**
   * How the internet reaches the server; default: the interview's answers. `public` means the
   * server is reachable (it is then served as `serving` or the interview's `server.serve` says).
   */
  access?: OwnServerAccess;
  /** How the site is served; default: the interview's answers (see `ownServerServing`). */
  serving?: OwnServerServing;
  /**
   * The OpsCrew apps set up on the server with the sum of their memory limits (their records): the
   * server's memory must hold this app next to the others. This app's own record, on a later
   * design, is left out by its name.
   */
  apps?: readonly ServerApp[];
  /** The server's x86 CPU has AVX (inspection's CPU flags; MongoDB 5 and later need it). */
  avx?: boolean;
  /**
   * Its WireGuard interfaces and the UDP ports in use (inspection's facts): the port of the app's
   * private network on it, when design creates one for extra servers.
   */
  network?: NetworkHostFacts;
  /** Its board and the devices of its data (inspection's facts), for the Raspberry Pi warning. */
  board?: HostFacts["board"];
  storage?: HostFacts["storage"];
  /**
   * A server at home: what `detectHomeNetwork` read on it after inspection (read again on every
   * run, never persisted; a proxied app's addresses are hidden from every line).
   */
  homeNetwork?: HomeNetwork;
  /**
   * A second app on the server OpsCrew created for another app (`own.shares`, 030): what design
   * checks this app against. `apps` then lists that app's memory limits first, and `serving`
   * follows how it is served.
   */
  shares?: SharedServerDesignInput;
  /**
   * The user's own server's topology (ports, listeners, apps, add-ons, networks and installed
   * games), read with its size, from which design moves a native game's ports apart from what
   * holds them there (feature 094, US2); absent: the game keeps its ports as declared.
   */
  gameHost?: GameHostFacts;
  /** Active swap devices read during own-server inspection (feature 081, FR-8113). */
  swap?: readonly SwapDeviceFact[];
}

/** What design reads of a server to move a native game's ports: its topology, never a credential. */
export type GameHostFacts = GamePortFacts & Pick<HostFacts, "apps" | "linuxGsm">;

/** The server a second app joins, as its fit is checked (`requireSecondAppFits`). */
export interface SharedServerFitInput {
  /** The first app's plan, from its repository folder on this computer. */
  first: DeployPlan;
  /** The server as the deploy login inspected it, root through Docker: the other apps' records. */
  facts: HostFacts;
  /** That login: the host plan design looks ahead at describes its port and host key. */
  session: OwnServerSession;
}

/** A second app's server as design reads it ({@link OwnServerDesignInput.shares}). */
export interface SharedServerDesignInput extends SharedServerFitInput {
  /**
   * What decides how a website is served there (feature 108); absent when nothing does, so the app
   * is served as on a server of its own, behind Cloudflare's proxy or with DNS only.
   */
  there?: ServingThere;
  /** The app's own plan keeps its Cloudflare domain on DNS only; counts only without `there`. */
  dnsOnly?: true;
  /** The reverse proxy every website there shares; absent while none runs. */
  edge?: EdgeProxy;
}

export interface DesignResult {
  options: DesignOption[];
  chosen: DesignOption;
  /** True when `chosen` is the option the plan recorded, reused (`reuseRecorded`). */
  keptRecorded: boolean;
  plan: DeployPlan;
  /** Where prices came from. */
  priceSource: "live" | "static";
  /** Plain-English warnings that were also sent to the reporter. */
  warnings: string[];
  /**
   * The image builder, deploy strategy and supply-chain lines, each with its reason, and the
   * additions written from `vercel.json` with the rules left out, as design reported them.
   */
  lines: string[];
}

/**
 * The design phase: reads `opscrew/architecture.json` and `opscrew/requirements.yaml`, prices 2–3
 * options on the requested provider (live catalogue when its token verifies, otherwise the dated
 * static table with a warning), lets the user choose (or takes `optionId` / the recommendation),
 * derives the code changes and writes `opscrew/plan.yaml`. Marks the `design` phase.
 *
 * For an environment other than prod (`deps.paths.environment`) the requirements are prod's with
 * the environment's own answers over them, and the plan (`opscrew/environments/<env>/plan.yaml`)
 * is named after prod's: its app name is `<app>-<env>`, with its own infrastructure root, workflow
 * and `environment` block. What every environment shares follows the image (FR-1539): an
 * environment that builds, prod included, takes it from its own design; one that runs another
 * environment's image (`sharedPartsSource`: the one it is promoted from, or prod's for this
 * computer pulling prod's image) takes it from that plan, whose components it is designed from and
 * whose shared parts it copies (`withSharedParts`). A promoted one keeps the services its source no
 * longer has while it does not run the source's image yet ({@link servicesToKeep}). A hostname
 * another environment uses stops design.
 *
 * Services the user places on servers of their own in plan.yaml (`servers`, `services[].server`;
 * feature 018) are completed by `designPlacement`: each server sized and priced (or reached and
 * inspected when the user owns it), the private network, a move of a deployed service, each
 * server's lines and the total; the app's server is sized for what stays on it. The network's new
 * private keys go into the generated values, never the plan.
 * @throws OpsCrewError `PHASE_PRECONDITION` (nothing written) when the plan has a live deployment
 * on another provider than the one requested, before prod's plan exists for another environment,
 * before a promoted environment's source has a plan, and (before reading anything else) while
 * `opscrew retarget` is moving the deployment.
 */
export async function runDesign(
  deps: PhaseDeps,
  options: RunDesignOptions = {},
): Promise<DesignResult> {
  // A move in progress stops before anything else, without recording a failed design phase, also
  // when plan.yaml places a service on another server meanwhile. A move of the app's zone to
  // another Cloudflare account doesn't: design keeps its record.
  const onDisk = await readPlanWithEdits(deps.paths.files.plan).catch(() => undefined);
  if (onDisk !== undefined) {
    requireNoMoveInProgress(onDisk.plan, { allowCloudflareMove: true });
  }
  return runPhase(deps, "design", () => design(deps, options, onDisk?.plan));
}

export interface PreviewDesignOptions {
  /** Catalogue to price against (default: the requested provider's, live when its token works). */
  catalog?: ComputeCatalog;
  /** Project facts to use instead of reading `opscrew/architecture.json`. */
  facts?: ProjectFacts;
  /** A server the user owns: what inspection found and how the internet reaches it. */
  ownServer?: OwnServerDesignInput;
  /** This computer (the localhost target): its CPU and the port probe (fakes in tests). */
  localhost?: Pick<LocalhostServices, "arch" | "portFree">;
  /** The user's Kubernetes cluster, which design only reads (a fake in tests). */
  kubernetes?: KubernetesServices;
}

export interface DesignPreview {
  options: DesignOption[];
  /** The option the plan records, when it is on offer and the plan still is on it (feature 098). */
  currentId?: string;
  priceSource: "live" | "static";
  warnings: string[];
  facts: ProjectFacts;
  requirements: Requirements;
  /** A server the user owns: how the internet reaches it (the plan's `target.access`). */
  access?: OwnServerAccess;
  /** A server the user owns: how the site is served (tunnel, proxy with the filter, DNS only). */
  serving?: OwnServerServing;
  /** True when the user's own server is an active Docker Swarm manager (ADR 0045). */
  ownSwarm?: boolean;
  /** An existing Portainer: the environment, its architecture and the chosen modes. */
  portainer?: PortainerDesignChoice;
  /** This computer: its CPU, the edge's ports and where the image comes from. */
  localhost?: LocalhostDesignChoice;
  /** A server-less target: the site as detection describes it, and the Node.js its build uses. */
  serverless?: ServerlessDesignChoice;
  /** A hosting account: its target as design filled it, and what design says of it. */
  hosting?: HostingDesignChoice;
  /** The user's Kubernetes cluster: its target from the interview, and what its login may do. */
  kubernetes?: KubernetesDesignChoice;
  /** A server OpsCrew creates and sets up as one the user owns: the plan's `target.created`. */
  created?: CreatedTarget;
  /** What runs next to the app, with the previous plan's edits kept. */
  components: Components;
  /** One plain sentence per component, licence, storage choice and kept edit. */
  lines: string[];
  /** The line among `lines` about the planned bucket, which a preview environment replaces. */
  bucketLine?: string;
  /** The component edits kept that a line among `lines` lists (`keptChangesLine`). */
  keptChanges?: string[];
}

interface DesignInputs {
  /** Raw facts from `architecture.json` (never merged with `declared.yaml`). */
  rawFacts: ProjectFacts;
  /** Facts with the target-filtered declared fragment laid over them. */
  facts: ProjectFacts;
  requirements: Requirements;
  /** Raw fragment from `opscrew/declared.yaml` (or a further app's), if present. */
  rawDeclared: DeclaredApp | undefined;
  /** Fragment filtered for the current target (`serverless` / `hosting` strip unused parts). */
  declared: DeclaredApp | undefined;
  /** Plain sentences naming declared parts not used on this target. */
  notUsedLines: string[];
  /** In the user's Kubernetes cluster: what the user provides for the services the app uses. */
  serviceLines?: string[];
  /** Detected site shape for server-less targets, reused so `detectSite` runs once. */
  site?: SiteDetection;
}

/** Collects warnings: redacted, sent to the reporter and kept for the result. */
function warner(deps: PhaseDeps, warnings: string[]): (text: string) => void {
  return (text) => {
    const said = deps.redactor.redact(text);
    warnings.push(said);
    deps.reporter.warn(said);
  };
}

/**
 * The previous plan that decides whether this environment inherits `app.healthCheck`: the source
 * plan when another environment holds it, else `prod`'s plan when both deploy the same branch,
 * else this environment's own earlier plan.
 */
/**
 * Whether OpsCrew's agent runs on the app's server, as provision decides it
 * (`previewServerAgent`), for the environment's plan; off for a first design, which has no plan
 * yet. `api` is GitHub (default: a client with the user's token; `null`: none, also of another Git
 * host, and the committed files decide).
 */
async function designAgent(
  deps: PhaseDeps,
  previous: DeployPlan | undefined,
  git: ProjectFacts["git"],
  api?: AgentGitHub["api"] | null,
): Promise<boolean> {
  if (previous === undefined) return false;
  const agent = await previewServerAgent(deps, previous, async () => {
    if (!onGitHub(previous.cicd)) {
      return platformAgentSource(deps, previous, api === null ? null : undefined);
    }
    const { owner, repo } = git;
    if (owner === undefined || repo === undefined || api === null) return undefined;
    const client = api ?? (await githubClientFromToken(deps));
    return client === undefined ? undefined : { api: client, owner, repo };
  });
  return agent === "on";
}

function sharedPreviousForNoWeb(
  source: DeployPlan | undefined,
  previous: DeployPlan | undefined,
  prodPlan: DeployPlan | undefined,
  branch: string,
): DeployPlan | undefined {
  return source ?? (prodPlan?.cicd.branch === branch ? prodPlan : previous);
}

/**
 * Prices the deployment options for the saved requirements without writing anything (no plan, no
 * phase state). `runDesign` builds on it; the MCP server uses it for its read-only preview. When
 * the existing plan has a live deployment on another provider than the one requested, the preview
 * still lists the options and adds a warning that `runDesign` would stop; the same while
 * `opscrew retarget` is moving the deployment.
 */
export async function previewDesignOptions(
  deps: PhaseDeps,
  options: PreviewDesignOptions = {},
): Promise<DesignPreview> {
  const inputs = await readInputs(deps, options.facts);
  const warnings: string[] = [];
  const prodPlan = deps.paths.environment === "prod" ? undefined : await prodPlanOf(deps);
  const read = await readPlanWithEdits(deps.paths.files.plan).catch(() => undefined);
  const previous = read?.plan;
  const gitHost = await gitHostFor(deps, inputs, { previous, prod: prodPlan, preview: true });
  for (const warning of gitHost.warnings) warner(deps, warnings)(warning);
  const source = await unplacedSource(
    deps.paths,
    previous ?? newPlanBasis(inputs.requirements, undefined),
  );
  const move = previous === undefined ? undefined : moveInProgress(previous);
  if (move !== undefined) {
    const notice = `${move.message} \`opscrew design\` will stop without changing opscrew/plan.yaml until the move is finished or aborted. ${move.hint}`;
    warner(deps, warnings)(notice);
  } else if (previous !== undefined) {
    const block = providerSwitchBlock(
      previous,
      inputs.requirements,
      await mayHaveResources(deps, previous),
      "`opscrew design` will stop without changing opscrew/plan.yaml",
      await knowsDeployment(deps, previous),
    );
    if (block !== undefined) warner(deps, warnings)(`${block.message} ${block.hint}`);
  }
  requireMailServerKept(
    previous,
    inputs.declared?.mailServer,
    toPosixRelative(deps.paths.root, deps.paths.files.plan),
    previous !== undefined &&
      liveProvider(previous, await mayHaveResources(deps, previous)) !== undefined,
  );
  const managed = await designManagedCloud(deps, inputs, { preview: true });
  if (managed !== undefined) {
    const { options: offered, plan, priceSource } = managed;
    const on = currentOption(previous, offered, inputs.requirements.provider);
    return {
      options: offered,
      ...(on === undefined ? {} : { currentId: on.id }),
      priceSource,
      warnings: [...warnings, ...managed.warnings],
      facts: inputs.facts,
      requirements: inputs.requirements,
      components: {
        app: { memoryMb: plan.app.memoryMb },
        processes: plan.processes,
        services: [],
        externalServices: [],
      },
      lines: [],
    };
  }
  // Every preview runs on the preview server, without placement or monitoring.
  const previews = previous?.environment?.previews;
  const initialBranch = previous?.cicd.branch ?? defaultBranchOf(inputs.facts);
  const noWeb = noWebCheckOf({
    declared: inputs.declared,
    previous: sharedPreviousForNoWeb(source?.plan, previous, prodPlan, initialBranch),
    facts: inputs.rawFacts,
  });
  const declaredPath =
    inputs.rawDeclared?.app?.healthCheck === undefined
      ? undefined
      : toPosixRelative(deps.paths.root, deps.paths.files.declared);
  if (noWeb !== undefined && previews !== undefined) {
    throw inputs.declared?.mailServer === undefined
      ? refuseNoWebTarget("Preview environments", declaredPath)
      : refuseMailServerPreviews();
  }
  const encryptData = resolveEncryptDataChoice({
    previousPlan: previous,
    requirements: inputs.requirements,
  });
  const preview = await priceOptions(deps, inputs, options.catalog, warnings, options.ownServer, {
    previous,
    gitHost,
    shared: source?.plan,
    // The agent reads an app's containers; a mail server's are mailcow's.
    agent:
      inputs.declared?.mailServer === undefined &&
      (await designAgent(deps, previous, inputs.facts.git)),
    ...(encryptData ? { encryptData: true } : {}),
    ...(noWeb === undefined ? {} : { noWeb }),
    localhost: { services: options.localhost, environment: previous ?? {} },
    kubernetes: options.kubernetes,
    ...(previews !== undefined
      ? { previews: { cap: previews.cap } }
      : read === undefined
        ? {}
        : storageBasis(read.edits)),
  });
  const { kubernetes } = preview;
  if (kubernetes?.overPrivileged !== undefined) {
    warner(
      deps,
      warnings,
    )(
      `${overPrivilegedText(kubernetes.target.namespace, kubernetes.overPrivileged)}: \`opscrew design\` writes the file that creates such a login instead of a plan.`,
    );
  }
  const current = currentOption(previous, preview.options, inputs.requirements.provider);
  return { ...preview, ...(current === undefined ? {} : { currentId: current.id }) };
}

/**
 * What a design's basis takes from plan.yaml's placement: the services it places on other servers,
 * with the Garage of a storage server of kind `s3` on it (076), the monitoring, and that storage
 * server.
 */
function storageBasis(
  edits: PlacementEdits,
): Pick<PlanBasis, "placed" | "monitoring" | "storageServer"> {
  const storageServer = s3StorageServer(edits.servers);
  return {
    placed: withStoragePlacement(edits).placed,
    ...(edits.monitoring === undefined ? {} : { monitoring: edits.monitoring }),
    ...(storageServer === undefined ? {} : { storageServer }),
  };
}

/**
 * Prod's plan when it exists (`undefined` when a non-prod environment is designed first).
 */
async function prodPlanOf(deps: PhaseDeps): Promise<DeployPlan | undefined> {
  return readOptionalArtifact("plan", environmentPaths(deps.paths, "prod").files.plan);
}

/**
 * How the user's own server serves the site: `input.serving`, else from `input.access` or the
 * interview's answers (`server.reachable` and `server.serve`, see `ownServerServing`): the tunnel
 * by default whenever the domain is on Cloudflare, behind Cloudflare's proxy with the web filter
 * only as the explicit `proxy` answer, DNS only without a Cloudflare domain or as the answer. A
 * server at home has no `server.reachable`: the router's forwards reach it, and what it sees of
 * its network decides the rest (`designHome`).
 * @throws OpsCrewError `PHASE_PRECONDITION` when the interview has no answers about the server.
 */
/**
 * What the interview recorded about how the app's server is reached: for a provider whose servers
 * are set up by host plans, the server OpsCrew creates there (`.opscrew/server.json` → `created`,
 * ADR 0029 D15), with its address standing for the host, or the one the user ordered there that
 * OpsCrew adopts (`adopted`, D14), which the internet reaches at the address provision reads; else
 * the user's own server (`own`).
 */
async function serverAnswers(
  deps: Pick<PhaseDeps, "paths">,
  requirements: Requirements,
): Promise<
  | (Pick<OwnServerConnection, "home" | "reachable" | "serve" | "publicIpv4"> & { host?: string })
  | undefined
> {
  const { provider } = requirements;
  if (!(isCloudProvider(provider) && setsUpByHostPlan(provider))) return readOwnServer(deps.paths);
  if (adoptsServers(provider)) {
    const adopted = await readAdoptedServer(deps.paths);
    if (adopted === undefined) return undefined;
    // The address is known once provision read it.
    const host = adopted.ipv4 === undefined ? {} : { host: adopted.ipv4 };
    return { reachable: true, serve: adopted.serve, ...host };
  }
  const created = await readCreatedServer(deps.paths);
  return created === undefined ? undefined : { ...created, host: created.address };
}

async function ownServerAccess(
  deps: PhaseDeps,
  input: OwnServerDesignInput | undefined,
  requirements: Requirements,
  noWeb?: HealthCheck,
  declaredPath?: string,
  mail = false,
): Promise<OwnServerServing> {
  if (noWeb !== undefined) {
    if (input?.serving === "tunnel" || input?.access === "tunnel") {
      if (mail) throw refuseMailServerAccess("tunnel");
      throw refuseNoWebTarget("A server behind a Cloudflare Tunnel", declaredPath);
    }
    const recorded = await serverAnswers(deps, requirements);
    if (recorded?.home !== undefined) {
      if (mail) throw refuseMailServerAccess("home");
      throw refuseNoWebTarget("A server at home", declaredPath);
    }
    const reachable = input?.access === "public" ? true : recorded?.reachable;
    if (reachable === undefined) throw serverUnknown(requirements);
    if (!reachable) {
      if (mail) throw refuseMailServerAccess("unreachable");
      throw refuseNoWebTarget("A server the internet cannot reach", declaredPath);
    }
    return "dns-only";
  }
  if (input?.serving !== undefined) return input.serving;
  // A second app no other app there decides for: as on a server OpsCrew creates for it alone.
  if (input?.shares !== undefined) {
    return hasCloudflareDomain(requirements) && input.shares.dnsOnly !== true
      ? "proxy"
      : "dns-only";
  }
  if (input?.access === "tunnel") return "tunnel";
  const recorded = await serverAnswers(deps, requirements);
  const home = recorded?.home !== undefined;
  const reachable = input?.access === "public" || home ? true : recorded?.reachable;
  if (reachable === undefined) throw serverUnknown(requirements);
  const serving = ownServerServing({ reachable, serve: recorded?.serve, requirements });
  // Unknown for a server OpsCrew adopts until provision reads its address from the provider.
  const host = recorded?.host;
  if (
    serving === "proxy" &&
    !home &&
    host !== undefined &&
    !mayHavePublicIpv4({ host, publicIpv4: recorded?.publicIpv4 })
  ) {
    const { message, hint } = proxyNeedsIpv4Message();
    throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
  }
  return serving;
}

/**
 * The refusal when the interview has recorded nothing about the server: the one the user owns, or
 * the one OpsCrew creates for the app.
 */
function serverUnknown(requirements: Requirements): OpsCrewError {
  const { provider } = requirements;
  if (isCloudProvider(provider) && setsUpByHostPlan(provider)) {
    return createdServerUnknown(provider);
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "opscrew/requirements.yaml says the app runs on a server you already have, but OpsCrew does not know how to reach it on this computer.",
    {
      hint: "Run `opscrew interview` and answer the questions about your server, then run `opscrew design` again.",
    },
  );
}

/** Warnings about the app itself: background jobs and what detection noted. */
function appWarnings(
  facts: ProjectFacts,
  components: Components,
  warn: (text: string) => void,
): void {
  const jobs = backgroundJobsWarning(facts, components);
  if (jobs !== undefined) warn(jobs);
  // What detection noted about the app, such as parts of it OpsCrew does not deploy yet.
  for (const note of facts.notes ?? []) warn(note);
}

/** What runs next to the app, from the facts, the interview and the previous plan's edits. */
type Designed = Omit<DesignedComponents, "warnings">;

/**
 * The single option on the user's own server: no price, warnings when the server is smaller than
 * the app needs (`onApp`: what runs on it) or a tunnel has no Cloudflare domain, and the backups
 * note.
 */
async function priceOwnServer(
  deps: PhaseDeps,
  { facts, requirements, rawDeclared }: DesignInputs,
  catalog: ComputeCatalog,
  warnings: string[],
  input: OwnServerDesignInput | undefined,
  designed: Designed,
  onApp: Components,
  edge: EdgeProxy,
  caddyMb: number | undefined,
  previews: PlanBasis["previews"],
  noWeb: HealthCheck | undefined,
  agent: boolean | undefined,
  extraDiskGb?: number,
): Promise<DesignPreview> {
  const say = (text: string) => deps.redactor.redact(text);
  const warn = warner(deps, warnings);
  const declaredPath =
    rawDeclared?.app?.healthCheck === undefined
      ? undefined
      : toPosixRelative(deps.paths.root, deps.paths.files.declared);
  const mail = rawDeclared?.mailServer !== undefined;
  const serving = await ownServerAccess(deps, input, requirements, noWeb, declaredPath, mail);
  const access = servingAccess(serving);
  const first = input?.shares?.first;
  const proxied = serving === "proxy";
  const site =
    first === undefined || noWeb !== undefined
      ? undefined
      : {
          proxied,
          there: input?.shares?.there,
          web: await webPortsBeside(deps, proxied ? "cloudflare" : "dns-only", first),
        };
  const sizedFacts = noWeb === undefined ? facts : { ...facts, appKind: "worker" as const };
  const reports = (await readBenchmarkStore(deps.paths)).reports.filter(
    (report) => report.server === APP_SERVER,
  );
  const own = await buildOwnServerOption({
    facts: sizedFacts,
    requirements,
    catalog,
    access,
    serving,
    components: onApp,
    edge,
    ...(caddyMb === undefined ? {} : { caddyMb }),
    ...(agent === undefined ? {} : { agent }),
    ...(previews === undefined ? {} : { previewCap: previews.cap }),
    ...(previews?.host === undefined ? {} : { previewHost: previews.host }),
    ...(first === undefined
      ? {}
      : {
          shares: sharedServerOption(first, input?.apps ?? [], site),
        }),
    ...(extraDiskGb === undefined || extraDiskGb <= 0 ? {} : { extraDiskGb }),
    ...(reports.length === 0 ? {} : { benchmarks: { reports, at: deps.clock.now() } }),
  });
  for (const warning of own.warnings) warn(warning);
  const { option } = own;
  const host = previews?.host?.environment;
  // Another environment's server is priced and backed up with that environment, and the server
  // a second app shares with the app it was created for.
  const priced =
    first !== undefined
      ? sharedPriceNote(first.app.name)
      : host === undefined
        ? OWN_SERVER_PRICE_NOTE
        : hostServerNote(host);
  deps.reporter.info(say(`${option.title} (${option.id}): ${lowerFirst(priced)} — recommended`));
  if (first !== undefined) {
    deps.reporter.info(say(sharedBackupsNote(first.app.name)));
    warn(sharedAccessWarning(first.app.name));
  } else if (host === undefined) deps.reporter.info(ownBackupsNote(onApp));
  appWarnings(sizedFacts, designed.components, warn);
  return {
    options: [option],
    priceSource: "live",
    warnings,
    facts,
    requirements,
    access,
    serving,
    ...designed,
  };
}

/**
 * The single option in the user's existing Portainer, from the interview's answers in
 * `.opscrew/server.json` (`choice`): no price, the environment's architecture, and the notes that
 * OpsCrew does not change the host and on what OpsCrew backs up.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the requirements no longer allow the answers.
 */
async function pricePortainer(
  deps: PhaseDeps,
  { facts, requirements }: DesignInputs,
  warnings: string[],
  designed: Designed,
  choice: PortainerDesignChoice,
  previewCap: number | undefined,
): Promise<DesignPreview> {
  const problem = portainerChoiceProblem(requirements, choice);
  if (problem !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", problem.message, { hint: problem.hint });
  }
  const option = buildPortainerOption({
    facts,
    requirements,
    choice,
    components: designed.components,
    ...(previewCap === undefined ? {} : { previewCap }),
    now: deps.clock.now(),
  });
  deps.reporter.info(
    deps.redactor.redact(
      `${option.title} (${option.id}): ${lowerFirst(PORTAINER_PRICE_NOTE)} — recommended`,
    ),
  );
  deps.reporter.info(PORTAINER_HOST_NOTE);
  deps.reporter.info(portainerDataNote(choice, designed.components, previewCap));
  appWarnings(facts, designed.components, warner(deps, warnings));
  return {
    options: [option],
    priceSource: "live",
    warnings,
    facts,
    requirements,
    portainer: choice,
    ...designed,
  };
}

/**
 * The single option in the user's Kubernetes cluster, from the interview's answers in
 * `.opscrew/kubernetes.json`: no price, and what the cluster's login and namespace allow, read
 * without changing anything.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the app or the namespace doesn't fit.
 */
async function priceKubernetes(
  deps: PhaseDeps,
  { facts, requirements, serviceLines = [] }: DesignInputs,
  warnings: string[],
  designed: Designed,
  services: KubernetesServices | undefined,
  noWeb: boolean,
): Promise<DesignPreview> {
  requireNoKubernetesData(designed.components);
  const warn = warner(deps, warnings);
  const choice = await kubernetesDesignChoice(deps, requirements, warn, services, noWeb);
  const option = buildKubernetesOption({
    facts,
    requirements,
    target: choice.target,
    externalServices: designed.components.externalServices,
    noWeb,
    now: deps.clock.now(),
  });
  deps.reporter.info(
    deps.redactor.redact(
      `${option.title} (${option.id}): ${lowerFirst(KUBERNETES_PRICE_NOTE)} — recommended`,
    ),
  );
  appWarnings(facts, designed.components, warn);
  return {
    options: [option],
    priceSource: "live",
    warnings,
    facts,
    requirements,
    kubernetes: choice,
    ...designed,
    lines: [...designed.lines, ...serviceLines],
  };
}

async function readInputs(deps: PhaseDeps, facts?: ProjectFacts): Promise<DesignInputs> {
  const { paths } = deps;
  deps.reporter.step("Designing deployment options");
  const rawFacts = facts ?? (await readArtifact("architecture", paths.files.architecture)).facts;
  const rawDeclared = await readDeclared(paths.files);
  requireMailServerAvailable(rawDeclared);
  const answered = await readEnvironmentRequirements(paths);
  // This computer has no region, domain or DNS, whatever prod's answers say.
  const requirements = answered.provider === "localhost" ? onThisComputer(answered) : answered;
  requireLinuxGsmTarget(rawDeclared?.game, requirements.provider);
  if (rawDeclared?.mailServer !== undefined) {
    const name = providerName(requirements.provider);
    requireMailServerProvider(requirements.provider, name.charAt(0).toUpperCase() + name.slice(1));
    if (requirements.encryptData === true) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "OpsCrew can't encrypt a mail server's data at rest yet. Nothing was written.",
        {
          hint: "Remove encryptData from opscrew/requirements.yaml, then run `opscrew design` again.",
        },
      );
    }
  }
  await requireChosenApp(paths, rawFacts, requirements);
  const file = toPosixRelative(paths.root, paths.files.declared);
  const site = isServerlessProvider(requirements.provider)
    ? await detectSite(paths.root, rawFacts)
    : undefined;
  const serverlessKind =
    requirements.provider === "github-pages" ||
    (requirements.provider === "cloudflare-workers" && site?.render === "static")
      ? "serverless-static"
      : "serverless";
  const trimmed = isServerlessProvider(requirements.provider)
    ? declaredForTarget(rawDeclared, serverlessKind, serverlessName(requirements.provider), file)
    : requirements.provider === "hosting"
      ? declaredForTarget(rawDeclared, "hosting", "a hosting account", file)
      : { declared: rawDeclared, notUsed: [] };
  const mergedFacts = withDeclaredFacts(rawFacts, trimmed.declared);
  const inCluster = requirements.provider === "kubernetes";
  return {
    rawFacts,
    facts: mergedFacts,
    requirements: inCluster ? onKubernetes(mergedFacts, requirements) : requirements,
    ...(inCluster ? { serviceLines: kubernetesServiceLines(mergedFacts, requirements) } : {}),
    rawDeclared,
    declared: trimmed.declared,
    notUsedLines: trimmed.notUsed,
    ...(site === undefined ? {} : { site }),
  };
}

/**
 * What runs next to the app ({@link designComponents}, keeping the edits of `previous`: the
 * plan's own, or its source's for a promoted environment, with `declared`'s components merged in
 * before sizing and folder checks), its warnings said, after refusing an SQLite folder or a kept
 * folder a persistent volume cannot take (for SQLite the declared folder when set, else the folder
 * the database is moved to when the framework reads its path from the environment, `sqliteMove`).
 */
async function componentsFor(
  deps: PhaseDeps,
  { rawFacts, facts, requirements, declared }: DesignInputs,
  previous: DeployPlan | undefined,
  warn: (text: string) => void,
  vcpus: number | undefined,
  storageServer: string | undefined,
  running: PlannedProcesses | undefined,
): Promise<Designed> {
  // mailcow brings everything a mail server runs.
  if (declared?.mailServer !== undefined) {
    return {
      components: {
        app: { memoryMb: MAIL_SERVER_MEMORY_MB },
        processes: { workers: [], cron: [] },
        services: [],
        externalServices: [],
        mailServer: true,
      },
      lines: [],
      keptChanges: [],
    };
  }
  const designed = designComponents({
    facts,
    requirements,
    previous,
    running,
    vcpus,
    storageServer,
    ...(declared?.app?.build?.builder === undefined ? {} : { builder: declared.app.build.builder }),
    ...(declared === undefined
      ? {}
      : {
          merge: (planned) => withDeclaredComponents(planned, declared, rawFacts, deps.paths.app),
        }),
  });
  const targetIsNativeGame =
    (declared?.game?.runtime ?? previous?.gameServer?.runtime) === "linuxgsm";
  if (targetIsNativeGame) {
    const stripped = dropNativeCatalogAgentWorker(designed.components.processes.workers, {
      isNative: true,
    });
    designed.components.processes.workers = stripped.workers;
    if (stripped.note !== undefined) designed.lines.push(stripped.note);
  }
  await requireOneValueEach(deps.paths, {
    services: designed.components.services,
    cron: designed.components.processes.cron,
    facts: rawFacts,
    declared,
    previous,
  });
  const { sqlite, files, volumes } = designed.components.storage ?? {};
  if (sqlite !== undefined) await checkSqliteFolder(deps.paths.root, rawFacts, sqlite.dir);
  if (files !== undefined) await checkKeptFolder(deps.paths.root, rawFacts, files.dir);
  for (const volume of volumes ?? []) await checkKeptFolder(deps.paths.root, rawFacts, volume.dir);
  const { warnings, ...rest } = designed;
  for (const warning of warnings) warn(warning);
  return rest;
}

/**
 * The plans design starts from: the environment's own `previous` plan, and for a promoted
 * environment its source's plan (`shared`), whose shared parts it takes.
 */
interface PlanBasis {
  previous: DeployPlan | undefined;
  shared: DeployPlan | undefined;
  /** {@link RunDesignOptions.running}. */
  running?: PlannedProcesses | undefined;
  /** Health check for an app without a web process (FR-6813); skips the edge in sizing and refuses unsupported targets. */
  noWeb?: HealthCheck | undefined;
  /**
   * This computer: its CPU and port probe, and the environment block whose deploy source decides
   * where the image comes from (the new environment's, else the previous plan's).
   */
  localhost?: {
    services: Pick<LocalhostServices, "arch" | "portFree"> | undefined;
    environment: Pick<DeployPlan, "environment">;
  };
  /** {@link RunDesignOptions.kubernetes}. */
  kubernetes?: KubernetesServices | undefined;
  /**
   * The services plan.yaml places on other servers (`services[].server`, by name): the app's server
   * is sized and priced without them.
   */
  placed?: Readonly<Record<string, string>>;
  /** The self-hosted monitoring plan.yaml has: its containers on the app's server are sized for. */
  monitoring?: MonitoringSettings;
  /** The storage server of kind `s3` plan.yaml has (076): its Garage holds the app's bucket. */
  storageServer?: string;
  /**
   * A preview environment's cap, or the server type chosen for it (`opscrew env add --size`),
   * whose memory gives the cap: the server is sized for that many previews.
   */
  previews?: {
    cap: number;
    serverType?: string | undefined;
    /** On another environment's server: that environment, its own needs and its web filter. */
    host?: PreviewHost;
  };
  /** The previews another environment runs on this one's server: it is sized for them too. */
  sharedPreviews?: MemoryLimit;
  /** OpsCrew's agent runs on the app's server ({@link designAgent}): the sizing counts it. */
  agent?: boolean;
  /** Whether encryption at rest (`dataEncryption`) is enabled for this design run (feature 081). */
  encryptData?: boolean;
  /** The Git host the plan deploys from (#594). */
  gitHost: Pick<DesignedGitHost, "provider" | "imagesOn">;
}

/** A preview, with the catalogue a server OpsCrew creates was priced from. */
type PricedPreview = DesignPreview & {
  catalog?: ComputeCatalog;
  /** Why an option keeps the deployed server's type, by option id (`buildDesignOptionSet`). */
  kept?: ReadonlyMap<string, string>;
  /** A preview server OpsCrew creates: the cap it was sized for. */
  previewCap?: number;
  /** Caddy's memory limit design plans ({@link plannedCaddyMb}); none for Caddy's default. */
  caddyMb?: number;
  /** Designed encryption at rest settings when enabled (feature 081). */
  dataEncryption?: DataEncryption;
  /** True when the user's own server is an active Docker Swarm manager (ADR 0045). */
  ownSwarm?: boolean;
};

/**
 * The single option on this computer: no price, the computer's CPU and the edge's ports
 * (`localhostDesignChoice`), with the app's warnings.
 */
async function priceLocalhost(
  deps: PhaseDeps,
  { facts, requirements }: DesignInputs,
  warnings: string[],
  designed: Designed,
  basis: PlanBasis,
): Promise<DesignPreview> {
  const { source, ...computer } = await localhostDesignChoice(
    deps,
    { previous: basis.previous, environment: basis.localhost?.environment ?? basis.previous ?? {} },
    basis.localhost?.services,
  );
  // Another environment's image is on that host's registry, which this computer doesn't pull from.
  const { imagesOn } = basis.gitHost;
  const choice =
    source === undefined || imagesOn !== undefined ? computer : { ...computer, source };
  const option = buildLocalhostOption({
    facts,
    requirements,
    arch: choice.arch,
    components: designed.components,
    now: deps.clock.now(),
  });
  deps.reporter.info(
    deps.redactor.redact(
      `${option.title} (${option.id}): ${lowerFirst(LOCALHOST_PRICE_NOTE)} — recommended`,
    ),
  );
  appWarnings(facts, designed.components, warner(deps, warnings));
  return {
    options: [option],
    priceSource: "live",
    warnings,
    facts,
    requirements,
    localhost: choice,
    ...designed,
  };
}

/**
 * The single option on a server-less target (FR-1602): the site as detection describes it, refused
 * plainly when the target does not fit the app (`requireServerlessFit`), priced from the
 * provider's published plans, with the Node.js version the build uses (kept from `previous`'s site
 * as the runtime rules keep a recorded version) and a warning when its price is over the budget.
 */
async function priceServerless(
  deps: PhaseDeps,
  provider: ServerlessProvider,
  { facts, requirements, site: detectedSite }: DesignInputs,
  warnings: string[],
  designed: Designed,
  previous: DeployPlan | undefined,
): Promise<DesignPreview> {
  const warn = warner(deps, warnings);
  const site = detectedSite ?? (await detectSite(deps.paths.root, facts));
  const pages = provider === "github-pages" ? await pagesAllowedFor(deps, facts) : undefined;
  requireServerlessFit(provider, facts, site, requirements, pages, false);
  const recorded =
    previous !== undefined && isServerlessTarget(previous.target)
      ? previous.target.site.nodeVersion
      : undefined;
  const node =
    site.tool === "node"
      ? resolveRuntime(
          "node",
          facts,
          recorded === undefined ? undefined : { language: "node", version: recorded },
        )
      : undefined;
  for (const warning of node?.warnings ?? []) warn(warning);
  const choice: ServerlessDesignChoice = {
    provider,
    site,
    ...(node?.runtime.version === undefined ? {} : { nodeVersion: node.runtime.version }),
  };
  const option = buildServerlessOption({
    choice,
    requirements,
    externalServices: designed.components.externalServices,
    ...(pages === undefined ? {} : { pages }),
  });
  const say = (text: string) => deps.redactor.redact(text);
  deps.reporter.info(say(designOptionLine(option)));
  for (const tradeoff of option.tradeoffs) deps.reporter.info(say(`  - ${tradeoff}`));
  const budget = requirements.budgetMonthly;
  if (!option.fitsBudget) {
    const inBudget =
      option.cost.monthly.currency === budget.currency
        ? ""
        : ` (about ${formatMoney(convertMoney(option.cost.monthly, budget.currency))})`;
    warn(
      `${option.title} costs ${formatMoney(option.cost.monthly)}/month${inBudget} for your expected traffic, over your budget of ${formatMoney(budget)}/month. Raise the budget with \`opscrew interview\`, or choose a server target there.`,
    );
  }
  appWarnings(facts, designed.components, warn);
  return {
    options: [option],
    priceSource: "static",
    warnings,
    facts,
    requirements,
    serverless: choice,
    ...designed,
  };
}

/**
 * The single option on a hosting account (feature 027): the account the interview recorded, its
 * facts read through its panel, refused plainly when the app doesn't fit (`designHosting`), at no
 * price. Nothing runs next to the app there: its database and cron jobs are the target's, so the
 * components keep no processes or services, and design says what the account gets instead.
 */
async function priceHosting(
  deps: PhaseDeps,
  { facts, requirements }: DesignInputs,
  warnings: string[],
  designed: Designed,
  previous: DeployPlan | undefined,
): Promise<DesignPreview> {
  const warn = warner(deps, warnings);
  const { choice, option } = await designHosting(deps, {
    facts,
    requirements,
    previous,
    externalServices: designed.components.externalServices,
    warn,
  });
  // Its price note is among the lines design says of the account.
  deps.reporter.info(deps.redactor.redact(`${option.title} (${option.id}) — recommended`));
  appWarnings(facts, designed.components, warn);
  return {
    options: [option],
    priceSource: "live",
    warnings,
    facts,
    requirements,
    hosting: choice,
    components: {
      ...designed.components,
      processes: { workers: [], cron: [] },
      services: [],
    },
    lines: [...choice.lines, ...(designed.droppedStorageLines ?? [])],
  };
}

/**
 * The memory limit design plans for the edge's Caddy ({@link designedCaddyMemoryMb}): the user's
 * value in the previous plan, else 64 MB for a small site alone on its server's edge. It is alone
 * when it has a web process, shares no server another app was created for, runs no previews on
 * its server and has none of another environment there, and the server's records name no other
 * OpsCrew app.
 */
function plannedCaddyMb(
  requirements: Requirements,
  basis: PlanBasis,
  ownServer: OwnServerDesignInput | undefined,
): number | undefined {
  const { previous } = basis;
  const alone =
    basis.noWeb === undefined &&
    basis.previews === undefined &&
    basis.sharedPreviews === undefined &&
    ownServer?.shares === undefined &&
    (ownServer?.apps ?? []).every((app) => app.name === previous?.app.name);
  const set =
    previous !== undefined && "caddyMemoryMb" in previous.target
      ? previous.target.caddyMemoryMb
      : undefined;
  return designedCaddyMemoryMb(requirements.expectedMonthlyUsers, set, alone);
}

async function priceOptions(
  deps: PhaseDeps,
  inputs: DesignInputs,
  override: ComputeCatalog | undefined,
  warnings: string[],
  ownServer: OwnServerDesignInput | undefined,
  basis: PlanBasis,
): Promise<PricedPreview> {
  const { previous, shared, placed = {}, monitoring, noWeb, agent } = basis;
  const { facts, requirements } = inputs;
  const mail = inputs.declared?.mailServer !== undefined;
  if (noWeb !== undefined && !(mail ? onOneServer : runsWithoutWeb)(requirements.provider)) {
    const declaredPath =
      inputs.rawDeclared?.app?.healthCheck === undefined
        ? undefined
        : toPosixRelative(deps.paths.root, deps.paths.files.declared);
    throw refuseNoWebProvider(requirements.provider, declaredPath);
  }
  // The user's own server is the catalogue's only offer; its vCPUs decide whether Dragonfly is
  // offered there.
  const ownCatalog =
    requirements.provider === "own"
      ? (override ??
        vpsConnector("own", deps, {
          now: () => deps.clock.now(),
          ...(ownServer?.facts !== undefined ? { ownServer: ownServer.facts } : {}),
        }).catalog())
      : undefined;
  const ownOffer = (await ownCatalog?.listOffers())?.[0];
  const vcpus = ownOffer?.vcpus;
  // The interview's answers for the user's Portainer, and whether its environment is a Swarm.
  const portainer =
    requirements.provider === "portainer"
      ? portainerDesignChoice(await readPortainerConnection(deps.paths))
      : undefined;
  const ownRecord = requirements.provider === "own" ? await readOwnServer(deps.paths) : undefined;
  const ownSwarm =
    requirements.provider === "own" &&
    (ownRecord !== undefined
      ? ownRecord.swarm === true
      : previous?.target.provider === "own" && previous.target.swarm === true);
  if (mail) {
    requireMailServerAlone({
      shares: ownServer?.shares?.first.app.name,
      apps: requirements.provider === "own" ? (ownServer?.apps ?? []) : [],
      name: previous?.app.name,
      swarm: ownSwarm,
    });
    if (ownOffer !== undefined) requireMailServerSize(ownOffer);
  }
  const designed = await componentsFor(
    deps,
    inputs,
    requirements.provider === "kubernetes"
      ? withoutServerParts(shared ?? previous)
      : (shared ?? previous),
    warner(deps, warnings),
    vcpus,
    basis.storageServer,
    basis.running,
  );
  if (noWeb !== undefined) requireNoWebCron(designed.components.processes.cron);
  // Caddy's memory limit: the user's, else 64 MB for a lone small site.
  const caddyMb = plannedCaddyMb(requirements, basis, ownServer);
  const withCaddyMb = caddyMb === undefined ? {} : { caddyMb };
  if (portainer !== undefined) {
    return {
      ...(await pricePortainer(deps, inputs, warnings, designed, portainer, basis.previews?.cap)),
      ...withCaddyMb,
    };
  }
  if (requirements.provider === "localhost") {
    return { ...(await priceLocalhost(deps, inputs, warnings, designed, basis)), ...withCaddyMb };
  }
  if (isServerlessProvider(requirements.provider)) {
    return priceServerless(deps, requirements.provider, inputs, warnings, designed, previous);
  }
  if (requirements.provider === "hosting") {
    return priceHosting(deps, inputs, warnings, designed, previous);
  }
  if (requirements.provider === "kubernetes") {
    return priceKubernetes(deps, inputs, warnings, designed, basis.kubernetes, noWeb !== undefined);
  }
  // The server's proxy carries over from the earlier plan (`keepPlanSettings`); a server-less
  // plan or a hosting account had none.
  // A second app's first plan takes the proxy its server runs for every app on it.
  const edge =
    previous === undefined ||
    isServerlessProvider(previous.target.provider) ||
    isHostingTarget(previous.target)
      ? (ownServer?.shares?.edge ?? "caddy")
      : edgeProxy(previous);
  // The app's server holds what plan.yaml does not place on another server.
  const components = {
    ...designed.components,
    services: designed.components.services.filter((s) => placed[s.name] === undefined),
  };
  const designedCrypt =
    basis.encryptData === true
      ? (() => {
          const envForCrypt =
            basis.localhost?.environment.environment ??
            previous?.environment ??
            (deps.paths.environment !== "prod" ? { name: deps.paths.environment } : undefined);
          requireDataEncryptionSupported({
            provider: requirements.provider,
            ...(ownSwarm ? { swarm: true } : {}),
            isPreview: basis.previews !== undefined,
            cicdProvider: basis.gitHost.provider,
            environment: envForCrypt,
            appKey: previous?.app.key ?? deps.paths.app,
            services: designed.components.services,
            placement: placed,
            move: previous?.move,
            swap: ownServer?.swap,
            unencryptedSwap: previous?.dataEncryption?.unencryptedSwap,
            postgresDataGenerations: previous?.deployment.postgresDataGenerations,
          });
          return designDataEncryption({
            provider: requirements.provider,
            userScale: requirements.expectedMonthlyUsers,
            services: components.services,
            hasKeptStorage:
              components.storage?.sqlite !== undefined ||
              components.storage?.files !== undefined ||
              (components.storage?.volumes?.length ?? 0) > 0,
            previous: previous?.dataEncryption,
          });
        })()
      : undefined;
  const withCrypt =
    designedCrypt === undefined ? {} : { dataEncryption: designedCrypt.dataEncryption };
  // A native game's disk (`linuxgsm.diskGb`) adds to the disk its server needs (spec FR-9434),
  // until it is installed there: its files then take it already (FR-9432).
  const cryptDiskGb = designedCrypt?.extraServerDiskGb;
  const gameInstalled = gameInstalledOn(ownServer, previous?.app.name);
  const extraDiskGb = gameInstalled
    ? (cryptDiskGb ?? 0)
    : gameExtraDiskGb(
        {
          gameServer: plannedGameServer(previous?.gameServer, inputs.declared, { rebase: false }),
        },
        cryptDiskGb,
      );
  // A server OpsCrew creates and then sets up as one the user owns (ADR 0029, D15), with room
  // for its native game's disk.
  if (isCloudProvider(requirements.provider) && setsUpByHostPlan(requirements.provider)) {
    const gameDiskGb = gameExtraDiskGb({
      gameServer: plannedGameServer(previous?.gameServer, inputs.declared, { rebase: false }),
    });
    const created = await priceCreated(deps, {
      facts,
      requirements,
      provider: requirements.provider,
      serving: await ownServerAccess(deps, ownServer, requirements, noWeb, undefined, mail),
      designed,
      components,
      edge,
      ...withCaddyMb,
      ...(agent === undefined ? {} : { agent }),
      ...(gameDiskGb > 0 ? { extraDiskGb: gameDiskGb } : {}),
      previous,
      warn: warner(deps, warnings),
      warnings,
      appWarnings: () => appWarnings(facts, designed.components, warner(deps, warnings)),
      ...(override === undefined ? {} : { catalog: override }),
    });
    return { ...created, ...withCaddyMb, ...withCrypt };
  }
  if (ownCatalog !== undefined) {
    const own = await priceOwnServer(
      deps,
      inputs,
      ownCatalog,
      warnings,
      ownServer,
      designed,
      components,
      edge,
      caddyMb,
      basis.previews,
      noWeb,
      agent,
      extraDiskGb,
    );
    return {
      ...own,
      ...(ownSwarm ? { ownSwarm: true } : {}),
      ...withCaddyMb,
      ...withCrypt,
    };
  }
  const provider = requestedProvider(requirements);
  const { reporter } = deps;
  const say = (text: string) => deps.redactor.redact(text);
  const warn = warner(deps, warnings);
  const wording = designWording(provider);
  const region = requestedRegion(requirements);
  if (region === undefined) throw new Error(`${provider} requirements need a region.`);
  const now = deps.clock.now();

  const firstLocation = providerProfile(provider).regionLocations[region][0] ?? "";
  let catalog = override;
  let isStatic = false;
  if (catalog === undefined) {
    const resolved = await resolveCatalog(deps, provider, firstLocation);
    catalog = resolved.catalog;
    isStatic = resolved.isStatic;
    if (resolved.warning !== undefined) warn(resolved.warning);
  }
  // The app's deployed server keeps its disk.
  const deployed = deployedAppServer(previous, provider);
  const planned = plannedBackups(previous, provider, requirements);
  const { previews } = basis;
  // A preview server is sized for its cap, or holds as many previews as the chosen type does.
  const sizedFacts = noWeb === undefined ? facts : { ...facts, appKind: "worker" as const };
  const optionSet = async (from: ComputeCatalog) => {
    const sized =
      previews === undefined
        ? undefined
        : await previewCapacity(
            from,
            previews,
            sizeFor(
              sizedFacts,
              requirements,
              components,
              edge,
              undefined,
              undefined,
              caddyMb,
              agent,
            ),
            regionLocations(region, provider),
          );
    const options = await buildDesignOptionSet({
      facts: sizedFacts,
      requirements,
      catalog: sized?.catalog ?? from,
      now,
      components,
      edge,
      ...withCaddyMb,
      ...(agent === undefined ? {} : { agent }),
      deployed,
      environment: deps.paths.environment,
      ...(planned === undefined ? {} : { backups: planned }),
      ...(monitoring === undefined ? {} : { monitoring }),
      ...(sized === undefined ? {} : { previewCap: sized.cap }),
      ...(basis.sharedPreviews === undefined ? {} : { sharedPreviews: basis.sharedPreviews }),
      ...(extraDiskGb > 0 ? { extraDiskGb } : {}),
      ...(designedCrypt === undefined ? {} : { dataEncryption: designedCrypt.dataEncryption }),
    });
    return { options, cap: sized?.cap };
  };
  let set: Awaited<ReturnType<typeof optionSet>>;
  try {
    set = await optionSet(catalog);
  } catch (error) {
    // A live catalogue that fails half-way falls back to the static table; sizing errors do not.
    if (override !== undefined || isStatic) throw error;
    if (isUserFacingError(error) && error.code === "INVALID_INPUT") throw error;
    const reason = isUserFacingError(error) ? error.message : "an unexpected error";
    const fallback = await staticCatalog(deps, provider, firstLocation);
    catalog = fallback.catalog;
    warn(
      `Could not read live prices from ${wording.name} (${reason}). Using the price list dated ${fallback.date} instead; prices are estimates.`,
    );
    set = await optionSet(catalog);
  }
  const designOptions = set.options.options;
  const priceSource = designOptions.every((option) => option.cost.source === "live")
    ? "live"
    : "static";

  const regionNote = wording.profile.regionNotes[region];
  if (regionNote !== undefined) reporter.info(say(regionNote));
  const budget = requirements.budgetMonthly;
  for (const option of designOptions) reporter.info(say(designOptionLine(option)));
  const crossCurrency = designOptions.some((o) => o.cost.monthly.currency !== budget.currency);
  if (!designOptions.some((option) => option.fitsBudget)) {
    const minimum = minimumMonthlyCost(designOptions, budget.currency);
    warn(
      `None of the options fits your budget of ${formatMoney(budget)}/month. The cheapest costs ${minimum ? formatMoney(minimum) : "more"}/month.${crossCurrency ? ` ${EXCHANGE_RATE_NOTE}` : ""} Raise the budget with \`opscrew interview\` or accept the cheapest option.`,
    );
  } else if (crossCurrency) {
    const currency = designOptions[0]?.cost.monthly.currency ?? wording.profile.currency;
    reporter.info(
      say(
        `${wording.name} prices are in ${currency} and your budget is in ${budget.currency}, so the budget comparison is approximate. ${EXCHANGE_RATE_NOTE}`,
      ),
    );
  }
  appWarnings(sizedFacts, designed.components, warn);
  return {
    options: designOptions,
    priceSource,
    warnings,
    facts,
    requirements,
    ...designed,
    catalog,
    kept: set.options.kept,
    ...(set.cap === undefined ? {} : { previewCap: set.cap }),
    ...withCaddyMb,
    ...withCrypt,
  };
}

/**
 * How this run chooses its option: `optionId`, the caller's picker (told the current one), or with
 * `reuseRecorded` the option `recorded`, the plan on disk, names. It goes on as a picker because
 * the recorded option is checked against the options on offer, which each target prices itself.
 */
async function optionChoice(
  deps: PhaseDeps,
  options: RunDesignOptions,
  recorded: DeployPlan | undefined,
  provider: DeployProvider,
): Promise<{ pick: Pick<RunDesignOptions, "optionId" | "choose">; keptRecorded: boolean }> {
  const { optionId, choose } = options;
  if (optionId !== undefined) return { pick: { optionId }, keptRecorded: false };
  if (choose !== undefined) {
    return {
      pick: {
        choose: (offered) => choose(offered, currentOption(recorded, offered, provider)?.id),
      },
      keptRecorded: false,
    };
  }
  const designOption = recorded?.designOption;
  if (options.reuseRecorded !== true || recorded === undefined || designOption === undefined) {
    return { pick: {}, keptRecorded: false };
  }
  const { root, environment, app } = deps.paths;
  const command = `opscrew design${await commandFlags(root, environment, app)}`;
  return {
    pick: {
      choose: async (offered) =>
        requireCurrentOption({ ...recorded, designOption }, offered, provider, command).id,
    },
    keptRecorded: true,
  };
}

/**
 * The design of the managed cloud the requirements name; `undefined` when they name none. With
 * `preview` it writes nothing.
 */
async function designManagedCloud(
  deps: PhaseDeps,
  inputs: DesignInputs,
  options: Pick<RunDesignOptions, "optionId" | "choose" | "setFlags" | "branch" | "environment"> & {
    preview?: true;
  },
) {
  const input = {
    facts: inputs.rawFacts,
    requirements: inputs.requirements,
    ...(inputs.rawDeclared === undefined ? {} : { declared: inputs.rawDeclared }),
    ...options,
  };
  const { provider } = inputs.requirements;
  return provider !== undefined && isManagedCloudProvider(provider)
    ? cloudOf(provider).design(deps, input)
    : undefined;
}

async function design(
  deps: PhaseDeps,
  options: RunDesignOptions,
  recorded: DeployPlan | undefined,
): Promise<DesignResult> {
  const { paths, reporter } = deps;
  const say = (text: string) => deps.redactor.redact(text);
  const warnings: string[] = [];
  const warn = warner(deps, warnings);

  const inputs = await readInputs(deps);
  if (
    !isCloudProvider(inputs.requirements.provider) &&
    inputs.requirements.provider !== "own" &&
    resolveEncryptDataChoice({ flag: options.encryptData, requirements: inputs.requirements })
  ) {
    requireDataEncryptionSupported({ provider: inputs.requirements.provider, services: [] });
  }
  /** The app is a mail server: nothing of it is built, deployed or run beside it (feature 103). */
  const mail = inputs.declared?.mailServer;
  if (mail !== undefined && options.encryptData === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew can't encrypt a mail server's data at rest yet. Nothing was written.",
      { hint: "Run `opscrew design` without encryption." },
    );
  }
  const name = paths.environment;
  const cloud = isManagedCloudProvider(inputs.requirements.provider);
  const prodPlan = name === "prod" || cloud ? undefined : await prodPlanOf(deps);
  // `--set cicd.registryHost` / `cicd.pool` / `cicd.provider`: the Git host's fields (#594).
  const { settings: cicdSet, rest: setFlags } = cicdSetFlags(options.setFlags);
  const gitHost = await gitHostFor(deps, inputs, {
    previous: recorded,
    prod: prodPlan,
    set: cicdSet,
    environment: options.environment,
  }).catch(async (error: unknown) => {
    // A plan with a mistake in it was read as none: its own error comes first.
    if (recorded === undefined) await readPlanWithEdits(paths.files.plan);
    throw error;
  });
  for (const warning of gitHost.warnings) warn(warning);
  const { pick: chooseBy, keptRecorded } = await optionChoice(
    deps,
    options,
    recorded,
    inputs.requirements.provider,
  );
  const managed = await designManagedCloud(deps, inputs, {
    ...chooseBy,
    ...(setFlags === undefined ? {} : { setFlags }),
    ...(options.branch === undefined ? {} : { branch: options.branch }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
  });
  if (managed !== undefined) {
    const { options: offered, chosen, plan, priceSource, warnings: said, lines } = managed;
    return {
      options: offered,
      chosen,
      keptRecorded,
      plan,
      priceSource,
      warnings: [...warnings, ...said],
      lines,
    };
  }
  // `--set build.python*`: a Python app's runtime and workers (084), refused here when malformed.
  // `--set build.elixirVersion` / `build.otpVersion`: an Elixir app's pinned Mix Release versions (087).
  // `--set build.jvmMaxRamPercentage` / `javaNativeImage` / `goCgoEnabled` / `dotnetNativeAot`: feature 088.
  // `--set build.rubyRuntime` / `rubyWorkers` / `rubyThreads`: a Ruby app's runtime and tuning (085).
  // `--set build.jsRuntime`: a JavaScript app's runtime (086).
  // The rest go on to the PHP step's reader (083), which refuses any other `build.*` flag.
  const { settings: pythonSet, rest: afterPython } = pythonSetFlags(setFlags);
  const { settings: elixirSet, rest: afterElixir } = elixirSetFlags(afterPython);
  const { settings: compiledSet, rest: afterCompiled } = compiledSetFlags(afterElixir);
  const { settings: rubySet, rest: afterRuby } = rubySetFlags(afterCompiled);
  const { settings: jsSet, rest: afterJs } = jsSetFlags(afterRuby);
  // The plan without its placement, which design completes from the user's edits below.
  const read = await readPlanWithEdits(paths.files.plan).catch((error: unknown) => {
    // A placement field that is not valid stops design: the rest of the plan is the user's.
    if (isUserFacingError(error) && error.code === "INVALID_INPUT") throw error;
    warn(
      "The existing opscrew/plan.yaml could not be read, so OpsCrew wrote a new plan. Settings you changed in it by hand (security, infra) and the record of an earlier deployment were not kept; check them before you run `opscrew provision`.",
    );
    return undefined;
  });
  const previous = read === undefined ? undefined : gitHost.previous;
  const baseApp =
    prodPlan?.app.name ??
    (name === "prod" && previous !== undefined
      ? undefined
      : await referenceAppName(paths).catch(() => undefined));
  // A preview environment: its plan's settings, else the new one's (`opscrew env add --previews`).
  // Every preview runs on its one server, so the servers plan.yaml names and the add-ons go.
  const previews = previous?.environment?.previews ?? options.environment?.previews;
  const zone = previous?.dns.zone ?? options.preview?.zone;
  const previewDnsProvider: "cloudflare" | "dnssrv" =
    previous?.dns.provider === "dnssrv" ? "dnssrv" : (options.preview?.dnsProvider ?? "cloudflare");
  if (previews !== undefined && zone === undefined) {
    throw new Error("A preview environment's design needs its preview DNS zone.");
  }
  const leftOut =
    previews === undefined || read === undefined ? undefined : previewEdits(read.edits);
  // An `s3` storage server's Garage runs there (076).
  const edits: PlacementEdits =
    previews === undefined && read !== undefined
      ? withStoragePlacement(read.edits)
      : { servers: [], placed: {} };
  requirePlacementTarget(edits, inputs.requirements);
  requireMailServerKept(
    previous,
    mail,
    toPosixRelative(paths.root, paths.files.plan),
    previous !== undefined &&
      liveProvider(previous, await mayHaveResources(deps, previous)) !== undefined,
  );
  if (previous !== undefined) {
    requireSameProvider(
      previous,
      inputs.requirements,
      await mayHaveResources(deps, previous),
      await knowsDeployment(deps, previous),
    );
  }
  // Before the cluster is read: nothing is promoted into one or from one (111).
  if (inputs.requirements.provider === "kubernetes") {
    const from = (previous?.environment ?? options.environment)?.deploySource;
    if (from?.from === "promote") refuseClusterPromotion(name, from.source);
    await requireNoneFromCluster(paths);
  }
  // The plan the components are designed from, as far as the earlier plan (or a new
  // environment's block) tells; the plan's own target decides it below.
  const basis = await unplacedSource(
    paths,
    previous ?? newPlanBasis(inputs.requirements, options.environment),
  );
  const initialBranch = previous?.cicd.branch ?? options.branch ?? defaultBranchOf(inputs.facts);
  const sharedPrevious = sharedPreviousForNoWeb(basis?.plan, previous, prodPlan, initialBranch);
  const noWeb = noWebCheckOf({
    declared: inputs.declared,
    previous: sharedPrevious,
    facts: inputs.rawFacts,
  });
  const declaredPath =
    inputs.rawDeclared?.app?.healthCheck === undefined
      ? undefined
      : toPosixRelative(paths.root, paths.files.declared);
  const fits = mail === undefined ? runsWithoutWeb : onOneServer;
  if (noWeb !== undefined && !fits(inputs.requirements.provider)) {
    throw refuseNoWebProvider(inputs.requirements.provider, declaredPath);
  }
  if (noWeb !== undefined && previews !== undefined) {
    throw inputs.declared?.mailServer === undefined
      ? refuseNoWebTarget("Preview environments", declaredPath)
      : refuseMailServerPreviews();
  }
  const encryptData = resolveEncryptDataChoice({
    flag: options.encryptData,
    previousPlan: previous,
    requirements: inputs.requirements,
  });
  if (encryptData) {
    requireDataEncryptionSupported({
      provider: inputs.requirements.provider,
      isPreview: previews !== undefined,
      cicdProvider: gitHost.provider,
      environment: previous?.environment ?? (name !== "prod" ? { name } : undefined),
      appKey: previous?.app.key ?? paths.app,
      servers: edits.servers,
      services: previous?.services ?? [],
      placement: edits.placed,
      move: previous?.move,
      swap: options.ownServer?.swap,
      unencryptedSwap: previous?.dataEncryption?.unencryptedSwap,
      postgresDataGenerations: previous?.deployment.postgresDataGenerations,
    });
  }

  let ownServer = options.ownServer;
  let home: HomeDesign | undefined;
  const flags = await commandFlags(paths.root, name, paths.app);
  // A server OpsCrew creates is served as one the user owns (ADR 0029, D15).
  if (inputs.requirements.provider === "own" || setsUpByHostPlan(inputs.requirements.provider)) {
    // A second app is served as the websites on the server it shares are (plan 7., step 3).
    if (noWeb === undefined && ownServer?.shares !== undefined) {
      requireSharedServing(ownServer.shares, inputs.requirements, flags);
    }
    // A tunnel without a Cloudflare domain cannot be provisioned: stop before writing anything.
    const serving = await ownServerAccess(
      deps,
      ownServer,
      inputs.requirements,
      noWeb,
      declaredPath,
      mail !== undefined,
    );
    const access = servingAccess(serving);
    if (noWeb === undefined && tunnelNeedsCloudflareDomain(inputs.requirements, access)) {
      const { message, hint } = tunnelDomainMessage();
      throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
    }
    ownServer = { ...ownServer, access, serving };
    // A server at home: what it sees of its network decides how it serves, or stops design,
    // before anything is said (a proxied app's address is hidden from here on) or written.
    // A server OpsCrew creates has no network to read before it exists: provision reads it.
    const { provider } = inputs.requirements;
    const creating = isCloudProvider(provider) && setsUpByHostPlan(provider);
    if (noWeb === undefined) {
      home =
        creating && ownServer.homeNetwork === undefined
          ? await createdHomeDesign(deps, {
              provider,
              serving,
              previous,
              requirements: inputs.requirements,
            })
          : await designHome(deps, {
              serving,
              network: ownServer.homeNetwork,
              previous,
              requirements: inputs.requirements,
            });
    }
  }

  // On another environment's server, what that environment's own containers take there
  // (`sharedServerDesign`); the previews another environment runs on this environment's server
  // (FR-2230), counted beside it.
  const hostEnv = previews?.server?.environment;
  const previewHost: PreviewHost | undefined =
    hostEnv === undefined
      ? undefined
      : {
          environment: hostEnv,
          memoryMb: (ownServer?.apps ?? []).reduce((sum, app) => sum + app.memoryMb, 0),
          cloudflareOnly: webOnlyFromCloudflare(
            await readArtifact("plan", environmentPaths(paths, hostEnv).files.plan),
          ),
        };
  const sharedPreviews = previews === undefined ? await sharedPreviewsLimit(paths) : undefined;
  const planBasis: PlanBasis = {
    previous,
    running: options.running,
    gitHost,
    shared: basis?.plan,
    agent:
      mail === undefined &&
      (await designAgent(deps, previous, inputs.facts.git, options.agentGitHub)),
    ...(encryptData ? { encryptData: true } : {}),
    ...(noWeb === undefined ? {} : { noWeb }),
    ...(sharedPreviews === undefined ? {} : { sharedPreviews }),
    localhost: {
      services: options.localhost,
      environment:
        options.environment === undefined ? (previous ?? {}) : { environment: options.environment },
    },
    kubernetes: options.kubernetes,
    ...storageBasis(edits),
    ...(previews === undefined
      ? {}
      : {
          previews: {
            cap: previews.cap,
            serverType: options.preview?.serverType,
            ...(previewHost === undefined ? {} : { host: previewHost }),
          },
        }),
  };
  const preview = await priceOptions(deps, inputs, options.catalog, warnings, ownServer, planBasis);
  const { facts, requirements, priceSource, components, caddyMb } = preview;
  // A new preview environment on a chosen server type takes the cap that type holds.
  const named =
    options.environment?.previews === undefined || preview.previewCap === undefined
      ? options
      : {
          ...options,
          environment: {
            ...options.environment,
            previews: { ...options.environment.previews, cap: preview.previewCap },
          },
        };
  const designOptions = preview.options;
  const budget = requirements.budgetMonthly;
  const now = deps.clock.now();

  const chosen = await pick(designOptions, chooseBy);
  // Without the chooser (a script, or `--option`), the chosen option's terms it would show.
  if (options.choose === undefined || options.optionId !== undefined) {
    for (const line of await chosenTerms(chosen, preview.catalog)) reporter.info(say(line));
  }
  // A server-less site builds no image, nor does an app on a hosting account, so no builder is
  // chosen for them.
  const { serverless, hosting, kubernetes } = preview;
  let build: BuilderChoice | undefined;
  /** Detection's Python runtime signals, read for a Python app's build. */
  let pythonSignals: PythonRuntimeSignals | undefined;
  /** The repository's files, walked once for the Python steps that read them (feature 084). */
  let walked: Promise<readonly string[]> | undefined;
  const pythonFiles = () => {
    walked ??= listProjectFiles(paths.root).then((list) => list.files);
    return walked;
  };
  const designCommand = `opscrew design${await appFlag(paths.root, paths.app)}`;
  /** Detection's PHP runtime signals, read for a PHP app's build. */
  let phpSignals: PhpRuntimeSignals | undefined;
  /** Detection's Elixir runtime signals, read for an Elixir / Phoenix app's build. */
  let elixirSignals: ElixirRuntimeSignals | undefined;
  /** Detection's compiled / JVM / CLR runtime signals (feature 088). */
  let compiledSignals: CompiledRuntimeSignals | undefined;
  let compiledLanguage: CompiledRuntimeLanguage | undefined;
  let compiledBuiltApps: CompiledBuiltAppPayload | undefined;
  /** A Ruby app's detection signals and what OpsCrew's image for it is built of (feature 085). */
  let ruby: { signals: RubyRuntimeSignals; app: RubyBuiltApp } | undefined;
  /** A JavaScript app's detection signals and what OpsCrew's image for it is built of (086). */
  let js: JsAppSource | undefined;
  if (serverless === undefined && hosting === undefined && mail === undefined) {
    const declaredBuilder =
      inputs.declared?.app?.build?.builder === undefined
        ? undefined
        : {
            builder: inputs.declared.app.build.builder,
            file: toPosixRelative(paths.root, paths.files.declared),
          };
    const choice = chooseBuilder(
      facts,
      basis?.plan ?? previous,
      chosen.target.architecture === "arm" ? "arm64" : "amd64",
      declaredBuilder,
    );
    if ("refused" in choice) {
      const targetFile = declaredBuilder?.file ?? toPosixRelative(paths.root, paths.files.plan);
      throw new OpsCrewError("INVALID_INPUT", choice.refused, {
        hint: `Change app.build.builder in ${targetFile}, then run \`opscrew design${await appFlag(paths.root, paths.app)}\` again.`,
      });
    }
    for (const warning of choice.warnings) warn(warning);
    build = choice;
    if (choice.runtime.language === "php") {
      const needs = await detectPhpNeeds(paths.root, facts.appDir);
      // Feature 083: the PHP runtime and its tuning, from --set, declared.yaml and plan.yaml,
      // and the builder they need.
      phpSignals = await phpRuntimeSignals(paths.root, facts.appDir);
      const declaredPhp = phpSettingsOf(inputs.declared?.app?.build);
      const php = designPhpBuild({
        facts,
        signals: phpSignals,
        needs,
        builder: choice.builder,
        chosen: choice.chosen,
        ...((basis?.plan ?? previous)?.app.build === undefined
          ? {}
          : { recorded: (basis?.plan ?? previous)?.app.build }),
        ...(Object.keys(declaredPhp).length === 0
          ? {}
          : {
              declared: {
                settings: declaredPhp,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: phpSetFlags(afterJs).settings,
        command: `opscrew design${await appFlag(paths.root, paths.app)}`,
      });
      for (const warning of php.warnings) warn(warning);
      for (const line of php.lines) reporter.info(say(line));
      build = {
        ...choice,
        builder: php.builder,
        ...(php.reason === undefined ? {} : { reason: php.reason }),
        ...(php.builder === "generated-dockerfile" ? { probe: "php" as const } : {}),
        php: php.settings,
      };
      // Railpack installs only the extensions composer.json names, not its packages' (Horizon's
      // pcntl), so Composer would refuse to install them.
      if (php.builder === "railpack") {
        const line = phpExtensionsLine(needs);
        if (line !== undefined) reporter.info(say(line));
        const phpExtensions = railpackPhpExtensions(needs);
        if (phpExtensions.length > 0) build = { ...build, phpExtensions };
      }
    }
    if (choice.runtime.language === "python") {
      // Feature 084: the Python runtime and its tuning, from --set, declared.yaml and plan.yaml.
      const detected = await detectPythonRuntime(paths.root, facts.appDir);
      pythonSignals = detected;
      const declaredPython = pythonSettingsOf(inputs.declared?.app?.build);
      const recorded = (basis?.plan ?? previous)?.app.build;
      // Only OpsCrew's own Dockerfile is rendered, only its render reads the file list, and it
      // renders only for a runtime: one that is set, or one the release gate lets design propose.
      // The release's gate holds every runtime, so the second half matters only for a gate a test
      // empties (setEnabledPythonRuntimesForTests).
      const renders =
        choice.builder === "generated-dockerfile" &&
        (ENABLED_PYTHON_RUNTIMES.length > 0 ||
          (pythonSet.pythonRuntime ?? declaredPython.pythonRuntime ?? recorded?.pythonRuntime) !==
            undefined);
      const files = renders ? await pythonFiles() : [];
      const python = designPythonBuild({
        facts,
        signals: detected,
        installed: await installedPythonServers(paths.root, facts, detected),
        builder: choice.builder,
        // The renderer's own refusals, before anything is written: adapt runs the same renderer.
        render: (settings) => {
          const pythonBuild = appBuildOf({ ...choice, python: settings }, facts);
          pythonRuntimeDockerfileOf(
            facts,
            { build: pythonBuild },
            facts.port ?? 8000,
            servedPythonApp(facts, detected, files, pythonBuild),
          );
        },
        ...(recorded === undefined ? {} : { recorded }),
        ...(Object.keys(declaredPython).length === 0
          ? {}
          : {
              declared: {
                settings: declaredPython,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: pythonSet,
        command: designCommand,
      });
      for (const line of python.lines) reporter.info(say(line));
      for (const warning of python.warnings) warn(warning);
      build = { ...choice, python: python.settings };
    }
    if (choice.runtime.language === "elixir") {
      // Feature 087: Elixir / Phoenix Mix Release versions and pre-write render verification.
      const detected = await elixirRuntimeSignals(paths.root, facts.appDir);
      elixirSignals = detected;
      const builtApp = await elixirBuiltApp(paths.root, facts, detected);
      const declaredElixir = elixirSettingsOf(inputs.declared?.app?.build);
      const recorded = (basis?.plan ?? previous)?.app.build;
      const elixir = designElixirBuild({
        facts,
        signals: detected,
        builder: choice.builder,
        runtime: choice.runtime,
        render: (settings) => {
          const elixirBuild = appBuildOf({ ...choice, elixir: settings }, facts);
          const renderedDockerfile = elixirRuntimeDockerfileOf(
            facts,
            { build: elixirBuild },
            facts.port ?? ELIXIR_DEFAULT_PORT,
            builtApp,
          );
          const dockerfileFindings = checkElixirRuntimeConfig({
            phoenix: detected.phoenix || facts.frameworks.some((f) => f.name === "phoenix"),
            files: [{ path: "Dockerfile", content: renderedDockerfile }],
          }).filter((f) => f.severity === "high" || f.severity === "critical");
          if (dockerfileFindings.length > 0) {
            throw new OpsCrewError(
              "INTERNAL",
              `Generated Elixir Dockerfile failed SecOps validation: ${dockerfileFindings.map((f) => `${f.ruleId}: ${f.title}`).join("; ")}`,
            );
          }
        },
        ...(recorded === undefined ? {} : { recorded }),
        ...(Object.keys(declaredElixir).length === 0
          ? {}
          : {
              declared: {
                settings: declaredElixir,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: elixirSet,
        command: designCommand,
      });
      for (const line of elixir.lines) reporter.info(say(line));
      for (const warning of elixir.warnings) warn(warning);
      build = { ...choice, elixir: elixir.settings };
    }
    if (choice.runtime.language === "ruby") {
      // Feature 085: the Ruby runtime and its tuning, from --set, declared.yaml and plan.yaml, and
      // the builder they need.
      const signals = await detectRubyRuntime(paths.root, facts.appDir);
      const app = await rubyBuiltApp(paths.root, facts, signals);
      ruby = { signals, app };
      const declaredRuby = rubySettingsOf(inputs.declared?.app?.build);
      const recorded = (basis?.plan ?? previous)?.app.build;
      const designed = designRubyBuild({
        facts,
        signals,
        builder: choice.builder,
        chosen: choice.chosen,
        // The renderer's own refusals, before anything is written: adapt runs the same renderer.
        render: (settings) => {
          const rubyBuild = appBuildOf(
            { ...choice, builder: "generated-dockerfile", ruby: settings },
            facts,
          );
          rubyRuntimeDockerfileOf(facts, { build: rubyBuild }, facts.port ?? 3000, app);
        },
        ...(recorded === undefined ? {} : { recorded }),
        ...(Object.keys(declaredRuby).length === 0
          ? {}
          : {
              declared: {
                settings: declaredRuby,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: rubySet,
        buildSecrets: [
          ...((basis?.plan ?? previous)?.app.env ?? []),
          ...(inputs.declared?.app?.env ?? []),
        ]
          .filter((variable) => variable.buildSecret === true)
          .map((variable) => variable.name),
        command: designCommand,
      });
      for (const line of designed.lines) reporter.info(say(line));
      for (const warning of designed.warnings) warn(warning);
      build = {
        ...choice,
        builder: designed.builder,
        ...(designed.reason === undefined ? {} : { reason: designed.reason }),
        ...(designed.builder === "generated-dockerfile" ? { probe: "ruby" as const } : {}),
        ruby: designed.settings,
      };
    }
    // While the release takes no JavaScript runtime, no plan can have one: nothing to do.
    if (ENABLED_JS_RUNTIMES.length > 0 && choice.runtime.language === "node") {
      // Feature 086: the JavaScript runtime and Deno's permissions, from --set, declared.yaml and
      // plan.yaml, and the builder they need.
      const source = await readJsApp(paths.root, facts);
      js = source;
      const declaredJs = jsSettingsOf(inputs.declared?.app?.build);
      const recorded = (basis?.plan ?? previous)?.app.build;
      const designed = designJsBuild({
        facts,
        signals: source.signals,
        builder: choice.builder,
        chosen: choice.chosen,
        needsRuntime: isBun(facts, choice.runtime.language),
        lockfile: source.lockfile,
        // The renderer's own refusals, before anything is written: adapt runs the same renderer.
        render: (settings) => {
          const jsBuild = appBuildOf(
            { ...choice, builder: "generated-dockerfile", js: settings },
            facts,
          );
          jsRuntimeDockerfileOf(facts, { build: jsBuild }, facts.port ?? 3000, source.app);
        },
        ...(recorded === undefined ? {} : { recorded }),
        ...(Object.keys(declaredJs).length === 0
          ? {}
          : {
              declared: {
                settings: declaredJs,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: jsSet,
        buildSecrets: [
          ...((basis?.plan ?? previous)?.app.env ?? []),
          ...(inputs.declared?.app?.env ?? []),
        ]
          .filter((variable) => variable.buildSecret === true)
          .map((variable) => variable.name),
        command: designCommand,
      });
      for (const line of designed.lines) reporter.info(say(line));
      for (const warning of designed.warnings) warn(warning);
      const { jsRuntime } = designed.settings;
      if (jsRuntime !== undefined) {
        build = {
          ...choice,
          builder: designed.builder,
          ...(designed.reason === undefined ? {} : { reason: designed.reason }),
          probe: jsRuntime,
          js: designed.settings,
        };
      }
    }
    if (isCompiledLanguage(choice.runtime.language)) {
      // Feature 088: Java/Kotlin, Go, Rust, and .NET hardened Dockerfile proposals & build flags.
      // Pre-write Dockerfile render + SecOps validation runs below after `plan` is assembled so it
      // verifies the exact artifact `adapt` writes (I1).
      const lang = choice.runtime.language;
      const detected = await compiledRuntimeSignals(paths.root, facts.appDir);
      compiledSignals = detected;
      compiledLanguage = lang;
      compiledBuiltApps = await compiledBuiltAppFor(lang, paths.root, facts, detected);
      const declaredCompiled = compiledSettingsOf(inputs.declared?.app?.build);
      const recorded = (basis?.plan ?? previous)?.app.build;
      const memoryMb = preview.components.app.memoryMb;
      const drainSeconds = previous?.deploy.drainSeconds ?? 30;
      const compiled = designCompiledBuild({
        language: lang,
        facts,
        signals: detected,
        builder: choice.builder,
        chosen: choice.chosen,
        memoryMb,
        drainSeconds,
        ...(recorded === undefined ? {} : { recorded }),
        ...(Object.keys(declaredCompiled).length === 0
          ? {}
          : {
              declared: {
                settings: declaredCompiled,
                file: toPosixRelative(paths.root, paths.files.declared),
              },
            }),
        set: compiledSet,
        command: designCommand,
      });
      for (const warning of compiled.warnings) warn(warning);
      build = {
        ...choice,
        builder: compiled.builder,
        ...(compiled.reason === undefined ? {} : { reason: compiled.reason }),
        ...(compiled.builder === "generated-dockerfile" ? { probe: "none" as const } : {}),
        compiled: compiled.settings,
      };
    }
  }
  if (Object.keys(compiledSet).length > 0 && compiledSignals === undefined) {
    const fields = Object.keys(compiledSet).map((field) => `--set build.${field}`);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(fields)} ${fields.length === 1 ? "is" : "are"} only for a Java/Kotlin, Go, Rust, or .NET app whose image OpsCrew builds, and ${build === undefined ? "this app has no image" : "OpsCrew doesn't read this app as one"}. Nothing was written.`,
      { hint: `Run \`${designCommand}\` without ${fields.length === 1 ? "it" : "them"}.` },
    );
  }
  if (Object.keys(elixirSet).length > 0 && elixirSignals === undefined) {
    const fields = Object.keys(elixirSet).map((field) => `--set build.${field}`);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(fields)} ${fields.length === 1 ? "is" : "are"} only for an Elixir app whose image OpsCrew builds, and ${build === undefined ? "this app has no image" : "OpsCrew doesn't read this app as one"}. Nothing was written.`,
      { hint: `Run \`${designCommand}\` without ${fields.length === 1 ? "it" : "them"}.` },
    );
  }
  if (Object.keys(pythonSet).length > 0 && pythonSignals === undefined) {
    const fields = Object.keys(pythonSet).map((field) => `--set build.${field}`);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(fields)} ${fields.length === 1 ? "is" : "are"} only for a Python app whose image OpsCrew builds, and ${build === undefined ? "this app has no image" : "OpsCrew doesn't read this app as one"}. Nothing was written.`,
      { hint: `Run \`${designCommand}\` without ${fields.length === 1 ? "it" : "them"}.` },
    );
  }

  if (Object.keys(rubySet).length > 0 && ruby === undefined) {
    const fields = Object.keys(rubySet).map((field) => `--set build.${field}`);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(fields)} ${fields.length === 1 ? "is" : "are"} only for a Ruby app whose image OpsCrew builds, and ${build === undefined ? "this app has no image" : "OpsCrew doesn't read this app as one"}. Nothing was written.`,
      { hint: `Run \`${designCommand}\` without ${fields.length === 1 ? "it" : "them"}.` },
    );
  }

  if (Object.keys(jsSet).length > 0 && js === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--set build.jsRuntime is only for a JavaScript or TypeScript app whose image OpsCrew builds, and ${build === undefined ? "this app has no image" : "OpsCrew doesn't read this app as one"}. Nothing was written.`,
      { hint: `Run \`${designCommand}\` without it.` },
    );
  }

  const [signals, scan] = await Promise.all([
    collectCodeChangeSignals(paths.root, facts).catch((): CodeChangeSignals => ({})),
    readScanReport(paths.files.scanReportJson),
  ]);
  if (build !== undefined) {
    const { builder, runtime } = build;
    const jsRuntime = build.js?.jsRuntime;
    const rubyRuntime = build.ruby?.rubyRuntime;
    const tokens = await imageNpmTokens(paths.root, facts, {
      builder,
      runtime,
      ...(jsRuntime === undefined ? {} : { jsRuntime }),
      ...(rubyRuntime === undefined ? {} : { rubyRuntime }),
    });
    if (tokens?.use === "ignored") signals.npmTokenFiles = tokens.files;
  }
  const derivedChanges = withoutDeclaredChanges(
    deriveCodeChanges(
      facts,
      build?.builder,
      scan,
      signals,
      chosen.target.provider,
      noWeb !== undefined,
    ),
    inputs.declared,
  );
  const codeChanges =
    mail !== undefined
      ? []
      : serverless === undefined
        ? derivedChanges
        : serverlessCodeChanges(serverless, derivedChanges);
  const planFor = (planned: Components) => {
    const plan = plannedParts(
      () =>
        optionToPlan(chosen, {
          facts,
          requirements,
          now,
          key: paths.app,
          codeChanges,
          signals,
          ...(previous ? { createdAt: previous.createdAt } : {}),
          ...(preview.access !== undefined ? { access: preview.access } : {}),
          ...(preview.serving !== undefined ? { serving: preview.serving } : {}),
          ...(preview.ownSwarm === true ? { ownSwarm: true } : {}),
          ...(preview.portainer !== undefined ? { portainer: preview.portainer } : {}),
          ...(preview.localhost !== undefined ? { localhost: preview.localhost } : {}),
          ...(serverless !== undefined ? { serverless } : {}),
          ...(hosting !== undefined ? { hosting } : {}),
          ...(kubernetes !== undefined ? { kubernetes } : {}),
          ...(build !== undefined ? { build } : {}),
          ...(noWeb === undefined ? {} : { noWeb }),
          ...(mail === undefined ? {} : { mailServer: mail }),
          ...(preview.dataEncryption === undefined
            ? {}
            : { dataEncryption: preview.dataEncryption }),
          components: planned,
          placed: edits.placed,
        }),
      paths.app,
    );
    return preview.created === undefined ? plan : createdPlan(plan, preview.created);
  };
  let planned = components;
  // WordPress on PHP-FPM runs WP-Cron from its cron job, not on page loads (083).
  const wpCron = wordpressCronJob(build, facts, phpSignals);
  if (wpCron !== undefined && !planned.processes.cron.some((job) => job.name === wpCron.name)) {
    planned = {
      ...planned,
      processes: { ...planned.processes, cron: [...planned.processes.cron, wpCron] },
    };
  }
  let droppedAbsolute: { dropped: ("sqlite" | "files" | "volumes")[]; lines: string[] } = {
    dropped: [],
    lines: [],
  };
  if (build !== undefined && build.builder !== "own-dockerfile" && planned.storage !== undefined) {
    const filtered = dropUnsupportedAbsoluteStorage(planned.storage, "builder");
    if (filtered.dropped.length > 0) {
      const { storage: _oldStorage, ...rest } = planned;
      planned = {
        ...rest,
        ...(filtered.storage === undefined ? {} : { storage: filtered.storage }),
      };
      droppedAbsolute = { dropped: filtered.dropped, lines: filtered.lines };
    }
  }
  let fresh = planFor(planned);
  // New cron jobs on routes the image cannot call are planned turned off, with what to do.
  const off = uncallableRouteJobs(fresh, previous);
  if (off.length > 0) {
    const cron = planned.processes.cron.map((job) =>
      off.includes(job.name) ? { ...job, enabled: false } : job,
    );
    planned = { ...planned, processes: { ...planned.processes, cron } };
    fresh = planFor(planned);
  }
  // The parts environments share keep the edits of the plan that holds them: prod's for an
  // environment built from prod's branch (the same code), else its own. A promoted one's come
  // from its source below.
  const branch = previous?.cicd.branch ?? options.branch ?? fresh.cicd.branch;
  const sharedEdits = prodPlan?.cicd.branch === branch ? prodPlan : previous;
  /** Said once, though the plan may be made twice (from its source's parts). */
  let runnerLine: string | undefined;
  /**
   * `designed` named for the environment, with the user's edits ({@link keptEdits}, and the lines
   * saying them) and the previous plan's settings kept, with the variables the user added by hand.
   */
  const ownPlan = (designed: DeployPlan, edits = sharedEdits) => {
    // A preview environment's plan has its shape before the previous plan's settings are kept
    // (the schema's rules), and its seed after them.
    const shaped = (plan: DeployPlan) =>
      previews === undefined ? plan : previewPlan(plan, zone as string, facts, previewDnsProvider);
    const inEnvironment =
      name === "prod"
        ? prodEnvironmentSettings(designed, named, previous === undefined ? baseApp : undefined)
        : environmentNames(
            designed,
            baseApp,
            name,
            named,
            // Prod's platform only where this plan is on it too (#594).
            prodPlan?.cicd.provider === gitHost.provider ? prodPlan : undefined,
          );
    const onHost = shaped(
      gitHost.fields === undefined ? inEnvironment : planOnGitHost(inEnvironment, gitHost.fields),
    );
    const fitted: { plan: DeployPlan; line?: string } = gitHost.fresh
      ? validOnHost(onHost, `opscrew design${flags}`)
      : { plan: onHost };
    if (fitted.line !== undefined) runnerLine = fitted.line;
    const edited = keptEdits(fitted.plan, previous, edits, {
      portFound: facts.port !== undefined,
    });
    const { plan, added, notes } = previous
      ? keepPlanSettings(
          edited.plan,
          previous,
          requirements,
          inputs.declared,
          signals.files,
          ownServer?.apps?.map((app) => app.name),
        )
      : { plan: withFreshDeclaredGame(edited.plan, inputs.declared), added: [], notes: [] };
    const applied = applyDeclared(shaped(plan), inputs.declared, inputs.rawFacts, edits?.app);
    const isNative = linuxGsmOf(applied.plan) !== undefined;
    const catalogWorker = dropNativeCatalogAgentWorker(applied.plan.processes.workers, {
      isNative,
    });
    const finalPlan = catalogWorker.dropped
      ? {
          ...applied.plan,
          processes: { ...applied.plan.processes, workers: catalogWorker.workers },
        }
      : applied.plan;
    return {
      plan: finalPlan,
      lines: [
        ...edited.lines,
        ...notes,
        ...(catalogWorker.note === undefined ? [] : [catalogWorker.note]),
      ],
      warnings: edited.warnings,
      declaredLines: applied.lines,
      added,
    };
  };
  const {
    plan: own,
    lines: ownLines,
    warnings: ownWarnings,
    declaredLines: ownDeclaredLines,
    added: ownAdded,
  } = ownPlan(fresh);
  if (runnerLine !== undefined) warn(runnerLine);
  if (
    gitHost.imagesOn !== undefined &&
    own.target.provider === "localhost" &&
    own.target.image === "registry"
  ) {
    throw noImageHere(gitHost.imagesOn);
  }
  // Where the shared parts come from, now that the plan's target (on this computer, where its
  // image comes from) is chosen.
  const source = await unplacedSource(paths, own);
  if (source !== undefined && gitHost.fresh) {
    if (own.target.provider !== "localhost") {
      await requireSourceOnHost(paths, source, own.cicd.provider, "Nothing was written.");
    } else if (!onGitHub(source.plan.cicd)) {
      throw noImageHere(gitPlatformByCicdProvider(source.plan.cicd.provider).displayName);
    }
  }
  const keep =
    source === undefined ||
    previous === undefined ||
    own.environment?.deploySource.from !== "promote"
      ? []
      : await servicesToKeep(deps, previous, source, options, warn);
  // The variables what runs fills (DATABASE_URL, REDIS_URL, CRON_SECRET, the moved SQLite
  // database's) follow the processes, services and SQLite the plan takes from its source, with
  // the kept services, not those designed from the code here.
  // Their edits are the source plan's, so the lines name its file and values.
  const fromSource =
    source === undefined
      ? undefined
      : ownPlan(planFor(sourceComponents(planned, source.plan, keep)), source.plan);
  const shared = fromSource?.plan ?? own;
  const copies = keepFolderCopies(
    name === "prod" && source === undefined ? own : environmentPlan(shared, source, keep, paths),
    previous,
    source?.plan ?? sharedEdits,
  );
  const keptLines = [...(fromSource?.lines ?? ownLines), ...copies.lines];
  const keptWarnings = [...(fromSource?.warnings ?? ownWarnings), ...copies.warnings];
  const declaredLines = [
    ...inputs.notUsedLines,
    ...(fromSource?.declaredLines ?? ownDeclaredLines),
  ].map(say);
  const added = fromSource?.added ?? ownAdded;
  // The scheduled check: on for prod and off elsewhere, unless the plan already says; the
  // snapshots: the previous plan's, else proposed on an own server or Portainer (FR-2410).
  // Forgejo's or Gitea's workflow names its instance: the one origin is on.
  const kept = await withInstanceHost(
    deps,
    withCaddyMemory(
      withDesignedSnapshots(withDesignedCheck(copies.plan, name), previous, requirements),
      caddyMb,
    ),
  );
  // The services placed on other servers, those servers, the private network and a move (018).
  // A server-less site, a hosting account and the user's cluster have no server: no proxy of
  // OpsCrew's runs. An app without a web process runs no edge and no kamal-proxy either (FR-6813).
  const noServer = serverless !== undefined || hosting !== undefined || kubernetes !== undefined;
  const edgeMb =
    noServer || noWeb !== undefined ? 0 : edgeMemoryMb(edgeProxy(kept), caddyMemoryMb(kept));
  const placement = await designPlacement(
    deps,
    {
      plan: kept,
      edits,
      previous,
      requirements,
      chosen,
      edgeMb,
      catalogFor: extraCatalogs(deps, preview.catalog, warn),
      ...(ownServer?.network === undefined ? {} : { appNetwork: ownServer.network }),
      facts,
    },
    options,
  );
  const networkKeys = Object.values(placement.privateKeys);
  for (const key of networkKeys) deps.redactor.addLiteral(key, "network-key");
  const networkPsks = Object.values(placement.presharedKeys);
  for (const psk of networkPsks) deps.redactor.addLiteral(psk, "network-psk");
  // SC-1307: with nothing changed the plan stays as it is, its date and price check included. After
  // a newer interview it is written anyway: its date then says the answers are in it, so the next
  // design keeps what the user edits in plan.yaml instead of taking the answers again.
  const answeredLater =
    previous !== undefined && Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt);
  const whole = read?.whole;
  // A server at home: `target.home` and the server's runner, on the plan as the user keeps it.
  const atHome = home === undefined ? placement.plan : homePlan(placement.plan, home);
  // A second app: `target.shares`, and the proxy its server runs unless its plan has its own; a
  // native game there, its ports moved apart from the other apps' (feature 094). The first app on
  // a server OpsCrew created: the other apps' public ports (`target.sharedPorts`).
  const shares = ownServer?.shares;
  requireInstalledPortsKept(atHome, previous, ownServer, `opscrew design${flags}`);
  if (shares !== undefined) requireSharedGameSettings(atHome, shares.first.app.name);
  // A native game moves its ports apart from what holds them on a shared server, and on the
  // user's own server whose topology was read (094, US2).
  const gameHost = ownServer?.gameHost;
  const beside =
    shares === undefined
      ? await besideOtherApps(deps, atHome, {
          previous,
          requirements,
          flags,
          ...(options.otherApps === undefined ? {} : { services: options.otherApps }),
        })
      : { plan: atHome, lines: [] };
  const shaped =
    shares !== undefined
      ? withGamePortOffset(
          sharedPlan(
            atHome,
            shares.first,
            previous !== undefined && "edge" in previous.target ? undefined : shares.edge,
          ),
          shares,
          `opscrew design${flags}`,
        )
      : gameHost !== undefined && atHome.target.provider === "own"
        ? withGamePortOffset(atHome, { facts: gameHost }, `opscrew design${flags}`)
        : beside.plan;
  // The cost's times (031 US4): what is still planned keeps its start, what no longer is ends now.
  const costWithLb = withLoadBalancerCost(shaped, shaped.cost);
  const designed: DeployPlan = {
    ...shaped,
    designOption: chosen.id,
    cost: keepCostTimes(costWithLb, previous?.cost, now.toISOString()),
  };
  const plan =
    whole !== undefined && !answeredLater && samePlan(designed, whole) ? whole : designed;
  // Reject grants the native backend cannot enforce before replacing a working plan.
  const declaredGame = inputs.declared?.game;
  if (
    declaredGame?.agent?.enabled ||
    declaredGame?.writableConfigs !== undefined ||
    declaredGame?.buildMarkerPath !== undefined
  ) {
    checkGameServerAgent(plan);
  }
  checkPoolSize(plan, {
    planFile: toPosixRelative(paths.root, paths.files.plan),
    flags,
    ...(source === undefined
      ? {}
      : {
          source: {
            planFile: toPosixRelative(paths.root, environmentPaths(paths, source.name).files.plan),
            flags: await commandFlags(paths.root, source.name, paths.app),
          },
        }),
  });
  if (shares?.edge !== undefined && (servesWeb(plan) || servesWeb(shares.first))) {
    requireSharedEdge(plan, shares.first.app.name, shares.edge, {
      planFile: toPosixRelative(paths.root, paths.files.plan),
      flags,
    });
  }
  // A native game beside other apps: T9409's fit of its memory and disk (spec FR-9431 to
  // FR-9433), then the look ahead at its host plan, before the memory check below, which counts
  // a proxy for every app there.
  const sharedGame = shares !== undefined && linuxGsmOf(plan) !== undefined;
  if (shares !== undefined && sharedGame) await requireSecondAppFits(deps, shares, plan);
  if (shares === undefined && ownServer !== undefined) requireOwnGameFits(plan, ownServer);
  const servers = plan.servers ?? [];
  // What runs on the app's server: the services placed elsewhere run on theirs.
  const onApp = onAppServer(plan);
  // A preview server holds its cap of previews, each with the app's containers.
  const planPreviews = plan.environment?.previews;
  const cap = planPreviews?.cap;
  const onAppMb =
    appMemoryMb(onApp) * (cap ?? 1) +
    (cap !== undefined ? KAMAL_PROXY_MEMORY_MB * Math.max(0, cap - 1) : 0);
  if (chosen.target.provider === "own" && cap !== undefined) {
    // On another environment's server, after that environment's own needs (`sharedServerDesign`).
    requirePreviewsFit(
      chosen.target.memoryGb * 1024,
      cap,
      appMemoryMb(onApp),
      edgeMemoryMb(edgeProxy(plan), caddyMemoryMb(plan)),
      previewHost,
    );
  } else if (chosen.target.provider === "own" && mail === undefined) {
    // On the user's own server, its memory must hold this app next to the other OpsCrew apps,
    // and the previews another environment runs there.
    // The first website brings the reverse proxy: an app without one counts it only while a
    // website runs there (feature 108).
    const noWebThere =
      shares === undefined ||
      (ownServer?.apps ?? []).every((app) => app.name === plan.app.name || app.proxy === false);
    const ownEdgeMb =
      noWeb !== undefined && noWebThere ? 0 : edgeMemoryMb(edgeProxy(plan), caddyMemoryMb(plan));
    const memory = ownServerMemory(
      chosen.target.memoryGb * 1024,
      appMemoryMb(onApp),
      [
        ...(ownServer?.apps ?? []).filter((app) => app.name !== plan.app.name),
        ...(sharedPreviews === undefined
          ? []
          : [{ ...sharedPreviews, tunnel: false, proxy: false }]),
      ],
      ownEdgeMb,
    );
    // A native game beside other apps passed its own fit above.
    if (memory?.refused !== undefined && !sharedGame) {
      throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
        hint: memory.refused.hint,
      });
    }
    if (memory?.warning !== undefined) warn(memory.warning);
    // The other OpsCrew apps on a server the user owns: their deploys and this app's reach each
    // other's data (FR-3025). A second app's warning names the first app above.
    const [other, ...others] = (ownServer?.apps ?? [])
      .filter((app) => app.name !== plan.app.name)
      .map((app) => app.name);
    if (shares === undefined && other !== undefined) warn(sharedAccessWarning(other, ...others));
  }
  // A Raspberry Pi whose data would live on an SD card: warned of, never refused.
  if (chosen.target.provider === "own" && ownServer !== undefined) {
    const pi = piStorageWarning(ownServer, plan);
    if (pi !== undefined) warn(pi);
  }
  // A value the user set where design follows analysis is kept, and said with what it found.
  for (const line of keptLines) reporter.info(say(line));
  for (const warning of keptWarnings) warn(warning);
  // Values taken from opscrew/declared.yaml over analysis, and declared parts not used here.
  const unusedBuildMarker = unusedBuildMarkerLine(
    plan,
    inputs.declared,
    toPosixRelative(paths.root, paths.files.plan),
  );
  if (unusedBuildMarker !== undefined) declaredLines.push(say(unusedBuildMarker));
  // A value the user gave a variable a service fills now (#803).
  const replaced = previous === undefined ? [] : await usersOwnNames(paths.files.plan);
  declaredLines.push(...replacedValueLines(replaced, plan).map(say));
  for (const line of declaredLines) reporter.info(line);
  // What the previews are, and what a preview environment left out of plan.yaml.
  const previewLines = [
    ...(planPreviews === undefined ? [] : [previewsLine(planPreviews, previewDnsProvider)]),
    ...(leftOut ?? []),
  ].map(say);
  for (const line of previewLines) reporter.info(line);
  if (previous) {
    for (const warning of serverChangeWarnings(
      previous,
      plan,
      requirements,
      preview.kept?.get(chosen.id),
    )) {
      warn(warning);
    }
    const owner = volumeOwnerWarning(previous, plan);
    if (owner !== undefined) warn(owner);
  }
  if (phpSignals !== undefined) {
    requireWordPressDatabase(plan, facts);
    const notes = phpPlanNotes(plan, facts, await readPhpSiteTexts(paths.root, phpSignals));
    for (const line of notes.lines) reporter.info(say(line));
    for (const warning of notes.warnings) warn(warning);
  }
  const portNote = unknownPortWarning(facts, plan.app, inputs.declared?.app?.port);
  if (portNote !== undefined) warn(portNote);
  refuseRootProbes(
    plan,
    facts.frameworks.some((framework) => framework.name === "wordpress"),
  );
  // A WordPress site behind Cloudflare's, Bunny.net's, Gcore's or Fastly's probe rule (T8313).
  const probes = wordpressProbeNote(
    facts,
    behindProbeRule(plan),
    plan.security.wordpressXmlrpc === true,
  );
  if (probes !== undefined) reporter.info(say(probes));
  const xmlrpcIgnored = wordpressXmlrpcIgnored(plan.security, facts);
  if (xmlrpcIgnored !== undefined) warn(xmlrpcIgnored);
  if (plan.target.provider === "localhost" && preview.localhost !== undefined) {
    for (const warning of localhostImageWarnings(plan.target, preview.localhost)) warn(warning);
  }
  if (pythonSignals !== undefined) {
    // Feature 084: OpsCrew's check of the app's own Python settings, which a high finding stops.
    // It and the Dockerfile's comparison take what this run has already read of the repository.
    const known =
      plan.app.build?.pythonRuntime === undefined
        ? { signals: pythonSignals }
        : { signals: pythonSignals, files: await pythonFiles() };
    const checked = await checkPythonApp(deps, facts, plan, known);
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't plan pythonRuntime "${plan.app.build?.pythonRuntime}" for this app: its check of the app's Python settings found ${plural(checked.refused.length, "problem")} that would put production at risk. Nothing was written.\n${checked.refused.map((line) => `- ${line}`).join("\n")}`,
        ),
        {
          hint: `Make ${checked.refused.length === 1 ? "that change" : "those changes"} in the app's code, then run \`${designCommand}\` again.`,
        },
      );
    }
    for (const warning of checked.warnings) warn(warning);
    const notes = pythonPlanNotes(plan, facts, pythonSignals, designCommand);
    for (const line of notes.lines) reporter.info(say(line));
    for (const warning of notes.warnings) warn(warning);
    if (plan.app.build?.builder === "generated-dockerfile") {
      // A Dockerfile in the repository that was written for other Python settings: adapt leaves
      // it as it is, so design says which setting differs, on every run, until it is deleted.
      const dockerfile = plan.app.dockerfile;
      const existing = await readTextIfExists(join(paths.root, ...dockerfile.split("/")));
      if (existing !== undefined) {
        const planned = await plannedPythonDockerfile(paths.root, facts, plan, known);
        const stale = pythonDockerfileWarning(
          dockerfile,
          existing,
          planned === undefined
            ? undefined
            : { dockerfile: planned, settings: pythonSettingsOf(plan.app.build) },
          designCommand,
        );
        if (stale !== undefined) warn(stale);
      }
    }
  }
  if (ruby !== undefined) {
    // Feature 085: OpsCrew's check of the app's own Ruby settings, which a high finding stops.
    const checked = await checkRubyApp(paths.root, facts, plan, ruby.app);
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't plan rubyRuntime "${plan.app.build?.rubyRuntime}" for this app: its check of the app's Ruby settings found ${plural(checked.refused.length, "problem")} that would put production at risk. Nothing was written.\n${checked.refused.map((line) => `- ${line}`).join("\n")}`,
        ),
        {
          hint: `Make ${checked.refused.length === 1 ? "that change" : "those changes"} in the app, then run \`${designCommand}\` again.`,
        },
      );
    }
    for (const warning of checked.warnings) warn(warning);
    for (const warning of rubyPlanWarnings(plan, facts, ruby.signals, designCommand)) {
      warn(warning);
    }
    if (
      plan.app.build?.builder === "generated-dockerfile" &&
      plan.app.build.rubyRuntime !== undefined
    ) {
      // A Dockerfile in the repository written for other Ruby settings: adapt leaves it as it is,
      // so design says which setting differs, on every run, until it is deleted.
      const dockerfile = plan.app.dockerfile;
      const existing = await readTextIfExists(join(paths.root, ...dockerfile.split("/")));
      const planned = rubyRuntimeDockerfileOf(facts, plan.app, facts.port ?? 3000, ruby.app);
      const unused = rubyUnusedTokenWarning(plan.app, planned);
      if (unused !== undefined) warn(unused);
      const stale =
        existing === undefined
          ? undefined
          : rubyDockerfileWarning(dockerfile, existing, planned, designCommand);
      if (stale !== undefined) warn(stale);
    }
  }
  if (js !== undefined && plan.app.build?.jsRuntime !== undefined) {
    // Feature 086: the commands the plan runs beside the server, which may not open Deno's sandbox.
    const checked = checkJsPlan(plan, js.app, js.signals, appDirOf(facts));
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't plan jsRuntime "${plan.app.build.jsRuntime}" for this app: its check of the plan's commands found ${plural(checked.refused.length, "problem")} that would put production at risk. Nothing was written.\n${checked.refused.map((line) => `- ${line}`).join("\n")}`,
        ),
        {
          hint: `Change the command where it is written (the Procfile, deno.json's task or opscrew/plan.yaml), run \`opscrew analyze\` when that is in the app, then run \`${designCommand}\` again.`,
        },
      );
    }
    for (const warning of checked.warnings) warn(warning);
    // A Dockerfile in the repository written for other settings: adapt leaves it as it is, so
    // design says what differs, on every run, until it is deleted.
    const dockerfile = plan.app.dockerfile;
    const existing = await readTextIfExists(join(paths.root, ...dockerfile.split("/")));
    const stale =
      existing === undefined
        ? undefined
        : jsDockerfileWarning(
            dockerfile,
            existing,
            jsRuntimeDockerfileOf(
              facts,
              plan.app,
              webProcessOf(plan)?.port ?? facts.port ?? 3000,
              js.app,
            ),
            designCommand,
          );
    if (stale !== undefined) warn(stale);
  }
  const image = plan.app.build;
  // A Ruby and a JavaScript runtime's own checks, above, say it of theirs.
  const tokens =
    image === undefined || (image.jsRuntime ?? image.rubyRuntime) !== undefined
      ? undefined
      : await imageNpmTokens(paths.root, facts, image);
  if (tokens !== undefined) {
    const { dockerfile } = plan.app;
    const checked = await checkNpmTokens(paths.root, tokens, {
      path: dockerfile,
      existing: await readTextIfExists(join(paths.root, ...dockerfile.split("/"))),
      folder: image?.runtime.language === "php" ? appDirOf(facts) : ".",
      untracked: await untrackedFiles(deps.runner, paths.root, tokens.files),
      command: designCommand,
    });
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't take the package registry's token out of ${listText(checked.refused)} for the image: it is written in a form the image's build can't empty. Nothing was written.`,
        ),
        { hint: `${NPM_TOKEN_FORM} Then run \`${designCommand}\` again.` },
      );
    }
    for (const warning of checked.warnings) warn(warning);
  }
  if (elixirSignals !== undefined) {
    // Feature 087: static Elixir/BEAM SecOps checks (releases/COOKIE, Erlang distribution,
    // baked SECRET_KEY_BASE, check_origin: false); high findings fail closed.
    const checked = await checkElixirApp(paths.root, facts, plan, elixirSignals);
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't plan this Elixir app: its security check found ${plural(checked.refused.length, "problem")} that would put production at risk. Nothing was written.\n${checked.refused.map((line) => `- ${line}`).join("\n")}`,
        ),
        {
          hint: `Fix ${checked.refused.length === 1 ? "that issue" : "those issues"} in the app's configuration, then run \`${designCommand}\` again.`,
        },
      );
    }
    for (const warning of checked.warnings) warn(warning);
  }
  if (compiledSignals !== undefined && compiledLanguage !== undefined) {
    // Feature 088 (I1, I3): when using OpsCrew's generated Dockerfile, render the exact artifact
    // `adapt` writes (final plan.app.memoryMb, plan.deploy.drainSeconds, assetOptions.appPort,
    // kept folders, supercronic) and verify it passes SecOps before writing plan.yaml.
    let renderedDockerfile: string | undefined;
    let checkAppPort = webProcessOf(plan)?.port;
    if (plan.app.build?.builder === "generated-dockerfile") {
      const assetOptions = compiledDockerAssetOptions(facts, plan, compiledBuiltApps ?? {}, {
        dockerfile: true,
        resolveImageDigest: () => undefined,
      });
      checkAppPort = assetOptions.appPort;
      renderedDockerfile = compiledRuntimeDockerfileOf(facts, plan, compiledBuiltApps ?? {});
      const dockerfileFindings = checkCompiledRuntimeConfig({
        language: compiledLanguage,
        appPort: assetOptions.appPort,
        files: [{ path: "Dockerfile", content: renderedDockerfile }],
      }).filter((f) => f.severity === "high" || f.severity === "critical");
      if (dockerfileFindings.length > 0) {
        throw new OpsCrewError(
          "INTERNAL",
          `Generated ${compiledLanguage} Dockerfile failed SecOps validation: ${dockerfileFindings.map((f) => `${f.ruleId}: ${f.title}`).join("; ")}`,
        );
      }
    }
    // Feature 088: static Java/Go/Rust/.NET SecOps checks (JDWP, exposed JMX, .NET Development
    // env, SDKs in final stage, Procfile, hardcoded config secrets); high findings fail closed.
    const checked = await checkCompiledApp(
      paths.root,
      facts,
      plan,
      compiledLanguage,
      compiledSignals,
      {
        ...(renderedDockerfile === undefined ? {} : { generatedDockerfile: renderedDockerfile }),
        ...(checkAppPort === undefined ? {} : { appPort: checkAppPort }),
      },
    );
    if (checked.refused.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        say(
          `OpsCrew can't plan this app: its security check found ${plural(checked.refused.length, "problem")} that would put production at risk. Nothing was written.\n${checked.refused.map((line) => `- ${line}`).join("\n")}`,
        ),
        {
          hint: `Fix ${checked.refused.length === 1 ? "that issue" : "those issues"} in the app's configuration, then run \`${designCommand}\` again.`,
        },
      );
    }
    for (const warning of checked.warnings) warn(warning);
    for (const line of compiledSummaryLines(compiledLanguage, compiledSignals, plan)) {
      reporter.info(say(line));
    }
  }
  // On a Docker Swarm, what its stack cannot carry stops here, not first in provision (FR-7509).
  requireSwarmStack(plan);
  requireOwnSwarmDeploys(plan);
  await requireOwnHostnames(paths, plan);
  requireCheckSettingsPlace(paths, plan);
  // The Cloudflare uptime Worker: not on a hosting account yet, and only with the webhook.
  await requireUptimeSettings(paths, plan);
  // No other app or environment of the repository may share its names or its Pages site.
  const self = { ...(paths.app === undefined ? {} : { app: paths.app }), environment: name };
  await requireUniqueNames(paths, { ...self, plan }, await uniqueNamesHint(paths));
  if (plan.target.provider === "github-pages") await requireOnePagesSite(paths, self);
  // A name or hostname another app on the shared server holds stops here, not first in provision.
  if (shares !== undefined && !sharedGame) await requireSecondAppFits(deps, shares, plan);
  if (kubernetes !== undefined) {
    requireKubernetesSupport(plan);
    if (kubernetes.overPrivileged !== undefined) {
      await refuseOverPrivileged(deps, plan, kubernetes.overPrivileged);
    }
  }
  if (plan !== whole) {
    // The new network members' private keys and pair PSKs stay on this computer, with the generated values.
    if (networkKeys.length > 0) {
      await recordGeneratedEntries(deps, "network", placement.privateKeys);
    }
    if (networkPsks.length > 0) {
      await recordGeneratedEntries(deps, "networkPresharedKeys", placement.presharedKeys);
    }
    await writePlan(deps, paths.files.plan, plan);
  }
  // What design read of the home's network this run, and SSH's sources, on this computer only.
  if (home !== undefined) await recordHomeDesign(paths, home.record);

  const planFile = toPosixRelative(paths.root, paths.files.plan);
  const onComputer = chosen.target.provider === "localhost";
  // Neither a Portainer host nor this computer is sized by OpsCrew: no memory line or headroom.
  const inPortainer = chosen.target.provider === "portainer" || onComputer;
  const ownsServer = chosen.target.provider === "own" || inPortainer || kubernetes !== undefined;
  // With extra servers, the price is the total of every server.
  const total = servers.length > 0 ? plan.cost : chosen.cost;
  const unpriced = ownsServer && total.monthly.amount === 0;
  const cost = formatMoney(total.monthly);
  // Nothing needs no conversion (a free server-less site).
  const inBudget =
    total.monthly.currency === budget.currency || total.monthly.amount === 0
      ? ""
      : ` (about ${formatMoney(convertMoney(total.monthly, budget.currency))})`;
  const price =
    hosting !== undefined
      ? "no price (you already pay for this account)"
      : onComputer
        ? "no server cost (it runs in this computer's Docker)"
        : kubernetes !== undefined
          ? "no server cost (you already run this Kubernetes cluster)"
          : inPortainer
            ? "no server cost (you already run this Portainer)"
            : shares !== undefined
              ? `no server cost (the server is "${shares.first.app.name}"'s)`
              : unpriced
                ? `no server cost (you already pay for ${servers.length > 0 ? "these servers" : "this server"})`
                : `${cost}/month${servers.length > 0 ? ` for its ${servers.length + 1} servers` : ""}${inBudget}`;
  reporter.success(
    say(
      `${plan === whole ? `${planFile} is up to date` : `Wrote ${planFile}`}: ${chosen.title}, ${price}${mail === undefined ? `, ${plural(codeChanges.length, "code change")} to make` : ""}.`,
    ),
  );
  // A server-less site and a hosting account have no server: no image builder or strategy,
  // memory, migrations in a container, image signing or proxy of their own; a server-less site's
  // secrets get warnings of their own (FR-1605).
  const mailText = mailServerLines(plan);
  const buildLines = (
    mail !== undefined
      ? mailText.lines
      : hosting !== undefined
        ? [hostingDeployLine(hosting.target.panel)]
        : serverless === undefined
          ? buildStatusLines(plan, fresh.deploy)
          : [serverlessDeployLine(serverless.provider)]
  ).map(say);
  const supplyLines = noServer && kubernetes === undefined ? [] : supplyChainLines(plan);
  for (const line of buildLines) reporter.info(line);
  for (const warning of mailText.warnings) warn(warning);
  if (serverless !== undefined) for (const warning of serverlessSecretWarnings(plan)) warn(warning);
  // The components, with each one's memory on the chosen server (SC-1308); with extra servers,
  // each server's memory follows it in the placement's lines.
  const serverMb = chosen.target.memoryGb * 1024;
  // A preview environment plans no bucket at a provider (`previewPlan`): this line says so in
  // place of the bucket's own.
  const bucketLine = previews === undefined ? undefined : previewStorageLine(fresh, name);
  const componentLines = [
    // Copied from a source, the components are its plan's, not those designed from the code here.
    ...(source !== undefined
      ? withAddedVariables([copiedComponentsLine(plan, source.name)], [], added)
      : [
          ...withAddedVariables(
            preview.lines.filter(
              (line) =>
                !off.some((name) => line.startsWith(`Cron job ${name} (`)) &&
                !(bucketLine !== undefined && line === preview.bucketLine) &&
                !(
                  droppedAbsolute.dropped.includes("sqlite") &&
                  (line.startsWith("The app keeps its SQLite database") ||
                    /^Your Dockerfile also names .+ for SQLite,/.test(line))
                ) &&
                !(
                  droppedAbsolute.dropped.includes("files") &&
                  (line.startsWith("The app keeps the files it writes in ") ||
                    /^Your Dockerfile also names .+ as a data folder,/.test(line))
                ) &&
                !(
                  droppedAbsolute.dropped.includes("volumes") &&
                  /^The app keeps (?:the persistent volume|persistent volumes) /.test(line)
                ),
            ),
            preview.keptChanges ?? [],
            added,
          ),
          ...droppedAbsolute.lines,
          ...(bucketLine !== undefined ? [bucketLine] : []),
          ...(off.length > 0 ? [routeJobsOffText(off, plan)] : []),
        ]),
    ...(inPortainer || noServer || servers.length > 0
      ? []
      : [
          cap === undefined
            ? memoryText(
                plan,
                serverMb,
                edgeMb,
                ownsServer ? undefined : chosen.cost.monthly,
                undefined,
                [
                  // The other apps on the server this app shares: the memory left after them all.
                  ...(shares === undefined
                    ? []
                    : quotedApps(
                        (ownServer?.apps ?? []).filter((app) => app.name !== plan.app.name),
                      )),
                  ...(sharedPreviews === undefined ? [] : [sharedPreviews]),
                ],
              )
            : previewMemoryText(plan, cap, serverMb, edgeMb, previewHost),
        ]),
    ...(cap === undefined || plan.target.provider !== "portainer"
      ? []
      : [previewNeedsText(plan, cap)]),
  ].map(say);
  for (const line of componentLines) reporter.info(line);
  const snapshotLines = [
    ...[droppedOffsiteLine(plan, previous), scheduleStopNote(plan, previous)].filter(
      (line) => line !== undefined,
    ),
    ...snapshotDesignLines(plan, await commandFlags(paths.root, name, paths.app)),
  ].map(say);
  for (const line of snapshotLines) reporter.info(line);
  const bindMountWarning = portainerSwarmBindMountWarning(plan);
  for (const warning of [
    ...swarmEncryptionWarnings(plan),
    ...swarmCopiesWarnings(plan),
    ...swarmCompanionTmpfsWarnings(plan),
    ...swarmCloudflareAccessWarnings(plan),
    ...swarmPublicPortNotes(plan),
    ...(bindMountWarning === undefined ? [] : [bindMountWarning]),
  ]) {
    warn(warning);
  }
  // Each server, the total, each hop's delay, what has no login and a move's window.
  const placementLines = placement.lines.map(say);
  for (const line of placementLines) reporter.info(line);
  for (const warning of placement.warnings) warn(warning);
  // A server at home: the address found, the router's lines, the terms and the updater's token.
  const homeLines = (home?.lines ?? []).map(say);
  for (const line of homeLines) reporter.info(line);
  // A website next to an app with public ports: why it is served with DNS only (feature 108).
  const there = shares?.there;
  // And whether the firewall of the server it shares fits how it is served, with the first app's step.
  const siteServed = siteServing(plan);
  const web =
    shares === undefined || siteServed === undefined
      ? undefined
      : await webPortsBeside(deps, siteServed, shares.first);
  const sharedSiteLines = [
    ...(there?.why === "ports" && servesWeb(plan)
      ? [`This site is served with DNS only: ${besidePortsText(there.app)}.`]
      : []),
    ...(web?.notice === undefined
      ? []
      : [`${web.notice.message} Once this app is provisioned, ${lowerFirst(web.notice.reported)}`]),
    ...beside.lines,
  ].map(say);
  for (const line of sharedSiteLines) reporter.info(line);
  const headroom = memoryHeadroom(serverMb, onAppMb + (sharedPreviews?.memoryMb ?? 0), edgeMb);
  if (!ownsServer && !noServer && mail === undefined && headroom.low) {
    warn(lowHeadroomText(chosen.target.serverType, headroom.free));
  }
  const migrations =
    (noServer && kubernetes === undefined) || mail !== undefined
      ? undefined
      : releaseCommandNote(plan, facts, await appFlag(paths.root, paths.app));
  if (migrations?.warning) warn(migrations.text);
  else if (migrations !== undefined) reporter.info(say(migrations.text));
  for (const line of supplyLines) reporter.info(line);
  for (const warning of gitHubOnlySettingWarnings(plan)) warn(warning);
  // vercel.json's routing rules become the app's additions for the server's proxy (FR-1446).
  const additions =
    (noServer && kubernetes === undefined) || noWeb !== undefined
      ? { lines: [], warnings: [] }
      : await vercelAdditions(paths.root, plan, facts);
  const additionLines = additions.lines.map(say);
  for (const line of additionLines) reporter.info(line);
  for (const warning of additions.warnings) warn(warning);
  // The scheduled check: its interval and Actions minutes against the repository's plan.
  const repoCheckSettings = await repositoryCheckSettings(paths, plan);
  const checkRepo: CheckRepositoryFacts =
    plan.observability?.check?.enabled === true ||
    plan.dataEncryption !== undefined ||
    decryptedFilesOf(plan).length > 0
      ? {
          // As the clone knows it, when GitHub isn't asked or doesn't answer.
          defaultBranch: facts.git.defaultBranch,
          ...(await readCheckRepository(deps, facts.git, options.github)),
        }
      : {};
  // The scheduled check reads an app's health path, which a mail server has none of.
  const check =
    mail === undefined
      ? checkDesignText(plan, repoCheckSettings, checkRepo)
      : { lines: [], warnings: [] };
  const checkLines = check.lines.map(say);
  for (const line of checkLines) reporter.info(line);
  for (const warning of check.warnings) warn(warning);
  // Encryption at rest (feature 081, FR-8106): container summary and the shared locked sentence.
  const cryptVolumeLine =
    plan.dataEncryption?.backing === "volume"
      ? plan.cost.breakdown.find((item) => item.item.startsWith("Encrypted data volume ("))
      : undefined;
  const cryptLines = dataEncryptionSummaryLines(plan, {
    checkSettings: repoCheckSettings,
    ...(checkRepo.public === undefined ? {} : { isPublic: checkRepo.public }),
    ...(cryptVolumeLine === undefined ? {} : { volumeMonthly: cryptVolumeLine.monthly }),
  }).map(say);
  for (const line of cryptLines) reporter.info(line);
  // The repository's encrypted files (features 116 and 127, FR-11611, FR-12701, FR-12708): what
  // stays off the Git host, what OpsCrew still keeps there, and where the app reads its files.
  const encryptedEnv = encryptedEnvSummary(plan, {
    encrypted: await readEncryptedEnvFile(deps, plan),
    appFiles: readAppFiles(deps, plan),
    ...(checkRepo.public === undefined ? {} : { isPublic: checkRepo.public }),
  });
  const encryptedEnvLines = [...encryptedEnv.lines, ...serverSecretsSummary(plan)].map(say);
  for (const line of encryptedEnvLines) reporter.info(line);
  for (const warning of encryptedEnv.warnings) warn(warning);
  // Constitution v1.14.0 / ADR 0043 D7: surface who on the server can exceed game-agent bounds
  // in the design summary whenever gameServer.agent is enabled, and state bare-metal LinuxGSM
  // runtime details when runtime is "linuxgsm" (feature 082).
  const lgsm = linuxGsmOf(plan);
  // Feature 094 (FR-9435): a native game sharing its server names the other apps there, its ports
  // and offset, its memory and disk, and the reach across games.
  const sharedGameLines = sharedGameSummary(
    plan,
    (ownServer?.apps ?? []).map((app) => app.name).filter((app) => app !== plan.app.name),
  );
  const dockerToNativeSwitch =
    previous !== undefined &&
    hasDeployment(previous) &&
    previous.gameServer?.runtime !== "linuxgsm" &&
    lgsm !== undefined;
  const steamLoginLine = steamLoginDesignLine(
    plan,
    await commandFlags(paths.root, name, paths.app),
  );
  const linuxGsmLines =
    lgsm === undefined
      ? []
      : [
          say(
            `Bare-metal LinuxGSM runtime: ${lgsm.serverScript} (systemd unit opscrew-gamesrv-${plan.app.name}.service, dedicated unprivileged user; no Docker container for the game).`,
          ),
          ...(dockerToNativeSwitch ? [say(dockerToNativeDesignNote(flags))] : []),
          ...(steamLoginLine === undefined ? [] : [say(steamLoginLine)]),
          ...(lgsm.startScript === undefined
            ? []
            : [
                say(
                  `Before each start of the game, its server runs ${lgsm.startScript.path} from this repository as the game's own user. \`opscrew provision\` shows the script's SHA-256 for your approval, and the server runs no other version of it.`,
                ),
              ]),
          // Issue #423: each supporting service on the game host itself is published on 127.0.0.1
          // only so the native game under systemd has a stable loopback address to reach it.
          ...nativeLocalServices(plan).map(({ service, address, port }) =>
            say(
              `Service ${service} runs on the game server: the game reaches it at ${address}:${port} (loopback only). The game and any mod or plugin it loads connect there with the login in /srv/apps/${plan.app.name}/app.env on the game server.`,
            ),
          ),
          // Feature 093 (FR-9340): each service on another server, where the game reaches it and
          // with which login. Names and addresses only.
          ...nativeRemoteServices(plan).map(({ service, server, address, port }) =>
            say(
              `Service ${service} runs on server ${server}: the game reaches it at ${address}:${port} over the private network. The game and any mod or plugin it loads connect there with the login in /srv/apps/${plan.app.name}/app.env on the game server.`,
            ),
          ),
          ...sharedGameLines.lines.map(say),
        ];
  for (const line of linuxGsmLines) reporter.info(line);
  // Feature 120: who may open each admin page.
  const adminLines = adminPageLines(plan, flags).map(say);
  for (const line of adminLines) reporter.info(line);
  const gameAgentLines = [
    ...(gameServerAgentOf(plan) === undefined ? [] : [say(gameServerBoundsDisclosure(plan))]),
    ...sharedGameLines.warnings.map(say),
  ];
  for (const line of gameAgentLines) warn(line);
  // A game in Docker that LinuxGSM would start with a public password.
  for (const note of await dockerFirstPasswordNotes(deps, plan)) warn(say(note));
  // Feature 089: a line of its own for the typed config grants, each file with the fields owners
  // may change (spec FR-8940). None without them.
  const typedConfigLine = gameAgentTypedConfigLine(plan);
  if (typedConfigLine !== undefined) reporter.info(say(typedConfigLine));
  // Feature 091: a line of its own for the controls and RCON (spec FR-9180), the approval note's.
  // None without them.
  const controlsLine = gameAgentControlsLine(plan);
  if (controlsLine !== undefined) reporter.info(say(controlsLine));
  // The user's cluster: the file that creates OpsCrew's login there, its limits, who builds the
  // image and how visitors arrive.
  const clusterLines: string[] = [];
  if (kubernetes !== undefined) {
    const { file, disclosures } = await writeKubernetesBootstrapRbac(deps, plan);
    const steps = [
      KUBERNETES_IMAGE_NOTE,
      ...(noWeb === undefined ? [kubernetesDnsNote(kubernetes.target, requirements)] : []),
      `Wrote ${file.path}, which creates the login OpsCrew deploys with. Apply it once with your administrator login, \`kubectl apply -f ${file.path}\`, unless you already did.`,
    ].map(say);
    for (const line of steps) reporter.info(line);
    clusterLines.push(...disclosures, ...steps);
  }
  const otherEnvironments = (await environmentsOf(paths.root, paths.app)).filter(
    (env) => env !== name,
  );
  reporter.info(
    dockerToNativeSwitch
      ? `Next: run \`opscrew game migrate${flags}\` to move the game from Docker to bare-metal LinuxGSM.`
      : mail !== undefined
        ? `Next: run \`opscrew provision${flags}\`. There is no code to prepare.`
        : name === "prod" || otherEnvironments.length === 0
          ? "Next: run `opscrew adapt` to prepare the code in a pull request."
          : prodPlan !== undefined
            ? `Next: run \`opscrew provision --env ${name}\`. The code is prod's, which \`opscrew adapt\` prepares.`
            : `Next: run \`opscrew provision --env ${name}\`. The code is shared across environments, which \`opscrew adapt\` prepares.`,
  );
  await deps.state.markPhase(
    "design",
    "ok",
    say(
      hosting !== undefined
        ? `${chosen.id}, no price`
        : unpriced
          ? `${chosen.id}, no server cost`
          : `${chosen.id}, ${cost}/month (${priceLabel(total)})`,
    ),
  );
  return {
    options: designOptions,
    chosen,
    keptRecorded,
    plan,
    priceSource,
    warnings,
    lines: [
      ...declaredLines,
      ...previewLines,
      ...buildLines,
      ...componentLines,
      ...snapshotLines,
      ...placementLines,
      ...homeLines,
      ...sharedSiteLines,
      ...supplyLines,
      ...additionLines,
      ...checkLines,
      ...cryptLines,
      ...encryptedEnvLines,
      ...linuxGsmLines,
      ...adminLines,
      ...gameAgentLines,
      ...clusterLines,
    ],
  };
}

/**
 * True when two plans differ only in when they were written and when their price was read
 * (SC-1307): a design with nothing changed then leaves plan.yaml as it is.
 */
function samePlan(a: DeployPlan, b: DeployPlan): boolean {
  const undated = (plan: DeployPlan) => ({
    ...plan,
    updatedAt: "",
    cost: { ...plan.cost, asOf: "" },
  });
  return canonicalJson(undated(a)) === canonicalJson(undated(b));
}

/**
 * Applies `opscrew env add prod`'s non-default environment settings (such as promoting `prod` from
 * `staging`, a custom runner, or a custom branch) to `prod`'s plan without setting
 * `environment.name` (which must remain absent on `opscrew/plan.yaml`).
 */
function prodEnvironmentSettings(
  plan: DeployPlan,
  options: Pick<RunDesignOptions, "environment" | "branch">,
  baseApp?: string | undefined,
): DeployPlan {
  const renamed =
    baseApp === undefined || baseApp === plan.app.name
      ? plan
      : {
          ...plan,
          app: { ...plan.app, name: baseApp },
          ...(plan.target.provider === "cloudflare-workers"
            ? { target: { ...plan.target, worker: baseApp } }
            : {}),
        };
  const next =
    options.branch === undefined
      ? renamed
      : { ...renamed, cicd: { ...renamed.cicd, branch: options.branch } };
  const env = options.environment;
  if (env === undefined) return next;
  const hasSettings =
    env.deploySource?.from === "promote" ||
    (env.runner !== undefined && env.runner !== "github") ||
    env.runnerHost !== undefined ||
    env.build !== undefined ||
    env.previews !== undefined;
  if (!hasSettings) return next;
  return {
    ...next,
    environment: EnvironmentSchema.parse(env),
  };
}

/**
 * The fresh plan `plan` named for the environment `name`: the app name `<app>-<env>` (taking the
 * base app name from `baseApp` when another environment exists, else `plan.app.name`), its own
 * workflow and infrastructure root (plan-schema's `workflowPathFor` and `infraDirFor`, with a
 * further app's key), and its `environment` block (with the deploy source and runner
 * `opscrew env add` chose, defaulting to `{ from: "main" }`) and branch (`--branch`). On
 * Cloudflare's hosting its Worker is named like its app. Its git platform is `platform`'s (prod's
 * plan, {@link gitPlatformOf}), whose workflow path it takes. It starts with prod's `cicd.skipPaths`.
 * An earlier plan's root, block, branch and platform are kept over these (`keepPlanSettings`).
 */
function environmentNames(
  plan: DeployPlan,
  baseApp: string | undefined,
  name: string,
  options: Pick<RunDesignOptions, "environment" | "branch">,
  platform: DeployPlan | undefined,
): DeployPlan {
  const app = `${baseApp ?? plan.app.name}-${name}`;
  const github = onGitHub((platform ?? plan).cicd);
  const cicd = {
    ...plan.cicd,
    ...(platform === undefined ? {} : gitPlatformOf(platform)),
    ...(platform?.cicd.skipPaths === undefined ? {} : { skipPaths: platform.cicd.skipPaths }),
    // Images are signed and deploys tagged only on GitHub.
    ...(github ? {} : { deployTags: { enabled: false, release: false } }),
  };
  return {
    ...plan,
    ...(github ? {} : { supplyChain: { ...plan.supplyChain, sign: false } }),
    environment: EnvironmentSchema.parse({
      ...(options.environment ?? { deploySource: { from: "main" } }),
      name,
    }),
    app: { ...plan.app, name: app },
    ...(plan.target.provider === "cloudflare-workers"
      ? { target: { ...plan.target, worker: app } }
      : {}),
    infra: { ...plan.infra, dir: infraDirFor(plan.app.key, name) },
    cicd: {
      ...cicd,
      workflowPath: workflowPathFor(plan.app.key, name, cicd.provider),
      ...(options.branch !== undefined ? { branch: options.branch } : {}),
    },
  };
}

/**
 * The Git host of the plan design makes for `inputs` ({@link designGitHost}), from origin, once
 * something there runs its pipeline ({@link requireRootPipeline}) and it can be promoted when it
 * is to be ({@link requirePromotes}); each is a warning in a preview.
 */
async function gitHostFor(
  deps: PhaseDeps,
  { requirements, declared }: Pick<DesignInputs, "requirements" | "declared">,
  input: Pick<
    Parameters<typeof designGitHost>[0],
    "previous" | "prod" | "set" | "preview" | "adding"
  > & { environment?: RunDesignOptions["environment"] },
): Promise<DesignedGitHost> {
  const { paths } = deps;
  // Another environment's plan that can't be read is a later step's to say, not this hint's.
  const flags = await commandFlags(paths.root, paths.environment, paths.app).catch(() => "");
  const unnamed = paths.environment !== "prod" && !flags.includes(" --env ");
  const gitHost = designGitHost({
    ...input,
    origin: await readOrigin(deps),
    env: deps.env,
    requirements,
    mail: declared?.mailServer !== undefined,
    targetName: providerName(requirements.provider),
    flags: unnamed ? `${flags} --env ${paths.environment}` : flags,
  });
  const { previous } = input;
  const { provider } = gitHost;
  const warnings = [...gitHost.warnings];
  const check = async (said: Promise<string | undefined>) => {
    try {
      const warning = await said;
      if (warning !== undefined) warnings.push(warning);
    } catch (error) {
      if (input.preview !== true || !(error instanceof OpsCrewError)) throw error;
      warnings.push(`${error.message} ${error.hint}`);
    }
  };
  if (previous !== undefined) {
    // A plan that moves to this host now has nothing deployed from it.
    const deployment = previous.cicd.provider === provider ? previous.deployment : {};
    const cicd = { ...previous.cicd, provider };
    const environment = input.environment ?? previous.environment;
    await check(
      requirePromotes(
        paths,
        { ...previous, cicd, deployment, environment } as DeployPlan,
        "Nothing was written.",
      ),
    );
  }
  const deployed = previous?.cicd.provider === provider && hasDeployment(previous);
  await check(requireRootPipeline(paths, { provider, deployed }, "Nothing was written."));
  return { ...gitHost, warnings };
}

/**
 * Stops `opscrew env add` before it writes anything when the repository's Git host can't have the
 * new environment, or needs a value only the user knows (#594): what design would refuse later,
 * with `command` as the command to run again. `like` is a plan of the same app.
 */
export async function requireEnvironmentsGitHost(
  deps: PhaseDeps,
  input: {
    requirements: Requirements;
    like: DeployPlan;
    environment: Omit<NonNullable<DeployPlan["environment"]>, "name">;
    /** The user's own server is served through a Cloudflare Tunnel. */
    tunnel?: boolean;
    /** `--set <field>=<value>`: the plan's `cicd` fields, as `opscrew design` takes them. */
    setFlags?: readonly string[] | undefined;
    command: string;
  },
): Promise<void> {
  const { paths } = deps;
  const { requirements, like, command } = input;
  const { settings, rest } = cicdSetFlags(input.setFlags);
  if (rest !== undefined && rest.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--set ${rest[0]} is not a setting a new environment takes. Nothing was written.`,
      { hint: "Set it with `opscrew design --set` once the environment is there." },
    );
  }
  const decide = async (preview: boolean) =>
    gitHostFor(
      deps,
      { requirements, declared: undefined },
      {
        previous: undefined,
        prod: paths.environment === "prod" ? undefined : await prodPlanOf(deps),
        set: settings,
        adding: command,
        preview,
      },
    );
  const { fields, imagesOn } = await decide(true);
  const { deploySource } = input.environment;
  const source =
    deploySource.from === "promote" ? await sharedPartsSource(paths, input) : undefined;
  if (requirements.provider === "localhost") {
    const elsewhere =
      source !== undefined && !onGitHub(source.plan.cicd)
        ? gitPlatformByCicdProvider(source.plan.cicd.provider).displayName
        : imagesOn;
    const runsAnothers = source !== undefined || input.environment.runner === "local";
    if (elsewhere !== undefined && runsAnothers) throw noImageHere(elsewhere);
    return;
  }
  const onHost = fields !== undefined && !onGitHub(fields) ? fields : undefined;
  const name = paths.environment === "prod" ? undefined : paths.environment;
  const environment = { ...input.environment, ...(name === undefined ? {} : { name }) };
  const answers = { environment, tunnel: input.tunnel === true, command };
  // What the host can't have at all comes before a value it needs.
  if (onHost !== undefined) {
    requireHostTakes(like, onHost, { ...answers, registry: false });
    const why =
      deploySource.from === "promote"
        ? promotesNothing(onHost.provider, paths.environment, deploySource.source)
        : undefined;
    if (why !== undefined) {
      throw new OpsCrewError("INVALID_INPUT", `${why} Nothing was written.`, {
        hint: `Give it a branch of its own, which deploys it on each push: run \`${command}\` again with \`--from main --branch <branch>\`.`,
      });
    }
  }
  await decide(false);
  if (onHost !== undefined) {
    requireHostTakes(like, onHost, { ...answers, registry: true });
    if (environment.previews === undefined && resolveEncryptDataChoice({ requirements })) {
      const { displayName } = gitPlatformByCicdProvider(onHost.provider);
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Encryption at rest (dataEncryption) requires GitHub Actions, and this repository is on ${displayName}. Nothing was written.`,
        {
          hint: `Set \`encryptData: false\` in ${toPosixRelative(paths.root, paths.files.shared.requirementsBase)}, whose answers the new environment takes, then run \`${command}\` again.`,
        },
      );
    }
  }
  if (source !== undefined) {
    const provider = fields?.provider ?? DEFAULT_CICD_PROVIDER;
    await requireSourceOnHost(paths, source, provider, "Nothing was written.");
  }
}

/**
 * What `sharedPartsSource` is asked about an environment that has no plan yet: its new block
 * (`opscrew env add`), and on this computer the image pulled from GitHub Container Registry
 * (`target.image: registry`), so a new localhost environment's components start from the plan of
 * the environment whose image it runs, as its later designs do.
 */
function newPlanBasis(
  requirements: Requirements,
  environment: RunDesignOptions["environment"],
): Parameters<typeof sharedPartsSource>[1] {
  return {
    ...(environment !== undefined ? { environment } : {}),
    ...(requirements.provider === "localhost"
      ? { target: { provider: "localhost", image: "registry" } }
      : {}),
  };
}

/**
 * The environment the shared parts come from (`sharedPartsSource`), with its services not placed
 * on its servers: each environment places its services on servers of its own (`services[].server`
 * from its own plan.yaml), and has its own number of web copies on a Docker Swarm (`app.replicas`).
 */
async function unplacedSource(
  paths: Parameters<typeof sharedPartsSource>[0],
  plan: Parameters<typeof sharedPartsSource>[1],
): Promise<SharedPartsSource | undefined> {
  const source = await sharedPartsSource(paths, plan);
  if (source === undefined) return undefined;
  const services = source.plan.services.map(({ server: _server, ...service }) => service);
  const { servers: _appServers, replicas: _replicas, ...app } = source.plan.app;
  const workers = source.plan.processes.workers.map(
    ({ servers: _workerServers, ...worker }) => worker,
  );
  const { scaling: _scaling, tuning: _tuning, ...rest } = source.plan;
  return {
    ...source,
    plan: { ...rest, app, processes: { ...source.plan.processes, workers }, services },
  };
}

/**
 * `planned` with what `withSharedParts` copies from `source`: its processes, its services and the
 * `kept` ones, and its SQLite and kept folders (the rest of `storage` stays the planned one).
 */
function sourceComponents(
  planned: Components,
  source: DeployPlan,
  kept: readonly PlanService[],
): Components {
  const { storage: _storage, ...rest } = planned;
  const storage = sharedStorage(planned.storage, source);
  return {
    ...rest,
    processes: source.processes,
    services: [...source.services, ...kept],
    ...(Object.keys(storage).length === 0 ? {} : { storage }),
  };
}

/**
 * The plan of the environment `paths` belong to, validated: `plan`, with the shared parts of its
 * `source` and the services it keeps (`withSharedParts`) when it is promoted.
 * @throws OpsCrewError `INVALID_INPUT` when the result is no valid plan (for example a runner its
 * target does not take), naming the field.
 */
function environmentPlan(
  plan: DeployPlan,
  source: SharedPartsSource | undefined,
  keep: readonly PlanService[],
  paths: PhaseDeps["paths"],
): DeployPlan {
  const name = paths.environment;
  const parsed = DeployPlanSchema.safeParse(
    source === undefined ? plan : withSharedParts(plan, source.plan, keep),
  );
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew cannot design the ${name} environment: ${issue?.path.join(".") || "plan"} ${issue?.message ?? "is not valid"}. ${toPosixRelative(paths.root, paths.files.plan)} was not changed.`,
    {
      hint: `Fix the field shown above in ${toPosixRelative(paths.root, paths.files.plan)}, or change the environment's answers in ${toPosixRelative(paths.root, paths.files.requirements)}, then run \`opscrew design --env ${name}\` again.`,
    },
  );
}

/**
 * The services a promoted environment's earlier plan has and its source's plan no longer has
 * (FR-1539). They are kept while the environment does not run the source's image yet, since the
 * image it runs may still use them: GHCR's labels of the images each runs (`opscrew-<env>`, as
 * `opscrew promote` reads the source's) differ, or cannot be read (no token, no GitHub remote, a
 * refusal or a network error), or a server doesn't run the labelled one, as after its crash-loop
 * rollback (#557). Once both run the same labelled image none is kept, so the plan no longer
 * has them and provision asks before their data is deleted. Says which, and why.
 */
async function servicesToKeep(
  deps: PhaseDeps,
  previous: DeployPlan,
  source: SharedPartsSource,
  options: Pick<RunDesignOptions, "registry" | "remote">,
  warn: (text: string) => void,
): Promise<PlanService[]> {
  const theirs = new Set(source.plan.services.map((service) => service.name));
  const dropped = previous.services.filter((service) => !theirs.has(service.name));
  if (dropped.length === 0) return [];
  const name = deps.paths.environment;
  const from = source.name;
  const one = dropped.length === 1;
  const services = `the ${one ? "service" : "services"} ${listText(dropped.map((s) => s.name))}`;
  const it = one ? "it" : "them";
  let why = `${name} does not run ${from}'s image yet`;
  try {
    const ghcr = options.registry ?? (await githubRegistry(deps));
    const own = await ghcr.taggedDigest(`opscrew-${name}`);
    /** Why `environment`'s server may run another image than its label's, `label`, if so. */
    const differs = async (environment: string, label: string) => {
      // The plans here are without their scaling, which says whether a controller may go back.
      const paths = environmentPaths(deps.paths, environment);
      const plan = await readArtifact("plan", paths.files.plan);
      const release = await runningRelease(
        { ...deps, paths },
        plan,
        options.remote === undefined ? {} : { remote: options.remote },
        { label, repository: ghcr.image },
      );
      if (release.state === "labelled") return undefined;
      const text = releaseText(environment, label, release);
      return "digest" in release
        ? text
        : `OpsCrew cannot tell whether ${name} runs ${from}'s image yet (${text})`;
    };
    const same = own !== undefined && own === (await ghcr.taggedDigest(`opscrew-${from}`));
    // An older image, on either, may still use what the plan at the label's image dropped, also
    // when both went back to the same one.
    const other = same ? ((await differs(name, own)) ?? (await differs(from, own))) : undefined;
    if (other !== undefined) why = other;
    else if (same) {
      deps.reporter.info(
        deps.redactor.redact(
          `The ${name} environment runs ${from}'s image now, so its plan drops ${services}, as ${from}'s did. \`opscrew provision --env ${name}\` removes ${it}, asking as usual before any data is deleted.`,
        ),
      );
      return [];
    }
  } catch (error) {
    // Unknown is kept: design never removes a service it cannot tell is unused.
    why = `OpsCrew cannot tell whether ${name} runs ${from}'s image yet (${reasonOf(error)})`;
  }
  warn(
    `The ${name} environment keeps ${services}, which ${from}'s plan no longer has: ${why}, and the image it runs may still use ${it}. Once \`opscrew promote --to ${name}\` has deployed ${from}'s image, the next \`opscrew design --env ${name}\` removes ${it}.`,
  );
  return dropped;
}

/**
 * The one line design says of the components a plan copied from `source`'s plan, instead of those
 * designed from the code here: its enabled services, workers and cron jobs, and its SQLite and
 * kept folders.
 */
function copiedComponentsLine(plan: DeployPlan, source: string): string {
  const components = [
    ...plan.services
      .filter((service) => service.enabled)
      .map((service) => `${serviceSpec(service.kind).title} ${service.version} (${service.name})`),
    ...plan.processes.workers.filter((w) => w.enabled).map((worker) => `worker ${worker.name}`),
    ...plan.processes.cron.filter((job) => job.enabled).map((job) => `cron job ${job.name}`),
    ...(plan.storage?.sqlite === undefined ? [] : [`SQLite in ${plan.storage.sqlite.dir}/`]),
    ...(plan.storage?.files === undefined ? [] : [`the kept folder ${plan.storage.files.dir}/`]),
    ...(plan.storage?.volumes ?? []).map(
      (volume) =>
        `volume ${volume.name} (${volume.dir.startsWith("/") ? volume.dir : `${volume.dir}/`})`,
    ),
    ...(plan.companions ?? [])
      .filter((companion) => companion.enabled)
      .map((companion) => `companion ${companion.name}`),
  ];
  return `Components (copied from ${source}'s plan): ${components.length === 0 ? "none besides the app" : listText(components)}.`;
}

/**
 * True when an earlier provision may have left resources behind: a non-empty infrastructure state,
 * or for a Portainer target anything OpsCrew's record lists as created there (a stack apply that
 * failed half-way records what it made without an apply time in the plan).
 */
async function mayHaveResources(deps: PhaseDeps, previous: DeployPlan): Promise<boolean> {
  if (await hasState(deps.paths)) return true;
  if (previous.target.provider === "kubernetes") {
    return (await readKubernetesRecord(deps.paths)) !== undefined;
  }
  if (previous.target.provider !== "portainer") return false;
  const created = (await readPortainerConnection(deps.paths).catch(() => undefined))?.created;
  return (
    created !== undefined &&
    (created.stacks.length > 0 || created.registryId !== undefined || created.volumes.length > 0)
  );
}

/**
 * The provider of a deployment that may still have resources: not destroyed, and either an apply
 * recorded or, with `stateExists`, resources left behind ({@link mayHaveResources}: a first apply
 * that fails half-way records nothing in the plan but keeps what it created). `undefined` when
 * nothing can be live.
 */
function liveProvider(
  plan: Pick<DeployPlan, "target" | "deployment">,
  stateExists: boolean,
): DeployProvider | undefined {
  const { deployment } = plan;
  if (deployment.destroyedAt !== undefined) return undefined;
  const applied = deployment.lastApplyAt !== undefined || stateExists;
  if (!applied) return undefined;
  // A server OpsCrew created runs at the provider that created it (ADR 0029, D15).
  return plan.target.provider === "own"
    ? (plan.target.created?.provider ?? "own")
    : plan.target.provider;
}

/**
 * True when this computer knows where the previous plan's app runs: the server's address, or for
 * a Portainer target with a recorded apply OpsCrew's record of it (`.opscrew/server.json` →
 * `portainer`; without an apply the record alone does not mean the app is deployed).
 */
async function knowsDeployment(deps: PhaseDeps, previous: DeployPlan): Promise<boolean> {
  if (previous.target.provider === "portainer") {
    if (!hasDeployment(previous)) return false;
    return (await readPortainerConnection(deps.paths).catch(() => undefined)) !== undefined;
  }
  if (previous.target.provider === "kubernetes") {
    return (await readKubernetesRecord(deps.paths)) !== undefined;
  }
  return (await serverAddress(deps, previous)) !== undefined;
}

/** A provider's name in a sentence. */
function providerName(id: DeployProvider): string {
  if (id === "own") return "your own server";
  if (id === "portainer") return "your Portainer";
  if (id === "localhost") return "this computer";
  if (isServerlessProvider(id)) return serverlessName(id);
  if (id === "hosting") return "a hosting account";
  if (id === "kubernetes") return "your Kubernetes cluster";
  if (isManagedCloudProvider(id)) return MANAGED_CLOUD_NAMES[id].name;
  return providerProfile(id).displayName;
}

/** Refuses a target that cannot run an app without a web process (FR-6803). */
function refuseNoWebProvider(provider: DeployProvider, declaredPath?: string): OpsCrewError {
  const name = providerName(provider);
  const label = name.charAt(0).toUpperCase() + name.slice(1);
  return refuseNoWebTarget(label, declaredPath);
}

/**
 * Why the requested provider cannot replace the plan's (a live deployment moves only through
 * `opscrew retarget`), or `undefined` when the switch is allowed. `outcome` is the message's last
 * sentence: what happened (or will happen) to `opscrew/plan.yaml`. `hasServer` says whether
 * OpsCrew knows the deployed server's address (`serverAddress`; a move starts from it). A plan that
 * records an applied deployment is deployed even when this computer lacks the address (a fresh
 * clone): the move or the teardown then runs where the server was provisioned, never a second
 * `opscrew provision` here (it would create another server).
 */
function providerSwitchBlock(
  previous: DeployPlan,
  requirements: Requirements,
  stateExists: boolean,
  outcome: string,
  hasServer: boolean,
): { message: string; hint: string } | undefined {
  const current = liveProvider(previous, stateExists);
  const requested: DeployProvider = requirements.provider ?? DEFAULT_CLOUD_PROVIDER;
  if (current === undefined || requested === current) return undefined;
  const from = providerName(current);
  const to = providerName(requested);
  const deployed = hasServer || hasDeployment(previous);
  // `opscrew retarget` moves an app neither to nor from a server-less target.
  const serverless = isServerlessProvider(current)
    ? current
    : isServerlessProvider(requested)
      ? requested
      : undefined;
  const owned =
    current === "own" ||
    current === "portainer" ||
    current === "localhost" ||
    current === "hosting" ||
    current === "kubernetes" ||
    isServerlessProvider(current);
  const where = deployed
    ? `Your app is deployed ${current === "portainer" || current === "kubernetes" ? "in" : "on"} ${from}`
    : `An earlier apply may have created resources ${owned ? "for" : "at"} ${from}`;
  const retarget = `\`opscrew retarget --to ${requested}\``;
  const keep = `or keep ${from} by answering \`opscrew interview\` again.`;
  const portainer = current === "portainer" || requested === "portainer";
  const localhost = current === "localhost";
  const hosting = current === "hosting" || requested === "hosting";
  const kubernetes = current === "kubernetes" || requested === "kubernetes";
  const owns = current === "own" || requested === "own";
  // A server OpsCrew creates and sets up as the user's own (ADR 0029, D15).
  const created = [current, requested].find((id) => setsUpByHostPlan(id));
  let hint: string;
  if (
    portainer ||
    kubernetes ||
    localhost ||
    hosting ||
    serverless ||
    owns ||
    created !== undefined
  ) {
    // `opscrew retarget` does not move an app to or from a Portainer, a server the user owns, a
    // Kubernetes cluster, this computer, a server-less target or a hosting account.
    const what = portainer
      ? "your Portainer"
      : kubernetes
        ? "your Kubernetes cluster"
        : localhost
          ? "this computer"
          : hosting
            ? "a hosting account"
            : serverless !== undefined
              ? serverlessName(serverless)
              : !owns && created !== undefined
                ? providerName(created)
                : "a server you already own";
    const there = deployed && !hasServer ? " on the computer that provisioned it" : "";
    hint = `OpsCrew cannot move an app to or from ${what}. Run \`opscrew destroy\`${there} first and then \`opscrew design\`, ${keep}`;
  } else if (hasServer) {
    hint = `Run ${retarget} to move the deployment with its data, or \`opscrew destroy\` first and then \`opscrew design\`, ${keep}`;
  } else if (deployed) {
    hint = `OpsCrew does not know the server's address on this computer: on the computer that provisioned it (its .opscrew/ folder holds the address), run ${retarget} to move the deployment with its data, or \`opscrew destroy\` there first and then \`opscrew design\`, ${keep}`;
  } else {
    // A failed first apply here: a move starts from a deployed server, so it is finished first.
    hint = `Run \`opscrew provision\` to finish the deployment on ${from} and then ${retarget} to move it with its data, or \`opscrew destroy\` first and then \`opscrew design\`, ${keep}`;
  }
  return {
    message: `${where}, but opscrew/requirements.yaml now asks for ${to}. ${outcome}.`,
    hint,
  };
}

/**
 * Stops with `PHASE_PRECONDITION` before anything is written when the plan has a live deployment
 * (see {@link liveProvider}) and the requirements ask for another provider. A destroyed
 * or never-applied plan may switch.
 */
function requireSameProvider(
  previous: DeployPlan,
  requirements: Requirements,
  stateExists: boolean,
  hasServer: boolean,
): void {
  const block = providerSwitchBlock(
    previous,
    requirements,
    stateExists,
    "opscrew/plan.yaml was not changed",
    hasServer,
  );
  if (block !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", block.message, { hint: block.hint });
  }
}

/**
 * Stops before anything is written when plan.yaml places services on other servers (FR-1819) but
 * the app runs on a target that is not a server: a Portainer, this computer, Cloudflare's hosting
 * or GitHub Pages.
 */
function requirePlacementTarget(edits: PlacementEdits, requirements: Requirements): void {
  const provider: DeployProvider = requirements.provider ?? DEFAULT_CLOUD_PROVIDER;
  if (!hasPlacement(edits) || onOneServer(provider)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew/plan.yaml places services on other servers (servers, services[].server or network), but the app runs on ${providerName(provider)}, and placement and the private network apply to servers only. Nothing was written.`,
    {
      hint: "Remove servers, network and each services[].server from opscrew/plan.yaml, or choose a cloud server or your own server in `opscrew interview`, then run `opscrew design` again.",
    },
  );
}

/**
 * OpsCrew deploys one app per repository. When neither the requirements nor the facts name an app
 * folder, re-detects the repository (the saved facts may be stale) and stops with
 * `PHASE_PRECONDITION` when it has several deployable apps, instead of designing a plan from the
 * mixed facts of the repository root. When the requirements chose an app the analysis does not
 * describe, stops and says how to bring them back in line (a further app's folder is its
 * record's, so only analyze does that).
 */
async function requireChosenApp(
  paths: PhaseDeps["paths"],
  facts: ProjectFacts,
  requirements: Requirements,
): Promise<void> {
  const factsDir = normalizeAppDir(facts.appDir);
  if (requirements.appDir !== undefined) {
    const chosen = normalizeAppDir(requirements.appDir);
    if (chosen === factsDir) return;
    const described = factsDir === "." ? "the repository root" : factsDir;
    const app = await appFlag(paths.root, paths.app);
    const file = (path: string) => toPosixRelative(paths.root, path);
    const instead =
      factsDir === "." ? "" : `, or \`opscrew interview${app}\` to deploy ${factsDir} instead`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${file(paths.files.shared.requirementsBase)} chooses the app in ${chosen === "." ? "the repository root" : chosen}, but ${file(paths.files.architecture)} describes ${described}.`,
      {
        hint:
          paths.app === undefined
            ? `Run \`opscrew analyze${app}\` to describe the chosen app${instead}, then run \`opscrew design${app}\` again.`
            : `Run \`opscrew analyze${app}\` and \`opscrew interview${app}\`, which take the app's folder from opscrew/apps/${paths.app}/app.yaml, then run \`opscrew design${app}\` again.`,
      },
    );
  }
  if (factsDir !== ".") return;
  let detection: Awaited<ReturnType<typeof detectProjectDetails>>;
  try {
    detection = await detectProjectDetails(paths.root);
  } catch {
    return; // Analyze already reported detection problems; the saved facts are used as they are.
  }
  const candidates = detection.appCandidates;
  if (candidates.length <= 1) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This repository contains ${candidates.length} deployable apps: ${appCandidatesText(detection.facts, candidates)}. OpsCrew deploys one app, so choose which one before designing the deployment.`,
    {
      hint: `Run \`opscrew interview\` and pick the app, or \`opscrew analyze --dir ${candidates[0]}\`, then run \`opscrew design\` again.`,
    },
  );
}

/**
 * While the app's zone moves to another Cloudflare account (`cloudflareMove`), the new answers
 * keep the app's domain in that zone on Cloudflare: otherwise design stops before plan.yaml changes.
 */
function requireMovingZoneKept(fresh: DeployPlan, previous: DeployPlan): void {
  const zone = previous.cloudflareMove?.zone;
  if (zone === undefined) return;
  const domain = fresh.dns.zone ?? fresh.dns.domain ?? "";
  const inZone =
    fresh.dns.zone === undefined ? domain === zone || domain.endsWith(`.${zone}`) : domain === zone;
  if (fresh.dns.provider === "cloudflare" && inZone) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${zone} is moving to another Cloudflare account; change the app's domain after the move ends. plan.yaml was not changed.`,
    {
      hint: "Keep the domain in that zone when you run `opscrew interview`, or finish or abort the move with `opscrew cloudflare move --finish` or `--abort` first, then run `opscrew design` again.",
    },
  );
}

type GameAgent = NonNullable<NonNullable<DeployPlan["gameServer"]>["agent"]>;

/**
 * Bare-metal LinuxGSM requires a dedicated Linux server (cloud VPS or own server).
 * Refuses serverless, hosting, managed cloud, Portainer, and localhost targets before plan.yaml changes.
 */
function requireLinuxGsmTarget(game: DeclaredApp["game"], provider: DeployProvider): void {
  if (game?.runtime !== "linuxgsm") return;
  if (isCloudProvider(provider) || provider === "own") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Declared app sets game.runtime: "linuxgsm", which requires a dedicated Linux server (cloud VPS or own server), not "${provider}". plan.yaml was not changed.`,
    {
      hint: 'Choose a cloud VPS or own Linux server in `opscrew interview`, or switch game.runtime to "docker" in opscrew/declared.yaml.',
    },
  );
}

/** Explicit native bounds replace all prior grants. The shorthand removes the agent. */
function declaredGameAgent(
  agent: GameAgent | undefined,
  game: NonNullable<DeclaredApp["game"]>,
): GameAgent | undefined {
  if (game.agent !== undefined) {
    if (!("allowedActions" in game.agent)) return undefined;
    return { ...game.agent, console: game.agent.console === "rcon" ? "rcon" : "linuxgsm" };
  }
  if (agent === undefined || game.console === undefined) return agent;
  // An explicit console still replaces the previous console and its associated RCON settings.
  const { rcon: _rcon, ...rest } = agent;
  return {
    ...rest,
    console: game.console,
    ...(game.rcon === undefined ? {} : { rcon: game.rcon }),
  };
}

/**
 * `agent` as a native game's (089, FR-8967): console commands go through the game's tmux session,
 * so an agent kept from a Docker plan takes that console, and RCON stays only with a dialect, for
 * controls, without `rcon.commands`, which is for Docker (#666). `console: rcon` stays where it was
 * asked for natively (`rconAsked`, #600): in
 * `game.agent`, or in the native plan before. The plan's schema refuses anything else natively.
 */
function nativeGameAgent(agent: GameAgent | undefined, rconAsked: boolean): GameAgent | undefined {
  if (agent === undefined) return agent;
  if (agent.console === "linuxgsm" && agent.rcon?.commands === undefined) return agent;
  if (agent.console === "rcon" && rconAsked) return agent;
  const { rcon, ...rest } = agent;
  if (rcon?.dialect === undefined) return { ...rest, console: "linuxgsm" };
  const { commands: _commands, ...controls } = rcon;
  return { ...rest, console: "linuxgsm", rcon: controls };
}

/**
 * What design says when it takes `rcon.commands` out of the plan (#666), so console commands stop
 * bringing back the game's answer: a move to bare metal, or a declared console without it.
 */
function droppedRconCommands(
  previous: DeployPlan,
  gameServer: DeployPlan["gameServer"],
  file: string,
): string[] {
  const agent = gameServer?.agent;
  if (previous.gameServer?.agent?.rcon?.commands !== true || agent === undefined) return [];
  if (agent.rcon?.commands === true || agent.console !== "linuxgsm") return [];
  const why =
    gameServer?.runtime === "linuxgsm"
      ? "it works only in Docker"
      : `game.console in ${file} replaces the plan's console settings, and game.rcon there doesn't have it. To keep it, set game.rcon with commands: true`;
  return [
    `Left out gameServer.agent.rcon.commands, so console commands go through the game's tmux session again and no longer return the game's answer: ${why}.`,
  ];
}

/**
 * `agent` with a declared `game.writableConfigs` in place of its own list (#559). A non-empty list
 * allows `config-edit`, and without an enabled agent creates one that allows only `status` beside
 * it. An empty list takes `config-edit` away too, leaving `status`, which changes nothing, when it
 * was the only action (an agent needs one). Left out, `agent` stays as it is.
 */
function withDeclaredConfigs(
  agent: GameAgent | undefined,
  writableConfigs: NonNullable<DeclaredApp["game"]>["writableConfigs"],
): GameAgent | undefined {
  if (writableConfigs === undefined) return agent;
  if (writableConfigs.length === 0) {
    if (agent === undefined) return undefined;
    const { writableConfigs: _writableConfigs, ...rest } = agent;
    const allowed = agent.allowedActions.filter((action) => action !== "config-edit");
    return { ...rest, allowedActions: allowed.length === 0 ? ["status"] : allowed };
  }
  if (agent === undefined || !agent.enabled) {
    return GameServerAgentSchema.parse({
      enabled: true,
      console: "linuxgsm",
      allowedActions: ["status", "config-edit"],
      writableConfigs,
    });
  }
  return {
    ...agent,
    allowedActions: agent.allowedActions.includes("config-edit")
      ? agent.allowedActions
      : [...agent.allowedActions, "config-edit"],
    writableConfigs,
  };
}

/**
 * `agent` with a declared `game.buildMarkerPath` in `updateLimits.buildMarkerPath` (#635).
 * Only applies when `agent` is enabled and allows `game-update`, keeping every other bound of the
 * plan as it is. Left out, `agent` stays as it is; without an enabled `game-update` agent, nothing
 * is created or changed.
 */
function withDeclaredBuildMarker(
  agent: GameAgent | undefined,
  buildMarkerPath: NonNullable<DeclaredApp["game"]>["buildMarkerPath"],
): GameAgent | undefined {
  if (buildMarkerPath === undefined) return agent;
  if (
    agent === undefined ||
    !agent.enabled ||
    !agent.allowedActions.includes("game-update") ||
    agent.updateLimits === undefined
  ) {
    return agent;
  }
  return {
    ...agent,
    updateLimits: {
      ...agent.updateLimits,
      buildMarkerPath,
    },
  };
}

/**
 * One-line note when `game.buildMarkerPath` was declared but the plan has no enabled action agent
 * allowing `game-update` (#635).
 */
function unusedBuildMarkerLine(
  plan: DeployPlan,
  declared: DeclaredApp | undefined,
  planFile: string,
): string | undefined {
  if (declared?.game?.buildMarkerPath === undefined) return undefined;
  const agent = gameServerAgentOf(plan);
  if (agent === undefined) {
    return `game.buildMarkerPath from ${declaredFile(plan.app.key)} is not used: this plan has no enabled game-server action agent. Enable gameServer.agent with game-update in ${planFile} to use it.`;
  }
  if (!agent.allowedActions.includes("game-update")) {
    return `game.buildMarkerPath from ${declaredFile(plan.app.key)} is not used: the game-server action agent does not allow game-update. Allow game-update in gameServer.agent of ${planFile} to use it.`;
  }
  return undefined;
}

/**
 * Merges `declared.game` (runtime, linuxgsm, agent console/rcon, writableConfigs, buildMarkerPath) into `existing` `gameServer`,
 * keeping any active `migration` record. A native game's declared `ports` keep `existing`'s
 * `portOffset`, which is design's (feature 094), and a declared agent's query and RCON ports move
 * with it ({@link movedAgentPorts}), so the plan's ports stay where the previous plan put them
 * until design picks the offset again.
 * @throws OpsCrewError `INVALID_INPUT` when `game` sets both `rcon` and `agent.rcon`.
 */
function withDeclaredGameServer(
  existing: DeployPlan["gameServer"],
  game: NonNullable<DeclaredApp["game"]>,
  options: { rebase?: boolean } = {},
): DeployPlan["gameServer"] {
  if (
    game.rcon !== undefined &&
    game.agent !== undefined &&
    "allowedActions" in game.agent &&
    game.agent.rcon !== undefined
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Declared app sets both game.rcon and game.agent.rcon. The native agent takes RCON only from game.agent.rcon. plan.yaml was not changed.",
      {
        hint: "Keep game.agent.rcon and remove game.rcon from opscrew/declared.yaml, then run `opscrew design` again.",
      },
    );
  }
  const runtime = game.runtime ?? existing?.runtime;
  const existingRuntime: "docker" | "linuxgsm" | undefined =
    existing === undefined ? undefined : (existing.runtime ?? "docker");
  const inherited =
    options.rebase !== false && game.agent === undefined
      ? rebaseAgentForRuntimeSwitch(existing?.agent, existingRuntime, runtime, {
          skipBuildMarker: game.buildMarkerPath !== undefined,
        })
      : existing?.agent;
  if (runtime === "linuxgsm" && game.buildMarkerPath !== undefined) {
    const issue = nativeGameRootIssue(game.buildMarkerPath);
    if (issue !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Declared app's game.buildMarkerPath ${issue}. plan.yaml was not changed.`,
        {
          hint: "Fix game.buildMarkerPath in opscrew/declared.yaml and run `opscrew design` again.",
        },
      );
    }
  }
  if (
    options.rebase !== false &&
    runtime === "linuxgsm" &&
    game.buildMarkerPath === undefined &&
    game.agent === undefined &&
    inherited?.updateLimits?.buildMarkerPath !== undefined
  ) {
    const issue = nativeGameRootIssue(inherited.updateLimits.buildMarkerPath);
    if (issue !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `gameServer.agent.updateLimits.buildMarkerPath ${issue}. plan.yaml was not changed.`,
        {
          hint: "Fix gameServer.agent.updateLimits.buildMarkerPath in opscrew/plan.yaml (or set game.buildMarkerPath in opscrew/declared.yaml) and run `opscrew design` again.",
        },
      );
    }
  }
  const declared = withDeclaredBuildMarker(
    withDeclaredConfigs(declaredGameAgent(inherited, game), game.writableConfigs),
    game.buildMarkerPath,
  );
  // A declared console replaces the plan's: natively that is the game's tmux session.
  const rconAsked =
    game.agent !== undefined ||
    (existing?.runtime === "linuxgsm" &&
      game.console === undefined &&
      linuxGsmRconGame((game.linuxgsm ?? existing.linuxgsm)?.serverScript) !== undefined);
  const agent = runtime === "linuxgsm" ? nativeGameAgent(declared, rconAsked) : declared;
  const migration = existing?.migration;
  if (runtime === "linuxgsm") {
    const offset = existing?.linuxgsm?.portOffset;
    const linuxgsm =
      game.linuxgsm === undefined
        ? existing?.linuxgsm
        : game.linuxgsm.ports === undefined || offset === undefined
          ? game.linuxgsm
          : { ...game.linuxgsm, portOffset: offset };
    if (linuxgsm === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        'Declared app sets game.runtime: "linuxgsm" without a game.linuxgsm configuration (serverScript). plan.yaml was not changed.',
        { hint: "Add game.linuxgsm.serverScript in opscrew/declared.yaml." },
      );
    }
    const moved =
      agent === undefined || game.agent === undefined
        ? agent
        : movedAgentPorts(agent, linuxgsm.ports ?? [], 0, linuxgsm.portOffset ?? 0);
    return {
      runtime: "linuxgsm",
      linuxgsm,
      ...(moved === undefined ? {} : { agent: moved }),
      ...(migration === undefined ? {} : { migration }),
    };
  }
  if (existing === undefined) return undefined;
  return {
    ...(runtime === "docker" ? { runtime: "docker" } : {}),
    ...(agent === undefined ? {} : { agent }),
    ...(migration === undefined ? {} : { migration }),
  };
}

/** The game settings design plans: `declared`'s game over `existing` ones, else `existing`. */
function plannedGameServer(
  existing: DeployPlan["gameServer"],
  declared: DeclaredApp | undefined,
  options: { rebase?: boolean } = {},
): DeployPlan["gameServer"] {
  return declared?.game === undefined
    ? existing
    : withDeclaredGameServer(existing, declared.game, options);
}

/**
 * `agent` with its query and RCON ports where a native game's `portOffset` `to` puts them, from
 * where `from` did ({@link movedGamePort}): the query port among the game's `udp` ports.
 */
function movedAgentPorts(
  agent: GameAgent,
  ports: readonly LinuxGsmPort[],
  from: number,
  to: number,
): GameAgent {
  const { query, rcon } = agent;
  return {
    ...agent,
    ...(query === undefined
      ? {}
      : { query: { ...query, port: movedGamePort(query.port, ports, from, to, "udp") } }),
    ...(rcon === undefined
      ? {}
      : { rcon: { ...rcon, port: movedGamePort(rcon.port, ports, from, to) } }),
  };
}

/**
 * `plan`, a native game with `linuxgsm.ports`, with `portOffset` `offset` and its ports moved there
 * from where its plan's offset put them (spec FR-9413): `app.publicPorts`, `agent.query.port`,
 * `agent.rcon.port` and the game's own `adminPorts` (feature 120).
 */
function withPortOffset(plan: DeployPlan, offset: number): DeployPlan {
  const { gameServer } = plan;
  const linuxgsm = linuxGsmOf(plan);
  if (gameServer === undefined || linuxgsm?.ports === undefined) return plan;
  const { ports } = linuxgsm;
  const from = linuxgsm.portOffset ?? 0;
  const { publicPorts } = plan.app;
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      ...(publicPorts === undefined
        ? {}
        : {
            publicPorts: publicPorts.map((entry) => ({
              ...entry,
              port: movedGamePort(entry.port, ports, from, offset, entry.protocol),
            })),
          }),
    },
    ...(plan.adminPorts === undefined
      ? {}
      : {
          adminPorts: plan.adminPorts.map((page) =>
            isNativeGamePage(plan, page)
              ? { ...page, port: movedGamePort(page.port, ports, from, offset, "tcp") }
              : page,
          ),
        }),
    gameServer: {
      ...gameServer,
      linuxgsm: { ...linuxgsm, portOffset: offset },
      ...(gameServer.agent === undefined
        ? {}
        : { agent: movedAgentPorts(gameServer.agent, ports, from, offset) }),
    },
  });
}

/**
 * Stops a native game that shares a server without the settings design needs to fit it there and
 * move its ports apart from the other apps' (spec FR-9405, plan.md Q5): `linuxgsm.memoryMb`,
 * `diskGb` and `ports`, each one missing named. Any other plan passes.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is written.
 */
function requireSharedGameSettings(plan: DeployPlan, first: string): void {
  const linuxgsm = linuxGsmOf(plan);
  if (linuxgsm === undefined) return;
  const missing = (["memoryMb", "diskGb", "ports"] as const).filter(
    (field) => linuxgsm[field] === undefined,
  );
  if (missing.length === 0) return;
  const file = declaredFile(plan.app.key);
  const fields = listText(missing.map((field) => `game.linuxgsm.${field}`));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This game shares the server of "${first}", so OpsCrew counts its memory and disk beside the other apps' and moves its ports apart from theirs, and ${file} doesn't set ${fields}. plan.yaml was not changed.`,
    {
      hint: `Set ${fields} in ${file}, or give the game a server of its own, then run \`opscrew design\` again.`,
    },
  );
}

/**
 * Stops the design of an installed native game whose ports OpsCrew moved (`previous`'s
 * `portOffset` above 0) once its `linuxgsm.ports` are gone: without them the plan's public ports are
 * the game's own again, so the firewall would open those while the game keeps the moved ones, and
 * its players couldn't connect. Whether it is installed is read from the inspected server, else
 * from `previous`'s deployment. Any other plan passes.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is written.
 */
function requireInstalledPortsKept(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
  server: Pick<OwnServerDesignInput, "gameHost" | "shares"> | undefined,
  again: string,
): void {
  const before = previous === undefined ? undefined : linuxGsmOf(previous);
  const offset = before?.portOffset ?? 0;
  const after = linuxGsmOf(plan);
  if (previous === undefined || before?.ports === undefined || offset === 0) return;
  if (after === undefined || after.ports !== undefined) return;
  const inspected = server?.gameHost !== undefined || server?.shares !== undefined;
  if (!(inspected ? gameInstalledOn(server, plan.app.name) : hasDeployment(previous))) return;
  const file = declaredFile(plan.app.key);
  const ports = listText(
    before.ports.map((entry) => `${entry.default + offset}/${entry.protocol} (${entry.name})`),
  );
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This game's files on the server have its ports moved ${offset} up, ${ports}, but ${file} no longer lists game.linuxgsm.ports. Without the list, the firewall would open the game's own ports while the game keeps the moved ones, so its players couldn't connect.`,
    `Put game.linuxgsm.ports back in ${file} as it was, then run \`${again}\` again.`,
  );
}

/**
 * The native game `plan`, a second app on the server `shares` describes, with its `portOffset` and
 * its ports moved there (spec FR-9411 and FR-9413, `pickGamePortOffset` over `takenPorts`): the
 * offset it is installed with while its LinuxGSM home is on the server (the plan's, else the one
 * the server shows, `serverPortOffset`), else the smallest that frees every port of the game. Any
 * other plan is `plan` itself. The offset is chosen here only: it goes into the plan, under the
 * approvals' hash.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each holder when the game's ports aren't free,
 * before anything is written; its hint says to run `again` then.
 */
function withGamePortOffset(
  plan: DeployPlan,
  host: { facts: GameHostFacts; first?: DeployPlan },
  again: string,
): DeployPlan {
  const linuxgsm = linuxGsmOf(plan);
  if (linuxgsm?.ports === undefined) return plan;
  const { facts, first } = host;
  const self = plan.app.name;
  const game = (facts.linuxGsm ?? []).find((item) => item.app === self && item.home);
  const records = readableRecords(facts.apps);
  const taken = takenPorts(facts, first, records, self, plan);
  const picked = pickGamePortOffset(
    linuxgsm.ports,
    taken,
    game === undefined
      ? undefined
      : (linuxgsm.portOffset ?? serverPortOffset(plan, linuxgsm.ports, facts, game.unit, again)),
  );
  if ("refused" in picked) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      picked.refused,
      `Once the ports are free, run \`${again}\` again.`,
    );
  }
  return withPortOffset(plan, picked.offset);
}

/**
 * The offset the installed game `plan` runs with on its server while its plan has none
 * (`installedPortOffset`): 0 would move an installed game from the ports its players know. A game
 * whose service is gone (`unit` false: destroyed, its files kept) has no players to keep, so it
 * gets a new one (`undefined`).
 * @throws OpsCrewError `PHASE_PRECONDITION` saying what to do when the server doesn't show it,
 * before anything is written.
 */
function serverPortOffset(
  plan: DeployPlan,
  ports: readonly LinuxGsmPort[],
  facts: GameHostFacts,
  unit: boolean,
  again: string,
): number | undefined {
  const found = installedPortOffset(ports, facts, readableRecords(facts.apps), plan.app.name);
  if ("offset" in found) return found.offset;
  if (!unit) return undefined;
  const file = declaredFile(plan.app.key);
  const { unknown } = found;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This game is installed on the server, and opscrew/plan.yaml doesn't say which ports it runs on. ${
      unknown.length === 0
        ? "It has no open port now, as when it is stopped, and the server's record of it doesn't fit the ports"
        : `It listens on ${listText(unknown)}, which doesn't fit the ports`
    } ${file} lists, so OpsCrew can't tell which ones its players use.`,
    unknown.length === 0
      ? `Start the game, so OpsCrew sees its ports, then run \`${again}\` again. If its settings hold other ports than the game's own, set those as \`default\` in game.linuxgsm.ports in ${file}, and in app.publicPorts.`
      : `Set the ports the game uses now as \`default\` in game.linuxgsm.ports in ${file}, and in app.publicPorts, then run \`${again}\` again.`,
  );
}

/** Whether the native game `app` is installed on the inspected server design is for. */
function gameInstalledOn(
  server: Pick<OwnServerDesignInput, "gameHost" | "shares"> | undefined,
  app: string | undefined,
): boolean {
  const games = server?.gameHost?.linuxGsm ?? server?.shares?.facts.linuxGsm ?? [];
  return games.some((game) => game.app === app && game.home);
}

/**
 * Stops a native game with `diskGb` that isn't installed yet on the user's own server when that
 * can't hold it beside the other apps there (spec FR-9431 to FR-9433, `gameServerFit`), as
 * provision would. An installed game, one without `diskGb` and any other app pass: the memory
 * check of every own server follows.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is written.
 */
function requireOwnGameFits(plan: DeployPlan, server: OwnServerDesignInput): void {
  if (plan.target.provider !== "own" || linuxGsmOf(plan)?.diskGb === undefined) return;
  if (server.facts === undefined || gameInstalledOn(server, plan.app.name)) return;
  const refusal = gameServerFit({
    plan,
    server: server.facts,
    others: (server.apps ?? [])
      .filter((app) => app.name !== plan.app.name)
      .map((app) => ({ name: app.name, memoryMb: app.memoryMb, web: app.proxy !== false })),
  });
  if (refusal !== undefined) {
    throw refusedBeforeChange("PHASE_PRECONDITION", refusal.message, refusal.hint);
  }
}

/** The reach across games on one server (plan.md "Security model"), said as a warning. */
const SHARED_GAMES_REACH =
  "Every game on this server runs its agent as the same deploy login: a change to one game's deploy workflow or key reaches the others.";

/**
 * What the design summary says of a native game that shares its server with the apps `others`
 * (spec FR-9435): the other apps there, its ports and `portOffset` (when design picked it), its
 * memory and disk, and the reach across games ({@link SHARED_GAMES_REACH}) among `warnings`.
 * Nothing for any other plan, or a game alone on its server.
 */
function sharedGameSummary(
  plan: DeployPlan,
  others: readonly string[],
): { lines: string[]; warnings: string[] } {
  const linuxgsm = linuxGsmOf(plan);
  if (linuxgsm === undefined || others.length === 0) return { lines: [], warnings: [] };
  const offset = linuxgsm.portOffset;
  const ports = linuxgsm.ports ?? [];
  const words = listText(
    ports.map(
      (entry) =>
        `${entry.default + (offset ?? 0)}/${entry.protocol} (${entry.name}${entry.public ? "" : ", not public"})`,
    ),
  );
  const portLine =
    offset === undefined || ports.length === 0
      ? []
      : [
          offset === 0
            ? `Its ports: ${words}, the game's own (portOffset 0).`
            : `Its ports: ${words}, each moved ${offset} up from the game's own, apart from the other apps' and programs' ports (portOffset ${offset}).`,
        ];
  const { memoryMb, diskGb } = linuxgsm;
  const agent =
    gameServerAgentOf(plan) === undefined
      ? ""
      : ` and ${NATIVE_GAME_AGENT_MEMORY_MB} MB for its agent`;
  const needGb = ownServerFreeDiskGb(plan, diskGb);
  const sizes = [
    ...(memoryMb === undefined ? [] : [`takes ${memoryMb} MB of memory for the game${agent}`]),
    ...(diskGb === undefined
      ? []
      : [
          `needs ${needGb} GB of free disk on the server: its diskGb, ${diskGb} GB, and ${needGb - diskGb} GB for its updates and logs`,
        ]),
  ];
  return {
    lines: [
      `This game shares its server with ${listText(others.map((name) => `"${name}"`))}.`,
      ...portLine,
      ...(sizes.length === 0 ? [] : [`It ${sizes.join(", and ")}.`]),
    ],
    warnings: [SHARED_GAMES_REACH],
  };
}

/**
 * Applies `declared.game` on a fresh plan (no previous `plan.yaml`), defaulting strategy to
 * `recreate` for LinuxGSM, with RCON's password variable a generated secret
 * ({@link rconSecretVariable}).
 */
function withFreshDeclaredGame(fresh: DeployPlan, declared: DeclaredApp | undefined): DeployPlan {
  if (declared?.game?.runtime !== "linuxgsm" || declared.game.linuxgsm === undefined) return fresh;
  const gameServer = withDeclaredGameServer(undefined, declared.game);
  const rconPassword = rconSecretVariable(gameServer, declared, fresh);
  const healthCheck =
    fresh.app.healthCheck?.kind === "linuxgsm"
      ? ({ kind: "process" } as const)
      : fresh.app.healthCheck;
  return {
    ...fresh,
    app: {
      ...fresh.app,
      ...(healthCheck === undefined ? {} : { healthCheck }),
      env: withRconPassword(fresh.app.env, rconPassword),
    },
    deploy: { ...fresh.deploy, strategy: "recreate" },
    ...(gameServer === undefined ? {} : { gameServer }),
  };
}

/**
 * RCON's password variable for an agent with `rcon`, whatever its console or runtime
 * (ADR 0043, 2026-12-11 amendment; feature 091, spec FR-9110, FR-9181), else undefined: a
 * generated secret. A game that makes its console's token itself (#601) has the user's there, who
 * can give it only once the game runs. The variable is OpsCrew's to add, so a declared app that
 * names it itself is refused, but for a Docker game with `rcon.commands`, whose password can be the
 * one its admins log in with (#666): that app may declare it as a secret, and OpsCrew generates it
 * all the same. FiveM's stays OpsCrew's alone, since its console is on a public port.
 * @throws OpsCrewError `INVALID_INPUT` when `declared`'s `app.env` names the variable otherwise.
 */
function rconSecretVariable(
  gameServer: DeployPlan["gameServer"],
  declared: DeclaredApp | undefined,
  plan: DeployPlan,
): DeployPlan["app"]["env"][number] | undefined {
  const agent = gameServer?.agent;
  const token = linuxGsmRconToken({ gameServer });
  if (agent?.rcon === undefined) return undefined;
  const name = agent.rcon.passwordVar;
  const own = declared?.app?.env?.find((variable) => variable.name === name);
  // Never for a console on a public port: that password has no use for players (FiveM, #666).
  const mayDeclare =
    gameServer?.runtime !== "linuxgsm" &&
    agent.rcon.commands === true &&
    !dockerRconMayBePublic(agent.rcon);
  if (own !== undefined && !(mayDeclare && own.secret === true)) {
    const file = declaredFile(plan.app.key);
    if (mayDeclare) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${file} declares ${name} in app.env without secret: true, but it holds RCON's password (gameServer.agent.rcon.passwordVar), which OpsCrew generates and keeps secret. plan.yaml was not changed.`,
        {
          hint: `Add secret: true to ${name} in app.env in ${file}, or remove it there, then run \`opscrew design\` again.`,
        },
      );
    }
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} declares ${name} in app.env, but ${token ? "OpsCrew adds it for the token of the game's console" : "OpsCrew generates RCON's password in it"} (gameServer.agent.rcon.passwordVar). plan.yaml was not changed.`,
      { hint: `Remove ${name} from app.env in ${file}, then run \`opscrew design\` again.` },
    );
  }
  return token
    ? { name, secret: true, source: "user", optional: true }
    : { name, secret: true, source: "generated" };
}

/**
 * `env` with RCON's `password` variable ({@link rconSecretVariable}) in place of any of that name:
 * OpsCrew generates its value once at provision and keeps it from then on. `env` as it is without.
 */
function withRconPassword(
  env: DeployPlan["app"]["env"],
  password: DeployPlan["app"]["env"][number] | undefined,
): DeployPlan["app"]["env"] {
  if (password === undefined) return env;
  return env.some((variable) => variable.name === password.name)
    ? env.map((variable) => (variable.name === password.name ? password : variable))
    : [...env, password];
}

/**
 * Carries what the user and later phases put into the previous plan over to the new one, every
 * field design does not derive from the requirements or the facts: `deployment`, `approvals`,
 * `security`, `infra`, `environment`, `cicd.branch`, `cicd.workflowPath`, the git platform
 * ({@link gitPlatformOf}), `app.name`,
 * `app.maxBodyMb`, `app.capAdd` (where the app still runs as a container), `dns.www` (for the same domain), what the user sets on the target
 * ({@link keptTarget}), and the status of code changes that are still the same change (id, kind
 * and path; a Dockerfile that isn't among the repository's `files` is to be written again); and the user's edits of the fields design sets from analysis ({@link keptEdits}). On
 * a server OpsCrew creates, with the domain on Cloudflare in both plans, `dns.proxied` is the
 * user's too.
 * `security.httpAllowedFrom` is re-derived when the DNS proxy setting changed, so a
 * Cloudflare-only allow-list never outlives the Cloudflare proxy. The Cloudflare zone learned at
 * provision (`dns.zone`), with the registration `opscrew domain buy` recorded, stays while the
 * app's domain is still on Cloudflare inside that zone. `portainer` is kept exactly as it was. A
 * Portainer subdomain the new DNS settings no longer allow stops design before plan.yaml changes.
 * Image retention is kept, and signing and deploy tags too unless the interview was answered after
 * the previous plan was written. A server-less plan keeps no signing and no Portainer CE, and
 * GitHub Pages no WAF rules. The deploy settings come from {@link keptDeploy}. Of the app, each
 * variable that is still there keeps its `secret` (secret if either plan says so), `source` and
 * `optional`, except the variables what runs fills in either plan (`serviceFilledNames`), which
 * follow it, and one it
 * filled that nothing fills now, which is the user's again; each `source: user` variable the user
 * added that the new plan does not have and nothing fills now stays as it was, and `added` names
 * them (a `generated` or `derived` one goes); the user's own Dockerfile they chose
 * (`app.build.chosen: user`) keeps its path; and `app.sharedPaths` keeps the folders plan.yaml
 * names, followed by any new ones detection found. `cicd.skipPaths` is the environment's own, kept as
 * written, and missing stays missing (prod's list never comes in). The components (workers, cron, services,
 * storage, the web process's memory) are already the user's: `fresh` was made from
 * `designComponents` with this previous plan. `gameServer` is kept too (not on a server-less
 * target), its agent taking `declared`'s `game` when it is set ({@link declaredGameAgent}); with
 * `rcon`, RCON's password variable is a generated secret ({@link rconSecretVariable}).
 */
function keepPlanSettings(
  fresh: DeployPlan,
  previous: DeployPlan,
  requirements: Requirements,
  declared: DeclaredApp | undefined,
  files: readonly string[] | undefined,
  ownServerApps?: readonly string[] | undefined,
): { plan: DeployPlan; added: string[]; notes: string[] } {
  const key = (change: DeployPlan["codeChanges"][number]) =>
    `${change.id}\u0000${change.kind}\u0000${change.path}`;
  const statuses = new Map(previous.codeChanges.map((change) => [key(change), change.status]));
  const variables = new Map(previous.app.env.map((variable) => [variable.name, variable]));
  const userDockerfile =
    fresh.app.build?.chosen === "user" && fresh.app.build.builder === "own-dockerfile";
  const sharedPaths = [
    ...new Set([...(previous.app.sharedPaths ?? []), ...(fresh.app.sharedPaths ?? [])]),
  ];
  const { httpAllowedFrom, ...security } = previous.security;
  const zone = previous.dns.zone;
  const sameZone =
    fresh.dns.zone === undefined &&
    zone !== undefined &&
    fresh.dns.provider === "cloudflare" &&
    (fresh.dns.domain === zone || (fresh.dns.domain ?? "").endsWith(`.${zone}`));
  // The interview's answers on signing and deploy tags replace plan.yaml's only when newer, and
  // only on GitHub, where OpsCrew does both.
  const answeredLater =
    onGitHub(previous.cicd) && Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt);
  // The skip list is the environment's own: prod's copy goes only into a new environment's plan.
  const { skipPaths: _prodSkipPaths, ...freshCicd } = fresh.cicd;
  const filledBefore = serviceFilledNames(previous);
  const filledNow = serviceFilledNames(fresh);
  // A variable the user added by hand stays as it was, secret included: detection misses it (a
  // setting the code reads with a default, named only in a comment of `.env.example`).
  const detected = new Set(fresh.app.env.map((variable) => variable.name));
  const added = previous.app.env.filter(
    (variable) =>
      variable.source === "user" && !detected.has(variable.name) && !filledNow.has(variable.name),
  );
  // A server-less site and a hosting account have no image to sign and no server for Portainer
  // CE, and GitHub Pages' DNS-only hostnames no WAF rules, whatever an earlier plan had.
  const serverless = isServerlessTarget(fresh.target) || isHostingTarget(fresh.target);
  // Nor is there a server of OpsCrew's in the user's Kubernetes cluster: no Portainer or game.
  const serverGone = serverless || fresh.target.provider === "kubernetes";
  // Design leaves a server it creates behind Cloudflare's proxy; DNS only there is the user's.
  const userProxy =
    fresh.mailServer === undefined &&
    isCloudServer(fresh.target) &&
    isCloudServer(previous.target) &&
    fresh.dns.provider === "cloudflare" &&
    previous.dns.provider === "cloudflare";
  const proxied = userProxy ? previous.dns.proxied : fresh.dns.proxied;
  const keptSecurity = previous.dns.proxied === proxied ? previous.security : security;
  const { registration } = previous.dns;
  // The game runtime, linuxgsm config, console and RCON the app declares (the dashboard's catalog
  // sets them) win, like every declared field; without them, plan.yaml's own stay.
  const preRebaseGameServer = plannedGameServer(previous.gameServer, declared, { rebase: false });
  checkDockerToNativeSwitch({
    previous,
    fresh,
    gameServer: preRebaseGameServer,
    ownServerApps,
  });
  const gameServer = plannedGameServer(previous.gameServer, declared);
  const leavingWorkersDev =
    previous.target.provider === "cloudflare-workers" &&
    previous.dns.provider === "none" &&
    fresh.target.provider === "cloudflare-workers" &&
    fresh.dns.provider === "cloudflare";
  // No WAF of Cloudflare's sees such a site, so its plan has the probe rule off.
  const noWaf = ({ target, dns }: DeployPlan) =>
    target.provider === "github-pages" ||
    (target.provider === "cloudflare-workers" && dns.provider === "none");
  const guardedAgain = noWaf(previous) && !noWaf(fresh) && fresh.security.wafCustomRules;
  const rconPassword = serverGone ? undefined : rconSecretVariable(gameServer, declared, fresh);
  requireMovingZoneKept(fresh, previous);
  const kept = DeployPlanSchema.safeParse({
    ...fresh,
    // The names the user may set by hand (the app's, its Worker's, its workflow's) are kept, so
    // the resources and the workflow keep theirs.
    target: keptTarget(fresh.target, previous.target, {
      name: previous.app.name,
      leavingWorkersDev,
      answeredLater: Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt),
      noWeb: fresh.app.healthCheck !== undefined,
    }),
    app: {
      ...fresh.app,
      ...(gameServer?.runtime === "linuxgsm" && fresh.app.healthCheck?.kind === "linuxgsm"
        ? { healthCheck: { kind: "process" as const } }
        : {}),
      name: previous.app.name,
      maxBodyMb: previous.app.maxBodyMb,
      // The capabilities the user added back, where the app still runs as a container.
      ...(previous.app.capAdd === undefined || serverless || isManagedCloudTarget(fresh.target)
        ? {}
        : { capAdd: previous.app.capAdd }),
      ...(previous.app.replicas === undefined || !keepsReplicas(fresh)
        ? {}
        : { replicas: previous.app.replicas }),
      ...(userDockerfile ? { dockerfile: previous.app.dockerfile } : {}),
      ...(sharedPaths.length > 0 ? { sharedPaths } : {}),
      env: withRconPassword(
        [
          ...fresh.app.env.map((variable) => {
            const before = variables.get(variable.name);
            if (before === undefined) return variable;
            // A service turned on or off decides the variables OpsCrew fills from it.
            // What runs decides the variables it fills, and one it filled that nothing fills now (a
            // service turned off) is the user's again.
            const filled = filledBefore.has(variable.name) || filledNow.has(variable.name);
            const unfilled = before.source === "derived" && variable.source !== "derived";
            if (filled || unfilled) {
              return { ...variable, secret: before.secret || variable.secret };
            }
            // Fail closed: a name now detected as secret stays secret, never a build argument.
            return { ...before, secret: before.secret || variable.secret };
          }),
          ...added,
        ],
        rconPassword,
      ),
    },
    // `www` is the user's for the same domain; the zone, with a registration `opscrew domain buy`
    // recorded, stays while the domain is inside it.
    dns: {
      ...fresh.dns,
      proxied,
      ...(previous.dns.domain === fresh.dns.domain ? { www: previous.dns.www } : {}),
      ...(sameZone ? { zone, ...(registration === undefined ? {} : { registration }) } : {}),
    },
    codeChanges: fresh.codeChanges.map((change) =>
      change.kind === "dockerfile" && files?.includes(change.path) === false
        ? change
        : { ...change, status: statuses.get(key(change)) ?? change.status },
    ),
    infra: previous.infra,
    ...(previous.environment === undefined ? {} : { environment: previous.environment }),
    security: noWaf(fresh)
      ? { ...keptSecurity, wafCustomRules: false }
      : guardedAgain
        ? { ...keptSecurity, wafCustomRules: true }
        : keptSecurity,
    approvals: previous.approvals,
    deployment: previous.deployment,
    // A move of the app's zone to another Cloudflare account goes on through a design.
    ...(previous.cloudflareMove === undefined ? {} : { cloudflareMove: previous.cloudflareMove }),
    ...(previous.portainer === undefined || serverGone ? {} : { portainer: previous.portainer }),
    ...(gameServer === undefined || serverGone ? {} : { gameServer }),
    ...(previous.gitea === undefined || serverGone ? {} : { gitea: previous.gitea }),
    ...(previous.headscale === undefined || serverGone ? {} : { headscale: previous.headscale }),
    // The scheduled check and the add-ons are the user's; localhost has no check.
    ...(previous.observability === undefined
      ? {}
      : withKeptObservability(fresh, previous.target, previous.observability)),
    deploy: {
      ...(fresh.app.healthCheck !== undefined
        ? {
            ...fresh.deploy,
            drainSeconds: previous.deploy.drainSeconds,
            ...snapshotSettings(fresh, previous.deploy),
          }
        : keptDeploy(fresh, previous)),
      ...(gameServer?.runtime === "linuxgsm"
        ? { strategy: "recreate" as const }
        : {
            ...keptHealthTimeout(fresh.target, previous.deploy),
            ...keptReleaseTimeout({ target: fresh.target, cicd: previous.cicd }, previous.deploy),
          }),
    },
    cicd: {
      ...freshCicd,
      ...gitPlatformOf(previous),
      workflowPath: previous.cicd.workflowPath,
      // The branch it follows, set by `opscrew env add|set --branch` or by an earlier design.
      branch: previous.cicd.branch,
      imageRetention: previous.cicd.imageRetention,
      ...(answeredLater ? {} : { deployTags: previous.cicd.deployTags }),
      ...(previous.cicd.skipPaths === undefined ? {} : { skipPaths: previous.cicd.skipPaths }),
    },
    supplyChain: answeredLater || serverless ? fresh.supplyChain : previous.supplyChain,
  });
  if (kept.success) {
    // RCON's password is OpsCrew's now, never one the user added by hand.
    const names = added
      .map((variable) => variable.name)
      .filter((name) => name !== rconPassword?.name);
    const notes = leavingWorkersDev
      ? [
          "Now that the site uses a custom domain on Cloudflare, target.workersDev is turned off and security.wafCustomRules is turned on.",
        ]
      : guardedAgain && behindProbeRule(kept.data)
        ? [
            "security.wafCustomRules is turned on: where the app was planned before, no probe rule could guard it.",
          ]
        : [];
    notes.push(...droppedSwarmSettings(previous, fresh));
    notes.push(...droppedRconCommands(previous, gameServer, declaredFile(previous.app.key)));
    // `declared.yaml`'s own time is taken after this, whatever the plan had.
    const release =
      declared?.app?.releaseTimeoutMinutes === undefined
        ? releaseTimeoutNote(previous.deploy, kept.data)
        : undefined;
    const stop = snapshotStopNote(kept.data, previous.deploy);
    return {
      plan: kept.data,
      added: names,
      notes: [...notes, ...[stop, release].filter((note) => note !== undefined)],
    };
  }
  const portainer = previous.portainer;
  const issue = kept.error.issues[0];
  const field = issue?.path.join(".") || "plan";
  // Portainer's subdomain needs the app's domain on Cloudflare, in the zone it was learned for.
  const offCloudflare = field === "portainer.access" || field === "dns.zone";
  if (portainer?.access === "subdomain" && offCloudflare) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Portainer is served on ${portainer.hostname ?? "a subdomain"} through Cloudflare, but the new requirements no longer put the app's domain on Cloudflare${zone === undefined ? "" : ` in the zone ${zone}`}, so OpsCrew cannot keep it. plan.yaml was not changed.`,
      {
        hint: "Keep the domain on Cloudflare when you run `opscrew interview`, or turn Portainer off with `opscrew portainer disable` first, then run `opscrew design` again.",
      },
    );
  }
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew cannot keep the settings of the current plan with the new design: ${field} ${issue?.message ?? "is not valid"}. plan.yaml was not changed.`,
    {
      hint: "Change your answers with `opscrew interview`, or fix the field shown above in opscrew/plan.yaml, then run `opscrew design` again.",
    },
  );
}

/**
 * Plain-English design summary notes for public ports (`app.publicPorts` and
 * `companions[].publicPorts`) and containerized game servers on a Docker Swarm (FR-11321, FR-11323).
 */
export function swarmPublicPortNotes(plan: DeployPlan): string[] {
  if (!onSwarm(plan)) return [];
  const ports = allPublicPortsOf(plan);
  if (ports.length === 0) return [];
  const isContainerGame = plan.gameServer !== undefined && plan.gameServer.runtime !== "linuxgsm";
  const hasHost =
    isContainerGame || ports.some((entry) => (entry.publishMode ?? "host") === "host");
  const hasIngress = !isContainerGame && ports.some((entry) => entry.publishMode === "ingress");
  const notes: string[] = [];
  if (hasHost) {
    notes.push(
      'Public ports in "host" mode (the Swarm default, and forced for containerized game servers) bind directly on dataNodeId only, preserving real client source IPs and running replicas: 1 with order: stop-first. On a multi-node Swarm, point DNS records and player/client connections to dataNodeId\'s IP address (other nodes do not listen on host-mode ports).',
    );
  }
  if (hasIngress) {
    notes.push(
      'Public ports in "ingress" mode listen on every Swarm node via the routing mesh, which SNATs client traffic (the container sees the Swarm ingress IP instead of the real client source IP). Switch to publishMode: "host" if you need real client source IPs for game bans, fail2ban, or mail allowlists.',
    );
  }
  return notes;
}

/** True where the app may run in the number of copies plan.yaml sets: a Swarm or a cluster. */
function keepsReplicas(plan: DeployPlan): boolean {
  return onSwarm(plan) || plan.target.provider === "kubernetes";
}

/** What design says of the settings only a Docker Swarm has when `fresh` runs on none. */
function droppedSwarmSettings({ app, target }: DeployPlan, fresh: DeployPlan): string[] {
  if (onSwarm(fresh)) return [];
  const settings = [
    ...(app.replicas === undefined || keepsReplicas(fresh)
      ? []
      : [`app.replicas (${app.replicas})`]),
    ...(swarmOverlayEncrypted({ target }) ? ["target.overlayEncrypted"] : []),
  ];
  if (settings.length === 0) return [];
  const [are, they] = settings.length === 1 ? ["is", "it is"] : ["are", "they are"];
  return [`${listText(settings)} ${are} left out: ${they} only for a Docker Swarm.`];
}

/**
 * `lines` with the variables the user added to `app.env` by hand (`added`) named in the line of
 * the edits kept (`kept`, its items), or in a line of their own when there is none.
 */
function withAddedVariables(
  lines: string[],
  kept: readonly string[],
  added: readonly string[],
): string[] {
  if (added.length === 0) return lines;
  const one = added.length === 1;
  const variables = `the ${one ? "variable" : "variables"} ${listText(added)}, which detection does not find (remove ${one ? "it" : "each"} from app.env when the app no longer reads it)`;
  const line = keptChangesLine([...kept, variables]);
  if (kept.length === 0) return [...lines, line];
  const before = keptChangesLine(kept);
  return lines.map((text) => (text === before ? line : text));
}

/**
 * The previous plan's `observability`, without the scheduled check where OpsCrew runs none
 * (localhost, a Kubernetes cluster). The add-ons of a server don't come along to a cluster.
 */
function withKeptObservability(
  fresh: DeployPlan,
  previous: DeployTarget,
  kept: Observability,
): Pick<DeployPlan, "observability"> {
  const inCluster = fresh.target.provider === "kubernetes";
  if (inCluster && previous.provider !== "kubernetes") return {};
  if (!inCluster && fresh.target.provider !== "localhost") return { observability: kept };
  const { check: _check, ...rest } = kept;
  return { observability: rest };
}

/**
 * `plan` with Caddy's memory limit design planned (`caddyMb`, {@link plannedCaddyMb}) on a target
 * that runs Caddy ({@link runsCaddy}); none leaves Caddy its default.
 */
function withCaddyMemory(plan: DeployPlan, caddyMb: number | undefined): DeployPlan {
  const { target } = plan;
  if (!runsCaddy(target)) return plan;
  const { caddyMemoryMb: _kept, ...rest } = target;
  return { ...plan, target: caddyMb === undefined ? rest : { ...rest, caddyMemoryMb: caddyMb } };
}

/**
 * True when `target` runs Caddy in front of the app: a server's or this computer's edge with
 * `edge: caddy`, and a Portainer stack.
 */
function runsCaddy(
  target: DeployTarget,
): target is CloudDeployTarget | OwnDeployTarget | PortainerDeployTarget | LocalhostDeployTarget {
  if (target.provider === "portainer") return (target.edge ?? "caddy") === "caddy";
  return "edge" in target && target.edge === "caddy";
}

/**
 * `fresh` with what the user may set on the same kind of target kept from `previous`: on a server
 * OpsCrew creates (the same provider) its image, between server targets their proxy (`edge`),
 * between Docker Swarms the encryption of their networks (`overlayEncrypted`), and on Cloudflare's
 * hosting the Worker's name, its `workers.dev` address and its preview URLs. A
 * Worker new to the plan is named after the app's kept name, `name`.
 */
function keptTarget(
  fresh: DeployTarget,
  previous: DeployTarget,
  {
    name,
    leavingWorkersDev,
    answeredLater,
    noWeb,
  }: { name: string; leavingWorkersDev: boolean; answeredLater: boolean; noWeb: boolean },
): DeployTarget {
  if (fresh.provider === "cloudflare-workers") {
    if (previous.provider !== "cloudflare-workers") return { ...fresh, worker: name };
    const { worker, workersDev, previewUrls } = previous;
    return {
      ...fresh,
      worker,
      workersDev: leavingWorkersDev ? fresh.workersDev : fresh.workersDev || workersDev,
      previewUrls,
    };
  }
  if (fresh.provider === "kubernetes") {
    return previous.provider === "kubernetes"
      ? keptKubernetesTarget(fresh, previous, answeredLater, noWeb)
      : fresh;
  }
  if (isCloudServer(fresh) && isCloudServer(previous) && fresh.provider === previous.provider) {
    return { ...fresh, image: previous.image, edge: previous.edge };
  }
  const canKeepEdge = fresh.provider === "portainer" ? fresh.swarm === true : "edge" in fresh;
  const previousEdge = "edge" in previous ? previous.edge : undefined;
  const target =
    canKeepEdge && previousEdge !== undefined
      ? ({ ...fresh, edge: previousEdge } as DeployTarget)
      : fresh;
  return onSwarm({ target }) && swarmOverlayEncrypted({ target: previous })
    ? ({ ...target, overlayEncrypted: true } as DeployTarget)
    : target;
}

/**
 * The previous plan's `target.backups` on the same provider, which design keeps over its default
 * (on only in prod) until a newer interview, as the other answers plan.yaml can change.
 */
function plannedBackups(
  previous: DeployPlan | undefined,
  provider: VpsProviderId,
  requirements: Requirements,
): boolean | undefined {
  if (previous === undefined || previous.target.provider !== provider) return undefined;
  if (!isCloudServer(previous.target)) return undefined;
  if (Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt)) return undefined;
  return previous.target.backups;
}

/** True for a server OpsCrew creates (Hetzner Cloud, DigitalOcean). */
function isCloudServer(target: DeployTarget): target is CloudDeployTarget {
  return CloudProviderSchema.safeParse(target.provider).success;
}

/**
 * Plain-English warnings when the new plan moves or resizes a server that already exists, or keeps
 * its type rather than shrink its disk (`kept`, why the chosen option does). A destroyed
 * deployment, or one on another provider (only possible once destroyed), has no server to move.
 */
function serverChangeWarnings(
  previous: DeployPlan,
  plan: DeployPlan,
  requirements: Requirements,
  kept: string | undefined,
): string[] {
  // Only a server OpsCrew creates is moved or resized: never a server the user owns, a Portainer,
  // this computer or a server-less target.
  const change = appServerChange(previous, plan);
  if (change === undefined) return kept === undefined ? [] : [kept];
  const { before, after } = change;
  const profile = providerProfile(planProvider(plan));
  const server = profile.serverNoun;
  if (change.kind === "replace") {
    // Design keeps an applied server in the requested region where it runs unless no type there
    // fits, so a replace means either that or a region the user changed.
    const region = requestedRegion(requirements);
    const formerRegions = Object.entries(profile.regionLocations)
      .filter(([, locations]) => locations.includes(before.location))
      .map(([name]) => name);
    const instead = !formerRegions.some((name) => name === region)
      ? formerRegions[0] === undefined
        ? "Back up your data first."
        : `Back up your data first, or run \`opscrew interview\` again and choose the ${formerRegions[0]} region to keep the ${server}.`
      : applied(previous)
        ? `No ${server} type in ${before.location} meets the need now. Back up your data first, or lower the memory limits in opscrew/plan.yaml (or the expected number of users in \`opscrew interview\`) and run \`opscrew design\` again to keep the ${server}.`
        : `Back up your data first, or choose an option in ${before.location} to keep the ${server}.`;
    return [
      `Your ${server} already runs in ${before.location} (${before.serverType}). The chosen option uses ${after.location} (${after.serverType}), so the next \`opscrew provision\` will replace the ${server}: it creates a new one and deletes the old one together with the data on it. ${instead}`,
    ];
  }
  return [
    `The chosen option changes the server type from ${before.serverType} to ${after.serverType}, so the next \`opscrew provision\` will resize the ${server}. The app is offline while the ${server} restarts.`,
  ];
}

/**
 * What the chooser shows of a cloud option besides its price, as its summary words it: the
 * offer's terms (`offerTerms`), at a provider without automated backups through OpsCrew that its
 * snapshots cover the data, and backups priced only on the provider's order page left out of the
 * price (Contabo). Empty for Hetzner and DigitalOcean.
 */
async function chosenTerms(
  chosen: DesignOption,
  catalog: ComputeCatalog | undefined,
): Promise<string[]> {
  const { provider, location, serverType } = chosen.target;
  if (catalog === undefined || !isCloudProvider(provider)) return [];
  // A provider without terms (Hetzner, DigitalOcean) needs no second look at its catalogue.
  const { offering } = cloudProvider(provider);
  if (
    offering.removal.kind === "delete" &&
    offering.snapshots.kind === "per-gb" &&
    offering.providerBackups &&
    !backupsOnOrderPage(provider)
  ) {
    return [];
  }
  const offer = (await catalog.listOffers(location)).find((o) => o.id === serverType);
  const terms = offer === undefined ? [] : offerTerms(offer, await catalog.extras(location));
  return [
    ...terms,
    ...(providerProfile(provider).providerBackups ? [] : [noProviderBackupsText(provider)]),
    ...(chosen.backups && backupsOnOrderPage(provider)
      ? [orderPageBackupsText(provider, "this price")]
      : []),
  ];
}

async function pick(
  designOptions: readonly DesignOption[],
  options: Pick<RunDesignOptions, "optionId" | "choose">,
): Promise<DesignOption> {
  let id = options.optionId;
  if (id === undefined && options.choose !== undefined) id = await options.choose(designOptions);
  if (id === undefined) {
    return designOptions.find((option) => option.recommended) as DesignOption;
  }
  const chosen = designOptions.find((option) => option.id === id);
  if (chosen === undefined) {
    throw new OpsCrewError("INVALID_INPUT", `There is no design option "${id}".`, {
      hint: `Choose one of: ${designOptions.map((option) => option.id).join(", ")}.`,
    });
  }
  return chosen;
}

/** A provider's catalogue as {@link resolveCatalog} found it. */
export interface ResolvedCatalog {
  catalog: ComputeCatalog;
  /** True for the dated static price list. */
  isStatic: boolean;
  warning?: string;
}

/**
 * The provider's live catalogue when its token is set and verifies; otherwise its dated static
 * price list with a warning that names the date and the token variable to set. A provider that
 * publishes its price list has live prices with or without a token.
 */
export async function resolveCatalog(
  deps: PhaseDeps,
  provider: VpsProviderId,
  location: string,
): Promise<ResolvedCatalog> {
  const wording = designWording(provider);
  const connector = vpsConnector(provider, deps, { now: () => deps.clock.now() });
  if (wording.publicPrices) return publicCatalog(connector, wording, location);
  if (!connector.configured) {
    const fallback = await staticCatalog(deps, provider, location);
    return {
      catalog: fallback.catalog,
      isStatic: true,
      warning:
        wording.tokenVar === undefined
          ? noPriceApi(wording, fallback.dated)
          : `${wording.tokenVar} is not set, so prices come from ${fallback.dated} and are estimates; ${wording.profile.serverNoun} availability is not checked. Set ${wording.tokenVar} for live prices.`,
    };
  }
  const check = await connector.verifyCredentials();
  if (!check.ok) {
    const fallback = await staticCatalog(deps, provider, location);
    return {
      catalog: fallback.catalog,
      isStatic: true,
      warning: `The ${wording.name} token could not be used (${check.message}) Prices come from ${fallback.dated} and are estimates.`,
    };
  }
  if (wording.tokenVar === undefined) {
    // No price API: the connector's catalogue is the dated list, credentials or not.
    const { dated } = await staticCatalog(deps, provider, location);
    return {
      catalog: connector.catalog(),
      isStatic: true,
      warning: noPriceApi(wording, dated),
    };
  }
  return { catalog: connector.catalog(), isStatic: false };
}

/**
 * The catalogue of a provider that publishes its price list: live, unless the list can't be read
 * and the connector fell back to its dated one, which the warning says. Wrong credentials are said
 * too, though the prices don't need them.
 */
async function publicCatalog(
  connector: ReturnType<typeof vpsConnector>,
  wording: ReturnType<typeof designWording>,
  location: string,
): Promise<ResolvedCatalog> {
  const catalog = connector.catalog();
  const [check, { source, asOf }] = await Promise.all([
    connector.configured ? connector.verifyCredentials() : undefined,
    catalog.extras(location),
  ]);
  const isStatic = source === "static";
  const warnings = [
    ...(check === undefined || check.ok
      ? []
      : [`The ${wording.name} token could not be used (${check.message})`]),
    ...(isStatic
      ? [
          `${wording.name}'s public price list could not be read, so prices come from OpsCrew's copy of it dated ${asOf.slice(0, 10)} and are estimates; ${wording.profile.serverNoun} availability is not checked.`,
        ]
      : []),
  ];
  return {
    catalog,
    isStatic,
    ...(warnings.length === 0 ? {} : { warning: warnings.join(" ") }),
  };
}

/** `Contabo has no price API, so prices come from Contabo's published price list dated …`. */
function noPriceApi(wording: ReturnType<typeof designWording>, dated: string): string {
  return `${wording.name} has no price API, so prices come from ${dated} and are estimates; ${wording.profile.serverNoun} availability is not checked.`;
}

/**
 * The catalogue an extra cloud server is sized and priced from: the one the app's server was priced
 * from for the same provider, else that provider's own ({@link resolveCatalog}, its warning said),
 * read once per provider.
 */
export function extraCatalogs(
  deps: PhaseDeps,
  appCatalog: ComputeCatalog | undefined,
  warn: (text: string) => void,
): (provider: CloudProvider, location: string) => Promise<ComputeCatalog> {
  const resolved = new Map<CloudProvider, Promise<ComputeCatalog>>();
  return (provider, location) => {
    if (appCatalog?.provider === provider) return Promise.resolve(appCatalog);
    let catalog = resolved.get(provider);
    if (catalog === undefined) {
      catalog = resolveCatalog(deps, provider, location).then((found) => {
        if (found.warning !== undefined) warn(found.warning);
        return found.catalog;
      });
      resolved.set(provider, catalog);
    }
    return catalog;
  };
}

/**
 * The provider's dated static price list (its connector without a token) and the list's date,
 * read from the static extras of `location`.
 */
async function staticCatalog(
  deps: PhaseDeps,
  provider: VpsProviderId,
  location: string,
): Promise<{ catalog: ComputeCatalog; date: string; dated: string }> {
  const catalog = vpsConnector(provider, {
    env: {},
    fetch: deps.fetch,
    redactor: deps.redactor,
    version: deps.version,
  }).catalog();
  const date = (await catalog.extras(location)).asOf.slice(0, 10);
  return {
    catalog,
    date,
    dated: `${designWording(provider).name}'s published price list dated ${date}`,
  };
}
