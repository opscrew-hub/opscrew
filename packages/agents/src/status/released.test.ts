// Feature 123: what `status` shows where the user releases the app (T12307, FR-12308).
import { OpsCrewError } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { releaseWorld, versionId } from "../testing";
import { deployStateReport } from "./deploys";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

const AT = 1_800_000_000;
const WHEN = "2027-01-15 08:00 UTC";

/** Two releases, the second one running. */
async function world() {
  const w = await releaseWorld();
  made.push(w.remove);
  const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
  w.fakes.versions = [
    { digit: "c", commit: second, subject: "Show prices" },
    { digit: "b", commit: w.first, subject: "The app" },
  ];
  w.fakes.runs("c", second);
  w.fakes.facts.started = `${AT} release ${versionId("c")}`;
  const report = async (
    options: Parameters<typeof deployStateReport>[2] = {},
    components: Parameters<typeof deployStateReport>[3] = "read",
  ) => {
    const { lines, deploys } = await deployStateReport(w.deps, w.plan, options, components);
    return { text: lines.join("\n"), deploys };
  };
  return { ...w, second, report };
}

describe("the deploys in status where the user releases the app (123)", () => {
  it("shows the running commit, when and how it was released, and the one before", async () => {
    const w = await world();
    const { text, deploys } = await w.report();
    expect(text).toBe(
      [
        "Deploys (read from the server now):",
        `  Running: ${w.second.slice(0, 12)} "Show prices", released ${WHEN}`,
        `  Before it: ${w.first.slice(0, 12)} "The app"`,
        "  Deploys: yours, with `opscrew release`",
      ].join("\n"),
    );
    expect(deploys).toMatchObject({
      running: { digest: versionId("c"), commit: w.second, message: "Show prices" },
      previous: { digest: versionId("b"), commit: w.first },
    });
    expect(deploys).not.toHaveProperty("lastRelease");
  });

  it("asks no Git host", async () => {
    const w = await world();
    const fetch = () => Promise.reject(new Error("the Git host is switched off"));
    const { lines } = await deployStateReport({ ...w.deps, fetch }, w.plan);
    expect(lines.join("\n")).toContain("Show prices");
  });

  it("says that a rollback put the running version back, or that it was started again", async () => {
    const w = await world();
    w.fakes.runs("b", w.first);
    w.fakes.facts.started = `${AT} rollback ${versionId("b")}`;
    expect((await w.report()).text).toContain(`"The app", put back by a rollback ${WHEN}`);
    w.fakes.facts.started = `${AT} again ${versionId("b")}`;
    expect((await w.report()).text).toContain(`"The app", started again ${WHEN}`);
  });

  it("shows the last release when it failed, was cut off or still runs, not once it succeeded", async () => {
    const w = await world();
    const third = "d".repeat(40);
    w.fakes.lastRun(third, "1");
    w.fakes.facts.runAt = String(AT);
    const failed = await w.report();
    expect(failed.text).toContain(
      `  The last release (dddddddddddd) failed ${WHEN}. \`opscrew release\` shows why.`,
    );
    expect(failed.deploys?.lastRelease).toEqual({
      what: "release",
      state: "failed",
      commit: third,
      at: new Date(AT * 1000).toISOString(),
    });
    w.fakes.lastRun(third, "1", true);
    expect((await w.report()).text).toContain(`failed ${WHEN}.\n`);
    w.fakes.lastRun(third, "cut");
    expect((await w.report()).text).toContain(`(dddddddddddd) was cut off ${WHEN}.`);
    w.fakes.lastRun(third, "running");
    expect((await w.report()).text).toContain(
      `runs on the server since ${WHEN}: \`opscrew release\` follows it.`,
    );
    w.fakes.lastRun(third, "0");
    expect((await w.report()).text).not.toContain("The last");
  });

  it("says what still runs from before the first release, and when nothing was released", async () => {
    const w = await world();
    delete w.fakes.facts.started;
    w.fakes.versions = [{ digit: "c", commit: w.second, subject: "Show prices", kind: "before" }];
    const before = await w.report();
    expect(before.text).toContain("deployed by its pipeline before your first release");
    expect(before.text).toContain("Before it: none kept");
    // Off its pipeline for the second time: what the first time left there isn't how this one started.
    w.fakes.facts.started = `${AT} release ${versionId("b")}`;
    w.fakes.facts.image = "registry.example/shop@sha256:x";
    expect((await w.report()).text).toMatch(/deployed by its pipeline$/m);
    w.fakes.facts.image = "";
    w.fakes.versions = [];
    expect((await w.report()).text).toContain("Running: nothing was released yet.");
  });

  it("says why it couldn't read the server, and doesn't try again what failed before", async () => {
    const w = await world();
    w.fakes.before = () => {
      throw new OpsCrewError("COMMAND_FAILED", "The server did not answer.");
    };
    const unread = (await w.report()).text;
    expect(unread).toContain("could not read the versions. The server did not answer.");
    expect(unread).toContain("Deploys: yours, with `opscrew release`");
    expect((await w.report({}, "failed")).text).toContain(
      "did not read them, for the same reason as the components",
    );
  });
});
