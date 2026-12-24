import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { moveHarness } from "../testing";
import { caught, run } from "./__fixtures__/assert";

describe("retarget on a computer without the app's values (#580)", () => {
  it("stops before anything is asked or made", async () => {
    const h = await moveHarness();
    await rm(generatedValuesFile({ paths: h.paths }));
    const error = await caught(run(h));
    expect(error.message).toContain("SESSION_SECRET");
    expect(error.message).toContain("password of db");
    expect(error.message).toContain("Nothing was changed");
    expect(h.handler.requests).toEqual([]);
    expect(h.events.filter(({ type }) => type === "apply" || type === "plan")).toEqual([]);
  });
});
