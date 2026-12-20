/**
 * Preview builder, golden text renderer, and `--plan-only` entry point for moving a game server
 * between Docker (`docker-linuxgsm`) and native LinuxGSM (feature 092, FR-9210, FR-9211, FR-9212,
 * plan.md D1-D5).
 */
import { posix, relative, resolve } from "node:path";
import {
  classifyLayoutPath,
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
  type GameMigrationRuntime,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  linuxGsmUnitName,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { exists, OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  gameServerAgentOf,
  gameServerRuntimeOf,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  dockerServicesMountingGameData,
  type GameMigrateGitHubReader,
  loadMigrationPlans,
} from "./plans";
import {
  type A2SBaselineProbe,
  type A2SBaselineResult,
  assertNoGameMigrationRefusals,
  type DiskSpaceCheck,
  evaluateDiskSpace,
  evaluateGameMigrationRefusals,
  evaluatePlanRefusals,
} from "./refusals";
import {
  ABORT_COMMAND,
  DISCARD_COMMAND,
  type DowntimeEstimate,
  estimateDowntime,
  FINISH_COMMAND,
  filesText,
  formatDowntimeEstimate,
  formatSeconds,
  runtimeLabel,
  sizeText,
} from "./texts";

/** Strict allowlist of image environment keys permitted in preview structures and text (Constitution IV). */
const ALLOWED_PREVIEW_IMAGE_ENV_KEYS = [
  "GAMESERVER",
  ...Object.keys(DOCKER_LINUXGSM_ENV_PATHS),
] as const;

export interface PreviewCarriedEntry {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly bytes: number;
  readonly files: number;
}

export interface PreviewRenamedEntry {
  readonly sourcePath: string;
  readonly destinationPath: string;
  /** Exact size when known; omitted when only an unsplit parent `lgsm/` directory was inspected. */
  readonly bytes?: number | undefined;
  readonly files?: number | undefined;
  readonly note?: string | undefined;
}

export interface PreviewSkippedEntry {
  readonly sourcePath: string;
  readonly bytes?: number | undefined;
  readonly files?: number | undefined;
  readonly reason: string;
}

export interface PreviewPortRow {
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly role: string;
  readonly before: string;
  readonly after: string;
}

export interface GameMigrationPreview {
  readonly app: string;
  readonly environment: string;
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly serverScript: string;
  readonly gameTitle: string;
  readonly sourceRoot: string;
  readonly sourceOwner: string;
  readonly destinationRoot: string;
  readonly destinationOwner: string;
  readonly destinationMode: string;
  readonly destinationState: GameMigrateInspectResult["destination"]["state"];
  readonly carried: readonly PreviewCarriedEntry[];
  readonly renamed: readonly PreviewRenamedEntry[];
  readonly skipped: readonly PreviewSkippedEntry[];
  /** Known carried bytes (never inflated by unsplit top-level `lgsm/`). */
  readonly totalCarriedBytes: number;
  readonly totalCarriedFiles: number;
  /**
   * Unsplit top-level `lgsm/` bytes on native sources when `lgsm/config-lgsm` was not reported
   * separately (0 when exact `lgsm/config-lgsm` size was reported or on Docker sources).
   */
  readonly unsplitLgsmBytes: number;
  readonly unsplitLgsmFiles: number;
  readonly totalSkippedBytes: number;
  readonly totalSkippedFiles: number;
  readonly totalSourceBytes: number;
  /** True when the Docker image environment (`GAMESERVER` & `LGSM_*`) was verified against the digest. */
  readonly imageVerified: boolean;
  /** Strictly allowlisted Docker image env (`GAMESERVER` + `DOCKER_LINUXGSM_ENV_PATHS` keys only). */
  readonly imageEnv?: Readonly<Record<string, string>> | undefined;
  readonly dockerfilePath?: string | undefined;
  /** Sanitized A2S baseline (map, folder, game, maxPlayers, optional gamePort — never server name). */
  readonly baseline: A2SBaselineResult;
  readonly queryPort: number;
  readonly disk: DiskSpaceCheck;
  readonly ports: readonly PreviewPortRow[];
  readonly downtime: DowntimeEstimate;
  readonly dockerServices: readonly string[];
  readonly dockerDataDir: string;
  readonly dockerBackupDir?: string | undefined;
  readonly backupDirTemplate: string;
}

/** Formats a top-level entry path with a trailing `/` for directories. */
function displayEntryPath(name: string, kind: "dir" | "file" | "link"): string {
  return kind === "dir" ? `${name}/` : name;
}

/** Builds a clean {@link A2SBaselineResult} stripping any untrusted extra fields (never server name). */
function sanitizeBaseline(raw: A2SBaselineResult): A2SBaselineResult {
  return {
    map: raw.map,
    folder: raw.folder,
    game: raw.game,
    maxPlayers: raw.maxPlayers,
    ...(raw.gamePort !== undefined ? { gamePort: raw.gamePort } : {}),
  };
}

/**
 * Copies ONLY the allowlisted `GAMESERVER` and `LGSM_*` keys from `inspect.imageEnv` so no other
 * image environment variable (secret or otherwise) can ever enter `preview` (Constitution IV).
 */
function sanitizeImageEnv(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_PREVIEW_IMAGE_ENV_KEYS) {
    if (Object.hasOwn(raw, key) && typeof raw[key] === "string") {
      out[key] = raw[key];
    }
  }
  return out;
}

/**
 * Resolves `buildContext` + `dockerfile` relative to `repoRoot` and verifies it stays strictly
 * inside `repoRoot` (rejecting absolute paths or `..` traversal).
 */
function resolveRepoDockerfile(
  repoRoot: string,
  plan: DeployPlan,
): { readonly relPath: string; readonly absPath?: string | undefined } {
  const joined =
    plan.app.buildContext === "."
      ? plan.app.dockerfile
      : posix.join(plan.app.buildContext, plan.app.dockerfile);
  const normalized = posix.normalize(joined);
  if (
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("\\")
  ) {
    return { relPath: normalized };
  }
  const absRoot = resolve(repoRoot);
  const absFile = resolve(absRoot, ...normalized.split("/"));
  const relCheck = relative(absRoot, absFile);
  if (relCheck === "" || relCheck.startsWith("..") || relCheck.includes(":")) {
    return { relPath: normalized };
  }
  return { relPath: normalized, absPath: absFile };
}

/** Builds the structured preview data model from validated plans, inspection, and A2S baseline. */
export function buildGameMigrationPreview(input: {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly inspect: GameMigrateInspectResult;
  readonly baseline: A2SBaselineResult;
  readonly dockerfilePath?: string | undefined;
  readonly verifyDestinationImage?: boolean | undefined;
}): GameMigrationPreview {
  const { source, destination, inspect } = input;
  const baseline = sanitizeBaseline(input.baseline);
  const app = destination.app.name;
  const environment = destination.environment?.name ?? "prod";
  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const nativePlan = fromRuntime === "linuxgsm" ? source : destination;
  const dockerPlan = fromRuntime === "docker" ? source : destination;
  const imageVerified =
    fromRuntime === "docker" || (toRuntime === "docker" && input.verifyDestinationImage === true);
  const sanitizedEnv = imageVerified ? sanitizeImageEnv(inspect.imageEnv) : undefined;
  const serverScript =
    linuxGsmOf(nativePlan)?.serverScript ?? sanitizedEnv?.GAMESERVER ?? "unknown";
  const dockerAgent = gameServerAgentOf(dockerPlan);
  const srcAgent = gameServerAgentOf(source);
  const dockerDataDir = dockerAgent?.dataDir ?? "data";
  const dockerBackupDir = dockerAgent?.backupLimits?.dir;

  const nativeRoot = gameMigrateNativeRoot(app);
  const dockerRoot = gameMigrateDockerRoot(app, dockerDataDir);
  const nativeOwner = `${linuxGsmUser(app)}:${linuxGsmUser(app)}`;
  const dockerOwner = "deploy:deploy";

  const sourceRoot = fromRuntime === "docker" ? dockerRoot : nativeRoot;
  const sourceOwner = fromRuntime === "docker" ? dockerOwner : nativeOwner;
  const destinationRoot = toRuntime === "docker" ? dockerRoot : nativeRoot;
  const destinationOwner = toRuntime === "docker" ? dockerOwner : nativeOwner;
  const destinationMode = "0750";

  const hasExplicitLgsmConfig =
    fromRuntime === "linuxgsm" && inspect.source.entries.some((e) => e.name === "lgsm/config-lgsm");

  const carried: PreviewCarriedEntry[] = [];
  const renamed: PreviewRenamedEntry[] = [];
  const skipped: PreviewSkippedEntry[] = [];
  let totalCarriedBytes = 0;
  let totalCarriedFiles = 0;
  let unsplitLgsmBytes = 0;
  let unsplitLgsmFiles = 0;
  let totalSkippedBytes = 0;
  let totalSkippedFiles = 0;

  for (const entry of inspect.source.entries) {
    const srcDisplay = displayEntryPath(entry.name, entry.kind);
    if (fromRuntime === "linuxgsm" && entry.name === "lgsm") {
      if (!hasExplicitLgsmConfig) {
        // Only top-level `lgsm/` was reported (mixing `lgsm/config-lgsm` with skipped runtime/backup
        // folders): do NOT count the whole directory as carried bytes; keep its total separate.
        unsplitLgsmBytes += entry.bytes;
        unsplitLgsmFiles += entry.files;
        renamed.push({
          sourcePath: "lgsm/config-lgsm/",
          destinationPath: "config-lgsm/",
          note: `size inside lgsm/ not separately broken down; whole lgsm/ is ${sizeText(entry.bytes)}, ${filesText(entry.files)} including skipped lgsm runtime and backup folders`,
        });
      }
      continue;
    }

    const classified = classifyLayoutPath(fromRuntime, toRuntime, entry.name, serverScript);
    if (classified.kind === "carry") {
      const dstDisplay = displayEntryPath(classified.destPath, entry.kind);
      carried.push({
        sourcePath: srcDisplay,
        destinationPath: dstDisplay,
        bytes: entry.bytes,
        files: entry.files,
      });
      totalCarriedBytes += entry.bytes;
      totalCarriedFiles += entry.files;
    } else if (classified.kind === "rename") {
      const dstDisplay = displayEntryPath(classified.destPath, entry.kind);
      renamed.push({
        sourcePath: srcDisplay,
        destinationPath: dstDisplay,
        bytes: entry.bytes,
        files: entry.files,
      });
      totalCarriedBytes += entry.bytes;
      totalCarriedFiles += entry.files;
    } else if (classified.kind === "skip") {
      skipped.push({
        sourcePath: srcDisplay,
        bytes: entry.bytes,
        files: entry.files,
        reason: classified.reason,
      });
      totalSkippedBytes += entry.bytes;
      totalSkippedFiles += entry.files;
    }
  }

  // Only add a single honest note when top-level `lgsm/` was present without per-subdir sizes
  // (never emit synthetic zero-size rows for absent `lgsm/*` directories).
  if (fromRuntime === "linuxgsm" && unsplitLgsmBytes > 0) {
    skipped.push({
      sourcePath: "lgsm/* (except lgsm/config-lgsm/)",
      reason:
        "LinuxGSM's own data, backups, modules, default configs, locks, and temp files under lgsm/ stay with the source or are recreated by the destination.",
    });
  }

  const disk = evaluateDiskSpace(
    source,
    destination,
    inspect,
    fromRuntime,
    toRuntime,
    serverScript,
  );
  const downtime = estimateDowntime(totalCarriedBytes);
  const queryPort = srcAgent?.query?.port ?? 0;

  const nativeUnit = linuxGsmUnitName(app);
  const nativeUser = linuxGsmUser(app);
  const ports: PreviewPortRow[] = (destination.app.publicPorts ?? []).map((p) => {
    const listener = inspect.listeners.find((l) => l.port === p.port && l.proto === p.protocol);
    const listenerDetail =
      listener !== undefined && listener.process !== ""
        ? ` (${listener.process}, ${listener.owner})`
        : "";
    const role =
      p.protocol === "udp" && p.port === queryPort
        ? "query (A2S)"
        : baseline.gamePort !== undefined && p.port === baseline.gamePort
          ? "game"
          : "public";
    const before =
      fromRuntime === "docker"
        ? `Docker container "app"${listenerDetail || " (deploy)"}`
        : `native unit ${nativeUnit}${listenerDetail || ` (${nativeUser})`}`;
    const after =
      toRuntime === "linuxgsm"
        ? `native unit ${nativeUnit} (${nativeUser})`
        : 'Docker container "app" (deploy)';
    return { port: p.port, protocol: p.protocol, role, before, after };
  });

  const dockerServices = dockerServicesMountingGameData(dockerPlan);
  // Total bytes under the source folder (used for `--finish`, which deletes the whole source root).
  const totalSourceBytes = totalCarriedBytes + totalSkippedBytes + unsplitLgsmBytes;

  return {
    app,
    environment,
    fromRuntime,
    toRuntime,
    serverScript,
    gameTitle: baseline.game,
    sourceRoot,
    sourceOwner,
    destinationRoot,
    destinationOwner,
    destinationMode,
    destinationState: inspect.destination.state,
    carried,
    renamed,
    skipped,
    totalCarriedBytes,
    totalCarriedFiles,
    unsplitLgsmBytes,
    unsplitLgsmFiles,
    totalSkippedBytes,
    totalSkippedFiles,
    totalSourceBytes,
    imageVerified,
    ...(sanitizedEnv !== undefined && Object.keys(sanitizedEnv).length > 0
      ? { imageEnv: sanitizedEnv }
      : {}),
    ...(toRuntime === "docker"
      ? { dockerfilePath: input.dockerfilePath ?? destination.app.dockerfile }
      : {}),
    baseline,
    queryPort,
    disk,
    ports,
    downtime,
    dockerServices,
    dockerDataDir,
    ...(dockerBackupDir !== undefined ? { dockerBackupDir } : {}),
    backupDirTemplate: `/srv/opscrew/game-migrations/${app}/<id>/`,
  };
}

/** Renders a {@link GameMigrationPreview} into deterministic, plain-English golden text (FR-9211). */
export function formatGameMigrationPreview(preview: GameMigrationPreview): string {
  const lines: string[] = [
    `Game runtime migration preview: ${preview.app} (${preview.environment})`,
    `Direction: ${runtimeLabel(preview.fromRuntime)} -> ${runtimeLabel(preview.toRuntime)}`,
    `Game: ${preview.serverScript} (${preview.gameTitle})`,
    "",
    "Layouts:",
    `  Source: ${preview.sourceRoot} (owner: ${preview.sourceOwner})`,
    `  Destination: ${preview.destinationRoot} (owner: ${preview.destinationOwner}, mode: ${preview.destinationMode}, currently: ${preview.destinationState})`,
    "  Carried as-is:",
  ];

  if (preview.carried.length === 0) {
    lines.push("    - (none)");
  } else {
    for (const c of preview.carried) {
      lines.push(
        `    - ${c.sourcePath} -> ${c.destinationPath} (${sizeText(c.bytes)}, ${filesText(c.files)})`,
      );
    }
  }

  lines.push("  Carried and renamed (credentials travel as bytes, never read or logged):");
  if (preview.renamed.length === 0) {
    lines.push("    - (none)");
  } else {
    for (const r of preview.renamed) {
      const detail =
        r.note ??
        (r.bytes !== undefined && r.files !== undefined
          ? `${sizeText(r.bytes)}, ${filesText(r.files)}`
          : "size not separately broken down");
      lines.push(`    - ${r.sourcePath} -> ${r.destinationPath} (${detail})`);
    }
  }

  lines.push("  Skipped (not carried):");
  if (preview.skipped.length === 0) {
    lines.push("    - (none)");
  } else {
    for (const s of preview.skipped) {
      const sizePart =
        s.bytes !== undefined && s.files !== undefined
          ? ` (${sizeText(s.bytes)}, ${filesText(s.files)})`
          : "";
      lines.push(`    - ${s.sourcePath}${sizePart}: ${s.reason}`);
    }
  }
  const carriedTotalsNote =
    preview.unsplitLgsmBytes > 0
      ? `, plus lgsm/config-lgsm/ within ${sizeText(preview.unsplitLgsmBytes)} lgsm/`
      : "";
  lines.push(
    `  Totals: ${sizeText(preview.totalCarriedBytes)} carried (${filesText(preview.totalCarriedFiles)}${carriedTotalsNote}), ${sizeText(preview.totalSkippedBytes)} skipped (${filesText(preview.totalSkippedFiles)})`,
  );

  lines.push("", "Compatibility:");
  lines.push(
    preview.imageVerified
      ? `  Game script: ${preview.serverScript} (matches both sides; not on denylist)`
      : `  Game script: ${preview.serverScript} (not on denylist; destination Docker image GAMESERVER will be verified before cutover)`,
  );
  lines.push("  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm");
  if (preview.imageVerified && preview.imageEnv !== undefined) {
    lines.push("  Docker image environment (verified from digest):");
    for (const key of ALLOWED_PREVIEW_IMAGE_ENV_KEYS) {
      const val = preview.imageEnv[key];
      if (val !== undefined) lines.push(`    - ${key}=${val}`);
    }
  } else if (preview.toRuntime === "docker") {
    lines.push(
      `  Docker destination image: built from ${preview.dockerfilePath ?? "Dockerfile"} (own-dockerfile); GAMESERVER and LGSM_* paths will be verified before cutover after the held deploy pulls the image.`,
    );
  }
  const advPart =
    preview.baseline.gamePort !== undefined ? `, advertisedPort=${preview.baseline.gamePort}` : "";
  lines.push(
    `  A2S baseline (${preview.queryPort}/udp): map=${preview.baseline.map}, folder=${preview.baseline.folder}, game=${preview.baseline.game}, maxPlayers=${preview.baseline.maxPlayers}${advPart}`,
  );

  lines.push("", "Disk space & destination:");
  const carriedDiskLabel = preview.disk.isUpperBoundEstimate
    ? "Carried set (upper-bound estimate including whole lgsm/)"
    : "Carried set";
  lines.push(
    `  ${carriedDiskLabel}: ${sizeText(preview.disk.carriedBytes)} (reserve: ${sizeText(preview.disk.reserveBytes)})`,
  );
  const formulaLabel = preview.disk.isUpperBoundEstimate
    ? "2x upper bound + reserve"
    : "2x carried + reserve";
  if (preview.disk.sameFilesystem) {
    lines.push(
      `  Shared filesystem (${preview.disk.backupMountPoint} on ${preview.disk.backupFilesystem}): ${sizeText(preview.disk.backupNeededBytes)} needed (${formulaLabel}), ${sizeText(preview.disk.backupFreeBytes)} free`,
    );
  } else {
    const eachLabel = preview.disk.isUpperBoundEstimate
      ? "upper bound + reserve"
      : "carried + reserve";
    lines.push(
      `  Backup filesystem (${preview.disk.backupMountPoint} on ${preview.disk.backupFilesystem}): ${sizeText(preview.disk.backupNeededBytes)} needed (${eachLabel}), ${sizeText(preview.disk.backupFreeBytes)} free`,
    );
    lines.push(
      `  Destination filesystem (${preview.disk.destMountPoint} on ${preview.disk.destFilesystem}): ${sizeText(preview.disk.destNeededBytes)} needed (${eachLabel}), ${sizeText(preview.disk.destFreeBytes)} free`,
    );
  }
  lines.push(
    `  Destination folder: ${preview.destinationRoot} (status: ${preview.destinationState}; after move: owner ${preview.destinationOwner}, mode ${preview.destinationMode})`,
  );

  lines.push("", "Public ports (firewall rules and DNS records are unchanged):");
  for (const p of preview.ports) {
    lines.push(`  - ${p.port}/${p.protocol} (${p.role}): ${p.before} -> ${p.after}`);
  }

  lines.push("", "Downtime (estimate):");
  lines.push(
    `  Estimated downtime: ${formatDowntimeEstimate(preview.downtime)} — about ${formatSeconds(preview.downtime.copySeconds)} for two local copies at ~50 MB/s plus up to 15 minutes for the game to start and answer checks.`,
  );

  lines.push("", "Backup:");
  lines.push(`  Root-only folder: ${preview.backupDirTemplate} (mode 0700, files 0600)`);
  lines.push(
    `  Archive: source.tar (~${sizeText(preview.totalCarriedBytes)}, uncompressed), manifest.json, source.tar.sha256`,
  );
  lines.push(
    "  Verification: tar --compare against the held source and SHA-256 manifest before touching the destination.",
  );
  lines.push(
    `  Disclosure: during the move, root holds a full copy of the carried files (game credentials included) until \`${FINISH_COMMAND}\` or \`${DISCARD_COMMAND}\`.`,
  );

  lines.push("", "Rollback:");
  lines.push(
    "  Approved with the cutover before any change. If any step after `hold` or the post-move check fails, OpsCrew automatically stops the destination, verifies its ports are free, restores the source's agent bounds, restarts the source, and deletes nothing.",
  );
  lines.push(
    `  Manual abort: \`${ABORT_COMMAND}\` returns to the source anytime until \`${FINISH_COMMAND}\` is run.`,
  );

  lines.push(
    "",
    `Finish (\`${FINISH_COMMAND}\`, requires allowDestroy and typing "${preview.app}"):`,
  );
  if (preview.fromRuntime === "docker") {
    lines.push(
      "  Deletes only after the native deploy pull request is merged and the new game is verified running:",
    );
    lines.push(`    - held Docker containers: ${preview.dockerServices.join(", ")}`);
    lines.push(
      `    - /srv/apps/${preview.app}/game-data/${preview.dockerDataDir} (${sizeText(preview.totalSourceBytes)})`,
    );
    if (preview.dockerBackupDir !== undefined) {
      lines.push(`    - /srv/apps/${preview.app}/game-backups/${preview.dockerBackupDir}`);
    }
    lines.push(`    - /srv/apps/${preview.app}/game-control/${preview.dockerDataDir}`);
    lines.push(`    - /srv/apps/${preview.app}/game-config-recovery/${preview.dockerDataDir}`);
    lines.push(`    - /srv/apps/${preview.app}/.move.waiting`);
    lines.push(
      `    - ${preview.backupDirTemplate} (move backup, ~${sizeText(preview.totalCarriedBytes)})`,
    );
  } else {
    const user = linuxGsmUser(preview.app);
    const unit = linuxGsmUnitName(preview.app);
    lines.push("  Deletes only after the new Docker game is verified running:");
    lines.push(
      `    - ${preview.sourceRoot} (${sizeText(preview.totalSourceBytes)}; native install, LinuxGSM backups, and agent world backups)`,
    );
    lines.push(
      `    - native user ${user}, unit ${unit}, and native agent unit opscrew-game-agent-${preview.app}.service`,
    );
    lines.push(
      `    - ${preview.backupDirTemplate} (move backup, ~${sizeText(preview.totalCarriedBytes)})`,
    );
  }

  return lines.join("\n");
}

export interface PreviewGameMigrationOptions {
  readonly github: GameMigrateGitHubReader;
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string | undefined;
  /** Read-only server inspection (injected or backed by `inspectGameMigration`). */
  readonly inspect: (input: {
    readonly source: DeployPlan;
    readonly destination: DeployPlan;
  }) => Promise<GameMigrateInspectResult>;
  /** Outside A2S_INFO baseline probe (injected port until T9210 lands). */
  readonly probeBaseline: A2SBaselineProbe;
  /** Other active OpsCrew app names on the server (read-only host facts). */
  readonly otherApps?: readonly string[] | undefined;
  /** Optional read-only probe result for `<config-lgsm>/<serverScript>`. */
  readonly sourceHasScriptConfigDir?: boolean | undefined;
  /** Optional read-only probe result for destination agent carried paths. */
  readonly existingCarriedPaths?: ReadonlySet<string> | undefined;
  /** Verify destination Docker image env vars (second run after held deploy). */
  readonly verifyDestinationImage?: boolean | undefined;
  /** Permit an already recorded `gameServer.migration` (reruns in T9211). */
  readonly allowRecordedMigration?: boolean | undefined;
  /** Stop cleanly after printing the preview without applying anything (FR-9210). */
  readonly planOnly?: boolean | undefined;
}

export interface PreviewGameMigrationResult {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly inspect: GameMigrateInspectResult;
  readonly preview: GameMigrationPreview;
  readonly text: string;
  readonly planOnly: boolean;
}

/**
 * Full read-only preview and refusal pipeline for `opscrew game migrate` (FR-9210 to FR-9212):
 * 1. Loads the destination plan from the working copy and the source plan from GitHub's deploy branch.
 * 2. Runs all static plan-level FR-9212 checks before touching the server.
 * 3. Runs read-only server inspection and the outside A2S_INFO baseline probe against the source plan's query port.
 * 4. Evaluates every FR-9212 refusal, refusing with zero mutations on any failure.
 * 5. Builds and prints the preview, stopping cleanly when `planOnly` is true.
 */
export async function previewGameMigration(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  options: PreviewGameMigrationOptions,
): Promise<PreviewGameMigrationResult> {
  const { source, destination } = await loadMigrationPlans(deps, {
    github: options.github,
    owner: options.owner,
    repo: options.repo,
    branch: options.branch,
  });

  const toRuntime = gameServerRuntimeOf(destination);
  let dockerfileRel: string | undefined;
  let dockerfileExists: boolean | undefined;
  if (toRuntime === "docker") {
    const resolved = resolveRepoDockerfile(deps.paths.root, destination);
    dockerfileRel = resolved.relPath;
    dockerfileExists = resolved.absPath !== undefined && (await exists(resolved.absPath));
  }

  // Step 1: refuse static plan problems before inspecting the server or probing A2S.
  const staticRefusals = evaluatePlanRefusals({
    source,
    destination,
    otherApps: options.otherApps,
    dockerfileExists,
    dockerfilePath: dockerfileRel,
    verifyDestinationImage: options.verifyDestinationImage,
    allowRecordedMigration: options.allowRecordedMigration,
  });
  assertNoGameMigrationRefusals(staticRefusals);

  // Step 2: read-only server inspection (allowlist imageEnv immediately so raw keys never leak).
  const rawInspect = await options.inspect({ source, destination });
  const inspect: GameMigrateInspectResult = {
    ...rawInspect,
    imageEnv: sanitizeImageEnv(rawInspect.imageEnv),
  };

  // Step 3: outside A2S_INFO baseline probe against the source plan's query port (never dest's).
  const sourceQuery = gameServerAgentOf(source)?.query;
  const baseline =
    sourceQuery !== undefined
      ? await options.probeBaseline({ port: sourceQuery.port, protocol: sourceQuery.protocol })
      : undefined;

  // Step 4: full FR-9212 refusal evaluation (plan + server + baseline).
  const allRefusals = evaluateGameMigrationRefusals({
    source,
    destination,
    inspect,
    baseline,
    otherApps: options.otherApps,
    dockerfileExists,
    dockerfilePath: dockerfileRel,
    sourceHasScriptConfigDir: options.sourceHasScriptConfigDir,
    existingCarriedPaths: options.existingCarriedPaths,
    verifyDestinationImage: options.verifyDestinationImage,
    allowRecordedMigration: options.allowRecordedMigration,
  });
  assertNoGameMigrationRefusals(allRefusals);

  if (!baseline?.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not verify an A2S baseline for the running game server. Nothing was changed.",
      {
        hint: "Check that `gameServer.agent.query` is configured and that the running game answers A2S_INFO from this computer, then try again.",
      },
    );
  }

  const preview = buildGameMigrationPreview({
    source,
    destination,
    inspect,
    baseline: baseline.baseline,
    dockerfilePath: dockerfileRel,
    verifyDestinationImage: options.verifyDestinationImage,
  });
  const text = deps.redactor.redact(formatGameMigrationPreview(preview));
  deps.reporter.info(text);

  return {
    source,
    destination,
    inspect,
    preview,
    text,
    planOnly: options.planOnly === true,
  };
}
