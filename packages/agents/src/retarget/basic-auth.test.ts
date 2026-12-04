// Feature 055: retarget's `storeDeploySecrets` preserves `OPSCREW_BASIC_AUTH` (never deleting it
// as stale when pointing deploy secrets at the new or old side).
import { formatHtpasswdLine, hashBasicAuthPassword } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { changeGenerated } from "../shared/app-secrets";
import { moveHarness } from "../testing";
import { run } from "./__fixtures__/assert";

describe("retarget preserves OPSCREW_BASIC_AUTH (055)", () => {
  it("writes OPSCREW_BASIC_AUTH into GitHub secrets instead of deleting it as stale", async () => {
    const h = await moveHarness();
    const withAuth = DeployPlanSchema.parse({
      ...h.plan,
      security: {
        ...h.plan.security,
        basicAuth: { username: "reviewer", realm: "Protected" },
      },
    });
    await writeArtifact("plan", h.paths.files.plan, withAuth);
    const entry = formatHtpasswdLine(
      "reviewer",
      hashBasicAuthPassword("retarget-secret-pass"),
    ).trimEnd();
    await changeGenerated(h.deps, (cur) => ({ ...cur, basicAuth: entry }));
    // Pre-populate OPSCREW_BASIC_AUTH in GitHub so any omission would have deleted it as stale.
    h.github.secrets.set("OPSCREW_BASIC_AUTH", entry);

    const summary = await run(h);
    expect(summary.done).toBe(true);
    expect(h.github.secrets.get("OPSCREW_BASIC_AUTH")).toBe(entry);
  });
});
