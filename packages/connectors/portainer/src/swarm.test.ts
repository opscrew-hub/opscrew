import { randomBytes } from "node:crypto";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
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
  return desired({ valueFingerprints: fingerprintsFor(KEY, s), ...overrides });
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
    expect(plan.changes[1]?.params).toEqual({
      action: "create",
      configs: [`${caddy.name}=${caddy.sha256}`],
    });
    const hash = stackPlanHash(plan);
    const apply = (swarmConfigs: Record<string, string>) =>
      applyStackPlan(admin, plan, {
        approvedHash: hash,
        secrets: s,
        valueKey: KEY,
        swarmConfigs,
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
      only({ action: "remove" }),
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
