// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Finish (`--finish`), abort (`--abort`), and discard (`--discard`) flows for moving a game server
 * between Docker (`docker-linuxgsm`) and native LinuxGSM on the same server (feature 092, T9212,
 * plan.md D4, D8, D10, spec FR-9260 to FR-9262, SC-9209).
 *
 * Security & safety invariants (Constitution I & IV):
 * - An interrupted rollback (`release:started`) resumes FIRST before `--finish`, `--abort`, or
 *   `--discard` mutates or deletes anything.
 * - `--finish` and `--discard` are destructive: they require `allowDestroy: true`, the app's name
 *   typed interactively (or `--confirm <app>` non-interactively), and `--approve <hash>` bound to
 *   the host plan's SHA-256 hash. Wrong names or missing/stale hashes refuse with zero deletions.
 * - `--abort` is non-destructive (`allowDestroy: false`, deletes nothing except `.move.waiting`),
 *   checks first whether the destination's world changed since the seed against `manifest.json`,
 *   verifies the source runs again, and restores `opscrew/plan.yaml` and source deploy files.
 * - Native source (`--finish`) and native destination (`--discard`) pass inspected `currentLinuxGsm`
 *   facts to `planGameMigrateFinish` / `planGameMigrateDiscard` — never fabricated facts.
 * - Audit entries stay minimal (step ids, hash, outcome only); zero secrets, zero server IP, and
 *   zero distinctive server names ever appear in outputs, plans, records, state, or audit logs.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  type ApplyResult,
  applyHostPlan,
  GAME_MIGRATE_ARCHIVE_VERIFY_HELPER,
  GAME_MIGRATE_COMPOSE_CHECK_HELPER,
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  GAME_MIGRATE_MANIFEST_VERIFY_HELPER,
  GAME_MIGRATE_ROOT_DIR,
  type GameMigrateInspectResult,
  type GameMigratePhase,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrateStepParams,
  type GameMigrationRuntime,
  gameMigrateAppDir,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateDir,
  gameMigrateDockerBackupDir,
  gameMigrateDockerControlDir,
  gameMigrateDockerRecoveryDir,
  gameMigrateDockerRoot,
  gameMigrateLockPath,
  gameMigrateLogicalHome,
  gameMigrateManifestPath,
  gameMigrateNativeRoot,
  gameMigrateSavedComposePath,
  gameMigrateStatePath,
  type HostPlan,
  HostPlanSchema,
  type HostPrivilege,
  type HostStep,
  hostPlanHash,
  inspectGameMigration,
  inspectLinuxGsm,
  isCarriedTopLevelName,
  type LinuxGsmFacts,
  linuxGsmUnitName,
  linuxGsmUser,
  planGameMigrateDiscard,
  planGameMigrateFinish,
  readGameAgentBoundsSha256,
  readGameMigrateState,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import {
  isUserFacingError,
  lowerFirst,
  OpsCrewError,
  readTextIfExists,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  appDir,
  IMAGES,
  type RenderedFile,
  renderDeployment,
  renderWorkflowFiles,
  shellQuote,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  gameServerAgentOf,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  isCloudTarget,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { CreateQuerySocket } from "@opscrew/server-agent";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import {
  deploymentRenderContext,
  type GitHubSetup,
  publishDeploySetup,
  setupGitHub,
} from "../provision";
import {
  type DeployFilesProposal,
  deploymentBranchSnapshot,
  proposeRenderedDeployFiles,
} from "../retarget/steps";
import {
  describeHostPlan,
  type EngineFactory,
  hostPlanFile,
  PlanRefusedError,
  prepareRenderedFile,
  requireGitRepo,
  requireNoBlockers,
  sameRenderedCopy,
  writePlan,
} from "../shared";
import { reasonOf } from "../shared/errors";
import { asLastProvisioned, provisionedPlanSha256 } from "../shared/provisioned-plan";
import { deployShell } from "../status/certificates";
import {
  checkDestinationListeners,
  compareA2sToBaseline,
  GAME_MIGRATION_CHECK_POLL_INTERVAL_MS,
  probeA2sBaseline,
  resolveMigrationServerAddress,
  toStoredBaseline,
} from "./check";
import { recordUsedMigrationId } from "./id";
import {
  dockerServicesMountingGameData,
  type GameMigrateGitHubReader,
  loadMigrationPlans,
  readDestinationPlan,
} from "./plans";
import { withRconVariable } from "./rcon-commands";
import type { A2SBaselineResult } from "./refusals";
import {
  buildGameMigrationStepParams,
  buildRollbackHostPlan,
  type GameMigrationHostApi,
  isConnectionDroppedError,
  listGameMigrateStates,
  missingFromWorkersRefusal,
  type PinnedBranchSnapshot,
} from "./run";
import {
  ABORT_COMMAND,
  DISCARD_COMMAND,
  FINISH_COMMAND,
  MIGRATE_COMMAND,
  refused,
  runtimeLabel,
  sizeText,
} from "./texts";

/**
 * Sentinel zero-digest used ONLY when:
 * 1. calling read-only `inspectGameMigration` before a Docker destination image exists, or
 * 2. building a before-hold `--abort` `release` plan for Native -> Docker when the Docker PR was
 *    never merged (so no image exists on the server and `release` only removes `.move.waiting`).
 */
const NO_IMAGE_YET_DIGEST = `sha256:${"0".repeat(64)}`;

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const IMAGE_WITH_DIGEST_RE = /^[^@\s'"`$\\]+@(sha256:[0-9a-f]{64})$/;
const STATE_DIGEST_DETAIL_RE = /\bdigest=(sha256:[0-9a-f]{64})\b/;
const SERVER_SCRIPT_RE = /^[a-z][a-z0-9]{1,30}$/;
const DEFAULT_VERIFY_TIMEOUT_MS = 5 * 60_000;

/** Role of a host plan built by `--finish`, `--abort`, or `--discard`. */
export type GameMigrationEndPlanRole = "finish" | "abort" | "discard" | "rollback";

/** One hash-bound host plan shown and approved by `--finish`, `--abort`, or `--discard`. */
export interface GameMigrationEndPlanEntry {
  readonly role: GameMigrationEndPlanRole;
  readonly plan: HostPlan;
  readonly hash: string;
  readonly hasChanges: boolean;
  readonly title: string;
}

/** One folder deleted by `--finish` or `--discard`, with its measured size in bytes. */
export interface DeletedFolderInfo {
  readonly path: string;
  readonly label: string;
  readonly bytes: number;
}

/** Result of comparing the destination folder against `<id>/manifest.json` before `--abort`. */
export type DestinationWorldChangeCheck =
  | { readonly status: "unchanged" }
  | { readonly status: "changed"; readonly summary: string }
  | { readonly status: "unknown"; readonly reason: string };

/** Open pull request metadata named when refusing `--finish` before merge or `--abort` before hold. */
export interface OpenPullRequestInfo {
  readonly url?: string | undefined;
  readonly number?: number | undefined;
  readonly title?: string | undefined;
}

/** Server-side adapter for `--finish`, `--abort`, and `--discard` (extends {@link GameMigrationHostApi}). */
export interface GameMigrationEndHostApi extends GameMigrationHostApi {
  measurePaths?(
    remote: RemoteExec,
    paths: readonly string[],
  ): Promise<Readonly<Record<string, number>>>;
  verifyArchive?(
    remote: RemoteExec,
    app: string,
    id: string,
  ): Promise<{ readonly ok: boolean; readonly reason?: string | undefined }>;
  checkDestinationChangedSinceSeed?(
    remote: RemoteExec,
    input: {
      readonly app: string;
      readonly id: string;
      readonly fromRuntime: GameMigrationRuntime;
      readonly toRuntime: GameMigrationRuntime;
      readonly toRoot: string;
    },
  ): Promise<DestinationWorldChangeCheck>;
  /**
   * Read-only pre-check before `--abort` stops a native destination: confirms either the app's
   * `compose.yaml` or `<id>/source-compose.yaml` defines all Docker source services (finding 5).
   */
  checkDockerReleaseCompose?(
    remote: RemoteExec,
    input: {
      readonly app: string;
      readonly id: string;
      readonly dockerServices: readonly string[];
    },
  ): Promise<{ readonly ok: boolean; readonly reason?: string | undefined }>;
  readServerScriptFromImage?(remote: RemoteExec, digest: string): Promise<string | undefined>;
}

/** Injectable collaborators for `finishGameMigration`, `abortGameMigration`, and `discardGameMigration`. */
export interface GameMigrationEndServices {
  readonly host?: Partial<GameMigrationEndHostApi> | undefined;
  readonly git?: GitClient | undefined;
  readonly githubSetup?: GitHubSetup | undefined;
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
  readonly findOpenPullRequest?:
    | ((input: {
        readonly owner: string;
        readonly repo: string;
        readonly branch: string;
      }) => Promise<OpenPullRequestInfo | undefined>)
    | undefined;
  readonly createSocket?: CreateQuerySocket | undefined;
  readonly a2sDeadlineMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly rollbackVerifyTimeoutMs?: number | undefined;
  readonly rollbackVerifyPollMs?: number | undefined;
  readonly engine?: EngineFactory | undefined;
  readonly remote?: ((host: string) => RemoteExec) | undefined;
}

/** Shared options for `--finish`, `--abort`, and `--discard`. */
export interface GameMigrationEndBaseOptions {
  readonly github?: GameMigrateGitHubReader | undefined;
  readonly owner?: string | undefined;
  readonly repo?: string | undefined;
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
  /** Optional open pull request URL to name in refusal/abort messages. */
  readonly openPrUrl?: string | undefined;
  /** Optional Compose services mounting game data override (defaults to `dockerServicesMountingGameData`). */
  readonly dockerServices?: readonly string[] | undefined;
  readonly services?: GameMigrationEndServices | undefined;
}

/** Options for {@link finishGameMigration} (`--finish`). */
export interface FinishGameMigrationOptions extends GameMigrationEndBaseOptions {
  /** Typed app name (`--confirm <app>`) required for non-interactive destructive deletion. */
  readonly confirm?: string | undefined;
}

/** Options for {@link abortGameMigration} (`--abort`). */
export type AbortGameMigrationOptions = GameMigrationEndBaseOptions;

/** Options for {@link discardGameMigration} (`--discard`). */
export interface DiscardGameMigrationOptions extends GameMigrationEndBaseOptions {
  /** Typed app name (`--confirm <app>`) required for non-interactive destructive deletion. */
  readonly confirm?: string | undefined;
  /** Optional specific aborted/rolled-back migration id when multiple attempts exist. */
  readonly migrationId?: string | undefined;
  /** Optional LinuxGSM serverScript hint if the plan is back to Docker and no saved host plan exists. */
  readonly serverScript?: string | undefined;
}

export interface FinishGameMigrationResult {
  readonly outcome: "plan-only" | "finished" | "resumed-rollback";
  readonly done: boolean;
  readonly migrationId: string;
  readonly plans: readonly GameMigrationEndPlanEntry[];
  readonly deletedFolders: readonly DeletedFolderInfo[];
  readonly proposal?: DeployFilesProposal | undefined;
  readonly next: readonly string[];
}

export interface AbortGameMigrationResult {
  readonly outcome: "no-migration" | "plan-only" | "aborted";
  readonly done: boolean;
  readonly migrationId?: string | undefined;
  readonly plans: readonly GameMigrationEndPlanEntry[];
  readonly beforeHold?: boolean | undefined;
  readonly destinationChanged?: DestinationWorldChangeCheck | undefined;
  readonly destinationCopyPath?: string | undefined;
  readonly backupDir?: string | undefined;
  readonly sourceVerified?: boolean | undefined;
  readonly openPr?: OpenPullRequestInfo | undefined;
  readonly proposal?: DeployFilesProposal | undefined;
  readonly next: readonly string[];
}

export interface DiscardGameMigrationResult {
  readonly outcome: "plan-only" | "discarded" | "resumed-rollback";
  readonly done: boolean;
  readonly migrationId: string;
  readonly plans: readonly GameMigrationEndPlanEntry[];
  readonly deletedFolders: readonly DeletedFolderInfo[];
  readonly next: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Pure helpers

function makePlanEntry(
  role: GameMigrationEndPlanRole,
  title: string,
  plan: HostPlan,
): GameMigrationEndPlanEntry {
  return {
    role,
    title,
    plan,
    hash: hostPlanHash(plan),
    hasChanges: plan.steps.some((s) => s.state === "change"),
  };
}

function hasPhaseStarted(state: GameMigrateState | undefined, phase: GameMigratePhase): boolean {
  return state?.events.some((ev) => ev.phase === phase) === true;
}

function hasCompletedPhase(state: GameMigrateState | undefined, phase: GameMigratePhase): boolean {
  if (state === undefined) return false;
  let last: GameMigrateState["events"][number] | undefined;
  for (const ev of state.events) {
    if (ev.phase === phase) last = ev;
  }
  return last?.outcome === "ok";
}

/**
 * True when `state` shows an interrupted rollback (`release:started` or `release:failed` with
 * `status === "in-progress"`, or `status === "rolled-back"` while `gameServer.migration` is still
 * recorded). Never matches a normal `in-progress` cutover that has no `release` event.
 */
function isInterruptedRollbackState(
  state: GameMigrateState | undefined,
  hasRecordedMigration: boolean,
): boolean {
  if (state === undefined) return false;
  if (state.status === "rolled-back") return hasRecordedMigration;
  if (state.status !== "in-progress") return false;
  let lastRelease: GameMigrateState["events"][number] | undefined;
  for (const ev of state.events) {
    if (ev.phase === "release") lastRelease = ev;
  }
  return lastRelease !== undefined && lastRelease.outcome !== "ok";
}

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

interface SavedMigrationParams {
  readonly dockerImageDigest?: string | undefined;
  readonly serverScript?: string | undefined;
  readonly carried?: string | undefined;
  readonly dockerServices?: readonly string[] | undefined;
}

/** Scans `.opscrew/plans/host-*.json` for saved `game-migrate` params of `migrationId`. */
async function readSavedMigrationParams(
  deps: Pick<PhaseDeps, "paths">,
  migrationId: string,
): Promise<SavedMigrationParams> {
  let entries: string[];
  try {
    entries = await readdir(deps.paths.files.plansDir);
  } catch {
    return {};
  }
  let dockerImageDigest: string | undefined;
  let serverScript: string | undefined;
  let carried: string | undefined;
  let dockerServices: string[] | undefined;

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
      if (step.id !== "game-migrate" || step.params.id !== migrationId) continue;
      if (
        dockerImageDigest === undefined &&
        typeof step.params.dockerImageDigest === "string" &&
        SHA256_DIGEST_RE.test(step.params.dockerImageDigest) &&
        step.params.dockerImageDigest !== NO_IMAGE_YET_DIGEST
      ) {
        dockerImageDigest = step.params.dockerImageDigest;
      }
      if (
        serverScript === undefined &&
        typeof step.params.serverScript === "string" &&
        SERVER_SCRIPT_RE.test(step.params.serverScript)
      ) {
        serverScript = step.params.serverScript;
      }
      if (carried === undefined && typeof step.params.carried === "string") {
        carried = step.params.carried;
      }
      if (dockerServices === undefined && typeof step.params.dockerServices === "string") {
        const list = step.params.dockerServices.trim().split(/\s+/).filter(Boolean);
        if (list.length > 0) dockerServices = list;
      }
    }
  }
  return {
    ...(dockerImageDigest !== undefined ? { dockerImageDigest } : {}),
    ...(serverScript !== undefined ? { serverScript } : {}),
    ...(carried !== undefined ? { carried } : {}),
    ...(dockerServices !== undefined ? { dockerServices } : {}),
  };
}

function publicPortsParam(plan: DeployPlan): string {
  return (plan.app.publicPorts ?? []).map((p) => `${p.port}/${p.protocol}`).join(" ");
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
  if (names.size === 0) names.add("serverfiles");
  return [...names].sort().join(" ");
}

function stripMigrationRecord(plan: DeployPlan): DeployPlan {
  if (plan.gameServer === undefined) return plan;
  const { migration: _dropped, ...cleanGameServer } = plan.gameServer;
  return DeployPlanSchema.parse({
    ...plan,
    gameServer: cleanGameServer,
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

function stripSensitiveAddress(text: string, hostAddress: string | undefined): string {
  if (hostAddress === undefined || hostAddress.trim() === "") return text;
  return text.split(hostAddress).join("the server");
}

function stepIdsForAudit(plan: HostPlan, appliedIds?: readonly string[]): string[] {
  const targetSteps =
    appliedIds !== undefined
      ? plan.steps.filter((s) => appliedIds.includes(s.id))
      : plan.steps.filter((s) => s.state === "change");
  const labels = targetSteps.map((s) =>
    s.id === "game-migrate" && typeof s.params.phase === "string"
      ? `game-migrate:${s.params.phase}${s.params.guardOnly === true ? ":guard" : ""}`
      : s.id,
  );
  return labels.length > 0 ? labels : ["none"];
}

function formatDeletedFoldersList(
  folders: readonly DeletedFolderInfo[],
  heading: string,
  extraLines: readonly string[] = [],
): string {
  const totalBytes = folders.reduce((sum, f) => sum + f.bytes, 0);
  return [
    heading,
    ...folders.map((f) => `  - ${f.path} (${f.label}): ${sizeText(f.bytes)}`),
    `  Total to delete: ${sizeText(totalBytes)}`,
    ...extraLines,
  ].join("\n");
}

function formatOpenPrName(pr: OpenPullRequestInfo | undefined, branch: string): string {
  if (pr?.url !== undefined) {
    return pr.title !== undefined ? `${pr.url} ("${pr.title}")` : pr.url;
  }
  if (pr?.number !== undefined) {
    return pr.title !== undefined
      ? `pull request #${pr.number} ("${pr.title}")`
      : `pull request #${pr.number}`;
  }
  return `the open pull request targeting "${branch}"`;
}

function pathPrefixesFromSrv(target: string): string[] {
  const parts = target.split("/").filter(Boolean);
  const prefixes: string[] = [];
  let cur = "";
  for (const part of parts) {
    cur = `${cur}/${part}`;
    prefixes.push(cur);
  }
  return prefixes;
}

// ---------------------------------------------------------------------------------------------
// Default real-server host adapter (read-only probes + `@opscrew/connector-ssh-host` root exports)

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

export function defaultGameMigrationEndHost(
  dockerAppDir: string,
  privilege: HostPrivilege,
  rootImage?: string,
): GameMigrationEndHostApi {
  const effectiveImage = privilege === "docker" ? (rootImage ?? IMAGES.caddy.ref) : rootImage;

  return {
    inspect: (remote, params) => {
      const withProbeDigest =
        params.phase === "inspect" && params.dockerImageDigest === undefined
          ? { ...params, dockerImageDigest: NO_IMAGE_YET_DIGEST }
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
            `Wait for the running migration to finish, then try again.`,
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
    listStates: (remote, app) => listGameMigrateStates(remote, app, privilege, effectiveImage),
    measurePaths: async (remote, paths) => {
      if (paths.length === 0) return {};
      const lines: string[] = ["set -eu"];
      for (const p of paths) {
        const prefixes = pathPrefixesFromSrv(p).map(shellQuote).join(" ");
        lines.push(
          `for _p in ${prefixes}; do [ ! -L "$_p" ] || { printf 'opscrew: Refusing a symbolic link at %s while measuring deletion sizes.\\n' "$_p" >&2; exit 3; }; done`,
        );
        lines.push(
          `if [ -e ${shellQuote(p)} ] && [ ! -L ${shellQuote(p)} ]; then sz=$(du -sb -- ${shellQuote(p)} | awk '{ print $1 }'); printf '%s\\t%s\\n' ${shellQuote(p)} "$sz"; else printf '%s\\t0\\n' ${shellQuote(p)}; fi`,
        );
      }
      const res = await runRootScript(remote, privilege, effectiveImage, lines.join("\n"));
      if (res.exitCode !== 0) {
        const own = res.stderr
          .split(/\r?\n/)
          .filter((l) => l.startsWith("opscrew: "))
          .map((l) => l.slice(9))
          .join(" ")
          .trim();
        throw refused(
          own ||
            `OpsCrew could not measure the folders to delete on the server (exit ${res.exitCode}), so it will not ask to delete with unknown sizes.`,
          "Check permissions and symbolic links on the server folders, then try again.",
        );
      }
      const out: Record<string, number> = {};
      for (const line of res.stdout.split(/\r?\n/)) {
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const p = line.slice(0, tab);
        const rawBytes = line.slice(tab + 1).trim();
        if (!/^\d+$/.test(rawBytes)) continue;
        const bytes = Number(rawBytes);
        if (Number.isSafeInteger(bytes) && bytes >= 0) {
          out[p] = bytes;
        }
      }
      const missing = paths.filter((p) => !Object.hasOwn(out, p));
      if (missing.length > 0) {
        throw refused(
          `OpsCrew could not measure sizes for ${missing.join(", ")}, so it will not show incomplete deletion sizes.`,
          "Check SSH connectivity and folder permissions on the server, then try again.",
        );
      }
      return out;
    },
    verifyArchive: async (remote, app, id) => {
      const moveDir = gameMigrateDir(app, id);
      const script = [
        "set -eu",
        'fail() { printf "opscrew: %s\\n" "$1" >&2; exit "${2:-1}"; }',
        `MIGRATIONS_ROOT=${shellQuote(GAME_MIGRATE_ROOT_DIR)}`,
        `MIGRATIONS_APP_DIR=${shellQuote(gameMigrateAppDir(app))}`,
        GAME_MIGRATE_ARCHIVE_VERIFY_HELPER,
        `verify_archive_against_state ${shellQuote(moveDir)} ${shellQuote(gameMigrateArchivePath(app, id))} ${shellQuote(gameMigrateArchiveShaPath(app, id))} ${shellQuote(gameMigrateManifestPath(app, id))} ${shellQuote(gameMigrateStatePath(app, id))}`,
      ].join("\n");
      const res = await runRootScript(remote, privilege, effectiveImage, script);
      if (res.exitCode === 0) return { ok: true };
      const own = res.stderr
        .split(/\r?\n/)
        .filter((l) => l.startsWith("opscrew: "))
        .map((l) => l.slice(9))
        .join(" ")
        .trim();
      return {
        ok: false,
        reason: own || "the backup archive SHA-256 did not match the digest recorded in state.json",
      };
    },
    checkDestinationChangedSinceSeed: async (remote, input) => {
      const manifestPath = gameMigrateManifestPath(input.app, input.id);
      const destOwner = input.toRuntime === "docker" ? "deploy" : linuxGsmUser(input.app);
      const oldHome = gameMigrateLogicalHome(input.fromRuntime, input.app);
      const newHome = gameMigrateLogicalHome(input.toRuntime, input.app);
      const checkExtra = input.toRuntime === "docker" ? "1" : "0";
      const script = [
        "set -eu",
        'fail() { printf "opscrew: %s\\n" "$1" >&2; exit "${2:-1}"; }',
        `MANIFEST=${shellQuote(manifestPath)}`,
        `DEST_ROOT=${shellQuote(input.toRoot)}`,
        'if [ ! -f "$MANIFEST" ] || [ -L "$MANIFEST" ]; then echo status=no-manifest; exit 0; fi',
        'if [ ! -d "$DEST_ROOT" ] || [ -L "$DEST_ROOT" ]; then echo status=no-dest; exit 0; fi',
        GAME_MIGRATE_MANIFEST_VERIFY_HELPER,
        `if verify_migrated_manifest ${shellQuote(input.toRoot)} ${shellQuote(destOwner)} "$MANIFEST" ${shellQuote(input.fromRuntime)} ${shellQuote(input.toRuntime)} ${shellQuote(oldHome)} ${shellQuote(newHome)} ${shellQuote(checkExtra)} >/dev/null 2>&1; then`,
        "  echo status=unchanged",
        "else",
        "  echo status=changed",
        "fi",
      ].join("\n");
      const res = await runRootScript(
        remote,
        privilege,
        effectiveImage,
        script,
        undefined,
        120_000,
      );
      if (res.exitCode !== 0) {
        return {
          status: "unknown",
          reason: "OpsCrew could not compare the destination folder against manifest.json.",
        };
      }
      const line = res.stdout.trim();
      if (line === "status=unchanged") return { status: "unchanged" };
      if (line === "status=changed") {
        return {
          status: "changed",
          summary:
            "The destination's world files changed since the seed (for example, players played on the new runtime).",
        };
      }
      return {
        status: "unknown",
        reason:
          line === "status=no-manifest"
            ? "manifest.json is missing on the server"
            : "the destination folder is absent on the server",
      };
    },
    readLinuxGsm: (remote, app, serverScript) =>
      inspectLinuxGsm(remote, app, serverScript, privilege, effectiveImage),
    readGameAgentBoundsSha256: (remote, app) =>
      readGameAgentBoundsSha256(remote, app, privilege, effectiveImage),
    readDeployedImageDigest: async (remote) => {
      const res = await remote.run(
        `sed -n 's/^APP_IMAGE=//p' ${shellQuote(`${dockerAppDir}/.env`)} 2>/dev/null | head -n 1`,
        { timeoutMs: 30_000 },
      );
      if (res.exitCode !== 0) return undefined;
      const match = IMAGE_WITH_DIGEST_RE.exec(res.stdout.trim());
      return match?.[1];
    },
    readServerScriptFromImage: async (remote, digest) => {
      if (!SHA256_DIGEST_RE.test(digest)) return undefined;
      const script = `docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' ${shellQuote(digest)} 2>/dev/null | sed -n 's/^GAMESERVER=//p' | head -n 1`;
      const res = await runRootScript(remote, privilege, effectiveImage, script);
      const val = res.exitCode === 0 ? res.stdout.trim() : "";
      return SERVER_SCRIPT_RE.test(val) ? val : undefined;
    },
    isLockHeld: async (remote, app, id) => {
      const lockPath = gameMigrateLockPath(app, id);
      const script = [
        "set -eu",
        `MIGRATIONS_ROOT=${shellQuote(GAME_MIGRATE_ROOT_DIR)}`,
        `MIGRATIONS_APP_DIR=${shellQuote(gameMigrateAppDir(app))}`,
        `MOVE_DIR=${shellQuote(gameMigrateDir(app, id))}`,
        `LOCK_FILE=${shellQuote(lockPath)}`,
        'for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR" "$LOCK_FILE"; do',
        '  [ ! -L "$d" ] || { printf "opscrew: Refusing a symbolic link at %s in the migration lock path.\\n" "$d" >&2; exit 3; }',
        "done",
        'if [ ! -f "$LOCK_FILE" ]; then echo free; exit 0; fi',
        'exec 9<"$LOCK_FILE"',
        "if flock -n 9; then echo free; else echo held; fi",
      ].join("\n");
      const res = await runRootScript(remote, privilege, effectiveImage, script);
      if (res.exitCode !== 0) {
        const own = res.stderr
          .split(/\r?\n/)
          .filter((l) => l.startsWith("opscrew: "))
          .map((l) => l.slice(9))
          .join(" ")
          .trim();
        throw refused(
          own ||
            `OpsCrew could not verify the migration lock for "${app}" (${id}) on the server (exit ${res.exitCode}).`,
          "Check SSH connectivity and /srv/opscrew/game-migrations permissions on the server, then try again.",
        );
      }
      const out = res.stdout.trim();
      if (out === "held") return true;
      if (out === "free") return false;
      throw refused(
        `OpsCrew received an unexpected lock probe reply for "${app}" (${id}) on the server.`,
        "Check /srv/opscrew/game-migrations on the server, then try again.",
      );
    },
    checkDockerReleaseCompose: async (remote, input) => {
      const composeFile = `${dockerAppDir}/compose.yaml`;
      const savedComposeFile = gameMigrateSavedComposePath(input.app, input.id);
      const dockerServices = input.dockerServices.join(" ");
      const script = [
        "set -eu",
        `APP_DIR=${shellQuote(dockerAppDir)}`,
        `COMPOSE_FILE=${shellQuote(composeFile)}`,
        `SAVED_COMPOSE_FILE=${shellQuote(savedComposeFile)}`,
        `DOCKER_SERVICES=${shellQuote(dockerServices)}`,
        GAME_MIGRATE_COMPOSE_CHECK_HELPER,
        'if [ -L "$COMPOSE_FILE" ]; then printf "BAD:Refusing a symbolic link at %s.\\n" "$COMPOSE_FILE"; exit 0; fi',
        'if compose_file_has_target_services "$COMPOSE_FILE"; then printf "OK\\n"; exit 0; fi',
        'if [ -L "$SAVED_COMPOSE_FILE" ]; then printf "BAD:Refusing a symbolic link at %s.\\n" "$SAVED_COMPOSE_FILE"; exit 0; fi',
        'if [ -f "$SAVED_COMPOSE_FILE" ] && compose_file_has_target_services "$SAVED_COMPOSE_FILE"; then printf "OK\\n"; exit 0; fi',
        'printf "BAD:Compose file %s no longer defines Docker source services (%s), and no saved copy exists at %s.\\n" "$COMPOSE_FILE" "$DOCKER_SERVICES" "$SAVED_COMPOSE_FILE"',
      ].join("\n");
      const res = await runRootScript(remote, privilege, effectiveImage, script);
      if (res.exitCode !== 0) {
        return {
          ok: false,
          reason: `could not inspect ${composeFile} or ${savedComposeFile} (exit ${res.exitCode})`,
        };
      }
      const line = res.stdout.trim();
      if (line === "OK") return { ok: true };
      if (line.startsWith("BAD:")) return { ok: false, reason: line.slice(4).trim() };
      return {
        ok: false,
        reason: `could not confirm ${composeFile} or ${savedComposeFile} defines ${dockerServices}`,
      };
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
// Deploy files & GitHub helpers

function deployOnlyFiles(files: readonly RenderedFile[]): RenderedFile[] {
  return files.filter((file) => file.kind === "workflow" || file.kind === "runtime");
}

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

async function fetchBranchSnapshot(
  deps: PhaseDeps,
  branch: string,
  services?: GameMigrationEndServices,
): Promise<PinnedBranchSnapshot | undefined> {
  if (services?.readBranchSnapshot !== undefined) {
    return services.readBranchSnapshot(branch);
  }
  const snap = await deploymentBranchSnapshot(deps, branch);
  return snap.sha !== undefined ? { commitSha: snap.sha, read: snap.read } : undefined;
}

/** Returns deploy file paths whose rendered copy for `plan` differs from `snapshot`. */
async function differingDeployFilePaths(
  deps: Pick<PhaseDeps, "version">,
  files: readonly RenderedFile[],
  snapshot: PinnedBranchSnapshot,
): Promise<string[]> {
  const differing: string[] = [];
  for (const file of deployOnlyFiles(files)) {
    const committed = await snapshot.read(file.path);
    const prepared = prepareRenderedFile(file, committed, deps.version);
    if (committed === undefined || !sameRenderedCopy(committed, prepared)) {
      differing.push(file.path);
    }
  }
  return differing;
}

async function resolveOpenPullRequest(
  options: GameMigrationEndBaseOptions,
  branch: string,
): Promise<OpenPullRequestInfo | undefined> {
  if (options.openPrUrl !== undefined && options.openPrUrl.trim() !== "") {
    return { url: options.openPrUrl.trim() };
  }
  if (
    options.services?.findOpenPullRequest !== undefined &&
    options.owner !== undefined &&
    options.repo !== undefined
  ) {
    return options.services.findOpenPullRequest({
      owner: options.owner,
      repo: options.repo,
      branch,
    });
  }
  return undefined;
}

async function proposeFilesOrPublishFinal(input: {
  readonly deps: PhaseDeps;
  readonly options: GameMigrationEndBaseOptions;
  readonly plan: DeployPlan;
  readonly files: readonly RenderedFile[];
  readonly branch: string;
  readonly includePlanFile: boolean;
  readonly snapshot?: PinnedBranchSnapshot | undefined;
}): Promise<DeployFilesProposal> {
  const { deps, options, plan, files, branch, includePlanFile, snapshot } = input;
  if (options.services?.proposeDeployFiles !== undefined) {
    return options.services.proposeDeployFiles({ plan, files, branch });
  }
  const git = options.services?.git ?? (await requireGitRepo(deps));
  const githubSetup = options.services?.githubSetup ?? (await setupGitHub(deps, git, {}));
  if (!includePlanFile) {
    return proposeRenderedDeployFiles({
      deps,
      git,
      github: githubSetup,
      plan,
      files,
      branch,
      ...(snapshot !== undefined ? { readBranchFile: snapshot.read } : {}),
      phase: "provision",
      allowGameRuntimeSwitch: true,
    });
  }
  const planRelPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const diffDeploy =
    snapshot !== undefined ? await differingDeployFilePaths(deps, files, snapshot) : [];
  const published = await publishDeploySetup(deps, {
    git,
    github: githubSetup,
    plan,
    paths: [...new Set([...diffDeploy, planRelPath])],
    push: true,
    phase: "provision",
    allowGameRuntimeSwitch: true,
  });
  return {
    kind: "proposed",
    branch,
    ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}),
    merge: published.prUrl
      ? `Merge ${published.prUrl}`
      : `Push the branch ${published.branch} and merge it into ${branch}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Approval & apply gates (Constitution I)

function approveCommandHint(command: string, hash: string, confirmApp?: string): string {
  const confirmFlag = confirmApp !== undefined ? ` --confirm ${confirmApp}` : "";
  return `Run \`${command}${confirmFlag} --approve ${hash}\` to apply without prompts.`;
}

async function saveAndShowEndPlan(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  entry: GameMigrationEndPlanEntry,
  introLines: readonly string[],
  command: string,
  hostAddress: string | undefined,
): Promise<void> {
  await writeFileAtomic(
    hostPlanFile(deps.paths, entry.hash),
    `${JSON.stringify(entry.plan, null, 2)}\n`,
  );
  requireNoBlockers(entry.plan, { server: "the server", command });
  const text = [
    ...introLines,
    describeHostPlan(entry.plan, entry.hash, `game migration (${entry.role})`),
  ].join("\n\n");
  deps.reporter.info(deps.redactor.redact(stripSensitiveAddress(text, hostAddress)));
}

/**
 * Enforces Constitution I for a single end-flow host plan:
 * - Rejects stale/unrecognized `--approve <hash>` values BEFORE any mutation.
 * - For destructive plans (`allowDestroy: true`): validates `--confirm <app>` (strictly required
 *   non-interactively, and refused if wrong even interactively) AND passes `allowDestroy: true` +
 *   `confirmPhrase: app` into `ApprovalGate.request`!
 * - For non-interactive runs: requires exact `--approve <hash>` matching `entry.hash`.
 */
async function approveEndPlan(input: {
  readonly deps: Pick<PhaseDeps, "approvals" | "interactive" | "redactor">;
  readonly entry: GameMigrationEndPlanEntry;
  readonly command: string;
  readonly app: string;
  readonly allowDestroy: boolean;
  readonly confirm?: string | undefined;
  readonly approveHashes?: readonly string[] | undefined;
  readonly introLines: readonly string[];
  readonly hostAddress?: string | undefined;
}): Promise<void> {
  const {
    deps,
    entry,
    command,
    app,
    allowDestroy,
    confirm,
    approveHashes,
    introLines,
    hostAddress,
  } = input;
  const unchanged = allowDestroy
    ? "Nothing on the server was deleted or changed."
    : "Nothing on the server was changed.";

  // 1. Validate `--confirm <app>` BEFORE asking approval or touching the server.
  if (allowDestroy) {
    if (confirm !== undefined && confirm.trim() !== app) {
      throw new PlanRefusedError({
        plan: `game migration ${entry.role} host plan`,
        reason: `confirmation name "${confirm}" did not match app "${app}"`,
        unchanged,
        hint: approveCommandHint(command, entry.hash, app),
      });
    }
    if (!deps.interactive && confirm === undefined) {
      throw new PlanRefusedError({
        plan: `game migration ${entry.role} host plan`,
        reason: `missing --confirm ${app} for destructive deletion`,
        unchanged,
        hint: approveCommandHint(command, entry.hash, app),
      });
    }
  }

  // 2. Reject stale or unrecognized `--approve <hash>` values.
  if (approveHashes !== undefined) {
    const stale = approveHashes
      .map((h) => h.trim())
      .filter((h) => h.length > 0 && h.toLowerCase() !== entry.hash.toLowerCase());
    if (stale.length > 0) {
      throw new PlanRefusedError({
        plan: `game migration ${entry.role} host plan`,
        reason: `stale or unrecognized --approve hash (${stale.join(", ")}); the plan changed since it was computed`,
        unchanged,
        hint: approveCommandHint(command, entry.hash, allowDestroy ? app : undefined),
      });
    }
  }

  if (!entry.hasChanges) return;

  // 3. Non-interactive runs MUST pass the exact plan hash.
  if (!deps.interactive) {
    const provided = new Set(
      (approveHashes ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
    );
    if (!provided.has(entry.hash.toLowerCase())) {
      throw new PlanRefusedError({
        plan: `game migration ${entry.role} host plan`,
        reason: `missing --approve ${entry.hash}`,
        unchanged,
        hint: approveCommandHint(command, entry.hash, allowDestroy ? app : undefined),
      });
    }
  }

  // 4. Request approval through `ApprovalGate` (enforces typed `confirmPhrase` interactively).
  const details = deps.redactor.redact(
    stripSensitiveAddress(
      [
        ...introLines,
        describeHostPlan(entry.plan, entry.hash, `game migration (${entry.role})`),
      ].join("\n\n"),
      hostAddress,
    ),
  );
  const record = await deps.approvals.request({
    kind: "host-apply",
    title: entry.title,
    details,
    planHash: entry.hash,
    ...(allowDestroy ? { allowDestroy: true as const, confirmPhrase: app } : {}),
  });
  if (!record.approved) {
    throw new PlanRefusedError({
      plan: `game migration ${entry.role} host plan`,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      unchanged,
      hint: approveCommandHint(command, entry.hash, allowDestroy ? app : undefined),
    });
  }
}

async function applyApprovedEndPlan(input: {
  readonly deps: Pick<PhaseDeps, "approvals" | "audit" | "version" | "clock">;
  readonly host: GameMigrationEndHostApi;
  readonly remote: RemoteExec;
  readonly entry: GameMigrationEndPlanEntry;
  readonly command: string;
  readonly allowDestroy: boolean;
}): Promise<ApplyResult | undefined> {
  const { deps, host, remote, entry, command, allowDestroy } = input;
  if (!entry.hasChanges) return undefined;
  await deps.approvals.assertApprovedHostPlan(entry.hash, { allowDestroy });
  const plannedSteps = stepIdsForAudit(entry.plan);
  try {
    const result = await host.apply(remote, entry.plan, {
      approvedHash: entry.hash,
      command,
      secrets: {},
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
// Source verification & interrupted-rollback resume helper

async function verifySourceRunning(input: {
  readonly source: DeployPlan;
  readonly baseline: Pick<A2SBaselineResult, "map" | "folder" | "game" | "maxPlayers"> | undefined;
  readonly hostAddress: string | undefined;
  readonly inspect: () => Promise<GameMigrateInspectResult>;
  readonly services?: GameMigrationEndServices | undefined;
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
    Math.min(services?.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, DEFAULT_VERIFY_TIMEOUT_MS);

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
      if (query === undefined || baseline === undefined || hostAddress === undefined) {
        return true;
      }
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

/**
 * Resumes an interrupted rollback (`release:started`) BEFORE `--finish` or `--discard` mutates or
 * deletes anything (Constitution I, FR-9242). Deletes NOTHING (`allowDestroy: false`).
 */
async function resumeInterruptedRollbackFirst(input: {
  readonly deps: PhaseDeps;
  readonly options: GameMigrationEndBaseOptions;
  readonly command: string;
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly serverState: GameMigrateState;
  readonly host: GameMigrationEndHostApi;
  readonly remote: RemoteExec;
  readonly hostAddress: string | undefined;
  readonly serverScript: string;
  readonly dockerServices: readonly string[];
  readonly restorePlanFile: boolean;
}): Promise<{
  readonly outcome: "plan-only" | "resumed-rollback";
  readonly plans: readonly GameMigrationEndPlanEntry[];
  readonly next: readonly string[];
}> {
  const {
    deps,
    options,
    command,
    source,
    destination,
    serverState,
    host,
    remote,
    hostAddress,
    serverScript,
    dockerServices,
    restorePlanFile,
  } = input;
  const app = serverState.app;
  const environment = serverState.environment;
  const migrationId = serverState.id;
  const fromRuntime = serverState.fromRuntime;
  const toRuntime = serverState.toRuntime;
  const fromRoot = serverState.fromRoot;
  const toRoot = serverState.toRoot;
  const publicPorts = publicPortsParam(destination);

  const saved = await readSavedMigrationParams(deps, migrationId);
  const digest =
    extractDigestFromState(serverState) ??
    saved.dockerImageDigest ??
    (await host.readDeployedImageDigest?.(remote, app));
  if (digest === undefined || !SHA256_DIGEST_RE.test(digest)) {
    throw refused(
      `An interrupted rollback is pending for ${migrationId}, but OpsCrew could not recover the cutover Docker image digest from server state, saved host plans, or .env. Nothing on the server was changed.`,
      `Check ${gameMigrateStatePath(app, migrationId)} and the server's .env, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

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
    dockerImageDigest: digest,
    dockerServices,
    carried: saved.carried ?? "serverfiles",
    publicPorts,
  });

  if (serverState.status === "rolled-back") {
    const verified = await verifySourceRunning({
      source,
      baseline: serverState.baseline,
      hostAddress,
      inspect: () => host.inspect(remote, inspectParams),
      services: options.services,
    });
    if (!verified) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Migration ${migrationId} already rolled back on the server, but ${runtimeLabel(fromRuntime)} did not answer verification in time. Nothing was deleted.`,
        {
          hint: `Check ${runtimeLabel(fromRuntime)} on the server, then run \`${MIGRATE_COMMAND}\` again.`,
        },
      );
    }
    if (restorePlanFile) {
      await writePlan(deps, deps.paths.files.plan, restoreSourcePlan(source, destination));
    }
    const backupDir = gameMigrateDir(app, migrationId);
    const next = [
      `An interrupted rollback for ${migrationId} finished first: ${runtimeLabel(fromRuntime)} is running again and opscrew/plan.yaml was restored. Nothing was deleted.`,
      `The destination's copy stays at ${toRoot} and the backup stays at ${backupDir}. Run \`${DISCARD_COMMAND}\` to remove them.`,
    ];
    deps.reporter.warn(deps.redactor.redact(next.join("\n")));
    return { outcome: "resumed-rollback", plans: [], next };
  }

  const inspected = await host.inspect(remote, inspectParams);
  const carried = carriedParamFromInspect(inspected, fromRuntime, toRuntime, serverScript);
  const linuxGsmFacts =
    toRuntime === "linuxgsm" ? await host.readLinuxGsm?.(remote, app, serverScript) : undefined;
  const currentBoundsSha256 = await host.readGameAgentBoundsSha256?.(remote, app);

  const built = buildRollbackHostPlan({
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
      serverScript,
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
  const entry = makePlanEntry("rollback", built.title, built.plan);
  const intro = [
    `An interrupted rollback is pending for ${migrationId} (release:started). OpsCrew must finish restoring ${runtimeLabel(fromRuntime)} before \`${command}\` can make any other change. This rollback deletes nothing.`,
  ];
  await saveAndShowEndPlan(deps, entry, intro, command, hostAddress);
  if (options.planOnly === true) {
    return {
      outcome: "plan-only",
      plans: [entry],
      next: [
        `An interrupted rollback is pending for ${migrationId}. ${approveCommandHint(command, entry.hash)}`,
      ],
    };
  }

  await approveEndPlan({
    deps,
    entry,
    command,
    app,
    allowDestroy: false,
    approveHashes: options.approveHashes,
    introLines: intro,
    hostAddress,
  });

  await applyApprovedEndPlan({
    deps,
    host,
    remote,
    entry,
    command,
    allowDestroy: false,
  });

  const verified = await verifySourceRunning({
    source,
    baseline: serverState.baseline,
    hostAddress,
    inspect: () => host.inspect(remote, inspectParams),
    services: options.services,
  });
  if (!verified) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Resumed rollback stopped the destination and restarted ${runtimeLabel(fromRuntime)}, but the source game did not answer verification in time. Nothing was deleted.`,
      {
        hint: `Check ${runtimeLabel(fromRuntime)} on the server, then run \`${MIGRATE_COMMAND}\` again.`,
      },
    );
  }

  const afterState = await host.readState(remote, app, migrationId).catch(() => serverState);
  await host.writeState(
    remote,
    app,
    migrationId,
    GameMigrateStateSchema.parse({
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
        ...(afterState?.events ?? serverState.events),
        {
          phase: "release",
          at: deps.clock.now().toISOString(),
          outcome: "ok",
          detail: "resumed interrupted rollback",
        },
      ],
      ...(afterState?.sizes !== undefined ? { sizes: afterState.sizes } : {}),
      ...(afterState?.archiveSha256 !== undefined
        ? { archiveSha256: afterState.archiveSha256 }
        : {}),
      ...(afterState?.baseline !== undefined
        ? { baseline: afterState.baseline }
        : serverState.baseline !== undefined
          ? { baseline: toStoredBaseline(serverState.baseline) }
          : {}),
    }),
  );

  if (restorePlanFile) {
    await writePlan(deps, deps.paths.files.plan, restoreSourcePlan(source, destination));
  }

  const backupDir = gameMigrateDir(app, migrationId);
  const next = [
    `Resumed the interrupted rollback for ${migrationId} first: ${runtimeLabel(fromRuntime)} is running again, opscrew/plan.yaml was restored, and nothing was deleted.`,
    `The destination's copy stays at ${toRoot} and the backup stays at ${backupDir}. Run \`${DISCARD_COMMAND}\` when you are ready to delete them.`,
  ];
  deps.reporter.warn(deps.redactor.redact(next.join("\n")));
  return { outcome: "resumed-rollback", plans: [entry], next };
}

// ---------------------------------------------------------------------------------------------
// Source plan reconstruction helper

async function reconstructSourcePlan(
  deps: PhaseDeps,
  destination: DeployPlan,
  options: GameMigrationEndBaseOptions,
  branch: string,
  settings: { readonly requireWorkers: boolean; readonly command: string },
): Promise<{ readonly source: DeployPlan; readonly workersUnknown: boolean }> {
  const recorded = gameServerMigrationOf(destination);
  if (recorded === undefined) return { source: destination, workersUnknown: false };

  if (options.github !== undefined && options.owner !== undefined && options.repo !== undefined) {
    try {
      const loaded = await loadMigrationPlans(deps, {
        github: options.github,
        owner: options.owner,
        repo: options.repo,
        branch,
      });
      if (gameServerRuntimeOf(loaded.source) === recorded.from.runtime) {
        return { source: loaded.source, workersUnknown: false };
      }
    } catch {
      // Fall through to reconstructing from `recorded.from`.
    }
  }

  const workersUnknown = recorded.from.workers === undefined;
  if (workersUnknown && settings.requireWorkers) {
    throw missingFromWorkersRefusal(recorded.id, branch, settings.command);
  }
  const workers =
    recorded.from.workers ??
    (recorded.from.runtime === "linuxgsm" ? [] : destination.processes.workers);
  const { healthTimeoutSeconds: _dropTimeout, ...baseDeploy } = destination.deploy;
  const restoredApp =
    recorded.from.healthCheck !== undefined
      ? { ...destination.app, healthCheck: recorded.from.healthCheck }
      : recorded.from.runtime === "linuxgsm" && destination.app.healthCheck?.kind === "linuxgsm"
        ? { ...destination.app, healthCheck: { kind: "process" as const } }
        : destination.app;
  return {
    source: DeployPlanSchema.parse({
      ...destination,
      app: withRconVariable(restoredApp, recorded.from.agent),
      deploy:
        recorded.from.healthTimeoutSeconds !== undefined
          ? { ...baseDeploy, healthTimeoutSeconds: recorded.from.healthTimeoutSeconds }
          : baseDeploy,
      processes: {
        ...destination.processes,
        workers,
      },
      gameServer: {
        runtime: recorded.from.runtime,
        ...(recorded.from.linuxgsm !== undefined ? { linuxgsm: recorded.from.linuxgsm } : {}),
        ...(recorded.from.agent !== undefined ? { agent: recorded.from.agent } : {}),
      },
    }),
    workersUnknown,
  };
}

async function resolveRemoteAndHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  dockerPlan: DeployPlan,
  options: GameMigrationEndBaseOptions,
  command: string,
): Promise<{ readonly remote: RemoteExec; readonly host: GameMigrationEndHostApi }> {
  const remote =
    options.remote ??
    (await deployShell(deps, plan, {
      ...(options.services?.remote !== undefined ? { remote: options.services.remote } : {}),
    }));
  if (remote === undefined) {
    throw refused(
      `OpsCrew could not connect to the server over SSH for "${plan.app.name}".`,
      `Run \`${command}\` on the computer that provisioned this environment so OpsCrew can reach the server.`,
    );
  }
  const privilege: HostPrivilege =
    options.privilege ?? (isCloudTarget(plan.target) ? "docker" : "root");
  const defaultHost = defaultGameMigrationEndHost(appDir(dockerPlan), privilege, options.rootImage);
  return {
    remote,
    host: {
      ...defaultHost,
      ...options.services?.host,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 1. `--finish` (`finishGameMigration`, FR-9260, SC-9209)

/**
 * Runs `opscrew game migrate --finish`:
 * 1. Resumes any interrupted rollback (`release:started`) first with zero deletions.
 * 2. Refuses before destination deploy files are merged on the deploy branch, naming the open PR.
 * 3. Refuses when `purge-source`'s preconditions fail (changed archive SHA-256 or destination not
 *    running), verified both before approval and by the host plan's guard on the server.
 * 4. Lists every folder to delete with sizes, and enforces Constitution I (`allowDestroy: true`,
 *    typed app name / `--confirm <app>`, and hash-bound `--approve <hash>`).
 * 5. Passes inspected `currentLinuxGsm` to `planGameMigrateFinish` for native sources.
 * 6. Removes `gameServer.migration` from `opscrew/plan.yaml` (keeping destination runtime) and
 *    publishes final files when the deploy branch still needs them.
 */
export async function finishGameMigration(
  deps: PhaseDeps,
  options: FinishGameMigrationOptions = {},
): Promise<FinishGameMigrationResult> {
  const destination = await readDestinationPlan(deps.paths.files.plan);
  const recorded = gameServerMigrationOf(destination);
  if (recorded === undefined) {
    throw refused(
      `No game runtime migration is recorded in opscrew/plan.yaml for "${destination.app.name}", so there is nothing to finish.`,
      `Run \`${MIGRATE_COMMAND}\` to start a migration, or \`${DISCARD_COMMAND}\` to remove an aborted attempt's copy.`,
    );
  }

  const branch =
    options.branch ?? workflowBranch(destination, options.defaultBranch ?? destination.cicd.branch);
  const { source, workersUnknown } = await reconstructSourcePlan(
    deps,
    destination,
    options,
    branch,
    { requireWorkers: false, command: FINISH_COMMAND },
  );
  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const app = destination.app.name;
  const environment = destination.environment?.name ?? "prod";
  const dockerPlan = fromRuntime === "docker" ? source : destination;
  const nativePlan = fromRuntime === "linuxgsm" ? source : destination;
  const serverScript = linuxGsmOf(nativePlan)?.serverScript;
  if (serverScript === undefined) {
    throw refused(
      "The native LinuxGSM side has no `gameServer.linuxgsm.serverScript` configured.",
      `Check opscrew/plan.yaml and try \`${FINISH_COMMAND}\` again.`,
    );
  }

  const { remote, host } = await resolveRemoteAndHost(
    deps,
    destination,
    dockerPlan,
    options,
    FINISH_COMMAND,
  );

  // Check concurrent lock BEFORE anything else.
  if ((await host.isLockHeld?.(remote, app, recorded.id)) === true) {
    throw refused(
      `Another game migration run for "${app}" (${recorded.id}) is already in progress on the server.`,
      `Wait for the running migration to finish, then run \`${FINISH_COMMAND}\` again.`,
    );
  }

  const serverState = await host.readState(remote, app, recorded.id);
  const outputsOptions =
    options.services?.engine !== undefined ? { engine: options.services.engine } : undefined;
  const resolvedAddress =
    options.hostAddress ??
    (await resolveMigrationServerAddress(deps, destination, outputsOptions))?.ipv4;
  const dockerServices = options.dockerServices ?? dockerServicesMountingGameData(dockerPlan);

  // 1. Interrupted rollback resumes FIRST before `--finish` deletes or mutates anything!
  if (serverState !== undefined && isInterruptedRollbackState(serverState, true)) {
    if (workersUnknown) {
      throw missingFromWorkersRefusal(recorded.id, branch, FINISH_COMMAND);
    }
    const resumed = await resumeInterruptedRollbackFirst({
      deps,
      options,
      command: FINISH_COMMAND,
      source,
      destination,
      serverState,
      host,
      remote,
      hostAddress: resolvedAddress,
      serverScript,
      dockerServices,
      restorePlanFile: true,
    });
    return {
      outcome: resumed.outcome,
      done: false,
      migrationId: recorded.id,
      plans: resumed.plans,
      deletedFolders: [],
      next: resumed.next,
    };
  }

  // 2. Require `cut-over` (or resuming an already-committed `purging` finish).
  if (
    recorded.step !== "cut-over" ||
    serverState === undefined ||
    (serverState.status !== "cut-over" && serverState.status !== "purging")
  ) {
    const stateDesc = serverState?.status ?? "missing on server";
    throw refused(
      `Migration ${recorded.id} is not cut over yet (plan step: "${recorded.step}", server status: "${stateDesc}"), so the old runtime's data cannot be deleted.`,
      `Complete the cutover with \`${MIGRATE_COMMAND}\`, or undo the move with \`${ABORT_COMMAND}\`.`,
    );
  }

  // 3. Refuse BEFORE destination deploy files are merged on the deploy branch, naming the open PR.
  const renderFiles =
    options.services?.renderDeployFiles ??
    ((plan: DeployPlan) =>
      defaultRenderDeployFiles(deps, plan, options.owner ?? "", options.repo ?? ""));
  const branchSnapshot = await fetchBranchSnapshot(deps, branch, options.services);
  if (branchSnapshot === undefined) {
    throw refused(
      `OpsCrew could not read deploy branch "${branch}" to confirm that the ${runtimeLabel(toRuntime)} deploy files are merged.`,
      `Check that "${branch}" exists and is readable, merge the destination deploy pull request, then run \`${FINISH_COMMAND}\` again.`,
    );
  }
  const destFiles = await renderFiles(destination);
  const unmergedDeployFiles = await differingDeployFilePaths(deps, destFiles, branchSnapshot);
  if (unmergedDeployFiles.length > 0) {
    const openPr = await resolveOpenPullRequest(options, branch);
    const prName = formatOpenPrName(openPr, branch);
    throw refused(
      `The ${runtimeLabel(toRuntime)} deploy files (${unmergedDeployFiles.join(", ")}) are not merged on deploy branch "${branch}" yet (${prName}).`,
      `Merge ${prName} into "${branch}", then run \`${FINISH_COMMAND}\` again.`,
    );
  }

  // 4. Verify `purge-source` preconditions BEFORE asking approval (destination running & archive SHA-256).
  const dockerDataDir = gameServerAgentOf(dockerPlan)?.dataDir ?? "data";
  const dockerBackupDir =
    fromRuntime === "docker" ? gameServerAgentOf(source)?.backupLimits?.dir : undefined;
  const dockerRoot = gameMigrateDockerRoot(app, dockerDataDir);
  const nativeRoot = gameMigrateNativeRoot(app);
  const fromRoot = fromRuntime === "docker" ? dockerRoot : nativeRoot;
  const toRoot = toRuntime === "docker" ? dockerRoot : nativeRoot;
  const publicPorts = publicPortsParam(destination);

  const savedParams = await readSavedMigrationParams(deps, recorded.id);
  const dockerImageDigest =
    extractDigestFromState(serverState) ??
    savedParams.dockerImageDigest ??
    (await host.readDeployedImageDigest?.(remote, app));
  if (dockerImageDigest === undefined || !SHA256_DIGEST_RE.test(dockerImageDigest)) {
    throw refused(
      `OpsCrew could not determine the verified Docker image digest for migration ${recorded.id}.`,
      `Check ${gameMigrateStatePath(app, recorded.id)} and /srv/apps/${app}/.env on the server, then run \`${FINISH_COMMAND}\` again.`,
    );
  }

  if (toRuntime === "docker" && dockerServices.length === 0) {
    throw refused(
      "Refusing to finish and delete the old native data: no Docker destination services were identified to verify as running.",
      `Check opscrew/plan.yaml so the Docker destination services are configured, then run \`${FINISH_COMMAND}\` again.`,
    );
  }

  const inspectParams = buildGameMigrationStepParams({
    app,
    environment,
    id: recorded.id,
    phase: "inspect",
    fromRuntime,
    toRuntime,
    fromRoot,
    toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices,
    carried: savedParams.carried ?? "serverfiles",
    publicPorts,
  });
  const inspected = await host.inspect(remote, inspectParams);

  // 4a. Check destination is running!
  if (toRuntime === "linuxgsm") {
    if (inspected.unit?.activeState !== "active" || (inspected.unit?.gameProcesses ?? 0) <= 0) {
      throw refused(
        `Refusing to finish and delete the old Docker data: native destination ${linuxGsmUnitName(app)} is not running cleanly (state: ${inspected.unit?.activeState ?? "missing"}, gameProcesses: ${inspected.unit?.gameProcesses ?? 0}).`,
        `Start and verify ${linuxGsmUnitName(app)} on the server, or run \`${ABORT_COMMAND}\` to return to Docker, then try again.`,
      );
    }
  } else {
    const missingServices = dockerServices.filter(
      (svc) => !inspected.containers.some((c) => c.service === svc && c.state === "running"),
    );
    if (missingServices.length > 0) {
      throw refused(
        `Refusing to finish and delete the old native data: Docker destination service(s) (${missingServices.join(", ")}) are not running.`,
        `Start and verify the Docker destination services, or run \`${ABORT_COMMAND}\` to return to native LinuxGSM, then try again.`,
      );
    }
  }

  // 4b. Check archive SHA-256 matches recorded digest and on-server archive!
  if (
    recorded.archive !== undefined &&
    serverState.archiveSha256 !== undefined &&
    recorded.archive.sha256 !== serverState.archiveSha256
  ) {
    throw refused(
      `Refusing to finish and delete the old data: the backup archive SHA-256 in opscrew/plan.yaml does not match the digest recorded in state.json.`,
      `Inspect ${gameMigrateDir(app, recorded.id)} on the server (you can still run \`${ABORT_COMMAND}\` to return to ${runtimeLabel(fromRuntime)}).`,
    );
  }
  if (host.verifyArchive !== undefined) {
    const archiveCheck = await host.verifyArchive(remote, app, recorded.id);
    if (!archiveCheck.ok) {
      throw refused(
        `Refusing to finish and delete the old data: backup archive SHA-256 verification failed (${archiveCheck.reason ?? "digest mismatch"}).`,
        `Inspect ${gameMigrateDir(app, recorded.id)} on the server; \`${ABORT_COMMAND}\` still works if you want to return to ${runtimeLabel(fromRuntime)}.`,
      );
    }
  }

  // 5. Inspect `currentLinuxGsm` for native sources (NEVER fabricate!).
  let currentLinuxGsm: LinuxGsmFacts | undefined;
  if (fromRuntime === "linuxgsm") {
    currentLinuxGsm = await host.readLinuxGsm?.(remote, app, serverScript);
    if (currentLinuxGsm === undefined) {
      throw refused(
        `OpsCrew could not inspect the native LinuxGSM installation for "${app}" on the server before building the finish plan.`,
        `Check SSH access to the server and run \`${FINISH_COMMAND}\` again.`,
      );
    }
  }

  // 6. Measure EVERY folder `--finish` deletes, with sizes!
  const moveDir = gameMigrateDir(app, recorded.id);
  const folderSpecs: Array<{ path: string; label: string }> =
    fromRuntime === "docker"
      ? [
          { path: fromRoot, label: "Docker game data" },
          ...(dockerBackupDir !== undefined
            ? [
                {
                  path: gameMigrateDockerBackupDir(app, dockerBackupDir),
                  label: "Docker agent world backups",
                },
              ]
            : []),
          {
            path: gameMigrateDockerControlDir(app, dockerDataDir),
            label: "Docker game agent control files",
          },
          {
            path: gameMigrateDockerRecoveryDir(app, dockerDataDir),
            label: "Docker game config recovery files",
          },
          { path: moveDir, label: "Migration backup folder" },
        ]
      : [
          {
            path: fromRoot,
            label: "Native LinuxGSM home (saves, server files, configs, and backups)",
          },
          { path: moveDir, label: "Migration backup folder" },
        ];

  const deletedFolders = await measureDeletionFolders(host, remote, folderSpecs, FINISH_COMMAND);

  // 7. Build deterministic destructive finish host plan via `planGameMigrateFinish`.
  const carried =
    savedParams.carried ?? carriedParamFromInspect(inspected, fromRuntime, toRuntime, serverScript);
  const finishStepParams: GameMigrateStepParams = {
    app,
    environment,
    id: recorded.id,
    phase: "purge-source",
    fromRuntime,
    toRuntime,
    fromRoot,
    toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices: dockerServices.join(" "),
    carried,
    publicPorts,
    ...(fromRuntime === "docker" && dockerBackupDir !== undefined ? { dockerBackupDir } : {}),
  };
  const finishPlan = planGameMigrateFinish(
    finishStepParams,
    fromRuntime === "linuxgsm" ? { currentLinuxGsm, keepAgentBounds: true } : {},
  );
  const entry = makePlanEntry(
    "finish",
    `Delete old ${runtimeLabel(fromRuntime)} data and migration backup for "${app}" (${recorded.id})`,
    finishPlan,
  );

  const deletionSummary = formatDeletedFoldersList(
    deletedFolders,
    `Finishing migration ${recorded.id} permanently deletes these folders on the server:`,
    [
      `The running ${runtimeLabel(toRuntime)} destination at ${toRoot} and its agent bounds stay untouched.`,
      `Tip: take a snapshot first (\`opscrew snapshot\`) if you want an extra recovery point before deleting the old copy.`,
    ],
  );
  const introLines = [deletionSummary];
  await saveAndShowEndPlan(deps, entry, introLines, FINISH_COMMAND, resolvedAddress);

  if (options.planOnly === true) {
    return {
      outcome: "plan-only",
      done: true,
      migrationId: recorded.id,
      plans: [entry],
      deletedFolders,
      next: [approveCommandHint(FINISH_COMMAND, entry.hash, app)],
    };
  }

  // 8. Constitution I destroy gate (`allowDestroy: true`, typed app name / `--confirm`, `--approve <hash>`).
  await approveEndPlan({
    deps,
    entry,
    command: FINISH_COMMAND,
    app,
    allowDestroy: true,
    confirm: options.confirm,
    approveHashes: options.approveHashes,
    introLines,
    hostAddress: resolvedAddress,
  });

  // 9. Apply destructive finish plan on the server (with `assertApprovedHostPlan(..., { allowDestroy: true })`).
  await applyApprovedEndPlan({
    deps,
    host,
    remote,
    entry,
    command: FINISH_COMMAND,
    allowDestroy: true,
  });

  // 10. Remove `gameServer.migration` from `opscrew/plan.yaml` (keeping destination runtime) and
  //     always record `deployment.gameRuntime` so the migration guard trusts it directly without
  //     looking at HEAD (re-review finding 1). Record `provisionedPlanSha256` / `provisionedBy`
  //     ONLY when the source plan was itself recorded as provisioned; otherwise leave them out so
  //     the next `opscrew provision` writes them (issue #632).
  await recordUsedMigrationId(deps.paths, recorded.id);
  const strippedPlan = stripMigrationRecord(destination);
  const sourceProvisionedBy =
    !workersUnknown && asLastProvisioned(source) ? source.deployment.provisionedBy : undefined;
  const {
    provisionedPlanSha256: _oldProvisionedSha,
    provisionedBy: _oldProvisionedBy,
    ...cleanDeployment
  } = strippedPlan.deployment;
  const finalPlan = DeployPlanSchema.parse({
    ...strippedPlan,
    deployment:
      sourceProvisionedBy !== undefined
        ? {
            ...cleanDeployment,
            gameRuntime: toRuntime,
            provisionedPlanSha256: provisionedPlanSha256(strippedPlan, sourceProvisionedBy),
            provisionedBy: sourceProvisionedBy,
          }
        : {
            ...cleanDeployment,
            gameRuntime: toRuntime,
          },
  });
  await writePlan(deps, deps.paths.files.plan, finalPlan);

  // 11. Publish final files if the deploy branch still needs them (e.g. `plan.yaml` still has `migration`).
  const planRelPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const committedPlanRaw = await branchSnapshot.read(planRelPath);
  let branchNeedsPlanUpdate = false;
  if (committedPlanRaw !== undefined) {
    try {
      const parsedBranchPlan = DeployPlanSchema.safeParse(parseYaml(committedPlanRaw));
      if (parsedBranchPlan.success) {
        branchNeedsPlanUpdate =
          gameServerMigrationOf(parsedBranchPlan.data) !== undefined ||
          gameServerRuntimeOf(parsedBranchPlan.data) !== toRuntime;
      } else {
        branchNeedsPlanUpdate = true;
      }
    } catch {
      branchNeedsPlanUpdate = true;
    }
  }

  const finalFiles = await renderFiles(finalPlan);
  const finalDeployDiffs = await differingDeployFilePaths(deps, finalFiles, branchSnapshot);
  let proposal: DeployFilesProposal | undefined;
  const publishNotes: string[] = [];

  if (branchNeedsPlanUpdate || finalDeployDiffs.length > 0) {
    try {
      proposal = await proposeFilesOrPublishFinal({
        deps,
        options,
        plan: finalPlan,
        files: finalFiles,
        branch,
        includePlanFile: branchNeedsPlanUpdate,
        snapshot: branchSnapshot,
      });
      if (proposal.kind === "proposed") {
        publishNotes.push(
          `${proposal.merge} so "${branch}" records the finished ${runtimeLabel(toRuntime)} setup.`,
        );
      } else if (proposal.kind === "waiting") {
        publishNotes.push(
          `The finish completed on the server, but publishing the final files is waiting: ${proposal.why.join(" ")}`,
        );
      }
    } catch (error) {
      const stopped = isUserFacingError(error) && error.code === "PHASE_PRECONDITION";
      deps.reporter.warn(
        deps.redactor.redact(
          stopped
            ? `The migration is finished, but ${lowerFirst(error.message)}`
            : `The migration is finished, but publishing the final files failed: ${reasonOf(error)}.`,
        ),
      );
      publishNotes.push(
        `Commit ${planRelPath} (without gameServer.migration) and open a pull request into "${branch}".`,
      );
    }
  }

  const next = [
    `Migration ${recorded.id} is finished: the old ${runtimeLabel(fromRuntime)} data and move backup were deleted, and "${app}" runs on ${runtimeLabel(toRuntime)}.`,
    ...publishNotes,
  ];
  deps.reporter.success(
    deps.redactor.redact(stripSensitiveAddress(next.join("\n"), resolvedAddress)),
  );

  return {
    outcome: "finished",
    done: true,
    migrationId: recorded.id,
    plans: [entry],
    deletedFolders,
    ...(proposal !== undefined ? { proposal } : {}),
    next,
  };
}

// ---------------------------------------------------------------------------------------------
// 2. `--abort` (`abortGameMigration`, FR-9261)

/**
 * Runs `opscrew game migrate --abort`:
 * - With no move recorded (and no active server migration), says so plainly and changes nothing.
 * - Before the hold (Native -> Docker waiting for its PR): removes only `.move.waiting` through a
 *   hash-approved non-destructive plan, restores `opscrew/plan.yaml` back to `from`, marks server
 *   state `aborted`, and names the open pull request for the owner to close (never deletes source!).
 * - After the hold / seed / cut-over (or resuming an interrupted rollback): checks FIRST whether
 *   the destination's world changed since the seed against `manifest.json` and reports that plainly
 *   before asking approval; applies the hash-approved non-destructive `release` plan; verifies the
 *   source runs again; restores `opscrew/plan.yaml` back to `from`; marks server state `aborted`;
 *   opens a PR putting back the source's deploy files if the deploy branch holds the destination's;
 *   and names the destination's leftover copy and `--discard`.
 */
export async function abortGameMigration(
  deps: PhaseDeps,
  options: AbortGameMigrationOptions = {},
): Promise<AbortGameMigrationResult> {
  const destination = await readDestinationPlan(deps.paths.files.plan);
  const recorded = gameServerMigrationOf(destination);
  const app = destination.app.name;
  const environment = destination.environment?.name ?? "prod";

  // 1. No move recorded in `opscrew/plan.yaml`: check server (if reachable) for any active move.
  if (recorded === undefined) {
    let activeState: GameMigrateState | undefined;
    let discardableState: GameMigrateState | undefined;
    const remote =
      options.remote ??
      (await deployShell(deps, destination, {
        ...(options.services?.remote !== undefined ? { remote: options.services.remote } : {}),
      }).catch(() => undefined));
    if (remote !== undefined) {
      const privilege: HostPrivilege =
        options.privilege ?? (isCloudTarget(destination.target) ? "docker" : "root");
      const host: GameMigrationEndHostApi = {
        ...defaultGameMigrationEndHost(appDir(destination), privilege, options.rootImage),
        ...options.services?.host,
      };
      const states = (await host.listStates?.(remote, app).catch(() => [])) ?? [];
      activeState = states.find((s) => s.status === "in-progress" || s.status === "cut-over");
      discardableState = states.find((s) => s.status === "aborted" || s.status === "rolled-back");
    }

    if (activeState === undefined) {
      const next = [
        `No game runtime migration is in progress for "${app}". Nothing was changed.`,
        ...(discardableState !== undefined
          ? [
              `An earlier ${discardableState.status} migration attempt (${discardableState.id}) still has a copy at ${discardableState.toRoot}; run \`${DISCARD_COMMAND}\` to remove it.`,
            ]
          : []),
      ];
      deps.reporter.info(deps.redactor.redact(next.join("\n")));
      return {
        outcome: "no-migration",
        done: true,
        plans: [],
        next,
      };
    }

    throw refused(
      `No migration is recorded in opscrew/plan.yaml, but the server still shows an active migration (${activeState.id}, status "${activeState.status}").`,
      `Inspect ${gameMigrateStatePath(app, activeState.id)} on the server or restore opscrew/plan.yaml from the computer that started the migration before running \`${ABORT_COMMAND}\`.`,
    );
  }

  const branch =
    options.branch ?? workflowBranch(destination, options.defaultBranch ?? destination.cicd.branch);
  const { source } = await reconstructSourcePlan(deps, destination, options, branch, {
    requireWorkers: true,
    command: ABORT_COMMAND,
  });
  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const dockerPlan = fromRuntime === "docker" ? source : destination;
  const nativePlan = fromRuntime === "linuxgsm" ? source : destination;
  const serverScript = linuxGsmOf(nativePlan)?.serverScript;
  if (serverScript === undefined) {
    throw refused(
      "The native LinuxGSM side has no `gameServer.linuxgsm.serverScript` configured.",
      `Check opscrew/plan.yaml and try \`${ABORT_COMMAND}\` again.`,
    );
  }

  const { remote, host } = await resolveRemoteAndHost(
    deps,
    destination,
    dockerPlan,
    options,
    ABORT_COMMAND,
  );

  // Check concurrent lock BEFORE anything else.
  if ((await host.isLockHeld?.(remote, app, recorded.id)) === true) {
    throw refused(
      `Another game migration run for "${app}" (${recorded.id}) is already in progress on the server.`,
      `Wait for the running migration to finish, then run \`${ABORT_COMMAND}\` again.`,
    );
  }

  const serverState = await host.readState(remote, app, recorded.id);
  if (serverState?.status === "purging") {
    throw refused(
      `Migration ${recorded.id} is already purging the old runtime's data and can no longer be aborted.`,
      `Complete the finish with \`${FINISH_COMMAND}\`.`,
    );
  }
  if (serverState?.status === "finished") {
    throw refused(
      `Migration ${recorded.id} already finished and removed the old runtime's data, so it cannot be aborted.`,
      `Remove the stale gameServer.migration field if needed, or start a new migration back to ${runtimeLabel(fromRuntime)}.`,
    );
  }

  const outputsOptions =
    options.services?.engine !== undefined ? { engine: options.services.engine } : undefined;
  const resolvedAddress =
    options.hostAddress ??
    (await resolveMigrationServerAddress(deps, source, outputsOptions))?.ipv4;

  const dockerDataDir = gameServerAgentOf(dockerPlan)?.dataDir ?? "data";
  const dockerRoot = gameMigrateDockerRoot(app, dockerDataDir);
  const nativeRoot = gameMigrateNativeRoot(app);
  const fromRoot = fromRuntime === "docker" ? dockerRoot : nativeRoot;
  const toRoot = toRuntime === "docker" ? dockerRoot : nativeRoot;
  const dockerServices = dockerServicesMountingGameData(dockerPlan);
  const publicPorts = publicPortsParam(destination);
  const backupDir = gameMigrateDir(app, recorded.id);
  const savedParams = await readSavedMigrationParams(deps, recorded.id);

  const renderFiles =
    options.services?.renderDeployFiles ??
    ((plan: DeployPlan) =>
      defaultRenderDeployFiles(deps, plan, options.owner ?? "", options.repo ?? ""));

  // ---------------------------------------------------------------------------
  // Case A: Before the hold (Native -> Docker waiting for PR merge; source never held!)
  const beforeHold =
    toRuntime === "docker" &&
    recorded.step === "started" &&
    serverState?.status !== "cut-over" &&
    !hasPhaseStarted(serverState, "hold") &&
    !hasPhaseStarted(serverState, "backup") &&
    !hasPhaseStarted(serverState, "seed-docker");

  if (beforeHold) {
    // Never read live `.env` on before-hold so a stale digest from an earlier deployment never
    // enters the before-hold release step (which only removes `.move.waiting`).
    const recordedDigest = extractDigestFromState(serverState) ?? savedParams.dockerImageDigest;
    const releaseDigest =
      recordedDigest !== undefined && SHA256_DIGEST_RE.test(recordedDigest)
        ? recordedDigest
        : NO_IMAGE_YET_DIGEST;

    const releaseStep: HostStep = {
      id: "game-migrate",
      scope: "app",
      state: "change",
      title: `Remove move marker (.move.waiting) for "${app}" (${recorded.id}); source never stopped`,
      params: buildGameMigrationStepParams({
        app,
        environment,
        id: recorded.id,
        phase: "release",
        fromRuntime,
        toRuntime,
        fromRoot,
        toRoot,
        serverScript,
        dockerImageDigest: releaseDigest,
        dockerServices,
        carried: savedParams.carried ?? "serverfiles",
        publicPorts,
      }),
    };
    const releasePlan: HostPlan = {
      schemaVersion: 1,
      purpose: "setup",
      app,
      findings: [],
      steps: [releaseStep],
    };
    const entry = makePlanEntry(
      "abort",
      `Abort migration ${recorded.id} for "${app}" before hold (removes .move.waiting only)`,
      releasePlan,
    );
    const introLines = [
      `Migration ${recorded.id} has not stopped ${runtimeLabel(fromRuntime)} yet. Aborting only removes the .move.waiting marker; the running game and its files are untouched.`,
    ];
    await saveAndShowEndPlan(deps, entry, introLines, ABORT_COMMAND, resolvedAddress);

    if (options.planOnly === true) {
      return {
        outcome: "plan-only",
        done: true,
        migrationId: recorded.id,
        plans: [entry],
        beforeHold: true,
        next: [approveCommandHint(ABORT_COMMAND, entry.hash)],
      };
    }

    await approveEndPlan({
      deps,
      entry,
      command: ABORT_COMMAND,
      app,
      allowDestroy: false,
      approveHashes: options.approveHashes,
      introLines,
      hostAddress: resolvedAddress,
    });

    await applyApprovedEndPlan({
      deps,
      host,
      remote,
      entry,
      command: ABORT_COMMAND,
      allowDestroy: false,
    });

    // Mark server state `aborted`.
    const afterState = await host.readState(remote, app, recorded.id).catch(() => serverState);
    await host.writeState(
      remote,
      app,
      recorded.id,
      GameMigrateStateSchema.parse({
        schemaVersion: 1,
        id: recorded.id,
        app,
        environment,
        fromRuntime,
        toRuntime,
        fromRoot,
        toRoot,
        status: "aborted",
        events: [
          ...(afterState?.events ?? serverState?.events ?? []),
          {
            phase: "release",
            at: deps.clock.now().toISOString(),
            outcome: "ok",
            detail: "aborted before hold; removed move marker",
          },
        ],
        ...(afterState?.sizes !== undefined ? { sizes: afterState.sizes } : {}),
        ...(afterState?.archiveSha256 !== undefined
          ? { archiveSha256: afterState.archiveSha256 }
          : {}),
        ...(afterState?.baseline !== undefined ? { baseline: afterState.baseline } : {}),
      }),
    );

    // Restore `opscrew/plan.yaml` back to `from`, removing `gameServer.migration`.
    await recordUsedMigrationId(deps.paths, recorded.id);
    const restoredPlan = restoreSourcePlan(source, destination);
    await writePlan(deps, deps.paths.files.plan, restoredPlan);

    // If the deploy branch already holds destination's files (PR was merged before cutover),
    // propose putting source's deploy files back; otherwise name the open PR for the owner to close.
    const branchSnapshot = await fetchBranchSnapshot(deps, branch, options.services);
    let proposal: DeployFilesProposal | undefined;
    let openPr: OpenPullRequestInfo | undefined;
    const prLines: string[] = [];

    if (branchSnapshot !== undefined) {
      const sourceFiles = await renderFiles(restoredPlan);
      const sourceDiffs = await differingDeployFilePaths(deps, sourceFiles, branchSnapshot);
      if (sourceDiffs.length > 0) {
        try {
          proposal = await proposeFilesOrPublishFinal({
            deps,
            options,
            plan: restoredPlan,
            files: sourceFiles,
            branch,
            includePlanFile: false,
            snapshot: branchSnapshot,
          });
          if (proposal.kind === "proposed") {
            prLines.push(
              `${proposal.merge} to restore the ${runtimeLabel(fromRuntime)} deploy files on "${branch}".`,
            );
          } else if (proposal.kind === "waiting") {
            prLines.push(
              `The abort completed on the server, but restoring the deploy files is waiting: ${proposal.why.join(" ")}`,
            );
          }
        } catch (error) {
          deps.reporter.warn(
            deps.redactor.redact(
              `The abort completed on the server, but OpsCrew could not open the pull request restoring ${runtimeLabel(fromRuntime)} deploy files: ${reasonOf(error)}.`,
            ),
          );
          prLines.push(
            `Commit the restored ${runtimeLabel(fromRuntime)} deploy files and merge them into "${branch}".`,
          );
        }
      } else {
        openPr = await resolveOpenPullRequest(options, branch);
        const prName = formatOpenPrName(openPr, branch);
        prLines.push(
          `Close ${prName} on GitHub so the ${runtimeLabel(toRuntime)} deploy files are not merged.`,
        );
      }
    } else {
      openPr = await resolveOpenPullRequest(options, branch);
      const prName = formatOpenPrName(openPr, branch);
      prLines.push(
        `Close ${prName} on GitHub so the ${runtimeLabel(toRuntime)} deploy files are not merged.`,
      );
    }

    const next = [
      `Migration ${recorded.id} was aborted before hold: the move marker was removed, ${runtimeLabel(fromRuntime)} was never stopped, and opscrew/plan.yaml is back on ${runtimeLabel(fromRuntime)}.`,
      ...prLines,
    ];
    deps.reporter.success(
      deps.redactor.redact(stripSensitiveAddress(next.join("\n"), resolvedAddress)),
    );

    return {
      outcome: "aborted",
      done: true,
      migrationId: recorded.id,
      plans: [entry],
      beforeHold: true,
      ...(openPr !== undefined ? { openPr } : {}),
      ...(proposal !== undefined ? { proposal } : {}),
      next,
    };
  }

  // ---------------------------------------------------------------------------
  // Case B: After hold / seed / cut-over (or resuming an interrupted rollback!)
  const dockerImageDigest =
    extractDigestFromState(serverState) ??
    savedParams.dockerImageDigest ??
    (await host.readDeployedImageDigest?.(remote, app));
  if (dockerImageDigest === undefined || !SHA256_DIGEST_RE.test(dockerImageDigest)) {
    throw refused(
      `OpsCrew could not recover the verified Docker image digest for migration ${recorded.id}, so it cannot build the release plan safely.`,
      `Check ${gameMigrateStatePath(app, recorded.id)} and /srv/apps/${app}/.env on the server, then run \`${ABORT_COMMAND}\` again.`,
    );
  }

  // B1. Check FIRST whether destination's world changed since the seed (FR-9261) BEFORE approval!
  const wasSeeded =
    recorded.step === "cut-over" ||
    hasPhaseStarted(serverState, "seed-docker") ||
    serverState?.archiveSha256 !== undefined ||
    (toRuntime === "linuxgsm" && hasCompletedPhase(serverState, "backup"));
  let destinationChanged: DestinationWorldChangeCheck | undefined;
  const worldChangeLines: string[] = [];

  if (wasSeeded && host.checkDestinationChangedSinceSeed !== undefined) {
    destinationChanged = await host.checkDestinationChangedSinceSeed(remote, {
      app,
      id: recorded.id,
      fromRuntime,
      toRuntime,
      toRoot,
    });
    if (destinationChanged.status === "changed") {
      const msg = `Warning: the destination's world changed since the seed (${destinationChanged.summary}). Aborting returns to the pre-move ${runtimeLabel(fromRuntime)} world; progress on ${runtimeLabel(toRuntime)} stays in ${toRoot} and is not merged back.`;
      worldChangeLines.push(msg);
      deps.reporter.warn(deps.redactor.redact(msg));
    } else if (destinationChanged.status === "unchanged") {
      const msg = `Destination world check: no changes were detected in ${toRoot} compared to manifest.json since the seed.`;
      worldChangeLines.push(msg);
      deps.reporter.info(deps.redactor.redact(msg));
    } else {
      const msg = `Destination world check: could not compare ${toRoot} against manifest.json (${destinationChanged.reason}).`;
      worldChangeLines.push(msg);
      deps.reporter.warn(deps.redactor.redact(msg));
    }
  }

  // B1b. For Docker source (older attempts without source-compose.yaml): verify BEFORE asking for
  //      approval or stopping the native destination that either compose.yaml or
  //      source-compose.yaml defines the Docker source services (re-review finding 5).
  if (fromRuntime === "docker" && host.checkDockerReleaseCompose !== undefined) {
    const composeCheck = await host.checkDockerReleaseCompose(remote, {
      app,
      id: recorded.id,
      dockerServices,
    });
    if (!composeCheck.ok) {
      throw refused(
        `Refusing to abort and stop ${linuxGsmUnitName(app)}: ${composeCheck.reason ?? `compose.yaml no longer defines Docker source services (${dockerServices.join(", ")}) and no saved copy exists`}. Nothing on the server was changed.`,
        `Restore opscrew/runtime/compose.yaml from git onto the server (or merge the Docker compose file), then run \`${ABORT_COMMAND}\` again.`,
      );
    }
  }

  // B2. Inspect server & build non-destructive `release` host plan (`allowDestroy: false`).
  const inspectParams = buildGameMigrationStepParams({
    app,
    environment,
    id: recorded.id,
    phase: "inspect",
    fromRuntime,
    toRuntime,
    fromRoot,
    toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices,
    carried: savedParams.carried ?? "serverfiles",
    publicPorts,
  });
  const inspected = await host.inspect(remote, inspectParams);
  const carried =
    savedParams.carried ?? carriedParamFromInspect(inspected, fromRuntime, toRuntime, serverScript);
  const linuxGsmFacts =
    toRuntime === "linuxgsm" ? await host.readLinuxGsm?.(remote, app, serverScript) : undefined;
  const currentBoundsSha256 = await host.readGameAgentBoundsSha256?.(remote, app);

  const builtRelease = buildRollbackHostPlan({
    source,
    destination,
    baseParams: {
      app,
      environment,
      id: recorded.id,
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      serverScript,
      dockerImageDigest,
      dockerServices,
      carried,
      publicPorts,
    },
    forPreApproval: false,
    serverState,
    linuxGsmFacts,
    currentBoundsSha256,
  });
  const entry = makePlanEntry(
    "abort",
    `Abort migration ${recorded.id} for "${app}" and restore ${runtimeLabel(fromRuntime)} (deletes nothing)`,
    builtRelease.plan,
  );

  const introLines = [
    ...worldChangeLines,
    `Aborting stops ${runtimeLabel(toRuntime)}, verifies its public ports are free, and starts ${runtimeLabel(fromRuntime)} again. Nothing is deleted; the destination's copy stays at ${toRoot}.`,
  ];
  await saveAndShowEndPlan(deps, entry, introLines, ABORT_COMMAND, resolvedAddress);

  if (options.planOnly === true) {
    return {
      outcome: "plan-only",
      done: true,
      migrationId: recorded.id,
      plans: [entry],
      beforeHold: false,
      ...(destinationChanged !== undefined ? { destinationChanged } : {}),
      destinationCopyPath: toRoot,
      backupDir,
      next: [approveCommandHint(ABORT_COMMAND, entry.hash)],
    };
  }

  // B3. Approve non-destructive release plan by hash (`allowDestroy: false`).
  await approveEndPlan({
    deps,
    entry,
    command: ABORT_COMMAND,
    app,
    allowDestroy: false,
    approveHashes: options.approveHashes,
    introLines,
    hostAddress: resolvedAddress,
  });

  // Record `release:started` before applying so any connection drop resumes cleanly first.
  if (serverState !== undefined && !isInterruptedRollbackState(serverState, true)) {
    await host.writeState(
      remote,
      app,
      recorded.id,
      GameMigrateStateSchema.parse({
        ...serverState,
        status: "in-progress",
        events: [
          ...serverState.events,
          {
            phase: "release",
            at: deps.clock.now().toISOString(),
            outcome: "started",
            detail: `abort release started digest=${dockerImageDigest}`,
          },
        ],
      }),
    );
  }

  // B4. Apply `release` plan (`allowDestroy: false`) and verify source runs again!
  await applyApprovedEndPlan({
    deps,
    host,
    remote,
    entry,
    command: ABORT_COMMAND,
    allowDestroy: false,
  });

  const sourceVerified = await verifySourceRunning({
    source,
    baseline: serverState?.baseline,
    hostAddress: resolvedAddress,
    inspect: () => host.inspect(remote, inspectParams),
    services: options.services,
  });
  if (!sourceVerified) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Abort stopped ${runtimeLabel(toRuntime)} and restarted ${runtimeLabel(fromRuntime)}, but the source game did not answer verification in time. Nothing was deleted.`,
      {
        hint: `Check ${runtimeLabel(fromRuntime)} on the server, then run \`${ABORT_COMMAND}\` again.`,
      },
    );
  }

  // B5. Mark server state `aborted` and restore `opscrew/plan.yaml` back to `from` (removing `migration`).
  const afterState = await host.readState(remote, app, recorded.id).catch(() => serverState);
  await host.writeState(
    remote,
    app,
    recorded.id,
    GameMigrateStateSchema.parse({
      schemaVersion: 1,
      id: recorded.id,
      app,
      environment,
      fromRuntime,
      toRuntime,
      fromRoot,
      toRoot,
      status: "aborted",
      events: [
        ...(afterState?.events ?? serverState?.events ?? []),
        {
          phase: "release",
          at: deps.clock.now().toISOString(),
          outcome: "ok",
          detail: "aborted migration and restored source runtime",
        },
      ],
      ...(afterState?.sizes !== undefined ? { sizes: afterState.sizes } : {}),
      ...(afterState?.archiveSha256 !== undefined
        ? { archiveSha256: afterState.archiveSha256 }
        : {}),
      ...(afterState?.baseline !== undefined ? { baseline: afterState.baseline } : {}),
    }),
  );

  await recordUsedMigrationId(deps.paths, recorded.id);
  const restoredPlan = restoreSourcePlan(source, destination);
  await writePlan(deps, deps.paths.files.plan, restoredPlan);

  // B6. Open a PR putting back the source's deploy files if the deploy branch currently holds the
  //     destination's; otherwise name any still-open destination PR so the owner knows to close it.
  const branchSnapshot = await fetchBranchSnapshot(deps, branch, options.services);
  let proposal: DeployFilesProposal | undefined;
  let openPr: OpenPullRequestInfo | undefined;
  const restorePrLines: string[] = [];

  if (branchSnapshot !== undefined) {
    const sourceFiles = await renderFiles(restoredPlan);
    const sourceDiffs = await differingDeployFilePaths(deps, sourceFiles, branchSnapshot);
    if (sourceDiffs.length > 0) {
      try {
        proposal = await proposeFilesOrPublishFinal({
          deps,
          options,
          plan: restoredPlan,
          files: sourceFiles,
          branch,
          includePlanFile: false,
          snapshot: branchSnapshot,
        });
        if (proposal.kind === "proposed") {
          restorePrLines.push(
            `${proposal.merge} to restore the ${runtimeLabel(fromRuntime)} deploy files on "${branch}".`,
          );
        } else if (proposal.kind === "waiting") {
          restorePrLines.push(
            `The abort completed on the server, but restoring the deploy files is waiting: ${proposal.why.join(" ")}`,
          );
        }
      } catch (error) {
        deps.reporter.warn(
          deps.redactor.redact(
            `The abort completed on the server, but OpsCrew could not open the pull request restoring ${runtimeLabel(fromRuntime)} deploy files: ${reasonOf(error)}.`,
          ),
        );
        restorePrLines.push(
          `Commit the restored ${runtimeLabel(fromRuntime)} deploy files and merge them into "${branch}".`,
        );
      }
    } else {
      openPr = await resolveOpenPullRequest(options, branch);
      if (openPr !== undefined) {
        restorePrLines.push(
          `Close ${formatOpenPrName(openPr, branch)} on GitHub so the ${runtimeLabel(toRuntime)} deploy files are not merged.`,
        );
      }
    }
  } else {
    openPr = await resolveOpenPullRequest(options, branch);
    if (openPr !== undefined) {
      restorePrLines.push(
        `Close ${formatOpenPrName(openPr, branch)} on GitHub so the ${runtimeLabel(toRuntime)} deploy files are not merged.`,
      );
    }
  }

  // B7. Name the destination's leftover copy and `--discard`!
  const next = [
    `Migration ${recorded.id} was aborted: ${runtimeLabel(fromRuntime)} is running again, opscrew/plan.yaml is back on ${runtimeLabel(fromRuntime)}, and nothing was deleted.`,
    ...restorePrLines,
    `The destination's leftover copy stays at ${toRoot} and the migration backup stays at ${backupDir}.`,
    `Run \`${DISCARD_COMMAND}\` when you are ready to delete that leftover copy and backup.`,
  ];
  deps.reporter.success(
    deps.redactor.redact(stripSensitiveAddress(next.join("\n"), resolvedAddress)),
  );

  return {
    outcome: "aborted",
    done: true,
    migrationId: recorded.id,
    plans: [entry],
    beforeHold: false,
    ...(destinationChanged !== undefined ? { destinationChanged } : {}),
    destinationCopyPath: toRoot,
    backupDir,
    sourceVerified: true,
    ...(openPr !== undefined ? { openPr } : {}),
    ...(proposal !== undefined ? { proposal } : {}),
    next,
  };
}

// ---------------------------------------------------------------------------------------------
// 3. `--discard` (`discardGameMigration`, FR-9262, SC-9209)

function sortStatesNewestFirst(states: readonly GameMigrateState[]): GameMigrateState[] {
  const lastAt = (s: GameMigrateState): string => s.events[s.events.length - 1]?.at ?? "";
  return [...states].sort((a, b) => {
    const byTime = lastAt(b).localeCompare(lastAt(a));
    return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
  });
}

/**
 * Runs `opscrew game migrate --discard`:
 * 1. Resumes any interrupted rollback (`release:started`) first with zero deletions.
 * 2. Works ONLY on an `aborted` or `rolled-back` attempt (refuses `in-progress`, `cut-over`,
 *    `purging`, `finished`, or missing attempt with zero deletions).
 * 3. Refuses if the destination is still running.
 * 4. Lists the exact folders to delete with sizes (`/srv/opscrew/game-migrations/<app>/<id>` +
 *    that attempt's destination copy — NEVER the live source).
 * 5. Enforces Constitution I (`allowDestroy: true`, typed app name / `--confirm <app>`, and
 *    hash-bound `--approve <hash>`).
 * 6. Uses `planGameMigrateDiscard` (passing inspected `currentLinuxGsm` for native destinations).
 */
export async function discardGameMigration(
  deps: PhaseDeps,
  options: DiscardGameMigrationOptions = {},
): Promise<DiscardGameMigrationResult> {
  const plan = await readDestinationPlan(deps.paths.files.plan);
  const recorded = gameServerMigrationOf(plan);
  const app = plan.app.name;
  const environment = plan.environment?.name ?? "prod";
  const branch = options.branch ?? workflowBranch(plan, options.defaultBranch ?? plan.cicd.branch);

  const { remote, host } = await resolveRemoteAndHost(deps, plan, plan, options, DISCARD_COMMAND);

  // Gather server states (from `listStates` plus `recorded.id` if recorded).
  const stateMap = new Map<string, GameMigrateState>();
  for (const s of (await host.listStates?.(remote, app)) ?? []) {
    stateMap.set(s.id, s);
  }
  if (recorded !== undefined) {
    if ((await host.isLockHeld?.(remote, app, recorded.id)) === true) {
      throw refused(
        `Another game migration run for "${app}" (${recorded.id}) is already in progress on the server.`,
        `Wait for the running migration to finish, then run \`${DISCARD_COMMAND}\` again.`,
      );
    }
    const recState = await host.readState(remote, app, recorded.id);
    if (recState !== undefined) stateMap.set(recState.id, recState);
  }

  const allStates = sortStatesNewestFirst([...stateMap.values()]);
  const outputsOptions =
    options.services?.engine !== undefined ? { engine: options.services.engine } : undefined;
  const resolvedAddress =
    options.hostAddress ?? (await resolveMigrationServerAddress(deps, plan, outputsOptions))?.ipv4;

  // 1. Interrupted rollback (`release:started`) resumes FIRST before `--discard` deletes anything!
  const interrupted = allStates.find((s) => isInterruptedRollbackState(s, recorded?.id === s.id));
  if (interrupted !== undefined) {
    if ((await host.isLockHeld?.(remote, app, interrupted.id)) === true) {
      throw refused(
        `Another game migration run for "${app}" (${interrupted.id}) is already in progress on the server.`,
        `Wait for the running migration to finish, then run \`${DISCARD_COMMAND}\` again.`,
      );
    }
    if (recorded === undefined || recorded.id !== interrupted.id) {
      throw refused(
        `An interrupted rollback is pending on the server for migration ${interrupted.id} (release:started), but opscrew/plan.yaml does not record that migration.`,
        `Run \`${MIGRATE_COMMAND}\` on the computer that started ${interrupted.id} (or restore its opscrew/plan.yaml) to finish rolling back first before running \`${DISCARD_COMMAND}\`.`,
      );
    }
    const { source } = await reconstructSourcePlan(deps, plan, options, branch, {
      requireWorkers: true,
      command: DISCARD_COMMAND,
    });
    const saved = await readSavedMigrationParams(deps, interrupted.id);
    const serverScript =
      options.serverScript ??
      linuxGsmOf(plan)?.serverScript ??
      linuxGsmOf(source)?.serverScript ??
      saved.serverScript ??
      (await resolveServerScriptForDiscard(host, remote, saved.dockerImageDigest));
    if (serverScript === undefined) {
      throw refused(
        `An interrupted rollback is pending for ${interrupted.id}, but OpsCrew could not determine its LinuxGSM serverScript.`,
        `Run \`${MIGRATE_COMMAND}\` to finish rolling back first.`,
      );
    }
    const dockerServices =
      options.dockerServices ?? saved.dockerServices ?? dockerServicesMountingGameData(plan);
    const resumed = await resumeInterruptedRollbackFirst({
      deps,
      options,
      command: DISCARD_COMMAND,
      source,
      destination: plan,
      serverState: interrupted,
      host,
      remote,
      hostAddress: resolvedAddress,
      serverScript,
      dockerServices,
      restorePlanFile: true,
    });
    return {
      outcome: resumed.outcome,
      done: false,
      migrationId: interrupted.id,
      plans: resumed.plans,
      deletedFolders: [],
      next: resumed.next,
    };
  }

  // 2. Select target attempt — MUST be `aborted` or `rolled-back`!
  let target: GameMigrateState | undefined;
  if (options.migrationId !== undefined) {
    target = stateMap.get(options.migrationId);
    if (target === undefined) {
      throw refused(
        `Migration attempt "${options.migrationId}" was not found on the server for "${app}".`,
        `Check \`opscrew status\` to see which aborted or rolled-back attempts exist on the server.`,
      );
    }
    if (target.status !== "aborted" && target.status !== "rolled-back") {
      throw refused(
        `Refusing to discard migration ${target.id}: its status is "${target.status}". \`${DISCARD_COMMAND}\` works only on an aborted or rolled-back attempt.`,
        target.status === "purging"
          ? `Complete the finish with \`${FINISH_COMMAND}\`.`
          : `Run \`${ABORT_COMMAND}\` first to stop the destination and restore the source, then run \`${DISCARD_COMMAND}\`.`,
      );
    }
  } else {
    if (recorded !== undefined) {
      const recState = stateMap.get(recorded.id);
      if (
        recState === undefined ||
        (recState.status !== "aborted" && recState.status !== "rolled-back")
      ) {
        throw refused(
          `Migration ${recorded.id} is still active (plan step: "${recorded.step}", server status: "${recState?.status ?? "missing"}"). \`${DISCARD_COMMAND}\` works only on an aborted or rolled-back attempt.`,
          `Run \`${ABORT_COMMAND}\` first to restore the source, then run \`${DISCARD_COMMAND}\`.`,
        );
      }
      target = recState;
    } else {
      const discardable = allStates.find(
        (s) => s.status === "aborted" || s.status === "rolled-back",
      );
      if (discardable === undefined) {
        const active = allStates.find(
          (s) => s.status === "in-progress" || s.status === "cut-over" || s.status === "purging",
        );
        if (active !== undefined) {
          throw refused(
            `Refusing to discard migration ${active.id}: its status is "${active.status}". \`${DISCARD_COMMAND}\` works only on an aborted or rolled-back attempt.`,
            active.status === "purging"
              ? `Complete the finish with \`${FINISH_COMMAND}\`.`
              : `Run \`${ABORT_COMMAND}\` first to restore the source, then run \`${DISCARD_COMMAND}\`.`,
          );
        }
        throw refused(
          `No aborted or rolled-back game migration attempt was found on the server for "${app}".`,
          `There is no leftover migration copy to discard.`,
        );
      }
      target = discardable;
    }
  }

  // Check concurrent lock on the selected attempt.
  if ((await host.isLockHeld?.(remote, app, target.id)) === true) {
    throw refused(
      `Another game migration run for "${app}" (${target.id}) is already in progress on the server.`,
      `Wait for the running migration to finish, then run \`${DISCARD_COMMAND}\` again.`,
    );
  }

  // Live-data protection invariants: NEVER delete the live source, the current plan's live root,
  // or any folder referenced by an active, finished, or newer migration attempt!
  if (target.toRoot === target.fromRoot) {
    throw new OpsCrewError(
      "INTERNAL",
      `Refusing to discard migration ${target.id}: destination root equals source root (${target.fromRoot}).`,
    );
  }
  const liveRuntime = gameServerRuntimeOf(plan);
  const liveRoot =
    liveRuntime === "docker"
      ? gameMigrateDockerRoot(app, gameServerAgentOf(plan)?.dataDir ?? "data")
      : gameMigrateNativeRoot(app);
  if (liveRuntime === target.toRuntime || target.toRoot === liveRoot) {
    throw refused(
      `Refusing to discard ${target.toRoot}: the current opscrew/plan.yaml runs ${runtimeLabel(liveRuntime)} at ${liveRoot}, which matches attempt ${target.id}'s destination.`,
      "Keep the live runtime's data intact; only discard an attempt whose destination is not the currently active runtime.",
    );
  }
  const targetIndex = allStates.findIndex((s) => s.id === target.id);
  for (let i = 0; i < allStates.length; i++) {
    const other = allStates[i];
    if (other === undefined || other.id === target.id) continue;
    const sharesTargetRoot = other.fromRoot === target.toRoot || other.toRoot === target.toRoot;
    if (!sharesTargetRoot) continue;
    if (
      other.status === "in-progress" ||
      other.status === "cut-over" ||
      other.status === "purging" ||
      other.status === "finished"
    ) {
      throw refused(
        `Refusing to discard ${target.toRoot}: migration attempt ${other.id} (status "${other.status}") also references that folder.`,
        `Resolve migration ${other.id} before discarding older attempts.`,
      );
    }
    if (targetIndex >= 0 && i < targetIndex) {
      throw refused(
        `Refusing to discard ${target.toRoot}: a newer migration attempt (${other.id}, status "${other.status}") also references that folder.`,
        `Discard the newer attempt (${other.id}) instead, or inspect the server before removing ${target.toRoot}.`,
      );
    }
  }

  const savedParams = await readSavedMigrationParams(deps, target.id);
  const deployedDigest =
    extractDigestFromState(target) ??
    savedParams.dockerImageDigest ??
    (await host.readDeployedImageDigest?.(remote, app));
  const beforeHoldAborted =
    target.toRuntime === "docker" &&
    !hasPhaseStarted(target, "hold") &&
    !hasPhaseStarted(target, "seed-docker");
  const dockerImageDigest =
    deployedDigest !== undefined && SHA256_DIGEST_RE.test(deployedDigest)
      ? deployedDigest
      : beforeHoldAborted
        ? NO_IMAGE_YET_DIGEST
        : undefined;
  if (dockerImageDigest === undefined) {
    throw refused(
      `OpsCrew could not determine the Docker image digest for migration attempt ${target.id}.`,
      `Check ${gameMigrateStatePath(app, target.id)} and /srv/apps/${app}/.env on the server, then run \`${DISCARD_COMMAND}\` again.`,
    );
  }

  const serverScript =
    options.serverScript ??
    linuxGsmOf(plan)?.serverScript ??
    recorded?.from.linuxgsm?.serverScript ??
    savedParams.serverScript ??
    (await resolveServerScriptForDiscard(host, remote, dockerImageDigest));
  if (serverScript === undefined) {
    throw refused(
      `OpsCrew could not determine the LinuxGSM serverScript for migration attempt ${target.id}.`,
      `Inspect the server or pass the game script, then run \`${DISCARD_COMMAND}\` again.`,
    );
  }

  const dockerServices =
    options.dockerServices ?? savedParams.dockerServices ?? dockerServicesMountingGameData(plan);
  if (target.toRuntime === "docker" && dockerServices.length === 0) {
    throw refused(
      `Refusing to discard ${target.toRoot}: no Docker destination services were identified to confirm stopped.`,
      `Check opscrew/plan.yaml or saved host plans so the Docker services are known, then run \`${DISCARD_COMMAND}\` again.`,
    );
  }
  const publicPorts = publicPortsParam(plan);

  // 3. Inspect server and verify destination is NOT running BEFORE approval!
  const inspectParams = buildGameMigrationStepParams({
    app,
    environment,
    id: target.id,
    phase: "inspect",
    fromRuntime: target.fromRuntime,
    toRuntime: target.toRuntime,
    fromRoot: target.fromRoot,
    toRoot: target.toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices,
    carried: savedParams.carried ?? "serverfiles",
    publicPorts,
  });
  const inspected = await host.inspect(remote, inspectParams);

  let currentLinuxGsm: LinuxGsmFacts | undefined;
  if (target.toRuntime === "linuxgsm") {
    currentLinuxGsm = await host.readLinuxGsm?.(remote, app, serverScript);
    if (currentLinuxGsm === undefined) {
      throw refused(
        `OpsCrew could not inspect the native LinuxGSM destination for "${app}" before building the discard plan.`,
        `Check SSH access to the server and run \`${DISCARD_COMMAND}\` again.`,
      );
    }
    if (
      inspected.unit?.activeState === "active" ||
      (inspected.unit?.gameProcesses ?? 0) > 0 ||
      currentLinuxGsm.unitActive
    ) {
      throw refused(
        `Refusing to discard ${target.toRoot}: native destination ${linuxGsmUnitName(app)} is still running.`,
        `Stop the native destination (or run \`${ABORT_COMMAND}\` to release it) before running \`${DISCARD_COMMAND}\`.`,
      );
    }
  } else {
    const runningDest = dockerServices.filter((svc) =>
      inspected.containers.some((c) => c.service === svc && c.state === "running"),
    );
    if (runningDest.length > 0) {
      throw refused(
        `Refusing to discard ${target.toRoot}: Docker destination service(s) (${runningDest.join(", ")}) are still running.`,
        `Stop those Docker services (or run \`${ABORT_COMMAND}\` to release them) before running \`${DISCARD_COMMAND}\`.`,
      );
    }
  }

  // 4. Measure EXACT folders to delete (destination copy + attempt folder — NEVER live source!).
  const moveDir = gameMigrateDir(app, target.id);
  const folderSpecs: Array<{ path: string; label: string }> = [
    {
      path: target.toRoot,
      label: `Leftover ${runtimeLabel(target.toRuntime)} destination copy (${target.id})`,
    },
    {
      path: moveDir,
      label: `Migration attempt backup and state folder (${target.id})`,
    },
  ];
  for (const f of folderSpecs) {
    if (f.path === target.fromRoot) {
      throw new OpsCrewError(
        "INTERNAL",
        `Refusing to include live source folder ${target.fromRoot} in discard deletion list.`,
      );
    }
  }
  const deletedFolders = await measureDeletionFolders(host, remote, folderSpecs, DISCARD_COMMAND);

  // 5. Build deterministic destructive discard host plan via `planGameMigrateDiscard`.
  const discardParams: GameMigrateStepParams = {
    app,
    environment,
    id: target.id,
    phase: "discard",
    fromRuntime: target.fromRuntime,
    toRuntime: target.toRuntime,
    fromRoot: target.fromRoot,
    toRoot: target.toRoot,
    serverScript,
    dockerImageDigest,
    dockerServices: dockerServices.join(" "),
    carried: savedParams.carried ?? "serverfiles",
    publicPorts,
  };
  const discardPlan = planGameMigrateDiscard(
    discardParams,
    target.toRuntime === "linuxgsm" ? { currentLinuxGsm, keepAgentBounds: true } : {},
  );
  const entry = makePlanEntry(
    "discard",
    `Discard ${target.status} migration attempt ${target.id} for "${app}"`,
    discardPlan,
  );

  const deletionSummary = formatDeletedFoldersList(
    deletedFolders,
    `Discarding ${target.status} migration attempt ${target.id} permanently deletes ONLY these folders:`,
    [
      `The live ${runtimeLabel(target.fromRuntime)} source at ${target.fromRoot} and its agent bounds stay untouched.`,
    ],
  );
  const introLines = [deletionSummary];
  await saveAndShowEndPlan(deps, entry, introLines, DISCARD_COMMAND, resolvedAddress);

  if (options.planOnly === true) {
    return {
      outcome: "plan-only",
      done: true,
      migrationId: target.id,
      plans: [entry],
      deletedFolders,
      next: [approveCommandHint(DISCARD_COMMAND, entry.hash, app)],
    };
  }

  // 6. Constitution I destroy gate (`allowDestroy: true`, typed app name / `--confirm`, `--approve <hash>`).
  await approveEndPlan({
    deps,
    entry,
    command: DISCARD_COMMAND,
    app,
    allowDestroy: true,
    confirm: options.confirm,
    approveHashes: options.approveHashes,
    introLines,
    hostAddress: resolvedAddress,
  });

  // 7. Apply destructive discard plan on the server (`assertApprovedHostPlan(..., { allowDestroy: true })`).
  await applyApprovedEndPlan({
    deps,
    host,
    remote,
    entry,
    command: DISCARD_COMMAND,
    allowDestroy: true,
  });

  const next = [
    `Discarded ${target.status} migration attempt ${target.id}: deleted ${target.toRoot} and ${moveDir}.`,
    `The live ${runtimeLabel(target.fromRuntime)} server at ${target.fromRoot} was untouched. You can run \`${MIGRATE_COMMAND}\` whenever you are ready to try again.`,
  ];
  deps.reporter.success(
    deps.redactor.redact(stripSensitiveAddress(next.join("\n"), resolvedAddress)),
  );

  return {
    outcome: "discarded",
    done: true,
    migrationId: target.id,
    plans: [entry],
    deletedFolders,
    next,
  };
}

async function measureDeletionFolders(
  host: GameMigrationEndHostApi,
  remote: RemoteExec,
  folderSpecs: readonly { readonly path: string; readonly label: string }[],
  command: string,
): Promise<DeletedFolderInfo[]> {
  if (host.measurePaths === undefined) {
    throw refused(
      "OpsCrew could not measure the folders to delete on the server, so it will not show unknown sizes before deletion.",
      `Check SSH connectivity and run \`${command}\` again.`,
    );
  }
  const measured = await host.measurePaths(
    remote,
    folderSpecs.map((f) => f.path),
  );
  const deletedFolders: DeletedFolderInfo[] = [];
  for (const f of folderSpecs) {
    const bytes = measured[f.path];
    if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw refused(
        `OpsCrew could not measure the size of ${f.path}, so it will not ask to delete it with an unknown size.`,
        `Check permissions and symbolic links on ${f.path} on the server, then run \`${command}\` again.`,
      );
    }
    deletedFolders.push({
      path: f.path,
      label: f.label,
      bytes,
    });
  }
  return deletedFolders;
}

async function resolveServerScriptForDiscard(
  host: GameMigrationEndHostApi,
  remote: RemoteExec,
  digest: string | undefined,
): Promise<string | undefined> {
  if (
    digest !== undefined &&
    digest !== NO_IMAGE_YET_DIGEST &&
    host.readServerScriptFromImage !== undefined
  ) {
    const fromImage = await host.readServerScriptFromImage(remote, digest);
    if (fromImage !== undefined && SERVER_SCRIPT_RE.test(fromImage)) return fromImage;
  }
  return undefined;
}
