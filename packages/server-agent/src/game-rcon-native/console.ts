/**
 * One console command over Valve's Source RCON to a bare-metal LinuxGSM game (#600). The `source`
 * adapter of feature 091 takes the first answer packet alone, which is enough for its controls; the
 * games here also send long answers in several packets, answer slowly, and send packets nobody asked
 * for. One connection, one login, and the command once.
 */
import { mayHaveRun, notSent, type RconRefusalCode, type RconResult } from "../game-rcon/receipt";
import type { ConnectTcp, RconTcpSocket } from "../game-rcon/transport";
import { maskedAnswer } from "./answer";

export const SOURCE_CONSOLE_LIMITS = {
  /** How long the connection and the login may take together. */
  loginMs: 5_000,
  /** How long the command may wait for its first answer. */
  answerMs: 10_000,
  /** How long after a packet another one still belongs to the answer. */
  quietMs: 400,
  /** How long the whole answer may take. */
  totalMs: 15_000,
  /** The most of an answer that is kept, in bytes. */
  maxAnswerBytes: 16_384,
  /** The largest packet read; no game's documented size comes near it. */
  maxPacketBytes: 65_536,
} as const;

export interface SourceConsoleOptions {
  readonly connectTcp: ConnectTcp;
  readonly host: string;
  readonly port: number;
  /**
   * The game's answers don't carry the command's id: they have 0 (Palworld, HumanitZ) or the login's,
   * and may have the login's type (Conan Exiles). Other games send unasked packets with these.
   */
  readonly zeroId?: boolean;
  /**
   * Masks secrets in the answer. It gets the text before the cut, which could leave a part of a
   * secret that no longer looks like one.
   */
  readonly mask?: (text: string) => string;
  readonly limits?: { readonly [K in keyof typeof SOURCE_CONSOLE_LIMITS]: number };
}

export interface ConsoleResult extends RconResult {
  /** The answer was longer than what is kept. */
  readonly truncated?: true;
  /** With `answered`: the game says that the command failed, and `answer` is why. */
  readonly failed?: true;
}

const LOGIN_ID = 1;
const COMMAND_ID = 2;
/** What ARK answers for a command that has nothing to say. */
const NO_RESPONSE = /^Server received, But no response!!\s*$/;

function packet(id: number, type: number, body: string): Buffer {
  const text = Buffer.from(body, "utf8");
  const bytes = Buffer.alloc(14 + text.length);
  bytes.writeInt32LE(10 + text.length, 0);
  bytes.writeInt32LE(id, 4);
  bytes.writeInt32LE(type, 8);
  text.copy(bytes, 12);
  return bytes;
}

/** Logs in, sends `command` once and collects its answer. Never rejects. */
export function runSourceCommand(
  {
    connectTcp,
    host,
    port,
    zeroId = false,
    mask = (text) => text,
    limits = SOURCE_CONSOLE_LIMITS,
  }: SourceConsoleOptions,
  command: string,
  password: string,
): Promise<ConsoleResult> {
  return new Promise((resolve) => {
    let socket: RconTcpSocket | undefined;
    let phase: "connecting" | "login" | "command" = "connecting";
    let buffer = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    /** How many bytes at the front of `buffer` came before the command left, so can't answer it. */
    let stale = 0;
    const parts: Buffer[] = [];
    let size = 0;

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
    const answered = (cut = false) => {
      const { answer, truncated } = maskedAnswer(Buffer.concat(parts).toString("utf8"), {
        mask,
        secret: password,
        maxBytes: limits.maxAnswerBytes,
      });
      const part = truncated || cut ? ({ truncated: true } as const) : {};
      if (answer === "" || NO_RESPONSE.test(answer)) finish({ receipt: "acknowledged", ...part });
      else finish({ receipt: "answered", answer, ...part });
    };
    /** The session is over: with the answer so far, or what is known without one. */
    const end = (code: RconRefusalCode) => {
      // Of these ends, only the game closing after a whole packet leaves a whole answer.
      if (phase === "command" && parts.length > 0) {
        answered(code !== "closed-after-send" || buffer.length > 0);
      } else finish(phase === "command" ? mayHaveRun(code) : notSent(code));
    };
    const wait = (ms: number, then: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(then, ms);
    };
    /** After the pause that ends an answer: goes on waiting while a part of a packet is here. */
    const settled = (): void => {
      if (buffer.length > 0) wait(limits.quietMs, settled);
      else answered();
    };
    const onPacket = (id: number, type: number, body: Buffer) => {
      if (phase === "login") {
        // Source games send an empty answer (type 0) before the login's (type 2).
        if (type !== 2) return;
        if (id === -1) return end("login-refused");
        if (id !== LOGIN_ID && !(zeroId && id === 0)) return;
        phase = "command";
        stale = buffer.length;
        wait(limits.answerMs, () => end("timeout-after-send"));
        deadline = setTimeout(() => end("timeout-after-send"), limits.totalMs);
        socket?.write(packet(COMMAND_ID, 2, command));
        return;
      }
      // Chat, logs and keep-alives have other ids, often 0.
      const own = id === COMMAND_ID && type === 0;
      const loose = zeroId && [0, LOGIN_ID, COMMAND_ID].includes(id) && (type === 0 || type === 2);
      if (!own && !loose) return;
      parts.push(Buffer.from(body));
      size += body.length;
      if (size > limits.maxAnswerBytes) answered();
      else wait(limits.quietMs, settled);
    };
    const onData = (chunk: Uint8Array) => {
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (!done && buffer.length >= 4) {
        const length = buffer.readInt32LE(0);
        if (length < 8) return end("malformed");
        if (length > limits.maxPacketBytes) return end("oversized");
        if (buffer.length < 4 + length) return;
        const content = buffer.subarray(12, 4 + length);
        let last = content.length;
        while (last > 0 && last > content.length - 2 && content[last - 1] === 0) last--;
        const [id, type] = [buffer.readInt32LE(4), buffer.readInt32LE(8)];
        buffer = buffer.subarray(4 + length);
        if (stale > 0) {
          stale -= 4 + length;
          continue;
        }
        onPacket(id, type, content.subarray(0, last));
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
        if (done) return;
        phase = "login";
        socket?.write(packet(LOGIN_ID, 3, password));
      });
    } catch {
      end("unreachable");
    }
  });
}
