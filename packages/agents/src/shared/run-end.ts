/**
 * What a run has done that the user must know of however it ends (feature 109): once it deleted an
 * app's files, or left them where the app no longer is, each later error says so, and so does a
 * Ctrl-C.
 */
import { errorMessage, isUserFacingError, OpsCrewError, type Redactor } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { codeOf, hintOf } from "./errors";

/** What is true of the files from now on. */
export interface EndNote {
  readonly said: string;
  /** The way on, after the error's own hint. */
  readonly next?: string;
  /** Asked at an error: whether it is true by then. A Ctrl-C can't ask, and says `stopped`. */
  readonly holds?: () => Promise<boolean>;
  readonly stopped?: string;
}

export interface RunEnd {
  /** Each end of the run from here on says `note`, instead of the one before. */
  says(note: EndNote): void;
}

/** What ending a run needs of `process`; a fake in tests. */
export type StoppableProcess = Pick<
  NodeJS.Process,
  "exit" | "kill" | "listenerCount" | "off" | "pid" | "platform" | "prependListener"
> & { emit(signal: NodeJS.Signals, sent: NodeJS.Signals): boolean };
const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Nothing before it is true any more once files are gone. */
const UNCHANGED = /\s*Nothing was changed(?: (?:at|in) (?:Azure|AWS|Google Cloud))?\./g;

function told(error: unknown, note: EndNote, redactor: Pick<Redactor, "redact">): OpsCrewError {
  const message = isUserFacingError(error)
    ? error.message
    : redactor.redact(errorMessage(error)).replace(/[.\s]*$/, ".");
  const hint = `${hintOf(error)}${note.next ?? ""}`.trim();
  return new OpsCrewError(
    codeOf(error),
    `${message
      .replace(UNCHANGED, "")
      .replace(/([^.\s])\s*$/, "$1.")
      .trim()} ${note.said}`,
    { ...(hint === "" ? {} : { hint }), cause: error },
  );
}

/**
 * Runs `last` when a Ctrl-C or a termination signal stops the process, then lets it end as it would
 * have. `last` can't wait for anything. Returns what stops listening, also before a second signal.
 */
export function beforeStopping(
  last: () => void,
  proc: StoppableProcess = process as StoppableProcess,
): () => void {
  const stop = () => {
    for (const signal of SIGNALS) proc.off(signal, onSignal);
  };
  function onSignal(signal: NodeJS.Signals): void {
    stop();
    last();
    // Another listener may have left the end to this one, as one of several.
    if (proc.listenerCount(signal) > 0) {
      proc.emit(signal, signal);
      return;
    }
    // On Windows a process can't send itself these signals: this is Ctrl+C's own exit code there.
    if (proc.platform === "win32") proc.exit(0xc000013a);
    proc.kill(proc.pid, signal);
  }
  for (const signal of SIGNALS) proc.prependListener(signal, onSignal);
  return stop;
}

/** Runs `run`, whose every end says what it noted last. */
export async function sayingAtTheEnd<T>(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  run: (end: RunEnd) => Promise<T>,
  proc: StoppableProcess = process as StoppableProcess,
): Promise<T> {
  let note: EndNote | undefined;
  let stop: (() => void) | undefined;
  const sayStopped = () => {
    if (note === undefined) return;
    deps.reporter.warn(`Stopped. ${note.stopped ?? note.said} ${note.next ?? ""}`.trim());
  };
  try {
    return await run({
      says: (next) => {
        note = next;
        stop ??= beforeStopping(sayStopped, proc);
      },
    });
  } catch (error) {
    if (note === undefined || (await note.holds?.()) === false) throw error;
    throw told(error, note, deps.redactor);
  } finally {
    stop?.();
  }
}
