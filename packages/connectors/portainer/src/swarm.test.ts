import { randomBytes } from "node:crypto";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  FAKE_NODE,
  type FakeEnvironment,
  type FakePortainerOptions,
  fakeClock,
} from "./__fixtures__/fake-portainer";
import {
  world as baseWorld,
  CONNECTOR_COMPOSE,
  desired,
  fingerprintsFor,
  secrets,
} from "./__fixtures__/scenario";
import { applyStackPlan } from "./apply";
import { inspectPortainer } from "./inspect";
import { opscrewStackNames } from "./names";
import {
  type DesiredStacks,
  planStacks,
  planStackTeardown,
  type StackChange,
  type StackPlan,
  stackPlanHash,
} from "./plan";

const KEY = randomBytes(32);
const SWARM_ID = "jpofkc0i9uo9wtx1zesuk649w";
const NODE_ID = "x7g2m9k4p1q8r5t3v6w0y2z4a";
/** The Swarm stack file provision commits to the deploy branch (bound by its SHA-256). */
const STACK_FILE = "services:\n  app:\n    image: nginx\n";

function swarmWorld(options: FakePortainerOptions = {}) {
  return baseWorld(
    {
      environments: [
        {
          Id: 3,
          Name: "swarm-prod",
          Type: 2,
          Status: 1,
          swarm: true,
          swarmId: SWARM_ID,
          swarmNodeId: NODE_ID,
          swarmManager: true,
          swarmNodes: 3,
          swarmManagers: 1,
          arch: "x86_64",
          dockerVersion: "29.0.0",
          users: [2],
        },
      ],
      ...options,
    },
    KEY,
  );
}

function bound(
  s: Parameters<typeof fingerprintsFor>[1],
  overrides: Partial<DesiredStacks> = {},
): DesiredStacks {
  return desired({
    valueFingerprints: fingerprintsFor(KEY, s),
    stackSha256: sha256Hex(STACK_FILE),
    ...overrides,
  });
}

describe("Portainer Docker Swarm support (feature 075)", () => {
  it("still refuses Swarm environments by default when allowSwarm is omitted", async () => {
    const w = swarmWorld();
    const facts = await inspectPortainer(w.client("admin"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
    });
    expect(facts.findings).toHaveLength(1);
    expect(facts.findings[0]?.code).toBe("environment-type");
    expect(facts.findings[0]?.message).toContain("Docker Swarm");
  });

  it("inspects an active Swarm manager cleanly when allowSwarm is true", async () => {
    // Swarm publishes a service's ports through its routing mesh: no container shows them.
    const w = swarmWorld({
      swarmServices: [{ EndpointId: 3, name: "traefik_proxy", stack: "traefik", ports: [80, 443] }],
    });
    const facts = await inspectPortainer(w.client("admin"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });

    expect(facts.findings).toEqual([]);
    expect(facts.environment).toEqual({
      id: 3,
      name: "swarm-prod",
      arch: "amd64",
      dockerVersion: "29.0.0",
      swarm: { id: SWARM_ID, nodeId: NODE_ID, nodes: 3, managers: 1 },
    });
    expect(facts.swarmServices).toHaveLength(1);
    expect(facts.publishedPorts).toContainEqual({ port: 80, project: "traefik" });
    expect(facts.publishedPorts).toContainEqual({ port: 443, project: "traefik" });

    // Ports only a Swarm service holds block the app stack's.
    const plan = planStacks(facts, bound(secrets(), { ports: [80, 443] }));
    expect(plan.findings.map((f) => f.code)).toEqual(["ports-taken"]);
    expect(plan.findings[0]?.message).toContain("by traefik");
  });

  it("refuses a stack name a `docker stack deploy` outside Portainer already uses", async () => {
    const w = swarmWorld({
      swarmServices: [
        { EndpointId: 3, name: "opscrew-shop_app", stack: "opscrew-shop", ports: [] },
        { EndpointId: 3, name: "opscrew-shop_db", stack: "opscrew-shop", ports: [] },
      ],
    });
    const facts = await inspectPortainer(w.client("admin"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    expect(facts.stacks).toEqual([]);

    const plan = planStacks(facts, bound(secrets()));
    expect(plan.findings.map((f) => f.code)).toEqual(["swarm-stack-name-taken"]);
    expect(plan.findings[0]?.message).toContain(
      '2 Swarm services on the environment belong to a stack named "opscrew-shop"',
    );
    expect(plan.changes.find((change) => change.id === "app-stack")?.state).toBe("blocked");
  });

  it("refuses a Swarm worker node with swarm-worker-node finding", async () => {
    const w = swarmWorld({
      environments: [
        {
          Id: 3,
          Name: "swarm-worker",
          Type: 2,
          Status: 1,
          swarm: true,
          swarmManager: false,
          arch: "x86_64",
          dockerVersion: "29.0.0",
          users: [2],
        },
      ],
    });
    const facts = await inspectPortainer(w.client("admin"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    expect(facts.findings).toHaveLength(1);
    expect(facts.findings[0]?.code).toBe("swarm-worker-node");
    expect(facts.findings[0]?.message).toContain("worker node");
  });

  it("refuses a Swarm with more than one manager, or a manager that reports no node id", async () => {
    const env = (extra: Partial<FakeEnvironment>) => ({
      environments: [
        {
          Id: 3,
          Name: "swarm-prod",
          Type: 2,
          Status: 1 as const,
          swarm: true,
          swarmId: SWARM_ID,
          swarmNodeId: NODE_ID,
          arch: "x86_64",
          dockerVersion: "29.0.0",
          users: [2],
          ...extra,
        },
      ],
    });
    const findings = async (extra: Partial<FakeEnvironment>) => {
      const facts = await inspectPortainer(swarmWorld(env(extra)).client("admin"), {
        environmentId: 3,
        names: opscrewStackNames("shop"),
        allowSwarm: true,
      });
      return facts.findings;
    };

    // Another manager could answer the next plan and move the data to its empty volume.
    const managers = await findings({ swarmManagers: 2 });
    expect(managers.map((item) => item.code)).toEqual(["swarm-managers"]);
    expect(managers[0]?.message).toBe(
      'The Docker Swarm of environment "swarm-prod" has 2 managers; OpsCrew deploys only to a Swarm with one manager for now.',
    );
    expect(managers[0]?.hint).toContain("docker node demote");
    expect(managers[0]?.hint).toContain("standalone Docker environment");

    // Without the node's id, OpsCrew cannot keep the data on one node.
    const nodeless = await findings({ swarmNodeId: "" });
    expect(nodeless.map((item) => item.code)).toEqual(["swarm-node-id-missing"]);
    expect(nodeless[0]?.message).toContain('environment "swarm-prod"');

    expect(await findings({ swarmManagers: 1 })).toEqual([]);
  });

  it("makes a refused read of the Swarm configs a finding, not every config missing", async () => {
    const w = swarmWorld({
      override: (call) =>
        call.method === "GET" && call.path === "/api/endpoints/3/docker/configs"
          ? { status: 403, body: { message: "Access denied to resource" } }
          : undefined,
    });
    const facts = await inspectPortainer(w.client("admin"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    expect(facts.swarmConfigs).toBeUndefined();
    expect(facts.findings.map((item) => item.code)).toEqual(["access-denied"]);
    expect(facts.findings[0]?.message).toContain("list the environment's Swarm configs");
  });

  it("reads Swarm cluster ID and services directly through client methods", async () => {
    const w = swarmWorld();
    const admin = w.client("admin");
    const info = await admin.dockerInfo(3);
    expect(info.swarmActive).toBe(true);
    expect(info.swarmControlAvailable).toBe(true);
    expect(info.swarmId).toBe(SWARM_ID);
    expect(info.swarmNodes).toBe(3);
    expect(info.swarmManagers).toBe(1);

    expect(await admin.swarmInfo(3)).toEqual({ id: SWARM_ID });
    expect(await admin.listSwarmServices(3)).toEqual([]);

    await expect(
      admin.createSwarmStringStack(3, "   ", {
        name: "opscrew-shop",
        compose: CONNECTOR_COMPOSE,
        env: [],
      }),
    ).rejects.toThrow(OpsCrewError);
  });

  it("plans, creates, updates with Prune=true, and tears down Swarm stacks under hash-bound approval", async () => {
    const w = swarmWorld();
    const admin = w.client("admin");
    const s = secrets();
    const clock = fakeClock();

    // 1. Inspect & plan Swarm setup
    const facts1 = await inspectPortainer(admin, {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    const plan1 = planStacks(facts1, bound(s));
    expect(plan1.findings).toEqual([]);
    expect(plan1.swarmId).toBe(SWARM_ID);
    const hash1 = stackPlanHash(plan1);

    // Tampering with swarmId breaks the plan hash!
    await expect(
      applyStackPlan(
        admin,
        { ...plan1, swarmId: "different-swarm-id" },
        {
          approvedHash: hash1,
          secrets: s,
          valueKey: KEY,
          stackFile: STACK_FILE,
          wait: { now: clock.now, sleep: clock.sleep },
        },
      ),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // No secret values appear in the Swarm plan JSON.
    const serializedPlan = JSON.stringify(plan1);
    expect(serializedPlan).not.toContain(s.env.DATABASE_URL);
    expect(serializedPlan).not.toContain(s.tunnelToken);
    expect(serializedPlan).not.toContain(s.webhookId);

    // 2. Apply approved Swarm plan
    const applied1 = await applyStackPlan(admin, plan1, {
      approvedHash: hash1,
      secrets: s,
      valueKey: KEY,
      stackFile: STACK_FILE,
      wait: { now: clock.now, sleep: clock.sleep },
    });
    expect(applied1.applied).toEqual(["registry", "app-stack", "updater-stack"]);
    const createdStacks = w.fake.state.stacks.filter((st) => st.Id !== w.decoy.Id);
    expect(createdStacks).toHaveLength(2);
    for (const stack of createdStacks) {
      expect(stack.Type).toBe(1);
      expect(stack.swarmId).toBe(SWARM_ID);
    }

    // Verify Swarm create routes were called (never standalone create routes).
    const postPaths = w.fake.calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(postPaths).toContain("/api/stacks/create/swarm/repository");
    expect(postPaths).toContain("/api/stacks/create/swarm/string");
    expect(postPaths.some((p) => p.includes("/standalone/"))).toBe(false);

    // 3. Update Swarm stack (rotate a planned env value) and confirm Prune: true is sent!
    const s2 = {
      ...s,
      env: { ...s.env, DATABASE_URL: "postgres://app:rotated@db:5432/shop" },
    };
    const facts2 = await inspectPortainer(admin, {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    const plan2 = planStacks(facts2, bound(s2, { record: applied1.record }));
    expect(plan2.swarmId).toBe(SWARM_ID);
    const applied2 = await applyStackPlan(admin, plan2, {
      approvedHash: stackPlanHash(plan2),
      secrets: s2,
      valueKey: KEY,
      stackFile: STACK_FILE,
      wait: { now: clock.now, sleep: clock.sleep },
    });
    expect(applied2.applied).toContain("app-stack");
    const appStack = w.fake.state.stacks.find((st) => st.Name === "opscrew-shop");
    expect(appStack?.lastPrune).toBe(true);

    // 4. Teardown removes recorded Swarm stacks cleanly.
    const facts3 = await inspectPortainer(admin, {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    const teardown = planStackTeardown(facts3, applied2.record, {
      app: "shop",
      deleteData: false,
    });
    const torn = await applyStackPlan(admin, teardown, {
      approvedHash: stackPlanHash(teardown),
      secrets: { env: {} },
      valueKey: KEY,
      wait: { now: clock.now, sleep: clock.sleep },
    });
    expect(torn.record.stacks).toEqual([]);
    // Only the untouched decoy stack remains.
    expect(w.fake.state.stacks.map((st) => st.Id)).toEqual([w.decoy.Id]);
  });

  it("creates the app stack's external configs before the stack, bound to their SHA-256, and never changes another's", async () => {
    const caddyfile = ":80 {\n  reverse_proxy app:3000\n}\n";
    const crontab = "0 3 * * * bin/nightly\n";
    const config = (key: string, content: string) => ({
      name: `opscrew-shop-${key}-${sha256Hex(content).slice(0, 12)}`,
      sha256: sha256Hex(content),
    });
    const [caddy, cron] = [config("caddyfile", caddyfile), config("crontab", crontab)];
    // The crontab's config is there already, with the same content.
    const w = swarmWorld({ swarmConfigs: [{ EndpointId: 3, name: cron.name, content: crontab }] });
    const admin = w.client("admin");
    const s = secrets();
    const clock = fakeClock();
    const inspect = (client = admin) =>
      inspectPortainer(client, {
        environmentId: 3,
        names: opscrewStackNames("shop"),
        allowSwarm: true,
      });

    const facts = await inspect();
    expect(facts.swarmConfigs).toEqual([cron]);
    const plan = planStacks(facts, bound(s, { swarmConfigs: [caddy, cron] }));
    expect(plan.findings).toEqual([]);
    expect(plan.changes.map((change) => change.id)).toEqual([
      "registry",
      "swarm-configs",
      "app-stack",
      "updater-stack",
    ]);
    // Each config is labelled with the app, and the label is in the plan's hash.
    expect(plan.changes[1]?.params).toEqual({
      action: "create",
      configs: [`${caddy.name}=${caddy.sha256}`],
      label: "opscrew.app=shop",
    });
    const hash = stackPlanHash(plan);
    const apply = (swarmConfigs: Record<string, string>) =>
      applyStackPlan(admin, plan, {
        approvedHash: hash,
        secrets: s,
        valueKey: KEY,
        swarmConfigs,
        stackFile: STACK_FILE,
        wait: { now: clock.now, sleep: clock.sleep },
      });

    // Content other than the plan's, or none, changes nothing.
    const before = w.fake.calls.length;
    await expect(apply({ [caddy.name]: `${caddyfile}# changed\n` })).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
    await expect(apply({})).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(w.fake.calls.slice(before).filter((call) => call.method !== "GET")).toEqual([]);

    const applied = await apply({ [caddy.name]: caddyfile });
    expect(applied.applied).toEqual(["registry", "swarm-configs", "app-stack", "updater-stack"]);
    const posts = w.fake.calls.filter((call) => call.method === "POST").map((call) => call.path);
    expect(posts.indexOf("/api/endpoints/3/docker/configs/create")).toBeGreaterThanOrEqual(0);
    expect(posts.indexOf("/api/endpoints/3/docker/configs/create")).toBeLessThan(
      posts.indexOf("/api/stacks/create/swarm/repository"),
    );
    expect(w.fake.state.swarmConfigs).toContainEqual({
      EndpointId: 3,
      name: caddy.name,
      content: caddyfile,
      labels: { "opscrew.app": "shop" },
    });

    // A config with one of the app's names and other content blocks the plan.
    const taken = swarmWorld({
      swarmConfigs: [{ EndpointId: 3, name: caddy.name, content: "other" }],
    });
    const takenPlan = planStacks(
      await inspect(taken.client("admin")),
      bound(s, { swarmConfigs: [caddy] }),
    );
    expect(takenPlan.findings.map((finding) => finding.code)).toEqual(["swarm-config-taken"]);
  });

  it("plans only the app's own configs, each once, and applies a configs change only as planned", async () => {
    const caddyfile = ":80 {\n  reverse_proxy app:3000\n}\n";
    const sha256 = sha256Hex(caddyfile);
    const caddy = { name: `opscrew-shop-caddyfile-${sha256.slice(0, 12)}`, sha256 };
    const other = { name: `opscrew-blog-caddyfile-${sha256.slice(0, 12)}`, sha256 };
    const w = swarmWorld();
    const admin = w.client("admin");
    const s = secrets();
    const clock = fakeClock();
    const facts = await inspectPortainer(admin, {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });

    // Another app's config, or one named twice, is not the app stack's to create.
    expect(() => planStacks(facts, bound(s, { swarmConfigs: [other] }))).toThrow(
      /swarmConfigs: each must be one of the app stack's configs/,
    );
    expect(() => planStacks(facts, bound(s, { swarmConfigs: [caddy, caddy] }))).toThrow(
      /swarmConfigs: each must be one of the app stack's configs/,
    );

    // A plan made by hand, approved by its own hash, still creates nothing it should not.
    const plan = planStacks(facts, bound(s, { swarmConfigs: [caddy] }));
    const change = plan.changes.find((item) => item.id === "swarm-configs");
    if (change === undefined) throw new Error("expected a swarm-configs change");
    const only = (params: StackChange["params"], onSwarm = true): StackPlan => {
      // It sends no values, so it is bound to none.
      const { swarmId: _, valuesDigest: _digest, ...rest } = plan;
      return {
        ...rest,
        ...(onSwarm ? { swarmId: SWARM_ID } : {}),
        changes: [{ ...change, params: { ...change.params, ...params } }],
      };
    };
    const before = w.fake.calls.length;
    for (const tampered of [
      only({ configs: [`${other.name}=${other.sha256}`] }),
      // Labelled with another app, a later removal would take it for that app's.
      only({ label: "opscrew.app=blog" }),
      only({ action: "update" }),
      only({}, false),
      // Only a setup plan creates configs: a teardown or a drill plan never does.
      { ...only({}), purpose: "teardown" as const },
      { ...only({}), purpose: "drill" as const },
    ]) {
      await expect(
        applyStackPlan(admin, tampered, {
          approvedHash: stackPlanHash(tampered),
          secrets: s,
          valueKey: KEY,
          swarmConfigs: { [caddy.name]: caddyfile, [other.name]: caddyfile },
          wait: { now: clock.now, sleep: clock.sleep },
        }),
      ).rejects.toThrow(/does not list \(swarm-configs\)/);
    }
    expect(w.fake.calls.slice(before).filter((call) => call.method !== "GET")).toEqual([]);
    expect(w.fake.state.swarmConfigs ?? []).toEqual([]);
  });
});

describe("Portainer Swarm cleanup and stack binding (T7514)", () => {
  const caddyV1 = "localhost:80 {\n  respond 1\n}\n";
  const caddyV2 = "localhost:80 {\n  respond 2\n}\n";
  const crontab = "0 3 * * * bin/nightly\n";
  const config = (key: string, content: string) => ({
    name: `opscrew-shop-${key}-${sha256Hex(content).slice(0, 12)}`,
    sha256: sha256Hex(content),
  });
  const v1 = config("caddyfile", caddyV1);
  const v2 = config("caddyfile", caddyV2);
  const cron = config("crontab", crontab);
  // Not the app's: another app's (whose name only starts like it), and one OpsCrew did not name.
  const blog = `opscrew-blog-caddyfile-${sha256Hex(caddyV1).slice(0, 12)}`;
  const shopping = `opscrew-shopping-caddyfile-${sha256Hex(caddyV1).slice(0, 12)}`;
  /** The label OpsCrew sets on each config it creates for the app `shop`. */
  const SHOP = { "opscrew.app": "shop" };
  // An app whose configs' names start like shop's: `opscrew-shop-api-…` (its stack stopped, so
  // none is in use), and a config named like shop's that OpsCrew did not create (no label).
  const shopApi = `opscrew-shop-api-caddyfile-${sha256Hex(caddyV1).slice(0, 12)}`;
  const handMade = `opscrew-shop-caddyfile-${sha256Hex(crontab).slice(0, 12)}`;
  const neighbours = () => [
    { EndpointId: 3, name: shopApi, content: caddyV1, labels: { "opscrew.app": "shop-api" } },
    { EndpointId: 3, name: handMade, content: crontab },
  ];

  async function deployed(options: FakePortainerOptions = {}) {
    const w = swarmWorld(options);
    const admin = w.client("admin");
    const s = secrets();
    const clock = fakeClock();
    const wait = { now: clock.now, sleep: clock.sleep };
    const inspect = () =>
      inspectPortainer(admin, {
        environmentId: 3,
        names: opscrewStackNames("shop"),
        allowSwarm: true,
      });
    const first = planStacks(await inspect(), bound(s, { swarmConfigs: [v1] }));
    const applied = await applyStackPlan(admin, first, {
      approvedHash: stackPlanHash(first),
      secrets: s,
      valueKey: KEY,
      swarmConfigs: { [v1.name]: caddyV1 },
      stackFile: STACK_FILE,
      wait,
    });
    return { w, admin, s, wait, inspect, record: applied.record };
  }

  /** The non-GET calls since `from`. */
  const changesSince = (w: ReturnType<typeof swarmWorld>, from: number) =>
    w.fake.calls.slice(from).filter((call) => call.method !== "GET");

  it("binds the stack file's SHA-256 into the plan, and apply refuses other content before any call", async () => {
    const w = swarmWorld();
    const admin = w.client("admin");
    const s = secrets();
    const clock = fakeClock();
    const facts = await inspectPortainer(admin, {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    const plan = planStacks(facts, bound(s));
    const app = plan.changes.find((change) => change.id === "app-stack");
    expect(app?.params.stackSha256).toBe(sha256Hex(STACK_FILE));
    // Another file is another plan.
    const other = planStacks(facts, bound(s, { stackSha256: sha256Hex(`${STACK_FILE}#\n`) }));
    expect(stackPlanHash(other)).not.toBe(stackPlanHash(plan));

    // A Swarm plan is always bound to its stack file; a standalone one never carries it.
    const { stackSha256: _, ...unbound } = bound(s);
    expect(() => planStacks(facts, unbound)).toThrow(/stack file's SHA-256/);
    const standaloneFacts = await baseWorld({}, KEY).inspect();
    expect(() => planStacks(standaloneFacts, bound(s))).toThrow(
      /only for a Docker Swarm environment/,
    );

    const apply = (p: StackPlan, stackFile?: string) =>
      applyStackPlan(admin, p, {
        approvedHash: stackPlanHash(p),
        secrets: s,
        valueKey: KEY,
        ...(stackFile !== undefined && { stackFile }),
        wait: { now: clock.now, sleep: clock.sleep },
      });
    // A plan made by hand without the binding, approved by its own hash, deploys nothing either.
    const handMade: StackPlan = {
      ...plan,
      changes: plan.changes.map((change) => {
        if (change.id !== "app-stack") return change;
        const { stackSha256: _sha, ...params } = change.params;
        return { ...change, params };
      }),
    };
    const before = w.fake.calls.length;
    await expect(apply(plan, `${STACK_FILE}# changed\n`)).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
      message: expect.stringContaining("Swarm stack's file"),
    });
    await expect(apply(plan)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(apply(handMade, STACK_FILE)).rejects.toThrow(/does not list \(app-stack\)/);
    expect(changesSince(w, before)).toEqual([]);

    const applied = await apply(plan, STACK_FILE);
    expect(applied.applied).toContain("app-stack");
  });

  it("removes the app's configs the new stack no longer names after the stack update, leaving one still in use", async () => {
    const { w, admin, s, wait, inspect, record } = await deployed({
      swarmConfigs: [
        // Still used by a service: Docker refuses its removal.
        { EndpointId: 3, name: cron.name, content: crontab, labels: SHOP, inUse: true },
        { EndpointId: 3, name: blog, content: caddyV1, labels: { "opscrew.app": "blog" } },
        { EndpointId: 3, name: shopping, content: caddyV1, labels: { "opscrew.app": "shopping" } },
      ],
    });
    // The new stack names the new Caddyfile only; a rotated value updates the stack.
    const s2 = { ...s, env: { ...s.env, DATABASE_URL: "postgres://app:rotated@db:5432/shop" } };
    const plan = planStacks(await inspect(), bound(s2, { swarmConfigs: [v2], record }));
    expect(plan.findings).toEqual([]);
    expect(plan.changes.map((change) => [change.id, change.params.action])).toEqual([
      ["registry", "keep"],
      ["swarm-configs", "create"],
      ["app-stack", "update"],
      ["swarm-configs", "remove"],
      ["updater-stack", "keep"],
    ]);
    const removal = plan.changes[3];
    expect(removal?.params.names).toEqual([cron.name, v1.name].sort());
    expect(removal?.title).toContain("of releases before the running one");

    const from = w.fake.calls.length;
    const applied = await applyStackPlan(admin, plan, {
      approvedHash: stackPlanHash(plan),
      secrets: s2,
      valueKey: KEY,
      swarmConfigs: { [v2.name]: caddyV2 },
      stackFile: STACK_FILE,
      wait,
    });
    expect(applied.applied).toEqual(["swarm-configs", "app-stack", "swarm-configs"]);
    expect(applied.swarmConfigsInUse).toEqual([cron.name]);
    expect(w.fake.state.swarmConfigs?.map((item) => item.name).sort()).toEqual(
      [cron.name, blog, shopping, v2.name].sort(),
    );
    // After the stack update, never before it.
    const calls = changesSince(w, from).map((call) => `${call.method} ${call.path}`);
    const removed = calls.indexOf(
      `DELETE /api/endpoints/3/docker/configs/${encodeURIComponent(v1.name)}`,
    );
    expect(removed).toBeGreaterThan(calls.findIndex((call) => call.includes("/git/redeploy")));
  });

  it("keeps the configs the running release's services use, so an update that rolls back finds them", async () => {
    const caddyV0 = "localhost:80 {\n  respond 0\n}\n";
    const v0 = config("caddyfile", caddyV0);
    const { w, admin, s, wait, inspect, record } = await deployed();
    // A release before the running one: no service uses it any more.
    w.fake.state.swarmConfigs?.push({
      EndpointId: 3,
      name: v0.name,
      content: caddyV0,
      labels: SHOP,
    });
    const app = w.fake.state.stacks.find((stack) => stack.Name === "opscrew-shop");
    if (app === undefined) throw new Error("no app stack");
    // The running release's services use its Caddyfile, and a limited token sees them too.
    app.swarmConfigs = [v1.name];
    const limited = await inspectPortainer(w.client("limited"), {
      environmentId: 3,
      names: opscrewStackNames("shop"),
      allowSwarm: true,
    });
    expect(limited.swarmServices?.find((svc) => svc.stack === "opscrew-shop")?.configs).toEqual([
      v1.name,
    ]);

    const update = async (to: typeof v1, content: string) => {
      const plan = planStacks(await inspect(), bound(s, { swarmConfigs: [to], record }));
      await applyStackPlan(admin, plan, {
        approvedHash: stackPlanHash(plan),
        secrets: s,
        valueKey: KEY,
        swarmConfigs: { [to.name]: content },
        stackFile: STACK_FILE,
        wait,
      });
      return plan.changes.find((change) => change.params.action === "remove")?.params.names;
    };
    // Only the release before the running one goes; the running one's stays for a rollback.
    expect(await update(v2, caddyV2)).toEqual([v0.name]);
    const names = () => w.fake.state.swarmConfigs?.map((item) => item.name).sort();
    expect(names()).toEqual([v1.name, v2.name].sort());
    // Once the services run the new release, the next update removes the one before it.
    app.swarmConfigs = [v2.name];
    const caddyV3 = "localhost:80 {\n  respond 3\n}\n";
    const v3 = config("caddyfile", caddyV3);
    expect(await update(v3, caddyV3)).toEqual([v1.name]);
    expect(names()).toEqual([v2.name, v3.name].sort());
  });

  it("plans no removal without the new stack's configs, or without the services", async () => {
    const { s, inspect, record } = await deployed();
    const { swarmConfigs: _, ...rest } = bound(s, { record });
    const plan = planStacks(await inspect(), rest);
    expect(plan.changes.filter((change) => change.id === "swarm-configs")).toEqual([]);
    // A config one of them uses could be removed: none is when the services are unknown.
    const { swarmServices: _services, ...unread } = await inspect();
    const blind = planStacks(unread, bound(s, { swarmConfigs: [v2], record }));
    expect(blind.changes.filter((change) => change.params.action === "remove")).toEqual([]);
  });

  it("removes only the app's configs, and only on a Swarm, whatever the plan says", async () => {
    const { w, admin, s, wait, inspect, record } = await deployed({
      swarmConfigs: [
        { EndpointId: 3, name: blog, content: caddyV1, labels: { "opscrew.app": "blog" } },
        { EndpointId: 3, name: shopping, content: caddyV1, labels: { "opscrew.app": "shopping" } },
      ],
    });
    const plan = planStacks(await inspect(), bound(s, { swarmConfigs: [v1], record }));
    // Nothing of the app's is stale; another app's configs are never listed.
    expect(plan.changes.filter((change) => change.id === "swarm-configs")).toEqual([]);

    const removal: StackChange = {
      id: "swarm-configs",
      title: "Remove the Swarm configs",
      state: "change",
      params: { action: "remove", names: [v1.name] },
    };
    const only = (names: string[], onSwarm = true): StackPlan => {
      const { swarmId: _, valuesDigest: _digest, ...rest } = plan;
      return {
        ...rest,
        ...(onSwarm ? { swarmId: SWARM_ID } : {}),
        changes: [{ ...removal, params: { ...removal.params, names } }],
      };
    };
    const from = w.fake.calls.length;
    for (const tampered of [
      only([blog]),
      only([shopping]),
      only([v1.name, "opscrew-shop"]),
      only([v1.name], false),
      { ...only([v1.name]), purpose: "drill" as const },
    ]) {
      await expect(
        applyStackPlan(admin, tampered, {
          approvedHash: stackPlanHash(tampered),
          secrets: s,
          valueKey: KEY,
          wait,
        }),
      ).rejects.toThrow(/does not list \(swarm-configs\)/);
    }
    expect(changesSince(w, from)).toEqual([]);

    // The same removal of the app's own config is applied.
    const own = only([v1.name]);
    const applied = await applyStackPlan(admin, own, {
      approvedHash: stackPlanHash(own),
      secrets: s,
      valueKey: KEY,
      wait,
    });
    expect(applied.applied).toEqual(["swarm-configs"]);
    expect(w.fake.state.swarmConfigs?.map((item) => item.name).sort()).toEqual(
      [blog, shopping].sort(),
    );
  });

  it("tears down the app's configs after the stack, and its Swarm volumes with its data", async () => {
    const { w, admin, wait, inspect, record } = await deployed({
      swarmConfigs: [
        { EndpointId: 3, name: blog, content: caddyV1, labels: { "opscrew.app": "blog" } },
      ],
      // `docker stack deploy` labels a stack's volumes with its namespace, not a Compose project.
      volumes: [
        { EndpointId: 3, Name: "opscrew-shop_db-data", project: "opscrew-shop", swarm: true },
      ],
    });
    const facts = await inspect();
    expect(facts.volumes).toEqual([
      { name: "opscrew-shop_db-data", project: "opscrew-shop", nodeName: FAKE_NODE },
    ]);

    const teardown = planStackTeardown(
      facts,
      { ...record, volumes: ["opscrew-shop_db-data"] },
      { app: "shop", deleteData: true, node: FAKE_NODE },
    );
    expect(teardown.swarmId).toBe(SWARM_ID);
    expect(teardown.changes.map((change) => [change.id, change.state])).toEqual([
      ["updater-stack", "change"],
      ["volumes", "change"],
      ["app-stack", "change"],
      ["swarm-configs", "change"],
      ["registry", "change"],
    ]);
    expect(teardown.changes[3]?.params).toEqual({ action: "remove", names: [v1.name] });

    const from = w.fake.calls.length;
    const torn = await applyStackPlan(admin, teardown, {
      approvedHash: stackPlanHash(teardown),
      secrets: { env: {} },
      valueKey: KEY,
      wait,
    });
    expect(torn.applied).toContain("swarm-configs");
    expect(torn.record.volumes).toEqual([]);
    expect(w.fake.state.volumes).toEqual([]);
    expect(w.fake.state.swarmConfigs?.map((item) => item.name)).toEqual([blog]);
    const calls = changesSince(w, from).map((call) => `${call.method} ${call.path}`);
    const stackGone = calls.findIndex((call) => call.startsWith("DELETE /api/stacks/"));
    const configGone = calls.findIndex((call) => call.includes("/docker/configs/"));
    expect(stackGone).toBeGreaterThanOrEqual(0);
    expect(configGone).toBeGreaterThan(stackGone);
  });

  it("deletes the data on its own node alone, and says which copies stay on others", async () => {
    const volume = { EndpointId: 3, Name: "opscrew-shop_db-data", swarm: true } as const;
    const { w, admin, wait, inspect, record } = await deployed({
      volumes: [
        // Portainer's agents list every node's volumes, here another node's first.
        { ...volume, node: "swarm-2", project: "opscrew-shop" },
        { ...volume, node: "swarm-1", project: "opscrew-shop" },
      ],
    });
    const environment = w.fake.state.environments.find((item) => item.Id === 3);
    if (environment === undefined) throw new Error("The fake has the environment.");
    environment.Type = 2;
    environment.nodes = [
      { ID: "node-1", name: "swarm-1" },
      { ID: "node-2", name: "swarm-2" },
    ];
    const recorded = { ...record, volumes: ["opscrew-shop_db-data"] };
    const facts = await inspect();
    expect(() => planStackTeardown(facts, recorded, { app: "shop", deleteData: true })).toThrow(
      /needs the node/,
    );
    const teardown = planStackTeardown(facts, recorded, {
      app: "shop",
      deleteData: true,
      node: "swarm-1",
    });
    const change = teardown.changes.find(({ id }) => id === "volumes");
    expect(change).toMatchObject({
      state: "change",
      reason:
        "The app's data is on the node swarm-1. Volumes of its stack on other nodes are kept: opscrew-shop_db-data on swarm-2.",
      params: { names: ["opscrew-shop_db-data"], node: "swarm-1" },
    });
    // A plan that names no node is none of OpsCrew's.
    const { node: _, ...params } = change?.params ?? {};
    const anywhere: StackPlan = {
      ...teardown,
      changes: teardown.changes.map((each) => (each.id === "volumes" ? { ...each, params } : each)),
    };
    const how = { secrets: { env: {} }, valueKey: KEY, wait };
    await expect(
      applyStackPlan(admin, anywhere, { approvedHash: stackPlanHash(anywhere), ...how }),
    ).rejects.toThrow();
    await applyStackPlan(admin, teardown, { approvedHash: stackPlanHash(teardown), ...how });
    expect(w.fake.state.volumes.map(({ node }) => node)).toEqual(["swarm-2"]);
  });

  it("never plans or removes another app's configs whose names start like the app's, nor unlabelled ones", async () => {
    // An update.
    const updated = await deployed({ swarmConfigs: neighbours() });
    const facts = await updated.inspect();
    expect(facts.swarmConfigs?.find((item) => item.name === v1.name)?.app).toBe("shop");
    expect(facts.swarmConfigs?.find((item) => item.name === shopApi)?.app).toBe("shop-api");
    expect(facts.swarmConfigs?.find((item) => item.name === handMade)?.app).toBeUndefined();
    const plan = planStacks(
      facts,
      bound(updated.s, { swarmConfigs: [v2], record: updated.record }),
    );
    const removal = plan.changes.find((change) => change.params.action === "remove");
    expect(removal?.params.names).toEqual([v1.name]);
    await applyStackPlan(updated.admin, plan, {
      approvedHash: stackPlanHash(plan),
      secrets: updated.s,
      valueKey: KEY,
      swarmConfigs: { [v2.name]: caddyV2 },
      stackFile: STACK_FILE,
      wait: updated.wait,
    });
    expect(updated.w.fake.state.swarmConfigs?.map((item) => item.name).sort()).toEqual(
      [shopApi, handMade, v2.name].sort(),
    );

    // A teardown.
    const torn = await deployed({ swarmConfigs: neighbours() });
    const teardown = planStackTeardown(await torn.inspect(), torn.record, {
      app: "shop",
      deleteData: false,
    });
    expect(teardown.changes.find((change) => change.id === "swarm-configs")?.params).toEqual({
      action: "remove",
      names: [v1.name],
    });
    await applyStackPlan(torn.admin, teardown, {
      approvedHash: stackPlanHash(teardown),
      secrets: { env: {} },
      valueKey: KEY,
      wait: torn.wait,
    });
    expect(torn.w.fake.state.swarmConfigs?.map((item) => item.name).sort()).toEqual(
      [shopApi, handMade].sort(),
    );
  });

  it("refuses at apply a planned config whose live label is not the app's, before any removal", async () => {
    const { w, admin, s, wait, inspect, record } = await deployed({ swarmConfigs: neighbours() });
    const plan = planStacks(await inspect(), bound(s, { swarmConfigs: [v1], record }));
    const { swarmId: _, valuesDigest: _digest, ...rest } = plan;
    // A plan made by hand, approved by its own hash: the names pass the prefix check.
    const removing = (names: string[]): StackPlan => ({
      ...rest,
      swarmId: SWARM_ID,
      changes: [
        {
          id: "swarm-configs",
          title: "Remove the Swarm configs",
          state: "change",
          params: { action: "remove", names },
        },
      ],
    });
    const from = w.fake.calls.length;
    for (const other of [shopApi, handMade]) {
      // The app's own config first: it is not removed either.
      const tampered = removing([v1.name, other]);
      await expect(
        applyStackPlan(admin, tampered, {
          approvedHash: stackPlanHash(tampered),
          secrets: s,
          valueKey: KEY,
          wait,
        }),
      ).rejects.toThrow(new RegExp(`${other} is not labelled as the app shop's`));
    }
    expect(changesSince(w, from)).toEqual([]);
    expect(w.fake.state.swarmConfigs?.map((item) => item.name).sort()).toEqual(
      [v1.name, shopApi, handMade].sort(),
    );
  });

  it("reads a config Docker still reports in use as left, not as an error", async () => {
    const name = v1.name;
    const path = `/api/endpoints/3/docker/configs/${encodeURIComponent(name)}`;
    const answer = (status: number, message: string) =>
      swarmWorld({
        swarmConfigs: [{ EndpointId: 3, name, content: caddyV1 }],
        override: (call) =>
          call.method === "DELETE" && call.path === path
            ? { status, body: { message } }
            : undefined,
      })
        .client("admin")
        .removeSwarmConfig(3, name);
    // Docker answers 400 with "in use" (swarmkit's InvalidArgument); a 409 is read the same way.
    expect(await answer(400, `config '${name}' is in use by the following service: shop_web`)).toBe(
      "in-use",
    );
    expect(await answer(409, "config is in use")).toBe("in-use");
    await expect(answer(400, "invalid config name")).rejects.toThrow(/HTTP 400/);
    expect(await answer(404, `config ${name} not found`)).toBe("absent");

    const w = swarmWorld({ swarmConfigs: [{ EndpointId: 3, name, content: caddyV1 }] });
    expect(await w.client("admin").removeSwarmConfig(3, name)).toBe("removed");
    expect(w.fake.state.swarmConfigs).toEqual([]);
    await expect(w.client("admin").removeSwarmConfig(3, "not a name")).rejects.toThrow(
      /not a Swarm config name/,
    );
  });

  it("makes, lists and removes the add-ons' Swarm secrets, and never shows a value", async () => {
    const value = `${"v".repeat(24)}-${Date.now()}`;
    const name = "opscrew-beszel-token-0123456789ab";
    const base = "/api/endpoints/3/docker/secrets";
    const w = swarmWorld({
      override: (call) => {
        if (call.method === "GET" && call.path === base) {
          return {
            status: 200,
            body: [
              { ID: "1", Spec: { Name: name, Labels: { "dev.opscrew.addon-secret": "beszel" } } },
              { ID: "2", Spec: { Name: "somebody-elses", Labels: null } },
            ],
          };
        }
        if (call.method === "POST" && call.path === `${base}/create`) {
          return { status: 500, body: { message: `cannot store ${value}` } };
        }
        if (call.method === "DELETE" && call.path === `${base}/${name}`) {
          return { status: 400, body: { message: `secret '${name}' is in use by a service` } };
        }
        return undefined;
      },
    });
    const client = w.client("admin");
    expect(await client.listSwarmAddonSecrets(3)).toEqual([{ name, addon: "beszel" }]);
    expect(await client.removeSwarmSecret(3, name)).toBe("in-use");
    const failed = await client
      .createSwarmAddonSecret(3, { name, value, addon: "beszel" })
      .catch((error: unknown) => String(error));
    expect(failed).toContain(name);
    expect(failed).not.toContain(value);
  });
});
