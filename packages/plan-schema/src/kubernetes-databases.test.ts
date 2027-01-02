// Feature 125 (T12501): a database in the app's namespace, in the plan.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DeployPlanSchema, kubernetesDatabases, readArtifact } from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

const DB = {
  name: "db",
  kind: "postgres",
  version: "17",
  memoryMb: 512,
  enabled: true,
  options: { logins: "separate" },
  reason: "The app uses PostgreSQL.",
  licence: "PostgreSQL",
};
const VOLUMES = { db: { sizeGb: 10 } };
const OFFSITE = { provider: "r2", bucket: "acme-backups" };

interface Overrides {
  service?: object;
  target?: object;
  deploy?: object;
  snapshots?: object;
}

async function dbPlan({ service, target, deploy, ...overrides }: Overrides = {}) {
  const base = await readArtifact("plan", PLAN_FIXTURE);
  return {
    ...base,
    services: [{ ...DB, ...service }],
    externalServices: ["stripe"],
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "acme-prod",
      clusterKind: "k3s",
      databaseVolumes: VOLUMES,
      ...target,
    },
    deploy: { ...base.deploy, ...deploy },
    ...overrides,
  };
}

const problems = async (overrides?: Overrides) =>
  DeployPlanSchema.safeParse(await dbPlan(overrides)).error?.issues.map(
    ({ path: at, message }) => `${at.join(".")} ${message}`,
  ) ?? [];

describe("a database in the app's namespace", () => {
  it("is accepted with its volume, on the cluster's default class or a named one", async () => {
    expect(await problems()).toEqual([]);
    const databaseVolumes = { db: { sizeGb: 200, storageClassName: "gp3" } };
    const plan = DeployPlanSchema.parse(await dbPlan({ target: { databaseVolumes } }));
    expect(plan.target).toMatchObject({ databaseVolumes });
    expect(kubernetesDatabases(plan).map(({ name }) => name)).toEqual(["db"]);
  });

  it("isn't one when it is turned off or on another target", async () => {
    const off = DeployPlanSchema.parse(await dbPlan({ service: { enabled: false } }));
    expect(kubernetesDatabases(off)).toEqual([]);
    expect(kubernetesDatabases(await readArtifact("plan", PLAN_FIXTURE))).toEqual([]);
  });

  it.each<[string, Overrides, RegExp]>([
    [
      "no volume",
      { target: { databaseVolumes: undefined } },
      /^target\.databaseVolumes\.db is missing/,
    ],
    [
      "a volume of no service",
      { target: { databaseVolumes: { ...VOLUMES, old: { sizeGb: 1 } } } },
      /^target\.databaseVolumes\.old names no service.*already in the cluster stays there/,
    ],
    [
      "a size that isn't one",
      { target: { databaseVolumes: { db: { sizeGb: 0.5 } } } },
      /^target\.databaseVolumes\.db\.sizeGb /,
    ],
    [
      "a pooler",
      { service: { options: { logins: "separate", pooler: "pgbouncer" } } },
      /^services\.0\.options\.pooler .*no PgBouncer/,
    ],
    ["one login for everything", { service: { options: {} } }, /^services\.0\.options\.logins /],
    [
      "a name its objects can't carry",
      {
        service: { name: "a-rather-long-database" },
        target: { databaseVolumes: { "a-rather-long-database": { sizeGb: 1 } } },
      },
      /^services\.0\.name is too long/,
    ],
    [
      "a kind OpsCrew doesn't run there",
      {
        service: { kind: "rabbitmq", name: "queue", version: "4.1", options: {} },
        target: { databaseVolumes: undefined },
      },
      /^services\.0 .*self-hosted databases of kind postgres only, not rabbitmq/,
    ],
  ])("is refused with %s", async (_what, overrides, expected) => {
    expect(await problems(overrides)).toEqual([expect.stringMatching(expected)]);
  });

  it("is refused with a standby, which a cluster doesn't have", async () => {
    expect(await problems({ service: { replica: { server: "standby" } } })).toContainEqual(
      expect.stringMatching(/^services\.0\.replica is refused on a Kubernetes target: .*one copy/),
    );
  });

  it("is copied only to a place outside the cluster", async () => {
    const snapshots = { offsite: OFFSITE, schedule: { every: "daily" } };
    expect(await problems({ snapshots, deploy: { snapshots: true } })).toEqual([]);
    expect(await problems({ deploy: { snapshots: false } })).toEqual([]);
    expect(await problems({ snapshots: { schedule: {} }, deploy: { snapshots: true } })).toEqual([
      expect.stringMatching(/^snapshots\.schedule needs snapshots\.offsite/),
      expect.stringMatching(/^deploy\.snapshots needs snapshots\.offsite/),
    ]);
  });

  it.each<[string, Overrides, string]>([
    ["deploy.keepSnapshots", { deploy: { keepSnapshots: 2 } }, "offsite.days"],
    ["deploy.snapshotStop", { deploy: { snapshotStop: [] } }, "copied while it runs"],
    [
      "snapshots.schedule.keep",
      { snapshots: { offsite: OFFSITE, schedule: { keep: 2 } } },
      "offsite.days",
    ],
    [
      "snapshots.schedule.stop",
      { snapshots: { offsite: OFFSITE, schedule: { stop: [] } } },
      "copied while it runs",
    ],
    [
      "snapshots.drills.schedule",
      { snapshots: { offsite: OFFSITE, schedule: {}, drills: { schedule: "weekly" } } },
      "by hand with `opscrew snapshot drill`",
    ],
  ])("refuses %s, which a cluster can't have", async (field, overrides, why) => {
    const found = await problems(overrides);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`${field} is refused on a Kubernetes target: `);
    expect(found[0]).toContain(why);
  });
});
