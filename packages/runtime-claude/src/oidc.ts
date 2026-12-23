/**
 * Anthropic Workload Identity Federation via Claude Code's native `ANTHROPIC_IDENTITY_TOKEN_FILE`
 * (Feature 053 / Issue #79).
 *
 * OpsCrew writes a fresh GitHub Actions OIDC JWT (audience `https://api.anthropic.com`) to a
 * `0600` file under `$RUNNER_TEMP` (never inside the project checkout), refreshes it every two
 * minutes while the phase runs so Claude Code can mint and renew its own short-lived Anthropic
 * access tokens past the 10-minute mark, and removes the file when the phase ends or fails.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FetchLike } from "@opscrew/contracts";
import {
  ANTHROPIC_FEDERATION_CACHE_DIR_PREFIX,
  ANTHROPIC_IDENTITY_TOKEN_FILE_PREFIX,
  type AnthropicOidcConfig,
  errorMessage,
  fetchGitHubOidcToken,
  OpsCrewError,
  renameWithRetry,
  type SecretRegistrar,
} from "@opscrew/core";

/** Interval between background GitHub OIDC JWT refreshes (2 minutes). */
export const ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS = 2 * 60 * 1000;

export interface AnthropicOidcTokenFileOptions {
  readonly env: Record<string, string | undefined>;
  readonly config: AnthropicOidcConfig;
  /** Project checkout root; the token file and cache dir are never written inside this directory. */
  readonly projectRoot: string;
  readonly fetch?: FetchLike;
  readonly onSecret?: SecretRegistrar;
  /** Called with a plain-English warning when a background JWT refresh fails. */
  readonly onWarn?: (message: string) => void;
  /** Timeout (ms) per GitHub Actions OIDC token request. */
  readonly timeoutMs?: number;
  /** Refresh cadence in ms (defaults to {@link ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS}). */
  readonly refreshIntervalMs?: number;
}

export interface AnthropicOidcTokenFileHandle {
  /** Absolute path to the `0600` identity token file passed via `ANTHROPIC_IDENTITY_TOKEN_FILE`. */
  readonly filePath: string;
  /** Absolute path to the per-phase `0700` cache directory passed via `CLAUDE_CODE_FEDERATION_CACHE_DIR`. */
  readonly cacheDir: string;
  /** Stops background refreshes and deletes the token file and cache directory (idempotent). */
  stop(): Promise<void>;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(parent: string, candidate: string): boolean {
  const rel = path.relative(normalizePathForCompare(parent), normalizePathForCompare(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveRealOrAbsolute(dir: string): Promise<string> {
  const abs = path.resolve(dir);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

async function pickTokenDirectory(
  env: Record<string, string | undefined>,
  projectRoot: string,
): Promise<string> {
  const rootReal = await resolveRealOrAbsolute(projectRoot);
  const candidates = [env.RUNNER_TEMP?.trim(), tmpdir()].filter(
    (entry): entry is string => entry !== undefined && entry !== "",
  );
  for (const candidate of candidates) {
    const dir = path.resolve(candidate);
    if (isInsideOrEqual(projectRoot, dir)) continue;
    await mkdir(dir, { recursive: true });
    const dirReal = await resolveRealOrAbsolute(dir);
    if (isInsideOrEqual(rootReal, dirReal)) continue;
    return dirReal;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "Could not find a temporary directory outside the project checkout for ANTHROPIC_IDENTITY_TOKEN_FILE.",
    {
      hint: "Set RUNNER_TEMP to a directory outside your repository checkout.",
    },
  );
}

async function writeTokenAtomically(filePath: string, token: string, seq: number): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${seq}`;
  try {
    await writeFile(tmpPath, token, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {
      // Windows does not support POSIX chmod bits.
    });
    // The rename keeps the mode.
    await renameWithRetry(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Fetches an initial GitHub Actions OIDC JWT for `https://api.anthropic.com`, writes it with
 * `0600` permissions outside `projectRoot` (preferring `$RUNNER_TEMP`), and refreshes it every
 * two minutes until {@link AnthropicOidcTokenFileHandle.stop} is called.
 */
export async function startAnthropicOidcTokenFile(
  options: AnthropicOidcTokenFileOptions,
): Promise<AnthropicOidcTokenFileHandle> {
  const dir = await pickTokenDirectory(options.env, options.projectRoot);
  const audience = options.config.audience;
  const fetchOnce = () =>
    fetchGitHubOidcToken({
      env: options.env,
      audience,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });

  const initial = await fetchOnce();
  const suffix = randomBytes(12).toString("hex");
  const filePath = path.join(dir, `${ANTHROPIC_IDENTITY_TOKEN_FILE_PREFIX}${suffix}.jwt`);
  const cacheDir = path.join(dir, `${ANTHROPIC_FEDERATION_CACHE_DIR_PREFIX}${suffix}`);
  let seq = 0;
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await chmod(cacheDir, 0o700).catch(() => {
      // Windows does not support POSIX chmod bits.
    });
    await writeTokenAtomically(filePath, initial.token, ++seq);
  } catch (error) {
    await rm(filePath, { force: true }).catch(() => {});
    await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let due = false;
  const refresh = () => {
    if (stopped) return;
    if (inFlight !== undefined) {
      // Never dropped: the new token can be read just before its refresh ends.
      due = true;
      return;
    }
    inFlight = (async () => {
      try {
        const next = await fetchOnce();
        if (stopped) return;
        await writeTokenAtomically(filePath, next.token, ++seq);
        if (stopped) {
          await rm(filePath, { force: true }).catch(() => {});
        }
      } catch (error) {
        // Keep the last valid token on transient refresh errors; next tick retries.
        options.onWarn?.(
          `Anthropic OIDC token refresh failed (keeping previous token until next retry): ${errorMessage(error)}`,
        );
      } finally {
        inFlight = undefined;
        if (due) {
          due = false;
          refresh();
        }
      }
    })();
  };

  const intervalMs = options.refreshIntervalMs ?? ANTHROPIC_TOKEN_REFRESH_INTERVAL_MS;
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();

  return {
    filePath,
    cacheDir,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (inFlight !== undefined) {
        await inFlight.catch(() => {});
      }
      await rm(filePath, { force: true }).catch(() => {});
      await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
