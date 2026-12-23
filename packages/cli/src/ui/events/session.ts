import { createInterface, type Interface } from "node:readline";
import {
  AnswerIdSchema,
  type AnswerLine,
  AnswerLineSchema,
  type AnswerValue,
  type AskLine,
  EVENTS_PROTOCOL,
  type EventLine,
} from "./protocol";

/** `Omit` over each member of a union, so each kind keeps its own fields. */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An ask's fields without its `type` and `id`, which the session adds. */
export type AskQuestion = OmitEach<AskLine, "type" | "id">;

/** Checks an answer's value for one question: the value to return, or why it was refused. */
export type ParseAnswer<T> = (value: AnswerValue) => { value: T } | { invalid: string };

/**
 * Why a question ended without an answer: the person cancelled it, its time limit passed, or the
 * client closed its input (or the run closed the session).
 */
export type CancelReason = "cancelled" | "timeout" | "closed";

/** How a question ended. */
export type AskOutcome<T> =
  | { type: "answer"; value: T }
  | { type: "cancel"; reason: CancelReason }
  | { type: "decline" };

/** Whether the client answers password questions or declines every one (`--ui-passwords`). */
export type PasswordsPolicy = "answer" | "decline";

export interface EventSessionOptions {
  /**
   * Where the lines go: standard output. Its `error` event (a pipe whose reader is gone, `EPIPE`)
   * means the client closed its side.
   */
  output: {
    write(text: string): unknown;
    on?(event: "error", listener: (error: Error) => void): unknown;
  };
  /** Where the answers come from: standard input. */
  input: NodeJS.ReadableStream;
  /** The CLI's version, sent in `hello`. */
  version: string;
  /** The `--ui-client` name. */
  client: string;
  /** How long one question waits for its answer. */
  timeoutMs: number;
  /** Defaults to `answer`. */
  passwords?: PasswordsPolicy;
  /** Calls `onTimeout` after `ms` unless the returned function is called first. */
  setTimer?: (ms: number, onTimeout: () => void) => () => void;
}

interface OpenAsk {
  id: number;
  answer(answer: AnswerLine): void;
  refuse(message: string): void;
  cancel(reason: CancelReason): void;
}

function realTimer(ms: number, onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, ms);
  return () => clearTimeout(timer);
}

/**
 * One run's event protocol: writes `hello` at once, then sends each question as an `ask`
 * (numbered from 1, one open at a time) and waits for its answer, its time limit or the input
 * closing. A line that is not an answer to the open question gets an `invalid` line and counts as
 * nothing. Once the client closes its side of the output, nothing more is written.
 */
export class EventSession {
  /** The `--ui-client` name. */
  readonly client: string;
  private readonly lines: Interface;
  private readonly setTimer: (ms: number, onTimeout: () => void) => () => void;
  private lastId = 0;
  private open: OpenAsk | undefined;
  private inputClosed = false;
  private outputClosed = false;
  private lastCancel: CancelReason | undefined;

  constructor(private readonly options: EventSessionOptions) {
    this.client = options.client;
    this.setTimer = options.setTimer ?? realTimer;
    this.lines = createInterface({ input: options.input, crlfDelay: Number.POSITIVE_INFINITY });
    this.lines.on("line", (line) => this.receive(line));
    this.lines.on("close", () => {
      this.inputClosed = true;
      this.open?.cancel("closed");
    });
    // Nothing more reaches a client that closed its side: the run stops writing, and its
    // questions end as closed, so it ends with its own exit code instead of the stream's error.
    options.output.on?.("error", () => {
      this.outputClosed = true;
      this.close();
    });
    this.send({
      type: "hello",
      protocol: EVENTS_PROTOCOL,
      version: options.version,
      client: options.client,
    });
  }

  /** Why the last question ended unanswered; `undefined` when it was answered or declined. */
  get cancelReason(): CancelReason | undefined {
    return this.lastCancel;
  }

  /**
   * Writes one line: its JSON and a newline (JSON escapes every newline inside a value). Writes
   * nothing once the client closed its side of the output.
   */
  send(line: EventLine): void {
    if (this.outputClosed) return;
    this.options.output.write(`${JSON.stringify(line)}\n`);
  }

  /**
   * Asks `question` and waits. `parse` checks each answer's value; a refused one gets `invalid`
   * with its reason and the same ask again. A password question resolves as declined at once,
   * unsent, when the run declines passwords; any question resolves as cancelled at once once the
   * input has closed. Throws when another question is still open.
   */
  ask<T>(question: AskQuestion, parse: ParseAnswer<T>): Promise<AskOutcome<T>> {
    if (this.open !== undefined) {
      throw new Error(`Question ${this.open.id} is still waiting for its answer.`);
    }
    if (question.kind === "password" && this.options.passwords === "decline") {
      this.lastCancel = undefined;
      return Promise.resolve<AskOutcome<T>>({ type: "decline" });
    }
    if (this.inputClosed) {
      this.lastCancel = "closed";
      return Promise.resolve<AskOutcome<T>>({ type: "cancel", reason: "closed" });
    }
    this.lastId += 1;
    const line: AskLine = { type: "ask", id: this.lastId, ...question };
    return new Promise<AskOutcome<T>>((resolve) => {
      let stopTimer = () => {};
      let settled = false;
      const settle = (outcome: AskOutcome<T>) => {
        if (settled) return;
        settled = true;
        stopTimer();
        this.open = undefined;
        this.lastCancel = outcome.type === "cancel" ? outcome.reason : undefined;
        resolve(outcome);
      };
      // The timer starts before the line goes out, so an answer that comes at once stops it.
      const sendAsk = () => {
        stopTimer = this.setTimer(this.options.timeoutMs, () =>
          settle({ type: "cancel", reason: "timeout" }),
        );
        this.send(line);
      };
      const refuse = (message: string) => {
        stopTimer();
        this.send({ type: "invalid", id: line.id, message });
        sendAsk();
      };
      this.open = {
        id: line.id,
        refuse,
        cancel: (reason) => settle({ type: "cancel", reason }),
        answer: (answer) => {
          if ("cancel" in answer) return settle({ type: "cancel", reason: "cancelled" });
          if ("decline" in answer) {
            if (line.kind === "password") return settle({ type: "decline" });
            return refuse("Only a password question can be declined. Answer it or cancel it.");
          }
          const parsed = parse(answer.value);
          if ("invalid" in parsed) return refuse(parsed.invalid);
          settle({ type: "answer", value: parsed.value });
        },
      };
      sendAsk();
    });
  }

  /** Stops reading the input: the open question, and any later one, ends as cancelled. */
  close(): void {
    if (!this.inputClosed) this.lines.close();
  }

  private receive(text: string): void {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.send({ type: "invalid", message: "That line is not valid JSON, so it was ignored." });
      return;
    }
    const answer = AnswerLineSchema.safeParse(json);
    const id = answer.success ? answer.data.id : AnswerIdSchema.safeParse(json).data?.id;
    const open = this.open;
    if (id === undefined) {
      this.send({
        type: "invalid",
        message: 'That line is not an answer (`{"id":n,"value":…}`, `cancel` or `decline`).',
      });
      return;
    }
    if (open === undefined || id !== open.id) {
      this.send({
        type: "invalid",
        id,
        message: `Question ${id} is not waiting for an answer, so this line was ignored.`,
      });
      return;
    }
    if (!answer.success) {
      open.refuse(
        'That line is not an answer: send `{"id":n,"value":…}`, `{"id":n,"cancel":true}` or `{"id":n,"decline":true}`.',
      );
      return;
    }
    open.answer(answer.data);
  }
}
