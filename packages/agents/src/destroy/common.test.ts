import { PlantedRepositoryError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { keepProvisionNotes, readProvisionNotes } from "../pull-request/provision-notes";
import { createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { recordTeardown, resolveGitHub } from "./common";

describe("recordTeardown", () => {
  it("forgets that the deploy secrets were stored, for a pull request still open", async () => {
    const deps = await createTestPhaseDeps();
    await keepProvisionNotes(deps, "a".repeat(40), { secretsStored: true });
    const notes = () => readProvisionNotes(deps.paths, () => true);
    expect(await notes()).toEqual({ secretsStored: true });
    await recordTeardown(deps, testPlan(), [], { summary: "gone", forgetAddress: true });
    expect(await notes()).toBeUndefined();
  });
});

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
