import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import {
  type Architecture,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { recordOwnServerAnswers } from "../interview";
import {
  autoBuild,
  createTestPhaseDeps,
  homeNetworkFacts,
  LAN_IPV4,
  makeFacts,
  makeRequirements,
  nextPostgresFacts,
  type TestPhaseDeps,
} from "../testing";
import { buildCreatedServerOption, createdPlan } from "./created";
import { CREATED_SERVER_PRICE_NOTE, OWN_SERVER_OPTION_ID } from "./own";
import { optionToPlan } from "./plan";
import { previewDesignOptions, runDesign } from "./run";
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

/** A project whose requirements name the creator, as `opscrew interview` leaves it. */
async function setup(requirements: Requirements = createdRequirements()): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-12-08T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts(),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  return deps;
}

/** Design again on the same project, as a later `opscrew design` does. */
const again = (deps: TestPhaseDeps) =>
  createTestPhaseDeps({ root: deps.paths.root, env: deps.env, clock: deps.clock });

/** The plan's `target.created`. */
const createdOf = (plan: DeployPlan) =>
  plan.target.provider === "own" ? plan.target.created : undefined;

describe("design for requirements naming a host-plan provider", () => {
  it("prices the created server's option, served as the server's access says", async () => {
    const deps = await setup();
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

  it("writes a plan whose target.created holds the chosen size, then the size and image set by hand", async () => {
    const deps = await setup();
    const first = await runDesign(deps, { ownServer: { access: "public" } });
    const offers = (await rungs()).map((offer) => offer.id);
    expect(first.plan.target).toMatchObject({ provider: "own", arch: "amd64", access: "public" });
    const chosen = createdOf(first.plan);
    expect(chosen?.provider).toBe(creator);
    expect(offers).toContain(chosen?.serverType);
    const written = await readArtifact("plan", deps.paths.files.plan);
    expect(DeployPlanSchema.safeParse(written).success).toBe(true);
    expect(createdOf(written)).toEqual(chosen);

    // The user sets a custom size and another template in plan.yaml.
    const edited = { provider: creator, serverType: "c6-m12-d100", image: "my-template" };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...written,
      target: { ...written.target, created: edited },
    } as DeployPlan);
    const second = await runDesign(await again(deps), { ownServer: { access: "public" } });
    expect(createdOf(second.plan)).toEqual(edited);
    const rewritten = await readArtifact("plan", deps.paths.files.plan);
    expect(DeployPlanSchema.safeParse(rewritten).success).toBe(true);
    expect(createdOf(rewritten)).toEqual(edited);
  });

  it("designs again after the created server was provisioned", async () => {
    const deps = await setup();
    const first = await runDesign(deps, { ownServer: { access: "public" } });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      deployment: { lastApplyAt: "2026-12-08T13:00:00.000Z" },
    });
    const second = await runDesign(await again(deps), { ownServer: { access: "public" } });
    expect(createdOf(second.plan)).toEqual(createdOf(first.plan));
  });

  it("stops before writing a plan when a tunnel has no domain on Cloudflare", async () => {
    const deps = await setup();
    const error = await runDesign(deps, { ownServer: { access: "tunnel" } }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/Cloudflare Tunnel, which needs a domain on your Cloudflare/),
    });
    await expect(readArtifact("plan", deps.paths.files.plan)).rejects.toThrow();
  });

  it("serves a created server at home as a server at home", async () => {
    const deps = await setup(
      createdRequirements({ dnsProvider: "cloudflare", domain: "shop.example.com" }),
    );
    await recordOwnServerAnswers(deps.paths, {
      host: LAN_IPV4,
      port: 22,
      user: "opscrew",
      agent: true,
      home: {},
      serve: "proxy",
    });
    const result = await runDesign(deps, { ownServer: { homeNetwork: homeNetworkFacts() } });
    expect(result.plan.target).toMatchObject({
      provider: "own",
      arch: "amd64",
      access: "public",
      home: { ipv4: true },
      created: { provider: creator },
    });
    expect(result.plan.dns.proxied).toBe(true);
  });
});
