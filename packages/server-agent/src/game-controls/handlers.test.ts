import { GAME_RCON_DIALECTS, GAME_CONTROL_HANDLERS as PLAN_HANDLERS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ARK_DIALECT } from "../game-rcon/dialects/ark";
import { ARMA_REFORGER_DIALECT, ARMA_REFORGER_HANDLERS } from "../game-rcon/dialects/arma-reforger";
import { BATTLEYE_DIALECT } from "../game-rcon/dialects/battleye";
import { COD4X_DIALECT } from "../game-rcon/dialects/cod4x";
import { CONAN_DIALECT } from "../game-rcon/dialects/conan";
import { CS2_DIALECT } from "../game-rcon/dialects/cs2";
import { FACTORIO_DIALECT } from "../game-rcon/dialects/factorio";
import { GOLDSRC_DIALECT } from "../game-rcon/dialects/goldsrc";
import {
  ENEMY_TERRITORY_DIALECT,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "../game-rcon/dialects/id-games";
import { MINECRAFT_JAVA_DIALECT } from "../game-rcon/dialects/minecraft-java";
import { PALWORLD_DIALECT } from "../game-rcon/dialects/palworld";
import { RUST_DIALECT } from "../game-rcon/dialects/rust";
import { SANDSTORM_DIALECT } from "../game-rcon/dialects/sandstorm";
import { SEVEN_DAYS_DIALECT } from "../game-rcon/dialects/seven-days";
import { SOURCE_ENGINE_DIALECT } from "../game-rcon/dialects/source-engine";
import { SQUAD_DIALECT } from "../game-rcon/dialects/squad";
import { ZOMBOID_DIALECT } from "../game-rcon/dialects/zomboid";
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
      "source-engine": SOURCE_ENGINE_DIALECT,
      cs2: CS2_DIALECT,
      squad: SQUAD_DIALECT,
      ark: ARK_DIALECT,
      sandstorm: SANDSTORM_DIALECT,
      factorio: FACTORIO_DIALECT,
      zomboid: ZOMBOID_DIALECT,
      goldsrc: GOLDSRC_DIALECT,
      battleye: BATTLEYE_DIALECT,
      conan: CONAN_DIALECT,
      palworld: PALWORLD_DIALECT,
      "seven-days": SEVEN_DAYS_DIALECT,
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
