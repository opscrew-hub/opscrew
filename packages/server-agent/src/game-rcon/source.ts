/**
 * The `source` adapter (feature 091, plan.md D2, research.md R2 and R7): Valve's Source RCON over
 * TCP, today's client (`rconCommand` in the Docker game agent) behind the adapter interface. Log in
 * (type 3), then for each step send its command (type 2) and take its type 0 answer packet(s) with
 * its id (joining multiple packets with a quiet window when `step.multiPacket` is set). One
 * connection per session, one login, never a command twice. No imports but the receipt helpers and
 * types: it is bundled into the agents' fragment, and the agent hands it `net.connect`.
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
/** Multi-packet Source RCON (Minecraft Java, CoD4x): quiet window and total joined byte cap. */
const MULTI_PACKET_QUIET_MS = 400;
const MAX_MULTI_PACKET_BYTES = 65_536;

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
    let parts: string[] = [];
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
          completeStep(parts.join(""));
        } else {
          fail(ended(phase === "login" ? "login-timeout" : "timeout-after-send"));
        }
      }, RCON_LIMITS.commandTimeoutMs);
    };
    const sendStep = () => {
      const step = steps[results.length];
      if (!step) return finish();
      // From here the command may have left: a failure is `unknown`, never `none`.
      phase = "command";
      parts = [];
      joinedBytes = 0;
      arm();
      socket?.write(packet(FIRST_COMMAND_ID + results.length, TYPE_COMMAND, step.command));
    };
    const completeStep = (body: string) => {
      clearTimeout(quietTimer);
      parts = [];
      joinedBytes = 0;
      const result = received(body);
      const step = steps[results.length];
      results.push(result);
      if (results.length === steps.length) return finish();
      const verdict = step?.check?.(result);
      if (verdict?.stop) return finish(verdict.code);
      sendStep();
    };
    const onPacket = (id: number, type: number, body: string) => {
      if (phase === "login") {
        // Source games send an empty answer (type 0) before the login's (type 2).
        if (type !== TYPE_LOGIN_ANSWER) return;
        if (id === -1) return fail("login-refused");
        if (id !== LOGIN_ID) return fail("malformed");
        return sendStep();
      }
      if (type !== TYPE_ANSWER || id !== FIRST_COMMAND_ID + results.length) return;
      const step = steps[results.length];
      if (step?.multiPacket !== true) return completeStep(body);
      joinedBytes += Buffer.byteLength(body, "utf8");
      if (joinedBytes > MAX_MULTI_PACKET_BYTES) return fail("oversized");
      parts.push(body);
      const joined = parts.join("");
      if (step.complete?.(joined) === true) return completeStep(joined);
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => completeStep(parts.join("")), MULTI_PACKET_QUIET_MS);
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
        const body = buffer.toString("utf8", 12, 4 + size - 2);
        buffer = buffer.subarray(4 + size);
        onPacket(id, type, body);
      }
    };
    const onEnd = () => {
      if (done) return;
      if (phase === "command" && parts.length > 0 && buffer.length === 0) {
        completeStep(parts.join(""));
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
