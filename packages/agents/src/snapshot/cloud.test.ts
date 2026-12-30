/** `opscrew snapshot delete` and `snapshot schedule` on AWS, Azure and Google Cloud (US3). */
import { readFile } from "node:fs/promises";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  CLOUD_FACTS,
  fakeDatabaseServers,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { deleteSnapshot } from "./delete";
import { drillSnapshot } from "./drill";
import { snapshotScheduleOff, snapshotScheduleOn } from "./schedule";
import { takeSnapshot } from "./take";

type Cloud = (typeof MANAGED_CLOUDS)[number];

async function deployed(
  id: Cloud,
  cloud: Partial<ManagedCloudConnector> = {},
  options: ManagedCloudProjectOptions = {},
) {
  const project = await managedCloudProject(id, {
    ...options,
    cloud: { ...fakeDatabaseServers().cloud, ...cloud },
  });
  const { deps } = project;
  const asked = (deps.approvalHandler as ScriptedApprovalHandler).requests;
  const before = asked.length;
  return {
    ...project,
    requests: () => asked.slice(before),
    methods: () => project.cloud.calls.map(({ method }) => method),
  };
}

describe.each(MANAGED_CLOUDS)("opscrew snapshot delete on %s", (id) => {
  const { name, region, database } = CLOUD_FACTS[id];

  it("is refused with a snapshot and a drill while the app moves there", async () => {
    const { deps, services, requests, methods } = await deployed(id);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    // The database there may be empty until the move's window.
    const retarget = {
      from: { target: testPlan({ provider: "digitalocean" }).target, deploy: plan.deploy },
      step: "created" as const,
      empty: [],
      startedAt: "2026-10-13T12:00:00.000Z",
    };
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, retarget });
    const before = methods().length;
    for (const [run, what] of [
      [() => takeSnapshot(deps, { services }), "take a snapshot"],
      [() => deleteSnapshot(deps, "backup-1", { services }), "delete a snapshot"],
      [() => drillSnapshot(deps, undefined, { services }), "run a restore drill"],
    ] as const) {
      await expect(run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`OpsCrew does not ${what} while the app moves`),
      });
    }
    expect(requests()).toEqual([]);
    expect(methods()).toHaveLength(before);
  });

  it("lists again before it says that one was already gone", async () => {
    let listed = 0;
    const own = {
      id: "backup-1",
      service: database,
      engine: "postgres" as const,
      createdAt: "2026-10-10T03:00:00.000Z",
      status: "available",
    };
    const gone = await deployed(id, {
      deleteSnapshot: async () => "already gone",
      listSnapshots: async () => (++listed === 1 ? [own] : []),
    });
    expect(await deleteSnapshot(gone.deps, "backup-1", { services: gone.services })).toMatchObject({
      outcome: "already gone",
    });
    expect(listed).toBe(2);
    // A cloud may go on listing one as deleted.
    const marked = await deployed(id, {
      deleteSnapshot: async () => "already gone",
      listSnapshots: async () => [{ ...own, status: "DELETED" }],
    });
    expect(
      await deleteSnapshot(marked.deps, "backup-1", { services: marked.services }),
    ).toMatchObject({ outcome: "already gone" });
    const there = await deployed(id, { deleteSnapshot: async () => "already gone" });
    await expect(
      deleteSnapshot(there.deps, "backup-1", { services: there.services }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("still lists it"),
      hint: expect.stringContaining("opscrew snapshot list"),
    });
  });

  it("stays a success when the audit log can't be written after it", async () => {
    const { deps, services } = await deployed(id);
    const append = deps.audit.append.bind(deps.audit);
    deps.audit.append = async (entry) => {
      if (entry.action === "delete a snapshot") throw new Error("the disk is full");
      return append(entry);
    };
    expect(await deleteSnapshot(deps, "backup-1", { services })).toMatchObject({
      outcome: "deleted",
    });
    expect(deps.reporter.text()).toMatch(/could not write "delete a snapshot".*the disk is full/);
  });

  it("deletes one taken by hand after its id is typed", async () => {
    const { deps, services, requests, cloud, methods } = await deployed(id);
    expect(await deleteSnapshot(deps, "backup-1", { services })).toEqual({
      id: "backup-1",
      where: `on ${name}`,
      outcome: "deleted",
    });
    expect(requests()).toMatchObject([
      {
        kind: "remote-exec",
        title: `Delete the snapshot backup-1 of prod on ${name}`,
        allowDestroy: true,
        confirmPhrase: "backup-1",
        details: expect.stringContaining("account-1"),
      },
    ]);
    expect(methods().slice(-2)).toEqual(["verifyCredentials", "deleteSnapshot"]);
    expect(cloud.calls.at(-1)?.input).toMatchObject({
      region,
      service: database,
      snapshotId: "backup-1",
    });
    expect(JSON.stringify(deps.audit)).toContain("delete a snapshot");
  });

  it("gives no end of a daily backup that it can't read, or that nothing deletes", async () => {
    for (const [facts, said] of [
      [{ backupsUnread: "it isn't allowed to." }, "OpsCrew couldn't read for how long: it isn't"],
      [{ keepsDays: 7, backupsStopped: true }, "stays until you delete it"],
    ] as const) {
      const { deps, services, methods } = await deployed(id, {
        readDatabase: async () => ({ size: "small", storageGb: 20, ...facts }),
        listSnapshots: async () => [
          {
            ...{ id: "daily-1", service: database, engine: "postgres", status: "available" },
            ...{ createdAt: "2026-10-10T03:00:00.000Z", automatic: true },
          },
        ],
      });
      const refused = await deleteSnapshot(deps, "daily-1", { services }).catch(String);
      expect(refused).toContain(said);
      expect(refused).not.toMatch(/2026-10-17|\d days/);
      expect(methods()).not.toContain("deleteSnapshot");
    }
  });

  it("leaves the cloud's own daily backups, and says until when they are kept", async () => {
    const { deps, services, requests, methods } = await deployed(id, {
      listSnapshots: async () => [
        {
          id: "rds:daily-1",
          service: database,
          engine: "postgres",
          createdAt: "2026-10-10T03:00:00.000Z",
          status: "available",
          automatic: true,
        },
      ],
    });
    await expect(deleteSnapshot(deps, "rds:daily-1", { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/each for 7 days, this one until about 2026-10-17 03:00 UTC/),
      hint: expect.stringContaining("opscrew snapshot schedule on --keep <days>"),
    });
    expect(requests()).toEqual([]);
    expect(methods()).not.toContain("deleteSnapshot");
  });

  it("deletes nothing the cloud doesn't list for this app, nor without the id typed", async () => {
    let approve = true;
    const { deps, services, methods } = await deployed(
      id,
      {},
      { approvalHandler: new ScriptedApprovalHandler(() => approve) },
    );
    await expect(deleteSnapshot(deps, "another-app-1", { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew snapshot list"),
    });
    approve = false;
    await expect(deleteSnapshot(deps, "backup-1", { services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining("--confirm backup-1"),
    });
    expect(methods()).not.toContain("deleteSnapshot");
  });
});

it("refuses to delete one of MySQL's on Azure, and says until when it is kept", async () => {
  const { deps, services, requests, methods } = await deployed(
    "azure",
    {
      listSnapshots: async () => [
        {
          id: "customer_backup-1",
          service: "flexible-mysql",
          engine: "mysql",
          createdAt: "2026-10-10T03:00:00.000Z",
          status: "FULL",
        },
      ],
    },
    { facts: { services: [{ kind: "mysql", evidence: ["DATABASE_URL"] }] } },
  );
  await expect(deleteSnapshot(deps, "customer_backup-1", { services })).rejects.toMatchObject({
    code: "PHASE_PRECONDITION",
    message:
      "Azure can't delete a single backup of a MySQL database: it keeps customer_backup-1 until about 2026-10-17 03:00 UTC, then deletes it by itself. Nothing was changed.",
  });
  expect(requests()).toEqual([]);
  expect(methods()).not.toContain("deleteSnapshot");
});

const planOf = (deps: { paths: { files: { plan: string } } }) =>
  readArtifact("plan", deps.paths.files.plan) as Promise<DeployPlan>;
const keeps = (plan: DeployPlan) =>
  (
    plan.target as {
      components: { database?: { config: Record<string, unknown> } };
    }
  ).components.database?.config.backupRetentionDays;

describe.each(MANAGED_CLOUDS)("opscrew snapshot schedule on %s", (id) => {
  const { name } = CLOUD_FACTS[id];

  it("--keep puts the days in the plan for the next provision, and asks the cloud nothing", async () => {
    const { deps, requests, methods, plan } = await deployed(id);
    const change = await snapshotScheduleOn(deps, { keep: 9 });
    expect(change.changed).toBe(true);
    expect(change.lines.join("\n")).toContain("9 days");
    expect(change.lines.join("\n")).toContain("opscrew provision");
    const after = await planOf(deps);
    expect(keeps(after)).toBe(9);
    const { choices } = after.target as { choices?: string[] };
    if ((plan.target as { choices?: string[] }).choices !== undefined) {
      expect(choices).toContain("database.backupRetentionDays=9");
    }
    // Again, it replaces the choice.
    await snapshotScheduleOn(deps, { keep: 10 });
    const again = (await planOf(deps)).target as { choices?: string[] };
    expect(again.choices?.filter((one) => one.includes("backupRetentionDays")) ?? []).toHaveLength(
      choices === undefined ? 0 : 1,
    );
    expect(requests()).toEqual([]);
    expect(methods()).toEqual([]);
  });

  it("says what happens to the snapshots taken by hand", async () => {
    const { deps } = await deployed(id);
    const longer = (await snapshotScheduleOn(deps, { keep: 14 })).lines.join("\n");
    const shorter = (await snapshotScheduleOn(deps, { keep: 8 })).lines.join("\n");
    if (id === "azure") {
      expect(longer).toContain("Azure keeps the snapshots you took by hand equally long");
      expect(shorter).toContain(
        "Azure deletes every backup older than 8 days, the snapshots you took by hand too",
      );
      expect(shorter).not.toContain("don't change");
    } else {
      for (const said of [longer, shorter]) {
        expect(said).toContain("The snapshots taken by hand don't change.");
      }
    }
  });

  it("without --keep, or with the same days, says what is so and leaves the plan's bytes", async () => {
    const { deps } = await deployed(id);
    const before = await readFile(deps.paths.files.plan, "utf8");
    for (const options of [{}, { keep: 7 }]) {
      const { changed, lines } = await snapshotScheduleOn(deps, options);
      expect(changed).toBe(false);
      expect(lines[0]).toContain("once a day and keeps each backup for 7 days");
      // The cloud isn't asked, so a change made there isn't known here.
      expect(lines[1]).toContain(`read from the plan, not from ${name}: \`opscrew provision`);
    }
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("names what else was asked for as not available there", async () => {
    const { deps } = await deployed(id);
    const { lines } = await snapshotScheduleOn(deps, { every: "6h", stop: ["redis"], keep: 9 });
    expect(lines.join("\n")).toContain(
      `--every 6h and --stop redis aren't available on ${name}: it backs the database up once a day`,
    );
  });

  it("refuses days the cloud doesn't take", async () => {
    const { deps } = await deployed(id);
    const before = await readFile(deps.paths.files.plan, "utf8");
    await expect(snapshotScheduleOn(deps, { keep: 400 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("not 400"),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("has no off", async () => {
    const { deps } = await deployed(id);
    await expect(snapshotScheduleOff(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `OpsCrew can't turn off the daily backups of the app's database on ${name}. Nothing was changed.`,
      hint: expect.stringContaining("schedule on --keep"),
    });
  });
});

it.each(MANAGED_CLOUDS.flatMap((id) => [366, 9.5].map((days) => [id, days] as const)))(
  "a plan on %s with %s days, which no cloud takes, says what is kept",
  async (id, days) => {
    const edit = (plan: DeployPlan) => {
      const target = structuredClone(plan.target) as unknown as {
        components: { database: { config: Record<string, unknown> } };
      };
      target.components.database.config.backupRetentionDays = days;
      return { ...plan, target } as unknown as DeployPlan;
    };
    const { deps } = await deployed(id, {}, { edit });
    expect((await snapshotScheduleOn(deps, {})).lines[0]).toContain("for 7 days");
  },
);

it("needs AWS's daily backups on before it changes how long they are kept", async () => {
  const off = (plan: DeployPlan) => {
    const target = structuredClone(plan.target) as {
      guardrails: Record<string, boolean>;
      exceptions?: unknown[];
    };
    target.guardrails.automatedBackups = false;
    target.exceptions = [
      ...(target.exceptions ?? []),
      { guardrail: "automatedBackups", reason: "This test needs a plan without them." },
    ];
    return { ...plan, target } as unknown as DeployPlan;
  };
  const { deps } = await deployed("aws", {}, { deployed: false, edit: off });
  await expect(snapshotScheduleOn(deps, { keep: 9 })).rejects.toMatchObject({
    code: "PHASE_PRECONDITION",
    hint: expect.stringContaining("guardrails.automatedBackups=true"),
  });
});
