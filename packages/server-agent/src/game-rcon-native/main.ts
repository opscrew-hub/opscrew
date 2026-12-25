/**
 * The fragment with RCON for bare-metal LinuxGSM games (#600). `gen:bundle` builds it into an IIFE
 * for Node 18 (`GAME_RCON_SCRIPT`) that the native game agent embeds only for a game of
 * `LINUXGSM_RCON_GAMES`. It sets one global, `OpsCrewGameRcon`, and reaches only `node:net` through
 * `require`, which an ESM host defines with `createRequire(import.meta.url)`.
 */
import { connect } from "node:net";
import { maskedAnswer, withoutParts } from "./answer";
import { type ConsoleResult, runSourceCommand, type SourceConsoleOptions } from "./console";
import { rconEndpoint } from "./listeners";
import { setRconFiles } from "./settings";

const api = Object.freeze({
  setRconFiles,
  rconEndpoint,
  runSourceCommand: (
    options: Pick<SourceConsoleOptions, "host" | "port" | "zeroId" | "mask">,
    command: string,
    password: string,
  ): Promise<ConsoleResult> =>
    runSourceCommand(
      {
        connectTcp: connect,
        host: options.host,
        port: options.port,
        zeroId: options.zeroId === true,
        ...(options.mask === undefined ? {} : { mask: options.mask }),
      },
      command,
      password,
    ),
  /** BattlEye's answers come through feature 091's adapter, which joins their parts. */
  maskedAnswer,
  withoutParts,
});

(globalThis as { OpsCrewGameRcon?: typeof api }).OpsCrewGameRcon = api;
