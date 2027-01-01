// Feature 127, T12706: build secrets of the encrypted values file, in provision and the values
// commands (FR-12710).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ageArmor, fakeSecret, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { assembleAppEnv } from "../shared/app-env";
import { readEncryptedEnvNames } from "../shared/values-file";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { appValueRows } from "./index";

const FILE = ".env.production";

/** `NPM_TOKEN` is a build secret; `own` builds the image on the environment's runner machine. */
function buildPlan(own: boolean, deploySource?: { from: "promote"; source: string }): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      build: {
        builder: "own-dockerfile",
        chosen: "user",
        reason: "The test chose it.",
        runtime: { language: "node", version: "22" },
        probe: "none",
      },
      env: [
        { name: "API_TOKEN", secret: true, source: "user" },
        { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true },
      ],
    },
    services: [],
    environment: {
      ...base.environment,
      ...(deploySource === undefined ? {} : { deploySource }),
      runner: "host",
      runnerHost: { name: "builder", arch: "amd64" },
      ...(own ? { build: "runner" } : {}),
      encryptedEnvFile: FILE,
    },
  });
}

async function namesOf(plan: DeployPlan, content: string) {
  const project = await createProject(plan);
  await writeFile(join(project.root, FILE), content);
  const deps = await createTestPhaseDeps({ root: project.root });
  const names = await readEncryptedEnvNames(deps, plan);
  if (names === undefined) throw new Error("The plan names an encrypted file.");
  return names;
}
const both = sopsDotenv({ API_TOKEN: sopsValue("api"), NPM_TOKEN: sopsValue("npm") });

describe("a build secret in the encrypted values file (T12706)", () => {
  it("is left to the file, and never asked for, where the runner machine builds", async () => {
    const plan = buildPlan(true);
    const encryptedEnv = await namesOf(plan, both);
    const made = await assembleAppEnv({ plan, encryptedEnv, dotenvText: "" });
    expect(made.encryptedEnvNames).toEqual(["API_TOKEN", "NPM_TOKEN"]);
    expect(made.buildSecrets.trim()).toBe("");
    expect(made.appEnv).not.toContain("NPM_TOKEN");
    const row = appValueRows(plan, undefined, encryptedEnv).find(
      ({ name }) => name === "NPM_TOKEN",
    );
    expect(row).toMatchObject({ set: true, encryptedFile: FILE });
  });

  it("is refused where the Git host's machines build, with the reason", async () => {
    const plan = buildPlan(false);
    const encryptedEnv = await namesOf(plan, both);
    const refused = assembleAppEnv({ plan, encryptedEnv, dotenvText: "" });
    await expect(refused).rejects.toThrow(
      `${FILE} has NPM_TOKEN, which the image's build needs (buildSecret), and the image is built on GitHub's machines.`,
    );
    await expect(refused).rejects.toMatchObject({
      hint: expect.stringContaining('environment.build "runner"'),
    });
    // Without it in the file the build's value is the Git host's, as before.
    const kept = fakeSecret("generic-password", "npm");
    const made = await assembleAppEnv({
      plan,
      encryptedEnv: await namesOf(plan, sopsDotenv({ API_TOKEN: sopsValue("api") })),
      dotenvText: `NPM_TOKEN=${kept}\n`,
    });
    expect(made.buildSecrets).toBe(`NPM_TOKEN=${kept}\n`);
  });

  it("is no matter in an environment that builds no image", async () => {
    const plan = buildPlan(false, { from: "promote", source: "staging" });
    const encryptedEnv = await namesOf(plan, both);
    const made = await assembleAppEnv({
      plan,
      encryptedEnv,
      dotenvText: `NPM_TOKEN=${fakeSecret("generic-password", "npm")}\n`,
    });
    expect(made.encryptedEnvNames).toEqual(["API_TOKEN"]);
  });

  it("is named as one a file encrypted as a whole has to have, when nothing here has it", async () => {
    const plan = buildPlan(true);
    const encryptedEnv = await namesOf(plan, ageArmor("values"));
    expect(encryptedEnv.unread).toBe(true);
    const made = await assembleAppEnv({ plan, encryptedEnv, dotenvText: "" });
    expect(made.notes?.join("\n")).toMatch(/NPM_TOKEN/);
    expect(made.buildSecrets.trim()).toBe("");
  });
});
