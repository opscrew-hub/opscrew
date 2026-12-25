import { existsSync } from "node:fs";
import type { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design/run";
import type { InterviewAnswers } from "../interview/questions";
import {
  createTestPhaseDeps,
  euCatalog,
  makeRequirements,
  nextPostgresFacts,
  ScriptedRunner,
  type TestPhaseDeps,
} from "../testing";
import {
  type AddEnvironmentOptions,
  addEnvironment,
  type EnvironmentQuestion,
  setEnvironment,
} from "./index";

const GITHUB = "https://github.com/acme/shop.git";
const GITLAB = "https://gitlab.com/acme/shop.git";
const AZURE = "https://dev.azure.com/acme/Shop/_git/web";
const BITBUCKET = "git@bitbucket.org:acme/shop.git";
const CODEBERG = "https://codeberg.org/acme/shop.git";
const LOCALHOST = { arch: "x64", portFree: async () => true };

/** Git whose `origin` is `origin`; every other command fails. */
const gitAt = (origin: string) =>
  new ScriptedRunner((_command, args) => {
    if (args.includes("--is-inside-work-tree")) {
      return { exitCode: 0, stdout: "true\n", stderr: "" };
    }
    return args.includes("get-url")
      ? { exitCode: 0, stdout: `${origin}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "" };
  });

/** A prod designed for GitHub, on Hetzner by default. */
async function prodOnGitHub(requirements: Partial<Requirements> = {}): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps({ runner: gitAt(GITHUB) });
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts({ name: "shop" }),
    summary: "A shop.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements(requirements),
  );
  await runDesign(deps, { catalog: euCatalog(), localhost: LOCALHOST });
  return deps;
}

const at = (deps: TestPhaseDeps, origin: string, environment?: string) =>
  createTestPhaseDeps({
    root: deps.paths.root,
    runner: gitAt(origin),
    ...(environment === undefined ? {} : { environment }),
  });

const add = (
  deps: TestPhaseDeps,
  answers: InterviewAnswers,
  setFlags?: string[],
  options: Partial<AddEnvironmentOptions> = {},
) =>
  addEnvironment(deps, {
    answers,
    ...options,
    design: {
      catalog: euCatalog(),
      localhost: LOCALHOST,
      ...(setFlags === undefined ? {} : { setFlags }),
    },
  });

/** The refusal of `promise`, which left neither a plan nor the environment's answers behind. */
async function refused(deps: TestPhaseDeps, promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => {
      throw new Error("It was not refused.");
    },
    (thrown: unknown) => thrown as OpsCrewError,
  );
  expect(existsSync(deps.paths.files.plan)).toBe(false);
  expect(existsSync(deps.paths.files.requirements), error.message).toBe(false);
  return error;
}

const HETZNER = { provider: "hetzner", region: "eu-central" };

describe("opscrew env add decides the Git host before it writes anything (#594)", () => {
  it.each([
    ["on GitHub", {}],
    ["on this computer", { provider: "localhost", region: undefined }],
  ] as const)(
    "with prod %s, asks for Azure DevOps' registry in a command that works",
    async (_where, requirements) => {
      const prod = await prodOnGitHub(requirements);
      const staging = await at(prod, AZURE, "staging");
      const error = await refused(staging, add(staging, HETZNER));
      expect(error.message).toContain("cicd.registryHost");
      expect(error.message).toContain("Nothing was written.");
      expect(error.hint).toContain(
        "opscrew env add staging --set cicd.registryHost=<name>.azurecr.io",
      );
      expect(error.hint).not.toContain("opscrew design");

      const { design } = await add(staging, HETZNER, ["cicd.registryHost=acmeshop.azurecr.io"]);
      expect(design.plan.cicd).toMatchObject({
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        workflowPath: ".azure-pipelines/opscrew-deploy-staging.yml",
      });
    },
  );

  it("names the shape of a registry it can't use, and takes no other setting", async () => {
    const staging = await at(await prodOnGitHub(), AZURE, "staging");
    const shape = await refused(
      staging,
      add(staging, HETZNER, ["cicd.registryHost=registry.example.com"]),
    );
    expect(shape.message).toContain("must be <name>.azurecr.io");
    expect(shape.hint).toContain("opscrew env add staging --set cicd.registryHost=");
    const other = await refused(staging, add(staging, HETZNER, ["build.phpRuntime=php-fpm"]));
    expect(other.message).toContain("build.phpRuntime");
  });

  it("says plainly that Bitbucket has no second environment", async () => {
    const staging = await at(await prodOnGitHub(), BITBUCKET, "staging");
    const error = await refused(staging, add(staging, HETZNER));
    expect(error.message).toContain("Bitbucket");
    expect(error.message).toContain("one pipeline file");
    expect(`${error.message} ${error.hint}`).not.toMatch(/interview|plan file/);
  });

  it.each([
    ["Forgejo", CODEBERG],
    ["Azure DevOps", AZURE],
    ["Bitbucket", BITBUCKET],
  ])("says plainly that %s has no previews, before it asks anything", async (name, origin) => {
    const preview = await at(await prodOnGitHub(), origin, "preview");
    const error = await refused(preview, add(preview, {}, undefined, { previews: true }));
    expect(error.message).toContain(name);
    expect(error.message).toContain("Nothing was written.");
    expect(`${error.message} ${error.hint}`).not.toMatch(/interview|plan file/);
  });

  it("refuses a runner and a tunnel Azure DevOps can't have", async () => {
    const prod = await prodOnGitHub({ dnsProvider: "cloudflare", domain: "shop.example.com" });
    const staging = await at(prod, AZURE, "staging");
    const registry = ["cicd.registryHost=acmeshop.azurecr.io"];
    const runner = await refused(staging, add(staging, { ...HETZNER, runner: "server" }, registry));
    expect(runner.hint).toContain("--runner");
    const tunnel = await refused(
      staging,
      add(
        staging,
        {
          provider: "own",
          "server.host": "203.0.113.10",
          "server.user": "root",
          "server.serve": "tunnel",
        },
        registry,
      ),
    );
    expect(tunnel.message).toContain("tunnel");
    expect(tunnel.hint).not.toContain("interview");
  });

  it("refuses encryption at rest off GitHub, naming the answer to change", async () => {
    const prod = await prodOnGitHub({ encryptData: true });
    const staging = await at(prod, CODEBERG, "staging");
    const error = await refused(staging, add(staging, HETZNER));
    expect(error.message).toContain("requires GitHub Actions");
    expect(error.hint).toContain("encryptData: false");
    expect(error.hint).toContain("opscrew env add staging");
  });

  it("refuses an environment on this computer that could only run an image from another registry", async () => {
    const dev = await at(await prodOnGitHub(), GITLAB, "dev");
    const error = await refused(dev, add(dev, { provider: "localhost", from: "prod" }));
    expect(error.message).toContain("can't run on this computer yet");
  });

  it("adds a GitLab environment only once prod is on GitLab", async () => {
    const prod = await prodOnGitHub();
    const staging = await at(prod, GITLAB, "staging");
    const error = await refused(staging, add(staging, HETZNER));
    expect(error.message).toContain(".gitlab-ci.yml");
    expect(error.hint).toContain("opscrew design --env prod --set cicd.provider=gitlab-ci");
    await runDesign(await at(prod, GITLAB), {
      catalog: euCatalog(),
      setFlags: ["cicd.provider=gitlab-ci"],
    });
    const { design } = await add(staging, HETZNER);
    expect(design.plan.cicd.workflowPath).toBe(".gitlab/opscrew-deploy-staging.yml");
  });
});

describe("an environment promoted from one on another Git host (#594)", () => {
  it("is added only once its source is on the same host, whose registry has the image", async () => {
    const prod = await prodOnGitHub();
    const staging = await at(prod, CODEBERG, "staging");
    const promoted = { ...HETZNER, from: "prod" };
    const error = await refused(staging, add(staging, promoted));
    expect(error.message).toContain("GitHub");
    expect(error.message).toContain("Forgejo");
    expect(error.hint).toContain("opscrew design --env prod --set cicd.provider=forgejo-actions");
    await runDesign(await at(prod, CODEBERG), {
      catalog: euCatalog(),
      setFlags: ["cicd.provider=forgejo-actions"],
    });
    const { design } = await add(staging, promoted);
    const plan: DeployPlan = await readArtifact("plan", staging.paths.files.plan);
    expect(plan.cicd.provider).toBe("forgejo-actions");
    expect(design.plan.environment?.deploySource).toEqual({ from: "promote", source: "prod" });
  });
});

describe("a promoted environment where the pipeline promotes nothing (#594)", () => {
  const AZURE_REGISTRY = ["cicd.registryHost=acmeshop.azurecr.io"];

  it.each([
    ["GitLab", GITLAB, ["cicd.provider=gitlab-ci"], undefined],
    ["Azure DevOps", AZURE, undefined, AZURE_REGISTRY],
  ] as const)("is refused on %s, by env add and env set", async (name, origin, move, set) => {
    const prod = await prodOnGitHub();
    if (move !== undefined) {
      await runDesign(await at(prod, origin), { catalog: euCatalog(), setFlags: [...move] });
    }
    const staging = await at(prod, origin, "staging");
    const flags = set === undefined ? undefined : [...set];
    const error = await refused(staging, add(staging, { ...HETZNER, from: "prod" }, flags));
    expect(error.message).toContain(`${name} pipeline promotes no image`);
    expect(error.message).toContain("Nothing was written.");
    expect(error.hint).toContain("opscrew env add staging");
    expect(error.hint).toContain("--from main --branch <branch>");

    await add(staging, HETZNER, flags);
    const setting = await setEnvironment(staging, { from: "prod" }).then(
      () => undefined,
      (thrown: unknown) => thrown as OpsCrewError,
    );
    expect(setting?.message).toContain(`${name} pipeline promotes no image`);
    expect(setting?.message).toContain("Nothing was changed.");
    const plan = await readArtifact("plan", staging.paths.files.plan);
    expect(plan.environment?.deploySource).toEqual({ from: "main" });
  });

  it("isn't offered in a terminal there", async () => {
    const prod = await prodOnGitHub();
    const staging = await at(prod, AZURE, "staging");
    const shown: EnvironmentQuestion[] = [];
    await addEnvironment(staging, {
      ask: async (questions) => {
        shown.push(...questions);
        return HETZNER;
      },
      design: { catalog: euCatalog(), setFlags: AZURE_REGISTRY },
    });
    const from = shown.find(({ id }) => id === "from");
    expect(from?.options?.map(({ value }) => value)).toEqual(["main"]);
  });
});
