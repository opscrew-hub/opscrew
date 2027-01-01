// Feature 122: `setEnvironment` with `secrets: server` (T12201, FR-12201, FR-12202).
import { readFile } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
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

async function withPlan() {
  const deps = await createTestPhaseDeps();
  await writeArtifact("plan", deps.paths.files.plan, testPlan({ domain: "shop.example.com" }));
  return deps;
}

describe("setEnvironment secrets (122)", () => {
  it("keeps the deploy secrets on the server, in one go with the runner", async () => {
    const deps = await withPlan();
    await setEnvironment(deps, { runner: { runner: "server" }, secrets: "server" });
    const { environment } = await readArtifact("plan", deps.paths.files.plan);
    expect(environment).toMatchObject({ runner: "server", secrets: "server" });
  });

  it("refuses it without the server's runner, and a later runner that can't read the store", async () => {
    const deps = await withPlan();
    const before = await readFile(deps.paths.files.plan, "utf8");
    const alone = await failure(setEnvironment(deps, { secrets: "server" }));
    expect(alone.code).toBe("INVALID_INPUT");
    expect(alone.message).toContain("environment.secrets can't be");
    expect(alone.message).toContain("--runner server --secrets server");
    expect(alone.message).toContain("Nothing was changed.");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);

    await setEnvironment(deps, { runner: { runner: "server" }, secrets: "server" });
    const kept = await readFile(deps.paths.files.plan, "utf8");
    const back = await failure(setEnvironment(deps, { runner: { runner: "github" } }));
    expect(back.message).toContain("environment.secrets");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(kept);
  });
});
