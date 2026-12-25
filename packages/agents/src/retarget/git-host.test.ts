import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { runRetarget } from "./run";

const gitAt = (origin: string) =>
  new ScriptedRunner((_command, args) =>
    args.includes("get-url")
      ? { exitCode: 0, stdout: `${origin}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "" },
  );

describe("opscrew retarget off GitHub (#594)", () => {
  const gitlab = { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" };

  it.each([
    ["the plan and origin on GitLab", gitlab, "https://gitlab.com/acme/shop.git", "Keep the app"],
    ["only origin on GitLab", undefined, "https://gitlab.com/acme/shop.git", "Keep the app"],
    [
      "only the plan on GitLab",
      gitlab,
      "https://github.com/acme/shop.git",
      "opscrew design --set cicd.provider=github-actions",
    ],
  ])("stops before it asks or connects, with %s", async (_what, cicd, origin, step) => {
    const deps = await createTestPhaseDeps({ runner: gitAt(origin) });
    const plan = testPlan({ deployed: true });
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      DeployPlanSchema.parse(cicd === undefined ? plan : { ...plan, cicd }),
    );
    const stop = await runRetarget(deps, { to: "digitalocean" }).then(
      () => undefined,
      (error: unknown) => error as { code: string; message: string; hint: string },
    );
    expect(stop).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(stop?.message).toContain("GitLab");
    expect(stop?.message).toContain("Nothing was changed.");
    expect(stop?.hint).toContain(step);
  });
});
