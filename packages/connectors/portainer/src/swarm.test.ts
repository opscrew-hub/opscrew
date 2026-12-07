import { randomBytes } from "node:crypto";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { type FakePortainerOptions, fakeClock } from "./__fixtures__/fake-portainer";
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
import { type DesiredStacks, planStacks, planStackTeardown, stackPlanHash } from "./plan";

const KEY = randomBytes(32);
const SWARM_ID = "jpofkc0i9uo9wtx1zesuk649w";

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
    const w = swarmWorld({
      containers: [{ EndpointId: 3, project: "traefik", running: true, ports: [80, 443] }],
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
      swarm: { id: SWARM_ID, nodes: 3, managers: 1 },
    });
    expect(facts.swarmServices).toHaveLength(1);
    expect(facts.publishedPorts).toContainEqual({ port: 80, project: "traefik" });
    expect(facts.publishedPorts).toContainEqual({ port: 443, project: "traefik" });

    // Port conflict detection automatically catches ports held by another Swarm service.
    const plan = planStacks(facts, bound(secrets(), { ports: [80, 443] }));
    expect(plan.findings.some((f) => f.code === "ports-taken")).toBe(true);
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
});
