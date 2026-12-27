import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { describe, expect, it } from "vitest";
import { buildGameRconScript } from "../scripts/gen-bundle";
import { GAME_RCON_SCRIPT } from "./generated/game-rcon";

describe("GAME_RCON_SCRIPT", () => {
  it("is what the source builds: run gen:bundle when this fails", async () => {
    expect(GAME_RCON_SCRIPT).toBe(await buildGameRconScript());
  });

  it("sets one global, loads only Node's crypto and network modules and holds no secret", () => {
    const loaded: string[] = [];
    const require = createRequire(import.meta.url);
    const context = {
      require: (name: string) => {
        loaded.push(name);
        return require(name);
      },
      TextEncoder,
      TextDecoder,
      Buffer,
    };
    const before = Object.keys(context);
    runInNewContext(GAME_RCON_SCRIPT, context);
    expect(Object.keys(context).filter((name) => !before.includes(name))).toEqual([
      "OpsCrewGameRcon",
    ]);
    expect([...new Set(loaded)].toSorted()).toEqual([
      "node:crypto",
      "node:dgram",
      "node:https",
      "node:net",
    ]);
    const api = (context as unknown as { OpsCrewGameRcon: object }).OpsCrewGameRcon;
    expect(Object.keys(api).sort()).toEqual([
      "gameLog",
      "maskedAnswer",
      "rconEndpoint",
      "runCommand",
      "setRconFiles",
      "withoutParts",
    ]);
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      expect(GAME_RCON_SCRIPT.match(new RegExp(pattern.source, pattern.flags)), id).toBeNull();
    }
    // T9137: telnet runner forwards maxAnswerBytes into TELNET_LIMITS.
    expect(GAME_RCON_SCRIPT).toContain("TELNET_LIMITS");
    expect(GAME_RCON_SCRIPT).toMatch(
      /runTelnetCommand\(\{\s*connectTcp:\s*import_node_net\.connect,\s*host,\s*port,\s*mask,\s*limits\s*\}/,
    );
  });
});
