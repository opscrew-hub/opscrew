import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { expect, it } from "vitest";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { lackingVariables } from "./managed-values";

it("never counts a value in an encrypted file as one the store can get (116)", async () => {
  const plan = testPlan({ deployed: true });
  const { root } = await createProject(plan);
  const deps = await createTestPhaseDeps({
    root,
    env: { OPSCREW_HOME: join(root, ".home-opscrew"), OPSCREW_APP_ENV_FILE: "production.env" },
  });
  deps.interactive = false;
  await writeFile(join(root, "production.env"), "STRIPE_SECRET_KEY=given\n");
  const names = (await lackingVariables(deps, plan)).map(({ name }) => name);
  expect(names).not.toContain("STRIPE_SECRET_KEY");

  const encrypted = sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe") });
  await writeFile(join(root, "production.env"), encrypted);
  await expect(lackingVariables(deps, plan)).rejects.toMatchObject({
    code: "INVALID_INPUT",
    message: expect.stringContaining("production.env is encrypted with SOPS"),
  });
});
