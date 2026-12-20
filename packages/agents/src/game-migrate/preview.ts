/**
 * Preview builder, golden text renderer, and `--plan-only` entry point for moving a game server
 * between Docker (`docker-linuxgsm`) and native LinuxGSM (feature 092, FR-9210, FR-9211, FR-9212,
 * plan.md D1-D5).
 */
import { join, posix } from "node:path";
import {
  classifyLayoutPath,
  DOCKER_LINUXGSM_ENV_PATHS,
  GAME_MIGRATION_LAYOUT,
  type GameMigrateInspectResult,
  type GameMigrationRuntime,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  linuxGsmUnitName,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { exists } from "@opscrew/core";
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

export interface PreviewCarriedEntry {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly bytes: number;
  readonly files: number;
}

export interface PreviewRenamedEntry {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly bytes: number;
  readonly files: number;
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
  readonly totalCarriedBytes: number;
  readonly totalCarriedFiles: number;
  readonly totalSkippedBytes: number;
  readonly totalSkippedFiles: number;
  readonly totalSourceBytes: number;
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

/** Builds the structured preview data model from validated plans, inspection, and A2S baseline. */
export function buildGameMigrationPreview(input: {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly inspect: GameMigrateInspectResult;
  readonly baseline: A2SBaselineResult;
  readonly dockerfilePath?: string | undefined;
}): GameMigrationPreview {
  const { source, destination, inspect } = input;
  const baseline = sanitizeBaseline(input.baseline);
  const app = destination.app.name;
  const environment = destination.environment?.name ?? "prod";
  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const nativePlan = fromRuntime === "linuxgsm" ? source : destination;
  const dockerPlan = fromRuntime === "docker" ? source : destination;
  const serverScript =
    linuxGsmOf(nativePlan)?.serverScript ?? inspect.imageEnv.GAMESERVER ?? "unknown";
  const dockerAgent = gameServerAgentOf(dockerPlan);
  const dstAgent = gameServerAgentOf(destination);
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

  const carried: PreviewCarriedEntry[] = [];
  const renamed: PreviewRenamedEntry[] = [];
  const skipped: PreviewSkippedEntry[] = [];
  let totalCarriedBytes = 0;
  let totalCarriedFiles = 0;
  let totalSkippedBytes = 0;
  let totalSkippedFiles = 0;

  for (const entry of inspect.source.entries) {
    const srcDisplay = displayEntryPath(entry.name, entry.kind);
    if (fromRuntime === "linuxgsm" && entry.name === "lgsm") {
      renamed.push({
        sourcePath: "lgsm/config-lgsm/",
        destinationPath: "config-lgsm/",
        bytes: entry.bytes,
        files: entry.files,
        note: `within lgsm/: ${sizeText(entry.bytes)}, ${filesText(entry.files)}; lgsm runtime folders skipped`,
      });
      totalCarriedBytes += entry.bytes;
      totalCarriedFiles += entry.files;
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

  // For native -> Docker, also list the skipped `lgsm/*` subdirectories from GAME_MIGRATION_LAYOUT
  // with their exact R4 reasons so every skipped row is visible in the preview.
  if (fromRuntime === "linuxgsm") {
    for (const row of GAME_MIGRATION_LAYOUT) {
      if (row.action !== "skip" || row.nativePath === null || !row.nativePath.startsWith("lgsm/")) {
        continue;
      }
      skipped.push({
        sourcePath: `${row.nativePath}/`,
        reason: row.reason ?? "Skipped by the layout map.",
      });
    }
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
  const queryPort = dstAgent?.query?.port ?? srcAgent?.query?.port ?? 0;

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
  const totalSourceBytes = totalCarriedBytes + totalSkippedBytes;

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
    totalSkippedBytes,
    totalSkippedFiles,
    totalSourceBytes,
    ...(fromRuntime === "docker" || Object.keys(inspect.imageEnv).length > 0
      ? { imageEnv: { ...inspect.imageEnv } }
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
      const detail = r.note ?? `${sizeText(r.bytes)}, ${filesText(r.files)}`;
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
  lines.push(
    `  Totals: ${sizeText(preview.totalCarriedBytes)} carried (${filesText(preview.totalCarriedFiles)}), ${sizeText(preview.totalSkippedBytes)} skipped (${filesText(preview.totalSkippedFiles)})`,
  );

  lines.push("", "Compatibility:");
  lines.push(`  Game script: ${preview.serverScript} (matches both sides; not on denylist)`);
  lines.push("  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm");
  if (preview.imageEnv !== undefined && Object.keys(preview.imageEnv).length > 0) {
    lines.push("  Docker image environment (verified from digest):");
    const orderedKeys = ["GAMESERVER", ...Object.keys(DOCKER_LINUXGSM_ENV_PATHS)];
    for (const key of orderedKeys) {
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
  lines.push(
    `  Carried set: ${sizeText(preview.disk.carriedBytes)} (reserve: ${sizeText(preview.disk.reserveBytes)})`,
  );
  if (preview.disk.sameFilesystem) {
    lines.push(
      `  Shared filesystem (${preview.disk.backupMountPoint} on ${preview.disk.backupFilesystem}): ${sizeText(preview.disk.backupNeededBytes)} needed (2x carried + reserve), ${sizeText(preview.disk.backupFreeBytes)} free`,
    );
  } else {
    lines.push(
      `  Backup filesystem (${preview.disk.backupMountPoint} on ${preview.disk.backupFilesystem}): ${sizeText(preview.disk.backupNeededBytes)} needed (carried + reserve), ${sizeText(preview.disk.backupFreeBytes)} free`,
    );
    lines.push(
      `  Destination filesystem (${preview.disk.destMountPoint} on ${preview.disk.destFilesystem}): ${sizeText(preview.disk.destNeededBytes)} needed (carried + reserve), ${sizeText(preview.disk.destFreeBytes)} free`,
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
 * 3. Runs read-only server inspection and the outside A2S_INFO baseline probe.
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

  const dockerfileRel =
    destination.app.buildContext === "."
      ? destination.app.dockerfile
      : posix.join(destination.app.buildContext, destination.app.dockerfile);
  const dockerfileExists = await exists(join(deps.paths.root, ...dockerfileRel.split("/")));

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

  // Step 2: read-only server inspection.
  const inspect = await options.inspect({ source, destination });

  // Step 3: outside A2S_INFO baseline probe.
  const query = gameServerAgentOf(destination)?.query ?? gameServerAgentOf(source)?.query;
  const baseline =
    query !== undefined
      ? await options.probeBaseline({ port: query.port, protocol: query.protocol })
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

  // Baseline is guaranteed ok once refusals pass.
  const okBaseline = baseline?.ok
    ? baseline.baseline
    : {
        map: "unknown",
        folder: "unknown",
        game: "unknown",
        maxPlayers: 0,
      };

  const preview = buildGameMigrationPreview({
    source,
    destination,
    inspect,
    baseline: okBaseline,
    dockerfilePath: dockerfileRel,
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
