/**
 * The `bercon` adapter (feature 091, plan.md D2, research.md R4 and R7): RCON over UDP in the
 * framing of BattlEye's BERCon protocol document. Log in (resent at most twice within the login's
 * 5 seconds, since a login runs nothing), then for each step send its command once and take its
 * acknowledgement, its split answer, or a server message its `match` accepts; then `@logout` and
 * close. Every server message is acknowledged, as the protocol requires. No imports but the CRC,
 * the receipt helpers and types: it is bundled into the agents' fragment, and the agent hands it
 * `dgram.createSocket`.
 *
 * Whether Arma Reforger's own RCON uses exactly this framing, and whether its answers come in the
 * acknowledgement or as server messages, is not on an official page (research.md R4); T9110's
 * transcripts settle both. So the framing stays in the first section below, apart from the
 * session, and anything else fails closed: it is dropped, never read as an answer.
 */
import { checkSteps, RCON_LIMITS, type RconAdapter, type RconStep } from "./adapter";
import { crc32 } from "./crc32";
import { endSession, mayHaveRun, type RconRefusalCode, type RconResult, received } from "./receipt";
import type { CreateUdpSocket, RconUdpSocket } from "./transport";

// The framing: BattlEye's BERCon protocol document (research.md R4).

/** 'B', 'E', the CRC32 and 0xFF. */
const HEADER_BYTES = 7;
const TYPE_LOGIN = 0x00;
const TYPE_COMMAND = 0x01;
const TYPE_MESSAGE = 0x02;
/** The protocol gives no size limit: the header, the type, a sequence number and 16 KiB of text. */
const MAX_DATAGRAM_BYTES = HEADER_BYTES + 2 + RCON_LIMITS.maxAnswerBytes.bercon;

/** A server's datagram whose header, CRC and payload check out. */
type ServerPacket =
  | { readonly type: "login"; readonly accepted: boolean }
  | { readonly type: "answer"; readonly seq: number; readonly text: Uint8Array }
  | {
      readonly type: "part";
      readonly seq: number;
      readonly count: number;
      readonly index: number;
      readonly text: Uint8Array;
    }
  | { readonly type: "message"; readonly seq: number; readonly text: string };

/**
 * A datagram around a payload: 'B', 'E', the CRC32 of the bytes after it (0xFF and the payload),
 * then 0xFF. The document doesn't give the CRC's byte order; it is written little-endian, which
 * T9110's transcripts are to confirm.
 */
function frame(payload: Uint8Array): Buffer {
  const bytes = Buffer.alloc(HEADER_BYTES + payload.length);
  bytes.write("BE", 0, "latin1");
  bytes[6] = 0xff;
  bytes.set(payload, HEADER_BYTES);
  bytes.writeUInt32LE(crc32(bytes.subarray(6)), 2);
  return bytes;
}

/** A login: 0x00 and the password. */
const loginPacket = (password: string): Buffer =>
  frame(Buffer.concat([Buffer.of(TYPE_LOGIN), Buffer.from(password, "utf8")]));

/** A command: 0x01, its sequence number, the command. */
const commandPacket = (seq: number, command: string): Buffer =>
  frame(Buffer.concat([Buffer.of(TYPE_COMMAND, seq), Buffer.from(command, "utf8")]));

/** A server message's acknowledgement: 0x02 and its sequence number. */
const messageAckPacket = (seq: number): Buffer => frame(Buffer.of(TYPE_MESSAGE, seq));

/**
 * Reads a server's datagram: `oversized` past the bound; `malformed` for a wrong header, a bad
 * CRC, or a payload no packet of the protocol has.
 */
function readPacket(datagram: Uint8Array): ServerPacket | "malformed" | "oversized" {
  if (datagram.length > MAX_DATAGRAM_BYTES) return "oversized";
  // Every packet has a type and one more byte: a login's status, or a sequence number.
  if (datagram.length < HEADER_BYTES + 2) return "malformed";
  const bytes = Buffer.from(datagram.buffer, datagram.byteOffset, datagram.length);
  if (bytes[0] !== 0x42 || bytes[1] !== 0x45 || bytes[6] !== 0xff) return "malformed";
  if (bytes.readUInt32LE(2) !== crc32(bytes.subarray(6))) return "malformed";
  const type = bytes[HEADER_BYTES];
  const seq = bytes[HEADER_BYTES + 1] ?? 0;
  const rest = bytes.subarray(HEADER_BYTES + 2);
  if (type === TYPE_LOGIN) {
    // 0x00, then 0x01 (accepted) or 0x00 (refused).
    return rest.length === 0 && seq <= 1 ? { type: "login", accepted: seq === 1 } : "malformed";
  }
  if (type === TYPE_COMMAND) {
    // 0x01, the sequence number, then the answer, or one part of a split answer: 0x00, the
    // number of parts, the part's index, its text.
    if (rest[0] !== 0x00) return { type: "answer", seq, text: rest };
    const count = rest[1] ?? 0;
    const index = rest[2] ?? 0;
    if (rest.length < 3 || count === 0 || index >= count) return "malformed";
    return { type: "part", seq, count, index, text: rest.subarray(3) };
  }
  if (type === TYPE_MESSAGE) return { type: "message", seq, text: rest.toString("utf8") };
  return "malformed";
}

// The session.

/** Where the adapter reaches the game's RCON. */
export interface BerconAdapterOptions {
  readonly createUdpSocket: CreateUdpSocket;
  readonly host: string;
  readonly port: number;
}

/** The login datagrams a session may send: the first and at most two resends (spec FR-9131). */
const LOGIN_DATAGRAMS = 3;
const LOGIN_RESEND_MS = Math.floor(RCON_LIMITS.commandTimeoutMs / LOGIN_DATAGRAMS);
/** Frees the game's RCON slot (research.md R4). */
const LOGOUT = "@logout";
/** The most the end waits for `@logout` to leave, so a session always ends. */
const LOGOUT_WAIT_MS = 1_000;

/** The `bercon` adapter for one game's RCON. */
export function berconAdapter(options: BerconAdapterOptions): RconAdapter {
  return {
    protocol: "bercon",
    version: 1,
    runSession: async (steps, { password }) => {
      checkSteps(steps);
      return runSession(options, steps, password);
    },
  };
}

function runSession(
  { createUdpSocket, host, port }: BerconAdapterOptions,
  steps: readonly RconStep[],
  password: string,
): Promise<RconResult[]> {
  return new Promise((resolve) => {
    const results: RconResult[] = [];
    let socket: RconUdpSocket | undefined;
    /** `window`: the step's empty acknowledgement came; its `match` may still take a message. */
    let phase: "connecting" | "login" | "command" | "window" = "connecting";
    let loggedIn = false;
    let logins = 0;
    let nextSeq = 0;
    /** The sequence number of the step in flight. */
    let stepSeq = -1;
    /** The step's split answer so far, by index, and how many parts it has. */
    let parts: Map<number, Uint8Array> | undefined;
    let partCount = 0;
    /** Why the phase's last refused datagram was dropped: the code when nothing better comes. */
    let dropped: "malformed" | "oversized" | undefined;
    /** Server messages by sequence number: a repeat is acknowledged again but read once. */
    const messages = new Map<number, string>();
    let done = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let resend: ReturnType<typeof setTimeout> | undefined;

    /** Sends one datagram; `then` learns whether the socket failed to send it. */
    const send = (datagram: Buffer, then?: (failed: boolean) => void) => {
      try {
        socket?.send(datagram, (error) => then?.(Boolean(error)));
      } catch {
        then?.(true);
      }
    };
    /** Ends the session: `@logout` once logged in, whatever happened, then the socket closes. */
    const end = (code?: RconResult["code"]) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(resend);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearTimeout(deadline);
        try {
          socket?.close();
        } catch {
          // Already closed: nothing more to release.
        }
        resolve(endSession(results, steps.length, code));
      };
      if (!loggedIn) return close();
      deadline = setTimeout(close, LOGOUT_WAIT_MS);
      send(commandPacket(nextSeq++, LOGOUT), close);
    };
    /** Whether the step in flight was acknowledged: its empty acknowledgement, or a part. */
    const acknowledged = () => phase === "window" || parts !== undefined;
    /** Ends the session on a failure: the step in flight may have run, or was acknowledged. */
    const fail = (code: RconRefusalCode) => {
      if (done) return;
      if (phase === "command" || phase === "window") {
        results.push(acknowledged() ? received("") : mayHaveRun(code));
      }
      end(code);
    };
    const arm = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (phase === "connecting") fail("unreachable");
        else if (phase === "login") fail(dropped ?? "login-timeout");
        // A missing part, or no matching message in the window: the game took it, no answer.
        else if (acknowledged()) stepDone(received(""));
        else fail(dropped ?? "timeout-after-send");
      }, ms);
    };

    const sendLogin = () => {
      if (done || phase !== "login") return;
      logins += 1;
      if (logins < LOGIN_DATAGRAMS) resend = setTimeout(sendLogin, LOGIN_RESEND_MS);
      send(loginPacket(password), (failed) => {
        if (failed && phase === "login") fail("unreachable");
      });
    };
    const sendStep = () => {
      const step = steps[results.length];
      if (!step) return end();
      const index = results.length;
      stepSeq = nextSeq++;
      parts = undefined;
      dropped = undefined;
      // From here the command may have left: a failure is `unknown`, never `none`, and nothing
      // sends it again.
      phase = "command";
      arm(RCON_LIMITS.commandTimeoutMs);
      send(commandPacket(stepSeq, step.command), (failed) => {
        if (failed && results.length === index) fail("closed-after-send");
      });
    };
    const stepDone = (result: RconResult) => {
      const step = steps[results.length];
      results.push(result);
      if (results.length === steps.length) return end();
      const verdict = step?.check?.(result);
      if (verdict?.stop) return end(verdict.code);
      sendStep();
    };
    /** The step's whole answer came; an empty one waits out the window for a step with `match`. */
    const answered = (text: Uint8Array) => {
      if (text.length === 0 && steps[results.length]?.match) {
        phase = "window";
        return arm(RCON_LIMITS.messageWindowMs);
      }
      stepDone(received(Buffer.from(text).toString("utf8")));
    };
    const onPart = (count: number, index: number, text: Uint8Array) => {
      if (parts !== undefined && count !== partCount) {
        dropped = "malformed";
        return;
      }
      // Past a bound the game still took the command; its answer is never read.
      if (count > RCON_LIMITS.maxAnswerParts) return stepDone(received(""));
      if (parts === undefined) {
        parts = new Map();
        partCount = count;
      }
      // A repeated part replaces itself. Parts are joined in index order, then read as UTF-8.
      parts.set(index, text);
      if (parts.size < partCount) return;
      const ordered = [...parts.entries()].sort(([a], [b]) => a - b);
      const joined = Buffer.concat(ordered.map(([, part]) => part));
      if (joined.length > RCON_LIMITS.maxAnswerBytes.bercon) return stepDone(received(""));
      answered(joined);
    };
    const onServerMessage = (seq: number, text: string) => {
      // The protocol needs each one acknowledged, or the server drops the client. Not a resend.
      send(messageAckPacket(seq));
      if (messages.get(seq) === text) return;
      messages.set(seq, text);
      // Only a message after the step's empty acknowledgement, within the window, that the
      // step's `match` accepts.
      if (phase === "window" && steps[results.length]?.match?.(text)) stepDone(received(text));
    };
    const onMessage = (datagram: Uint8Array) => {
      if (done) return;
      const packet = readPacket(datagram);
      if (packet === "malformed" || packet === "oversized") {
        dropped = packet;
        return;
      }
      if (packet.type === "message") return onServerMessage(packet.seq, packet.text);
      if (packet.type === "login") {
        if (phase !== "login") return;
        clearTimeout(resend);
        if (!packet.accepted) return fail("login-refused");
        loggedIn = true;
        return sendStep();
      }
      // An answer counts only for the step in flight, until it has one.
      if (phase !== "command" || packet.seq !== stepSeq) return;
      if (packet.type === "answer") return answered(packet.text);
      onPart(packet.count, packet.index, packet.text);
    };
    const onError = () =>
      fail(phase === "command" || phase === "window" ? "closed-after-send" : "unreachable");

    arm(RCON_LIMITS.commandTimeoutMs);
    try {
      socket = createUdpSocket("udp4");
      // Listeners stay after the end, so a late error can't crash the agent.
      socket.on("error", onError);
      socket.on("message", onMessage);
      socket.connect(port, host, (error) => {
        if (done) return;
        if (error) return fail("unreachable");
        phase = "login";
        arm(RCON_LIMITS.commandTimeoutMs);
        sendLogin();
      });
    } catch {
      fail("unreachable");
    }
  });
}
