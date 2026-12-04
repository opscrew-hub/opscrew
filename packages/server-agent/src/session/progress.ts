/**
 * The deploy's progress (FR-4010, data-model 7): `.deploy-progress` holds one line per step
 * change, `<run id>\t<step>\t<state>\t<at>`, and each line becomes a `deploy` message.
 */
import * as z from "zod/mini";
import { PROTOCOL_VERSION } from "../protocol";
import { type AgentFiles, PROGRESS_FILE } from "./io";
import { type DeployMessage, endsDeploy } from "./telemetry";

/** A deploy whose first or last line is younger than this is sent again on a new connection. */
const RECENT_MS = 60 * 60 * 1000;

const LineSchema = z.tuple([
  z.string().check(z.regex(/^\d+$/)),
  z.enum(["upload", "release", "start", "switch"]),
  z.enum(["running", "done", "failed"]),
  // `YYYY-MM-DDTHH:MM:SSZ`: whole seconds, in UTC.
  z.iso.datetime({ precision: 0 }),
]);

/** One line of `.deploy-progress` as a `deploy` message, or `undefined` when it doesn't match. */
function parseProgressLine(line: string): DeployMessage | undefined {
  const parsed = LineSchema.safeParse(line.split("\t"));
  if (!parsed.success) return undefined;
  const [deploy, step, state, at] = parsed.data;
  return { v: PROTOCOL_VERSION, type: "deploy", deploy, step, state, at };
}

/** The complete lines of `text` (up to its last newline), parsed, without the ones that don't match. */
function deployLines(text: string): DeployMessage[] {
  return text.split("\n").flatMap((line) => parseProgressLine(line) ?? []);
}

/** `text` up to and with its last newline: a line still being written waits for the next check. */
function complete(text: string): string {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/**
 * Follows `.deploy-progress` for one connection. {@link start} sends the newest deploy's lines
 * again; each {@link poll} sends the lines added since the last read. A file that no longer begins
 * with what was read (the `upload` line empties it, so it is often shorter) is a new deploy, read
 * from its start. A file that can't be read is tried again at the next poll. After a line that
 * ends its deploy ({@link endsDeploy}) is sent, `ended` gets the deploy's lines up to it.
 */
export class ProgressFollower {
  /** The complete lines read so far. */
  private read = "";
  private busy = false;

  constructor(
    private readonly files: AgentFiles,
    private readonly now: () => number,
    private readonly send: (message: DeployMessage) => void,
    private readonly ended: (lines: DeployMessage[]) => void,
  ) {}

  /**
   * Whether a deploy runs now: the newest line doesn't end its deploy and is under an hour old (a
   * deploy whose runner stopped never writes its end).
   */
  deploying(): boolean {
    const last = deployLines(this.read).at(-1);
    return last !== undefined && !endsDeploy(last) && this.now() - Date.parse(last.at) < RECENT_MS;
  }

  /** Sends every line of the newest deploy again when it started or ended under an hour ago. */
  async start(): Promise<void> {
    await this.check((text) => {
      const lines = deployLines(text);
      const newest = lines.at(-1)?.deploy;
      const deploy = lines.filter((line) => line.deploy === newest);
      const recent = [deploy[0], deploy.at(-1)].some(
        (line) => line !== undefined && this.now() - Date.parse(line.at) < RECENT_MS,
      );
      return recent ? deploy : [];
    });
  }

  /** Sends each line added since the last read. */
  async poll(): Promise<void> {
    await this.check(deployLines);
  }

  /** Reads the file and sends `pick(the lines not read yet)`. */
  private async check(pick: (added: string) => DeployMessage[]): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const text = complete(await this.files.readFile(PROGRESS_FILE));
      if (!text.startsWith(this.read)) this.read = "";
      const known = deployLines(this.read);
      const added = text.slice(this.read.length);
      this.read = text;
      for (const message of pick(added)) {
        this.send(message);
        known.push(message);
        if (endsDeploy(message)) this.ended(known.filter((line) => line.deploy === message.deploy));
      }
    } catch {
      // Missing or unreadable for now; the next poll tries again.
    } finally {
      this.busy = false;
    }
  }
}
