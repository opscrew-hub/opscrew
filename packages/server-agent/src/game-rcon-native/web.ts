/**
 * One console command over Rust's web RCON (#601): JSON over a WebSocket, whose answers carry the
 * command's own number. The password is the address's path, and the game closes the connection of a
 * wrong one, with no word why; five wrong ones ban an address for five minutes. So the command goes
 * only once the connection has stayed open for a moment.
 */
import { randomInt } from "node:crypto";
import { mayHaveRun, notSent, type RconRefusalCode } from "../game-rcon/receipt";
import { answerResult } from "./answer";
import type { ConsoleResult } from "./console";

export const WEB_LIMITS = {
  loginMs: 5_000,
  /** How long an open connection has to stay so before the command goes. */
  settleMs: 500,
  answerMs: 10_000,
  /** How long after an answer another one with the command's number still belongs to it. */
  quietMs: 400,
  totalMs: 15_000,
  maxAnswerBytes: 16_384,
  /** The largest message read. */
  maxMessageBytes: 1_048_576,
} as const;

/** The part of the `ws` package's client used here. */
export interface WebSocketLike {
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: { toString(): string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  send(text: string): void;
  terminate(): void;
}

export interface WebOptions {
  readonly WebSocket: new (url: string, options: Record<string, unknown>) => WebSocketLike;
  readonly host: string;
  readonly port: number;
  readonly mask?: (text: string) => string;
  readonly limits?: { readonly [K in keyof typeof WEB_LIMITS]: number };
}

/** The answer in `data` to the command `id`, if it is one. */
function answerIn(data: { toString(): string }, id: number): string | undefined {
  try {
    const message = JSON.parse(data.toString()) as { Identifier?: unknown; Message?: unknown };
    return message?.Identifier === id && typeof message.Message === "string"
      ? message.Message
      : undefined;
  } catch {
    return undefined;
  }
}

/** Connects with the password, sends `command` once and collects its answer. Never rejects. */
export function runWebCommand(
  { WebSocket, host, port, mask = (text) => text, limits = WEB_LIMITS }: WebOptions,
  command: string,
  password: string,
): Promise<ConsoleResult> {
  return new Promise((resolve) => {
    let socket: WebSocketLike | undefined;
    let phase: "connecting" | "open" | "command" = "connecting";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let size = 0;
    const id = randomInt(1, 2_000_000_000);
    const parts: string[] = [];

    const finish = (result: ConsoleResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      try {
        socket?.terminate();
      } catch {
        // Already gone.
      }
      resolve(result);
    };
    const answered = () =>
      finish(
        answerResult(parts.join("\n"), { mask, secret: password, maxBytes: limits.maxAnswerBytes }),
      );
    const end = (code: RconRefusalCode) => {
      if (parts.length > 0) answered();
      else finish(phase === "command" ? mayHaveRun(code) : notSent(code));
    };
    const wait = (ms: number, then: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(then, ms);
    };

    wait(limits.loginMs, () => end("login-timeout"));
    try {
      socket = new WebSocket(`ws://${host}:${port}/${password}`, {
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: limits.maxMessageBytes,
      });
      // The listeners stay, so a late error can't end the agent. An error's text can hold the
      // address, and so the password: only its code is read.
      socket.on("error", (error) => {
        if (phase === "command") return end("closed-after-send");
        end(/server response: 40[13]\b/.test(error.message) ? "login-refused" : "unreachable");
      });
      socket.on("close", () =>
        end(
          phase === "command"
            ? "closed-after-send"
            : phase === "open"
              ? "login-refused"
              : "unreachable",
        ),
      );
      socket.on("open", () => {
        if (done) return;
        phase = "open";
        wait(limits.settleMs, () => {
          phase = "command";
          wait(limits.answerMs, () => end("timeout-after-send"));
          deadline = setTimeout(() => end("timeout-after-send"), limits.totalMs);
          try {
            socket?.send(JSON.stringify({ Identifier: id, Message: command, Name: "OpsCrew" }));
          } catch {
            end("closed-after-send");
          }
        });
      });
      socket.on("message", (data) => {
        const text = phase === "command" ? answerIn(data, id) : undefined;
        if (done || text === undefined) return;
        parts.push(text);
        size += text.length;
        if (size > limits.maxAnswerBytes * 2) answered();
        else wait(limits.quietMs, answered);
      });
    } catch {
      end("unreachable");
    }
  });
}
