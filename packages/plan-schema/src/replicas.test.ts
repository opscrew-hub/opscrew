// Feature 057: a PostgreSQL standby on a second server, `services[].replica` and
// `deployment.replicas` (T5701).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { orText } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  CLOUD_TARGET_PROVIDER_IDS,
  DeployPlanSchema,
  type PlanService,
  PlanServiceSchema,
  parseArtifact,
  postgresReplica,
  RetargetSchema,
  replicaSlot,
  replicasOn,
} from "./index";
import { toJsonSchemas } from "./json-schema";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

/** A WireGuard public key, made up at runtime. */
const key = () => randomBytes(32).toString("base64");

async function serverPlan() {
  return parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");
}

const hetzner = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "hel1",
  serverType: "cpx22",
  backups: true,
};

/**
 * The fixture's plan with its PostgreSQL (`db`) on the extra server `data` and a standby on the
 * extra server `standby`, all three on the private network.
 */
async function replicaPlan(overrides: Record<string, unknown> = {}, replica: unknown = {}) {
  const plan = await serverPlan();
  return {
    ...plan,
    servers: [
      { name: "data", target: hetzner },
      { name: "standby", target: hetzner },
    ],
    services: [
      {
        ...plan.services[0],
        server: "data",
        replica: { server: "standby", ...(replica as object) },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: key() },
        { name: "data", address: "10.200.4.2", port: 51820, publicKey: key() },
        { name: "standby", address: "10.200.4.3", port: 51820, publicKey: key() },
      ],
    },
    ...overrides,
  };
}

/** A plan without the `standby` server, for a replica on the app's server. */
function withoutStandby<T extends Awaited<ReturnType<typeof replicaPlan>>>(plan: T): T {
  return {
    ...plan,
    servers: plan.servers.slice(0, 1),
    network: { ...plan.network, members: plan.network.members.slice(0, 2) },
  };
}

function issues(result: ReturnType<typeof DeployPlanSchema.safeParse>) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

const valkey = {
  name: "cache",
  kind: "valkey",
  version: "8.1",
  memoryMb: 128,
  options: { mode: "cache" },
  reason: "The app uses ioredis.",
  licence: "BSD-3-Clause",
};

describe("services[].replica", () => {
  it("parses on a postgres service, with or without the slot's disk cap", async () => {
    const plan = DeployPlanSchema.parse(await replicaPlan());
    expect(plan.services[0]?.replica).toEqual({ server: "standby" });
    const capped = DeployPlanSchema.parse(await replicaPlan({}, { maxSlotWalKeepGb: 8 }));
    expect(capped.services[0]?.replica).toEqual({ server: "standby", maxSlotWalKeepGb: 8 });
  });

  it("accepts the app's server only after a promotion moved the primary off it", async () => {
    const promoted = (record: Record<string, unknown>) => ({
      deployment: { replicas: { db: { server: "app", major: 17, ...record } } },
    });
    // The promotion's plan: the old primary on the app's server, fenced.
    const fenced = withoutStandby(
      await replicaPlan(promoted({ fencedAt: "2026-12-02T10:00:00.000Z" }), { server: "app" }),
    );
    expect(DeployPlanSchema.parse(fenced).services[0]?.replica?.server).toBe("app");
    // The rebuild's: the old primary copied again, a standby that streams.
    const rebuilt = withoutStandby(await replicaPlan(promoted({}), { server: "app" }));
    expect(DeployPlanSchema.safeParse(rebuilt).success).toBe(true);
    // No promotion: refused.
    expect(
      issues(DeployPlanSchema.safeParse(withoutStandby(await replicaPlan({}, { server: "app" })))),
    ).toEqual([
      {
        path: "services.0.replica.server",
        message:
          "is the app's server, which holds db's standby only after opscrew db promote moved the primary off it (deployment.replicas.db then names the app's server): add a server to servers[] for the standby and name it here",
      },
    ]);
  });

  it("refuses a cap outside 1 to 1000 GB and an unknown field", async () => {
    for (const replica of [
      { maxSlotWalKeepGb: 0 },
      { maxSlotWalKeepGb: 1001 },
      { maxSlotWalKeepGb: 2.5 },
      { sync: true },
    ]) {
      const result = DeployPlanSchema.safeParse(await replicaPlan({}, replica));
      expect(result.success, JSON.stringify(replica)).toBe(false);
    }
  });

  it("refuses another kind", () => {
    const result = PlanServiceSchema.safeParse({ ...valkey, replica: { server: "standby" } });
    expect(result.success).toBe(false);
    expect(
      result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    ).toEqual([
      {
        path: "replica",
        message:
          "is refused on a valkey service: a standby copy is for PostgreSQL only (kind postgres); remove replica",
      },
    ]);
  });

  it("refuses a target without extra servers", async () => {
    const plan = await serverPlan();
    const portainer = {
      ...plan,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 2,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      services: [{ ...plan.services[0], replica: { server: "standby" } }],
    };
    expect(issues(DeployPlanSchema.safeParse(portainer))).toEqual([
      {
        path: "services.0.replica",
        message: `is refused with a Portainer target: a standby runs on a second server, which only a cloud server or your own server (target.provider ${orText([...CLOUD_TARGET_PROVIDER_IDS, "own"])}) can have; remove replica, or choose such a target`,
      },
    ]);
  });

  it("refuses an unknown server", async () => {
    expect(
      issues(DeployPlanSchema.safeParse(await replicaPlan({}, { server: "spare" }))),
    ).toContainEqual({
      path: "services.0.replica.server",
      message:
        'names no server of the plan: "spare"; use one of data, standby, or add it to servers[] first',
    });
  });

  it("refuses the primary's own server", async () => {
    const result = DeployPlanSchema.safeParse(await replicaPlan({}, { server: "data" }));
    expect(issues(result)).toContainEqual({
      path: "services.0.replica.server",
      message:
        'is the primary\'s own server ("data"): a standby on it fails with the primary; choose another server of servers[]',
    });
    const plan = await serverPlan();
    const onApp = { ...plan, services: [{ ...plan.services[0], replica: { server: "app" } }] };
    expect(issues(DeployPlanSchema.safeParse(onApp))).toEqual([
      {
        path: "services.0.replica.server",
        message:
          'is the primary\'s own server ("app"): a standby on it fails with the primary; choose another server of servers[]',
      },
    ]);
  });

  it("refuses a server missing from the network", async () => {
    const base = await replicaPlan();
    const plan = {
      ...base,
      network: { ...base.network, members: base.network.members.slice(0, 2) },
    };
    expect(issues(DeployPlanSchema.safeParse(plan))).toContainEqual({
      path: "services.0.replica.server",
      message:
        'is not on the private network: network has no member "standby"; run opscrew design to add it',
    });
  });

  it("refuses a move of that service, but not of another", async () => {
    const move = { service: "db", from: "data", to: "app", step: "started", copy: "dump" };
    expect(issues(DeployPlanSchema.safeParse(await replicaPlan({ move })))).toEqual([
      {
        path: "services.0.replica",
        message:
          "is refused while db moves to another server (move): remove replica and run opscrew provision before moving db, then add a new replica once the move finished",
      },
    ]);
    const base = await replicaPlan();
    const other = {
      ...base,
      services: [...base.services, { ...valkey, server: "data" }],
      move: { service: "cache", from: "app", to: "data", step: "started", copy: "empty" },
    };
    expect(DeployPlanSchema.safeParse(other).success).toBe(true);
  });

  it("records a move off a server that is lost, and what showed it", async () => {
    const plan = await serverPlan();
    const moving = (lost: unknown) =>
      RetargetSchema.safeParse({
        from: { target: plan.target },
        step: "started",
        startedAt: plan.createdAt,
        lost,
      });
    const at = "2026-12-24T10:00:00.000Z";
    const silent = moving({ confirmedAt: at, proof: "silent" });
    expect(silent.data?.lost).toEqual({ confirmedAt: at, proof: "silent" });
    expect(moving({ confirmedAt: at, proof: "deleted", restore: "1a2b3c4d" }).success).toBe(true);
    expect(moving({ confirmedAt: at, proof: "guessed" }).success).toBe(false);
    expect(moving({ proof: "silent" }).success).toBe(false);
  });

  it("refuses a retarget, but for the old primary a promotion stopped", async () => {
    const plan = await replicaPlan();
    const retarget = {
      from: { target: { ...plan.target, location: "fsn1" } },
      step: "started",
      startedAt: plan.createdAt,
    };
    const refusal = {
      path: "services.0.replica",
      message:
        "is refused while the app moves to another target (retarget): remove replica and run opscrew provision before opscrew retarget, then add a new replica once the move finished. Only the old primary a promotion stopped (fencedAt in deployment.replicas.db) may stay during a retarget",
    };
    expect(issues(DeployPlanSchema.safeParse({ ...plan, retarget }))).toContainEqual(refusal);
    // A streaming standby, recorded: still refused.
    const streaming = await replicaPlan({
      retarget,
      deployment: { replicas: { db: { server: "standby", major: 17 } } },
    });
    expect(issues(DeployPlanSchema.safeParse(streaming))).toContainEqual(refusal);
    // After a promotion: the old primary was the app's server, it is off, and the app moves.
    const promoted = withoutStandby(
      await replicaPlan(
        {
          retarget,
          deployment: {
            replicas: { db: { server: "app", major: 17, fencedAt: "2026-12-02T10:00:00.000Z" } },
          },
        },
        { server: "app" },
      ),
    );
    expect(DeployPlanSchema.safeParse(promoted).success).toBe(true);
  });
});

describe("deployment.replicas", () => {
  const recorded = (record: Record<string, unknown>) => ({
    deployment: { replicas: { db: { server: "standby", major: 17, ...record } } },
  });

  it("parses a recorded standby, fenced or not", async () => {
    const plan = DeployPlanSchema.parse(await replicaPlan(recorded({})));
    expect(plan.deployment.replicas).toEqual({ db: { server: "standby", major: 17 } });
    const fencedAt = "2026-12-02T10:00:00.000Z";
    const fenced = DeployPlanSchema.parse(await replicaPlan(recorded({ fencedAt })));
    expect(fenced.deployment.replicas?.db?.fencedAt).toBe(fencedAt);
  });

  it("refuses a major that differs from the service's version", async () => {
    expect(issues(DeployPlanSchema.safeParse(await replicaPlan(recorded({ major: 16 }))))).toEqual([
      {
        path: "services.0.version",
        message:
          'is "17", but the standby (deployment.replicas.db) was built on PostgreSQL 16, and a standby needs its primary\'s major version: remove replica, run opscrew provision, upgrade, then add a new replica',
      },
    ]);
    const plan = await replicaPlan(recorded({}));
    const minor = { ...plan, services: [{ ...plan.services[0], version: "17.6" }] };
    expect(DeployPlanSchema.safeParse(minor).success).toBe(true);
  });

  it("refuses another server than replica.server unless the record is fenced", async () => {
    const plan = withoutStandby(await replicaPlan(recorded({}), { server: "app" }));
    expect(issues(DeployPlanSchema.safeParse(plan))).toEqual([
      {
        path: "services.0.replica.server",
        message:
          'is "app", but the standby recorded in deployment.replicas.db runs on "standby": remove the replica first (remove replica and run opscrew provision), then add the new one',
      },
    ]);
    const fenced = withoutStandby(
      await replicaPlan(recorded({ fencedAt: "2026-12-02T10:00:00.000Z" }), { server: "app" }),
    );
    expect(DeployPlanSchema.safeParse(fenced).success).toBe(true);
  });

  it("keeps a record whose replica was removed, for provision to drop its slot", async () => {
    const base = await serverPlan();
    const plan = {
      ...base,
      deployment: { replicas: { db: { server: "standby", major: 17 } } },
    };
    expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
  });
});

describe("a server that runs only a replica", () => {
  it("passes checkPlacement", async () => {
    // `standby` runs no service of its own, only db's standby.
    expect(DeployPlanSchema.safeParse(await replicaPlan()).success).toBe(true);
  });

  it("still counts as running nothing when the database is off", async () => {
    const base = await replicaPlan();
    const plan = { ...base, services: [{ ...base.services[0], enabled: false }] };
    const paths = issues(DeployPlanSchema.safeParse(plan))?.map((issue) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(["servers.0", "servers.1"]));
  });
});

describe("the helpers", () => {
  it("postgresReplica gives a PostgreSQL service's replica, else undefined", async () => {
    const plan = DeployPlanSchema.parse(await replicaPlan());
    const db = plan.services[0] as PlanService;
    expect(postgresReplica(db)).toEqual({ server: "standby" });
    expect(postgresReplica({ ...db, replica: undefined })).toBeUndefined();
    expect(postgresReplica(PlanServiceSchema.parse(valkey))).toBeUndefined();
  });

  it("replicaSlot names the slot after the standby's server, hyphens as underscores", async () => {
    const plan = DeployPlanSchema.parse(await replicaPlan());
    const db = plan.services[0] as PlanService;
    expect(replicaSlot(db)).toBe("opscrew_standby");
    expect(replicaSlot({ ...db, replica: { server: "db-standby-2" } })).toBe(
      "opscrew_db_standby_2",
    );
    expect(() => replicaSlot({ ...db, replica: undefined })).toThrow(/has no replica/);
  });

  it("replicasOn lists the enabled PostgreSQL services with a standby on a server", async () => {
    const plan = DeployPlanSchema.parse(await replicaPlan());
    expect(replicasOn(plan, "standby").map((s) => s.name)).toEqual(["db"]);
    expect(replicasOn(plan, "data")).toEqual([]);
    const off = { services: plan.services.map((s) => ({ ...s, enabled: false })) };
    expect(replicasOn(off, "standby")).toEqual([]);
  });
});

describe("the JSON schema", () => {
  it("has the replica on a service and deployment.replicas", () => {
    const text = JSON.stringify(toJsonSchemas().plan);
    expect(text).toContain('"replica"');
    expect(text).toContain('"maxSlotWalKeepGb"');
    const plan = toJsonSchemas().plan as {
      properties: Record<string, { properties?: Record<string, unknown> }>;
    };
    expect(plan.properties.deployment?.properties).toHaveProperty("replicas");
  });
});
