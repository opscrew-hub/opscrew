import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { afterValuesStored, retryAfterValues, storedWords } from "./stored";

const changed = { names: ["FEATURE_FLAG", "THEME"], environment: "prod", next: "Run it again." };

describe("what fails after the values are stored (#781)", () => {
  it("says they are stored, keeps the failure's code and next step, and adds its own", async () => {
    const cause = new OpsCrewError("COMMAND_FAILED", "The push failed.", { hint: "Log in." });
    await expect(afterValuesStored(changed, () => Promise.reject(cause))).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message:
        "The change to FEATURE_FLAG and THEME in prod is stored already, where the deploys read it and on this computer. What failed came after that: The push failed.",
      hint: "Log in. Run it again.",
      cause,
    });
  });

  it("says so for an error nobody expected too, and gives back what worked", async () => {
    await expect(
      afterValuesStored(changed, () => Promise.reject(new TypeError("fetch failed"))),
    ).rejects.toMatchObject({
      code: "INTERNAL",
      message: expect.stringMatching(/is stored already.*fetch failed$/),
      hint: "Run it again.",
    });
    expect(await afterValuesStored(changed, async () => 3)).toBe(3);
  });

  it("says what finishes it from where the failure left the clone", async () => {
    const at = (current: string | Error, planChanged = false) =>
      retryAfterValues({
        git: {
          currentBranch: async () => {
            if (current instanceof Error) throw current;
            return current;
          },
        },
        branch: "opscrew/deploy-setup",
        base: "main",
        noun: "merge request",
        planChanged,
        flags: " --env staging",
      });
    // The files are on the deploy branch, which the same command would refuse.
    for (const planChanged of [true, false]) {
      const branch = await at("opscrew/deploy-setup", planChanged);
      expect(branch).toContain("`git push -u origin opscrew/deploy-setup`");
      expect(branch).toContain("open a merge request from it into main");
    }
    expect(await at("main", true)).toContain("`opscrew provision --env staging`");
    expect(await at("main")).toContain("run the same command again");
    expect(await at(new Error("no git"))).toContain("run the same command again");
  });

  it("asks for a next step only when something failed", async () => {
    const next = async () => "Later.";
    await expect(
      afterValuesStored({ ...changed, next }, () => Promise.reject(new Error("x"))),
    ).rejects.toMatchObject({ hint: "Later." });
  });
});

it("says stored, never changed: the value may be the one that was there", () => {
  expect(storedWords(["A_KEY"], [], "prod")).toBe("Stored A_KEY in prod.");
  expect(storedWords([], ["B_KEY"], "prod")).toBe("Removed B_KEY from prod.");
  expect(storedWords(["A_KEY"], ["B_KEY", "C_KEY"], "staging")).toBe(
    "Stored A_KEY in staging. Removed B_KEY and C_KEY from staging.",
  );
});
