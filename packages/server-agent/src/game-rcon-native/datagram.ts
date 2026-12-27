/**
 * One console command to a GoldSrc or Quake family game (#601), whose console answers on UDP at the
 * game's own port. The games differ in the first packet, in what stands in for the password and in
 * the words around an answer. None marks an answer's end, and all of them run a command and send
 * its whole answer in one go, so a pause ends it.
 *
 * `goldsrc`, `quake` and `fivem` send the password readable, and `quakeworld` a hash that works for
 * a minute: the caller reaches the game only inside the server. A command goes once; only the
 * question for a challenge, which holds nothing secret, is asked again.
 */
import { createHash } from "node:crypto";
import { DATAGRAM_RCON_PROTOCOLS, type DatagramRconProtocol } from "@opscrew/contracts";
import { mayHaveRun, notSent, type RconRefusalCode } from "../game-rcon/receipt";
import type { CreateUdpSocket, RconUdpSocket } from "../game-rcon/transport";
import { answerResult } from "./answer";
import type { ConsoleResult } from "./console";
import { hmacMd4 } from "./md4";

export const DATAGRAM_PROTOCOLS = DATAGRAM_RCON_PROTOCOLS;
export type DatagramProtocol = DatagramRconProtocol;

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
  /** The game sends a packet over 1400 bytes in pieces. */
  readonly splits?: true;
}

const REFUSED = notSent("login-refused");
/** Outsiders can cause the same answer, so it locks nothing: anyone could close the console. */
const REFUSED_OR_LIMITED = mayHaveRun("refused-or-limited");
const HEAD = Buffer.from([255, 255, 255, 255]);
/** Before a piece: these four bytes, the packet's number, then the piece's index and their count. */
const PIECE_HEAD = Buffer.from([254, 255, 255, 255]);
const PIECE_BYTES = 9;

/** Quake 3's packet, which FXServer (FiveM) takes too. */
const quakePacket: Dialect["packet"] = ({ password, command }) =>
  Buffer.from(`rcon ${password} ${command}`);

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
    splits: true,
  },
  quake: {
    packet: quakePacket,
    answer: "print\n",
    refusals: [
      [
        /^(?:Bad rcon_?password|Invalid password\.|No rconpassword set|The server must set 'rcon_password')/,
        REFUSED,
      ],
    ],
  },
  // FXServer takes five messages at once from an address, then one in five seconds, and drops the
  // others without a word. An accepted password lifts that limit, so only refused ones reach it.
  fivem: {
    packet: quakePacket,
    answer: "print ",
    refusals: [[/^(?:Invalid password\.|The server must set rcon_password)/, REFUSED]],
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
    refusals: [[/^Bad rcon_password\./, REFUSED_OR_LIMITED]],
    // Letters come in two colours, the second one with the eighth bit set. Map high-bit control
    // bytes (0x80-0x9f, 0xff) to U+FFFD rather than clearing their 8th bit so 0x8a cannot become
    // a newline and forge a status row; MVDSV yellow userids (0x12-0x1b) are low bytes and stay.
    decode: (bytes) => {
      let out = "";
      for (const byte of bytes) {
        if ((byte >= 0x80 && byte <= 0x9f) || byte === 0xff) out += "\uFFFD";
        else out += String.fromCharCode(byte & 0x7f);
      }
      return out;
    },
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
    // The same words answer a wrong password and a challenge that others' questions pushed out.
    refusals: [[/^(?:\^\w)*server denied rcon access to /, REFUSED_OR_LIMITED]],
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
    /** The packets not whole yet, by number: their pieces in order. */
    const split = new Map<number, (Buffer | undefined)[]>();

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
    const keep = (body: Buffer) => {
      if (!body.toString("latin1").startsWith(dialect.answer)) return false;
      let last = body.length;
      while (last > dialect.answer.length && body[last - 1] === 0) last--;
      parts.push(Buffer.from(body.subarray(dialect.answer.length, last)));
      return true;
    };
    /** The whole packet a piece completes, if it does. */
    const joined = (packet: Buffer): Buffer | undefined => {
      const number = packet.readUInt32LE(4);
      const place = packet[PIECE_BYTES - 1] ?? 0;
      const [index, total] = [place >> 4, place & 15];
      if (index >= total) return undefined;
      const pieces = split.get(number) ?? Array.from({ length: total }, () => undefined);
      split.set(number, pieces);
      if (pieces.length === total) pieces[index] = packet.subarray(PIECE_BYTES);
      const whole = pieces.filter((piece) => piece !== undefined);
      if (whole.length < pieces.length) return undefined;
      split.delete(number);
      return Buffer.concat(whole);
    };
    const answered = () => {
      const lost = split.size > 0;
      for (const pieces of split.values()) {
        const start = pieces.slice(0, pieces.indexOf(undefined)) as Buffer[];
        const packet = Buffer.concat(start);
        if (packet.subarray(0, 4).equals(HEAD)) keep(packet.subarray(4));
      }
      const bytes = Buffer.concat(parts);
      const text = dialect.decode?.(bytes) ?? bytes.toString("utf8");
      const refusal = dialect.refusals.find(([pattern]) => pattern.test(text));
      if (refusal !== undefined) return finish(refusal[1]);
      const o = { mask, secret: password, maxBytes: limits.maxAnswerBytes };
      finish({ ...answerResult(text, o), ...(lost ? { truncated: true } : {}) });
    };
    const end = (code: RconRefusalCode) => {
      if (parts.length > 0 || split.size > 0) answered();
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
      let packet: Buffer = Buffer.from(message);
      if (done) return;
      const piece =
        dialect.splits === true &&
        phase === "command" &&
        packet.length > PIECE_BYTES &&
        packet.subarray(0, 4).equals(PIECE_HEAD);
      if (piece) {
        size += packet.length;
        const whole = joined(packet);
        if (whole === undefined) {
          if (size > limits.maxAnswerBytes * 2) answered();
          else if (split.size > 0) wait(limits.quietMs, answered);
          return;
        }
        packet = whole;
      }
      if (!packet.subarray(0, 4).equals(HEAD)) return;
      const body = packet.subarray(4);
      if (phase === "asking") {
        const challenge = dialect.challenge?.answer.exec(body.toString("latin1"))?.[1];
        if (challenge !== undefined) sendCommand(challenge);
        return;
      }
      if (phase !== "command" || !keep(body)) return;
      if (!piece) size += body.length;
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
