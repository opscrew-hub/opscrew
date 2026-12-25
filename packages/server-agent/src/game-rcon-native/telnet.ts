/**
 * One console command over 7 Days to Die's Telnet console (#601): lines of text over TCP. The game
 * marks no answer's end and writes its log to the same connection, so an answer is every line that
 * isn't the log's, until a pause. One connection, one login, and the command once.
 */
import { mayHaveRun, notSent, type RconRefusalCode } from "../game-rcon/receipt";
import type { ConnectTcp, RconTcpSocket } from "../game-rcon/transport";
import { answerResult } from "./answer";
import type { ConsoleResult } from "./console";

export const TELNET_LIMITS = {
  loginMs: 5_000,
  answerMs: 10_000,
  /** How long after a line of the answer another one still belongs to it. */
  quietMs: 600,
  totalMs: 15_000,
  maxAnswerBytes: 16_384,
  /** The most of the connection's text that is read, the log's lines included. */
  maxReadBytes: 1_048_576,
} as const;

export interface TelnetOptions {
  readonly connectTcp: ConnectTcp;
  readonly host: string;
  readonly port: number;
  readonly mask?: (text: string) => string;
  readonly limits?: { readonly [K in keyof typeof TELNET_LIMITS]: number };
}

const ASKS_PASSWORD = /please enter password:?/i;
const REFUSED = /password incorrect|too many failed login attempts/i;
/** The greeting's last words, which LinuxGSM waits for too. */
const READY = /Press 'exit' to end session\./;
/** A line of the game's log, such as `2026-12-25T12:00:00 123.456 INF Player joined`. */
const LOG_LINE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d \d+(?:[.,]\d+)? [A-Z]{3} (.*)$/;
const EXECUTING = /^Executing command '.*' by Telnet from /;

/** Logs in, sends `command` once and collects its answer. Never rejects. */
export function runTelnetCommand(
  { connectTcp, host, port, mask = (text) => text, limits = TELNET_LIMITS }: TelnetOptions,
  command: string,
  password: string,
): Promise<ConsoleResult> {
  return new Promise((resolve) => {
    let socket: RconTcpSocket | undefined;
    let phase: "connecting" | "password" | "greeting" | "command" = "connecting";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    /** The bytes not read yet; while the command runs, those of an unfinished line. */
    let buffer = Buffer.alloc(0);
    let read = 0;
    let size = 0;
    let taken = false;
    const lines: string[] = [];

    const finish = (result: ConsoleResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      try {
        socket?.destroy();
      } catch {
        // Already gone.
      }
      resolve(result);
    };
    const answered = () =>
      finish(
        answerResult(lines.join("\n").trim(), {
          mask,
          secret: password,
          maxBytes: limits.maxAnswerBytes,
        }),
      );
    const end = (code: RconRefusalCode) => {
      if (taken) answered();
      else finish(phase === "command" ? mayHaveRun(code) : notSent(code));
    };
    const wait = (ms: number, then: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(then, ms);
    };
    const onLogin = (text: string) => {
      if (REFUSED.test(text)) return end("login-refused");
      if (phase === "password" && ASKS_PASSWORD.test(text)) {
        buffer = Buffer.alloc(0);
        phase = "greeting";
        socket?.write(Buffer.from(`${password}\r\n`));
        return;
      }
      if (!READY.test(text)) return;
      buffer = Buffer.alloc(0);
      phase = "command";
      wait(limits.answerMs, () => end("timeout-after-send"));
      deadline = setTimeout(() => end("timeout-after-send"), limits.totalMs);
      socket?.write(Buffer.from(`${command}\r\n`));
    };
    const onLine = (line: string) => {
      const logged = LOG_LINE.exec(line)?.[1];
      // The game writes to its log that it runs the command, right before it does.
      if (logged === undefined ? line === "" && !taken : !EXECUTING.test(logged)) return;
      if (logged === undefined) {
        lines.push(line);
        size += line.length + 1;
      }
      taken = true;
      if (size > limits.maxAnswerBytes * 2) answered();
      else wait(limits.quietMs, answered);
    };
    const onData = (chunk: Uint8Array) => {
      if (done) return;
      read += chunk.length;
      if (read > limits.maxReadBytes) return end("oversized");
      buffer = Buffer.concat([buffer, chunk]);
      if (phase !== "command") return onLogin(buffer.toString("utf8"));
      for (let at = buffer.indexOf(10); at !== -1 && !done; at = buffer.indexOf(10)) {
        const line = buffer.toString("utf8", 0, at).replace(/\r$/, "");
        buffer = buffer.subarray(at + 1);
        onLine(line);
      }
    };
    const onEnd = () => {
      if (!done) end(phase === "command" ? "closed-after-send" : "unreachable");
    };

    wait(limits.loginMs, () => end(phase === "connecting" ? "unreachable" : "login-timeout"));
    try {
      socket = connectTcp({ host, port });
      // The listeners stay, so a late error can't end the agent.
      socket.on("error", onEnd);
      socket.on("close", onEnd);
      socket.on("data", onData);
      socket.on("connect", () => {
        if (!done && phase === "connecting") phase = "password";
      });
    } catch {
      end("unreachable");
    }
  });
}
