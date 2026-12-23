// Feature 098: the design option a plan records, reused by a run that can ask nobody.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputeCatalog } from "@opscrew/contracts";
import { registerBundledManagedProvider } from "@opscrew/core";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { loadAwsPlugin } from "../aws/loader";
import { loadAzurePlugin } from "../azure/loader";
import { loadGcpPlugin } from "../gcp/loader";
import type { OwnServerFacts } from "../providers";
import { recordPortainerConnection } from "../shared";
import {
  createTestPhaseDeps,
  euCatalog,
  MemoryCatalog,
  makeFacts,
  makeRequirements,
  staticSpaFacts,
  type TestPhaseDeps,
} from "../testing";
import { type DesignResult, previewDesignOptions, type RunDesignOptions, runDesign } from "./run";

const RECOMMENDED = "hetzner-single-cx13-fsn1";
const OTHER = "hetzner-single-cx33-nbg1";

async function setup(
  requirements: Requirements = makeRequirements(),
  facts: ProjectFacts = staticSpaFacts(),
): Promise<TestPhaseDeps> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-recorded-"));
  const deps = await createTestPhaseDeps({
    root,
    env: { OPSCREW_HOME: join(root, ".home-opscrew") },
  });
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  return deps;
}

/** Requirements for a target that has no region. */
const elsewhere = (provider: Requirements["provider"], more: Partial<Requirements> = {}) => {
  const { region: _region, ...base } = makeRequirements();
  return { ...base, provider, ...more };
};

const planText = (deps: TestPhaseDeps) => readFile(deps.paths.files.plan, "utf8");
const savedPlan = (deps: TestPhaseDeps) => readArtifact("plan", deps.paths.files.plan);

async function edit(deps: TestPhaseDeps, change: (plan: DeployPlan) => DeployPlan): Promise<void> {
  await writeArtifact("plan", deps.paths.files.plan, change(await savedPlan(deps)));
}

/** A design with no terminal, as `opscrew design` runs it. */
const unattended = (deps: TestPhaseDeps, options: RunDesignOptions = { catalog: euCatalog() }) =>
  runDesign(deps, { ...options, reuseRecorded: true });

/** Designs without a terminal and expects it to stop with the plan's bytes as they were. */
async function expectStop(
  deps: TestPhaseDeps,
  options?: RunDesignOptions,
): Promise<{ message: string; hint: string }> {
  const before = await planText(deps);
  const error = await unattended(deps, options).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
  expect(await planText(deps)).toBe(before);
  return error as { message: string; hint: string };
}

/** Expects a second, unattended design to keep the option `first` recorded. */
async function expectKept(
  deps: TestPhaseDeps,
  first: DesignResult,
  options: RunDesignOptions,
): Promise<void> {
  expect((await savedPlan(deps)).designOption).toBe(first.chosen.id);
  const second = await unattended(deps, options);
  expect(second.keptRecorded).toBe(true);
  expect(second.chosen.id).toBe(first.chosen.id);
  expect((await savedPlan(deps)).designOption).toBe(first.chosen.id);
}

describe("the recorded design option on a cloud server", () => {
  it("records the recommendation, the picked option and --option", async () => {
    const deps = await setup();
    const first = await unattended(deps);
    expect(first).toMatchObject({ keptRecorded: false, chosen: { id: RECOMMENDED } });
    expect((await savedPlan(deps)).designOption).toBe(RECOMMENDED);

    await runDesign(deps, { catalog: euCatalog(), choose: async () => OTHER });
    expect((await savedPlan(deps)).designOption).toBe(OTHER);

    const explicit = await unattended(deps, { catalog: euCatalog(), optionId: RECOMMENDED });
    expect(explicit.keptRecorded).toBe(false);
    expect((await savedPlan(deps)).designOption).toBe(RECOMMENDED);
  });

  it("keeps an option that is not the recommended one, and the plan's bytes", async () => {
    const deps = await setup();
    const first = await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    const before = await planText(deps);
    await expectKept(deps, first, { catalog: euCatalog() });
    expect(await planText(deps)).toBe(before);
    expect((await savedPlan(deps)).target).toMatchObject({ serverType: "cx33", location: "nbg1" });
  });

  it("uses the recommendation for a plan that records none", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    await edit(deps, ({ designOption: _none, ...plan }) => plan);
    const result = await unattended(deps);
    expect(result).toMatchObject({ keptRecorded: false, chosen: { id: RECOMMENDED } });
  });

  it("uses the recommendation for a caller that doesn't ask for the recorded one", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result).toMatchObject({ keptRecorded: false, chosen: { id: RECOMMENDED } });
  });

  it("stops when the recorded option is no longer on offer", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    const offers = (await euCatalog().listOffers()).filter((offer) => offer.id !== "cx33");
    const catalog: ComputeCatalog = new MemoryCatalog(offers);
    const { message, hint } = await expectStop(deps, { catalog });
    expect(message).toContain(`"${OTHER}", is not on offer now`);
    expect(hint).toContain("`opscrew design --option <id>`");
    expect(hint).toContain(RECOMMENDED);
    expect(hint).not.toContain(OTHER);
  });

  it.each([
    ["resized", { serverType: "cx43" }, "cx43 in nbg1"],
    ["moved to another location", { location: "fsn1" }, "cx33 in fsn1"],
  ])("stops when the plan was %s since", async (_what, change, now) => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    await edit(deps, (plan) => ({ ...plan, target: { ...plan.target, ...change } }) as DeployPlan);
    const { message, hint } = await expectStop(deps);
    expect(message).toContain(`after the design option "${OTHER}" was chosen (it is ${now} now)`);
    expect(hint).toContain(`${RECOMMENDED}, ${OTHER}`);
    // An explicit choice goes on.
    const chosen = await unattended(deps, { catalog: euCatalog(), optionId: OTHER });
    expect(chosen.plan.target).toMatchObject({ serverType: "cx33", location: "nbg1" });
  });

  it("stops when the plan was retargeted to another provider since", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog(), optionId: OTHER });
    await edit(
      deps,
      (plan) =>
        ({
          ...plan,
          target: {
            ...plan.target,
            provider: "digitalocean",
            location: "fra1",
            serverType: "s-1vcpu-2gb",
            image: "ubuntu-24-04-x64",
          },
        }) as DeployPlan,
    );
    await writeArtifact(
      "requirements",
      deps.paths.files.requirements,
      makeRequirements({ provider: "digitalocean" }),
    );
    const { message } = await expectStop(deps, {});
    expect(message).toContain("is not on offer now");
  });

  it("names the environment in the command to run", async () => {
    const prod = await setup();
    await runDesign(prod, { catalog: euCatalog() });
    const staging = await createTestPhaseDeps({
      root: prod.paths.root,
      env: prod.env,
      environment: "staging",
    });
    await runDesign(staging, {
      catalog: euCatalog(),
      optionId: OTHER,
      environment: { deploySource: { from: "main" }, runner: "github" },
    });
    await edit(
      staging,
      (plan) => ({ ...plan, target: { ...plan.target, serverType: "cx43" } }) as DeployPlan,
    );
    expect((await expectStop(staging)).hint).toContain(
      "`opscrew design --env staging --option <id>`",
    );
    expect((await savedPlan(prod)).designOption).toBe(RECOMMENDED);
  });

  it("tells the picker and the preview the current option while the plan is on it", async () => {
    const deps = await setup();
    const seen: (string | undefined)[] = [];
    const choose: RunDesignOptions["choose"] = async (_options, currentId) => {
      seen.push(currentId);
      return OTHER;
    };
    const currentId = async () =>
      (await previewDesignOptions(deps, { catalog: euCatalog() })).currentId;
    expect(await currentId()).toBeUndefined();
    await runDesign(deps, { catalog: euCatalog(), choose });
    expect(await currentId()).toBe(OTHER);
    await runDesign(deps, { catalog: euCatalog(), choose });
    await edit(
      deps,
      (plan) => ({ ...plan, target: { ...plan.target, serverType: "cx43" } }) as DeployPlan,
    );
    expect(await currentId()).toBeUndefined();
    await runDesign(deps, { catalog: euCatalog(), choose });
    expect(seen).toEqual([undefined, OTHER, undefined]);
  });
});

describe("the recorded design option on the other targets", () => {
  it("keeps a server the user owns", async () => {
    const facts: OwnServerFacts = {
      arch: "amd64",
      vcpus: 4,
      memoryGb: 8,
      diskFreeGb: 120,
      os: "Ubuntu 24.04",
    };
    const deps = await setup(elsewhere("own"));
    const options = { ownServer: { facts, access: "public" as const } };
    await expectKept(deps, await unattended(deps, options), options);
  });

  it("keeps a Portainer", async () => {
    const deps = await setup(
      elsewhere("portainer", { dnsProvider: "cloudflare", domain: "app.example.com" }),
    );
    await recordPortainerConnection(deps.paths, {
      url: "https://nas.example.com:9443",
      environmentId: 3,
      environmentName: "local",
      arch: "arm64",
      redeploy: "updater",
      web: { mode: "tunnel" },
    });
    await expectKept(deps, await unattended(deps, {}), {});
  });

  it("keeps this computer", async () => {
    const deps = await setup(elsewhere("localhost"));
    const options = { localhost: { arch: "x64", portFree: async () => true } };
    await expectKept(deps, await unattended(deps, options), options);
  });

  it("keeps a server OpsCrew creates and sets up as the user's own, and stops once it is at another provider", async () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) throw new Error("The registry lists no host-plan provider.");
    const deps = await setup(
      elsewhere(creator.id as Requirements["provider"], {
        answeredAt: "2026-10-11T10:00:00.000Z",
      }),
      makeFacts(),
    );
    const options = { ownServer: { access: "public" as const } };
    await expectKept(deps, await unattended(deps, options), options);

    // Another provider's server has the same option id: only the plan's own provider tells.
    const other = CLOUD_PROVIDERS.find(({ id }) => setsUpByHostPlan(id) && id !== creator.id);
    if (other === undefined) throw new Error("The registry lists one host-plan provider only.");
    await edit(deps, (plan) => {
      const created = plan.target.provider === "own" ? plan.target.created : undefined;
      return {
        ...plan,
        target: { ...plan.target, created: { ...created, provider: other.id } },
      } as DeployPlan;
    });
    expect((await expectStop(deps, options)).message).toContain("target changed after");
  });

  it.each([
    ["aws", loadAwsPlugin],
    ["azure", loadAzurePlugin],
    ["gcp", loadGcpPlugin],
  ] as const)(
    "keeps %s's option, and stops once the plan's region changed",
    async (provider, load) => {
      const { region: _region, ...base } = makeRequirements();
      const deps = await setup({ ...base, provider, region: "us-east" }, makeFacts());
      registerBundledManagedProvider(await load(deps, { allowWorkspaceFallback: true }));
      const recommended = (await unattended(deps, {})).chosen.id;
      const other = ["lean", "balanced", "production-ha"]
        .map((preset) => `${provider}-${preset}`)
        .find((id) => id !== recommended) as string;
      // A short name is recorded as the option's whole id.
      const first = await runDesign(deps, { optionId: other.replace(`${provider}-`, "") });
      expect(first.chosen.id).toBe(other);
      await expectKept(deps, first, {});

      await edit(deps, (plan) => ({ ...plan, designOption: `${provider}-gone` }));
      expect((await expectStop(deps, {})).hint).toContain(other);

      const moved = { aws: "eu-west-1", azure: "westeurope", gcp: "europe-west1" }[provider];
      await edit(
        deps,
        (plan) =>
          ({
            ...plan,
            designOption: other,
            target: { ...plan.target, region: moved },
          }) as DeployPlan,
      );
      expect((await expectStop(deps, {})).message).toContain(`in ${moved} now`);
    },
  );
});
