import { describe, expect, it } from "vitest";
import { withoutCutFirstLines } from "./long-lines";

describe("withoutCutFirstLines", () => {
  it("keeps every line of a tail that wasn't full", () => {
    expect(withoutCutFirstLines("one\ntwo\n", 3)).toEqual(["one", "two"]);
    expect(withoutCutFirstLines("", 3)).toEqual([]);
  });

  it("leaves out the oldest lines of a full tail, counting a long line's entries", () => {
    const long = "x".repeat(16_385);
    expect(withoutCutFirstLines(`end of a line\ntwo\n${long}\n`, 4)).toEqual([long]);
  });

  it("says so when nothing whole was read", () => {
    expect(withoutCutFirstLines("end of a line", 1)).toEqual([
      expect.stringContaining("left this line out"),
    ]);
  });
});
