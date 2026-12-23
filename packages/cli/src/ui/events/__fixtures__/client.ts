/**
 * An in-memory client of the CLI's event mode (`--ui events`), as a GUI client is: it records every
 * line the CLI writes and each question's time limit, and replies to each `ask` from a script.
 * Tests only.
 */
import { PassThrough } from "node:stream";
import { withServices } from "../../../deps";
import type { TestContext } from "../../../test-context";
import { run } from "../../__fixtures__/harness";
import { type AskLine, type EventLine, EventLineSchema } from "../protocol";

/** A reply that answers nothing: the question's time limit passes instead. */
export const TIME_OUT: unique symbol = Symbol("time out");

/** What the client does with one `ask`: sends this answer line, or lets its time limit pass. */
export type Reply = Readonly<Record<string, unknown>> | typeof TIME_OUT;

/**
 * The client's replies: one per `ask` in the order the asks come (an ask sent again after
 * `invalid` takes the next one), or a function that replies to each. When the list runs out, the
 * client cancels the question, so a test never waits for an answer its script lacks.
 */
export type Script = readonly Reply[] | ((ask: AskLine) => Reply);

/**
 * A client replying from `script`. Attach its streams and timer with
 * `withServices(ctx, client.services)` before the run.
 */
export function eventClient(script: Script = []) {
  const chunks: string[] = [];
  const timeouts: number[] = [];
  const input = new PassThrough();
  const queue: Reply[] = typeof script === "function" ? [] : [...script];
  const replyTo: (ask: AskLine) => Reply =
    typeof script === "function" ? script : (ask) => queue.shift() ?? { id: ask.id, cancel: true };
  /** Ends the time limit of the question sent last (the session starts it just before the ask). */
  let expireLatest = () => {};
  const setTimer = (ms: number, onTimeout: () => void) => {
    timeouts.push(ms);
    let live = true;
    expireLatest = () => {
      if (live) onTimeout();
    };
    return () => {
      live = false;
    };
  };
  const output = {
    write: (text: string) => {
      chunks.push(text);
      const line = JSON.parse(text) as EventLine;
      if (line.type !== "ask") return;
      const reply = replyTo(line);
      if (reply === TIME_OUT) {
        setImmediate(expireLatest);
        return;
      }
      setImmediate(() => input.write(`${JSON.stringify(reply)}\n`));
    },
  };
  return {
    services: { events: { input, output, setTimer } },
    input,
    /** Every chunk the CLI wrote, as written. */
    chunks,
    /** Each question's time limit, in milliseconds, as the session started it. */
    timeouts,
    /** Every line written, each checked against the protocol. */
    lines: (): EventLine[] => chunks.map((chunk) => EventLineSchema.parse(JSON.parse(chunk))),
  };
}

/**
 * Runs `opscrew <args>` with `ctx` in event mode for the client `opscrew-vscode`, which replies to
 * each `ask` from `script`: the exit code, every line written and the client.
 */
export async function runEvents(ctx: TestContext, script: Script, ...args: string[]) {
  const client = eventClient(script);
  withServices(ctx, client.services);
  const code = await run(ctx, "--ui", "events", "--ui-client", "opscrew-vscode", ...args);
  return { code, lines: client.lines(), client };
}
