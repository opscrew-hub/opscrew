// Feature 123: whether a release runs on the app's server, asked before the app or its data changes.
import type { RemoteExec } from "@opscrew/contracts";
import { releaseBusyScript } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, releasedPlan } from "../testing";
import { runningRelease, waitForRelease } from "./release-lock";

const plan = releasedPlan();
const COMMIT = "c".repeat(40);

/** A server that answers each look with the next of `answers`, then the last one again. */
function server(...answers: string[]): RemoteExec {
  return {
    host: "server",
    run: async (command) => {
      expect(command).toBe(releaseBusyScript(plan));
      const stdout = (answers.length > 1 ? answers.shift() : answers[0]) ?? "";
      return { exitCode: 0, stdout: `${stdout}\n`, stderr: "" };
    },
  };
}

describe("runningRelease (123)", () => {
  it("names the release at work, or none", async () => {
    expect(await runningRelease(server("release=none"), plan)).toBeUndefined();
    expect(await runningRelease(server(`release=${COMMIT}`), plan)).toBe(
      `a release of ${COMMIT.slice(0, 12)}`,
    );
    expect(await runningRelease(server("release=-"), plan)).toContain("doesn't say its commit");
  });

  it("never takes an answer it doesn't know for none", async () => {
    await expect(runningRelease(server(""), plan)).rejects.toThrow("could not read");
  });
});

describe("waitForRelease (123)", () => {
  /** A clock that every sleep moves on. */
  const clock = () => {
    let at = 0;
    return {
      now: () => at,
      sleep: async (ms: number) => {
        at += ms;
      },
    };
  };
  const words = { outcome: "Nothing was changed.", again: "opscrew rotate db" };

  it("waits until the release has ended", async () => {
    const deps = await createTestPhaseDeps();
    const remote = server(`release=${COMMIT}`, `release=${COMMIT}`, "release=none");
    await waitForRelease(deps, plan, remote, clock(), words);
    expect(deps.reporter.text()).toContain(`Waiting for a release of ${COMMIT.slice(0, 12)}`);
  });

  it("gives up with what is true then and the command to run again", async () => {
    const deps = await createTestPhaseDeps();
    const waited = waitForRelease(deps, plan, server(`release=${COMMIT}`), clock(), words);
    await expect(waited).rejects.toMatchObject({
      message: expect.stringContaining("it still runs. Nothing was changed."),
      hint: "Let it end, then run `opscrew rotate db` again.",
    });
  });
});
