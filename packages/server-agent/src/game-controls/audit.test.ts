import { describe, expect, it } from "vitest";
import { controlAuditEntry } from "./audit";
import type { ControlParam } from "./handlers";

const PARAMS: Readonly<Record<string, ControlParam>> = {
  playerId: { type: "integer", min: 0, max: 2147483647 },
  playerName: { type: "string", pattern: "^.+$", maxLength: 64 },
  identityId: { type: "string", pattern: "^[a-f0-9-]+$", maxLength: 64 },
  permanent: { type: "boolean" },
  mode: { type: "enum", values: ["soft", "hard"] },
};

describe("controlAuditEntry", () => {
  it("holds the id, version, handler, outcome, code and receipt", () => {
    expect(
      controlAuditEntry({
        requestId: "r1",
        controlId: "players.kick",
        controlVersion: 2,
        handler: "players.kick",
        outcome: "failed",
        code: "timeout-after-send",
        receipt: "unknown",
        answerLength: 12,
      }),
    ).toEqual({
      requestId: "r1",
      action: "control",
      controlId: "players.kick",
      controlVersion: 2,
      handler: "players.kick",
      outcome: "failed",
      code: "timeout-after-send",
      receipt: "unknown",
      answerLength: 12,
    });
  });

  it("keeps values for integers, booleans, enums and playerId; lengths for strings", () => {
    const entry = controlAuditEntry({
      requestId: "r2",
      controlId: "players.kick",
      controlVersion: 1,
      handler: "test.ping",
      outcome: "ok",
      params: PARAMS,
      args: {
        playerId: 17,
        playerName: "Some Player",
        identityId: "abc-123",
        permanent: true,
        mode: "hard",
      },
    });
    expect(entry.args).toEqual({
      playerId: 17,
      playerName: { length: 11 },
      identityId: { length: 7 },
      permanent: true,
      mode: "hard",
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain("Some Player");
    expect(text).not.toContain("abc-123");
  });

  it("counts a string's length in characters", () => {
    const entry = controlAuditEntry({
      requestId: "r3",
      outcome: "ok",
      params: PARAMS,
      args: { playerName: "😀x" },
    });
    expect(entry.args).toEqual({ playerName: { length: 2 } });
  });

  it("leaves out what it isn't given", () => {
    expect(controlAuditEntry({ requestId: "r4", outcome: "refused", code: "busy" })).toEqual({
      requestId: "r4",
      action: "control",
      outcome: "refused",
      code: "busy",
    });
  });
});
