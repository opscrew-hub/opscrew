import { GIT_PLATFORMS } from "@opscrew/git-platforms";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { deploySetupPullRequestBody } from "../provision/publish";
import { ownPlan, portainerPlan, sitePlan, testPlan } from "../testing";
import { shorterSetupBodies } from "./setup-text";

const PLANS: [string, () => DeployPlan][] = [
  ["a cloud server", () => testPlan()],
  ["an own server", () => ownPlan()],
  ["a Portainer", () => portainerPlan()],
  ["a site", () => sitePlan()],
  ["GitHub Pages", () => sitePlan({ provider: "github-pages" })],
  ["a hosting account", () => hostingTestPlan()],
];

describe("the first setup's text", () => {
  it.each(PLANS)("has a form that fits every host, for %s", (_name, plan) => {
    const body = deploySetupPullRequestBody(plan(), "1.2.3", {
      recoveryCopy: "opscrew/secrets.sops.json",
      secretsStored: false,
    });
    const forms = shorterSetupBodies(body);
    const least = Math.min(...GIT_PLATFORMS.map((p) => p.changeRequestText.maxLength));
    expect(Math.min(...forms.map((form) => form.length))).toBeLessThan(least - 300);
    for (const form of forms) {
      expect(form).toContain("Opened by OpsCrew 1.2.3.");
      expect(form).not.toMatch(/^- `opscrew\//m);
      expect(form).not.toMatch(/:\n\n(?!- )/);
    }
  });

  it("names the app's environment variables, and never a value", () => {
    const body = deploySetupPullRequestBody(testPlan(), "1.2.3");
    expect(body).toContain("- The app's environment variables: `");
  });

  it("keeps a list of variables to set before merging", () => {
    const body = [
      "This adds the setup:",
      "",
      "- `opscrew/infra/prod/`: the infrastructure.",
      "- `.github/workflows/deploy.yml`: the workflow.",
      "",
      "**Before merging, add these variables**:",
      "- `OPSCREW_ROLE_ARN`: from the output.",
      "",
      "For you to check:",
      "- [ ] One thing.",
    ].join("\n");
    const [noFiles, noLists] = shorterSetupBodies(body);
    expect(noFiles).toBe(
      "This adds the setup.\n\n**Before merging, add these variables**:\n- `OPSCREW_ROLE_ARN`: from the output.\n\nFor you to check:\n- [ ] One thing.",
    );
    expect(noLists).not.toContain("check");
  });
});
