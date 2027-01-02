import { join } from "node:path";
import type { SharedPlan } from "@opscrew/connector-cloudflare";
import { type DockerClient, dockerClient } from "@opscrew/connector-docker";
import type { GitClient } from "@opscrew/connector-github";
import {
  type ApplySecrets,
  applySwarmAddonStack,
  applySwarmScalerStack,
  applySwarmScheduleStack,
  DEPLOY_COMPOSE_FILE,
  type DesiredStacks,
  type DesiredValueFingerprints,
  inspectCertificate,
  PORTAINER_SWARM_ADDON_NAMES,
  type PortainerClient,
  type PortainerFacts,
  type PortainerSwarmAddonName,
  planStacks,
  planSwarmAddonStack,
  planSwarmScalerStack,
  planSwarmScheduleStack,
  type StackPlan,
  SWARM_ADDON_MANAGED_MARKER,
  stackPlanHash,
  swarmAddonStackName,
  swarmScalerStackName,
  swarmScheduleStackName,
  valueFingerprint,
  valueFingerprints,
} from "@opscrew/connector-portainer";
import type { ApprovalRecord, DockerTransport, PhaseName } from "@opscrew/contracts";
import { SWARM_GATE_SCRIPT } from "@opscrew/controllers";
import { listText, OpsCrewError, plural, tfstateFile, writeFileAtomic } from "@opscrew/core";
import {
  checkEnvironmentKey,
  DRILL_LIMIT_SECONDS,
  deploysInStages,
  drillName,
  drillScheduleHours,
  drillSlotText,
  enabledSwarmAddons,
  PORTAINER_STACK_VARIABLES,
  portainerSecretVariables,
  portainerSnapshotsVolume,
  portainerStackEnvKeys,
  portainerStackName,
  portainerStackVolumes,
  portainerStagesWhen,
  portainerSwarmBindMountWarning,
  portainerSwarmPortainerAddonRefusal,
  portainerTarget,
  portainerWebhookHostname,
  type RenderedSwarmAddonStack,
  type RuntimeContext,
  releaseLimitMinutes,
  renderBackups,
  renderPortainerSwarmScheduleStack,
  renderStorage,
  renderSwarmAddonStack,
  renderSwarmScalerStack,
  type SwarmAddonRecord,
  siteHosts,
  snapshotParts,
  swarmAddonRecordIn,
  swarmAppVariable,
  swarmAutoscaleDisclosure,
  swarmOneShots,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  backupsBucketOf,
  controllerInstallIssues,
  type DeployPlan,
  type Requirements,
  snapshotOffsiteOf,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import { parse } from "yaml";
import { resolveSwarmAddonValues, type SwarmAddonValues } from "../addons/swarm-env";
import {
  isItsSwarmAddon,
  type SwarmAddonStep,
  swarmAddonRemovalNotes,
  swarmAddonSharing,
  swarmAddonStep,
  swarmSecretsLeftText,
} from "../addons/swarm-share";
import { type DeployedSwarmAddon, warnOfDownSwarmAddons } from "../addons/swarm-wait";
import { deploySetupCheck, provisionCheck, resumeCheck } from "../check/provision";
import { provisionUptime, type UptimeStep } from "../check/uptime";
import type { PhaseDeps } from "../context";
import { portainerNotes } from "../design/portainer";
import { requirePostgisArch } from "../design/postgres-extensions";
import { failureReason } from "../destroy/deletion";
import { builderBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { swarmEncryptionRefusal, swarmEncryptionWarnings } from "../own/swarm";
import { stageWords } from "../own/swarm-stages";
import {
  type PortainerSwarm,
  portainerSwarmStack,
  recordSwarmDataNode,
  requireSwarmStack,
  swarmConfigContents,
  swarmDataNode,
  swarmStackEnv,
  withSwarmStack,
  withSwarmTemplate,
} from "../portainer/swarm";
import { isPreviewsStack, requireNoPreviewsInPortainer } from "../previews/gate-neighbours";
import { readPendingRotation, unfinishedRotation } from "../rotate/values-pending";
import { planFile } from "../runners/words";
import { knownRecipients } from "../secrets/store";
import {
  type AppEnvironment,
  applyStackPlanAudited,
  approvalEntry,
  approveAndWriteRenderedFiles,
  deployBranchOf,
  desiredStacks,
  headStackTemplate,
  heldPreviousValues,
  infrastructureOutputs,
  inspectAudited,
  type PlanApproval,
  PlanRefusedError,
  type PortainerConnection,
  type ProjectEngine,
  pinnedPublicKey,
  portainerClientFor,
  recordedStack,
  type StorageLogin,
  setPortainerRecordsAddress,
  stateContents,
  stringOutput,
  writePlanIfChanged,
} from "../shared";
import { requireBasicAuthSecret } from "../shared/app-secrets";
import { STACK_FOLLOWS, STACK_PLAN } from "../shared/apply-command";
import {
  type DeployPause,
  deployPauseOf,
  namedPauseOf,
  readableDeployPause,
  rotationPauseRefusal,
} from "../shared/deploy-pause";
import { checkDockerFor32Bit, PORTAINER_DOCKER_HINT } from "../shared/docker-32bit";
import { codeOf, reasonOf } from "../shared/errors";
import { gitClient } from "../shared/github";
import type { TypedApproval } from "../shared/host-plan";
import { connectorFirst, tunnelChange } from "../shared/tunnel-connections";
import { placeOf, settleStopped } from "../snapshot/portainer";
import { portainerAdditionsNote } from "./additions";
import { reportServerAgent, serverAgentOf } from "./agent";
import { caddyRecordNote, deletedRecordHosts, requireCaddyRecords } from "./caddy-records";
import {
  type CloudflareSetup,
  cloudflareTokenMissing,
  type GitHubSetup,
  portainerCloudflare,
  setupCloudflare,
  setupGitHub,
} from "./credentials";
import { deploySetupDependabot } from "./dependabot";
import { deployBranchState, startDeployBranch } from "./deploy-branch";
import { DRILL_VOLUME, leftScratchVolumes } from "./drill-scratch";
import { onlyPlans, requireNewestValues, requireSameValues } from "./known-values";
import { checkOffsiteWrite, ownOffsiteOf } from "./offsite-check";
import {
  keepCertificateRequest,
  originTlsApply,
  originTlsNotes,
  portainerOriginTls,
  stackOriginTls,
} from "./origin-tls";
import { type PlanAndApplyResult, planAndApply } from "./plan-apply";
import { follows } from "./plan-steps";
import {
  ensurePortainerValueKey,
  portainerContainerUrl,
  portainerWebhookId,
  REGISTRY_TOKEN_VAR,
  REPOSITORY_TOKEN_VAR,
  requirePortainerConnection,
  requirePortainerToken,
  setPortainerOrigin,
  stackPlanFile,
} from "./portainer";
import { portainerDnsRecordNote, type RecoveryCopy } from "./publish";
import { deploymentFiles, deploymentRenderContext, readRequirements, recordedEdge } from "./render";
import {
  buildAppEnvironment,
  checkSecretsPlacement,
  PORTAINER_SECRETS_RECORD,
  portainerDeploySecrets,
  setDeploySecrets,
  stackGeneratedVariables,
} from "./secrets";
import { applySharedCloudflare, planSharedCloudflare } from "./shared-cloudflare";
import {
  describeStackPlan,
  hasAppStack,
  ROUTE_CHANGE_NOTE,
  recordConnection,
  requireNoStackBlockers,
  requireReplaceable,
  requireTokens,
  requireUsableFacts,
  type StackStepResult,
  sentTokens,
  switchesWebRoute,
} from "./stack-plan";
import { removeStaleRoot, uncommittedRemovals } from "./stale-root";
import {
  currentOutputs,
  deployBranchFor,
  deploymentRecord,
  deploySecretsStep,
  mergeDeploysNote,
  type ProvisionPhase,
  provisionEngine,
  publicOutputs,
  publishDeployment,
  reportPausedMerge,
  type SavedInfrastructureHashes,
  withLearnedZone,
} from "./steps";
import {
  applyBackups,
  applyStorage,
  bucketKeyOf,
  offsitePreflight,
  offsiteSetup,
  providerBucket,
  requireR2Cloudflare,
  requireStorageKey,
  storageLogin,
} from "./storage";
import {
  approveStepFlags,
  type StepApproval,
  type SwarmStepPlan,
  stepNotApprovedText,
  swarmStepFields,
} from "./swarm-steps";
import type {
  LaterPlan,
  PortainerServices,
  ProvisionOptions,
  ProvisionResult,
  ProvisionServices,
} from "./types";

/** What {@link provisionPortainer} gets from the shared provision flow. */
export interface PortainerFlowInput {
  plan: DeployPlan;
  requirements: Requirements | undefined;
  git: GitClient;
  phase: ProvisionPhase;
  /** The saved infrastructure plans the `--approve` hashes name (applied instead of planning). */
  saved: SavedInfrastructureHashes;
  /** Notes for the infrastructure approval, and the step that saves `opscrew dns`'s plan change. */
  extras: { approvalNotes?: readonly string[]; ready?: () => Promise<void> };
  /** The Cloudflare uptime Worker's step (`planProvisionUptime`), when there is one. */
  uptime: UptimeStep | undefined;
}

/** The values a stack plan sends, by where they go (secrets: never printed). */
interface StackValues {
  env: Record<string, string>;
  webhookId: string;
  updaterEnv?: Record<string, string>;
  tunnelToken?: string;
  repositoryToken?: string;
  registryToken?: string;
  /**
   * On a Swarm: the stack file provision commits (the plan binds its SHA-256) and the contents of
   * the stack's configs by name, which the plan creates.
   */
  swarm?: { stackFile: string; configs: Record<string, string> };
}

/** What is done when the deploy secrets cannot be stored: the stacks are already set up. */
const STACKS_SET_UP =
  "The app's stacks are set up in your Portainer; only the deploy secrets are not stored yet.";

/** Said when a stack plan changes nothing. */
const ALREADY_SET_UP = "Your Portainer is already set up as planned; nothing in it changes.";

/** How the app on a Docker Swarm starts again once the services of its stack `stack` were removed. */
const startsAgain = (stack: string) =>
  `Merge the pull request that OpsCrew opens: its deploy starts the app. When it opens none, open Stacks → ${stack} in Portainer and choose "Pull and redeploy" instead.`;

/** How a rotation ends whose computer is gone, in OpsCrew's guide. */
const ROTATION_GUIDE =
  "https://docs.opscrew.dev/docker-swarm/#when-the-computer-that-began-it-is-gone";

/** Said when GitHub didn't tell whether another computer's rotation holds the deploys. */
const rotationUnread = (reason: string) =>
  `OpsCrew couldn't tell whether \`opscrew rotate\` is changing one of the app's passwords on another computer, or stopped partway there: ${reason}. If so, this stack plan gives the app the old password again, which can lock the app out until that rotation ends on its own computer: with \`--undo\`, or by going on there with the values this plan gives the app. Without them it stops, or puts back what this plan changes. Make sure first that none is under way.`;

/** Said with the stack plan when this run's Cloudflare apply changed the stack Caddy's origin TLS. */
const ORIGIN_STACK_NOTE =
  "The Cloudflare plan applied in this run changed the origin protection of the stack's Caddy (its certificates), so the stack plan for your Portainer changed with it and needs its own approval (in scripts: run again with `--approve` and the stack plan's hash).";

/**
 * What of the app's site reaches its stack plan: the hostnames the stack's Caddy serves with
 * origin TLS and the origin certificate (public); `""` without origin TLS.
 */
function stackOrigin({ edge, values }: Awaited<ReturnType<typeof recordedEdge>>): string {
  const hostnames = edge.originTls?.hostnames;
  return hostnames === undefined ? "" : `${hostnames.join(" ")}\n${values.ORIGIN_TLS_CERT ?? ""}`;
}

/**
 * True when applying the Cloudflare plan changes the stack Caddy's origin TLS, and so its stack
 * plan: a new origin certificate, or the client certificate turned on for a hostname the site
 * does not serve with origin TLS yet (`serving`).
 */
export function bringsOriginTls(
  plan: Pick<SharedPlan, "changes">,
  serving: readonly string[],
): boolean {
  return plan.changes.some(
    (change) =>
      change.kind === "create-origin-certificate" ||
      (change.kind === "enable-client-certificate" &&
        change.hostnames.some((hostname) => !serving.includes(hostname))),
  );
}

/**
 * A sensitive output the stacks or the deploy secrets need, registered with the redactor. `done`
 * says what is already changed when it is missing (default: nothing in Portainer).
 */
function requiredOutput(
  deps: Pick<PhaseDeps, "redactor">,
  outputs: Record<string, unknown>,
  name: string,
  done = "Nothing in Portainer was changed.",
): string {
  const value = stringOutput(outputs, name);
  if (value === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The infrastructure state has no ${name.replaceAll("_", " ")}, which your Portainer's stacks or the deploy workflow need. ${done}`,
      {
        hint: "Run `opscrew provision` again; it plans what is missing. If the tunnel was deleted in the Cloudflare dashboard, the next plan creates a new one.",
      },
    );
  }
  deps.redactor.addLiteral(value, name);
  return value;
}

/** What {@link preparePortainerStacks} sets the app's stacks up with. */
export interface PortainerStacksInput {
  plan: DeployPlan;
  phase: PhaseName;
  /** The command a refused approval says to run again with `--approve <hash>`. */
  command: string;
  client: PortainerClient;
  /** How OpsCrew reaches the Portainer, recorded in `.opscrew/server.json` → `portainer`. */
  connection: PortainerConnection;
  valueKey: Uint8Array;
  /** What Portainer holds now (read-only). */
  facts: PortainerFacts;
  /** Reads Portainer again after a change (`detail`: why), stopping on what blocks the stacks. */
  inspect: (detail: string) => Promise<PortainerFacts>;
  github: { owner: string; repo: string };
  repositoryPrivate: boolean;
  /** The app's image is public on GitHub Container Registry (no registry entry). */
  publicImage: boolean;
  /** The stack template HEAD commits (`headStackTemplate`). */
  committed: string;
  replaceTokens?: ProvisionOptions["replaceTokens"];
  services: PortainerServices;
  /** The app's values, read once (also for the deploy secrets) and only when needed. */
  appEnvironment: () => Promise<AppEnvironment>;
  /**
   * With `snapshots.offsite`: the off-server copy's stack variables (`offsiteValues`), read once
   * and only when needed. Without it, those variables are empty.
   */
  offsite?: () => Promise<Record<string, string>>;
  /** The stack Caddy's origin TLS and its bundle as rendered: none until known. */
  origin: () => { tls?: RuntimeContext["originTls"]; bundle?: string };
  /**
   * Provision's: the Portainer host's Docker, which tells whether a container still uses a
   * scheduled drill's scratch volume the plan no longer has. The stack plan removes those none
   * uses; without it, none.
   */
  docker?: () => Pick<DockerClient, "listContainers">;
  /**
   * How OpsCrew reaches the host's Docker instead of through Portainer's Docker proxy (tests). It
   * reads and writes what an earlier restore noted in the app's snapshots volume.
   */
  transport?: () => DockerTransport;
  /**
   * On a Docker Swarm (`target.swarm`, required there): the node the app's data stays on
   * (`swarmDataNode`), recorded once the app stack exists. The app stack is then the Swarm stack,
   * its settings files `external` configs the plan creates first.
   */
  swarm?: PortainerSwarm;
  /**
   * Provision's: refuses while a rotation of the environment is unfinished, on this computer or
   * another. Asked after a stack plan's approval, before its first change, together with whether the
   * app's stack still runs with the values this run saw there: a rotation may have ended while the
   * approval waited, from any computer, and the plan would put the old values back.
   */
  requireNoRotation?: () => Promise<void>;
}

/** {@link PortainerStacksInput.transport} from provision's services. */
function hostTransport(services: ProvisionServices): Pick<PortainerStacksInput, "transport"> {
  const { docker } = services;
  return docker === undefined ? {} : { transport: () => docker(APP_SERVER) };
}

/** A scheduled dump drill's service in a stack file, and its period in seconds. */
const drillLoop = (service: string, every: string) => `drill-${service} ${every}`;

/**
 * The scheduled dump drills' loops `plan` gives the app's stack (029 research R28), each
 * `drill-<service> <period in seconds>`, when they differ from those of the committed stack template
 * `committed` (`""` before it is committed): the loops it adds or changes, which reach Portainer
 * with the deploy branch. Empty without a change, and when the plan has none (removing them clears
 * nothing). Each loop clears its own scratch data, so the stack plan of a run that brings them is
 * approved like a removal (`<app>-drill` typed). A template OpsCrew can't read counts as having
 * none.
 */
export function drillLoopChanges(plan: DeployPlan, committed: string): string[] {
  const every = plan.snapshots?.drills?.schedule;
  if (every === undefined) return [];
  const period = String(drillScheduleHours(every) * 3600);
  const prefix = `${portainerStackName(plan)}_`;
  const wanted = portainerStackVolumes(plan)
    .filter((volume) => volume.endsWith(DRILL_VOLUME))
    .map((volume) => volume.slice(prefix.length, -DRILL_VOLUME.length))
    .sort();
  let services: Record<string, { environment?: Record<string, unknown> } | null> = {};
  try {
    services = (parse(committed) as { services?: typeof services } | null)?.services ?? {};
  } catch {
    services = {};
  }
  const have = new Set(
    Object.entries(services)
      .filter(([name]) => name.startsWith("drill-"))
      .map(
        ([name, service]) => `${name} ${String(service?.environment?.OPSCREW_DRILL_EVERY ?? "")}`,
      ),
  );
  return wanted.every((service) => have.has(drillLoop(service, period))) ? [] : wanted;
}

/** What the stack plan's approval says of the scheduled dump drills `services` (by service). */
function drillLoopsText(plan: DeployPlan, services: readonly string[]): string {
  const when = drillSlotText(plan.snapshots?.drills?.schedule ?? "weekly");
  return [
    `With this provision the app's stack runs scheduled restore drills (snapshots.drills.schedule): ${listText(services.map((service) => `drill-${service}`))}, ${when}. They reach your Portainer with the deploy branch once this provision's pull request is merged.`,
    `Each one restores the latest scheduled snapshot's dump of its database into a scratch server of its own, with no network, counts its tables, then clears its scratch volume (${listText(services.map((service) => `${service}${DRILL_VOLUME}`))}); it reads the snapshots volume read-only, never touches the database's own container or volumes, holds no Portainer credential and stops after ${DRILL_LIMIT_SECONDS / 60} minutes. Anything with access to the host's Docker can go past these bounds.`,
  ].join(" ");
}

/** The scheduled drills' scratch volumes a setup stack plan removes (its `volumes` change). */
function scratchRemoval(stackPlan: StackPlan): string[] {
  const change = stackPlan.changes.find((item) => item.id === "volumes" && item.state === "change");
  return Array.isArray(change?.params.names) ? change.params.names : [];
}

/** A stack plan bound to the values it sends (which stay with {@link PortainerStacks}). */
export interface PlannedStacks {
  plan: StackPlan;
  hash: string;
  /** The plan as shown, with its hash. */
  details: string;
  /** How many of its changes change something. */
  changes: number;
}

/** The app's stacks in Portainer, from {@link preparePortainerStacks}. */
export interface PortainerStacks {
  /** The stack plan without values, already checked for blockers and missing tokens. */
  preliminary: StackPlan;
  /** The hash of the stack plan last shown. */
  shownHash(): string | undefined;
  /**
   * The stack plan bound to the values (`outputs`: the tunnels' tokens), shown and saved; stops
   * on blockers or missing tokens. Changes nothing.
   */
  plan(outputs: Record<string, unknown>): Promise<PlannedStacks>;
  /**
   * Applies a stack plan {@link plan} made in this run under an approval the caller holds, bound
   * to its hash (`approval`, recorded in the result; one with changes is refused without it), and
   * records what OpsCrew created; one without changes only records the connection.
   */
  apply(planned: PlannedStacks, approval?: ApprovalRecord): Promise<StackStepResult>;
  /**
   * The stack step: {@link plan} → with `planOnly`, nothing more; else `note` and `warning` →
   * `stack-apply` approval by its hash → {@link apply}.
   */
  step(
    outputs: Record<string, unknown>,
    options: { planOnly: boolean; note?: string; warning?: string },
  ): Promise<StackStepResult>;
}

/**
 * The app's stacks in the user's Portainer, as `opscrew provision` sets them up and a move
 * deploys them: the plan without values made and checked first (blockers, a token to replace that
 * there is none of, a token the first changes send that is not set), stopping before anything
 * changes; then {@link PortainerStacks.step} for each stack plan.
 */
export function preparePortainerStacks(
  deps: PhaseDeps,
  input: PortainerStacksInput,
): PortainerStacks {
  const { plan, client, valueKey, services, appEnvironment } = input;
  const target = portainerTarget(plan.target);
  const stackBranch = deployBranchOf(plan);
  const updater = target.redeploy === "updater";
  const imagePrivate = !input.publicImage;
  let { connection, facts } = input;
  const { swarm } = input;
  if ((target.swarm === true) !== (swarm !== undefined)) {
    throw new OpsCrewError(
      "INTERNAL",
      "OpsCrew deploys a Swarm stack only for a plan on a Docker Swarm, and with the node that keeps the app's data. Nothing in Portainer was changed.",
    );
  }
  /** The Swarm stack as this plan renders it, with the stack Caddy's origin TLS as known now. */
  const swarmStack = (dataNode: PortainerSwarm) => {
    const tls = input.origin().tls;
    return portainerSwarmStack(
      plan,
      {
        ...(dataNode.acmeEmail === undefined ? {} : { acmeEmail: dataNode.acmeEmail }),
        ...(tls === undefined ? {} : { originTls: tls }),
      },
      dataNode.dataNodeId,
    );
  };
  const desired = (
    fingerprints?: DesiredValueFingerprints,
    env?: StackValues["env"],
    scratch: readonly string[] = [],
  ): DesiredStacks => {
    const tls = input.origin().tls;
    const stacks: DesiredStacks = {
      ...desiredStacks(plan, {
        ...(env === undefined ? {} : { previousValues: heldPreviousValues(plan, env) }),
        connection,
        github: input.github,
        committed: input.committed,
        repositoryPrivate: input.repositoryPrivate,
        imagePrivate,
        ...(fingerprints !== undefined ? { fingerprints } : {}),
        ...(input.replaceTokens !== undefined ? { replaceTokens: input.replaceTokens } : {}),
        ...(tls !== undefined ? { originTls: tls } : {}),
      }),
      ...(scratch.length > 0 ? { scratchVolumes: [...scratch] } : {}),
    };
    return swarm === undefined
      ? stacks
      : withSwarmStack(stacks, swarmStack(swarm), heldPreviousValues(plan, env));
  };
  const preliminary = planStacks(facts, desired());
  requireNoStackBlockers(preliminary);
  requireReplaceable(
    input.replaceTokens !== undefined ? { replaceTokens: input.replaceTokens } : {},
    input.repositoryPrivate,
    imagePrivate,
  );
  // A token the first changes send must be set before anything changes.
  const preliminaryTokens = sentTokens(preliminary);
  requireTokens(
    {
      repository: preliminaryTokens.repository || input.replaceTokens?.repository === true,
      registry: preliminaryTokens.registry || input.replaceTokens?.registry === true,
    },
    {
      repository: Boolean(deps.env[REPOSITORY_TOKEN_VAR]?.trim()),
      registry: Boolean(deps.env[REGISTRY_TOKEN_VAR]?.trim()),
    },
    stackBranch,
  );

  let pin: string | undefined;
  const publicKeyPin = async (): Promise<string> => {
    pin ??= await pinnedPublicKey(
      deps,
      connection,
      services.inspectCertificate ?? inspectCertificate,
    );
    return pin;
  };
  // Every value is registered with the redactor where it is made (the app's environment, the
  // outputs, the webhook, the certificate's key and the tokens).
  const values = async (outputs: Record<string, unknown>): Promise<StackValues> => {
    const env = await appEnvironment();
    const origin = input.origin();
    const stackKeys = portainerStackEnvKeys(plan, {
      ...(origin.tls !== undefined ? { originTls: origin.tls } : {}),
      previousValues: heldPreviousValues(plan, env.values.app),
    });
    const basicAuthEntry = await requireBasicAuthSecret(deps, plan);
    const opscrew: Record<string, string | undefined> = {
      ...stackGeneratedVariables(plan, env.values),
      [PORTAINER_STACK_VARIABLES.tunnelToken]:
        target.web.mode === "tunnel" ? requiredOutput(deps, outputs, "tunnel_token") : undefined,
      [PORTAINER_STACK_VARIABLES.originTls]: origin.bundle,
      [PORTAINER_STACK_VARIABLES.basicAuth]: basicAuthEntry,
    };
    // The off-server copy's bucket, key and age recipient, which its `offsite` service reads.
    Object.assign(opscrew, await input.offsite?.());
    const out: Record<string, string> = {};
    let swarmFiles: StackValues["swarm"];
    if (swarm === undefined) {
      for (const key of stackKeys.app) out[key] = env.values.app[key] ?? "";
      for (const key of stackKeys.opscrew) out[key] = opscrew[key] ?? "";
    } else {
      // Exactly the Swarm stack's variables, none of OpsCrew's empty.
      const rendered = swarmStack(swarm);
      Object.assign(
        out,
        swarmStackEnv(
          rendered,
          { app: env.values.app, appNames: stackKeys.app, opscrew },
          heldPreviousValues(plan, env.values.app),
        ),
      );
      swarmFiles = { stackFile: rendered.stack.content, configs: swarmConfigContents(rendered) };
    }
    const webhookId = (await portainerWebhookId(deps, {
      create: true,
      ...(services.randomUUID !== undefined ? { randomUUID: services.randomUUID } : {}),
    })) as string;
    const result: StackValues = {
      env: out,
      webhookId,
      ...(swarmFiles === undefined ? {} : { swarm: swarmFiles }),
    };
    if (updater) {
      result.updaterEnv = {
        PORTAINER_WEBHOOK_URL: `${portainerContainerUrl(connection.url)}/api/stacks/webhooks/${webhookId}`,
        PORTAINER_PINNED_KEY: await publicKeyPin(),
      };
    } else {
      result.tunnelToken = requiredOutput(deps, outputs, "portainer_tunnel_token");
    }
    const repositoryToken = deps.env[REPOSITORY_TOKEN_VAR]?.trim();
    if (input.repositoryPrivate && repositoryToken) {
      deps.redactor.addLiteral(repositoryToken, REPOSITORY_TOKEN_VAR);
      result.repositoryToken = repositoryToken;
    }
    const registryToken = deps.env[REGISTRY_TOKEN_VAR]?.trim();
    if (imagePrivate && registryToken) {
      deps.redactor.addLiteral(registryToken, REGISTRY_TOKEN_VAR);
      result.registryToken = registryToken;
    }
    return result;
  };
  const fingerprints = (stack: StackValues): DesiredValueFingerprints => ({
    app: valueFingerprints(valueKey, stack.env),
    webhook: valueFingerprint(valueKey, "webhook", stack.webhookId),
    ...(updater
      ? { updater: valueFingerprints(valueKey, stack.updaterEnv ?? {}) }
      : { connector: valueFingerprints(valueKey, { TUNNEL_TOKEN: stack.tunnelToken ?? "" }) }),
    repositoryToken: valueFingerprint(valueKey, "repositoryToken", stack.repositoryToken ?? ""),
    registryToken: valueFingerprint(valueKey, "registryToken", stack.registryToken ?? ""),
  });

  /** The app stack's values by fingerprint, as this run read them, or sent them itself since. */
  let seen = recordedStack(connection, facts, "app")?.envFingerprints;
  const requireSeenValues = async (): Promise<void> => {
    const app = connection.created.stacks.find(({ role }) => role === "app");
    if (app === undefined || seen === undefined) return;
    const now = (await client.getStack(app.id))?.envFingerprints;
    if (Object.entries(seen).every(([name, value]) => now?.[name] === value)) return;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The values that the app's stack runs with in your Portainer changed since OpsCrew read them, for example in a rotation of its credentials, and this stack plan would put the ones from before back. OpsCrew did not apply it.",
      { hint: `Run \`${input.command}\` again: it plans from what runs there now.` },
    );
  };

  let stale = false;
  let shownHash: string | undefined;
  /** The values each planned stack plan sends, by the plan (never in the plan itself). */
  const sent = new WeakMap<StackPlan, StackValues>();
  let saidInUse = false;
  /** The drills' scratch volumes the stack plan removes: none a container still uses (said once). */
  const freeScratch = async (): Promise<string[]> => {
    if (input.docker === undefined) return [];
    const { free, inUse } = await leftScratchVolumes(
      plan,
      connection.created.volumes,
      input.docker,
    );
    if (inUse.length > 0 && !saidInUse) {
      saidInUse = true;
      const one = inUse.length === 1;
      deps.reporter.info(
        `The scheduled drills' scratch volume${one ? "" : "s"} ${listText(inUse)} ${one ? "stays" : "stay"} for now: a container still uses ${one ? "it" : "them"}, as ${one ? "its loop runs" : "their loops run"} until the deploy of the pull request that turns their schedule off. The next \`${input.command}\` after that deploy removes ${one ? "it" : "them"}.`,
      );
    }
    return free;
  };

  const planStep = async (outputs: Record<string, unknown>): Promise<PlannedStacks> => {
    if (stale) {
      facts = await input.inspect("after changing Portainer");
      stale = false;
    }
    const stack = await values(outputs);
    const stackPlan = planStacks(
      facts,
      desired(fingerprints(stack), stack.env, await freeScratch()),
    );
    const hash = stackPlanHash(stackPlan);
    shownHash = hash;
    await writeFileAtomic(
      stackPlanFile(deps.paths, hash),
      `${JSON.stringify(stackPlan, null, 2)}\n`,
      { mode: 0o600 },
    );
    const staged = deploysInStages(plan) ? ["", ...stagedDeployWords(plan)] : [];
    const details = [
      describeStackPlan(stackPlan, hash, facts.environment?.name, target),
      ...staged,
    ].join("\n");
    deps.reporter.info(details);
    requireNoStackBlockers(stackPlan);
    requireTokens(
      sentTokens(stackPlan),
      {
        repository: stack.repositoryToken !== undefined,
        registry: stack.registryToken !== undefined,
      },
      stackBranch,
    );
    sent.set(stackPlan, stack);
    const changes = stackPlan.changes.filter((change) => change.state === "change").length;
    return { plan: stackPlan, hash, details, changes };
  };

  /**
   * Before the app's containers are replaced: writes down that somebody ran the app on data a
   * restore left partly changed, which only those containers tell. Else the new ones would not start
   * on it, and the restore they'd be refused for would replace what the app wrote since.
   */
  const settleRestore = async (): Promise<void> => {
    const { created } = connection;
    if (!hasAppStack(created) || snapshotParts(plan).length === 0) return;
    const volume = portainerSnapshotsVolume(plan);
    if (!(facts.volumes ?? []).some(({ name }) => name === volume)) return;
    const { root, environment, app } = deps.paths;
    const flags = await commandFlags(root, environment, app);
    const docker = dockerClient(
      input.transport?.() ??
        client.dockerProxyTransport(target.environmentId, input.swarm?.dataNodeName),
    );
    const node =
      input.swarm === undefined
        ? {}
        : { node: { id: input.swarm.dataNodeId, name: input.swarm.dataNodeName } };
    try {
      await settleStopped(
        placeOf(client, docker, { plan, recorded: created.volumes, flags, ...node }),
      );
    } catch (error) {
      deps.reporter.warn(
        `OpsCrew could not check whether the app ran on data that an earlier restore left partly changed: ${deps.redactor.redact(reasonOf(error))}. If the app doesn't start, \`opscrew status${flags}\` says whether that is why.`,
      );
    }
  };

  /**
   * Says that nothing in Portainer changes. Its status tells nothing of services that someone removed
   * from the Swarm, and the plan never sends the stack again itself: until the next deploy, the
   * deploy branch may have the file from before.
   */
  const sayInPlace = (): void => {
    const stack = portainerStackName(plan);
    if (facts.swarmServices?.every((service) => service.stack !== stack) !== true) {
      deps.reporter.success(ALREADY_SET_UP);
      return;
    }
    deps.reporter.warn(
      `Your Portainer has the stack ${stack} as planned, but none of its services is on the Docker Swarm, so the app is down. ${startsAgain(stack)}`,
    );
  };

  const applyStep = async (
    planned: PlannedStacks,
    approval?: ApprovalRecord,
  ): Promise<StackStepResult> => {
    const { plan: stackPlan, hash } = planned;
    const stack = sent.get(stackPlan);
    if (stack === undefined) {
      throw new OpsCrewError("INTERNAL", "Only a stack plan this run planned is applied.");
    }
    if (planned.changes === 0) {
      sayInPlace();
      // Approved without a change in Portainer (scheduled drills, which the deploy brings): the app
      // stack's volumes it lists are recorded as an apply records them, their scratch among them.
      const app = stackPlan.changes.find((change) => change.id === "app-stack");
      const volumes = Array.isArray(app?.params.volumes) ? app.params.volumes : [];
      const recorded = connection.created;
      const created =
        approval?.approved === true &&
        hasAppStack(recorded) &&
        volumes.some((volume) => !recorded.volumes.includes(volume))
          ? { ...recorded, volumes: [...new Set([...recorded.volumes, ...volumes])].sort() }
          : undefined;
      connection = await recordConnection(deps, connection, {
        publicImage: input.publicImage,
        ...(created !== undefined ? { created } : {}),
        ...(hasAppStack(recorded) ? { appliedWeb: target.web } : {}),
      });
      if (swarm !== undefined && hasAppStack(recorded)) {
        await recordSwarmDataNode(deps.paths, swarm.dataNodeId);
      }
      return { plan: stackPlan, hash, applied: false };
    }
    if (approval?.approved !== true) {
      throw new OpsCrewError(
        "INTERNAL",
        "A stack plan with changes is applied only under an approval its caller holds.",
      );
    }
    if (input.requireNoRotation !== undefined) {
      await input.requireNoRotation();
      await requireSeenValues();
    }
    const sends = sentTokens(stackPlan);
    const secrets: ApplySecrets = {
      env: stack.env,
      webhookId: stack.webhookId,
      ...(stack.updaterEnv !== undefined ? { updaterEnv: stack.updaterEnv } : {}),
      ...(stack.tunnelToken !== undefined ? { tunnelToken: stack.tunnelToken } : {}),
      ...(sends.repository && stack.repositoryToken !== undefined
        ? { repositoryToken: stack.repositoryToken }
        : {}),
      ...(sends.registry && stack.registryToken !== undefined
        ? { registryToken: stack.registryToken }
        : {}),
    };
    deps.reporter.step(
      `Changing your Portainer (${plural(planned.changes, "change")}; a stack's first deploy can take a few minutes)`,
    );
    await settleRestore();
    stale = true;
    const result = await applyStackPlanAudited(deps, {
      client,
      plan: stackPlan,
      hash,
      options: {
        secrets,
        valueKey,
        again: input.command,
        // Portainer starts the app once the release command ended, which the plan may let take
        // longer.
        ...(services.wait !== undefined
          ? { wait: services.wait }
          : plan.app.releaseCommand !== undefined && plan.deploy.releaseTimeoutMinutes !== undefined
            ? { wait: { timeoutMs: (releaseLimitMinutes(plan) + 10) * 60_000 } }
            : {}),
        ...(stack.swarm !== undefined
          ? { swarmConfigs: stack.swarm.configs, stackFile: stack.swarm.stackFile }
          : {}),
      },
      phase: input.phase,
      // What OpsCrew created is recorded (with the route of an app stack it holds), also after
      // a failure part-way; the image's visibility once the apply is done.
      record: async (created, finished) => {
        connection = await recordConnection(deps, connection, {
          created,
          ...(finished ? { publicImage: input.publicImage } : {}),
          ...(hasAppStack(created) ? { appliedWeb: target.web } : {}),
        });
        // Once the app stack exists, its data is on the node: the pin never moves (L1).
        if (swarm !== undefined && hasAppStack(created)) {
          await recordSwarmDataNode(deps.paths, swarm.dataNodeId);
        }
      },
    });
    if (result.applied.includes("app-stack")) seen = fingerprints(stack).app;
    deps.reporter.success(
      `Changed your Portainer (${plural(result.applied.length, "change")} applied).`,
    );
    if (result.swarmConfigsInUse !== undefined && result.swarmConfigsInUse.length > 0) {
      deps.reporter.info(swarmConfigsInUseText(result.swarmConfigsInUse, input.command));
    }
    return {
      plan: stackPlan,
      hash,
      applied: result.applied.length > 0,
      approval,
    };
  };

  return {
    preliminary,
    shownHash: () => shownHash,
    plan: planStep,
    apply: applyStep,
    async step(outputs, { planOnly, note, warning }) {
      const planned = await planStep(outputs);
      const { hash } = planned;
      // Scheduled dump drills the run adds or changes, or their scratch volumes it removes: the
      // plan is approved like a removal then, even when nothing else in Portainer changes (the
      // drills reach it with the deploy branch).
      const loops = drillLoopChanges(plan, input.committed);
      const scratch = scratchRemoval(planned.plan);
      const typed =
        loops.length === 0 && scratch.length === 0 ? undefined : drillName(plan.app.name);
      const confirm = typed === undefined ? "" : ` --confirm ${typed}`;
      const scratchWords = `the scheduled drills' scratch volume${scratch.length === 1 ? "" : "s"}`;
      if (planned.changes === 0 && typed === undefined) {
        if (!planOnly) return applyStep(planned);
        sayInPlace();
        return { plan: planned.plan, hash, applied: false };
      }
      if (planOnly) {
        const what =
          loops.length > 0 ? "brings scheduled restore drills" : `removes ${scratchWords}`;
        deps.reporter.info(
          `Saved the stack plan (hash ${hash}); nothing in Portainer was changed.${typed === undefined ? "" : ` It ${what}, so a script approves it with --approve ${hash}${confirm}.`}`,
        );
        return {
          plan: planned.plan,
          hash,
          applied: false,
          ...(typed === undefined ? {} : { typed: { phrase: typed, deletes: scratch.length > 0 } }),
        };
      }
      if (note !== undefined) deps.reporter.info(note);
      if (warning !== undefined) deps.reporter.warn(warning);
      const typedText = [
        ...(loops.length > 0 ? [drillLoopsText(plan, loops)] : []),
        ...(scratch.length > 0
          ? [
              `Removing ${scratchWords} ${listText(scratch)} deletes no data: each drill run clears it, and the loop that used it is gone.`,
            ]
          : []),
        `Typing ${typed} approves ${loops.length > 0 ? "them" : "it"}.`,
      ].join(" ");
      const approval = await deps.approvals.request({
        kind: "stack-apply",
        title: `Apply the stack plan to your Portainer (${plural(planned.changes, "change")})${loops.length > 0 ? ", with scheduled restore drills" : ""}${scratch.length > 0 ? `, removing ${scratchWords}` : ""}`,
        details: typed === undefined ? planned.details : `${planned.details}\n${typedText}`,
        planHash: hash,
        ...(typed === undefined ? {} : { allowDestroy: true, confirmPhrase: typed }),
      });
      if (!approval.approved) {
        throw new PlanRefusedError({
          plan: "stack plan",
          ...(approval.reason ? { reason: approval.reason } : {}),
          unchanged: "Nothing in Portainer was changed.",
          hint: `To apply it later without prompts, run: ${input.command} --approve ${hash}${confirm}`,
        });
      }
      await deps.approvals.assertApprovedStackPlan(
        hash,
        typed === undefined ? undefined : { allowDestroy: true },
      );
      return applyStep(planned, approval);
    },
  };
}

/**
 * Reads the user's Portainer through `client`, read-only and audited (`detail`: why), stopping on
 * what blocks the app's stacks (its hints run `command` again, default `opscrew provision`).
 */
export function portainerInspect(
  deps: PhaseDeps,
  client: PortainerClient,
  input: { plan: DeployPlan; phase: PhaseName; command?: string },
): (detail?: string) => Promise<PortainerFacts> {
  const { plan, phase, command } = input;
  const target = portainerTarget(plan.target);
  return async (detail) => {
    const facts = await inspectAudited(deps, client, {
      plan,
      target,
      step: "Inspecting your Portainer (read-only)",
      phase,
      ...(detail !== undefined ? { detail } : {}),
    });
    requireUsableFacts(facts, target, command);
    if (facts.environment?.arch === "arm64") {
      requirePostgisArch(plan.services, "arm64", "your Portainer host", {
        planFile: planFile(plan),
        command: command ?? "opscrew provision",
        unchanged: "Nothing was changed.",
      });
    }
    return facts;
  };
}

/**
 * The user's Portainer reached with the pinned certificate and `token`, values fingerprinted with
 * the local value key, and read-only inspected; `inspect` reads it again ({@link portainerInspect}).
 * A move to another Cloudflare account reaches it this way for the connectors beside the current
 * ones.
 */
export async function connectPortainer(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    connection: PortainerConnection;
    token: string;
    services: PortainerServices;
    phase: PhaseName;
    /** The command a stop on what blocks the stacks says to run again (default provision). */
    command?: string;
  },
) {
  const { plan, connection, token, services, phase, command } = input;
  const valueKey = await ensurePortainerValueKey(deps, services.randomBytes);
  const client = portainerClientFor(deps, {
    connection,
    token,
    client: services.client,
    valueKey,
  });
  const inspect = portainerInspect(deps, client, {
    plan,
    phase,
    ...(command === undefined ? {} : { command }),
  });
  return { connection, valueKey, client, inspect, facts: await inspect() };
}

/**
 * Said when the app's old Swarm configs `names` stay because a service still uses them (Docker
 * refused to remove them): the next run of `command` removes them.
 */
export function swarmConfigsInUseText(names: readonly string[], command: string): string {
  const one = names.length === 1;
  return `The Swarm config${one ? "" : "s"} ${listText(names)} ${one ? "stays" : "stay"} for now: a service still ${one ? "uses it" : "uses them"} while Swarm finishes the update. The next \`${command}\` removes ${one ? "it" : "them"}.`;
}

/**
 * On a Docker Swarm (`target.swarm`): the node the app's data stays on (`swarmDataNode`, which
 * refuses a node other than the recorded one before anything changes) and the stack Caddy's ACME
 * email, as the deployment's render takes it. `undefined` on a standalone environment.
 * Stops when the app's networks there are not encrypted as the plan asks.
 */
async function portainerSwarm(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    facts: PortainerFacts;
    client: PortainerClient;
    /** Read only on a Swarm. */
    requirements: () => Promise<Requirements | undefined>;
    command: string;
  },
): Promise<PortainerSwarm | undefined> {
  const { plan, client, command } = input;
  const { swarm, environmentId } = portainerTarget(plan.target);
  if (swarm !== true) return undefined;
  const requirements = await input.requirements();
  const dataNodeId = await swarmDataNode(deps.paths, plan, input.facts, command);
  const dataNodeName = await client.swarmNodeName(environmentId, dataNodeId);
  const stack = portainerStackName(plan);
  const networks: { name: string; encrypted: boolean }[] = [];
  for (const network of ["edge", "internal", "status"]) {
    const live = await client.networkInspect(environmentId, `${stack}_${network}`, dataNodeName);
    if (live !== undefined) networks.push({ name: live.name, encrypted: live.encrypted === true });
  }
  const encryption = swarmEncryptionRefusal(
    plan,
    networks,
    `To change it, open the environment in Portainer and remove the app's services (${stack}_…), then its networks (${listText(networks.map(({ name }) => name))}). Keep the stack itself, which holds the app's values, and its volumes, which hold the data. The app is down until the next deploy has finished. Then run \`${command}\` again. ${startsAgain(stack)}`,
  );
  if (encryption !== undefined) throw encryption;
  return {
    dataNodeId,
    dataNodeName,
    ...(requirements?.contactEmail ? { acmeEmail: requirements.contactEmail } : {}),
  };
}

/** What {@link recordedPortainerStacks} sets the app's stacks up from. */
export interface RecordedStacksInput {
  plan: DeployPlan;
  phase: PhaseName;
  /** The command a refusal says to run again. */
  command: string;
  services: ProvisionServices;
  portainer: PortainerServices;
  /** The Portainer reached and inspected ({@link portainerInspect}). */
  connected: Pick<PortainerStacksInput, "connection" | "client" | "valueKey" | "facts" | "inspect">;
  github: GitHubSetup;
  /** The Cloudflare account of an R2 bucket. */
  cloudflare: Pick<CloudflareSetup, "accountId"> | undefined;
  /** The recorded edge (`recordedEdge`), whose origin TLS the stack's Caddy serves. */
  site: Awaited<ReturnType<typeof recordedEdge>>;
  publicImage: boolean;
  /** Read by `opscrew rotate`, whose own unfinished rotation does not stop it. */
  rotating?: true;
  /** Changes the app's values before any plan binds them: a rotation's new values. */
  rewrite?: (environment: AppEnvironment) => AppEnvironment;
  /**
   * The buckets' keys instead of the ones this computer keeps (the app's bucket's and the
   * off-server copies'): a move to another Cloudflare account gives that account's.
   */
  keys?: { storage?: StorageLogin; offsite?: StorageLogin };
}

/**
 * The app's stacks in the user's Portainer as the last `opscrew provision` set them up, changing
 * nothing: GitHub's repository, the committed stack template, the app's values (read once, when
 * needed, the bucket keeping its key), the off-server copy's variables (its bucket and key stay;
 * with no recovery copy's age key yet it stops, as only provision makes that key), and the stack
 * Caddy's origin TLS from the recorded edge, registered with the redactor. Used by
 * {@link portainerStacksFor} (rotate) and retarget's Portainer side. Provision does not call it:
 * there each of these inputs is made at its own step, between changes (the stack Caddy's origin
 * TLS after the Cloudflare apply, the bucket's key after its plan, the off-server copy with the
 * recovery key it makes), so only {@link connectPortainer} and {@link preparePortainerStacks} are
 * shared.
 */
export async function recordedPortainerStacks(
  deps: PhaseDeps,
  input: RecordedStacksInput,
): Promise<PortainerStacks> {
  const { plan, command, services, github, cloudflare, connected } = input;
  const already = "Nothing in your Portainer was changed.";
  const bucket = providerBucket(plan);
  let environment: AppEnvironment | undefined;
  const appEnvironment = async () => {
    if (environment === undefined) {
      const key =
        bucket === undefined
          ? undefined
          : (input.keys?.storage ??
            (await requireStorageKey(deps, plan, services, { command, already })));
      const built = await buildAppEnvironment(deps, plan, services, undefined, {
        portainer: true,
        ...(input.rotating === undefined ? {} : { rotating: input.rotating }),
        ...(key === undefined ? {} : { storage: storageLogin(plan, key, cloudflare) }),
      });
      environment = input.rewrite?.(built) ?? built;
    }
    return environment;
  };
  let offsiteValues: Promise<Record<string, string>> | undefined;
  const offsiteStack = () => {
    offsiteValues ??= offsiteSetup(deps, plan, services, {
      key: input.keys?.offsite,
      cloudflare,
      command,
      already,
    }).then((setup) => setup.values);
    return offsiteValues;
  };
  const tls = input.site.edge.originTls;
  const bundle = tls === undefined ? undefined : portainerOriginTls(input.site.values);
  if (bundle !== undefined) deps.redactor.addLiteral(bundle, "origin-tls");
  const repository = await github.api.getRepo(github.owner, github.repo);
  const swarm = await portainerSwarm(deps, {
    plan,
    facts: connected.facts,
    client: connected.client,
    requirements: () => readRequirements(deps),
    command,
  });
  return preparePortainerStacks(deps, {
    plan,
    phase: input.phase,
    command,
    ...connected,
    ...(swarm === undefined ? {} : { swarm }),
    github,
    repositoryPrivate: repository.private,
    publicImage: input.publicImage,
    committed: await headStackTemplate(deps, plan),
    services: input.portainer,
    ...hostTransport(services),
    appEnvironment,
    ...(snapshotOffsiteOf(plan) !== undefined ? { offsite: offsiteStack } : {}),
    origin: () => ({
      ...(tls !== undefined ? { tls } : {}),
      ...(bundle !== undefined ? { bundle } : {}),
    }),
  });
}

/** The app's stacks of {@link portainerStacksFor}, with the outputs their values need. */
export interface PortainerStacksSetup {
  stacks: PortainerStacks;
  /** The infrastructure state's outputs (the tunnels' tokens); `{}` when the stacks need none. */
  outputs: Record<string, unknown>;
}

/**
 * For `opscrew rotate` (whose own unfinished rotation does not stop it): the app's stacks in the
 * user's Portainer as the last `opscrew provision` set them up ({@link recordedPortainerStacks}),
 * without changing anything (no Cloudflare, bucket or infrastructure plan), with the tunnels'
 * tokens from the infrastructure state. Every value is registered with the redactor.
 * @throws OpsCrewError as provision's preconditions: Portainer's token or connection, GitHub,
 * Cloudflare for an R2 bucket, the storage key, the recovery copy's age key for the off-server
 * copy, or what blocks the stacks.
 */
export async function portainerStacksFor(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  options: {
    phase: PhaseName;
    /** The command a refusal says to run again. */
    command: string;
    rewrite?: (environment: AppEnvironment) => AppEnvironment;
    keys?: RecordedStacksInput["keys"];
  },
): Promise<PortainerStacksSetup> {
  const target = portainerTarget(plan.target);
  const connection = await requirePortainerConnection(deps, plan);
  const token = requirePortainerToken(deps);
  const github = await setupGitHub(deps, gitClient(deps), services);
  const cloudflare =
    providerBucket(plan)?.provider === "r2" || snapshotOffsiteOf(plan)?.provider === "r2"
      ? await setupCloudflare(deps, plan, services)
      : undefined;
  const portainer = services.portainer ?? {};
  const connected = await connectPortainer(deps, {
    plan,
    connection,
    token,
    services: portainer,
    phase: options.phase,
  });
  const stacks = await recordedPortainerStacks(deps, {
    ...options,
    plan,
    services,
    portainer,
    connected,
    github,
    cloudflare,
    site: await recordedEdge(deps, plan),
    publicImage: connection.publicImage ?? false,
    rotating: true,
  });
  // The tunnels' tokens, read from the state only when a stack needs one.
  const tokens = target.web.mode === "tunnel" || target.redeploy === "cloudflare";
  const outputs = tokens
    ? await provisionEngine(deps, plan, { services }).then(({ engine, env }) =>
        engine.output(join(deps.paths.root, plan.infra.dir), { env }).catch(() => ({})),
      )
    : {};
  return { stacks, outputs };
}

/**
 * Compares the values the app's stack runs with, by their fingerprints, with this computer's: none
 * is replaced unseen (#580). Answers what the user confirmed.
 */
export function requireStackValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    /** The fingerprints of the stack's variables; `undefined` without a stack. */
    running: Readonly<Record<string, string>> | undefined;
    valueKey: Parameters<typeof valueFingerprint>[0];
    again: string;
    planOnly: boolean | undefined;
  },
): Promise<readonly string[]> {
  const { running, valueKey, again, planOnly } = input;
  const variables = portainerSecretVariables(plan);
  return requireSameValues(deps, plan, {
    again,
    planOnly,
    where: "in your Portainer",
    seen: ({ variable, service, secret }, kept) => {
      // By its name in the stack: standalone, no app variable has another one there.
      const name =
        variable === undefined
          ? variables.find((one) => one.service === service && one.secret === secret)?.variable
          : swarmAppVariable(variable);
      const held = name === undefined ? undefined : running?.[name];
      if (name === undefined || held === undefined) return "none";
      return kept !== undefined && held === valueFingerprint(valueKey, name, kept)
        ? "same"
        : "other";
    },
  });
}

/** What the approval says of a plan whose deploys go in stages, as the deploy workflow does them. */
export function stagedDeployWords(plan: DeployPlan): string[] {
  const oneStep =
    "goes in one step: it starts beside the one-time setups, may restart until they are done, and also starts when one fails";
  const when = portainerStagesWhen(plan);
  if (when === "never") {
    return [
      `The app has no domain, so GitHub can't learn when its one-time setups (${swarmOneShots(plan).join(", ")}) are done. Each new version ${oneStep}.`,
    ];
  }
  return [
    "Before each new version starts, the deploy workflow has these done, in this order:",
    ...stageWords(plan),
    "If one of them fails, the version that runs goes on, and the new one isn't started.",
    ...(when === "always"
      ? []
      : [
          `This needs GitHub to reach the site at ${plan.dns.domain}. ${
            plan.app.releaseCommand === undefined
              ? `When it can't, that new version ${oneStep}.`
              : "When it can't, the workflow stops before it changes anything."
          }`,
        ]),
  ];
}

/**
 * `opscrew provision` for the user's Portainer (plan.md §5): preconditions (Portainer's token and
 * connection, GitHub, Cloudflare when the plan has a tunnel) → connect with the pinned certificate
 * (a changed certificate stops plainly) → inspect read-only → stop on blocking findings (including
 * the steps for a limited token without a registry entry) → with a Cloudflare root, the
 * Cloudflare plan of OpsCrew's shared rule and Zero Trust organization, its `cloudflare-apply`
 * approval by its hash and apply → render and write the files → the app's bucket at a provider
 * (the `storage` root: its own plan and `iac-apply` approval; R2's key comes after it) → the
 * infrastructure plan
 * (Cloudflare only), its policies, `iac-apply` approval and apply, when the plan has a
 * Cloudflare root → the `opscrew-deploy` branch with a placeholder (`git-push`
 * approval) when the app stack is new → the stack plan, bound to the values it sends by their
 * keyed fingerprints → `stack-apply` approval by its hash (`--yes` never grants it) → apply with
 * the secrets → record what OpsCrew created in `.opscrew/server.json` (also when the apply stopped
 * part-way) → the deploy secrets → the deploy pull request. No secret or Portainer address reaches
 * a plan, the output, the audit log, a file in the repository or the pull request.
 *
 * `--plan-only` shows the plans and their hashes and changes nothing (the stack plan follows the
 * infrastructure apply when it needs a tunnel's token that does not exist yet, and the Cloudflare
 * apply when its Caddy needs the origin certificate that plan creates); `--approve` names
 * the infrastructure plan's hash, the Cloudflare plan's and the stack plan's (the approval handler
 * grants the latter two). The stack plan is made after the Cloudflare apply, with the stack Caddy's
 * origin TLS as Cloudflare then has it, as in a single run: when that apply changed it, the stack
 * plan has a new hash, which the hash shown before does not approve, so a script stops at it
 * before anything in Portainer changes.
 */
export async function provisionPortainer(
  deps: PhaseDeps,
  options: ProvisionOptions,
  input: PortainerFlowInput,
): Promise<ProvisionResult> {
  const services = options.services ?? {};
  const portainerServices = services.portainer ?? {};
  const { git, phase, saved } = input;
  const command = `opscrew ${phase}`;
  const root = deps.paths.root;
  let plan = input.plan;
  /** The branch Portainer builds the app stack from. */
  const stackBranch = deployBranchOf(plan);
  const target = portainerTarget(plan.target);
  const cloudflareRoot = portainerCloudflare(plan) ?? {
    appTunnel: false,
    webhook: false,
    originTls: false,
    records: false,
    appAccess: false,
  };
  const hasRoot =
    cloudflareRoot.appTunnel ||
    cloudflareRoot.webhook ||
    cloudflareRoot.records ||
    cloudflareRoot.appAccess;
  // The app's bucket at a provider, and the off-server copies' bucket (`snapshots.offsite`): one on
  // R2 needs the plan's Cloudflare account.
  const bucket = providerBucket(plan);
  const offsite = snapshotOffsiteOf(plan);
  const usesCloudflare =
    hasRoot || cloudflareRoot.originTls || bucket?.provider === "r2" || offsite?.provider === "r2";
  // The stack's variables, before anything else: an app variable a stack cannot hold, or a
  // service that needs a setting of the Docker host, stops here.
  portainerStackEnvKeys(plan);
  // On a Docker Swarm, what its stack cannot carry (FR-7509), the stack Caddy's origin TLS
  // included, stops before anything is planned in Cloudflare.
  requireSwarmStack(plan);

  // 1. Preconditions: Portainer's token and connection, GitHub, Cloudflare when the plan has a
  // tunnel or an R2 bucket.
  deps.reporter.step(
    usesCloudflare
      ? "Checking your Portainer, Cloudflare and GitHub access"
      : "Checking your Portainer and GitHub access",
  );
  const connection = await requirePortainerConnection(deps, plan);
  if (target.redeploy === "cloudflare" && new URL(connection.url).pathname !== "/") {
    // The tunnel's route sends Portainer's hostname to an origin without a path.
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Redeploys through Cloudflare reach Portainer's webhook through a Cloudflare Tunnel route, which cannot add a path, and the Portainer address OpsCrew has for this project includes one. Nothing was changed.",
      {
        hint: "Run `opscrew interview` and give Portainer's root address (for example its own port, https://<host>:9443, without a path), or choose the updater for redeploys; then run `opscrew design` and `opscrew provision` again.",
      },
    );
  }
  const token = requirePortainerToken(deps);
  const github = await setupGitHub(deps, git, services);
  // OpsCrew's agent runs on servers only: with its token, say why there is none here.
  reportServerAgent(deps, await serverAgentOf(deps, plan, github));
  const account = usesCloudflare ? await setupCloudflare(deps, plan, services) : undefined;
  if (hasRoot && account === undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", "This plan needs a domain on Cloudflare.", {
      hint: "Run `opscrew interview` and `opscrew design` again.",
    });
  }
  requireR2Cloudflare(plan, account);
  // What the Cloudflare root and OpsCrew's shared Cloudflare plan work with: only a plan with a
  // tunnel, or with the stack Caddy's origin TLS, has them (an R2 bucket alone needs only the
  // account).
  const cloudflare = hasRoot || cloudflareRoot.originTls ? account : undefined;
  // A Hetzner or Spaces bucket is created with the user's key, so it is needed now (R2's comes
  // after its bucket, as a token limited to it).
  const storageKey =
    bucket !== undefined && bucket.provider !== "r2"
      ? await requireStorageKey(deps, plan, services, {
          command,
          ...(options.rotateStorageKey === true ? { rotate: true } : {}),
        })
      : undefined;
  // The off-server copies' bucket likewise, and the age key the copies are encrypted to, or what
  // makes it, before any change (D16).
  const { key: offsiteKey, recovery } = await offsitePreflight(deps, plan, services, {
    command,
    planOnly: options.planOnly,
    recovery: options.recovery,
    ...(options.rotateStorageKey === true ? { rotate: true } : {}),
  });
  // 2. Connect with the pinned certificate, inspect read-only, stop on what blocks the deploy.
  const { valueKey, client, inspect, facts } = await connectPortainer(deps, {
    plan,
    connection,
    token,
    services: portainerServices,
    phase,
  });
  await checkDockerFor32Bit(deps, plan, facts.environment?.dockerVersion, {
    where: "Your Portainer's host",
    command,
    hint: PORTAINER_DOCKER_HINT,
  });
  // B5-R2 / B1-R3: enforce Constitution I / ADR 0042 Swarm autoscaler preconditions BEFORE
  // `--plan-only` returns and BEFORE any Cloudflare, GitHub, or Portainer mutation, using the
  // unfiltered stack list so previews' stacks and `opscrew-runner-<other>` stacks are caught.
  if (target.swarm === true) {
    const allStacks = await client.listStacks(target.environmentId);
    requireValidPortainerSwarmAutoscale(plan, allStacks);
    // Previews of an own Swarm that Portainer manages too are no stacks of Portainer's: their
    // services tell.
    const services = (facts.swarmServices ?? []).flatMap(({ stack }) => stack ?? []);
    await requireNoPreviewsInPortainer(deps, plan, {
      stacks: [...allStacks.map(({ name }) => name), ...services],
      place: connection,
      admin: facts.user?.role === "admin",
      again: `${command}${await commandFlags(root, deps.paths.environment, deps.paths.app)}`,
    });
  }
  // The values the app's stack runs with, by their fingerprints: none is replaced unseen (#580).
  const running = (
    recordedStack(connection, facts, "app") ??
    facts.stacks.find((stack) => stack.name === portainerStackName(plan))
  )?.envFingerprints;
  /** Why GitHub didn't tell whether another computer's rotation holds the deploys, if it didn't. */
  let unread: string | undefined;
  // An unfinished rotation gave the stack other values than this computer keeps, or will: one of
  // this computer's, or another's, which pauses the deploys in GitHub from before its first change.
  // The Cloudflare Access token's pauses them too, but gives the app no value, and may need a
  // provision before it can go on.
  const requireNoRotation = async (unchanged: string) => {
    const { environment } = deps.paths;
    const flags = await commandFlags(root, environment, deps.paths.app);
    const rotation = await readPendingRotation(deps);
    if (rotation !== undefined) {
      throw unfinishedRotation(
        rotation,
        environment,
        flags,
        `and provision would give the app values the rotation is replacing. ${unchanged}`,
      );
    }
    let pause: DeployPause | undefined;
    try {
      pause = await deployPauseOf(github, plan);
    } catch (error) {
      // A token that may not read it, or a GitHub that doesn't answer, is only warned about.
      const code = codeOf(error);
      if (code !== "PROVIDER_ERROR" && !code.startsWith("CREDENTIALS_")) throw error;
      unread ??= failureReason(error);
    }
    if (pause?.reason !== "rotation") return;
    if (namedPauseOf(pause.hash, environment, plan.app.name) !== undefined) return;
    const refusal = await rotationPauseRefusal(deps, {
      plan,
      environment: checkEnvironmentKey(plan),
      pause,
      flags,
      why: `and provision would give the app values that rotation (${pause.hash.slice(0, 12)}) is replacing. ${unchanged}`,
      command: `${command}${flags}`,
    });
    throw new OpsCrewError("PHASE_PRECONDITION", refusal.message, {
      hint: `${refusal.hint} If that computer is gone, end the rotation by hand: ${ROTATION_GUIDE}`,
    });
  };
  await requireNoRotation("Nothing was changed.");
  const sets = await requireStackValues(deps, plan, {
    running,
    valueKey,
    again: command,
    planOnly: options.planOnly,
  });
  if (options.secrets !== false) {
    const { planOnly } = options;
    await requireNewestValues(deps, plan, github, {
      again: command,
      planOnly,
      sets,
      mayRefuse: onlyPlans(options),
    });
  }
  // On a Swarm, the node the app's data stays on, before anything changes.
  const swarm = await portainerSwarm(deps, {
    plan,
    facts,
    client,
    requirements: async () => input.requirements,
    command,
  });
  if (swarm !== undefined && facts.environment?.swarm?.id !== undefined) {
    await refuseForeignSwarmStacks(client, plan, {
      environmentId: target.environmentId,
      swarmId: facts.environment.swarm.id,
    });
  }
  for (const warning of swarmEncryptionWarnings(plan)) deps.reporter.warn(warning);
  // The app's own additions: a Portainer stack has none yet (said when there is a file).
  await portainerAdditionsNote(deps);
  // The stack Caddy's origin TLS, planned against what the stack serves now (its file and the
  // fingerprint of its values in Portainer).
  const tls =
    cloudflare === undefined
      ? undefined
      : await stackOriginTls(deps, { plan, cloudflare, connection, facts, valueKey });
  // OpsCrew's shared Cloudflare change (also the removal of this app's hostnames from a zone it
  // no longer uses, for example after leaving web mode tunnel), with the stack Caddy's origin TLS
  // and the zone's minimum TLS, planned read-only now and applied before the infrastructure plan.
  const shared = await planSharedCloudflare(deps, {
    services,
    plan,
    cloudflare,
    command,
    tls: { ...(tls !== undefined ? { tls: tls.desired } : {}), minTls: true },
    ...(tls !== undefined ? { notes: originTlsNotes(tls, undefined) } : {}),
  });
  if (tls !== undefined && shared?.main !== undefined) {
    await keepCertificateRequest(deps, tls, shared.main.plan);
  }
  const repository = await github.api.getRepo(github.owner, github.repo);
  const commits = !(options.planOnly && saved.apply === undefined && saved.removal === undefined);
  // Where the deploy secrets live, before anything is rendered (a plan-only run asks GitHub nothing).
  plan = await checkSecretsPlacement(deps, github, plan, { command, phase, planOnly: !commits });
  const deployBranch = await deployBranchFor(deps, {
    git,
    github,
    plan,
    phase,
    commits,
    push: options.push !== false,
  });
  await input.extras.ready?.();
  const learned = withLearnedZone(deps, plan, cloudflare, command);
  plan = learned.plan;
  const dir = join(root, plan.infra.dir);
  // The engine, made when this run first needs it. Portainer's address reaches it only as set
  // below (`TF_VAR_portainer_origin`), never from this computer's environment.
  let setup: ProjectEngine | undefined;
  const engineSetup = async (): Promise<ProjectEngine> => {
    if (setup === undefined) {
      setup = await provisionEngine(deps, plan, options);
      delete setup.env.TF_VAR_portainer_origin;
      // The app's records OpsCrew manages (a move adopted them) point at the Portainer host's
      // public address, which OpsCrew keeps in its local state, never in a file.
      await setPortainerRecordsAddress(deps.paths, plan, setup.env);
    }
    return setup;
  };
  // Without a Cloudflare root, an earlier setup's Cloudflare resources in the state are removed
  // later in this run; that needs the Cloudflare token, so its absence stops here. An earlier
  // setup counts only while the state holds managed resources (a removal leaves an empty state,
  // encrypted or not); outputs alone are no infrastructure.
  let removal = false;
  if (!hasRoot) {
    const contents = await stateContents(
      deps,
      tfstateFile(deps.paths),
      async () => (await engineSetup()).engine,
    );
    if (contents === "unknown") {
      // A state the engine cannot list: its outputs, if it can read them (an apply writes them).
      const { engine, env } = await engineSetup();
      const held = await infrastructureOutputs(deps, plan, {
        engine: async () => engine,
        engineEnv: env,
      });
      removal = held !== undefined && Object.keys(held).length > 0;
    } else {
      removal = contents === "resources";
    }
    if (removal && !deps.env.CLOUDFLARE_API_TOKEN?.trim()) throw cloudflareTokenMissing(deps);
  }

  // Visitors lose the current route when the earlier setup's Cloudflare resources go, or the app
  // is served another way than now: said once this run is done.
  const routeChanges = removal || switchesWebRoute(target, connection);

  const updater = target.redeploy === "updater";
  /** The stack Caddy's origin TLS as rendered (known once the Cloudflare change is applied). */
  let siteOrigin: RuntimeContext["originTls"];
  /** Its certificate bundle, when the stack's Caddy serves it. */
  let originBundle: string | undefined;
  // The app's values (with the bucket's key), read once and only when needed.
  let environment: AppEnvironment | undefined;
  const appEnvironment = async () => {
    if (environment === undefined) {
      const key =
        bucket === undefined
          ? undefined
          : (storageKey ??
            (await requireStorageKey(deps, plan, services, {
              command,
              already: `The bucket ${bucket.bucket} exists; nothing in your Portainer was changed.`,
              ...(account?.accountId === undefined ? {} : { account: account.accountId }),
              ...(options.rotateStorageKey === true ? { rotate: true } : {}),
            })));
      environment = await buildAppEnvironment(deps, plan, services, undefined, {
        portainer: true,
        ...(key === undefined ? {} : { storage: storageLogin(plan, key, account) }),
      });
    }
    return environment;
  };
  /** The Portainer host's Docker, through Portainer's Docker proxy. */
  const hostDocker = () =>
    dockerClient(
      services.docker?.(APP_SERVER) ??
        client.dockerProxyTransport(target.environmentId, swarm?.dataNodeName),
    );
  // The off-server copy's stack variables, made once and only when needed: with the recovery
  // copy's age key, which this makes first when there is none yet (D11), for the pull request.
  let recoveryCopy: RecoveryCopy | undefined;
  let offsiteStackValues: Promise<Record<string, string>> | undefined;
  const offsiteStack = () => {
    offsiteStackValues ??= offsiteSetup(deps, plan, services, {
      github,
      ...(recovery !== undefined ? { recovery } : {}),
      key: offsiteKey,
      cloudflare: account,
      command,
      already: "Nothing in your Portainer was changed.",
      ...(options.rotateStorageKey === true ? { rotate: true } : {}),
    }).then(async (setup) => {
      recoveryCopy = setup.recoveryCopy;
      // On the user's own bucket or SFTP machine, a one-off in the Portainer host writes and
      // deletes a test file there first, as the stack's copies will.
      const own = ownOffsiteOf(plan);
      if (own !== undefined) {
        await checkOffsiteWrite(deps, plan, own, hostDocker(), setup.values, {
          who: "Your Portainer",
          already: "Nothing in your Portainer was changed.",
          command,
        });
      }
      return setup.values;
    });
    return offsiteStackValues;
  };
  // Without values: what blocks the deploy shows before anything is written or changed.
  const stacks = preparePortainerStacks(deps, {
    plan,
    phase,
    command,
    client,
    connection,
    valueKey,
    facts,
    inspect,
    github,
    repositoryPrivate: repository.private,
    // The user's word on the image's visibility, as given now or recorded by an earlier run.
    publicImage: options.publicImage ?? connection.publicImage ?? false,
    committed: await headStackTemplate(deps, plan),
    ...(options.replaceTokens !== undefined ? { replaceTokens: options.replaceTokens } : {}),
    services: portainerServices,
    appEnvironment,
    ...(offsite !== undefined ? { offsite: offsiteStack } : {}),
    origin: () => ({
      ...(siteOrigin !== undefined ? { tls: siteOrigin } : {}),
      ...(originBundle !== undefined ? { bundle: originBundle } : {}),
    }),
    docker: hostDocker,
    ...hostTransport(services),
    ...(swarm === undefined ? {} : { swarm }),
    requireNoRotation: async () => {
      const said = unread !== undefined;
      await requireNoRotation("OpsCrew did not apply the stack plan.");
      if (!said && unread !== undefined) deps.reporter.warn(rotationUnread(unread));
    },
  });
  const createsAppStack = stacks.preliminary.changes.some(
    (change) =>
      change.id === "app-stack" && change.state === "change" && change.params.action === "create",
  );
  /** The deploy branch with the placeholder, started at most once in this run. */
  let branchStarted = false;
  const startPlaceholderBranch = async (cloudflareApplied: boolean): Promise<void> => {
    if (branchStarted) return;
    await startDeployBranch(deps, { git, github, plan, phase, cloudflareApplied });
    branchStarted = true;
  };

  // 2b. The values of the Swarm add-on stacks this run deploys, before anything is changed: a
  // missing one stops the run here.
  const swarmId = facts.environment?.swarm?.id;
  const preResolvedSwarmAddonEnvs =
    commits && swarm !== undefined && swarmId !== undefined
      ? await preResolvePortainerSwarmAddonEnvs(deps, {
          plan,
          client,
          environmentId: target.environmentId,
          swarmId,
          dataNodeId: swarm.dataNodeId,
        })
      : undefined;

  // 3. OpsCrew's shared Cloudflare change (its rule in the zone, the account's Zero Trust
  // organization for the webhook's Access) before anything else changes: shown, approved by its
  // hash, applied and recorded. In a run that applies plans shown before (`--approve`), the stack
  // Caddy's origin TLS before this apply: when the apply changes it, the stack plan differs from
  // the one shown, and its new hash needs an approval of its own.
  const originBefore =
    (options.approveHashes ?? []).length > 0
      ? stackOrigin(await recordedEdge(deps, plan))
      : undefined;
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
  /** With `--plan-only` on a Swarm: the plans besides the app's stack, shown with their hashes. */
  const besideStack = async (
    before?: readonly StepApproval[],
  ): Promise<ReturnType<typeof swarmStepFields>> =>
    swarm === undefined || swarmId === undefined
      ? {}
      : planPortainerSwarmSteps(deps, {
          plan,
          client,
          environmentId: target.environmentId,
          swarmId,
          dataNodeId: swarm.dataNodeId,
          nodeCount: facts.environment?.swarm?.nodes ?? 1,
          command,
          ...(before === undefined ? {} : { before }),
        });
  if (sharedResult?.infrastructureWaits) {
    return {
      ...cloudflareHash,
      ...(await besideStack()),
      later: sharedResult.later,
      applied: false,
      outputs: {},
    };
  }

  // 3b. Render and write the files, with the stack Caddy's origin TLS as Cloudflare now has it.
  // Applying a saved plan keeps the infrastructure code the --plan-only run wrote, which that plan
  // was made from; the other files are in no hashed plan, so the stack template and the workflow
  // are those of the stack plan this run shows. Dependabot's configuration comes with the workflow
  // and the stack template it watches (FR-1221); the template is committed in `opscrew/runtime` on
  // the default branch, which is the only branch Dependabot reads, so its Compose entry applies
  // here too.
  const writes = saved.apply === undefined && saved.removal === undefined;
  const dependabot = await deploySetupDependabot(deps, plan, { writes });
  const site = await recordedEdge(deps, plan);
  const originChanged = originBefore !== undefined && originBefore !== stackOrigin(site);
  const ctx = await deploymentRenderContext(deps, {
    plan,
    builderBranch: await builderBranch(deps.paths, plan),
    requirements: input.requirements,
    github,
    // A Portainer target has no SSH deploy: its files never use the deploy key.
    deployPublicKey: "",
    cloudflare: account,
    // The stack Caddy's origin TLS as Cloudflare now has it (none without the permissions).
    edge: site.edge,
  });
  siteOrigin = ctx.originTls;
  // The origin TLS bundle among the stack's variables, when its Caddy serves the certificate.
  originBundle = ctx.originTls === undefined ? undefined : portainerOriginTls(site.values);
  if (originBundle !== undefined) deps.redactor.addLiteral(originBundle, "origin-tls");
  // The scheduled check's files, rendered from every app's and environment's plan.
  const check = await deploySetupCheck(deps, plan, github);
  // On a Swarm, the stack template is the Swarm stack the stack plan binds.
  const deployment = deploymentFiles(plan, ctx);
  const files = [
    ...(swarm === undefined
      ? deployment
      : withSwarmTemplate(deployment, portainerSwarmStack(plan, ctx, swarm.dataNodeId))),
    ...(dependabot?.action === "write" ? [dependabot.file] : []),
    ...check.files,
  ];
  // A refusal names the Cloudflare plans this run applied (each one's approval is this run's).
  const cloudflareApplied = (sharedResult?.approvals ?? []).map(
    (approval) => `Cloudflare plan ${approval.planHash}`,
  );
  await approveAndWriteRenderedFiles(
    deps,
    root,
    writes ? files : files.filter((file) => file.kind !== "infra"),
    cloudflareApplied.length === 0
      ? {}
      : {
          refused: `OpsCrew applied the Cloudflare changes you approved (${cloudflareApplied.join("; ")}); it wrote no files and changed nothing in your Portainer. Run \`${command}\` again to continue from there.`,
        },
  );

  // 3c. The app's bucket (the `storage` root): its own plan, approved by its hash, before the
  // infrastructure plan and the stacks (the app's stack gets its key).
  const storage =
    bucket === undefined
      ? undefined
      : await engineSetup().then(({ engine, env }) =>
          applyStorage(deps, {
            engine,
            env,
            plan,
            files: renderStorage(plan, ctx),
            key: storageKey,
            ...(saved.storage !== undefined ? { approvePlanHash: saved.storage } : {}),
            ...(options.planOnly ? { planOnly: true } : {}),
            command,
            phase,
            ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
          }),
        );
  // 3d. The off-server copies' bucket (the `backups` root, D9) the same way, with its own state,
  // when OpsCrew plans it: the user's own bucket or SFTP machine has no plan.
  const backups =
    backupsBucketOf(plan) === undefined
      ? undefined
      : await engineSetup().then(({ engine, env }) =>
          applyBackups(deps, {
            engine,
            env,
            plan,
            files: renderBackups(plan, ctx),
            key: bucketKeyOf(offsiteKey),
            ...(saved.backups !== undefined ? { approvePlanHash: saved.backups } : {}),
            ...(options.planOnly ? { planOnly: true } : {}),
            command,
            phase,
            ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
          }),
        );
  const storagePlanHash =
    storage?.plan !== undefined && storage.plan.changes.length > 0 ? storage.planHash : undefined;
  const backupsPlanHash =
    backups?.plan !== undefined && backups.plan.changes.length > 0 ? backups.planHash : undefined;
  const storageHash = {
    ...(storagePlanHash !== undefined ? { storagePlanHash } : {}),
    ...(backupsPlanHash !== undefined ? { backupsPlanHash } : {}),
  };
  // In --plan-only, a bucket still to create has no key yet for the app's stack (R2's comes after it).
  const bucketPending = storage !== undefined && !storage.applied && storagePlanHash !== undefined;
  // Nor the off-server copies' bucket still to create, whose key the `offsite` service gets.
  const backupsPending = backups !== undefined && !backups.applied && backupsPlanHash !== undefined;
  // Nor, before the first provision made it, the recovery copy's age key the copies are encrypted
  // to: only a run that applies makes it (D11).
  const recipientPending =
    offsite !== undefined && (await knownRecipients(deps.paths)) === undefined;

  // The stack step: plan (bound to the values) → show and save → stop on blockers or missing
  // tokens → stack-apply approval by its hash → apply → record what OpsCrew created.
  const stackStep = (outputs: Record<string, unknown>, planOnly: boolean) =>
    stacks.step(outputs, {
      planOnly,
      ...(originChanged ? { note: ORIGIN_STACK_NOTE } : {}),
      ...(unread === undefined ? {} : { warning: rotationUnread(unread) }),
    });

  // 4. The infrastructure (Cloudflare only): plan → policies → iac-apply approval → apply. A plan
  // that deletes a tunnel whose connector runs in Portainer is applied after the stack change
  // that stops the connector (its own stack-apply approval) and Cloudflare reports it closed.
  // Without a Cloudflare root (web mode proxy or caddy with the updater), what an earlier setup
  // created in Cloudflare is removed: a removal plan (`plan -destroy`) of the configuration still
  // committed, then its files leave the repository.
  const approvals: PlanApproval[] = (sharedResult?.approvals ?? []).map(approvalEntry);
  if (storage?.approval) approvals.push(approvalEntry(storage.approval));
  if (backups?.approval) approvals.push(approvalEntry(backups.approval));
  let iac: PlanAndApplyResult = { applied: false, outputs: {} };
  let early: StackStepResult | undefined;
  if (hasRoot || removal) {
    const { engine, env } = await engineSetup();
    // The earlier configuration may declare it too, so a removal gets it as well.
    if (cloudflareRoot.webhook || removal) {
      setPortainerOrigin(deps.redactor, env, connection.url);
    }
    const first = connectorFirst(deps, {
      command,
      app: plan.app.name,
      where: "in your Portainer",
      hostChange: async () => {
        // The stack change that goes first may create the app stack: its branch must start first.
        if (createsAppStack) await startPlaceholderBranch(false);
        early = await stackStep(await engine.output(dir, { env }).catch(() => ({})), false);
        return {
          hash: early.hash,
          applied: early.applied,
          ...(early.approval !== undefined ? { approval: early.approval } : {}),
        };
      },
      hostHash: () => stacks.shownHash(),
      done: "The change in your Portainer is applied (the Cloudflare Tunnel's connector is stopped); the Cloudflare Tunnel this plan deletes is still there.",
      ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
      ...(input.extras.approvalNotes ? { notes: input.extras.approvalNotes } : {}),
    });
    const approvePlanHash = removal ? saved.removal : saved.apply;
    try {
      iac = await planAndApply(deps, {
        engine,
        dir,
        env,
        deployPlan: plan,
        files: removal ? [] : files,
        command,
        phase,
        costDelta: null,
        ...(removal
          ? {
              destroy: true,
              approvalTitle:
                "Remove what an earlier setup of this app created in Cloudflare (its Cloudflare Tunnel, DNS records and Access), which this setup no longer uses",
            }
          : {}),
        ...first.hooks,
        ...(approvePlanHash !== undefined ? { approvePlanHash } : {}),
        ...(options.planOnly ? { planOnly: true } : {}),
      });
    } catch (error) {
      throw first.stopped(error);
    }
    if (iac.approval) approvals.push(approvalEntry(iac.approval));
    if (early?.approval) approvals.push(approvalEntry(early.approval));
  }
  // The root module's outputs now (none without an engine: no Cloudflare root).
  const outputs =
    setup === undefined ? {} : await currentOutputs(iac, setup.engine, dir, setup.env);

  if (!commits) {
    const changes = iac.plan?.changes ?? [];
    if (removal && changes.length > 0) {
      deps.reporter.info(
        `Applying this removal also takes the Cloudflare configuration it removes out of the repository (${plan.infra.dir}/ and its modules), after its own approval.`,
      );
    }
    let stackHash: string | undefined;
    let stackTyped: TypedApproval | undefined;
    let stackChanges = false;
    const tokensKnown =
      (target.web.mode !== "tunnel" || stringOutput(outputs, "tunnel_token") !== undefined) &&
      (updater || stringOutput(outputs, "portainer_tunnel_token") !== undefined);
    let originFollows = false;
    /** Why the stack plan isn't among this run's plans, when it isn't. */
    const later: LaterPlan[] = [...(sharedResult?.later ?? [])];
    if (createsAppStack) {
      const state = await deployBranchState(git, github, plan);
      if (state !== "placeholder") {
        deps.reporter.info(
          state === "other"
            ? `Applying replaces the branch ${stackBranch} in ${github.owner}/${github.repo}, which holds the stack file of an earlier deployment, with a placeholder ${DEPLOY_COMPOSE_FILE} that only sleeps (after its own approval): Portainer deploys it until the deploy workflow's next run writes the app.`
            : `Applying creates the branch ${stackBranch} in ${github.owner}/${github.repo} with a placeholder ${DEPLOY_COMPOSE_FILE} that only sleeps (after its own approval): Portainer deploys it until the first run of the deploy workflow writes the app.`,
        );
      }
    }
    if (bucketPending) {
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once the app's bucket exists, because the app's stack gets the bucket's key. Applying the bucket's plan shows the stack plan and asks for its approval separately (in scripts: run with \`--approve\` and the hashes shown, then again with \`--approve\` and the stack plan's hash).`,
      });
    } else if (backupsPending) {
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once the off-server copies' bucket exists, because the app's stack gets its key. Applying the bucket's plan shows the stack plan and asks for its approval separately (in scripts: run with \`--approve\` and the hashes shown, then again with \`--approve\` and the stack plan's hash).`,
      });
    } else if (recipientPending) {
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once the recovery copy's age key exists, because the off-server copies are encrypted to it: a run that applies makes it, then shows the stack plan and asks for its approval separately (in scripts: run with \`--approve\` and the hashes shown and \`--key-out <path>\`, then again with \`--approve\` and the stack plan's hash).`,
      });
    } else if (!tokensKnown || tunnelChange(changes, "create", "replace")) {
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once this infrastructure plan is applied, because it needs the Cloudflare Tunnel's token. Applying it shows the stack plan and asks for its approval separately (in scripts: run with \`--approve\` and this hash, then again with \`--approve\` and the stack plan's hash).`,
      });
    } else if (
      shared?.main !== undefined &&
      bringsOriginTls(shared.main.plan, ctx.originTls?.hostnames ?? [])
    ) {
      originFollows = true;
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once this Cloudflare plan is applied, because the stack's Caddy needs the origin certificate it creates. Applying it shows the stack plan and asks for its approval separately (in scripts: run with \`--approve\` and this hash, then again with \`--approve\` and the stack plan's hash).`,
      });
    } else {
      const planned = await stackStep(outputs, true);
      ({ hash: stackHash, typed: stackTyped } = planned);
      stackChanges = planned.plan.changes.some(({ state }) => state === "change");
    }
    if (changes.length > 0 && tunnelChange(changes, "delete") && stackHash !== undefined) {
      deps.reporter.info(
        `Approve both plans to apply them (\`${command} --approve ${iac.planHash} --approve ${stackHash}\`, typing ${plan.app.name} to confirm): the change in your Portainer goes first, because Cloudflare deletes a tunnel only after its connector has stopped.`,
      );
    }
    if (target.web.mode === "caddy") {
      const note = caddyRecordNote(
        plan,
        command,
        deletedRecordHosts(iac.plan, siteHosts(plan), plan.dns.zone),
      );
      if (note !== undefined) deps.reporter.info(note);
    }
    const typedApp = { typed: { phrase: plan.app.name, deletes: true } };
    const besideStackHashes = await besideStack(
      stackHash === undefined
        ? undefined
        : [
            ...(cloudflareHash.cloudflarePlanHash === undefined
              ? []
              : [
                  {
                    hash: cloudflareHash.cloudflarePlanHash,
                    ...(cloudflareHash.cloudflarePlanDeletes === true ? typedApp : {}),
                  },
                ]),
            ...(iac.planHash === undefined || changes.length === 0
              ? []
              : [{ hash: iac.planHash, ...(iac.plan?.hasDestroy === true ? typedApp : {}) }]),
            ...(stackChanges || stackTyped !== undefined
              ? [{ hash: stackHash, ...(stackTyped === undefined ? {} : { typed: stackTyped }) }]
              : []),
          ],
    );
    // The Cloudflare uptime Worker's plan, shown with its hash (applied at the check's step).
    const uptimeHashes = await provisionUptime(deps, input.uptime, {
      command,
      phase,
      planOnly: true,
      later,
    });
    if (learned.zoneLearned) await writePlanIfChanged(deps, plan);
    return {
      ...(iac.planHash ? { planHash: iac.planHash } : {}),
      ...cloudflareHash,
      ...storageHash,
      ...(stackHash !== undefined ? { stackPlanHash: stackHash } : {}),
      ...besideStackHashes,
      ...(stackHash === undefined || stackTyped === undefined
        ? {}
        : { typedNames: { ...besideStackHashes.typedNames, [stackHash]: stackTyped } }),
      ...uptimeHashes,
      ...(originFollows ? { stackFollowsOriginTls: true as const } : {}),
      ...(recipientPending && !bucketPending && !backupsPending
        ? { stackFollowsRecoveryKey: true as const }
        : {}),
      ...(later.length > 0 ? { later } : {}),
      applied: false,
      outputs: {},
    };
  }

  // The configuration the removal applied is no longer used: its files leave the repository. A
  // run that removed them and stopped before its commit (for example at Caddy's DNS check below)
  // left their deletion in the working copy: it is committed now.
  const removedFiles =
    removal && iac.applied
      ? await removeStaleRoot(deps, plan)
      : !hasRoot
        ? await uncommittedRemovals(deps, plan)
        : [];

  // 5. Record the infrastructure apply in the plan (never Portainer's address).
  const record = deploymentRecord(deps, {
    plan,
    url: plan.dns.domain !== undefined ? `https://${plan.dns.domain}` : undefined,
    iac,
    approvals,
  });
  const earlyApplied = early?.applied === true;
  plan = record(earlyApplied);
  await writePlanIfChanged(deps, plan);

  // 5b. Caddy asks Let's Encrypt for its certificates as soon as it starts, and a failed request
  // stays cached: in web mode caddy the domain's records must resolve publicly before the deploy
  // branch, the stack change and the deploy pull request (after the Cloudflare changes, which may
  // delete the Cloudflare Tunnel's records at those names).
  if (target.web.mode === "caddy") {
    const done: string[] = [];
    if (sharedResult?.applied)
      done.push("The Cloudflare plan of OpsCrew's shared rules is applied.");
    if (iac.applied) {
      done.push(
        removal
          ? "The earlier setup's Cloudflare resources (its Cloudflare Tunnel, DNS records and Access) are removed."
          : "The Cloudflare changes are applied.",
      );
    }
    if (removedFiles.length > 0) {
      done.push(
        `The earlier Cloudflare configuration is removed from ${plan.infra.dir}/ in this working copy; the next run commits that with the deployment files.`,
      );
    }
    done.push(
      earlyApplied
        ? "The change in your Portainer that goes first is applied (it stopped the Cloudflare Tunnel's connector); nothing else in Portainer was changed."
        : "Nothing in Portainer was changed.",
    );
    await requireCaddyRecords(deps, {
      plan,
      command,
      deleted: iac.applied ? deletedRecordHosts(iac.plan, siteHosts(plan), plan.dns.zone) : [],
      done: done.join(" "),
    });
  }

  // 6. The deploy branch Portainer builds the app stack from, with a placeholder (research R11).
  if (createsAppStack) await startPlaceholderBranch(iac.applied);

  // 7. The stack plan → stack-apply approval → apply → record.
  const stack = await stackStep(outputs, false);
  if (stack.approval) approvals.push(approvalEntry(stack.approval));
  const stackApplied = stack.applied || earlyApplied;
  plan = record(stackApplied);
  await writePlanIfChanged(deps, plan);

  // 7b. B1, L5 & R3: Portainer Swarm separate static non-Git scheduled snapshot & drill stack
  // (`opscrew-<app>-snapshots`, no PORTAINER_API_KEY, no Docker socket, ownership verified).
  // Installs/updates when `snapshots.schedule` is enabled, and plans/removes any existing
  // OpsCrew-owned schedule stack when `snapshots.schedule` has been turned off.
  if (swarm !== undefined && facts.environment?.swarm?.id !== undefined) {
    await reconcilePortainerSwarmScheduleStack(deps, {
      plan,
      client,
      environmentId: target.environmentId,
      swarmId: facts.environment.swarm.id,
      dataNodeId: swarm.dataNodeId,
      appEnvironment,
      command,
    });
    await reconcilePortainerSwarmAddons(deps, {
      plan,
      client,
      environmentId: target.environmentId,
      swarmId: facts.environment.swarm.id,
      dataNodeId: swarm.dataNodeId,
      command,
      ...(preResolvedSwarmAddonEnvs === undefined
        ? {}
        : { preResolvedEnv: preResolvedSwarmAddonEnvs }),
      sleep: services.sleep,
    });
    if (
      plan.scaling?.swarmAutoscale !== undefined ||
      facts.stacks.some((s) => s.name === swarmScalerStackName(plan.app.name))
    ) {
      await syncPortainerSwarmScalerStack(deps, client, plan, {
        environmentId: target.environmentId,
        swarmId: facts.environment.swarm.id,
        dataNodeId: swarm.dataNodeId,
        nodeCount: facts.environment.swarm.nodes ?? 1,
        command,
      });
    }
  }

  // 8. The deploy secrets: the build's values, and the webhook through Cloudflare Access.
  const secretsStored = await deploySecretsStep(deps, {
    store: options.secrets !== false,
    plan,
    save: async () => {
      const env = await appEnvironment();
      const webhookId = (await portainerWebhookId(deps, { create: false })) as string;
      const hostname = portainerWebhookHostname(plan);
      const webhook =
        hostname === undefined
          ? undefined
          : {
              url: `https://${hostname}/api/stacks/webhooks/${webhookId}`,
              accessClientId: requiredOutput(
                deps,
                outputs,
                "deploy_service_token_client_id",
                STACKS_SET_UP,
              ),
              accessClientSecret: requiredOutput(
                deps,
                outputs,
                "deploy_service_token_client_secret",
                STACKS_SET_UP,
              ),
            };
      await setDeploySecrets(
        deps,
        github,
        plan,
        portainerDeploySecrets({ environment: env, ...(webhook !== undefined ? { webhook } : {}) }),
        env.names,
        phase,
        {
          record: PORTAINER_SECRETS_RECORD,
          refusedState: "The app's stacks are set up in your Portainer.",
        },
      );
    },
    where: { host: PORTAINER_SECRETS_RECORD, owner: github.owner, repo: github.repo },
    noun: "app",
  });
  // 8b. The scheduled check's secrets: only the webhook's here, with no disk to read.
  await provisionCheck(deps, {
    plan,
    github,
    storeSecrets: options.secrets !== false,
    services,
    uptime: input.uptime,
    command,
    phase,
  });

  // 9. Commit, push and open the pull request.
  // Read before the pull request, whose text says what its merge does while they are paused.
  const paused = await readableDeployPause(github, plan);
  const published = await publishDeployment(deps, {
    git,
    github,
    plan,
    files: [...files.map((f) => f.path), ...removedFiles, ...check.removed],
    push: options.push !== false,
    secretsStored,
    phase,
    branch: deployBranch,
    dependabot,
    paused,
    ...(recovery !== undefined ? { recovery } : {}),
    ...(recoveryCopy !== undefined ? { recoveryCopy } : {}),
  });
  plan = published.plan;
  const dns = portainerDnsRecordNote(plan);
  if (dns !== undefined) deps.reporter.info(dns);
  if (routeChanges) deps.reporter.warn(ROUTE_CHANGE_NOTE);
  deps.reporter.info(portainerNotes(plan));
  const merge = mergeDeploysNote(plan, published.published, options.secrets !== false);
  if (secretsStored && merge !== undefined) deps.reporter.info(merge);
  // While a rollback pins the environment, what this run merges deploys only once it resumes.
  await reportPausedMerge(deps, plan, paused);
  // The environment is set up again: a pause of its check (a teardown) ends.
  await resumeCheck(deps, github, plan, { command, phase });
  return {
    ...(iac.planHash ? { planHash: iac.planHash } : {}),
    ...cloudflareHash,
    ...storageHash,
    applied: iac.applied,
    stackPlanHash: stack.hash,
    stackApplied,
    outputs: publicOutputs(outputs),
    branch: published.published.branch,
    base: published.published.base,
    ...(published.published.prUrl ? { prUrl: published.published.prUrl } : {}),
    published: published.published.published,
    pushed: published.published.pushed,
  };
}

/**
 * Shows a plan of a Swarm stack beside the app's, with the command that approves it: with the plans
 * asked for `before` it, or once the app's stack is up when that one's hash isn't known yet.
 */
function showStepPlan(
  deps: Pick<PhaseDeps, "reporter">,
  details: string,
  { command = "opscrew provision", before }: StepPlanning,
  step: SwarmStepPlan,
): void {
  const approves = `with \`${command} ${approveStepFlags(...(before ?? []), step)}\``;
  deps.reporter.info(
    `${details}\n${before === undefined ? "Once the app's stack is up, approve it" : "Approve it"} ${approves}.`,
  );
}

/** Warns of a plan of a Swarm stack beside the app's that wasn't approved: the run goes on. */
function warnNotApproved(
  deps: Pick<PhaseDeps, "reporter">,
  what: string,
  { command = "opscrew provision" }: StepPlanning,
): void {
  deps.reporter.warn(stepNotApprovedText(what, command));
}

/**
 * The plans a run that applies asks for on a Portainer Swarm once the app's stack is up (scheduled
 * snapshots, add-ons, the autoscaler), shown and named for a `--plan-only` run. None of them needs
 * anything the app's stack makes, so each hash is the one that run asks for.
 */
async function planPortainerSwarmSteps(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    client: PortainerClient;
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
    nodeCount: number;
    command: string;
    before?: readonly StepApproval[];
  },
): Promise<ReturnType<typeof swarmStepFields>> {
  const { plan, client, nodeCount, ...at } = input;
  const steps: SwarmStepPlan[] = [];
  const planned = { planOnly: true, onPlan: (step: SwarmStepPlan) => steps.push(step) } as const;
  await reconcilePortainerSwarmScheduleStack(deps, { plan, client, ...at, ...planned });
  await reconcilePortainerSwarmAddons(deps, { plan, client, ...at, ...planned });
  await syncPortainerSwarmScalerStack(deps, client, plan, { ...at, nodeCount, ...planned });
  return swarmStepFields(undefined, steps);
}

/** What a plan of a Swarm stack beside the app's changes, as its approval says it. */
const changeTitles = (stackPlan: StackPlan) =>
  stackPlan.changes.map(({ title }) => title).join("\n");

/** How a run is told of a plan of a Swarm stack beside the app's. */
interface StepPlanning {
  readonly planOnly?: boolean;
  /** The command that approves what is shown, or shows again what wasn't approved. */
  readonly command?: string;
  /** The plans a run asks for before it, up to the app's stack, when their hashes are known. */
  readonly before?: readonly StepApproval[];
  readonly onPlan?: (step: SwarmStepPlan) => void;
}

/**
 * Reconciles the separate static non-Git Portainer Swarm scheduled snapshot & drill stack
 * (`opscrew-<app>-snapshots`, B1, L5, R3): installs/updates when `snapshots.schedule` is enabled,
 * plans and removes an existing OpsCrew-managed schedule stack when turned off in `plan.yaml`,
 * and refuses to overwrite a user-owned stack of that name, which it leaves as it is otherwise.
 */
export async function reconcilePortainerSwarmScheduleStack(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    client: PortainerClient;
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
  } & StepPlanning &
    (
      | { planOnly: true; appEnvironment?: undefined }
      | {
          planOnly?: false;
          appEnvironment: () => Promise<{
            values: {
              db?: { user: string; name: string };
              services: Record<string, Record<string, string>>;
            };
          }>;
        }
    ),
): Promise<{ action: "installed" | "removed" | "planned" | "noop"; planHash?: string }> {
  const { plan, client, environmentId, swarmId, dataNodeId } = input;
  const schedStackName = swarmScheduleStackName(plan.app.name);
  const existingStacks = await client.listStacks(environmentId);
  const existingSched = existingStacks.find((s) => s.name.toLowerCase() === schedStackName);
  const compose = await staticStackCompose(client, existingStacks, schedStackName);
  const scheduleEnabled = snapshotScheduleOf(plan) !== undefined;
  const renderedSchedule = scheduleEnabled
    ? renderPortainerSwarmScheduleStack(plan, { dataNodeId })
    : undefined;
  const schedulePlan =
    renderedSchedule !== undefined
      ? planSwarmScheduleStack(
          {
            stacks: existingStacks,
            ...compose,
          },
          {
            app: plan.app.name,
            environmentId,
            swarmId,
            action: "install",
            compose: renderedSchedule.compose,
            volumes: {
              names: renderedSchedule.appVolumes,
              node: await client.swarmNodeName(environmentId, dataNodeId),
            },
          },
        )
      : existingSched !== undefined
        ? planSwarmScheduleStack(
            {
              stacks: existingStacks,
              ...compose,
            },
            {
              app: plan.app.name,
              environmentId,
              swarmId,
              action: "remove",
            },
          )
        : undefined;
  if (schedulePlan === undefined) return { action: "noop" };
  if (!scheduleEnabled && leavesForeignStack(deps, schedulePlan, schedStackName)) {
    return { action: "noop" };
  }
  refuseBlockedStack(schedulePlan, schedStackName);
  const hasChange = schedulePlan.changes.some((c) => c.state === "change");
  if (!hasChange) return { action: "noop" };

  const scheduleHash = stackPlanHash(schedulePlan);
  const isRemoval = renderedSchedule === undefined;
  if (input.planOnly === true) {
    const step: SwarmStepPlan = {
      hash: scheduleHash,
      label: `${isRemoval ? "removal of the scheduled snapshots' stack" : "scheduled snapshots' stack"} ${schedStackName}`,
      ...(isRemoval ? { typed: { phrase: plan.app.name, deletes: true } } : {}),
    };
    showStepPlan(deps, changeTitles(schedulePlan), input, step);
    input.onPlan?.(step);
    return { action: "planned", planHash: scheduleHash };
  }
  const schedApproval = await deps.approvals.request({
    kind: "stack-apply",
    planHash: scheduleHash,
    title: isRemoval
      ? `Remove stale Swarm snapshot schedule stack "${schedStackName}" from Portainer`
      : `Deploy static Swarm snapshot schedule stack "${schedStackName}" in Portainer`,
    details: changeTitles(schedulePlan),
    ...(isRemoval ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
  });
  if (!schedApproval.approved) {
    warnNotApproved(
      deps,
      `Swarm snapshot schedule stack ${isRemoval ? "removal" : "deployment"} ("${schedStackName}")`,
      input,
    );
    return { action: "noop", planHash: scheduleHash };
  }

  if (isRemoval) {
    await applySwarmScheduleStack(client, schedulePlan, {
      approvedHash: scheduleHash,
      allowDestroy: true,
    });
  } else {
    const env = await input.appEnvironment();
    const secretsMap = Object.fromEntries(
      Object.entries(stackGeneratedVariables(plan, env.values)).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    await applySwarmScheduleStack(client, schedulePlan, {
      approvedHash: scheduleHash,
      compose: renderedSchedule.compose,
      env: secretsMap,
    });
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `${isRemoval ? "remove" : "deploy"} static Swarm snapshot schedule stack ${schedStackName} (${scheduleHash.slice(0, 12)})`,
    target: "portainer",
    decision: "allow",
  });
  return { action: isRemoval ? "removed" : "installed", planHash: scheduleHash };
}

/** One add-on stack reconciliation outcome on Portainer Swarm (T11313, FR-11318). */
export interface PortainerSwarmAddonOutcome {
  addon: PortainerSwarmAddonName;
  action: "installed" | "reused" | "removed" | "kept" | "planned" | "noop";
  planHash?: string;
  usedBy?: string[];
}

/** What an add-on's stack plan does, for its approval: its Swarm secrets by name, never a value. */
export function swarmAddonDetails(plan: StackPlan): string {
  const names = (key: string, text: string) =>
    plan.changes.flatMap(({ params }) =>
      Array.isArray(params[key]) ? [`${text}: ${params[key].join(", ")}`] : [],
    );
  const removes = plan.changes.some(({ params }) => params.action === "remove");
  const listed = (key: string) =>
    plan.changes.flatMap(({ params }) => (Array.isArray(params[key]) ? params[key] : []));
  return [
    ...plan.changes.map(({ title }) => title),
    ...names("secretNames", removes ? "Its Swarm secrets, removed" : "Swarm secrets made for it"),
    ...names("oldSecretNames", "Its earlier Swarm secrets, removed"),
    ...swarmAddonSharing({ notes: listed("notes"), usedBy: listed("usedBy") }),
  ].join("\n");
}

/** The add-ons' stacks, Swarm secrets and users in the environment, read once. */
export interface SwarmAddonFacts {
  stacks: Awaited<ReturnType<PortainerClient["listStacks"]>>;
  secrets: Awaited<ReturnType<PortainerClient["listSwarmAddonSecrets"]>>;
  /** The other apps' stacks that use each add-on, by the labels on their services. */
  otherUsers: ReadonlyMap<PortainerSwarmAddonName, string[]>;
  /** The add-ons a running service of this app uses, by the same labels. */
  ownUse: ReadonlySet<PortainerSwarmAddonName>;
  /** The names of the Swarm secrets that the services of each stack use. */
  usedSecrets: ReadonlyMap<string, string[]>;
}

export async function swarmAddonFacts(
  client: PortainerClient,
  plan: DeployPlan,
  environmentId: number,
): Promise<SwarmAddonFacts> {
  const stacks = await client.listStacks(environmentId);
  const enabled = enabledSwarmAddons(plan);
  const names = PORTAINER_SWARM_ADDON_NAMES.filter(
    (addon) =>
      enabled.includes(addon) ||
      stacks.some((stack) => stack.name.toLowerCase() === swarmAddonStackName(addon)),
  );
  if (names.length === 0) {
    return {
      stacks,
      secrets: [],
      otherUsers: new Map(),
      ownUse: new Set(),
      usedSecrets: new Map(),
    };
  }
  const own = portainerStackName(plan);
  const services = await client.listSwarmServices(environmentId);
  const usersOf = (addon: PortainerSwarmAddonName) =>
    [
      ...new Set(
        services.flatMap(({ stack, addonLabels }) =>
          stack !== undefined && stack !== own && addonLabels?.includes(addon) ? [stack] : [],
        ),
      ),
    ].sort();
  const usedSecrets = new Map<string, string[]>();
  for (const { stack, secrets = [] } of services) {
    if (stack === undefined || secrets.length === 0) continue;
    usedSecrets.set(stack, [...new Set([...(usedSecrets.get(stack) ?? []), ...secrets])]);
  }
  return {
    stacks,
    secrets: await client.listSwarmAddonSecrets(environmentId),
    otherUsers: new Map(names.map((addon) => [addon, usersOf(addon)])),
    ownUse: new Set(
      names.filter((addon) =>
        services.some(({ stack, addonLabels }) => stack === own && addonLabels?.includes(addon)),
      ),
    ),
    usedSecrets,
  };
}

/** This app's stack and every stack that uses `addon`, as {@link swarmAddonStep} takes them. */
export function swarmAddonApps(
  plan: DeployPlan,
  facts: Pick<SwarmAddonFacts, "otherUsers" | "ownUse">,
  addon: PortainerSwarmAddonName,
) {
  const own = portainerStackName(plan);
  return {
    own,
    users: [...(facts.otherUsers.get(addon) ?? []), ...(facts.ownUse.has(addon) ? [own] : [])],
  };
}

/** The facts {@link planSwarmAddonStack} needs of `addon`. */
export async function foundSwarmAddon(
  client: PortainerClient,
  facts: SwarmAddonFacts,
  addon: PortainerSwarmAddonName,
) {
  return {
    stacks: facts.stacks,
    ...(await staticStackCompose(client, facts.stacks, swarmAddonStackName(addon))),
    usedByOtherStacks: facts.otherUsers.get(addon) ?? [],
    secretNames: facts.secrets.flatMap((secret) => (secret.addon === addon ? [secret.name] : [])),
  };
}

/** What this project's run does to the add-on's stack with the file `existingCompose`. */
export function portainerSwarmAddonStep(
  existingCompose: string | undefined,
  input: {
    plan: DeployPlan;
    addon: PortainerSwarmAddonName;
    dataNodeId: string;
    facts: SwarmAddonFacts;
  },
): SwarmAddonStep & { rendered: RenderedSwarmAddonStack } {
  const { plan, addon, dataNodeId, facts } = input;
  const rendered = renderSwarmAddonStack(plan, addon, { dataNodeId, configs: "inline" });
  const live =
    existingCompose?.includes(SWARM_ADDON_MANAGED_MARKER) === true
      ? {
          ...swarmAddonRecordIn(existingCompose),
          compose: existingCompose,
          secrets: facts.usedSecrets.get(rendered.stackName) ?? [],
        }
      : undefined;
  return { rendered, ...swarmAddonStep(rendered, live, swarmAddonApps(plan, facts, addon)) };
}

/**
 * What installing an enabled add-on does to its `opscrew-<addon>` stack: nothing, when the stack is
 * there already as this OpsCrew renders it, or has another project's settings. The values of one that changes are resolved first, since
 * its plan names its Swarm secrets; `values` are those of an earlier look in the same run. With
 * `planOnly`, only an add-on with secrets needs them.
 */
export async function swarmAddonInstall(
  deps: PhaseDeps,
  client: PortainerClient,
  input: {
    plan: DeployPlan;
    addon: PortainerSwarmAddonName;
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
    facts: SwarmAddonFacts;
    values?: SwarmAddonValues;
    planOnly?: boolean;
  },
): Promise<{
  compose: string;
  addonPlan: StackPlan;
  values?: SwarmAddonValues;
}> {
  const { plan, addon, environmentId, swarmId, facts } = input;
  const found = await foundSwarmAddon(client, facts, addon);
  const { rendered, keep, deploy } = portainerSwarmAddonStep(found.existingCompose, input);
  const compose = deploy?.compose ?? rendered.compose;
  const keptSecrets = deploy?.keptSecrets ?? {};
  const keptEnvKeys = (deploy?.keptValues ?? []).map(({ key }) => key);
  const desired = {
    app: plan.app.name,
    addon,
    environmentId,
    swarmId,
    action: "install" as const,
    compose,
    keptSecretNames: Object.values(keptSecrets),
    keptEnvKeys,
    notes: deploy?.notes ?? [],
    ...(keep === undefined ? {} : { keep }),
  };
  const first = planSwarmAddonStack(found, desired);
  const changes = first.changes.some((change) => change.state === "change");
  const needsSecrets = rendered.secrets.some(({ variable }) => !(variable in keptSecrets));
  if (!changes || (input.planOnly === true && !needsSecrets)) return { compose, addonPlan: first };
  const values =
    input.values ??
    (await resolveSwarmAddonValues(deps, plan, rendered, [
      ...Object.keys(keptSecrets),
      ...keptEnvKeys,
    ]));
  const secretNames = Object.keys(values.secrets);
  return {
    compose,
    addonPlan: planSwarmAddonStack(found, { ...desired, secretNames }),
    values: { ...values, env: { ...values.env, ...keptSecrets } },
  };
}

/** What the add-on's stack says about itself, when it is there and OpsCrew's. */
export async function portainerSwarmAddonRecord(
  client: PortainerClient,
  facts: Pick<SwarmAddonFacts, "stacks">,
  addon: PortainerSwarmAddonName,
): Promise<SwarmAddonRecord | undefined> {
  const { existingCompose } = await staticStackCompose(
    client,
    facts.stacks,
    swarmAddonStackName(addon),
  );
  return existingCompose?.includes(SWARM_ADDON_MANAGED_MARKER) === true
    ? swarmAddonRecordIn(existingCompose)
    : undefined;
}

/**
 * Whether the add-on's stack is there, OpsCrew's, and this project's to remove once it is off: a
 * service of its app uses it, or the project owns it.
 */
export async function isItsPortainerSwarmAddon(
  client: PortainerClient,
  plan: DeployPlan,
  facts: SwarmAddonFacts,
  addon: PortainerSwarmAddonName,
): Promise<boolean> {
  const record = await portainerSwarmAddonRecord(client, facts, addon);
  return record !== undefined && isItsSwarmAddon(record, swarmAddonApps(plan, facts, addon));
}

/** The plan that removes the add-on's stack, or keeps it while another app uses it. */
export async function swarmAddonRemoval(
  client: PortainerClient,
  input: {
    plan: DeployPlan;
    addon: PortainerSwarmAddonName;
    environmentId: number;
    swarmId: string;
    facts: SwarmAddonFacts;
  },
): Promise<StackPlan> {
  const { plan, addon, environmentId, swarmId, facts } = input;
  const found = await foundSwarmAddon(client, facts, addon);
  return planSwarmAddonStack(found, {
    app: plan.app.name,
    addon,
    environmentId,
    swarmId,
    action: "remove",
    notes: swarmAddonRemovalNotes(
      swarmAddonRecordIn(found.existingCompose),
      portainerStackName(plan),
    ),
  });
}

/**
 * The Compose file of a stack in Portainer, when there is one and it isn't from Git.
 * @throws OpsCrewError when Portainer doesn't give it: whose stack it is isn't known then.
 */
export async function staticStackCompose(
  client: Pick<PortainerClient, "getStackFile">,
  stacks: Awaited<ReturnType<PortainerClient["listStacks"]>>,
  name: string,
): Promise<{ existingCompose?: string }> {
  const existing = stacks.find((s) => s.name.toLowerCase() === name);
  if (existing === undefined || existing.gitConfig !== undefined) return {};
  return { existingCompose: await client.getStackFile(existing.id) };
}

/** Stops at a stack beside the app's that OpsCrew may not change, such as one the user made. */
function refuseBlockedStack(stackPlan: StackPlan, name: string): void {
  const blocked = stackPlan.changes.find(({ state }) => state === "blocked");
  if (blocked === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    blocked.reason ?? `Cannot manage ${name} in Portainer.`,
  );
}

/**
 * True when the plan of a removal is blocked: the plan of the app has no such stack, and the one of
 * that name isn't OpsCrew's (the user's own, or the stack of an app with an add-on's name), so it
 * stays as it is.
 */
export function leavesForeignStack(
  deps: Pick<PhaseDeps, "reporter">,
  removal: StackPlan,
  name: string,
): boolean {
  if (!removal.changes.some(({ state }) => state === "blocked")) return false;
  deps.reporter.info(
    `Leaving the stack "${name}" in Portainer as it is: it has the name of one of OpsCrew's own, but not the mark those have.`,
  );
  return true;
}

/**
 * Stops at a stack that isn't OpsCrew's and has the name of the scheduled snapshots' or the
 * autoscaler's, when the plan turns that on: before the run changes anything, since those stacks
 * follow the app's own.
 */
export async function refuseForeignSwarmStacks(
  client: Pick<PortainerClient, "listStacks" | "getStackFile">,
  plan: DeployPlan,
  at: { environmentId: number; swarmId: string },
): Promise<void> {
  const app = plan.app.name;
  const schedules = snapshotScheduleOf(plan) !== undefined;
  const scales = plan.scaling?.swarmAutoscale !== undefined;
  if (!schedules && !scales) return;
  const stacks = await client.listStacks(at.environmentId);
  // Planned as removals: whose a stack is doesn't depend on what would replace it.
  if (schedules) {
    const name = swarmScheduleStackName(app);
    const found = { stacks, ...(await staticStackCompose(client, stacks, name)) };
    refuseBlockedStack(planSwarmScheduleStack(found, { app, ...at, action: "remove" }), name);
  }
  if (scales) {
    const name = swarmScalerStackName(app);
    const found = { stacks, ...(await staticStackCompose(client, stacks, name)) };
    const environment = plan.environment?.name ?? "prod";
    refuseBlockedStack(
      planSwarmScalerStack(found, { app, environment, ...at, action: "remove" }),
      name,
    );
  }
}

/**
 * Resolves the values of every add-on stack that this run deploys on a Portainer Swarm, before it
 * changes anything (L1). A stack that is reused as it is needs none: Portainer has its values, and
 * the token it was installed with may not be on this computer any more.
 */
export async function preResolvePortainerSwarmAddonEnvs(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    client: PortainerClient;
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
  },
): Promise<Map<PortainerSwarmAddonName, SwarmAddonValues>> {
  const { plan, client, ...at } = input;
  const refusal = portainerSwarmPortainerAddonRefusal(plan);
  if (refusal !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", refusal.problem, { hint: refusal.fix });
  }
  const enabled = enabledSwarmAddons(plan).filter(
    (addon): addon is PortainerSwarmAddonName => addon !== "portainer",
  );
  const resolved = new Map<PortainerSwarmAddonName, SwarmAddonValues>();
  if (enabled.length === 0) return resolved;
  const facts = await swarmAddonFacts(client, plan, at.environmentId);
  for (const addon of enabled) {
    const { values, addonPlan } = await swarmAddonInstall(deps, client, {
      plan,
      addon,
      facts,
      ...at,
    });
    refuseBlockedStack(addonPlan, swarmAddonStackName(addon));
    if (values !== undefined) resolved.set(addon, values);
  }
  return resolved;
}

/**
 * Reconciles dedicated static non-Git add-on stacks (`opscrew-<addon>`) on Portainer Swarm
 * (T11313, FR-11318):
 * - Refuses the `portainer` add-on on `target.provider === "portainer"`.
 * - Warns about `AllowBindMountsForRegularUsers` / Admin token when host-bind-mount add-ons
 *   are enabled.
 * - Reuses an already-deployed `opscrew-<addon>` stack for a second app on the same Swarm: the
 *   project that turned the add-on on owns its settings.
 * - Removes `opscrew-<addon>` only when this app used it or this project owns it, and no other app
 *   stack carries `dev.opscrew.addon.<addon>`: another's app may only not be deployed yet. Any other stack
 *   of that name stays as it is.
 */
export async function reconcilePortainerSwarmAddons(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    client: PortainerClient;
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
    preResolvedEnv?: ReadonlyMap<PortainerSwarmAddonName, SwarmAddonValues>;
    /** Between two looks at whether a deployed stack runs (default a real wait). */
    sleep?: ((ms: number) => Promise<void>) | undefined;
  } & StepPlanning,
): Promise<{ actions: PortainerSwarmAddonOutcome[] }> {
  const {
    plan,
    client,
    environmentId,
    swarmId,
    dataNodeId,
    planOnly = false,
    preResolvedEnv,
  } = input;
  const refusal = portainerSwarmPortainerAddonRefusal(plan);
  if (refusal !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", refusal.problem, { hint: refusal.fix });
  }
  const bindMountWarning = portainerSwarmBindMountWarning(plan);
  if (bindMountWarning !== undefined) deps.reporter.warn(bindMountWarning);

  const enabled = enabledSwarmAddons(plan).filter(
    (addon): addon is PortainerSwarmAddonName => addon !== "portainer",
  );
  const facts = await swarmAddonFacts(client, plan, environmentId);
  const turnedOff: PortainerSwarmAddonName[] = [];
  for (const addon of PORTAINER_SWARM_ADDON_NAMES) {
    if (enabled.includes(addon)) continue;
    const name = swarmAddonStackName(addon);
    if (!facts.stacks.some((stack) => stack.name.toLowerCase() === name)) continue;
    if (await isItsPortainerSwarmAddon(client, plan, facts, addon)) turnedOff.push(addon);
    else {
      // Another project's stays without a word; one that isn't OpsCrew's is named.
      const removal = { plan, addon, environmentId, swarmId, facts };
      leavesForeignStack(deps, await swarmAddonRemoval(client, removal), name);
    }
  }
  if (enabled.length === 0 && turnedOff.length === 0) return { actions: [] };

  const actions: PortainerSwarmAddonOutcome[] = [];
  const deployed: DeployedSwarmAddon[] = [];
  const toProcess: Array<{ addon: PortainerSwarmAddonName; mode: "install" | "remove" }> = [
    ...enabled.map((addon) => ({ addon, mode: "install" as const })),
    ...turnedOff.map((addon) => ({ addon, mode: "remove" as const })),
  ];

  for (const { addon, mode } of toProcess) {
    const addonStack = swarmAddonStackName(addon);
    const otherUsers = facts.otherUsers.get(addon) ?? [];
    const preResolved = preResolvedEnv?.get(addon);
    const { compose, addonPlan, values } =
      mode === "install"
        ? await swarmAddonInstall(deps, client, {
            plan,
            addon,
            environmentId,
            swarmId,
            dataNodeId,
            facts,
            planOnly,
            ...(preResolved === undefined ? {} : { values: preResolved }),
          })
        : {
            compose: undefined,
            values: undefined,
            addonPlan: await swarmAddonRemoval(client, {
              plan,
              addon,
              environmentId,
              swarmId,
              facts,
            }),
          };
    refuseBlockedStack(addonPlan, addonStack);
    const change = addonPlan.changes.find((c) => c.state === "change");
    if (change === undefined) {
      if (mode === "install") {
        const reason = addonPlan.changes.find(({ params }) => params.differs === true)?.reason;
        deps.reporter.info(
          reason ?? `Reusing existing Swarm add-on stack "${addonStack}" in Portainer.`,
        );
        actions.push({ addon, action: "reused" });
      } else if (otherUsers.length > 0) {
        deps.reporter.info(
          `Keeping Swarm add-on stack "${addonStack}" in Portainer because ${otherUsers.join(", ")} still uses it.`,
        );
        actions.push({ addon, action: "kept", usedBy: otherUsers });
      } else {
        actions.push({ addon, action: "noop" });
      }
      continue;
    }

    const addonHash = stackPlanHash(addonPlan);
    const isRemoval = mode === "remove";
    if (planOnly) {
      const step: SwarmStepPlan = {
        hash: addonHash,
        label: `${isRemoval ? "removal of the add-on stack" : "add-on stack"} ${addonStack}`,
        ...(isRemoval ? { typed: { phrase: addonStack, deletes: true } } : {}),
      };
      showStepPlan(deps, swarmAddonDetails(addonPlan), input, step);
      input.onPlan?.(step);
      actions.push({ addon, action: "planned", planHash: addonHash });
      continue;
    }
    const approval = await deps.approvals.request({
      kind: "stack-apply",
      planHash: addonHash,
      title: isRemoval
        ? `Remove unused Swarm add-on stack "${addonStack}" from Portainer`
        : `Deploy dedicated Swarm add-on stack "${addonStack}" in Portainer`,
      details: swarmAddonDetails(addonPlan),
      ...(isRemoval ? { allowDestroy: true, confirmPhrase: addonStack } : {}),
    });
    if (!approval.approved) {
      warnNotApproved(
        deps,
        `Swarm add-on stack ${isRemoval ? "removal" : "deployment"} ("${addonStack}")`,
        input,
      );
      actions.push({ addon, action: "noop", planHash: addonHash });
      continue;
    }
    let left: string[] = [];
    if (isRemoval) {
      ({ leftSecrets: left = [] } = await applySwarmAddonStack(client, addonPlan, {
        approvedHash: addonHash,
        allowDestroy: true,
      }));
    } else if (compose !== undefined && values !== undefined) {
      ({ leftSecrets: left = [] } = await applySwarmAddonStack(client, addonPlan, {
        approvedHash: addonHash,
        compose,
        ...values,
      }));
      deployed.push({ stack: addonStack, compose });
    }
    if (left.length > 0) deps.reporter.warn(swarmSecretsLeftText(addonStack, left));
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: `${isRemoval ? "remove" : "deploy"} static Swarm add-on stack ${addonStack} (${addonHash.slice(0, 12)})`,
      target: "portainer",
      decision: "allow",
    });
    actions.push({ addon, action: isRemoval ? "removed" : "installed", planHash: addonHash });
  }
  await warnOfDownSwarmAddons(deps, deployed, {
    state: async (stack) => {
      // Portainer deploys after it answered: until then the services have their earlier settings.
      const stacks = await client.listStacks(environmentId);
      const deploying = stacks.some(({ name, status }) => name === stack && status === 3);
      return deploying ? undefined : client.swarmStackState(environmentId, stack, {});
    },
    sleep: input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    where: (stack) =>
      `In Portainer, open Stacks, then ${stack}: it shows each service, its tasks and its logs.`,
  });
  return { actions };
}

/**
 * Enforces Constitution I / ADR 0042 isolation and alert-path rules for Portainer Swarm
 * autoscaling before `--plan-only` returns or any mutation runs (B5, B5-R2).
 */
export function requireValidPortainerSwarmAutoscale(
  plan: DeployPlan,
  allStacks: readonly { readonly name: string }[],
): void {
  const autoscale = plan.scaling?.swarmAutoscale;
  if (autoscale === undefined) return;
  const stackName = swarmScalerStackName(plan.app.name);
  const ownStackName = portainerStackName(plan);
  const sharedWithPreviews =
    plan.environment?.previews !== undefined || allStacks.some(({ name }) => isPreviewsStack(name));
  const otherAppRunner = allStacks.some(
    (s) => s.name.startsWith("opscrew-runner-") && s.name !== `opscrew-runner-${plan.app.name}`,
  );
  const hasAlertPath =
    plan.observability?.check?.enabled === true ||
    plan.observability?.monitoring?.enabled === true ||
    plan.observability?.grafanaCloud?.enabled === true ||
    plan.observability?.beszel?.enabled === true;
  const installIssues = controllerInstallIssues(plan, {
    swarmAutoscale: autoscale,
    otherApps: allStacks
      .filter(
        (s) => s.name.startsWith("opscrew-") && s.name !== ownStackName && s.name !== stackName,
      )
      .map((s) => s.name.slice("opscrew-".length)),
    sharedWithPreviews,
    otherAppRunner,
    copyKeyMisplaced: false,
    hasAlertPath,
    fullPoolMonthlyCost: {
      amount: plan.cost.monthly.amount,
      currency: autoscale.monthlyBudgetCap.currency,
    },
  });
  if (installIssues.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot install the Swarm autoscaler: ${installIssues.join(" ")} Nothing was changed.`,
      {
        hint: "Fix the isolation or alert-path precondition(s) above, then run `opscrew provision` again.",
      },
    );
  }
}

/**
 * Installs, updates, or removes the separate static non-Git Portainer Swarm autoscaler stack
 * (`opscrew-<app>-scaler`) with immutable content-hashed Swarm `config` recipe, zero
 * `PORTAINER_API_KEY`, typed `<app>-<env>`, and `allowDestroy: true` when `allowScaleInRemoval`
 * is true (Feature 113, T11323, FR-11324, FR-11325, FR-11328).
 */
export async function syncPortainerSwarmScalerStack(
  deps: PhaseDeps,
  client: Pick<
    PortainerClient,
    | "listStacks"
    | "getStackFile"
    | "createSwarmStringStack"
    | "removeStack"
    | "createSwarmConfig"
    | "listSwarmConfigs"
  >,
  plan: DeployPlan,
  options: {
    readonly environmentId: number;
    readonly swarmId: string;
    readonly dataNodeId: string;
    readonly nodeCount: number;
  } & StepPlanning,
): Promise<{
  readonly action: "installed" | "removed" | "planned" | "noop";
  readonly stackName: string;
  readonly planHash?: string;
  readonly stackId?: number;
}> {
  const stackName = swarmScalerStackName(plan.app.name);
  const environment = plan.environment?.name ?? "prod";
  /** With `planOnly`: shows the plan with its approval's `details`, and names it. */
  const planned = (details: string, planHash: string, removes: boolean) => {
    const step: SwarmStepPlan = {
      hash: planHash,
      label: `${removes ? "removal of the autoscaler's stack" : "autoscaler's stack"} ${stackName}`,
      typed: { phrase: `${plan.app.name}-${environment}`, deletes: removes },
    };
    showStepPlan(deps, details, options, step);
    options.onPlan?.(step);
    return { action: "planned" as const, stackName, planHash };
  };
  const allStacks = await client.listStacks(options.environmentId);
  const existing = allStacks.find((s) => s.name === stackName);
  const { existingCompose } = await staticStackCompose(client, allStacks, stackName);

  const autoscale = plan.scaling?.swarmAutoscale;
  if (autoscale === undefined) {
    if (existing === undefined) {
      return { action: "noop", stackName };
    }
    const removePlan = planSwarmScalerStack(
      {
        stacks: allStacks,
        ...(existingCompose === undefined ? {} : { existingCompose }),
      },
      {
        app: plan.app.name,
        environment,
        environmentId: options.environmentId,
        swarmId: options.swarmId,
        action: "remove",
      },
    );
    if (leavesForeignStack(deps, removePlan, stackName)) return { action: "noop", stackName };
    const planHash = stackPlanHash(removePlan);
    if (options.planOnly === true) return planned(changeTitles(removePlan), planHash, true);
    const confirmPhrase = `${plan.app.name}-${environment}`;
    const approval = await deps.approvals.request({
      kind: "stack-apply",
      planHash,
      title: `Remove static Swarm autoscaler stack "${stackName}" from Portainer`,
      details: changeTitles(removePlan),
      confirmPhrase,
      allowDestroy: true,
    });
    if (!approval.approved) {
      warnNotApproved(deps, `Swarm autoscaler stack removal ("${stackName}")`, options);
      return { action: "noop", stackName, planHash };
    }
    const result = await applySwarmScalerStack(client, removePlan, {
      approvedHash: planHash,
      confirmPhrase,
      allowDestroy: true,
    });
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: `remove static Swarm autoscaler stack ${stackName} (${planHash.slice(0, 12)})`,
      target: "portainer",
      decision: "allow",
    });
    return {
      action: "removed",
      stackName,
      planHash,
      ...(result.stackId === undefined ? {} : { stackId: result.stackId }),
    };
  }

  // B5: enforce Constitution I / ADR 0042 isolation and alert-path rules before planning install.
  requireValidPortainerSwarmAutoscale(plan, allStacks);

  const allowScaleInRemoval =
    autoscale.web?.allowScaleInRemoval === true ||
    (autoscale.workers ?? []).some((w) => w.allowScaleInRemoval);
  const rendered = renderSwarmScalerStack(plan, {
    dataNodeId: options.dataNodeId,
    nodeCount: options.nodeCount,
    pricing: {
      billing: "kept",
      monthlyTotal: plan.cost.monthly.amount,
      currency: autoscale.monthlyBudgetCap.currency,
    },
    gateScript: SWARM_GATE_SCRIPT,
  });
  const installPlan = planSwarmScalerStack(
    {
      stacks: allStacks,
      ...(existingCompose === undefined ? {} : { existingCompose }),
    },
    {
      app: plan.app.name,
      environment,
      environmentId: options.environmentId,
      swarmId: options.swarmId,
      action: "install",
      allowScaleInRemoval,
      compose: rendered.yaml,
      recipeSha256: rendered.recipeSha256,
      configs: rendered.configs.map((c) => ({ name: c.name, sha256: c.sha256 })),
    },
  );
  const blocked = installPlan.changes.find((c) => c.state === "blocked");
  if (blocked !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      blocked.reason ?? `Cannot deploy ${stackName} in Portainer.`,
    );
  }
  const planHash = stackPlanHash(installPlan);
  if (installPlan.changes.every((c) => c.state === "in-place")) {
    return { action: "noop", stackName, planHash };
  }
  const details = [
    `Stack: ${stackName} (separate static string stack, non-Git, non-webhook, zero PORTAINER_API_KEY)`,
    `Recipe SHA-256: ${rendered.recipeSha256}`,
    `Metrics mode: ${rendered.hasGlobalCollector ? "global collector (multi-node)" : "local manager stats (single-node)"}`,
    `Scale-in removal: ${allowScaleInRemoval ? "enabled (requires allowDestroy)" : "disabled"}`,
    "Note: Portainer Git redeploys briefly return services to minCopies until the rolling update settles and the scale-gate reconciles.",
    swarmAutoscaleDisclosure(plan.app.name, "portainer"),
  ].join("\n");
  if (options.planOnly === true) return planned(details, planHash, false);
  const confirmPhrase = `${plan.app.name}-${environment}`;
  const approval = await deps.approvals.request({
    kind: "stack-apply",
    planHash,
    title: `Deploy static non-Git Swarm autoscaler stack "${stackName}" in Portainer`,
    details,
    confirmPhrase,
    ...(allowScaleInRemoval ? { allowDestroy: true } : {}),
  });
  if (!approval.approved) {
    warnNotApproved(deps, `Swarm autoscaler stack deployment ("${stackName}")`, options);
    return { action: "noop", stackName, planHash };
  }
  const configContents = Object.fromEntries(rendered.configs.map((c) => [c.name, c.content]));
  const result = await applySwarmScalerStack(client, installPlan, {
    approvedHash: planHash,
    confirmPhrase,
    ...(allowScaleInRemoval ? { allowDestroy: true } : {}),
    compose: rendered.yaml,
    configs: configContents,
  });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `deploy static Swarm autoscaler stack ${stackName} (${planHash.slice(0, 12)})`,
    target: "portainer",
    decision: "allow",
  });
  return {
    action: "installed",
    stackName,
    planHash,
    ...(result.stackId === undefined ? {} : { stackId: result.stackId }),
  };
}
