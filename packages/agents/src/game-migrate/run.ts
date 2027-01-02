/**
 * Game runtime migration runner: `prepare` (Native -> Docker first run), cutover (`hold`,
 * `backup`, `seed-docker` or `linuxgsm(seedFrom)`, `game-agent`/`native-game-agent`), `settle`
 * (Docker destination only), automatic hash-approved rollback (`release`), interruption/resume,
 * and concurrent lock safety (feature 092, T9211, plan.md D4, D5, D8, D9, spec FR-9240 to
 * FR-9242, FR-9250 to FR-9252, SC-9202 to SC-9204, SC-9207).
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  type ApplyOptions,
  type ApplyResult,
  applyHostPlan,
  buildGameAgentStep,
  type DesiredLinuxGsmPorts,
  type DesiredStartScript,
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  GAME_MIGRATE_ROOT_DIR,
  GAME_MIGRATION_ID_RE,
  type GameMigrateInspectResult,
  type GameMigratePhase,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrateStepParams,
  type GameMigrationRuntime,
  gameMigrateAppDir,
  gameMigrateDir,
  gameMigrateDockerRoot,
  gameMigrateLockPath,
  gameMigrateNativeRoot,
  gameMigrateStatePath,
  HostApplyError,
  type HostPlan,
  HostPlanSchema,
  type HostPrivilege,
  type HostStep,
  hostPlanHash,
  inspectGameMigration,
  inspectLinuxGsm,
  isCarriedTopLevelName,
  JOURNAL_HELPER_STAT,
  JOURNAL_SUDOERS_STAT,
  type LinuxGsmFacts,
  parseGameMigrateState,
  planLinuxGsm,
  readGameAgentBoundsSha256,
  readGameMigrateState,
  type SteamLogin,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import {
  appDir,
  GAME_RCON_PASSWORD_SECRET,
  gameAgentBoundsHash,
  hasRemoteServices,
  IMAGES,
  MOVE_HOLD_SENTINEL,
  nativeRconVariable,
  type RenderedFile,
  renderDeployment,
  renderGameAgentBounds,
  renderNativeGameAgentScript,
  renderWorkflowFiles,
  runtimeDir,
  shellQuote,
  TOOLS,
  workflowStepPaths,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type GameMigration,
  type GameMigrationArchive,
  gameNeedsSteamLogin,
  gameServerAgentOf,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  isCloudTarget,
  isMeshOnlyNetwork,
  linuxGsmOf,
  linuxGsmRconToken,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { CreateQuerySocket } from "@opscrew/server-agent";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { requirePipeline } from "../environments/no-runner";
import { keepSteamLogin, requireSteamLogin } from "../game-steam/login";
import { imageInputs } from "../promote/redeploy";
import type { ImageReads } from "../promote/types";
import {
  deploymentRenderContext,
  type GitHubSetup,
  nativeRconPassword,
  nativeRconPasswordPlan,
  setupGitHub,
  storeNativeRconPassword,
} from "../provision";
import { firstPasswordNote } from "../provision/first-password";
import { requireValidGameServerPolicies } from "../provision/game-agent";
import { gameUfwPorts, linuxGsmPortsOf } from "../provision/linuxgsm";
import {
  type ApprovedStoreWrite,
  approveServerSecrets,
  requireMovedBack,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import { readStartScript, startScriptApprovalNote } from "../provision/start-script";
import {
  type DeployFilesProposal,
  deploymentBranchSnapshot,
  dispatchAndWaitDeployWorkflow,
  proposeRenderedDeployFiles,
} from "../retarget/steps";
import type { RetargetGitHubApi } from "../retarget/types";
import { settleRecoveryKeys } from "../secrets/recipients";
import {
  describeHostPlan,
  type EngineFactory,
  hostPlanFile,
  PlanRefusedError,
  requireGitRepo,
  requireNoBlockers,
  writePlan,
} from "../shared";
import { readDockerVersion, requireDockerFor32Bit } from "../shared/docker-32bit";
import type { OtherAppsServices } from "../shares/guard";
import { deployShell } from "../status/certificates";
import {
  checkDestinationListeners,
  compareA2sToBaseline,
  createA2sBaselineProbe,
  GAME_MIGRATION_CHECK_POLL_INTERVAL_MS,
  GAME_MIGRATION_CHECK_TIMEOUT_MS,
  GAME_MIGRATION_STABLE_UPTIME_MS,
  probeA2sBaseline,
  requireA2sBaselineBeforeHold,
  resolveMigrationServerAddress,
  toStoredBaseline,
  waitForDestinationCheck,
} from "./check";
import { deriveMigrationId, readUsedMigrationIds, recordUsedMigrationId } from "./id";
import { readOtherAppsForMigration } from "./other-apps";
import {
  dockerServicesMountingGameData,
  type GameMigrateGitHubReader,
  loadMigrationPlans,
  readDestinationPlan,
} from "./plans";
import { buildGameMigrationPreview, formatGameMigrationPreview } from "./preview";
import { withRconVariable } from "./rcon-commands";
import {
  type A2SBaselineResult,
  assertNoGameMigrationRefusals,
  evaluateGameMigrationRefusals,
  evaluatePlanRefusals,
} from "./refusals";
import {
  ABORT_COMMAND,
  DISCARD_COMMAND,
  FINISH_COMMAND,
  MIGRATE_COMMAND,
  refused,
  runtimeLabel,
} from "./texts";

/**
 * Sentinel emitted inside the deploy-time `.move.waiting` hold block by `@opscrew/iac-templates`.
 * Presence of this sentinel proves `MODE=deploy` holds the Docker game while `.move.waiting` is
 * empty (distinct from `moveRollbackRefusal()`, which only checks `MODE=rollback`).
 */
export const GAME_MIGRATE_MOVE_HOLD_SENTINEL = MOVE_HOLD_SENTINEL;

/**
 * Non-existent digest used ONLY when calling the read-only `inspectGameMigration` shell probe
 * before a Native -> Docker destination image exists on the server (`verifyDestinationImage: false`).
 * NEVER placed in any host plan step (`prepare` omits `dockerImageDigest` completely).
 */
const INSPECT_PROBE_ABSENT_DIGEST = `sha256:${"0".repeat(64)}`;

const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const IMAGE_WITH_DIGEST_RE = /^[^@\s'"`$\\]+@(sha256:[0-9a-f]{64})$/;
const STATE_DIGEST_DETAIL_RE = /\bdigest=(sha256:[0-9a-f]{64})\b/;
/** Positive markers for a native LinuxGSM deploy workflow (never inferred merely by absence of `docker compose`). */
const POSITIVE_LINUXGSM_WORKFLOW_RE = /\bopscrew-gamesrv-[a-z0-9-]+\.service\b|\blinuxgsm\b/i;
/** Exact systemd unit marker emitted by OpsCrew's native LinuxGSM workflow. */
const NATIVE_UNIT_WORKFLOW_RE = /\bopscrew-gamesrv-[a-z0-9-]+\.service\b/;
/** Container/orchestrator deploy markers that MUST NOT be classified as LinuxGSM. */
const CONTAINER_DEPLOY_WORKFLOW_RE =
  /\bdocker[\s-]+compose\b|\bdocker\s+stack\b|\bdocker\s+run\b|\bportainer\b|\/api\/stacks\b/i;
/** App-image or non-Compose container deployers that never appear in a native LinuxGSM workflow. */
const APP_CONTAINER_WORKFLOW_RE =
  /\bexport\s+APP_IMAGE=|printf\s+'APP_IMAGE=|\bdocker[\s-]+compose\s+pull\b|\bdocker\s+stack\b|\bportainer\b|\/api\/stacks\b/i;

function isNativeSupportingCompose(text: string): boolean {
  if (!text.includes("LinuxGSM runs under systemd")) return false;
  try {
    const parsed = parseYaml(text) as { services?: Record<string, unknown> } | null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.services !== null &&
      typeof parsed.services === "object" &&
      "app" in parsed.services
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
const DEFAULT_ROLLBACK_VERIFY_TIMEOUT_MS = 5 * 60_000;

/** Low-level SSH / TCP transport error codes indicating a dropped connection. */
const TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
]);

/** Transport timeout code (only treated as a connection drop outside `HostApplyError`). */
const TRANSPORT_TIMEOUT_CODE = "ETIMEDOUT";

/** Typed transport error that `RemoteExec` implementations or tests may throw on a dropped link. */
export class RemoteTransportError extends Error {
  readonly transport = true;
  readonly code?: string | undefined;

  constructor(message: string, options?: { readonly code?: string; readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RemoteTransportError";
    this.code = options?.code;
  }
}

/** Pinned commit snapshot of the deploy branch used for fail-closed workflow inspection. */
export interface PinnedBranchSnapshot {
  /** Exact 40- or 64-char hex commit SHA fetched from the deploy branch. */
  readonly commitSha: string;
  /** Reads a repository file at `commitSha`, or returns `undefined` if absent. */
  readonly read: (path: string) => Promise<string | undefined>;
}

/** Result of checking whether the deploy branch workflow honors the `.move.waiting` marker. */
export type MarkerWorkflowCheckResult =
  | {
      readonly ok: true;
      readonly mode: "linuxgsm" | "docker-hold";
      readonly commitSha: string;
    }
  | {
      readonly ok: false;
      readonly reason: "missing-hold-sentinel" | "unreadable-workflow" | "unparseable-workflow";
      readonly commitSha?: string | undefined;
      readonly message: string;
      readonly hint: string;
      readonly proposal?: DeployFilesProposal | undefined;
    };

/** Role of a host plan built during a game runtime migration. */
export type GameMigrationPlanRole = "prepare" | "cutover" | "settle" | "rollback";

/** One hash-bindable host plan listed and approved before applying changes. */
export interface GameMigrationPlanEntry {
  readonly role: GameMigrationPlanRole;
  readonly plan: HostPlan;
  readonly hash: string;
  readonly hasChanges: boolean;
  readonly title: string;
}

/** Server-side adapter for game runtime migrations (backed by `@opscrew/connector-ssh-host`). */
export interface GameMigrationHostApi {
  inspect(
    remote: RemoteExec,
    params: GameMigrateStepParams | Record<string, string | number | boolean>,
  ): Promise<GameMigrateInspectResult>;
  readState(remote: RemoteExec, app: string, id: string): Promise<GameMigrateState | undefined>;
  writeState(remote: RemoteExec, app: string, id: string, state: GameMigrateState): Promise<void>;
  /** With `ports`, also reads the game's ports as the `linuxgsm` step would write them (094). */
  readLinuxGsm?(
    remote: RemoteExec,
    app: string,
    serverScript?: string,
    ports?: DesiredLinuxGsmPorts,
    /** The game's Steam login, compared on the server (#636). */
    steamLogin?: SteamLogin,
  ): Promise<LinuxGsmFacts>;
  listStates(remote: RemoteExec, app: string): Promise<readonly GameMigrateState[]>;
  readGameAgentBoundsSha256?(remote: RemoteExec, app: string): Promise<string | undefined>;
  readDeployedImageDigest?(remote: RemoteExec, app: string): Promise<string | undefined>;
  isLockHeld?(remote: RemoteExec, app: string, id: string): Promise<boolean>;
  apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult>;
}

/** Injectable collaborators for {@link runGameMigration} (defaults wire real connectors). */
export interface RunGameMigrationServices {
  readonly host?: Partial<GameMigrationHostApi> | undefined;
  readonly git?: GitClient | undefined;
  readonly githubSetup?: GitHubSetup | undefined;
  readonly githubApi?:
    | (Pick<RetargetGitHubApi, "dispatchWorkflow" | "waitForWorkflowRun" | "getRepoVariable"> &
        ImageReads)
    | undefined;
  readonly readBranchSnapshot?:
    | ((branch: string) => Promise<PinnedBranchSnapshot | undefined>)
    | undefined;
  readonly renderDeployFiles?: ((plan: DeployPlan) => Promise<readonly RenderedFile[]>) | undefined;
  readonly proposeDeployFiles?:
    | ((input: {
        readonly plan: DeployPlan;
        readonly files: readonly RenderedFile[];
        readonly branch: string;
      }) => Promise<DeployFilesProposal>)
    | undefined;
  readonly runDeployWorkflow?:
    | ((input: { readonly plan: DeployPlan; readonly digest: string }) => Promise<void>)
    | undefined;
  readonly createSocket?: CreateQuerySocket | undefined;
  readonly a2sDeadlineMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stableUptimeMs?: number | undefined;
  readonly rollbackVerifyTimeoutMs?: number | undefined;
  readonly rollbackVerifyPollMs?: number | undefined;
  readonly engine?: EngineFactory | undefined;
  readonly remote?: ((host: string) => RemoteExec) | undefined;
  /** The adapter that writes the deploy secrets kept on the app's server (default: `applyHostPlan`). */
  readonly secretsHost?: ServerSecretsServices["host"];
  readonly otherApps?: OtherAppsServices | undefined;
}

/** Options for {@link runGameMigration}. */
export interface RunGameMigrationOptions {
  readonly github: GameMigrateGitHubReader;
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly remote?: RemoteExec | undefined;
  readonly privilege?: HostPrivilege | undefined;
  readonly rootImage?: string | undefined;
  readonly hostAddress?: string | undefined;
  /** Repeatable `--approve <hash>` flags for non-interactive runs. */
  readonly approveHashes?: readonly string[] | undefined;
  /** Preview and list host plans with their hashes without changing anything. */
  readonly planOnly?: boolean | undefined;
  readonly otherApps?: readonly string[] | undefined;
  readonly sourceHasScriptConfigDir?: boolean | undefined;
  readonly existingCarriedPaths?: ReadonlySet<string> | undefined;
  /** Override 3-byte random source for deterministic migration id generation in tests. */
  readonly randomBytes?: (() => Uint8Array) | undefined;
  readonly services?: RunGameMigrationServices | undefined;
}

export type RunGameMigrationOutcome =
  | "plan-only"
  | "marker-workflow-stop"
  | "pr-pending"
  | "cut-over"
  | "rolled-back";

/** Structured result returned by {@link runGameMigration}. */
export interface RunGameMigrationResult {
  readonly outcome: RunGameMigrationOutcome;
  readonly done: boolean;
  readonly step: "preview" | "started" | "cut-over" | "rolled-back";
  readonly migrationId?: string | undefined;
  readonly workflowCommitSha?: string | undefined;
  readonly plans: readonly GameMigrationPlanEntry[];
  readonly proposal?: DeployFilesProposal | undefined;
  readonly archive?: GameMigrationArchive | undefined;
  readonly failureReason?: string | undefined;
  readonly destinationCopyPath?: string | undefined;
  readonly backupDir?: string | undefined;
  readonly sourceVerified?: boolean | undefined;
  readonly next: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Small pure helpers

/** Generates a migration id matching `^m-[0-9]{8}-[0-9a-f]{6}$` (FR-9201). */
export function generateMigrationId(
  now: Date,
  randomSource: () => Uint8Array = () => nodeRandomBytes(3),
): string {
  const yyyy = String(now.getUTCFullYear()).padStart(4, "0");
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const bytes = randomSource();
  const hex = Buffer.from(bytes.slice(0, 3)).toString("hex").padEnd(6, "0").slice(0, 6);
  return `m-${yyyy}${mm}${dd}-${hex}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when `error` indicates migration lock contention (`flock -n 9`). Never triggers rollback. */
export function isLockHeldError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth++) {
    if (cur instanceof Error) {
      const msg = cur.message.toLowerCase();
      if (
        msg.includes("another game migration run") ||
        (msg.includes("already in progress") && msg.includes("migration")) ||
        msg.includes("migration lock")
      ) {
        return true;
      }
      cur = cur.cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * True ONLY when `error` represents a real SSH/network transport drop (typed
 * {@link RemoteTransportError} or OS socket error codes `ECONNRESET`, `EPIPE`, `ECONNREFUSED`,
 * `EHOSTUNREACH`, `ENETUNREACH`, `ECONNABORTED`, plus `ETIMEDOUT` on non-`HostApplyError`
 * transport failures).
 *
 * Step timeouts (`HostApplyError` without an underlying socket drop) and deploy-workflow wait
 * timeouts NEVER match here, so after `hold` they trigger automatic rollback instead of stranding
 * the server stopped.
 */
export function isConnectionDroppedError(error: unknown): boolean {
  const fromHostApply = error instanceof HostApplyError;
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth++) {
    if (cur instanceof RemoteTransportError) {
      return true;
    }
    if (typeof cur === "object") {
      if ((cur as { readonly transport?: unknown }).transport === true) {
        return true;
      }
      const code = (cur as { readonly code?: unknown }).code;
      if (typeof code === "string") {
        if (TRANSPORT_ERROR_CODES.has(code)) {
          return true;
        }
        if (!fromHostApply && code === TRANSPORT_TIMEOUT_CODE) {
          return true;
        }
      }
      if (cur instanceof Error) {
        cur = cur.cause;
        continue;
      }
    }
    break;
  }
  return false;
}

/** Extracts the cutover-bound `sha256:<64 hex>` digest recorded in `<id>/state.json` events. */
function extractDigestFromState(state: GameMigrateState | undefined): string | undefined {
  if (state === undefined) return undefined;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const detail = state.events[i]?.detail;
    if (detail === undefined) continue;
    const match = STATE_DIGEST_DETAIL_RE.exec(detail);
    if (match?.[1] !== undefined && SHA256_DIGEST_RE.test(match[1])) {
      return match[1];
    }
  }
  return undefined;
}

/** Fallback lookup for the cutover-bound digest in locally saved `.opscrew/plans/host-*.json`. */
async function readDigestFromSavedHostPlans(
  deps: Pick<PhaseDeps, "paths">,
  migrationId: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await readdir(deps.paths.files.plansDir);
  } catch {
    return undefined;
  }
  for (const name of entries) {
    if (!name.startsWith("host-") || !name.endsWith(".json")) continue;
    const raw = await readTextIfExists(join(deps.paths.files.plansDir, name));
    if (raw === undefined) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      continue;
    }
    const plan = HostPlanSchema.safeParse(parsedJson);
    if (!plan.success) continue;
    for (const step of plan.data.steps) {
      if (
        step.id === "game-migrate" &&
        step.params.id === migrationId &&
        typeof step.params.dockerImageDigest === "string" &&
        SHA256_DIGEST_RE.test(step.params.dockerImageDigest)
      ) {
        return step.params.dockerImageDigest;
      }
    }
  }
  return undefined;
}

function hasCompletedPhase(state: GameMigrateState | undefined, phase: GameMigratePhase): boolean {
  if (state === undefined) return false;
  let last: GameMigrateState["events"][number] | undefined;
  for (const ev of state.events) {
    if (ev.phase === phase) last = ev;
  }
  return last?.outcome === "ok";
}

function hasPhaseStarted(state: GameMigrateState | undefined, phase: GameMigratePhase): boolean {
  return state?.events.some((ev) => ev.phase === phase) === true;
}

function isInterruptedRollback(state: GameMigrateState | undefined): boolean {
  if (state === undefined) return false;
  if (state.status === "rolled-back") return true;
  return state.status === "in-progress" && hasPhaseStarted(state, "release");
}

function afterPrivateNetwork(plan: DeployPlan): boolean {
  return hasRemoteServices(plan) && plan.network !== undefined && !isMeshOnlyNetwork(plan.network);
}

function migrationFromOf(plan: DeployPlan): GameMigration["from"] {
  const runtime = gameServerRuntimeOf(plan);
  return {
    runtime,
    ...(plan.gameServer?.linuxgsm !== undefined ? { linuxgsm: plan.gameServer.linuxgsm } : {}),
    ...(plan.gameServer?.agent !== undefined ? { agent: plan.gameServer.agent } : {}),
    workers: plan.processes.workers,
    ...(plan.deploy.healthTimeoutSeconds !== undefined
      ? { healthTimeoutSeconds: plan.deploy.healthTimeoutSeconds }
      : {}),
    ...(plan.app.healthCheck !== undefined ? { healthCheck: plan.app.healthCheck } : {}),
  };
}

function restoredSourceApp(
  baseApp: DeployPlan["app"],
  from: GameMigration["from"],
): DeployPlan["app"] {
  if (from.healthCheck !== undefined) {
    return { ...baseApp, healthCheck: from.healthCheck };
  }
  if (from.runtime === "linuxgsm" && baseApp.healthCheck?.kind === "linuxgsm") {
    return { ...baseApp, healthCheck: { kind: "process" } };
  }
  return baseApp;
}

const MISSING_FROM_WORKERS_ERRORS = new WeakSet<Error>();

/**
 * Shared error when an older migration (without `gameServer.migration.from.workers`) must
 * reconstruct the source plan to restore `opscrew/plan.yaml` (issue #632).
 */
export function missingFromWorkersRefusal(
  migrationId: string,
  branch: string,
  command: string,
): OpsCrewError {
  const error = refused(
    `Migration ${migrationId} was started by an earlier version of OpsCrew that did not record \`gameServer.migration.from.workers\`, and OpsCrew could not read the source plan from deploy branch "${branch}". Nothing on the server was changed.`,
    `Copy the source plan's \`processes.workers\` list from git history into \`gameServer.migration.from.workers\` in opscrew/plan.yaml (or finish the migration with \`${FINISH_COMMAND}\`), then run \`${command}\` again.`,
  );
  MISSING_FROM_WORKERS_ERRORS.add(error);
  return error;
}

function isMissingFromWorkersRefusal(error: unknown): boolean {
  return error instanceof Error && MISSING_FROM_WORKERS_ERRORS.has(error);
}

function withMigrationRecord(
  plan: DeployPlan,
  migration: GameMigration,
  gameRuntime?: GameMigrationRuntime,
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    ...(gameRuntime === undefined ? {} : { deployment: { ...plan.deployment, gameRuntime } }),
    gameServer: {
      ...plan.gameServer,
      runtime: gameServerRuntimeOf(plan),
      migration,
    },
  });
}

function restoreSourcePlan(source: DeployPlan, destination: DeployPlan): DeployPlan {
  const { migration: _dropped, ...cleanGameServer } = source.gameServer ?? {};
  const seenHashes = new Set(source.approvals.map((a) => `${a.kind}:${a.planHash}:${a.at}`));
  const mergedApprovals = [
    ...source.approvals,
    ...destination.approvals.filter((a) => !seenHashes.has(`${a.kind}:${a.planHash}:${a.at}`)),
  ];
  return DeployPlanSchema.parse({
    ...source,
    approvals: mergedApprovals,
    deployment: {
      ...source.deployment,
      gameRuntime: gameServerRuntimeOf(source),
    },
    ...(source.gameServer !== undefined ? { gameServer: cleanGameServer } : {}),
  });
}

function carriedParamFromInspect(
  inspect: GameMigrateInspectResult,
  fromRuntime: GameMigrationRuntime,
  toRuntime: GameMigrationRuntime,
  serverScript: string,
): string {
  const names = new Set<string>();
  for (const entry of inspect.source.entries) {
    const top = entry.name.split("/")[0] ?? "";
    if (top !== "" && isCarriedTopLevelName(fromRuntime, toRuntime, top, serverScript)) {
      names.add(top);
    }
  }
  if (names.size === 0) {
    names.add("serverfiles");
  }
  return [...names].sort().join(" ");
}

function publicPortsParam(plan: DeployPlan): string {
  return (plan.app.publicPorts ?? []).map((p) => `${p.port}/${p.protocol}`).join(" ");
}

function stepIdsForAudit(plan: HostPlan, appliedIds?: readonly string[]): string[] {
  const targetSteps =
    appliedIds !== undefined
      ? plan.steps.filter((s) => appliedIds.includes(s.id))
      : plan.steps.filter((s) => s.state === "change");
  const labels = targetSteps.map((s) =>
    s.id === "game-migrate" && typeof s.params.phase === "string"
      ? `game-migrate:${s.params.phase}`
      : s.id,
  );
  return labels.length > 0 ? labels : ["none"];
}

function formatDisclosure(app: string, id: string): string {
  return [
    `Disclosure (ADR 0043): during the move, root holds a copy of the carried files (game credentials included) in ${gameMigrateDir(app, id)}/ until \`${FINISH_COMMAND}\` or \`${DISCARD_COMMAND}\`.`,
    "The rollback host plan approved here runs automatically without asking again if any step after `hold` or the post-move check fails; it deletes nothing.",
  ].join(" ");
}

/**
 * What the move does with RCON's password (feature 091), beside its host plans: the secret is
 * GitHub's, which no host plan changes. `undefined` when the destination needs none.
 */
async function rconSecretDisclosure(
  deps: Pick<PhaseDeps, "paths">,
  destination: DeployPlan,
): Promise<string | undefined> {
  const planned = await nativeRconPasswordPlan(deps, destination);
  if (planned === undefined) return undefined;
  const { place, kept } = planned;
  const password = kept
    ? "The game keeps the RCON password it has."
    : "The password is a new one that OpsCrew generates.";
  if (place.on === "server") {
    return `Once the native game passes its check, OpsCrew adds ${place.name} to the app's deploy secrets on its own server, by a plan of its own that you approve before anything changes: the native deploy gives RCON's password to the game agent from there. ${password}`;
  }
  const where =
    place.environment === undefined
      ? "the repository's GitHub Actions secrets"
      : `the GitHub environment ${place.environment}`;
  return `Once the native game passes its check, OpsCrew sets the secret ${place.name} in ${where} (encrypted before upload, never shown), before it opens the pull request: the native deploy gives RCON's password to the game agent from there. ${password}`;
}

function approveFlagsHint(plans: readonly GameMigrationPlanEntry[]): string {
  const flags = plans
    .filter((entry) => entry.hasChanges)
    .map((entry) => `--approve ${entry.hash}`)
    .join(" ");
  return `To apply these plans without prompts, run: ${MIGRATE_COMMAND} ${flags}`;
}

function stripSensitiveAddress(text: string, hostAddress: string | undefined): string {
  if (hostAddress === undefined || hostAddress.trim() === "") return text;
  return text.split(hostAddress).join("the server");
}

function sanitizeStepFailureReason(error: unknown, defaultReason: string): string {
  if (error instanceof HostApplyError) {
    const applied = error.applied.length > 0 ? ` after ${error.applied.join(", ")}` : "";
    return `A cutover host step failed${applied}.`;
  }
  if (error instanceof OpsCrewError) {
    if (error.message.includes("deploy workflow")) {
      return "The deploy workflow failed to start the Docker destination.";
    }
    if (error.message.includes("deploy branch") && error.message.includes("changed")) {
      return "The deploy branch changed before the Docker deploy workflow could run.";
    }
  }
  return defaultReason;
}

// ---------------------------------------------------------------------------------------------
// Core Lead tightened marker workflow check (pinned commit SHA, fail-closed)

export interface CheckMarkerWorkflowInput {
  readonly deps: Pick<PhaseDeps, "audit" | "redactor">;
  /** Plan naming `cicd.workflowPath` and `cicd.branch`. */
  readonly plan: DeployPlan;
  readonly branch: string;
  /** Pinned commit snapshot of `branch`, or `undefined` if branch could not be fetched. */
  readonly snapshot: PinnedBranchSnapshot | undefined;
  /** Called only when a Docker workflow lacks `# opscrew:move-hold v1` to open an update PR. */
  readonly proposeUpdatedFiles?: (() => Promise<DeployFilesProposal>) | undefined;
}

/**
 * Checks the deploy branch workflow at a pinned commit SHA before any server mutation:
 * - LinuxGSM workflow (no `docker compose`) -> Pass (`mode: "linuxgsm"`);
 * - Docker workflow (`docker compose`) WITH `# opscrew:move-hold v1` -> Pass (`mode: "docker-hold"`);
 * - Docker workflow WITHOUT `# opscrew:move-hold v1` -> Stop before any server touch;
 * - Unreadable, missing, or unparseable workflow / step script -> Stop (fail closed).
 *
 * Always audits the pinned commit SHA and outcome as step evidence (no secrets/IP/server name).
 */
export async function checkMarkerWorkflow(
  input: CheckMarkerWorkflowInput,
): Promise<MarkerWorkflowCheckResult> {
  const { deps, plan, branch, snapshot } = input;
  const workflowPath = plan.cicd.workflowPath;

  const auditCheck = (target: string, allow: boolean, mode: string) =>
    deps.audit.append({
      kind: "git",
      actor: "opscrew",
      action: "game-migrate:marker-workflow-check",
      phase: "provision",
      target,
      decision: allow ? "allow" : "deny",
      detail: `mode=${mode}`,
    });

  if (snapshot === undefined || !COMMIT_SHA_RE.test(snapshot.commitSha)) {
    await auditCheck(branch, false, "unreadable-workflow");
    return {
      ok: false,
      reason: "unreadable-workflow",
      message: `OpsCrew could not fetch or pin a commit on deploy branch "${branch}" to inspect ${workflowPath}. Nothing was changed.`,
      hint: `Check that "${branch}" exists on origin and is readable, then run \`${MIGRATE_COMMAND}\` again.`,
    };
  }

  const { commitSha } = snapshot;
  const workflowText = await snapshot.read(workflowPath);
  if (workflowText === undefined || workflowText.trim() === "") {
    await auditCheck(commitSha, false, "unreadable-workflow");
    return {
      ok: false,
      reason: "unreadable-workflow",
      commitSha,
      message: `OpsCrew could not read ${workflowPath} at commit ${commitSha} on "${branch}". Nothing was changed.`,
      hint: `Commit and merge the OpsCrew deploy workflow on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`,
    };
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(workflowText);
  } catch {
    await auditCheck(commitSha, false, "unparseable-workflow");
    return {
      ok: false,
      reason: "unparseable-workflow",
      commitSha,
      message: `${workflowPath} at commit ${commitSha} on "${branch}" is not valid YAML, so OpsCrew cannot confirm it honors the move marker. Nothing was changed.`,
      hint: `Fix ${workflowPath} on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`,
    };
  }
  if (!isPlainRecord(parsedYaml)) {
    await auditCheck(commitSha, false, "unparseable-workflow");
    return {
      ok: false,
      reason: "unparseable-workflow",
      commitSha,
      message: `${workflowPath} at commit ${commitSha} on "${branch}" is not a valid workflow document. Nothing was changed.`,
      hint: `Fix ${workflowPath} on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`,
    };
  }

  const scriptPaths = workflowStepPaths(plan, workflowText).filter((p) => p.endsWith(".sh"));
  const scripts: string[] = [];
  for (const scriptPath of scriptPaths) {
    const content = await snapshot.read(scriptPath);
    if (content === undefined) {
      await auditCheck(commitSha, false, "unreadable-workflow");
      return {
        ok: false,
        reason: "unreadable-workflow",
        commitSha,
        message: `${workflowPath} at commit ${commitSha} references "${scriptPath}", which is missing on "${branch}". Nothing was changed.`,
        hint: `Restore "${scriptPath}" (or run \`opscrew workflows update\`) on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`,
      };
    }
    scripts.push(content);
  }

  const combined = [workflowText, ...scripts].join("\n");
  const hasPositiveLinuxGsm = POSITIVE_LINUXGSM_WORKFLOW_RE.test(combined);
  const hasContainerDeploy = CONTAINER_DEPLOY_WORKFLOW_RE.test(combined);
  const hasMoveHoldSentinel = combined.includes(GAME_MIGRATE_MOVE_HOLD_SENTINEL);

  if (hasPositiveLinuxGsm && !hasContainerDeploy) {
    await auditCheck(commitSha, true, "linuxgsm");
    return { ok: true, mode: "linuxgsm", commitSha };
  }

  // A native LinuxGSM game with supporting services (e.g. Postgres, Valkey, or server-agent) runs
  // `docker compose up -d` for those supporting services alongside its systemd unit check. Confirm
  // it is native-only by checking the unit marker, absence of APP_IMAGE / other container
  // deployers, and the branch's compose.yaml carrying the native header with no `app` service.
  if (
    NATIVE_UNIT_WORKFLOW_RE.test(combined) &&
    !APP_CONTAINER_WORKFLOW_RE.test(combined) &&
    !hasMoveHoldSentinel
  ) {
    const composeText = await snapshot.read(`${runtimeDir(plan)}/compose.yaml`);
    if (composeText !== undefined && isNativeSupportingCompose(composeText)) {
      await auditCheck(commitSha, true, "linuxgsm");
      return { ok: true, mode: "linuxgsm", commitSha };
    }
  }

  if (hasMoveHoldSentinel) {
    await auditCheck(commitSha, true, "docker-hold");
    return { ok: true, mode: "docker-hold", commitSha };
  }

  await auditCheck(commitSha, false, "missing-hold-sentinel");
  const proposal = await input.proposeUpdatedFiles?.();
  return {
    ok: false,
    reason: "missing-hold-sentinel",
    commitSha,
    ...(proposal !== undefined ? { proposal } : {}),
    message: `The deploy workflow on "${branch}" (commit ${commitSha.slice(0, 12)}) does not confirm OpsCrew's move-marker hold (${GAME_MIGRATE_MOVE_HOLD_SENTINEL}) or a bare-metal LinuxGSM workflow, so a push could start the Docker game during the migration. Nothing was changed.`,
    hint:
      proposal?.kind === "proposed"
        ? `${proposal.merge}, then run \`${MIGRATE_COMMAND}\` again.`
        : proposal?.kind === "waiting"
          ? `Merge the pending workflow pull request on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`
          : `Update the deploy workflow on "${branch}" with \`opscrew workflows update\`, merge it, then run \`${MIGRATE_COMMAND}\` again.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Host plan builders (`prepare`, `cutover`, `settle`, `rollback`)

export interface MigrationStepParamsInput {
  readonly app: string;
  readonly environment: string;
  readonly id: string;
  readonly phase: GameMigratePhase;
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly fromRoot: string;
  readonly toRoot: string;
  readonly serverScript: string;
  /** Optional on `prepare` and pre-build `inspect` (omitted when absent); required on cutover/settle/release. */
  readonly dockerImageDigest?: string | undefined;
  readonly dockerServices: readonly string[];
  readonly carried: string;
  readonly publicPorts: string;
}

/**
 * Builds step params for `game-migrate`.
 * Per Core Lead ruling: `dockerImageDigest` is OMITTED on `prepare` (and pre-build `inspect`)
 * when absent (never a zero-digest placeholder), and REQUIRED on `hold`/`backup`/`seed-docker`/
 * `settle`/`release`.
 */
export function buildGameMigrationStepParams(
  input: MigrationStepParamsInput,
): Record<string, string | number | boolean> {
  const needsDigest = input.phase !== "prepare" && input.phase !== "inspect";
  if (needsDigest) {
    if (input.dockerImageDigest === undefined || !SHA256_DIGEST_RE.test(input.dockerImageDigest)) {
      throw refused(
        `Cannot build the "${input.phase}" host step without a verified Docker image digest on the server.`,
        `Merge the Docker deploy pull request and wait for the held deploy to pull the image, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }
  } else if (
    input.dockerImageDigest !== undefined &&
    !SHA256_DIGEST_RE.test(input.dockerImageDigest)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Docker image digest "${input.dockerImageDigest}" for game migration step.`,
    );
  }

  return {
    app: input.app,
    environment: input.environment,
    id: input.id,
    phase: input.phase,
    fromRuntime: input.fromRuntime,
    toRuntime: input.toRuntime,
    fromRoot: input.fromRoot,
    toRoot: input.toRoot,
    serverScript: input.serverScript,
    ...(input.dockerImageDigest !== undefined
      ? { dockerImageDigest: input.dockerImageDigest }
      : {}),
    dockerServices: input.dockerServices.join(" "),
    carried: input.carried,
    publicPorts: input.publicPorts,
  };
}

function makeHostPlan(app: string, steps: HostStep[]): HostPlan {
  return {
    schemaVersion: 1,
    purpose: "setup",
    app,
    findings: [],
    steps,
  };
}

function planEntry(
  role: GameMigrationPlanRole,
  title: string,
  plan: HostPlan,
): GameMigrationPlanEntry {
  return {
    role,
    title,
    plan,
    hash: hostPlanHash(plan),
    hasChanges: plan.steps.some((step) => step.state === "change"),
  };
}

/** Builds the `prepare` host plan (Native -> Docker first run; omits `dockerImageDigest`). */
export function buildPrepareHostPlan(input: {
  readonly baseParams: Omit<MigrationStepParamsInput, "phase" | "dockerImageDigest">;
  readonly serverState?: GameMigrateState | undefined;
}): GameMigrationPlanEntry {
  const done = hasCompletedPhase(input.serverState, "prepare");
  const params = buildGameMigrationStepParams({
    ...input.baseParams,
    phase: "prepare",
  });
  const step: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: done ? "in-place" : "change",
    title: done
      ? `Keep move marker for "${input.baseParams.app}" (${input.baseParams.id})`
      : `Write empty move marker for "${input.baseParams.app}" so Docker deploys wait (${input.baseParams.id})`,
    params,
  };
  return planEntry(
    "prepare",
    `Prepare move marker for "${input.baseParams.app}" (${input.baseParams.id})`,
    makeHostPlan(input.baseParams.app, [step]),
  );
}

/** Builds the `cutover` host plan (`hold`, `backup`, destination seed/runtime, and agent bounds). */
export function buildCutoverHostPlan(input: {
  readonly destination: DeployPlan;
  readonly baseParams: Omit<MigrationStepParamsInput, "phase">;
  readonly serverState?: GameMigrateState | undefined;
  readonly linuxGsmFacts?: LinuxGsmFacts | undefined;
  readonly currentBoundsSha256?: string | undefined;
  /** The destination's start script (issue #609), which runs before the game starts there. */
  readonly startScript?: DesiredStartScript | undefined;
}): GameMigrationPlanEntry {
  const { destination, baseParams, serverState, startScript } = input;
  const app = baseParams.app;

  const holdDone = hasCompletedPhase(serverState, "hold");
  const backupDone =
    hasCompletedPhase(serverState, "backup") && serverState?.archiveSha256 !== undefined;

  const holdStep: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: holdDone ? "in-place" : "change",
    title: holdDone
      ? `Keep ${runtimeLabel(baseParams.fromRuntime)} source held stopped for "${app}"`
      : `Stop and hold ${runtimeLabel(baseParams.fromRuntime)} source for "${app}"`,
    params: buildGameMigrationStepParams({ ...baseParams, phase: "hold" }),
  };

  const backupStep: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: backupDone ? "in-place" : "change",
    title: backupDone
      ? `Keep verified migration backup for "${app}" (${baseParams.id})`
      : `Back up carried game files for "${app}" into root-only folder and verify (${baseParams.id})`,
    params: buildGameMigrationStepParams({ ...baseParams, phase: "backup" }),
  };

  const steps: HostStep[] = [holdStep, backupStep];

  if (baseParams.toRuntime === "linuxgsm") {
    const lgsm = linuxGsmOf(destination);
    if (lgsm === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "Destination plan has runtime linuxgsm without gameServer.linuxgsm settings.",
      );
    }
    requireValidGameServerPolicies(destination);
    const bounds = renderGameAgentBounds(destination);
    // The game's ports and, on a server OpsCrew created, their ufw rules, as provision writes them
    // (feature 094): in place as the game starts, not after the next `opscrew provision`.
    const ports = linuxGsmPortsOf(destination);
    const ufwPublicPorts = gameUfwPorts(destination);
    const nativePlan = planLinuxGsm({
      app,
      enabled: true,
      serverScript: lgsm.serverScript,
      aptPackages: lgsm.aptPackages,
      memoryMb: lgsm.memoryMb,
      cpuQuotaPercent: lgsm.cpuQuotaPercent,
      ...(afterPrivateNetwork(destination) ? { afterPrivateNetwork: true } : {}),
      linuxgsmUrl: TOOLS.linuxgsm.url,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
      ...(bounds === undefined
        ? {}
        : {
            nativeAgent: {
              boundsJson: bounds.content,
              script: renderNativeGameAgentScript(destination),
              ...(startScript === undefined ? {} : { startScript: true }),
              ...(gameNeedsSteamLogin(destination) ? { steamLogin: true } : {}),
            },
          }),
      ...(startScript === undefined ? {} : { startScript }),
      seedFrom: baseParams.id,
      ...(ports === undefined ? {} : { ports }),
      ...(ufwPublicPorts === undefined ? {} : { ufwPublicPorts }),
      ...(gameNeedsSteamLogin(destination) ? { steamLogin: true } : {}),
      current: input.linuxGsmFacts,
    });
    steps.push(...nativePlan.steps);
  } else {
    const seedDone = hasCompletedPhase(serverState, "seed-docker");
    steps.push({
      id: "game-migrate",
      scope: "app",
      state: seedDone ? "in-place" : "change",
      title: seedDone
        ? `Keep seeded Docker game data for "${app}" (${baseParams.id})`
        : `Seed Docker game data for "${app}" from verified backup (${baseParams.id})`,
      params: buildGameMigrationStepParams({ ...baseParams, phase: "seed-docker" }),
    });

    const destAgent = gameServerAgentOf(destination);
    if (destAgent !== undefined) {
      requireValidGameServerPolicies(destination);
      const bounds = renderGameAgentBounds(destination);
      const hash = gameAgentBoundsHash(destination);
      if (bounds !== undefined && hash !== undefined) {
        const agentStep = buildGameAgentStep(
          app,
          {
            boundsJson: bounds.content,
            boundsSha256: hash,
            allowedActions: destAgent.allowedActions,
          },
          input.currentBoundsSha256,
        );
        if (agentStep !== undefined) steps.push(agentStep);
      }
    }
  }

  return planEntry(
    "cutover",
    `Cut over "${app}" from ${runtimeLabel(baseParams.fromRuntime)} to ${runtimeLabel(baseParams.toRuntime)} (${baseParams.id})`,
    makeHostPlan(app, steps),
  );
}

/** Builds the `settle` host plan (Docker destination only). */
export function buildSettleHostPlan(input: {
  readonly baseParams: Omit<MigrationStepParamsInput, "phase">;
  readonly serverState?: GameMigrateState | undefined;
}): GameMigrationPlanEntry {
  const { baseParams, serverState } = input;
  const done = hasCompletedPhase(serverState, "settle");
  const step: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: done ? "in-place" : "change",
    title: done
      ? `Keep Docker destination settled for "${baseParams.app}"`
      : `Remove move marker and settle Docker destination for "${baseParams.app}" (${baseParams.id})`,
    params: buildGameMigrationStepParams({ ...baseParams, phase: "settle" }),
  };
  return planEntry(
    "settle",
    `Settle Docker destination for "${baseParams.app}" (${baseParams.id})`,
    makeHostPlan(baseParams.app, [step]),
  );
}

/**
 * Builds the `rollback` (`release`) host plan approved alongside cutover (FR-9227, plan.md D8):
 * - Docker -> native: stops native agent & native unit without `purgeData`, restores Docker
 *   source's `game-agent` bounds, runs `release` (checks ports free, removes marker, starts Docker).
 * - Native -> Docker: restores native source's `game-agent` bounds, runs `release` (writes empty
 *   marker, stops Docker destination, checks ports free, unmasks & starts native unit + agent).
 * Never deletes any world data or backup.
 */
export function buildRollbackHostPlan(input: {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly baseParams: Omit<MigrationStepParamsInput, "phase">;
  /** True when pre-approving before cutover; false when resuming an interrupted rollback. */
  readonly forPreApproval: boolean;
  readonly serverState?: GameMigrateState | undefined;
  readonly linuxGsmFacts?: LinuxGsmFacts | undefined;
  readonly currentBoundsSha256?: string | undefined;
}): GameMigrationPlanEntry {
  const { source, destination, baseParams, forPreApproval, serverState } = input;
  const app = baseParams.app;
  const steps: HostStep[] = [];
  const sourceAgent = gameServerAgentOf(source);
  const destAgent = gameServerAgentOf(destination);

  if (baseParams.toRuntime === "linuxgsm") {
    const removalCurrent: LinuxGsmFacts = forPreApproval
      ? {
          userPresent: true,
          homePresent: true,
          tmuxDirPresent: true,
          envPresent: false,
          serverScriptPresent: true,
          gameFilesPresent: true,
          unitActive: true,
          unitEnabled: true,
          unitFailed: false,
          nativeAgentPresent: destAgent !== undefined,
        }
      : (input.linuxGsmFacts ?? {
          userPresent: true,
          homePresent: true,
          tmuxDirPresent: true,
          envPresent: false,
          serverScriptPresent: true,
          gameFilesPresent: true,
          unitActive: true,
          unitEnabled: true,
          unitFailed: false,
          nativeAgentPresent: destAgent !== undefined,
        });
    const removalPlan = planLinuxGsm({
      app,
      enabled: false,
      purgeData: false,
      keepAgentBounds: sourceAgent !== undefined,
      // The Docker source starts again on its ports: ufw keeps their rules (feature 094).
      retainPorts: (source.app.publicPorts ?? []).map((port) => `${port.port}/${port.protocol}`),
      current: removalCurrent,
    });
    steps.push(...removalPlan.steps);
  }

  if (sourceAgent !== undefined) {
    const sourceBounds = renderGameAgentBounds(source);
    const sourceHash = gameAgentBoundsHash(source);
    if (sourceBounds !== undefined && sourceHash !== undefined) {
      const restoreBounds = buildGameAgentStep(
        app,
        {
          boundsJson: sourceBounds.content,
          boundsSha256: sourceHash,
          allowedActions: sourceAgent.allowedActions,
        },
        forPreApproval ? undefined : input.currentBoundsSha256,
      );
      if (restoreBounds !== undefined) steps.push(restoreBounds);
    }
  }

  const releaseDone = !forPreApproval && hasCompletedPhase(serverState, "release");
  steps.push({
    id: "game-migrate",
    scope: "app",
    state: releaseDone ? "in-place" : "change",
    title:
      baseParams.fromRuntime === "linuxgsm"
        ? `Stop Docker destination and restore native LinuxGSM source for "${app}" (deletes nothing)`
        : `Verify ports are free and restore Docker source for "${app}" (deletes nothing)`,
    params: buildGameMigrationStepParams({ ...baseParams, phase: "release" }),
  });

  const rollbackPlan = makeHostPlan(app, steps);
  for (const step of rollbackPlan.steps) {
    if (
      step.params.purgeData === true ||
      step.params.deleteData === true ||
      step.params.phase === "purge-source" ||
      step.params.phase === "discard"
    ) {
      throw new OpsCrewError(
        "INTERNAL",
        `Refusing to build a rollback host plan with a destructive step (${step.id}).`,
      );
    }
  }

  return planEntry(
    "rollback",
    `Automatic rollback for "${app}" back to ${runtimeLabel(baseParams.fromRuntime)} (${baseParams.id}, deletes nothing)`,
    rollbackPlan,
  );
}

// ---------------------------------------------------------------------------------------------
// Default real-server host adapter (uses `@opscrew/connector-ssh-host` root exports)

function runRootScript(
  remote: RemoteExec,
  privilege: HostPrivilege,
  rootImage: string | undefined,
  script: string,
  stdinPayload?: string,
  timeoutMs = 60_000,
) {
  if (privilege === "docker") {
    const img = rootImage ?? IMAGES.caddy.ref;
    const b64Script = Buffer.from(script, "utf8").toString("base64");
    const b64Stdin = Buffer.from(stdinPayload ?? "", "utf8").toString("base64");
    const wrapped = [
      "set -eu",
      "f=$(mktemp /tmp/opscrew-gm.XXXXXX)",
      "trap 'rm -f \"$f\"' EXIT",
      `printf '%s' ${shellQuote(b64Script)} | base64 -d > "$f"`,
      `printf '%s' ${shellQuote(b64Stdin)} | base64 -d | sh "$f"`,
    ].join("\n");
    return remote.run(
      `docker run --rm -i --privileged --pid=host --net=host --ipc=host --uts=host ${img} nsenter -t 1 -m -u -i -n -p -- sh -s`,
      { timeoutMs, input: wrapped },
    );
  }
  const cmd =
    privilege === "sudo" ? `sudo -n sh -c ${shellQuote(script)}` : `sh -c ${shellQuote(script)}`;
  return remote.run(
    cmd,
    stdinPayload === undefined ? { timeoutMs } : { timeoutMs, input: stdinPayload },
  );
}

/** Lists all migration `state.json` records for `app` on the server (shared by `run` and `end`). */
export async function listGameMigrateStates(
  remote: RemoteExec,
  app: string,
  privilege: HostPrivilege,
  effectiveImage?: string,
): Promise<readonly GameMigrateState[]> {
  const appMigrationsDir = gameMigrateAppDir(app);
  const script = [
    "set -eu",
    `MIGRATIONS_ROOT=${shellQuote(GAME_MIGRATE_ROOT_DIR)}`,
    `MIGRATIONS_APP_DIR=${shellQuote(appMigrationsDir)}`,
    'for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR"; do [ ! -L "$d" ] || exit 3; done',
    'if [ ! -d "$MIGRATIONS_APP_DIR" ]; then exit 0; fi',
    'for d in "$MIGRATIONS_APP_DIR"/*; do',
    '  [ -d "$d" ] && [ ! -L "$d" ] || continue',
    '  id=$(basename "$d")',
    '  sf="$d/state.json"',
    '  [ -f "$sf" ] && [ ! -L "$sf" ] || continue',
    '  sz=$(stat -c "%s" "$sf" 2>/dev/null || wc -c < "$sf" | tr -d " ")',
    '  [ -n "$sz" ] && [ "$sz" -le 262144 ] || continue',
    '  printf "===STATE:%s===\\n" "$id"',
    '  cat "$sf"',
    '  printf "\\n"',
    "done",
  ].join("\n");
  const res = await runRootScript(remote, privilege, effectiveImage, script);
  if (res.exitCode !== 0) return [];
  const states: GameMigrateState[] = [];
  const chunks = res.stdout.split(/^===STATE:([^=]+)===\r?\n/m);
  for (let i = 1; i + 1 < chunks.length; i += 2) {
    const id = chunks[i]?.trim() ?? "";
    const body = chunks[i + 1]?.trim() ?? "";
    if (!GAME_MIGRATION_ID_RE.test(id) || body === "") continue;
    try {
      const parsed = parseGameMigrateState(body);
      if (parsed.id === id && parsed.app === app) {
        states.push(parsed);
      }
    } catch {
      // Skip malformed state files rather than failing unrelated queries.
    }
  }
  return states;
}

function defaultGameMigrationHost(
  dockerPlan: DeployPlan,
  privilege: HostPrivilege,
  rootImage?: string,
): GameMigrationHostApi {
  const effectiveImage = privilege === "docker" ? (rootImage ?? IMAGES.caddy.ref) : rootImage;
  const dockerAppDir = appDir(dockerPlan);
  return {
    inspect: (remote, params) => {
      const withProbeDigest =
        params.phase === "inspect" && params.dockerImageDigest === undefined
          ? { ...params, dockerImageDigest: INSPECT_PROBE_ABSENT_DIGEST }
          : params;
      return inspectGameMigration(
        remote,
        withProbeDigest as GameMigrateStepParams,
        privilege,
        effectiveImage,
      );
    },
    readState: (remote, app, id) =>
      readGameMigrateState(remote, app, id, privilege, effectiveImage),
    writeState: async (remote, app, id, state) => {
      const validated = GameMigrateStateSchema.parse(state);
      const payload = `${JSON.stringify(validated)}\n`;
      const script = [
        "set -eu",
        `APP=${shellQuote(app)}`,
        `MIGRATION_ID=${shellQuote(id)}`,
        `MIGRATIONS_ROOT=${shellQuote(GAME_MIGRATE_ROOT_DIR)}`,
        `MIGRATIONS_APP_DIR=${shellQuote(gameMigrateAppDir(app))}`,
        `MOVE_DIR=${shellQuote(gameMigrateDir(app, id))}`,
        `LOCK_FILE=${shellQuote(gameMigrateLockPath(app, id))}`,
        `STATE_FILE=${shellQuote(gameMigrateStatePath(app, id))}`,
        GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
        "acquire_move_lock",
        "write_state_file",
      ].join("\n");
      const res = await runRootScript(remote, privilege, effectiveImage, script, payload);
      if (res.exitCode !== 0) {
        if (res.stderr.includes("already in progress")) {
          throw refused(
            `Another game migration run for "${app}" (${id}) is already in progress on the server.`,
            `Wait for the running migration to finish, then run \`${MIGRATE_COMMAND}\` again.`,
          );
        }
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `OpsCrew could not update the game migration state file for "${app}" (${id}).`,
          {
            hint: "Check SSH connectivity and permissions on /srv/opscrew/game-migrations, then try again.",
          },
        );
      }
    },
    readLinuxGsm: (remote, app, serverScript, ports, steamLogin) =>
      inspectLinuxGsm(remote, app, serverScript, privilege, effectiveImage, ports, steamLogin),
    listStates: (remote, app) => listGameMigrateStates(remote, app, privilege, effectiveImage),
    readGameAgentBoundsSha256: (remote, app) =>
      readGameAgentBoundsSha256(remote, app, privilege, effectiveImage),
    readDeployedImageDigest: async (remote, _app) => {
      const res = await remote.run(
        `sed -n 's/^APP_IMAGE=//p' ${shellQuote(`${dockerAppDir}/.env`)} 2>/dev/null | head -n 1`,
        { timeoutMs: 30_000 },
      );
      if (res.exitCode !== 0) return undefined;
      const match = IMAGE_WITH_DIGEST_RE.exec(res.stdout.trim());
      return match?.[1];
    },
    isLockHeld: async (remote, app, id) => {
      const lockPath = gameMigrateLockPath(app, id);
      const script = [
        "set -eu",
        `LOCK_FILE=${shellQuote(lockPath)}`,
        'if [ ! -f "$LOCK_FILE" ] || [ -L "$LOCK_FILE" ]; then echo free; exit 0; fi',
        'exec 9<"$LOCK_FILE"',
        "if flock -n 9; then echo free; else echo held; fi",
      ].join("\n");
      const res = await runRootScript(remote, privilege, effectiveImage, script);
      return res.exitCode === 0 && res.stdout.trim() === "held";
    },
    apply: (remote, plan, options) =>
      applyHostPlan(
        remote,
        plan,
        effectiveImage === undefined ? options : { ...options, rootImage: effectiveImage },
      ),
  };
}

// ---------------------------------------------------------------------------------------------
// Upfront multi-plan approval + strict minimal audit

async function saveAndShowPlans(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  plans: readonly GameMigrationPlanEntry[],
  disclosure: string,
): Promise<void> {
  const blocks: string[] = [disclosure];
  for (const entry of plans) {
    await writeFileAtomic(
      hostPlanFile(deps.paths, entry.hash),
      `${JSON.stringify(entry.plan, null, 2)}\n`,
    );
    requireNoBlockers(entry.plan, { server: "the server", command: MIGRATE_COMMAND });
    blocks.push(describeHostPlan(entry.plan, entry.hash, `game migration (${entry.role})`));
  }
  deps.reporter.info(deps.redactor.redact(blocks.join("\n\n")));
}

async function approvePlansUpFront(
  deps: Pick<PhaseDeps, "approvals" | "interactive" | "redactor">,
  plans: readonly GameMigrationPlanEntry[],
  approveHashes: readonly string[] | undefined,
  disclosure: string,
): Promise<void> {
  const changing = plans.filter((entry) => entry.hasChanges);

  // Reject stale or unrecognized `--approve <hash>` values (for example a hash from before an
  // interruption, even if that plan's steps are now `in-place`).
  if (approveHashes !== undefined) {
    const currentHashes = new Set(plans.map((entry) => entry.hash.toLowerCase()));
    const stale = approveHashes
      .map((h) => h.trim())
      .filter((h) => h.length > 0 && !currentHashes.has(h.toLowerCase()));
    if (stale.length > 0) {
      throw new PlanRefusedError({
        plan: "game migration host plans",
        reason: `stale or unrecognized --approve hash (${stale.join(", ")}); the plan changed since it was computed`,
        unchanged: "Nothing on the server was changed.",
        hint:
          changing.length > 0
            ? approveFlagsHint(changing)
            : `Run \`${MIGRATE_COMMAND} --plan-only\` to see the current plan hashes, then run again.`,
      });
    }
  }

  if (changing.length === 0) return;

  // Non-interactive guard: EVERY plan with changes MUST have its own exact `--approve <hash>`
  // BEFORE requesting or consuming any approval and BEFORE touching the server.
  if (!deps.interactive) {
    const provided = new Set(
      (approveHashes ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
    );
    const missing = changing.filter((entry) => !provided.has(entry.hash.toLowerCase()));
    if (missing.length > 0) {
      const roles = missing.map((m) => `${m.role} (${m.hash})`).join(", ");
      throw new PlanRefusedError({
        plan: "game migration host plans",
        reason: `missing --approve for ${roles}`,
        unchanged: "Nothing on the server was changed.",
        hint: approveFlagsHint(changing),
      });
    }
  }

  for (const entry of changing) {
    const details = deps.redactor.redact(
      [disclosure, describeHostPlan(entry.plan, entry.hash, `game migration (${entry.role})`)].join(
        "\n\n",
      ),
    );
    const record = await deps.approvals.request({
      kind: "host-apply",
      title: entry.title,
      details,
      planHash: entry.hash,
    });
    if (!record.approved) {
      throw new PlanRefusedError({
        plan: `game migration ${entry.role} host plan`,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        unchanged: "Nothing on the server was changed.",
        hint: approveFlagsHint(changing),
      });
    }
  }
}

async function applyApprovedMigrationPlan(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "version" | "clock">,
  host: GameMigrationHostApi,
  remote: RemoteExec,
  entry: GameMigrationPlanEntry,
  secrets: ApplyOptions["secrets"] = {},
): Promise<ApplyResult | undefined> {
  if (!entry.hasChanges) return undefined;
  await deps.approvals.assertApprovedHostPlan(entry.hash, { allowDestroy: false });
  const plannedSteps = stepIdsForAudit(entry.plan);
  try {
    const result = await host.apply(remote, entry.plan, {
      approvedHash: entry.hash,
      command: MIGRATE_COMMAND,
      secrets,
      verifyLogin: async () => true,
      version: deps.version,
      now: () => deps.clock.now(),
    });
    const appliedSteps = stepIdsForAudit(entry.plan, result.applied);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `game-migrate:${entry.role}`,
      phase: "provision",
      target: entry.hash,
      decision: "approved",
      detail: `steps=${appliedSteps.join(",")} outcome=ok`,
    });
    return result;
  } catch (error) {
    const outcome = isConnectionDroppedError(error) ? "interrupted" : "failed";
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `game-migrate:${entry.role}`,
      phase: "provision",
      target: entry.hash,
      decision: "refused",
      detail: `steps=${plannedSteps.join(",")} outcome=${outcome}`,
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Source verification after rollback

async function verifySourceAfterRollback(input: {
  readonly source: DeployPlan;
  readonly baseline: Pick<A2SBaselineResult, "map" | "folder" | "game" | "maxPlayers"> | undefined;
  readonly hostAddress: string;
  readonly inspect: () => Promise<GameMigrateInspectResult>;
  readonly services?: RunGameMigrationServices | undefined;
}): Promise<boolean> {
  const { source, baseline, hostAddress, inspect, services } = input;
  const fromRuntime = gameServerRuntimeOf(source);
  const query = gameServerAgentOf(source)?.query;
  const publicPorts = source.app.publicPorts ?? [];
  const dockerServices = fromRuntime === "docker" ? dockerServicesMountingGameData(source) : [];
  const now = services?.now ?? Date.now;
  const sleep =
    services?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const pollMs =
    services?.rollbackVerifyPollMs ??
    services?.pollIntervalMs ??
    GAME_MIGRATION_CHECK_POLL_INTERVAL_MS;
  const timeoutMs =
    services?.rollbackVerifyTimeoutMs ??
    Math.min(
      services?.timeoutMs ?? DEFAULT_ROLLBACK_VERIFY_TIMEOUT_MS,
      DEFAULT_ROLLBACK_VERIFY_TIMEOUT_MS,
    );

  const startMs = now();
  while (true) {
    const inspected = await inspect();
    const sourceRunning =
      fromRuntime === "docker"
        ? inspected.containers.some((c) => c.service === "app" && c.state === "running")
        : inspected.unit !== undefined &&
          inspected.unit.activeState === "active" &&
          inspected.unit.gameProcesses > 0;
    const destStopped =
      fromRuntime === "docker"
        ? inspected.unit === undefined ||
          (inspected.unit.activeState !== "active" && inspected.unit.gameProcesses === 0)
        : !inspected.containers.some(
            (c) => c.state === "running" && dockerServices.includes(c.service),
          );
    const listenerIssues = checkDestinationListeners(
      inspected,
      fromRuntime,
      source.app.name,
      dockerServices,
      publicPorts,
    );

    if (sourceRunning && destStopped && listenerIssues.length === 0) {
      if (query === undefined || baseline === undefined) return true;
      const probe = await probeA2sBaseline({
        host: hostAddress,
        port: query.port,
        createSocket: services?.createSocket,
        deadlineMs: services?.a2sDeadlineMs,
      });
      if (probe.ok && compareA2sToBaseline(baseline, probe.baseline, publicPorts).ok) {
        return true;
      }
    }

    if (now() - startMs >= timeoutMs) {
      return false;
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------------------------
// Default deploy-file rendering / PR proposal / deploy workflow helpers

async function defaultRenderDeployFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  owner: string,
  repo: string,
): Promise<readonly RenderedFile[]> {
  const deployPublicKey = (await readTextIfExists(deps.paths.files.deployKeyPub))?.trim() ?? "";
  const ctx = await deploymentRenderContext(deps, {
    plan,
    requirements: undefined,
    github: { owner, repo },
    deployPublicKey,
    cloudflare: undefined,
  });
  const rendered = renderDeployment(plan, ctx);
  const workflows = renderWorkflowFiles(plan, ctx);
  const byPath = new Map<string, RenderedFile>();
  for (const f of [...rendered, ...workflows]) {
    byPath.set(f.path, f);
  }
  return [...byPath.values()];
}

/** GitHub's API and repository, read once a run when a step needs them. */
function gitHubOnce(deps: PhaseDeps, options: RunGameMigrationOptions): () => Promise<GitHubSetup> {
  let setup: Promise<GitHubSetup> | undefined;
  return () => {
    setup ??= (async () =>
      options.services?.githubSetup ??
      setupGitHub(deps, options.services?.git ?? (await requireGitRepo(deps)), {}))();
    return setup;
  };
}

async function resolveDeployFileProposer(
  deps: PhaseDeps,
  options: RunGameMigrationOptions,
  gitHub: () => Promise<GitHubSetup>,
): Promise<
  (input: {
    readonly plan: DeployPlan;
    readonly files: readonly RenderedFile[];
    readonly branch: string;
  }) => Promise<DeployFilesProposal>
> {
  if (options.services?.proposeDeployFiles !== undefined) {
    return options.services.proposeDeployFiles;
  }
  return async ({ plan, files, branch }) => {
    const git = options.services?.git ?? (await requireGitRepo(deps));
    const githubSetup = await gitHub();
    const snap =
      options.services?.readBranchSnapshot !== undefined
        ? await options.services.readBranchSnapshot(branch)
        : undefined;
    return proposeRenderedDeployFiles({
      deps,
      git,
      github: githubSetup,
      plan,
      files,
      branch,
      ...(snap !== undefined ? { readBranchFile: snap.read } : {}),
      phase: "provision",
      allowGameRuntimeSwitch: true,
    });
  };
}

/**
 * The inputs of the run that starts the Docker destination with `digest`: the image alone in an
 * environment that follows a branch, with its build's tag in one that takes only promotions.
 */
function destinationInputs(
  deps: PhaseDeps,
  options: RunGameMigrationOptions,
  api: ImageReads,
  plan: DeployPlan,
  digest: string,
): Promise<Record<string, string>> {
  return imageInputs(deps, { api, owner: options.owner, repo: options.repo }, plan, digest, {
    where: "the server",
    unchanged: "Nothing was changed.",
    hint: `Put an image OpsCrew's workflow built there first (\`opscrew promote --to ${deps.paths.environment}\`), then run \`${MIGRATE_COMMAND}\` again.`,
  });
}

async function resolveDeployWorkflowRunner(
  deps: PhaseDeps,
  options: RunGameMigrationOptions,
  branch: string,
): Promise<(input: { readonly plan: DeployPlan; readonly digest: string }) => Promise<void>> {
  if (options.services?.runDeployWorkflow !== undefined) {
    return options.services.runDeployWorkflow;
  }
  return async ({ plan, digest }) => {
    const api = options.services?.githubApi;
    if (api === undefined) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        "OpsCrew needs GitHub API access to run the deploy workflow for the Docker destination. Nothing on the server was changed.",
        {
          hint: `Set GITHUB_TOKEN (or authenticate with \`gh auth login\`), then run \`${MIGRATE_COMMAND}\` again.`,
        },
      );
    }
    const effectivePlan: DeployPlan =
      branch !== plan.cicd.branch ? { ...plan, cicd: { ...plan.cicd, branch } } : plan;
    await dispatchAndWaitDeployWorkflow({
      deps,
      github: { api, owner: options.owner, repo: options.repo },
      plan: effectivePlan,
      how: {
        inputs: await destinationInputs(deps, options, api, plan, digest),
        purpose: "to start the Docker game destination on the migrated world",
        still: "OpsCrew will roll back to the native source if the start fails.",
        hint: `Check the workflow run in GitHub Actions, then run \`${MIGRATE_COMMAND}\` again.`,
      },
      phase: "provision",
      againCommand: MIGRATE_COMMAND,
      abortCommand: ABORT_COMMAND,
    });
  };
}

// ---------------------------------------------------------------------------------------------
// Main entry point: `runGameMigration`

/**
 * Runs or resumes `opscrew game migrate` for both directions (`docker -> linuxgsm` and
 * `linuxgsm -> docker`):
 * 1. Reconciles working-copy `gameServer.migration` with server `state.json`.
 * 2. Checks the migration lock and resumes any interrupted rollback FIRST before anything else.
 * 3. Verifies the deploy branch workflow at a pinned commit SHA (`checkMarkerWorkflow`).
 * 4. Native -> Docker first run: `prepare` + save `started` + Docker PR + stop.
 * 5. Cutover run: lists ALL host plans (`cutover`, `settle` for Docker, `rollback`) with SHA-256
 *    hashes, approves ALL upfront, re-verifies A2S baseline right before `hold`, executes cutover
 *    (+ deploy workflow for Docker), polls `waitForDestinationCheck`, settles Docker, saves
 *    `cut-over` + `archive`, and opens native PR after check (Docker -> native).
 * 6. On any step/deploy/check failure after `hold`: executes the pre-approved `rollback` plan,
 *    verifies source runs & answers baseline, marks server state `rolled-back`, restores plan to
 *    source, deletes NOTHING, and names the destination copy and `--discard`.
 */
export async function runGameMigration(
  deps: PhaseDeps,
  options: RunGameMigrationOptions,
): Promise<RunGameMigrationResult> {
  // 1. Load working-copy destination plan and source plan from deploy branch.
  const destination = await readDestinationPlan(deps.paths.files.plan);
  requirePipeline(destination, deps.paths.environment, "move a game between Docker and LinuxGSM");
  const recorded = gameServerMigrationOf(destination);
  const branch =
    options.branch ?? workflowBranch(destination, options.defaultBranch ?? destination.cicd.branch);

  let source: DeployPlan;
  try {
    const loaded = await loadMigrationPlans(deps, {
      github: options.github,
      owner: options.owner,
      repo: options.repo,
      branch,
    });
    if (recorded !== undefined && gameServerRuntimeOf(loaded.source) !== recorded.from.runtime) {
      // Branch already updated `opscrew/plan.yaml`; reconstruct source from `migration.from`.
      if (recorded.from.workers === undefined) {
        throw missingFromWorkersRefusal(recorded.id, branch, MIGRATE_COMMAND);
      }
      const { healthTimeoutSeconds: _dropTimeout, ...baseDeploy } = loaded.source.deploy;
      source = DeployPlanSchema.parse({
        ...loaded.source,
        app: withRconVariable(
          restoredSourceApp(loaded.source.app, recorded.from),
          recorded.from.agent,
        ),
        deploy:
          recorded.from.healthTimeoutSeconds !== undefined
            ? { ...baseDeploy, healthTimeoutSeconds: recorded.from.healthTimeoutSeconds }
            : baseDeploy,
        processes: {
          ...loaded.source.processes,
          workers: recorded.from.workers,
        },
        gameServer: {
          runtime: recorded.from.runtime,
          ...(recorded.from.linuxgsm !== undefined ? { linuxgsm: recorded.from.linuxgsm } : {}),
          ...(recorded.from.agent !== undefined ? { agent: recorded.from.agent } : {}),
        },
      });
    } else {
      source = loaded.source;
    }
  } catch (error) {
    if (recorded === undefined) throw error;
    if (isMissingFromWorkersRefusal(error)) throw error;
    // Fallback when resuming an already-recorded migration whose branch plan cannot be read
    // (including missing or invalid opscrew/plan.yaml on the deploy branch).
    if (recorded.from.workers === undefined) {
      throw missingFromWorkersRefusal(recorded.id, branch, MIGRATE_COMMAND);
    }
    const { healthTimeoutSeconds: _dropTimeout, ...baseDeploy } = destination.deploy;
    source = DeployPlanSchema.parse({
      ...destination,
      app: withRconVariable(restoredSourceApp(destination.app, recorded.from), recorded.from.agent),
      deploy:
        recorded.from.healthTimeoutSeconds !== undefined
          ? { ...baseDeploy, healthTimeoutSeconds: recorded.from.healthTimeoutSeconds }
          : baseDeploy,
      processes: {
        ...destination.processes,
        workers: recorded.from.workers,
      },
      gameServer: {
        runtime: recorded.from.runtime,
        ...(recorded.from.linuxgsm !== undefined ? { linuxgsm: recorded.from.linuxgsm } : {}),
        ...(recorded.from.agent !== undefined ? { agent: recorded.from.agent } : {}),
      },
    });
  }

  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const app = destination.app.name;
  const environment = destination.environment?.name ?? "prod";

  // What would stop the recovery copy's update at the migration's end stops its start.
  if (recorded === undefined) await settleRecoveryKeys(deps);

  // 2. Resolve SSH shell and host adapter.
  const remote =
    options.remote ??
    (await deployShell(deps, destination, {
      ...(options.services?.remote !== undefined ? { remote: options.services.remote } : {}),
    }));
  if (remote === undefined) {
    throw refused(
      `OpsCrew could not connect to the server over SSH for "${app}".`,
      `Run \`${MIGRATE_COMMAND}\` on the computer that provisioned this environment so OpsCrew can reach the server.`,
    );
  }

  const dockerPlan = fromRuntime === "docker" ? source : destination;
  const nativePlan = fromRuntime === "linuxgsm" ? source : destination;

  const privilege: HostPrivilege =
    options.privilege ?? (isCloudTarget(destination.target) ? "docker" : "root");
  const defaultHost = defaultGameMigrationHost(dockerPlan, privilege, options.rootImage);
  const host: GameMigrationHostApi = {
    ...defaultHost,
    ...options.services?.host,
  };

  const renderFiles =
    options.services?.renderDeployFiles ??
    ((plan: DeployPlan) => defaultRenderDeployFiles(deps, plan, options.owner, options.repo));
  let cachedDestinationFiles: readonly RenderedFile[] | undefined;
  const renderDestinationFiles = async (): Promise<readonly RenderedFile[]> => {
    cachedDestinationFiles ??= await renderFiles(destination);
    return cachedDestinationFiles;
  };
  const gitHub = gitHubOnce(deps, options);
  const proposeFiles = await resolveDeployFileProposer(deps, options, gitHub);
  // The native deploy's pull request. Its agent's step needs RCON's password in GitHub, and
  // provision, which stores it otherwise, waits until the move is finished.
  const rconSecret =
    toRuntime === "linuxgsm" &&
    nativeRconVariable(destination) !== undefined &&
    !linuxGsmRconToken(destination);
  // On the app's own server (`environment.secrets: server`): approved with the move's own plans.
  const approveRconStore = async (): Promise<ApprovedStoreWrite> => {
    const { first } = await approveServerSecrets(deps, destination, {
      values: { [GAME_RCON_PASSWORD_SECRET]: await nativeRconPassword(deps, destination) },
      remove: [],
      command: MIGRATE_COMMAND,
      phase: "provision",
      services: {
        ...(options.services?.remote === undefined ? {} : { remote: options.services.remote }),
        ...(options.services?.secretsHost === undefined
          ? {}
          : { host: options.services.secretsHost }),
      },
    });
    return first;
  };
  let rconStore: ApprovedStoreWrite | undefined;
  const proposeNativeFiles = async (): Promise<DeployFilesProposal> => {
    const files = await renderDestinationFiles();
    if (rconSecret && secretsOnServer(destination)) {
      await (rconStore ?? (await approveRconStore())).write();
    } else if (rconSecret) {
      await storeNativeRconPassword(deps, await gitHub(), destination, "provision");
    }
    return proposeFiles({ plan: destination, files, branch });
  };
  const runDeploy = await resolveDeployWorkflowRunner(deps, options, branch);

  const outputsOptions =
    options.services?.engine !== undefined ? { engine: options.services.engine } : undefined;
  const resolvedAddress =
    options.hostAddress ??
    (await resolveMigrationServerAddress(deps, source, outputsOptions))?.ipv4;

  const serverScript = linuxGsmOf(nativePlan)?.serverScript;
  const dockerDataDir = gameServerAgentOf(dockerPlan)?.dataDir ?? "data";
  const dockerRoot = gameMigrateDockerRoot(app, dockerDataDir);
  const nativeRoot = gameMigrateNativeRoot(app);
  const fromRoot = fromRuntime === "docker" ? dockerRoot : nativeRoot;
  const toRoot = toRuntime === "docker" ? dockerRoot : nativeRoot;
  const dockerServices = dockerServicesMountingGameData(dockerPlan);
  const publicPorts = publicPortsParam(destination);

  // 3. Reconcile server state if a migration id is already recorded.
  const serverState =
    recorded !== undefined ? await host.readState(remote, app, recorded.id) : undefined;

  // 3a. Concurrent lock check BEFORE any work.
  if (recorded !== undefined && (await host.isLockHeld?.(remote, app, recorded.id)) === true) {
    throw refused(
      `Another game migration run for "${app}" (${recorded.id}) is already in progress on the server.`,
      `Wait for the running migration to finish, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  // A move to Docker, before any work: SteamCMD must be able to connect there (#653).
  if (recorded === undefined && toRuntime === "docker") {
    requireDockerFor32Bit(await readDockerVersion(remote), "The server", MIGRATE_COMMAND);
  }

  // Helper to run rollback & post-rollback verification cleanly.
  const executeRollback = async (params: {
    readonly migrationId: string;
    readonly rollbackEntry: GameMigrationPlanEntry;
    readonly allPlans: readonly GameMigrationPlanEntry[];
    readonly workflowCommitSha?: string | undefined;
    readonly dockerImageDigest?: string | undefined;
    readonly baseline:
      | Pick<A2SBaselineResult, "map" | "folder" | "game" | "maxPlayers">
      | undefined;
    readonly failureReason: string;
    readonly inspectParams: Record<string, string | number | boolean>;
  }): Promise<RunGameMigrationResult> => {
    const {
      migrationId,
      rollbackEntry,
      allPlans,
      dockerImageDigest: rollbackDigest,
      baseline,
      failureReason,
      inspectParams,
    } = params;
    // Mark release intent (and cutover-bound digest) in state.json BEFORE applying rollback steps
    // so any mid-rollback connection drop is unmistakably detected and resumed FIRST on the next run
    // even if `/srv/apps/<app>/.env` is absent.
    const currentState = await host.readState(remote, app, migrationId).catch(() => serverState);
    if (currentState !== undefined && !hasPhaseStarted(currentState, "release")) {
      const releaseDetail =
        rollbackDigest !== undefined && SHA256_DIGEST_RE.test(rollbackDigest)
          ? `automatic rollback started digest=${rollbackDigest}`
          : "automatic rollback started";
      const marked: GameMigrateState = GameMigrateStateSchema.parse({
        ...currentState,
        events: [
          ...currentState.events,
          {
            phase: "release",
            at: deps.clock.now().toISOString(),
            outcome: "started",
            detail: releaseDetail,
          },
        ],
      });
      await host.writeState(remote, app, migrationId, marked);
    }

    await applyApprovedMigrationPlan(deps, host, remote, rollbackEntry);

    if (resolvedAddress === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The rollback ran on the server, but OpsCrew does not know the server's public IPv4 address to verify the source game from outside.",
        { hint: `Check the source game on the server and run \`${MIGRATE_COMMAND}\` again.` },
      );
    }

    const sourceVerified = await verifySourceAfterRollback({
      source,
      baseline,
      hostAddress: resolvedAddress,
      inspect: () => host.inspect(remote, inspectParams),
      services: options.services,
    });
    if (!sourceVerified) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Rollback stopped the destination and restarted ${runtimeLabel(fromRuntime)}, but the source game did not answer A2S_INFO matching the baseline in time. Nothing was deleted.`,
        {
          hint: `Check the source game on the server, then run \`${MIGRATE_COMMAND}\` again to verify it.`,
        },
      );
    }

    const afterState = await host.readState(remote, app, migrationId).catch(() => currentState);
    const rolledBackState: GameMigrateState = GameMigrateStateSchema.parse({
      schemaVersion: 1,
      id: migrationId,
      app,
      environment,
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      status: "rolled-back",
      events: [
        ...(afterState?.events ?? []),
        {
          phase: "release",
          at: deps.clock.now().toISOString(),
          outcome: "ok",
          detail: "rolled back to source runtime",
        },
      ],
      ...(afterState?.sizes !== undefined ? { sizes: afterState.sizes } : {}),
      ...(afterState?.archiveSha256 !== undefined
        ? { archiveSha256: afterState.archiveSha256 }
        : {}),
      ...(afterState?.baseline !== undefined
        ? { baseline: afterState.baseline }
        : baseline !== undefined
          ? { baseline: toStoredBaseline(baseline) }
          : {}),
    });
    await host.writeState(remote, app, migrationId, rolledBackState);
    await recordUsedMigrationId(deps.paths, migrationId);

    // Restore working-copy plan back to source runtime (no migration record).
    await writePlan(deps, deps.paths.files.plan, restoreSourcePlan(source, destination));

    const cleanReason = deps.redactor.redact(stripSensitiveAddress(failureReason, resolvedAddress));
    const backupDir = gameMigrateDir(app, migrationId);
    const next = [
      `${cleanReason} OpsCrew automatically rolled back: ${runtimeLabel(fromRuntime)} is running again and answers the baseline, the destination is stopped with its ports free, and nothing was deleted.`,
      `The destination's copy stays at ${toRoot} and the backup stays at ${backupDir}.`,
      `Run \`${DISCARD_COMMAND}\` to remove the destination's copy and backup once you are ready to try again.`,
    ];
    deps.reporter.warn(deps.redactor.redact(next.join("\n")));

    return {
      outcome: "rolled-back",
      done: false,
      step: "rolled-back",
      migrationId,
      ...(params.workflowCommitSha !== undefined
        ? { workflowCommitSha: params.workflowCommitSha }
        : {}),
      plans: allPlans,
      failureReason: cleanReason,
      destinationCopyPath: toRoot,
      backupDir,
      sourceVerified: true,
      next,
    };
  };

  // 3b. Interrupted rollback ALWAYS resumes and finishes FIRST before anything else (FR-9242, Accept #6)!
  if (recorded !== undefined && isInterruptedRollback(serverState)) {
    const migrationId = recorded.id;
    // Read cutover-bound digest from persisted state.json first, then local saved host plans,
    // falling back to live `.env` so an interrupted rollback can finish even if `.env` is absent.
    const digest =
      extractDigestFromState(serverState) ??
      (await readDigestFromSavedHostPlans(deps, migrationId)) ??
      (await host.readDeployedImageDigest?.(remote, app));
    const inspectParams = buildGameMigrationStepParams({
      app,
      environment,
      id: migrationId,
      phase: "inspect",
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      serverScript: serverScript ?? "unknown",
      ...(digest !== undefined ? { dockerImageDigest: digest } : {}),
      dockerServices,
      carried: "serverfiles",
      publicPorts,
    });

    if (serverState?.status === "rolled-back") {
      // Server already recorded `rolled-back`: verify source actually answers before claiming it runs!
      if (resolvedAddress === undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The server already recorded migration ${migrationId} as rolled back, but OpsCrew does not know the server's public IPv4 address to verify ${runtimeLabel(fromRuntime)} from outside. Nothing on the server was changed.`,
          {
            hint: `Run \`${MIGRATE_COMMAND}\` on the computer that ran \`opscrew provision\` (its \`.opscrew/server.json\` holds the server's address), or verify ${runtimeLabel(fromRuntime)} on the server.`,
          },
        );
      }
      const sourceVerified = await verifySourceAfterRollback({
        source,
        baseline: serverState.baseline,
        hostAddress: resolvedAddress,
        inspect: () => host.inspect(remote, inspectParams),
        services: options.services,
      });
      const backupDir = gameMigrateDir(app, migrationId);
      if (!sourceVerified) {
        const next = [
          `The server recorded migration ${migrationId} as rolled back, but ${runtimeLabel(fromRuntime)} could not be verified as running and answering the A2S baseline.`,
          `opscrew/plan.yaml was NOT restored yet and nothing was deleted. The destination's copy stays at ${toRoot} and the backup stays at ${backupDir}.`,
          `Check ${runtimeLabel(fromRuntime)} on the server, then run \`${MIGRATE_COMMAND}\` again.`,
        ];
        deps.reporter.warn(deps.redactor.redact(next.join("\n")));
        return {
          outcome: "rolled-back",
          done: false,
          step: "rolled-back",
          migrationId,
          plans: [],
          destinationCopyPath: toRoot,
          backupDir,
          sourceVerified: false,
          next,
        };
      }
      await writePlan(deps, deps.paths.files.plan, restoreSourcePlan(source, destination));
      const next = [
        `Resumed rollback finished: ${runtimeLabel(fromRuntime)} is running again and answers the baseline, and opscrew/plan.yaml was restored to the source.`,
        `The destination's copy stays at ${toRoot} and the backup stays at ${backupDir}.`,
        `Run \`${DISCARD_COMMAND}\` to remove that copy before starting a new migration.`,
      ];
      return {
        outcome: "rolled-back",
        done: false,
        step: "rolled-back",
        migrationId,
        plans: [],
        destinationCopyPath: toRoot,
        backupDir,
        sourceVerified: true,
        next,
      };
    }

    if (digest === undefined || !SHA256_DIGEST_RE.test(digest)) {
      throw refused(
        `An interrupted rollback is pending for ${migrationId}, but OpsCrew could not recover the cutover Docker image digest from server state, saved host plans, or .env. Nothing on the server was changed.`,
        `Check ${gameMigrateStatePath(app, migrationId)} and the server's .env, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }

    const inspected = await host.inspect(remote, inspectParams);
    const carried = carriedParamFromInspect(
      inspected,
      fromRuntime,
      toRuntime,
      serverScript ?? "unknown",
    );
    const linuxGsmFacts =
      toRuntime === "linuxgsm" ? await host.readLinuxGsm?.(remote, app, serverScript) : undefined;
    const currentBoundsSha256 = await host.readGameAgentBoundsSha256?.(remote, app);
    const rollbackEntry = buildRollbackHostPlan({
      source,
      destination,
      baseParams: {
        app,
        environment,
        id: migrationId,
        fromRuntime,
        toRuntime,
        fromRoot,
        toRoot,
        serverScript: serverScript ?? "unknown",
        dockerImageDigest: digest,
        dockerServices,
        carried,
        publicPorts,
      },
      forPreApproval: false,
      serverState,
      linuxGsmFacts,
      currentBoundsSha256,
    });
    const plans = [rollbackEntry];
    await saveAndShowPlans(deps, plans, formatDisclosure(app, migrationId));
    if (options.planOnly === true) {
      return {
        outcome: "plan-only",
        done: true,
        step: "started",
        migrationId,
        plans,
        next: [
          `An interrupted rollback is pending for ${migrationId}. Review the rollback plan above and run \`${MIGRATE_COMMAND}\` to finish rolling back first.`,
        ],
      };
    }
    if (resolvedAddress === undefined) {
      throw refused(
        `OpsCrew does not know the server's public IPv4 address for "${app}", so it cannot verify ${runtimeLabel(fromRuntime)} after rolling back. Nothing on the server was changed.`,
        `Run \`${MIGRATE_COMMAND}\` on the computer that ran \`opscrew provision\` (its \`.opscrew/server.json\` holds the server's address).`,
      );
    }
    await approvePlansUpFront(
      deps,
      plans,
      options.approveHashes,
      formatDisclosure(app, migrationId),
    );
    return executeRollback({
      migrationId,
      rollbackEntry,
      allPlans: plans,
      dockerImageDigest: digest,
      baseline: serverState?.baseline,
      failureReason: "Resuming interrupted rollback from previous run.",
      inspectParams,
    });
  }

  // 3c. Already cut-over reconciliation (e.g. connection dropped before native PR opened).
  if (
    recorded !== undefined &&
    (recorded.step === "cut-over" || serverState?.status === "cut-over")
  ) {
    const archive: GameMigrationArchive | undefined =
      recorded.archive ??
      (serverState?.archiveSha256 !== undefined && serverState.sizes !== undefined
        ? {
            sha256: serverState.archiveSha256,
            bytes: serverState.sizes.archiveBytes ?? serverState.sizes.carriedBytes,
            files: serverState.sizes.carriedFiles,
          }
        : undefined);
    if (options.planOnly === true) {
      const opens = `Run \`${MIGRATE_COMMAND}\` without \`--plan-only\` to open the pull request with the native deploy files if it isn't open or merged yet${rconSecret ? `, and to set the secret ${GAME_RCON_PASSWORD_SECRET} before it` : ""}.`;
      return {
        outcome: "plan-only",
        done: true,
        step: "cut-over",
        migrationId: recorded.id,
        plans: [],
        ...(archive !== undefined ? { archive } : {}),
        next: [
          "The migration is already cut over, so there is no plan to show, and nothing was changed.",
          ...(toRuntime === "linuxgsm" ? [opens] : []),
          `${toRuntime === "linuxgsm" ? "Then run" : "Run"} \`${FINISH_COMMAND}\` to delete the old runtime's data and backup, or \`${ABORT_COMMAND}\` to go back.`,
        ],
      };
    }
    if (recorded.step !== "cut-over" && archive !== undefined) {
      await writePlan(
        deps,
        deps.paths.files.plan,
        withMigrationRecord(destination, { ...recorded, step: "cut-over", archive }, toRuntime),
      );
    }
    let proposal: DeployFilesProposal | undefined;
    if (toRuntime === "linuxgsm") {
      proposal = await proposeNativeFiles();
    }
    return {
      outcome: "cut-over",
      done: true,
      step: "cut-over",
      migrationId: recorded.id,
      plans: [],
      ...(proposal !== undefined ? { proposal } : {}),
      ...(archive !== undefined ? { archive } : {}),
      next:
        proposal?.kind === "proposed"
          ? [
              `${proposal.merge}, then run \`${FINISH_COMMAND}\` to delete the old runtime's data and backup.`,
              `To go back to ${runtimeLabel(fromRuntime)} instead, run \`${ABORT_COMMAND}\`.`,
            ]
          : [
              `The migration is already cut over. Run \`${FINISH_COMMAND}\` to delete the old runtime's data and backup, or \`${ABORT_COMMAND}\` to go back.`,
            ],
    };
  }

  // 4. Static FR-9212 plan checks BEFORE touching GitHub workflow or the server.
  let resolvedOtherApps = options.otherApps;
  if (
    toRuntime === "linuxgsm" &&
    resolvedOtherApps === undefined &&
    (options.services?.otherApps !== undefined || options.services?.host === undefined)
  ) {
    resolvedOtherApps = await readOtherAppsForMigration(deps, destination, {
      remote,
      rootImage: options.rootImage,
      services: options.services?.otherApps,
    });
  }
  const staticRefusals = evaluatePlanRefusals({
    source,
    destination,
    otherApps: resolvedOtherApps,
    allowRecordedMigration: recorded !== undefined,
  });
  assertNoGameMigrationRefusals(staticRefusals);
  // A native game whose files need a Steam login has both values before anything moves (#636).
  const steamLogin = await requireSteamLogin(deps, destination);

  if (serverScript === undefined) {
    throw refused(
      "The native LinuxGSM side has no `gameServer.linuxgsm.serverScript` configured.",
      `Set \`gameServer.linuxgsm.serverScript\` in opscrew/plan.yaml, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  // 4b. Pre-flight render check: render the destination's deploy files BEFORE touching the server
  //     so any render error stops with nothing changed instead of failing after cutover (#632).
  await renderDestinationFiles();

  const resolveNewMigrationId = async (): Promise<string> => {
    if (recorded !== undefined) return recorded.id;
    if (options.randomBytes !== undefined) {
      return generateMigrationId(deps.clock.now(), options.randomBytes);
    }
    const usedIds = await readUsedMigrationIds(deps.paths);
    const priorStates = await host.listStates(remote, app).catch(() => []);
    for (const s of priorStates) {
      usedIds.add(s.id);
    }
    return deriveMigrationId({
      source,
      destination,
      usedIds,
      now: deps.clock.now(),
    });
  };

  // 5. Pinned-SHA marker workflow check BEFORE any server mutation (Core Lead ruling).
  const fetchSnapshot = async (): Promise<PinnedBranchSnapshot | undefined> => {
    if (options.services?.readBranchSnapshot !== undefined) {
      return options.services.readBranchSnapshot(branch);
    }
    const snap = await deploymentBranchSnapshot(deps, branch);
    return snap.sha !== undefined ? { commitSha: snap.sha, read: snap.read } : undefined;
  };
  const branchSnapshot = await fetchSnapshot();
  const markerCheck = await checkMarkerWorkflow({
    deps,
    plan: destination,
    branch,
    snapshot: branchSnapshot,
    ...(fromRuntime === "docker"
      ? {
          proposeUpdatedFiles: async () => {
            const dockerFiles = await renderFiles(dockerPlan);
            return proposeFiles({ plan: dockerPlan, files: dockerFiles, branch });
          },
        }
      : {}),
  });
  if (!markerCheck.ok) {
    if (markerCheck.reason === "missing-hold-sentinel") {
      const next = [markerCheck.message, markerCheck.hint];
      deps.reporter.warn(deps.redactor.redact(next.join("\n")));
      return {
        outcome: "marker-workflow-stop",
        done: false,
        step: recorded?.step ?? "preview",
        ...(recorded !== undefined ? { migrationId: recorded.id } : {}),
        workflowCommitSha: markerCheck.commitSha,
        plans: [],
        ...(markerCheck.proposal !== undefined ? { proposal: markerCheck.proposal } : {}),
        next,
      };
    }
    throw refused(markerCheck.message, markerCheck.hint);
  }
  const workflowCommitSha = markerCheck.commitSha;

  // 6. Native -> Docker FIRST RUN (FR-9240, Accept #1): branch still has native workflow (PR not merged yet).
  const needsPrepareFirstRun = toRuntime === "docker" && markerCheck.mode === "linuxgsm";
  if (needsPrepareFirstRun) {
    const migrationId = await resolveNewMigrationId();
    const startedAt = recorded?.startedAt ?? deps.clock.now().toISOString();

    const inspectParams = buildGameMigrationStepParams({
      app,
      environment,
      id: migrationId,
      phase: "inspect",
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      serverScript,
      dockerServices,
      carried: "serverfiles",
      publicPorts,
    });
    const inspected = await host.inspect(remote, inspectParams);
    const probeBaseline = createA2sBaselineProbe(deps, source, {
      host: resolvedAddress,
      createSocket: options.services?.createSocket,
      deadlineMs: options.services?.a2sDeadlineMs,
      outputs: outputsOptions,
    });
    const sourceQuery = gameServerAgentOf(source)?.query;
    const baselineOutcome =
      sourceQuery !== undefined
        ? await probeBaseline({ port: sourceQuery.port, protocol: sourceQuery.protocol })
        : undefined;
    const refusals = evaluateGameMigrationRefusals({
      source,
      destination,
      inspect: inspected,
      baseline: baselineOutcome,
      otherApps: resolvedOtherApps,
      sourceHasScriptConfigDir: options.sourceHasScriptConfigDir,
      existingCarriedPaths: options.existingCarriedPaths,
      verifyDestinationImage: false,
      allowRecordedMigration: recorded !== undefined,
    });
    assertNoGameMigrationRefusals(refusals);

    if (baselineOutcome?.ok) {
      const preview = buildGameMigrationPreview({
        source,
        destination,
        inspect: inspected,
        baseline: baselineOutcome.baseline,
        verifyDestinationImage: false,
      });
      deps.reporter.info(deps.redactor.redact(formatGameMigrationPreview(preview)));
    }

    const carried = carriedParamFromInspect(inspected, fromRuntime, toRuntime, serverScript);
    const prepareEntry = buildPrepareHostPlan({
      baseParams: {
        app,
        environment,
        id: migrationId,
        fromRuntime,
        toRuntime,
        fromRoot,
        toRoot,
        serverScript,
        dockerServices,
        carried,
        publicPorts,
      },
      serverState,
    });
    const plans = [prepareEntry];
    await saveAndShowPlans(deps, plans, formatDisclosure(app, migrationId));
    if (options.planOnly === true) {
      return {
        outcome: "plan-only",
        done: true,
        step: "preview",
        migrationId,
        workflowCommitSha,
        plans,
        next: [
          `Review the preview and prepare plan above, then run \`${MIGRATE_COMMAND}\` to hold Docker deploys and open the pull request.`,
        ],
      };
    }

    if (resolvedAddress === undefined) {
      throw refused(
        `OpsCrew does not know the server's public IPv4 address for "${app}", so it cannot verify the game from outside. Nothing on the server was changed.`,
        `Run \`${MIGRATE_COMMAND}\` on the computer that ran \`opscrew provision\` (its \`.opscrew/server.json\` holds the server's address).`,
      );
    }

    await approvePlansUpFront(
      deps,
      plans,
      options.approveHashes,
      formatDisclosure(app, migrationId),
    );

    if ((await host.isLockHeld?.(remote, app, migrationId)) === true) {
      throw refused(
        `Another game migration run for "${app}" (${migrationId}) is already in progress on the server.`,
        `Wait for the running migration to finish, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }

    await applyApprovedMigrationPlan(deps, host, remote, prepareEntry);

    // Save `gameServer.migration` record at `step: "started"` and record the id as used.
    await recordUsedMigrationId(deps.paths, migrationId);
    const migrationRecord: GameMigration = {
      id: migrationId,
      startedAt,
      step: "started",
      from: migrationFromOf(source),
    };
    await writePlan(deps, deps.paths.files.plan, withMigrationRecord(destination, migrationRecord));

    // Open PR with the Docker deploy files and stop ("merge it, then run again").
    const dockerFiles = await renderDestinationFiles();
    const proposal = await proposeFiles({ plan: destination, files: dockerFiles, branch });
    const next =
      proposal.kind === "proposed"
        ? [
            `The move marker is in place and the native game keeps running. ${proposal.merge} — merge it, then run \`${MIGRATE_COMMAND}\` again.`,
            `To cancel before cutover, run \`${ABORT_COMMAND}\` and close the pull request.`,
          ]
        : proposal.kind === "waiting"
          ? [
              `The Docker deploy files are not merged on "${branch}" yet (${proposal.why.join(" ")}). Merge it, then run \`${MIGRATE_COMMAND}\` again.`,
            ]
          : [
              `Docker deploy files are on "${branch}". Run \`${MIGRATE_COMMAND}\` again once the held deploy has pulled the image.`,
            ];
    deps.reporter.info(deps.redactor.redact(next.join("\n")));

    return {
      outcome: "pr-pending",
      done: false,
      step: "started",
      migrationId,
      workflowCommitSha,
      plans,
      proposal,
      next,
    };
  }

  // 7. CUTOVER RUN (Docker -> native, OR Native -> Docker after Docker PR merged).
  const migrationId = await resolveNewMigrationId();
  const startedAt = recorded?.startedAt ?? deps.clock.now().toISOString();
  const holdAlreadyStarted = hasPhaseStarted(serverState, "hold");

  const assertBranchUnchanged = async (stage: string): Promise<void> => {
    const latest = await fetchSnapshot();
    if (latest === undefined || latest.commitSha !== workflowCommitSha) {
      throw refused(
        `The deploy branch "${branch}" changed before ${stage} (expected commit ${workflowCommitSha.slice(0, 12)}, found ${latest?.commitSha.slice(0, 12) ?? "unreadable"}). Nothing further was changed.`,
        `Review the new commit on "${branch}", then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }
  };

  // 7a. Read verified Docker image digest from server (with persisted fallback when resuming after hold).
  const dockerImageDigest =
    (await host.readDeployedImageDigest?.(remote, app)) ??
    (holdAlreadyStarted
      ? (extractDigestFromState(serverState) ??
        (await readDigestFromSavedHostPlans(deps, migrationId)))
      : undefined);
  if (dockerImageDigest === undefined || !SHA256_DIGEST_RE.test(dockerImageDigest)) {
    throw refused(
      toRuntime === "docker"
        ? `The held Docker deploy has not pulled the destination image for "${app}" yet.`
        : `OpsCrew could not read the running Docker image digest for "${app}" from /srv/apps/${app}/.env.`,
      toRuntime === "docker"
        ? `Merge the Docker pull request and wait for the deploy workflow on "${branch}" to finish, then run \`${MIGRATE_COMMAND}\` again.`
        : `Check that "${app}" is deployed in Docker on the server, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  // 7b. Inspect server with the real Docker image digest.
  const inspectParams = buildGameMigrationStepParams({
    app,
    environment,
    id: migrationId,
    phase: "inspect",
    fromRuntime,
    toRuntime,
    fromRoot,
    toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices,
    carried: "serverfiles",
    publicPorts,
  });
  const inspected = await host.inspect(remote, inspectParams);

  // 7c. Evaluate FR-9212 refusals (full checks before `hold`; resume-aware checks after `hold`).
  let initialBaseline: A2SBaselineResult | undefined;
  if (!holdAlreadyStarted) {
    const probeBaseline = createA2sBaselineProbe(deps, source, {
      host: resolvedAddress,
      createSocket: options.services?.createSocket,
      deadlineMs: options.services?.a2sDeadlineMs,
      outputs: outputsOptions,
    });
    const sourceQuery = gameServerAgentOf(source)?.query;
    const baselineOutcome =
      sourceQuery !== undefined
        ? await probeBaseline({ port: sourceQuery.port, protocol: sourceQuery.protocol })
        : undefined;
    const refusals = evaluateGameMigrationRefusals({
      source,
      destination,
      inspect: inspected,
      baseline: baselineOutcome,
      otherApps: resolvedOtherApps,
      sourceHasScriptConfigDir: options.sourceHasScriptConfigDir,
      existingCarriedPaths: options.existingCarriedPaths,
      verifyDestinationImage: toRuntime === "docker",
      allowRecordedMigration: recorded !== undefined,
    });
    assertNoGameMigrationRefusals(refusals);
    if (!baselineOutcome?.ok) {
      throw refused(
        "OpsCrew could not take an A2S baseline for the running game server.",
        `Verify the game answers A2S_INFO from this computer, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }
    initialBaseline = baselineOutcome.baseline;

    const preview = buildGameMigrationPreview({
      source,
      destination,
      inspect: inspected,
      baseline: initialBaseline,
      verifyDestinationImage: toRuntime === "docker",
    });
    deps.reporter.info(deps.redactor.redact(formatGameMigrationPreview(preview)));
  } else {
    // Resuming after `hold`: keep image compatibility check and recover saved baseline.
    const savedBaseline = serverState?.baseline;
    if (savedBaseline === undefined) {
      throw refused(
        `The source game is already held for ${migrationId}, but state.json has no recorded A2S baseline to verify the destination against.`,
        `Run \`${ABORT_COMMAND}\` to restore the source, then start \`${MIGRATE_COMMAND}\` again.`,
      );
    }
    initialBaseline = savedBaseline;
    const resumeRefusals = evaluateGameMigrationRefusals({
      source,
      destination,
      inspect: inspected,
      baseline: { ok: true, baseline: savedBaseline },
      otherApps: resolvedOtherApps,
      verifyDestinationImage: toRuntime === "docker",
      allowRecordedMigration: true,
    }).filter(
      (r) =>
        r.code !== "source-not-running" &&
        !(
          r.code === "destination-earlier-attempt" &&
          inspected.destination.earlierAttemptId === migrationId
        ),
    );
    assertNoGameMigrationRefusals(resumeRefusals);
  }

  // 7d. Build ALL host plans the cutover run may execute (`cutover`, `settle` for Docker, `rollback`).
  const carried = carriedParamFromInspect(inspected, fromRuntime, toRuntime, serverScript);
  const baseParams: Omit<MigrationStepParamsInput, "phase"> = {
    app,
    environment,
    id: migrationId,
    fromRuntime,
    toRuntime,
    fromRoot,
    toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices,
    carried,
    publicPorts,
  };
  // The same ports as the cutover's `linuxgsm` step, so the inspection reads what it would write.
  const linuxGsmFacts =
    toRuntime === "linuxgsm"
      ? await host.readLinuxGsm?.(
          remote,
          app,
          serverScript,
          linuxGsmPortsOf(destination),
          ...(steamLogin === undefined ? [] : [steamLogin]),
        )
      : undefined;
  const currentBoundsSha256 = await host.readGameAgentBoundsSha256?.(remote, app);

  const cutoverEntry = buildCutoverHostPlan({
    destination,
    baseParams,
    serverState,
    linuxGsmFacts,
    currentBoundsSha256,
    startScript: await readStartScript(deps, destination),
  });
  const settleEntry =
    toRuntime === "docker" ? buildSettleHostPlan({ baseParams, serverState }) : undefined;
  const rollbackEntry = buildRollbackHostPlan({
    source,
    destination,
    baseParams,
    forPreApproval: true,
    serverState,
    linuxGsmFacts,
    currentBoundsSha256,
  });

  const allPlans: GameMigrationPlanEntry[] = [
    cutoverEntry,
    ...(settleEntry !== undefined ? [settleEntry] : []),
    rollbackEntry,
  ];

  // 7e. Save and print EVERY host plan with its SHA-256 hash before asking for approval.
  const rconLine = await rconSecretDisclosure(deps, destination);
  const startScriptLine = startScriptApprovalNote(destination);
  const firstPasswordLine = firstPasswordNote(
    destination,
    linuxGsmFacts ?? {},
    cutoverEntry.plan,
    true,
  );
  const disclosure = [
    formatDisclosure(app, migrationId),
    ...(rconLine === undefined ? [] : [rconLine]),
    ...(startScriptLine === undefined ? [] : [startScriptLine]),
    ...(firstPasswordLine === undefined ? [] : [firstPasswordLine]),
  ].join(" ");
  await saveAndShowPlans(deps, allPlans, disclosure);
  if (options.planOnly === true) {
    return {
      outcome: "plan-only",
      done: true,
      step: recorded?.step ?? "preview",
      migrationId,
      workflowCommitSha,
      plans: allPlans,
      next: [approveFlagsHint(allPlans)],
    };
  }

  // 7f. Check all cutover & rollback preconditions BEFORE asking for any approvals or touching the server!
  if (resolvedAddress === undefined) {
    throw refused(
      `OpsCrew does not know the server's public IPv4 address for "${app}", so it cannot verify the game from outside. Nothing on the server was changed.`,
      `Run \`${MIGRATE_COMMAND}\` on the computer that ran \`opscrew provision\` (its \`.opscrew/server.json\` holds the server's address).`,
    );
  }
  if (
    toRuntime === "docker" &&
    options.services?.runDeployWorkflow === undefined &&
    options.services?.githubApi === undefined
  ) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      "OpsCrew needs GitHub API access to run the deploy workflow for the Docker destination. Nothing on the server was changed.",
      {
        hint: `Set GITHUB_TOKEN (or authenticate with \`gh auth login\`), then run \`${MIGRATE_COMMAND}\` again.`,
      },
    );
  }

  // The image must be one the workflow takes; past `hold`, a refusal there rolls back instead.
  if (
    toRuntime === "docker" &&
    !holdAlreadyStarted &&
    options.services?.runDeployWorkflow === undefined &&
    options.services?.githubApi !== undefined
  ) {
    await destinationInputs(
      deps,
      options,
      options.services.githubApi,
      destination,
      dockerImageDigest,
    );
  }

  // The secret's GitHub access too: without it the native deploy after the cutover would fail.
  if (rconSecret) {
    await requireMovedBack(deps, destination);
    await gitHub();
  }

  // Approve EVERY changing plan UP FRONT before touching the server!
  await approvePlansUpFront(deps, allPlans, options.approveHashes, disclosure);
  if (rconSecret && secretsOnServer(destination)) rconStore = await approveRconStore();

  // 7g. Check concurrent lock BEFORE pre-hold baseline / mutations.
  if ((await host.isLockHeld?.(remote, app, migrationId)) === true) {
    throw refused(
      `Another game migration run for "${app}" (${migrationId}) is already in progress on the server.`,
      `Wait for the running migration to finish, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  // 7h. Re-verify deploy branch head SHA and take A2S baseline AGAIN right before `hold` (FR-9250).
  let activeBaseline: A2SBaselineResult;
  if (!holdAlreadyStarted) {
    await assertBranchUnchanged("stopping the source (hold)");
    activeBaseline = await requireA2sBaselineBeforeHold({
      plan: source,
      deps,
      host: resolvedAddress,
      createSocket: options.services?.createSocket,
      deadlineMs: options.services?.a2sDeadlineMs,
      outputs: outputsOptions,
    });
  } else {
    activeBaseline = initialBaseline;
  }

  // 7i. Persist `gameServer.migration` at `step: "started"` and record `baseline` + cutover-bound
  //     `dockerImageDigest` in `state.json` before `hold` stops the source so any interruption
  //     after `hold` (even without `.env`) keeps both the baseline and the image digest!
  const startedRecord: GameMigration = {
    id: migrationId,
    startedAt,
    step: "started",
    from: recorded?.from ?? migrationFromOf(source),
    ...(recorded?.archive !== undefined ? { archive: recorded.archive } : {}),
  };
  await recordUsedMigrationId(deps.paths, migrationId);
  await writePlan(deps, deps.paths.files.plan, withMigrationRecord(destination, startedRecord));

  if (!holdAlreadyStarted) {
    const existingEvents = serverState?.events ?? [];
    const hasRecordedDigest = extractDigestFromState(serverState) === dockerImageDigest;
    const initialEvents = hasRecordedDigest
      ? existingEvents
      : [
          ...existingEvents,
          {
            phase: "inspect" as const,
            at: deps.clock.now().toISOString(),
            outcome: "ok" as const,
            detail: `cutover digest=${dockerImageDigest}`,
          },
        ];
    const initialState: GameMigrateState = GameMigrateStateSchema.parse({
      schemaVersion: 1,
      id: migrationId,
      app,
      environment,
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      status: "in-progress",
      events: initialEvents,
      ...(serverState?.sizes !== undefined ? { sizes: serverState.sizes } : {}),
      ...(serverState?.archiveSha256 !== undefined
        ? { archiveSha256: serverState.archiveSha256 }
        : {}),
      baseline: toStoredBaseline(activeBaseline),
    });
    await host.writeState(remote, app, migrationId, initialState);
  }

  // 8. Execute cutover -> (deploy for Docker) -> destination check -> (settle for Docker).
  //    Any non-connection failure after `hold` triggers the pre-approved automatic rollback!
  const maybeRollbackOrThrow = async (error: unknown, fallbackReason: string) => {
    if (isLockHeldError(error)) {
      throw refused(
        `Another game migration run for "${app}" (${migrationId}) is already in progress on the server.`,
        `Wait for the running migration to finish, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }
    if (isConnectionDroppedError(error)) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The connection to the server dropped during the game migration (${migrationId}). The migration state was kept on the server.`,
        {
          hint: `Run \`${MIGRATE_COMMAND}\` again to resume from where it stopped (completed steps will show as in-place with fresh plan hashes).`,
          cause: error,
        },
      );
    }
    const latestState = await host.readState(remote, app, migrationId).catch(() => serverState);
    if (!hasPhaseStarted(latestState, "hold")) {
      throw error;
    }
    return executeRollback({
      migrationId,
      rollbackEntry,
      allPlans,
      workflowCommitSha,
      dockerImageDigest,
      baseline: activeBaseline,
      failureReason: sanitizeStepFailureReason(error, fallbackReason),
      inspectParams,
    });
  };

  // 8a. Apply cutover host plan (`hold`, `backup`, `seed-docker` or `linuxgsm(seedFrom)`, agent).
  try {
    if (steamLogin !== undefined) await keepSteamLogin(deps, steamLogin);
    await applyApprovedMigrationPlan(
      deps,
      host,
      remote,
      cutoverEntry,
      steamLogin === undefined
        ? {}
        : { steamUser: steamLogin.user, steamPassword: steamLogin.password },
    );
  } catch (error) {
    return maybeRollbackOrThrow(error, "A cutover step failed on the server.");
  }

  // 8b. For Docker destination: re-verify branch head SHA, then run deploy workflow.
  if (toRuntime === "docker") {
    const postCutoverInspect = await host.inspect(remote, inspectParams).catch(() => undefined);
    const destAlreadyUp =
      postCutoverInspect !== undefined &&
      dockerServices.every((svc) =>
        postCutoverInspect.containers.some((c) => c.service === svc && c.state === "running"),
      );
    if (!destAlreadyUp) {
      try {
        await assertBranchUnchanged("running the Docker deploy workflow");
        await runDeploy({ plan: destination, digest: dockerImageDigest });
      } catch (error) {
        return maybeRollbackOrThrow(
          error,
          "The deploy workflow failed to start the Docker destination.",
        );
      }
    }
  }

  // 8c. Wait for on-server status + outside A2S check (FR-9251, FR-9252).
  //     Only treat as interrupted if the LAST inspect poll threw a transport error (not an
  //     earlier transient drop followed by a genuine check failure).
  let lastInspectDroppedError: unknown;
  const checkResult = await waitForDestinationCheck({
    destination,
    baseline: activeBaseline,
    host: resolvedAddress,
    deps,
    outputs: outputsOptions,
    inspect: async () => {
      try {
        const result = await host.inspect(remote, inspectParams);
        lastInspectDroppedError = undefined;
        return result;
      } catch (error) {
        lastInspectDroppedError = isConnectionDroppedError(error) ? error : undefined;
        throw error;
      }
    },
    createSocket: options.services?.createSocket,
    now: options.services?.now,
    sleep: options.services?.sleep,
    pollIntervalMs: options.services?.pollIntervalMs ?? GAME_MIGRATION_CHECK_POLL_INTERVAL_MS,
    timeoutMs: options.services?.timeoutMs ?? GAME_MIGRATION_CHECK_TIMEOUT_MS,
    stableUptimeMs: options.services?.stableUptimeMs ?? GAME_MIGRATION_STABLE_UPTIME_MS,
    a2sDeadlineMs: options.services?.a2sDeadlineMs,
    dockerServices,
  });

  if (lastInspectDroppedError !== undefined && !checkResult.ok) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The connection to the server dropped while verifying the destination game (${migrationId}).`,
      {
        hint: `Run \`${MIGRATE_COMMAND}\` again to resume verification and complete the migration.`,
        cause: lastInspectDroppedError,
      },
    );
  }

  if (!checkResult.ok) {
    return executeRollback({
      migrationId,
      rollbackEntry,
      allPlans,
      workflowCommitSha,
      dockerImageDigest,
      baseline: activeBaseline,
      failureReason: checkResult.reason,
      inspectParams,
    });
  }

  // 8d. For Docker destination: apply pre-approved `settle` plan (removes `.move.waiting`).
  if (settleEntry !== undefined) {
    try {
      await applyApprovedMigrationPlan(deps, host, remote, settleEntry);
    } catch (error) {
      return maybeRollbackOrThrow(error, "The settle step failed after the destination check.");
    }
  }

  // 9. Success! Read archive metadata from server state, mark `cut-over`, save `opscrew/plan.yaml`.
  const finalServerState = await host.readState(remote, app, migrationId);
  if (finalServerState?.archiveSha256 === undefined || finalServerState.sizes === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The destination passed its checks, but server state for ${migrationId} is missing the backup archive digest or sizes.`,
      { hint: `Check ${gameMigrateStatePath(app, migrationId)} on the server and try again.` },
    );
  }

  const archive: GameMigrationArchive = {
    sha256: finalServerState.archiveSha256,
    bytes: finalServerState.sizes.archiveBytes ?? finalServerState.sizes.carriedBytes,
    files: finalServerState.sizes.carriedFiles,
  };

  await host.writeState(
    remote,
    app,
    migrationId,
    GameMigrateStateSchema.parse({
      ...finalServerState,
      status: "cut-over",
      baseline: finalServerState.baseline ?? toStoredBaseline(activeBaseline),
    }),
  );

  const cutOverRecord: GameMigration = {
    id: migrationId,
    startedAt,
    step: "cut-over",
    from: startedRecord.from,
    archive,
  };
  await writePlan(
    deps,
    deps.paths.files.plan,
    withMigrationRecord(destination, cutOverRecord, toRuntime),
  );

  // 10. For Docker -> native, open PR with the native deploy files AFTER check passes (FR-9241).
  let proposal: DeployFilesProposal | undefined;
  if (toRuntime === "linuxgsm") {
    proposal = await proposeNativeFiles();
  }

  const next =
    toRuntime === "linuxgsm" && proposal?.kind === "proposed"
      ? [
          `${runtimeLabel(toRuntime)} is running and verified. ${proposal.merge}, then run \`${FINISH_COMMAND}\` to delete the old Docker data and move backup.`,
          `To return to ${runtimeLabel(fromRuntime)} instead, run \`${ABORT_COMMAND}\`.`,
        ]
      : [
          `${runtimeLabel(toRuntime)} is running and verified. Run \`${FINISH_COMMAND}\` to delete the old runtime's data and move backup, or \`${ABORT_COMMAND}\` to return to ${runtimeLabel(fromRuntime)}.`,
        ];
  deps.reporter.success(deps.redactor.redact(next.join("\n")));

  return {
    outcome: "cut-over",
    done: true,
    step: "cut-over",
    migrationId,
    workflowCommitSha,
    plans: allPlans,
    ...(proposal !== undefined ? { proposal } : {}),
    archive,
    next,
  };
}

/** Exported constants for test verification of native LinuxGSM `in-place` stat contracts. */
export const GAME_MIGRATE_LINUXGSM_STATS = {
  journalHelperStat: JOURNAL_HELPER_STAT,
  journalSudoersStat: JOURNAL_SUDOERS_STAT,
} as const;
