import { PlantedRepositoryError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { resolveGitHub } from "./common";

describe("resolveGitHub", () => {
  it("stops when Git refuses the project's folder, rather than leave the deploy secrets", async () => {
    const stderr =
      "fatal: cannot use bare repository '/repo/apps/web' (safe.bareRepository is 'explicit')\n";
    const runner = new ScriptedRunner(() => ({ exitCode: 128, stdout: "", stderr }));
    const deps = await createTestPhaseDeps({ runner });
    await expect(resolveGitHub(deps, testPlan(), {})).rejects.toBeInstanceOf(
      PlantedRepositoryError,
    );
    expect(deps.reporter.text()).not.toContain("cannot remove the deploy secrets");
  });
});
