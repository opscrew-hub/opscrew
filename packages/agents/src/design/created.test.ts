import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import {
  type Architecture,
  type CloudProvider,
  type DeployPlan,
  type Requirements,
  writeArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import {
  autoBuild,
  createTestPhaseDeps,
  makeFacts,
  makeRequirements,
  nextPostgresFacts,
} from "../testing";
import { buildCreatedServerOption, createdPlan } from "./created";
import { CREATED_SERVER_PRICE_NOTE, OWN_SERVER_OPTION_ID } from "./own";
import { optionToPlan } from "./plan";
import { previewDesignOptions } from "./run";
import { sizeFor } from "./sizing";

const NOW = new Date("2026-12-08T12:00:00.000Z");

/** The provider whose servers are set up by host plans, found through the registry. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find((provider) => setsUpByHostPlan(provider.id));
  if (found === undefined) throw new Error("The registry lists no host-plan provider.");
  return found.id as CloudProvider;
})();

const ladder = () => cloudProvider(creator).connector({ env: {} }).catalog();

/** Requirements naming the creator (option (a) in the plan): no region. */
const createdRequirements = (overrides: Partial<Requirements> = {}): Requirements => {
  const { region: _region, ...base } = makeRequirements();
  return { ...base, provider: creator, ...overrides };
};

const smallestFirst = (a: ComputeOffer, b: ComputeOffer) =>
  a.memoryGb - b.memoryGb || a.vcpus - b.vcpus || a.diskGb - b.diskGb;

const rungs = async (catalog: ComputeCatalog = ladder()) =>
  (await catalog.listOffers()).sort(smallestFirst);

/** A plan for the created server, as design writes it, with `created` from the option's design. */
const plannedWith = async (input: {
  requirements?: Requirements;
  previous?: DeployPlan;
  access?: "public" | "tunnel";
}): Promise<DeployPlan> => {
  const facts = makeFacts();
  const requirements = input.requirements ?? createdRequirements();
  const access = input.access ?? "public";
  const design = await buildCreatedServerOption({
    provider: creator,
    facts,
    requirements,
    catalog: ladder(),
    access,
    ...(input.previous === undefined ? {} : { previous: input.previous }),
  });
  const plan = optionToPlan(design.option, {
    facts,
    requirements,
    now: NOW,
    codeChanges: [],
    build: autoBuild(facts),
    access,
  });
  return createdPlan(plan, design.created);
};

describe("buildCreatedServerOption", () => {
  it("offers the smallest size on the creator's ladder that fits the sizing", async () => {
    const facts = makeFacts();
    const requirements = createdRequirements();
    const sizing = sizeFor(facts, requirements);
    const offers = await rungs();
    const fitting = offers.find(
      (offer) =>
        offer.vcpus >= sizing.vcpus &&
        offer.memoryGb >= sizing.memoryGb &&
        offer.diskGb >= sizing.diskGb,
    );
    expect(fitting).toBeDefined();
    const { option, created, warnings } = await buildCreatedServerOption({
      provider: creator,
      facts,
      requirements,
      catalog: ladder(),
      access: "public",
    });
    expect(created).toEqual({ provider: creator, serverType: fitting?.id });
    expect(option).toMatchObject({
      id: OWN_SERVER_OPTION_ID,
      recommended: true,
      fitsBudget: true,
      backups: false,
      target: {
        provider: "own",
        serverType: fitting?.id,
        vcpus: fitting?.vcpus,
        memoryGb: fitting?.memoryGb,
        diskGb: fitting?.diskGb,
        architecture: "x86",
      },
    });
    expect(warnings).toEqual([]);
  });

  it("is unpriced: no price, as it uses the user's own hardware", async () => {
    const { option } = await buildCreatedServerOption({
      provider: creator,
      facts: makeFacts(),
      requirements: createdRequirements({ budgetMonthly: { amount: 5, currency: "USD" } }),
      catalog: ladder(),
      access: "public",
    });
    expect(CREATED_SERVER_PRICE_NOTE).toBe("No price: uses your own hardware.");
    expect(option.cost.monthly).toEqual({ amount: 0, currency: "USD" });
    expect(option.cost.breakdown.every((line) => line.monthly.amount === 0)).toBe(true);
    expect(option.summary).toContain(CREATED_SERVER_PRICE_NOTE);
    expect(option.summary).not.toContain("you already pay for this server");
    expect(option.title).toContain(cloudProvider(creator).texts.design.titleSuffix.trim());
    expect(option.summary).toContain(cloudProvider(creator).texts.design.summaryNoun);
  });

  it("names the largest size and the pattern for a custom size when no size fits", async () => {
    // A large app with Postgres needs more than the largest size on the ladder.
    const facts = nextPostgresFacts();
    const requirements = createdRequirements({ expectedMonthlyUsers: ">100k" });
    const offers = await rungs();
    const largest = offers.at(-1);
    const { option, created, warnings } = await buildCreatedServerOption({
      provider: creator,
      facts,
      requirements,
      catalog: ladder(),
      access: "public",
    });
    expect(created.serverType).toBe(largest?.id);
    expect(option.target.serverType).toBe(largest?.id);
    expect(warnings).toHaveLength(1);
    const [warning] = warnings;
    expect(warning).toContain(`the largest, ${largest?.id}`);
    expect(warning).toContain("target.created.serverType");
    expect(warning).toContain(cloudProvider(creator).terraform.descriptions.serverType);
    expect(option.tradeoffs).toContain(warning);
  });

  it("keeps a size set by hand in the previous plan's target.created, also one off the ladder", async () => {
    const previous = await plannedWith({});
    const custom = "c6-m12-d100";
    const edited: DeployPlan = {
      ...previous,
      target: {
        ...previous.target,
        ...(previous.target.provider === "own"
          ? { created: { provider: creator, serverType: custom, image: "my-template" } }
          : {}),
      },
    };
    const plan = await plannedWith({ previous: edited });
    expect(plan.target).toMatchObject({
      provider: "own",
      created: { provider: creator, serverType: custom, image: "my-template" },
    });

    const largest = (await rungs()).at(-1);
    const onLadder: DeployPlan = {
      ...previous,
      target: {
        ...previous.target,
        ...(previous.target.provider === "own"
          ? { created: { provider: creator, serverType: largest?.id ?? "" } }
          : {}),
      },
    };
    const design = await buildCreatedServerOption({
      provider: creator,
      facts: makeFacts(),
      requirements: createdRequirements(),
      catalog: ladder(),
      access: "public",
      previous: onLadder,
    });
    expect(design.created.serverType).toBe(largest?.id);
    expect(design.option.target.memoryGb).toBe(largest?.memoryGb);
  });

  it("picks the size again after a newer interview", async () => {
    const previous = await plannedWith({});
    const largest = (await rungs()).at(-1);
    const edited: DeployPlan = {
      ...previous,
      updatedAt: "2026-12-01T00:00:00.000Z",
      target: {
        ...previous.target,
        ...(previous.target.provider === "own"
          ? { created: { provider: creator, serverType: largest?.id ?? "" } }
          : {}),
      },
    };
    const plan = await plannedWith({
      previous: edited,
      requirements: createdRequirements({ answeredAt: "2026-12-07T00:00:00.000Z" }),
    });
    const picked = previous.target.provider === "own" ? previous.target.created : undefined;
    expect(plan.target).toMatchObject({ created: { serverType: picked?.serverType } });
  });
});

describe("createdPlan", () => {
  it("gives an own target with created, amd64 and the access the record says", async () => {
    const offers = await rungs();
    const tunnel = await plannedWith({
      access: "tunnel",
      requirements: createdRequirements({ dnsProvider: "cloudflare", domain: "app.example.com" }),
    });
    expect(tunnel.target).toEqual({
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "tunnel",
      created: { provider: creator, serverType: expect.any(String) },
      edge: "caddy",
    });
    const planned = tunnel.target.provider === "own" ? tunnel.target.created?.serverType : "";
    expect(offers.map((offer) => offer.id)).toContain(planned);
    const direct = await plannedWith({ access: "public" });
    expect(direct.target).toMatchObject({ provider: "own", access: "public", arch: "amd64" });
  });
});

describe("design for requirements naming a host-plan provider", () => {
  it("prices the created server's option, served as the server's access says", async () => {
    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    const facts = makeFacts();
    const architecture: Architecture = {
      schemaVersion: 1,
      generatedAt: "2026-12-08T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts,
      summary: "A test app.",
      risks: [],
      aiEnriched: false,
    };
    await writeArtifact("architecture", deps.paths.files.architecture, architecture);
    await writeArtifact("requirements", deps.paths.files.requirements, createdRequirements());
    const preview = await previewDesignOptions(deps, { ownServer: { access: "public" } });
    const offers = (await rungs()).map((offer) => offer.id);
    expect(preview.access).toBe("public");
    expect(preview.serving).toBe("dns-only");
    expect(preview.options).toHaveLength(1);
    expect(preview.options[0]?.target.provider).toBe("own");
    expect(offers).toContain(preview.options[0]?.target.serverType);
    expect(preview.options[0]?.cost.monthly.amount).toBe(0);
    expect(deps.reporter.text()).toContain("no price: uses your own hardware");
  });
});
