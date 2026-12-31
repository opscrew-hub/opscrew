/**
 * A deploy's end (ADR 0036, amendment of 2026-12-04): `deploy_telemetry`, with each step's state
 * and time and the app container that stopped by itself during the deploy, then, for a failed
 * deploy, the tail of its output in `deploy_output` parts, masked as log lines are.
 */
import { redactOutput } from "@opscrew/core/key-lines";
import { type AgentMessage, LIMITS, PROTOCOL_VERSION } from "../protocol";
import { type AgentFiles, OUTPUT_FILE } from "./io";

/** A `deploy` message: one line of `.deploy-progress`. */
export type DeployMessage = Extract<AgentMessage, { type: "deploy" }>;
type TelemetryMessage = Extract<AgentMessage, { type: "deploy_telemetry" }>;
type OutputMessage = Extract<AgentMessage, { type: "deploy_output" }>;

/** The deploy's steps, in the order the start script writes them. */
const DEPLOY_STEPS = ["upload", "release", "start", "switch"] as const;

/** The most `deploy_output` parts: the output's cap in parts of the most a part holds. */
const MAX_PARTS = LIMITS.outputBytes / LIMITS.outputPartBytes;

/** Whether `line` ends its deploy: a step failed, or the switch is done. */
export function endsDeploy(line: DeployMessage): boolean {
  return line.state === "failed" || (line.step === "switch" && line.state === "done");
}

/** One of the app's containers that stopped by itself while a deploy ran. */
export interface Death {
  service: string;
  /** Docker's exit code (`State.ExitCode`, as its `die` event gives it). */
  exitCode?: number;
  /** Docker's `State.OOMKilled`, or an `oom` event before the death. */
  oomKilled: boolean;
  /** When, in milliseconds since the epoch. */
  at: number;
}

export interface DeployEndDeps {
  files: AgentFiles;
  /** Reads the env files again where they changed; throws when one can't be read. */
  refresh(): Promise<void>;
  /** `text`, masked, and without the secrets among a game's start parameters it can hold. */
  redact(text: string): string;
}

/**
 * The messages for a deploy that ended: `deploy_telemetry`, then the `deploy_output` parts of a
 * failed deploy. `lines` are the deploy's lines, its end last; `death`, the last container that
 * stopped by itself while a deploy ran, counts when it stopped during this one.
 */
export async function deployEnd(
  deps: DeployEndDeps,
  lines: readonly DeployMessage[],
  death: Death | undefined,
): Promise<AgentMessage[]> {
  const first = lines[0];
  const end = lines.at(-1);
  if (first === undefined || end === undefined) return [];
  const failed = end.state === "failed";
  const parts = failed ? await outputParts(deps, end.deploy) : [];
  const during =
    failed &&
    death !== undefined &&
    death.at >= Date.parse(first.at) &&
    // The progress has whole seconds.
    death.at < Date.parse(end.at) + 1000;
  const telemetry: TelemetryMessage = {
    v: PROTOCOL_VERSION,
    type: "deploy_telemetry",
    deploy: end.deploy,
    outcome: failed ? "failed" : "done",
    at: end.at,
    steps: DEPLOY_STEPS.map((name) => step(name, lines, failed)),
    ...(during && { service: death.service }),
    ...(during && death.exitCode !== undefined && { exitCode: death.exitCode }),
    oomKilled: during && death.oomKilled,
    outputBytes: parts.reduce((sum, part) => sum + Buffer.byteLength(part.text, "utf8"), 0),
  };
  return [telemetry, ...parts];
}

/**
 * A step's state and time: `skipped` with no line (not needed, or not reached), else its last
 * state, a step left `running` counting as the deploy's outcome; its time from its first line to
 * its last.
 */
function step(
  name: (typeof DEPLOY_STEPS)[number],
  lines: readonly DeployMessage[],
  failed: boolean,
): TelemetryMessage["steps"][number] {
  const own = lines.filter((line) => line.step === name);
  const firstLine = own[0];
  const lastLine = own.at(-1);
  if (firstLine === undefined || lastLine === undefined) {
    return { name, state: "skipped", durationMs: 0 };
  }
  const state = lastLine.state === "running" ? (failed ? "failed" : "done") : lastLine.state;
  const durationMs = Math.max(0, Date.parse(lastLine.at) - Date.parse(firstLine.at));
  return { name, state, durationMs };
}

/**
 * The failed deploy's output, as the start script keeps it (its last 256 KiB), masked and split.
 * The start of a file at the cap, up to its first newline, is left out: the cap could have cut a
 * value there, which the redactor could no longer match. Nothing when the file or an env file
 * can't be read, so nothing goes unmasked.
 */
async function outputParts(deps: DeployEndDeps, deploy: string): Promise<OutputMessage[]> {
  try {
    await deps.refresh();
    const { size } = await deps.files.stat(OUTPUT_FILE);
    let text = await deps.files.readFile(OUTPUT_FILE);
    if (size >= LIMITS.outputBytes || Buffer.byteLength(text, "utf8") > LIMITS.outputBytes) {
      const tail = bytesTail(text, LIMITS.outputBytes);
      const newline = tail.indexOf("\n");
      text = newline === -1 ? "" : tail.slice(newline + 1);
    }
    return splitOutput(
      deploy,
      redactOutput(text, (all) => deps.redact(all)),
    );
  } catch {
    return [];
  }
}

/**
 * `masked` as `deploy_output` parts, its end kept: at most {@link MAX_PARTS} parts of at most
 * `LIMITS.outputPartBytes` each, so at most `LIMITS.outputBytes` in all, each message within
 * `LIMITS.messageBytes` (a part whose JSON escapes would pass it holds less).
 */
export function splitOutput(deploy: string, masked: string): OutputMessage[] {
  const message = (text: string, part: number, parts: number): OutputMessage => ({
    v: PROTOCOL_VERSION,
    type: "deploy_output",
    deploy,
    part,
    parts,
    text,
  });
  const texts: string[] = [];
  let rest = masked;
  while (rest !== "" && texts.length < MAX_PARTS) {
    const text = fittingTail(rest, LIMITS.outputPartBytes, (tail) =>
      fits(message(tail, MAX_PARTS, MAX_PARTS)),
    );
    texts.unshift(text);
    rest = rest.slice(0, rest.length - text.length);
  }
  return texts.map((text, index) => message(text, index + 1, texts.length));
}

/** Whether `message` fits the protocol's limit as JSON. */
export function fits(message: AgentMessage): boolean {
  return Buffer.byteLength(JSON.stringify(message), "utf8") <= LIMITS.messageBytes;
}

/** The end of `text` within `maxBytes` of UTF-8, from a character's start. */
function bytesTail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.subarray(charStart(bytes, Math.max(0, bytes.length - maxBytes))).toString("utf8");
}

/**
 * The end of `text` within `maxBytes` of UTF-8, from a character's start, that `ok` takes: halved
 * until it does. Never empty for a non-empty `text` that `ok` takes one character of.
 */
export function fittingTail(text: string, maxBytes: number, ok: (tail: string) => boolean): string {
  const bytes = Buffer.from(text, "utf8");
  let start = charStart(bytes, Math.max(0, bytes.length - maxBytes));
  let tail = bytes.subarray(start).toString("utf8");
  while (!ok(tail)) {
    start = charStart(bytes, start + Math.ceil((bytes.length - start) / 2));
    tail = bytes.subarray(start).toString("utf8");
  }
  return tail;
}

/** The first character's start at or after `index`. */
function charStart(bytes: Buffer, index: number): number {
  let start = index;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return start;
}
