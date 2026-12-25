import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { moveHarness } from "../testing";
import { appValuesFile } from "../values/record";
import { caught, run } from "./__fixtures__/assert";

describe("retarget on a computer without the app's values (#580)", () => {
  it("stops before anything is asked or made", async () => {
    const h = await moveHarness();
    await rm(generatedValuesFile({ paths: h.paths }));
    await rm(appValuesFile({ paths: h.paths }), { force: true });
    const error = await caught(run(h));
    expect(error.message).toContain("SESSION_SECRET");
    expect(error.message).toContain("password of db");
    expect(error.message).toContain("Nothing was changed");
    expect(h.handler.requests).toEqual([]);
    expect(h.events.filter(({ type }) => type === "apply" || type === "plan")).toEqual([]);
  });

  it("stops the same way when GitHub got the app's settings from elsewhere since", async () => {
    const h = await moveHarness({ interactive: false });
    const [mine, name] = ["2026-10-11T13:00:01Z", "OPSCREW_APP_ENV"];
    await writeFile(
      join(h.paths.projectHomeDir, "secret_dates.json"),
      JSON.stringify({ "acme/shop": { [name]: { updatedAt: mine, sha256: "a".repeat(64) } } }),
    );
    await h.github.setActionsSecret("acme", "shop", name, "SESSION_SECRET=newer\n");
    const error = await caught(run(h));
    expect(error.message).toContain(name);
    expect(error.message).toContain("Nothing was changed");
    expect(h.handler.requests).toEqual([]);
    expect(h.events.filter(({ type }) => type === "apply" || type === "plan")).toEqual([]);
    expect(h.github.secrets.get(name)).toBe("SESSION_SECRET=newer\n");
  });
});
