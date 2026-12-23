import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { renderInfra } from "@opscrew/iac-templates";
import {
  type Architecture,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import {
  CLOUD_PROVIDERS,
  CLOUD_TARGET_PROVIDERS,
  cloudProvider,
  setsUpByHostPlan,
} from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { recordOwnServerAnswers } from "../interview";
import { answersToCreatedServer } from "../interview/own-server";
import { recordAdoptedServer, recordCreatedServer } from "../shared/server-record";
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
  const found = CLOUD_PROVIDERS.find(
    (provider) => setsUpByHostPlan(provider.id) && !provider.terraform.connectorServerAdoption,
  );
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

  it("takes a size with a mail server's memory and disk, and refuses when there is none (103)", async () => {
    const mail = (catalog: ComputeCatalog) =>
      buildCreatedServerOption({
        provider: creator,
        facts: makeFacts(),
        requirements: createdRequirements(),
        catalog,
        access: "public",
        components: {
          app: { memoryMb: 5760 },
          processes: { workers: [], cron: [] },
          services: [],
          externalServices: [],
          mailServer: true,
        },
      });
    const { option } = await mail(ladder());
    expect(option.target.memoryGb).toBeGreaterThanOrEqual(6);
    expect(option.target.diskGb).toBeGreaterThanOrEqual(40);
    expect(option.summary).toContain("running mailcow");
    const small = (await rungs()).filter((offer) => offer.memoryGb < 6);
    await expect(mail({ ...ladder(), listOffers: async () => small })).rejects.toThrow(
      /size has the 6 GB of memory and 40 GB of disk a mail server needs/,
    );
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

  /** `previous` with `serverType` as its created size, planned before the newer interview. */
  const plannedAs = (previous: DeployPlan, serverType: string, appliedAt?: string): DeployPlan => ({
    ...previous,
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...(appliedAt === undefined ? {} : { deployment: { lastApplyAt: appliedAt } }),
    target: {
      ...previous.target,
      ...(previous.target.provider === "own" ? { created: { provider: creator, serverType } } : {}),
    },
  });
  const newerInterview = () => createdRequirements({ answeredAt: "2026-12-07T00:00:00.000Z" });

  it("picks the size again after a newer interview", async () => {
    // From 1,000 users, so the size picked is above the ladder's smallest rung.
    const users = "1k-10k" as const;
    const previous = await plannedWith({
      requirements: createdRequirements({ expectedMonthlyUsers: users }),
    });
    const offers = await rungs();
    const picked = createdOf(previous)?.serverType ?? "";
    const disk = offers.find((offer) => offer.id === picked)?.diskGb ?? 0;
    // A smaller size recorded: the newer interview's grows the disk.
    const smaller = offers.find((offer) => offer.diskGb < disk);
    expect(smaller).toBeDefined();
    const plan = await plannedWith({
      previous: plannedAs(previous, smaller?.id ?? ""),
      requirements: createdRequirements({
        answeredAt: "2026-12-07T00:00:00.000Z",
        expectedMonthlyUsers: users,
      }),
    });
    expect(plan.target).toMatchObject({ created: { serverType: picked } });
  });

  it("never picks a smaller disk for a created server after a newer interview: keeps the recorded size and says so", async () => {
    const previous = await plannedWith({});
    const picked = (await rungs()).find((offer) => offer.id === createdOf(previous)?.serverType);
    const largest = (await rungs()).at(-1);
    if (picked === undefined || largest === undefined) throw new Error("no sizes");
    expect(largest.diskGb).toBeGreaterThan(picked.diskGb);
    const { serverNoun, displayName } = cloudProvider(creator);
    const custom = "c6-m12-d100";
    for (const [recorded, warning] of [
      [
        largest.id,
        `The newer interview's answers fit ${picked.id} (${picked.diskGb} GB disk), but opscrew/plan.yaml plans the ${serverNoun} as ${largest.id} with a ${largest.diskGb} GB disk, and ${displayName} can't make a ${serverNoun}'s disk smaller, so OpsCrew keeps ${largest.id}.`,
      ],
      [
        custom,
        `The newer interview's answers fit ${picked.id} (${picked.diskGb} GB disk), but opscrew/plan.yaml plans the ${serverNoun} as ${custom}, a custom size, and OpsCrew can't tell whether ${picked.id} would make its disk smaller, which ${displayName} can't do, so OpsCrew keeps ${custom}.`,
      ],
    ] as const) {
      const design = await buildCreatedServerOption({
        provider: creator,
        facts: makeFacts(),
        requirements: newerInterview(),
        catalog: ladder(),
        access: "public",
        previous: plannedAs(previous, recorded, "2026-12-02T00:00:00.000Z"),
      });
      expect(design.created.serverType).toBe(recorded);
      expect(design.warnings).toContain(warning);
    }
  });

  it("picks the size again before the first apply, with no word of the disk", async () => {
    const previous = await plannedWith({});
    const picked = createdOf(previous)?.serverType;
    const largest = (await rungs()).at(-1);
    if (largest === undefined) throw new Error("no sizes");
    const design = await buildCreatedServerOption({
      provider: creator,
      facts: makeFacts(),
      requirements: newerInterview(),
      catalog: ladder(),
      access: "public",
      previous: plannedAs(previous, largest.id),
    });
    expect(design.created.serverType).toBe(picked);
    expect(design.warnings.join(" ")).not.toContain("disk smaller");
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

/** The interview's answers for a server reached directly. */
const publicAnswers = () => ({
  host: "203.0.113.10",
  port: 22,
  user: "opscrew",
  agent: true,
  reachable: true,
  serve: "dns-only" as const,
});

/** What the interview records for a new server served directly (`created`). */
const createdPublic = () => ({
  address: "203.0.113.10/24",
  gateway: "203.0.113.1",
  agent: true,
  reachable: true,
  serve: "dns-only" as const,
});

/** What the interview records for a new server at home, served behind Cloudflare's proxy. */
const createdHome = () => ({
  address: `${LAN_IPV4}/24`,
  gateway: "192.168.1.1",
  agent: true,
  home: {},
  serve: "proxy" as const,
});

/** Requirements for a server the user already owns. */
const ownRequirements = (): Requirements => ({ ...createdRequirements(), provider: "own" });

/** The user's own server as inspection reads it. */
const SERVER = {
  arch: "amd64",
  vcpus: 4,
  memoryGb: 8,
  diskFreeGb: 120,
  os: "Ubuntu 24.04",
} as const;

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
    await recordCreatedServer(deps.paths, createdHome());
    // Once provision created it, it is the user's own server at home, whose network design reads.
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

  it("designs a created server at home before the VM exists, leaving its network to provision", async () => {
    const deps = await setup(
      createdRequirements({ dnsProvider: "cloudflare", domain: "shop.example.com" }),
    );
    await recordCreatedServer(deps.paths, createdHome());
    const result = await runDesign(deps, { ownServer: {} });
    expect(result.plan.target).toMatchObject({
      provider: "own",
      arch: "amd64",
      access: "public",
      home: { ipv4: true },
      created: { provider: creator },
    });
    expect(DeployPlanSchema.safeParse(result.plan).success).toBe(true);
    expect(deps.reporter.text()).toContain("`opscrew provision` reads your home's network on it");

    // A plan's `target.home.ipv4: false` is the user's and is kept.
    const written = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...written,
      target: { ...written.target, home: { ipv4: false } },
    } as DeployPlan);
    const again2 = await runDesign(await again(deps), { ownServer: {} });
    expect(again2.plan.target).toMatchObject({
      home: { ipv4: false },
      created: { provider: creator },
    });
  });

  it("designs from what the interview records, with no login of a server the user owns", async () => {
    const deps = await setup(
      createdRequirements({ dnsProvider: "cloudflare", domain: "shop.example.com" }),
    );
    const answers = {
      values: {
        address: "203.0.113.10/24",
        gateway: "203.0.113.1",
        home: "no",
        key: "agent",
        reachable: "yes",
        serve: "dns-only",
      },
      unknown: [],
    };
    await recordCreatedServer(deps.paths, answersToCreatedServer(answers, { provider: creator }));
    const result = await runDesign(deps);
    expect(result.plan.target).toMatchObject({
      provider: "own",
      access: "public",
      created: { provider: creator },
    });
    expect(result.plan.target).not.toHaveProperty("home");
    expect(result.plan.dns.proxied).toBe(false);
  });

  it("says to describe the new server in the interview when nothing about it is recorded", async () => {
    const deps = await setup();
    const error = await runDesign(deps).catch((thrown: unknown) => thrown);
    const { displayName, serverNoun } = cloudProvider(creator);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `opscrew/requirements.yaml says OpsCrew creates a new ${serverNoun} for the app on ${displayName}, but this computer has no answers about it yet.`,
      hint: `Run \`opscrew interview\` and describe the new ${serverNoun}: how the internet reaches it, its address and the SSH key OpsCrew logs in with. Then run \`opscrew design\` again.`,
    });
    expect((error as Error).message).not.toMatch(/a server you already have/);
  });
});

describe("switching to or from a created server", () => {
  /** A design on `requirements`, then the plan marked as applied, as a provision leaves it. */
  async function deployed(
    requirements: Requirements,
    design: Parameters<typeof runDesign>[1],
  ): Promise<TestPhaseDeps> {
    const deps = await setup(requirements);
    await recordOwnServerAnswers(deps.paths, publicAnswers());
    await recordCreatedServer(deps.paths, createdPublic());
    const { plan } = await runDesign(deps, design);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      deployment: { lastApplyAt: "2026-12-08T13:00:00.000Z" },
    });
    return deps;
  }

  const switching = async (deps: TestPhaseDeps, requirements: Requirements) => {
    await writeArtifact("requirements", deps.paths.files.requirements, requirements);
    return runDesign(await again(deps), { ownServer: { facts: SERVER } }).catch(
      (thrown: unknown) => thrown,
    );
  };

  it("stops a deployed app on the user's own server from moving to a created server", async () => {
    const deps = await deployed(ownRequirements(), { ownServer: { facts: SERVER } });
    const error = await switching(deps, createdRequirements());
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        new RegExp(
          `deployed on your own server, but opscrew/requirements\\.yaml now asks for ${cloudProvider(creator).displayName}`,
        ),
      ),
      hint: expect.stringMatching(/cannot move an app to or from a server you already own/),
    });
  });

  it("stops a deployed created server from moving to the user's own server", async () => {
    const deps = await deployed(createdRequirements(), { ownServer: { access: "public" } });
    const error = await switching(deps, ownRequirements());
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        new RegExp(
          `deployed on ${cloudProvider(creator).displayName}, but opscrew/requirements\\.yaml now asks for your own server`,
        ),
      ),
      hint: expect.stringMatching(/cannot move an app to or from/),
    });
  });

  it("stops a deployed created server from moving to another provider, never offering retarget", async () => {
    const deps = await deployed(createdRequirements(), { ownServer: { access: "public" } });
    const cloud = CLOUD_TARGET_PROVIDERS[0];
    if (cloud === undefined) throw new Error("no cloud target provider");
    const error = await switching(deps, makeRequirements({ provider: cloud.id as CloudProvider }));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        new RegExp(
          `deployed on ${cloudProvider(creator).displayName}, but opscrew/requirements\\.yaml now asks for ${cloud.displayName}`,
        ),
      ),
      hint: expect.stringMatching(
        new RegExp(`cannot move an app to or from ${cloudProvider(creator).displayName}`),
      ),
    });
    expect((error as { hint: string }).hint).not.toMatch(/retarget/);
  });
});

describe("a server the user orders, which OpsCrew adopts (ADR 0029, D14)", () => {
  const adopter = (() => {
    const found = CLOUD_PROVIDERS.find(({ terraform }) => terraform.connectorServerAdoption);
    if (found === undefined) throw new Error("The registry lists no provider that adopts servers.");
    return found.id as CloudProvider;
  })();
  const definition = cloudProvider(adopter);
  const catalog = () => definition.connector({ env: {} }).catalog();
  /** The interview's requirements: the region where most users are, which picks the location. */
  const adoptedRequirements = (overrides: Partial<Requirements> = {}): Requirements => ({
    ...makeRequirements(),
    provider: adopter,
    region: "eu-central",
    ...overrides,
  });
  const location = definition.regions.locations["eu-central"]?.[0];

  it("offers the smallest size at the region's location, priced as the provider bills it", async () => {
    const facts = makeFacts();
    const requirements = adoptedRequirements();
    const sizing = sizeFor(facts, requirements);
    const fitting = (await catalog().listOffers(location))
      .sort(smallestFirst)
      .find(
        (offer) =>
          offer.vcpus >= sizing.vcpus &&
          offer.memoryGb >= sizing.memoryGb &&
          offer.diskGb >= sizing.diskGb,
      );
    expect(fitting).toBeDefined();
    const design = await buildCreatedServerOption({
      provider: adopter,
      facts,
      requirements,
      catalog: catalog(),
      access: "public",
    });
    expect(design.created).toEqual({ provider: adopter, serverType: fitting?.id, location });
    expect(design.option.title).toBe(
      `A ${definition.serverNoun} you order${definition.texts.design.titleSuffix}`,
    );
    expect(design.option.cost).toMatchObject({
      monthly: { amount: 9.18, currency: "EUR" },
      source: fitting?.source,
      breakdown: [
        { provider: adopter, monthly: fitting?.monthly, billing: "monthly" },
        // The address is billed beside the plan, once for the server.
        {
          item: "Primary IPv4 address",
          provider: adopter,
          monthly: { amount: 0.5, currency: "EUR" },
          billing: "monthly",
        },
      ],
    });
    expect(design.option.cost.breakdown).toHaveLength(2);
    expect(design.priceNote).toContain(
      "€9.18 a month with its public IPv4 address (€8.68 + €0.50), excl. VAT.",
    );
    expect(design.priceNote).toContain(`You order the ${definition.serverNoun} in`);
    expect(design.option.summary).toContain(design.priceNote);
    expect(design.option.summary).not.toContain(CREATED_SERVER_PRICE_NOTE);
    expect(design.priceNote).not.toContain("setup fee");
  });

  it("says an offer's one-time setup fee beside the monthly price, never counted in it", async () => {
    const base = catalog();
    const withFee: ComputeCatalog = {
      provider: adopter,
      listOffers: async (at) =>
        (await base.listOffers(at)).map((offer) => ({
          ...offer,
          setupFee: { amount: 4.2, currency: "EUR" },
        })),
      extras: (at) => base.extras(at),
    };
    const design = await buildCreatedServerOption({
      provider: adopter,
      facts: makeFacts(),
      requirements: adoptedRequirements(),
      catalog: withFee,
      access: "public",
    });
    expect(design.option.cost.monthly).toEqual({ amount: 9.18, currency: "EUR" });
    expect(design.priceNote).toMatch(
      /\. Plus a one-time setup fee of .+ when the server is created, not part of the monthly price\.$/,
    );
  });

  it("stops when the requirements say no region to order the server in", async () => {
    const { region: _region, ...noRegion } = adoptedRequirements();
    await expect(
      buildCreatedServerOption({
        provider: adopter,
        facts: makeFacts(),
        requirements: noRegion,
        catalog: catalog(),
        access: "public",
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("can't tell where to order"),
    });
  });

  it("writes a plan whose target.created holds the size and its location, from the interview's answers", async () => {
    const deps = await setup(adoptedRequirements());
    const unknown = await runDesign(deps).catch((thrown: unknown) => thrown);
    expect(unknown).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`the ${definition.serverNoun} you ordered`),
      hint: expect.stringContaining("the SSH key of its root login"),
    });
    await recordAdoptedServer(deps.paths, { serverId: "123456", agent: true, serve: "dns-only" });
    const result = await runDesign(await again(deps));
    expect(result.plan.target).toMatchObject({
      provider: "own",
      arch: "amd64",
      access: "public",
      created: { provider: adopter, location },
    });
    expect(DeployPlanSchema.safeParse(result.plan).success).toBe(true);
    const text = JSON.stringify(await readArtifact("plan", deps.paths.files.plan));
    expect(text).not.toContain("123456");
  });
});

describe("a host-plan server ordered in a declared provider location (ovhcloudvps, Finding 6)", () => {
  it("picks vps-2027-model1 in DE at EUR 4.49/mo from the static catalogue and shows its price and location", async () => {
    const definition = cloudProvider("ovhcloudvps");
    const catalog = definition.connector({ env: {} }).catalog();
    const requirements: Requirements = {
      ...makeRequirements(),
      provider: "ovhcloudvps",
      region: "eu-central",
    };
    const design = await buildCreatedServerOption({
      provider: "ovhcloudvps",
      facts: makeFacts(),
      requirements,
      catalog,
      access: "public",
    });
    expect(design.created).toEqual({
      provider: "ovhcloudvps",
      location: "DE",
      serverType: "vps-2027-model1",
    });
    expect(design.option.cost).toMatchObject({
      monthly: { amount: 4.49, currency: "EUR" },
      source: "static",
      breakdown: [
        { provider: "ovhcloudvps", monthly: { amount: 4.49, currency: "EUR" }, billing: "monthly" },
      ],
    });
    expect(design.option.summary).toContain("4.49");
    expect(design.option.summary).toContain("Limburg");
    expect(design.option.summary).not.toContain(CREATED_SERVER_PRICE_NOTE);
  });
});

/** `opscrew/declared.yaml` for a native game, with `diskGb` when given. */
const declaredGame = (diskGb?: number) =>
  [
    "schemaVersion: 1",
    "game:",
    "  runtime: linuxgsm",
    "  linuxgsm:",
    "    serverScript: vhserver",
    ...(diskGb === undefined ? [] : [`    diskGb: ${diskGb}`]),
    "",
  ].join("\n");

/** Design for the created server of a project whose native game declares `diskGb`. */
async function gameDesign(diskGb?: number): Promise<DeployPlan> {
  const deps = await setup();
  await mkdir(dirname(deps.paths.files.declared), { recursive: true });
  await writeFile(deps.paths.files.declared, declaredGame(diskGb), "utf8");
  return (await runDesign(deps, { ownServer: { access: "public" } })).plan;
}

/** The `terraform.tfvars.json` the infrastructure root renders for `plan`. */
function gameTfvars(plan: DeployPlan): string {
  const files = renderInfra(plan, {
    opscrewVersion: "0.1.0",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAA test",
    cloudflare: { zoneId: "0123456789abcdef0123456789abcdef" },
  });
  const found = files.find((file) => file.path.endsWith("terraform.tfvars.json"));
  if (found === undefined) throw new Error("no terraform.tfvars.json rendered");
  return found.content;
}

/** The disk of the creator's size `plan` chose. */
const createdDisk = async (plan: DeployPlan) =>
  (await rungs()).find((offer) => offer.id === createdOf(plan)?.serverType)?.diskGb;

describe("a native game's diskGb on the server a host plan sets up (094 T9411, FR-9434)", () => {
  it("sizes the created server with the extra disk, as the cloud sizes are", async () => {
    const facts = makeFacts();
    const requirements = createdRequirements();
    const offers = await rungs();
    const fitting = (extraDiskGb: number) => {
      const sizing = sizeFor(
        facts,
        requirements,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        extraDiskGb,
      );
      return offers.find(
        (offer) =>
          offer.vcpus >= sizing.vcpus &&
          offer.memoryGb >= sizing.memoryGb &&
          offer.diskGb >= sizing.diskGb,
      )?.id;
    };
    expect(fitting(100)).toBeDefined();
    expect(fitting(100)).not.toBe(fitting(0));
    const option = (extra: { extraDiskGb?: number }) =>
      buildCreatedServerOption({
        provider: creator,
        facts,
        requirements,
        catalog: ladder(),
        access: "public",
        ...extra,
      });
    expect((await option({ extraDiskGb: 100 })).created.serverType).toBe(fitting(100));
    expect((await option({})).created.serverType).toBe(fitting(0));
  });

  it("orders a size with room for the game's diskGb from opscrew/declared.yaml", async () => {
    const without = await gameDesign();
    const sized = await gameDesign(100);
    expect(sized.gameServer?.linuxgsm?.diskGb).toBe(100);
    expect(await createdDisk(sized)).toBeGreaterThanOrEqual(100);
    expect(await createdDisk(sized)).toBeGreaterThan((await createdDisk(without)) ?? 0);
  });

  it("binds the game's diskGb to the approved infrastructure plan (constitution I)", async () => {
    const without = await gameDesign();
    const sized = await gameDesign(100);
    expect(JSON.parse(gameTfvars(sized)).server_type).toBe(createdOf(sized)?.serverType);
    expect(sha256Hex(gameTfvars(sized))).not.toBe(sha256Hex(gameTfvars(without)));
  });

  it("keeps a game without diskGb (a plan from before 094) as it was, so its approval hash doesn't change", async () => {
    const deps = await setup();
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(deps.paths.files.declared, declaredGame(), "utf8");
    const { plan } = await runDesign(deps, { ownServer: { access: "public" } });
    // No new key, not even an empty one: the game's settings hold only what they held before.
    expect(plan.gameServer?.linuxgsm).toBeDefined();
    expect(Object.keys(plan.gameServer?.linuxgsm ?? {})).not.toContain("diskGb");
    const written = await readArtifact("plan", deps.paths.files.plan);
    expect(Object.keys(written.gameServer?.linuxgsm ?? {})).not.toContain("diskGb");
    // The infrastructure plan's inputs rendered from plan.yaml are the design's, byte for byte.
    expect(sha256Hex(gameTfvars(written))).toBe(sha256Hex(gameTfvars(plan)));
    expect(JSON.parse(gameTfvars(plan)).server_type).toBe(createdOf(plan)?.serverType);
  });
});
