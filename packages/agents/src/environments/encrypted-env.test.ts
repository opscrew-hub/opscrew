// Feature 116: `setEnvironment` with `encryptedEnvFile` (T11607, FR-11607).
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { setEnvironment } from "./set";

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("setEnvironment encryptedEnvFile (FR-11607)", () => {
  it("sets and clears encryptedEnvFile when paired with runner server", async () => {
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, testPlan({ domain: "shop.example.com" }));

    const enabled = await setEnvironment(deps, {
      runner: { runner: "server" },
      encryptedEnvFile: ".env.production",
    });
    expect(enabled.environment?.runner).toBe("server");
    expect(enabled.environment?.encryptedEnvFile).toBe(".env.production");
    expect((await readArtifact("plan", deps.paths.files.plan)).environment?.encryptedEnvFile).toBe(
      ".env.production",
    );

    const switchedBack = await setEnvironment(deps, {
      runner: { runner: "github" },
      encryptedEnvFile: null,
    });
    expect(switchedBack.environment?.runner).toBe("github");
    expect(switchedBack.environment?.encryptedEnvFile).toBeUndefined();
  });

  it("refuses encryptedEnvFile on hosted runner and refuses switching back to hosted while set", async () => {
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, testPlan({ domain: "shop.example.com" }));

    const onHosted = await failure(setEnvironment(deps, { encryptedEnvFile: ".env.production" }));
    expect(onHosted.code).toBe("INVALID_INPUT");
    expect(onHosted.message).toContain("environment.encryptedEnvFile");
    expect(onHosted.message).toContain("Git host");
    expect(
      (await readArtifact("plan", deps.paths.files.plan)).environment?.encryptedEnvFile,
    ).toBeUndefined();

    const serverPlan = DeployPlanSchema.parse({
      ...testPlan({ domain: "shop.example.com" }),
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });
    await writeArtifact("plan", deps.paths.files.plan, serverPlan);

    const backToHosted = await failure(setEnvironment(deps, { runner: { runner: "github" } }));
    expect(backToHosted.code).toBe("INVALID_INPUT");
    expect(backToHosted.message).toContain("environment.encryptedEnvFile");
    expect((await readArtifact("plan", deps.paths.files.plan)).environment?.runner).toBe("server");
  });
});
