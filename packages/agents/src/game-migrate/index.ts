/**
 * Moving a game server between Docker (`docker-linuxgsm`) and native LinuxGSM on the same server
 * (`opscrew game migrate`, feature 092).
 */
export {
  type GameMigrationInProgress,
  gameMigrationInProgress,
  hasGameMigration,
  requireNoGameMigration,
} from "./guard";
export {
  dockerServicesMountingGameData,
  type GameMigrateGitHubReader,
  type LoadedMigrationPlans,
  loadMigrationPlans,
  nonRuntimePlanDiff,
  RUNTIME_FIELDS as GAME_MIGRATE_RUNTIME_FIELDS,
  readDestinationPlan,
  readSourcePlanFromBranch,
  stripRuntimeFields as stripGameMigrateRuntimeFields,
} from "./plans";
export {
  buildGameMigrationPreview,
  formatGameMigrationPreview,
  type GameMigrationPreview,
  type PreviewCarriedEntry,
  type PreviewGameMigrationOptions,
  type PreviewGameMigrationResult,
  type PreviewPortRow,
  type PreviewRenamedEntry,
  type PreviewSkippedEntry,
  previewGameMigration,
} from "./preview";
export {
  type A2SBaselineProbe,
  type A2SBaselineProbeOutcome,
  type A2SBaselineResult,
  assertNoGameMigrationRefusals,
  type CarriedByteAccounting as GameMigrationCarriedByteAccounting,
  computeCarriedByteAccounting as computeGameMigrationCarriedByteAccounting,
  computeCarriedBytes as computeGameMigrationDiskUpperBoundBytes,
  type DiskSpaceCheck as GameMigrationDiskSpaceCheck,
  diskReserveBytes as gameMigrationDiskReserveBytes,
  evaluateDiskSpace as evaluateGameMigrationDiskSpace,
  evaluateGameMigrationRefusals,
  evaluatePlanRefusals as evaluateGameMigrationPlanRefusals,
  type GameMigrationRefusal,
  type GameMigrationRefusalCode,
  type GameMigrationRefusalContext,
} from "./refusals";
export {
  ABORT_COMMAND as GAME_MIGRATE_ABORT_COMMAND,
  DISCARD_COMMAND as GAME_MIGRATE_DISCARD_COMMAND,
  type DowntimeEstimate as GameMigrationDowntimeEstimate,
  estimateDowntime as estimateGameMigrationDowntime,
  FINISH_COMMAND as GAME_MIGRATE_FINISH_COMMAND,
  formatDowntimeEstimate as formatGameMigrationDowntimeEstimate,
  formatPublicPort as formatGameMigrationPublicPort,
  GAME_START_TIMEOUT_SECONDS,
  MIGRATE_COMMAND as GAME_MIGRATE_COMMAND,
  MIGRATION_COPY_RATE_BYTES_PER_SEC,
  MIN_DISK_RESERVE_MB as GAME_MIGRATE_MIN_DISK_RESERVE_MB,
  runtimeLabel as gameMigrationRuntimeLabel,
} from "./texts";
