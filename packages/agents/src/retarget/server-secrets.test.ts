// Feature 122: a move of an app whose deploy secrets are on the server it leaves (T12204).
import { describe, expect, it } from "vitest";
import { testPlan, withServerSecrets } from "../testing";
import { refuseServerSecrets } from "./lost-refusals";

describe("moving an app with its deploy secrets on its own server (122)", () => {
  it("is refused with the way through the Git host and back", () => {
    const plan = withServerSecrets(testPlan());
    const said = (lost: boolean) => {
      try {
        refuseServerSecrets(plan, " --env prod", lost);
      } catch (error) {
        const { message, hint } = error as { message: string; hint?: string };
        return `${message} ${hint}`;
      }
      return "";
    };
    expect(said(false)).toContain("run `opscrew provision --env prod`, merge its pull request");
    expect(said(false)).toContain("--runner server --secrets server");
    expect(said(true)).toContain("`opscrew secrets restore --env prod`");
  });

  it("says nothing of another plan", () => {
    expect(() => refuseServerSecrets(testPlan(), "", false)).not.toThrow();
  });
});
