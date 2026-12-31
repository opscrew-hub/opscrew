import { createHash, randomBytes } from "node:crypto";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_COMPOSE,
  desired,
  fingerprintsFor,
  PLACEHOLDER,
  REPO,
  secrets,
  UPDATER_COMPOSE,
  world,
} from "./__fixtures__/scenario";
import type { PortainerFacts } from "./facts";
import { type DeployBranch, SWARM_SCALER_MANAGED_MARKER, swarmScalerStackName } from "./names";
import {
  applySwarmAddonStack,
  applySwarmScheduleStack,
  type CreatedRecord,
  CreatedRecordSchema,
  type DesiredStacks,
  planStacks,
  planStackTeardown,
  planSwarmAddonStack,
  planSwarmScalerStack,
  planSwarmScheduleStack,
  type StackPlan,
  StackPlanSchema,
  SWARM_ADDON_MANAGED_MARKER,
  SWARM_SCHEDULE_MANAGED_MARKER,
  stackPlanHash,
  swarmScheduleStackName,
} from "./plan";
import { valueFingerprint, valueFingerprints } from "./values";

const ids = (plan: StackPlan) => plan.changes.map((change) => `${change.id}:${change.state}`);
const codes = (plan: StackPlan) => plan.findings.map((finding) => finding.code);

/** Facts of a Portainer where OpsCrew already set the app up as `desired()` describes. */
function setUp(facts: PortainerFacts): PortainerFacts {
  return {
    ...facts,
    stacks: [
      {
        id: 101,
        name: "opscrew-shop",
        type: 2,
        environmentId: 3,
        status: 1,
        deploymentStatus: [{ status: 1 }],
        envKeys: ["DATABASE_URL", "STRIPE_KEY"],
        autoUpdate: { webhook: true, forcePullImage: false, forceUpdate: false },
        gitConfig: {
          url: `${REPO}.git`,
          referenceName: "refs/heads/opscrew-deploy",
          configFilePath: "compose.yaml",
          authenticated: true,
        },
        file: PLACEHOLDER,
      },
      {
        id: 102,
        name: "opscrew-shop-updater",
        type: 2,
        environmentId: 3,
        status: 1,
        deploymentStatus: [{ status: 1 }],
        envKeys: ["PORTAINER_PINNED_KEY", "PORTAINER_WEBHOOK_URL"],
        file: UPDATER_COMPOSE,
        fileSha256: sha(UPDATER_COMPOSE),
      },
    ],
    registryEntries: [
      { id: 100, name: "opscrew-shop", url: "ghcr.io", type: 3, environments: [3] },
    ],
    projects: [
      { name: "opscrew-shop", containers: 1 },
      { name: "opscrew-shop-updater", containers: 1 },
    ],
  };
}

const record: CreatedRecord = {
  stacks: [
    { id: 101, name: "opscrew-shop", role: "app" },
    { id: 102, name: "opscrew-shop-updater", role: "updater" },
  ],
  registryId: 100,
  volumes: ["opscrew-shop_db-data"],
};

function sha(text: string): string {
  // Same as the adapter: SHA-256 hex of the UTF-8 text.
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("planStacks", () => {
  it("plans a first setup in order: registry, app stack, updater stack", async () => {
    const facts = await world().inspect();
    const plan = planStacks(facts, desired());
    expect(ids(plan)).toEqual(["registry:change", "app-stack:change", "updater-stack:change"]);
    expect(plan.findings).toEqual([]);
    expect(plan).toMatchObject({
      schemaVersion: 1,
      purpose: "setup",
      app: "shop",
      environmentId: 3,
    });
    const [registry, app, updater] = plan.changes;
    expect(registry?.params).toMatchObject({
      action: "create",
      name: "opscrew-shop",
      url: "ghcr.io",
      username: "opscrew-shop",
      grantUserId: 1,
    });
    expect(app?.params).toMatchObject({
      action: "create",
      name: "opscrew-shop",
      repository: REPO,
      reference: "refs/heads/opscrew-deploy",
      composeFile: "compose.yaml",
      repositoryAuthentication: true,
      envKeys: ["DATABASE_URL", "STRIPE_KEY"],
      webhook: true,
      forcePullImage: false,
      volumes: ["opscrew-shop_db-data"],
    });
    expect(updater?.params).toMatchObject({
      action: "create",
      name: "opscrew-shop-updater",
      compose: UPDATER_COMPOSE,
      envKeys: ["PORTAINER_PINNED_KEY", "PORTAINER_WEBHOOK_URL"],
    });
    expect(StackPlanSchema.parse(plan)).toEqual(plan);
  });

  it("hashes the canonical JSON: same plan, same hash; any change, another hash", async () => {
    const facts = await world().inspect();
    const plan = planStacks(facts, desired());
    expect(stackPlanHash(plan)).toMatch(/^[0-9a-f]{64}$/);
    const again = planStacks(
      await world().inspect(),
      desired({ envKeys: ["STRIPE_KEY", "DATABASE_URL"] }),
    );
    expect(stackPlanHash(again)).toBe(stackPlanHash(plan));
    const reverseKeys = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reverseKeys)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, item]) => [key, reverseKeys(item)]),
            )
          : value;
    const reordered = reverseKeys(plan) as StackPlan;
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(plan));
    expect(stackPlanHash(reordered)).toBe(stackPlanHash(plan));
    const other = planStacks(facts, desired({ envKeys: ["DATABASE_URL"] }));
    expect(stackPlanHash(other)).not.toBe(stackPlanHash(plan));
  });

  it("shows no changes when everything is already set up (FR-1012)", async () => {
    const facts = setUp(await world().inspect());
    const plan = planStacks(facts, desired({ record }));
    expect(ids(plan)).toEqual([
      "registry:in-place",
      "app-stack:in-place",
      "updater-stack:in-place",
    ]);
    expect(plan.changes.every((change) => change.state === "in-place")).toBe(true);
    expect(plan.record).toEqual(record);
  });

  it("plans an update when env keys, the webhook or the updater file differ", async () => {
    const facts = setUp(await world().inspect());
    const app = facts.stacks[0];
    if (app?.autoUpdate) app.autoUpdate = { ...app.autoUpdate, webhook: false };
    const plan = planStacks(
      facts,
      desired({
        record,
        envKeys: ["DATABASE_URL", "STRIPE_KEY", "NEW_KEY"],
        updater: { compose: `${UPDATER_COMPOSE}# v2\n` },
      }),
    );
    expect(ids(plan)).toEqual(["registry:in-place", "app-stack:change", "updater-stack:change"]);
    expect(plan.changes[1]?.params).toMatchObject({ action: "update", stackId: 101 });
    expect(String(plan.changes[1]?.title)).toMatch(/environment variables.*webhook/);
    expect(plan.changes[2]?.params).toMatchObject({ action: "update", stackId: 102 });
  });

  it("re-grants a recorded registry entry that is no longer granted on the environment", async () => {
    const facts = setUp(await world().inspect());
    facts.registryEntries = [{ id: 100, name: "opscrew-shop", url: "ghcr.io", environments: [] }];
    const plan = planStacks(facts, desired({ record }));
    expect(plan.changes[0]).toMatchObject({
      id: "registry",
      state: "change",
      params: { action: "grant", registryId: 100 },
    });
  });

  it("creates a recorded stack again when Portainer no longer has it", async () => {
    const facts = setUp(await world().inspect());
    facts.stacks = facts.stacks.filter((stack) => stack.id !== 102);
    facts.projects = [{ name: "opscrew-shop", containers: 1 }];
    const plan = planStacks(facts, desired({ record }));
    expect(plan.changes[2]).toMatchObject({ state: "change", params: { action: "create" } });
    expect(plan.changes[2]?.reason).toMatch(/no longer has/);
  });

  it("blocks a name taken by a stack OpsCrew did not create (FR-1006)", async () => {
    const facts = setUp(await world().inspect());
    const plan = planStacks(facts, desired());
    expect(plan.changes[1]?.state).toBe("blocked");
    expect(codes(plan)).toContain("stack-name-taken");
    const finding = plan.findings.find((item) => item.code === "stack-name-taken");
    expect(finding?.message).toContain('"opscrew-shop" (id 101)');
    expect(finding?.hint).toMatch(/never changes a stack it did not create/);
  });

  it("with an admin token, blocks a Compose project with the name started outside Portainer", async () => {
    const { inspect } = world({
      containers: [{ EndpointId: 3, project: "opscrew-shop", running: true, ports: [] }],
    });
    const plan = planStacks(await inspect(), desired());
    expect(plan.changes[1]?.state).toBe("blocked");
    expect(codes(plan)).toEqual(["project-name-taken"]);
  });

  it("with a limited token, uses a ghcr.io entry it may use, or stops with the FR-1018 steps", async () => {
    const without = planStacks(await world().inspect("limited"), desired());
    expect(ids(without)).toEqual(["app-stack:change", "updater-stack:change"]);
    expect(codes(without)).toEqual(["registry-missing"]);
    const steps = without.findings[0];
    expect(steps?.message).toMatch(/only an administrator/);
    expect(steps?.hint).toMatch(/Custom registry/);
    expect(steps?.hint).toMatch(/ghcr\.io/);
    expect(steps?.hint).toMatch(/read:packages/);
    expect(steps?.hint).toMatch(/public/);
    expect(steps?.hint).toContain("dev");

    const { inspect } = world({
      registries: [
        {
          Id: 9,
          Name: "ghcr",
          Type: 3,
          URL: "ghcr.io",
          Username: "acme",
          Password: "x",
          accesses: { 3: [2] },
        },
      ],
    });
    const withEntry = planStacks(await inspect("limited"), desired());
    expect(withEntry.findings).toEqual([]);
    expect(withEntry.changes[0]?.reason).toMatch(/ghcr/);
  });

  it("adds no registry entry for a public image", async () => {
    const plan = planStacks(
      await world().inspect(),
      desired({ registry: { url: "ghcr.io", private: false } }),
    );
    expect(ids(plan)).toEqual(["app-stack:change", "updater-stack:change"]);
    const limited = planStacks(await world().inspect("limited"), desired({ registry: undefined }));
    expect(limited.findings).toEqual([]);
  });

  it("blocks a registry entry name taken by an entry OpsCrew did not add", async () => {
    const { inspect } = world({
      registries: [
        {
          Id: 9,
          Name: "opscrew-shop",
          Type: 3,
          URL: "ghcr.io",
          Username: "x",
          Password: "x",
          accesses: {},
        },
      ],
    });
    const plan = planStacks(await inspect(), desired());
    expect(plan.changes[0]?.state).toBe("blocked");
    expect(codes(plan)).toEqual(["registry-name-taken"]);
  });

  it("switches redeploy modes: the recorded updater goes, the connector comes", async () => {
    const facts = setUp(await world().inspect());
    const plan = planStacks(
      facts,
      desired({
        record,
        redeploy: "cloudflare",
        updater: undefined,
        tunnelConnector: { compose: CONNECTOR_COMPOSE },
      }),
    );
    expect(ids(plan)).toEqual([
      "registry:in-place",
      "app-stack:in-place",
      "updater-stack:change",
      "tunnel-connector-stack:change",
    ]);
    expect(plan.changes[2]?.params).toMatchObject({ action: "remove", stackId: 102 });
    expect(plan.changes[3]?.params).toMatchObject({
      action: "create",
      name: "opscrew-shop-portainer-tunnel",
      envKeys: ["TUNNEL_TOKEN"],
    });
  });

  it("checks host ports with an admin token, ignoring the app's own containers", async () => {
    const { inspect } = world({
      containers: [{ EndpointId: 3, project: "npm", running: true, ports: [80, 443] }],
    });
    const plan = planStacks(await inspect(), desired({ ports: [80, 443] }));
    expect(codes(plan)).toEqual(["ports-taken"]);
    expect(plan.findings[0]?.message).toMatch(/80, 443/);
    expect(plan.findings[0]?.message).toContain("npm");

    const facts = setUp(await world().inspect());
    facts.publishedPorts = [
      { port: 80, project: "opscrew-shop" },
      { port: 443, project: "opscrew-shop" },
    ];
    expect(planStacks(facts, desired({ record, ports: [80, 443] })).findings).toEqual([]);

    const limited = planStacks(
      await world().inspect("limited"),
      desired({ ports: [80, 443], registry: undefined }),
    );
    expect(limited.findings).toEqual([]);
    expect(limited.changes[0]?.reason).toMatch(/cannot see other users' containers/);

    // TCP vs UDP distinction: 25565/tcp taken by another stack allows 25565/udp, refuses 25565/tcp (FR-11322).
    const protoFacts = setUp(await world().inspect());
    protoFacts.publishedPorts = [{ port: 25565, protocol: "tcp", project: "mc" }];
    expect(
      planStacks(protoFacts, desired({ record, ports: [{ port: 25565, protocol: "udp" }] }))
        .findings,
    ).toEqual([]);
    const tcpConflict = planStacks(
      protoFacts,
      desired({ record, ports: [{ port: 25565, protocol: "tcp" }] }),
    );
    expect(codes(tcpConflict)).toEqual(["ports-taken"]);
    expect(tcpConflict.findings[0]?.message).toContain("25565/tcp");
  });

  it("says before applying that a stack in error loses its containers on the next deploy", async () => {
    const facts = setUp(await world().inspect());
    const app = facts.stacks[0];
    if (app) app.status = 4;
    const plan = planStacks(facts, desired({ record, envKeys: ["DATABASE_URL"] }));
    expect(plan.changes[1]?.reason).toMatch(/error state.*removes all of its containers/);
  });

  it("carries the inspection's findings and blocks on them", async () => {
    const { inspect } = world({ version: "2.33.0" });
    const plan = planStacks(await inspect(), desired());
    expect(codes(plan)).toEqual(["portainer-version"]);
  });

  it("refuses desired stacks that are not valid", async () => {
    const facts = await world().inspect();
    const bad: Array<[string, unknown]> = [
      ["env key", desired({ envKeys: ["NOT-VALID"] })],
      ["duplicate env key", desired({ envKeys: ["A", "A"] })],
      ["updater missing", desired({ updater: undefined })],
      ["connector missing", desired({ redeploy: "cloudflare", updater: undefined })],
      [
        "repository login",
        desired({
          repository: {
            url: "https://user:pw@github.com/acme/shop",
            branch: "opscrew-deploy",
            composeFile: "compose.yaml",
            private: true,
          },
        }),
      ],
      ["app name", desired({ app: "Shop!" })],
      ["environment", desired({ environmentId: 4 })],
      [
        "connector variables",
        desired({
          redeploy: "cloudflare",
          updater: undefined,
          tunnelConnector: { compose: `${CONNECTOR_COMPOSE}      OTHER: \${OTHER}\n` },
        }),
      ],
      [
        "record of another app",
        desired({
          record: { stacks: [{ id: 5, name: "opscrew-blog", role: "app" }], volumes: [] },
        }),
      ],
    ];
    for (const [label, value] of bad) {
      expect(() => planStacks(facts, value as never), label).toThrow();
    }
  });
});

describe("planStacks: the deploy branch per environment", () => {
  // Typed as a deploy branch so the refused ones reach the schema.
  const onBranch = (branch: string, overrides: Partial<DesiredStacks> = {}) =>
    desired({
      repository: { ...desired().repository, branch: branch as DeployBranch },
      ...overrides,
    });

  it("keeps prod's stack plan and its hash", async () => {
    const plan = planStacks(await world().inspect(), desired());
    const app = plan.changes.find((change) => change.id === "app-stack");
    expect(app?.params.reference).toBe("refs/heads/opscrew-deploy");
    expect(app?.title).toBe(
      "Create the Git stack opscrew-shop from the branch opscrew-deploy (compose.yaml), redeployed through its webhook",
    );
    expect(stackPlanHash(plan)).toBe(
      "11dfd13c4954b58e97c8e2f4b62496e34c677cc42651fbdc0671c51ab19625e3",
    );
  });

  it("makes a staging stack follow opscrew-deploy-staging", async () => {
    const facts = await world().inspect();
    const plan = planStacks(facts, onBranch("opscrew-deploy-staging"));
    const app = plan.changes.find((change) => change.id === "app-stack");
    expect(app?.params.reference).toBe("refs/heads/opscrew-deploy-staging");
    expect(app?.title).toBe(
      "Create the Git stack opscrew-shop from the branch opscrew-deploy-staging (compose.yaml), redeployed through its webhook",
    );
    // A stack that follows prod's branch is moved to the environment's own.
    const moved = planStacks(setUp(facts), onBranch("opscrew-deploy-staging", { record }));
    const update = moved.changes.find((change) => change.id === "app-stack");
    expect(update?.params).toMatchObject({
      action: "update",
      reference: "refs/heads/opscrew-deploy-staging",
      differences: ["the branch"],
    });
    expect(update?.title).toMatch(/redeployed from opscrew-deploy-staging\)$/);
  });

  it("refuses a branch that is not an OpsCrew deploy branch", async () => {
    const facts = await world().inspect();
    for (const branch of [
      "main",
      "opscrew-deployx",
      "opscrew-deploy-",
      "opscrew-deploy-prod",
      "opscrew-deploy-Staging",
      "opscrew-deploy-storage",
      "opscrew-deploy-a-name-longer-than-16",
      "refs/heads/opscrew-deploy",
    ]) {
      expect(() => planStacks(facts, onBranch(branch)), branch).toThrow(
        /repository\.branch: must be an OpsCrew deploy branch/,
      );
    }
  });
});

describe("planStackTeardown", () => {
  it("removes exactly the recorded stacks and registry entry, keeping data by default", async () => {
    const facts = setUp(await world().inspect());
    const plan = planStackTeardown(facts, record, { deleteData: false, app: "shop" });
    expect(plan.purpose).toBe("teardown");
    expect(plan.deleteData).toBe(false);
    expect(ids(plan)).toEqual(["updater-stack:change", "app-stack:change", "registry:change"]);
    expect(plan.changes.map((change) => change.params.stackId ?? change.params.registryId)).toEqual(
      [102, 101, 100],
    );
    expect(JSON.stringify(plan)).not.toContain("jellyfin");
  });

  it("with deleteData, deletes the recorded volumes after stopping the app, before removing it", async () => {
    const facts = setUp(await world().inspect());
    const plan = planStackTeardown(facts, record, { deleteData: true, app: "shop" });
    expect(ids(plan)).toEqual([
      "updater-stack:change",
      "volumes:change",
      "app-stack:change",
      "registry:change",
    ]);
    expect(plan.changes[1]?.params).toEqual({
      action: "remove",
      names: ["opscrew-shop_db-data"],
      stopStackId: 101,
    });
    expect(plan.changes[1]?.title).toMatch(/cannot be undone/);
  });

  it("deletes the version volume with the data volumes, never calling it data", async () => {
    const facts = setUp(await world().inspect());
    const VERSION = "opscrew-shop_version";
    const opts = { app: "shop", versionVolume: VERSION };
    const withData = { ...record, volumes: ["opscrew-shop_db-data", VERSION] };
    const both = planStackTeardown(facts, withData, { ...opts, deleteData: true });
    expect(both.changes[1]).toMatchObject({
      id: "volumes",
      state: "change",
      title:
        "Delete the app's data volumes opscrew-shop_db-data (this cannot be undone; OpsCrew does not back them up)",
      reason: `Delete the volume ${VERSION} (the version the site serves), too.`,
      params: { action: "remove", names: ["opscrew-shop_db-data", VERSION], stopStackId: 101 },
    });
    const kept = planStackTeardown(facts, withData, { ...opts, deleteData: false });
    expect(kept.changes.find((c) => c.id === "app-stack")?.reason).toBe(
      "Its named volumes (the app's data) are kept: opscrew-shop_db-data.",
    );

    // A stateless app: only the plain line, and no word of data.
    const stateless = { ...record, volumes: [VERSION] };
    facts.volumes = [{ name: VERSION, project: "opscrew-shop" }];
    const alone = planStackTeardown(facts, stateless, { ...opts, deleteData: true });
    expect(alone.changes[1]).toEqual({
      id: "volumes",
      title: `Delete the volume ${VERSION} (the version the site serves)`,
      state: "change",
      params: { action: "remove", names: [VERSION], stopStackId: 101 },
    });
    expect(JSON.stringify(alone)).not.toMatch(/data volumes|cannot be undone/);
    const keptAlone = planStackTeardown(facts, stateless, { ...opts, deleteData: false });
    expect(keptAlone.changes.find((c) => c.id === "app-stack")?.reason).toBeUndefined();
  });

  it("mentions volumes of the app's project that are not in the record, and keeps them", async () => {
    const facts = setUp(await world().inspect());
    facts.volumes = [
      { name: "opscrew-shop_db-data", project: "opscrew-shop" },
      { name: "opscrew-shop_cache", project: "opscrew-shop" },
    ];
    const plan = planStackTeardown(facts, record, { deleteData: true, app: "shop" });
    expect(plan.changes[1]?.params.names).toEqual(["opscrew-shop_db-data"]);
    expect(plan.changes[1]?.reason).toMatch(/not record are kept: opscrew-shop_cache/);
  });

  it("says what is already gone, and never removes a stack OpsCrew did not create", async () => {
    const facts = setUp(await world().inspect());
    facts.stacks = facts.stacks.filter((stack) => stack.id !== 102);
    const plan = planStackTeardown(facts, record, { deleteData: false, app: "shop" });
    expect(plan.changes[0]).toMatchObject({ id: "updater-stack", state: "in-place" });
    expect(plan.changes[0]?.reason).toMatch(/does not show/);

    const replaced = setUp(await world().inspect());
    const app = replaced.stacks[0];
    if (app) app.id = 555;
    const other = planStackTeardown(replaced, record, { deleteData: false, app: "shop" });
    expect(other.changes[1]).toMatchObject({ id: "app-stack", state: "in-place" });
    expect(other.changes[1]?.reason).toMatch(/did not create.*leaves it alone/);
  });

  it("blocks removing the registry entry with a limited token", async () => {
    const facts = setUp(await world().inspect("limited"));
    facts.registryEntries = undefined;
    const plan = planStackTeardown(facts, record, { deleteData: false, app: "shop" });
    expect(plan.changes.at(-1)).toMatchObject({ id: "registry", state: "blocked" });
  });

  it("plans nothing for an empty record, and refuses an app name OpsCrew cannot use", async () => {
    const facts = await world().inspect();
    expect(() =>
      planStackTeardown(facts, { stacks: [], volumes: [] }, { deleteData: false, app: "Shop!" }),
    ).toThrow(/app name/);
    const plan = planStackTeardown(
      facts,
      { stacks: [], volumes: [] },
      { deleteData: false, app: "shop" },
    );
    expect(plan.changes).toEqual([]);
  });

  it("blocks a recorded volume whose Compose project is not the app's stack", async () => {
    const facts = setUp(await world().inspect());
    facts.volumes = [{ name: "opscrew-shop_db-data", project: "jellyfin" }];
    const plan = planStackTeardown(facts, record, { deleteData: true, app: "shop" });
    expect(plan.changes.find((change) => change.id === "volumes")).toMatchObject({
      state: "blocked",
    });
    expect(plan.changes.find((change) => change.id === "volumes")?.reason).toMatch(
      /the project jellyfin, not the app stack opscrew-shop/,
    );
    const unlabelled = setUp(await world().inspect());
    unlabelled.volumes = [{ name: "opscrew-shop_db-data" }];
    expect(
      planStackTeardown(unlabelled, record, { deleteData: true, app: "shop" }).changes.find(
        (change) => change.id === "volumes",
      ),
    ).toMatchObject({
      state: "blocked",
      reason:
        "Portainer shows no stack for opscrew-shop_db-data, and OpsCrew deletes no volume it can't tell is the app's. Run the command again without --delete-data. Then check that it holds only this app's data, and delete it yourself under Volumes in Portainer.",
    });
    // Not seen at all (for example a limited token after the stack is gone): nothing to compare.
    const unseen = setUp(await world().inspect());
    unseen.volumes = [];
    expect(
      planStackTeardown(unseen, record, { deleteData: true, app: "shop" }).changes.find(
        (change) => change.id === "volumes",
      )?.state,
    ).toBe("change");
  });

  it("refuses a record with volumes that are not the app stack's", async () => {
    const facts = setUp(await world().inspect());
    expect(() =>
      planStackTeardown(
        facts,
        { ...record, volumes: ["jellyfin_config"] },
        { deleteData: true, app: "shop" },
      ),
    ).toThrow(/not the app stack's/);
  });
});

describe("the scheduled drills' scratch volumes", () => {
  const SCRATCH = "opscrew-shop_db_drill";
  const drilled = { ...record, volumes: [...record.volumes, SCRATCH] };
  const scratchFacts = async () => {
    const facts = setUp(await world().inspect());
    facts.volumes = [
      { name: "opscrew-shop_db-data", project: "opscrew-shop" },
      { name: SCRATCH, project: "opscrew-shop" },
    ];
    return facts;
  };
  const volumesOf = (plan: StackPlan) => plan.changes.filter((change) => change.id === "volumes");

  it("a setup plan removes a recorded one the app stack no longer has, last, and nothing else", async () => {
    const facts = await scratchFacts();
    const plan = planStacks(
      facts,
      desired({ record: drilled, scratchVolumes: [SCRATCH, "opscrew-shop_cache_drill"] }),
    );
    expect(ids(plan)).toEqual([
      "registry:in-place",
      "app-stack:in-place",
      "updater-stack:in-place",
      "volumes:change",
    ]);
    expect(plan.changes.at(-1)).toEqual({
      id: "volumes",
      title: `Remove the scheduled drills' scratch volume ${SCRATCH} (empty, left after their schedule was turned off)`,
      state: "change",
      params: { action: "remove", names: [SCRATCH] },
    });
    // Without the names given, or with none the record lists, there is nothing to remove.
    expect(volumesOf(planStacks(facts, desired({ record: drilled })))).toEqual([]);
    expect(volumesOf(planStacks(facts, desired({ record, scratchVolumes: [SCRATCH] })))).toEqual(
      [],
    );
  });

  it("leaves out one Portainer shows as another project's", async () => {
    const facts = await scratchFacts();
    facts.volumes = [{ name: SCRATCH, project: "jellyfin" }];
    const plan = planStacks(facts, desired({ record: drilled, scratchVolumes: [SCRATCH] }));
    expect(volumesOf(plan)).toEqual([]);
  });

  it("refuses a name that is no scratch volume, or one the app stack still has", async () => {
    const facts = await scratchFacts();
    for (const name of ["opscrew-shop_db-data", "opscrew-shop_drill", "opscrew-blog_db_drill"]) {
      expect(() => planStacks(facts, desired({ record: drilled, scratchVolumes: [name] }))).toThrow(
        /scratchVolumes/,
      );
    }
    expect(() =>
      planStacks(
        facts,
        desired({
          record: drilled,
          volumes: ["opscrew-shop_db-data", SCRATCH],
          scratchVolumes: [SCRATCH],
        }),
      ),
    ).toThrow(/scratchVolumes/);
  });

  it("a teardown that keeps the data removes them after stopping the app, before removing it", async () => {
    const facts = await scratchFacts();
    const opts = { app: "shop", scratchVolumes: [SCRATCH, "opscrew-shop_cache_drill"] };
    const plan = planStackTeardown(facts, drilled, { ...opts, deleteData: false });
    expect(ids(plan)).toEqual([
      "updater-stack:change",
      "volumes:change",
      "app-stack:change",
      "registry:change",
    ]);
    expect(plan.changes[1]).toEqual({
      id: "volumes",
      title: `Remove the scheduled drills' scratch volume ${SCRATCH} (empty between their runs: no data)`,
      state: "change",
      params: { action: "remove", names: [SCRATCH], stopStackId: 101 },
    });
    expect(plan.changes[2]?.reason).toBe(
      "Its named volumes (the app's data) are kept: opscrew-shop_db-data.",
    );

    // With the data: among the volumes deleted, but not called data.
    const all = planStackTeardown(facts, drilled, { ...opts, deleteData: true });
    expect(volumesOf(all)).toEqual([
      {
        id: "volumes",
        title:
          "Delete the app's data volumes opscrew-shop_db-data (this cannot be undone; OpsCrew does not back them up)",
        state: "change",
        reason: `Remove the scheduled drills' scratch volume ${SCRATCH} (empty between their runs: no data), too.`,
        params: { action: "remove", names: ["opscrew-shop_db-data", SCRATCH], stopStackId: 101 },
      },
    ]);
  });

  it("a teardown keeps them when the app stack is not OpsCrew's to remove, or they are another project's", async () => {
    const gone = await scratchFacts();
    gone.stacks = gone.stacks.filter((stack) => stack.id !== 101);
    const opts = { app: "shop", deleteData: false, scratchVolumes: [SCRATCH] };
    expect(volumesOf(planStackTeardown(gone, drilled, opts))).toEqual([]);
    const foreign = await scratchFacts();
    foreign.volumes = [{ name: SCRATCH, project: "jellyfin" }];
    expect(volumesOf(planStackTeardown(foreign, drilled, opts))).toEqual([]);
  });
});

describe("app names", () => {
  it("follow plan-schema's rule: up to 41 characters, a trailing dash allowed", async () => {
    const long = "a".repeat(41);
    const facts = await world().inspect();
    for (const app of [long, "shop-"]) {
      const plan = planStacks(facts, desired({ app, volumes: [] }));
      expect(plan.app).toBe(app);
      expect(plan.changes.find((change) => change.id === "app-stack")?.params.name).toBe(
        `opscrew-${app}`,
      );
      expect(StackPlanSchema.parse(plan)).toEqual(plan);
    }
    expect(() => planStacks(facts, desired({ app: "a".repeat(42) }))).toThrow();
    const longest = CreatedRecordSchema.safeParse({
      stacks: [{ id: 1, name: `opscrew-${long}-portainer-tunnel`, role: "tunnel-connector" }],
      volumes: [`opscrew-${long}_data`],
    });
    expect(longest.success).toBe(true);
  });
});

describe("planStacks: recovery, ownership and values", () => {
  it("redeploys a stack in error and starts a stopped one", async () => {
    const facts = setUp(await world().inspect());
    const [app, updater] = facts.stacks;
    if (app === undefined || updater === undefined) throw new Error("setUp");
    app.status = 4;
    app.deploymentStatus = [{ status: 4, message: "manifest unknown", time: 9 }];
    updater.status = 2;
    const plan = planStacks(facts, desired({ record }));
    expect(ids(plan)).toEqual(["registry:in-place", "app-stack:change", "updater-stack:change"]);
    expect(plan.changes[1]?.params).toMatchObject({ action: "redeploy", stackId: 101 });
    expect(plan.changes[1]?.title).toMatch(/Redeploy .*manifest unknown/);
    expect(plan.changes[1]?.reason).toMatch(/removes all of its containers/);
    expect(plan.changes[2]?.params).toMatchObject({ action: "start", stackId: 102 });
  });

  it("refuses desired volumes that are not the app stack's", async () => {
    const facts = await world().inspect();
    expect(() => planStacks(facts, desired({ volumes: ["jellyfin_config"] }))).toThrow(
      /opscrew-<app>_/,
    );
    expect(() =>
      planStacks(facts, desired({ record: { stacks: [], volumes: ["opscrew-blog_data"] } })),
    ).toThrow(/not the app stack's/);
  });

  it("blocks any of the app's names on a stack OpsCrew did not record, whatever the mode", async () => {
    const facts = setUp(await world().inspect());
    const strayRecord: CreatedRecord = {
      stacks: [{ id: 101, name: "opscrew-shop", role: "app" }],
      registryId: 100,
      volumes: [],
    };
    // Cloudflare mode does not use the updater, but a stack with its name still blocks.
    const plan = planStacks(
      facts,
      desired({
        record: strayRecord,
        redeploy: "cloudflare",
        updater: undefined,
        tunnelConnector: { compose: CONNECTOR_COMPOSE },
      }),
    );
    expect(codes(plan)).toEqual(["stack-name-taken"]);
    expect(plan.findings[0]?.message).toContain('"opscrew-shop-updater" (id 102)');
  });

  it("compares values by keyed fingerprint and names only the keys that changed", () => {
    const key = randomBytes(32);
    const s = secrets();
    const fingerprints = fingerprintsFor(key, s);
    const facts = (stacksFrom: ReturnType<typeof secrets>): PortainerFacts =>
      withFingerprints(key, stacksFrom);
    const unchanged = planStacks(facts(s), desired({ record, valueFingerprints: fingerprints }));
    expect(unchanged.changes.map((change) => change.state)).toEqual([
      "in-place",
      "in-place",
      "in-place",
    ]);
    expect(unchanged.valuesDigest).toBeUndefined();

    const rotated = {
      ...s,
      env: { ...s.env, STRIPE_KEY: fakeSecret("stripe-live-key", "rotated") },
    };
    const plan = planStacks(
      facts(s),
      desired({ record, valueFingerprints: fingerprintsFor(key, rotated) }),
    );
    expect(ids(plan)).toEqual(["registry:in-place", "app-stack:change", "updater-stack:in-place"]);
    expect(plan.changes[1]?.params).toMatchObject({
      action: "update",
      changedValues: ["STRIPE_KEY"],
    });
    expect(plan.changes[1]?.title).toMatch(/the value of STRIPE_KEY/);
    expect(plan.valuesDigest).toMatch(/^[0-9a-f]{64}$/);
    const text = JSON.stringify(plan);
    for (const value of [rotated.env.STRIPE_KEY, s.env.STRIPE_KEY, s.webhookId]) {
      expect(text).not.toContain(value);
    }
    for (const fp of Object.values(fingerprintsFor(key, rotated).app ?? {})) {
      expect(text).not.toContain(fp);
    }
  });

  it("plans setting a changed webhook, and the updater that calls it", () => {
    const key = randomBytes(32);
    const s = secrets();
    const next = secrets();
    const plan = planStacks(
      withFingerprints(key, s),
      desired({ record, valueFingerprints: fingerprintsFor(key, { ...next, env: s.env }) }),
    );
    expect(plan.changes[1]?.params).toMatchObject({ action: "update" });
    expect(plan.changes[1]?.params.differences).toEqual(["the webhook"]);
    expect(plan.changes[2]?.params).toMatchObject({
      action: "update",
      changedValues: ["PORTAINER_WEBHOOK_URL"],
    });
  });

  it("updates the updater whenever the app stack's webhook changes, even with the same values", () => {
    const key = randomBytes(32);
    const s = secrets();
    const next = secrets();
    // Only the webhook differs; the updater's fingerprints are the ones Portainer holds.
    const fingerprints = {
      ...fingerprintsFor(key, s),
      webhook: valueFingerprint(key, "webhook", next.webhookId),
    };
    const plan = planStacks(
      withFingerprints(key, s),
      desired({ record, valueFingerprints: fingerprints }),
    );
    expect(plan.changes[1]?.params.differences).toEqual(["the webhook"]);
    expect(plan.changes[2]).toMatchObject({
      state: "change",
      params: { action: "update", differences: ["the app stack's webhook, which it calls"] },
    });
    expect(plan.changes[2]?.params.changedValues).toBeUndefined();

    // The app stack created again: its webhook is new to Portainer, so the updater follows.
    const gone = withFingerprints(key, s);
    gone.stacks = gone.stacks.filter((stack) => stack.id !== 101);
    gone.projects = [{ name: "opscrew-shop-updater", containers: 1 }];
    const recreated = planStacks(
      gone,
      desired({ record, valueFingerprints: fingerprintsFor(key, s) }),
    );
    expect(recreated.changes[1]?.params.action).toBe("create");
    expect(recreated.changes[2]?.params).toMatchObject({
      action: "update",
      differences: ["the app stack's webhook, which it calls"],
    });

    // The same webhook: the updater stays as it is.
    const same = planStacks(
      withFingerprints(key, s),
      desired({
        record,
        envKeys: ["DATABASE_URL"],
        valueFingerprints: fingerprintsFor(key, {
          ...s,
          env: { DATABASE_URL: s.env.DATABASE_URL },
        }),
      }),
    );
    expect(same.changes[1]?.params.action).toBe("update");
    expect(same.changes[2]?.state).toBe("in-place");
  });

  it("needs the fingerprints of every part the redeploy mode uses, when given", async () => {
    const key = randomBytes(32);
    const facts = await world().inspect();
    const all = fingerprintsFor(key, secrets());
    const { app: _app, ...noApp } = all;
    const { updater: _updater, ...noUpdater } = all;
    const { connector: _connector, ...noConnector } = all;
    const cloudflare = {
      redeploy: "cloudflare" as const,
      updater: undefined,
      tunnelConnector: { compose: CONNECTOR_COMPOSE },
    };
    expect(() => planStacks(facts, desired({ valueFingerprints: noApp }))).toThrow(
      /valueFingerprints\.app: is required/,
    );
    expect(() => planStacks(facts, desired({ valueFingerprints: noUpdater }))).toThrow(
      /valueFingerprints\.updater: is required/,
    );
    expect(() =>
      planStacks(facts, desired({ ...cloudflare, valueFingerprints: noConnector })),
    ).toThrow(/valueFingerprints\.connector: is required/);
    // The other mode's part is not needed.
    expect(planStacks(facts, desired({ valueFingerprints: noConnector })).valuesDigest).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      planStacks(facts, desired({ ...cloudflare, valueFingerprints: noUpdater })).valuesDigest,
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sends the values again when Portainer's cannot be compared (no value key)", async () => {
    const s = secrets();
    const facts = setUp(await world().inspect());
    const plan = planStacks(
      facts,
      desired({ record, valueFingerprints: fingerprintsFor(randomBytes(32), s) }),
    );
    expect(plan.changes[1]?.params).toMatchObject({
      action: "update",
      changedValues: ["DATABASE_URL", "STRIPE_KEY"],
    });
    expect(plan.changes[2]?.params).toMatchObject({ action: "update" });
  });

  it("covers the values digest with the plan hash and needs every fingerprint it sends", async () => {
    const key = randomBytes(32);
    const s = secrets();
    const facts = await world().inspect();
    const plan = planStacks(facts, desired({ valueFingerprints: fingerprintsFor(key, s) }));
    expect(plan.valuesDigest).toMatch(/^[0-9a-f]{64}$/);
    const other = planStacks(
      facts,
      desired({
        valueFingerprints: fingerprintsFor(key, { ...s, webhookId: secrets().webhookId }),
      }),
    );
    expect(other.valuesDigest).not.toBe(plan.valuesDigest);
    expect(stackPlanHash(other)).not.toBe(stackPlanHash(plan));
    const { webhook: _webhook, ...withoutWebhook } = fingerprintsFor(key, s);
    expect(() => planStacks(facts, desired({ valueFingerprints: withoutWebhook }))).toThrow(
      /valueFingerprints.webhook/,
    );
    const partial = { ...fingerprintsFor(key, s), app: { DATABASE_URL: "0".repeat(64) } };
    expect(() => planStacks(facts, desired({ valueFingerprints: partial }))).toThrow(
      /valueFingerprints.app lacks STRIPE_KEY/,
    );
  });
});

describe("planStacks: replacing the repository and registry tokens", () => {
  it("replaces the repository token by a Git update that names it, never the token", () => {
    const key = randomBytes(32);
    const s = secrets();
    const next = { ...s, repositoryToken: fakeSecret("github-pat", "repo-next") };
    const plan = planStacks(
      withFingerprints(key, s),
      desired({
        record,
        valueFingerprints: fingerprintsFor(key, next),
        replaceTokens: { repository: true },
      }),
    );
    expect(ids(plan)).toEqual(["registry:in-place", "app-stack:change", "updater-stack:in-place"]);
    expect(plan.changes[1]?.params).toMatchObject({
      action: "update",
      stackId: 101,
      differences: ["the repository token (replaced)"],
      replacesToken: "repository",
      repositoryAuthentication: true,
    });
    expect(plan.changes[1]?.title).toMatch(
      /Update the Git stack opscrew-shop: the repository token/,
    );
    expect(plan.valuesDigest).toMatch(/^[0-9a-f]{64}$/);
    const text = JSON.stringify(plan);
    for (const secret of [s.repositoryToken, next.repositoryToken]) {
      expect(text).not.toContain(secret);
    }

    // Another token, another digest (so another plan hash).
    const other = planStacks(
      withFingerprints(key, s),
      desired({
        record,
        valueFingerprints: fingerprintsFor(key, {
          ...s,
          repositoryToken: fakeSecret("github-pat", "repo-other"),
        }),
        replaceTokens: { repository: true },
      }),
    );
    expect(other.valuesDigest).not.toBe(plan.valuesDigest);
    expect(stackPlanHash(other)).not.toBe(stackPlanHash(plan));
  });

  it("replaces the registry token of the entry OpsCrew added, and always grants it again", () => {
    const key = randomBytes(32);
    const s = secrets();
    const fingerprints = fingerprintsFor(key, s);
    const facts = withFingerprints(key, s);
    const plan = planStacks(
      facts,
      desired({ record, valueFingerprints: fingerprints, replaceTokens: { registry: true } }),
    );
    expect(ids(plan)).toEqual(["registry:change", "app-stack:in-place", "updater-stack:in-place"]);
    expect(plan.changes[0]?.title).toBe(
      "Replace the token of the registry entry opscrew-shop (ghcr.io) and let admin use it on environment nas",
    );
    expect(plan.changes[0]?.params).toEqual({
      action: "update",
      name: "opscrew-shop",
      url: "ghcr.io",
      registryId: 100,
      username: "opscrew-shop",
      replacesToken: "registry",
      grantUserId: 1,
    });
    expect(plan.valuesDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(plan)).not.toContain(s.registryToken);

    facts.registryEntries = [{ id: 100, name: "opscrew-shop", url: "ghcr.io", environments: [] }];
    const ungranted = planStacks(
      facts,
      desired({ record, valueFingerprints: fingerprints, replaceTokens: { registry: true } }),
    );
    expect(ungranted.changes[0]?.params).toEqual(plan.changes[0]?.params);
    expect(ungranted.changes[0]?.reason).toMatch(/no longer usable on the environment/);
  });

  it("logs the entry in with an explicit user name when one is given, adding or replacing", async () => {
    const registry = { url: "ghcr.io", private: true, username: "acme" } as const;
    const added = planStacks(await world().inspect(), desired({ registry }));
    expect(added.changes[0]?.params).toMatchObject({ action: "create", username: "acme" });
    const key = randomBytes(32);
    const s = secrets();
    const replaced = planStacks(
      withFingerprints(key, s),
      desired({
        record,
        registry,
        valueFingerprints: fingerprintsFor(key, s),
        replaceTokens: { registry: true },
      }),
    );
    expect(replaced.changes[0]?.params).toMatchObject({ action: "update", username: "acme" });
  });

  it("sends only OpsCrew's own entry name and ghcr.io, never what Portainer shows", () => {
    const key = randomBytes(32);
    const s = secrets();
    const fingerprints = fingerprintsFor(key, s);
    const replace = desired({
      record,
      valueFingerprints: fingerprints,
      replaceTokens: { registry: true },
    });
    // Another spelling of ghcr.io: the update sends the constant.
    const spelled = withFingerprints(key, s);
    spelled.registryEntries = [
      { id: 100, name: "opscrew-shop", url: "https://GHCR.io/", environments: [3] },
    ];
    expect(planStacks(spelled, replace).changes[0]?.params).toMatchObject({
      action: "update",
      name: "opscrew-shop",
      url: "ghcr.io",
    });
    // A renamed entry: blocked, naming it.
    const renamed = withFingerprints(key, s);
    renamed.registryEntries = [{ id: 100, name: "team-ghcr", url: "ghcr.io", environments: [3] }];
    const plan = planStacks(renamed, replace);
    expect(plan.changes[0]).toMatchObject({
      id: "registry",
      state: "blocked",
      params: { name: "opscrew-shop", url: "ghcr.io", registryId: 100 },
    });
    expect(plan.changes[0]?.reason).toMatch(
      /OpsCrew added \(id 100\) is now named "team-ghcr", not opscrew-shop.*Rename it back/,
    );
    expect(JSON.stringify(plan.changes[0]?.params)).not.toContain("team-ghcr");
  });

  it("adds a missing entry as usual: creating it sends the token anyway", async () => {
    const key = randomBytes(32);
    const s = secrets();
    const fingerprints = fingerprintsFor(key, s);
    const facts = await world().inspect();
    const replaced = planStacks(
      facts,
      desired({ valueFingerprints: fingerprints, replaceTokens: { registry: true } }),
    );
    const usual = planStacks(facts, desired({ valueFingerprints: fingerprints }));
    expect(replaced.changes[0]?.params.action).toBe("create");
    expect(replaced.changes).toEqual(usual.changes);
    expect(replaced.valuesDigest).toBe(usual.valuesDigest);
  });

  it("binds every token a change sends, and needs its fingerprint", async () => {
    const key = randomBytes(32);
    const s = secrets();
    const facts = await world().inspect();
    const all = fingerprintsFor(key, s);
    const { repositoryToken: _repository, ...noRepositoryToken } = all;
    const { registryToken: _registry, ...noRegistryToken } = all;
    const { repositoryToken: _r, registryToken: _g, ...noTokens } = all;
    // A first setup creates the registry entry and the private Git stack: both tokens go out.
    expect(() => planStacks(facts, desired({ valueFingerprints: noRepositoryToken }))).toThrow(
      /valueFingerprints\.repositoryToken is missing/,
    );
    expect(() => planStacks(facts, desired({ valueFingerprints: noRegistryToken }))).toThrow(
      /valueFingerprints\.registryToken is missing/,
    );
    // Without a private repository or image, no token goes out and none is needed.
    const open = planStacks(
      facts,
      desired({
        repository: {
          url: REPO,
          branch: "opscrew-deploy",
          composeFile: "compose.yaml",
          private: false,
        },
        registry: { url: "ghcr.io", private: false },
        valueFingerprints: noTokens,
      }),
    );
    expect(open.valuesDigest).toMatch(/^[0-9a-f]{64}$/);
    // A different registry token gives another digest, even on a first setup.
    const rotated = planStacks(
      facts,
      desired({
        valueFingerprints: fingerprintsFor(key, {
          ...s,
          registryToken: fakeSecret("github-token", "next"),
        }),
      }),
    );
    const usual = planStacks(facts, desired({ valueFingerprints: all }));
    expect(rotated.valuesDigest).not.toBe(usual.valuesDigest);
  });

  it("refuses a replace it cannot do, and blocks one a limited token cannot do", async () => {
    const key = randomBytes(32);
    const s = secrets();
    const facts = await world().inspect();
    const all = fingerprintsFor(key, s);
    const { repositoryToken: _repository, ...noRepositoryToken } = all;
    const { registryToken: _registry, ...noRegistryToken } = all;
    const cases: Array<[Partial<DesiredStacks>, RegExp]> = [
      [
        {
          repository: {
            url: REPO,
            branch: "opscrew-deploy",
            composeFile: "compose.yaml",
            private: false,
          },
          replaceTokens: { repository: true },
        },
        /replaceTokens\.repository: needs a private repository/,
      ],
      [
        { registry: { url: "ghcr.io", private: false }, replaceTokens: { registry: true } },
        /replaceTokens\.registry: needs a private image/,
      ],
      [
        { valueFingerprints: noRepositoryToken, replaceTokens: { repository: true } },
        /valueFingerprints\.repositoryToken: is required to replace the repository token/,
      ],
      [
        { valueFingerprints: noRegistryToken, replaceTokens: { registry: true } },
        /valueFingerprints\.registryToken: is required to replace the registry token/,
      ],
    ];
    for (const [overrides, pattern] of cases) {
      expect(() => planStacks(facts, desired({ valueFingerprints: all, ...overrides }))).toThrow(
        pattern,
      );
    }
    expect(() =>
      planStacks(
        facts,
        desired({ valueFingerprints: undefined, replaceTokens: { repository: true } }),
      ),
    ).toThrow(/valueFingerprints\.repositoryToken: is required/);

    const limited = planStacks(
      await world().inspect("limited"),
      desired({ valueFingerprints: all, replaceTokens: { registry: true } }),
    );
    expect(limited.changes[0]).toMatchObject({ id: "registry", state: "blocked" });
    expect(limited.changes[0]?.reason).toMatch(/Only a Portainer administrator's token/);
  });
});

/** `setUp()` facts as a client with `key` reads them, holding the values of `s`. */
function withFingerprints(key: Uint8Array, s: ReturnType<typeof secrets>): PortainerFacts {
  const base = setUp({
    version: "2.45.2",
    composeVersion: "2.39.1",
    user: { id: 1, username: "admin", role: "admin" },
    environments: [{ id: 3, name: "nas", kind: "docker", type: 1, swarm: false, status: "up" }],
    environment: { id: 3, name: "nas", arch: "amd64" },
    stacks: [],
    findings: [],
  });
  const [app, updater] = base.stacks;
  if (app?.autoUpdate === undefined || updater === undefined) throw new Error("setUp");
  app.envFingerprints = valueFingerprints(key, s.env);
  app.autoUpdate.webhookFingerprint = valueFingerprint(key, "webhook", s.webhookId);
  updater.envFingerprints = valueFingerprints(key, s.updaterEnv);
  return base;
}

describe("planSwarmScheduleStack (T11309, FR-11311)", () => {
  const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
  const SAFE_COMPOSE = [
    'version: "3.8"',
    "services:",
    "  snapshot-db:",
    "    image: postgres:17",
    "    environment:",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker Swarm stack interpolation syntax.
    "      POSTGRES_PASSWORD: ${OPSCREW_DB_PASSWORD}",
    "    deploy:",
    "      placement:",
    `        constraints: ["node.id == ${NODE}"]`,
  ].join("\n");

  it("plans a static non-Git Swarm schedule stack bound by hash and blocks Git stacks of the same name", () => {
    expect(swarmScheduleStackName("shop")).toBe("opscrew-shop-snapshots");
    const created = planSwarmScheduleStack(
      { stacks: [] },
      {
        app: "shop",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: SAFE_COMPOSE,
      },
    );
    expect(created.purpose).toBe("snapshot-schedule");
    expect(created.swarmId).toBe("swarm-1");
    expect(created.changes[0]).toMatchObject({
      id: "snapshot-schedule-stack",
      state: "change",
      params: {
        action: "create",
        name: "opscrew-shop-snapshots",
        envKeys: ["OPSCREW_DB_PASSWORD"],
      },
    });
    expect(stackPlanHash(created)).toMatch(/^[0-9a-f]{64}$/);

    const blocked = planSwarmScheduleStack(
      {
        stacks: [
          { id: 9, name: "opscrew-shop-snapshots", gitConfig: { url: "https://example.com" } },
        ],
      },
      {
        app: "shop",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: SAFE_COMPOSE,
      },
    );
    expect(blocked.changes[0]?.state).toBe("blocked");

    // L5: refuses to overwrite or remove an existing user-owned static stack without OpsCrew's marker.
    const foreignBlocked = planSwarmScheduleStack(
      {
        stacks: [{ id: 12, name: "opscrew-shop-snapshots" }],
        existingCompose: "version: '3.8'\nservices:\n  mine:\n    image: alpine\n",
      },
      {
        app: "shop",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: `${SWARM_SCHEDULE_MANAGED_MARKER}\n${SAFE_COMPOSE}`,
      },
    );
    expect(foreignBlocked.changes[0]?.state).toBe("blocked");
    expect(foreignBlocked.changes[0]?.reason).toMatch(/not created by OpsCrew/i);

    // OpsCrew-owned existing static stack updates cleanly.
    const ownedUpdate = planSwarmScheduleStack(
      {
        stacks: [{ id: 12, name: "opscrew-shop-snapshots" }],
        existingCompose: `${SWARM_SCHEDULE_MANAGED_MARKER}\n${SAFE_COMPOSE}`,
      },
      {
        app: "shop",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: `${SWARM_SCHEDULE_MANAGED_MARKER}\n${SAFE_COMPOSE}`,
      },
    );
    expect(ownedUpdate.changes[0]?.state).toBe("change");
    expect(ownedUpdate.changes[0]?.params.action).toBe("update");
  });

  it("applies a hash-approved static Swarm schedule stack and rejects mismatched hashes (B1)", async () => {
    const compose = `${SWARM_SCHEDULE_MANAGED_MARKER}\n${SAFE_COMPOSE}`;
    const plan = planSwarmScheduleStack(
      { stacks: [] },
      { app: "shop", environmentId: 3, swarmId: "swarm-1", action: "install", compose },
    );
    const hash = stackPlanHash(plan);
    const createdCalls: string[] = [];
    const client = {
      listVolumes: async () => [],
      createStackVolume: async () => {},
      createSwarmStringStack: async (_eid: number, _sid: string, input: { name: string }) => {
        createdCalls.push(input.name);
        return { id: 42, name: input.name, type: 1, endpointId: 3, status: 1, env: [] } as never;
      },
      updateStringStack: async () => ({ id: 42 }) as never,
      removeStack: async () => "removed" as const,
    };
    await expect(
      applySwarmScheduleStack(client, plan, { approvedHash: "0".repeat(64), compose }),
    ).rejects.toThrow(/approved hash/i);
    const applied = await applySwarmScheduleStack(client, plan, {
      approvedHash: hash,
      compose,
      env: { OPSCREW_DB_PASSWORD: "val" },
    });
    expect(applied).toEqual({ applied: true, stackId: 42 });
    expect(createdCalls).toEqual(["opscrew-shop-snapshots"]);
  });

  it("creates the app's volumes Docker lacks as the app stack's, before the stack (#758)", async () => {
    const at = { app: "shop", environmentId: 3, swarmId: "swarm-1", action: "install" as const };
    const volumes = ["opscrew-shop_snapshots", "opscrew-shop_cache_data"];
    const planned = planSwarmScheduleStack(
      { stacks: [] },
      { ...at, compose: SAFE_COMPOSE, volumes: { names: volumes, node: "swarm-1" } },
    );
    expect(planned.changes[0]).toEqual({
      id: "volumes",
      title:
        "Create the volumes opscrew-shop_snapshots, opscrew-shop_cache_data for the app stack opscrew-shop on the node swarm-1 where they don't exist yet",
      state: "change",
      params: { action: "create", names: volumes, stack: "opscrew-shop", node: "swarm-1" },
    });
    const calls: unknown[] = [];
    const client = {
      // Each node has volumes of its own: another node's cache is not the data node's.
      listVolumes: async () => [
        { name: "opscrew-shop_snapshots", project: "opscrew-shop", nodeName: "swarm-1" },
        { name: "opscrew-shop_cache_data", nodeName: "swarm-2" },
      ],
      createStackVolume: async (_eid: number, input: unknown) => {
        calls.push(input);
      },
      createSwarmStringStack: async () => {
        calls.push("stack");
        return { id: 42 } as never;
      },
      updateStringStack: async () => ({ id: 42 }) as never,
      removeStack: async () => "removed" as const,
    };
    await applySwarmScheduleStack(client, planned, {
      approvedHash: stackPlanHash(planned),
      compose: SAFE_COMPOSE,
    });
    expect(calls).toEqual([
      { name: "opscrew-shop_cache_data", stack: "opscrew-shop", node: "swarm-1" },
      "stack",
    ]);

    expect(() =>
      planSwarmScheduleStack(
        { stacks: [] },
        {
          ...at,
          compose: SAFE_COMPOSE,
          volumes: { names: ["opscrew-blog_cache_data"], node: "swarm-1" },
        },
      ),
    ).toThrow(/opscrew-shop_/);
  });

  it("refuses docker.sock, PORTAINER_API_KEY, published ports, or missing dataNodeId pin", () => {
    const bad = [
      [
        `${SAFE_COMPOSE}\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]`,
        /Docker socket/,
      ],
      [`${SAFE_COMPOSE}\n    environment: { PORTAINER_API_KEY: "x" }`, /PORTAINER_API_KEY/],
      [`${SAFE_COMPOSE}\n    ports: ["8080:8080"]`, /publish no ports/],
      ['version: "3.8"\nservices:\n  s:\n    image: postgres:17', /node\.id ==/],
    ] as const;
    for (const [compose, pattern] of bad) {
      expect(
        () =>
          planSwarmScheduleStack(
            { stacks: [] },
            { app: "shop", environmentId: 3, swarmId: "swarm-1", action: "install", compose },
          ),
        String(pattern),
      ).toThrow(pattern);
    }
  });
});

describe("planSwarmAddonStack & applySwarmAddonStack (Feature 113, T11313, FR-11318)", () => {
  const ADDON_COMPOSE = `${SWARM_ADDON_MANAGED_MARKER}\nversion: "3.8"\nservices:\n  gitea:\n    image: gitea/gitea:28.4.0-rootless\n`;

  it("creates opscrew-<addon> for first app, reuses it for second app, and keeps it while another app still labels it", async () => {
    const createPlan = planSwarmAddonStack(
      { stacks: [] },
      {
        app: "shop",
        addon: "gitea",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: ADDON_COMPOSE,
      },
    );
    expect(createPlan.changes[0]).toMatchObject({
      id: "addon-stack",
      state: "change",
      params: { action: "create", name: "opscrew-gitea" },
    });

    const created: string[] = [];
    const removed: number[] = [];
    const client = {
      createSwarmStringStack: async (_eid: number, _sid: string, input: { name: string }) => {
        created.push(input.name);
        return { id: 77, name: input.name } as never;
      },
      removeStack: async (id: number) => {
        removed.push(id);
        return "removed" as const;
      },
    };
    const res = await applySwarmAddonStack(client, createPlan, {
      approvedHash: stackPlanHash(createPlan),
      compose: ADDON_COMPOSE,
    });
    expect(res).toEqual({ applied: true, stackId: 77 });
    expect(created).toEqual(["opscrew-gitea"]);

    const existingStacks = [
      { id: 77, name: "opscrew-gitea", status: 1, envKeys: [], deploymentStatus: [] },
    ];
    const reusePlan = planSwarmAddonStack(
      { stacks: existingStacks, existingCompose: ADDON_COMPOSE },
      {
        app: "blog",
        addon: "gitea",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: ADDON_COMPOSE,
      },
    );
    expect(reusePlan.changes[0]).toMatchObject({
      id: "addon-stack",
      state: "in-place",
      params: { action: "reuse", name: "opscrew-gitea", stackId: 77 },
    });

    const keepPlan = planSwarmAddonStack(
      {
        stacks: existingStacks,
        existingCompose: ADDON_COMPOSE,
        usedByOtherStacks: ["opscrew-blog"],
      },
      {
        app: "shop",
        addon: "gitea",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "remove",
      },
    );
    expect(keepPlan.changes[0]).toMatchObject({
      id: "addon-stack",
      state: "in-place",
      params: { action: "keep", name: "opscrew-gitea", usedBy: ["opscrew-blog"] },
    });
    expect(keepPlan.changes[0]?.reason).toContain("opscrew-blog");
    expect(
      await applySwarmAddonStack(client, keepPlan, {
        approvedHash: stackPlanHash(keepPlan),
        allowDestroy: true,
      }),
    ).toEqual({ applied: false });
    expect(removed).toEqual([]);

    const removePlan = planSwarmAddonStack(
      {
        stacks: existingStacks,
        existingCompose: ADDON_COMPOSE,
        usedByOtherStacks: [],
      },
      {
        app: "blog",
        addon: "gitea",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "remove",
      },
    );
    expect(removePlan.changes[0]).toMatchObject({
      id: "addon-stack",
      state: "change",
      params: { action: "remove", name: "opscrew-gitea", stackId: 77 },
    });
    await expect(
      applySwarmAddonStack(client, removePlan, {
        approvedHash: stackPlanHash(removePlan),
        allowDestroy: false,
      }),
    ).rejects.toThrow(/allowDestroy/);
    expect(
      await applySwarmAddonStack(client, removePlan, {
        approvedHash: stackPlanHash(removePlan),
        allowDestroy: true,
      }),
    ).toEqual({ applied: true, stackId: 77, removed: true });
    expect(removed).toEqual([77]);
  });

  it("blocks overwriting or removing a user-owned stack missing the OpsCrew marker", () => {
    const blocked = planSwarmAddonStack(
      {
        stacks: [{ id: 88, name: "opscrew-beszel", status: 1, envKeys: [], deploymentStatus: [] }],
        existingCompose: 'version: "3.8"\nservices:\n  custom:\n    image: alpine\n',
      },
      {
        app: "shop",
        addon: "beszel",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "remove",
      },
    );
    expect(blocked.changes[0]?.state).toBe("blocked");
    expect(blocked.changes[0]?.reason).toContain("not created by OpsCrew");
  });

  it("fails closed on missing/empty add-on envKeys (B3) and updates existing managed stacks in place when compose changes (L3)", async () => {
    const WITH_ENV = `${SWARM_ADDON_MANAGED_MARKER}\nversion: "3.8"\nservices:\n  grafana:\n    image: grafana/grafana:13.3.0\n    environment:\n      GF_SECURITY_ADMIN_PASSWORD: "\${OPSCREW_GRAFANA_PASSWORD}"\n`;
    const UPDATED_ENV = `${SWARM_ADDON_MANAGED_MARKER}\nversion: "3.8"\nservices:\n  grafana:\n    image: grafana/grafana:13.4.0\n    environment:\n      GF_SECURITY_ADMIN_PASSWORD: "\${OPSCREW_GRAFANA_PASSWORD}"\n`;

    const createPlan = planSwarmAddonStack(
      { stacks: [] },
      {
        app: "shop",
        addon: "monitoring",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: WITH_ENV,
      },
    );
    const updated: { id: number; env: readonly { name: string; value: string }[] }[] = [];
    const client = {
      createSwarmStringStack: async () => ({ id: 99, name: "opscrew-monitoring" }) as never,
      updateStringStack: async (
        id: number,
        _eid: number,
        input: { env: readonly { name: string; value: string }[] },
      ) => {
        updated.push({ id, env: input.env });
        return { id, name: "opscrew-monitoring" } as never;
      },
      removeStack: async () => "removed" as const,
    };

    // B3: refuses missing or empty OPSCREW_GRAFANA_PASSWORD
    await expect(
      applySwarmAddonStack(client, createPlan, {
        approvedHash: stackPlanHash(createPlan),
        compose: WITH_ENV,
        env: {},
      }),
    ).rejects.toThrow(/missing required environment value \(OPSCREW_GRAFANA_PASSWORD\)/);
    await expect(
      applySwarmAddonStack(client, createPlan, {
        approvedHash: stackPlanHash(createPlan),
        compose: WITH_ENV,
        env: { OPSCREW_GRAFANA_PASSWORD: "" },
      }),
    ).rejects.toThrow(/OPSCREW_GRAFANA_PASSWORD/);

    // L3: when compose changes on an existing managed stack, plans action "update" and calls updateStringStack
    const updatePlan = planSwarmAddonStack(
      {
        stacks: [
          { id: 99, name: "opscrew-monitoring", status: 1, envKeys: [], deploymentStatus: [] },
        ],
        existingCompose: WITH_ENV,
      },
      {
        app: "shop",
        addon: "monitoring",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: UPDATED_ENV,
      },
    );
    expect(updatePlan.changes[0]).toMatchObject({
      id: "addon-stack",
      state: "change",
      params: { action: "update", name: "opscrew-monitoring", stackId: 99 },
    });
    const res = await applySwarmAddonStack(client, updatePlan, {
      approvedHash: stackPlanHash(updatePlan),
      compose: UPDATED_ENV,
      env: { OPSCREW_GRAFANA_PASSWORD: "real-secret-value" },
    });
    expect(res).toEqual({ applied: true, stackId: 99 });
    expect(updated).toEqual([
      { id: 99, env: [{ name: "OPSCREW_GRAFANA_PASSWORD", value: "real-secret-value" }] },
    ]);
  });

  it("makes an add-on's Swarm secrets before its stack, by the names the plan holds, and removes them with it", async () => {
    const value = `${"v".repeat(24)}-${Date.now()}`;
    const name = `opscrew-gitea-admin-password-${sha256Hex(value).slice(0, 12)}`;
    const old = "opscrew-gitea-admin-password-0123456789ab";
    const stacks = [
      { id: 77, name: "opscrew-gitea", status: 1, envKeys: [], deploymentStatus: [] },
    ];
    const desired = {
      app: "shop",
      addon: "gitea" as const,
      environmentId: 3,
      swarmId: "swarm-1",
      action: "install" as const,
      compose: ADDON_COMPOSE,
      secretNames: [name],
    };
    const said: string[] = [];
    const live = [{ name: old, addon: "gitea" }];
    const client = {
      createSwarmStringStack: async () => ({ id: 77 }) as never,
      updateStringStack: async () => {
        said.push("update");
        return { id: 77 } as never;
      },
      removeStack: async () => {
        said.push("remove stack");
        return "removed" as const;
      },
      listSwarmAddonSecrets: async () => live,
      createSwarmAddonSecret: async (_id: number, input: { name: string; value: string }) => {
        expect(input.value).toBe(value);
        said.push(`create ${input.name}`);
      },
      removeSwarmSecret: async (_id: number, secret: string) => {
        said.push(`remove ${secret}`);
        return "removed" as const;
      },
    };
    const found = {
      stacks,
      existingCompose: `${ADDON_COMPOSE}# older\n`,
      secretNames: live.map((secret) => secret.name),
    };
    const plan = planSwarmAddonStack(found, desired);
    expect(plan.changes[0]?.params).toMatchObject({ secretNames: [name], oldSecretNames: [old] });
    expect(JSON.stringify(plan)).not.toContain(value);
    // It has another project's settings: it stays, with the reason.
    expect(
      planSwarmAddonStack(found, { ...desired, keep: { reason: "Another's." } }).changes[0],
    ).toMatchObject({
      state: "in-place",
      reason: "Another's.",
      params: { action: "reuse", differs: true },
    });

    const approved = { approvedHash: stackPlanHash(plan), compose: ADDON_COMPOSE, env: {} };
    for (const secrets of [{}, { [name]: "another" }]) {
      await expect(
        applySwarmAddonStack(client, plan, { ...approved, secrets }),
      ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    }
    expect(said).toEqual([]);
    await applySwarmAddonStack(client, plan, { ...approved, secrets: { [name]: value } });
    expect(said).toEqual([`create ${name}`, "update", `remove ${old}`]);

    said.length = 0;
    const { compose: _compose, secretNames: _names, ...rest } = desired;
    const removal = planSwarmAddonStack(found, { ...rest, action: "remove" });
    await applySwarmAddonStack(client, removal, {
      approvedHash: stackPlanHash(removal),
      allowDestroy: true,
    });
    expect(said).toEqual(["remove stack", `remove ${old}`]);

    // A service uses it for a while after Portainer has answered; one that stays in use is said.
    for (const [free, left] of [
      [3, undefined],
      [99, [old]],
    ] as const) {
      let tries = 0;
      const pauses: number[] = [];
      const busy = {
        ...client,
        removeSwarmSecret: async () => {
          tries += 1;
          return tries < free ? ("in-use" as const) : ("removed" as const);
        },
      };
      const result = await applySwarmAddonStack(busy, plan, {
        ...approved,
        secrets: { [name]: value },
        sleep: async (ms) => {
          pauses.push(ms);
        },
      });
      expect(result.leftSecrets).toEqual(left);
      expect(tries).toBe(Math.min(free, 10));
      expect(pauses).toHaveLength(tries - 1);
    }
  });

  it("binds the apps that share the stack and what stays to the plan's hash", async () => {
    const kept = "opscrew-gitea-admin-password-0123456789ab";
    const compose = `${ADDON_COMPOSE}    environment:\n      A: "\${GITEA_SECRET_KEY}"\n      B: "\${GITEA_ROOT_URL}"\n`;
    const found = {
      stacks: [{ id: 77, name: "opscrew-gitea", status: 1, envKeys: [], deploymentStatus: [] }],
      existingCompose: ADDON_COMPOSE,
      secretNames: [kept],
    };
    const desired = {
      app: "shop",
      addon: "gitea" as const,
      environmentId: 3,
      swarmId: "swarm-1",
      action: "install" as const,
      compose,
      keptSecretNames: [kept],
      keptEnvKeys: ["GITEA_SECRET_KEY"],
      notes: ["Set up by opscrew-blog"],
    };
    const plan = planSwarmAddonStack({ ...found, usedByOtherStacks: ["opscrew-docs"] }, desired);
    expect(plan.changes[0]?.params).toMatchObject({
      action: "update",
      keptSecretNames: [kept],
      keptEnvKeys: ["GITEA_SECRET_KEY"],
      usedBy: ["opscrew-docs"],
      notes: ["Set up by opscrew-blog"],
    });
    expect(plan.changes[0]?.params).not.toHaveProperty("oldSecretNames");
    expect(stackPlanHash(plan)).not.toBe(stackPlanHash(planSwarmAddonStack(found, desired)));
    const sent: unknown[] = [];
    await applySwarmAddonStack(
      {
        createSwarmStringStack: async () => ({ id: 77 }) as never,
        removeStack: async () => "removed" as const,
        updateStringStack: async (_id: number, _env: number, input: unknown) => {
          sent.push(input);
          return { id: 77 } as never;
        },
      },
      plan,
      {
        approvedHash: stackPlanHash(plan),
        compose,
        env: { GITEA_ROOT_URL: "https://git.example.com/" },
      },
    );
    expect(sent).toEqual([
      {
        compose,
        env: [{ name: "GITEA_ROOT_URL", value: "https://git.example.com/" }],
        prune: true,
        keepEnv: ["GITEA_SECRET_KEY"],
      },
    ]);
  });
});

describe("planSwarmScalerStack (Feature 113, T11323)", () => {
  const VALID_COMPOSE = [
    SWARM_SCALER_MANAGED_MARKER,
    'version: "3.8"',
    "services:",
    "  scale-gate:",
    "    image: node:24-alpine",
    "    read_only: true",
    "    cap_drop:",
    "      - ALL",
    "    deploy:",
    "      placement:",
    "        constraints:",
    "          - node.id == a1b2c3d4e5f6g7h8i9j0k1l2m",
    "          - node.role == manager",
    "networks:",
    "  scaler_internal:",
    "    driver: overlay",
    "    internal: true",
  ].join("\n");
  const RECIPE_SHA = "a".repeat(64);

  it("plans a separate static non-Git stack opscrew-<app>-scaler binding immutable Swarm config hashes into stackPlanHash", () => {
    const plan = planSwarmScalerStack(
      { stacks: [] },
      {
        app: "shop",
        environment: "prod",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        allowScaleInRemoval: true,
        compose: VALID_COMPOSE,
        recipeSha256: RECIPE_SHA,
        configs: [{ name: "opscrew-shop-scaler-recipe-aaaaaaaaaaaa", sha256: RECIPE_SHA }],
      },
    );

    expect(plan.purpose).toBe("scaler");
    expect(plan.changes[0]).toMatchObject({
      id: "scaler-stack",
      state: "change",
      params: {
        action: "create",
        name: swarmScalerStackName("shop"),
        confirmPhrase: "shop-prod",
        allowScaleInRemoval: true,
        requiresAllowDestroy: true,
        recipeSha256: RECIPE_SHA,
      },
    });

    // Changing recipeSha256 changes stackPlanHash
    const changed = planSwarmScalerStack(
      { stacks: [] },
      {
        app: "shop",
        environment: "prod",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        allowScaleInRemoval: true,
        compose: VALID_COMPOSE,
        recipeSha256: "b".repeat(64),
        configs: [{ name: "opscrew-shop-scaler-recipe-bbbbbbbbbbbb", sha256: "b".repeat(64) }],
      },
    );
    expect(stackPlanHash(changed)).not.toBe(stackPlanHash(plan));
  });

  it("refuses PORTAINER_API_KEY, published ports, missing hardening, and unmanaged stack collisions", () => {
    expect(() =>
      planSwarmScalerStack(
        { stacks: [] },
        {
          app: "shop",
          environment: "prod",
          environmentId: 3,
          swarmId: "swarm-1",
          action: "install",
          compose: `${VALID_COMPOSE}\n    environment:\n      PORTAINER_API_KEY: bad\n`,
          recipeSha256: RECIPE_SHA,
        },
      ),
    ).toThrow(/PORTAINER_API_KEY/);

    expect(() =>
      planSwarmScalerStack(
        { stacks: [] },
        {
          app: "shop",
          environment: "prod",
          environmentId: 3,
          swarmId: "swarm-1",
          action: "install",
          compose: `${VALID_COMPOSE}\n    ports:\n      - "8080:8080"\n`,
          recipeSha256: RECIPE_SHA,
        },
      ),
    ).toThrow(/zero ports/);

    const blocked = planSwarmScalerStack(
      {
        stacks: [{ id: 91, name: "opscrew-shop-scaler" }],
        existingCompose: 'version: "3.8"\nservices:\n  user:\n    image: alpine\n',
      },
      {
        app: "shop",
        environment: "prod",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: VALID_COMPOSE,
        recipeSha256: RECIPE_SHA,
      },
    );
    expect(blocked.changes[0]?.state).toBe("blocked");

    // L2: missing existingCompose on an existing stack also blocks instead of overwriting
    const blockedUnread = planSwarmScalerStack(
      {
        stacks: [{ id: 91, name: "opscrew-shop-scaler" }],
      },
      {
        app: "shop",
        environment: "prod",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: VALID_COMPOSE,
        recipeSha256: RECIPE_SHA,
      },
    );
    expect(blockedUnread.changes[0]?.state).toBe("blocked");

    // L2: unchanged compose returns in-place / noop (no delete+recreate churn)
    const unchanged = planSwarmScalerStack(
      {
        stacks: [{ id: 91, name: "opscrew-shop-scaler" }],
        existingCompose: VALID_COMPOSE,
      },
      {
        app: "shop",
        environment: "prod",
        environmentId: 3,
        swarmId: "swarm-1",
        action: "install",
        compose: VALID_COMPOSE,
        recipeSha256: RECIPE_SHA,
      },
    );
    expect(unchanged.changes[0]).toMatchObject({
      state: "in-place",
      params: { action: "noop", stackId: 91 },
    });
  });
});
