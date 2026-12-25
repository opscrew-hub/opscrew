/** `opscrew snapshot delete` and `snapshot schedule` on AWS, Azure and Google Cloud (US3). */
import { readFile } from "node:fs/promises";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  CLOUD_FACTS,
  fakeDatabaseServers,
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  ScriptedApprovalHandler,
} from "../testing";
import { deleteSnapshot } from "./delete";
import { snapshotScheduleOff, snapshotScheduleOn } from "./schedule";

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

  it("without --keep, or with the same days, says what is so and leaves the plan's bytes", async () => {
    const { deps } = await deployed(id);
    const before = await readFile(deps.paths.files.plan, "utf8");
    for (const options of [{}, { keep: 7 }]) {
      const { changed, lines } = await snapshotScheduleOn(deps, options);
      expect(changed).toBe(false);
      expect(lines[0]).toContain("once a day and keeps each backup for 7 days");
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
