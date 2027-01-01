import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { afterValuesStored, retryAfterValues } from "./stored";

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

  it("sends a changed plan to provision, which the same command would leave out", () => {
    expect(retryAfterValues(true, " --env staging")).toContain("`opscrew provision --env staging`");
    expect(retryAfterValues(false, "")).toContain("run the same command again");
  });
});
