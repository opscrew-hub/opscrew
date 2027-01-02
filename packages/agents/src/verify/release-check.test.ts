// Feature 123: `opscrew verify` where the user releases the app asks its server, and no Git host.
import { describe, expect, it } from "vitest";
import { ReleaseFakes, releasedPlan } from "../testing";
import { checkLastRelease } from "./release-check";

const COMMIT = "c".repeat(40);

/** What the check says of a server as `change` leaves it. */
async function checked(change: (fakes: ReleaseFakes) => void) {
  const plan = releasedPlan();
  const fakes = new ReleaseFakes(plan);
  change(fakes);
  const shell = {
    host: "server",
    run: (command: string) => fakes.run("ssh", [command]),
  };
  return checkLastRelease(async () => shell, plan, "");
}

describe("the last release, as verify checks it (123)", () => {
  it.each([
    ["nothing was released", "fail", "Nothing was released", () => {}],
    [
      "only its pipeline deployed it",
      "pass",
      "what its pipeline last deployed",
      (fakes: ReleaseFakes) => fakes.runs("b", COMMIT),
    ],
    ["it succeeded", "pass", "succeeded", (f: ReleaseFakes) => f.lastRun(COMMIT, "0")],
    ["it runs", "warn", "still runs", (f: ReleaseFakes) => f.lastRun(COMMIT, "running")],
    ["it failed", "fail", "failed", (f: ReleaseFakes) => f.lastRun(COMMIT, "1")],
    ["it was cut off", "fail", "was cut off", (f: ReleaseFakes) => f.lastRun(COMMIT, "cut")],
  ] as const)("when %s: %s", async (_when, status, says, change) => {
    const check = await checked(change);
    expect(check.status).toBe(status);
    expect(check.message).toContain(says);
  });

  it("warns when the server can't be asked", async () => {
    const check = await checkLastRelease(async () => undefined, releasedPlan(), " --env staging");
    expect(check.status).toBe("warn");
  });
});
