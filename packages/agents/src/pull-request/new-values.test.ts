import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  forgetNewValues,
  newValuesLine,
  noteNewValues,
  readNewValues,
  valuesPlace,
} from "./new-values";

describe("the names of new values, until a commit has them", () => {
  it("names what changed since the last commit, over several runs, and never a value", async () => {
    const deps = await createTestPhaseDeps();
    const [one, two] = [fakeSecret("stripe-live-key", "one"), fakeSecret("stripe-live-key", "two")];
    await noteNewValues(
      deps,
      { app: { A: one, B: "same" }, build: {} },
      { app: { A: two, B: "same", C: one }, build: { D: one } },
    );
    await noteNewValues(deps, { app: { A: two }, build: {} }, { app: { A: one }, build: {} });
    expect(await newValuesLine(deps)).toBe("OpsCrew-New-Values: prod: A, C, D");
    const file = join(deps.paths.projectHomeDir, "unpublished_values.json");
    const noted = await readFile(file, "utf8");
    for (const value of [one, two]) expect(noted).not.toContain(value);
    await forgetNewValues(deps);
    expect(await newValuesLine(deps)).toBe("OpsCrew-New-Values: prod: none");
  });

  it("claims nothing when this computer had no record to compare with", async () => {
    const deps = await createTestPhaseDeps();
    await noteNewValues(deps, undefined, { app: { A: "1" }, build: {} });
    expect(await newValuesLine(deps)).toBeUndefined();
  });

  it("collects the lines of a branch's commits, by environment", () => {
    const found = readNewValues([
      { message: "one\n\nOpsCrew-New-Values: prod: A, B", copy: true },
      { message: "two\r\n\r\nOpsCrew-New-Values: prod: B, C\r\n", copy: true },
      { message: "three\n\nOpsCrew-New-Values: admin/staging: X", copy: true },
      { message: "four\n\nOpsCrew-New-Values: prod: none", copy: true },
      { message: "mine", copy: false },
    ]);
    expect(Object.fromEntries(found.named)).toEqual({
      prod: ["A", "B", "C"],
      "admin/staging": ["X"],
    });
    expect(found.unnamed).toBe(false);
  });

  it("says when a commit changes the copy without naming what is new in it", () => {
    expect(readNewValues([{ message: "older OpsCrew", copy: true }])).toEqual({
      named: new Map(),
      unnamed: true,
    });
  });

  it("takes only names from a line somebody wrote by hand", () => {
    const { named } = readNewValues([
      { message: "x\n\nOpsCrew-New-Values: prod: A, <b>, @team, [x](https://x)", copy: true },
    ]);
    expect(Object.fromEntries(named)).toEqual({ prod: ["A"] });
  });

  it("names a further app's environment", () => {
    expect(valuesPlace({ app: undefined, environment: "prod" })).toBe("prod");
    expect(valuesPlace({ app: "admin", environment: "staging" })).toBe("admin/staging");
  });
});
