import { GAME_RCON_DIALECTS, GAME_CONTROL_HANDLERS as PLAN_HANDLERS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ARMA_REFORGER_DIALECT, ARMA_REFORGER_HANDLERS } from "../game-rcon/dialects/arma-reforger";
import { COD4X_DIALECT } from "../game-rcon/dialects/cod4x";
import {
  ENEMY_TERRITORY_DIALECT,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "../game-rcon/dialects/id-games";
import { MINECRAFT_JAVA_DIALECT } from "../game-rcon/dialects/minecraft-java";
import { RUST_DIALECT } from "../game-rcon/dialects/rust";
import { controlHandler, GAME_CONTROL_HANDLERS, handlerKind } from "./handlers";

describe("the agent's handler table", () => {
  it("with the dialect's moderation handlers, equals plan-schema's GAME_CONTROL_HANDLERS", () => {
    expect({ ...GAME_CONTROL_HANDLERS, ...ARMA_REFORGER_HANDLERS }).toEqual(PLAN_HANDLERS);
  });

  it("knows every dialect as plan-schema does", () => {
    expect({
      "arma-reforger": ARMA_REFORGER_DIALECT,
      "minecraft-java": MINECRAFT_JAVA_DIALECT,
      quake3: QUAKE3_DIALECT,
      rtcw: RTCW_DIALECT,
      "enemy-territory": ENEMY_TERRITORY_DIALECT,
      quake2: QUAKE2_DIALECT,
      quakeworld: QUAKEWORLD_DIALECT,
      cod4x: COD4X_DIALECT,
      rust: RUST_DIALECT,
    }).toEqual(GAME_RCON_DIALECTS);
  });

  it("never holds console-command or config-edit", () => {
    expect(controlHandler(GAME_CONTROL_HANDLERS, "console-command")).toBeUndefined();
    expect(controlHandler(GAME_CONTROL_HANDLERS, "config-edit")).toBeUndefined();
  });

  it("looks up own entries only", () => {
    expect(controlHandler(GAME_CONTROL_HANDLERS, "toString")).toBeUndefined();
    expect(controlHandler(GAME_CONTROL_HANDLERS, "__proto__")).toBeUndefined();
    expect(controlHandler(GAME_CONTROL_HANDLERS, "restart")).toEqual({
      action: "restart",
      params: {},
    });
  });

  it("routes actions to the action port, test.ping to the echo and the rest to the dialect", () => {
    expect(handlerKind("restart", { action: "restart", params: {} })).toBe("action");
    expect(handlerKind("test.ping", GAME_CONTROL_HANDLERS["test.ping"])).toBe("ping");
    expect(handlerKind("players.list", { params: {} })).toBe("rcon");
  });
});
