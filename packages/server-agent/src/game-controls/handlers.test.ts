import { GAME_CONTROL_HANDLERS as PLAN_HANDLERS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlHandler, GAME_CONTROL_HANDLERS, handlerKind } from "./handlers";

describe("the agent's handler table", () => {
  it("equals plan-schema's GAME_CONTROL_HANDLERS", () => {
    expect(GAME_CONTROL_HANDLERS).toEqual(PLAN_HANDLERS);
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
