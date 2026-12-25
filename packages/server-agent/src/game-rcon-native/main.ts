/**
 * The fragment with RCON for bare-metal LinuxGSM games (#600). `gen:bundle` builds it into an IIFE
 * for Node 18 (`GAME_RCON_SCRIPT`) that the native game agent embeds only for a game of
 * `LINUXGSM_RCON_GAMES`. It sets one global, `OpsCrewGameRcon`, and reaches only `node:net` through
 * `require`, which an ESM host defines with `createRequire(import.meta.url)`.
 */
import { connect } from "node:net";
import { type ConsoleResult, runSourceCommand } from "./console";
import { rconEndpoint } from "./listeners";
import { setRconFiles } from "./settings";

const api = Object.freeze({
  setRconFiles,
  rconEndpoint,
  runSourceCommand: (
    options: { readonly host: string; readonly port: number },
    command: string,
    password: string,
  ): Promise<ConsoleResult> =>
    runSourceCommand(
      { connectTcp: connect, host: options.host, port: options.port },
      command,
      password,
    ),
});

(globalThis as { OpsCrewGameRcon?: typeof api }).OpsCrewGameRcon = api;
