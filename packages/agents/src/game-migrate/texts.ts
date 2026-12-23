import type { GameMigrationRuntime } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";

/** Command that runs or continues a game runtime migration. */
export const MIGRATE_COMMAND = "opscrew game migrate";
/** Command that deletes the old runtime's data and move backup after cutover. */
export const FINISH_COMMAND = "opscrew game migrate --finish";
/** Command that restores the source runtime before `--finish`. */
export const ABORT_COMMAND = "opscrew game migrate --abort";
/** Command that deletes an aborted or rolled-back attempt's destination copy. */
export const DISCARD_COMMAND = "opscrew game migrate --discard";
/** Command that moves an app to a dedicated server of its own. */
export const RETARGET_COMMAND = "opscrew retarget";

/** Conservative local copy throughput used for the downtime estimate (50 MB/s per pass, R5). */
export const MIGRATION_COPY_RATE_BYTES_PER_SEC = 50 * 1024 * 1024;

/** Maximum time waited for the destination game to start and answer checks (15 minutes, FR-9251). */
export const GAME_START_TIMEOUT_SECONDS = 15 * 60;

/** Minimum free disk reserve in MiB on top of the migration copies (R5). */
export const MIN_DISK_RESERVE_MB = 1024;

/** Plain-English label for a game runtime. */
export function runtimeLabel(runtime: GameMigrationRuntime): string {
  return runtime === "docker" ? "Docker (docker-linuxgsm)" : "native LinuxGSM";
}

/** Formats a byte count in plain words (`512 bytes`, `16.0 KB`, `52.4 MB`, `5.1 GB`). */
export function sizeText(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(value)} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}

/** Pluralizes `file` / `files` cleanly. */
export function filesText(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

export interface DowntimeEstimate {
  readonly copySeconds: number;
  readonly startTimeoutSeconds: number;
  readonly totalSeconds: number;
}

/**
 * Estimates downtime for two local copies of `carriedBytes` at 50 MB/s per pass plus the 15-minute
 * game startup timeout (research.md R5). Always presented to the user explicitly labelled as an
 * estimate.
 */
export function estimateDowntime(carriedBytes: number): DowntimeEstimate {
  const safeBytes = Math.max(0, carriedBytes);
  const copySeconds =
    safeBytes === 0 ? 0 : Math.ceil((2 * safeBytes) / MIGRATION_COPY_RATE_BYTES_PER_SEC);
  return {
    copySeconds,
    startTimeoutSeconds: GAME_START_TIMEOUT_SECONDS,
    totalSeconds: copySeconds + GAME_START_TIMEOUT_SECONDS,
  };
}

/** Formats a duration in seconds as `X minutes Y seconds` or `X seconds`. */
export function formatSeconds(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  if (mins === 0) return `${secs} ${secs === 1 ? "second" : "seconds"}`;
  const minPart = `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  if (secs === 0) return minPart;
  return `${minPart} ${secs} ${secs === 1 ? "second" : "seconds"}`;
}

/** Formats an estimated total duration explicitly labelled as an estimate. */
export function formatDowntimeEstimate(estimate: DowntimeEstimate): string {
  const totalMinutes = Math.max(1, Math.ceil(estimate.totalSeconds / 60));
  const unit = totalMinutes === 1 ? "minute" : "minutes";
  return `~${totalMinutes} ${unit} (estimate)`;
}

/** Formats a public port as `<port>/<proto>` (or `<port>/<proto> -> <containerPort>` when mapped). */
export function formatPublicPort(entry: {
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly containerPort?: number | undefined;
}): string {
  const base = `${entry.port}/${entry.protocol}`;
  if (entry.containerPort !== undefined && entry.containerPort !== entry.port) {
    return `${base} -> ${entry.containerPort}/${entry.protocol}`;
  }
  return base;
}

/** Returns a standardized `PHASE_PRECONDITION` refusal that guarantees nothing was changed. */
export function refused(message: string, hint: string): OpsCrewError {
  const full = message.endsWith("Nothing was changed.")
    ? message
    : `${message} Nothing was changed.`;
  return new OpsCrewError("PHASE_PRECONDITION", full, { hint });
}
