/**
 * The side effects the session reads through, injected so tests use a temp folder and a fake
 * clock: the agent's mounted files (read-only, under `/run/opscrew/`) and its timers.
 */

/** Where Compose mounts the app's env files, one by one and read-only. */
export const ENV_DIR = "/run/opscrew/env";

/** Where Compose mounts the deploy's `.deploy-progress`, read-only. */
export const PROGRESS_FILE = "/run/opscrew/deploy-progress";

/** Where Compose mounts the deploy's `.deploy-output` (its last 256 KiB), read-only. */
export const OUTPUT_FILE = "/run/opscrew/deploy-output";

/**
 * Where Compose mounts the autoscaling controller's `.controllers/active-workers`, read-only, for an
 * app whose workers scale: per worker, a file with the servers whose copy may run, and nothing else.
 */
export const ACTIVE_WORKERS_DIR = "/run/opscrew/active-workers";

/** The agent's only access to files: it reads, never writes. Paths are absolute. */
export interface AgentFiles {
  readdir(path: string): Promise<string[]>;
  /** Fails for anything but a regular file. */
  stat(path: string): Promise<{ mtimeMs: number; size: number }>;
  /** The file's text, as UTF-8. */
  readFile(path: string): Promise<string>;
}

/** The memory of the server the agent runs on, in bytes. */
export interface HostMemory {
  total: number;
  /** What programs can still take, the page cache the kernel would give up included. */
  available: number;
}

/** Stops a timer {@link Clock} started. */
export type StopTimer = () => void;

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Calls `run` every `ms` until stopped. */
  every(ms: number, run: () => void): StopTimer;
  /** Calls `run` once after `ms` unless stopped first. */
  after(ms: number, run: () => void): StopTimer;
}
