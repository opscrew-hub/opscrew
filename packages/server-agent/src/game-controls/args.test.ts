import { describe, expect, it } from "vitest";
import { checkBoundArgs, checkControlArgs, controlParams } from "./args";
import { type ControlParam, GAME_CONTROL_HANDLERS } from "./handlers";

const PARAMS: Readonly<Record<string, ControlParam>> = {
  count: { type: "integer", min: 1, max: 10 },
  loud: { type: "boolean" },
  mode: { type: "enum", values: ["soft", "hard"] },
  label: { type: "string", pattern: "^[a-z ]+$", maxLength: 8 },
};
const GOOD = { count: 3, loud: false, mode: "hard", label: "hi there" };

describe("controlParams", () => {
  it("gives test.ping the control's own parameters", () => {
    expect(controlParams(GAME_CONTROL_HANDLERS["test.ping"], { params: PARAMS })).toEqual(PARAMS);
    expect(controlParams(GAME_CONTROL_HANDLERS["test.ping"], {})).toEqual({});
  });

  it("gives an action handler its own parameters, narrowed by the plan", () => {
    const stream = GAME_CONTROL_HANDLERS["console-stream"];
    expect(controlParams(stream, {})).toEqual({ tail: { type: "integer", min: 1, max: 500 } });
    expect(
      controlParams(stream, { params: { tail: { type: "integer", min: 10, max: 50 } } }),
    ).toEqual({ tail: { type: "integer", min: 10, max: 50 } });
  });
});

describe("checkBoundArgs", () => {
  const stream = GAME_CONTROL_HANDLERS["console-stream"];
  const tail = (min: number, max: number) =>
    ({ params: { tail: { type: "integer", min, max } } }) as const;

  it("refuses a value outside the handler's limits, however wide the bounds are", () => {
    expect(checkBoundArgs(stream, tail(1, 9999), { tail: 501 })).toEqual({
      ok: false,
      error: "The argument tail must be from 1 to 500.",
    });
    expect(checkBoundArgs(stream, tail(1, 9999), { tail: 500 }).ok).toBe(true);
  });

  it("refuses a value outside the bounds' narrower limits", () => {
    expect(checkBoundArgs(stream, tail(10, 50), { tail: 51 }).ok).toBe(false);
    expect(checkBoundArgs(stream, tail(10, 50), { tail: 50 })).toEqual({
      ok: true,
      args: { tail: 50 },
    });
  });

  it("refuses every value when the bounds change a parameter's type", () => {
    const control = { params: { tail: { type: "boolean" } } } as const;
    expect(checkBoundArgs(stream, control, { tail: 5 }).ok).toBe(false);
    expect(checkBoundArgs(stream, control, { tail: true }).ok).toBe(false);
  });

  it("checks test.ping against the control's own parameters", () => {
    expect(checkBoundArgs(GAME_CONTROL_HANDLERS["test.ping"], { params: PARAMS }, GOOD).ok).toBe(
      true,
    );
  });
});

describe("checkControlArgs", () => {
  it("accepts values within the limits and returns only them", () => {
    expect(checkControlArgs(PARAMS, GOOD)).toEqual({ ok: true, args: GOOD });
    expect(checkControlArgs({}, undefined)).toEqual({ ok: true, args: {} });
    expect(checkControlArgs({}, {})).toEqual({ ok: true, args: {} });
  });

  const refused: [string, unknown][] = [
    ["an unknown key", { ...GOOD, extra: 1 }],
    ["an inherited-looking key", JSON.parse('{"__proto__": 1}')],
    ["a missing key", { count: 3, loud: false, mode: "hard" }],
    ["a wrong type (string for integer)", { ...GOOD, count: "3" }],
    ["a wrong type (number for boolean)", { ...GOOD, loud: 0 }],
    ["a wrong type (number for string)", { ...GOOD, label: 7 }],
    ["a fraction for an integer", { ...GOOD, count: 2.5 }],
    ["an integer under min", { ...GOOD, count: 0 }],
    ["an integer over max", { ...GOOD, count: 11 }],
    ["a value outside the enum", { ...GOOD, mode: "medium" }],
    ["a string against the pattern", { ...GOOD, label: "Hi" }],
    ["a string over maxLength", { ...GOOD, label: "hi theres" }],
    ["args that are not an object", [1, 2]],
    ["args that are null", null],
  ];
  for (const [name, args] of refused) {
    it(`refuses ${name}`, () => {
      const result = checkControlArgs(PARAMS, args);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/\.$/);
    });
  }

  it("tests a string against the whole-value pattern, never the bare one", () => {
    // Bare, `^a|b$` matches any value starting with "a".
    const params = { note: { type: "string", pattern: "^a|b$", maxLength: 32 } } as const;
    expect(new RegExp(params.note.pattern, "u").test("a-free-text")).toBe(true);
    expect(checkControlArgs(params, { note: "a-free-text" }).ok).toBe(false);
    expect(checkControlArgs(params, { note: "a" }).ok).toBe(true);
    expect(checkControlArgs(params, { note: "b" }).ok).toBe(true);
  });

  it("counts maxLength in characters", () => {
    const params = { name: { type: "string", pattern: "^.+$", maxLength: 2 } } as const;
    expect(checkControlArgs(params, { name: "😀😀" }).ok).toBe(true);
    expect(checkControlArgs(params, { name: "😀😀😀" }).ok).toBe(false);
  });
});
