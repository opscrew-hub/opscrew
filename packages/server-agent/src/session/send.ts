/**
 * Everything the agent sends goes through here: the fields a container or Docker controls are
 * redacted, the message is checked against `AgentMessageSchema`, and it fits 64 KiB.
 */
import { type AgentMessage, AgentMessageSchema, LIMITS, PROTOCOL_VERSION } from "../protocol";
import type { Connection } from "../ws/client";

/** How a cut line ends. */
export const CUT_MARK = "…";

/** The `unavailable` error's message for a reply that fails the protocol's schema. */
export const UNSENDABLE =
  "OpsCrew's agent couldn't send its answer to that request, since the answer didn't fit the protocol. Try again in a moment.";

/** Queued messages sent per turn of the event loop, so a ping read in between goes first. */
const BATCH = 50;

/**
 * The fields FR-4011 names, redacted: a log's line, an error's message, the status fields a
 * container controls, a deploy's output, and a container event's image and stderr (masked before
 * they were cut to fit, so masking them again changes nothing). A line is first held to twice the
 * message limit, so a huge line costs no more than that. Docker's lines come capped there already,
 * without an end the cap could have split a value in (`LineJoiner`,
 * `EnvRedaction.withoutSplitValue`).
 */
function redacted(message: AgentMessage, redact: (text: string) => string): AgentMessage {
  switch (message.type) {
    case "log":
      return { ...message, line: redact(message.line.slice(0, 2 * LIMITS.messageBytes)) };
    case "error":
      return { ...message, message: redact(message.message) };
    case "deploy_output":
      return { ...message, text: redact(message.text) };
    case "container_event":
      return {
        ...message,
        image: redact(message.image),
        stderrTail: redact(message.stderrTail),
      };
    case "status":
      return {
        ...message,
        services: message.services.map((service) => ({
          ...service,
          state: redact(service.state),
          image: redact(service.image),
          ...(service.health !== undefined && { health: redact(service.health) }),
        })),
      };
    default:
      return message;
  }
}

function fits(text: string): boolean {
  return Buffer.byteLength(text, "utf8") <= LIMITS.messageBytes;
}

/**
 * `message` as the text to send: redacted, checked, and within 64 KiB. A log line that would pass
 * the limit is cut at a character boundary and ends with {@link CUT_MARK}. `undefined` when the
 * message fails the schema or can't fit (only a request `id` near 64 KiB could do that).
 */
export function encodeMessage(
  message: AgentMessage,
  redact: (text: string) => string,
): string | undefined {
  const parsed = AgentMessageSchema.safeParse(redacted(message, redact));
  if (!parsed.success) return undefined;
  const checked = parsed.data;
  const text = JSON.stringify(checked);
  if (fits(text)) return text;
  if (checked.type !== "log") return undefined;
  const { line } = checked;
  const cut = (keep: number): string => {
    // Never split a surrogate pair.
    const code = line.charCodeAt(keep - 1);
    const end = keep > 0 && code >= 0xd800 && code <= 0xdbff ? keep - 1 : keep;
    return JSON.stringify({ ...checked, line: `${line.slice(0, end)}${CUT_MARK}` });
  };
  if (!fits(cut(0))) return undefined;
  // The longest start of the line that fits: its message grows with each character kept.
  let low = 0;
  let high = line.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

/**
 * The connection's one way out. {@link Outbox.sendNow} sends at once, ahead of what is queued
 * (`hello`, `pong`, a request's refusal); {@link Outbox.push} queues in order (lines, `dropped`,
 * `end`, `status`, `deploy`), and the queue goes out {@link BATCH} messages per turn while the
 * connection takes them. Once it is full, the queue waits for {@link Outbox.drained}, and a
 * request's lines wait for {@link Outbox.room}, so a slow dashboard holds them back at Docker.
 */
export class Outbox {
  private queue: AgentMessage[] = [];
  private scheduled = false;
  private closed = false;
  /** The connection holds more than it sends at once. */
  private full = false;
  private waiting: (() => void)[] = [];

  constructor(
    private readonly connection: Connection,
    private readonly redact: (text: string) => string,
  ) {}

  /**
   * Sends `message` at once. A status reply or an `end` that fails the schema or can't fit goes as
   * `error {id, code: "unavailable"}` instead ({@link Outbox.unsendable}).
   */
  sendNow(message: AgentMessage): void {
    if (this.closed) return;
    const text = encodeMessage(message, this.redact) ?? this.unsendable(message);
    if (text !== undefined && !this.connection.send(text)) this.full = true;
  }

  push(message: AgentMessage): void {
    if (this.closed) return;
    this.queue.push(message);
    this.schedule();
  }

  /** Resolves once the connection takes more and less than a batch is queued, or it closed. */
  room(): Promise<void> {
    if (this.hasRoom()) return Promise.resolve();
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /** The connection sent what it held: the queue goes on. */
  drained(): void {
    this.full = false;
    this.schedule();
    this.wake();
  }

  /** The connection closed: what is queued is dropped, and nothing more is sent. */
  close(): void {
    this.closed = true;
    this.queue = [];
    this.wake();
  }

  /**
   * The `unavailable` error in place of `message`, which can't be sent: only for a status reply or
   * a stream's `end`, so the request never waits for its answer. A log line or a `dropped` count
   * in the middle of a stream is left out, and the stream goes on to its end.
   */
  private unsendable(message: AgentMessage): string | undefined {
    if (message.type !== "status" && message.type !== "end") return undefined;
    return encodeMessage(
      {
        v: PROTOCOL_VERSION,
        type: "error",
        id: message.id,
        code: "unavailable",
        message: UNSENDABLE,
      },
      this.redact,
    );
  }

  private hasRoom(): boolean {
    return this.closed || (!this.full && this.queue.length < BATCH);
  }

  private wake(): void {
    if (!this.hasRoom()) return;
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  }

  private schedule(): void {
    if (this.scheduled || this.full || this.queue.length === 0) return;
    this.scheduled = true;
    setImmediate(this.drain);
  }

  private readonly drain = (): void => {
    this.scheduled = false;
    for (let sent = 0; sent < BATCH && !this.full; sent += 1) {
      const message = this.queue.shift();
      if (message === undefined) break;
      this.sendNow(message);
    }
    this.schedule();
    this.wake();
  };
}
