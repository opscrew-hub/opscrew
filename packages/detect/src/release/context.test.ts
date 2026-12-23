import { describe, expect, it } from "vitest";
import { parseJsonc } from "./context";

describe("parseJsonc", () => {
  it("drops comments and trailing commas", () => {
    const text = `{
  // see https://example.com
  "a": [1, 2, /* last */ ],
  "b": { "c": "d", // end
  },
}
`;
    expect(parseJsonc(text)).toEqual({ a: [1, 2], b: { c: "d" } });
  });

  it("keeps commas and comment marks inside strings", () => {
    const value = { a: "x, ]", b: "**/*.{ts,}", c: 'say \\ "hi, }"', d: "https://e.com/*" };
    expect(parseJsonc(JSON.stringify(value))).toEqual(value);
  });

  it("gives undefined for text that isn't JSON", () => {
    expect(parseJsonc("{,")).toBeUndefined();
    expect(parseJsonc(undefined)).toBeUndefined();
  });
});
