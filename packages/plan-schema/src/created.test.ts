// Feature 074: an own target's server that OpsCrew creates, `target.created` (T7402, ADR 0029 D15).
import { readFile } from "node:fs/promises";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CLOUD_TARGET_PROVIDER_IDS,
  CloudProviderSchema,
  checkRequirements,
  checkServerSetup,
  DeployPlanSchema,
  hostPlanProviderIds,
  OwnTargetSchema,
  parseArtifact,
  RequirementsSchema,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

/** Two providers whose servers are set up by their first boot, in the generated list. */
const [FIRST_BOOT = "", HOST_PLAN = ""] = CLOUD_TARGET_PROVIDER_IDS;

/** The generated declarations, with {@link HOST_PLAN}'s servers set up by host plans. */
const DECLARATIONS = CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
  declared.id === HOST_PLAN ? { ...declared, serverSetup: "host-plan" as const } : declared,
);

const created = (overrides: Record<string, unknown> = {}) => ({
  provider: HOST_PLAN,
  serverType: "c2-m4-d40",
  ...overrides,
});

const ownTarget = (overrides: Record<string, unknown> = {}) => ({
  provider: "own",
  mode: "vps-compose",
  arch: "amd64",
  access: "public",
  created: created(),
  edge: "caddy",
  ...overrides,
});

const cloudTarget = (provider: string) => ({
  provider,
  mode: "vps-compose",
  location: "somewhere",
  serverType: "c2-m4-d40",
  backups: false,
  edge: "caddy",
});

/** The fixture's plan, with `overrides`, unparsed. */
async function planWith(overrides: Record<string, unknown>) {
  const plan = parseArtifact(
    "plan",
    await readFile(new URL("plan.yaml", FIXTURES), "utf8"),
    "fixture",
  );
  return { ...plan, ...overrides };
}

type Found = { path: string; message: string };
const found = (
  issues: readonly { path: readonly PropertyKey[]; message: string }[] | undefined,
): Found[] =>
  (issues ?? []).map((issue) => ({ path: issue.path.join("."), message: issue.message }));

/** The issues the plan's refinement helper raises for `plan`, read against {@link DECLARATIONS}. */
function serverSetupIssues(plan: unknown): Found[] {
  const schema = z
    .custom<Parameters<typeof checkServerSetup>[0]>()
    .superRefine((fields, ctx) => checkServerSetup(fields, ctx, DECLARATIONS));
  return found(schema.safeParse(plan).error?.issues);
}

/** A move from `from` in progress, as `checkServerSetup` reads it. */
const move = (from: unknown) => ({ from: { target: from } });

/** What a move's old side says when it is a server OpsCrew created on {@link HOST_PLAN}. */
const OLD_SIDE = `a move from a server OpsCrew created on "${HOST_PLAN}" isn't supported, and OpsCrew never starts such a move, so this plan was edited by hand; remove retarget from opscrew/plan.yaml (or restore the file with git) and run the command again`;

describe("target.created", () => {
  it("is a strict { provider, serverType, image?, location? } on the own target, and optional", () => {
    expect(OwnTargetSchema.parse(ownTarget()).created).toEqual(created());
    const imaged = created({ image: "my-template" });
    expect(OwnTargetSchema.parse(ownTarget({ created: imaged })).created).toEqual(imaged);
    // A server ordered in the provider's portal records where it was ordered (ADR 0029, D14).
    const placed = created({ location: "NUE" });
    expect(OwnTargetSchema.parse(ownTarget({ created: placed })).created).toEqual(placed);
    const { created: _created, ...plain } = ownTarget();
    expect(OwnTargetSchema.parse(plain)).not.toHaveProperty("created");
    for (const bad of [
      created({ location: "" }),
      created({ region: "eu-central" }),
      created({ serverType: "" }),
      created({ image: "" }),
      { provider: HOST_PLAN },
      created({ provider: "own" }),
      created({ provider: "nosuchcloud" }),
    ]) {
      expect(
        OwnTargetSchema.safeParse(ownTarget({ created: bad })).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  it("can't go with target.shares, saying what to change", () => {
    const result = OwnTargetSchema.safeParse(
      ownTarget({ shares: { app: "first-app", provider: FIRST_BOOT } }),
    );
    expect(found(result.error?.issues)).toEqual([
      {
        path: "created",
        message:
          "can't go with target.shares: OpsCrew creates this server for this app alone; remove target.created to share the other app's server, or target.shares",
      },
    ]);
  });

  it('needs arch "amd64", saying what to change', () => {
    const result = OwnTargetSchema.safeParse(ownTarget({ arch: "arm64" }));
    expect(found(result.error?.issues)).toEqual([
      {
        path: "arch",
        message:
          'must be "amd64" with target.created: OpsCrew creates amd64 servers only; set target.arch to "amd64"',
      },
    ]);
  });

  it("names a provider whose servers are set up by host plans", async () => {
    expect(serverSetupIssues({ target: ownTarget() })).toEqual([]);
    expect(
      serverSetupIssues({ target: ownTarget({ created: created({ provider: FIRST_BOOT }) }) }),
    ).toEqual([
      {
        path: "target.created.provider",
        message: `is "${FIRST_BOOT}", whose servers OpsCrew sets up as a cloud target: set target.provider to "${FIRST_BOOT}" with its location and size, and remove target.created`,
      },
    ]);
    // The plan itself reads the generated list, where that provider is a cloud target's too.
    const plan = await planWith({
      target: ownTarget({ created: created({ provider: FIRST_BOOT }) }),
    });
    expect(found(DeployPlanSchema.safeParse(plan).error?.issues)).toContainEqual({
      path: "target.created.provider",
      message: expect.stringContaining(`is "${FIRST_BOOT}", whose servers OpsCrew sets up`),
    });
  });

  it("is where a provider set up by host plans goes: never a cloud target", () => {
    const pointer = `can't be "${HOST_PLAN}" here: a server OpsCrew creates there is set up as your own server; use target.provider "own" with target.created.provider "${HOST_PLAN}"`;
    expect(serverSetupIssues({ target: cloudTarget(HOST_PLAN) })).toEqual([
      { path: "target.provider", message: pointer },
    ]);
    expect(serverSetupIssues({ target: cloudTarget(FIRST_BOOT) })).toEqual([]);
  });

  it("is where a provider set up by host plans goes: never an extra server's target", () => {
    const servers = [
      { name: "data", target: cloudTarget(FIRST_BOOT) },
      { name: "box", target: { provider: "own", mode: "vps-compose", arch: "amd64" } },
      { name: "vm", target: cloudTarget(HOST_PLAN) },
    ];
    expect(serverSetupIssues({ target: ownTarget(), servers })).toEqual([
      {
        path: "servers.2.target.provider",
        message: `can't be "${HOST_PLAN}": a server OpsCrew creates there is set up as your own server, which only the app's server can be (target.created); choose another provider for server vm, or keep its services on the app's server`,
      },
    ]);
  });

  it("is where a provider set up by host plans goes: never a move's old or new side", () => {
    expect(
      serverSetupIssues({
        target: cloudTarget(FIRST_BOOT),
        retarget: move(cloudTarget(HOST_PLAN)),
      }),
    ).toEqual([{ path: "retarget.from.target.provider", message: OLD_SIDE }]);
    expect(
      serverSetupIssues({
        target: cloudTarget(HOST_PLAN),
        retarget: move(cloudTarget(FIRST_BOOT)),
      }),
    ).toEqual([
      {
        path: "target.provider",
        message: expect.stringContaining('use target.provider "own" with target.created.provider'),
      },
    ]);
    const wrongCreator = ownTarget({ created: created({ provider: FIRST_BOOT }) });
    expect(
      serverSetupIssues({ target: cloudTarget(FIRST_BOOT), retarget: move(wrongCreator) }).map(
        ({ path }) => path,
      ),
    ).toEqual(["retarget.from.target.created"]);
  });

  it("can't be either side of a move yet, saying what to do", () => {
    expect(
      serverSetupIssues({ target: ownTarget(), retarget: move(cloudTarget(FIRST_BOOT)) }),
    ).toEqual([
      {
        path: "target.created",
        message: `can't go with a move in progress: moving an app to a server OpsCrew creates on "${HOST_PLAN}" isn't supported, and OpsCrew never starts such a move, so this plan was edited by hand; remove retarget or target.created from opscrew/plan.yaml (or restore the file with git) and run the command again`,
      },
    ]);
    expect(
      serverSetupIssues({ target: cloudTarget(FIRST_BOOT), retarget: move(ownTarget()) }),
    ).toEqual([{ path: "retarget.from.target.created", message: OLD_SIDE }]);
    const { created: _shared, ...sharing } = ownTarget({
      shares: { app: "first-app", provider: HOST_PLAN },
    });
    expect(serverSetupIssues({ target: cloudTarget(FIRST_BOOT), retarget: move(sharing) })).toEqual(
      [{ path: "retarget.from.target.shares.provider", message: OLD_SIDE }],
    );
    const { created: _created, ...plainOwn } = ownTarget();
    expect(
      serverSetupIssues({ target: plainOwn, retarget: move(cloudTarget(FIRST_BOOT)) }),
    ).toEqual([]);
  });

  it("can't be shared by a second app yet, saying what to do", () => {
    const { created: _created, ...plainOwn } = ownTarget();
    const sharing = (provider: string) => ({
      ...plainOwn,
      shares: { app: "first-app", provider },
    });
    expect(serverSetupIssues({ target: sharing(HOST_PLAN) })).toEqual([
      {
        path: "target.shares.provider",
        message: `can't be "${HOST_PLAN}" yet: a second app on a server OpsCrew created on "${HOST_PLAN}" isn't supported; give this app a server of its own and remove target.shares`,
      },
    ]);
    expect(serverSetupIssues({ target: sharing(FIRST_BOOT) })).toEqual([]);
  });

  it("leaves every existing fixture as it parsed", async () => {
    for (const name of ["plan.yaml", "plan-no-web.yaml"]) {
      const text = await readFile(new URL(name, FIXTURES), "utf8");
      const plan = parseArtifact("plan", text, name);
      expect(plan.target).not.toHaveProperty("created");
      expect(serverSetupIssues(plan)).toEqual([]);
    }
  });
});

describe("requirements naming a provider whose servers are set up by host plans", () => {
  /** The issues the requirements' refinement helper raises, read against {@link DECLARATIONS}. */
  const requirementsIssues = (value: unknown) =>
    found(
      z
        .custom<Parameters<typeof checkRequirements>[0]>()
        .superRefine((fields, ctx) => checkRequirements(fields, ctx, DECLARATIONS))
        .safeParse(value).error?.issues,
    );

  it("need no region: design makes the server an own target's created one", () => {
    expect(requirementsIssues({ provider: HOST_PLAN, dnsProvider: "none" })).toEqual([]);
    // One a server is ordered at in the provider's portal (ADR 0029, D14) gives its region.
    expect(
      requirementsIssues({ provider: HOST_PLAN, region: "eu-central", dnsProvider: "none" }),
    ).toEqual([]);
    expect(requirementsIssues({ provider: FIRST_BOOT, dnsProvider: "none" })).toEqual([
      { path: "region", message: `is required when provider is "${FIRST_BOOT}"` },
    ]);
    expect(requirementsIssues({ provider: "own", dnsProvider: "other" })).toEqual([
      { path: "domain", message: 'is required when dnsProvider is "other"' },
    ]);
  });

  it("read the generated list in the schema itself", () => {
    const requirements = {
      schemaVersion: 1,
      answeredAt: "2026-12-07T10:00:00.000Z",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 10, currency: "EUR" },
      provider: FIRST_BOOT,
      uptime: "standard",
      dataCriticality: "important",
      dnsProvider: "none",
    };
    expect(found(RequirementsSchema.safeParse(requirements).error?.issues)).toEqual([
      { path: "region", message: `is required when provider is "${FIRST_BOOT}"` },
    ]);
    expect(RequirementsSchema.safeParse({ ...requirements, region: "eu-central" }).success).toBe(
      true,
    );
  });
});

describe("hostPlanProviderIds", () => {
  it("are the declarations' providers whose servers are set up by host plans", () => {
    expect([...hostPlanProviderIds(DECLARATIONS)]).toEqual(
      DECLARATIONS.filter(({ serverSetup }) => serverSetup === "host-plan").map(({ id }) => id),
    );
    expect(hostPlanProviderIds(DECLARATIONS).has(HOST_PLAN)).toBe(true);
    expect([...hostPlanProviderIds()]).toEqual(
      CLOUD_PROVIDER_DECLARATIONS.filter(({ serverSetup }) => serverSetup === "host-plan").map(
        ({ id }) => id,
      ),
    );
  });
});

describe("CLOUD_TARGET_PROVIDER_IDS", () => {
  it("are the generated providers a plan may name as a cloud target, in order", () => {
    expect(CLOUD_TARGET_PROVIDER_IDS).toEqual(
      CLOUD_PROVIDER_DECLARATIONS.filter(({ serverSetup }) => serverSetup !== "host-plan").map(
        ({ id }) => id,
      ),
    );
    for (const id of CLOUD_TARGET_PROVIDER_IDS) {
      expect(CloudProviderSchema.options).toContain(id);
    }
  });
});
