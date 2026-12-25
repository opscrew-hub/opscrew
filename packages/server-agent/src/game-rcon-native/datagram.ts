/**
 * One console command to a GoldSrc or Quake family game (#601), whose console answers on UDP at the
 * game's own port. The games differ in the first packet, in what stands in for the password and in
 * the words around an answer. None marks an answer's end, and all of them run a command and send
 * its whole answer in one go, so a pause ends it.
 *
 * `goldsrc` and `quake` send the password readable, and `quakeworld` a hash that works for a minute:
 * the caller reaches the game only inside the server. A command goes once; only the question for a
 * challenge, which holds nothing secret, is asked again.
 */
import { createHash } from "node:crypto";
import { mayHaveRun, notSent, type RconRefusalCode } from "../game-rcon/receipt";
import type { CreateUdpSocket, RconUdpSocket } from "../game-rcon/transport";
import { answerResult } from "./answer";
import type { ConsoleResult } from "./console";
import { hmacMd4 } from "./md4";

export const DATAGRAM_PROTOCOLS = ["goldsrc", "quake", "quakeworld", "darkplaces"] as const;
export type DatagramProtocol = (typeof DATAGRAM_PROTOCOLS)[number];

export const DATAGRAM_LIMITS = {
  /** How long the game may take to give its challenge. */
  loginMs: 5_000,
  /** How long until the question for a challenge goes again. */
  askMs: 1_000,
  /** How long the command may wait for its first answer. */
  answerMs: 10_000,
  /**
   * How long after a packet another one still belongs to the answer. Some of the games drop a
   * command that comes within half a second of the last one.
   */
  quietMs: 600,
  /** How long the whole answer may take. */
  totalMs: 15_000,
  /** The most of an answer that is kept, in bytes. */
  maxAnswerBytes: 16_384,
} as const;

export interface DatagramOptions {
  readonly createSocket: CreateUdpSocket;
  readonly host: string;
  readonly port: number;
  readonly now?: () => number;
  /** Masks secrets in the whole answer, before it is cut. */
  readonly mask?: (text: string) => string;
  readonly limits?: { readonly [K in keyof typeof DATAGRAM_LIMITS]: number };
}

interface Dialect {
  /** The question for a challenge, and the challenge in its answer. */
  readonly challenge?: { readonly ask: string; readonly answer: RegExp };
  /** The command's packet, without the four bytes in front. */
  readonly packet: (o: {
    readonly password: string;
    readonly command: string;
    readonly challenge: string;
    readonly now: number;
  }) => Buffer;
  /** What an answer's packet starts with. */
  readonly answer: string;
  /** What the whole answer starts with when the game took no command, and why. */
  readonly refusals: readonly (readonly [RegExp, ConsoleResult])[];
  readonly decode?: (bytes: Buffer) => string;
}

const REFUSED = notSent("login-refused");
const HEAD = Buffer.from([255, 255, 255, 255]);

const DIALECTS: Readonly<Record<DatagramProtocol, Dialect>> = {
  goldsrc: {
    challenge: { ask: "challenge rcon\n", answer: /^challenge rcon (\d{1,10})\s*\0*$/ },
    packet: ({ password, command, challenge }) =>
      Buffer.from(`rcon ${challenge} "${password}" ${command}`),
    answer: "l",
    refusals: [
      [/^Bad rcon_password\.\s+Bad challenge\./, notSent("malformed")],
      [/^Bad rcon_password\./, REFUSED],
    ],
  },
  quake: {
    packet: ({ password, command }) => Buffer.from(`rcon ${password} ${command}`),
    answer: "print\n",
    refusals: [
      [
        /^(?:Bad rcon_?password|Invalid password\.|No rconpassword set|The server must set 'rcon_password')/,
        REFUSED,
      ],
    ],
  },
  quakeworld: {
    packet: ({ password, command, now }) => {
      const time = Buffer.alloc(8);
      time.writeBigUInt64LE(BigInt(Math.floor(now / 1000)));
      const stamp = time.toString("hex").toUpperCase();
      const hash = createHash("sha1").update(`rcon ${password}${stamp} `);
      for (const word of words(command)) hash.update(`${word} `);
      return Buffer.from(`rcon ${hash.digest("hex").toUpperCase()}${stamp} ${command}`);
    },
    answer: "n",
    // The same words answer a wrong password and more commands in a second than the game takes.
    refusals: [[/^Bad rcon_password\./, mayHaveRun("refused-or-limited")]],
    // Letters come in two colours, the second one with the eighth bit set.
    decode: (bytes) => Buffer.from(bytes.map((byte) => byte & 0x7f)).toString("latin1"),
  },
  darkplaces: {
    challenge: { ask: "getchallenge", answer: /^challenge ([!-~]{11,64})(?:\0|$)/ },
    packet: ({ password, command, challenge }) => {
      const signed = Buffer.from(`${challenge} ${command}`);
      return Buffer.concat([
        Buffer.from("srcon HMAC-MD4 CHALLENGE "),
        hmacMd4(password, signed),
        Buffer.from(" "),
        signed,
      ]);
    },
    answer: "n",
    refusals: [[/^(?:\^\w)*server denied rcon access to /, REFUSED]],
  },
};

/** A command's words as QuakeWorld's server splits it, which are what its hash is over. */
function words(command: string): string[] {
  const found: string[] = [];
  for (const [word, quoted] of command.matchAll(/"([^"]*)"?|\/\/.*|[^ \t]+/g)) {
    if (quoted === undefined && word.startsWith("//")) break;
    found.push(quoted ?? word);
  }
  return found;
}

/** Sends `command` once and collects its answer. Never rejects. */
export function runDatagramCommand(
  protocol: DatagramProtocol,
  {
    createSocket,
    host,
    port,
    now = Date.now,
    mask = (text) => text,
    limits = DATAGRAM_LIMITS,
  }: DatagramOptions,
  command: string,
  password: string,
): Promise<ConsoleResult> {
  const dialect = DIALECTS[protocol];
  return new Promise((resolve) => {
    let socket: RconUdpSocket | undefined;
    let phase: "opening" | "asking" | "command" = "opening";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let again: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const parts: Buffer[] = [];
    let size = 0;

    const finish = (result: ConsoleResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(again);
      clearTimeout(deadline);
      try {
        socket?.close();
      } catch {
        // Already gone.
      }
      resolve(result);
    };
    const answered = () => {
      const bytes = Buffer.concat(parts);
      const text = dialect.decode?.(bytes) ?? bytes.toString("utf8");
      const refusal = dialect.refusals.find(([pattern]) => pattern.test(text));
      finish(
        refusal?.[1] ??
          answerResult(text, { mask, secret: password, maxBytes: limits.maxAnswerBytes }),
      );
    };
    const end = (code: RconRefusalCode) => {
      if (parts.length > 0) answered();
      else finish(phase === "command" ? mayHaveRun(code) : notSent(code));
    };
    const wait = (ms: number, then: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(then, ms);
    };
    const send = (body: Buffer) => {
      socket?.send(Buffer.concat([HEAD, body]), (error) => {
        if (error) end(phase === "command" ? "closed-after-send" : "unreachable");
      });
    };
    const sendCommand = (challenge: string) => {
      clearInterval(again);
      phase = "command";
      wait(limits.answerMs, () => end("timeout-after-send"));
      deadline = setTimeout(() => end("timeout-after-send"), limits.totalMs);
      send(dialect.packet({ password, command, challenge, now: now() }));
    };
    const onMessage = (message: Uint8Array) => {
      const packet = Buffer.from(message);
      if (done || !packet.subarray(0, 4).equals(HEAD)) return;
      const body = packet.subarray(4);
      if (phase === "asking") {
        const challenge = dialect.challenge?.answer.exec(body.toString("latin1"))?.[1];
        if (challenge !== undefined) sendCommand(challenge);
        return;
      }
      if (phase !== "command" || !body.toString("latin1").startsWith(dialect.answer)) return;
      let last = body.length;
      while (last > dialect.answer.length && body[last - 1] === 0) last--;
      parts.push(Buffer.from(body.subarray(dialect.answer.length, last)));
      size += body.length;
      if (size > limits.maxAnswerBytes * 2) answered();
      else wait(limits.quietMs, answered);
    };

    wait(limits.loginMs, () => end("unreachable"));
    try {
      socket = createSocket("udp4");
      // The listeners stay, so a late error can't end the agent. A refused port shows up here.
      socket.on("error", () => end(phase === "command" ? "closed-after-send" : "unreachable"));
      socket.on("message", onMessage);
      // Connected, so that only the game's own address and port are heard.
      socket.connect(port, host, (error) => {
        if (done) return;
        if (error) return end("unreachable");
        const { challenge } = dialect;
        if (challenge === undefined) return sendCommand("");
        phase = "asking";
        const ask = () => send(Buffer.from(challenge.ask));
        wait(limits.loginMs, () => end("login-timeout"));
        again = setInterval(ask, limits.askMs);
        ask();
      });
    } catch {
      end("unreachable");
    }
  });
}
