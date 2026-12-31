import { rm, writeFile } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  type StorageVolume,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { type RunDesignOptions, runDesign } from "../design/run";
import { selfHostedServices } from "../design/sizing";
import { promote } from "../promote";
import {
  blobOf,
  cleanDrift,
  commitOf,
  digestOf,
  inEnvironment,
  type PromoteWorld,
  type PromoteWorldOptions,
  promoteWorld,
} from "../promote/__fixtures__/world";
import { recordPortainerConnection, recordServerAddress } from "../shared";
import { CrashLoopServer, withCrashLoop } from "../shared/__fixtures__/crash-loop-server";
import {
  createTestPhaseDeps,
  euCatalog,
  forbiddenFetch,
  makeRequirements,
  nextPostgresFacts,
  ownPlan,
  ScriptedRunner,
  SERVER_IPV4,
  type TestPhaseDepsOptions,
} from "../testing";
import { addEnvironment } from "./add";
import { environmentPaths } from "./paths";
import { requireSharedParts, sharedPartsDiffer, withSharedParts } from "./shared-parts";

const DB_ONLY = selfHostedServices({ postgres: true, redis: false });
const WITH_CACHE = selfHostedServices({ postgres: true, redis: true });

/** The image dev runs now: built by dev's workflow on a push to main. */
const DEV_IMAGE = digestOf("dev");

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const names = (plan: DeployPlan) => plan.services.map((service) => service.name);

/**
 * The promote world with the app's analysis and answers, so each environment can be designed;
 * `design(name)` runs `opscrew design --env <name>` there.
 */
async function designable(options: PromoteWorldOptions) {
  const world = await promoteWorld(options);
  const { paths } = world.deps;
  await writeArtifact("architecture", paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T09:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts({ name: "shop", git: { defaultBranch: "main" } }),
    summary: "A shop.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", paths.files.requirements, makeRequirements());
  const design = async (
    name: string,
    options: RunDesignOptions = {},
    services: Pick<TestPhaseDepsOptions, "env" | "runner" | "fetch"> = {},
  ) => {
    const deps = await createTestPhaseDeps({ root: paths.root, environment: name, ...services });
    const result = await runDesign(deps, { catalog: euCatalog(), ...options });
    return { ...result, said: deps.reporter.text() };
  };
  const planOf = (name: string) => readArtifact("plan", environmentPaths(paths, name).files.plan);
  return { world, design, planOf };
}

/**
 * Promotion first: dev (built and deployed on each push to main) → staging → prod, all deployed,
 * with these services, each promoted environment's workflow merged on main, and dev's newest image
 * labelled `opscrew-dev`; staging and prod run older images.
 */
async function promotionFirst(services: Record<"dev" | "staging" | "prod", PlanService[]>) {
  const app = await designable({
    staging: (plan) =>
      DeployPlanSchema.parse({
        ...plan,
        environment: { ...plan.environment, deploySource: { from: "promote", source: "dev" } },
        services: services.staging,
      }),
    prod: (plan) => DeployPlanSchema.parse({ ...plan, services: services.prod }),
  });
  const { world } = app;
  const dev = inEnvironment(world.prodPlan, "dev");
  await world.writePlan("dev", DeployPlanSchema.parse({ ...dev, services: services.dev }));
  const workflow = ".github/workflows/opscrew-deploy-staging.yml";
  const text = "name: OpsCrew deploy (staging)\n# promoted from dev\n";
  await world.writeRepoFile(workflow, text);
  world.github.onMain.set(workflow, blobOf(text));
  world.github.build(DEV_IMAGE, { runId: 701, commit: commitOf("dev"), environment: "dev" });
  world.github.tags.set("opscrew-dev", DEV_IMAGE);
  return app;
}

const promoteTo = (world: PromoteWorld, target: string) =>
  promote(world.deps, { target, services: world.services });

/** GHCR's labels in the promote world, as design reads them. */
const labelsOf = (world: PromoteWorld): Pick<RunDesignOptions, "registry"> => ({
  registry: { image: "ghcr.io/acme/shop", taggedDigest: async (tag) => world.github.tags.get(tag) },
});

describe("the shared parts follow the image (FR-1539)", () => {
  it("adds a service where the code first runs: staging and prod are refused until their design and provision", async () => {
    // dev gained Redis; staging and prod have none.
    const { world, design, planOf } = await promotionFirst({
      dev: WITH_CACHE,
      staging: DB_ONLY,
      prod: DB_ONLY,
    });

    const refused = await failure(promoteTo(world, "staging"));
    expect(refused.code).toBe("PHASE_PRECONDITION");
    expect(refused.message).toBe(
      "The staging environment is not ready for the image dev runs: its plan differs from dev's in what every environment shares: services.cache (missing). Nothing was deployed.",
    );
    expect(refused.hint).toBe(
      "Run `opscrew design --env staging`, then `opscrew provision --env staging`, then `opscrew promote --to staging` again.",
    );
    expect(world.handler.requests).toEqual([]);
    expect(world.github.dispatches).toEqual([]);

    // staging's design copies dev's services, not prod's; its plan then waits for provision.
    await design("staging");
    expect(names(await planOf("staging"))).toEqual(["db", "cache"]);
    world.drift.report = cleanDrift({
      clean: false,
      pending: [
        {
          address: 'module.app.terraform_data.service["cache"]',
          type: "terraform_data",
          name: "service",
          provider: "terraform.io/builtin/terraform",
          action: "create",
        },
      ],
    });
    expect((await failure(promoteTo(world, "staging"))).hint).toBe(
      "Run `opscrew provision --env staging` first, then `opscrew promote --to staging` again.",
    );
    // Provisioned, staging is ready for dev's image.
    world.drift.report = cleanDrift();
    expect((await promoteTo(world, "staging")).digest).toBe(DEV_IMAGE);
    // After the healthy deploy, staging's workflow labels the image it runs.
    world.github.tags.set("opscrew-staging", DEV_IMAGE);

    // prod is refused the same way, compared with staging, until its own design and provision.
    const prod = await failure(promoteTo(world, "prod"));
    expect(prod.message).toBe(
      "The prod environment is not ready for the image staging runs: its plan differs from staging's in what every environment shares: services.cache (missing). Nothing was deployed.",
    );
    expect(prod.hint).toBe(
      "Run `opscrew design --env prod`, then `opscrew provision --env prod`, then `opscrew promote --to prod` again.",
    );
    expect(world.github.dispatches).toHaveLength(1);
    await design("prod");
    expect(names(await planOf("prod"))).toEqual(["db", "cache"]);
    expect((await promoteTo(world, "prod")).digest).toBe(DEV_IMAGE);
  });

  it("keeps a service dev dropped in staging until staging runs dev's image, then its design removes it", async () => {
    // dev dropped its cache; staging and prod still run images that use it.
    const { world, design } = await promotionFirst({
      dev: DB_ONLY,
      staging: WITH_CACHE,
      prod: WITH_CACHE,
    });
    const labels = labelsOf(world);

    const kept = await design("staging", labels);
    expect(names(kept.plan)).toEqual(["db", "cache"]);
    expect(kept.warnings).toContain(
      "The staging environment keeps the service cache, which dev's plan no longer has: staging does not run dev's image yet, and the image it runs may still use it. Once `opscrew promote --to staging` has deployed dev's image, the next `opscrew design --env staging` removes it.",
    );
    // Provision's preflight and promote's readiness both allow the extra service.
    await requireSharedParts(environmentPaths(world.deps.paths, "staging"), kept.plan);
    expect((await promoteTo(world, "staging")).digest).toBe(DEV_IMAGE);
    world.github.tags.set("opscrew-staging", DEV_IMAGE);

    const removed = await design("staging", labels);
    expect(names(removed.plan)).toEqual(["db"]);
    expect(removed.warnings.join("\n")).not.toContain("keeps the service");
    expect(removed.said).toContain(
      "The staging environment runs dev's image now, so its plan drops the service cache, as dev's did. `opscrew provision --env staging` removes it, asking as usual before any data is deleted.",
    );

    // prod, which still runs an older image, keeps it on its design.
    const prod = await design("prod", labels);
    expect(names(prod.plan)).toEqual(["db", "cache"]);
    expect(prod.warnings).toContain(
      "The prod environment keeps the service cache, which staging's plan no longer has: prod does not run staging's image yet, and the image it runs may still use it. Once `opscrew promote --to prod` has deployed staging's image, the next `opscrew design --env prod` removes it.",
    );
  });

  it("keeps it after either's crash-loop rollback, whatever the labels say (#557)", async () => {
    const { world, design } = await promotionFirst({
      dev: DB_ONLY,
      staging: WITH_CACHE,
      prod: WITH_CACHE,
    });
    world.github.tags.set("opscrew-staging", DEV_IMAGE);
    const paths = environmentPaths(world.deps.paths, "staging");
    const plan = await readArtifact("plan", paths.files.plan);
    await world.writePlan("staging", withCrashLoop(plan));
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    const server = new CrashLoopServer(DEV_IMAGE);
    server.goBack(DEV_IMAGE, digestOf("older"));
    const kept = await design("staging", { ...labelsOf(world), remote: server.remote });
    expect(names(kept.plan)).toEqual(["db", "cache"]);
    expect(kept.warnings.join("\n")).toContain("staging's crash-loop rollback went back from");

    server.exitCode = 255;
    const unread = await design("staging", { ...labelsOf(world), remote: server.remote });
    expect(names(unread.plan)).toEqual(["db", "cache"]);
    expect(unread.warnings.join("\n")).toContain("OpsCrew cannot tell whether staging runs");
  });

  it("keeps it after the source's rollback, and after both went back to one release (#557)", async () => {
    for (const both of [false, true]) {
      const { world, design } = await promotionFirst({
        dev: DB_ONLY,
        staging: WITH_CACHE,
        prod: WITH_CACHE,
      });
      world.github.tags.set("opscrew-staging", DEV_IMAGE);
      const servers = new Map<string, CrashLoopServer>();
      for (const [name, ipv4] of [
        ["dev", SERVER_IPV4],
        ["staging", "203.0.113.99"],
      ] as const) {
        const paths = environmentPaths(world.deps.paths, name);
        await world.writePlan(name, withCrashLoop(await readArtifact("plan", paths.files.plan)));
        await recordServerAddress(paths, { ipv4 });
        const server = new CrashLoopServer(DEV_IMAGE);
        if (both || name === "dev") server.goBack(DEV_IMAGE, digestOf("older"));
        servers.set(ipv4, server);
      }
      const remote = (host: string) => (servers.get(host) as CrashLoopServer).remote(host);
      const kept = await design("staging", { ...labelsOf(world), remote });
      expect(names(kept.plan)).toEqual(["db", "cache"]);
      expect(kept.warnings.join("\n")).toContain("crash-loop rollback went back from");
    }
  });

  describe("keeps the service when it cannot tell which image the environment runs", () => {
    const kept = (reason: string) =>
      `The staging environment keeps the service cache, which dev's plan no longer has: OpsCrew cannot tell whether staging runs dev's image yet (${reason}), and the image it runs may still use it. Once \`opscrew promote --to staging\` has deployed dev's image, the next \`opscrew design --env staging\` removes it.`;
    /** git in a clone of acme/shop, with these variables and GitHub's answers. */
    const github = (env: Record<string, string | undefined>, fetch = forbiddenFetch) => ({
      env,
      fetch,
      runner: new ScriptedRunner((_command, args) => {
        if (args.includes("--is-inside-work-tree")) {
          return { exitCode: 0, stdout: "true\n", stderr: "" };
        }
        if (args.includes("get-url")) {
          return { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "not scripted" };
      }),
    });

    it("without a GitHub token", async () => {
      const { world, design } = await promotionFirst({
        dev: DB_ONLY,
        staging: WITH_CACHE,
        prod: WITH_CACHE,
      });
      const result = await design("staging", {}, github({ ...world.deps.env }));
      expect(names(result.plan)).toEqual(["db", "cache"]);
      expect(result.warnings).toContain(
        kept(
          "OpsCrew reads the app's image from GitHub Container Registry with your GitHub token, and none is set",
        ),
      );
    });

    it("when GHCR refuses the token (403)", async () => {
      const { world, design } = await promotionFirst({
        dev: DB_ONLY,
        staging: WITH_CACHE,
        prod: WITH_CACHE,
      });
      const ghcr = fakeFetch({ "GET https://ghcr.io/token": { status: 403, body: {} } });
      const env = {
        ...world.deps.env,
        GITHUB_TOKEN: fakeSecret("github-token"),
        OPSCREW_GHCR_READ_TOKEN: fakeSecret("github-token", "ghcr"),
      };
      const result = await design("staging", {}, github(env, ghcr.fetch));
      expect(names(result.plan)).toEqual(["db", "cache"]);
      expect(result.warnings).toContain(
        kept("GHCR refused to read ghcr.io/acme/shop:opscrew-staging"),
      );
      expect(ghcr.calls.map((call) => call.url)).toEqual([
        expect.stringMatching(/^https:\/\/ghcr\.io\/token\?/),
      ]);
    });
  });

  it("names the source when a promoted environment's source has no plan yet", async () => {
    const { design } = await designable({
      staging: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: { ...plan.environment, deploySource: { from: "promote", source: "dev" } },
        }),
    });
    const error = await failure(design("staging"));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      "The staging environment is promoted from dev, so it takes what every environment shares (the build, the components, the port) from dev's plan, and opscrew/environments/dev/plan.yaml does not exist yet. Nothing was changed.",
    );
    expect(error.hint).toBe(
      "Run `opscrew design --env dev` first, then `opscrew design --env staging`.",
    );
  });

  it("takes the shared parts of a dev on this computer that runs prod's image from prod's plan", async () => {
    const { world, design } = await designable({
      prod: (plan) =>
        DeployPlanSchema.parse({ ...plan, environment: { deploySource: { from: "main" } } }),
    });
    const { paths } = world.deps;
    // This computer has prod's CPU, so dev pulls the image prod runs instead of building one.
    const here: RunDesignOptions = { localhost: { arch: "x64", portFree: async () => true } };
    const dev = await createTestPhaseDeps({ root: paths.root, environment: "dev" });
    const added = await addEnvironment(dev, { answers: { provider: "localhost" }, design: here });
    expect(added.design.plan.target).toMatchObject({ provider: "localhost", image: "registry" });

    // The port changes in the code; dev keeps the port of prod's plan, whose image it runs.
    const architecture = await readArtifact("architecture", paths.files.architecture);
    await writeArtifact("architecture", paths.files.architecture, {
      ...architecture,
      facts: { ...architecture.facts, port: 4000 },
    });
    const redesigned = await design("dev", here);
    expect(redesigned.plan.app.port).toBe(3000);
    expect(redesigned.said).toContain("Components (copied from prod's plan): PostgreSQL 17 (db).");

    // Provision's preflight compares it with prod's plan.
    const changed = DeployPlanSchema.parse({
      ...redesigned.plan,
      app: { ...redesigned.plan.app, port: 4000 },
    });
    const stop = await failure(requireSharedParts(environmentPaths(paths, "dev"), changed));
    expect(stop.message).toBe(
      "The dev environment runs prod's image, and its plan differs from prod's in what every environment shares: app.port. Nothing was changed.",
    );
  });

  it("in the branches setup, takes each environment's shared parts from its own design and compares nothing", async () => {
    // staging follows its own branch, and prod (on main) runs a cache on another port.
    const { world, design } = await designable({
      prod: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: { deploySource: { from: "main" } },
          app: { ...plan.app, port: 9999 },
          services: WITH_CACHE,
        }),
      staging: (plan) =>
        DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, branch: "staging" } }),
    });
    const staging = await design("staging");
    expect(names(staging.plan)).toEqual(["db"]);
    expect(staging.plan.app.port).toBe(3000);
    expect(staging.plan.cicd.branch).toBe("staging");

    // Provision's preflight compares neither with the other.
    await requireSharedParts(environmentPaths(world.deps.paths, "staging"), staging.plan);
    await requireSharedParts(
      world.deps.paths,
      await readArtifact("plan", world.deps.paths.files.plan),
    );
  });
});

describe("how a snapshot copies the shared folders is each environment's own", () => {
  type Copy = StorageVolume["snapshot"];
  const storage = (copy?: Copy) => {
    const snapshot = copy === undefined ? {} : { snapshot: copy };
    return {
      files: { dir: "data", ...snapshot },
      volumes: [{ name: "mail", dir: "mail", ...snapshot }],
    };
  };
  const withStorage = (copy?: Copy) => (plan: DeployPlan) =>
    DeployPlanSchema.parse({ ...plan, storage: storage(copy) });

  it("keeps a promoted prod's stopped against staging's live, through design, provision and promote", async () => {
    const { world, design, planOf } = await designable({
      staging: withStorage("live"),
      prod: withStorage("stopped"),
    });
    const { paths } = world.deps;
    const { plan, said } = await design("prod");
    expect(plan.storage).toEqual(storage("stopped"));
    expect(said).toContain(
      "Kept storage.files.snapshot stopped from opscrew/plan.yaml: it says how a snapshot copies data. Without it there, this environment takes live from opscrew/environments/staging/plan.yaml.",
    );
    await requireSharedParts(paths, plan);
    expect((await promoteTo(world, "prod")).digest).toMatch(/^sha256:/);

    // The folders themselves are shared: another one is a difference.
    const staging = await planOf("staging");
    const moved = { ...staging, storage: { ...staging.storage, files: { dir: "uploads" } } };
    expect(sharedPartsDiffer(moved, plan)).toEqual(["storage.files"]);

    // What declared.yaml says comes before both plans.
    await writeFile(
      paths.files.declared,
      [
        "schemaVersion: 1",
        "storage:",
        "  files: { dir: data, snapshot: none }",
        "  volumes: [{ name: mail, dir: mail, snapshot: none }]",
        "",
      ].join("\n"),
    );
    expect((await design("prod")).plan.storage).toEqual(storage("none"));
  });

  it("takes the source's when a promoted environment has none", async () => {
    const { design } = await designable({ staging: withStorage("stopped") });
    const { plan, said } = await design("prod");
    expect(plan.storage).toEqual(storage("stopped"));
    expect(said).toContain(
      "Took storage.volumes.mail.snapshot stopped from opscrew/environments/staging/plan.yaml",
    );
  });

  it("designs a prod in a Portainer promoted from a staging on a server with stopped", async () => {
    const { world, design } = await designable({ staging: withStorage("stopped") });
    const { paths } = world.deps;
    await rm(paths.files.plan);
    await writeArtifact(
      "requirements",
      paths.files.requirements,
      makeRequirements({
        provider: "portainer",
        region: undefined,
        dnsProvider: "cloudflare",
        domain: "shop.example.com",
      }),
    );
    await recordPortainerConnection(paths, {
      url: "https://portainer.example.com",
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "tunnel" },
    });
    const first = await design("prod", {
      environment: { deploySource: { from: "promote", source: "staging" }, runner: "github" },
    });
    expect(first.plan.target.provider).toBe("portainer");
    expect(first.plan.storage).toEqual(storage());
    expect(first.warnings.join("\n")).toContain(
      "Left out storage.files.snapshot stopped from opscrew/environments/staging/plan.yaml: OpsCrew can't stop the app for a copy in a Portainer.",
    );
    await requireSharedParts(paths, first.plan);

    await world.writePlan("prod", withStorage("none")(first.plan));
    const chosen = await design("prod");
    expect(chosen.plan.storage).toEqual(storage("none"));
    expect(chosen.warnings.join("\n")).not.toContain("Left out storage");
    await requireSharedParts(paths, chosen.plan);
  });

  it("keeps the own choice of a dev on this computer that runs prod's image", async () => {
    const { world, design } = await designable({
      prod: (plan) =>
        withStorage("live")({
          ...plan,
          environment: { deploySource: { from: "main" }, runner: "github" },
        }),
    });
    const { paths } = world.deps;
    const here: RunDesignOptions = { localhost: { arch: "x64", portFree: async () => true } };
    const dev = await createTestPhaseDeps({ root: paths.root, environment: "dev" });
    const added = await addEnvironment(dev, { answers: { provider: "localhost" }, design: here });
    expect(added.design.plan.storage).toEqual(storage("live"));

    await world.writePlan("dev", withStorage("stopped")(added.design.plan));
    const { plan } = await design("dev", here);
    expect(plan.storage).toEqual(storage("stopped"));
    await requireSharedParts(environmentPaths(paths, "dev"), plan);
  });
});

describe("sharedPartsDiffer", () => {
  it("does not count where a service runs: each environment places its services itself", () => {
    const plan = ownPlan();
    const placed = { ...plan, services: plan.services.map((s) => ({ ...s, server: "db" })) };
    expect(sharedPartsDiffer(placed, plan)).toEqual([]);
    const bigger = { ...placed, services: placed.services.map((s) => ({ ...s, memoryMb: 1024 })) };
    expect(sharedPartsDiffer(bigger, plan)).toEqual(["services.db (other settings)"]);
  });

  it("detects app.single differences and switches a rolling target plan to recreate (#623)", () => {
    const target = ownPlan();
    expect(target.deploy.strategy).toBe("rolling");
    const source = DeployPlanSchema.parse({
      ...target,
      app: { ...target.app, single: true },
      deploy: { ...target.deploy, strategy: "recreate" },
    });
    expect(sharedPartsDiffer(source, target)).toEqual(["app.single"]);

    const merged = DeployPlanSchema.parse(withSharedParts(target, source));
    expect(merged.app.single).toBe(true);
    expect(merged.deploy.strategy).toBe("recreate");
    expect(merged.deploy.reason).toContain("app.single");
    expect(sharedPartsDiffer(source, merged)).toEqual([]);
  });

  it("shares app.streaming, which says how the image's app answers", () => {
    const target = ownPlan();
    const source = { ...target, app: { ...target.app, streaming: true as const } };
    expect(sharedPartsDiffer(source, target)).toEqual(["app.streaming"]);
    expect(withSharedParts(target, source).app.streaming).toBe(true);
    expect(withSharedParts(source, target).app.streaming).toBeUndefined();
  });

  it("designs a promoted environment from a source with app.single even when the target had rolling (#623)", async () => {
    const { world, design, planOf } = await promotionFirst({
      dev: DB_ONLY,
      staging: DB_ONLY,
      prod: DB_ONLY,
    });
    const devPlan = await planOf("dev");
    await world.writePlan(
      "dev",
      DeployPlanSchema.parse({
        ...devPlan,
        app: { ...devPlan.app, single: true },
        deploy: { ...devPlan.deploy, strategy: "recreate" },
      }),
    );
    expect((await planOf("staging")).deploy.strategy).toBe("rolling");

    const redesigned = await design("staging");
    expect(redesigned.plan.app.single).toBe(true);
    expect(redesigned.plan.deploy.strategy).toBe("recreate");
    expect(redesigned.plan.deploy.reason).toContain("app.single");
  });
});
