import { readFile } from "node:fs/promises";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { runDns } from "./run";

describe("opscrew dns with a domain in OpsCrew Managed DNS (#187)", () => {
  it("refuses to move it to Cloudflare, and leaves the plan as it was", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      dns: { ...plan.dns, provider: "dnssrv", domain: "app.example.com", proxied: false },
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    await expect(runDns(deps)).rejects.toThrow(/domain is in OpsCrew Managed DNS/);
    await expect(readFile(deps.paths.files.plan, "utf8")).resolves.toBe(before);
  });
});
