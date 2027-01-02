// Feature 123: an environment its user releases, set with `opscrew env set` (T12301, FR-12301).
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runRetarget } from "../retarget/run";
import { deployJobPlace } from "../runners/words";
import {
  createTestPhaseDeps,
  HOST_ENV,
  hostTestPlan,
  movingPlan,
  sharedPreviewTestPlan,
  testPlan,
} from "../testing";
import { requirePipeline } from "./no-runner";
import { setEnvironment } from "./set";

const NONE = { runner: { runner: "none" }, secrets: "server" } as const;

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** A project whose environment `name` has `plan`. */
async function withPlan(
  plan: DeployPlan = testPlan({ domain: "shop.example.com" }),
  name = "prod",
) {
  const deps = await createTestPhaseDeps({ environment: name });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  return deps;
}

/** `name` of the app of `beside`, with `plan`. */
async function another(beside: { paths: { root: string } }, name: string, plan: DeployPlan) {
  const deps = await createTestPhaseDeps({ root: beside.paths.root, environment: name });
  await mkdir(dirname(deps.paths.files.plan), { recursive: true });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  return deps;
}

/** `plan` as staging's, promoted from prod. */
function promoted(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: `${plan.app.name}-staging` },
    environment: { name: "staging", deploySource: { from: "promote", source: "prod" } },
  });
}

describe("setEnvironment --runner none (123)", () => {
  it("sets it in one go with the deploy secrets, and takes a runner again later", async () => {
    const deps = await withPlan();
    await setEnvironment(deps, NONE);
    const { environment } = await readArtifact("plan", deps.paths.files.plan);
    expect(environment).toMatchObject({ runner: "none", secrets: "server" });
    expect(environment).not.toHaveProperty("build");
    await setEnvironment(deps, { runner: { runner: "server" } });
    const back = await readArtifact("plan", deps.paths.files.plan);
    expect(back.environment).toMatchObject({ runner: "server", secrets: "server" });
  });

  it("refuses it without the deploy secrets on the server, and a plan it can't go with", async () => {
    const plan = testPlan({ domain: "shop.example.com" });
    const deps = await withPlan();
    const before = await readFile(deps.paths.files.plan, "utf8");
    const alone = await failure(setEnvironment(deps, { runner: { runner: "none" } }));
    expect(alone.code).toBe("INVALID_INPUT");
    expect(alone.message).toContain("--runner none --secrets server");
    expect(alone.message).toMatch(/Nothing was changed\.$/);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);

    const tags = { enabled: true, release: false };
    const tagged = await withPlan(
      DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, deployTags: tags } }),
    );
    expect((await failure(setEnvironment(tagged, NONE))).message).toContain(
      "cicd.deployTags.enabled must be false",
    );
    const built = { runner: { runner: "none", build: "runner" }, secrets: "server" } as const;
    expect((await failure(setEnvironment(deps, built))).message).toContain(
      "builds the image, on the server or on your computer",
    );
  });

  it("refuses an environment others are promoted from, and a promotion from it", async () => {
    const deps = await withPlan();
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const staging = await another(deps, "staging", promoted(plan));
    const refused = await failure(setEnvironment(deps, NONE));
    expect(refused.message).toContain("staging is promoted from prod");
    expect(refused.hint).toContain("opscrew env set staging --from main --branch <branch>");
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(plan);
    const itself = await failure(setEnvironment(staging, NONE));
    expect(itself.message).toContain("staging environment is promoted from prod");

    await writeArtifact(
      "plan",
      staging.paths.files.plan,
      DeployPlanSchema.parse({
        ...promoted(plan),
        cicd: { ...plan.cicd, branch: "develop" },
        environment: { name: "staging" },
      }),
    );
    await setEnvironment(deps, NONE);
    const back = await failure(setEnvironment(staging, { from: "prod" }));
    expect(back.message).toContain("prod is released from your own computer");
    expect(back.hint).toContain("--from main --branch <branch>");
  });

  it("refuses an environment whose server runs the previews", async () => {
    const dev = await withPlan(hostTestPlan(), HOST_ENV);
    await another(dev, "preview", sharedPreviewTestPlan());
    const refused = await failure(setEnvironment(dev, NONE));
    expect(refused.message).toContain(
      "The previews of the preview environment run on dev's server",
    );
    expect(refused.hint).toContain("opscrew env remove preview");
  });

  it("refuses it behind a provider's load balancer, and until that is gone (126)", async () => {
    const plan = testPlan({ domain: "shop.example.com" });
    const loadBalancer = { stage: "rollback", id: "42" } as const;
    for (const edit of [
      {
        scaling: { loadBalancer: { kind: "provider" } },
        security: { ...plan.security, httpAllowedFrom: "any" },
      },
      { deployment: { ...plan.deployment, loadBalancer } },
    ]) {
      const deps = await withPlan(DeployPlanSchema.parse({ ...plan, ...edit }));
      const before = await readFile(deps.paths.files.plan, "utf8");
      const refused = await failure(setEnvironment(deps, NONE));
      expect(refused.message).toContain("cloud provider's load balancer");
      expect(refused.message).toMatch(/Nothing was changed\.$/);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    }
  });

  it("refuses it while the app moves, naming what finishes or aborts the move (finding 37)", async () => {
    const deps = await withPlan(movingPlan());
    const before = await readFile(deps.paths.files.plan, "utf8");
    const refused = await failure(setEnvironment(deps, NONE));
    expect(refused.code).toBe("PHASE_PRECONDITION");
    expect(refused.message).toContain("It needs the deploy pipeline until it is over.");
    expect(refused.message).toMatch(/Nothing was changed\.$/);
    expect(refused.hint).toContain("`opscrew retarget --finish`");
    expect(refused.hint).toContain("`opscrew retarget --abort`");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("names the user's own computer as the place it deploys from", () => {
    expect(deployJobPlace("none", undefined)).toBe("your own computer, with `opscrew release`");
  });
});

describe("what needs a pipeline yet (123, T12305)", () => {
  it("is refused by name, before anything is asked or changed, with the way to do it", async () => {
    const deps = await withPlan();
    await setEnvironment(deps, NONE);
    const before = await readFile(deps.paths.files.plan, "utf8");
    const refused = await failure(runRetarget(deps, { to: "own" } as never));
    expect(refused.message).toContain("OpsCrew can't move the app to another server yet");
    expect(refused.message).toContain("Nothing was changed.");
    expect(refused.hint).toContain("opscrew env set prod --runner server");
    // So is a move off a lost main server, before its own checks (105, 126).
    const lost = await failure(runRetarget(deps, { to: "own", serverLost: "app" } as never));
    expect(lost.message).toBe(refused.message);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    await requirePipeline(deps.paths, testPlan(), "move the app");
  });

  it("names the app and the environment in its commands where there are several", async () => {
    const deps = await withPlan();
    await setEnvironment(deps, NONE);
    await another(deps, "staging", promoted(testPlan()));
    const hint = async () => (await failure(runRetarget(deps, { to: "own" } as never))).hint;
    expect(await hint()).toContain(
      "(`opscrew env set prod --runner server`, then `opscrew provision --env prod`)",
    );
    await mkdir(join(deps.paths.root, "opscrew", "apps", "blog"), { recursive: true });
    expect(await hint()).toContain(
      "(`opscrew env set prod --app . --runner server`, then `opscrew provision --app . --env prod`)",
    );
  });
});
