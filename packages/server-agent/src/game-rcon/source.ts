/**
 * The `source` adapter (feature 091, plan.md D2, D11; research.md R2, R7, R12): Valve's Source
 * RCON over TCP, today's client (`rconCommand` in the Docker game agent) behind the adapter
 * interface. Log in (type 3), then for each step send its command (type 2) and take its type 0
 * answer packet(s) with its id. When `step.multiPacket` is set, packets with the step's id are
 * joined up to the step's byte limit until a proven end: either the dialect's `complete` predicate
 * or a Valve `SERVERDATA_RESPONSE_VALUE` (type 0) follow-up packet (`endProbe: "response-value"`).
 * Without a proven end, the step fails closed as `ambiguous`. Dialects for Garry's Mod can set
 * `padSizeByte: true` so no command packet has low size byte `0x16`. One connection per session,
 * one login, never a command twice. No imports but the receipt helpers and types: it is bundled
 * into the agents' fragment, and the agent hands it `net.connect`.
 */
import { checkSteps, RCON_LIMITS, type RconAdapter, type RconStep } from "./adapter";
import { endSession, mayHaveRun, type RconRefusalCode, type RconResult, received } from "./receipt";
import type { ConnectTcp, RconTcpSocket } from "./transport";

/** Where the adapter reaches the game's RCON. */
export interface SourceAdapterOptions {
  readonly connectTcp: ConnectTcp;
  readonly host: string;
  readonly port: number;
}

const TYPE_LOGIN = 3;
const TYPE_LOGIN_ANSWER = 2;
const TYPE_COMMAND = 2;
const TYPE_ANSWER = 0;
/** The login's id, then one per step from 2, as today's client used. */
const LOGIN_ID = 1;
const FIRST_COMMAND_ID = 2;
/** Size, id and type after the size field come to 8 bytes; the two NULs to 2 more. */
const MIN_SIZE = 10;
const MAX_SIZE = RCON_LIMITS.maxAnswerBytes.source + MIN_SIZE;
/** Hard cap on joined multi-packet answer text, in bytes (feature 091, T9124). */
const MAX_MULTI_PACKET_BYTES = 65_536;
/** Quiet window for free-form `console-command` multi-packet joins (#666), in ms. */
const MULTI_PACKET_QUIET_MS = 400;
/** Low size byte (`22`, e.g. any 12-byte command) that causes Garry's Mod to drop the connection. */
const GMOD_DROP_SIZE_BYTE = 0x16;

/** A Source RCON packet: size, id, type, the body and two NULs, little-endian. */
function packet(id: number, type: number, body: string): Buffer {
  const text = Buffer.from(body, "utf8");
  const bytes = Buffer.alloc(14 + text.length);
  bytes.writeInt32LE(MIN_SIZE + text.length, 0);
  bytes.writeInt32LE(id, 4);
  bytes.writeInt32LE(type, 8);
  text.copy(bytes, 12);
  return bytes;
}

/** Appends a trailing space when `padSizeByte` is set and the packet's low size byte is `0x16`. */
function padCommand(command: string, padSizeByte: boolean): string {
  if (!padSizeByte) return command;
  const size = MIN_SIZE + Buffer.byteLength(command, "utf8");
  return (size & 0xff) === GMOD_DROP_SIZE_BYTE ? `${command} ` : command;
}

/**
 * Accepts Valve's `SERVERDATA_RESPONSE_VALUE` mirror reply: an empty body (sent by Source engine,
 * Squad, Sandstorm) or the 4-byte `00 01 00 00` mirror terminator.
 */
function isValidProbeReply(body: Buffer): boolean {
  return (
    body.length === 0 ||
    (body.length === 4 && body[0] === 0 && body[1] === 1 && body[2] === 0 && body[3] === 0)
  );
}

function stepByteLimit(step: RconStep): number {
  if (step.maxAnswerBytes === undefined) return MAX_MULTI_PACKET_BYTES;
  if (!Number.isFinite(step.maxAnswerBytes) || step.maxAnswerBytes < 1) return 0;
  return Math.min(Math.floor(step.maxAnswerBytes), MAX_MULTI_PACKET_BYTES);
}

/** The `source` adapter for one game's RCON. */
export function sourceAdapter(options: SourceAdapterOptions): RconAdapter {
  return {
    protocol: "source",
    version: 1,
    runSession: async (steps, { password }) => {
      checkSteps(steps);
      return runSession(options, steps, password);
    },
  };
}

function runSession(
  { connectTcp, host, port }: SourceAdapterOptions,
  steps: readonly RconStep[],
  password: string,
): Promise<RconResult[]> {
  return new Promise((resolve) => {
    const results: RconResult[] = [];
    let socket: RconTcpSocket | undefined;
    let phase: "connecting" | "login" | "command" = "connecting";
    let buffer = Buffer.alloc(0);
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let nextId = FIRST_COMMAND_ID;
    let cmdId = FIRST_COMMAND_ID;
    let probeId: number | undefined;
    let parts: Buffer[] = [];
    let joinedBytes = 0;

    const finish = (code?: RconResult["code"]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(quietTimer);
      try {
        socket?.destroy();
      } catch {
        // Already gone: nothing more to release.
      }
      resolve(endSession(results, steps.length, code));
    };
    /** Ends the session: the step in flight may have run; the rest never ran. */
    const fail = (code: RconRefusalCode) => {
      if (done) return;
      if (phase === "command") results.push(mayHaveRun(code));
      finish(code);
    };
    /** A partial packet left at the end is a truncated one. */
    const ended = (code: RconRefusalCode): RconRefusalCode =>
      buffer.length > 0 ? "malformed" : code;
    const arm = () => {
      clearTimeout(timer);
      clearTimeout(quietTimer);
      timer = setTimeout(() => {
        if (phase === "connecting") fail("unreachable");
        else if (phase === "command" && parts.length > 0 && buffer.length === 0) {
          const step = steps[results.length];
          if (step?.endProbe === "quiet-window") {
            completeStep(Buffer.concat(parts).toString("utf8"));
            return;
          }
          // Multi-packet step received partial data without a proven end.
          fail("ambiguous");
        } else {
          fail(ended(phase === "login" ? "login-timeout" : "timeout-after-send"));
        }
      }, RCON_LIMITS.commandTimeoutMs);
    };
    const armQuiet = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        if (done) return;
        // Half a packet is already buffered: wait again for its remaining bytes (bounded by `timer`).
        if (buffer.length > 0) {
          armQuiet();
          return;
        }
        completeStep(Buffer.concat(parts).toString("utf8"));
      }, MULTI_PACKET_QUIET_MS);
    };
    const sendStep = () => {
      const step = steps[results.length];
      if (!step) return finish();
      if (step.multiPacket === true && step.complete === undefined && step.endProbe === undefined) {
        return finish("ambiguous");
      }
      cmdId = nextId++;
      probeId =
        step.multiPacket === true && step.endProbe === "response-value" ? nextId++ : undefined;
      // From here the command may have left: a failure is `unknown`, never `none`.
      phase = "command";
      parts = [];
      joinedBytes = 0;
      arm();
      const command = padCommand(step.command, step.padSizeByte === true);
      socket?.write(packet(cmdId, TYPE_COMMAND, command));
      if (probeId !== undefined) {
        socket?.write(packet(probeId, TYPE_ANSWER, ""));
      }
    };
    const completeStep = (body: string) => {
      clearTimeout(quietTimer);
      parts = [];
      joinedBytes = 0;
      probeId = undefined;
      const result = received(body);
      const step = steps[results.length];
      results.push(result);
      if (results.length === steps.length) return finish();
      const verdict = step?.check?.(result);
      if (verdict?.stop) return finish(verdict.code);
      sendStep();
    };
    const onPacket = (id: number, type: number, bodyBuf: Buffer) => {
      if (phase === "login") {
        // Source games send an empty answer (type 0) before the login's (type 2).
        if (type !== TYPE_LOGIN_ANSWER) return;
        if (id === -1) return fail("login-refused");
        if (id !== LOGIN_ID) return fail("malformed");
        return sendStep();
      }
      if (type !== TYPE_ANSWER) return;
      const step = steps[results.length];
      if (probeId !== undefined && id === probeId) {
        if (!isValidProbeReply(bodyBuf)) return fail("ambiguous");
        const joined = Buffer.concat(parts).toString("utf8");
        if (step?.complete !== undefined && step.complete(joined) !== true) {
          return fail("ambiguous");
        }
        return completeStep(joined);
      }
      if (id !== cmdId) return;
      if (step?.multiPacket !== true) {
        if (step?.maxAnswerBytes !== undefined && bodyBuf.length > stepByteLimit(step)) {
          return fail("oversized");
        }
        return completeStep(bodyBuf.toString("utf8"));
      }
      joinedBytes += bodyBuf.length;
      if (joinedBytes > stepByteLimit(step)) return fail("oversized");
      parts.push(bodyBuf);
      if (step.complete !== undefined) {
        const joined = Buffer.concat(parts).toString("utf8");
        if (step.complete(joined) === true) return completeStep(joined);
      }
      if (step.endProbe === "quiet-window") {
        armQuiet();
      }
    };
    const onData = (chunk: Uint8Array) => {
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (!done && buffer.length >= 4) {
        const size = buffer.readInt32LE(0);
        if (size < MIN_SIZE) return fail("malformed");
        if (size > MAX_SIZE) return fail("oversized");
        if (buffer.length < 4 + size) return;
        // Every packet ends with two NULs: the body's terminator and the empty string's.
        if (buffer[4 + size - 2] !== 0 || buffer[4 + size - 1] !== 0) return fail("malformed");
        const id = buffer.readInt32LE(4);
        const type = buffer.readInt32LE(8);
        const bodyBuf = Buffer.from(buffer.subarray(12, 4 + size - 2));
        buffer = buffer.subarray(4 + size);
        onPacket(id, type, bodyBuf);
      }
    };
    const onEnd = () => {
      if (done) return;
      if (phase === "command" && parts.length > 0 && buffer.length === 0) {
        const step = steps[results.length];
        if (step?.endProbe === "quiet-window") {
          completeStep(Buffer.concat(parts).toString("utf8"));
          return;
        }
        // Multi-packet step closed after partial data without a proven end.
        fail("ambiguous");
        return;
      }
      fail(phase === "command" ? ended("closed-after-send") : ended("unreachable"));
    };

    arm();
    try {
      socket = connectTcp({ host, port });
      // Listeners stay after the end, so a late error can't crash the agent.
      socket.on("error", onEnd);
      socket.on("close", onEnd);
      socket.on("data", onData);
      socket.on("connect", () => {
        if (done) return;
        phase = "login";
        socket?.write(packet(LOGIN_ID, TYPE_LOGIN, password));
      });
    } catch {
      fail("unreachable");
    }
  });
}
