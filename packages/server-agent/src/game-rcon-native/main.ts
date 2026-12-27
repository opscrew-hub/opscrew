/**
 * The fragment with RCON for bare-metal LinuxGSM games (#600, #601). `gen:bundle` builds it into an
 * IIFE for Node 18 (`GAME_RCON_SCRIPT`) that the native game agent embeds only for a game of
 * `LINUXGSM_RCON_GAMES`. It sets one global, `OpsCrewGameRcon`, and reaches only `node:crypto`,
 * `node:dgram`, `node:https` and `node:net` through `require`, which an ESM host defines with
 * `createRequire(import.meta.url)`. The host hands it its own WebSocket client.
 */
import { createSocket } from "node:dgram";
import { request } from "node:https";
import { connect } from "node:net";
import { maskedAnswer, withoutParts } from "./answer";
import { type ConsoleResult, runSourceCommand, SOURCE_CONSOLE_LIMITS } from "./console";
import {
  DATAGRAM_LIMITS,
  DATAGRAM_PROTOCOLS,
  type DatagramProtocol,
  runDatagramCommand,
} from "./datagram";
import { runHttpsCommand } from "./https";
import { rconEndpoint } from "./listeners";
import { gameLog, setRconFiles } from "./settings";
import { runTelnetCommand, TELNET_LIMITS } from "./telnet";
import { runWebCommand, WEB_LIMITS, type WebOptions } from "./web";

interface ConsoleOptions {
  readonly protocol: string;
  readonly host: string;
  readonly port: number;
  readonly zeroId?: boolean;
  readonly mask: (text: string) => string;
  readonly maxAnswerBytes?: number;
  readonly WebSocket?: WebOptions["WebSocket"];
}

function run(o: ConsoleOptions, command: string, password: string): Promise<ConsoleResult> {
  const { protocol, host, port, mask, maxAnswerBytes } = o;
  if ((DATAGRAM_PROTOCOLS as readonly string[]).includes(protocol)) {
    const limits =
      maxAnswerBytes === undefined ? DATAGRAM_LIMITS : { ...DATAGRAM_LIMITS, maxAnswerBytes };
    return runDatagramCommand(
      protocol as DatagramProtocol,
      { createSocket, host, port, mask, limits },
      command,
      password,
    );
  }
  if (protocol === "source") {
    const zeroId = o.zeroId === true;
    const limits =
      maxAnswerBytes === undefined
        ? SOURCE_CONSOLE_LIMITS
        : { ...SOURCE_CONSOLE_LIMITS, maxAnswerBytes };
    return runSourceCommand(
      { connectTcp: connect, host, port, zeroId, mask, limits },
      command,
      password,
    );
  }
  if (protocol === "telnet") {
    const limits =
      maxAnswerBytes === undefined ? TELNET_LIMITS : { ...TELNET_LIMITS, maxAnswerBytes };
    return runTelnetCommand({ connectTcp: connect, host, port, mask, limits }, command, password);
  }
  if (protocol === "satisfactory") {
    return runHttpsCommand({ request, host, port, mask }, command, password);
  }
  if (protocol === "webrcon" && o.WebSocket !== undefined) {
    const { WebSocket } = o;
    const limits = maxAnswerBytes === undefined ? WEB_LIMITS : { ...WEB_LIMITS, maxAnswerBytes };
    return runWebCommand({ WebSocket, host, port, mask, limits }, command, password);
  }
  throw new Error("No client for this protocol.");
}

let last: Promise<unknown> = Promise.resolve();

const api = Object.freeze({
  setRconFiles,
  gameLog,
  rconEndpoint,
  /** One command at a time: some games drop a second one that comes too soon, without a word. */
  runCommand: (o: ConsoleOptions, command: string, password: string): Promise<ConsoleResult> => {
    const next = last.then(() => run(o, command, password));
    last = next.catch(() => undefined);
    return next;
  },
  /** BattlEye's answers come through feature 091's adapter, which joins their parts. */
  maskedAnswer,
  withoutParts,
});

(globalThis as { OpsCrewGameRcon?: typeof api }).OpsCrewGameRcon = api;
