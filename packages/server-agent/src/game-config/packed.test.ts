import { describe, expect, it } from "vitest";
import { parsePacked } from "./packed";

const members = (raw: string) =>
  parsePacked(raw)?.map(({ name, start, end, form }) => [name, raw.slice(start, end), form]);

describe("parsePacked", () => {
  it("finds each member's value", () => {
    expect(members('(A=None,B=1.0,C="x, (y)=z",D=(E=1,F=(")")),G="",H=)')).toEqual([
      ["A", "None", "bare"],
      ["B", "1.0", "bare"],
      ["C", '"x, (y)=z"', "quoted"],
      ["D", '(E=1,F=(")"))', false],
      ["G", '""', "quoted"],
      ["H", "", "bare"],
    ]);
    expect(members("( A = 1 , B=(x,y) )")).toEqual([
      ["A", "1", "bare"],
      ["B", "(x,y)", false],
    ]);
    expect(members("()")).toEqual([]);
  });

  it.each([
    "",
    "A=1",
    "(A=1",
    "A=1)",
    "(A=1))",
    "(A=1),(B=2)",
    "(A)",
    "(A=1,)",
    "(,A=1)",
    "(A=1 2)",
    '(A="x)',
    '(A="x"y)',
    '(A=x"y")',
    "(A=(1)",
    '(A=(")',
    "(A==1)",
    "(1A=1)",
    "(A=1;B=2)",
    '"(A=1)"',
    "(A=1) ; x",
    // Readers don't agree on whether a backslash keeps the quote in.
    '(A="x\\",B=1,C="y")',
    '(A="x\\\\",B=1)',
  ])("refuses %j", (raw) => {
    expect(parsePacked(raw)).toBeUndefined();
  });

  it("reads a megabyte of anything quickly", () => {
    for (const unit of ["(", '"', "A=1,", "(A=", " ", "x", ")", "A=(),"]) {
      const start = performance.now();
      parsePacked(`(${unit.repeat(Math.floor(1048576 / unit.length))})`);
      expect(performance.now() - start, unit).toBeLessThan(1000);
    }
  });
});
