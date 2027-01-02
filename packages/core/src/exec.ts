import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CommandOptions, CommandResult, CommandRunner } from "@opscrew/contracts";
import { errorMessage, OpsCrewError } from "./errors";
import { gitRefusal, isGitCommand, withGitSafety } from "./git-safety";

/** Exit code reported when a command is killed because it exceeded its timeout (as in `timeout(1)`). */
const TIMEOUT_EXIT_CODE = 124;
/** After killing a process tree, how long to wait for its pipes to close before giving up on them. */
const KILL_GRACE_MS = 5_000;
/** Ends a stream's output when the rest was dropped (`maxOutputBytes`). */
export const TRUNCATED_MARKER = "\n[output truncated]";

export interface NodeCommandRunnerOptions {
  /** Timeout for commands that do not pass `timeoutMs`. Default 600000 (10 minutes). */
  defaultTimeoutMs?: number;
  /** Maximum bytes kept per stream (stdout, stderr); the rest is dropped. Default 16 MiB. */
  maxOutputBytes?: number;
  /**
   * The programs may ask the user in this terminal (a signing key's passphrase): they stay in its
   * session and window. On a timeout only the program itself is ended then, not what it started.
   */
  terminal?: boolean;
}

/** Collects one output stream with a byte cap and splits it into lines for `onLine`. */
class StreamCollector {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private truncated = false;
  private readonly decoder = new StringDecoder("utf8");
  private partial = "";
  /** The line passed `maxBytes`: the marker stands for it. */
  private tooLong = false;

  constructor(
    private readonly maxBytes: number,
    private readonly onLine?: (line: string) => void,
  ) {}

  push(chunk: Buffer): void {
    if (!this.truncated) {
      const room = this.maxBytes - this.bytes;
      if (chunk.length <= room) {
        this.chunks.push(chunk);
        this.bytes += chunk.length;
      } else {
        this.chunks.push(chunk.subarray(0, room));
        this.bytes += room;
        this.truncated = true;
      }
    }
    if (this.onLine) this.emitLines(this.decoder.write(chunk));
  }

  finish(): string {
    if (this.onLine) {
      this.emitLines(this.decoder.end());
      if (this.partial !== "" || this.tooLong) this.endLine();
    }
    const text = Buffer.concat(this.chunks).toString("utf8");
    return this.truncated ? text + TRUNCATED_MARKER : text;
  }

  private emitLines(text: string): void {
    for (const [index, piece] of text.split("\n").entries()) {
      if (index > 0) this.endLine();
      this.partial += piece;
      if (this.partial.length > this.maxBytes) {
        this.partial = "";
        this.tooLong = true;
      }
    }
  }

  private endLine(): void {
    this.emit(this.tooLong ? TRUNCATED_MARKER.trim() : this.partial);
    this.partial = "";
    this.tooLong = false;
  }

  private emit(line: string): void {
    try {
      this.onLine?.(line.endsWith("\r") ? line.slice(0, -1) : line);
    } catch {
      // A failing progress callback must not break the command it reports on.
    }
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The command was aborted.", "AbortError");
}

function spawnError(command: string, error: unknown): OpsCrewError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `Could not run ${command}: it is not installed or not on PATH.`,
      {
        hint: `Install ${path.basename(command)} (or add its folder to PATH), then try again.`,
        cause: error,
      },
    );
  }
  return new OpsCrewError("COMMAND_FAILED", `Could not run ${command}: ${errorMessage(error)}`, {
    hint: "Check that the program exists and that you are allowed to run it, then try again.",
    cause: error,
  });
}

/**
 * The program and arguments that start `command`. On Windows a `.cmd` or `.bat` file is a batch
 * script only cmd.exe runs, and cmd.exe reads its arguments as commands, so a shim given by its
 * full path runs without it: a Node.js shim (npm's, pnpm's, yarn's...) as this Node.js with the
 * shim's script, a shim that starts a program directly (Claude Code's) as that program. Any other
 * batch file is refused.
 */
function launchTarget(command: string, args: readonly string[]): [string, string[]] {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
    return [command, [...args]];
  }
  const shim = path.isAbsolute(command) ? readFileSync(command, "utf8") : undefined;
  const dir = path.dirname(command);
  const script = shim === undefined ? undefined : nodeShimScript(shim, dir);
  if (script !== undefined) return [process.execPath, [script, ...args]];
  const program = shim === undefined ? undefined : shimExecutable(shim, dir);
  if (program !== undefined) return [program, [...args]];
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `Could not run ${command}: on Windows OpsCrew starts programs, and command shims that start Node.js or a program by their full path; this batch file is neither.`,
    { hint: `Put the program's .exe on PATH before ${path.basename(command)}, then try again.` },
  );
}

/**
 * The absolute path of the Node.js script a Windows command shim starts (its line
 * `"<node>" "<script>" %*`, as the Node.js installer's `npm.cmd` and npm's cmd-shim write it);
 * undefined when the shim does not start a script with Node.js. See {@link shimLaunch}.
 */
export function nodeShimScript(shim: string, dir: string): string | undefined {
  const launch = shimLaunch(shim, dir);
  if (launch?.script === undefined) return undefined;
  if (!/^node(?:\.exe)?$/i.test(path.posix.basename(launch.program))) return undefined;
  if (launch.script.includes("%") || !/\.[cm]?js$/i.test(launch.script)) return undefined;
  return path.resolve(launch.script);
}

/**
 * The absolute path of the `.exe` a Windows command shim starts directly with the shim's
 * arguments (its line `"<program>.exe" %*`, as npm writes Claude Code's `claude.cmd`); undefined
 * for any other batch file. See {@link shimLaunch}.
 */
export function shimExecutable(shim: string, dir: string): string | undefined {
  const launch = shimLaunch(shim, dir);
  if (launch === undefined || launch.script !== undefined) return undefined;
  if (launch.program.includes("%") || !/\.exe$/i.test(launch.program)) return undefined;
  return path.resolve(launch.program);
}

/**
 * A shim's last launch line, `"<program>" "<script>" %*` or a line of only `"<program>" %*`, with
 * `%~dp0` as `dir` (the shim's folder) and the shim's variables at their first `SET`; undefined
 * when it has none, or a variable grows past 32 KB.
 */
function shimLaunch(
  shim: string,
  dir: string,
): { program: string; script: string | undefined } | undefined {
  const vars = new Map<string, string>();
  const expand = (text: string) =>
    text.replace(/%~dp0|%(\w+)%/g, (match, name: string | undefined) =>
      name === undefined ? `${dir}/` : (vars.get(name.toLowerCase()) ?? match),
    );
  let launch: { program: string; script: string | undefined } | undefined;
  for (const line of shim.split(/\r?\n/)) {
    const set = /^\s*set\s+"?(\w+)=([^"]*)"?\s*$/i.exec(line);
    const name = set?.[1]?.toLowerCase();
    if (name !== undefined && !vars.has(name)) {
      const value = expand(set?.[2] ?? "");
      // Each SET may double an earlier variable; no real shim comes near this.
      if (value.length > 32_768) return undefined;
      vars.set(name, value);
    }
    const withScript = /"([^"]+)"\s+"([^"]+)"\s+%\*\s*$/.exec(line);
    const direct = /^\s*"([^"]+)"\s+%\*\s*$/.exec(line);
    if (withScript !== null) launch = { program: withScript[1] ?? "", script: withScript[2] };
    else if (direct !== null) launch = { program: direct[1] ?? "", script: undefined };
  }
  if (launch === undefined) return undefined;
  const slashes = (text: string) => expand(text).replaceAll("\\", "/");
  return {
    program: slashes(launch.program),
    script: launch.script === undefined ? undefined : slashes(launch.script),
  };
}

/** Kills `child` and everything it started. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => child.kill("SIGKILL"));
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  try {
    // The child leads its own process group (spawned with `detached`), so -pid hits the tree.
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

/**
 * `CommandRunner` backed by `node:child_process.spawn` (no shell, hidden window on Windows). Git
 * and `gh` get {@link withGitSafety}: they never take a folder for a bare repository by itself.
 * Git isn't started where it would take one whatever its version ({@link gitRefusal}): the result
 * is then Git's own refusal, exit code 128.
 * Non-zero exit codes resolve normally; only a failure to start the program rejects
 * (`OpsCrewError` `COMMAND_FAILED`) and an abort through `signal` rejects with an `AbortError`.
 * On timeout the whole process tree is killed and the result has `timedOut: true`, exit code 124.
 */
export class NodeCommandRunner implements CommandRunner {
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly terminal: boolean;

  constructor(options: NodeCommandRunnerOptions = {}) {
    this.terminal = options.terminal === true;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 600_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
  }

  run(
    command: string,
    args: readonly string[],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    const { signal, onLine } = options;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const refusal = gitRefusal(
      command,
      args,
      options.cwd ?? process.cwd(),
      options.env ?? process.env,
    );
    if (refusal !== undefined) {
      return Promise.resolve({ exitCode: 128, stdout: "", stderr: `${refusal}\n` });
    }

    return new Promise<CommandResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        const [file, fileArgs] = launchTarget(command, args);
        child = spawn(file, fileArgs, {
          cwd: options.cwd,
          env: isGitCommand(command)
            ? definedEnv(withGitSafety(options.env ?? process.env))
            : options.env
              ? definedEnv(options.env)
              : process.env,
          shell: false,
          windowsHide: !this.terminal,
          // Own process group on POSIX so a timeout can kill grandchildren too.
          detached: process.platform !== "win32" && !this.terminal,
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
      } catch (error) {
        reject(error instanceof OpsCrewError ? error : spawnError(command, error));
        return;
      }

      const maxBytes = options.maxOutputBytes ?? this.maxOutputBytes;
      const stdout = new StreamCollector(maxBytes, onLine && ((line) => onLine(line, "stdout")));
      const stderr = new StreamCollector(maxBytes, onLine && ((line) => onLine(line, "stderr")));
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        signal?.removeEventListener("abort", onAbort);
      };

      const terminate = () => {
        killTree(child);
        // If a descendant escaped the kill and still holds our pipes, stop waiting for them.
        graceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, KILL_GRACE_MS);
        graceTimer.unref();
      };

      function onAbort() {
        if (settled || aborted) return;
        aborted = true;
        terminate();
      }

      child.on("error", (error) => {
        // Only spawn failures are fatal; errors after start (e.g. kill failures) are ignored.
        if (settled || child.pid !== undefined) return;
        settled = true;
        cleanup();
        reject(spawnError(command, error));
      });

      child.on("close", (code, killSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (aborted && signal) {
          reject(abortError(signal));
          return;
        }
        const result: CommandResult = {
          exitCode: timedOut
            ? TIMEOUT_EXIT_CODE
            : (code ?? (killSignal ? 128 + (osConstants.signals[killSignal] ?? 0) : 1)),
          stdout: stdout.finish(),
          stderr: stderr.finish(),
        };
        if (timedOut) result.timedOut = true;
        resolve(result);
      });

      if (child.stdin) {
        child.stdin.on("error", () => {
          // The child may exit without reading its input (EPIPE); its exit code tells the story.
        });
        child.stdin.end(options.input);
      }

      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          terminate();
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function lookupEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  // Windows environment names are case-insensitive (`Path`, `PATH`).
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds `name` on `PATH` (on Windows also trying each `PATHEXT` extension, default
 * `.EXE;.CMD;.BAT`) and returns its absolute path, or `undefined` when it is not installed.
 * A name containing a path separator is checked directly.
 */
export function findExecutable(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const isWindows = process.platform === "win32";
  const extensions = isWindows
    ? (lookupEnv(env, "PATHEXT") || ".EXE;.CMD;.BAT")
        .split(";")
        .map((ext) => ext.trim())
        .filter((ext) => ext !== "")
    : [];
  const candidatesFor = (base: string): string[] => {
    if (!isWindows) return [base];
    const ext = path.extname(base).toUpperCase();
    if (ext !== "" && extensions.some((e) => e.toUpperCase() === ext)) return [base];
    return extensions.map((e) => base + e.toLowerCase());
  };

  if (name.includes("/") || (isWindows && name.includes("\\"))) {
    return candidatesFor(path.resolve(name)).find(isExecutableFile);
  }

  const dirs = (lookupEnv(env, "PATH") ?? "")
    .split(path.delimiter)
    .map((dir) => (isWindows ? dir.trim().replace(/^"(.*)"$/, "$1") : dir))
    .filter((dir) => dir !== "");
  for (const dir of dirs) {
    const found = candidatesFor(path.resolve(dir, name)).find(isExecutableFile);
    if (found !== undefined) return found;
  }
  return undefined;
}
