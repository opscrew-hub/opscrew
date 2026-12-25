import { fakeSecret } from "@opscrew/core/testing";
import {
  HARMLESS_SESSION_NAMES,
  isSecretGameConfigKey,
  ORDINARY_GAME_CONFIG_PASS_WORDS,
  SECRET_GAME_CONFIG_KEY_SUBSTRINGS,
  SECRET_GAME_CONFIG_KEY_TOKENS,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { FieldRead, GameConfigField } from "./adapter";
import {
  checkNewValue,
  checkRead,
  HARMLESS_SESSIONS,
  isSecretConfigName,
  isSensitiveText,
  ORDINARY_PASS_WORDS,
  SECRET_KEY_SUBSTRINGS,
  SECRET_KEY_TOKENS,
  type ValueChecks,
} from "./values";

const SECRET = fakeSecret("generic-password", "values");

/** Checks with one known secret and a redactor that masks `Bearer` tokens. */
const CHECKS: ValueChecks = {
  knownSecrets: [SECRET],
  redact: (text) => text.replace(/(Bearer\s+)\S+/g, "$1[REDACTED]"),
};

const str = (maxLength = 64, extra: { enum?: string[] } = {}): GameConfigField => ({
  pointer: "/motd",
  type: "string",
  maxLength,
  access: "read-write",
  ...extra,
});
const int: GameConfigField = {
  pointer: "/maxPlayers",
  type: "integer",
  min: 1,
  max: 128,
  access: "read-write",
};
const num: GameConfigField = {
  pointer: "/rate",
  type: "number",
  min: 0.5,
  max: 4,
  access: "read-write",
};
const bool: GameConfigField = { pointer: "/visible", type: "boolean", access: "read-write" };

const set = (field: GameConfigField, value: string | number | boolean): FieldRead => ({
  pointer: field.pointer,
  state: "set",
  value,
});

describe("isSecretConfigName", () => {
  it("checks a megabyte of any letters quickly", () => {
    for (const unit of ["A", "a", "Aa", "aA", "AAAa", "A1", "_"]) {
      const text = unit.repeat(Math.floor(2 ** 20 / unit.length));
      const start = performance.now();
      expect(isSecretConfigName(text), unit).toBe(false);
      expect(performance.now() - start, unit).toBeLessThan(3000);
    }
  });

  it("matches the names the plan's schema refuses as secret-shaped", () => {
    for (const name of [
      "AdminPassword",
      "ServerPassword",
      "rcon.password",
      "passwordAdmin",
      "api_key",
      "RCON_PASS",
      "SessionToken",
      "SessionId",
      "Engine.GameSessionKey",
      "authToken",
      "privatekey",
      ...["script-debugger-passcode", "text-filtering-config", "keyPassphrase"],
      ...["pass", "rconpass", "serverPass", "lobbypass", "ByPass", "Bypass_Password"],
      ...["gamepass", "battlepass", "seasonpass", "mycompass", "compass_pass"],
    ]) {
      expect(isSecretConfigName(name), name).toBe(true);
    }
  });

  it("leaves ordinary names alone", () => {
    for (const name of [
      ...["ServerName", "Difficulty", "monkey", "MaxPlayers", "hostname", "motd"],
      // ARK's, exactly as it writes them (FR-8966).
      ...["/Script/Engine.GameSession", "SessionSettings", "SessionName"],
      ...["bypass", "Bypass_X", "rcon_bypass", "Bypass_Buildable_Placement"],
      ...["compass", "SafehouseAllowTrepass", "allow_trespass", "overpass", "UNDERPASS", "surpass"],
    ]) {
      expect(isSecretConfigName(name), name).toBe(false);
    }
  });

  it("holds exactly plan-schema's word lists", () => {
    expect([...SECRET_KEY_TOKENS].sort()).toEqual([...SECRET_GAME_CONFIG_KEY_TOKENS].sort());
    expect([...SECRET_KEY_SUBSTRINGS].sort()).toEqual(
      [...SECRET_GAME_CONFIG_KEY_SUBSTRINGS].sort(),
    );
    expect([...ORDINARY_PASS_WORDS].sort()).toEqual([...ORDINARY_GAME_CONFIG_PASS_WORDS].sort());
  });

  it("agrees with @opscrew/plan-schema's isSecretGameConfigKey on its words and their variants", () => {
    const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    // The lists here, the names plan-schema's rule names, words close to them, and ordinary names.
    const words = [
      ...SECRET_KEY_TOKENS,
      ...SECRET_KEY_SUBSTRINGS,
      ...["RCON_PASSWORD", "ADMIN_PASSWORD", "API_KEY", "ADMINPASS", "ServerPW", "rconpw"],
      ...["PIN", "OTP", "HASH", "PASSPHRASE", "BEARER", "JWT", "SSH", "LICENSE", "SIGNATURE"],
      ...["ServerName", "MaxPlayers", "Difficulty", "monkey", "keyboard", "passage", "compass"],
      ...[
        "Passive",
        "pawn",
        "Bypass",
        "lobbypass",
        "hostname",
        "motd",
        "level-name",
        "text-filtering-version",
        "Port",
        "Pwr",
        "Keys2",
      ],
      ...HARMLESS_SESSION_NAMES,
      ...[...ORDINARY_PASS_WORDS, "gamepass", "battlepass", "seasonpass", "multipass"],
    ];
    const variants = words.flatMap((word) => [
      word,
      word.toLowerCase(),
      word.toUpperCase(),
      capital(word),
      `Admin${capital(word)}`,
      `admin_${word.toLowerCase()}`,
      `server.${word.toLowerCase()}.value`,
      `x${word.toLowerCase()}`,
      `${word.toUpperCase()}S`,
      `My${capital(word)}Name`,
      `${word.toLowerCase()}-2`,
    ]);
    const sessions = HARMLESS_SESSION_NAMES.flatMap((name) => [
      `/Script/Engine.${name}`,
      `Secret.${name}`,
      `Session/${name}`,
      `My${name}`,
      `/Script/Mordhau.Mordhau${name}`,
      `${name}Key`,
      `Engine.${name}Id`,
      `${name}s`,
      `${name}.Id`,
    ]);
    expect(HARMLESS_SESSIONS).toEqual(HARMLESS_SESSION_NAMES);
    for (const name of [...variants, ...sessions]) {
      expect(isSecretConfigName(name), name).toBe(isSecretGameConfigKey(name));
    }
  });
});

describe("isSensitiveText", () => {
  it("finds secret-shaped name= and name: assignments, quoted or not", () => {
    for (const text of [
      'Password="x"',
      '(Difficulty=None,AdminPassword="x",ServerPassword="")',
      "token: abc",
      '{"rcon.password": "x"}',
      "admin_pass = hunter",
    ]) {
      expect(isSensitiveText(text, []), text).toBe(true);
    }
  });

  it("finds a known secret anywhere in the text", () => {
    expect(isSensitiveText(`Welcome ${SECRET} friends`, [SECRET])).toBe(true);
  });

  it("ignores known secrets shorter than 8 characters, as the redactors do", () => {
    expect(isSensitiveText("a short abc here", ["abc"])).toBe(false);
  });

  it("checks 1 MiB of name characters in well under a second", () => {
    const run = "a".repeat(1024 * 1024);
    for (const text of [run, `${run}=x`, `${run}Password=x`]) {
      const start = performance.now();
      isSensitiveText(text, []);
      expect(performance.now() - start, text.slice(-12)).toBeLessThan(1000);
    }
    expect(isSensitiveText(`${run}Password=x`, [])).toBe(true);
    expect(isSensitiveText(`${run}=x`, [])).toBe(false);
  });

  it("leaves ordinary text alone", () => {
    for (const text of ["Welcome to the server!", "http://example.test/x", "12:30 restart"]) {
      expect(isSensitiveText(text, [SECRET]), text).toBe(false);
    }
  });
});

describe("checkRead", () => {
  it("returns a value within its limits as set", () => {
    expect(checkRead(str(), set(str(), "Hello"), CHECKS)).toEqual({
      pointer: "/motd",
      state: "set",
      value: "Hello",
    });
    expect(checkRead(int, set(int, 64), CHECKS)).toEqual({
      pointer: "/maxPlayers",
      state: "set",
      value: 64,
    });
    expect(checkRead(bool, set(bool, false), CHECKS)).toMatchObject({ value: false });
  });

  it("reads a string holding a secret-shaped assignment as sensitive, with no value", () => {
    const read = checkRead(str(256), set(str(256), 'x,AdminPassword="y"'), CHECKS);
    expect(read).toEqual({ pointer: "/motd", state: "sensitive" });
  });

  it("reads a string holding a known secret as sensitive", () => {
    const read = checkRead(str(), set(str(), `pw ${SECRET}`), CHECKS);
    expect(read).toEqual({ pointer: "/motd", state: "sensitive" });
  });

  it("reads a sensitive value as sensitive even when it is also too long", () => {
    const read = checkRead(str(8), set(str(8), `Password=${"x".repeat(20)}`), CHECKS);
    expect(read.state).toBe("sensitive");
  });

  it("reads a string the redactor would change as redacted, with no value", () => {
    const read = checkRead(str(), set(str(), "Bearer abcdefgh123"), CHECKS);
    expect(read).toEqual({ pointer: "/motd", state: "redacted" });
  });

  it("reads a stored value outside its limits as invalid, with no value", () => {
    expect(checkRead(str(4), set(str(4), "toolong"), CHECKS)).toEqual({
      pointer: "/motd",
      state: "invalid",
    });
    expect(checkRead(int, set(int, 500), CHECKS)).toEqual({
      pointer: "/maxPlayers",
      state: "invalid",
    });
    expect(checkRead(num, set(num, 0.1), CHECKS).state).toBe("invalid");
    const choice = str(16, { enum: ["easy", "hard"] });
    expect(checkRead(choice, set(choice, "normal"), CHECKS).state).toBe("invalid");
    expect(checkRead(choice, set(choice, "hard"), CHECKS).state).toBe("set");
  });

  it("counts maxLength in UTF-8 bytes: 200 two-byte characters exceed 256", () => {
    const text = "é".repeat(200);
    expect(text.length).toBe(200);
    expect(checkRead(str(256), set(str(256), text), CHECKS).state).toBe("invalid");
    expect(checkRead(str(256), set(str(256), "é".repeat(128)), CHECKS).state).toBe("set");
  });

  it("reads a stored string with a control character as invalid", () => {
    expect(checkRead(str(), set(str(), "a\u0001b"), CHECKS).state).toBe("invalid");
    expect(checkRead(str(), set(str(), "a\nb"), CHECKS).state).toBe("invalid");
  });

  it("passes the adapter's other states through, never with a value", () => {
    for (const state of ["missing", "invalid", "ambiguous"] as const) {
      expect(checkRead(str(), { pointer: "/motd", state }, CHECKS)).toEqual({
        pointer: "/motd",
        state,
      });
    }
  });
});

describe("checkNewValue", () => {
  it("accepts values of the field's type within its limits", () => {
    expect(checkNewValue(str(), "Welcome", CHECKS)).toBeUndefined();
    expect(checkNewValue(int, 48, CHECKS)).toBeUndefined();
    expect(checkNewValue(num, 1.5, CHECKS)).toBeUndefined();
    expect(checkNewValue(bool, true, CHECKS)).toBeUndefined();
  });

  it("refuses a wrong type as invalid-value", () => {
    expect(checkNewValue(int, "48", CHECKS)).toBe("invalid-value");
    expect(checkNewValue(int, 1.5, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(bool, "true", CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(), 5, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(), null, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(), { a: 1 }, CHECKS)).toBe("invalid-value");
  });

  it("refuses a value out of its limits as invalid-value", () => {
    expect(checkNewValue(int, 0, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(int, 129, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(int, 2 ** 53, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(num, 5, CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(4), "toolong", CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(256), "é".repeat(200), CHECKS)).toBe("invalid-value");
    expect(checkNewValue(str(16, { enum: ["easy"] }), "hard", CHECKS)).toBe("invalid-value");
  });

  it("refuses a control character or a line break as invalid-value", () => {
    for (const text of ["a\u0000b", "a\nb", "a\rb", "a\tb", "a\u007fb", "a\u2028b", "a\ud800b"]) {
      expect(checkNewValue(str(), text, CHECKS), JSON.stringify(text)).toBe("invalid-value");
    }
  });

  it("refuses a new value that would read as sensitive", () => {
    expect(checkNewValue(str(), 'Password="x"', CHECKS)).toBe("sensitive");
    expect(checkNewValue(str(), `my ${SECRET}`, CHECKS)).toBe("sensitive");
  });

  it("accepts a new value the redactor would change, which then reads as redacted", () => {
    expect(checkNewValue(str(), "Bearer abcdefgh123", CHECKS)).toBeUndefined();
  });
});
