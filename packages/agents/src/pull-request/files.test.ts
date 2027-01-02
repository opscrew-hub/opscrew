import { CICD_HOSTS, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { fileKind } from "./files";

const COPY = "opscrew/secrets.sops.json";

describe("fileKind", () => {
  it("knows every environment's pipeline on each Git host, and not the user's own", () => {
    for (const [provider, { workflowPath }] of Object.entries(CICD_HOSTS)) {
      const plan: DeployPlan = {
        ...testPlan(),
        cicd: {
          ...testPlan().cicd,
          provider: provider as DeployPlan["cicd"]["provider"],
          workflowPath: workflowPath(["staging"]),
        },
      };
      for (const path of [workflowPath([]), workflowPath(["staging"]), workflowPath(["admin"])]) {
        expect(fileKind(plan, COPY, path), `${provider} ${path}`).toBe("pipeline");
      }
      expect(fileKind(plan, COPY, ".github/workflows/ci.yml")).toBe("other");
      expect(fileKind(plan, COPY, ".gitlab/ci.yml")).toBe("other");
    }
    // A start file of a host the app isn't on is the user's.
    expect(fileKind(testPlan(), COPY, ".gitlab-ci.yml")).toBe("other");
  });

  it("counts what the scheduled check runs as the check", () => {
    expect(fileKind(testPlan(), COPY, "opscrew/check/check.mjs")).toBe("scheduled-check");
  });
});
