import type { Reporter } from "@opscrew/contracts";
import {
  credentialsFile,
  isUserFacingError,
  Redactor,
  readStoredTokens,
  registerEnvSecrets,
  resolveOpsCrewHomeDir,
  tokenEnv,
} from "@opscrew/core";
import { version as packageVersion } from "../package.json";
import { CREDENTIAL_TOKEN_NAMES } from "./credentials-names";
import type { ReportCollector } from "./report";
import { TerminalReporter } from "./reporter";

/** Set by the bundle's build (tsup.config.ts, `scripts/build-version.mjs`); absent from source. */
declare const __OPSCREW_VERSION__: string | undefined;

/**
 * The version this CLI reports and generated files record: the bundle's, which is the release's
 * own only when built on its tag (`<version>-dev.<short commit>` otherwise), or `<version>-dev`
 * when it runs from source.
 */
export const CLI_VERSION =
  typeof __OPSCREW_VERSION__ === "string" ? __OPSCREW_VERSION__ : `${packageVersion}-dev`;

/** How the CLI asks and prints: in a terminal, or as JSON lines for a client (`--ui events`). */
export type UiMode = "terminal" | "events";

/** Everything a command needs from the outside world. Tests build their own. */
export interface CliContext {
  /** Absolute project directory; the global `--cwd <dir>` option replaces it before an action. */
  cwd: string;
  env: Record<string, string | undefined>;
  /** OpsCrew's version ({@link CLI_VERSION}). */
  version: string;
  /**
   * True when a human can answer prompts: stdin and stdout are TTYs and `CI` is not set, or a
   * client answers them in event mode.
   */
  isInteractive: boolean;
  /** `events` once `--ui events` has started event mode for the run; absent in a terminal. */
  ui?: UiMode;
  /** Writes redacted text to standard output (no newline added). */
  stdout(text: string): void;
  /** Writes redacted text to standard error (no newline added). */
  stderr(text: string): void;
  /**
   * Writes `text` to standard output without redaction (no newline added): only for a secret the
   * user asked to be shown once, such as a device's database password from `opscrew vpn grant`, and
   * for encrypted text, where a masked part would make it unreadable (`opscrew result print`).
   */
  showOnce(text: string): void;
  reporter: Reporter;
  redactor: Redactor;
  /** Feature 041: collects structured run facts and sealed secrets when `--report` or `--secrets-key*` is set. */
  report?: ReportCollector;
  /**
   * OpsCrew's credentials file (`opscrew credentials set`), read before each command by
   * {@link loadStoredTokens}: the real process's is in OpsCrew's per-user folder. Test contexts
   * have none unless they set one, so they never read the user's file.
   */
  credentialsFile?: string;
  /** The tokens {@link loadStoredTokens} read for this command; {@link tokenEnvOf} adds them. */
  storedTokens?: Readonly<Record<string, string>>;
}

/** Builds the context for the real process: `process.cwd()`, `process.env` and real streams. */
export function createDefaultContext(): CliContext {
  const env = process.env;
  const redactor = new Redactor();
  registerEnvSecrets(redactor, env);
  const stdout = (text: string) => {
    process.stdout.write(redactor.redact(text));
  };
  const stderr = (text: string) => {
    process.stderr.write(redactor.redact(text));
  };
  return {
    cwd: process.cwd(),
    env,
    credentialsFile: credentialsFile({ homeDir: resolveOpsCrewHomeDir({ env }) }),
    version: CLI_VERSION,
    isInteractive:
      process.stdin.isTTY === true && process.stdout.isTTY === true && !isTruthy(env.CI),
    stdout,
    stderr,
    showOnce: (text) => {
      process.stdout.write(text);
    },
    reporter: new TerminalReporter({
      stdout,
      stderr,
      redactor,
      color: colorEnabled(env, process.stdout.isTTY === true),
    }),
    redactor,
  };
}

/**
 * Reads the tokens stored in `ctx.credentialsFile` into `ctx.storedTokens`, each secret value
 * registered with `ctx.redactor`. Ignored lines, and a file OpsCrew can't read or others could open
 * (then not read), are warnings: the command goes on with the environment alone.
 */
export async function loadStoredTokens(ctx: CliContext): Promise<void> {
  if (ctx.credentialsFile === undefined) return;
  try {
    const { tokens, warnings } = await readStoredTokens(
      { file: ctx.credentialsFile, allowed: CREDENTIAL_TOKEN_NAMES },
      ctx.redactor,
    );
    for (const warning of warnings) ctx.reporter.warn(warning);
    ctx.storedTokens = tokens;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    ctx.reporter.warn([error.message, error.hint].filter(Boolean).join(" "));
  }
}

/**
 * The environment a command reads tokens from: `ctx.env` with the stored tokens it lacks (the
 * environment wins). Never the repository's `.env` or `OPSCREW_APP_ENV_FILE`.
 */
export function tokenEnvOf(ctx: CliContext): Record<string, string | undefined> {
  return tokenEnv(ctx.env, ctx.storedTokens ?? {});
}

/** Colours are on for a TTY unless `NO_COLOR` is set (non-empty); `FORCE_COLOR` turns them on. */
export function colorEnabled(env: Record<string, string | undefined>, isTty: boolean): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (isTruthy(env.FORCE_COLOR)) return true;
  return isTty;
}

function isTruthy(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}
