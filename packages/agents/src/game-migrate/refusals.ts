/**
 * FR-9212 refusal checks for moving a game server between Docker (`docker-linuxgsm`) and native
 * LinuxGSM on the same server (feature 092, plan.md D1-D5, spec FR-9212, SC-9205).
 *
 * Every refusal is pure, deterministic, names what to do next in plain English, and guarantees
 * nothing was changed on the server, on GitHub, or in the working copy.
 */
import {
  carriedPath,
  DOCKER_LINUXGSM_ENV_PATHS,
  DOCKER_LINUXGSM_HOME,
  type GameMigrateInspectResult,
  type GameMigrationRuntime,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  isGameMigrationDenied,
  linuxGsmUnitName,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  gameConfigRoot,
  gameServerAgentOf,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  isCloudTarget,
  linuxGsmOf,
  normalizeContainerPath,
  normalizeGameRelativePath,
} from "@opscrew/plan-schema";
import { nonRuntimePlanDiff } from "./plans";
import {
  ABORT_COMMAND,
  DISCARD_COMMAND,
  FINISH_COMMAND,
  formatPublicPort,
  MIGRATE_COMMAND,
  MIN_DISK_RESERVE_MB,
  RETARGET_COMMAND,
  refused,
  runtimeLabel,
  sizeText,
} from "./texts";

/**
 * A2S_INFO baseline returned by the injected probe port (T9210 supplies the live socket probe).
 * Never includes the server's display name (FR-9230, FR-9250).
 */
export interface A2SBaselineResult {
  readonly map: string;
  readonly folder: string;
  readonly game: string;
  readonly maxPlayers: number;
  /** Optional game port advertised in A2S_INFO extra data (FR-9212, research.md R7). */
  readonly gamePort?: number | undefined;
}

export type A2SBaselineProbeOutcome =
  | { readonly ok: true; readonly baseline: A2SBaselineResult }
  | { readonly ok: false; readonly reason: string };

/** Injected outside A2S_INFO baseline probe (replaced with T9210's socket exchange). */
export type A2SBaselineProbe = (input: {
  readonly port: number;
  readonly protocol: "a2s";
}) => Promise<A2SBaselineProbeOutcome>;

export type GameMigrationRefusalCode =
  | "unsupported-target"
  | "another-move-in-progress"
  | "data-encryption-enabled"
  | "switch-merged"
  | "same-runtime"
  | "extra-plan-changes"
  | "docker-agent-disabled"
  | "docker-app-data-path"
  | "docker-console-not-linuxgsm"
  | "docker-image-incompatible"
  | "missing-server-script"
  | "game-script-mismatch"
  | "denied-game"
  | "source-layout-missing"
  | "source-unreadable"
  | "docker-destination-dockerfile"
  | "native-crontab-present"
  | "query-not-configured"
  | "public-port-mismatch"
  | "source-not-running"
  | "a2s-baseline-failed"
  | "shared-native-destination"
  | "destination-earlier-attempt"
  | "destination-not-empty"
  | "destination-symlink"
  | "insufficient-disk-space"
  | "links-outside-home"
  | "unsupported-file-types"
  | "layout-collision"
  | "unsafe-filenames"
  | "old-paths-in-config"
  | "agent-paths-not-carried"
  | "native-image-processes";

export interface GameMigrationRefusal {
  readonly code: GameMigrationRefusalCode;
  readonly message: string;
  readonly hint: string;
}

export interface GameMigrationRefusalContext {
  readonly source: DeployPlan;
  readonly destination: DeployPlan;
  readonly inspect?: GameMigrateInspectResult | undefined;
  readonly baseline?: A2SBaselineProbeOutcome | undefined;
  /** Other active OpsCrew app names found on the same server (excluding this app). */
  readonly otherApps?: readonly string[] | undefined;
  /** True when the repository's Dockerfile exists on disk (required for a Docker destination). */
  readonly dockerfileExists?: boolean | undefined;
  /** Repo-relative path to the Dockerfile (for plain-English error messages). */
  readonly dockerfilePath?: string | undefined;
  /**
   * When known from a read-only probe, whether `<config-lgsm>/<serverScript>` exists in the source
   * home. Falls back to checking top-level `config-lgsm` (Docker) / `lgsm` (native) entries.
   */
  readonly sourceHasScriptConfigDir?: boolean | undefined;
  /**
   * When known from a read-only probe, the set of source-relative paths that exist for the
   * destination agent's `worldDir`, `writableConfigs`, and `buildMarkerPath`.
   */
  readonly existingCarriedPaths?: ReadonlySet<string> | undefined;
  /**
   * Verify `inspect.imageEnv` for a Docker destination as well (second run after held deploy
   * pulled the image, plan.md D3). Always verified when `fromRuntime === "docker"`.
   */
  readonly verifyDestinationImage?: boolean | undefined;
  /**
   * Permit an already recorded `gameServer.migration` (used on reruns in T9211; false when
   * starting a new migration).
   */
  readonly allowRecordedMigration?: boolean | undefined;
}

/** True when `target` is a cloud VPS OpsCrew created or a standalone user-owned Linux server. */
function isSupportedMigrationTarget(plan: DeployPlan): boolean {
  if (isCloudTarget(plan.target)) return true;
  if (plan.target.provider === "own" && plan.target.swarm !== true) return true;
  return false;
}

export interface CarriedByteAccounting {
  /** Known carried bytes (excludes unsplit top-level `lgsm/` on native sources). */
  readonly carriedBytes: number;
  /**
   * Bytes of top-level `lgsm/` on native sources when `lgsm/config-lgsm` was not reported
   * separately; 0 when `lgsm/config-lgsm` is reported separately or for Docker sources.
   */
  readonly unsplitLgsmBytes: number;
  /** Conservative upper bound used exclusively for disk-space safety checks (`carriedBytes + unsplitLgsmBytes`). */
  readonly diskUpperBoundBytes: number;
}

/**
 * Computes both known carried bytes and the conservative disk-space upper bound from
 * `inspect.source.entries`.
 *
 * When a native source only reports top-level `lgsm/` (which includes `lgsm/backup` and other
 * skipped subdirectories), its bytes are kept out of `carriedBytes` and included ONLY in
 * `diskUpperBoundBytes` so carried totals and downtime are never inflated while disk-space checks
 * remain safely conservative.
 */
export function computeCarriedByteAccounting(
  entries: readonly GameMigrateInspectResult["source"]["entries"][number][],
  fromRuntime: GameMigrationRuntime,
  toRuntime: GameMigrationRuntime,
  serverScript: string,
): CarriedByteAccounting {
  const hasExplicitLgsmConfig =
    fromRuntime === "linuxgsm" && entries.some((e) => e.name === "lgsm/config-lgsm");
  let carriedBytes = 0;
  let unsplitLgsmBytes = 0;

  for (const entry of entries) {
    if (fromRuntime === "linuxgsm" && entry.name === "lgsm") {
      if (!hasExplicitLgsmConfig) {
        unsplitLgsmBytes += entry.bytes;
      }
      continue;
    }
    if (carriedPath(fromRuntime, toRuntime, entry.name, serverScript) !== null) {
      carriedBytes += entry.bytes;
    }
  }
  return {
    carriedBytes,
    unsplitLgsmBytes,
    diskUpperBoundBytes: carriedBytes + unsplitLgsmBytes,
  };
}

/** Computes the conservative disk-space upper-bound carried bytes from `inspect.source.entries`. */
export function computeCarriedBytes(
  entries: readonly GameMigrateInspectResult["source"]["entries"][number][],
  fromRuntime: GameMigrationRuntime,
  toRuntime: GameMigrationRuntime,
  serverScript: string,
): number {
  return computeCarriedByteAccounting(entries, fromRuntime, toRuntime, serverScript)
    .diskUpperBoundBytes;
}

/** Returns the disk reserve in bytes (agent's `minFreeDiskMb`, at least 1024 MB per R5). */
export function diskReserveBytes(source: DeployPlan, destination: DeployPlan): number {
  const dstAgent = gameServerAgentOf(destination);
  const srcAgent = gameServerAgentOf(source);
  const reserveMb = Math.max(
    MIN_DISK_RESERVE_MB,
    dstAgent?.backupLimits?.minFreeDiskMb ??
      dstAgent?.updateLimits?.minFreeDiskMb ??
      srcAgent?.backupLimits?.minFreeDiskMb ??
      srcAgent?.updateLimits?.minFreeDiskMb ??
      MIN_DISK_RESERVE_MB,
  );
  return reserveMb * 1024 * 1024;
}

export interface DiskSpaceCheck {
  /** Byte count used for the disk requirement (conservative upper bound when `isUpperBoundEstimate` is true). */
  readonly carriedBytes: number;
  /** True when top-level `lgsm/` bytes were added as a conservative upper bound for disk space. */
  readonly isUpperBoundEstimate: boolean;
  readonly reserveBytes: number;
  readonly sameFilesystem: boolean;
  readonly backupNeededBytes: number;
  readonly backupFreeBytes: number;
  readonly backupMountPoint: string;
  readonly backupFilesystem: string;
  readonly destNeededBytes: number;
  readonly destFreeBytes: number;
  readonly destMountPoint: string;
  readonly destFilesystem: string;
  readonly sufficient: boolean;
}

/** Evaluates research.md R5 disk space requirements against inspected free space. */
export function evaluateDiskSpace(
  source: DeployPlan,
  destination: DeployPlan,
  inspect: GameMigrateInspectResult,
  fromRuntime: GameMigrationRuntime,
  toRuntime: GameMigrationRuntime,
  serverScript: string,
): DiskSpaceCheck {
  const accounting = computeCarriedByteAccounting(
    inspect.source.entries,
    fromRuntime,
    toRuntime,
    serverScript,
  );
  const carriedBytes = accounting.diskUpperBoundBytes;
  const isUpperBoundEstimate = accounting.unsplitLgsmBytes > 0;
  const reserveBytes = diskReserveBytes(source, destination);
  // `diskFree.*.filesystem` is the `df -P` source device (e.g. `/dev/sda1`).
  const backupDf = inspect.diskFree.backup;
  const destDf = inspect.diskFree.destination;
  const sameFilesystem =
    (backupDf.filesystem !== "" && backupDf.filesystem === destDf.filesystem) ||
    (backupDf.mountPoint !== "" && backupDf.mountPoint === destDf.mountPoint);

  if (sameFilesystem) {
    const needed = 2 * carriedBytes + reserveBytes;
    const free = Math.min(backupDf.availableBytes, destDf.availableBytes);
    return {
      carriedBytes,
      isUpperBoundEstimate,
      reserveBytes,
      sameFilesystem: true,
      backupNeededBytes: needed,
      backupFreeBytes: free,
      backupMountPoint: backupDf.mountPoint || "/",
      backupFilesystem: backupDf.filesystem || "unknown",
      destNeededBytes: needed,
      destFreeBytes: free,
      destMountPoint: destDf.mountPoint || backupDf.mountPoint || "/",
      destFilesystem: destDf.filesystem || backupDf.filesystem || "unknown",
      sufficient: backupDf.filesystem !== "" && free >= needed,
    };
  }

  const neededEach = carriedBytes + reserveBytes;
  const backupOk = backupDf.filesystem !== "" && backupDf.availableBytes >= neededEach;
  const destOk = destDf.filesystem !== "" && destDf.availableBytes >= neededEach;
  return {
    carriedBytes,
    isUpperBoundEstimate,
    reserveBytes,
    sameFilesystem: false,
    backupNeededBytes: neededEach,
    backupFreeBytes: backupDf.availableBytes,
    backupMountPoint: backupDf.mountPoint || "/srv/opscrew",
    backupFilesystem: backupDf.filesystem || "unknown",
    destNeededBytes: neededEach,
    destFreeBytes: destDf.availableBytes,
    destMountPoint: destDf.mountPoint || "/",
    destFilesystem: destDf.filesystem || "unknown",
    sufficient: backupOk && destOk,
  };
}

/**
 * Evaluates all static / plan-level FR-9212 refusals (before touching the server or A2S).
 */
export function evaluatePlanRefusals(ctx: GameMigrationRefusalContext): GameMigrationRefusal[] {
  const { source, destination } = ctx;
  const refusals: GameMigrationRefusal[] = [];

  // 1. Supported target (cloud VPS or standalone own Linux server).
  if (!isSupportedMigrationTarget(source) || !isSupportedMigrationTarget(destination)) {
    const unsupportedTarget = !isSupportedMigrationTarget(destination)
      ? destination.target
      : source.target;
    const targetDesc =
      "swarm" in unsupportedTarget && unsupportedTarget.swarm === true
        ? "a Docker Swarm"
        : `"${unsupportedTarget.provider}"`;
    refusals.push({
      code: "unsupported-target",
      message: `Game runtime migration works only on a cloud server OpsCrew created or a standalone Linux server you own, not ${targetDesc}.`,
      hint: `Move the app to a cloud server or standalone Linux server with \`${RETARGET_COMMAND}\` first, or keep its current setup.`,
    });
  }

  // 2. Another move in progress (`retarget`, `cloudflareMove`, or recorded `gameServer.migration`).
  if (source.retarget !== undefined || destination.retarget !== undefined) {
    refusals.push({
      code: "another-move-in-progress",
      message: "A server move (`retarget`) is already in progress for this environment.",
      hint: `Finish or undo it with \`${RETARGET_COMMAND} --finish\` or \`${RETARGET_COMMAND} --abort\` before running \`${MIGRATE_COMMAND}\`.`,
    });
  }
  if (source.cloudflareMove !== undefined || destination.cloudflareMove !== undefined) {
    refusals.push({
      code: "another-move-in-progress",
      message: "A Cloudflare move (`cloudflareMove`) is already in progress for this environment.",
      hint: `Finish or undo it with \`opscrew cloudflare move --finish\` or \`opscrew cloudflare move --abort\` before running \`${MIGRATE_COMMAND}\`.`,
    });
  }
  if (ctx.allowRecordedMigration !== true) {
    const activeMigration = gameServerMigrationOf(destination) ?? gameServerMigrationOf(source);
    if (activeMigration !== undefined) {
      refusals.push({
        code: "another-move-in-progress",
        message: `A game runtime migration (${activeMigration.id}, step "${activeMigration.step}") is already recorded in opscrew/plan.yaml.`,
        hint: `Continue it with \`${MIGRATE_COMMAND}\`, complete it with \`${FINISH_COMMAND}\`, or undo it with \`${ABORT_COMMAND}\`.`,
      });
    }
  }

  // 3. Encryption at rest (`dataEncryption`).
  if (source.dataEncryption !== undefined || destination.dataEncryption !== undefined) {
    refusals.push({
      code: "data-encryption-enabled",
      message:
        "This environment has encryption at rest (`dataEncryption`) enabled, which game runtime migration does not support yet.",
      hint: "Turn off `dataEncryption` in opscrew/plan.yaml and run `opscrew provision` first, or keep the current game runtime.",
    });
  }

  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const deployedRuntime = source.deployment.gameRuntime;
  const switchMerged =
    gameServerMigrationOf(source) === undefined &&
    deployedRuntime !== undefined &&
    deployedRuntime !== fromRuntime;

  // 4. Runtime must actually change, and the switch must not already be merged on the deploy branch.
  if (switchMerged) {
    refusals.push({
      code: "switch-merged",
      message: `The deploy branch's plan already switched gameServer.runtime to "${fromRuntime}", while its deployment record shows "${deployedRuntime}" is still deployed, so the deploy branch no longer holds the old ${runtimeLabel(deployedRuntime)} settings.`,
      hint: `Set \`game.runtime: ${deployedRuntime}\` back in opscrew/declared.yaml, run \`opscrew design\`, and merge that first. Then switch \`game.runtime\` back to \`${fromRuntime}\`, run \`opscrew design\`, and run \`${MIGRATE_COMMAND}\` before merging.`,
    });
  } else if (fromRuntime === toRuntime) {
    const other = fromRuntime === "docker" ? "linuxgsm" : "docker";
    refusals.push({
      code: "same-runtime",
      message: `Both the deployed plan and the working copy use gameServer.runtime "${fromRuntime}", so the plan does not change the runtime.`,
      hint: `Set \`game.runtime: ${other}\` in opscrew/declared.yaml and run \`opscrew design\` (or update gameServer.runtime in opscrew/plan.yaml), then run \`${MIGRATE_COMMAND}\` again. If you already merged the runtime switch before migrating, set \`game.runtime: ${other}\` back in opscrew/declared.yaml, run \`opscrew design\`, merge that, then switch again and run \`${MIGRATE_COMMAND}\` before merging.`,
    });
  }

  // 5. No non-runtime changes in the same migration plan (plan.md D1).
  if (!switchMerged && fromRuntime !== toRuntime) {
    const extraChanges = nonRuntimePlanDiff(source, destination);
    if (extraChanges.length > 0) {
      refusals.push({
        code: "extra-plan-changes",
        message: `The plan changes more than the game runtime (${extraChanges.join(", ")}); memory, ports, query, backup limits, actions, and other settings cannot change in the same migration.`,
        hint: `Revert ${extraChanges.join(", ")} in opscrew/plan.yaml so only the runtime switches, run \`${MIGRATE_COMMAND}\` and \`${FINISH_COMMAND}\`, then apply those changes with \`opscrew provision\`.`,
      });
    }
  }

  // 6. Docker side layout checks (agent enabled, appDataPath === "/data", console === "linuxgsm").
  const dockerPlan =
    fromRuntime === "docker" ? source : toRuntime === "docker" ? destination : undefined;
  const nativePlan =
    fromRuntime === "linuxgsm" ? source : toRuntime === "linuxgsm" ? destination : undefined;

  if (dockerPlan !== undefined) {
    const dockerAgent = gameServerAgentOf(dockerPlan);
    if (dockerAgent === undefined) {
      refusals.push({
        code: "docker-agent-disabled",
        message:
          "The Docker side must have `gameServer.agent.enabled: true` so OpsCrew manages its shared `/data` folder and bounds.",
        hint: "Enable `gameServer.agent` with `appDataPath: /data` and `console: linuxgsm` in opscrew/plan.yaml (and run `opscrew provision` if changing the running Docker source), then try again.",
      });
    } else {
      if (normalizeContainerPath(dockerAgent.appDataPath) !== DOCKER_LINUXGSM_HOME) {
        refusals.push({
          code: "docker-app-data-path",
          message: `The Docker side sets gameServer.agent.appDataPath to "${dockerAgent.appDataPath}", not "${DOCKER_LINUXGSM_HOME}" (LinuxGSM's Docker home).`,
          hint: `Use a docker-linuxgsm image with \`appDataPath: ${DOCKER_LINUXGSM_HOME}\` in opscrew/plan.yaml before migrating.`,
        });
      }
      if (dockerAgent.console !== "linuxgsm") {
        refusals.push({
          code: "docker-console-not-linuxgsm",
          message: `The Docker side sets gameServer.agent.console to "${dockerAgent.console ?? "attach"}", not "linuxgsm".`,
          hint: "Set `gameServer.agent.console: linuxgsm` in opscrew/plan.yaml (with a docker-linuxgsm image), then try again.",
        });
      }
    }
  }

  // 7. Native serverScript and denylist (`hytserver`).
  const serverScript = nativePlan !== undefined ? linuxGsmOf(nativePlan)?.serverScript : undefined;
  if (nativePlan !== undefined && serverScript === undefined) {
    refusals.push({
      code: "missing-server-script",
      message: "The native LinuxGSM side has no `gameServer.linuxgsm.serverScript` configured.",
      hint: "Set `gameServer.linuxgsm.serverScript` (for example `armarserver` or `vhserver`) in opscrew/plan.yaml, then try again.",
    });
  }
  if (serverScript !== undefined && isGameMigrationDenied(serverScript)) {
    refusals.push({
      code: "denied-game",
      message: `Game "${serverScript}" is on the migration denylist because its saved credentials depend on /etc/machine-id and cannot be moved between Docker and native LinuxGSM.`,
      hint: `Keep "${serverScript}" on its current runtime, or set up a fresh server on the target runtime instead of migrating in place.`,
    });
  }

  // 8. Docker destination requires `app.build.builder: own-dockerfile` and the Dockerfile on disk.
  if (toRuntime === "docker") {
    const dockerfilePath = ctx.dockerfilePath ?? destination.app.dockerfile;
    if (destination.app.build?.builder !== "own-dockerfile") {
      refusals.push({
        code: "docker-destination-dockerfile",
        message: `A Docker destination must build from your repository's own Dockerfile (\`app.build.builder: own-dockerfile\`), not "${destination.app.build?.builder ?? "unset"}".`,
        hint: "Add a two-line Dockerfile based on the LinuxGSM image (see docs/guide/game-server-agent.md), run `opscrew analyze` and `opscrew design`, then run `opscrew game migrate` again.",
      });
    } else if (ctx.dockerfileExists === false) {
      refusals.push({
        code: "docker-destination-dockerfile",
        message: `The Docker destination's Dockerfile ("${dockerfilePath}") is missing from this repository (or points outside it).`,
        hint: `Create "${dockerfilePath}" inside the repository with your LinuxGSM image (see docs/guide/game-server-agent.md), commit it, then run \`${MIGRATE_COMMAND}\` again.`,
      });
    }
  }

  // 8b. Native destination cannot run image-based processes (enabled workers, enabled cron jobs,
  //     releaseCommand, or preview seed; matches `renderCompose` in `@opscrew/iac-templates`).
  if (toRuntime === "linuxgsm") {
    const enabledWorkers = destination.processes.workers.filter((w) => w.enabled);
    const enabledCron = destination.processes.cron.filter((c) => c.enabled);
    const releaseCommand = destination.app.releaseCommand;
    const previewSeed = destination.environment?.previews?.seed;
    const items: string[] = [];
    const nonRuntimeRemovals: string[] = [];
    const workerNames = enabledWorkers.map((w) => `"${w.name}"`).join(", ");
    if (enabledWorkers.length > 0) {
      items.push(enabledWorkers.length === 1 ? `worker ${workerNames}` : `workers ${workerNames}`);
    }
    if (enabledCron.length > 0) {
      const names = enabledCron.map((c) => `"${c.name}"`).join(", ");
      items.push(enabledCron.length === 1 ? `cron job ${names}` : `cron jobs ${names}`);
      nonRuntimeRemovals.push(
        `remove ${names} from \`processes.cron\` (or set \`enabled: false\`)`,
      );
    }
    if (releaseCommand !== undefined) {
      items.push(`release command (\`app.releaseCommand\`)`);
      nonRuntimeRemovals.push("remove `app.releaseCommand`");
    }
    // `null` says that previews get no seed.
    if (typeof previewSeed === "string") {
      items.push(`preview seed (\`environment.previews.seed\`)`);
      nonRuntimeRemovals.push("remove `environment.previews.seed`");
    }
    if (items.length > 0) {
      const workerRemoval =
        enabledWorkers.length > 0
          ? `remove ${workerNames} from \`processes.workers\` (or set \`enabled: false\`)`
          : undefined;
      const hint =
        nonRuntimeRemovals.length === 0
          ? `In opscrew/declared.yaml and opscrew/plan.yaml, ${workerRemoval}, then run \`${MIGRATE_COMMAND}\` again.`
          : `Set \`game.runtime\` back to \`docker\`, ${nonRuntimeRemovals.join("; ")}, run \`opscrew design\` and \`opscrew provision\`, then switch \`game.runtime\` to \`linuxgsm\`${workerRemoval !== undefined ? ` and ${workerRemoval}` : ""} and run \`${MIGRATE_COMMAND}\` again.`;
      refusals.push({
        code: "native-image-processes",
        message: `Bare-metal LinuxGSM has no app image, so the destination plan cannot keep ${items.join(", ")}.`,
        hint,
      });
    }
  }

  // 9. Native destination cannot share a server (`target.shares` or other OpsCrew apps).
  if (toRuntime === "linuxgsm") {
    const sharedWith =
      (destination.target.provider === "own" ? destination.target.shares?.app : undefined) ??
      (source.target.provider === "own" ? source.target.shares?.app : undefined);
    const others = (ctx.otherApps ?? []).filter((name) => name !== destination.app.name);
    if (sharedWith !== undefined) {
      refusals.push({
        code: "shared-native-destination",
        message: `A native LinuxGSM destination needs a server of its own, but this app shares "${sharedWith}"'s server (\`target.shares\`).`,
        hint: `Move this app to a server of its own first with \`${RETARGET_COMMAND} --to <provider>\`, then run \`${MIGRATE_COMMAND}\` there.`,
      });
    } else if (others.length > 0) {
      refusals.push({
        code: "shared-native-destination",
        message: `A native LinuxGSM destination needs a server of its own, but this server also runs other OpsCrew apps (${others.join(", ")}).`,
        hint: `Move this app to a server of its own first with \`${RETARGET_COMMAND} --to <provider>\`, then run \`${MIGRATE_COMMAND}\` there.`,
      });
    }
  }

  // 10. Query & public ports checks (FR-9212).
  const srcAgent = gameServerAgentOf(source);
  const dstAgent = gameServerAgentOf(destination);
  const srcQuery = srcAgent?.query;
  const dstQuery = dstAgent?.query;
  if (srcQuery === undefined || dstQuery === undefined) {
    refusals.push({
      code: "query-not-configured",
      message:
        "Game runtime migration requires `gameServer.agent.query` (protocol: a2s, port) on both plans so OpsCrew can verify the world before and after the move.",
      hint: "Add `gameServer.agent.query: { protocol: a2s, port: <query-port> }` to opscrew/plan.yaml (and provision it on the source first), then try again.",
    });
  } else if (srcQuery.protocol !== dstQuery.protocol || srcQuery.port !== dstQuery.port) {
    // Explicit equality check (in addition to nonRuntimePlanDiff) so changing query is always
    // caught even before inspecting or probing.
    const alreadyListed = refusals.some(
      (r) => r.code === "extra-plan-changes" && r.message.includes("gameServer.agent.query"),
    );
    if (!alreadyListed) {
      refusals.push({
        code: "extra-plan-changes",
        message: `gameServer.agent.query changed from ${srcQuery.protocol}:${srcQuery.port} to ${dstQuery.protocol}:${dstQuery.port}; the query port cannot change during a runtime migration.`,
        hint: `Keep \`gameServer.agent.query: { protocol: ${srcQuery.protocol}, port: ${srcQuery.port} }\` in opscrew/plan.yaml during the migration, finish with \`${FINISH_COMMAND}\`, then change it with \`opscrew provision\`.`,
      });
    }
  }

  const publicPorts = destination.app.publicPorts ?? [];
  const mappedPorts = publicPorts.filter(
    (p) => p.containerPort !== undefined && p.containerPort !== p.port,
  );
  if (mappedPorts.length > 0) {
    refusals.push({
      code: "public-port-mismatch",
      message: `Public ports ${mappedPorts.map(formatPublicPort).join(", ")} set containerPort different from port; a native game can only advertise the port it binds.`,
      hint: "Update `app.publicPorts` in opscrew/plan.yaml so every port uses the same `containerPort` as `port` (or omit `containerPort`), run `opscrew provision`, then migrate.",
    });
  } else if (srcQuery !== undefined) {
    const queryInPublic = publicPorts.some(
      (p) =>
        p.protocol === "udp" &&
        p.port === srcQuery.port &&
        (p.containerPort === undefined || p.containerPort === p.port),
    );
    if (!queryInPublic) {
      refusals.push({
        code: "public-port-mismatch",
        message: `The A2S query port ${srcQuery.port}/udp is not listed in \`app.publicPorts\` with containerPort equal to port.`,
        hint: `Add \`{ port: ${srcQuery.port}, protocol: udp }\` to \`app.publicPorts\` in opscrew/plan.yaml and run \`opscrew provision\`, then try again.`,
      });
    }
  }

  return refusals;
}

/**
 * Evaluates all FR-9212 refusals, combining static plan checks with server inspection and A2S
 * baseline results.
 */
export function evaluateGameMigrationRefusals(
  ctx: GameMigrationRefusalContext,
): GameMigrationRefusal[] {
  const refusals = evaluatePlanRefusals(ctx);
  const { source, destination, inspect, baseline } = ctx;
  const fromRuntime: GameMigrationRuntime = gameServerRuntimeOf(source);
  const toRuntime: GameMigrationRuntime = gameServerRuntimeOf(destination);
  const nativePlan =
    fromRuntime === "linuxgsm" ? source : toRuntime === "linuxgsm" ? destination : undefined;
  const serverScript = nativePlan !== undefined ? linuxGsmOf(nativePlan)?.serverScript : undefined;
  const appName = destination.app.name;
  const dstAgent = gameServerAgentOf(destination);
  const srcAgent = gameServerAgentOf(source);

  if (inspect !== undefined) {
    // Source readability & presence (fail-closed per T9204 B2).
    if (inspect.source.status !== "present") {
      const fromRoot =
        fromRuntime === "docker"
          ? gameMigrateDockerRoot(appName, srcAgent?.dataDir ?? "data")
          : gameMigrateNativeRoot(appName);
      refusals.push({
        code: "source-layout-missing",
        message:
          inspect.source.status === "link"
            ? `The source game folder (${fromRoot}) is a symbolic link, which OpsCrew refuses to migrate.`
            : `The source game folder (${fromRoot}) does not exist on the server.`,
        hint: "Check that the game server is installed and running in its expected OpsCrew folder, then try again.",
      });
    } else if (inspect.source.unreadable) {
      refusals.push({
        code: "source-unreadable",
        message: `OpsCrew could not read all files in the source game folder (errors in: ${inspect.source.readErrors.join(", ")}).`,
        hint: "Check file ownership and permissions under the source game folder on the server so its runtime owner can read every file, then try again.",
      });
    } else {
      // Source layout completeness: config-lgsm/<script>/ and non-empty serverfiles.
      const serverfiles = inspect.source.entries.find((e) => e.name === "serverfiles");
      if (
        serverfiles === undefined ||
        serverfiles.kind !== "dir" ||
        (serverfiles.files === 0 && serverfiles.bytes === 0)
      ) {
        refusals.push({
          code: "source-layout-missing",
          message:
            "The source game folder has no non-empty `serverfiles/` directory, so there is no installed game to migrate.",
          hint: "Verify the game is installed and has started at least once under `serverfiles/`, then try again.",
        });
      }

      const expectedConfigRel =
        fromRuntime === "docker"
          ? `config-lgsm/${serverScript ?? "<script>"}/`
          : `lgsm/config-lgsm/${serverScript ?? "<script>"}/`;
      const configEntry =
        fromRuntime === "docker"
          ? inspect.source.entries.find((e) => e.name === "config-lgsm")
          : (inspect.source.entries.find((e) => e.name === "lgsm/config-lgsm") ??
            inspect.source.entries.find((e) => e.name === "lgsm"));
      const missingConfigDir =
        ctx.sourceHasScriptConfigDir === false ||
        configEntry === undefined ||
        configEntry.kind !== "dir" ||
        configEntry.files === 0;
      if (missingConfigDir) {
        refusals.push({
          code: "source-layout-missing",
          message: `The source game folder is missing \`${expectedConfigRel}\`, so OpsCrew cannot confirm a LinuxGSM layout for this game.`,
          hint: `Verify the game uses LinuxGSM and that \`${expectedConfigRel}\` exists (start the game once if it has never booted), then try again.`,
        });
      }
    }

    // Docker image compatibility check (always for Docker source; on second run for Docker dest).
    const shouldCheckImage =
      fromRuntime === "docker" || (toRuntime === "docker" && ctx.verifyDestinationImage === true);
    if (shouldCheckImage) {
      const env = inspect.imageEnv;
      const imageGameServer = env.GAMESERVER;
      if (!imageGameServer) {
        refusals.push({
          code: "docker-image-incompatible",
          message:
            "The Docker image does not set `GAMESERVER`, so OpsCrew cannot confirm it is a compatible docker-linuxgsm image.",
          hint: "Use a `gameservermanagers/gameserver` (docker-linuxgsm) image that sets `GAMESERVER` and the standard `/data` `LGSM_*` paths, then try again.",
        });
      } else if (serverScript !== undefined && imageGameServer !== serverScript) {
        refusals.push({
          code: "game-script-mismatch",
          message: `The Docker image runs "${imageGameServer}" (\`GAMESERVER\`), which does not match the native plan's \`serverScript\` "${serverScript}".`,
          hint: "Both sides must run the same game: update `gameServer.linuxgsm.serverScript` in opscrew/plan.yaml or your Dockerfile so both name the same LinuxGSM script, then try again.",
        });
      }

      const mismatchedEnv: string[] = [];
      for (const [key, expectedVal] of Object.entries(DOCKER_LINUXGSM_ENV_PATHS)) {
        const actual = env[key];
        if (actual !== expectedVal) {
          mismatchedEnv.push(`${key}=${actual ?? "(unset)"} (expected ${expectedVal})`);
        }
      }
      if (mismatchedEnv.length > 0) {
        refusals.push({
          code: "docker-image-incompatible",
          message: `The Docker image does not match docker-linuxgsm's standard layout paths: ${mismatchedEnv.join("; ")}.`,
          hint: "Use a standard `docker-linuxgsm` image with `/data` `LGSM_*` paths (see docs/guide/game-server-agent.md), then try again.",
        });
      }
    }

    // Native source crontab check (FR-9212).
    if (fromRuntime === "linuxgsm" && inspect.source.hasCrontab) {
      const user = linuxGsmUser(appName);
      refusals.push({
        code: "native-crontab-present",
        message: `The native game user "${user}" has a crontab, which could restart the game while OpsCrew holds it stopped during the move.`,
        hint: `Inspect it with \`sudo crontab -u ${user} -l\`, remove or disable its jobs (for example with \`sudo crontab -u ${user} -r\`), then run \`${MIGRATE_COMMAND}\` again.`,
      });
    }

    // Source running check (FR-9212).
    if (fromRuntime === "docker") {
      const appContainer = inspect.containers.find((c) => c.service === "app");
      if (appContainer === undefined || appContainer.state !== "running") {
        refusals.push({
          code: "source-not-running",
          message:
            'The source Docker game container ("app") is not running, so OpsCrew cannot take a live A2S baseline to compare after the move.',
          hint: `Start the game first with \`opscrew start\`, wait until it is online, then run \`${MIGRATE_COMMAND}\` again.`,
        });
      }
    } else if (inspect.unit === undefined || inspect.unit.activeState !== "active") {
      const unit = linuxGsmUnitName(appName);
      refusals.push({
        code: "source-not-running",
        message: `The source native game unit (${unit}) is not running, so OpsCrew cannot take a live A2S baseline to compare after the move.`,
        hint: `Start the game first with \`opscrew start\` (or \`sudo systemctl start ${unit}\`), wait until it is online, then run \`${MIGRATE_COMMAND}\` again.`,
      });
    }

    // Destination folder state check (FR-9212).
    const toRoot =
      toRuntime === "docker"
        ? gameMigrateDockerRoot(appName, dstAgent?.dataDir ?? "data")
        : gameMigrateNativeRoot(appName);
    if (inspect.destination.state === "earlier-attempt") {
      const attemptLabel = inspect.destination.earlierAttemptId
        ? ` (${inspect.destination.earlierAttemptId})`
        : "";
      refusals.push({
        code: "destination-earlier-attempt",
        message: `The destination folder (${toRoot}) holds a copy from an earlier migration attempt${attemptLabel}.`,
        hint: `Remove the earlier attempt's copy with \`${DISCARD_COMMAND}\`, then run \`${MIGRATE_COMMAND}\` again.`,
      });
    } else if (inspect.destination.state === "other-files") {
      refusals.push({
        code: "destination-not-empty",
        message: `The destination folder (${toRoot}) already holds files; OpsCrew never merges a migration into an existing folder.`,
        hint: `Move or back up the files in ${toRoot} away so the folder is empty or absent, then run \`${MIGRATE_COMMAND}\` again.`,
      });
    } else if (inspect.destination.state === "link") {
      refusals.push({
        code: "destination-symlink",
        message: `The destination path (${toRoot}) or one of its parent folders is a symbolic link, which OpsCrew refuses.`,
        hint: `Replace the symbolic link at ${toRoot} with a normal directory (or remove it), then try again.`,
      });
    }

    // Disk space check (FR-9212, R5).
    if (fromRuntime !== toRuntime && serverScript !== undefined) {
      const disk = evaluateDiskSpace(
        source,
        destination,
        inspect,
        fromRuntime,
        toRuntime,
        serverScript,
      );
      if (!disk.sufficient) {
        const carriedLabel = disk.isUpperBoundEstimate
          ? `${sizeText(disk.carriedBytes)} carried upper-bound estimate`
          : `${sizeText(disk.carriedBytes)} carried set`;
        const detail = disk.sameFilesystem
          ? `${disk.backupMountPoint} (${disk.backupFilesystem}) has ${sizeText(disk.backupFreeBytes)} free, but the move needs ${sizeText(disk.backupNeededBytes)} (twice the ${carriedLabel} plus ${sizeText(disk.reserveBytes)} reserve)`
          : `backup (${disk.backupMountPoint}) has ${sizeText(disk.backupFreeBytes)} free (needs ${sizeText(disk.backupNeededBytes)}), destination (${disk.destMountPoint}) has ${sizeText(disk.destFreeBytes)} free (needs ${sizeText(disk.destNeededBytes)})`;
        refusals.push({
          code: "insufficient-disk-space",
          message: `Not enough free disk space for the migration: ${detail}.`,
          hint: "Free up disk space on the server (or resize the server disk), then run `opscrew game migrate` again.",
        });
      }
    }

    // Links leaving home (FR-9212).
    if (inspect.source.linksOutside.length > 0) {
      refusals.push({
        code: "links-outside-home",
        message: `Carried symbolic links point outside the game home: ${inspect.source.linksOutside.join(", ")}.`,
        hint: "Remove those symbolic links or point them at targets inside the game home, then try again.",
      });
    }

    // Special files / hard links (FR-9223, T9204).
    const unsupportedParts: string[] = [];
    if (inspect.source.hardLinks.length > 0) {
      unsupportedParts.push(`hard links (${inspect.source.hardLinks.join(", ")})`);
    }
    if (inspect.source.devices.length > 0) {
      unsupportedParts.push(`devices (${inspect.source.devices.join(", ")})`);
    }
    if (inspect.source.fifos.length > 0) {
      unsupportedParts.push(`FIFOs (${inspect.source.fifos.join(", ")})`);
    }
    if (inspect.source.sockets.length > 0) {
      unsupportedParts.push(`sockets (${inspect.source.sockets.join(", ")})`);
    }
    if (unsupportedParts.length > 0) {
      refusals.push({
        code: "unsupported-file-types",
        message: `The carried set contains files that cannot be safely archived and moved: ${unsupportedParts.join("; ")}.`,
        hint: "Remove those special files or replace hard links with regular files inside the game home, then try again.",
      });
    }

    // Layout collisions (T9204 B4).
    if (inspect.source.collisions.length > 0) {
      refusals.push({
        code: "layout-collision",
        message: `Entries in the source home collide with reserved destination paths: ${inspect.source.collisions.join(", ")}.`,
        hint: `Move or remove ${inspect.source.collisions.join(", ")} from the source game home, then try again.`,
      });
    }

    // Filenames with control characters (T9204 B1).
    if (inspect.source.unsafeNameCount > 0) {
      refusals.push({
        code: "unsafe-filenames",
        message: `The source game home contains ${inspect.source.unsafeNameCount} filename(s) with control characters (such as newlines or tabs).`,
        hint: "Rename or remove files with control characters in their names under the source game home, then try again.",
      });
    }

    // Old absolute home path in carried text files (FR-9212).
    if (inspect.source.oldPathFiles.length > 0) {
      const oldHome =
        fromRuntime === "docker" ? DOCKER_LINUXGSM_HOME : gameMigrateNativeRoot(appName);
      refusals.push({
        code: "old-paths-in-config",
        message: `Carried text files name the old home's absolute path (${oldHome}): ${inspect.source.oldPathFiles.join(", ")}.`,
        hint: `Replace "${oldHome}" in those files with a relative path (or the destination path), then run \`${MIGRATE_COMMAND}\` again.`,
      });
    }

    // Destination agent paths (`worldDir`, `writableConfigs`, `buildMarkerPath`) must exist in the
    // carried set after renames (FR-9212).
    if (dstAgent !== undefined && fromRuntime !== toRuntime && serverScript !== undefined) {
      const agentPaths: { label: string; agentPath: string; home?: boolean }[] = [];
      if (dstAgent.worldDir !== undefined) {
        agentPaths.push({ label: "gameServer.agent.worldDir", agentPath: dstAgent.worldDir });
      }
      for (const cfg of dstAgent.writableConfigs ?? []) {
        agentPaths.push({
          label: `gameServer.agent.writableConfigs (${cfg.path})`,
          agentPath: cfg.path,
          home: gameConfigRoot(cfg) === "home",
        });
      }
      if (dstAgent.updateLimits?.buildMarkerPath !== undefined) {
        agentPaths.push({
          label: "gameServer.agent.updateLimits.buildMarkerPath",
          agentPath: dstAgent.updateLimits.buildMarkerPath,
        });
      }

      const sourceTopNames = new Set(
        inspect.source.entries.map((e) => e.name.split("/")[0] ?? e.name),
      );
      for (const item of agentPaths) {
        const norm = normalizeGameRelativePath(item.agentPath);
        // A `root: home` entry's path starts in the game's home folder already (feature 089).
        const destHomePath =
          toRuntime === "linuxgsm" && item.home !== true ? `serverfiles/${norm}` : norm;
        const srcHomePath = carriedPath(toRuntime, fromRuntime, destHomePath, serverScript);
        const srcTop = srcHomePath?.split("/")[0];

        let missing = false;
        if (srcHomePath === null || srcTop === undefined || !sourceTopNames.has(srcTop)) {
          missing = true;
        } else if (ctx.existingCarriedPaths !== undefined) {
          missing = !ctx.existingCarriedPaths.has(srcHomePath);
        } else if (
          toRuntime === "linuxgsm" &&
          (norm === "serverfiles" || norm.startsWith("serverfiles/"))
        ) {
          // Native agent's data root is already `serverfiles`, so keeping Docker's `serverfiles/...`
          // prefix points at `serverfiles/serverfiles/...`.
          missing = true;
        }

        if (missing) {
          const suggested =
            toRuntime === "linuxgsm" && norm.startsWith("serverfiles/")
              ? norm.slice("serverfiles/".length)
              : toRuntime === "docker" && !norm.startsWith("serverfiles/")
                ? `serverfiles/${norm}`
                : undefined;
          const rootNote = item.home
            ? "with root: home the path starts in the game user's home folder"
            : toRuntime === "linuxgsm"
              ? "on native LinuxGSM the agent's data root is `serverfiles`"
              : "in Docker the agent's data root is `/data` (the game home)";
          refusals.push({
            code: "agent-paths-not-carried",
            message: `Destination agent path ${item.label} ("${item.agentPath}") does not match anything in the carried set after renames (${rootNote}).`,
            hint:
              suggested !== undefined
                ? `Update ${item.label} in opscrew/plan.yaml to "${suggested}" (or another path present in the carried set), then try again.`
                : `Update ${item.label} in opscrew/plan.yaml to a path inside the carried set, then try again.`,
          });
        }
      }
    }
  }

  // A2S baseline & advertised gamePort checks (FR-9212).
  if (baseline !== undefined) {
    if (!baseline.ok) {
      const qPort = srcAgent?.query?.port;
      refusals.push({
        code: "a2s-baseline-failed",
        message: `The running game did not answer A2S_INFO on ${qPort !== undefined ? `${qPort}/udp` : "the query port"} from this computer (${baseline.reason}).`,
        hint: "Check that the game server is online and that the firewall allows UDP traffic to the query port from this computer, then try again.",
      });
    } else if (baseline.baseline.gamePort !== undefined) {
      const advPort = baseline.baseline.gamePort;
      const publicPorts = destination.app.publicPorts ?? [];
      const ok = publicPorts.some(
        (p) => p.port === advPort && (p.containerPort === undefined || p.containerPort === p.port),
      );
      if (!ok) {
        refusals.push({
          code: "public-port-mismatch",
          message: `The running game advertises port ${advPort} in A2S_INFO, which is not in \`app.publicPorts\` with containerPort equal to port.`,
          hint: `Add port ${advPort} to \`app.publicPorts\` in opscrew/plan.yaml (with containerPort equal to port) and run \`opscrew provision\`, then try again.`,
        });
      }
    }
  }

  return refusals;
}

/**
 * Throws a plain-English `OpsCrewError("PHASE_PRECONDITION")` when `refusals` is non-empty,
 * combining all refusal messages and next steps while guaranteeing nothing was changed.
 */
export function assertNoGameMigrationRefusals(refusals: readonly GameMigrationRefusal[]): void {
  if (refusals.length === 0) return;
  const first = refusals[0];
  if (refusals.length === 1 && first !== undefined) {
    throw refused(first.message, first.hint);
  }
  const message =
    `Cannot start the game runtime migration (${refusals.length} issues found):\n` +
    refusals.map((r) => `- ${r.message}`).join("\n") +
    "\nNothing was changed.";
  const hint = refusals.map((r) => `- ${r.hint}`).join("\n");
  throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
}
